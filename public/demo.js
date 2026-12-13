// AgentPay live demo stage. Every step calls the real AgentPay API: owner actions use the
// owner session, agent actions use the agent's own key, exactly as an external agent would.
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const money = (usdValue, digits = 2) => `$${Number(usdValue).toFixed(digits)}`;
const micro = (m, precise = false) => {
  const d = (m ?? 0) / 1e6;
  if (precise || (Math.abs(d) < 0.01 && m)) return `$${d.toFixed(6).replace(/0+$/, '').replace(/\.$/, '.00')}`;
  return `$${d.toFixed(2)}`;
};
const time = (iso) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });

const DEMO_MANDATE = { approvalAboveUsd: 0.05, maxPerRequestUsd: 0.25, dailyCapUsd: 2, monthlyCapUsd: 20 };
const S = JSON.parse(sessionStorage.ap_demo ?? '{}'); // { key, agent, done: [] }
S.done ??= [];
const persist = () => (sessionStorage.ap_demo = JSON.stringify(S));
let overview = null;

// ---------- API helpers ----------
async function owner(path, body) {
  const res = await fetch(`/api${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error?.message ?? res.statusText);
  return data;
}

async function agentApi(path, body, headers = {}) {
  const res = await fetch(path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${S.key}`, ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

const complete = (model, max_tokens, content, approval) =>
  agentApi('/v1/chat/completions', { model, max_tokens, messages: [{ role: 'user', content }] }, approval ? { 'X-AgentPay-Approval': approval } : {});

async function setMandate(overrides = {}) {
  const o = await owner('/overview');
  const m = o.mandates.find((x) => x.active && x.agentId === '*' && x.category === 'ai_tokens');
  // Never restore a cap below what was already spent in earlier steps: keep $2 of headroom.
  const spentToday = o.wallet.spentTodayMicros / 1e6;
  const spentMonth = o.wallet.spentMonthMicros / 1e6;
  const base = {
    ...DEMO_MANDATE,
    dailyCapUsd: Math.max(DEMO_MANDATE.dailyCapUsd, Math.ceil(spentToday) + 2),
    monthlyCapUsd: Math.max(DEMO_MANDATE.monthlyCapUsd, Math.ceil(spentMonth) + 20),
  };
  return owner('/mandates', { id: m?.id, agentId: '*', category: 'ai_tokens', allowedModels: [], ...base, ...overrides });
}

async function waitFor(fn, { timeout = 20_000, every = 400 } = {}) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await sleep(every);
  }
  return null;
}

async function ensureAgent() {
  if (S.key) {
    const r = await agentApi('/v1/agent/identity');
    if (r.status === 200) return;
  }
  const { apiKey, agent } = await owner('/agents', { name: 'research-agent' });
  S.key = apiKey;
  S.agent = agent;
  persist();
}

// ---------- the steps ----------
const STEPS = [
  {
    tag: 'Identity',
    title: 'Give the agent an accountable identity',
    lead: 'Instead of one shared API key, each agent gets its own key. Every call it makes is metered to its id and billed to its owner, and it can be revoked on its own.',
    stripe: 'The owner is a <b>Stripe Customer</b>; the agent is an identity under that customer.',
    async run(v) {
      const { apiKey, agent } = await owner('/agents', { name: 'research-agent' });
      S.key = apiKey;
      S.agent = agent;
      persist();
      const id = (await agentApi('/v1/agent/identity')).body;
      v.innerHTML = `
        <div class="idcard">
          <div class="avatar">🤖</div>
          <div>
            <div class="name">${esc(id.name)}</div>
            <div class="muted">acts on behalf of ${esc(id.owner.name)}</div>
            <dl class="kv">
              <dt>agent id</dt><dd>${esc(id.agent_id)}</dd>
              <dt>status</dt><dd style="color:var(--ok)">${esc(id.status)}</dd>
              <dt>key</dt><dd>${esc(id.key_prefix)}… (shown once, hashed at rest)</dd>
              <dt>spends under</dt><dd>${esc(id.mandate_id)}</dd>
            </dl>
            <div class="keybox">${esc(id.accountable_to)}</div>
          </div>
        </div>
        <div class="http k">GET /v1/agent/identity   Authorization: Bearer ${esc(apiKey.slice(0, 14))}…  → 200</div>`;
    },
  },
  {
    tag: 'Budget',
    title: 'Delegate a spending authority',
    lead: 'The human sets the rules. The agent can read them, but nothing it holds can change them: no tool, no endpoint, no key.',
    stripe: 'Enforced before any <b>Billing Meter</b> event is sent: the worst-case cost of each call is reserved against the caps.',
    async run(v) {
      await ensureAgent();
      await setMandate();
      const b = (await agentApi('/v1/agent/budget')).body;
      const m = b.mandate;
      const rules = [
        [money(m.ask_owner_above_usd), 'ask the owner above', 'needs a human click'],
        [money(m.max_per_request_usd), 'max per request', 'hard limit'],
        [money(m.daily_cap_usd), 'daily cap', `${money(b.remaining_today_usd, 4)} left today`],
        [money(m.monthly_cap_usd), 'monthly cap', `${money(b.remaining_this_month_usd, 4)} left`],
      ];
      v.innerHTML = `
        <div class="budget-grid">${rules.map(([val, l, who], i) => `<div class="rule" style="animation-delay:${i * 80}ms"><div class="v">${val}</div><div class="l">${l}</div><div class="who">${esc(who)}</div></div>`).join('')}</div>
        <div class="http k">GET /v1/agent/budget → models: ${esc(Array.isArray(m.allowed_models) ? m.allowed_models.join(', ') : m.allowed_models)} · scope: ${esc(m.scope)}</div>
        <div class="http e">POST /api/mandates with the agent's key → 401 owner_only   (the agent cannot raise its own limits)</div>`;
    },
  },
  {
    tag: 'Stripe',
    title: 'Save a card once, with Stripe Checkout',
    lead: "Nobody re-authenticates a $0.0004 charge. The owner saves a card once in setup mode; usage then adds up and is charged in one go when it reaches the threshold.",
    stripe: '<b>Checkout (setup mode)</b> → <b>webhook</b> checkout.session.completed → <b>Subscription</b> on a metered price with a <b>billing threshold</b> (amount_gte $5).',
    async run(v) {
      const popup = window.open('', '_blank');
      const s = await owner('/card/setup', {});
      if (popup) popup.location = s.url;
      v.innerHTML = `
        <div class="panel"><div class="big-num" id="cardState">Waiting for Checkout…</div>
        <p class="muted">Checkout opened in a new tab. Use test card <b>4242 4242 4242 4242</b>. ${popup ? '' : `Pop-up blocked: <a href="${esc(s.url)}" target="_blank" rel="noopener">open Checkout ↗</a>`}</p></div>`;
      const ok = await waitFor(async () => (await owner('/overview')).user.cardOnFile, { timeout: 180_000, every: 1000 });
      $('#cardState').innerHTML = ok ? '<span style="color:var(--ok)">✓ Card saved · metered plan active</span>' : 'Timed out waiting for Checkout. Run the step again.';
      if (!ok) throw new Error('Checkout not completed');
    },
  },
  {
    tag: 'Meter',
    title: 'The agent works: micro-charges add up',
    lead: 'Each call goes through the AgentPay gateway (OpenAI-compatible). It is checked against the mandate, metered to a fraction of a cent, and recorded. No card prompt, no per-call fee.',
    stripe: 'Each call = one <b>Billing Meter event</b> (value in micro-dollars, identifier = ledger id, so retries never double-bill).',
    async run(v) {
      await ensureAgent();
      await setMandate();
      v.innerHTML = `<div class="meter"><ul class="calls" id="calls"></ul>
        <div class="panel"><div class="muted">spent by this agent</div><div class="big-num" id="runTotal">$0.000000</div>
        <div class="bar lg"><div id="thr"></div></div><div class="muted" id="thrText"></div></div></div>`;
      const prompts = ['Summarise paper 1', 'Extract entities from the brief', 'Classify 40 support tickets', 'Draft 3 subject lines', 'Translate the abstract', 'Rank 10 search results', 'Summarise paper 2', 'Tag the dataset rows'];
      let total = 0;
      for (const p of prompts) {
        const r = await complete('anthropic/claude-haiku-5-5', 400, p);
        const li = document.createElement('li');
        if (r.status === 200) {
          total += r.body.agentpay.cost_usd;
          li.innerHTML = `<span>${esc(p)} <span class="muted">· Haiku · ${r.body.usage.prompt_tokens}+${r.body.usage.completion_tokens} tok</span></span><span class="c">${money(r.body.agentpay.cost_usd, 6)}</span>`;
        } else {
          li.className = 'blocked';
          li.innerHTML = `<span>${esc(p)}</span><span class="c">${esc(r.body.error.code)}</span>`;
        }
        $('#calls').append(li);
        $('#runTotal').textContent = money(total, 6);
        const o = await owner('/overview');
        const pct = Math.min(100, (o.wallet.owedUnsettledMicros / o.wallet.settlementThresholdMicros) * 100);
        $('#thr').style.width = `${Math.max(pct, 0.8)}%`;
        $('#thrText').textContent = `${micro(o.wallet.owedUnsettledMicros, true)} owed of ${micro(o.wallet.settlementThresholdMicros)} before the card is charged`;
        await sleep(220);
      }
    },
  },
  {
    tag: 'Approve',
    title: 'Expensive call → only a human can say yes',
    lead: 'The agent asks for a long Opus report. Its worst-case cost is above the "ask me" line, so the gateway answers HTTP 402 with an approval id. The agent waits; the owner decides.',
    stripe: 'Nothing is reported to the <b>Billing Meter</b> until the call is allowed. An approval is single-use and bound to this agent, model and amount.',
    async run(v) {
      await ensureAgent();
      await setMandate();
      const prompt = 'Write the full literature review on agent payments';
      const r = await complete('anthropic/claude-opus-5-5', 4000, prompt);
      if (r.status !== 402 || !r.body.error.approval_id) throw new Error(`Expected 402 with an approval, got ${r.status}`);
      const apr = r.body.error.approval_id;
      v.innerHTML = `
        <div class="http e">POST /v1/chat/completions  model=claude-opus-5-5 max_tokens=4000
→ 402 ${esc(r.body.error.code)}  worst case ${money(r.body.error.worst_case_usd, 4)}  approval_id=${esc(apr)}</div>
        <div class="approval-big" id="aprBox">
          <div class="muted">📱 Owner notification</div>
          <div class="t">research-agent wants to spend up to ${money(r.body.error.worst_case_usd, 4)} on one Claude Opus 5.5 request</div>
          <div class="muted">Above your $0.05 "ask me" line · expires in 60 min · single use</div>
          <div class="btns"><button class="ok" id="aprYes">Approve</button><button class="bad" id="aprNo">Deny</button></div>
        </div>
        <div id="aprResult"></div>`;
      await new Promise((resolve) => {
        $('#aprYes').onclick = async () => {
          await owner(`/approvals/${apr}/approve`, {});
          $('#aprBox').innerHTML = '<div class="t" style="color:var(--ok)">✓ Approved by owner</div>';
          const r2 = await complete('anthropic/claude-opus-5-5', 4000, prompt, apr);
          $('#aprResult').innerHTML = `<div class="http k">Agent retries with X-AgentPay-Approval: ${esc(apr)}
→ ${r2.status}  cost ${money(r2.body.agentpay?.cost_usd ?? 0, 6)}  rule=${esc(r2.body.agentpay?.rule)}</div>`;
          const r3 = await complete('anthropic/claude-opus-5-5', 4000, prompt, apr);
          $('#aprResult').innerHTML += `<div class="http e">Same approval used again → ${r3.status} ${esc(r3.body.error?.code)}   (approvals are single-use)</div>`;
          resolve();
        };
        $('#aprNo').onclick = async () => {
          await owner(`/approvals/${apr}/deny`, {});
          $('#aprBox').innerHTML = '<div class="t" style="color:var(--bad)">✗ Denied by owner</div>';
          const r2 = await complete('anthropic/claude-opus-5-5', 4000, prompt, apr);
          $('#aprResult').innerHTML = `<div class="http e">Agent retries anyway → ${r2.status} ${esc(r2.body.error?.code)}. Nothing was spent.</div>`;
          resolve();
        };
      });
    },
  },
  {
    tag: 'Cap',
    title: 'A hard cap that holds under fire',
    lead: 'The owner leaves only $0.10 in today\'s budget. The agent fires 25 requests at the same instant. Each one reserves its worst case first, so the cap cannot be overshot, and calls near the edge are shortened to fit instead of failing.',
    stripe: 'Only allowed calls ever reach the <b>Billing Meter</b>. Blocked calls cost nothing.',
    async run(v) {
      await ensureAgent();
      const o = await owner('/overview');
      const cap = +(o.wallet.spentTodayMicros / 1e6 + 0.1).toFixed(6);
      await setMandate({ dailyCapUsd: cap });
      v.innerHTML = `<div class="cap-line"><span>25 concurrent Sonnet calls, max_tokens 3000 each</span><span id="capCount"></span></div>
        <div class="burst" id="burst">${Array.from({ length: 25 }, (_, i) => `<div class="tile" id="t${i}">${i + 1}</div>`).join('')}</div>
        <div class="panel" style="margin-top:16px;max-width:620px"><div class="cap-line"><span>spent today</span><span id="capText"></span></div><div class="bar lg"><div id="capBar"></div></div><div id="capVerdict" class="verdict"></div></div>`;
      let ok = 0;
      let no = 0;
      await Promise.all(
        Array.from({ length: 25 }, async (_, i) => {
          const r = await complete('anthropic/claude-sonnet-5-5', 3000, `Burst request ${i + 1}`);
          const t = $(`#t${i}`);
          if (r.status === 200) {
            ok++;
            t.className = 'tile ok';
            t.textContent = r.body.agentpay.max_tokens_applied < 3000 ? `✓ ${r.body.agentpay.max_tokens_applied}` : '✓';
          } else {
            no++;
            t.className = 'tile no';
            t.textContent = '402';
          }
          $('#capCount').textContent = `${ok} allowed · ${no} blocked`;
        }),
      );
      const after = await owner('/overview');
      const spent = after.wallet.spentTodayMicros / 1e6;
      $('#capText').textContent = `${money(spent, 6)} of ${money(cap, 6)} cap`;
      $('#capBar').style.width = `${Math.min(100, (spent / cap) * 100)}%`;
      $('#capVerdict').innerHTML = spent <= cap ? '<span class="ok" style="color:var(--ok)">✓ Cap held. Never overshot, even with 25 calls in flight.</span>' : '<span style="color:var(--bad)">✗ Cap exceeded</span>';
      await setMandate(); // back to demo limits
    },
  },
  {
    tag: 'Ledger',
    title: 'A ledger you can verify, not just read',
    lead: 'Every call is an idempotent usage event, hash-linked to the one before it. Quietly rewrite one past charge and verification fails at that exact entry, and every entry after it.',
    stripe: 'Same ledger ids are the <b>Billing Meter event identifiers</b> (and Metronome transaction ids), so the invoice can be traced back to each call.',
    async run(v) {
      await renderChain(v);
    },
  },
  {
    tag: 'Settle',
    title: 'Many micro-calls, one card charge',
    lead: 'The agent keeps working. When the owed total crosses $5, Stripe invoices the subscription and charges the saved card once, for every call since the last charge.',
    stripe: '<b>Billing threshold</b> → <b>Invoice</b> → off-session charge → <b>webhook</b> invoice.paid → AgentPay settles the ledger. If the charge fails, invoice.payment_failed suspends every agent.',
    async run(v) {
      await ensureAgent();
      let o = await owner('/overview');
      if (!o.user.cardOnFile) throw new Error('Save a card first (step 3).');
      await setMandate({ approvalAboveUsd: 1, maxPerRequestUsd: 1, dailyCapUsd: 25, monthlyCapUsd: 50 });
      const before = o.wallet.settlements.length;
      v.innerHTML = `<div class="panel" style="max-width:640px"><div class="cap-line"><span>owed, not yet charged</span><span id="sOwed"></span></div>
        <div class="bar lg"><div id="sBar"></div></div><div class="cap-line"><span id="sCalls">0 calls</span><span>card charged at ${micro(o.wallet.settlementThresholdMicros)}</span></div></div><div id="receipt"></div>`;
      let calls = 0;
      for (; calls < 80; calls++) {
        const r = await complete('anthropic/claude-opus-5-5', 20_000, `Deep research task ${calls + 1}: ${'context '.repeat(200)}`);
        if (r.status !== 200) throw new Error(r.body.error.message);
        o = await owner('/overview');
        $('#sCalls').textContent = `${calls + 1} calls`;
        $('#sOwed').textContent = micro(o.wallet.owedUnsettledMicros, true);
        $('#sBar').style.width = `${Math.min(100, (o.wallet.owedUnsettledMicros / o.wallet.settlementThresholdMicros) * 100)}%`;
        if (o.wallet.settlements.length > before) break;
        await sleep(60);
      }
      const settled = await waitFor(async () => {
        const x = await owner('/overview');
        return x.wallet.settlements.length > before ? x.wallet.settlements[0] : null;
      });
      if (!settled) throw new Error('No settlement yet. With real Stripe, check that `stripe listen` is forwarding webhooks.');
      $('#sBar').style.width = '0%';
      $('#sOwed').textContent = '$0.00';
      $('#receipt').innerHTML = `<div class="approval-big" style="border-color:#2c6b52;background:#13301f;margin-top:16px">
        <div class="muted">🧾 Stripe invoice paid (${esc(settled.reason)})</div>
        <div class="t">${micro(settled.amountPaidMicros)} charged once, covering ${settled.usageIds.length} metered calls</div>
        <div class="muted">${esc(settled.stripeInvoiceId)} · ledger settled · no per-call card fees</div></div>`;
      await setMandate();
    },
  },
  {
    tag: 'Earn',
    title: 'The other side: your agent gets you paid',
    lead: "The same person earns money: freelance hours, annotation tasks. They tell their personal agent what they did; it drafts the invoice. Sending it still needs the owner's OK.",
    stripe: '<b>Invoicing</b> (send_invoice, one line per logged entry) → hosted invoice page → <b>webhook</b> invoice.paid → earnings and net update.',
    async run(v) {
      v.innerHTML = `<div class="convo" id="convo"></div><div id="earnOut"></div>`;
      const say = async (text) => {
        $('#convo').insertAdjacentHTML('beforeend', `<div class="bubble me">${esc(text)}</div>`);
        await sleep(250);
        const r = await owner('/chat', { message: text, sessionId: 'stage' });
        $('#convo').insertAdjacentHTML('beforeend', `<div class="bubble ai">${esc(r.reply)}</div>`);
        await sleep(350);
      };
      await say('add client Acme Labs at $45/hour');
      await say('log 3.5 hours for Acme on API docs');
      await say('log 6 hours for Acme on agent integration');
      await say('invoice Acme');
      const pending = (await owner('/overview')).approvals.find((a) => a.kind === 'send_invoice');
      if (!pending) throw new Error('No invoice approval found');
      $('#earnOut').innerHTML = `<div class="approval-big" id="invApr" style="margin-top:14px">
        <div class="muted">📱 Owner notification</div><div class="t">${esc(pending.summary)}</div>
        <div class="btns"><button class="ok" id="invYes">Approve & send</button></div></div>`;
      await new Promise((resolve) => {
        $('#invYes').onclick = async () => {
          const { result: inv } = await owner(`/approvals/${pending.id}/approve`, {});
          const mock = inv.hostedUrl.includes('/mock/');
          $('#invApr').innerHTML = `<div class="t" style="color:var(--ok)">✓ Invoice sent: ${micro(inv.amountMicros)}</div>
            <div class="btns"><a class="ghost" href="${esc(inv.hostedUrl)}" target="_blank" rel="noopener">Open client's invoice page ↗</a>
            ${mock ? '<button id="clientPays">Client pays with test card</button>' : ''}</div><div id="paidState" class="muted" style="margin-top:8px">Waiting for the client to pay…</div>`;
          if (mock) $('#clientPays').onclick = () => fetch(`${inv.hostedUrl}/pay`, { method: 'POST' });
          const paid = await waitFor(async () => (await owner('/overview')).earnings.invoices.find((i) => i.id === inv.id && i.status === 'paid'), { timeout: 300_000, every: 800 });
          const o = await owner('/overview');
          $('#paidState').innerHTML = paid
            ? `<div class="budget-grid" style="margin-top:8px">
                <div class="rule"><div class="v" style="color:var(--ok)">${micro(o.earnings.paidThisMonthMicros)}</div><div class="l">paid to you this month</div></div>
                <div class="rule"><div class="v">${micro(o.wallet.spentMonthMicros, true)}</div><div class="l">AI spend this month</div></div>
                <div class="rule"><div class="v">${micro(o.earnings.paidThisMonthMicros - o.wallet.spentMonthMicros)}</div><div class="l">net</div></div></div>`
            : 'Not paid yet.';
          resolve();
        };
      });
    },
  },
  {
    tag: 'Recap',
    title: 'Identity · Budget · Ledger, on Stripe',
    lead: 'Any agent can plug in over MCP (agentpay_identity, agentpay_budget, agentpay_quote, agentpay_complete, agentpay_ledger) or the OpenAI-compatible HTTP API.',
    stripe: '',
    async run(v) {
      const o = await owner('/overview');
      v.innerHTML = `<div class="finale">
          <div class="rule"><div class="v">${o.agents.length}</div><div class="l">agent identities</div></div>
          <div class="rule"><div class="v">${o.wallet.requestsThisMonth}</div><div class="l">metered calls</div></div>
          <div class="rule"><div class="v">${micro(o.wallet.spentMonthMicros, true)}</div><div class="l">AI spend, to the micro-dollar</div></div>
          <div class="rule"><div class="v">${o.wallet.settlements.length}</div><div class="l">card charge(s) for all of it</div></div>
          <div class="rule"><div class="v" style="color:${o.ledgerChain.valid ? 'var(--ok)' : 'var(--bad)'}">${o.ledgerChain.valid ? '✓ valid' : '✗ broken'}</div><div class="l">hash-chained ledger</div></div>
          <div class="rule"><div class="v">${micro(o.earnings.paidThisMonthMicros)}</div><div class="l">earned via invoices</div></div>
        </div>
        <ul class="stripe-list">
          <li>Checkout (setup mode) to save the card</li>
          <li>Billing Meters + metered price</li>
          <li>Subscription billing threshold</li>
          <li>Checkout + Billing credit grants (top-ups)</li>
          <li>Invoices preview (upcoming charge)</li>
          <li>Invoicing (send_invoice) for clients</li>
          <li>Webhooks: settle, mark paid, suspend</li>
          <li>Metronome ingest (same transaction ids)</li>
        </ul>
        <div class="http k">claude mcp add agentpay --env AGENTPAY_URL=http://localhost:4242 --env AGENTPAY_AGENT_KEY=ap_live_… -- node src/mcp.js</div>`;
    },
  },
];

// ---------- ledger chain visual (step 7) ----------
async function renderChain(v) {
  const data = await owner('/ledger?limit=6');
  if (!data.events.length) {
    v.innerHTML = '<div class="panel">No ledger entries yet. Run the metering step first.</div>';
    return;
  }
  const brokenId = data.chain.valid ? null : data.chain.eventId;
  let seenBad = false;
  const blocks = data.events.map((e, i) => {
    const bad = e.id === brokenId;
    const cls = bad ? 'bad' : seenBad ? 'after-bad' : '';
    if (bad) seenBad = true;
    const link = i === 0 ? '' : `<div class="link ${bad || cls ? 'bad' : ''}">${bad ? '✗' : '→'}</div>`;
    return `${link}<div class="block ${cls}" style="animation-delay:${i * 70}ms">
      <div class="muted">${esc(e.model.split('/')[1])}</div>
      <div class="amt">${micro(e.costMicros, true)}</div>
      <div class="h">prev ${esc(e.prevHash.slice(0, 10))}</div>
      <div class="h">hash ${esc(e.hash.slice(0, 10))}</div></div>`;
  });
  const mock = overview?.mode === 'mock';
  v.innerHTML = `<div class="chain">${blocks.join('')}</div>
    <div class="verdict ${data.chain.valid ? 'ok' : 'bad'}">${data.chain.valid
      ? `✓ Chain verified · ${data.chain.events} events · head ${esc(data.chain.headHash.slice(0, 16))}…`
      : `✗ Tampering detected at event #${data.chain.brokenAt} (${esc(data.chain.eventId)})`}</div>
    <div class="stage-actions">
      ${mock ? (data.chain.valid ? '<button class="bad" id="tamper">✎ Quietly rewrite a past charge</button>' : '<button class="ok" id="restore">↺ Restore the original record</button>') : '<span class="muted">Tamper simulation is available in offline mode.</span>'}
      <button class="secondary" id="reverify">Re-verify</button>
    </div>
    <div class="http k">GET /v1/ledger/verify → ${esc(JSON.stringify(data.chain))}</div>`;
  const idx = Math.max(0, data.chain.events - 4);
  $('#tamper')?.addEventListener('click', async () => {
    await owner('/demo/tamper', { index: idx });
    await renderChain(v);
    refreshTop();
  });
  $('#restore')?.addEventListener('click', async () => {
    await owner('/demo/tamper', { index: idx, restore: true });
    await renderChain(v);
    refreshTop();
  });
  $('#reverify').addEventListener('click', () => renderChain(v));
}

// ---------- stage machinery ----------
let current = 0;

function renderSteps() {
  $('#steps').innerHTML = STEPS.map(
    (s, i) => `<button class="step ${i === current ? 'active' : ''} ${S.done.includes(i) ? 'done' : ''}" data-step="${i}">
      <span class="dot">${S.done.includes(i) ? '✓' : i + 1}</span><span><span class="tag">${esc(s.tag)}</span>${esc(s.title)}</span></button>`,
  ).join('');
}

function show(i) {
  current = i;
  const s = STEPS[i];
  $('#stageNum').textContent = i + 1;
  $('#stageTitle').textContent = s.title;
  $('#stageLead').textContent = s.lead;
  $('#stripeNote').innerHTML = s.stripe ? `Stripe: ${s.stripe}` : '';
  $('#visual').innerHTML = '';
  $('#stageStatus').textContent = '';
  $('#nextBtn').style.display = i < STEPS.length - 1 ? '' : 'none';
  for (const p of ['Identity', 'Budget', 'Ledger']) $(`#prim${p}`).classList.toggle('lit', s.tag === p);
  renderSteps();
}

async function runCurrent() {
  const i = current;
  const btn = $('#runBtn');
  btn.disabled = true;
  $('#stageStatus').textContent = 'running…';
  try {
    await STEPS[i].run($('#visual'));
    if (!S.done.includes(i)) S.done.push(i);
    persist();
    $('#stageStatus').textContent = '';
  } catch (e) {
    $('#stageStatus').innerHTML = `<span style="color:var(--bad)">${esc(e.message)}</span>`;
  } finally {
    btn.disabled = false;
    renderSteps();
    refreshTop();
  }
}

$('#runBtn').addEventListener('click', runCurrent);
$('#nextBtn').addEventListener('click', () => show(Math.min(STEPS.length - 1, current + 1)));
$('#steps').addEventListener('click', (ev) => {
  const b = ev.target.closest('[data-step]');
  if (b) show(Number(b.dataset.step));
});
document.addEventListener('keydown', (ev) => {
  if (ev.target.tagName === 'INPUT') return;
  if (ev.key === 'ArrowRight') show(Math.min(STEPS.length - 1, current + 1));
  if (ev.key === 'ArrowLeft') show(Math.max(0, current - 1));
  if (ev.key === 'Enter' && !$('#runBtn').disabled) runCurrent();
});

$('#resetBtn').addEventListener('click', async () => {
  if (!confirm('Reset all demo data (agents, usage, clients, invoices)?')) return;
  try {
    await owner('/demo/reset', {});
    sessionStorage.removeItem('ap_demo');
    location.reload();
  } catch (e) {
    alert(e.message);
  }
});

// ---------- the three primitive tiles ----------
async function refreshTop() {
  overview = await owner('/overview');
  const o = overview;
  $('#badges').innerHTML = [
    `<span class="badge ${o.mode === 'stripe' ? 'ok' : ''}">${o.mode === 'stripe' ? 'Stripe sandbox' : 'offline mode'}</span>`,
    `<span class="badge ${o.user.cardOnFile ? 'ok' : ''}">${o.user.cardOnFile ? 'card saved' : 'no card yet'}</span>`,
    `<span class="badge ${o.user.status === 'active' ? 'ok' : 'bad'}">account ${esc(o.user.status)}</span>`,
  ].join('');
  if (o.mode !== 'mock') $('#resetBtn').style.display = 'none';

  if (S.key) {
    const id = await agentApi('/v1/agent/identity');
    if (id.status === 200) {
      $('#pvIdentity').innerHTML = `🤖 ${esc(id.body.name)} <span class="muted">${esc(id.body.agent_id)}</span>`;
      const b = (await agentApi('/v1/agent/budget')).body;
      if (b.mandate?.daily_cap_usd) {
        const used = b.spent_today_usd / b.mandate.daily_cap_usd;
        $('#pvBudget').innerHTML = `${money(Math.max(0, b.remaining_today_usd), 4)} <span class="muted">left of ${money(b.mandate.daily_cap_usd)} today</span>`;
        $('#pvBudgetBar').style.width = `${Math.min(100, used * 100)}%`;
      }
    } else {
      $('#pvIdentity').textContent = 'no agent yet';
    }
  }
  const c = o.ledgerChain;
  $('#pvLedger').innerHTML = `${c.events} events · ${micro(o.wallet.spentMonthMicros, true)} <span style="color:${c.valid ? 'var(--ok)' : 'var(--bad)'}">${c.valid ? '✓ verified' : '✗ tampered'}</span>`;
}

// ---------- live ticker ----------
function tick(evt) {
  const d = evt.data;
  let html;
  if (evt.type === 'decision') {
    const cls = d.decision === 'allow' ? 'allow' : d.decision === 'deny' ? 'deny' : 'ask';
    html = `<span class="${cls}">${d.decision.toUpperCase()}</span> ${esc(d.model.split('/')[1])} ≤ ${micro(d.worstCaseMicros, true)}${d.maxTokens !== d.requestedMaxTokens ? ` · clamped to ${d.maxTokens} tok` : ''}`;
  } else if (evt.type === 'usage') html = `metered ${micro(d.costMicros, true)} <span class="muted">#${esc(d.hash.slice(0, 8))}</span>`;
  else if (evt.type === 'settlement') html = `<span class="allow">CARD CHARGED ${micro(d.amountPaidMicros)}</span> for ${d.usageIds.length} calls`;
  else if (evt.type === 'approval') html = `<span class="ask">APPROVAL ${esc(d.status)}</span> ${esc(d.summary)}`;
  else if (evt.type === 'invoice') html = `invoice ${micro(d.amountMicros)} ${esc(d.status)}`;
  else if (evt.type === 'account') html = `account ${esc(d.status)}`;
  else if (evt.type === 'work') html = `work logged ${micro(d.amountMicros)}`;
  else if (evt.type === 'mandate') html = `mandate: daily cap ${micro(d.dailyCapMicros)}`;
  else html = esc(evt.type);
  $('#ticker').insertAdjacentHTML('afterbegin', `<li><span class="t">${time(evt.ts)}</span>${html}</li>`);
  while ($('#ticker').children.length > 120) $('#ticker').lastChild.remove();
}

let topTimer;
new EventSource('/api/events').onmessage = (m) => {
  tick(JSON.parse(m.data));
  clearTimeout(topTimer);
  topTimer = setTimeout(refreshTop, 300);
};

show(0);
refreshTop();
