// Plays the whole story against a running AgentPay (npm start).
// Usage: npm run demo   (AGENTPAY_URL and OWNER_TOKEN are optional)
const BASE = process.env.AGENTPAY_URL ?? 'http://localhost:4242';
const OWNER = process.env.OWNER_TOKEN ?? 'demo-owner-token';

const step = (s) => console.log(`\n▶ ${s}`);
const pause = (ms = 150) => new Promise((r) => setTimeout(r, ms));

async function owner(p, body) {
  const res = await fetch(`${BASE}/api${p}`, {
    method: body ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json', 'x-owner-token': OWNER },
    body: body && JSON.stringify(body),
  });
  return res.json();
}

async function agentCall(key, p, body, extraHeaders = {}) {
  const res = await fetch(`${BASE}${p}`, {
    method: body ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}`, ...extraHeaders },
    body: body && JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

async function chat(message) {
  const r = await owner('/chat', { message, sessionId: 'demo' });
  console.log(`  you:   ${message}\n  agent: ${r.reply.replace(/\n/g, '\n         ')}`);
}

async function completeMockCheckout(url) {
  await fetch(`${url}/complete`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'card=4242424242424242',
    redirect: 'manual',
  });
  await pause();
}

step('1. IDENTITY: give an agent its own accountable key');
const { apiKey, agent } = await owner('/agents', { name: 'research-agent' });
console.log(`  ${agent.id} (${agent.keyPrefix}…)`);
console.log('  identity:', (await agentCall(apiKey, '/v1/agent/identity')).body);

step('2. BUDGET: what is it authorized to spend?');
console.log((await agentCall(apiKey, '/v1/agent/budget')).body);

step('Owner saves a card once (Checkout in setup mode). Nothing is charged yet.');
const setup = await owner('/card/setup', {});
if (setup.url.includes('/mock/')) {
  await completeMockCheckout(setup.url);
  console.log('  card saved; metered subscription with a billing threshold started');
} else {
  console.log(`  open ${setup.url} and use test card 4242 4242 4242 4242`);
}

step('Small calls just run, and each one is metered');
for (let i = 0; i < 3; i++) {
  const r = await agentCall(apiKey, '/v1/chat/completions', {
    model: 'anthropic/claude-haiku-5-5',
    max_tokens: 400,
    messages: [{ role: 'user', content: `Summarise paper ${i + 1}` }],
  });
  console.log(`  ${r.status} cost $${r.body.agentpay.cost_usd} (${r.body.agentpay.rule})`);
}

step('Something expensive needs the owner to approve it');
const big = { model: 'anthropic/claude-opus-5-5', max_tokens: 4000, messages: [{ role: 'user', content: 'Write the full literature review' }] };
let r = await agentCall(apiKey, '/v1/chat/completions', big);
console.log(`  ${r.status} ${r.body.error.code}: ${r.body.error.message}`);
const approvalId = r.body.error.approval_id;
await owner(`/approvals/${approvalId}/approve`, {});
console.log(`  owner approved ${approvalId} in the dashboard`);
r = await agentCall(apiKey, '/v1/chat/completions', big, { 'x-agentpay-approval': approvalId });
console.log(`  retry: ${r.status} cost $${r.body.agentpay.cost_usd} (${r.body.agentpay.rule})`);

step('Hard caps hold, even for 25 requests fired at once');
const ov = await owner('/overview');
const mandate = ov.mandates.find((m) => m.agentId === '*' && m.active);
const capUsd = +(ov.wallet.spentTodayMicros / 1e6 + 0.1).toFixed(6);
await owner('/mandates', {
  id: mandate.id, agentId: '*', category: 'ai_tokens', allowedModels: mandate.allowedModels,
  approvalAboveUsd: 0.05, maxPerRequestUsd: 0.25, dailyCapUsd: capUsd, monthlyCapUsd: 20,
});
console.log(`  owner tightened the daily cap: only $0.10 left today`);
const burst = await Promise.all(
  Array.from({ length: 25 }, () =>
    agentCall(apiKey, '/v1/chat/completions', { model: 'anthropic/claude-sonnet-5-5', max_tokens: 3000, messages: [{ role: 'user', content: 'go' }] }),
  ),
);
const counts = {};
for (const x of burst) {
  const k = x.status === 200 ? 'allowed' : x.body.error.code;
  counts[k] = (counts[k] ?? 0) + 1;
}
console.log('  results:', counts);
const spentAfter = (await owner('/overview')).wallet.spentTodayMicros / 1e6;
console.log(`  spent today $${spentAfter.toFixed(6)} vs cap $${capUsd} → cap ${spentAfter <= capUsd ? 'held' : 'BROKEN'}`);

step('3. LEDGER: what did it consume, and is the record intact?');
const led = (await agentCall(apiKey, '/v1/agent/ledger?limit=3')).body;
console.log(`  ${led.total_events} events, $${led.total_cost_usd.toFixed(6)} total, hash chain valid: ${led.chain.valid}`);

step('Earn side: the personal agent bills your clients');
await chat('add client Acme Labs at $45/hour');
await chat('add client LabelCo at $0.08/task');
await chat('log 3.5 hours for Acme on API docs');
await chat('log 400 tasks for LabelCo on bounding boxes');
await chat('invoice Acme');
const pending = (await owner('/overview')).approvals.find((a) => a.kind === 'send_invoice');
const { result: inv } = await owner(`/approvals/${pending.id}/approve`, {});
console.log(`  owner approved; invoice sent: ${inv.hostedUrl}`);
if (inv.hostedUrl.includes('/mock/')) {
  await fetch(`${inv.hostedUrl}/pay`, { method: 'POST', redirect: 'manual' });
  await pause();
  console.log('  client paid with a test card');
}
await chat('how much did I spend and earn?');
console.log(`\nOpen ${BASE} to see it all in the dashboard.`);
