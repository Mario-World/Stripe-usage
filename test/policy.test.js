import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateSpend, clampMaxTokens, RULES } from '../src/policy.js';
import { tokenCost } from '../src/pricing.js';
import { usd, toCents, fmt } from '../src/money.js';

const mandate = {
  agentId: '*', category: 'ai_tokens', active: true, allowedModels: [],
  maxPerRequestMicros: usd(0.25), approvalAboveMicros: usd(0.05), dailyCapMicros: usd(2), monthlyCapMicros: usd(20),
};
const base = { userStatus: 'active', mandate, agentId: 'agt_1', model: 'openai/gpt-4o-mini', spentTodayMicros: 0, spentMonthMicros: 0 };

test('token cost is exact integer micro-dollars with margin, rounded up', () => {
  // gpt-4o-mini: $0.15 in / $0.60 out per 1M → 150 µ$ + 600 µ$ = 750, +5% = 787.5 → 788
  assert.equal(tokenCost('openai/gpt-4o-mini', 1000, 1000), 788);
  assert.equal(toCents(usd(4.996)), 500);
  assert.equal(fmt(788), '$0.000788');
});

test('allows a small request inside the mandate', () => {
  const r = evaluateSpend({ ...base, amountMicros: usd(0.01) });
  assert.equal(r.decision, 'allow');
  assert.equal(r.rule, RULES.WITHIN_MANDATE);
});

test('asks the owner above the approval threshold, and a matching approval lets it through once', () => {
  const r = evaluateSpend({ ...base, amountMicros: usd(0.10) });
  assert.equal(r.decision, 'needs_approval');
  const approval = { id: 'apr_1', kind: 'spend', status: 'approved', usedAt: null, expiresAt: new Date(Date.now() + 60_000).toISOString(), payload: { agentId: 'agt_1', model: base.model, amountMicros: usd(0.10) } };
  assert.equal(evaluateSpend({ ...base, amountMicros: usd(0.10), approval }).rule, RULES.APPROVED);
  // used approvals, other agents, other models, larger amounts: not covered
  assert.equal(evaluateSpend({ ...base, amountMicros: usd(0.10), approval: { ...approval, usedAt: 'x' } }).decision, 'needs_approval');
  assert.equal(evaluateSpend({ ...base, agentId: 'agt_2', amountMicros: usd(0.10), approval }).decision, 'needs_approval');
  assert.equal(evaluateSpend({ ...base, model: 'anthropic/claude-opus-5-5', amountMicros: usd(0.10), approval }).decision, 'needs_approval');
  assert.equal(evaluateSpend({ ...base, amountMicros: usd(0.11), approval }).decision, 'needs_approval');
});

test('hard caps cannot be approved past', () => {
  const approval = { id: 'apr_1', kind: 'spend', status: 'approved', payload: { agentId: 'agt_1', model: base.model, amountMicros: usd(1) } };
  assert.equal(evaluateSpend({ ...base, amountMicros: usd(0.30), approval }).rule, RULES.OVER_PER_REQUEST);
  assert.equal(evaluateSpend({ ...base, amountMicros: usd(0.01), spentTodayMicros: usd(1.995) }).rule, RULES.OVER_DAILY);
  assert.equal(evaluateSpend({ ...base, amountMicros: usd(0.01), spentMonthMicros: usd(19.995) }).rule, RULES.OVER_MONTHLY);
});

test('suspended accounts, missing/expired mandates and disallowed models are denied', () => {
  assert.equal(evaluateSpend({ ...base, userStatus: 'suspended', amountMicros: 1 }).rule, RULES.ACCOUNT_SUSPENDED);
  assert.equal(evaluateSpend({ ...base, mandate: null, amountMicros: 1 }).rule, RULES.NO_MANDATE);
  assert.equal(evaluateSpend({ ...base, mandate: { ...mandate, expiresAt: '2000-01-01T00:00:00Z' }, amountMicros: 1 }).rule, RULES.EXPIRED);
  assert.equal(evaluateSpend({ ...base, mandate: { ...mandate, allowedModels: ['meta-llama/llama-3.1-8b-instruct'] }, amountMicros: 1 }).rule, RULES.MODEL_NOT_ALLOWED);
});

test('max_tokens is clamped so the worst case fits the remaining budget', () => {
  const out = clampMaxTokens({
    requestedMaxTokens: 100_000, inputCostMicros: 1000, outputMicrosPerToken: 21,
    mandate, spentTodayMicros: usd(1.99), spentMonthMicros: 0,
  });
  // remaining today = $0.01 = 10_000 µ$, minus 1000 input = 9000 / 21 = 428 tokens
  assert.equal(out, 428);
});
