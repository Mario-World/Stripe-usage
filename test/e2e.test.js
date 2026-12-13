// Full product flow over HTTP, in offline mock mode (no network, no keys).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../src/server.js';

let srv, base, ctx;
const OWNER = 'test-owner';
const tick = () => new Promise((r) => setTimeout(r, 30));

before(async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentpay-'));
  ctx = createServer(
    { port: 0, publicUrl: 'http://localhost', dataDir, dbFile: path.join(dataDir, 'db.json'), ownerToken: OWNER, stripe: {}, metronome: null, openrouterKey: null, useClaude: false },
    { log: () => {} },
  );
  await new Promise((r) => (srv = ctx.server.listen(0, r)));
  base = `http://127.0.0.1:${srv.address().port}`;
});
after(() => srv.close());

const owner = (p, body) =>
  fetch(base + '/api' + p, { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', 'x-owner-token': OWNER }, body: body && JSON.stringify(body) }).then(async (r) => ({ status: r.status, body: await r.json() }));
const gw = (key, body, approval) =>
  fetch(base + '/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}`, ...(approval && { 'x-agentpay-approval': approval }) }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, body: await r.json() }));
const chat = (message) => owner('/chat', { message, sessionId: 't' }).then((r) => r.body);
const msg = (content, max_tokens = 256, model = 'openai/gpt-4o-mini') => ({ model, max_tokens, messages: [{ role: 'user', content }] });

test('owner API rejects missing owner session and agent keys', async () => {
  const r = await fetch(base + '/api/overview');
  assert.equal(r.status, 401);
  const { body } = await owner('/agents', { name: 'bot' });
  const r2 = await fetch(base + '/api/approvals/x/approve', { method: 'POST', headers: { authorization: `Bearer ${body.apiKey}` } });
  assert.equal(r2.status, 401);
});

test('earn side: agent logs work, invoice needs approval, client pays, earnings update', async () => {
  await chat('add client Acme Labs at $45/hour');
  await chat('add client LabelCo at $0.08/task');
  let r = await chat('log 3.5 hours for Acme on API docs');
  assert.match(r.reply, /\$157\.50/);
  r = await chat('log 400 tasks for LabelCo on bounding boxes');
  assert.match(r.reply, /\$32\.00/);

  r = await chat('invoice Acme');
  assert.match(r.reply, /Approvals/);
  let o = (await owner('/overview')).body;
  const approval = o.approvals.find((a) => a.kind === 'send_invoice');
  assert.ok(approval, 'invoice is waiting for approval, not sent');
  assert.equal(o.earnings.invoices.length, 0);

  const decided = (await owner(`/approvals/${approval.id}/approve`, {})).body;
  assert.equal(decided.result.amountMicros, 157_500_000);
  const stripeInvoiceId = decided.result.stripeInvoiceId;

  // Client pays on the hosted page → webhook → invoice paid.
  const pay = await fetch(`${base}/mock/invoice/${stripeInvoiceId}/pay`, { method: 'POST', redirect: 'manual' });
  assert.equal(pay.status, 302);
  await tick();
  o = (await owner('/overview')).body;
  assert.equal(o.earnings.paidThisMonthMicros, 157_500_000);
  assert.equal(o.earnings.unbilledMicros, 32_000_000);
});

test('agent cannot change its own limits: proposal becomes an approval', async () => {
  const r = await chat('set a daily cap of $5');
  assert.match(r.reply, /approve/i);
  const o = (await owner('/overview')).body;
  assert.equal(o.mandates[0].dailyCapMicros, 2_000_000, 'unchanged until the owner approves');
  assert.ok(o.approvals.some((a) => a.kind === 'mandate_change'));
});

test('pay side: metered gateway, approvals, caps, credit, threshold settlement, suspension', async () => {
  const { body: created } = await owner('/agents', { name: 'research-bot' });
  const key = created.apiKey;

  // No card yet: usage is still metered locally and allowed within the mandate.
  let r = await gw(key, msg('hello'));
  assert.equal(r.status, 200);
  assert.ok(r.body.agentpay.cost_usd > 0);
  assert.equal(r.body.agentpay.rule, 'OK_within_mandate');

  // Bad key, unknown model
  assert.equal((await gw('ap_live_nope', msg('x'))).status, 401);
  assert.equal((await gw(key, msg('x', 10, 'fake/model'))).status, 400);

  // Above the "ask me" line ($0.05): Opus with 3000 output tokens ≈ $0.063 worst case.
  r = await gw(key, msg('write a long report', 3000, 'anthropic/claude-opus-5-5'));
  assert.equal(r.status, 402);
  assert.equal(r.body.error.code, 'R7_above_approval_threshold');
  const aprId = r.body.error.approval_id;
  // Retrying with an undecided approval is still blocked.
  assert.equal((await gw(key, msg('write a long report', 3000, 'anthropic/claude-opus-5-5'), aprId)).status, 402);
  await owner(`/approvals/${aprId}/approve`, {});
  r = await gw(key, msg('write a long report', 3000, 'anthropic/claude-opus-5-5'), aprId);
  assert.equal(r.status, 200);
  assert.equal(r.body.agentpay.rule, 'R8_human_approved');
  // Single use.
  assert.equal((await gw(key, msg('write a long report', 3000, 'anthropic/claude-opus-5-5'), aprId)).status, 402);

  // Per-request hard cap ($0.25) can't be approved past: clamped instead of overspending.
  r = await gw(key, msg('huge', 100_000, 'anthropic/claude-opus-5-5'));
  assert.equal(r.status, 402); // clamped to fit $0.25, but still above the $0.05 ask line
  assert.ok(r.body.error.worst_case_usd <= 0.25);

  // Save a card via (mock) Checkout setup mode → metered subscription with $5 threshold.
  const setup = (await owner('/card/setup', {})).body;
  const sessionId = setup.url.split('/').pop();
  await fetch(`${base}/mock/checkout/${sessionId}/complete`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'card=4242424242424242', redirect: 'manual' });
  await tick();
  let o = (await owner('/overview')).body;
  assert.equal(o.user.cardOnFile, true);

  // Top up $1 of prepaid credit → usage draws credit first.
  const top = (await owner('/credit/topup', { amountUsd: 1 })).body;
  await fetch(`${base}/mock/checkout/${top.url.split('/').pop()}/complete`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'card=4242424242424242', redirect: 'manual' });
  await tick();
  o = (await owner('/overview')).body;
  assert.equal(o.wallet.creditBalanceMicros, 1_000_000);
  r = await gw(key, msg('uses credit'));
  assert.ok(r.body.agentpay.from_credit_usd > 0);

  // Raise limits (owner) and drive usage past credit + $5 threshold → one card charge.
  const m = o.mandates[0];
  await owner('/mandates', { id: m.id, agentId: '*', approvalAboveUsd: 1, maxPerRequestUsd: 1, dailyCapUsd: 50, monthlyCapUsd: 100 });
  const big = msg('x'.repeat(4000), 20_000, 'anthropic/claude-opus-5-5');
  for (let i = 0; i < 40 && !(await owner('/overview')).body.wallet.settlements.length; i++) {
    r = await gw(key, big);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    await tick();
  }
  o = (await owner('/overview')).body;
  assert.equal(o.wallet.settlements.length, 1, 'card charged exactly once');
  assert.ok(o.wallet.settlements[0].amountPaidMicros >= 5_000_000);
  assert.ok(o.wallet.settlements[0].usageIds.length > 1, 'many requests settled by one charge');
});

test('daily cap holds under a burst of concurrent requests', async () => {
  const o = (await owner('/overview')).body;
  const m = o.mandates[0];
  const { body: created } = await owner('/agents', { name: 'burst-bot' });
  const spentToday = o.wallet.spentTodayMicros;
  const capUsd = (spentToday + 50_000) / 1e6; // only $0.05 left today across all agents
  await owner('/mandates', { id: m.id, agentId: '*', approvalAboveUsd: 1, maxPerRequestUsd: 1, dailyCapUsd: capUsd, monthlyCapUsd: 100 });
  const results = await Promise.all(Array.from({ length: 30 }, () => gw(created.apiKey, msg('burst request', 2000, 'anthropic/claude-sonnet-5-5'))));
  const after = (await owner('/overview')).body;
  assert.ok(results.some((r) => r.status === 402), 'some requests were blocked');
  assert.ok(after.wallet.spentTodayMicros <= capUsd * 1e6, `spent ${after.wallet.spentTodayMicros} > cap ${capUsd * 1e6}`);
});

test('a failed settlement charge suspends all agent spending', async () => {
  await ctx.app.handleStripeEvent({ id: 'evt_fail_1', type: 'invoice.payment_failed', data: { object: { id: 'in_x', customer: ctx.app.store.state.user.stripeCustomerId } } });
  const { body: created } = await owner('/agents', { name: 'after-fail' });
  const r = await gw(created.apiKey, msg('hi'));
  assert.equal(r.status, 402);
  assert.equal(r.body.error.code, 'R0_account_suspended');
  // Webhook replay is idempotent.
  assert.deepEqual(await ctx.app.handleStripeEvent({ id: 'evt_fail_1', type: 'invoice.payment_failed', data: { object: {} } }), { duplicate: true });
});
