import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createVaaniServer } from '../src/vaani/server.js';
import { runChecks } from '../src/vaani/checks.js';
import { screensAmountCents, monthEstimate } from '../src/vaani/pricing.js';
import { SAMPLE_SCREENS } from '../src/vaani/samples.js';

let srv, base, ctx, key;
const OWNER = 'owner-t';
const tick = () => new Promise((r) => setTimeout(r, 30));
const AUDIO = Buffer.alloc(800, 7).toString('base64'); // stand-in for a recorded clip

const req = (method, p, body, headers = {}) =>
  fetch(base + p, { method, headers: { 'content-type': 'application/json', ...headers }, body: body && JSON.stringify(body) }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));
const ops = (m, p, b) => req(m, '/api' + p, b, { 'x-owner-token': OWNER });
const api = (m, p, b) => req(m, '/v1' + p, b, { authorization: `Bearer ${key}` });
const worker = (id, m, p, b) => req(m, '/m/api' + p, b, { 'x-worker-id': id });

before(async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vaani-'));
  ctx = createVaaniServer({ port: 0, publicUrl: 'http://localhost', dataDir, ownerToken: OWNER, stripe: null, metronome: null }, { log: () => {} });
  await new Promise((r) => (srv = ctx.app.listen(0, r)));
  base = `http://127.0.0.1:${srv.address().port}`;
});
after(() => srv.close());

test('automated checks find the planted bugs in the sample screens', () => {
  const types = (i) => runChecks(SAMPLE_SCREENS[i]).map((f) => `${f.elementId}:${f.type}`).sort();
  assert.deepEqual(types(0), ['coupon:wrong_script', 'greeting:placeholder_mismatch', 'help:untranslated', 'items:placeholder_mismatch', 'pay_btn:truncation']);
  assert.deepEqual(types(1), ['cta:broken_glyphs', 'goal:truncation']);
  assert.deepEqual(types(2), []);
});

test('volume tiers price every screen at the tier the month reaches', () => {
  assert.equal(screensAmountCents(1000), 8000);
  assert.equal(screensAmountCents(1001), 6006);
  assert.equal(screensAmountCents(6000), 24000);
  assert.equal(monthEstimate({ screens: 990 }).screens.toNextTier, 11);
});

test('buyer must sign up through the Payment Link before work starts', async () => {
  const r = await ops('POST', '/accounts', { name: 'Globex', email: 'qa@globex.example', monthlyCapUsd: 50 });
  key = r.body.apiKey;
  const blocked = await api('POST', '/screens', SAMPLE_SCREENS[0]);
  assert.equal(blocked.status, 402);
  assert.equal(blocked.body.error.code, 'billing_not_set_up');
  const done = await fetch(`${base}/mock/paylink/complete`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: `client_reference_id=${r.body.account.id}&email=qa%40globex.example&card=4242424242424242`, redirect: 'manual' });
  assert.equal(done.status, 302);
  await tick();
  assert.equal((await api('GET', '/account')).body.status, 'active');
});

test('screen check: auto findings → native reviewer on phone → billed once, duplicates free', async () => {
  const s = (await api('POST', '/screens', SAMPLE_SCREENS[0])).body;
  assert.equal(s.status, 'queued');
  assert.equal(s.autoFindings.length, 5);
  // Wrong language reviewers can't take it.
  assert.ok(!(await worker('rev_karthik', 'GET', '/feed')).body.some((c) => c.id === s.id));
  const feed = (await worker('rev_ananya', 'GET', '/feed')).body;
  assert.ok(feed.some((c) => c.kind === 'screen_check' && c.id === s.id));
  const reviewed = (await worker('rev_ananya', 'POST', `/screens/${s.id}/review`, {
    decisions: { 4: 'dismiss' },
    added: [{ elementId: 'secure', type: 'tone', note: 'Too formal for a checkout badge', suggestion: 'सुरक्षित पेमेंट' }],
  })).body;
  assert.equal(reviewed.status, 'checked');
  assert.equal(reviewed.review.issues.length, 5);
  assert.equal(reviewed.review.verdict, 'fail');
  let b = (await api('GET', '/billing')).body;
  assert.equal(b.period.usage.screens, 1);
  // Same screen again this month: not charged.
  const dup = (await api('POST', '/screens', SAMPLE_SCREENS[0])).body;
  assert.equal(dup.status, 'duplicate');
  b = (await api('GET', '/billing')).body;
  assert.equal(b.period.usage.screens, 1);
  // Worker earned for it.
  assert.equal((await worker('rev_ananya', 'GET', '/me')).body.earnedCents, 5);
});

test('names: library hits wait for recording + second-speaker verification, then bill; repeats free; disputes refund', async () => {
  let r = (await api('POST', '/names', { names: ['Priyanka Chaturvedi', 'Zubin'], lang: 'hi' })).body;
  assert.equal(r.results[0].parts.length, 2);
  assert.ok(r.results[0].parts.every((p) => p.status === 'queued' && p.kind === 'library'));
  assert.equal(r.results[1].parts[0].kind, 'custom');
  const priyanka = r.results[0].parts[0].entry.id;
  // Recorder can't verify their own recording.
  await worker('rev_meera', 'POST', `/names/${priyanka}/record`, { audioBase64: AUDIO, mime: 'audio/webm' });
  assert.equal((await worker('rev_meera', 'POST', `/names/${priyanka}/verify`, {})).body.error.code, 'same_person');
  // A Tamil-only speaker can't verify Hindi.
  assert.equal((await worker('rev_karthik', 'POST', `/names/${priyanka}/verify`, {})).status, 403);
  const v = (await worker('rev_sourav', 'POST', `/names/${priyanka}/verify`, {})).body;
  assert.equal(v.deliveredTo, 1);
  const audio = await fetch(`${base}/audio/${priyanka}`);
  assert.equal(audio.status, 200);
  // Custom name: recorded on request, charged at the custom rate.
  const zubin = r.results[1].parts[0].entry.id;
  await worker('rev_ananya', 'POST', `/names/${zubin}/record`, { audioBase64: AUDIO, lang: 'hi', respelling: 'ZOO-bin' });
  await worker('rev_meera', 'POST', `/names/${zubin}/verify`, {});
  let b = (await api('GET', '/billing')).body;
  assert.equal(b.period.usage.names, 1);
  assert.equal(b.period.usage.customNames, 1);
  // Asking for Priyanka again this month: delivered instantly, free.
  r = (await api('POST', '/names', { names: 'Priyanka' })).body;
  assert.equal(r.results[0].parts[0].status, 'delivered');
  assert.equal(r.results[0].parts[0].chargeCents, 0);
  // Dispute the paid one: charge reversed automatically, recording back to studio.
  const reqs = (await api('GET', '/names/requests')).body;
  const paid = reqs.find((x) => x.part === 'priyanka' && x.chargeCents > 0);
  const d = (await api('POST', `/names/requests/${paid.id}/dispute`, { reason: 'stress on wrong syllable' })).body;
  assert.equal(d.status, 'disputed');
  b = (await api('GET', '/billing')).body;
  assert.equal(b.period.usage.names, 0);
  assert.ok((await worker('rev_meera', 'GET', '/feed')).body.some((c) => c.kind === 'record_name' && c.id === priyanka));
  // Both workers were paid for the verified recordings.
  const w = (await ops('GET', '/workers')).body;
  assert.ok(w.find((x) => x.worker.id === 'rev_meera').earnedCents >= 20);
});

test('open task API: post, complete on phone, metered at rate-card price, callback-ready', async () => {
  const p = (await api('POST', '/tasks', { type: 'translate', locale: 'hi', items: [{ prompt: 'Translate: "Your rider is 5 minutes away"', external_id: 'eta' }] })).body;
  const id = p.created[0].id;
  const joined = (await req('POST', '/m/api/join', { name: 'Riya', languages: ['hi'] })).body;
  assert.ok((await worker(joined.id, 'GET', '/feed')).body.some((c) => c.id === id));
  const done = (await worker(joined.id, 'POST', `/tasks/${id}/complete`, { text: 'आपका राइडर 5 मिनट दूर है' })).body;
  assert.equal(done.status, 'done');
  assert.equal((await worker(joined.id, 'POST', `/tasks/${id}/complete`, { text: 'x' })).status, 409);
  const t = (await api('GET', `/tasks/${id}`)).body;
  assert.equal(t.result.text, 'आपका राइडर 5 मिनट दूर है');
  assert.equal((await api('GET', '/billing')).body.period.usage.tasks, 3);
  assert.equal((await worker(joined.id, 'GET', '/me')).body.earnedCents, 2);
  // Monthly cap blocks posting more than the buyer budgeted.
  await api('POST', '/limits', { monthlyCapUsd: 5 });
  const over = await api('POST', '/tasks', { type: 'transcribe', locale: 'hi', items: Array.from({ length: 100 }, () => ({ prompt: 'clip' })) });
  assert.equal(over.status, 402);
  assert.equal(over.body.error.code, 'over_monthly_cap');
});

test('billing threshold charges names+tasks together; month close bills screens at the volume tier', async () => {
  await api('POST', '/limits', { namesThresholdUsd: 0.5, monthlyCapUsd: 100 });
  const many = (await api('POST', '/tasks', { type: 'transcribe', locale: 'ta', items: Array.from({ length: 10 }, (_, i) => ({ prompt: `clip ${i}` })) })).body.created;
  for (const t of many) await worker('rev_karthik', 'POST', `/tasks/${t.id}/complete`, { text: 'ok' });
  await tick();
  let b = (await api('GET', '/billing')).body;
  assert.ok(b.invoices.some((i) => i.kind === 'names' && i.reason === 'subscription_threshold' && i.status === 'paid'));
  const acct = (await api('GET', '/account')).body;
  await ops('POST', `/accounts/${acct.id}/close-month`, {});
  await tick();
  b = (await api('GET', '/billing')).body;
  const screens = b.invoices.find((i) => i.kind === 'screens');
  assert.equal(screens.amountCents, 500 + 8); // workspace fee + 1 screen at tier 1
  assert.equal(b.period.usage.screens, 0);
  assert.equal(b.ledger.valid, true);
});

test('a failed charge pauses new work', async () => {
  const r = (await ops('POST', '/accounts', { name: 'BadCard Ltd' })).body;
  await fetch(`${base}/mock/paylink/complete`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: `client_reference_id=${r.account.id}&card=4000000000000341`, redirect: 'manual' });
  await tick();
  const k = r.apiKey;
  const call = (m, p, b) => req(m, '/v1' + p, b, { authorization: `Bearer ${k}` });
  const t = (await call('POST', '/tasks', { type: 'rate_translation', locale: 'bn', items: [{ prompt: 'rate' }] })).body.created[0];
  await call('POST', '/limits', { namesThresholdUsd: 0.01 });
  await worker('rev_ananya', 'POST', `/tasks/${t.id}/complete`, { rating: 4 });
  await tick();
  const blocked = await call('POST', '/screens', SAMPLE_SCREENS[2]);
  assert.equal(blocked.status, 402);
  assert.equal(blocked.body.error.code, 'past_due');
});

test('AI-training micro-tasks: label a picture, compare answers, take a photo; each metered at its price', async () => {
  const r = (await ops('POST', '/accounts', { name: 'Datalabs', monthlyCapUsd: 50 })).body;
  await fetch(`${base}/mock/paylink/complete`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: `client_reference_id=${r.account.id}&card=4242424242424242`, redirect: 'manual' });
  await tick();
  const call = (m, p, b) => req(m, '/v1' + p, b, { authorization: `Bearer ${r.apiKey}` });
  // Bad input is refused before anything is charged.
  assert.equal((await call('POST', '/tasks', { type: 'label_image', locale: 'hi', items: [{ prompt: 'x', image_url: 'https://x.example/a.jpg', options: ['only one'] }] })).status, 400);
  assert.equal((await call('POST', '/tasks', { type: 'label_image', locale: 'hi', items: [{ prompt: 'x', image_url: 'javascript:alert(1)', options: ['a', 'b'] }] })).status, 400);
  const [label] = (await call('POST', '/tasks', { type: 'label_image', locale: 'hi', items: [{ prompt: 'What shop?', image_url: '/samples/shop-sign.svg', options: ['Pharmacy', 'Bank'] }] })).body.created;
  const [cmp] = (await call('POST', '/tasks', { type: 'compare_responses', locale: 'hi', items: [{ prompt: 'q', response_a: 'a', response_b: 'b' }] })).body.created;
  const [pic] = (await call('POST', '/tasks', { type: 'everyday_photo', locale: 'ta', items: [{ prompt: 'Photo of a menu' }] })).body.created;
  assert.equal((await worker('rev_meera', 'POST', `/tasks/${label.id}/complete`, { choice: 'Grocery' })).status, 400);
  await worker('rev_meera', 'POST', `/tasks/${label.id}/complete`, { choice: 'Pharmacy' });
  await worker('rev_meera', 'POST', `/tasks/${cmp.id}/complete`, { choice: 'A', text: 'B is not in Hindi' });
  await worker('rev_karthik', 'POST', `/tasks/${pic.id}/complete`, { photoBase64: AUDIO, photoMime: 'image/jpeg' });
  const done = (await call('GET', `/tasks/${pic.id}`)).body;
  assert.equal((await fetch(base + done.result.photo_url)).status, 200);
  assert.equal((await call('GET', `/tasks/${cmp.id}`)).body.result.choice, 'A');
  assert.equal((await call('GET', '/billing')).body.period.usage.tasks, 2 + 6 + 8);
});

test('Elsewhere: seeded outside platforms, imports de-duplicate, phone-friendly roles rank first', async () => {
  const { mobileFit } = await import('../src/vaani/sources.js');
  assert.equal(mobileFit('Hindi speech data annotator'), 'yes');
  assert.equal(mobileFit('Senior Python engineer'), 'no');
  const seeded = (await worker('rev_ananya', 'GET', '/elsewhere')).body;
  assert.ok(seeded.some((o) => o.platformName === 'Mercor' && o.paidVia === 'Stripe' && o.source === 'reported'));
  const listings = [{ platform: 'micro1', title: 'Bengali audio transcription reviewer', url: 'https://www.micro1.ai/jobs/x' }];
  assert.equal((await ops('POST', '/sources/import', { listings })).body.added, 1);
  assert.equal((await ops('POST', '/sources/import', { listings })).body.updated, 1);
  const list = (await worker('rev_ananya', 'GET', '/elsewhere')).body;
  assert.equal(list[0].title, 'Bengali audio transcription reviewer');
  assert.equal(list[0].matchesLanguage, true);
});

test('payouts: without Connect, earnings are an owed balance and onboarding says why', async () => {
  const po = (await worker('rev_meera', 'GET', '/payouts')).body;
  assert.equal(po.mode, 'ledger');
  assert.ok(po.owedCents > 0);
  const ob = await worker('rev_meera', 'POST', '/payouts/onboard', { country: 'IN' });
  assert.equal(ob.status, 409);
  assert.equal(ob.body.error.code, 'payouts_not_available');
  const run = (await ops('POST', '/payouts/run', {})).body;
  assert.ok(run.owed.some((o) => o.workerId === 'rev_meera' && o.owedCents === po.owedCents));
});

test('the signup invoice that Stripe sends before checkout.session.completed is kept and replayed', async () => {
  const r = (await ops('POST', '/accounts', { name: 'Early Bird' })).body;
  await ctx.vaani.handleEvent({ id: 'evt_early_1', type: 'invoice.paid', data: { object: { id: 'in_1', customer: 'cus_early', amount_paid: 500, amount_due: 500, billing_reason: 'subscription_create', lines: { data: [{ description: 'Workspace', amount: 500 }] } } } });
  ctx.vaani.billing.activate = async () => ({ customerId: 'cus_early', screensSubscriptionId: 'sub_w', namesSubscriptionId: 'sub_n' });
  await ctx.vaani.handleEvent({ id: 'evt_early_2', type: 'checkout.session.completed', data: { object: { mode: 'subscription', client_reference_id: r.account.id, customer: 'cus_early', subscription: 'sub_w' } } });
  const inv = ctx.store.state.invoices.filter((i) => i.accountId === r.account.id);
  assert.equal(inv.length, 1);
  assert.equal(inv[0].amountCents, 500);
  assert.equal(inv[0].lines[0].amountCents, 500);
});

test('anyone tasks (voice, video, text) reach every worker; expert reviews only reach that profession', async () => {
  const r = (await ops('POST', '/accounts', { name: 'Open Tasks Inc', monthlyCapUsd: 100 })).body;
  await fetch(`${base}/mock/paylink/complete`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: `client_reference_id=${r.account.id}&card=4242424242424242`, redirect: 'manual' });
  await tick();
  const call = (m, p, b) => req(m, '/v1' + p, b, { authorization: `Bearer ${r.apiKey}` });
  // A worker with no Indian language and no profession still gets everyday tasks.
  const anyone = (await req('POST', '/m/api/join', { name: 'Sam' })).body;
  const [vid] = (await call('POST', '/tasks', { type: 'video_clip', locale: 'any', items: [{ prompt: 'Film your hands tying a shoelace' }] })).body.created;
  const [voice] = (await call('POST', '/tasks', { type: 'voice_answer', locale: 'any', items: [{ prompt: 'Say how you would ask for directions' }] })).body.created;
  assert.equal((await call('POST', '/tasks', { type: 'expert_review', locale: 'any', items: [{ prompt: 'x', source_text: 'y' }] })).body.error.code, 'need_skill');
  assert.equal((await call('POST', '/tasks', { type: 'expert_review', locale: 'any', skill: 'astrology', items: [{ prompt: 'x', source_text: 'y' }] })).body.error.code, 'bad_skill');
  const [med] = (await call('POST', '/tasks', { type: 'expert_review', locale: 'any', skill: 'medicine', items: [{ prompt: 'Is this safe?', source_text: 'Take both every 2 hours.' }] })).body.created;
  const feed = (await worker(anyone.id, 'GET', '/feed')).body.map((c) => c.id);
  assert.ok(feed.includes(vid.id) && feed.includes(voice.id));
  assert.ok(!feed.includes(med.id));
  assert.equal((await worker(anyone.id, 'POST', `/tasks/${med.id}/complete`, { verdict: 'unsafe', text: 'Dangerous dosing advice' })).status, 403);
  // Ananya listed medicine: she sees it, and a review needs a verdict and a reason.
  assert.ok((await worker('rev_ananya', 'GET', '/feed')).body.some((c) => c.id === med.id && c.skill === 'medicine'));
  assert.equal((await worker('rev_ananya', 'POST', `/tasks/${med.id}/complete`, { verdict: 'unsafe', text: 'no' })).body.error.code, 'need_reason');
  await worker('rev_ananya', 'POST', `/tasks/${med.id}/complete`, { verdict: 'unsafe', rating: 1, text: 'Every 2 hours is an overdose risk; 3-day fever needs a doctor.' });
  assert.equal((await call('GET', `/tasks/${med.id}`)).body.result.verdict, 'unsafe');
  // Video and voice from the phone; metered at their prices.
  await worker(anyone.id, 'POST', `/tasks/${vid.id}/complete`, { videoBase64: AUDIO, videoMime: 'video/mp4' });
  await worker(anyone.id, 'POST', `/tasks/${voice.id}/complete`, { audioBase64: AUDIO });
  assert.equal((await fetch(base + (await call('GET', `/tasks/${vid.id}`)).body.result.video_url)).status, 200);
  assert.equal((await call('GET', '/billing')).body.period.usage.tasks, 25 + 6 + 60);
  // Listing a profession later opens those tasks.
  await worker(anyone.id, 'POST', '/me', { skills: ['law'] });
  const [law] = (await call('POST', '/tasks', { type: 'expert_review', locale: 'any', skill: 'law', items: [{ prompt: 'Accurate?', source_text: 'Deposit always returned.' }] })).body.created;
  assert.ok((await worker(anyone.id, 'GET', '/feed')).body.some((c) => c.id === law.id));
});
