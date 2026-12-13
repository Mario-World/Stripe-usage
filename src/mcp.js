#!/usr/bin/env node
// AgentPay MCP server (stdio). Gives any MCP-capable agent the three primitives:
//   1. Identity: who is consuming?             agentpay_identity
//   2. Budget:   what is it authorized to use?  agentpay_budget, agentpay_quote, agentpay_approval_status
//   3. Ledger:   what did it actually consume?  agentpay_ledger
// plus metered model calls (agentpay_complete) and the earn side (agentpay_log_work).
//
// It holds only the agent's own key. Nothing here can approve a spend, raise a cap or change a
// mandate: those need the owner, in the AgentPay app.
//
// Env: AGENTPAY_URL (default http://localhost:4242), AGENTPAY_AGENT_KEY (required).
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const BASE = (process.env.AGENTPAY_URL ?? 'http://localhost:4242').replace(/\/$/, '');
const KEY = process.env.AGENTPAY_AGENT_KEY;

async function call(method, path, body, headers = {}) {
  if (!KEY) throw new Error('AGENTPAY_AGENT_KEY is not set. Create an agent key in the AgentPay dashboard.');
  const res = await fetch(BASE + path, {
    method,
    headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

const text = (obj) => ({ content: [{ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2) }] });
const fail = (obj) => ({ ...text(obj), isError: true });

async function simple(method, path, body) {
  const { status, data } = await call(method, path, body);
  return status >= 400 ? fail(data.error ?? data) : text(data);
}

export function buildMcpServer() {
  const server = new McpServer({ name: 'agentpay', version: '0.1.0' });

  server.registerTool('agentpay_identity', {
    title: 'Who am I (economically)?',
    description: 'Return this agent\'s accountable economic identity: agent id, owner, status and the mandate it spends under. Every metered call is recorded against this id.',
    inputSchema: {},
  }, () => simple('GET', '/v1/agent/identity'));

  server.registerTool('agentpay_budget', {
    title: 'What am I authorized to spend?',
    description: 'Return the delegated spending authority for this agent: allowed models, per-request max, the amount above which the owner must approve, daily/monthly caps, and what is left today and this month. Check this before expensive work.',
    inputSchema: {},
  }, () => simple('GET', '/v1/agent/budget'));

  server.registerTool('agentpay_quote', {
    title: 'Quote a model call',
    description: 'Dry run: the worst-case cost of a model call and whether the mandate would allow it, need owner approval, or deny it. Spends nothing.',
    inputSchema: {
      model: z.string().describe('Model id, e.g. anthropic/claude-sonnet-5-5 (see agentpay_models)'),
      prompt: z.string(),
      max_tokens: z.number().int().positive().default(1024),
    },
  }, ({ model, prompt, max_tokens }) => simple('POST', '/v1/agent/quote', { model, max_tokens, messages: [{ role: 'user', content: prompt }] }));

  server.registerTool('agentpay_complete', {
    title: 'Call a model, metered',
    description: 'Run a chat completion through the AgentPay gateway. The cost is checked against the mandate before the call (max_tokens may be shortened to fit the remaining budget), metered per request, and written to the ledger. If the cost is above the approval line you get an approval_id: tell the user to approve it in AgentPay, then call again with approval_id.',
    inputSchema: {
      model: z.string(),
      prompt: z.string(),
      system: z.string().optional(),
      max_tokens: z.number().int().positive().default(1024),
      approval_id: z.string().optional().describe('Approval id returned by an earlier call, once the owner has approved it'),
    },
  }, async ({ model, prompt, system, max_tokens, approval_id }) => {
    const messages = [...(system ? [{ role: 'system', content: system }] : []), { role: 'user', content: prompt }];
    const { status, data } = await call('POST', '/v1/chat/completions', { model, max_tokens, messages }, approval_id ? { 'X-AgentPay-Approval': approval_id } : {});
    if (status === 402 && data.error?.approval_id) {
      return fail({
        status: 'needs_owner_approval',
        approval_id: data.error.approval_id,
        worst_case_usd: data.error.worst_case_usd,
        next_step: 'Ask the user to approve this in the AgentPay Approvals panel, then call agentpay_complete again with this approval_id.',
      });
    }
    if (status >= 400) return fail({ status: 'blocked', http_status: status, ...data.error });
    return text({
      answer: data.choices?.[0]?.message?.content ?? '',
      finish_reason: data.choices?.[0]?.finish_reason,
      usage: data.usage,
      billing: data.agentpay,
    });
  });

  server.registerTool('agentpay_approval_status', {
    title: 'Check an approval',
    description: 'Check whether the owner has approved or denied an approval request this agent raised.',
    inputSchema: { approval_id: z.string() },
  }, ({ approval_id }) => simple('GET', `/v1/agent/approvals/${encodeURIComponent(approval_id)}`));

  server.registerTool('agentpay_ledger', {
    title: 'What did I consume?',
    description: 'Return this agent\'s usage ledger: each metered call with tokens, cost, the rule that allowed it, settlement status, and hash-chain links, plus a verification of the whole chain.',
    inputSchema: { limit: z.number().int().min(1).max(100).default(20) },
  }, ({ limit }) => simple('GET', `/v1/agent/ledger?limit=${limit}`));

  server.registerTool('agentpay_log_work', {
    title: 'Log billable work for the owner',
    description: 'Record hours or tasks the owner did for a client (for example, data annotation tasks completed), so the owner can invoice them. Sending the invoice still needs the owner.',
    inputSchema: { client: z.string(), quantity: z.number().positive(), description: z.string().optional() },
  }, ({ client, quantity, description }) => simple('POST', '/v1/agent/work', { client, quantity, description }));

  server.registerTool('agentpay_models', {
    title: 'Models and prices',
    description: 'List models available through AgentPay with price per 1M input/output tokens.',
    inputSchema: {},
  }, async () => {
    const res = await fetch(`${BASE}/v1/models`);
    return text(await res.json());
  });

  return server;
}

const isMain = process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (isMain) {
  const server = buildMcpServer();
  await server.connect(new StdioServerTransport());
  console.error(`AgentPay MCP connected to ${BASE}${KEY ? '' : ' (warning: AGENTPAY_AGENT_KEY not set)'}`);
}
