// Paying workers for tasks.
//
// Per-task amounts are cents, far too small to transfer one by one, so earnings add up in
// the ledger and are paid out in a batch once a worker is owed at least PAYOUT_MIN_CENTS.
//
// StripeConnectPayouts: each worker gets a Stripe Express account, onboarded on Stripe's own
//   mobile-friendly pages (ID, bank details, tax form: nothing for us to build or store), and
//   is paid with a Transfer. Needs Connect switched on for the platform account.
// LedgerPayouts: no Connect. Earnings are recorded and the vendor pays them by its own payroll;
//   the phone shows exactly what is owed.
import { newId } from '../store.js';

export const PAYOUT_MIN_CENTS = 100; // batch: no transfer under $1

function owedCents(s, workerId) {
  const earned = s.earnings.filter((e) => e.workerId === workerId).reduce((a, e) => a + e.cents, 0);
  const paid = (s.payouts ?? []).filter((p) => p.workerId === workerId && p.status !== 'failed').reduce((a, p) => a + p.cents, 0);
  return earned - paid;
}

class BasePayouts {
  constructor({ store, publicUrl, log = console.log }) {
    this.store = store;
    this.publicUrl = publicUrl;
    this.log = log;
  }
  get s() {
    this.store.state.payouts ??= [];
    return this.store.state;
  }
  status(worker) {
    return {
      mode: this.mode,
      owedCents: owedCents(this.s, worker.id),
      minCents: PAYOUT_MIN_CENTS,
      paidOut: this.s.payouts.filter((p) => p.workerId === worker.id).slice(-10).reverse(),
      connected: Boolean(worker.stripeAccountId),
      payoutsEnabled: Boolean(worker.payoutsEnabled),
    };
  }
  onAccountUpdated() {}
}

export class LedgerPayouts extends BasePayouts {
  mode = 'ledger';
  async onboard() {
    const e = new Error('Payouts through Stripe are not switched on for this platform yet. Your vendor pays what you are owed at month end.');
    e.status = 409;
    e.code = 'payouts_not_available';
    throw e;
  }
  async run() {
    return { mode: this.mode, paid: [], note: 'Connect is off: pay the owed amounts by payroll.', owed: this.s.reviewers.map((w) => ({ workerId: w.id, owedCents: owedCents(this.s, w.id) })).filter((x) => x.owedCents > 0) };
  }
}

export class StripeConnectPayouts extends BasePayouts {
  mode = 'stripe_connect';
  constructor({ stripe, currency = 'usd', platformCountry, ...rest }) {
    super(rest);
    this.stripe = stripe;
    this.currency = currency;
    this.platformCountry = platformCountry;
  }

  // Listing connected accounts works even with Connect off, so there is no side-effect-free test:
  // the operator says Connect is on (STRIPE_CONNECT=on), and onboarding reports clearly if it isn't.
  static async detect(stripe, enabled) {
    if (!enabled) return { ok: false, reason: 'STRIPE_CONNECT is not on. Enable Connect in the Stripe dashboard, then set STRIPE_CONNECT=on' };
    const me = await stripe.accounts.retrieve();
    return { ok: true, country: me.country };
  }

  async onboard(worker, opts) {
    try {
      return await this.#onboard(worker, opts);
    } catch (e) {
      if (/signed up for Connect|Connect/i.test(e.message) && e.type === 'StripeInvalidRequestError') {
        const err = new Error('Stripe Connect is not switched on for this platform yet, so payouts go through your vendor for now.');
        err.status = 409;
        err.code = 'connect_not_enabled';
        throw err;
      }
      throw e;
    }
  }

  async #onboard(worker, { country, email } = {}) {
    if (!worker.stripeAccountId) {
      const cc = String(country ?? 'IN').toUpperCase();
      const acct = await this.stripe.accounts.create({
        type: 'express',
        country: cc,
        email: email || undefined,
        capabilities: { transfers: { requested: true } },
        business_type: 'individual',
        // Workers abroad from the platform receive transfers only (cross-border payouts).
        ...(cc !== this.platformCountry ? { tos_acceptance: { service_agreement: 'recipient' } } : {}),
        metadata: { vaani_worker: worker.id },
      });
      worker.stripeAccountId = acct.id;
      this.store.save();
    }
    const link = await this.stripe.accountLinks.create({
      account: worker.stripeAccountId,
      type: 'account_onboarding',
      refresh_url: `${this.publicUrl}/m#/earnings`,
      return_url: `${this.publicUrl}/m#/earnings`,
    });
    return { url: link.url };
  }

  onAccountUpdated(acct) {
    const w = this.s.reviewers.find((x) => x.stripeAccountId === acct.id);
    if (w) w.payoutsEnabled = Boolean(acct.payouts_enabled && acct.capabilities?.transfers === 'active');
  }

  // Batch-pay everyone owed at least the minimum. Idempotency keys make a retry safe.
  async run() {
    const paid = [];
    for (const w of this.s.reviewers.filter((x) => x.stripeAccountId)) {
      const cents = owedCents(this.s, w.id);
      if (cents < PAYOUT_MIN_CENTS) continue;
      const p = { id: newId('po'), workerId: w.id, cents, currency: this.currency, status: 'pending', ts: new Date().toISOString() };
      this.s.payouts.push(p);
      try {
        const t = await this.stripe.transfers.create(
          { amount: cents, currency: this.currency, destination: w.stripeAccountId, description: `Vaani tasks for ${w.name}`, metadata: { vaani_payout: p.id } },
          { idempotencyKey: p.id },
        );
        Object.assign(p, { status: 'paid', transferId: t.id });
      } catch (e) {
        Object.assign(p, { status: 'failed', error: e.message });
        this.log('payout failed', w.id, e.message);
      }
      paid.push(p);
    }
    this.store.save();
    return { mode: this.mode, paid };
  }
}
