// Rate card for the AI gateway. Prices are USD per 1M tokens, which equals µUSD per token.
// `upstream` is what the model provider (e.g. OpenRouter) charges us; AgentPay sells at
// upstream × (1 + margin). Upstream numbers are illustrative: sync them from your provider.

export const DEFAULT_MARGIN = 0.05;

export const RATE_CARD = {
  'anthropic/claude-opus-5-5': { input: 4.0, output: 20.0, label: 'Claude Opus 5.5' },
  'anthropic/claude-sonnet-5-5': { input: 2.0, output: 10.0, label: 'Claude Sonnet 5.5' },
  'anthropic/claude-haiku-5-5': { input: 0.1, output: 0.5, label: 'Claude Haiku 5.5' },
  'openai/gpt-4o-mini': { input: 0.15, output: 0.6, label: 'GPT-4o mini' },
  'meta-llama/llama-3.1-8b-instruct': { input: 0.02, output: 0.05, label: 'Llama 3.1 8B' },
};

export function getRate(model) {
  const rate = RATE_CARD[model];
  if (!rate) {
    const err = new Error(`Model "${model}" is not on the AgentPay rate card`);
    err.code = 'unknown_model';
    throw err;
  }
  return rate;
}

// Cost in µUSD for a given token count, including margin. Rounded up so we never undercharge
// by a fraction of a micro-dollar.
export function tokenCost(model, inputTokens, outputTokens, margin = DEFAULT_MARGIN) {
  const r = getRate(model);
  const raw = inputTokens * r.input + outputTokens * r.output;
  return Math.ceil(raw * (1 + margin));
}

// Rough token estimate for the reservation step (≈4 characters per token, rounded up, plus
// per-message overhead). It only has to be an upper-ish bound: the reservation is released and
// replaced by the real usage the provider reports.
export function estimateInputTokens(messages = []) {
  let chars = 0;
  for (const m of messages) {
    const c = typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '');
    chars += c.length + 16;
  }
  return Math.ceil(chars / 3.5) + 8;
}
