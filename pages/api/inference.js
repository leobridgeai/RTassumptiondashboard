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

  const apiKey = (process.env.ANTHROPIC_API_KEY || '').trim();
  if (!apiKey) {
    return res.status(500).json({ error: 'ANTHROPIC_API_KEY is not set. Restart the dev server after adding it to .env.local.' });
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
