// Vaani core: accounts, localisation checks, name pronunciations, voice studio, metering.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { newId } from '../store.js';
import { runChecks, LOCALES, ISSUE_TYPES } from './checks.js';
import { normalizeName, nameParts, SEED_LIBRARY } from './names.js';
import { SEED_OPPORTUNITIES, normalizeListing } from './sources.js';
import { monthEstimate, screensAmountCents, DEFAULT_NAMES_THRESHOLD_CENTS, NAME_LIBRARY_CENTS, NAME_CUSTOM_CENTS, TASK_TYPES, WORKER_PAY_CENTS, SKILLS, REVIEW_VERDICTS, fmtCents } from './pricing.js';

// Tasks can be for one language or for anyone ('any').
const localeName = (l) => (l === 'any' ? 'Any language' : LOCALES[l]?.name ?? l);

export class HttpError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const GENESIS = 'vaani:genesis';

export function vaaniEmptyState() {
  return {
    accounts: [],
    reviewers: [
      { id: 'rev_ananya', name: 'Ananya (Kolkata)', languages: ['hi', 'bn'], skills: ['medicine'] },
      { id: 'rev_karthik', name: 'Karthik (Chennai)', languages: ['ta'], skills: ['software'] },
      { id: 'rev_meera', name: 'Meera (Bengaluru)', languages: ['hi', 'ta'] },
      { id: 'rev_sourav', name: 'Sourav (Delhi)', languages: ['hi', 'bn'] },
    ],
    screens: [],
    tasks: [],
    earnings: [],
    library: [],
    nameRequests: [],
    ledger: [],
    invoices: [],
    audit: [],
    processedEvents: [],
  };
}

export class Vaani {
  constructor({ store, billing, audioDir, metronome = null, log = console.log }) {
    this.store = store;
    this.billing = billing;
    this.metronome = metronome;
    this.audioDir = audioDir;
    this.log = log;
    this.listeners = new Set();
    this.seed();
  }

  get s() {
    return this.store.state;
  }

  seed() {
    this.s.opportunities ??= [];
    if (!this.s.opportunities.length) this.importListings(SEED_OPPORTUNITIES);
    if (!this.s.library.length) {
      for (const e of SEED_LIBRARY) {
        this.s.library.push({ id: newId('nm'), key: normalizeName(e.display), ...e, audioFile: null, recordedBy: null, verifiedBy: null, status: 'needs_recording', createdAt: now() });
      }
      this.store.save();
    }
  }

  notify(type, data) {
    for (const fn of this.listeners) fn({ type, data, ts: now() });
  }

  audit(actor, action, detail) {
    this.s.audit.push({ ts: now(), actor, action, detail });
    if (this.s.audit.length > 3000) this.s.audit.splice(0, 1000);
    this.store.save();
  }

  // ---------------- accounts ----------------
  createAccount({ name, email, monthlyCapUsd = 200, namesThresholdUsd }) {
    if (!name) throw new HttpError(400, 'missing_name', 'Company name is required.');
    const apiKey = `vk_live_${crypto.randomBytes(16).toString('base64url')}`;
    const a = {
      id: newId('acct'),
      name,
      email: email ?? null,
      keyHash: sha(apiKey),
      keyPrefix: apiKey.slice(0, 12),
      status: 'pending_payment', // → 'active' after the Payment Link checkout; 'past_due' if a charge fails
      stripeCustomerId: null,
      screensSubscriptionId: null,
      namesSubscriptionId: null,
      monthlyCapCents: Math.round(Number(monthlyCapUsd) * 100),
      namesThresholdCents: namesThresholdUsd ? Math.round(namesThresholdUsd * 100) : DEFAULT_NAMES_THRESHOLD_CENTS,
      namesSinceChargeCents: 0,
      periodStart: now(),
      createdAt: now(),
    };
    this.s.accounts.push(a);
    this.audit('ops', 'account.created', { id: a.id, name });
    return { account: this.publicAccount(a), apiKey, signupUrl: this.billing.signupUrl({ accountId: a.id, email }) };
  }

  publicAccount(a) {
    const { keyHash, ...rest } = a;
    return { ...rest, signupUrl: this.billing.signupUrl({ accountId: a.id, email: a.email }) };
  }

  authenticate(apiKey) {
    if (!apiKey) return null;
    const h = sha(apiKey);
    return this.s.accounts.find((a) => a.keyHash === h) ?? null;
  }

  account(id) {
    const a = this.s.accounts.find((x) => x.id === id);
    if (!a) throw new HttpError(404, 'not_found', 'Account not found');
    return a;
  }

  requireActive(a) {
    if (a.status === 'pending_payment') throw new HttpError(402, 'billing_not_set_up', 'Finish sign-up through the Payment Link first.', { signup_url: this.billing.signupUrl({ accountId: a.id, email: a.email }) });
    if (a.status === 'past_due') throw new HttpError(402, 'past_due', 'The last charge failed. New work is paused until the card is updated.');
  }

  setLimits(a, { monthlyCapUsd, namesThresholdUsd }) {
    if (monthlyCapUsd != null) a.monthlyCapCents = Math.round(Number(monthlyCapUsd) * 100);
    if (namesThresholdUsd != null) {
      a.namesThresholdCents = Math.round(Number(namesThresholdUsd) * 100);
      if (a.namesSubscriptionId) return this.billing.setNamesThreshold({ subscriptionId: a.namesSubscriptionId, amountCents: a.namesThresholdCents }).then(() => this.publicAccount(a));
    }
    this.store.save();
    return Promise.resolve(this.publicAccount(a));
  }

  // ---------------- ledger (append-only, hash-chained) ----------------
  async meter(a, meter, value, ref) {
    const e = { id: newId('use'), ts: now(), accountId: a.id, meter, value, ref };
    e.prevHash = this.s.ledger.at(-1)?.hash ?? GENESIS;
    e.hash = sha(JSON.stringify([e.prevHash, e.id, e.ts, e.accountId, e.meter, e.value, e.ref]));
    this.s.ledger.push(e);
    const centsPerUnit = { names: NAME_LIBRARY_CENTS, customNames: NAME_CUSTOM_CENTS, tasks: 1 }[meter];
    if (centsPerUnit) a.namesSinceChargeCents += value * centsPerUnit;
    this.store.save();
    this.notify('usage', { ...e, account: a.name });
    if (this.metronome && value > 0) {
      this.metronome.ingest({ accountId: a.id, meter, value, identifier: e.id, ts: e.ts }).catch((err) => this.log('metronome ingest failed', err.message));
    }
    if (a.stripeCustomerId) {
      try {
        if (value > 0) await this.billing.reportUsage({ customerId: a.stripeCustomerId, meter, value, identifier: e.id });
        else await this.billing.cancelUsage({ meter, identifier: ref.usageId });
      } catch (err) {
        this.log('billing report failed', err.message);
      }
    }
    return e;
  }

  verifyLedger() {
    let prev = GENESIS;
    for (let i = 0; i < this.s.ledger.length; i++) {
      const e = this.s.ledger[i];
      const h = sha(JSON.stringify([e.prevHash, e.id, e.ts, e.accountId, e.meter, e.value, e.ref]));
      if (e.prevHash !== prev || h !== e.hash) return { valid: false, events: this.s.ledger.length, brokenAt: i };
      prev = e.hash;
    }
    return { valid: true, events: this.s.ledger.length, headHash: prev };
  }

  periodUsage(a) {
    const since = new Date(a.periodStart);
    const u = { screens: 0, names: 0, customNames: 0, tasks: 0 };
    for (const e of this.s.ledger) if (e.accountId === a.id && new Date(e.ts) >= since) u[e.meter] += e.value;
    return u;
  }

  // ---------------- localisation checks ----------------
  submitScreen(a, { app, name, locale, elements }) {
    this.requireActive(a);
    if (!LOCALES[locale]) throw new HttpError(400, 'bad_locale', `locale must be one of ${Object.keys(LOCALES).join(', ')}`);
    if (!Array.isArray(elements) || !elements.length || elements.length > 200) throw new HttpError(400, 'bad_elements', 'elements must be a non-empty array (max 200).');
    for (const el of elements) if (!el.id || typeof el.text !== 'string') throw new HttpError(400, 'bad_element', 'Each element needs an id and text.');

    const contentHash = sha(JSON.stringify([locale, elements.map((e) => [e.id, e.source ?? '', e.text, e.widthPx ?? null, e.fontSizePx ?? null, e.maxLines ?? 1])]));
    const prior = this.s.screens.find((x) => x.accountId === a.id && x.contentHash === contentHash && x.status === 'checked' && new Date(x.createdAt) >= new Date(a.periodStart));
    const screen = {
      id: newId('scr'),
      accountId: a.id,
      app: app ?? 'App',
      name: name ?? 'Screen',
      locale,
      elements,
      contentHash,
      autoFindings: [],
      status: 'queued',
      review: null,
      usageId: null,
      duplicateOf: null,
      createdAt: now(),
    };

    if (prior) {
      // Rule: the same screen, unchanged, is never paid for twice in a month.
      screen.status = 'duplicate';
      screen.duplicateOf = prior.id;
      screen.review = prior.review;
    } else {
      const u = this.periodUsage(a);
      const queued = this.s.screens.filter((x) => x.accountId === a.id && x.status === 'queued').length;
      const projected = screensAmountCents(u.screens + queued + 1);
      if (projected > a.monthlyCapCents) {
        // Rule: never start work the customer hasn't budgeted for.
        screen.status = 'held_over_cap';
      } else {
        screen.autoFindings = runChecks({ locale, elements });
      }
    }
    this.s.screens.push(screen);
    this.audit(`account:${a.id}`, 'screen.submitted', { id: screen.id, status: screen.status });
    this.notify('screen', this.screenSummary(screen));
    return this.screenView(screen);
  }

  screenSummary(x) {
    return { id: x.id, accountId: x.accountId, app: x.app, name: x.name, locale: x.locale, status: x.status, autoFindings: x.autoFindings.length, issues: x.review?.issues.length ?? null, verdict: x.review?.verdict ?? null, createdAt: x.createdAt };
  }

  screenView(x) {
    return { ...x, localeName: LOCALES[x.locale].name, issueTypes: ISSUE_TYPES };
  }

  reviewQueue(reviewerId) {
    const r = this.reviewer(reviewerId);
    return this.s.screens.filter((x) => x.status === 'queued' && r.languages.includes(x.locale)).map((x) => ({ ...this.screenSummary(x), accountName: this.account(x.accountId).name }));
  }

  reviewer(id) {
    const r = this.s.reviewers.find((x) => x.id === id);
    if (!r) throw new HttpError(404, 'not_found', 'Reviewer not found');
    return r;
  }

  /**
   * decisions: { [autoFindingIndex]: 'confirm' | 'dismiss' }  (unlisted = confirm)
   * added: [{ elementId, type, note, suggestion }]
   */
  async submitReview(screenId, reviewerId, { decisions = {}, added = [] }) {
    const x = this.s.screens.find((s) => s.id === screenId);
    if (!x) throw new HttpError(404, 'not_found', 'Screen not found');
    if (x.status !== 'queued') throw new HttpError(409, 'not_reviewable', `Screen is ${x.status}.`);
    const r = this.reviewer(reviewerId);
    if (!r.languages.includes(x.locale)) throw new HttpError(403, 'wrong_language', `${r.name} doesn't review ${LOCALES[x.locale].name}.`);
    const elementIds = new Set(x.elements.map((e) => e.id));
    const issues = [];
    x.autoFindings.forEach((f, i) => {
      if (decisions[i] !== 'dismiss') issues.push({ ...f, confirmedBy: r.id });
    });
    for (const add of added) {
      if (!ISSUE_TYPES[add.type]) throw new HttpError(400, 'bad_issue_type', `Unknown issue type ${add.type}`);
      if (!elementIds.has(add.elementId)) throw new HttpError(400, 'bad_element', `No element ${add.elementId} on this screen`);
      issues.push({ elementId: add.elementId, type: add.type, severity: ISSUE_TYPES[add.type].severity, message: String(add.note ?? ISSUE_TYPES[add.type].label).slice(0, 500), suggestion: add.suggestion ? String(add.suggestion).slice(0, 500) : null, source: 'reviewer', confirmedBy: r.id });
    }
    const dismissed = x.autoFindings.filter((_, i) => decisions[i] === 'dismiss').length;
    x.review = {
      reviewer: r.id,
      reviewerName: r.name,
      at: now(),
      issues,
      dismissedAutoFindings: dismissed,
      verdict: issues.some((i) => i.severity === 'blocker' || i.severity === 'major') ? 'fail' : 'pass',
    };
    x.status = 'checked';
    const a = this.account(x.accountId);
    // Rule: a screen is billed only when a native speaker has submitted its report.
    const e = await this.meter(a, 'screens', 1, { screenId: x.id });
    x.usageId = e.id;
    this.credit(r.id, WORKER_PAY_CENTS.screen_check, 'screen_check', x.id);
    this.audit(`reviewer:${r.id}`, 'screen.reviewed', { id: x.id, verdict: x.review.verdict, issues: issues.length });
    this.notify('screen', this.screenSummary(x));
    return this.screenView(x);
  }

  // ---------------- name pronunciation ----------------
  findEntry(key, lang) {
    const all = this.s.library.filter((e) => e.key === key);
    return (lang && all.find((e) => e.lang === lang)) ?? all[0] ?? null;
  }

  entryView(e) {
    return {
      id: e.id,
      name: e.display,
      native: e.native,
      lang: e.lang,
      respelling: e.respelling,
      status: e.status,
      audioUrl: e.status === 'live' ? `/audio/${e.id}` : null,
      recordedBy: e.recordedBy,
      verifiedBy: e.verifiedBy,
    };
  }

  async requestNames(a, { names, lang }) {
    this.requireActive(a);
    const list = (Array.isArray(names) ? names : String(names ?? '').split(/[\n,;]+/)).map((n) => String(n).trim()).filter(Boolean);
    if (!list.length || list.length > 500) throw new HttpError(400, 'bad_names', 'Send 1 to 500 names.');
    if (lang && !LOCALES[lang]) throw new HttpError(400, 'bad_locale', `lang must be one of ${Object.keys(LOCALES).join(', ')}`);
    const results = [];
    for (const full of list) {
      const parts = [];
      for (const key of nameParts(full)) {
        let entry = this.findEntry(key, lang);
        const kind = entry ? 'library' : 'custom';
        if (!entry) {
          entry = { id: newId('nm'), key, display: cap(key), native: null, lang: lang ?? null, respelling: null, audioFile: null, recordedBy: null, verifiedBy: null, status: 'needs_recording', custom: true, createdAt: now() };
          this.s.library.push(entry);
        }
        const req = { id: newId('nr'), accountId: a.id, fullName: full, key, entryId: entry.id, kind, status: 'queued', charge: 0, usageId: null, createdAt: now() };
        this.s.nameRequests.push(req);
        if (entry.status === 'live') await this.deliver(req, entry);
        parts.push(this.requestView(req));
      }
      results.push({ name: full, parts });
    }
    this.store.save();
    this.notify('names', { accountId: a.id, count: list.length });
    return { results, ...this.namesTotals(a) };
  }

  requestView(r) {
    const e = this.s.library.find((x) => x.id === r.entryId);
    return { id: r.id, part: r.key, kind: r.kind, status: r.status, charge: r.charge ? fmtCents(r.charge) : '$0.00', chargeCents: r.charge, entry: this.entryView(e), disputed: r.status === 'disputed' };
  }

  async deliver(req, entry) {
    const a = this.account(req.accountId);
    // Rule: a name this customer already licensed this period is delivered free.
    const already = this.s.nameRequests.some((r) => r !== req && r.accountId === a.id && r.key === req.key && r.status === 'delivered' && r.charge > 0 && new Date(r.createdAt) >= new Date(a.periodStart));
    req.status = 'delivered';
    req.deliveredAt = now();
    if (already) {
      req.charge = 0;
      req.note = 'already licensed this month';
    } else {
      const meter = req.kind === 'custom' ? 'customNames' : 'names';
      req.charge = req.kind === 'custom' ? NAME_CUSTOM_CENTS : NAME_LIBRARY_CENTS;
      const e = await this.meter(a, meter, 1, { nameRequestId: req.id, name: req.key });
      req.usageId = e.id;
      req.meter = meter;
    }
  }

  namesTotals(a) {
    const u = this.periodUsage(a);
    return { names_this_period: u.names, custom_this_period: u.customNames, owed_since_last_charge: fmtCents(a.namesSinceChargeCents), charged_at: fmtCents(a.namesThresholdCents) };
  }

  // Rule: a customer flags a wrong pronunciation → the charge is reversed automatically and the
  // recording goes back to the studio. No argument, no ticket.
  async dispute(a, requestId, reason) {
    const req = this.s.nameRequests.find((r) => r.id === requestId && r.accountId === a.id);
    if (!req) throw new HttpError(404, 'not_found', 'Request not found');
    if (req.status !== 'delivered') throw new HttpError(409, 'not_delivered', 'Only delivered names can be disputed.');
    req.status = 'disputed';
    req.disputeReason = String(reason ?? 'wrong pronunciation').slice(0, 300);
    if (req.charge > 0) {
      await this.meter(a, req.meter, -1, { nameRequestId: req.id, usageId: req.usageId, reason: 'dispute' });
      req.refunded = req.charge;
    }
    const entry = this.s.library.find((e) => e.id === req.entryId);
    entry.status = 'needs_rerecord';
    entry.disputes = (entry.disputes ?? 0) + 1;
    this.audit(`account:${a.id}`, 'name.disputed', { request: req.id, name: req.key, refunded: req.refunded ?? 0 });
    this.notify('dispute', { name: entry.display, refunded: req.refunded ?? 0 });
    return this.requestView(req);
  }

  // ---------------- voice studio ----------------
  studioQueue() {
    const waiting = (id) => this.s.nameRequests.filter((r) => r.entryId === id && r.status === 'queued').length;
    return this.s.library
      .filter((e) => e.status !== 'live')
      .map((e) => ({ ...this.entryView(e), waitingRequests: waiting(e.id), custom: Boolean(e.custom), disputes: e.disputes ?? 0 }))
      .sort((x, y) => y.waitingRequests - x.waitingRequests);
  }

  record(entryId, reviewerId, { audioBase64, mime = 'audio/webm', native, respelling, lang }) {
    const e = this.s.library.find((x) => x.id === entryId);
    if (!e) throw new HttpError(404, 'not_found', 'Name not found');
    const r = this.reviewer(reviewerId);
    const l = lang ?? e.lang;
    if (!l || !LOCALES[l]) throw new HttpError(400, 'need_lang', 'Say which language this pronunciation is in.');
    if (!r.languages.includes(l)) throw new HttpError(403, 'not_native', `${r.name} isn't a native ${LOCALES[l].name} speaker on this team.`);
    const buf = Buffer.from(String(audioBase64 ?? ''), 'base64');
    if (buf.length < 200 || buf.length > 3_000_000) throw new HttpError(400, 'bad_audio', 'Recording is empty or too large.');
    const ext = mime.includes('ogg') ? 'ogg' : mime.includes('wav') ? 'wav' : mime.includes('mp4') || mime.includes('m4a') ? 'm4a' : mime.includes('mpeg') ? 'mp3' : 'webm';
    fs.mkdirSync(this.audioDir, { recursive: true });
    const file = `${e.id}-${Date.now()}.${ext}`;
    fs.writeFileSync(path.join(this.audioDir, file), buf);
    Object.assign(e, { audioFile: file, audioMime: mime, recordedBy: r.id, recordedByName: r.name, verifiedBy: null, status: 'awaiting_verification', lang: l });
    if (native) e.native = String(native).slice(0, 80);
    if (respelling) e.respelling = String(respelling).slice(0, 80);
    this.audit(`reviewer:${r.id}`, 'name.recorded', { id: e.id, name: e.display });
    this.notify('studio', this.entryView(e));
    return this.entryView(e);
  }

  // Rule: a second native speaker must approve a recording before anyone can buy it.
  async verify(entryId, reviewerId, approve = true) {
    const e = this.s.library.find((x) => x.id === entryId);
    if (!e) throw new HttpError(404, 'not_found', 'Name not found');
    if (e.status !== 'awaiting_verification') throw new HttpError(409, 'not_awaiting', `Name is ${e.status}.`);
    const r = this.reviewer(reviewerId);
    if (r.id === e.recordedBy) throw new HttpError(403, 'same_person', 'The person who recorded it cannot verify it.');
    if (!r.languages.includes(e.lang)) throw new HttpError(403, 'not_native', `${r.name} can't verify ${LOCALES[e.lang].name}.`);
    if (!approve) {
      e.status = 'needs_recording';
      // Catching a bad recording is real work: the checker is paid either way, the recorder only on a pass.
      this.credit(r.id, WORKER_PAY_CENTS.verify_name, 'verify_name', e.id);
      this.audit(`reviewer:${r.id}`, 'name.rejected', { id: e.id });
      return this.entryView(e);
    }
    e.verifiedBy = r.id;
    e.verifiedByName = r.name;
    e.status = 'live';
    // Both people are paid only once the recording passes the second check.
    this.credit(e.recordedBy, WORKER_PAY_CENTS.record_name, 'record_name', e.id);
    this.credit(r.id, WORKER_PAY_CENTS.verify_name, 'verify_name', e.id);
    const waiting = this.s.nameRequests.filter((q) => q.entryId === e.id && q.status === 'queued');
    for (const q of waiting) await this.deliver(q, e);
    this.store.save();
    this.audit(`reviewer:${r.id}`, 'name.verified', { id: e.id, delivered: waiting.length });
    this.notify('studio', { ...this.entryView(e), delivered: waiting.length });
    return { ...this.entryView(e), deliveredTo: waiting.length };
  }

  audioPath(entryId) {
    const e = this.s.library.find((x) => x.id === entryId && x.status === 'live');
    if (!e?.audioFile) return null;
    return { file: path.join(this.audioDir, e.audioFile), mime: e.audioMime };
  }

  // ---------------- workers: no sign-up, just a name and languages ----------------
  joinWorker({ name, languages, skills }) {
    const langs = (languages ?? []).filter((l) => LOCALES[l]);
    if (!name) throw new HttpError(400, 'bad_worker', 'Give a display name.');
    // Languages are optional now: everyday voice, video and text tasks are open to anyone.
    const w = { id: newId('rev'), name: String(name).slice(0, 40), languages: langs, skills: (skills ?? []).filter((k) => SKILLS[k]), joinedAt: now() };
    this.s.reviewers.push(w);
    this.audit(`worker:${w.id}`, 'worker.joined', { languages: langs });
    return w;
  }

  updateWorker(workerId, { languages, skills }) {
    const w = this.reviewer(workerId);
    if (languages) w.languages = languages.filter((l) => LOCALES[l]);
    if (skills) w.skills = skills.filter((k) => SKILLS[k]);
    this.store.save();
    return w;
  }

  credit(workerId, cents, kind, ref) {
    if (!workerId || !cents) return;
    this.s.earnings.push({ id: newId('earn'), ts: now(), workerId, cents, kind, ref });
    this.store.save();
    this.notify('earning', { workerId, cents, kind });
  }

  workerSummary(workerId) {
    const w = this.reviewer(workerId);
    const mine = this.s.earnings.filter((e) => e.workerId === w.id);
    const today = new Date().toISOString().slice(0, 10);
    return {
      worker: w,
      earnedCents: mine.reduce((a, e) => a + e.cents, 0),
      earnedTodayCents: mine.filter((e) => e.ts.startsWith(today)).reduce((a, e) => a + e.cents, 0),
      tasksDone: mine.length,
      recent: mine.slice(-10).reverse(),
      payout: 'Paid by your QA vendor at month end. Every task is listed here.',
    };
  }

  // One feed for the phone: every kind of task this person can do in their languages.
  workerFeed(workerId) {
    const w = this.reviewer(workerId);
    const speaks = (l) => w.languages.includes(l);
    const cards = [];
    for (const x of this.s.screens) {
      if (x.status === 'queued' && speaks(x.locale)) cards.push({ kind: 'screen_check', id: x.id, locale: x.locale, title: `Check "${x.name}" (${x.app})`, detail: `${x.elements.length} labels · ${x.autoFindings.length} flagged`, payCents: WORKER_PAY_CENTS.screen_check });
    }
    for (const e of this.s.library) {
      const waiting = this.s.nameRequests.filter((q) => q.entryId === e.id && q.status === 'queued').length;
      if ((e.status === 'needs_recording' || e.status === 'needs_rerecord') && (!e.lang || speaks(e.lang))) {
        cards.push({ kind: 'record_name', id: e.id, locale: e.lang, title: `Say the name "${e.display}"`, detail: waiting ? `${waiting} customer${waiting > 1 ? 's' : ''} waiting` : 'library', payCents: WORKER_PAY_CENTS.record_name, urgent: waiting > 0 });
      }
      if (e.status === 'awaiting_verification' && speaks(e.lang) && e.recordedBy !== w.id) {
        cards.push({ kind: 'verify_name', id: e.id, locale: e.lang, title: `Is "${e.display}" said right?`, detail: `recorded by ${e.recordedByName}`, payCents: WORKER_PAY_CENTS.verify_name, urgent: waiting > 0 });
      }
    }
    for (const t of this.s.tasks) {
      if (t.status === 'open' && this.canDo(w, t)) cards.push({ kind: 'task', taskType: t.type, id: t.id, locale: t.locale === 'any' ? null : t.locale, skill: t.skill ?? null, skillLabel: t.skill ? SKILLS[t.skill] : null, title: TASK_TYPES[t.type].label, detail: t.prompt.slice(0, 80), payCents: TASK_TYPES[t.type].workerCents });
    }
    return cards.sort((a, b) => (b.urgent ? 1 : 0) - (a.urgent ? 1 : 0) || b.payCents - a.payCents);
  }

  canDo(w, t) {
    const lang = t.locale === 'any' || w.languages.includes(t.locale);
    const skill = !t.skill || (w.skills ?? []).includes(t.skill);
    return lang && skill;
  }

  entryForWorker(entryId) {
    const e = this.s.library.find((x) => x.id === entryId);
    if (!e) throw new HttpError(404, 'not_found', 'Name not found');
    return { ...this.entryView(e), pendingAudioUrl: e.status === 'awaiting_verification' ? `/audio/pending/${e.id}` : null };
  }

  pendingAudioPath(entryId) {
    const e = this.s.library.find((x) => x.id === entryId && x.status === 'awaiting_verification');
    return e?.audioFile ? { file: path.join(this.audioDir, e.audioFile), mime: e.audioMime } : null;
  }

  // ---------------- outside platforms ("Elsewhere") ----------------
  importListings(list) {
    if (!Array.isArray(list) || !list.length) throw new HttpError(400, 'bad_listings', 'Send an array of listings.');
    let added = 0, updated = 0;
    for (const raw of list) {
      let x;
      try { x = normalizeListing(raw); } catch (e) { throw new HttpError(400, 'bad_listing', e.message); }
      const key = `${x.platform}|${x.url ?? x.title}`;
      const prev = this.s.opportunities.find((o) => o.key === key);
      if (prev) { Object.assign(prev, x, { updatedAt: now() }); updated++; }
      else { this.s.opportunities.push({ id: newId('opp'), key, ...x, addedAt: now() }); added++; }
    }
    this.store.save();
    this.notify('sources', { added, updated });
    return { added, updated, total: this.s.opportunities.length };
  }

  // Phone-friendly first, then ones matching the worker's languages.
  elsewhereFor(workerId) {
    const w = this.reviewer(workerId);
    const rank = { yes: 0, partly: 1, unknown: 2, no: 3 };
    return this.s.opportunities
      .map((o) => ({ ...o, matchesLanguage: o.languages?.some((l) => w.languages.includes(l)) ?? false }))
      .sort((a, b) => rank[a.mobile] - rank[b.mobile] || Number(b.matchesLanguage) - Number(a.matchesLanguage));
  }

  // ---------------- open task API ----------------
  postTasks(a, { type, locale, skill, items, callback_url }) {
    this.requireActive(a);
    const tt = TASK_TYPES[type];
    if (!tt) throw new HttpError(400, 'bad_type', `type must be one of ${Object.keys(TASK_TYPES).join(', ')}`);
    if (locale !== 'any' && !LOCALES[locale]) throw new HttpError(400, 'bad_locale', `locale must be 'any' or one of ${Object.keys(LOCALES).join(', ')}`);
    if (skill != null && !SKILLS[skill]) throw new HttpError(400, 'bad_skill', `skill must be one of ${Object.keys(SKILLS).join(', ')}`);
    if (type === 'expert_review' && !skill) throw new HttpError(400, 'need_skill', 'expert_review needs a skill, e.g. "medicine" or "law", so it reaches the right professionals.');
    if (!Array.isArray(items) || !items.length || items.length > 500) throw new HttpError(400, 'bad_items', 'items must be an array of 1 to 500 tasks.');
    if (callback_url && !/^https?:\/\//.test(callback_url)) throw new HttpError(400, 'bad_callback', 'callback_url must be http(s).');
    const est = monthEstimate(this.periodUsage(a));
    const openCents = this.s.tasks.filter((t) => t.accountId === a.id && t.status === 'open').reduce((x, t) => x + t.priceCents, 0);
    if (est.totalCents + openCents + items.length * tt.cents > a.monthlyCapCents) {
      throw new HttpError(402, 'over_monthly_cap', `These ${items.length} tasks would take the month past your ${fmtCents(a.monthlyCapCents)} cap.`);
    }
    const created = items.map((it) => {
      const prompt = String(it.prompt ?? it.text ?? '').slice(0, 2000);
      if (!prompt && !it.audio_url) throw new HttpError(400, 'bad_item', 'Each item needs a prompt (or audio_url for transcription).');
      const url = (u, f) => {
        if (u == null) return null;
        if (!/^(https?:\/\/|\/samples\/)/.test(String(u))) throw new HttpError(400, 'bad_item', `${f} must be an http(s) URL.`);
        return String(u);
      };
      let options = null;
      if (type === 'compare_responses') {
        if (!it.response_a || !it.response_b) throw new HttpError(400, 'bad_item', 'compare_responses needs response_a and response_b.');
        options = ['A', 'B', 'Both equally good', 'Both bad'];
      } else if (tt.response === 'choice') {
        options = Array.isArray(it.options) ? it.options.map((o) => String(o).slice(0, 80)).filter(Boolean) : [];
        if (options.length < 2 || options.length > 8) throw new HttpError(400, 'bad_item', `${type} needs 2 to 8 options.`);
      }
      if (type === 'label_image' && !it.image_url) throw new HttpError(400, 'bad_item', 'label_image needs an image_url.');
      if (type === 'expert_review' && !it.source_text) throw new HttpError(400, 'bad_item', 'expert_review needs source_text: the AI output to review.');
      const t = {
        id: newId('tsk'), accountId: a.id, type, locale, prompt,
        sourceText: it.source_text ?? null, audioUrl: url(it.audio_url, 'audio_url'), imageUrl: url(it.image_url, 'image_url'),
        options, responseA: it.response_a ? String(it.response_a).slice(0, 4000) : null, responseB: it.response_b ? String(it.response_b).slice(0, 4000) : null,
        skill: skill ?? null, externalId: it.external_id ?? null, callbackUrl: callback_url ?? null, priceCents: tt.cents, status: 'open', result: null, createdAt: now(),
      };
      this.s.tasks.push(t);
      return t;
    });
    this.store.save();
    this.notify('tasks', { accountId: a.id, count: created.length, type });
    return { created: created.map((t) => ({ id: t.id, external_id: t.externalId, status: t.status, price: fmtCents(t.priceCents) })) };
  }

  taskView(t) {
    const { accountId, ...rest } = t;
    return { ...rest, price: fmtCents(t.priceCents), localeName: localeName(t.locale), skillLabel: t.skill ? SKILLS[t.skill] : null, verdicts: t.type === 'expert_review' ? REVIEW_VERDICTS : undefined };
  }

  async completeTask(taskId, workerId, { text, rating, choice, verdict, audioBase64, mime = 'audio/webm', photoBase64, photoMime = 'image/jpeg', videoBase64, videoMime = 'video/webm' }) {
    const t = this.s.tasks.find((x) => x.id === taskId);
    if (!t) throw new HttpError(404, 'not_found', 'Task not found');
    if (t.status !== 'open') throw new HttpError(409, 'taken', 'Someone already finished this task.');
    const w = this.reviewer(workerId);
    if (!this.canDo(w, t)) throw new HttpError(403, 'not_for_you', t.skill && !(w.skills ?? []).includes(t.skill) ? `This task is for: ${SKILLS[t.skill]}.` : 'Not one of your languages.');
    const tt = TASK_TYPES[t.type];
    let result;
    if (tt.response === 'text') {
      if (!text || !String(text).trim()) throw new HttpError(400, 'empty', 'Type an answer.');
      result = { text: String(text).trim().slice(0, 4000) };
    } else if (tt.response === 'rating') {
      const r = Number(rating);
      if (!(r >= 1 && r <= 5)) throw new HttpError(400, 'bad_rating', 'Rating must be 1 to 5.');
      result = { rating: r, note: text ? String(text).slice(0, 500) : null };
    } else if (tt.response === 'choice') {
      if (!t.options.includes(choice)) throw new HttpError(400, 'bad_choice', 'Pick one of the options.');
      result = { choice, note: text ? String(text).slice(0, 500) : null };
    } else if (tt.response === 'review') {
      if (!REVIEW_VERDICTS[verdict]) throw new HttpError(400, 'bad_verdict', `verdict must be one of ${Object.keys(REVIEW_VERDICTS).join(', ')}`);
      const note = String(text ?? '').trim();
      if (note.length < 10) throw new HttpError(400, 'need_reason', 'Say what is right or wrong, in a sentence or two.');
      const r = rating == null ? null : Number(rating);
      if (r != null && !(r >= 1 && r <= 5)) throw new HttpError(400, 'bad_rating', 'Rating must be 1 to 5.');
      result = { verdict, rating: r, note: note.slice(0, 2000), skill: t.skill };
    } else if (tt.response === 'video') {
      const buf = Buffer.from(String(videoBase64 ?? ''), 'base64');
      if (buf.length < 200 || buf.length > 25_000_000) throw new HttpError(400, 'bad_video', 'Video is empty or over 25 MB: keep it under about 20 seconds.');
      const ext = videoMime.includes('mp4') ? 'mp4' : videoMime.includes('quicktime') ? 'mov' : 'webm';
      fs.mkdirSync(this.audioDir, { recursive: true });
      t.mediaFile = `${t.id}.${ext}`;
      t.mediaMime = videoMime;
      fs.writeFileSync(path.join(this.audioDir, t.mediaFile), buf);
      result = { video_url: `/media/task/${t.id}`, note: text ? String(text).slice(0, 500) : null };
    } else if (tt.response === 'photo') {
      const buf = Buffer.from(String(photoBase64 ?? ''), 'base64');
      if (buf.length < 200 || buf.length > 5_000_000) throw new HttpError(400, 'bad_photo', 'Photo is empty or too large.');
      const ext = photoMime.includes('png') ? 'png' : photoMime.includes('webp') ? 'webp' : 'jpg';
      fs.mkdirSync(this.audioDir, { recursive: true });
      t.mediaFile = `${t.id}.${ext}`;
      t.mediaMime = photoMime;
      fs.writeFileSync(path.join(this.audioDir, t.mediaFile), buf);
      result = { photo_url: `/media/task/${t.id}`, note: text ? String(text).slice(0, 500) : null };
    } else {
      const buf = Buffer.from(String(audioBase64 ?? ''), 'base64');
      if (buf.length < 200 || buf.length > 3_000_000) throw new HttpError(400, 'bad_audio', 'Recording is empty or too large.');
      fs.mkdirSync(this.audioDir, { recursive: true });
      const file = `${t.id}.${mime.includes('ogg') ? 'ogg' : mime.includes('mp4') ? 'm4a' : 'webm'}`;
      fs.writeFileSync(path.join(this.audioDir, file), buf);
      t.mediaFile = file;
      t.mediaMime = mime;
      result = { audio_url: `/audio/task/${t.id}` };
    }
    t.status = 'done';
    t.result = result;
    t.doneBy = w.id;
    t.doneAt = now();
    const a = this.account(t.accountId);
    // Rule: billed only when done; the meter carries the task's rate-card price in cents.
    const e = await this.meter(a, 'tasks', t.priceCents, { taskId: t.id, type: t.type });
    t.usageId = e.id;
    this.credit(w.id, tt.workerCents, t.type, t.id);
    if (t.callbackUrl) {
      fetch(t.callbackUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ event: 'task.completed', task: this.taskView(t) }) }).catch(() => {});
    }
    this.notify('task', { id: t.id, type: t.type, price: t.priceCents });
    return this.taskView(t);
  }

  taskMediaPath(taskId) {
    const t = this.s.tasks.find((x) => x.id === taskId && x.mediaFile);
    return t ? { file: path.join(this.audioDir, t.mediaFile), mime: t.mediaMime } : null;
  }

  // ---------------- billing views & webhooks ----------------
  async billingView(a) {
    const u = this.periodUsage(a);
    const est = monthEstimate(u);
    let preview = null;
    if (a.stripeCustomerId) {
      preview = await this.billing.preview({ customerId: a.stripeCustomerId, subscriptionIds: [a.screensSubscriptionId, a.namesSubscriptionId] }).catch((e) => ({ error: e.message }));
    }
    return {
      account: this.publicAccount(a),
      period: { start: a.periodStart, usage: u, estimate: est },
      capCents: a.monthlyCapCents,
      namesSinceChargeCents: a.namesSinceChargeCents,
      namesThresholdCents: a.namesThresholdCents,
      invoices: this.s.invoices.filter((i) => i.accountId === a.id).slice().reverse(),
      preview,
      ledger: this.verifyLedger(),
    };
  }

  async closeMonth(a) {
    if (!this.billing.closeMonth) throw new HttpError(400, 'stripe_mode', 'With real Stripe the period closes on its own (use a test clock in the sandbox).');
    const invoices = await this.billing.closeMonth(a.stripeCustomerId);
    a.periodStart = now();
    a.namesSinceChargeCents = 0;
    this.store.save();
    return invoices;
  }

  async handleEvent(event) {
    if (this.s.processedEvents.includes(event.id)) return { duplicate: true };
    this.s.processedEvents.push(event.id);
    if (this.s.processedEvents.length > 5000) this.s.processedEvents.splice(0, 1000);
    this.s.stripeEvents ??= [];
    if (!this.s.stripeEvents.some((e) => e.id === event.id)) this.s.stripeEvents.push({ id: event.id, type: event.type, ts: now() });
    if (this.s.stripeEvents.length > 200) this.s.stripeEvents.shift();
    this.notify('stripe_event', { id: event.id, type: event.type });
    if (event.type === 'account.updated' && this.payouts) {
      this.payouts.onAccountUpdated(event.data.object);
      this.store.save();
      return { ok: true };
    }
    const o = event.data.object;
    if (event.type === 'checkout.session.completed' && o.mode === 'subscription' && o.client_reference_id) {
      const a = this.s.accounts.find((x) => x.id === o.client_reference_id);
      if (a) {
        const r = await this.billing.activate({ session: o, namesThresholdCents: a.namesThresholdCents });
        Object.assign(a, { stripeCustomerId: r.customerId, screensSubscriptionId: r.screensSubscriptionId, namesSubscriptionId: r.namesSubscriptionId, status: 'active' });
        this.audit('stripe', 'account.activated', { id: a.id });
        this.notify('account', this.publicAccount(a));
        // Stripe sends the signup invoice's invoice.paid before checkout.session.completed: replay it now.
        const early = (this.s.unmatchedInvoiceEvents ?? []).filter((e) => e.data.object.customer === r.customerId);
        this.s.unmatchedInvoiceEvents = (this.s.unmatchedInvoiceEvents ?? []).filter((e) => !early.includes(e));
        for (const e of early) {
          this.s.processedEvents = this.s.processedEvents.filter((id) => id !== e.id);
          await this.handleEvent(e);
        }
      }
    } else if (event.type === 'invoice.paid' || event.type === 'invoice.payment_failed') {
      const a = this.s.accounts.find((x) => x.stripeCustomerId === o.customer);
      if (!a) {
        this.s.unmatchedInvoiceEvents ??= [];
        this.s.unmatchedInvoiceEvents.push(event);
        if (this.s.unmatchedInvoiceEvents.length > 200) this.s.unmatchedInvoiceEvents.shift();
      } else {
        const paid = event.type === 'invoice.paid';
        // Newer API versions moved invoice.subscription to invoice.parent.subscription_details.
        const subId = o.subscription ?? o.parent?.subscription_details?.subscription ?? null;
        const kind = subId === a.namesSubscriptionId ? 'names' : 'screens';
        this.s.invoices.push({ id: newId('vinv'), accountId: a.id, stripeInvoiceId: o.id, kind, reason: o.billing_reason, amountCents: paid ? o.amount_paid : o.amount_due, status: paid ? 'paid' : 'failed', lines: (o.lines?.data ?? o.lines ?? []).map((l) => ({ description: l.description, amountCents: l.amountCents ?? l.amount })), ts: now() });
        if (paid && kind === 'names') a.namesSinceChargeCents = 0;
        // A month-end invoice on the screens plan closes the period (with real Stripe there's no closeMonth call).
        if (paid && kind === 'screens' && o.billing_reason === 'subscription_cycle' && this.billing.mode === 'stripe') a.periodStart = now();
        if (!paid) a.status = 'past_due'; // Rule: if we can't collect, new work pauses.
        else if (a.status === 'past_due') a.status = 'active';
        this.audit('stripe', `invoice.${paid ? 'paid' : 'failed'}`, { account: a.id, amount: o.amount_due, kind });
        this.notify('invoice', { account: a.name, kind, amountCents: o.amount_due, paid, reason: o.billing_reason });
      }
    }
    this.store.save();
    return { ok: true };
  }
}

const now = () => new Date().toISOString();
const cap = (s) => s.replace(/\b\p{L}/gu, (c) => c.toUpperCase());
