// Wires the pieces together. Used by the server and by the tests.
import { Store } from './store.js';
import { Ledger } from './ledger.js';
import { AgentPay } from './service.js';
import { StripeBilling } from './billing/stripe.js';
import { MockBilling } from './billing/mock.js';
import { MetronomeIngest } from './billing/metronome.js';
import { makeUpstream } from './upstream.js';
import { PersonalAgent } from './agent/agent.js';

export function buildApp(config, { log = console.log } = {}) {
  const store = new Store(config.dbFile);
  let app; // referenced by the mock's event emitter
  const billing = config.stripe.secretKey
    ? new StripeBilling({ ...config.stripe, publicUrl: config.publicUrl })
    : new MockBilling({ publicUrl: config.publicUrl, store, emit: (evt) => app.handleStripeEvent(evt) });
  if (billing.mode === 'stripe' && !config.stripe.usagePriceId) {
    log('⚠ STRIPE_USAGE_PRICE_ID is not set: run `npm run setup:stripe` first.');
  }
  const metronome = config.metronome ? new MetronomeIngest(config.metronome) : null;
  const ledger = new Ledger(store, { billing, metronome, log });
  const upstream = makeUpstream({ openrouterKey: config.openrouterKey });
  app = new AgentPay({ store, ledger, billing, upstream, log });
  const agent = new PersonalAgent(app, { useClaude: config.useClaude });
  seed(app);
  return { app, agent, store, billing, ledger };
}

// First run: a sensible default mandate so new agents are capped from their first request.
export function seed(app) {
  const s = app.store.state;
  if (!s.mandates.length) {
    app.upsertMandate({
      agentId: '*',
      category: 'ai_tokens',
      allowedModels: [],
      maxPerRequestUsd: 0.25,
      approvalAboveUsd: 0.05,
      dailyCapUsd: 2,
      monthlyCapUsd: 20,
    });
  }
}
