import Stripe from 'stripe';

// Behind an HTTPS proxy (corporate networks, sandboxes), use Stripe's fetch-based client:
// Node's fetch honours HTTPS_PROXY when NODE_USE_ENV_PROXY=1, the default http client does not.
export function makeStripe(secretKey) {
  const viaProxy = Boolean(process.env.HTTPS_PROXY || process.env.https_proxy);
  return new Stripe(secretKey, viaProxy ? { httpClient: Stripe.createFetchHttpClient() } : {});
}
