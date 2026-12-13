// Outside AI-training platforms, shown to workers as "Elsewhere" next to Vaani's own paid tasks.
// Vaani does not pay for this work: each platform screens and pays its own people. We only list it,
// say how it pays, and say whether it can be done from a phone.

export const PLATFORMS = {
  mercor: { name: 'Mercor', site: 'https://work.mercor.com' },
  micro1: { name: 'micro1', site: 'https://www.micro1.ai' },
  turing: { name: 'Turing', site: 'https://www.turing.com/jobs' },
  begun: { name: 'Begun', site: null },
  alignerr: { name: 'Alignerr', site: 'https://www.alignerr.com' },
  handshake_ai: { name: 'Handshake AI', site: 'https://joinhandshake.com' },
};

// Seed: what one public comparison post (Dec 2026, supplied by the user) reported. Unverified.
const REPORTED = 'From a public comparison post, Dec 2026. Not checked by Mobers.';
export const SEED_OPPORTUNITIES = [
  { platform: 'mercor', title: 'Generalists and subject experts', screening: 'Resume, then an AI interview of about 20 minutes', payCycle: 'Weekly', paidVia: 'Stripe', mobile: 'partly', note: 'India is on the supported list.' },
  { platform: 'micro1', title: 'Subject experts, annotators, engineers', screening: 'AI interview with a recruiter bot, then a data exercise or coding task', payCycle: 'Twice a month', paidVia: 'Deel', mobile: 'partly' },
  { platform: 'turing', title: 'Job board, role by role', screening: 'Assessments per role', payCycle: 'Monthly (5th business day)', paidVia: 'Bank or Deel', mobile: 'no', note: 'Some roles are US only; ID check takes a passport or driving licence.' },
  { platform: 'begun', title: 'Expert network for experienced professionals', screening: 'Voice conversation of about 15 minutes', payCycle: 'Not confirmed', paidVia: 'Not confirmed', mobile: 'partly' },
  { platform: 'alignerr', title: 'Students, skilled generalists and experts', screening: 'Not stated', payCycle: 'Weekly, by Friday', paidVia: 'Not stated', mobile: 'partly' },
].map((o) => ({ ...o, source: 'reported', sourceNote: REPORTED }));

// Mobile fit from the words in a listing: short language / labelling work fits a phone, coding and long expert work doesn't.
const PHONE = /\b(annotat|label|translat|transcri|voice|audio|speak|speech|record|rate|rating|review|evaluat|language|linguist|hindi|tamil|bengali|bangla|telugu|marathi|urdu|native)/i;
const DESK = /\b(engineer|developer|coding|software|python|javascript|phd|lawyer|attorney|physician|doctor|finance|banking|consultant)/i;
export function mobileFit(text) {
  const t = String(text);
  if (PHONE.test(t) && !DESK.test(t)) return 'yes';
  if (PHONE.test(t)) return 'partly';
  return DESK.test(t) ? 'no' : 'unknown';
}

export function languagesIn(text) {
  const t = String(text).toLowerCase();
  return ['hi', 'ta', 'bn'].filter((l) => t.includes({ hi: 'hindi', ta: 'tamil', bn: 'bengali' }[l]) || (l === 'bn' && t.includes('bangla')));
}

export function normalizeListing(x) {
  const platform = String(x.platform ?? '').toLowerCase().replace(/\s+/g, '_');
  const title = String(x.title ?? '').trim().slice(0, 160);
  if (!title) throw new Error('Each listing needs a title.');
  const url = x.url && /^https?:\/\//.test(x.url) ? String(x.url) : null;
  const words = `${title} ${x.description ?? ''}`;
  return {
    platform,
    platformName: PLATFORMS[platform]?.name ?? (x.platform ? String(x.platform) : 'Other'),
    title,
    url,
    screening: x.screening ?? null,
    payCycle: x.payCycle ?? null,
    paidVia: x.paidVia ?? null,
    pay: x.pay ?? null,
    mobile: ['yes', 'partly', 'no', 'unknown'].includes(x.mobile) ? x.mobile : mobileFit(words),
    languages: Array.isArray(x.languages) ? x.languages : languagesIn(words),
    note: x.note ?? null,
    source: x.source ?? 'imported',
    sourceNote: x.sourceNote ?? null,
  };
}

/**
 * Read a public careers page and keep links that look like roles. Generic on purpose: no site-specific
 * selectors, so it degrades to "nothing found" rather than inventing listings. Honours robots.txt.
 * `fetchHtml(url)` lets a caller swap in a headless browser for pages that render with JavaScript.
 */
export async function scrapeSite(platform, { fetchHtml = (u) => fetch(u, { headers: { 'user-agent': 'VaaniListingBot/0.1' } }).then((r) => (r.ok ? r.text() : '')) } = {}) {
  const p = PLATFORMS[platform];
  if (!p?.site) return { platform, listings: [], skipped: 'no public listing page' };
  const u = new URL(p.site);
  const robots = await fetchHtml(`${u.origin}/robots.txt`).catch(() => '');
  if (disallowed(robots, u.pathname)) return { platform, listings: [], skipped: 'robots.txt disallows' };
  const html = await fetchHtml(p.site);
  const seen = new Set();
  const listings = [];
  for (const m of html.matchAll(/<a\b[^>]*href="([^"#]+)"[^>]*>([\s\S]*?)<\/a>/gi)) {
    const text = m[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    if (text.length < 8 || text.length > 140) continue;
    if (!/(annotat|label|translat|transcri|voice|audio|speech|rater|rating|review|evaluat|linguist|language|native|expert|tutor|writer|ai train)/i.test(text)) continue;
    const href = new URL(m[1], p.site).href;
    if (seen.has(href)) continue;
    seen.add(href);
    listings.push(normalizeListing({ platform, title: text, url: href, source: 'scraped', sourceNote: `Read from ${u.host} on ${new Date().toISOString().slice(0, 10)}.` }));
  }
  return { platform, listings };
}

function disallowed(robots, pathname) {
  let applies = false;
  for (const raw of String(robots).split('\n')) {
    const line = raw.split('#')[0].trim();
    const [k, ...rest] = line.split(':');
    const v = rest.join(':').trim();
    if (/^user-agent$/i.test(k)) applies = v === '*' || /vaani/i.test(v);
    else if (applies && /^disallow$/i.test(k) && v && pathname.startsWith(v)) return true;
  }
  return false;
}
