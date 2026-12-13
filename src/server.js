import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.js';
import { buildApp, seed } from './app.js';
import { emptyState } from './store.js';
import { HttpError } from './service.js';
import { mockCheckoutPage, mockInvoicePage } from './mock-pages.js';

export function createServer(config = loadConfig(), opts = {}) {
  const { app, agent, billing } = buildApp(config, opts);
  const server = express();
  const here = path.dirname(fileURLToPath(import.meta.url));

  // Stripe needs the raw body to verify the signature, so this route comes before express.json().
  server.post('/webhooks/stripe', express.raw({ type: 'application/json' }), async (req, res) => {
    let event;
    try {
      event = billing.constructEvent(req.body, req.headers['stripe-signature']);
    } catch (e) {
      return res.status(400).send(`Webhook signature verification failed: ${e.message}`);
    }
    try {
      res.json(await app.handleStripeEvent(event));
    } catch (e) {
      console.error('webhook handler error', e);
      res.status(500).json({ error: e.message });
    }
  });

  server.use(express.json({ limit: '1mb' }));

  // ---------- Agent-facing: the metered, permissioned AI gateway (OpenAI-compatible) ----------
  server.post('/v1/chat/completions', wrap(async (req, res) => {
    const key = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
    const caller = app.authenticateAgent(key);
    if (!caller) throw new HttpError(401, 'invalid_agent_key', 'Missing or invalid AgentPay agent key.');
    const out = await app.chatCompletion(caller, req.body, { approvalId: req.headers['x-agentpay-approval'] });
    res.json(out);
  }));

  // The three primitives, for any agent holding its own key (used by the MCP server).
  const agentAuth = (req, res, next) => {
    const key = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
    req.agent = app.authenticateAgent(key);
    if (!req.agent) return res.status(401).json({ error: { code: 'invalid_agent_key', message: 'Missing or invalid AgentPay agent key.' } });
    next();
  };
  server.get('/v1/agent/identity', agentAuth, (req, res) => res.json(app.agentIdentity(req.agent)));
  server.get('/v1/agent/budget', agentAuth, (req, res) => res.json(app.agentBudget(req.agent)));
  server.get('/v1/agent/ledger', agentAuth, (req, res) => res.json(app.agentLedger(req.agent, { limit: Math.min(100, Number(req.query.limit) || 20) })));
  server.post('/v1/agent/quote', agentAuth, wrap(async (req, res) => res.json(app.quote(req.agent, req.body))));
  server.get('/v1/agent/approvals/:id', agentAuth, (req, res) => {
    const a = app.store.state.approvals.find((x) => x.id === req.params.id && x.requestedBy === `agent:${req.agent.id}`);
    if (!a) return res.status(404).json({ error: { code: 'not_found', message: 'No such approval for this agent.' } });
    res.json({ id: a.id, status: a.status, summary: a.summary, used: Boolean(a.usedAt), expires_at: a.expiresAt });
  });
  server.post('/v1/agent/work', agentAuth, wrap(async (req, res) => res.json(app.logWork({ ...req.body, actor: `agent:${req.agent.id}` }))));
  server.get('/v1/ledger/verify', (req, res) => res.json(app.ledger.verify()));

  server.get('/v1/models', (req, res) => {
    import('./pricing.js').then(({ RATE_CARD, DEFAULT_MARGIN }) =>
      res.json({
        object: 'list',
        data: Object.entries(RATE_CARD).map(([id, r]) => ({
          id,
          object: 'model',
          name: r.label,
          pricing_usd_per_million_tokens: { input: +(r.input * (1 + DEFAULT_MARGIN)).toFixed(4), output: +(r.output * (1 + DEFAULT_MARGIN)).toFixed(4) },
        })),
      }),
    );
  });

  // ---------- Owner-facing API (the dashboard). Agent keys are not accepted here. ----------
  const owner = (req, res, next) => {
    const token = req.headers['x-owner-token'] ?? parseCookie(req.headers.cookie)['ap_owner'];
    if (token !== config.ownerToken) return res.status(401).json({ error: { code: 'owner_only', message: 'Owner session required.' } });
    next();
  };
  const api = express.Router();
  api.use(owner);

  api.get('/overview', wrap(async (req, res) => {
    const o = app.overview();
    const u = app.store.state.user;
    o.upcomingInvoice = u.stripeCustomerId ? await billing.previewUpcoming({ customerId: u.stripeCustomerId, subscriptionId: u.subscriptionId }).catch(() => null) : null;
    o.agentMode = agent.mode;
    res.json(o);
  }));
  api.post('/card/setup', wrap(async (req, res) => res.json(await app.startCardSetup())));
  api.post('/credit/topup', wrap(async (req, res) => res.json(await app.startTopup(req.body.amountUsd))));
  api.post('/agents', wrap(async (req, res) => res.json(app.createAgent(req.body))));
  api.post('/agents/:id/revoke', wrap(async (req, res) => res.json(app.revokeAgent(req.params.id))));
  api.post('/mandates', wrap(async (req, res) => res.json(app.upsertMandate(req.body, 'owner'))));
  api.post('/approvals/:id/:decision', wrap(async (req, res) => {
    if (!['approve', 'deny'].includes(req.params.decision)) throw new HttpError(400, 'bad_decision', 'Use approve or deny.');
    res.json(await app.decideApproval(req.params.id, req.params.decision, 'owner'));
  }));
  api.post('/clients', wrap(async (req, res) => res.json(app.addClient(req.body))));
  api.post('/work', wrap(async (req, res) => res.json(app.logWork({ ...req.body, actor: 'owner' }))));
  api.post('/clients/:id/invoice', wrap(async (req, res) => res.json(await app.sendInvoice(req.params.id))));
  api.post('/settings', wrap(async (req, res) => {
    const u = app.store.state.user;
    if (req.body.autoSendMaxUsd != null) u.invoicing.autoSendMaxMicros = Math.round(Number(req.body.autoSendMaxUsd) * 1e6);
    if (req.body.settlementThresholdUsd != null) {
      const v = Number(req.body.settlementThresholdUsd);
      if (!(v >= 1 && v <= 500)) throw new HttpError(400, 'bad_threshold', 'Threshold must be between $1 and $500.');
      u.settlementThresholdMicros = Math.round(v * 1e6);
    }
    app.store.audit('owner', 'settings.updated', req.body);
    res.json(u);
  }));
  api.post('/chat', wrap(async (req, res) => {
    const text = String(req.body.message ?? '').slice(0, 4000);
    if (!text) throw new HttpError(400, 'empty', 'message is required');
    res.json(await agent.chat(req.body.sessionId ?? 'default', text));
  }));
  api.get('/events', (req, res) => {
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.flushHeaders();
    const send = (evt) => res.write(`data: ${JSON.stringify(evt)}\n\n`);
    app.listeners.add(send);
    const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
    req.on('close', () => {
      clearInterval(ping);
      app.listeners.delete(send);
    });
  });
  // Demo controls (offline mock mode only): reset everything, and simulate tampering with a past
  // ledger entry so the audience can watch verification catch it.
  api.post('/demo/reset', wrap(async (req, res) => {
    if (billing.mode !== 'mock') throw new HttpError(403, 'mock_only', 'Reset is only available in offline mock mode.');
    app.store.state = emptyState();
    app.store.state.mock = { customers: {}, sessions: {}, invoices: {}, subs: {} };
    app.ledger.reservations.clear();
    seed(app);
    app.store.save();
    app.notify('reset', {});
    res.json({ ok: true });
  }));
  api.post('/demo/tamper', wrap(async (req, res) => {
    if (billing.mode !== 'mock') throw new HttpError(403, 'mock_only', 'Tamper simulation is only available in offline mock mode.');
    const usage = app.store.state.usage;
    if (!usage.length) throw new HttpError(409, 'empty', 'No ledger entries yet.');
    const target = usage[Math.min(usage.length - 1, Number(req.body.index ?? 1))];
    if (req.body.restore) {
      if (target.tamperedFrom != null) {
        target.costMicros = target.tamperedFrom;
        delete target.tamperedFrom;
      }
    } else if (target.tamperedFrom == null) {
      target.tamperedFrom = target.costMicros;
      target.costMicros = 1; // "someone quietly rewrote a past charge"
    }
    app.store.save();
    res.json({ target: target.id, verify: app.ledger.verify() });
  }));
  api.get('/ledger', (req, res) => {
    const limit = Math.min(200, Number(req.query.limit) || 30);
    res.json({ chain: app.ledger.verify(), events: app.store.state.usage.slice(-limit) });
  });

  server.use('/api', api);

  // ---------- Offline stand-ins for Stripe-hosted pages (mock mode only) ----------
  if (billing.mode === 'mock') {
    server.get('/mock/checkout/:id', (req, res) => {
      const s = billing.getSession(req.params.id);
      if (!s) return res.status(404).send('Unknown session');
      res.type('html').send(mockCheckoutPage(s));
    });
    server.post('/mock/checkout/:id/complete', express.urlencoded({ extended: false }), wrap(async (req, res) => {
      await billing.completeCheckout(req.params.id, { card: req.body.card });
      res.redirect(`/?${billing.getSession(req.params.id).mode === 'setup' ? 'setup' : 'topup'}=done`);
    }));
    server.get('/mock/invoice/:id', (req, res) => {
      const inv = billing.getInvoice(req.params.id);
      if (!inv) return res.status(404).send('Unknown invoice');
      res.type('html').send(mockInvoicePage(inv));
    });
    server.post('/mock/invoice/:id/pay', wrap(async (req, res) => {
      await billing.payClientInvoice(req.params.id);
      res.redirect(`/mock/invoice/${req.params.id}`);
    }));
  }

  // ---------- Dashboard ----------
  server.get(['/', '/demo', '/demo.html'], (req, res, next) => {
    // Single-user demo: the dashboard gets the owner session cookie. Replace with real login.
    res.cookie('ap_owner', config.ownerToken, { httpOnly: true, sameSite: 'strict' });
    next();
  });
  server.get('/demo', (req, res) => res.sendFile(path.join(here, '..', 'public', 'demo.html')));
  server.use(express.static(path.join(here, '..', 'public')));

  server.use((err, req, res, _next) => {
    const status = err.status ?? 500;
    if (status >= 500) console.error(err);
    res.status(status).json({ error: { code: err.code ?? 'internal', message: err.message, ...(err.extra ?? {}) } });
  });

  return { server, app, agent, billing, config };
}

function wrap(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

function parseCookie(header = '') {
  return Object.fromEntries(header.split(';').map((p) => p.trim().split('=')).filter((p) => p[0]).map(([k, ...v]) => [k, decodeURIComponent(v.join('='))]));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const { server, billing, agent, config } = createServer();
  server.listen(config.port, () => {
    console.log(`AgentPay running.`);
    console.log(`  ▶ Demo stage:  ${config.publicUrl}/demo`);
    console.log(`  ▶ Dashboard:   ${config.publicUrl}/`);
    console.log(`  billing: ${billing.mode === 'stripe' ? 'Stripe (sandbox keys)' : 'offline mock (set STRIPE_SECRET_KEY for real Stripe)'}`);
    console.log(`  personal agent: ${agent.mode === 'claude' ? 'Claude' : 'rule-based (set ANTHROPIC_API_KEY for Claude)'}`);
    console.log(`  AI upstream: ${config.openrouterKey ? 'OpenRouter' : 'simulator (set OPENROUTER_API_KEY for real models)'}`);
  });
}
