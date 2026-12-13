// Tiny JSON-file store. Good enough for a single-user demo; swap for Postgres in production.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export function newId(prefix) {
  return `${prefix}_${crypto.randomBytes(9).toString('base64url')}`;
}

export function emptyState() {
  return {
    user: {
      id: 'usr_demo',
      name: 'Demo Freelancer',
      email: 'freelancer@example.com',
      stripeCustomerId: null,
      defaultPaymentMethod: null,
      subscriptionId: null,
      status: 'active', // 'active' | 'suspended' (a settlement payment failed)
      settlementThresholdMicros: 5_000_000, // charge the card once $5 of usage has added up
      invoicing: { autoSendMaxMicros: 0 }, // 0 = every client invoice needs a human OK
    },
    agents: [],
    mandates: [],
    usage: [],
    credit: { balanceMicros: 0 },
    creditLedger: [],
    settlements: [],
    approvals: [],
    clients: [],
    workLogs: [],
    invoices: [],
    audit: [],
    processedEvents: [],
  };
}

export class Store {
  constructor(file) {
    this.file = file;
    this.state = emptyState();
    if (file && fs.existsSync(file)) {
      this.state = { ...emptyState(), ...JSON.parse(fs.readFileSync(file, 'utf8')) };
    }
    this._timer = null;
  }

  save() {
    if (!this.file) return;
    clearTimeout(this._timer);
    this._timer = setTimeout(() => this.flush(), 50);
  }

  flush() {
    if (!this.file) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2));
    fs.renameSync(tmp, this.file);
  }

  audit(actor, action, detail = {}) {
    const entry = { ts: new Date().toISOString(), actor, action, detail };
    this.state.audit.push(entry);
    if (this.state.audit.length > 2000) this.state.audit.splice(0, this.state.audit.length - 2000);
    this.save();
    return entry;
  }
}
