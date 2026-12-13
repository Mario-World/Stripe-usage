// Optional: mirror every usage event to Metronome's ingest API, with the same transaction id
// AgentPay uses internally, so Metronome can run commits, credits and invoicing on the same
// stream. Enabled when METRONOME_API_KEY is set.
export class MetronomeIngest {
  constructor({ apiKey, baseUrl = 'https://api.metronome.com', customerId }) {
    this.apiKey = apiKey;
    this.baseUrl = baseUrl;
    this.customerId = customerId;
  }

  toEvent(usage) {
    return {
      transaction_id: usage.id,
      customer_id: this.customerId,
      event_type: 'ai_tokens',
      timestamp: usage.ts,
      properties: {
        agent_id: usage.agentId,
        model: usage.model,
        input_tokens: usage.inputTokens,
        output_tokens: usage.outputTokens,
        cost_micros: usage.costMicros,
      },
    };
  }

  async ingest(usage) {
    const res = await fetch(`${this.baseUrl}/v1/ingest`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify([this.toEvent(usage)]),
    });
    if (!res.ok) throw new Error(`Metronome ingest ${res.status}: ${await res.text()}`);
  }
}
