// One-time Stripe sandbox setup: creates the Billing Meter and the metered price AgentPay
// reports usage to, and saves their ids to data/stripe-config.json.
// Usage: STRIPE_SECRET_KEY=sk_test_... npm run setup:stripe
import fs from 'node:fs';
import path from 'node:path';
import Stripe from 'stripe';

const key = process.env.STRIPE_SECRET_KEY;
if (!key?.startsWith('sk_test_')) {
  console.error('Set STRIPE_SECRET_KEY to a sandbox (sk_test_...) key.');
  process.exit(1);
}
const stripe = new Stripe(key);
const eventName = process.env.STRIPE_METER_EVENT_NAME ?? 'agentpay_ai_usage';

const existing = (await stripe.billing.meters.list({ limit: 100 })).data.find((m) => m.event_name === eventName && m.status === 'active');
const meter =
  existing ??
  (await stripe.billing.meters.create({
    display_name: 'AgentPay AI usage (micro-dollars)',
    event_name: eventName,
    default_aggregation: { formula: 'sum' },
    customer_mapping: { type: 'by_id', event_payload_key: 'stripe_customer_id' },
    value_settings: { event_payload_key: 'value' },
  }));

const product = await stripe.products.create({ name: 'AgentPay metered AI usage', description: 'AI tokens used by your agents, metered per request.' });
// One meter unit = 1 micro-dollar = 0.0001 cents.
const price = await stripe.prices.create({
  product: product.id,
  currency: 'usd',
  billing_scheme: 'per_unit',
  unit_amount_decimal: '0.0001',
  recurring: { interval: 'month', usage_type: 'metered', meter: meter.id },
  nickname: 'AI usage per micro-dollar',
});

const out = { meterId: meter.id, meterEventName: eventName, productId: product.id, usagePriceId: price.id };
fs.mkdirSync('data', { recursive: true });
fs.writeFileSync(path.join('data', 'stripe-config.json'), JSON.stringify(out, null, 2));
console.log('Stripe sandbox ready:', out);
console.log('Next: stripe listen --forward-to localhost:4242/webhooks/stripe  (copy the whsec_ into STRIPE_WEBHOOK_SECRET)');
