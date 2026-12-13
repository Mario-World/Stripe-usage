// Upstream model provider. With OPENROUTER_API_KEY set, requests go to OpenRouter's
// OpenAI-compatible API. Without it, a local simulator answers with realistic token counts so
// the billing path can be demoed offline.
export function makeUpstream({ openrouterKey, baseUrl = 'https://openrouter.ai/api/v1' }) {
  if (openrouterKey) {
    return {
      name: 'openrouter',
      async complete({ model, messages, max_tokens, ...rest }) {
        const res = await fetch(`${baseUrl}/chat/completions`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${openrouterKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ model, messages, max_tokens, ...rest, stream: false }),
        });
        const body = await res.json();
        if (!res.ok) {
          const err = new Error(body?.error?.message ?? `Upstream error ${res.status}`);
          err.status = res.status;
          throw err;
        }
        return body;
      },
    };
  }
  return {
    name: 'simulator',
    async complete({ model, messages, max_tokens }) {
      const prompt = messages.map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join('\n');
      const promptTokens = Math.ceil(prompt.length / 4) + 4 * messages.length;
      // Answers use roughly half the allowed length, like real long-form completions.
      const completionTokens = Math.min(max_tokens, 40 + (prompt.length % 200) + Math.floor(max_tokens * 0.5));
      const last = messages.at(-1)?.content ?? '';
      return {
        id: `sim-${Date.now()}`,
        object: 'chat.completion',
        model,
        choices: [
          {
            index: 0,
            finish_reason: completionTokens === max_tokens ? 'length' : 'stop',
            message: { role: 'assistant', content: `[simulated ${model}] You said: "${String(last).slice(0, 120)}"` },
          },
        ],
        usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens },
      };
    },
  };
}
