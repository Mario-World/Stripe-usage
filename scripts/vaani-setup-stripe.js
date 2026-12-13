#!/usr/bin/env node
// Creates (or finds) everything Vaani bills with, in the Stripe account behind STRIPE_SECRET_KEY,
// and writes the ids to data/vaani-stripe.json. Safe to run again: it looks things up first.
//
//   npm run vaani:setup-stripe
//
// Billing meters (one per product) → metered USD prices → a Payment Link for signing up.
// Buyers abroad pay in USD by card; the Payment Link collects the billing address that
// export-of-services payments from an Indian Stripe account need.
import fs from 'node:fs';
import path from 'node:path';
import { makeStripe } from '../src/vaani/stripe-client.js';
import { METERS, SCREEN_TIERS, NAME_LIBRARY_CENTS, NAME_CUSTOM_CENTS, WORKSPACE_CENTS } from '../src/vaani/pricing.js';

const key = process.env.STRIPE_SECRET_KEY;
if (!key) {
  console.error('Set STRIPE_SECRET_KEY (in .env) first.');
  process.exit(1);
}
if (!key.startsWith('sk_test_') && !process.argv.includes('--live')) {
  console.error('Refusing to run against a live key without --live.');
  process.exit(1);
}
const stripe = makeStripe(key);
const appName = process.env.APP_NAME ?? 'Vaani';
const publicUrl = process.env.PUBLIC_URL ?? 'http://localhost:4343';

async function meter(name, eventName) {
  const all = await stripe.billing.meters.list({ limit: 100, status: 'active' });
  const found = all.data.find((m) => m.event_name === eventName);
  if (found) return found;
  return stripe.billing.meters.create({
    display_name: `${appName} · ${name}`,
    event_name: eventName,
    default_aggregation: { formula: 'sum' },
    customer_mapping: { type: 'by_id', event_payload_key: 'stripe_customer_id' },
    value_settings: { event_payload_key: 'value' },
  });
}

// One product per price, so each invoice line says what it is ("Mobers · Tasks (per cent)").
let allProducts;
async function productFor(lookupKey, name) {
  // products.list, not search: search is eventually consistent and would miss a product made seconds ago.
  allProducts ??= await stripe.products.list({ limit: 100, active: true }).autoPagingToArray({ limit: 1000 });
  const p = allProducts.filter((x) => x.metadata?.mobers_price === lookupKey).sort((x, y) => y.created - x.created)[0];
  if (p) return p.name === name ? p : stripe.products.update(p.id, { name });
  return stripe.products.create({ name, metadata: { mobers_price: lookupKey } });
}

async function price(lookupKey, nickname, meterId, extra) {
  const product = await productFor(lookupKey, `${appName} · ${nickname}`);
  const found = (await stripe.prices.list({ lookup_keys: [lookupKey], limit: 1 })).data[0];
  if (found?.product === product.id) return found;
  // New price on its own product; transfer_lookup_key moves the key off an older price.
  return stripe.prices.create({
    lookup_key: lookupKey,
    transfer_lookup_key: Boolean(found),
    nickname,
    currency: 'usd',
    product: product.id,
    recurring: meterId ? { interval: 'month', usage_type: 'metered', meter: meterId } : { interval: 'month' },
    ...extra,
  });
}

const meters = {};
for (const [k, m] of Object.entries(METERS)) {
  meters[k] = await meter(m.label ?? k, m.eventName);
  console.log(`meter  ${m.eventName.padEnd(24)} ${meters[k].id}`);
}

const screens = await price('vaani_screens_volume', 'Translated screens checked', meters.screens.id, {
  billing_scheme: 'tiered',
  tiers_mode: 'volume',
  tiers: SCREEN_TIERS.map((t) => ({ up_to: t.upTo ?? 'inf', unit_amount: t.unitCents })),
});
const names = await price('vaani_names_library', 'Name pronunciations', meters.names.id, { unit_amount: NAME_LIBRARY_CENTS });
const custom = await price('vaani_names_custom', 'Custom name recordings', meters.customNames.id, { unit_amount: NAME_CUSTOM_CENTS });
// Tasks are metered in cents, so one unit = $0.01 and each task type keeps its own rate.
const tasks = await price('vaani_tasks_cents', 'Tasks (billed per cent of rate card)', meters.tasks.id, { unit_amount: 1 });
// Payment Links can't sell metered prices, so the link sells a flat workspace plan and the server
// adds the metered screens price to that subscription when checkout.session.completed arrives.
const workspace = await price('vaani_workspace_monthly', 'Workspace', null, { unit_amount: WORKSPACE_CENTS });
for (const p of [workspace, screens, names, custom, tasks]) console.log(`price  ${p.lookup_key.padEnd(24)} ${p.id}`);

const idsFile = path.resolve('data', 'vaani-stripe.json');
const prev = fs.existsSync(idsFile) ? JSON.parse(fs.readFileSync(idsFile, 'utf8')) : {};
let link = prev.paymentLinkId ? await stripe.paymentLinks.retrieve(prev.paymentLinkId, { expand: ['line_items'] }).catch(() => null) : null;
const redirect = `${publicUrl}/?signup=done`;
if (!link?.active || link.line_items?.data?.[0]?.price?.id !== workspace.id || link.after_completion?.redirect?.url !== redirect) {
  if (link?.active) await stripe.paymentLinks.update(link.id, { active: false });
  link = await stripe.paymentLinks.create({
    line_items: [{ price: workspace.id, quantity: 1 }],
    billing_address_collection: 'required',
    after_completion: { type: 'redirect', redirect: { url: redirect } },
    metadata: { vaani: 'signup' },
  });
}
console.log(`link   ${link.url}`);

const ids = {
  account: (await stripe.accounts.retrieve()).id,
  meters: Object.fromEntries(Object.entries(meters).map(([k, m]) => [k, m.id])),
  workspacePriceId: workspace.id,
  screensPriceId: screens.id,
  namesPriceId: names.id,
  customNamesPriceId: custom.id,
  tasksPriceId: tasks.id,
  paymentLinkId: link.id,
  paymentLinkUrl: link.url,
};
fs.mkdirSync(path.dirname(idsFile), { recursive: true });
fs.writeFileSync(idsFile, JSON.stringify(ids, null, 2));
console.log(`\nWrote ${idsFile}. Start the server with: npm run vaani`);
