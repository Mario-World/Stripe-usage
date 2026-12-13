// Vaani price card. Amounts in cents (decimals allowed for sub-cent unit prices).

// Localisation checks: VOLUME tiers. The tier reached by the month's total sets the price of
// every screen that month (Stripe tiers_mode: 'volume'), so a bigger launch is cheaper per screen.
export const SCREEN_TIERS = [
  { upTo: 1000, unitCents: 8 },
  { upTo: 5000, unitCents: 6 },
  { upTo: null, unitCents: 4 },
];

// Name pronunciation: per name delivered.
export const NAME_LIBRARY_CENTS = 5; // already in the native-speaker library
export const NAME_CUSTOM_CENTS = 40; // recorded on request by a native speaker

// Flat monthly workspace fee: what the signup Payment Link sells (Payment Links can't sell metered
// prices), and the subscription the metered screens price is then added to.
export const WORKSPACE_CENTS = 500;

export const DEFAULT_NAMES_THRESHOLD_CENTS = 2000; // charge the card once $20 of names add up

export const METERS = {
  screens: { eventName: 'vaani_screens_checked', label: 'Translated screens checked' },
  names: { eventName: 'vaani_names_delivered', label: 'Name pronunciations (library)' },
  customNames: { eventName: 'vaani_custom_names', label: 'Name pronunciations (custom recording)' },
  tasks: { eventName: 'vaani_task_cents', label: 'Language tasks (value in cents)' },
};

export function screenTierFor(count) {
  const i = SCREEN_TIERS.findIndex((t) => t.upTo === null || count <= t.upTo);
  return { index: i, ...SCREEN_TIERS[i] };
}

// Volume pricing: all units at the tier the total falls in.
export function screensAmountCents(count) {
  if (count <= 0) return 0;
  return count * screenTierFor(count).unitCents;
}

export function namesAmountCents(library, custom) {
  return library * NAME_LIBRARY_CENTS + custom * NAME_CUSTOM_CENTS;
}

export function monthEstimate({ screens = 0, names = 0, customNames = 0, tasks = 0 }) {
  const tier = screenTierFor(Math.max(screens, 1));
  const nextTier = SCREEN_TIERS[tier.index + 1];
  return {
    screens: {
      count: screens,
      unitCents: tier.unitCents,
      amountCents: screensAmountCents(screens),
      tierIndex: tier.index,
      toNextTier: nextTier && tier.upTo != null ? tier.upTo + 1 - screens : null,
      nextUnitCents: nextTier?.unitCents ?? null,
    },
    names: { count: names, amountCents: names * NAME_LIBRARY_CENTS },
    customNames: { count: customNames, amountCents: customNames * NAME_CUSTOM_CENTS },
    tasks: { amountCents: tasks },
    totalCents: screensAmountCents(screens) + namesAmountCents(names, customNames) + tasks,
  };
}

export const fmtCents = (c) => `$${(c / 100).toFixed(2)}`;

// Open task API: any buyer can post these, any native speaker can do them on a phone.
// Billed per completed task through one money-valued meter (value = cents), so new task types
// can be added without new Stripe prices, the way a Metronome rate card works.
export const TASK_TYPES = {
  translate: { label: 'Translate a short text', cents: 3, response: 'text', workerCents: 2 },
  rate_translation: { label: 'Rate a translation (1–5)', cents: 2, response: 'rating', workerCents: 1 },
  transcribe: { label: 'Transcribe a short audio clip', cents: 6, response: 'text', workerCents: 4 },
  record_phrase: { label: 'Record a phrase (voice training data)', cents: 4, response: 'audio', workerCents: 3 },
  // AI training micro-tasks: the work annotation platforms buy, sized to a phone and a few seconds.
  label_image: { label: 'Pick the right label for a picture', cents: 2, response: 'choice', workerCents: 1 },
  classify_text: { label: 'Sort a message (intent, sentiment, topic)', cents: 2, response: 'choice', workerCents: 1 },
  compare_responses: { label: 'Which AI answer is better?', cents: 6, response: 'choice', workerCents: 4 },
  write_prompt: { label: 'Write how you would ask an assistant', cents: 5, response: 'text', workerCents: 3 },
  everyday_photo: { label: 'Take a photo of an everyday thing', cents: 8, response: 'photo', workerCents: 5 },
  // Anyone, any language: voice and video from a phone.
  voice_answer: { label: 'Answer out loud (voice note)', cents: 6, response: 'audio', workerCents: 4 },
  video_clip: { label: 'Film a short everyday clip', cents: 25, response: 'video', workerCents: 15 },
  // Profession-gated: only people who listed the skill see these. Priced for expert time.
  expert_review: { label: 'Review AI work in your profession', cents: 60, response: 'review', workerCents: 40 },
};

// Professions a worker can list on their phone. Self-declared; buyers can gate tasks on them.
export const SKILLS = {
  medicine: 'Doctor, nurse or pharmacist',
  law: 'Lawyer or legal work',
  finance: 'Accounting or finance',
  teaching: 'Teacher or tutor',
  software: 'Software developer',
  design: 'Designer',
  agriculture: 'Farming or agri work',
  retail: 'Shop or retail work',
};

export const REVIEW_VERDICTS = { correct: 'Correct', minor_issues: 'Mostly right, small issues', wrong: 'Wrong', unsafe: 'Unsafe or harmful' };

// What a worker earns for the built-in products (paid by the vendor, shown in their ledger).
export const WORKER_PAY_CENTS = { screen_check: 5, record_name: 20, verify_name: 3 };
