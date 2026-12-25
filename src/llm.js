// Any OpenAI-compatible provider: OpenRouter (default), Groq, Gemini, etc.
export function createLlm(env) {
  const key = env.LLM_API_KEY || env.OPENROUTER_API_KEY;
  const base = (env.LLM_BASE_URL || 'https://openrouter.ai/api/v1').replace(/\/$/, '');
  const model = env.LLM_MODEL || 'openai/gpt-4o-mini';
  let lastWarning = 0;
  const warn = message => {
    if (Date.now() - lastWarning > 60000) { lastWarning = Date.now(); console.warn('LLM unavailable:', message); }
  };
  const complete = async (system, user, maxTokens = 100, timeoutMs = 4000) => {
    if (!key) return null;
    try {
      const r = await fetch(`${base}/chat/completions`, {
        method: 'POST',
        signal: AbortSignal.timeout(timeoutMs),
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, temperature: 0, max_tokens: maxTokens, messages: [{ role: 'system', content: system }, { role: 'user', content: user }] }),
      });
      if (!r.ok) { warn(`HTTP ${r.status}`); return null; }
      return (await r.json()).choices?.[0]?.message?.content?.trim() || null;
    } catch (e) {
      warn(e.message);
      return null;
    }
  };
  complete.enabled = Boolean(key);
  return complete;
}
