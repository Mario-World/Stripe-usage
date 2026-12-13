// Name pronunciation library. Each entry is one name as a native speaker says it, with a
// plain-English respelling for people reading it off a screen, and audio recorded and then
// checked by a second native speaker before it can be delivered (or billed).
// Respellings are approximate guides; the audio is the product.

export function normalizeName(s) {
  return String(s ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\s'-]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// Split "Priyanka Chaturvedi" into parts; each part is priced and delivered separately so a
// library hit on a common first name isn't blocked by a rare surname.
export function nameParts(full) {
  return normalizeName(full).split(' ').filter(Boolean);
}

export const SEED_LIBRARY = [
  { display: 'Priyanka', native: 'प्रियंका', lang: 'hi', respelling: 'pree-YUNK-aa' },
  { display: 'Saurabh', native: 'सौरभ', lang: 'hi', respelling: 'SOW-rubh' },
  { display: 'Aishwarya', native: 'ऐश्वर्या', lang: 'hi', respelling: 'aish-WUR-yaa' },
  { display: 'Aditya', native: 'आदित्य', lang: 'hi', respelling: 'AA-dit-yuh' },
  { display: 'Shreya', native: 'श्रेया', lang: 'hi', respelling: 'SHRAY-yaa' },
  { display: 'Rahul', native: 'राहुल', lang: 'hi', respelling: 'RAA-hool' },
  { display: 'Arjun', native: 'अर्जुन', lang: 'hi', respelling: 'UR-joon' },
  { display: 'Chaturvedi', native: 'चतुर्वेदी', lang: 'hi', respelling: 'chuh-toor-VAY-dee' },
  { display: 'Lakshmi', native: 'லட்சுமி', lang: 'ta', respelling: 'LUCK-shmee' },
  { display: 'Karthik', native: 'கார்த்திக்', lang: 'ta', respelling: 'KAAR-thik' },
  { display: 'Meenakshi', native: 'மீனாட்சி', lang: 'ta', respelling: 'mee-NAAT-chee' },
  { display: 'Venkatesh', native: 'வெங்கடேஷ்', lang: 'ta', respelling: 'ven-kuh-TAYSH' },
  { display: 'Subramaniam', native: 'சுப்பிரமணியம்', lang: 'ta', respelling: 'soo-bruh-MUN-ee-um' },
  { display: 'Krishnan', native: 'கிருஷ்ணன்', lang: 'ta', respelling: 'KRISH-nun' },
  { display: 'Iyer', native: 'ஐயர்', lang: 'ta', respelling: 'EYE-yer' },
  { display: 'Sourav', native: 'সৌরভ', lang: 'bn', respelling: 'SHOW-rov' },
  { display: 'Debashish', native: 'দেবাশীষ', lang: 'bn', respelling: 'DAY-baa-sheesh' },
  { display: 'Nandini', native: 'নন্দিনী', lang: 'bn', respelling: 'NON-dee-nee' },
  { display: 'Rituparna', native: 'ঋতুপর্ণা', lang: 'bn', respelling: 'ri-too-POR-naa' },
  { display: 'Mukherjee', native: 'মুখার্জি', lang: 'bn', respelling: 'MOOK-er-jee' },
  { display: 'Bhattacharya', native: 'ভট্টাচার্য', lang: 'bn', respelling: 'BHUT-taa-CHAR-jo' },
];
