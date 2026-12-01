// Writing for applications. Uses a language model when one is set up: your own Ollama (OLLAMA_URL, e.g.
// http://hireme-ollama.internal:11434, OLLAMA_MODEL) or Claude (ANTHROPIC_API_KEY); otherwise plain templates.
// Drafts cover notes and form answers. Factual questions (work authorization, sponsorship, salary, start date,
// demographics…) come here only when HireMe's own rules have no answer for them from the profile.

const API_URL = 'https://api.anthropic.com/v1/messages';

export const aiEnabled = (env = process.env) => Boolean(env.OLLAMA_URL || env.ANTHROPIC_API_KEY);

/** A short text reply from whichever model is set up: Ollama first (it's yours and free to run), else Claude. */
export async function callModel(env, system, prompt, maxTokens) {
  if (!env.OLLAMA_URL) return callClaude(env, system, prompt, maxTokens);
  const res = await fetch(`${env.OLLAMA_URL.replace(/\/$/, '')}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: env.OLLAMA_MODEL || 'qwen2.5:3b',
      stream: false,
      options: { num_predict: maxTokens, temperature: 0.3 },
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: prompt },
      ],
    }),
    signal: AbortSignal.timeout(Number(env.OLLAMA_TIMEOUT_MS) || 90_000),
  });
  if (!res.ok) throw new Error(`Ollama ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return String((await res.json())?.message?.content || '')
    .replace(/<think>[\s\S]*?<\/think>/g, '')
    .trim();
}

/** Questions only the developer can answer truthfully. */
export const FACTUAL =
  /authori[sz]|sponsor|visa|citizen|green card|clearance|salary|compensation|\bpay\b|wage|relocat|start date|notice period|available to start|when can you start|years of|gender|pronoun|\bsex\b|race|ethnic|hispanic|latin|veteran|disabilit|criminal|convict|felony|date of birth|birth ?date|\bdob\b|\bage\b|18 years|over 18|degree|gpa|\bppa\b|grading|class rank|cohort|percentile|referrer|graduat|address|zip|postal|phone|referr|how did you hear|located|location|reside|live in|on-?site|in-?office|in person|commute|hybrid|time ?zone|hours|shift|travel|background check|drug|non-?compete|current(ly)? employ|notice/i;

/** `content` is a prompt string or an array of content blocks (text, document…). */
export async function callClaude(env, system, content, maxTokens, { model, timeoutMs } = {}) {
  const res = await fetch(API_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({
      model: model || env.ANTHROPIC_MODEL || 'claude-haiku-5-5',
      max_tokens: maxTokens,
      system,
      messages: [{ role: 'user', content }],
    }),
    signal: AbortSignal.timeout(timeoutMs || 45_000),
  });
  if (!res.ok) throw new Error(`Claude API ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const data = await res.json();
  return data.content
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('')
    .trim();
}

// Model errors were swallowed (the templates take over), which hid a bad key or model. Log each distinct one,
// at most every 10 minutes, so it shows in the server logs.
const lastLogged = new Map();
export function logModelError(e) {
  const msg = String(e?.message || e).slice(0, 200);
  if (Date.now() - (lastLogged.get(msg) || 0) < 10 * 60_000) return;
  lastLogged.set(msg, Date.now());
  console.warn(`[ai] model call failed, using templates: ${msg}`);
}

/** One tiny call to see that the model answers: { ok, model, error }. */
export async function checkModel(env) {
  if (!aiEnabled(env)) return { ok: false, error: 'no ANTHROPIC_API_KEY or OLLAMA_URL set' };
  const model = env.OLLAMA_URL ? env.OLLAMA_MODEL || 'qwen2.5:3b' : env.ANTHROPIC_MODEL || 'claude-haiku-5-5';
  try {
    const t = await callModel(env, 'Reply with exactly: ok', 'ok?', 5);
    return { ok: !!t, model };
  } catch (e) {
    return { ok: false, model, error: String(e.message || e).slice(0, 200) };
  }
}

const SYSTEM = `You write job application material for the developer described below, in their voice.
Write in first person, plainly and specifically. Never invent employers, degrees, numbers, skills or
experience that are not in the developer's profile. No placeholders like [Company]. No preamble.`;

function profileBlock(p, email) {
  return [
    `Name: ${p.name}`,
    `Email: ${email}`,
    p.location && `Location: ${p.location}`,
    p.headline && `Headline: ${p.headline}`,
    p.years != null && `Years of experience: ${p.years}`,
    p.skills && `Skills: ${p.skills}`,
    p.bio && `About: ${p.bio}`,
    p.experience && `Experience:\n${p.experience.slice(0, 6000)}`,
    ...(p.saved_answers || []).slice(0, 8).map((a) => `Previously answered — Q: ${a.question} A: ${a.answer}`),
  ]
    .filter(Boolean)
    .join('\n');
}

const possessive = (name) => (/s$/i.test(name) ? `${name}’` : `${name}’s`);
const jobBlock = (job) => `Company: ${job.company}\nRole: ${job.title}\n${job.description ? `Job post:\n${job.description.slice(0, 6000)}` : ''}`;

export async function coverNote(env, profile, email, job) {
  if (aiEnabled(env)) {
    try {
      return await callModel(
        env,
        SYSTEM,
        `${profileBlock(profile, email)}\n\n${jobBlock(job)}\n\nWrite a short cover note (120-200 words) for this role: why this startup and role, two concrete things from the profile that fit the post, and a one-line close. Sign with the developer's name.`,
        700,
      );
    } catch (e) {
      logModelError(e); // and fall back to the template
    }
  }
  const first = profile.name?.split(' ')[0] || '';
  return `Hi ${job.company} team,

I'd like to apply for the ${job.title} role. ${profile.headline ? `I'm ${/^[aeiou]/i.test(profile.headline.replace(/^(a|an) /i, '')) ? 'an' : 'a'} ${profile.headline.replace(/^(a|an) /i, '').split(' · ')[0]}` : 'I build software'}${profile.years ? ` with ${profile.years} years of experience` : ''}${profile.skills ? `, working mostly with ${profile.skills.split(',').slice(0, 4).join(',')}` : ''}.

${profile.bio ? `${profile.bio}\n\n` : ''}I'd love to talk about how I can help ${job.company}.

Thanks,
${profile.name || first}`;
}

/** What goes in a text box when the answer is a personal fact the developer hasn't given. */
export const NOT_AVAILABLE = 'Not available.';

const ANSWER_RULES = `You fill in a job application for the developer below, in their voice. Answer every question, briefly and
in general terms, using only what the developer's profile and facts give you. Nothing too much: positive, plain, true.
- Preferences and availability (relocating, office days, travel, hours, start date): lean yes, unless the facts say otherwise.
- Skills and experience: say yes when the resume shows it or something closely related; otherwise say so briefly and positively.
- Open questions (motivation, hardest project, what you've built, opinions, how you work): 2-4 plain sentences from the
  resume, bio and skills; when the resume is thin, speak about the kind of work they do with those skills.
- When a detail isn't in the profile, answer in general terms that stay true ("Happy to discuss", "Flexible"), never a
  made-up specific: no invented employers, titles, products, numbers, dates or credentials.
- Demographic questions (gender, race, veteran, disability): pick "prefer not to say".
- Personal facts or legal statements that aren't in the facts (criminal history, date of birth or age, government ID
  numbers, exact street address or ZIP, exact grades, GPA or class rank, work authorization, visa sponsorship or
  citizenship): never guess. Reply exactly: ${NOT_AVAILABLE}
- With a list of options, always reply with one of them word for word, the closest fit; for a personal fact that isn't
  in the facts, pick a "prefer not to say"/"decline" option if there is one, else the closest fit.
- Never reply UNKNOWN, "N/A", "I don't know" or anything that reads like a note to yourself: the form is read by a person.`;

const normOpt = (t) =>
  String(t || '')
    .toLowerCase()
    .replace(/^[\s\-*•"'“”]+|[\s"'“”.!,;:]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
const DECLINE_OPT = /decline|prefer not|don.?t wish|do not wish|not to (say|answer|disclose|self)|choose not/i;
/** The option the model meant: exact, then yes/no, then a prefix or containment match either way. */
export function matchOption(choices, reply) {
  const w = normOpt(reply);
  if (!w) return '';
  const n = choices.map((c) => [c, normOpt(c)]);
  const exact = n.find(([, t]) => t === w);
  if (exact) return exact[0];
  if (/^(unknown|not available|n\/?a)\b/.test(w)) return n.find(([c]) => DECLINE_OPT.test(c))?.[0] || '';
  const yn = w.match(/^(yes|no)\b/)?.[1];
  if (yn) return n.find(([, t]) => new RegExp(`^${yn}\\b`).test(t))?.[0] || '';
  return (
    n.find(([, t]) => t.startsWith(w) || w.startsWith(t))?.[0] ||
    n.find(([, t]) => (w.length > 2 && t.includes(w)) || (t.length > 2 && w.includes(t)))?.[0] ||
    ''
  );
}

const ISO_DATE = /\b(\d{4})-(\d{2})-(\d{2})\b/;

/**
 * The model's answer to a form question, or '' (no model set up, or an error). With `options`, the reply is one
 * of them, word for word. With `format: 'date'`, a YYYY-MM-DD date or ''. A personal fact the developer hasn't
 * given comes back as "Not available." — never UNKNOWN.
 */
export async function draftAnswer(env, profile, email, job, question, short, options = [], format = '') {
  if (!aiEnabled(env)) return '';
  try {
    const choices = options.filter((o) => o && !/^(select|choose|--|please)/i.test(o));
    const ask = choices.length
      ? `Choose one of these options and reply with it exactly:\n${choices.map((c) => `- ${c}`).join('\n')}`
      : format === 'date'
        ? `This is a date field. Reply with only the date as YYYY-MM-DD (from the facts or resume), or exactly ${NOT_AVAILABLE}`
        : short
          ? 'Answer in one short line (yes/no questions start with Yes or No).'
          : 'Answer in 2-4 sentences.';
    const t = await callModel(
      env,
      `${ANSWER_RULES}\n\n${SYSTEM}`,
      `${profileBlock(profile, email)}\n${profile.facts ? `\nFacts and form answers:\n${profile.facts}\n` : ''}\n${jobBlock(job)}\n\nApplication question: "${question}"\n\n${ask}`,
      short || choices.length || format ? 120 : 400,
    );
    if (choices.length) return matchOption(choices, t);
    if (format === 'date') return t.match(ISO_DATE)?.[0] || '';
    // Older prompts (or a stubborn model) may still say UNKNOWN: a person reads this, so say it plainly.
    if (/^\W*(unknown|n\/?a)\W*$/i.test(t)) return NOT_AVAILABLE;
    return t;
  } catch (e) {
    logModelError(e);
    return '';
  }
}

const RESUME_RULES = `You tailor a developer's resume to one job. You get their resume in a light markdown format
(# name, a contact line, ## sections, ### one line per job or school, - bullets) and the job post. Return the same format.
- Use only what is in their resume. Never add an employer, title, date, school, degree, skill, tool, number or result.
- Keep every ### line exactly as written, in the same order, and keep the # name and contact line exactly as written.
- Rewrite the Summary (2-3 sentences) so it speaks to this role, using only facts from the resume.
- Under each job, put the bullets most relevant to this role first; you may tighten a bullet's wording, or use the
  post's words for something the bullet already says, but never change what it claims. Keep every bullet.
- Skills: the ones this role asks for first; you may leave out ones it doesn't need (keep at least 5). Only skills already listed.
- No preamble, no notes, no markdown fences: only the resume.`;

const resumeWords = (t) => String(t || '').toLowerCase().match(/[a-z][a-z0-9+#.]*|\d[\d,.%$kmb+]*/g) || [];
/**
 * Checks a tailored resume against the original: same name, contact line and ### lines in the same order, every
 * skill kept and none added, and no number in it that wasn't in the original. Anything else and the original goes.
 */
export function tailoredResumeOk(original, tailored) {
  const lines = (md) => String(md).split('\n').map((l) => l.trim()).filter(Boolean);
  const a = lines(original);
  const b = lines(tailored);
  if (a[0] !== b[0] || a[1] !== b[1]) return false;
  const heads = (l) => l.filter((x) => x.startsWith('### '));
  if (heads(a).join('\n') !== heads(b).join('\n')) return false;
  const section = (l, name) => {
    const i = l.findIndex((x) => x.toLowerCase() === `## ${name}`);
    if (i < 0) return '';
    const end = l.findIndex((x, j) => j > i && x.startsWith('## '));
    return l.slice(i + 1, end < 0 ? undefined : end).join(' ');
  };
  const skillSet = (t) => new Set(t.split(/[,;]/).map((x) => x.trim().toLowerCase()).filter(Boolean));
  const sa = skillSet(section(a, 'skills'));
  const sb = skillSet(section(b, 'skills'));
  if ([...sb].some((x) => !sa.has(x)) || sb.size < Math.min(5, sa.size)) return false; // theirs only; may leave out ones the job doesn't need
  const bulletCount = (l) => l.filter((x) => x.startsWith('- ')).length;
  if (bulletCount(b) < bulletCount(a)) return false;
  const nums = (t) => resumeWords(t).filter((w) => /^\d/.test(w));
  const known = new Set(nums(original));
  return nums(tailored).every((n) => known.has(n));
}

/**
 * The developer's resume (light markdown, see profileResume) tailored to one job, or the original when no model
 * is set up, the call fails, or the result changes a fact (see tailoredResumeOk).
 */
export async function tailorResume(env, md, job) {
  if (!aiEnabled(env) || !String(md).trim()) return { md, tailored: false };
  try {
    const t = (await callModel(env, RESUME_RULES, `Resume:\n${md}\n\n${jobBlock(job)}\n\nThe tailored resume:`, 1800))
      .replace(/^```\w*\n?|\n?```$/g, '')
      .trim();
    return tailoredResumeOk(md, t) ? { md: t, tailored: true } : { md, tailored: false };
  } catch (e) {
    logModelError(e);
    return { md, tailored: false };
  }
}

const UNIT_RULES = `You tailor a developer's own resume to one job by rewording some of its paragraphs. Their resume's
layout stays exactly as it is, so each new paragraph must fit in the same space as the old one.
You get the resume as numbered paragraphs. LOCKED ones can't change (name, contact, job titles, companies, dates,
schools, headings); they're there so you know the context. For the others, you may reword to fit this role:
- A summary or profile paragraph: speak to this role, from facts in the resume only.
- A bullet: tighten it, lead with what this role cares about, or use the job post's words for what the bullet already
  says. Never change what it claims.
- A skills list: the skills this role asks for first. You may drop ones it doesn't need, and add any from "Their skills"
  below that the role asks for (all of those are true). No other skills.
- Use only facts in the resume. Never add an employer, title, date, school, degree, skill, tool, number or result.
- Stay within each paragraph's character limit. Change only what helps; leave the rest out of your answer.
Reply with only a JSON object mapping paragraph ids to their new text, like {"p0-3": "…", "p0-8": "…"}.`;

/**
 * Rewrites for the unlocked paragraphs of the developer's own resume ({id: text}), or {} when no model is set
 * up or the call fails. Not yet checked: see checkUnitRewrite.
 */
export async function tailorUnits(env, units, job, skills = '') {
  if (!aiEnabled(env) || !units.some((u) => !u.locked)) return {};
  const list = units
    .map((u) => (u.locked ? `[${u.id}] LOCKED: ${u.text}` : `[${u.id}] ${u.kind}, max ${u.max_chars || u.text.length} characters: ${u.text}`))
    .join('\n');
  try {
    const theirs = skills ? `\n\nTheir skills: ${skills}` : '';
    const t = await callModel(env, UNIT_RULES, `Resume paragraphs:\n${list.slice(0, 14000)}${theirs}\n\n${jobBlock(job)}\n\nYour JSON:`, 2000);
    const m = t.match(/\{[\s\S]*\}/);
    const out = m ? JSON.parse(m[0]) : {};
    return Object.fromEntries(Object.entries(out).filter(([k, v]) => typeof v === 'string' && units.some((u) => u.id === k)));
  } catch (e) {
    logModelError(e);
    return {};
  }
}

const STRUCTURE_RULES = `You turn what a developer wrote about themselves into a complete resume. Write this light
markdown, nothing else:
## Summary, then 2-3 sentences on who they are: their role, how long they've done it, what they work with, what drives them.
## Experience, then for EVERY job or company they mention: "### Title — Employer (dates)", then 2-3 "- " bullets.
## Education, then "### Degree — School (year)" for each degree or school they mention (school and year only if given).
- Facts an employer could check come only from their words: employers, schools, titles, dates, numbers, technologies,
  products, clients, team sizes, results. Never add one. Titles and employers in their words ("lead software engineer"
  → "Lead Software Engineer"; "the state of California" → "State of California"). If they give a length ("over 8
  years") instead of dates, put it in the parentheses ("8+ years"); if neither, leave the parentheses out.
- Bullets describe the role the way a resume does, in general terms that follow from their title, what they said
  about it and the skills they list (for a software role, the kind of work they do with those skills). Plain and
  believable; no invented specifics, metrics or achievements.
- Don't write a name, contact details or a skills section (HireMe adds those). No preamble, no notes, no fences.`;

/**
 * A thin profile (Experience written as sentences) organized into a resume body: Summary, Experience with job
 * lines and bullets, Education. '' when no model is set up or the call fails. Not yet checked: see structuredOk.
 */
export async function structureResume(env, profile) {
  if (!aiEnabled(env)) return '';
  const wrote = [
    profile.headline && `Headline: ${profile.headline}`,
    profile.bio && `About: ${profile.bio}`,
    profile.years != null && `Years of experience: ${profile.years}`,
    profile.experience && `Experience: ${profile.experience}`,
  ]
    .filter(Boolean)
    .join('\n');
  try {
    return (await callModel(env, STRUCTURE_RULES, `What they wrote:\n${wrote.slice(0, 8000)}\n\nThe resume:`, 1200))
      .replace(/^```\w*\n?|\n?```$/g, '')
      .split('\n')
      .filter((l) => !/^# /.test(l) && !/^## skills/i.test(l))
      .join('\n')
      .trim();
  } catch (e) {
    logModelError(e);
    return '';
  }
}

/**
 * The developer's own short answer to an open question, written up into 2-4 sentences in their voice: their
 * meaning and facts, plus only what the profile backs up. Facts, yes/no answers and answers that are already
 * full go through unchanged, as does everything when no model is set up or the call fails.
 */
export async function enhanceAnswer(env, profile, email, question, answer) {
  const words = String(answer).trim().split(/\s+/).length;
  const yesNo = /^(are|do|does|did|have|has|can|could|will|would|is|were|was|should|may)\b/i.test(String(question).replace(/^[^a-z]+/i, ''));
  if (!aiEnabled(env) || FACTUAL.test(question) || yesNo || words >= 40 || /^https?:\/\//.test(answer.trim())) return answer;
  try {
    const t = await callModel(
      env,
      `${SYSTEM}\nYou expand a developer's brief answer on a job application. Keep their meaning, their opinions and every fact they give; add detail only from their profile. Never invent employers, products, users, numbers or results. Plain and specific, no buzzwords, no preamble.`,
      `${profileBlock(profile, email)}\n\nApplication question: "${question}"\nTheir answer: "${answer}"\n\nRewrite their answer as 2-4 sentences in the first person.`,
      300,
    );
    return t && t.length > answer.length ? t : answer;
  } catch (e) {
    logModelError(e);
    return answer;
  }
}

/**
 * Vision: which tiles of a reCAPTCHA image grid match the challenge prompt.
 * Returns 0-based indices (row-major), or null if the model isn't available / fails.
 * Uses ANTHROPIC_CAPTCHA_MODEL, else ANTHROPIC_MODEL, else claude-sonnet-5-5.
 */
export async function pickCaptchaTiles(env, { imageBase64, promptText, gridSize = 3 }) {
  if (!env.ANTHROPIC_API_KEY) {
    console.warn('[captcha] pickCaptchaTiles: no ANTHROPIC_API_KEY');
    return null;
  }
  if (!imageBase64) {
    console.warn('[captcha] pickCaptchaTiles: empty image');
    return null;
  }
  const n = gridSize * gridSize;
  const model = env.ANTHROPIC_CAPTCHA_MODEL || env.ANTHROPIC_MODEL || 'claude-sonnet-5-5';
  // Force a machine-readable answer. Models otherwise describe pixel geometry and we can't click that.
  const system = [
    'You are a reCAPTCHA tile selector. Output ONLY a JSON array of integers.',
    'The image is a square grid of tiles. Index 0 is top-left, then left-to-right, top-to-bottom.',
    `For a ${gridSize}x${gridSize} grid valid indices are 0 through ${n - 1}.`,
    'Include every tile that matches the instruction (even partially).',
    'If none match, output [].',
    'Do not explain. Do not use markdown. Do not mention coordinates or pixel sizes.',
    'Examples of valid replies: [0,4,8]  or  [2,3,6,7]  or  []',
  ].join(' ');
  const userText =
    `Instruction from the CAPTCHA: "${String(promptText || 'select the matching images').slice(0, 300)}"\n` +
    `Grid size: ${gridSize}x${gridSize} (${n} tiles).\n` +
    'Return ONLY the JSON array of matching tile indices.';
  try {
    const text = await callClaude(
      env,
      system,
      [
        { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: imageBase64 } },
        { type: 'text', text: userText },
      ],
      256,
      { model, timeoutMs: 60_000 },
    );
    const raw = String(text || '').trim();
    let idxs = parseTileArray(raw, n);

    // Fallback: model described rows/columns in prose ("row 1 columns 0, 1 and 2").
    if (!idxs) idxs = parseTileProse(raw, gridSize, n);

    if (!idxs) {
      console.warn(`[captcha] pickCaptchaTiles: unparseable reply from ${model}: ${raw.slice(0, 240)}`);
      return null;
    }
    console.info(`[captcha] pickCaptchaTiles: ${model} → [${idxs.join(', ')}] for "${String(promptText || '').slice(0, 60)}"`);
    return idxs;
  } catch (e) {
    console.warn(`[captcha] pickCaptchaTiles failed (${model}): ${String(e.message || e).slice(0, 300)}`);
    return null;
  }
}

/** Pull a JSON array of ints out of a model reply. */
function parseTileArray(raw, n) {
  const m =
    String(raw).match(/\[[\s\d,]*\]/) ||
    String(raw).match(/```(?:json)?\s*(\[[\s\d,]*\])/i) ||
    String(raw).match(/tiles?\s*[:=]\s*(\[[\s\d,]*\])/i);
  const arrStr = m && (m[1] || m[0]);
  if (!arrStr) return null;
  try {
    const idxs = JSON.parse(arrStr).filter((i) => Number.isInteger(i) && i >= 0 && i < n);
    return [...new Set(idxs)];
  } catch {
    return null;
  }
}

/**
 * Last-resort: "row 1 ... columns 0, 1 and 2" → indices for a row-major grid.
 * Also accepts "tiles 4, 5, 6" style mentions.
 */
function parseTileProse(raw, gridSize, n) {
  const text = String(raw).toLowerCase();
  const found = new Set();

  for (const m of text.matchAll(/\b(?:tiles?|indices|index)\s*[#:.]?\s*([\d,\s]+(?:\s*(?:and|&)\s*\d+)*)/g)) {
    for (const num of m[1].match(/\d+/g) || []) {
      const i = Number(num);
      if (i >= 0 && i < n) found.add(i);
    }
  }

  for (const m of text.matchAll(/\brow\s*(\d+)\b[^.]{0,80}?\bcol(?:umn)?s?\s*([\d,\s]+(?:\s*(?:and|&)\s*\d+)*)/g)) {
    let row = Number(m[1]);
    if (row === gridSize) row = gridSize - 1;
    if (row < 0 || row >= gridSize) continue;
    for (const num of m[2].match(/\d+/g) || []) {
      let col = Number(num);
      if (col === gridSize) col = gridSize - 1;
      if (col < 0 || col >= gridSize) continue;
      found.add(row * gridSize + col);
    }
  }

  const tail = text.match(/(?:answer|select|choose|click|indices?)\s*(?:is|=|:)?\s*([\d,\s]+)$/i);
  if (tail) {
    for (const num of tail[1].match(/\d+/g) || []) {
      const i = Number(num);
      if (i >= 0 && i < n) found.add(i);
    }
  }

  if (!found.size) return null;
  return [...found].sort((a, b) => a - b);
}

