// Metronome-style usage ledger: every billable action is an idempotent usage event keyed by a
// transaction id. Events draw down prepaid credit first; whatever is left accrues as "owed" and
// is reported to the billing provider (Stripe meter, optionally Metronome). Nobody is asked to
// authenticate a $0.0004 charge: small amounts add up and the card is charged once, when the
// settlement threshold is crossed.
import crypto from 'node:crypto';
import { newId } from './store.js';
import { findMandate, startOfUtcDay, startOfUtcMonth } from './policy.js';

export class Ledger {
  constructor(store, { billing, metronome = null, log = () => {} } = {}) {
    this.store = store;
    this.billing = billing;
    this.metronome = metronome;
    this.log = log;
    this.reservations = new Map(); // id -> { agentId, amountMicros, ts }
  }

  get s() {
    return this.store.state;
  }

  // Spend counted against a mandate: settled usage + in-flight reservations, scoped to the
  // mandate's agent (or all agents for a wildcard mandate), since `since`.
  spentSince(mandate, since) {
    const inScope = (agentId) => mandate.agentId === '*' || mandate.agentId === agentId;
    let total = 0;
    for (const u of this.s.usage) {
      if (inScope(u.agentId) && new Date(u.ts) >= since) total += u.costMicros;
    }
    for (const r of this.reservations.values()) {
      if (inScope(r.agentId)) total += r.amountMicros;
    }
    return total;
  }

  windows(mandate, now = new Date()) {
    if (!mandate) return { spentTodayMicros: 0, spentMonthMicros: 0 };
    return {
      spentTodayMicros: this.spentSince(mandate, startOfUtcDay(now)),
      spentMonthMicros: this.spentSince(mandate, startOfUtcMonth(now)),
    };
  }

  mandateFor(agentId) {
    return findMandate(this.s.mandates, agentId, 'ai_tokens');
  }

  reserve(agentId, amountMicros) {
    const id = newId('rsv');
    this.reservations.set(id, { agentId, amountMicros, ts: Date.now() });
    return id;
  }

  release(reservationId) {
    this.reservations.delete(reservationId);
  }

  /**
   * Record one usage event. Idempotent on transactionId: replays return the original event.
   */
  async recordUsage({ transactionId, agentId, model, inputTokens, outputTokens, costMicros, rule, meta = {} }) {
    const existing = this.s.usage.find((u) => u.id === transactionId);
    if (existing) return existing;

    const fromCredit = Math.min(this.s.credit.balanceMicros, costMicros);
    this.s.credit.balanceMicros -= fromCredit;
    if (fromCredit > 0) {
      this.s.creditLedger.push({ id: newId('cl'), ts: new Date().toISOString(), type: 'drawdown', amountMicros: -fromCredit, usageId: transactionId });
    }

    const event = {
      id: transactionId,
      ts: new Date().toISOString(),
      agentId,
      model,
      inputTokens,
      outputTokens,
      costMicros,
      fromCreditMicros: fromCredit,
      owedMicros: costMicros - fromCredit,
      rule,
      settlementId: null,
      meta,
    };
    // Verifiable ledger: each event commits to the previous one. Changing, removing or
    // reordering any past event breaks every hash after it.
    event.prevHash = this.s.usage.at(-1)?.hash ?? GENESIS;
    event.hash = hashEvent(event);
    this.s.usage.push(event);
    this.store.save();

    const user = this.s.user;
    const reports = [];
    if (user.stripeCustomerId) {
      reports.push(
        this.billing
          .reportUsage({ customerId: user.stripeCustomerId, valueMicros: costMicros, identifier: transactionId, timestamp: new Date(event.ts) })
          .catch((e) => this.log('stripe meter event failed', e.message)),
      );
    }
    if (this.metronome) {
      reports.push(this.metronome.ingest(event).catch((e) => this.log('metronome ingest failed', e.message)));
    }
    await Promise.all(reports);
    return event;
  }

  // Recompute the whole chain. Returns the first broken event, if any.
  verify() {
    let prev = GENESIS;
    for (let i = 0; i < this.s.usage.length; i++) {
      const u = this.s.usage[i];
      if (u.prevHash !== prev || hashEvent(u) !== u.hash) {
        return { valid: false, events: this.s.usage.length, brokenAt: i, eventId: u.id };
      }
      prev = u.hash;
    }
    return { valid: true, events: this.s.usage.length, headHash: prev };
  }

  addCredit(amountMicros, source) {
    this.s.credit.balanceMicros += amountMicros;
    this.s.creditLedger.push({ id: newId('cl'), ts: new Date().toISOString(), type: 'grant', amountMicros, source });
    this.store.save();
  }

  owedUnsettledMicros() {
    return this.s.usage.filter((u) => !u.settlementId).reduce((a, u) => a + u.owedMicros, 0);
  }

  // Mark everything owed so far as settled by a paid invoice.
  settle({ stripeInvoiceId, amountPaidMicros, reason }) {
    if (this.s.settlements.some((x) => x.stripeInvoiceId === stripeInvoiceId)) return null;
    const settlement = {
      id: newId('stl'),
      ts: new Date().toISOString(),
      stripeInvoiceId,
      amountPaidMicros,
      reason,
      usageIds: [],
    };
    for (const u of this.s.usage) {
      if (!u.settlementId) {
        u.settlementId = settlement.id;
        settlement.usageIds.push(u.id);
      }
    }
    this.s.settlements.push(settlement);
    this.store.save();
    return settlement;
  }

  summary(now = new Date()) {
    const month = startOfUtcMonth(now);
    const day = startOfUtcDay(now);
    const monthUsage = this.s.usage.filter((u) => new Date(u.ts) >= month);
    const byModel = {};
    for (const u of monthUsage) {
      const m = (byModel[u.model] ??= { requests: 0, inputTokens: 0, outputTokens: 0, costMicros: 0 });
      m.requests += 1;
      m.inputTokens += u.inputTokens;
      m.outputTokens += u.outputTokens;
      m.costMicros += u.costMicros;
    }
    return {
      creditBalanceMicros: this.s.credit.balanceMicros,
      owedUnsettledMicros: this.owedUnsettledMicros(),
      settlementThresholdMicros: this.s.user.settlementThresholdMicros,
      spentTodayMicros: this.s.usage.filter((u) => new Date(u.ts) >= day).reduce((a, u) => a + u.costMicros, 0),
      spentMonthMicros: monthUsage.reduce((a, u) => a + u.costMicros, 0),
      requestsThisMonth: monthUsage.length,
      byModel,
      settlements: this.s.settlements.slice(-10).reverse(),
    };
  }
}

export const GENESIS = 'agentpay:genesis';

// The fields that make up a usage record. Settlement status is excluded on purpose: it changes
// later, when the card is charged, without changing what was consumed.
export function hashEvent(e) {
  const canonical = JSON.stringify([e.prevHash, e.id, e.ts, e.agentId, e.model, e.inputTokens, e.outputTokens, e.costMicros, e.fromCreditMicros, e.rule]);
  return crypto.createHash('sha256').update(canonical).digest('hex');
}
