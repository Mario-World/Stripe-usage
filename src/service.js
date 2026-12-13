// AgentPay core: everything the HTTP layer and the personal agent call into.
import crypto from 'node:crypto';
import { newId } from './store.js';
import { evaluateSpend, clampMaxTokens, RULES } from './policy.js';
import { getRate, tokenCost, estimateInputTokens, DEFAULT_MARGIN } from './pricing.js';
import { usd, toCents, fromCents, fmt } from './money.js';

const hashKey = (k) => crypto.createHash('sha256').update(k).digest('hex');

export class HttpError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

export class AgentPay {
  constructor({ store, ledger, billing, upstream, margin = DEFAULT_MARGIN, log = console.log }) {
    this.store = store;
    this.ledger = ledger;
    this.billing = billing;
    this.upstream = upstream;
    this.margin = margin;
    this.log = log;
    this.listeners = new Set();
  }

  get s() {
    return this.store.state;
  }

  // ---- live feed (server-sent events to the dashboard) ----
  notify(type, data) {
    for (const fn of this.listeners) fn({ type, data, ts: new Date().toISOString() });
  }

  // ---- account & card ----
  async ensureCustomer() {
    const u = this.s.user;
    if (!u.stripeCustomerId) {
      u.stripeCustomerId = await this.billing.ensureCustomer({ name: u.name, email: u.email, metadata: { agentpay_user_id: u.id } });
      this.store.save();
    }
    return u.stripeCustomerId;
  }

  async startCardSetup() {
    const customerId = await this.ensureCustomer();
    return this.billing.createSetupCheckout({ customerId });
  }

  async startTopup(amountUsd) {
    const cents = Math.round(Number(amountUsd) * 100);
    if (!Number.isFinite(cents) || cents < 100 || cents > 50_000) throw new HttpError(400, 'bad_amount', 'Top-ups must be between $1 and $500.');
    const customerId = await this.ensureCustomer();
    return this.billing.createTopupCheckout({ customerId, amountCents: cents });
  }

  // ---- agents (API keys used by the user's own agents and tools) ----
  createAgent({ name }) {
    const key = `ap_live_${crypto.randomBytes(18).toString('base64url')}`;
    const agent = { id: newId('agt'), name: name || 'My agent', keyHash: hashKey(key), keyPrefix: key.slice(0, 14), createdAt: new Date().toISOString(), revoked: false };
    this.s.agents.push(agent);
    this.store.audit('owner', 'agent.created', { agentId: agent.id, name: agent.name });
    return { agent: publicAgent(agent), apiKey: key };
  }

  revokeAgent(agentId) {
    const a = this.s.agents.find((x) => x.id === agentId);
    if (!a) throw new HttpError(404, 'not_found', 'Agent not found');
    a.revoked = true;
    this.store.audit('owner', 'agent.revoked', { agentId });
    return publicAgent(a);
  }

  authenticateAgent(apiKey) {
    if (!apiKey) return null;
    const h = hashKey(apiKey);
    return this.s.agents.find((a) => !a.revoked && a.keyHash === h) ?? null;
  }

  // ---- mandates (only the owner can create/change these) ----
  upsertMandate(input, actor = 'owner') {
    if (actor !== 'owner') throw new HttpError(403, 'owner_only', 'Only the account owner can change a mandate.');
    const m = {
      id: input.id ?? newId('mdt'),
      agentId: input.agentId ?? '*',
      category: input.category ?? 'ai_tokens',
      allowedModels: input.allowedModels ?? [],
      maxPerRequestMicros: nullableUsd(input.maxPerRequestUsd),
      approvalAboveMicros: nullableUsd(input.approvalAboveUsd),
      dailyCapMicros: nullableUsd(input.dailyCapUsd),
      monthlyCapMicros: nullableUsd(input.monthlyCapUsd),
      expiresAt: input.expiresAt ?? null,
      active: input.active ?? true,
      updatedAt: new Date().toISOString(),
    };
    const i = this.s.mandates.findIndex((x) => x.id === m.id);
    if (i >= 0) this.s.mandates[i] = m;
    else this.s.mandates.push(m);
    this.store.audit(actor, 'mandate.upserted', m);
    this.notify('mandate', m);
    return m;
  }

  // ---- approvals: the agent requests, only the owner decides ----
  requestApproval({ kind, payload, requestedBy, summary, ttlMinutes = 60 }) {
    const a = {
      id: newId('apr'),
      kind,
      status: 'pending',
      payload,
      summary,
      requestedBy,
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + ttlMinutes * 60_000).toISOString(),
      decidedAt: null,
      usedAt: null,
    };
    this.s.approvals.push(a);
    this.store.audit(requestedBy, 'approval.requested', { id: a.id, kind, summary });
    this.notify('approval', a);
    return a;
  }

  async decideApproval(id, decision, actor = 'owner') {
    if (actor !== 'owner') throw new HttpError(403, 'owner_only', 'Only the account owner can decide approvals.');
    const a = this.s.approvals.find((x) => x.id === id);
    if (!a) throw new HttpError(404, 'not_found', 'Approval not found');
    if (a.status !== 'pending') throw new HttpError(409, 'already_decided', `Approval is already ${a.status}.`);
    if (new Date(a.expiresAt) <= new Date()) {
      a.status = 'expired';
      throw new HttpError(409, 'expired', 'Approval request expired.');
    }
    a.status = decision === 'approve' ? 'approved' : 'denied';
    a.decidedAt = new Date().toISOString();
    this.store.audit(actor, `approval.${a.status}`, { id, kind: a.kind });
    let result = null;
    if (a.status === 'approved') {
      if (a.kind === 'send_invoice') result = await this.sendInvoice(a.payload.clientId, { approvalId: a.id });
      if (a.kind === 'mandate_change') result = this.upsertMandate(a.payload.mandate, 'owner');
      if (a.kind === 'spend') {
        // Extend the expiry so the agent has time to retry with the approval id.
        a.expiresAt = new Date(Date.now() + 15 * 60_000).toISOString();
      }
    }
    this.store.save();
    this.notify('approval', a);
    return { approval: a, result };
  }

  // ---- the metered AI gateway (OpenAI-compatible) ----
  async chatCompletion(agent, body, { approvalId } = {}) {
    const model = body.model;
    if (!model) throw new HttpError(400, 'missing_model', 'model is required');
    if (!Array.isArray(body.messages) || !body.messages.length) throw new HttpError(400, 'missing_messages', 'messages is required');
    if (body.stream) throw new HttpError(400, 'stream_unsupported', 'Streaming is not supported by the AgentPay gateway yet.');
    let rate;
    try {
      rate = getRate(model);
    } catch (e) {
      throw new HttpError(400, e.code, e.message);
    }

    const mandate = this.ledger.mandateFor(agent.id);
    const win = this.ledger.windows(mandate);
    const inputTokensEst = estimateInputTokens(body.messages);
    const inputCost = tokenCost(model, inputTokensEst, 0, this.margin);
    const outputPerToken = Math.ceil(rate.output * (1 + this.margin));
    const requestedMax = Number.isInteger(body.max_tokens) && body.max_tokens > 0 ? body.max_tokens : 1024;

    // Budget-aware clamp: shrink max_tokens so the worst case fits every remaining cap.
    const maxTokens = mandate
      ? clampMaxTokens({ requestedMaxTokens: requestedMax, inputCostMicros: inputCost, outputMicrosPerToken: outputPerToken, mandate, ...win })
      : requestedMax;
    const effectiveMax = maxTokens >= 16 ? maxTokens : requestedMax; // too small to be useful: let the policy deny it
    const worstCase = tokenCost(model, inputTokensEst, effectiveMax, this.margin);

    const approval = approvalId ? this.s.approvals.find((a) => a.id === approvalId) : null;
    const verdict = evaluateSpend({
      userStatus: this.s.user.status,
      mandate,
      agentId: agent.id,
      model,
      amountMicros: worstCase,
      ...win,
      approval,
    });

    const decisionLog = { agentId: agent.id, model, worstCaseMicros: worstCase, maxTokens: effectiveMax, requestedMaxTokens: requestedMax, ...verdict };
    this.store.audit(`agent:${agent.id}`, `spend.${verdict.decision}`, decisionLog);
    this.notify('decision', decisionLog);

    if (verdict.decision === 'deny') {
      throw new HttpError(402, verdict.rule, verdict.reason, { worst_case_usd: worstCase / 1e6, remaining: verdict.remaining });
    }
    if (verdict.decision === 'needs_approval') {
      const a = this.requestApproval({
        kind: 'spend',
        requestedBy: `agent:${agent.id}`,
        summary: `${agent.name} wants to spend up to ${fmt(worstCase, { precise: true })} on one ${rate.label} request`,
        payload: { agentId: agent.id, model, amountMicros: worstCase, maxTokens: effectiveMax },
      });
      throw new HttpError(402, RULES.NEEDS_APPROVAL, verdict.reason, {
        approval_id: a.id,
        retry_with_header: 'X-AgentPay-Approval',
        worst_case_usd: worstCase / 1e6,
      });
    }

    if (approval && verdict.rule === RULES.APPROVED) {
      approval.usedAt = new Date().toISOString(); // single use
    }

    const reservation = this.ledger.reserve(agent.id, worstCase);
    let upstreamRes;
    try {
      upstreamRes = await this.upstream.complete({ ...body, model, max_tokens: effectiveMax });
    } catch (e) {
      this.ledger.release(reservation);
      throw new HttpError(e.status && e.status < 500 ? e.status : 502, 'upstream_error', e.message);
    }

    const inTok = upstreamRes.usage?.prompt_tokens ?? inputTokensEst;
    // Never bill more than the reserved worst case, whatever the provider reports.
    const outTok = Math.min(upstreamRes.usage?.completion_tokens ?? effectiveMax, effectiveMax);
    const cost = Math.min(tokenCost(model, inTok, outTok, this.margin), worstCase);
    const usage = await this.ledger.recordUsage({
      transactionId: newId('use'),
      agentId: agent.id,
      model,
      inputTokens: inTok,
      outputTokens: outTok,
      costMicros: cost,
      rule: verdict.rule,
      meta: { upstream: this.upstream.name, clampedFrom: effectiveMax !== requestedMax ? requestedMax : undefined },
    });
    this.ledger.release(reservation);
    this.notify('usage', usage);

    return {
      ...upstreamRes,
      agentpay: {
        usage_id: usage.id,
        cost_usd: cost / 1e6,
        from_credit_usd: usage.fromCreditMicros / 1e6,
        rule: verdict.rule,
        max_tokens_applied: effectiveMax,
        owed_unsettled_usd: this.ledger.owedUnsettledMicros() / 1e6,
      },
    };
  }

  // ---- The three primitives, as seen by an agent holding its own key ----

  // 1. Identity: who is consuming?
  agentIdentity(agent) {
    const mandate = this.ledger.mandateFor(agent.id);
    return {
      agent_id: agent.id,
      name: agent.name,
      key_prefix: agent.keyPrefix,
      created_at: agent.createdAt,
      status: agent.revoked ? 'revoked' : this.s.user.status === 'suspended' ? 'suspended' : 'active',
      owner: { id: this.s.user.id, name: this.s.user.name },
      mandate_id: mandate?.id ?? null,
      accountable_to: 'Every request made with this key is metered to this agent id and billed to the owner within the mandate.',
    };
  }

  // 2. Budget: what is it authorized to consume?
  agentBudget(agent) {
    const m = this.ledger.mandateFor(agent.id);
    const w = this.ledger.windows(m);
    const u = (v) => (v == null ? null : v / 1e6);
    return {
      account_status: this.s.user.status,
      mandate: m
        ? {
            id: m.id,
            scope: m.agentId === '*' ? 'all agents of this owner' : 'this agent only',
            allowed_models: m.allowedModels.length ? m.allowedModels : 'all models on the rate card',
            ask_owner_above_usd: u(m.approvalAboveMicros),
            max_per_request_usd: u(m.maxPerRequestMicros),
            daily_cap_usd: u(m.dailyCapMicros),
            monthly_cap_usd: u(m.monthlyCapMicros),
            expires_at: m.expiresAt,
          }
        : null,
      spent_today_usd: u(w.spentTodayMicros),
      spent_this_month_usd: u(w.spentMonthMicros),
      remaining_today_usd: m?.dailyCapMicros == null ? null : u(m.dailyCapMicros - w.spentTodayMicros),
      remaining_this_month_usd: m?.monthlyCapMicros == null ? null : u(m.monthlyCapMicros - w.spentMonthMicros),
      how_to_get_more: 'Requests above ask_owner_above_usd return an approval_id; the owner approves it in AgentPay, then retry with that id. Caps can only be raised by the owner.',
    };
  }

  // Dry run: what would a request cost, and would it be allowed? Nothing is reserved or spent.
  quote(agent, { model, messages, max_tokens = 1024 }) {
    let rate;
    try {
      rate = getRate(model);
    } catch (e) {
      throw new HttpError(400, e.code, e.message);
    }
    const mandate = this.ledger.mandateFor(agent.id);
    const win = this.ledger.windows(mandate);
    const inTok = estimateInputTokens(messages ?? []);
    const inputCost = tokenCost(model, inTok, 0, this.margin);
    const clamped = mandate
      ? clampMaxTokens({ requestedMaxTokens: max_tokens, inputCostMicros: inputCost, outputMicrosPerToken: Math.ceil(rate.output * (1 + this.margin)), mandate, ...win })
      : max_tokens;
    const effective = clamped >= 16 ? clamped : max_tokens;
    const worst = tokenCost(model, inTok, effective, this.margin);
    const v = evaluateSpend({ userStatus: this.s.user.status, mandate, agentId: agent.id, model, amountMicros: worst, ...win });
    return { model, estimated_input_tokens: inTok, max_tokens_applied: effective, worst_case_usd: worst / 1e6, decision: v.decision, rule: v.rule, reason: v.reason };
  }

  // 3. Ledger: what did it actually consume? With proof the record wasn't edited.
  agentLedger(agent, { limit = 20 } = {}) {
    const mine = this.s.usage.filter((x) => x.agentId === agent.id);
    return {
      agent_id: agent.id,
      total_events: mine.length,
      total_cost_usd: mine.reduce((a, x) => a + x.costMicros, 0) / 1e6,
      chain: this.ledger.verify(),
      events: mine.slice(-limit).reverse().map((x) => ({
        id: x.id, ts: x.ts, model: x.model, input_tokens: x.inputTokens, output_tokens: x.outputTokens,
        cost_usd: x.costMicros / 1e6, from_credit_usd: x.fromCreditMicros / 1e6, rule: x.rule,
        settled: Boolean(x.settlementId), prev_hash: x.prevHash, hash: x.hash,
      })),
    };
  }

  // ---- earnings: clients, work logs, invoices ----
  addClient({ name, email, rateUsd, unit = 'hour' }) {
    if (!name) throw new HttpError(400, 'missing_name', 'Client name is required');
    const existing = this.s.clients.find((c) => c.name.toLowerCase() === String(name).trim().toLowerCase());
    if (existing) return existing;
    const c = { id: newId('cli'), name, email: email ?? null, rateMicros: usd(rateUsd ?? 0), unit, stripeCustomerId: null, createdAt: new Date().toISOString() };
    this.s.clients.push(c);
    this.store.audit('owner', 'client.added', c);
    return c;
  }

  findClient(ref) {
    if (!ref) return null;
    const r = String(ref).toLowerCase();
    return this.s.clients.find((c) => c.id === ref || c.name.toLowerCase() === r) ?? this.s.clients.find((c) => c.name.toLowerCase().includes(r)) ?? null;
  }

  logWork({ client: clientRef, quantity, description, rateUsd, actor = 'owner' }) {
    const client = this.findClient(clientRef);
    if (!client) throw new HttpError(404, 'client_not_found', `No client matching "${clientRef}".`);
    const q = Number(quantity);
    if (!Number.isFinite(q) || q <= 0 || q > 100_000) throw new HttpError(400, 'bad_quantity', 'Quantity must be a positive number.');
    const rateMicros = rateUsd != null ? usd(rateUsd) : client.rateMicros;
    const log = {
      id: newId('wl'),
      clientId: client.id,
      quantity: q,
      unit: client.unit,
      rateMicros,
      amountMicros: Math.round(q * rateMicros),
      description: description || `${client.unit === 'hour' ? 'Work' : 'Tasks'} for ${client.name}`,
      ts: new Date().toISOString(),
      invoiceId: null,
      loggedBy: actor,
    };
    this.s.workLogs.push(log);
    this.store.audit(actor, 'work.logged', log);
    this.notify('work', log);
    return { log, client };
  }

  unbilled(clientId) {
    return this.s.workLogs.filter((w) => !w.invoiceId && (!clientId || w.clientId === clientId));
  }

  // Agent-initiated: drafts an invoice and asks the owner unless the amount is under the
  // auto-send limit the owner set.
  requestInvoice(clientRef, requestedBy) {
    const client = this.findClient(clientRef);
    if (!client) throw new HttpError(404, 'client_not_found', `No client matching "${clientRef}".`);
    const logs = this.unbilled(client.id);
    if (!logs.length) throw new HttpError(409, 'nothing_to_bill', `Nothing unbilled for ${client.name}.`);
    const total = logs.reduce((a, l) => a + l.amountMicros, 0);
    if (total <= this.s.user.invoicing.autoSendMaxMicros) {
      return this.sendInvoice(client.id).then((invoice) => ({ status: 'sent', invoice }));
    }
    const approval = this.requestApproval({
      kind: 'send_invoice',
      requestedBy,
      summary: `Send ${client.name} an invoice for ${fmt(total)} (${logs.length} line${logs.length > 1 ? 's' : ''})`,
      payload: { clientId: client.id, totalMicros: total, logIds: logs.map((l) => l.id) },
      ttlMinutes: 24 * 60,
    });
    return Promise.resolve({ status: 'awaiting_approval', approval });
  }

  async sendInvoice(clientId, { approvalId } = {}) {
    const client = this.s.clients.find((c) => c.id === clientId);
    if (!client) throw new HttpError(404, 'client_not_found', 'Client not found');
    const logs = this.unbilled(clientId);
    if (!logs.length) throw new HttpError(409, 'nothing_to_bill', `Nothing unbilled for ${client.name}.`);
    if (!client.stripeCustomerId) {
      client.stripeCustomerId = await this.billing.ensureClientCustomer({ name: client.name, email: client.email, clientId: client.id });
    }
    const lines = logs.map((l) => ({
      description: `${l.description} (${l.quantity} ${l.unit}${l.quantity === 1 ? '' : 's'} × ${fmt(l.rateMicros)})`,
      amountCents: toCents(l.amountMicros),
      metadata: { agentpay_work_log: l.id },
    }));
    const localId = newId('inv');
    const res = await this.billing.createClientInvoice({
      customerId: client.stripeCustomerId,
      lines,
      metadata: { agentpay_invoice_id: localId, agentpay_client_id: client.id },
      footer: 'Sent by AgentPay on behalf of your contractor. Each line is one logged work entry.',
    });
    const invoice = {
      id: localId,
      clientId: client.id,
      stripeInvoiceId: res.id,
      hostedUrl: res.hostedUrl,
      amountMicros: fromCents(res.amountCents),
      status: res.status,
      logIds: logs.map((l) => l.id),
      approvalId: approvalId ?? null,
      createdAt: new Date().toISOString(),
      paidAt: null,
    };
    for (const l of logs) l.invoiceId = invoice.id;
    this.s.invoices.push(invoice);
    this.store.audit('owner', 'invoice.sent', { id: invoice.id, client: client.name, amount: fmt(invoice.amountMicros) });
    this.notify('invoice', invoice);
    return invoice;
  }

  earningsSummary(now = new Date()) {
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const paidThisMonth = this.s.invoices.filter((i) => i.status === 'paid' && new Date(i.paidAt) >= monthStart);
    const outstanding = this.s.invoices.filter((i) => i.status === 'open');
    const unbilled = this.unbilled();
    return {
      paidThisMonthMicros: paidThisMonth.reduce((a, i) => a + i.amountMicros, 0),
      outstandingMicros: outstanding.reduce((a, i) => a + i.amountMicros, 0),
      unbilledMicros: unbilled.reduce((a, l) => a + l.amountMicros, 0),
      unbilledCount: unbilled.length,
      invoices: this.s.invoices.slice().reverse().map((i) => ({ ...i, clientName: this.s.clients.find((c) => c.id === i.clientId)?.name })),
    };
  }

  // ---- webhooks (Stripe or the offline mock; same shapes) ----
  async handleStripeEvent(event) {
    if (this.s.processedEvents.includes(event.id)) return { duplicate: true };
    this.s.processedEvents.push(event.id);
    if (this.s.processedEvents.length > 5000) this.s.processedEvents.splice(0, 1000);
    const obj = event.data.object;
    const u = this.s.user;

    switch (event.type) {
      case 'checkout.session.completed': {
        if (obj.metadata?.agentpay_kind === 'card_setup') {
          const { paymentMethod, subscriptionId } = await this.billing.activateMeteredPlan({
            customerId: obj.customer,
            setupIntentId: obj.setup_intent,
            thresholdCents: toCents(u.settlementThresholdMicros),
          });
          u.defaultPaymentMethod = paymentMethod;
          u.subscriptionId = subscriptionId;
          u.status = 'active';
          this.store.audit('stripe', 'card.saved', { subscriptionId });
          this.notify('account', { status: u.status, card: true });
        } else if (obj.metadata?.agentpay_kind === 'topup' && obj.payment_status === 'paid') {
          const cents = Number(obj.metadata.amount_cents ?? obj.amount_total);
          await this.billing.grantCredit({ customerId: obj.customer, amountCents: cents, name: `Top-up ${obj.id}` });
          this.ledger.addCredit(fromCents(cents), obj.id);
          this.store.audit('stripe', 'credit.granted', { amount: fmt(fromCents(cents)) });
          this.notify('credit', { amountMicros: fromCents(cents) });
        }
        break;
      }
      case 'invoice.paid': {
        const local = this.s.invoices.find((i) => i.stripeInvoiceId === obj.id);
        if (local) {
          local.status = 'paid';
          local.paidAt = new Date().toISOString();
          this.store.audit('stripe', 'client_invoice.paid', { id: local.id, amount: fmt(local.amountMicros) });
          this.notify('invoice', local);
        } else if (obj.customer === u.stripeCustomerId && obj.subscription) {
          const s = this.ledger.settle({ stripeInvoiceId: obj.id, amountPaidMicros: fromCents(obj.amount_paid), reason: obj.billing_reason });
          if (u.status === 'suspended') u.status = 'active';
          if (s) {
            this.store.audit('stripe', 'usage.settled', { invoice: obj.id, amount: fmt(s.amountPaidMicros), events: s.usageIds.length });
            this.notify('settlement', s);
          }
        }
        break;
      }
      case 'invoice.payment_failed': {
        if (obj.customer === u.stripeCustomerId) {
          // Hard rule: if we can't collect, agents stop spending until the card is fixed.
          u.status = 'suspended';
          this.store.audit('stripe', 'account.suspended', { invoice: obj.id });
          this.notify('account', { status: u.status });
        }
        break;
      }
      default:
        break;
    }
    this.store.save();
    return { ok: true };
  }

  // ---- read models ----
  overview() {
    const u = this.s.user;
    return {
      mode: this.billing.mode,
      upstream: this.upstream.name,
      user: { name: u.name, email: u.email, status: u.status, cardOnFile: Boolean(u.defaultPaymentMethod), settlementThresholdMicros: u.settlementThresholdMicros, invoicing: u.invoicing },
      wallet: this.ledger.summary(),
      earnings: this.earningsSummary(),
      agents: this.s.agents.map(publicAgent),
      mandates: this.s.mandates,
      approvals: this.s.approvals.filter((a) => a.status === 'pending').reverse(),
      clients: this.s.clients,
      unbilled: this.unbilled(),
      recentUsage: this.s.usage.slice(-25).reverse(),
      ledgerChain: this.ledger.verify(),
      audit: this.s.audit.slice(-40).reverse(),
    };
  }
}

function nullableUsd(v) {
  return v === null || v === undefined || v === '' ? null : usd(v);
}

function publicAgent(a) {
  const { keyHash, ...rest } = a;
  return rest;
}
