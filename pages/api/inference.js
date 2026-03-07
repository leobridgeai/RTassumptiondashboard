// ============================================================
// INFERENCE PROXY — pages/api/inference.js
//
// Backend proxy for Groq API calls (Llama 3.3 70B, free tier).
// Keeps GROQ_API_KEY server-side (never exposed to browser).
//
// POST /api/inference
// Body: { prediction, currentScore, signalText }
// Returns: { text } — raw LLM response text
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

  const apiKey = (process.env.GROQ_API_KEY || '').trim();
  if (!apiKey) {
    return res.status(500).json({ error: 'GROQ_API_KEY is not set. Get a free key at console.groq.com and add it to .env.local, then restart the dev server.' });
  }

  try {
    const groqRes = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: 'llama-3.3-70b-versatile',
        temperature: 0.1,
        max_tokens: 500,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: INFERENCE_SYSTEM(prediction, currentScore) },
          { role: 'user', content: `SIGNAL:\n${signalText}` },
        ],
      }),
    });

    const data = await groqRes.json();
    if (!groqRes.ok) {
      return res.status(groqRes.status).json({
        error: data.error?.message || 'Groq API error',
      });
    }

    const text = data.choices?.[0]?.message?.content || '{}';
    return res.status(200).json({ text });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
}
