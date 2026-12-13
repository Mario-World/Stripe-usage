// Minimal stand-ins for Stripe Checkout and the hosted invoice page, used only in offline mock
// mode. With real keys, users and clients go to Stripe's own pages instead.
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const money = (cents) => `$${(cents / 100).toFixed(2)}`;

const shell = (title, body) => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>body{font:15px/1.5 system-ui,sans-serif;background:#f6f7fb;color:#1a1f36;display:grid;place-items:center;min-height:100vh;margin:0}
.card{background:#fff;border-radius:12px;box-shadow:0 4px 24px #0001;padding:28px;width:min(420px,92vw)}
.tag{display:inline-block;font-size:12px;background:#fff4d6;color:#7a5a00;border-radius:6px;padding:2px 8px;margin-bottom:12px}
h1{font-size:20px;margin:0 0 4px}.muted{color:#697386}.row{display:flex;justify-content:space-between;padding:6px 0;border-bottom:1px solid #eef0f4}
label{display:block;margin:10px 0;padding:10px;border:1px solid #e3e8ee;border-radius:8px;cursor:pointer}
button{width:100%;margin-top:16px;padding:12px;border:0;border-radius:8px;background:#635bff;color:#fff;font-size:15px;cursor:pointer}
.paid{color:#0a7d4f;font-weight:600}</style></head><body><div class="card"><span class="tag">Offline test mode (no real Stripe call)</span>${body}</div></body></html>`;

export function mockCheckoutPage(s) {
  const setup = s.mode === 'setup';
  return shell('Checkout', `
    <h1>${setup ? 'Save a card for AgentPay' : `Buy ${money(s.amount_total)} of AI credit`}</h1>
    <p class="muted">${setup ? "You won't be charged now. Small AI charges add up and are charged once they reach your threshold." : 'Credit is used before your card is charged.'}</p>
    ${s.status !== 'open' ? '<p class="paid">This session is already complete.</p>' : `
    <form method="post" action="/mock/checkout/${esc(s.id)}/complete">
      <label><input type="radio" name="card" value="4242424242424242" checked> 4242 4242 4242 4242 (succeeds)</label>
      <label><input type="radio" name="card" value="4000000000000341"> 4000 0000 0000 0341 (saves, then later charges fail)</label>
      <button>${setup ? 'Save card' : `Pay ${money(s.amount_total)}`}</button>
    </form>`}`);
}

export function mockInvoicePage(inv) {
  const lines = (inv.lines ?? []).map((l) => `<div class="row"><span>${esc(l.description)}</span><span>${money(l.amountCents)}</span></div>`).join('');
  return shell('Invoice', `
    <h1>Invoice ${esc(inv.id)}</h1>
    <p class="muted">From your contractor, via AgentPay</p>
    ${lines}
    <div class="row"><strong>Total</strong><strong>${money(inv.amount_due)}</strong></div>
    ${inv.status === 'paid' ? '<p class="paid">Paid. Thank you!</p>' : `<form method="post" action="/mock/invoice/${esc(inv.id)}/pay"><button>Pay ${money(inv.amount_due)} with 4242 test card</button></form>`}`);
}
