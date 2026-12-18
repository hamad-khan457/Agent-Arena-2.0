'use strict';
// Deterministic extraction from customer free text. Used (1) to ground and
// cross-check everything the LLM proposes and (2) as the last-resort fallback
// when both LLM models are unavailable.

const { makeDate, addDays, dayIndex, isValidDate } = require('./time');

const MONTHS = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4, may: 5,
  jun: 6, june: 6, jul: 7, july: 7, aug: 8, august: 8, sep: 9, sept: 9, september: 9,
  oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12,
};
const MONTH_RE = 'jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?';
const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

const SPECIES_SYNONYMS = {
  dog: ['dog', 'dogs', 'puppy', 'puppies', 'pup', 'doggo', 'doggy', 'canine'],
  cat: ['cat', 'cats', 'kitten', 'kittens', 'kitty', 'feline'],
  rabbit: ['rabbit', 'rabbits', 'bunny', 'bunnies'],
  bird: ['bird', 'birds', 'parrot', 'budgie', 'parakeet', 'cockatiel', 'canary', 'finch', 'lovebird', 'macaw', 'cockatoo', 'conure'],
};
const UNSUPPORTED_SPECIES = ['hamster', 'guinea pig', 'ferret', 'snake', 'python', 'lizard', 'gecko', 'bearded dragon',
  'iguana', 'turtle', 'tortoise', 'horse', 'pony', 'goat', 'pig', 'fish', 'goldfish', 'rat', 'mouse', 'chinchilla',
  'hedgehog', 'frog', 'spider', 'tarantula', 'chicken', 'duck', 'cow', 'sheep', 'gerbil', 'axolotl', 'monkey'];

const SERVICE_PATTERNS = [
  ['S1', /\b(wellness|check[\s-]?up|annual (?:exam|visit|check)|physical exam|routine exam|general exam|health check|yearly (?:exam|check))\b/i],
  ['S2', /\b(follow[\s-]?up|re-?check|revisit)\b/i],
  ['S3', /\b(exotic)\b/i],
];
const UNSUPPORTED_SERVICE_RE = /\b(vaccinat\w*|vaccines?|shots|booster|groom\w*|dental|teeth cleaning|surgery|surgical|spay\w*|neuter\w*|x-?rays?|ultrasound|microchip\w*|boarding|nail trim\w*|bath(?:ing)?|euthanasia|blood (?:test|work)|lab work|castration|desex\w*)\b/i;

const NAME_STOPWORDS = new Set(['the', 'a', 'an', 'manager', 'admin', 'administrator', 'owner', 'here', 'not', 'just',
  'calling', 'writing', 'looking', 'trying', 'booking', 'hoping', 'sure', 'sorry', 'from', 'with', 'on', 'at', 'in',
  'for', 'to', 'and', 'my', 'your', 'also', 'very', 'so', 'interested', 'wondering', 'available', 'free', 'staff',
  'doctor', 'vet', 'system', 'please', 'hi', 'hello', 'today', 'tomorrow']);

function cleanText(s) {
  return String(s || '').replace(/\s+/g, ' ').trim();
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractEmails(text) {
  const re = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
  const out = [];
  let m;
  while ((m = re.exec(text))) {
    const e = m[0].replace(/[.]+$/, '');
    if (!out.some((x) => x.toLowerCase() === e.toLowerCase())) out.push(e);
  }
  return out;
}

function isValidEmail(e) {
  return /^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$/.test(String(e || '').trim());
}

function extractReference(text) {
  const m = /\bMMVH-[A-Z0-9]{6}\b/i.exec(text || '');
  return m ? m[0].toUpperCase() : null;
}

/** All date mentions: [{ date|null, raw, index, invalid? , weekday? }] */
function extractDates(text, todayStr) {
  const t = String(text || '');
  const year = Number(todayStr.slice(0, 4));
  const found = [];
  const taken = [];
  const overlaps = (a, b) => taken.some(([x, y]) => a < y && x < b);
  const add = (m, date, extra) => {
    const a = m.index;
    const b = m.index + m[0].length;
    if (overlaps(a, b)) return;
    taken.push([a, b]);
    found.push(Object.assign({ date, raw: m[0], index: a }, extra || {}));
  };
  let m;
  const iso = /\b(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ]\d{1,2}:\d{2})?/g;
  while ((m = iso.exec(t))) {
    const d = makeDate(+m[1], +m[2], +m[3]);
    add(m, d, d ? null : { invalid: true });
  }
  const dmy = new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?(${MONTH_RE})\\.?(?:,?\\s+(\\d{4}))?\\b`, 'gi');
  while ((m = dmy.exec(t))) {
    const d = makeDate(m[3] ? +m[3] : year, MONTHS[m[2].toLowerCase()], +m[1]);
    add(m, d, d ? null : { invalid: true });
  }
  const mdy = new RegExp(`\\b(${MONTH_RE})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(\\d{4}))?\\b`, 'gi');
  while ((m = mdy.exec(t))) {
    const d = makeDate(m[3] ? +m[3] : year, MONTHS[m[1].toLowerCase()], +m[2]);
    add(m, d, d ? null : { invalid: true });
  }
  const num = /\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/g;
  while ((m = num.exec(t))) {
    const a = +m[1];
    const b = +m[2];
    let y = m[3] ? +m[3] : year;
    if (y < 100) y += 2000;
    if (a > 12 && b <= 12) add(m, makeDate(y, b, a));
    else if (b > 12 && a <= 12) add(m, makeDate(y, a, b));
    else if (a === b) add(m, makeDate(y, a, b));
    else add(m, null, { ambiguous: true });
  }
  const rel = /\b(day after tomorrow|tomorrow|today|tonight)\b/gi;
  while ((m = rel.exec(t))) {
    const w = m[1].toLowerCase();
    const off = w === 'day after tomorrow' ? 2 : w === 'tomorrow' ? 1 : 0;
    add(m, addDays(todayStr, off));
  }
  const wd = /\b(?:(next|this|on|coming)\s+)?(monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/gi;
  while ((m = wd.exec(t))) {
    const target = WEEKDAYS.indexOf(m[2].toLowerCase());
    // A weekday written next to an explicit date ("Monday 16 November") only cross-checks it.
    const near = found.find((f) => f.date && Math.abs(f.index - m.index) <= 20 && !f.weekday);
    if (near) {
      if (dayIndex(near.date) !== target) near.weekdayMismatch = m[2];
      taken.push([m.index, m.index + m[0].length]);
      continue;
    }
    let diff = (target - dayIndex(todayStr) + 7) % 7;
    if (diff === 0) diff = 7;
    add(m, addDays(todayStr, diff), { weekday: true });
  }
  found.sort((x, y) => x.index - y.index);
  return found;
}

function hourWithMeridiem(h, mer) {
  const pm = /^p/i.test(mer);
  if (h < 1 || h > 12) return null;
  if (pm) return h === 12 ? 12 : h + 12;
  return h === 12 ? 0 : h;
}

/** All time mentions: [{ time: 'HH:MM'|null, raw, index, vague? }] */
function extractTimes(text) {
  const t = String(text || '');
  const found = [];
  const taken = [];
  const add = (m, time, extra, start, len) => {
    const a = start != null ? start : m.index;
    const b = a + (len != null ? len : m[0].length);
    if (taken.some(([x, y]) => a < y && x < b)) return;
    taken.push([a, b]);
    found.push(Object.assign({ time, raw: m[0], index: a }, extra || {}));
  };
  const hm = (h, mi) => (h >= 0 && h <= 23 && mi >= 0 && mi <= 59 ? `${String(h).padStart(2, '0')}:${String(mi).padStart(2, '0')}` : null);
  let m;
  const isoT = /\b\d{4}-\d{2}-\d{2}[T ](\d{1,2}):(\d{2})/g;
  while ((m = isoT.exec(t))) {
    const off = m[0].length - (m[1].length + 3);
    add(m, hm(+m[1], +m[2]), null, m.index + off, m[1].length + 3);
  }
  const colon = /\b(\d{1,2}):(\d{2})\s*(a\.?m\.?|p\.?m\.?)?(?![\d])/gi;
  while ((m = colon.exec(t))) {
    if (m[2].length !== 2) continue;
    let h = +m[1];
    if (m[3]) {
      h = hourWithMeridiem(h, m[3]);
      if (h === null) continue;
    }
    add(m, hm(h, +m[2]));
  }
  const mer = /\b(\d{1,2})\s*(a\.?m\.?|p\.?m\.?)(?![a-z])/gi;
  while ((m = mer.exec(t))) {
    const h = hourWithMeridiem(+m[1], m[2]);
    if (h !== null) add(m, hm(h, 0));
  }
  const noon = /\b(noon|midday)\b/gi;
  while ((m = noon.exec(t))) add(m, '12:00');
  const bare = new RegExp(`\\b(?:at|@|around|about)\\s+(\\d{1,2})(?!\\s*(?:st|nd|rd|th|[:./\\d]|\\s*(?:${MONTH_RE})\\b|\\s*(?:min|minute|hour|day|week)))\\b`, 'gi');
  while ((m = bare.exec(t))) {
    const n = +m[1];
    let h = null;
    if (n >= 7 && n <= 11) h = n;
    else if (n === 12) h = 12;
    else if (n >= 1 && n <= 6) h = n + 12;
    else if (n >= 13 && n <= 23) h = n;
    if (h !== null) add(m, hm(h, 0), { assumed: true });
  }
  const vague = /\b(morning|afternoon|evening|lunchtime|sometime|anytime|any time|whenever|early|late|asap|first thing)\b/gi;
  while ((m = vague.exec(t))) add(m, null, { vague: true });
  found.sort((x, y) => x.index - y.index);
  return found;
}

function extractSpecies(text) {
  const t = String(text || '').toLowerCase();
  const found = [];
  for (const [canon, words] of Object.entries(SPECIES_SYNONYMS)) {
    for (const w of words) {
      const m = new RegExp(`\\b${escapeRe(w)}\\b`).exec(t);
      if (m) {
        if (!found.some((f) => f.species === canon)) found.push({ species: canon, word: w, index: m.index });
        break;
      }
    }
  }
  for (const w of UNSUPPORTED_SPECIES) {
    const m = new RegExp(`\\b${escapeRe(w)}s?\\b`).exec(t);
    if (m) found.push({ species: w, word: w, index: m.index, unsupported: true });
  }
  found.sort((a, b) => a.index - b.index);
  return found;
}

function canonicalSpecies(word) {
  const w = String(word || '').trim().toLowerCase();
  if (!w) return null;
  for (const [canon, words] of Object.entries(SPECIES_SYNONYMS)) {
    if (canon === w || words.includes(w)) return canon;
  }
  return w;
}

function extractServices(text) {
  const out = [];
  for (const [id, re] of SERVICE_PATTERNS) {
    const m = re.exec(text || '');
    if (m) out.push({ id, raw: m[0], index: m.index });
  }
  const u = UNSUPPORTED_SERVICE_RE.exec(text || '');
  if (u) out.push({ id: 'UNSUPPORTED', raw: u[0], index: u.index });
  out.sort((a, b) => a.index - b.index);
  return out;
}

/** Maps a structured "service" field ("S1", "wellness exam") to an id. */
function serviceFromField(value, config) {
  const v = String(value || '').trim();
  if (!v) return null;
  const id = v.toUpperCase();
  if (config.services[id]) return id;
  for (const s of Object.values(config.services)) {
    if (s.name.toLowerCase() === v.toLowerCase()) return s.id;
  }
  const hits = extractServices(v);
  return hits.length ? hits[0].id : 'UNSUPPORTED';
}

function isNameish(words) {
  const parts = words.split(/\s+/);
  return parts.every((p) => /^[A-Z][a-zA-Z'-]*$/.test(p) && !NAME_STOPWORDS.has(p.toLowerCase()));
}

function extractOwnerName(text) {
  const t = String(text || '');
  const name = "([A-Z][a-zA-Z'-]+(?:\\s+[A-Z][a-zA-Z'-]+){0,2})";
  const patterns = [
    new RegExp(`\\b(?:[Mm]y name is|[Nn]ame(?:'s| is)?:?|[Oo]wner(?:\\s+name)?:|I am|I'm|[Tt]his is)\\s+${name}`),
    new RegExp(`(?:[Tt]hanks|[Tt]hank you|[Rr]egards|[Cc]heers|[Bb]est)[,!.]?\\s*[-–—]?\\s*${name}\\s*[.!]?\\s*$`),
    // "Jo Park, jo@example.com" / "Jo Park (jo@example.com)" - not right after a species word
    new RegExp(`(?:^|[.!?;]\\s+|\\n)${name}\\s*[,(<–-]\\s*[A-Za-z0-9._%+-]+@`),
  ];
  for (const re of patterns) {
    const m = re.exec(t);
    if (!m) continue;
    let candidate = m[1];
    // Trim trailing words that are clearly not part of a name.
    const parts = candidate.split(/\s+/);
    while (parts.length && NAME_STOPWORDS.has(parts[parts.length - 1].toLowerCase())) parts.pop();
    candidate = parts.join(' ');
    if (candidate && isNameish(candidate) && !WEEKDAYS.includes(candidate.toLowerCase()) && !MONTHS[candidate.toLowerCase()]) {
      return candidate;
    }
  }
  return null;
}

function extractPetName(text) {
  const t = String(text || '');
  const speciesWords = Object.values(SPECIES_SYNONYMS).flat().concat(UNSUPPORTED_SPECIES).map(escapeRe).join('|');
  const bad = (w) => !w || NAME_STOPWORDS.has(w.toLowerCase()) || WEEKDAYS.includes(w.toLowerCase())
    || MONTHS[w.toLowerCase()] || /^(I|Mr|Miss|Mrs|Ms|Dr|MMVH)$/.test(w);
  const patterns = [
    new RegExp(`\\b(?:[Pp]et(?:'s)?(?:\\s+name)?(?:\\s+is)?:?)\\s+([A-Z][a-zA-Z'-]+)`),
    new RegExp(`\\b(?:${speciesWords})\\s*,?\\s+(?:(?:who is |that is )?(?:named|called)\\s+)?([A-Z][a-zA-Z'-]+)`, 'i'),
    new RegExp(`\\b(?:named|called)\\s+([A-Z][a-zA-Z'-]+)`),
    new RegExp(`\\b([A-Z][a-zA-Z'-]+)\\s*,?\\s+(?:my|our)\\s+(?:${speciesWords})\\b`),
    new RegExp(`\\b([A-Z][a-zA-Z'-]+)\\s+\\((?:${speciesWords})\\)`, 'i'),
  ];
  for (const re of patterns) {
    const m = re.exec(t);
    if (m && /^[A-Z]/.test(m[1]) && !bad(m[1])) return m[1];
  }
  return null;
}

function detectIntent(text) {
  const t = String(text || '').toLowerCase();
  if (/\bcancel\w*\b|\bcall off\b|\bdelete (?:my|the) (?:booking|appointment)\b/.test(t)) return 'cancel';
  if (/\bre-?schedul\w*\b|\bmove (?:my|the|it|our)\b|\bchange (?:my|the|our) (?:appointment|booking|time|slot)\b|\bpostpone\b|\bpush (?:it|my appointment|the appointment)\b/.test(t)) return 'reschedule';
  if (/\b(book|booking|schedule|appointment|reserve|bring (?:in|him|her|my)|come in|see the vet|make an? (?:appointment|booking))\b/.test(t)) return 'book';
  if (extractServices(text).length) return 'book';
  if (/\b(hours|opening|open on|are you open|closed on|what time do you|when do you open|where are you|services do you)\b/.test(t)) return 'info';
  return 'other';
}

/** Full rule-based interpretation (no LLM). */
function ruleInterpret(message, todayStr) {
  const text = cleanText(message);
  return {
    intent: detectIntent(text),
    emails: extractEmails(text),
    reference: extractReference(text),
    dates: extractDates(text, todayStr),
    times: extractTimes(text),
    species: extractSpecies(text),
    services: extractServices(text),
    ownerName: extractOwnerName(text),
    petName: extractPetName(text),
  };
}

/** True when `needle` appears in any of the haystacks (case/space-insensitive). */
function appearsIn(needle, haystacks) {
  const n = cleanText(needle).toLowerCase();
  if (!n) return false;
  return haystacks.some((h) => cleanText(h).toLowerCase().includes(n));
}

module.exports = {
  SPECIES_SYNONYMS,
  cleanText,
  extractEmails,
  isValidEmail,
  extractReference,
  extractDates,
  extractTimes,
  extractSpecies,
  canonicalSpecies,
  extractServices,
  serviceFromField,
  extractOwnerName,
  extractPetName,
  detectIntent,
  ruleInterpret,
  appearsIn,
  isValidDate,
};
