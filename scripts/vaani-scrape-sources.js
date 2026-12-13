#!/usr/bin/env node
// Pull public role listings from AI-training platforms into Vaani's "Elsewhere" list.
//
//   node scripts/vaani-scrape-sources.js                 # all platforms, print JSON
//   node scripts/vaani-scrape-sources.js mercor micro1   # some platforms
//   VAANI_URL=http://localhost:4343 OWNER_TOKEN=... node scripts/vaani-scrape-sources.js --post
//
// Uses a headless browser when Playwright is installed (these sites render with JavaScript),
// plain fetch otherwise. Respects robots.txt and only reads public pages, never logged-in ones.
import { createRequire } from 'node:module';
import { PLATFORMS, scrapeSite } from '../src/vaani/sources.js';

const args = process.argv.slice(2);
const post = args.includes('--post');
const wanted = args.filter((a) => !a.startsWith('--'));
const platforms = wanted.length ? wanted : Object.keys(PLATFORMS);

let browser = null;
try {
  const { chromium } = createRequire(import.meta.url)('playwright');
  browser = await chromium.launch();
} catch {
  console.error('Playwright not found: falling back to plain fetch (JavaScript-rendered pages may come back empty).');
}

async function fetchHtml(url) {
  if (url.endsWith('/robots.txt') || !browser) {
    const r = await fetch(url, { headers: { 'user-agent': 'VaaniListingBot/0.1' } });
    return r.ok ? r.text() : '';
  }
  const page = await browser.newPage({ userAgent: 'VaaniListingBot/0.1' });
  try {
    await page.goto(url, { waitUntil: 'networkidle', timeout: 30000 });
    return await page.content();
  } finally {
    await page.close();
  }
}

const all = [];
for (const p of platforms) {
  try {
    const r = await scrapeSite(p, { fetchHtml });
    console.error(`${p}: ${r.skipped ? `skipped (${r.skipped})` : `${r.listings.length} listings`}`);
    all.push(...r.listings);
  } catch (e) {
    console.error(`${p}: failed (${e.message})`);
  }
}
await browser?.close();

if (post) {
  const base = process.env.VAANI_URL ?? 'http://localhost:4343';
  if (!all.length) {
    console.error('Nothing to import.');
  } else {
    const r = await fetch(`${base}/api/sources/import`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-owner-token': process.env.OWNER_TOKEN ?? 'demo-owner-token' }, body: JSON.stringify({ listings: all }) });
    console.error('import:', r.status, await r.text());
  }
} else {
  console.log(JSON.stringify(all, null, 2));
}
