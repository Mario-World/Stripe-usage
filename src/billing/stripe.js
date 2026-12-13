// Real Stripe adapter. Uses:
//  - Billing Meters + a metered price          (every AI request = one meter event, value in µUSD)
//  - Subscription billing threshold (amount_gte) (small charges add up; card charged once at $X)
//  - Checkout in setup mode                     (save the card once, never re-authenticate per $0.001)
//  - Checkout payment mode + Billing credit grants (prepaid top-ups)
//  - Invoicing (send_invoice)                   (bill your own clients for hours / tasks)
//  - Webhooks                                   (settle the ledger, mark client invoices paid)
import Stripe from 'stripe';

export class StripeBilling {
  constructor({ secretKey, webhookSecret, meterEventName, usagePriceId, publicUrl }) {
    this.stripe = new Stripe(secretKey);
    this.webhookSecret = webhookSecret;
    this.meterEventName = meterEventName;
    this.usagePriceId = usagePriceId;
    this.publicUrl = publicUrl;
    this.mode = 'stripe';
  }

  async ensureCustomer({ name, email, metadata }) {
    const c = await this.stripe.customers.create({ name, email, metadata });
    return c.id;
  }

  async createSetupCheckout({ customerId }) {
    const session = await this.stripe.checkout.sessions.create({
      mode: 'setup',
      customer: customerId,
      currency: 'usd',
      success_url: `${this.publicUrl}/?setup=done`,
      cancel_url: `${this.publicUrl}/?setup=cancelled`,
      metadata: { agentpay_kind: 'card_setup' },
    });
    return { id: session.id, url: session.url };
  }

  async createTopupCheckout({ customerId, amountCents }) {
    const session = await this.stripe.checkout.sessions.create({
      mode: 'payment',
      customer: customerId,
      line_items: [
        {
          quantity: 1,
          price_data: {
            currency: 'usd',
            unit_amount: amountCents,
            product_data: { name: 'AgentPay prepaid AI credit' },
          },
        },
      ],
      payment_intent_data: { setup_future_usage: 'off_session' },
      success_url: `${this.publicUrl}/?topup=done`,
      cancel_url: `${this.publicUrl}/?topup=cancelled`,
      metadata: { agentpay_kind: 'topup', amount_cents: String(amountCents) },
    });
    return { id: session.id, url: session.url };
  }

  // After setup-mode Checkout completes: make the saved card the default and start the
  // metered subscription that invoices whenever usage reaches the threshold.
  async activateMeteredPlan({ customerId, setupIntentId, thresholdCents }) {
    const si = await this.stripe.setupIntents.retrieve(setupIntentId);
    const paymentMethod = typeof si.payment_method === 'string' ? si.payment_method : si.payment_method?.id;
    await this.stripe.customers.update(customerId, { invoice_settings: { default_payment_method: paymentMethod } });
    const sub = await this.stripe.subscriptions.create({
      customer: customerId,
      items: [{ price: this.usagePriceId }],
      default_payment_method: paymentMethod,
      billing_thresholds: { amount_gte: thresholdCents, reset_billing_cycle_anchor: false },
      metadata: { agentpay: 'ai_usage' },
    });
    return { paymentMethod, subscriptionId: sub.id };
  }

  async grantCredit({ customerId, amountCents, name }) {
    const grant = await this.stripe.billing.creditGrants.create({
      customer: customerId,
      name,
      category: 'paid',
      amount: { type: 'monetary', monetary: { currency: 'usd', value: amountCents } },
      applicability_config: { scope: { price_type: 'metered' } },
    });
    return grant.id;
  }

  async reportUsage({ customerId, valueMicros, identifier, timestamp }) {
    await this.stripe.billing.meterEvents.create({
      event_name: this.meterEventName,
      identifier, // Stripe de-duplicates on this, so retries can't double-bill
      timestamp: Math.floor(timestamp.getTime() / 1000),
      payload: { stripe_customer_id: customerId, value: String(valueMicros) },
    });
  }

  async previewUpcoming({ customerId, subscriptionId }) {
    if (!subscriptionId) return null;
    const inv = await this.stripe.invoices.createPreview({ customer: customerId, subscription: subscriptionId });
    return { amountDueCents: inv.amount_due, totalCents: inv.total, periodEnd: inv.period_end };
  }

  async ensureClientCustomer({ name, email, clientId }) {
    const c = await this.stripe.customers.create({ name, email, metadata: { agentpay_client_id: clientId } });
    return c.id;
  }

  // One invoice line per work log, so the client sees exactly what they're paying for.
  async createClientInvoice({ customerId, lines, daysUntilDue = 7, metadata, footer }) {
    const invoice = await this.stripe.invoices.create({
      customer: customerId,
      collection_method: 'send_invoice',
      days_until_due: daysUntilDue,
      auto_advance: false,
      pending_invoice_items_behavior: 'exclude',
      metadata,
      footer,
    });
    for (const line of lines) {
      await this.stripe.invoiceItems.create({
        customer: customerId,
        invoice: invoice.id,
        currency: 'usd',
        amount: line.amountCents,
        description: line.description,
        metadata: line.metadata,
      });
    }
    const finalized = await this.stripe.invoices.finalizeInvoice(invoice.id);
    await this.stripe.invoices.sendInvoice(invoice.id);
    return { id: finalized.id, hostedUrl: finalized.hosted_invoice_url, amountCents: finalized.amount_due, status: finalized.status };
  }

  constructEvent(rawBody, signature) {
    return this.stripe.webhooks.constructEvent(rawBody, signature, this.webhookSecret);
  }

  async retrieveCheckoutSession(id) {
    return this.stripe.checkout.sessions.retrieve(id);
  }
}
