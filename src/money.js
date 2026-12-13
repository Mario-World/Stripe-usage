// All money inside AgentPay is an integer number of micro-dollars (µUSD).
// 1 USD = 1_000_000 µUSD, so a single token priced at $3 / 1M tokens costs exactly 3 µUSD.
// Integers keep fractions of a cent exact; floats never touch a balance.

export const MICROS_PER_USD = 1_000_000;
export const MICROS_PER_CENT = 10_000;

export function usd(amount) {
  return Math.round(Number(amount) * MICROS_PER_USD);
}

export function toCents(micros) {
  // Round half up to whole cents for card charges and invoice lines.
  return Math.round(micros / MICROS_PER_CENT);
}

export function fromCents(cents) {
  return Math.round(cents) * MICROS_PER_CENT;
}

export function fmt(micros, { precise = false } = {}) {
  const dollars = micros / MICROS_PER_USD;
  if (precise || (Math.abs(dollars) < 0.01 && micros !== 0)) {
    return `$${dollars.toFixed(6).replace(/0+$/, '').replace(/\.$/, '.00')}`;
  }
  return `$${dollars.toFixed(2)}`;
}
