// Answers for the extra questions on application forms, so a right swipe is the end of it.
//
// The stance is "optimistic, not over the top": lean yes on preferences and availability (relocation,
// office days, travel, start dates), say yes to skills the resume shows or something close to it, and
// write short, grounded answers to open-ended questions. A few things stay strictly accurate because a
// wrong answer can cost the job or cause legal trouble: work authorization, sponsorship, degrees,
// clearance and criminal history. Demographic questions get "prefer not to say".

import { extractSkills } from '../importer.js';

const lc = (s) => String(s || '').toLowerCase();
const YES_NO_START = /^(are|do|does|did|have|has|can|could|will|would|is|were|was|should|may)\b/;

// Related technologies: knowing one counts as "close enough" for a yes on another.
const FAMILIES = [
  ['javascript', 'typescript', 'node', 'react', 'vue', 'angular', 'svelte', 'next', 'express', 'frontend', 'front-end', 'web'],
  ['python', 'django', 'flask', 'fastapi', 'pandas'],
  ['aws', 'azure', 'gcp', 'google cloud', 'cloud', 'serverless', 'lambda'],
  ['sql', 'postgres', 'postgresql', 'mysql', 'sqlite', 'database', 'databases', 'mongodb', 'redis', 'dynamodb'],
  ['docker', 'kubernetes', 'k8s', 'terraform', 'ci/cd', 'ci', 'devops', 'azure devops', 'github actions', 'infrastructure'],
  ['jest', 'testing', 'react testing library', 'cypress', 'playwright', 'unit tests', 'tdd'],
  ['agile', 'scrum', 'lean', 'kanban'],
  ['llm', 'llms', 'ai', 'ml', 'machine learning', 'openai', 'gpt', 'pytorch', 'tensorflow', 'generative ai', 'genai'],
  ['ios', 'android', 'mobile', 'react native', 'swift', 'kotlin', 'flutter'],
  ['go', 'golang', 'rust', 'java', 'c#', '.net', 'c++', 'ruby', 'rails', 'php'],
  ['rest', 'api', 'apis', 'graphql', 'grpc', 'microservices'],
];

/** Everything the profile says, lowercased, for "does the resume show X?" checks. */
function resumeText(p) {
  return lc([p.headline, p.skills, p.bio, p.experience].filter(Boolean).join('\n'));
}

/** Technologies or practices a question asks about. */
function topicsOf(question) {
  const found = extractSkills(question, 10).map(lc);
  const extra = [...lc(question).matchAll(/\b(sql|apis?|graphql|ci\/cd|microservices|llms?|genai|generative ai|machine learning|devops|cloud|testing|agile|scrum|startups?|saas|b2b|fintech|healthcare|payments|security|kubernetes|docker)\b/g)].map((m) => m[1]);
  return [...new Set([...found, ...extra])];
}

/** 'yes' (shown on the resume), 'close' (something related is), or 'no'. */
function evidence(p, topics) {
  if (!topics.length) return 'close';
  const text = resumeText(p);
  if (topics.some((t) => text.includes(t))) return 'yes';
  if (topics.some((t) => FAMILIES.some((f) => f.includes(t) && f.some((x) => x !== t && text.includes(x))))) return 'close';
  if (topics.every((t) => /startups?|saas|b2b/.test(t))) return 'close';
  return 'no';
}

const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
const isPlaceholder = (o) => !clean(o) || /^(select|choose|--|please|pick)/i.test(clean(o));

/** Picks the option that best matches a wanted answer, or the most positive one. */
// An option that says no: "I am not…", "I don't…", "No", "Unable to…". Never picked as the positive answer.
const NEGATIVE = /^no\b|\b(not|never|unable|cannot)\b|n['’]t\b/i;

function choose(options, wanted, { positive = true } = {}) {
  const opts = options.filter((o) => !isPlaceholder(o));
  if (!opts.length) return wanted || '';
  const w = lc(wanted);
  if (w) {
    const exact = opts.find((o) => lc(o) === w) || opts.find((o) => lc(o).startsWith(w)) || opts.find((o) => w.length > 2 && lc(o).includes(w));
    if (exact) return exact;
  }
  if (!positive) return '';
  const ok = opts.filter((o) => !NEGATIVE.test(clean(o)));
  return (
    ok.find((o) => /^(yes|i agree|agree|i do|i am|i have|absolutely|definitely|sure)\b/i.test(clean(o))) ||
    ok.find((o) => /\b(interested|open|willing|flexible|available|immediately|comfortable)\b/i.test(o)) ||
    ok[0] ||
    ''
  );
}

const US_STATES = { AL: 'Alabama', AK: 'Alaska', AZ: 'Arizona', AR: 'Arkansas', CA: 'California', CO: 'Colorado', CT: 'Connecticut', DE: 'Delaware', DC: 'District of Columbia', FL: 'Florida', GA: 'Georgia', HI: 'Hawaii', ID: 'Idaho', IL: 'Illinois', IN: 'Indiana', IA: 'Iowa', KS: 'Kansas', KY: 'Kentucky', LA: 'Louisiana', ME: 'Maine', MD: 'Maryland', MA: 'Massachusetts', MI: 'Michigan', MN: 'Minnesota', MS: 'Mississippi', MO: 'Missouri', MT: 'Montana', NE: 'Nebraska', NV: 'Nevada', NH: 'New Hampshire', NJ: 'New Jersey', NM: 'New Mexico', NY: 'New York', NC: 'North Carolina', ND: 'North Dakota', OH: 'Ohio', OK: 'Oklahoma', OR: 'Oregon', PA: 'Pennsylvania', RI: 'Rhode Island', SC: 'South Carolina', SD: 'South Dakota', TN: 'Tennessee', TX: 'Texas', UT: 'Utah', VT: 'Vermont', VA: 'Virginia', WA: 'Washington', WV: 'West Virginia', WI: 'Wisconsin', WY: 'Wyoming' };
/** "Rocklin, CA" → "California"; '' when the part after the comma isn't a US state. */
export function usStateOf(location) {
  const st = String(location || '').split(',')[1]?.trim() || '';
  return US_STATES[st.toUpperCase()] || Object.values(US_STATES).find((n) => n.toLowerCase() === st.toLowerCase()) || '';
}
/** Does a place ("Rocklin, California, United States") name the state in their location ("Rocklin, CA")? */
export function stateIn(place, location) {
  const st = String(location || '').split(',')[1]?.trim() || '';
  if (!st) return false;
  const name = US_STATES[st.toUpperCase()] || st;
  const abbr = Object.keys(US_STATES).find((k) => US_STATES[k].toLowerCase() === name.toLowerCase()) || st;
  return new RegExp(`\\b(${name}|${abbr})\\b`, 'i').test(place);
}

/** The country they live in: the profile's, or the United States when their location names a US state. */
function countryOf(p) {
  if (p.country) return p.country;
  const loc = lc(p.location);
  return timeZoneOf(p.location) || /united states|\busa?\b|u\.s\./.test(loc) ? 'United States' : '';
}

/**
 * "Which best describes your work authorization?" with sentences for options. Picks the one that says exactly what
 * the profile says (authorized or not; needs sponsorship or not), or '' to ask them. Never a "not authorized" by
 * accident, and never guesses about sponsorship.
 */
function authorizationOption(options, p) {
  const opts = options.filter((o) => !isPlaceholder(o));
  const authorized = p.work_authorized === 'yes';
  if (opts.some((o) => /^(yes|no)\b/i.test(clean(o)))) return choose(opts, authorized ? 'yes' : 'no', { positive: false });
  const notAuthorized = (o) => /\bnot\b.{0,25}(authori[sz]|eligible|permitted)|\bun(authori[sz]|eligible)|n['’]t.{0,20}(authori[sz]|eligible|permitted)/i.test(o);
  const needsSponsor = (o) => /(require|need)\w*.{0,30}sponsor|sponsor\w*.{0,20}(required|needed)/i.test(o) && !/(\bnot\b|n['’]t|\bno\b|without).{0,20}(require|need|sponsor)/i.test(o);
  if (!authorized) return opts.find(notAuthorized) || '';
  const fits = opts.filter((o) => /authori[sz]|eligible|citizen|permanent|green card|permitted|right to work/i.test(o) && !notAuthorized(o));
  if (p.needs_sponsorship === 'no') return fits.find((o) => !needsSponsor(o)) || '';
  if (p.needs_sponsorship === 'yes') return fits.find(needsSponsor) || '';
  return '';
}

const TIME_ZONES = [
  { states: ['ca', 'wa', 'or', 'nv', 'california', 'washington', 'oregon', 'nevada'], name: 'Pacific Time (PT)', match: /pacific|\bp[sd]?t\b|utc ?-? ?(7|8)\b|gmt ?-? ?(7|8)\b|los angeles/i },
  { states: ['az', 'co', 'ut', 'nm', 'mt', 'wy', 'id', 'arizona', 'colorado', 'utah', 'new mexico', 'montana', 'wyoming', 'idaho'], name: 'Mountain Time (MT)', match: /mountain|\bm[sd]?t\b|denver|phoenix/i },
  { states: ['tx', 'il', 'mn', 'wi', 'mo', 'ia', 'la', 'ok', 'ks', 'ne', 'al', 'ms', 'tn', 'ar', 'nd', 'sd', 'texas', 'illinois', 'minnesota', 'wisconsin', 'missouri', 'iowa', 'louisiana', 'oklahoma', 'kansas', 'nebraska', 'alabama', 'mississippi', 'tennessee', 'arkansas'], name: 'Central Time (CT)', match: /central|\bc[sd]?t\b|chicago/i },
  { states: ['ak', 'alaska'], name: 'Alaska Time (AKT)', match: /alaska/i },
  { states: ['hi', 'hawaii'], name: 'Hawaii Time (HT)', match: /hawaii/i },
];
const EASTERN = { name: 'Eastern Time (ET)', match: /eastern|\be[sd]?t\b|new york/i };
/** "Rocklin, CA" → Pacific. Any other US state → Eastern; '' when the location doesn't say a US state. */
function timeZoneOf(location) {
  const st = lc(location).split(',').map((x) => x.trim())[1] || '';
  if (!st) return null;
  const found = TIME_ZONES.find((z) => z.states.includes(st));
  if (found) return found;
  return /^[a-z]{2}$/.test(st) || /new york|florida|georgia|massachusetts|virginia|pennsylvania|ohio|michigan|carolina|jersey|maryland|connecticut/.test(st) ? EASTERN : null;
}

/** The soonest start among choices like "Immediately", "Within 2 weeks", "1-3 months", "More than 3 months". */
function earliestOption(options) {
  const opts = options.filter((o) => !isPlaceholder(o));
  const UNIT = { day: 1, week: 7, month: 30, year: 365 };
  const days = (o) => {
    const t = lc(o);
    if (/immediate|asap|as soon as|right away|\bnow\b|ready to start|no notice|^\s*none\b|0 (days|weeks)/.test(t)) return 0;
    const m = t.match(/(\d+)(?:\s*(?:-|–|to)\s*\d+)?\s*\+?\s*(day|week|month|year)/) || (t.match(/\b(one|two|three|four|six)\s+(day|week|month|year)/) || []).map((x) => ({ one: '1', two: '2', three: '3', four: '4', six: '6' })[x] || x);
    if (!m || !m[1]) return Infinity;
    const n = Number(m[1]) * UNIT[m[2]];
    return /more than|over|\+|after|longer/.test(t) ? n + 1 : /less than|under|fewer/.test(t) ? n - 1 : n;
  };
  const ranked = opts.map((o) => ({ o, d: days(o) })).filter((x) => Number.isFinite(x.d)).sort((a, b) => a.d - b.d);
  return ranked[0]?.o || '';
}

const DECLINE_OPT = /decline|prefer not|don.?t wish|do not wish|not to (say|answer|disclose|self)|choose not/i;

function firstName(p) {
  return String(p.name || '').trim().split(/\s+/)[0] || '';
}

/** A few grounded sentences about the developer, tuned to the job when the skills overlap. */
/** The education line from the resume ("BS Computer Science, California State University, Sacramento"), or ''. */
function educationLine(p) {
  const line = String(p.experience || '').split('\n').find((l) => /\b(b\.?s\.?|b\.?a\.?|bachelor|master|degree|university|college)\b/i.test(l));
  return line ? clean(line.replace(/^[-•*]\s*/, '')) : '';
}

function aboutMe(p, job) {
  const skills = String(p.skills || '').split(',').map((s) => s.trim()).filter(Boolean);
  const jobText = lc(`${job?.title} ${job?.description}`);
  const overlap = skills.filter((s) => jobText.includes(lc(s))).slice(0, 3);
  const lead = (overlap.length ? overlap : skills.slice(0, 3)).join(', ');
  const headline = String(p.headline || 'software engineer').split('·')[0].trim().replace(/^(a|an) /i, '');
  const firstBullet = String(p.experience || '')
    .split('\n')
    .map((l) => l.replace(/^[-•*]\s*/, '').trim())
    .find((l) => l.length > 30 && /^[A-Z]/.test(l) && !/[—–|]/.test(l));
  const title = /^[A-Z][a-z]+( [A-Z][a-z]+)*$/.test(headline) ? headline.toLowerCase() : headline;
  const parts = [`I'm a ${title}${p.years ? ` with ${p.years} years of experience` : ''}${lead ? `, working mostly with ${lead}` : ''}.`];
  const bio = p.bio ? clean(p.bio).split(/(?<=\.)\s/).slice(0, 2).join(' ') : '';
  if (bio && /^i('m| am)\b/i.test(bio)) return bio; // the bio already introduces them: don't say it twice
  if (bio) parts.push(bio);
  else if (firstBullet) {
    const verb = firstBullet.split(' ')[0];
    const rest = firstBullet.charAt(0).toLowerCase() + firstBullet.slice(1).replace(/\.?$/, '.');
    parts.push(/ed$|^(Led|Built|Ran|Wrote|Made|Took|Grew|Drove|Won)$/.test(verb) ? `Recently I ${rest}` : `Right now I ${rest}`);
  }
  return parts.join(' ');
}

function openEnded(question, p, job) {
  const q = lc(question);
  const company = job?.company || 'your team';
  if (/\bai\b|llm|chatgpt|copilot|claude|gpt|cursor|automation/.test(q))
    return `I use AI assistants as part of everyday work: drafting tests and boilerplate, exploring unfamiliar APIs, and reviewing my own changes before a PR. I treat what they produce as a first draft and verify it, which lets me spend more time on design and less on busywork.`;
  if (/learn(ed|ing)? (recently|lately)|recently learned|currently learning|what are you learning|teach(ing)? yourself/.test(q)) {
    const skills = String(p.skills || '').split(',').map((x) => x.trim()).filter(Boolean);
    const jobSkill = extractSkills(`${job?.title} ${job?.description}`, 6).find((k) => !lc(p.skills).includes(lc(k)));
    return `Lately I've been going deeper on AI-assisted development and ${jobSkill || skills[0] || 'modern web tooling'}, and folding what I learn into real work right away. It's changed how quickly I can prototype and ship.`;
  }
  if (/anything else|additional (info|information|comments)|cover letter|note to/.test(q)) return `Thanks for considering my application. I'd be glad to talk about how I can help ${company}.`;
  if (/why.{0,40}(interest|want|join|apply|excite|us|company|role|position|here)|excit|interest(s|ed) you|draws? you|appeals? to you|motivat|attract/.test(q))
    return `${company}'s work lines up with what I want to build next, and a small team where I can own things end to end is exactly where I do my best work. ${aboutMe(p, job)}`;
  if (/project|proud|accomplish|built|challenge|problem you solved|example of/.test(q))
  {
    const me = aboutMe(p, job);
    return /small, steady steps/i.test(me) ? me : `${me} I like shipping in small, steady steps, measuring what changed, and keeping the codebase easy for the next person.`;
  }
  if (/looking for in (your|a|the) next|next role|ideal (role|job|team)|want (in|from) (your|a|the) next/.test(q))
    return `A small, product-focused team where I can own features end to end, stay close to the people using them, and keep growing as an engineer. I do my best work when I can ship often and see the impact of what I build.`;
  if (/salary|compensation/.test(q)) return '';
  // Only questions about the developer get their introduction; anything else is theirs to answer
  // (or the language model's, when one is set up), rather than an unrelated paragraph.
  return ABOUT_YOU.test(q) ? aboutMe(p, job) : '';
}

const ABOUT_YOU = /about (yourself|you\b)|introduc|summar|describe yourself|your background|who are you|elevator pitch|\bbio\b/;

/**
 * Answers one form question. `options` are the choices for a dropdown or radio group (empty for text).
 * Returns '' only for the few things HireMe won't answer without the developer.
 */
export function autoAnswer({ question, options = [], short = true, profile: p, defaults: d, job }) {
  const q = lc(question);
  const yes = (positive = true) => (options.length ? choose(options, positive ? 'yes' : 'no') : positive ? 'Yes' : 'No');

  // Demographics: always decline
  if (/gender|pronoun|\bsex\b|race|ethnic|hispanic|latin[oax]|veteran|disabilit|sexual orientation|transgender/.test(q))
    return options.length ? options.find((o) => DECLINE_OPT.test(o)) || '' : 'Prefer not to say';

  // Strictly accurate
  // "Which country are you applying to work in?": theirs, from the profile (never a guess)
  if (/\b(which|what) country\b|country (of residence|are you|do you)|country.{0,40}\b(applying|based|resid\w*|live|located)\b/.test(q) && !YES_NO_START.test(q)) {
    const c = countryOf(p);
    if (!c || !options.length) return c;
    const us = c === 'United States';
    return options.find((o) => (us ? /^(the )?(united states( of america)?|usa?|u\.s\.(a\.)?|america)$/i.test(clean(o)) || /united states/i.test(o) : lc(clean(o)) === lc(c))) || '';
  }
  if (/authori[sz]|eligible to work|legally (able|permitted)|right to work/.test(q)) {
    if (!p.work_authorized) return '';
    return options.length ? authorizationOption(options, p) : yes(p.work_authorized === 'yes');
  }
  if (/sponsor|visa/.test(q)) return p.needs_sponsorship ? yes(p.needs_sponsorship === 'yes') : '';
  if (/citizen|green card|permanent resident|immigration/.test(q)) {
    // Citizenship straight from the profile when the developer has said; never inferred.
    if (p.us_citizen === 'yes' || p.us_citizen === 'no') {
      const citizen = p.us_citizen === 'yes';
      const direct = YES_NO_START.test(q) && /\bcitizen\b/.test(q); // "Are you a U.S. citizen?"
      let a = '';
      if (!options.length) a = citizen ? (direct ? 'Yes' : 'U.S. citizen') : direct ? 'No' : '';
      else if (citizen) a = options.find((o) => /citizen/i.test(o) && !/\b(non|not)\b/i.test(o)) || (direct ? yes(true) : '');
      else if (direct) a = yes(false);
      if (a) return a;
    }
    // Otherwise say only what they've told HireMe: authorized, and whether they need sponsorship.
    if (p.work_authorized !== 'yes' || p.needs_sponsorship !== 'no') return '';
    if (!options.length) return "Authorized to work in the US; I don't need sponsorship";
    return options.find((o) => /authori[sz]ed.*(without|no|not).*sponsor|do(es)? not (require|need) sponsorship|citizen or (permanent|green)|(permanent|green card).{0,20}or.{0,20}citizen/i.test(o)) || '';
  }
  // Grades and class rank: only the developer knows (and the language model must not guess)
  // Grades and class rank: never a made-up number. What they studied (from the resume) and an offer to share.
  if (/\b(gpa|ppa|grade point|grades?|grading|class rank|rank (with)?in|cohort|percentile)\b/.test(q)) {
    if (options.length) return options.find((o) => DECLINE_OPT.test(o) || /not applicable|n\/a|prefer not/i.test(o)) || '';
    const school = educationLine(p);
    const studied = /stud(y|ied|ying)|major|degree|university|college/.test(q) && school ? `${school}. ` : '';
    return `${studied}Happy to share my transcript on request.`;
  }
  // Someone else's details (a referrer, a reference, a manager): never the developer's own
  if (/referr?er'?s?\b.{0,20}(name|e-?mail|phone|contact)|(name|e-?mail|phone|contact).{0,25}\b(referr?er|reference|manager|supervisor)|\breference'?s?\s+(name|e-?mail|phone|contact)/.test(q)) return '';
  // Time zone, from where they're based.
  if (/time ?zone/.test(q) && !YES_NO_START.test(q)) {
    const tz = timeZoneOf(p.location);
    if (!tz) return '';
    if (!options.length) return tz.name;
    return options.find((o) => tz.match.test(o)) || '';
  }
  // References: yes, on request.
  if (/\breferences?\b/.test(q) && !/referr/.test(q)) return YES_NO_START.test(q) || options.length ? yes(true) : 'Available on request';
  // Address: the city and state they gave (no street or ZIP is on file; those stay theirs).
  if (/street|zip|postal|apartment|\bapt\b/.test(q)) return '';
  if (/\baddress\b/.test(q) && !/e-?mail|web|url|ip address/.test(q)) return options.length ? '' : p.location || '';
  // Date of birth: theirs to give, never drafted.
  if (/date of birth|birth ?date|\bdob\b|how old/.test(q)) return '';
  if (/criminal|convict|felony|misdemeanor/.test(q)) return options.length ? options.find((o) => DECLINE_OPT.test(o)) || '' : '';
  if (/clearance/.test(q)) return options.length ? choose(options, 'no', { positive: false }) || choose(options, 'none', { positive: false }) || '' : 'None';
  if (/\b(bachelor|master|ph\.?d|degree|diploma|graduat|gpa)\b/.test(q)) {
    const text = resumeText(p);
    const has = /\b(b\.?s\.?|b\.?a\.?|bachelor|m\.?s\.?|master|ph\.?d|degree)\b/.test(text);
    if (/gpa/.test(q)) return '';
    if (YES_NO_START.test(q) || options.length) return yes(has);
    return educationLine(p);
  }

  // Agreements and simple facts
  if (/18 (years|or older)|over 18|at least 18|legal (working )?age/.test(q)) return yes(true);
  if (/background check|drug (test|screen)|consent|agree|acknowledge|certify|confirm that|accurate/.test(q)) return yes(true);
  // Where they found the role: the truth is HireMe (or the Hacker News thread HireMe found it in). Nobody referred them.
  const foundOn = job?.source === 'hn' ? 'Hacker News “Who is hiring?” thread' : 'HireMe (a job board for startups)';
  const sourceQ = /how did you (hear|find|learn|come across)|where did you (hear|find|see|learn|come across)|where did you see|(saw|see|seen|found|find) (the |this |our )?(job )?(ad|posting|listing|opening)|(ad|posting|listing) source|source of (application|this)|hear about (us|this|the)/.test(q);
  if (/previously (applied|worked|been employed)|former employee|worked (here|for us) before|currently employed (here|by us)|related to anyone/.test(q))
    return options.length ? choose(options, 'no', { positive: false }) || yes(false) : 'No';
  if (/referred by|referral|who referred|refer(red)? you/.test(q) && !sourceQ)
    return options.length ? choose(options, 'no', { positive: false }) || yes(false) : `No referral. I found the role on ${foundOn}.`;
  if (sourceQ)
    return options.length
      ? choose(options, 'hireme', { positive: false }) ||
          (job?.source === 'hn' && choose(options, 'hacker news', { positive: false })) ||
          choose(options, 'job board', { positive: false }) ||
          choose(options, 'other', { positive: false }) ||
          choose(options, 'online', { positive: false }) ||
          options.filter((o) => !isPlaceholder(o)).at(-1) ||
          ''
      : `Found it on ${foundOn}`;
  if (/preferred (first )?name|nickname|what should we call you/.test(q)) return firstName(p);

  // Preferences and availability: lean yes (unless the developer said otherwise on their profile)
  if (/relocat/.test(q)) return yes(d.relocate !== 'no');
  if (/in[- ]?(the )?office|on[- ]?site|onsite|in[- ]person|hybrid|commut|days (a|per|each) week/.test(q)) return yes(d.onsite !== 'no');
  if (/travel|time ?zone|overlap|hours|shift|weekend|overtime|on[- ]?call|work schedule|full[- ]time|fast[- ]paced|startup environment|ambiguity/.test(q) && (YES_NO_START.test(q) || options.length)) return yes(true);
  // When can you start: as soon as possible (unless the developer set a notice period), and with choices, the
  // earliest one offered. Never left for the developer.
  if (/notice period|start date|when can you start|start a new role|available to start|earliest (start|date)|availability|how soon/.test(q)) {
    if (!options.length) return d.notice;
    const own = p.form_notice ? choose(options, p.form_notice, { positive: false }) : '';
    return own || earliestOption(options) || choose(options, '');
  }
  if (/salary|compensation|pay (range|expectation)|desired pay|expected (pay|comp)/.test(q)) {
    if (!options.length) return d.salary;
    const want = p.salary_min || 0;
    const nums = options.map((o) => ({ o, n: Number((o.match(/\$?\s?(\d[\d,]*)\s*(k|K)?/) || [])[1]?.replace(/,/g, '') || NaN) * ((o.match(/\d\s*(k|K)\b/) && 1000) || 1) }));
    const fit = want && nums.find((x) => x.n >= want * 0.9);
    return fit ? fit.o : choose(options, 'flexible', { positive: false }) || options.filter((o) => !isPlaceholder(o))[Math.floor(options.filter((o) => !isPlaceholder(o)).length / 2)] || '';
  }
  // A field that's just "Location" / "City" / "Current location" (often a type-ahead of places): where they live.
  if (/^\s*(your |current |home )?(location|city|city of residence|location \(city\)|city, state)\s*\*?\s*$/.test(q) && p.location) {
    if (!options.length) return p.location;
    const city = lc(p.location).split(',')[0].trim();
    const here = options.filter((o) => lc(o).startsWith(city));
    const hasState = /,\s*\S/.test(p.location);
    return here.find((o) => stateIn(o, p.location)) || (!hasState && here.length === 1 ? here[0] : '');
  }
  if (/(are|do) you (currently )?(located|based|live|living|reside|residing)|where (are you|do you) (currently )?(located|based|live|reside)|place of residence|current (residence|location|city)/.test(q) && !/relocat|willing/.test(q)) {
    if (!YES_NO_START.test(q) && !options.length) return p.location || '';
    const place = lc(p.location);
    const city = place.split(',')[0].trim();
    const local = (city && q.includes(city)) || /\b(us|u\.s\.|usa|united states|america)\b/.test(q);
    // Not local, but open to moving there: say so rather than a flat no.
    if (!local && d.relocate !== 'no' && !options.length) return `No, I'm based in ${p.location}, and I'm open to relocating`;
    return yes(local);
  }

  // Seniority / proficiency scales
  if (options.length && options.some((o) => /\b(beginner|basic|novice|intermediate|advanced|expert|proficient)\b/i.test(o))) {
    const e = evidence(p, topicsOf(question));
    const want = e === 'yes' ? 'advanced' : e === 'close' ? 'intermediate' : 'beginner';
    return choose(options, want, { positive: false }) || choose(options, e === 'yes' ? 'proficient' : 'basic');
  }
  if (options.length && options.some((o) => /\b(junior|mid|senior|staff|principal|lead)\b/i.test(o)) && /level|seniority/.test(q)) {
    const y = Number(p.years) || 0;
    return choose(options, y >= 6 ? 'senior' : y >= 3 ? 'mid' : 'junior');
  }

  // Years with something
  if (/how many years|years of (professional )?experience|years.{0,30}experience|experience.{0,15}years/.test(q)) {
    const e = evidence(p, topicsOf(question));
    const total = Number(p.years) || 1;
    const n = e === 'yes' ? total : e === 'close' ? Math.max(1, Math.round(total / 2)) : 1;
    if (!options.length) return String(n);
    const ranged = options.filter((o) => !isPlaceholder(o)).find((o) => {
      const m = o.match(/(\d+)\s*(?:-|–|to)\s*(\d+)/);
      if (m) return n >= Number(m[1]) && n <= Number(m[2]);
      const plus = o.match(/(\d+)\s*\+/);
      return plus && n >= Number(plus[1]);
    });
    return ranged || choose(options, String(n));
  }

  // "Do you have experience with X?": yes when the resume shows it or something close
  if (/experience (with|in|using)|familiar|proficien|worked with|knowledge of|comfortable (with|using)|used .{0,20}before|hands[- ]on/.test(q) && (YES_NO_START.test(q) || options.length)) {
    const e = evidence(p, topicsOf(question));
    if (e !== 'no') return yes(true);
    const soft = { positive: false };
    return options.length ? choose(options, 'some', soft) || choose(options, 'familiar', soft) || choose(options, 'learning', soft) || yes(false) : 'No, but I pick up new tools quickly';
  }

  // Anything else with choices: the most positive one that fits
  if (options.length) return choose(options, '');

  // Yes/no in a text box
  if (YES_NO_START.test(q) && short) return 'Yes';

  // Links
  if (/url|link|website|profile|portfolio/.test(q)) return p.links?.portfolio || p.links?.github || p.links?.linkedin || '';

  // A one-line box gets the same answer to an open question it recognizes ("Why are you interested in…?": Ashby
  // often asks those in one-line boxes), so it's never left blank when the language model has nothing.
  return short && ABOUT_YOU.test(q) ? clean(aboutMe(p, job).split(/(?<=\.)\s/)[0]) : openEnded(question, p, job);
}
