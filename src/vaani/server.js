// Vaani: native-speaker language tasks for global teams, done on a phone, billed per task.
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from '../store.js';
import { Vaani, HttpError, vaaniEmptyState } from './service.js';
import { VaaniStripe, VaaniMock, MetronomeMirror } from './billing.js';
import { SAMPLE_SCREENS, SAMPLE_TASKS } from './samples.js';
import { LedgerPayouts, StripeConnectPayouts } from './payouts.js';
import { SCREEN_TIERS, NAME_LIBRARY_CENTS, NAME_CUSTOM_CENTS, TASK_TYPES, DEFAULT_NAMES_THRESHOLD_CENTS, SKILLS } from './pricing.js';
import { LOCALES, ISSUE_TYPES } from './checks.js';

export function loadVaaniConfig(env = process.env) {
  // Serverless (Vercel): only /tmp is writable, and nothing runs between requests.
  const serverless = Boolean(env.VERCEL);
  const dataDir = env.VAANI_DATA_DIR ?? (serverless ? '/tmp/mobers' : path.resolve('data', 'vaani'));
  // Stripe object ids (not secrets) from setup: a file locally, or VAANI_STRIPE_IDS (JSON) on a host.
  const idsFile = path.join(path.resolve('data'), 'vaani-stripe.json');
  const ids = env.VAANI_STRIPE_IDS ? JSON.parse(env.VAANI_STRIPE_IDS) : fs.existsSync(idsFile) ? JSON.parse(fs.readFileSync(idsFile, 'utf8')) : null;
  const port = Number(env.PORT ?? 4343);
  const hosted = env.VERCEL_PROJECT_PRODUCTION_URL ? `https://${env.VERCEL_PROJECT_PRODUCTION_URL}` : null;
  return {
    port,
    serverless,
    publicUrl: env.PUBLIC_URL ?? hosted ?? `http://localhost:${port}`,
    dataDir,
    ownerToken: env.OWNER_TOKEN ?? 'demo-owner-token',
    stripe: env.STRIPE_SECRET_KEY && ids ? { secretKey: env.STRIPE_SECRET_KEY, webhookSecret: env.STRIPE_WEBHOOK_SECRET, ids } : null,
    stripeKeyWithoutSetup: Boolean(env.STRIPE_SECRET_KEY && !ids),
    metronome: env.METRONOME_API_KEY ? { apiKey: env.METRONOME_API_KEY } : null,
    payoutCurrency: env.PAYOUT_CURRENCY ?? 'usd',
    stripeConnect: /^(on|1|true)$/i.test(env.STRIPE_CONNECT ?? ''),
  };
}

export function createVaaniServer(config = loadVaaniConfig(), { log = console.log } = {}) {
  const dbFile = path.join(config.dataDir, 'db.json');
  const store = new Store(null);
  store.file = dbFile;
  store.state = fs.existsSync(dbFile) ? { ...vaaniEmptyState(), ...JSON.parse(fs.readFileSync(dbFile, 'utf8')) } : vaaniEmptyState();
  let vaani;
  const billing = config.stripe
    ? new VaaniStripe({ ...config.stripe, publicUrl: config.publicUrl })
    : new VaaniMock({ publicUrl: config.publicUrl, store, emit: (e) => vaani.handleEvent(e) });
  vaani = new Vaani({ store, billing, audioDir: path.join(config.dataDir, 'audio'), metronome: config.metronome ? new MetronomeMirror(config.metronome) : null, log });

  // Worker payouts: Stripe Connect when the platform has it, otherwise a ledger the vendor pays from.
  vaani.payouts = new LedgerPayouts({ store, publicUrl: config.publicUrl, log });
  const background = [];
  let pollOnRequest = null;
  if (billing.mode === 'stripe') {
    StripeConnectPayouts.detect(billing.stripe, config.stripeConnect).then((d) => {
      if (d.ok) {
        vaani.payouts = new StripeConnectPayouts({ stripe: billing.stripe, platformCountry: d.country, currency: config.payoutCurrency, store, publicUrl: config.publicUrl, log });
        log('  payouts: Stripe Connect (Express accounts, batched transfers)');
      } else {
        log(`  payouts: ledger only (Stripe Connect not available: ${d.reason.split('.')[0]})`);
      }
    });
    // No webhook secret means no public URL: read the same events from Stripe's Events API.
    if (!config.stripe.webhookSecret) {
      store.state.stripeCursor ??= Math.floor(Date.now() / 1000) - 3600;
      let busy = false;
      const poll = async () => {
        if (busy) return;
        busy = true;
        try {
          for (const ev of await billing.pollEvents(store.state.stripeCursor)) {
            await vaani.handleEvent(ev).catch((e) => log('event failed', ev.type, e.message));
            store.state.stripeCursor = Math.max(store.state.stripeCursor, ev.created);
          }
          store.save();
        } catch (e) {
          log('event poll failed', e.message);
        } finally {
          busy = false;
        }
      };
      if (config.serverless) {
        // Functions freeze between requests: read new Stripe events at the start of requests instead.
        let last = 0;
        pollOnRequest = async () => {
          if (Date.now() - last < 3000) return;
          last = Date.now();
          await poll();
        };
      } else {
        background.push(setInterval(poll, config.pollMs ?? 4000));
        poll();
      }
    }
  }
  const app = express();
  const here = path.dirname(fileURLToPath(import.meta.url));
  const pub = path.join(here, '..', '..', 'public', 'vaani');
  const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

  app.post('/webhooks/stripe', express.raw({ type: 'application/json' }), wrap(async (req, res) => {
    let event;
    try {
      event = billing.constructEvent(req.body, req.headers['stripe-signature']);
    } catch (e) {
      return res.status(400).send(`Webhook signature verification failed: ${e.message}`);
    }
    res.json(await vaani.handleEvent(event));
  }));
  app.use((req, res, next) => (pollOnRequest && !req.path.startsWith('/webhooks') ? pollOnRequest().catch(() => {}).then(() => next()) : next()));
  app.use('/m/api', express.json({ limit: '36mb' })); // phone uploads: short videos
  app.use(express.json({ limit: '6mb' }));

  // ---------- public ----------
  app.get('/v1/pricing', (req, res) =>
    res.json({
      currency: 'usd',
      screen_checks: { tiers_mode: 'volume', tiers: SCREEN_TIERS.map((t) => ({ up_to: t.upTo ?? 'inf', unit_usd: t.unitCents / 100 })) },
      name_pronunciation: { library_usd: NAME_LIBRARY_CENTS / 100, custom_recording_usd: NAME_CUSTOM_CENTS / 100, charged_when_owed_reaches_usd: DEFAULT_NAMES_THRESHOLD_CENTS / 100 },
      tasks: Object.fromEntries(Object.entries(TASK_TYPES).map(([k, v]) => [k, { label: v.label, unit_usd: v.cents / 100, worker_usd: v.workerCents / 100, response: v.response }])),
      skills: SKILLS,
      locales: Object.fromEntries(Object.entries(LOCALES).map(([k, v]) => [k, v.name])),
    }),
  );
  const sendAudio = (p, res) => (p && fs.existsSync(p.file) ? res.type(p.mime ?? 'audio/webm').sendFile(p.file) : res.status(404).end());
  app.get('/audio/pending/:id', (req, res) => sendAudio(vaani.pendingAudioPath(req.params.id), res));
  app.get(['/audio/task/:id', '/media/task/:id'], (req, res) => sendAudio(vaani.taskMediaPath(req.params.id), res));
  app.get('/audio/:id', (req, res) => sendAudio(vaani.audioPath(req.params.id), res));

  // ---------- buyer API (Authorization: Bearer vk_live_...) ----------
  const buyer = express.Router();
  buyer.use((req, res, next) => {
    req.account = vaani.authenticate((req.headers.authorization ?? '').replace(/^Bearer\s+/i, ''));
    if (!req.account) return res.status(401).json({ error: { code: 'invalid_api_key', message: 'Missing or invalid Vaani API key.' } });
    next();
  });
  buyer.get('/account', (req, res) => res.json(vaani.publicAccount(req.account)));
  buyer.post('/limits', wrap(async (req, res) => res.json(await vaani.setLimits(req.account, req.body))));
  buyer.post('/screens', wrap(async (req, res) => res.json(vaani.submitScreen(req.account, req.body))));
  buyer.get('/screens', (req, res) => res.json(store.state.screens.filter((x) => x.accountId === req.account.id).map((x) => vaani.screenSummary(x)).reverse()));
  buyer.get('/screens/:id', (req, res) => {
    const x = store.state.screens.find((s) => s.id === req.params.id && s.accountId === req.account.id);
    if (!x) return res.status(404).json({ error: { code: 'not_found', message: 'Screen not found' } });
    res.json(vaani.screenView(x));
  });
  buyer.post('/names', wrap(async (req, res) => res.json(await vaani.requestNames(req.account, req.body))));
  buyer.get('/names/requests', (req, res) => res.json(store.state.nameRequests.filter((r) => r.accountId === req.account.id).slice(-200).reverse().map((r) => ({ ...vaani.requestView(r), fullName: r.fullName }))));
  buyer.post('/names/requests/:id/dispute', wrap(async (req, res) => res.json(await vaani.dispute(req.account, req.params.id, req.body.reason))));
  buyer.post('/tasks', wrap(async (req, res) => res.json(vaani.postTasks(req.account, req.body))));
  buyer.get('/tasks', (req, res) => res.json(store.state.tasks.filter((t) => t.accountId === req.account.id).slice(-200).reverse().map((t) => vaani.taskView(t))));
  buyer.get('/tasks/:id', (req, res) => {
    const t = store.state.tasks.find((x) => x.id === req.params.id && x.accountId === req.account.id);
    if (!t) return res.status(404).json({ error: { code: 'not_found', message: 'Task not found' } });
    res.json(vaani.taskView(t));
  });
  buyer.get('/billing', wrap(async (req, res) => res.json(await vaani.billingView(req.account))));
  app.use('/v1', buyer);

  // ---------- worker API for the phone (no account: a worker id from /join) ----------
  const m = express.Router();
  m.post('/join', wrap(async (req, res) => res.json(vaani.joinWorker(req.body))));
  m.use((req, res, next) => {
    try {
      req.worker = vaani.reviewer(req.headers['x-worker-id']);
      next();
    } catch {
      res.status(401).json({ error: { code: 'unknown_worker', message: 'Join first.' } });
    }
  });
  m.get('/me', (req, res) => res.json(vaani.workerSummary(req.worker.id)));
  m.post('/me', wrap(async (req, res) => res.json(vaani.updateWorker(req.worker.id, req.body))));
  m.get('/feed', (req, res) => res.json(vaani.workerFeed(req.worker.id)));
  m.get('/payouts', (req, res) => res.json(vaani.payouts.status(req.worker)));
  m.post('/payouts/onboard', wrap(async (req, res) => res.json(await vaani.payouts.onboard(req.worker, req.body))));
  m.get('/elsewhere', (req, res) => res.json(vaani.elsewhereFor(req.worker.id)));
  m.get('/screens/:id', (req, res) => {
    const x = store.state.screens.find((s) => s.id === req.params.id);
    if (!x) return res.status(404).json({ error: { code: 'not_found', message: 'Screen not found' } });
    res.json(vaani.screenView(x));
  });
  m.post('/screens/:id/review', wrap(async (req, res) => res.json(await vaani.submitReview(req.params.id, req.worker.id, req.body))));
  m.get('/names/:id', wrap(async (req, res) => res.json(vaani.entryForWorker(req.params.id))));
  m.post('/names/:id/record', wrap(async (req, res) => res.json(vaani.record(req.params.id, req.worker.id, req.body))));
  m.post('/names/:id/verify', wrap(async (req, res) => res.json(await vaani.verify(req.params.id, req.worker.id, req.body.approve !== false))));
  m.get('/tasks/:id', (req, res) => {
    const t = store.state.tasks.find((x) => x.id === req.params.id);
    if (!t) return res.status(404).json({ error: { code: 'not_found', message: 'Task not found' } });
    res.json({ ...vaani.taskView(t), response: TASK_TYPES[t.type].response, workerPay: TASK_TYPES[t.type].workerCents });
  });
  m.post('/tasks/:id/complete', wrap(async (req, res) => res.json(await vaani.completeTask(req.params.id, req.worker.id, req.body))));
  app.use('/m/api', m);

  // ---------- ops & demo (owner session) ----------
  const ops = express.Router();
  ops.use((req, res, next) => {
    const cookie = Object.fromEntries((req.headers.cookie ?? '').split(';').map((p) => p.trim().split('=')));
    if ((req.headers['x-owner-token'] ?? cookie.v_owner) !== config.ownerToken) return res.status(401).json({ error: { code: 'owner_only', message: 'Owner session required.' } });
    next();
  });
  ops.post('/accounts', wrap(async (req, res) => res.json(vaani.createAccount(req.body))));
  ops.get('/accounts', (req, res) => res.json(store.state.accounts.map((a) => vaani.publicAccount(a))));
  ops.post('/accounts/:id/close-month', wrap(async (req, res) => res.json(await vaani.closeMonth(vaani.account(req.params.id)))));
  ops.get('/workers', (req, res) => res.json(store.state.reviewers.map((w) => vaani.workerSummary(w.id))));
  // ---------- website simulation ----------
  ops.post('/demo/simulation', wrap(async (req, res) => {
    const r = vaani.createAccount({ name: 'Lingua QA GmbH (Berlin)', email: 'qa@lingua.example', monthlyCapUsd: 200, namesThresholdUsd: 50 });
    const a = vaani.account(r.account.id);
    const signup = await billing.demoSignup({ accountId: a.id, email: a.email, name: a.name });
    if (signup.event) await vaani.handleEvent(signup.event);
    if (signup.clockId) a.demoClockId = signup.clockId;
    store.save();
    res.json({ apiKey: r.apiKey, account: vaani.publicAccount(a), signupUrl: r.signupUrl, mode: billing.mode });
  }));
  ops.post('/demo/simulation/:id/close-month', wrap(async (req, res) => {
    const a = vaani.account(req.params.id);
    if (billing.mode === 'mock') return res.json({ invoices: await vaani.closeMonth(a) });
    if (!a.demoClockId) throw new HttpError(400, 'no_clock', 'Only simulation accounts have a test clock.');
    const closing = billing.demoCloseMonth({ clockId: a.demoClockId, subscriptionId: a.screensSubscriptionId }).catch((e) => log('close month failed', e.message));
    // A serverless function stops when it responds, so wait for the clock there (needs maxDuration ≥ 300s).
    if (config.serverless) await closing;
    res.json({ started: true, note: 'Stripe is advancing the test clock; invoices arrive as events in about a minute.' });
  }));
  ops.post('/payouts/run', wrap(async (req, res) => res.json(await vaani.payouts.run())));
  ops.get('/stripe/events', (req, res) => res.json((store.state.stripeEvents ?? []).slice().reverse()));
  ops.post('/sources/import', wrap(async (req, res) => res.json(vaani.importListings(req.body.listings ?? req.body))));
  ops.get('/sources', (req, res) => res.json(store.state.opportunities ?? []));
  ops.get('/samples', (req, res) => res.json({ screens: SAMPLE_SCREENS, tasks: SAMPLE_TASKS }));
  ops.get('/ledger', (req, res) => res.json({ chain: vaani.verifyLedger(), events: store.state.ledger.slice(-50).reverse() }));
  ops.get('/meta', (req, res) => res.json({ mode: billing.mode, metronome: Boolean(config.metronome), issueTypes: ISSUE_TYPES, locales: LOCALES }));
  ops.post('/demo/reset', wrap(async (req, res) => {
    if (billing.mode !== 'mock') throw new HttpError(403, 'mock_only', 'Reset is only available offline.');
    store.state = vaaniEmptyState();
    store.state.mock = { customers: {}, subs: {}, invoices: {} };
    vaani.seed();
    store.save();
    vaani.notify('reset', {});
    res.json({ ok: true });
  }));
  ops.get('/events', (req, res) => {
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.flushHeaders();
    const send = (e) => res.write(`data: ${JSON.stringify(e)}\n\n`);
    vaani.listeners.add(send);
    const ping = setInterval(() => res.write(': ping\n\n'), 25000);
    req.on('close', () => {
      clearInterval(ping);
      vaani.listeners.delete(send);
    });
  });
  app.use('/api', ops);

  // ---------- mock Stripe Payment Link (offline only) ----------
  if (billing.mode === 'mock') {
    app.get('/mock/paylink', (req, res) => res.type('html').send(paylinkPage(req.query)));
    app.post('/mock/paylink/complete', express.urlencoded({ extended: false }), wrap(async (req, res) => {
      await billing.completePaymentLink({ accountId: req.body.client_reference_id, email: req.body.email, card: req.body.card ?? '4242424242424242' });
      res.redirect('/?signup=done');
    }));
  }

  // ---------- pages ----------
  app.get(['/', '/index.html'], (req, res) => {
    res.cookie('v_owner', config.ownerToken, { httpOnly: true, sameSite: 'strict' });
    res.sendFile(path.join(pub, 'index.html'));
  });
  app.get(['/m', '/m/'], (req, res) => res.sendFile(path.join(pub, 'm.html')));
  app.use(express.static(pub));
  app.use('/shared', express.static(path.join(here, '..', '..', 'public')));

  app.use((err, req, res, _next) => {
    const status = err.status ?? 500;
    if (status >= 500) console.error(err);
    res.status(status).json({ error: { code: err.code ?? 'internal', message: err.message, ...(err.extra ?? {}) } });
  });

  return { app, vaani, billing, store, config, stop: () => background.forEach(clearInterval) };
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
function paylinkPage(q) {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Subscribe to Vaani</title>
<style>body{font:15px/1.5 system-ui,sans-serif;background:#f6f7fb;color:#1a1f36;display:grid;place-items:center;min-height:100vh;margin:0}.card{background:#fff;border-radius:12px;box-shadow:0 4px 24px #0001;padding:28px;width:min(440px,92vw)}
.tag{display:inline-block;font-size:12px;background:#fff4d6;color:#7a5a00;border-radius:6px;padding:2px 8px;margin-bottom:12px}h1{font-size:20px;margin:0 0 4px}.row{display:flex;justify-content:space-between;padding:6px 0;border-bottom:1px solid #eef0f4;font-size:14px}
label{display:block;margin:10px 0;padding:10px;border:1px solid #e3e8ee;border-radius:8px;cursor:pointer}input[type=email]{width:100%;padding:10px;border:1px solid #e3e8ee;border-radius:8px;box-sizing:border-box}button{width:100%;margin-top:16px;padding:12px;border:0;border-radius:8px;background:#635bff;color:#fff;font-size:15px;cursor:pointer}.muted{color:#697386;font-size:13px}</style></head>
<body><div class="card"><span class="tag">Offline test mode · stands in for a Stripe Payment Link</span><h1>Vaani · pay per task</h1><p class="muted">Nothing is charged today. Tasks are metered and charged together.</p>
<div class="row"><span>Screen checks (volume tiers)</span><span>$0.08 → $0.04</span></div><div class="row"><span>Name pronunciation</span><span>$0.05 · custom $0.40</span></div><div class="row"><span>Language tasks</span><span>$0.02 – $0.06</span></div>
<form method="post" action="/mock/paylink/complete"><input type="hidden" name="client_reference_id" value="${esc(q.client_reference_id)}">
<p><input type="email" name="email" value="${esc(q.prefilled_email)}" placeholder="billing@company.com"></p>
<label><input type="radio" name="card" value="4242424242424242" checked> 4242 4242 4242 4242 (succeeds)</label>
<label><input type="radio" name="card" value="4000000000000341"> 4000 0000 0000 0341 (later charges fail)</label>
<button>Subscribe</button></form></div></body></html>`;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const { app, billing, config } = createVaaniServer();
  app.listen(config.port, () => {
    console.log('Mobers running.');
    console.log(`  ▶ Website + simulation:  ${config.publicUrl}/`);
    console.log(`  ▶ Worker app (phone):     ${config.publicUrl}/m`);
    console.log(`  billing: ${billing.mode === 'stripe' ? 'Stripe sandbox' : 'offline mock (run `npm run vaani:setup-stripe` with STRIPE_SECRET_KEY for real Stripe)'}`);
    if (config.stripeKeyWithoutSetup) console.log('  ⚠ STRIPE_SECRET_KEY is set but data/vaani-stripe.json is missing: run `npm run vaani:setup-stripe`.');
    if (config.metronome) console.log('  metronome: mirroring usage events');
  });
}
