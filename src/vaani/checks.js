// Automated pre-checks for a translated screen. They run before a native-speaker reviewer sees
// the screen, so the reviewer starts from a list of likely problems instead of a blank page.
// The reviewer confirms or dismisses each finding and adds what a machine can't see
// (meaning, tone, grammar). Only the reviewer's submitted report is billed.

export const LOCALES = {
  hi: { name: 'Hindi', script: 'Devanagari', ranges: [[0x0900, 0x097f]], widthEm: 0.78 },
  ta: { name: 'Tamil', script: 'Tamil', ranges: [[0x0b80, 0x0bff]], widthEm: 0.9 },
  bn: { name: 'Bengali', script: 'Bengali', ranges: [[0x0980, 0x09ff]], widthEm: 0.76 },
};

const OTHER_SCRIPTS = {
  Devanagari: [[0x0900, 0x097f]],
  Bengali: [[0x0980, 0x09ff]],
  Gurmukhi: [[0x0a00, 0x0a7f]],
  Gujarati: [[0x0a80, 0x0aff]],
  Tamil: [[0x0b80, 0x0bff]],
  Telugu: [[0x0c00, 0x0c7f]],
  Kannada: [[0x0c80, 0x0cff]],
  Malayalam: [[0x0d00, 0x0d7f]],
  Arabic: [[0x0600, 0x06ff]],
  Latin: [[0x0041, 0x005a], [0x0061, 0x007a], [0x00c0, 0x024f]],
};

const LATIN_WIDTH_EM = 0.55;

export const ISSUE_TYPES = {
  missing_translation: { label: 'Missing translation', severity: 'blocker' },
  untranslated: { label: 'Left in English', severity: 'major' },
  wrong_script: { label: 'Wrong script', severity: 'blocker' },
  mixed_script: { label: 'Mixed scripts', severity: 'major' },
  broken_glyphs: { label: 'Broken characters', severity: 'blocker' },
  encoding_loss: { label: 'Encoding lost (????)', severity: 'blocker' },
  placeholder_mismatch: { label: 'Placeholder mismatch', severity: 'blocker' },
  truncation: { label: 'Cut-off label', severity: 'major' },
  truncated_text: { label: 'Text already truncated', severity: 'major' },
  // Added by human reviewers only:
  mistranslation: { label: 'Mistranslation', severity: 'major' },
  tone: { label: 'Wrong tone / register', severity: 'minor' },
  grammar: { label: 'Grammar', severity: 'minor' },
  cultural: { label: 'Culturally inappropriate', severity: 'major' },
};

const segmenter = new Intl.Segmenter('en', { granularity: 'grapheme' });
const graphemes = (s) => [...segmenter.segment(s)].map((g) => g.segment);

function scriptOf(cp) {
  for (const [name, ranges] of Object.entries(OTHER_SCRIPTS)) {
    if (ranges.some(([a, b]) => cp >= a && cp <= b)) return name;
  }
  return null;
}

// Count letters per script, ignoring digits, punctuation, spaces and placeholders.
export function scriptCounts(text) {
  const counts = {};
  for (const ch of stripPlaceholders(text)) {
    const s = scriptOf(ch.codePointAt(0));
    if (s) counts[s] = (counts[s] ?? 0) + 1;
  }
  return counts;
}

const PLACEHOLDER_RE = /\{\{\s*\w+\s*\}\}|\{\w+\}|%(?:\d+\$)?[sd@]|\$\{\w+\}/g;
const stripPlaceholders = (s) => s.replace(PLACEHOLDER_RE, ' ');
const placeholders = (s) => (s.match(PLACEHOLDER_RE) ?? []).map((p) => p.replace(/\s/g, '')).sort();

/** Estimated rendered width in px (heuristic: per-grapheme advance by script). */
export function estimateWidthPx(text, fontSizePx, locale) {
  const indicEm = LOCALES[locale]?.widthEm ?? 0.75;
  let em = 0;
  for (const g of graphemes(text)) {
    const cp = g.codePointAt(0);
    if (g === ' ') em += 0.3;
    else if (scriptOf(cp) && scriptOf(cp) !== 'Latin') em += indicEm;
    else em += LATIN_WIDTH_EM;
  }
  return Math.round(em * fontSizePx);
}

/**
 * @param {{locale: string, elements: Array<{id: string, source: string, text: string, widthPx?: number, fontSizePx?: number, maxLines?: number, allowLatin?: boolean}>}} screen
 * @returns {Array<{elementId: string, type: string, severity: string, message: string, detail?: object}>}
 */
export function runChecks(screen) {
  const loc = LOCALES[screen.locale];
  if (!loc) throw new Error(`Unsupported locale "${screen.locale}". Use one of: ${Object.keys(LOCALES).join(', ')}`);
  const findings = [];
  const add = (el, type, message, detail) => findings.push({ elementId: el.id, type, severity: ISSUE_TYPES[type].severity, message, detail, source: 'auto' });

  for (const el of screen.elements ?? []) {
    const text = String(el.text ?? '');
    const source = String(el.source ?? '');
    if (!text.trim()) {
      add(el, 'missing_translation', 'No translated text.');
      continue;
    }
    if (/�|◌/.test(text)) add(el, 'broken_glyphs', 'Contains replacement or dotted-circle characters: a font or encoding failure.');
    if (/\?{3,}/.test(text) && !/\?{3,}/.test(source)) add(el, 'encoding_loss', 'Run of "???" suggests characters were lost when saving the file.');
    const first = graphemes(text.trim())[0] ?? '';
    if (/^\p{M}/u.test(first)) add(el, 'broken_glyphs', 'Starts with a detached vowel sign or mark: the conjunct is broken.');

    const counts = scriptCounts(text);
    const total = Object.values(counts).reduce((a, b) => a + b, 0);
    const expected = counts[loc.script] ?? 0;
    const others = Object.entries(counts).filter(([s]) => s !== loc.script && s !== 'Latin' && counts[s] > 0);
    if (source && text.trim() === source.trim() && !el.allowLatin) {
      add(el, 'untranslated', 'Identical to the English source.');
    } else if (total > 0 && expected === 0 && others.length) {
      add(el, 'wrong_script', `Written in ${others.map(([s]) => s).join('/')}, expected ${loc.script} for ${loc.name}.`, { found: others.map(([s]) => s) });
    } else if (total > 0 && expected === 0 && (counts.Latin ?? 0) > 0 && !el.allowLatin) {
      add(el, 'untranslated', 'Only Latin letters: looks untranslated.');
    } else if (expected > 0 && others.length) {
      add(el, 'mixed_script', `Mixes ${loc.script} with ${others.map(([s]) => s).join('/')}.`, { found: others.map(([s]) => s) });
    }

    const ps = placeholders(source);
    const pt = placeholders(text);
    if (ps.join('|') !== pt.join('|')) {
      add(el, 'placeholder_mismatch', `Placeholders differ: source has ${ps.join(', ') || 'none'}, translation has ${pt.join(', ') || 'none'}.`, { source: ps, text: pt });
    }

    if (/(\.\.\.|…)\s*$/.test(text) && !/(\.\.\.|…)\s*$/.test(source)) add(el, 'truncated_text', 'Ends in an ellipsis the source does not have.');
    if (el.widthPx) {
      const lines = el.maxLines ?? 1;
      const est = estimateWidthPx(text, el.fontSizePx ?? 14, screen.locale);
      if (est > el.widthPx * lines) {
        const overflowPct = Math.round(((est - el.widthPx * lines) / (el.widthPx * lines)) * 100);
        add(el, 'truncation', `About ${overflowPct}% too long for its ${el.widthPx}px box (${lines} line${lines > 1 ? 's' : ''}): it will be cut off.`, { estimatedPx: est, widthPx: el.widthPx, maxLines: lines, overflowPct });
      }
    }
  }
  return findings;
}
