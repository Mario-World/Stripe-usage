// Tools the personal agent can use. Read tools and *request* tools only: there is deliberately
// no tool that approves a spend, sends an invoice without the owner's OK, or edits a mandate.
import { fmt } from '../money.js';

export const TOOL_DEFS = [
  {
    name: 'get_overview',
    description: 'Get the money picture: AI spend today/this month, prepaid credit, usage owed but not yet charged, the settlement threshold, earnings paid this month, outstanding and unbilled work. Use for any question about balance, spend or earnings.',
    input_schema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'list_recent_usage',
    description: 'List the most recent metered AI requests with model, tokens and cost.',
    input_schema: { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 50 } }, additionalProperties: false },
  },
  {
    name: 'list_clients',
    description: 'List the clients the user bills, with their rate and unit (hour or task).',
    input_schema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'add_client',
    description: 'Add a client the user works for. rate_usd is the price per unit; unit is "hour" for hourly work or "task" for per-task work like data labelling.',
    input_schema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        email: { type: 'string' },
        rate_usd: { type: 'number', minimum: 0 },
        unit: { type: 'string', enum: ['hour', 'task'] },
      },
      required: ['name', 'rate_usd', 'unit'],
      additionalProperties: false,
    },
  },
  {
    name: 'log_work',
    description: 'Log hours or completed tasks for a client so they can be invoiced later. quantity is hours for hourly clients, task count for per-task clients.',
    input_schema: {
      type: 'object',
      properties: {
        client: { type: 'string', description: 'Client name or id' },
        quantity: { type: 'number', exclusiveMinimum: 0 },
        description: { type: 'string' },
      },
      required: ['client', 'quantity'],
      additionalProperties: false,
    },
  },
  {
    name: 'request_invoice',
    description: "Bill a client for all their unbilled work. Under the owner's auto-send limit it is sent right away; otherwise it becomes an approval request the owner must accept in the AgentPay app. You cannot approve it yourself.",
    input_schema: { type: 'object', properties: { client: { type: 'string' } }, required: ['client'], additionalProperties: false },
  },
  {
    name: 'propose_spending_limits',
    description: 'Propose new AI spending limits (USD) for the user\'s agents. This only creates an approval request; the owner must accept it in the app before anything changes.',
    input_schema: {
      type: 'object',
      properties: {
        daily_cap_usd: { type: 'number', minimum: 0 },
        monthly_cap_usd: { type: 'number', minimum: 0 },
        max_per_request_usd: { type: 'number', minimum: 0 },
        approval_above_usd: { type: 'number', minimum: 0 },
        reason: { type: 'string' },
      },
      required: ['reason'],
      additionalProperties: false,
    },
  },
  {
    name: 'list_pending_approvals',
    description: 'List requests waiting for the owner to approve or deny.',
    input_schema: { type: 'object', properties: {}, additionalProperties: false },
  },
];

export function makeToolExecutor(app) {
  const s = () => app.store.state;
  return async function execute(name, input = {}) {
    switch (name) {
      case 'get_overview': {
        const w = app.ledger.summary();
        const e = app.earningsSummary();
        return {
          account_status: s().user.status,
          card_on_file: Boolean(s().user.defaultPaymentMethod),
          ai_spend_today: fmt(w.spentTodayMicros, { precise: true }),
          ai_spend_this_month: fmt(w.spentMonthMicros, { precise: true }),
          ai_requests_this_month: w.requestsThisMonth,
          prepaid_credit: fmt(w.creditBalanceMicros),
          owed_not_yet_charged: fmt(w.owedUnsettledMicros, { precise: true }),
          card_charged_when_owed_reaches: fmt(w.settlementThresholdMicros),
          earned_paid_this_month: fmt(e.paidThisMonthMicros),
          invoices_outstanding: fmt(e.outstandingMicros),
          unbilled_work: `${fmt(e.unbilledMicros)} across ${e.unbilledCount} entries`,
          net_this_month: fmt(e.paidThisMonthMicros - w.spentMonthMicros),
        };
      }
      case 'list_recent_usage':
        return s().usage.slice(-(input.limit ?? 10)).reverse().map((u) => ({
          when: u.ts, model: u.model, input_tokens: u.inputTokens, output_tokens: u.outputTokens, cost: fmt(u.costMicros, { precise: true }), settled: Boolean(u.settlementId),
        }));
      case 'list_clients':
        return s().clients.map((c) => ({ id: c.id, name: c.name, rate: `${fmt(c.rateMicros)}/${c.unit}`, unbilled: fmt(app.unbilled(c.id).reduce((a, l) => a + l.amountMicros, 0)) }));
      case 'add_client': {
        const c = app.addClient({ name: input.name, email: input.email, rateUsd: input.rate_usd, unit: input.unit });
        return { added: c.name, rate: `${fmt(c.rateMicros)}/${c.unit}` };
      }
      case 'log_work': {
        const { log, client } = app.logWork({ client: input.client, quantity: input.quantity, description: input.description, actor: 'personal-agent' });
        return { logged: `${log.quantity} ${log.unit}(s) for ${client.name}`, amount: fmt(log.amountMicros), unbilled_for_client: fmt(app.unbilled(client.id).reduce((a, l) => a + l.amountMicros, 0)) };
      }
      case 'request_invoice': {
        const r = await app.requestInvoice(input.client, 'personal-agent');
        if (r.status === 'sent') return { status: 'sent', amount: fmt(r.invoice.amountMicros), pay_link: r.invoice.hostedUrl };
        return { status: 'awaiting_owner_approval', approval_id: r.approval.id, summary: r.approval.summary };
      }
      case 'propose_spending_limits': {
        const current = s().mandates.find((m) => m.active && m.category === 'ai_tokens' && m.agentId === '*');
        const m = current ?? {};
        const mandate = {
          id: current?.id,
          agentId: '*',
          category: 'ai_tokens',
          allowedModels: m.allowedModels ?? [],
          dailyCapUsd: input.daily_cap_usd ?? toUsd(m.dailyCapMicros),
          monthlyCapUsd: input.monthly_cap_usd ?? toUsd(m.monthlyCapMicros),
          maxPerRequestUsd: input.max_per_request_usd ?? toUsd(m.maxPerRequestMicros),
          approvalAboveUsd: input.approval_above_usd ?? toUsd(m.approvalAboveMicros),
        };
        const a = app.requestApproval({
          kind: 'mandate_change',
          requestedBy: 'personal-agent',
          summary: `Change AI limits: daily ${money(mandate.dailyCapUsd)}, monthly ${money(mandate.monthlyCapUsd)}, per request ${money(mandate.maxPerRequestUsd)}, ask above ${money(mandate.approvalAboveUsd)}. Reason: ${input.reason}`,
          payload: { mandate },
          ttlMinutes: 24 * 60,
        });
        return { status: 'awaiting_owner_approval', approval_id: a.id, summary: a.summary };
      }
      case 'list_pending_approvals':
        return s().approvals.filter((a) => a.status === 'pending').map((a) => ({ id: a.id, kind: a.kind, summary: a.summary, requested_by: a.requestedBy }));
      default:
        throw new Error(`Unknown tool ${name}`);
    }
  };
}

const toUsd = (m) => (m == null ? null : m / 1e6);
const money = (v) => (v == null ? 'none' : `$${Number(v).toFixed(2)}`);
