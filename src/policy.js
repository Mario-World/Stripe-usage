// The permission layer. These rules are evaluated in code on every spend, before any money
// moves. The personal agent (an LLM) can read them and *propose* changes, but it has no tool
// and no credential that can approve a request or edit a mandate: only the human owner can.
//
// Hard guarantee: a request is only forwarded after its worst-case cost (input estimate +
// max_tokens at the output rate) is reserved against the caps, so actual spend can never
// exceed a cap, even with many requests in flight.

export const RULES = {
  ACCOUNT_SUSPENDED: 'R0_account_suspended',
  NO_MANDATE: 'R1_no_active_mandate',
  EXPIRED: 'R2_mandate_expired',
  MODEL_NOT_ALLOWED: 'R3_model_not_allowed',
  OVER_PER_REQUEST: 'R4_over_per_request_cap',
  OVER_DAILY: 'R5_over_daily_cap',
  OVER_MONTHLY: 'R6_over_monthly_cap',
  NEEDS_APPROVAL: 'R7_above_approval_threshold',
  APPROVED: 'R8_human_approved',
  WITHIN_MANDATE: 'OK_within_mandate',
};

export function startOfUtcDay(d = new Date()) {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

export function startOfUtcMonth(d = new Date()) {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
}

export function findMandate(mandates, agentId, category = 'ai_tokens') {
  // An agent-specific mandate wins over a wildcard one.
  const active = mandates.filter((m) => m.active && m.category === category);
  return active.find((m) => m.agentId === agentId) ?? active.find((m) => m.agentId === '*') ?? null;
}

/**
 * Decide whether a spend may go ahead.
 * @returns {{decision: 'allow'|'deny'|'needs_approval', rule: string, reason: string, remaining?: object}}
 */
export function evaluateSpend({
  userStatus,
  mandate,
  agentId,
  model,
  amountMicros,
  spentTodayMicros,
  spentMonthMicros,
  approval = null,
  now = new Date(),
}) {
  if (userStatus === 'suspended') {
    return deny(RULES.ACCOUNT_SUSPENDED, 'Spending is paused: the last settlement payment failed. Update your card to resume.');
  }
  if (!mandate) return deny(RULES.NO_MANDATE, 'This agent has no active spending mandate.');
  if (mandate.expiresAt && new Date(mandate.expiresAt) <= now) {
    return deny(RULES.EXPIRED, `Mandate expired at ${mandate.expiresAt}.`);
  }
  if (mandate.allowedModels?.length && !mandate.allowedModels.includes(model)) {
    return deny(RULES.MODEL_NOT_ALLOWED, `Model ${model} is not in this mandate's allowlist.`);
  }
  if (mandate.maxPerRequestMicros != null && amountMicros > mandate.maxPerRequestMicros) {
    return deny(RULES.OVER_PER_REQUEST, 'Worst-case cost of this request is above the per-request cap.');
  }
  const remaining = {
    dailyMicros: mandate.dailyCapMicros == null ? null : mandate.dailyCapMicros - spentTodayMicros,
    monthlyMicros: mandate.monthlyCapMicros == null ? null : mandate.monthlyCapMicros - spentMonthMicros,
  };
  if (remaining.dailyMicros != null && amountMicros > remaining.dailyMicros) {
    return deny(RULES.OVER_DAILY, 'This request would exceed the daily cap.', remaining);
  }
  if (remaining.monthlyMicros != null && amountMicros > remaining.monthlyMicros) {
    return deny(RULES.OVER_MONTHLY, 'This request would exceed the monthly cap.', remaining);
  }
  if (mandate.approvalAboveMicros != null && amountMicros > mandate.approvalAboveMicros) {
    if (approvalCovers(approval, { agentId, amountMicros, model, now })) {
      return { decision: 'allow', rule: RULES.APPROVED, reason: `Approved by owner (${approval.id}).`, remaining };
    }
    return {
      decision: 'needs_approval',
      rule: RULES.NEEDS_APPROVAL,
      reason: 'Worst-case cost is above the amount this agent may spend without asking.',
      remaining,
    };
  }
  return { decision: 'allow', rule: RULES.WITHIN_MANDATE, reason: 'Within mandate.', remaining };
}

export function approvalCovers(approval, { agentId, amountMicros, model, now = new Date() }) {
  if (!approval || approval.status !== 'approved' || approval.kind !== 'spend') return false;
  if (approval.usedAt) return false; // one approval, one request
  if (approval.expiresAt && new Date(approval.expiresAt) <= now) return false;
  const p = approval.payload;
  if (p.agentId !== agentId) return false;
  if (p.model !== model) return false;
  return amountMicros <= p.amountMicros;
}

/**
 * Largest max_tokens that keeps the worst case inside every cap. Lets a request that would
 * overshoot the remaining budget still run, just shorter, instead of failing outright.
 */
export function clampMaxTokens({ requestedMaxTokens, inputCostMicros, outputMicrosPerToken, mandate, spentTodayMicros, spentMonthMicros }) {
  const limits = [];
  if (mandate?.maxPerRequestMicros != null) limits.push(mandate.maxPerRequestMicros);
  if (mandate?.dailyCapMicros != null) limits.push(mandate.dailyCapMicros - spentTodayMicros);
  if (mandate?.monthlyCapMicros != null) limits.push(mandate.monthlyCapMicros - spentMonthMicros);
  if (!limits.length) return requestedMaxTokens;
  const budget = Math.min(...limits) - inputCostMicros;
  if (budget <= 0) return 0;
  return Math.max(0, Math.min(requestedMaxTokens, Math.floor(budget / outputMicrosPerToken)));
}

function deny(rule, reason, remaining) {
  return { decision: 'deny', rule, reason, remaining };
}
