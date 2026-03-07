// ============================================================
// INGESTION WORKER — api/ingest.js
//
// Reads all active tickers from Supabase (populated by sync-excel),
// fetches news + Grok signals per ticker, runs Groq inference
// against each prediction, persists results.
//
// Vercel cron: runs 8am + 8pm UTC daily
// Manual: GET /api/ingest  (runs all tickers)
//         GET /api/ingest?ticker=GRAB  (single ticker)
//
// Required env vars:
//   GROQ_API_KEY
//   NEWS_API_KEY
//   XAI_API_KEY          (optional — activates Grok when set)
//   SUPABASE_URL
//   SUPABASE_SERVICE_KEY
//   CRON_SECRET
// ============================================================

import { createClient } from '@supabase/supabase-js';

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_KEY
);

// ── News search queries per ticker ───────────────────────────
// These are defaults. Add more per ticker as needed.
const TICKER_QUERIES = {
  GRAB: [
    'Grab Holdings earnings revenue',
    'GrabFinance financial services Indonesia',
    'Grab EBITDA profitability 2026',
    'Indonesia ride-hailing regulation commission',
    'Grab loan book fintech SEA',
  ],
  // Add more tickers here as you add tabs to the Excel.
  // Pattern: TICKER: ['query 1', 'query 2', ...]
  // If a ticker is not listed, falls back to DEFAULT below.
  DEFAULT: (ticker, company) => [
    `${ticker} earnings revenue growth`,
    `${company} quarterly results`,
    `${ticker} stock analyst forecast`,
  ],
};

function getQueries(ticker, company) {
  return TICKER_QUERIES[ticker] || TICKER_QUERIES.DEFAULT(ticker, company);
}

// ── Fetch from NewsAPI ────────────────────────────────────────
async function fetchNewsSignals(ticker, company) {
  const queries = getQueries(ticker, company);
  const articles = [];
  const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000)
    .toISOString().split('T')[0];

  for (const q of queries) {
    try {
      const url = `https://newsapi.org/v2/everything?` +
        `q=${encodeURIComponent(q)}&from=${sevenDaysAgo}` +
        `&sortBy=relevancy&language=en&pageSize=5` +
        `&apiKey=${process.env.NEWS_API_KEY}`;
      const res = await fetch(url);
      const data = await res.json();
      if (data.articles) {
        articles.push(...data.articles.map(a => ({
          source: 'newsapi',
          headline: a.title,
          raw_text: `${a.title}. ${a.description || ''} ${a.content?.slice(0, 500) || ''}`.trim(),
          url: a.url,
          published_at: a.publishedAt,
        })));
      }
    } catch (e) {
      console.error(`NewsAPI error for "${q}":`, e.message);
    }
  }

  const seen = new Set();
  return articles.filter(a => {
    if (seen.has(a.headline)) return false;
    seen.add(a.headline);
    return true;
  });
}

// ── Fetch from Grok/xAI ───────────────────────────────────────
async function fetchGrokSignals(ticker, company) {
  if (!process.env.XAI_API_KEY) return [];

  try {
    const res = await fetch('https://api.x.ai/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${process.env.XAI_API_KEY}`,
      },
      body: JSON.stringify({
        model: 'grok-3',
        messages: [{
          role: 'user',
          content: `Search X/Twitter for recent posts about $${ticker} OR "${company}" from the last 7 days.
Return a JSON array of the 5 most relevant, distinct market signals.
Each object: { "headline": string, "raw_text": string, "published_at": ISO string }
Focus on: earnings signals, regulatory news, product launches, analyst commentary.
Return ONLY the JSON array, no preamble.`
        }],
        search_parameters: { mode: 'on' }
      }),
    });
    const data = await res.json();
    const text = data.choices?.[0]?.message?.content || '[]';
    const parsed = JSON.parse(text.replace(/```json|```/g, '').trim());
    return parsed.map(p => ({ source: 'grok', ...p, url: null }));
  } catch (e) {
    console.error(`Grok error for ${ticker}:`, e.message);
    return [];
  }
}

// ── Deduplication ─────────────────────────────────────────────
async function filterNewSignals(signals, ticker) {
  const headlines = signals.map(s => s.headline).filter(Boolean);
  if (!headlines.length) return signals;

  const { data: existing } = await supabase
    .from('signals')
    .select('headline')
    .eq('ticker', ticker)
    .gte('evaluated_at', new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString());

  const seen = new Set((existing || []).map(s => s.headline));
  return signals.filter(s => !seen.has(s.headline));
}

// ── Groq inference (Llama 3.3 70B, free tier) ────────────────
async function evaluateSignal(signal, prediction, currentScore) {
  const system = `You are a precision investment thesis monitor.
Evaluate whether this signal confirms or disconfirms this prediction.

PREDICTION: ${prediction.commitment}
CONTEXT: ${prediction.context}
CURRENT CONFIDENCE: ${currentScore}%

Respond ONLY with valid JSON:
{"relevance":"high|medium|low|none","direction":"confirms|disconfirms|neutral","confidence_delta":<-20 to 20>,"reasoning":"<2-3 sentences>","action_signal":"add|trim|watch|ignore"}`;

  const apiKey = (process.env.GROQ_API_KEY || '').trim();
  if (!apiKey) {
    return { error: 'GROQ_API_KEY is not set' };
  }

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: 'llama-3.3-70b-versatile',
          temperature: 0.1,
          max_tokens: 400,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: `SIGNAL:\n${signal.raw_text}` },
          ],
        }),
      });

      if (res.status === 429) {
        console.warn(`Groq rate limited, retrying in ${5 * (attempt + 1)}s...`);
        await new Promise(r => setTimeout(r, 5000 * (attempt + 1)));
        continue;
      }

      const data = await res.json();
      const text = data.choices?.[0]?.message?.content || '{}';
      return JSON.parse(text.replace(/```json|```/g, '').trim());
    } catch (e) {
      console.error('Groq error:', e.message);
      return null;
    }
  }
  return null;
}

// ── Persist evaluation ────────────────────────────────────────
async function persistEvaluation(signal, prediction, result, ticker) {
  if (!result || result.relevance === 'none') return;

  await supabase.from('signals').insert({
    prediction_id: prediction.id,
    ticker,
    source: signal.source,
    raw_text: signal.raw_text,
    headline: signal.headline,
    url: signal.url,
    published_at: signal.published_at,
    direction: result.direction,
    confidence_delta: result.confidence_delta,
    relevance: result.relevance,
    action_signal: result.action_signal,
    reasoning: result.reasoning,
  });

  const { data: current } = await supabase
    .from('confidence_scores')
    .select('score')
    .eq('prediction_id', prediction.id)
    .single();

  if (current) {
    const newScore = Math.min(95, Math.max(5, current.score + result.confidence_delta));
    const trend = result.confidence_delta > 0 ? 'up'
      : result.confidence_delta < 0 ? 'down' : 'neutral';
    await supabase.from('confidence_scores')
      .update({ score: newScore, trend, updated_at: new Date().toISOString() })
      .eq('prediction_id', prediction.id);
  }
}

// ── Process one ticker ────────────────────────────────────────
async function processTicker(ticker) {
  console.log(`\n── Processing ${ticker.id} ──`);

  const { data: predictions } = await supabase
    .from('predictions')
    .select('*')
    .eq('ticker', ticker.id)
    .order('row_index');

  if (!predictions?.length) {
    console.log(`No predictions for ${ticker.id}, skipping`);
    return { fetched: 0, evaluated: 0 };
  }

  const { data: scores } = await supabase
    .from('confidence_scores')
    .select('*')
    .eq('ticker', ticker.id);

  const scoreMap = Object.fromEntries((scores || []).map(s => [s.prediction_id, s.score]));

  const [news, grok] = await Promise.all([
    fetchNewsSignals(ticker.id, ticker.company),
    fetchGrokSignals(ticker.id, ticker.company),
  ]);

  const allSignals = [...news, ...grok];
  const newSignals = await filterNewSignals(allSignals, ticker.id);
  console.log(`${ticker.id}: ${allSignals.length} fetched, ${newSignals.length} new`);

  let evaluated = 0;
  for (const signal of newSignals.slice(0, 15)) {
    for (const prediction of predictions) {
      const currentScore = scoreMap[prediction.id] || prediction.base_confidence;
      const result = await evaluateSignal(signal, prediction, currentScore);
      if (result?.relevance !== 'none') {
        await persistEvaluation(signal, prediction, result, ticker.id);
        scoreMap[prediction.id] = Math.min(95, Math.max(5,
          (scoreMap[prediction.id] || prediction.base_confidence) + (result?.confidence_delta || 0)
        ));
        evaluated++;
      }
      await new Promise(r => setTimeout(r, 2100));
    }
  }

  await supabase.from('scan_log').insert({
    ticker: ticker.id,
    source: 'newsapi+grok',
    articles_fetched: allSignals.length,
    signals_evaluated: evaluated,
  });

  return { fetched: allSignals.length, evaluated };
}

// ── MAIN HANDLER ──────────────────────────────────────────────
export default async function handler(req, res) {
  const isVercelCron = req.headers['x-vercel-cron'] === '1';
  const authHeader = req.headers.authorization;
  if (!isVercelCron && authHeader !== `Bearer ${process.env.CRON_SECRET}`) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const filterTicker = req.query.ticker?.toUpperCase();
  const start = Date.now();

  // Load active tickers from Supabase (populated by sync-excel)
  let query = supabase.from('tickers').select('*').eq('active', true);
  if (filterTicker) query = query.eq('id', filterTicker);
  const { data: tickers, error } = await query;

  if (error) return res.status(500).json({ error: error.message });
  if (!tickers?.length) return res.status(404).json({ error: 'No active tickers found' });

  const results = {};
  for (const ticker of tickers) {
    results[ticker.id] = await processTicker(ticker);
  }

  return res.status(200).json({
    tickers: Object.keys(results),
    results,
    duration_ms: Date.now() - start,
  });
}
