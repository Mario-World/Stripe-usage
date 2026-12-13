#!/usr/bin/env node
// End-to-end against the real Stripe sandbox in STRIPE_SECRET_KEY (test mode only).
//
//   npm run vaani:e2e
//
// What is real: customer, card (pm_card_visa), the workspace subscription the Payment Link sells,
// the metered screens item added on activation, the names/tasks subscription with a billing
// threshold, every meter event, the invoice preview, and the month-end invoices Stripe generates
// and charges when the test clock is advanced. Events are read back from Stripe's Events API.
// What is stood in: the click-through on the hosted Payment Link page (needs a browser), so the
// script hands the server the same checkout.session.completed payload with the real ids.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createVaaniServer, loadVaaniConfig } from '../src/vaani/server.js';
import { SAMPLE_SCREENS, SAMPLE_TASKS } from '../src/vaani/samples.js';

const cfg = loadVaaniConfig();
if (!cfg.stripe) throw new Error('Run npm run vaani:setup-stripe first (and set STRIPE_SECRET_KEY).');
if (!cfg.stripe.secretKey.startsWith('sk_test_')) throw new Error('Test keys only.');
cfg.dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vaani-e2e-'));
cfg.pollMs = 2000;
const logs = [];
const ctx = createVaaniServer(cfg, { log: (...a) => logs.push(a.join(' ')) });
const stripe = ctx.billing.stripe;
const srv = await new Promise((r) => { const s = ctx.app.listen(0, () => r(s)); });
const base = `http://127.0.0.1:${srv.address().port}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const step = (s) => console.log(`\n▶ ${s}`);
const j = (m, p, b, h = {}) => fetch(base + p, { method: m, headers: { 'content-type': 'application/json', ...h }, body: b && JSON.stringify(b) }).then(async (r) => { const x = await r.json(); if (!r.ok) throw new Error(`${p}: ${JSON.stringify(x)}`); return x; });
const OWN = { 'x-owner-token': cfg.ownerToken };

try {
  step('Buyer account in Vaani');
  const acct = await j('POST', '/api/accounts', { name: 'Acme Localisation (e2e)', email: 'qa@acme.example', monthlyCapUsd: 100 }, OWN);
  const K = { authorization: `Bearer ${acct.apiKey}` };
  console.log('  signup link:', acct.signupUrl);

  step('Stripe: test clock, customer, card, workspace subscription (what the Payment Link creates)');
  const clock = await stripe.testHelpers.testClocks.create({ frozen_time: Math.floor(Date.now() / 1000), name: 'vaani e2e' });
  const cust = await stripe.customers.create({ email: 'qa@acme.example', name: 'Acme Localisation', address: { line1: '1 Market St', city: 'San Francisco', state: 'CA', postal_code: '94105', country: 'US' }, test_clock: clock.id, payment_method: 'pm_card_visa', invoice_settings: { default_payment_method: 'pm_card_visa' } });
  const pm = (await stripe.customers.listPaymentMethods(cust.id)).data[0].id;
  const sub = await stripe.subscriptions.create({ customer: cust.id, items: [{ price: ctx.billing.ids.workspacePriceId }], default_payment_method: pm, off_session: true });
  // On the hosted Payment Link page the buyer passes 3-D Secure in the browser, which Indian Stripe
  // accounts require for the first, on-session charge. A script can't, so it charges off-session.
  const first = await stripe.invoices.retrieve(sub.latest_invoice);
  console.log(`  first invoice ${first.id}: ${first.status} $${(first.amount_paid / 100).toFixed(2)}`);
  console.log(`  customer ${cust.id} · subscription ${sub.id} · clock ${clock.id}`);
  await ctx.vaani.handleEvent({ id: `evt_local_${Date.now()}`, type: 'checkout.session.completed', data: { object: { mode: 'subscription', client_reference_id: acct.account.id, customer: cust.id, subscription: sub.id } } });
  const a = await j('GET', '/v1/account', null, K);
  console.log('  account status:', a.status);

  step('Work done on phones → meter events to Stripe');
  const s = await j('POST', '/v1/screens', SAMPLE_SCREENS[0], K);
  await j('POST', `/m/api/screens/${s.id}/review`, { decisions: {}, added: [] }, { 'x-worker-id': 'rev_ananya' });
  for (const t of SAMPLE_TASKS.filter((x) => ['translate', 'label_image', 'compare_responses'].includes(x.type))) {
    for (const c of (await j('POST', '/v1/tasks', t, K)).created) {
      const view = await j('GET', `/m/api/tasks/${c.id}`, null, { 'x-worker-id': 'rev_meera' });
      const body = view.response === 'choice' ? { choice: view.options[0] } : { text: 'उत्तर' };
      await j('POST', `/m/api/tasks/${c.id}/complete`, body, { 'x-worker-id': 'rev_meera' });
    }
  }
  const ledger = await j('GET', '/api/ledger', null, OWN);
  console.log(`  ${ledger.events.length} usage events in the hash-chained ledger (valid: ${ledger.chain.valid})`);
  console.log('  (Stripe aggregates meter events in the background; they show up on the month-end invoice below.)');

  step('Upcoming invoices (Stripe preview)');
  const bill = await j('GET', '/v1/billing', null, K);
  for (const p of bill.preview ?? []) console.log(`  ${p.subscription}: $${(p.amountDueCents / 100).toFixed(2)}`, p.lines.map((l) => `${l.description} = ${l.amountCents}`).join(' | '));

  step('Advance the test clock one month → Stripe invoices and charges the card');
  const advance = async (to) => {
    await stripe.testHelpers.testClocks.advance(clock.id, { frozen_time: to });
    for (let i = 0; i < 60; i++) {
      await sleep(3000);
      if ((await stripe.testHelpers.testClocks.retrieve(clock.id)).status === 'ready') return;
    }
    throw new Error('test clock did not finish advancing');
  };
  const cycle = sub.current_period_end ?? sub.items.data[0].current_period_end;
  await advance(cycle + 60); // month end: Stripe drafts the invoices
  await advance(cycle + 3 * 3600); // drafts finalize about an hour later and the card is charged
  const invs = await stripe.invoices.list({ customer: cust.id, limit: 10 });
  for (const inv of invs.data) console.log(`  invoice ${inv.id} ${inv.billing_reason} ${inv.status} $${(inv.amount_paid / 100).toFixed(2)} paid of $${(inv.amount_due / 100).toFixed(2)}`);

  step('Events read back from Stripe (no public webhook URL needed)');
  await sleep(6000);
  const evs = await j('GET', '/api/stripe/events', null, OWN);
  for (const e of evs.slice(0, 10)) console.log(`  ${e.type.padEnd(28)} ${e.id}`);
  const after = await j('GET', '/v1/billing', null, K);
  console.log(`  Vaani recorded ${after.invoices.length} invoice(s):`, after.invoices.map((x) => `${x.kind} ${x.status} $${(x.amountCents / 100).toFixed(2)}`).join(', '));

  step('Worker payouts');
  await sleep(500);
  console.log('  ', JSON.stringify(await j('GET', '/m/api/payouts', null, { 'x-worker-id': 'rev_meera' })));
  console.log('  ', JSON.stringify(await j('POST', '/api/payouts/run', {}, OWN)).slice(0, 300));
} finally {
  ctx.stop();
  srv.close();
  if (logs.length) console.log('\nserver log:\n ', logs.join('\n  '));
}
