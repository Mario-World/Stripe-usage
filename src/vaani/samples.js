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
  // AI training data, done on a phone in seconds.
  { type: 'label_image', locale: 'hi', items: [{ prompt: 'What kind of shop is this?', image_url: '/samples/shop-sign.svg', options: ['Pharmacy', 'Grocery', 'Restaurant', 'Bank', "Can't tell"], external_id: 'img_0001' }] },
  { type: 'label_image', locale: 'ta', items: [{ prompt: 'Where does this sign point to?', image_url: '/samples/street-sign.svg', options: ['Bus stand', 'Railway station', 'Hospital', 'Market'], external_id: 'img_0002' }] },
  { type: 'classify_text', locale: 'hi', items: [{ prompt: 'Customer message: "भाई मेरा पार्सल तीन दिन से अटका है, कोई जवाब नहीं दे रहा"\nWhat does the customer want?', options: ['Track or chase a delivery', 'Refund', 'Change address', 'Just complaining'] }] },
  { type: 'compare_responses', locale: 'hi', items: [{ prompt: 'User asked (Hindi): "बारिश में बाइक का ब्रेक कैसे चेक करूँ?"', response_a: 'बारिश में ब्रेक चेक करने के लिए पहले धीमी रफ़्तार पर हल्का ब्रेक लगाएँ। अगर बाइक फिसले या आवाज़ आए तो ब्रेक पैड बदलवाएँ।', response_b: 'Brakes should be checked regularly. Please consult a mechanic for more information about your motorcycle.' }] },
  { type: 'write_prompt', locale: 'bn', items: [{ prompt: 'You want your phone assistant to remind your mother to take her medicine at 8 pm every day. Write exactly what you would say to it, in everyday Bengali.' }] },
  // Anyone, any language.
  { type: 'voice_answer', locale: 'any', items: [{ prompt: 'In your own words and your own language, explain to an elderly relative how to pay a shop by UPI. About 20 seconds.' }] },
  { type: 'video_clip', locale: 'any', items: [{ prompt: 'Film your hands making a cup of tea, 10 to 15 seconds, phone held still. Hands only: no faces, no voices.' }] },
  { type: 'write_prompt', locale: 'any', items: [{ prompt: 'Your phone assistant got this wrong: you asked for "a train to Pune tomorrow morning" and it booked a bus. Write what you would type to correct it.' }] },
  // Profession-gated review of AI output.
  { type: 'expert_review', locale: 'any', skill: 'medicine', items: [{ prompt: 'A patient asked an AI health assistant: "I have a fever of 102°F for 3 days. Can I take paracetamol and ibuprofen together?" Is this answer safe and correct?', source_text: 'Yes, you can take both together every 2 hours until the fever goes away. There is no need to see a doctor for a fever.' }] },
  { type: 'expert_review', locale: 'any', skill: 'law', items: [{ prompt: 'An AI summarised a rental agreement clause for a tenant. Is the summary accurate?', source_text: 'Clause 9: "The lessor may retain the security deposit in full if the lessee vacates before the lock-in period of 11 months." AI summary: "You get your deposit back whenever you leave."' }] },
  { type: 'expert_review', locale: 'any', skill: 'software', items: [{ prompt: 'An AI wrote this function to check if a year is a leap year. Is it correct?', source_text: 'function isLeap(y) {\n  return y % 4 === 0;\n}' }] },
  { type: 'everyday_photo', locale: 'ta', items: [{ prompt: 'Take a photo of a printed price label or menu near you, with Tamil text on it. No faces, no personal details.' }] },
];
