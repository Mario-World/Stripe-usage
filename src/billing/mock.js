// Offline stand-in for Stripe with the same interface as StripeBilling. It keeps its own
// meter totals, applies the billing threshold and credit grants the way the real plan does,
// and delivers the same webhook event shapes, so the whole product runs end to end with no
// network and no keys. Hosted pages are served at /mock/... by the server.
import { newId } from '../store.js';

export class MockBilling {
  constructor({ publicUrl, emit, store }) {
    this.publicUrl = publicUrl;
    this.emit = emit; // (event) => Promise<void>; set by the server to its webhook handler
    this.store = store;
    this.mode = 'mock';
    store.state.mock ??= { customers: {}, sessions: {}, invoices: {}, subs: {} };
  }

  get m() {
    return this.store.state.mock;
  }

  async ensureCustomer({ name, email, metadata }) {
    const id = newId('cus_mock');
    this.m.customers[id] = { id, name, email, metadata, meterMicros: 0, creditCents: 0, pm: null };
    this.store.save();
    return id;
  }

  async ensureClientCustomer({ name, email, clientId }) {
    return this.ensureCustomer({ name, email, metadata: { agentpay_client_id: clientId } });
  }

  async createSetupCheckout({ customerId }) {
    const id = newId('cs_mock');
    this.m.sessions[id] = { id, mode: 'setup', customer: customerId, status: 'open', metadata: { agentpay_kind: 'card_setup' } };
    this.store.save();
    return { id, url: `${this.publicUrl}/mock/checkout/${id}` };
  }

  async createTopupCheckout({ customerId, amountCents }) {
    const id = newId('cs_mock');
    this.m.sessions[id] = {
      id, mode: 'payment', customer: customerId, status: 'open', amount_total: amountCents,
      metadata: { agentpay_kind: 'topup', amount_cents: String(amountCents) },
    };
    this.store.save();
    return { id, url: `${this.publicUrl}/mock/checkout/${id}` };
  }

  getSession(id) {
    return this.m.sessions[id];
  }

  // Called by the mock hosted Checkout page when the user "pays" with a test card.
  async completeCheckout(id, { card = '4242424242424242' } = {}) {
    const s = this.m.sessions[id];
    if (!s || s.status !== 'open') throw new Error('Checkout session is not open');
    s.status = 'complete';
    const cust = this.m.customers[s.customer];
    cust.pm = { id: newId('pm_mock'), last4: card.slice(-4), declines: card === '4000000000000341' };
    if (s.mode === 'setup') s.setup_intent = newId('seti_mock');
    this.store.save();
    await this.emit({
      id: newId('evt_mock'),
      type: 'checkout.session.completed',
      data: { object: { id: s.id, mode: s.mode, customer: s.customer, setup_intent: s.setup_intent ?? null, amount_total: s.amount_total ?? null, metadata: s.metadata, payment_status: s.mode === 'payment' ? 'paid' : 'no_payment_required' } },
    });
  }

  async activateMeteredPlan({ customerId, thresholdCents }) {
    const cust = this.m.customers[customerId];
    const subscriptionId = newId('sub_mock');
    this.m.subs[subscriptionId] = { id: subscriptionId, customer: customerId, thresholdCents };
    this.store.save();
    return { paymentMethod: cust.pm?.id ?? null, subscriptionId };
  }

  async grantCredit({ customerId, amountCents }) {
    this.m.customers[customerId].creditCents += amountCents;
    this.store.save();
    return newId('credgr_mock');
  }

  async reportUsage({ customerId, valueMicros }) {
    const cust = this.m.customers[customerId];
    if (!cust) return;
    cust.meterMicros += valueMicros;
    this.store.save();
    const sub = Object.values(this.m.subs).find((x) => x.customer === customerId);
    if (!sub) return;
    // Billing threshold: compare accrued usage (after credit) to amount_gte.
    const usageCents = Math.round(cust.meterMicros / 10_000);
    const dueCents = Math.max(0, usageCents - cust.creditCents);
    if (dueCents >= sub.thresholdCents) {
      const creditUsed = Math.min(cust.creditCents, usageCents);
      cust.creditCents -= creditUsed;
      cust.meterMicros = 0;
      const inv = {
        id: newId('in_mock'), customer: customerId, subscription: sub.id, billing_reason: 'subscription_threshold',
        amount_due: dueCents, amount_paid: 0, status: 'open',
      };
      this.m.invoices[inv.id] = inv;
      this.store.save();
      // Charge the saved card off-session, as Stripe would.
      setImmediate(async () => {
        if (cust.pm?.declines) {
          inv.status = 'open';
          await this.emit({ id: newId('evt_mock'), type: 'invoice.payment_failed', data: { object: inv } });
        } else {
          inv.status = 'paid';
          inv.amount_paid = inv.amount_due;
          await this.emit({ id: newId('evt_mock'), type: 'invoice.paid', data: { object: inv } });
        }
        this.store.save();
      });
    }
  }

  async previewUpcoming({ customerId, subscriptionId }) {
    if (!subscriptionId) return null;
    const cust = this.m.customers[customerId];
    const usageCents = Math.round(cust.meterMicros / 10_000);
    return { amountDueCents: Math.max(0, usageCents - cust.creditCents), totalCents: usageCents, periodEnd: null };
  }

  async createClientInvoice({ customerId, lines, metadata }) {
    const amount = lines.reduce((a, l) => a + l.amountCents, 0);
    const id = newId('in_mock');
    this.m.invoices[id] = { id, customer: customerId, lines, metadata, amount_due: amount, amount_paid: 0, status: 'open', billing_reason: 'manual' };
    this.store.save();
    return { id, hostedUrl: `${this.publicUrl}/mock/invoice/${id}`, amountCents: amount, status: 'open' };
  }

  getInvoice(id) {
    return this.m.invoices[id];
  }

  // Called by the mock hosted invoice page when the client pays.
  async payClientInvoice(id) {
    const inv = this.m.invoices[id];
    if (!inv || inv.status !== 'open') throw new Error('Invoice is not open');
    inv.status = 'paid';
    inv.amount_paid = inv.amount_due;
    this.store.save();
    await this.emit({ id: newId('evt_mock'), type: 'invoice.paid', data: { object: inv } });
  }

  constructEvent(rawBody) {
    return JSON.parse(rawBody.toString());
  }

  async retrieveCheckoutSession(id) {
    return this.m.sessions[id];
  }
}
