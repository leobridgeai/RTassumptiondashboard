// ============================================================
// INFERENCE PROXY — pages/api/inference.js
//
// Backend proxy for Anthropic API calls.
// Keeps ANTHROPIC_API_KEY server-side (never exposed to browser).
//
// POST /api/inference
// Body: { prediction, currentScore, signalText }
// Returns: { text } — raw Claude response text
// ============================================================

import { readFileSync } from 'fs';
import { join } from 'path';

// Fallback: manually parse .env.local if Next.js didn't load it
// (handles Windows BOM / encoding issues)
function getAnthropicKey() {
  const fromEnv = (process.env.ANTHROPIC_API_KEY || '').trim();
  if (fromEnv) return fromEnv;

  try {
    let raw = readFileSync(join(process.cwd(), '.env.local'), 'utf8');
    // Strip BOM
    if (raw.charCodeAt(0) === 0xFEFF) raw = raw.slice(1);
    const match = raw.match(/^ANTHROPIC_API_KEY=(.+)$/m);
    if (match) return match[1].trim();
  } catch {}
  return '';
}

const INFERENCE_SYSTEM = (pred, score) =>
`You are a precision investment thesis monitor.
Evaluate whether this signal confirms or disconfirms this prediction.

PREDICTION: ${pred.commitment}
CONTEXT: ${pred.context}
CURRENT CONFIDENCE: ${score}%

Respond ONLY with valid JSON:
{"relevance":"high|medium|low|none","direction":"confirms|disconfirms|neutral","confidence_delta":<-20 to 20>,"reasoning":"<2-3 sentences>","action_signal":"add|trim|watch|ignore"}`;

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const { prediction, currentScore, signalText } = req.body;
  if (!prediction || !signalText) {
    return res.status(400).json({ error: 'Missing prediction or signalText' });
  }

  const apiKey = getAnthropicKey();
  if (!apiKey) {
    // Diagnostics to help debug
    const cwd = process.cwd();
    const filePath = join(cwd, '.env.local');
    let diag = { cwd, fileExists: false, keys: [], processEnvKeys: [] };
    try {
      let raw = readFileSync(filePath, 'utf8');
      diag.fileExists = true;
      if (raw.charCodeAt(0) === 0xFEFF) raw = raw.slice(1);
      raw = raw.replace(/\0/g, '');
      diag.keys = raw.split(/\r?\n/).filter(l => l.includes('=')).map(l => l.split('=')[0].trim());
    } catch (e) { diag.readError = e.message; }
    diag.processEnvKeys = Object.keys(process.env).filter(k => k.includes('SUPABASE') || k.includes('ANTHROPIC') || k.includes('NEWS'));
    return res.status(500).json({ error: 'ANTHROPIC_API_KEY is not set', diagnostics: diag });
  }

  try {
    const anthropicRes = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4-20250514',
        max_tokens: 500,
        system: INFERENCE_SYSTEM(prediction, currentScore),
        messages: [{ role: 'user', content: `SIGNAL:\n${signalText}` }],
      }),
    });

    const data = await anthropicRes.json();
    if (!anthropicRes.ok) {
      return res.status(anthropicRes.status).json({
        error: data.error?.message || 'Anthropic API error',
      });
    }

    const text = data.content?.[0]?.text || '{}';
    return res.status(200).json({ text });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
}
