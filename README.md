# AgentPay

> **Every AI agent should have an accountable economic identity, a delegated spending authority, and a verifiable usage ledger.**

AgentPay gives each agent you run three primitives:

| Primitive | Question it answers | How it's enforced |
|---|---|---|
| **1. Agent Identity** | *Who is consuming?* | Every agent gets its own key (`ap_live_…`). Every metered call is recorded against that agent id and billed to its owner. Keys can be revoked one at a time. |
| **2. Agent Budget** | *What is it authorized to consume?* | A **mandate** set only by the human owner: allowed models, max per request, an "ask me above $X" line, and daily and monthly caps. The worst-case cost of each call is **reserved before** it runs, so caps hold even with many requests in flight. |
| **3. Agent Ledger** | *What did it actually consume?* | Every call is an idempotent usage event (Metronome-style), **hash-chained** to the one before it. Editing, removing or reordering any past event breaks the chain, and `GET /v1/ledger/verify` shows where. |

Money then moves on **Stripe**: you save a card once with Checkout, each call is reported to a **Billing Meter**, and the small charges add up. The card is charged **once**, when the subscription's **billing threshold** is reached, not on every $0.0004 request. Prepaid top-ups become **credit grants**. When the same people (freelancers, data annotators, contractors) earn money, their personal agent logs hours and tasks and bills clients through **Stripe Invoicing**, again only with the owner's approval.

**Rules the software cannot break.** The agent, whether it's the built-in personal agent or yours over MCP, can read, quote, spend within its mandate, and *request* more. It has no tool and no credential that can approve a request, raise a cap or send an invoice above the owner's limit. If a settlement charge fails, **every agent is suspended** until the card is fixed.

---

## Quick start (offline, about 2 minutes, no keys)

```bash
npm install
```

```bash
npm start
```

Open **http://localhost:4242/demo** for the guided live demo (10 steps, one click each; arrow keys and Enter work too; **Reset demo** starts over). Open http://localhost:4242 for the full dashboard. With no keys set, AgentPay runs fully offline: a built-in mock of Stripe (same flows and webhook events, with test-card pages), simulated models, and a rule-based personal agent.

### Demo stage (`/demo`)

| # | Step | What the audience sees |
|---|---|---|
| 1 | Identity | The agent's ID card: id, owner, status, the mandate it spends under |
| 2 | Budget | The owner's rules as tiles; the agent's attempt to change them is refused |
| 3 | Stripe Checkout | Save a card once (setup mode, opens in a new tab) |
| 4 | Meter | 8 Haiku calls metered to the micro-dollar, progress toward the $5 charge |
| 5 | Approve | HTTP 402 → owner notification → Approve/Deny → retry succeeds; approval is single-use |
| 6 | Cap | 25 concurrent calls against $0.10 of budget: green/red grid, "cap held" |
| 7 | Ledger | Hash-linked blocks; "Quietly rewrite a past charge" turns the chain red at that entry; Restore |
| 8 | Settle | Usage climbs to $5 → one Stripe invoice and card charge covering every call |
| 9 | Earn | Chat: log hours → invoice → owner approves → client pays → net earnings |
| 10 | Recap | Totals for the three primitives and the Stripe products used |

Reset and tamper simulation are available in offline mode only.

In a second terminal, play the whole story (identity, budget, approval, burst against a cap, verified ledger, client invoice paid):

```bash
npm run demo
```

Run the tests (policy engine, end-to-end over HTTP, MCP over stdio, tamper detection):

```bash
npm test
```

---

## Use it from any agent: the MCP server

`src/mcp.js` is a stdio MCP server that holds **one agent's key** and exposes:

| Tool | Primitive | What it does |
|---|---|---|
| `agentpay_identity` | Identity | Agent id, owner, status, the mandate it spends under |
| `agentpay_budget` | Budget | Caps, approval line, allowed models, what's left today and this month |
| `agentpay_quote` | Budget | Dry run: worst-case cost and allow / needs approval / deny, without spending |
| `agentpay_complete` | Budget + Ledger | Metered model call. If it needs approval, returns an `approval_id` to retry with once the owner approves |
| `agentpay_approval_status` | Budget | Pending, approved or denied |
| `agentpay_ledger` | Ledger | This agent's events with tokens, cost, the rule that allowed each one, hash links, and chain verification |
| `agentpay_log_work` | Earn | Log hours or tasks for the owner's client, to be invoiced |
| `agentpay_models` | – | Models and prices per 1M tokens |

### Steps

1. Start AgentPay (`npm start`) and open the dashboard.
2. Under **Agents & permissions → Create agent key**, name the agent (e.g. `claude-code`) and copy the key. It's shown once.
3. Set its budget under **Edit spending mandate** (or keep the defaults: ask above $0.05, $0.25 per request, $2 a day, $20 a month).
4. Add the MCP server to your client.

   **Claude Code:**

   ```bash
   claude mcp add agentpay --env AGENTPAY_URL=http://localhost:4242 --env AGENTPAY_AGENT_KEY=ap_live_YOUR_KEY -- node /absolute/path/to/Stripe-usage/src/mcp.js
   ```

   **Claude Desktop, Cursor or any MCP client** (`mcpServers` config):

   ```json
   {
     "mcpServers": {
       "agentpay": {
         "command": "node",
         "args": ["/absolute/path/to/Stripe-usage/src/mcp.js"],
         "env": { "AGENTPAY_URL": "http://localhost:4242", "AGENTPAY_AGENT_KEY": "ap_live_YOUR_KEY" }
       }
     }
   }
   ```

5. Ask the agent: *"Check my AgentPay budget, quote a 4,000-token Opus call, then run it."* It will get an `approval_id`. Approve it in the dashboard's **Approvals** panel and the agent retries.
6. Ask: *"Show my AgentPay ledger."* You'll see every call, its cost, the rule that allowed it, and `chain.valid: true`.

### Or plain HTTP (OpenAI-compatible)

Any OpenAI-style client works. Point its base URL at AgentPay and use the agent key:

```bash
curl http://localhost:4242/v1/chat/completions -H "Authorization: Bearer ap_live_YOUR_KEY" -H "Content-Type: application/json" -d '{"model":"anthropic/claude-haiku-5-5","max_tokens":300,"messages":[{"role":"user","content":"hello"}]}'
```

The response carries an `agentpay` block with the cost, any credit used, the rule applied, and the `max_tokens` actually allowed. Blocked calls return **HTTP 402** with the rule code (e.g. `R5_over_daily_cap`), or with an `approval_id` to retry with in the `X-AgentPay-Approval` header.

---

## Real Stripe (sandbox)

1. Copy `.env.example` to `.env` and set `STRIPE_SECRET_KEY=sk_test_…`.
2. Create the Billing Meter and the metered price (saved to `data/stripe-config.json`):

   ```bash
   npm run setup:stripe
   ```

3. Forward webhooks and put the printed `whsec_…` in `.env` as `STRIPE_WEBHOOK_SECRET`:

   ```bash
   stripe listen --forward-to localhost:4242/webhooks/stripe
   ```

4. `npm start`, then **Save card** (Checkout in setup mode, card `4242 4242 4242 4242`). Use `4000 0000 0000 0341` to see a failed settlement suspend all agents.

| Stripe product | Used for |
|---|---|
| Checkout (setup mode) | Save the card once; no per-request authentication |
| Billing Meters + metered price | One meter event per AI call, value in micro-dollars, `identifier` = ledger id, so retries can't double-bill |
| Subscription billing thresholds | Small charges add up; one invoice and card charge per $5 (configurable) |
| Checkout (payment) + Billing credit grants | Prepaid top-ups, drawn down before the card |
| Invoices (`createPreview`) | "Upcoming invoice" in the wallet |
| Invoicing (`send_invoice`) | Bill your clients for hours and tasks, one line per logged entry |
| Webhooks | `checkout.session.completed`, `invoice.paid` (settle ledger / client paid), `invoice.payment_failed` (suspend agents) |

**Metronome.** Set `METRONOME_API_KEY` and `METRONOME_CUSTOMER_ID` and every usage event is also sent to Metronome's `/v1/ingest` with the same `transaction_id`, so Metronome commits and credits can run on the same stream.

**Real models.** Set `OPENROUTER_API_KEY` and the gateway forwards to OpenRouter. The rate card in `src/pricing.js` is illustrative; sync it with your provider.

**Claude as the personal agent.** Set `ANTHROPIC_API_KEY` (or run `ant auth login` and set `AGENT_MODE=claude`). It uses `claude-opus-5-5` with tool use in a manual loop, so every tool call goes through AgentPay's executor, which has no approval powers. Server-side refusal fallbacks are on (`fallbacks: "default"`).

---

## Who pays, and how much

- **Freelancers, data annotators and contractors** who run AI agents and tools daily. They pay for tokens today across several subscriptions and keys with no per-agent limits. AgentPay is a 5% margin on metered usage, with no subscription.
- **Small agencies and AI-ops teams** giving each agent or teammate its own budget and a ledger a client or auditor can verify. Planned: $15 per month per workspace on top of usage.
- **The earn side** (logging work and invoicing clients) brings the same people in, and the dashboard shows the net: *earned minus AI spend*.

## Architecture

```
            ┌──────────── owner (dashboard / personal agent chat) ─────────────┐
            │  mandates · approvals · clients · invoices · settings             │
            └───────────────┬───────────────────────────────────────────────────┘
                            │ owner session only
 agents ──(agent key)──▶ /v1/chat/completions ─▶ policy (reserve worst case) ─▶ upstream model
 MCP    ──(agent key)──▶ /v1/agent/{identity,budget,quote,ledger,work}           │
                                                    ledger (hash-chained, idempotent)
                                                     ├─▶ Stripe Billing Meter ─▶ threshold invoice ─▶ card
                                                     └─▶ Metronome ingest (optional)
 Stripe webhooks ─▶ settle ledger · mark client invoices paid · suspend on failure
```

| File | What's in it |
|---|---|
| `src/policy.js` | The permission rules (R0–R8) and the budget-aware `max_tokens` clamp |
| `src/ledger.js` | Reservations, idempotent usage events, credit drawdown, settlement, hash chain |
| `src/service.js` | Gateway, approvals, the three primitives, earnings, webhook handling |
| `src/mcp.js` | MCP server |
| `src/agent/` | Personal agent (Claude tool use, or rule-based fallback) and its tools |
| `src/billing/` | Stripe adapter, offline mock with the same interface, Metronome ingest |
| `public/` | Dashboard |

All money is integer **micro-dollars** (1 USD = 1,000,000 µ$), so a $0.000136 call is exact and nothing is rounded until a card or invoice line needs whole cents.

## Limits and next steps

- Single-user demo login (the dashboard sets an owner cookie). Replace it with real auth before any deployment.
- Clients are customers of the same Stripe account. Production would invoice from each freelancer's own account (Stripe Connect Standard).
- Streaming responses aren't metered yet (`stream: true` is rejected).
- The JSON-file store is for demos; move to Postgres for real use.
