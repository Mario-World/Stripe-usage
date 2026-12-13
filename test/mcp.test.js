// Drives the real MCP server over stdio, as Claude Code or Claude Desktop would.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createServer } from '../src/server.js';

let srv, base, ctx, client;
const OWNER = 'test-owner';
const owner = (p, body) =>
  fetch(base + '/api' + p, { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', 'x-owner-token': OWNER }, body: body && JSON.stringify(body) }).then((r) => r.json());
const tool = async (name, args = {}) => {
  const r = await client.callTool({ name, arguments: args });
  return { isError: Boolean(r.isError), data: JSON.parse(r.content[0].text) };
};

before(async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentpay-mcp-'));
  ctx = createServer(
    { port: 0, publicUrl: 'http://localhost', dataDir, dbFile: path.join(dataDir, 'db.json'), ownerToken: OWNER, stripe: {}, metronome: null, openrouterKey: null, useClaude: false },
    { log: () => {} },
  );
  await new Promise((r) => (srv = ctx.server.listen(0, r)));
  base = `http://127.0.0.1:${srv.address().port}`;
  const { apiKey } = await owner('/agents', { name: 'claude-code' });
  await owner('/clients', { name: 'LabelCo', rateUsd: 0.08, unit: 'task' });
  client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ['src/mcp.js'], env: { ...process.env, AGENTPAY_URL: base, AGENTPAY_AGENT_KEY: apiKey } }));
});
after(async () => {
  await client?.close();
  srv.close();
});

test('MCP exposes identity, budget, ledger and metered calls', async () => {
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), [
    'agentpay_approval_status', 'agentpay_budget', 'agentpay_complete', 'agentpay_identity', 'agentpay_ledger', 'agentpay_log_work', 'agentpay_models', 'agentpay_quote',
  ]);

  const id = (await tool('agentpay_identity')).data;
  assert.equal(id.name, 'claude-code');
  assert.equal(id.status, 'active');

  const budget = (await tool('agentpay_budget')).data;
  assert.equal(budget.mandate.daily_cap_usd, 2);

  const q = (await tool('agentpay_quote', { model: 'anthropic/claude-haiku-5-5', prompt: 'hi', max_tokens: 500 })).data;
  assert.equal(q.decision, 'allow');

  const done = await tool('agentpay_complete', { model: 'anthropic/claude-haiku-5-5', prompt: 'Summarise the labelling spec', max_tokens: 500 });
  assert.equal(done.isError, false);
  assert.ok(done.data.billing.cost_usd > 0);

  // Above the approval line → approval flow through MCP.
  const big = await tool('agentpay_complete', { model: 'anthropic/claude-opus-5-5', prompt: 'long report', max_tokens: 4000 });
  assert.equal(big.isError, true);
  assert.equal(big.data.status, 'needs_owner_approval');
  assert.equal((await tool('agentpay_approval_status', { approval_id: big.data.approval_id })).data.status, 'pending');
  await owner(`/approvals/${big.data.approval_id}/approve`, {});
  const retry = await tool('agentpay_complete', { model: 'anthropic/claude-opus-5-5', prompt: 'long report', max_tokens: 4000, approval_id: big.data.approval_id });
  assert.equal(retry.isError, false);
  assert.equal(retry.data.billing.rule, 'R8_human_approved');

  const ledger = (await tool('agentpay_ledger', { limit: 10 })).data;
  assert.equal(ledger.total_events, 2);
  assert.equal(ledger.chain.valid, true);
  assert.equal(ledger.events[0].prev_hash, ledger.events[1].hash);

  const work = await tool('agentpay_log_work', { client: 'LabelCo', quantity: 250, description: 'polygon labels' });
  assert.equal(work.data.log.amountMicros, 20_000_000);
});

test('ledger detects tampering', async () => {
  assert.equal(ctx.app.ledger.verify().valid, true);
  const u = ctx.app.store.state.usage[0];
  const original = u.costMicros;
  u.costMicros = 1; // someone edits a past charge
  const v = ctx.app.ledger.verify();
  assert.equal(v.valid, false);
  assert.equal(v.brokenAt, 0);
  u.costMicros = original;
  assert.equal(ctx.app.ledger.verify().valid, true);
});
