// Vaani billing. Two subscriptions per customer:
//   1. Localisation checks: metered, VOLUME-tiered price, invoiced once a month. Started from
//      a Stripe Payment Link (the customer signs up and saves a card on Stripe's page).
//   2. Name pronunciations: metered per name, with a BILLING THRESHOLD, so the card is charged
//      whenever $20 of names add up, and the rest at month end.
// Splitting them keeps the threshold invoice from resetting the screens' volume tier mid-month.
import { makeStripe } from './stripe-client.js';
import { newId } from '../store.js';
import { METERS, screensAmountCents, screenTierFor, NAME_LIBRARY_CENTS, NAME_CUSTOM_CENTS, WORKSPACE_CENTS } from './pricing.js';

// Optional mirror of every usage event to Metronome (same transaction id as the Stripe meter
// identifier), so Metronome commits/credits can run on the same stream.
export class MetronomeMirror {
  constructor({ apiKey, baseUrl = 'https://api.metronome.com' }) {
    this.apiKey = apiKey;
    this.baseUrl = baseUrl;
  }

  async ingest({ accountId, meter, value, identifier, ts }) {
    const res = await fetch(`${this.baseUrl}/v1/ingest`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify([{ transaction_id: identifier, customer_id: accountId, event_type: METERS[meter].eventName, timestamp: ts, properties: { value } }]),
    });
    if (!res.ok) throw new Error(`Metronome ingest ${res.status}`);
  }
}

export class VaaniStripe {
  constructor({ secretKey, webhookSecret, ids, publicUrl }) {
    this.stripe = makeStripe(secretKey);
    this.webhookSecret = webhookSecret;
    this.ids = ids; // from scripts/vaani-setup-stripe.js
    this.publicUrl = publicUrl;
    this.mode = 'stripe';
  }

  signupUrl({ accountId, email }) {
    const u = new URL(this.ids.paymentLinkUrl);
    u.searchParams.set('client_reference_id', accountId);
    if (email) u.searchParams.set('prefilled_email', email);
    return u.toString();
  }

  async activate({ session, namesThresholdCents }) {
    const sub = await this.stripe.subscriptions.retrieve(session.subscription);
    // The Payment Link sold the flat workspace plan; put the metered, volume-tiered screens price on it.
    if (!sub.items.data.some((i) => i.price.id === this.ids.screensPriceId)) {
      await this.stripe.subscriptionItems.create({ subscription: sub.id, price: this.ids.screensPriceId });
    }
    const paymentMethod = typeof sub.default_payment_method === 'string' ? sub.default_payment_method : sub.default_payment_method?.id;
    const names = await this.stripe.subscriptions.create({
      customer: session.customer,
      items: [{ price: this.ids.namesPriceId }, { price: this.ids.customNamesPriceId }, { price: this.ids.tasksPriceId }],
      default_payment_method: paymentMethod,
      billing_thresholds: { amount_gte: namesThresholdCents, reset_billing_cycle_anchor: false },
      metadata: { vaani: 'names' },
    });
    return { customerId: session.customer, screensSubscriptionId: sub.id, namesSubscriptionId: names.id };
  }

  async setNamesThreshold({ subscriptionId, amountCents }) {
    await this.stripe.subscriptions.update(subscriptionId, { billing_thresholds: { amount_gte: amountCents, reset_billing_cycle_anchor: false } });
  }

  async reportUsage({ customerId, meter, value = 1, identifier, timestamp = new Date() }) {
    await this.stripe.billing.meterEvents.create({
      event_name: METERS[meter].eventName,
      identifier,
      timestamp: Math.floor(timestamp.getTime() / 1000),
      payload: { stripe_customer_id: customerId, value: String(value) },
    });
  }

  // A disputed pronunciation is taken off the bill (Stripe allows cancelling within 24h;
  // after that we issue a credit note on the invoice instead).
  async cancelUsage({ meter, identifier }) {
    await this.stripe.billing.meterEventAdjustments.create({ event_name: METERS[meter].eventName, type: 'cancel', cancel: { identifier } });
  }

  async preview({ customerId, subscriptionIds }) {
    const out = [];
    for (const subscription of subscriptionIds.filter(Boolean)) {
      const inv = await this.stripe.invoices.createPreview({ customer: customerId, subscription });
      out.push({ subscription, amountDueCents: inv.amount_due, lines: inv.lines.data.map((l) => ({ description: l.description, amountCents: l.amount })) });
    }
    return out;
  }

  constructEvent(raw, sig) {
    return this.stripe.webhooks.constructEvent(raw, sig, this.webhookSecret);
  }

  // Website simulation: what a buyer's Payment Link checkout creates, made through the API on a
  // test clock (card pm_card_visa, charged off-session since a script can't pass 3-D Secure).
  async demoSignup({ accountId, email, name }) {
    const clock = await this.stripe.testHelpers.testClocks.create({ frozen_time: Math.floor(Date.now() / 1000), name: 'mobers simulation' });
    const cust = await this.stripe.customers.create({
      email, name, test_clock: clock.id, payment_method: 'pm_card_visa',
      invoice_settings: { default_payment_method: 'pm_card_visa' },
      address: { line1: 'Torstraße 1', city: 'Berlin', postal_code: '10119', country: 'DE' },
    });
    const pm = (await this.stripe.customers.listPaymentMethods(cust.id)).data[0].id;
    const sub = await this.stripe.subscriptions.create({ customer: cust.id, items: [{ price: this.ids.workspacePriceId }], default_payment_method: pm, off_session: true });
    return { clockId: clock.id, event: { id: `evt_sim_${sub.id}`, type: 'checkout.session.completed', data: { object: { mode: 'subscription', client_reference_id: accountId, customer: cust.id, subscription: sub.id } } } };
  }

  // Advance the customer's test clock past the period end; Stripe drafts, finalizes and charges
  // the invoices, and the events arrive through the poller or webhook.
  async demoCloseMonth({ clockId, subscriptionId }) {
    const sub = await this.stripe.subscriptions.retrieve(subscriptionId);
    const end = sub.current_period_end ?? sub.items.data[0].current_period_end;
    const wait = async () => {
      for (let i = 0; i < 80; i++) {
        await new Promise((r) => setTimeout(r, 3000));
        if ((await this.stripe.testHelpers.testClocks.retrieve(clockId)).status === 'ready') return;
      }
    };
    await this.stripe.testHelpers.testClocks.advance(clockId, { frozen_time: end + 60 });
    await wait();
    await this.stripe.testHelpers.testClocks.advance(clockId, { frozen_time: end + 3 * 3600 });
    await wait();
  }

  // No public URL for webhooks (local dev, sandboxes): read the same events from the Events API.
  // Every event still goes through handleEvent, which de-duplicates by event id.
  async pollEvents(sinceUnix) {
    const types = ['checkout.session.completed', 'invoice.paid', 'invoice.payment_failed', 'account.updated'];
    const res = await this.stripe.events.list({ created: { gt: sinceUnix }, types, limit: 100 });
    return res.data.reverse(); // oldest first
  }
}

// Offline stand-in with the same interface, Stripe-shaped webhook events, and hosted pages at
// /mock/... It applies volume tiers, the threshold and month-end invoicing the way the real
// plan does, so the product demos end to end with no keys and no network.
export class VaaniMock {
  constructor({ publicUrl, store, emit }) {
    this.publicUrl = publicUrl;
    this.store = store;
    this.emit = emit;
    this.mode = 'mock';
    store.state.mock ??= { customers: {}, subs: {}, invoices: {} };
  }

  get m() {
    return this.store.state.mock;
  }

  signupUrl({ accountId, email }) {
    return `${this.publicUrl}/mock/paylink?client_reference_id=${encodeURIComponent(accountId)}&prefilled_email=${encodeURIComponent(email ?? '')}`;
  }

  // Called by the mock Payment Link page.
  async completePaymentLink({ accountId, email, card }) {
    const customerId = newId('cus_mock');
    this.m.customers[customerId] = { id: customerId, email, card: card.slice(-4), declines: card === '4000000000000341' };
    const subId = newId('sub_mock');
    this.m.subs[subId] = { id: subId, customer: customerId, kind: 'screens', usage: { screens: 0 } };
    this.store.save();
    await this.emit({
      id: newId('evt_mock'),
      type: 'checkout.session.completed',
      data: { object: { id: newId('cs_mock'), mode: 'subscription', customer: customerId, subscription: subId, client_reference_id: accountId, customer_details: { email } } },
    });
  }

  async demoSignup({ accountId, email }) {
    await this.completePaymentLink({ accountId, email, card: '4242424242424242' });
    return { event: null };
  }

  async activate({ session, namesThresholdCents }) {
    const namesId = newId('sub_mock');
    this.m.subs[namesId] = { id: namesId, customer: session.customer, kind: 'names', usage: { names: 0, customNames: 0, tasks: 0 }, thresholdCents: namesThresholdCents };
    this.store.save();
    return { customerId: session.customer, screensSubscriptionId: session.subscription, namesSubscriptionId: namesId };
  }

  async setNamesThreshold({ subscriptionId, amountCents }) {
    this.m.subs[subscriptionId].thresholdCents = amountCents;
    this.store.save();
  }

  subFor(customerId, meter) {
    const kind = meter === 'screens' ? 'screens' : 'names';
    return Object.values(this.m.subs).find((s) => s.customer === customerId && s.kind === kind);
  }

  static amountFor(sub) {
    if (sub.kind === 'screens') return screensAmountCents(sub.usage.screens);
    return sub.usage.names * NAME_LIBRARY_CENTS + sub.usage.customNames * NAME_CUSTOM_CENTS + (sub.usage.tasks ?? 0);
  }

  async reportUsage({ customerId, meter, value = 1, identifier }) {
    const sub = this.subFor(customerId, meter);
    if (!sub) return;
    sub.usage[meter] += value;
    (sub.events ??= {})[identifier] = { meter, value };
    this.store.save();
    if (sub.kind === 'names' && sub.thresholdCents && VaaniMock.amountFor(sub) >= sub.thresholdCents) {
      await this.invoice(sub, 'subscription_threshold');
    }
  }

  async cancelUsage({ meter, identifier }) {
    for (const sub of Object.values(this.m.subs)) {
      const e = sub.events?.[identifier];
      if (e && e.meter === meter && !e.cancelled) {
        e.cancelled = true;
        sub.usage[meter] = Math.max(0, sub.usage[meter] - e.value);
        this.store.save();
        return true;
      }
    }
    return false;
  }

  invoiceLines(sub) {
    if (sub.kind === 'screens') {
      const n = sub.usage.screens;
      const t = screenTierFor(Math.max(n, 1));
      return [
        { description: 'Workspace (monthly)', amountCents: WORKSPACE_CENTS, quantity: 1 },
        { description: `${n} translated screens checked × $${(t.unitCents / 100).toFixed(2)} (volume tier ${t.index + 1})`, amountCents: screensAmountCents(n), quantity: n },
      ].filter((l) => l.quantity > 0);
    }
    return [
      { description: `${sub.usage.names} name pronunciations × $${(NAME_LIBRARY_CENTS / 100).toFixed(2)}`, amountCents: sub.usage.names * NAME_LIBRARY_CENTS, quantity: sub.usage.names },
      { description: `${sub.usage.customNames} custom recordings × $${(NAME_CUSTOM_CENTS / 100).toFixed(2)}`, amountCents: sub.usage.customNames * NAME_CUSTOM_CENTS, quantity: sub.usage.customNames },
      { description: `Language tasks (rate card)`, amountCents: sub.usage.tasks ?? 0, quantity: sub.usage.tasks ?? 0 },
    ].filter((l) => l.quantity > 0);
  }

  async invoice(sub, reason) {
    const lines = this.invoiceLines(sub);
    const amount = lines.reduce((a, l) => a + l.amountCents, 0);
    if (!amount) return null;
    const cust = this.m.customers[sub.customer];
    const inv = { id: newId('in_mock'), customer: sub.customer, subscription: sub.id, billing_reason: reason, amount_due: amount, amount_paid: 0, lines, status: 'open' };
    this.m.invoices[inv.id] = inv;
    for (const k of Object.keys(sub.usage)) sub.usage[k] = 0;
    this.store.save();
    if (cust.declines) {
      await this.emit({ id: newId('evt_mock'), type: 'invoice.payment_failed', data: { object: inv } });
    } else {
      inv.status = 'paid';
      inv.amount_paid = amount;
      await this.emit({ id: newId('evt_mock'), type: 'invoice.paid', data: { object: inv } });
    }
    return inv;
  }

  // Simulates the billing period ending (Stripe would do this on its own; in a sandbox you'd
  // use a test clock).
  async closeMonth(customerId) {
    const out = [];
    for (const sub of Object.values(this.m.subs).filter((s) => s.customer === customerId)) {
      const inv = await this.invoice(sub, 'subscription_cycle');
      if (inv) out.push(inv);
    }
    return out;
  }

  async preview({ customerId }) {
    return Object.values(this.m.subs)
      .filter((s) => s.customer === customerId)
      .map((s) => ({ subscription: s.id, kind: s.kind, amountDueCents: VaaniMock.amountFor(s), lines: this.invoiceLines(s), thresholdCents: s.thresholdCents ?? null }));
  }

  constructEvent(raw) {
    return JSON.parse(raw.toString());
  }
}
