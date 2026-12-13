// The personal agent the user talks to. With Anthropic credentials available it runs Claude
// with tool use in a manual loop (so every tool call goes through our own executor, which has
// no approval powers). Without credentials it falls back to a small rule-based parser, so the
// product still demos offline.
import Anthropic from '@anthropic-ai/sdk';
import { TOOL_DEFS, makeToolExecutor } from './tools.js';

const MODEL = 'claude-opus-5-5';

const SYSTEM = `You are AgentPay, the user's personal money agent. The user is a freelancer, contractor or data annotator who gets paid for hours or tasks, and who pays for AI tokens that their agents use through the AgentPay gateway.

You help them:
- log hours and tasks for clients, and bill clients through Stripe invoices;
- understand their AI spend (metered per request, drawn from prepaid credit first, then added up and charged to their card once the threshold is reached);
- keep spending inside the limits they set.

Permission rules you must follow and explain when relevant:
- You can read data, log work, add clients, and REQUEST actions. You cannot approve anything.
- Sending an invoice above the owner's auto-send limit, and any change to spending limits, become approval requests that only the owner can accept in the AgentPay app's Approvals panel.
- Never claim an invoice was sent or a limit changed unless a tool result says so.

Keep replies short and concrete: amounts, counts, what happens next.`;

export class PersonalAgent {
  constructor(app, { useClaude = true } = {}) {
    this.app = app;
    this.execute = makeToolExecutor(app);
    this.client = useClaude ? new Anthropic() : null;
    this.sessions = new Map(); // sessionId -> messages[]
  }

  get mode() {
    return this.client ? 'claude' : 'rules';
  }

  async chat(sessionId, text) {
    if (this.client) {
      try {
        return await this.chatClaude(sessionId, text);
      } catch (e) {
        // Credentials missing or network blocked: degrade to the offline agent rather than fail.
        if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.APIConnectionError || /credential|api key|auth/i.test(e.message)) {
          this.app.log('Claude unavailable, using rule-based agent:', e.message);
          this.client = null;
          return this.chatRules(text);
        }
        throw e;
      }
    }
    return this.chatRules(text);
  }

  async chatClaude(sessionId, text) {
    const messages = this.sessions.get(sessionId) ?? [];
    messages.push({ role: 'user', content: text });
    const actions = [];

    for (let i = 0; i < 8; i++) {
      const response = await this.client.beta.messages.create({
        model: MODEL,
        max_tokens: 16000,
        system: SYSTEM,
        tools: TOOL_DEFS,
        thinking: { type: 'adaptive' },
        output_config: { effort: 'low' },
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
        messages,
      });
      messages.push({ role: 'assistant', content: response.content });

      if (response.stop_reason === 'refusal') {
        this.sessions.set(sessionId, messages);
        return { reply: "I can't help with that one.", actions, mode: 'claude' };
      }
      if (response.stop_reason === 'pause_turn') continue;

      const toolUses = response.content.filter((b) => b.type === 'tool_use');
      if (response.stop_reason !== 'tool_use' || !toolUses.length) {
        this.sessions.set(sessionId, messages);
        const reply = response.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
        return { reply, actions, mode: 'claude' };
      }

      const results = await Promise.all(
        toolUses.map(async (t) => {
          try {
            const out = await this.execute(t.name, t.input);
            actions.push({ tool: t.name, input: t.input, output: out });
            return { type: 'tool_result', tool_use_id: t.id, content: JSON.stringify(out) };
          } catch (e) {
            actions.push({ tool: t.name, input: t.input, error: e.message });
            return { type: 'tool_result', tool_use_id: t.id, content: e.message, is_error: true };
          }
        }),
      );
      messages.push({ role: 'user', content: results });
    }
    this.sessions.set(sessionId, messages);
    return { reply: 'I stopped after several steps; ask me again if something is unfinished.', actions, mode: 'claude' };
  }

  // Offline fallback: a handful of intents, same tools, same permission limits.
  async chatRules(text) {
    const t = text.trim();
    const actions = [];
    const run = async (tool, input = {}) => {
      try {
        const output = await this.execute(tool, input);
        actions.push({ tool, input, output });
        return output;
      } catch (e) {
        actions.push({ tool, input, error: e.message });
        throw e;
      }
    };
    const reply = (r) => ({ reply: r, actions, mode: 'rules' });

    try {
      let m;
      if ((m = t.match(/add client\s+(.+?)\s+(?:at|@)\s+\$?(\d+(?:\.\d+)?)\s*(?:\/|per\s+)?\s*(hour|hr|h|task|label|item)s?/i))) {
        const unit = /^h/i.test(m[3]) ? 'hour' : 'task';
        const out = await run('add_client', { name: m[1].trim(), rate_usd: Number(m[2]), unit });
        return reply(`Added ${out.added} at ${out.rate}.`);
      }
      if ((m = t.match(/(?:log|add|track)\s+(\d+(?:\.\d+)?)\s*(hours?|hrs?|h|tasks?|labels?|items?|units?)\s+(?:for|to)\s+([\w .&-]+?)(?:\s+(?:on|for|-|:)\s+(.+))?$/i))) {
        const out = await run('log_work', { client: m[3].trim(), quantity: Number(m[1]), description: m[4]?.trim() });
        return reply(`Logged ${out.logged} (${out.amount}). Unbilled for this client: ${out.unbilled_for_client}.`);
      }
      if ((m = t.match(/(?:invoice|bill|charge)\s+([\w .&-]+)/i))) {
        const out = await run('request_invoice', { client: m[1].replace(/^(?:client\s+)/i, '').trim() });
        if (out.status === 'sent') return reply(`Invoice sent for ${out.amount}. Pay link: ${out.pay_link}`);
        return reply(`I've drafted it, but it's above your auto-send limit, so it's waiting for you in Approvals: "${out.summary}".`);
      }
      if ((m = t.match(/(daily|monthly)\s+(?:cap|limit|budget)[^\d$]*\$?(\d+(?:\.\d+)?)/i)) || (m = t.match(/(?:cap|limit|budget)[^\d$]*\$?(\d+(?:\.\d+)?)\s*(?:a|per)\s*(day|month)/i))) {
        const period = /day|daily/i.test(m[1]) || /day/i.test(m[2]) ? 'daily' : 'monthly';
        const amount = Number(/\d/.test(m[1]) ? m[1] : m[2]);
        const out = await run('propose_spending_limits', { [`${period}_cap_usd`]: amount, reason: t });
        return reply(`I can't change limits myself. I've asked you to approve this in Approvals: "${out.summary}".`);
      }
      if (/approv|pending|waiting/i.test(t)) {
        const out = await run('list_pending_approvals');
        return reply(out.length ? out.map((a) => `• ${a.summary}`).join('\n') : 'Nothing is waiting for you.');
      }
      if (/usage|requests|tokens/i.test(t)) {
        const out = await run('list_recent_usage', { limit: 5 });
        return reply(out.length ? out.map((u) => `• ${u.model}: ${u.input_tokens}+${u.output_tokens} tokens, ${u.cost}`).join('\n') : 'No AI usage yet.');
      }
      if (/client/i.test(t)) {
        const out = await run('list_clients');
        return reply(out.length ? out.map((c) => `• ${c.name}: ${c.rate}, unbilled ${c.unbilled}`).join('\n') : 'No clients yet. Try "add client Acme at $40/hour".');
      }
      if (/balance|spen|wallet|owe|earn|paid|money|net|how much|overview|summary/i.test(t)) {
        const o = await run('get_overview');
        return reply(
          `AI spend: ${o.ai_spend_today} today, ${o.ai_spend_this_month} this month (${o.ai_requests_this_month} requests).\n` +
            `Credit left: ${o.prepaid_credit}. Owed, not yet charged: ${o.owed_not_yet_charged} (card is charged at ${o.card_charged_when_owed_reaches}).\n` +
            `Earned this month: ${o.earned_paid_this_month}. Outstanding: ${o.invoices_outstanding}. Unbilled: ${o.unbilled_work}.\n` +
            `Net this month: ${o.net_this_month}.`,
        );
      }
      return reply(
        'I can: "log 3.5 hours for Acme on API docs", "log 400 labels for LabelCo", "invoice Acme", "what did I spend?", "set a daily cap of $5", "add client Acme at $45/hour", "what\'s pending?".',
      );
    } catch (e) {
      return reply(`Couldn't do that: ${e.message}`);
    }
  }
}
