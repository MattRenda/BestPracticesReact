// Roles meant for another part of the world ("Software Engineer - Latam", "Remote (EMEA)", "open only to
// Chile-based engineers") are skipped for developers who aren't there: applying would only waste their swipe.

const COUNTRIES = {
  latam: ['argentina', 'bolivia', 'brazil', 'brasil', 'chile', 'colombia', 'costa rica', 'ecuador', 'el salvador', 'guatemala', 'honduras', 'mexico', 'méxico', 'nicaragua', 'panama', 'paraguay', 'peru', 'perú', 'uruguay', 'venezuela', 'dominican republic', 'puerto rico'],
  europe: ['united kingdom', 'england', 'scotland', 'ireland', 'germany', 'france', 'spain', 'portugal', 'italy', 'netherlands', 'belgium', 'switzerland', 'austria', 'poland', 'czechia', 'czech republic', 'romania', 'bulgaria', 'greece', 'sweden', 'norway', 'denmark', 'finland', 'estonia', 'latvia', 'lithuania', 'ukraine', 'hungary', 'serbia', 'croatia', 'slovakia', 'slovenia'],
  mea: ['israel', 'turkey', 'türkiye', 'egypt', 'nigeria', 'kenya', 'south africa', 'morocco', 'uae', 'united arab emirates', 'saudi arabia', 'ghana'],
  apac: ['india', 'pakistan', 'bangladesh', 'sri lanka', 'philippines', 'vietnam', 'indonesia', 'malaysia', 'singapore', 'thailand', 'japan', 'korea', 'china', 'taiwan', 'hong kong', 'australia', 'new zealand'],
  canada: ['canada'],
};
// Region words, and the country groups each one covers.
const REGION_WORDS = [
  [/\blatam\b|\blatin america\b|\bsouth america\b|\bcentral america\b/, ['latam']],
  [/\bemea\b/, ['europe', 'mea']],
  [/\bapac\b|\basia[- ]pacific\b|\bsoutheast asia\b/, ['apac']],
  [/\beurope(an)?\b|\b(eu|uk)\b|\bcet\b/, ['europe']],
];
const COUNTRY_RE = new RegExp(`\\b(${Object.values(COUNTRIES).flat().map((c) => c.replace(/\s+/g, '\\s+')).join('|')})\\b`, 'g');
// Places that keep a role open to someone in the US.
// ("us" only where it's clearly the country: "US only", "(US)", "US or Canada", "US-based", not "join us".)
const US_OK = /\b(u\.s\.a?\.?|usa|united states|americas|north america|worldwide|global|anywhere)\b|\bus\b(?=\s*(only|or|and|\)|,|\/|-|based|$))|[(\/,]\s*us\b/;
const US_STATES = /,\s*(al|ak|az|ar|ca|co|ct|de|fl|ga|hi|id|il|in|ia|ks|ky|la|me|md|ma|mi|mn|ms|mo|mt|ne|nv|nh|nj|nm|ny|nc|nd|oh|ok|or|pa|ri|sc|sd|tn|tx|ut|vt|va|wa|wv|wi|wy|dc)\b|\b(california|new york|texas|washington|colorado|massachusetts|illinois|florida|georgia|oregon|utah)\b|\b(san francisco|los angeles|seattle|austin|boston|chicago|denver|miami|atlanta|portland|nyc)\b/;

const lc = (s) => String(s || '').toLowerCase();

function groupsIn(text) {
  const t = lc(text);
  const groups = new Set();
  for (const [re, gs] of REGION_WORDS) if (re.test(t)) gs.forEach((g) => groups.add(g));
  for (const m of t.matchAll(COUNTRY_RE)) {
    const c = m[1].replace(/\s+/g, ' ');
    for (const [g, list] of Object.entries(COUNTRIES)) if (list.includes(c)) groups.add(g);
  }
  return groups;
}

/** Description lines that limit who can apply: "open specifically for Chile based engineers", "must be located in Brazil". */
const LIMIT_LINE = /(?:open|available|only|exclusively|specifically)[^.\n]{0,40}\b(?:to|for)\b[^.\n]{0,60}\b(?:based|located|residents?|living)\b[^.\n]{0,40}|\bmust (?:be )?(?:based|located|reside|live|living)\b[^.\n]{0,60}|\b(?:based|located) in\b[^.\n]{0,40}\bonly\b/gi;

/**
 * The regions a role is limited to (country groups like 'latam', 'europe'), or null when it's open to someone in
 * the US. Title and location count as is; the description only through lines that limit who can apply.
 */
export function regionLimit(role) {
  // An explicit "who can apply" line wins over the listed location (a Denver listing "open only to Chile-based engineers").
  const lines = (String(role.description || '').match(LIMIT_LINE) || []).join(' \n ');
  const fromLines = groupsIn(lines);
  if (fromLines.size && !US_OK.test(lc(lines))) return [...fromLines];

  const head = `${role.title || ''} ${role.location || ''}`;
  const groups = groupsIn(head);
  if (!groups.size) return null;
  const h = lc(head);
  // "Remote (US or Canada)", "Americas", a US city: still open to the US. "Latam" in the title never is.
  if (/\blatam\b|\blatin america\b/.test(h)) return [...groups];
  if (US_OK.test(h) || US_STATES.test(lc(role.location))) return null;
  return [...groups];
}

/** Whether a developer based at `location` can apply to a role limited to `groups`. Unknown or US: only US-open roles. */
export function livesInRegion(location, groups) {
  if (!groups) return true;
  const mine = groupsIn(location);
  return groups.some((g) => mine.has(g));
}

const NAMES = { latam: 'Latin America', europe: 'Europe', mea: 'the Middle East and Africa', apac: 'Asia-Pacific', canada: 'Canada' };
export const regionName = (groups) => (groups || []).map((g) => NAMES[g] || g).join(' / ');
