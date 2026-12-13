import fs from 'node:fs';
import path from 'node:path';

export function loadConfig(env = process.env) {
  const dataDir = env.AGENTPAY_DATA_DIR ?? path.resolve('data');
  let stripeIds = {};
  const idsFile = path.join(dataDir, 'stripe-config.json');
  if (fs.existsSync(idsFile)) stripeIds = JSON.parse(fs.readFileSync(idsFile, 'utf8'));
  const port = Number(env.PORT ?? 4242);
  return {
    port,
    publicUrl: env.PUBLIC_URL ?? `http://localhost:${port}`,
    dataDir,
    dbFile: path.join(dataDir, 'db.json'),
    ownerToken: env.OWNER_TOKEN ?? 'demo-owner-token',
    stripe: {
      secretKey: env.STRIPE_SECRET_KEY ?? null,
      webhookSecret: env.STRIPE_WEBHOOK_SECRET ?? null,
      meterEventName: env.STRIPE_METER_EVENT_NAME ?? stripeIds.meterEventName ?? 'agentpay_ai_usage',
      usagePriceId: env.STRIPE_USAGE_PRICE_ID ?? stripeIds.usagePriceId ?? null,
    },
    metronome: env.METRONOME_API_KEY ? { apiKey: env.METRONOME_API_KEY, customerId: env.METRONOME_CUSTOMER_ID } : null,
    openrouterKey: env.OPENROUTER_API_KEY ?? null,
    useClaude: Boolean(env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN || env.AGENT_MODE === 'claude'),
  };
}
