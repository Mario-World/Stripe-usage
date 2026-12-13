const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const usd = (micros, precise = false) => {
  const d = (micros ?? 0) / 1e6;
  if (precise || (Math.abs(d) < 0.01 && micros)) return `$${d.toFixed(6).replace(/0+$/, '').replace(/\.$/, '.00')}`;
  return `$${d.toFixed(2)}`;
};
const time = (iso) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });

let state = null;
let feedSeeded = false;
const sessionId = localStorage.ap_session ?? (localStorage.ap_session = crypto.randomUUID());

async function api(path, body) {
  const res = await fetch(`/api${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error?.message ?? res.statusText);
  return data;
}

function toast(msg) {
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = msg;
  document.body.append(el);
  setTimeout(() => el.remove(), 4000);
}

async function refresh() {
  state = await api('/overview');
  render();
}

function render() {
  const s = state;
  const w = s.wallet;
  const e = s.earnings;

  $('#badges').innerHTML = [
    `<span class="badge ${s.mode === 'stripe' ? 'ok' : ''}">billing: ${s.mode === 'stripe' ? 'Stripe sandbox' : 'offline mock'}</span>`,
    `<span class="badge ${s.agentMode === 'claude' ? 'ok' : ''}">agent: ${s.agentMode === 'claude' ? 'Claude' : 'rule-based'}</span>`,
    `<span class="badge">models: ${esc(s.upstream)}</span>`,
    `<span class="badge ${s.user.status === 'active' ? 'ok' : 'bad'}">account ${esc(s.user.status)}</span>`,
    `<span class="badge ${s.user.cardOnFile ? 'ok' : ''}">${s.user.cardOnFile ? 'card saved' : 'no card yet'}</span>`,
  ].join('');

  $('#chainBadge').innerHTML = s.ledgerChain.valid
    ? `<span class="badge ok" title="head ${esc(s.ledgerChain.headHash ?? '')}">✓ hash chain verified · ${s.ledgerChain.events} events</span>`
    : `<span class="badge bad">✗ ledger broken at event ${s.ledgerChain.brokenAt}</span>`;

  $('#setupCard').textContent = s.user.cardOnFile ? 'Card saved ✓ (replace)' : 'Save card (Checkout)';
  if (!feedSeeded) {
    feedSeeded = true;
    for (const u of s.recentUsage.slice().reverse()) feed({ type: 'usage', ts: u.ts, data: u });
  }

  // Wallet
  $('#walletStats').innerHTML = [
    stat(usd(w.spentTodayMicros, true), 'AI spend today'),
    stat(usd(w.spentMonthMicros, true), `this month · ${w.requestsThisMonth} req`),
    stat(usd(w.creditBalanceMicros), 'prepaid credit'),
    stat(usd(w.owedUnsettledMicros, true), 'owed, not yet charged'),
  ].join('');
  const pct = Math.min(100, (w.owedUnsettledMicros / w.settlementThresholdMicros) * 100);
  $('#thresholdFill').style.width = `${pct}%`;
  $('#thresholdText').textContent = s.user.cardOnFile
    ? `Your card is charged once, when owed usage reaches ${usd(w.settlementThresholdMicros)} (${pct.toFixed(1)}% there).` +
      (s.upcomingInvoice ? ` Stripe upcoming invoice: $${(s.upcomingInvoice.amountDueCents / 100).toFixed(2)}.` : '')
    : 'Save a card once. AI requests then add up and are charged together, never per request.';
  const models = Object.entries(w.byModel);
  $('#byModel').innerHTML = models.length
    ? `<tr><th>Model (this month)</th><th>Req</th><th>Tokens in/out</th><th>Cost</th></tr>` +
      models.map(([m, v]) => `<tr><td>${esc(m)}</td><td>${v.requests}</td><td>${v.inputTokens.toLocaleString()} / ${v.outputTokens.toLocaleString()}</td><td>${usd(v.costMicros, true)}</td></tr>`).join('')
    : '';
  $('#settlements').innerHTML = w.settlements.length
    ? `<h3>Card charges</h3>` + w.settlements.map((x) => `<div class="item"><div class="grow">${usd(x.amountPaidMicros)} <span class="sub">· ${x.usageIds.length} requests · ${esc(x.reason)}</span></div><span class="pill paid">paid</span></div>`).join('')
    : '';

  // Approvals
  $('#approvals').innerHTML = s.approvals.length
    ? s.approvals.map((a) => `<div class="approval"><div>${esc(a.summary)}</div><div class="sub muted">${esc(a.kind)} · requested by ${esc(a.requestedBy)} · expires ${time(a.expiresAt)}</div>
        <div class="btns"><button class="ok" data-approve="${a.id}">Approve</button><button class="bad" data-deny="${a.id}">Deny</button></div></div>`).join('')
    : '<div class="empty">Nothing waiting. Your agents ask here when they want to go past a limit or send an invoice.</div>';

  // Earnings
  $('#earnStats').innerHTML = [
    stat(usd(e.paidThisMonthMicros), 'paid to you this month'),
    stat(usd(e.outstandingMicros), 'invoices outstanding'),
    stat(usd(e.unbilledMicros), `unbilled · ${e.unbilledCount} entries`),
    stat(usd(e.paidThisMonthMicros - w.spentMonthMicros), 'net after AI spend'),
  ].join('');
  $('#clients').innerHTML = s.clients.length
    ? `<h3>Clients</h3>` + s.clients.map((c) => {
        const unbilled = s.unbilled.filter((l) => l.clientId === c.id).reduce((a, l) => a + l.amountMicros, 0);
        return `<div class="item"><div class="grow">${esc(c.name)} <span class="sub">· ${usd(c.rateMicros)}/${esc(c.unit)} · unbilled ${usd(unbilled)}</span></div>
          <button class="secondary" data-invoice="${c.id}" ${unbilled ? '' : 'disabled'}>Send invoice</button></div>`;
      }).join('')
    : '<div class="empty">No clients yet. Ask the agent: "add client Acme at $45/hour".</div>';
  $('#workClient').innerHTML = s.clients.map((c) => `<option value="${c.id}">${esc(c.name)}</option>`).join('');
  $('#invoices').innerHTML = e.invoices.length
    ? `<h3>Invoices</h3>` + e.invoices.map((i) => `<div class="item"><div class="grow">${esc(i.clientName)} · ${usd(i.amountMicros)} <span class="sub">· ${i.logIds.length} lines</span></div>
        <span class="pill ${i.status}">${esc(i.status)}</span> <a href="${esc(i.hostedUrl)}" target="_blank" rel="noopener">pay link ↗</a></div>`).join('')
    : '';

  // Mandate + agents
  const m = s.mandates.find((x) => x.active && x.agentId === '*' && x.category === 'ai_tokens');
  $('#mandate').innerHTML = m
    ? `<div class="stats">${[
        stat(m.approvalAboveMicros == null ? 'never' : usd(m.approvalAboveMicros, true), 'ask me above'),
        stat(m.maxPerRequestMicros == null ? '∞' : usd(m.maxPerRequestMicros, true), 'max per request'),
        stat(m.dailyCapMicros == null ? '∞' : usd(m.dailyCapMicros), 'daily cap'),
        stat(m.monthlyCapMicros == null ? '∞' : usd(m.monthlyCapMicros), 'monthly cap'),
      ].join('')}</div><p class="muted">${m.allowedModels.length ? `Models: ${m.allowedModels.map(esc).join(', ')}` : 'All models on the rate card allowed.'} Agents can propose changes; only you can apply them.</p>`
    : '<div class="empty">No mandate: agents cannot spend.</div>';
  const f = $('#mandateForm');
  if (m && document.activeElement?.form !== f) {
    f.approvalAboveUsd.value = m.approvalAboveMicros == null ? '' : m.approvalAboveMicros / 1e6;
    f.maxPerRequestUsd.value = m.maxPerRequestMicros == null ? '' : m.maxPerRequestMicros / 1e6;
    f.dailyCapUsd.value = m.dailyCapMicros == null ? '' : m.dailyCapMicros / 1e6;
    f.monthlyCapUsd.value = m.monthlyCapMicros == null ? '' : m.monthlyCapMicros / 1e6;
    f.allowedModels.value = m.allowedModels.join(', ');
    f.dataset.id = m.id;
  }
  const sf = $('#settingsForm');
  if (document.activeElement?.form !== sf) {
    sf.settlementThresholdUsd.value = s.user.settlementThresholdMicros / 1e6;
    sf.autoSendMaxUsd.value = s.user.invoicing.autoSendMaxMicros / 1e6;
  }
  $('#agents').innerHTML = s.agents.length
    ? `<h3>Agent keys</h3>` + s.agents.map((a) => `<div class="item"><div class="grow">${esc(a.name)} <span class="sub">· ${esc(a.keyPrefix)}…</span></div>
        ${a.revoked ? '<span class="pill">revoked</span>' : `<button class="secondary" data-revoke="${a.id}">Revoke</button>`}</div>`).join('')
    : '';
  if (!$('#playKey').value && localStorage.ap_last_key) $('#playKey').value = localStorage.ap_last_key;
}

const stat = (v, l) => `<div class="stat"><div class="v">${v}</div><div class="l">${esc(l)}</div></div>`;

// ---------- chat ----------
function addMsg(who, text, actions = []) {
  const el = document.createElement('div');
  el.className = `msg ${who}`;
  el.textContent = text;
  if (actions.length) {
    const t = document.createElement('div');
    t.className = 'tools';
    t.textContent = actions.map((a) => `⚙ ${a.tool}${a.error ? ' (failed)' : ''}`).join('  ');
    el.append(t);
  }
  $('#chatLog').append(el);
  $('#chatLog').scrollTop = 1e9;
}

async function sendChat(text) {
  addMsg('user', text);
  try {
    const r = await api('/chat', { message: text, sessionId });
    addMsg('agent', r.reply || '(no reply)', r.actions);
  } catch (e) {
    addMsg('agent', `Error: ${e.message}`);
  }
  refresh();
}

$('#chatForm').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const text = $('#chatInput').value.trim();
  if (!text) return;
  $('#chatInput').value = '';
  sendChat(text);
});

const SUGGESTIONS = [
  'add client Acme Labs at $45/hour',
  'add client LabelCo at $0.08/task',
  'log 3.5 hours for Acme on API docs',
  'log 400 tasks for LabelCo on bounding boxes',
  'invoice Acme',
  'how much did I spend and earn?',
  'set a daily cap of $5',
];
$('#suggestions').innerHTML = SUGGESTIONS.map((s) => `<button type="button">${esc(s)}</button>`).join('');
$('#suggestions').addEventListener('click', (ev) => {
  if (ev.target.tagName === 'BUTTON') sendChat(ev.target.textContent);
});
addMsg('agent', "Hi! I track your hours and tasks, bill your clients, and keep an eye on what your AI agents spend. I can request things, but only you can approve them.");

// ---------- buttons ----------
document.body.addEventListener('click', async (ev) => {
  const t = ev.target;
  try {
    if (t.dataset.approve) {
      const r = await api(`/approvals/${t.dataset.approve}/approve`, {});
      toast(r.approval.kind === 'spend' ? `Approved. The agent can retry with header X-AgentPay-Approval: ${r.approval.id}` : 'Approved.');
    } else if (t.dataset.deny) {
      await api(`/approvals/${t.dataset.deny}/deny`, {});
      toast('Denied.');
    } else if (t.dataset.invoice) {
      const inv = await api(`/clients/${t.dataset.invoice}/invoice`, {});
      toast(`Invoice sent for ${usd(inv.amountMicros)}.`);
    } else if (t.dataset.revoke) {
      await api(`/agents/${t.dataset.revoke}/revoke`, {});
    } else if (t.dataset.topup) {
      const r = await api('/credit/topup', { amountUsd: Number(t.dataset.topup) });
      location.href = r.url;
      return;
    } else if (t.id === 'setupCard') {
      const r = await api('/card/setup', {});
      location.href = r.url;
      return;
    } else return;
    refresh();
  } catch (e) {
    toast(e.message);
  }
});

const formJson = (form) => Object.fromEntries(new FormData(form).entries());

$('#clientForm').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  try {
    await api('/clients', formJson(ev.target));
    ev.target.reset();
    refresh();
  } catch (e) { toast(e.message); }
});
$('#workForm').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  try {
    await api('/work', formJson(ev.target));
    ev.target.quantity.value = '';
    ev.target.description.value = '';
    refresh();
  } catch (e) { toast(e.message); }
});
$('#mandateForm').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const f = formJson(ev.target);
  try {
    await api('/mandates', {
      id: ev.target.dataset.id,
      agentId: '*',
      category: 'ai_tokens',
      approvalAboveUsd: f.approvalAboveUsd,
      maxPerRequestUsd: f.maxPerRequestUsd,
      dailyCapUsd: f.dailyCapUsd,
      monthlyCapUsd: f.monthlyCapUsd,
      allowedModels: f.allowedModels.split(',').map((x) => x.trim()).filter(Boolean),
    });
    toast('Mandate saved.');
    refresh();
  } catch (e) { toast(e.message); }
});
$('#settingsForm').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  try {
    await api('/settings', formJson(ev.target));
    toast('Settings saved.');
    refresh();
  } catch (e) { toast(e.message); }
});
$('#agentForm').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  try {
    const r = await api('/agents', formJson(ev.target));
    localStorage.ap_last_key = r.apiKey;
    $('#playKey').value = r.apiKey;
    $('#newKey').innerHTML = `<div class="key">New key for <b>${esc(r.agent.name)}</b> (shown once):<br><code>${esc(r.apiKey)}</code></div>`;
    ev.target.reset();
    refresh();
  } catch (e) { toast(e.message); }
});

// ---------- gateway playground (acts like an external agent, uses the agent key) ----------
async function gateway(key, body, approval) {
  const res = await fetch('/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}`, ...(approval ? { 'X-AgentPay-Approval': approval } : {}) },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

fetch('/v1/models').then((r) => r.json()).then((m) => {
  $('#playModel').innerHTML = m.data.map((x) => `<option value="${x.id}">${esc(x.name)} · $${x.pricing_usd_per_million_tokens.input}/$${x.pricing_usd_per_million_tokens.output} per 1M</option>`).join('');
});

$('#playForm').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const f = formJson(ev.target);
  const body = { model: f.model, max_tokens: Number(f.max_tokens), messages: [{ role: 'user', content: f.prompt }] };
  localStorage.ap_last_key = f.key;
  if (f.burst) {
    const results = await Promise.all(Array.from({ length: 20 }, () => gateway(f.key, body)));
    const ok = results.filter((r) => r.status === 200);
    const cost = ok.reduce((a, r) => a + r.body.agentpay.cost_usd, 0);
    const errors = [...new Set(results.filter((r) => r.status !== 200).map((r) => `${r.status} ${r.body.error.code}`))];
    $('#playOut').textContent = `${ok.length}/20 succeeded, total $${cost.toFixed(6)}${errors.length ? `\nBlocked: ${errors.join(', ')}` : ''}`;
  } else {
    const r = await gateway(f.key, body, ev.target.dataset.approval);
    $('#playOut').textContent = `HTTP ${r.status}\n${JSON.stringify(r.body, null, 2)}`;
    if (r.body?.error?.approval_id) {
      $('#playOut').textContent += `\n\n→ Approve it in the Approvals panel, then press "Send" again: the playground retries with the approval id.`;
      ev.target.dataset.approval = r.body.error.approval_id;
      return refresh();
    }
  }
  delete ev.target.dataset.approval;
  refresh();
});
// ---------- live feed ----------
function feed(evt) {
  const li = document.createElement('li');
  const d = evt.data;
  let html = '';
  if (evt.type === 'decision') {
    const cls = d.decision === 'allow' ? 'allow' : d.decision === 'deny' ? 'deny' : 'ask';
    html = `<span class="${cls}">${d.decision.toUpperCase()}</span> ${esc(d.model)} worst case ${usd(d.worstCaseMicros, true)} · ${esc(d.rule)}${d.maxTokens !== d.requestedMaxTokens ? ` · max_tokens clamped ${d.requestedMaxTokens}→${d.maxTokens}` : ''}`;
  } else if (evt.type === 'usage') html = `ledger ${esc(d.agentId)} · ${esc(d.model)} ${d.inputTokens}+${d.outputTokens} tok = ${usd(d.costMicros, true)}${d.fromCreditMicros ? ` (credit ${usd(d.fromCreditMicros, true)})` : ''} <span class="hash" title="prev ${esc(d.prevHash)}">#${esc((d.hash ?? '').slice(0, 10))}</span>`;
  else if (evt.type === 'settlement') html = `<span class="allow">CARD CHARGED</span> ${usd(d.amountPaidMicros)} for ${d.usageIds.length} requests`;
  else if (evt.type === 'approval') html = `<span class="ask">APPROVAL ${esc(d.status)}</span> ${esc(d.summary)}`;
  else if (evt.type === 'invoice') html = `invoice ${usd(d.amountMicros)} <b>${esc(d.status)}</b>`;
  else if (evt.type === 'work') html = `logged ${d.quantity} ${esc(d.unit)} = ${usd(d.amountMicros)}`;
  else if (evt.type === 'account') html = `<span class="${d.status === 'active' ? 'allow' : 'deny'}">ACCOUNT ${esc(d.status)}</span>`;
  else if (evt.type === 'credit') html = `credit added ${usd(d.amountMicros)}`;
  else html = esc(evt.type);
  li.innerHTML = `<span class="t">${time(evt.ts)}</span><span>${html}</span>`;
  $('#feed').prepend(li);
  while ($('#feed').children.length > 80) $('#feed').lastChild.remove();
}

let refreshTimer = null;
const es = new EventSource('/api/events');
es.onmessage = (m) => {
  feed(JSON.parse(m.data));
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(refresh, 250);
};

const params = new URLSearchParams(location.search);
if (params.get('setup') === 'done') toast('Card saved. AI usage will now add up and be charged once per threshold.');
if (params.get('topup') === 'done') toast('Credit added.');
if (params.size) history.replaceState(null, '', '/');

refresh();
