// Sample translated screens for demos. Each one hides realistic launch bugs.
export const SAMPLE_SCREENS = [
  {
    app: 'ShopNow', name: 'Checkout', locale: 'hi',
    elements: [
      { id: 'title', source: 'Checkout', text: 'चेकआउट', widthPx: 220, fontSizePx: 22 },
      { id: 'pay_btn', source: 'Pay now', text: 'अभी भुगतान करें', widthPx: 84, fontSizePx: 16 },
      { id: 'greeting', source: 'Hi {name}, your order is ready', text: 'नमस्ते, आपका ऑर्डर तैयार है', widthPx: 300, fontSizePx: 14, maxLines: 2 },
      { id: 'items', source: '%d items', text: '%s आइटम', widthPx: 120, fontSizePx: 14 },
      { id: 'coupon', source: 'Apply coupon', text: 'কুপন প্রয়োগ করুন', widthPx: 200, fontSizePx: 14 },
      { id: 'help', source: 'Need help?', text: 'Need help?', widthPx: 160, fontSizePx: 14 },
      { id: 'secure', source: 'Secure payment', text: 'सुरक्षित भुगतान', widthPx: 200, fontSizePx: 12 },
    ],
  },
  {
    app: 'FitTrack', name: 'Onboarding', locale: 'ta',
    elements: [
      { id: 'welcome', source: 'Welcome!', text: 'வரவேற்கிறோம்!', widthPx: 260, fontSizePx: 24 },
      { id: 'goal', source: 'Set your daily goal', text: 'உங்கள் தினசரி இலக்கை அமைக்கவும்', widthPx: 180, fontSizePx: 16 },
      { id: 'steps', source: '{count} steps', text: '{count} அடிகள்', widthPx: 140, fontSizePx: 14 },
      { id: 'cta', source: 'Continue', text: 'ொடரவும்', widthPx: 120, fontSizePx: 16 },
      { id: 'skip', source: 'Skip', text: 'தவிர்', widthPx: 80, fontSizePx: 14 },
    ],
  },
  {
    app: 'Notely', name: 'Settings', locale: 'bn',
    elements: [
      { id: 'title', source: 'Settings', text: 'সেটিংস', widthPx: 200, fontSizePx: 22 },
      { id: 'lang', source: 'Language', text: 'ভাষা', widthPx: 160, fontSizePx: 14 },
      { id: 'notify', source: 'Notifications', text: 'বিজ্ঞপ্তি', widthPx: 160, fontSizePx: 14 },
      { id: 'logout', source: 'Log out', text: 'লগ আউট', widthPx: 120, fontSizePx: 14 },
      { id: 'storage', source: 'Storage used: {pct}%', text: 'ব্যবহৃত স্টোরেজ: {pct}%', widthPx: 220, fontSizePx: 13 },
    ],
  },
];

export const SAMPLE_TASKS = [
  { type: 'translate', locale: 'hi', items: [{ prompt: 'Translate for a delivery app: "Your rider is 5 minutes away"', external_id: 'str_rider_eta' }, { prompt: 'Translate: "Tap to rate your order"', external_id: 'str_rate' }] },
  { type: 'rate_translation', locale: 'ta', items: [{ prompt: 'English: "Free shipping on orders over ₹499"\nTamil: "₹499க்கு மேல் ஆர்டர்களுக்கு இலவச ஷிப்பிங்"\nHow natural is this (1–5)?' }] },
  { type: 'record_phrase', locale: 'bn', items: [{ prompt: 'Read aloud naturally: "আমার অর্ডার কোথায়?" (Where is my order?)' }] },
];
