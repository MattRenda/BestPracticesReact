// Turns a developer's HireMe profile into a one-page resume, and renders resumes and cover notes as HTML for PDF.

import { extractSkills, TECH } from '../importer.js';

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

const PROPER = new Map(TECH.map((t) => [t.toLowerCase(), t === 'PostgreSQL' ? 'Postgres' : t]));
/** "react" → "React", "next.js" → "Next.js": the usual spelling of skills we know; others as written. */
export const properSkill = (s) => PROPER.get(String(s).trim().toLowerCase()) || String(s).trim();
/** "9168354633" → "(916) 835-4633"; anything else as written. */
export const prettyPhone = (ph) => {
  const d = String(ph || '').replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
  return d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : String(ph || '').trim();
};
const prettyLink = (u) => String(u).replace(/^https?:\/\/(www\.)?/i, '').replace(/\/$/, '');
const sentence = (t) => {
  const s = String(t || '').trim();
  return s && !/[.!?]$/.test(s) ? `${s}.` : s;
};
/** A job or school line: short, and shaped like "Title — Company (2019 – present)", not a sentence. */
const looksLikeHeading = (t) => t.length <= 110 && !/[.!?]$/.test(t) && (/\s[—–-]\s|\s\|\s|\bat\b/.test(t) || /\b(19|20)\d{2}\b/.test(t));

/** The resume's first two lines: name, and contact details. */
export function resumeHeader(p, email) {
  const links = Object.values(p.links || {}).filter(Boolean).map(prettyLink);
  return [`# ${p.name || 'Applicant'}`, [p.location, prettyPhone(p.phone), email, ...links].filter(Boolean).join(' · ')];
}

/** A light-markdown resume (#, ##, ###, -) built only from what the developer wrote in their profile. */
export function profileResume(p, email) {
  const out = resumeHeader(p, email);
  if (p.headline || p.bio) out.push('## Summary', [p.headline, p.bio].filter(Boolean).map(sentence).join(' '));
  if (p.experience) {
    out.push('## Experience');
    for (const line of String(p.experience).split('\n')) {
      const t = line.trim();
      if (!t) continue;
      if (/^[•\-*]\s*/.test(t)) out.push(`- ${t.replace(/^[•\-*]\s*/, '')}`);
      else if (/^education$/i.test(t)) out.push('## Education');
      else if (looksLikeHeading(t)) out.push(`### ${t}`);
      else out.push(sentence(t)); // a sentence about their work stays a sentence, not a bold heading
    }
  }
  if (p.skills) out.push('## Skills', String(p.skills).split(/[,;]/).map(properSkill).filter(Boolean).join(', '));
  return out.join('\n');
}

const STOP = new Set('a an and the of for to in on at by with from as or but is are was were be been being i my me our we it its this that these those over into than then so such also about'.split(' '));
const contentWords = (t) => (String(t).toLowerCase().match(/[a-z][a-z0-9+#.']*/g) || []).map((w) => w.replace(/'s$/, '').replace(/[.']+$/, '')).filter((w) => w.length > 2 && !STOP.has(w));
const stem = (w) => w.replace(/(ing|ed|es|s)$/, '');
/** True when the profile has jobs written as job lines ("Title — Company (dates)"), not just sentences. */
export const hasJobLines = (experience) => String(experience || '').split('\n').some((l) => looksLikeHeading(l.trim()) && !/^education$/i.test(l.trim()));

// Words a job or school line may use without the developer having written them: they describe, they don't claim.
const LINE_WORDS = new Set('degree bachelor bachelors master masters associate science arts engineer engineering software developer development senior lead principal staff junior founder cofounder owner years year months present current startup company contractor freelance consultant intern'.split(' ').map(stem));

/**
 * What's wrong with a resume the AI organized from a thin profile (see structureResume), or '' when nothing is.
 * Facts an employer could check must come from what the developer wrote: every number, every known technology,
 * every name (employer, school, product), and the words of each job and school line. Bullets and the summary may
 * describe their work in general terms, within those limits. The skills are theirs, unchanged. The header (first
 * two lines) is HireMe's own and isn't checked.
 */
export function structuredProblem(source, md, skills = '') {
  const lines = String(md).split('\n').slice(2).map((l) => l.trim()).filter(Boolean);
  if (!lines.some((l) => /^## experience$/i.test(l)) || !lines.some((l) => l.startsWith('### '))) return 'no jobs';
  const body = lines.join('\n');
  const src = `${source}\n${skills}`;
  const known = digitsIn(src);
  const newNumber = [...digitsIn(body)].find((d) => !known.has(d));
  if (newNumber) return `a number they didn't give (${newNumber})`;
  const tech = new Set(extractSkills(src, 999));
  const newTech = extractSkills(body, 999).find((t) => !tech.has(t));
  if (newTech) return `a technology they didn't list (${newTech})`;
  const srcWords = new Set(contentWords(src).map(stem));
  const srcLower = src.toLowerCase();
  let section = '';
  for (const l of lines) {
    if (l.startsWith('## ')) {
      section = l.slice(3).toLowerCase();
      continue;
    }
    if (section === 'skills') {
      const mine = new Set(String(skills).split(/[,;]/).map((x) => properSkill(x).toLowerCase()).filter(Boolean));
      const theirs = l.split(/\s*,\s*/).map((x) => x.toLowerCase()).filter(Boolean);
      if (theirs.length !== mine.size || theirs.some((x) => !mine.has(x))) return 'changed skills';
      continue;
    }
    const t = l.replace(/^(### |- )/, '');
    // A capitalized word after the start of a sentence is a name (an employer, school, product): it must be theirs.
    // (Job and school lines are in title case; their words are checked below instead.)
    const name = l.startsWith('### ') ? '' : (t.match(/(?<=[a-z,;:)]\s+|[—–-]\s+)[A-Z][A-Za-z0-9&.']+/g) || []).map((n) => n.replace(/[.,;:!?]+$/, '').replace(/'s$/, '')).find((n) => !srcLower.includes(n.toLowerCase()));
    if (name) return `a name they didn't give (${name})`;
    if (l.startsWith('### ')) {
      // "Title — Employer": the title in their words (or plain role words); the employer or school wholly theirs
      const [title, ...org] = t.replace(/\([^)]*\)/g, '').split(/\s+[—–-]\s+/);
      const w = contentWords(title);
      const ok = w.filter((x) => srcWords.has(stem(x)) || LINE_WORDS.has(stem(x))).length;
      if (w.length && ok / w.length < 0.75) return `a title not in their words (${t})`;
      const stranger = contentWords(org.join(' ')).find((x) => !srcWords.has(stem(x)));
      if (stranger) return `an employer or school they didn't give (${t})`;
    }
  }
  return '';
}
export const structuredOk = (source, md, skills = '') => !structuredProblem(source, md, skills);

const digitsIn = (t) => new Set(String(t).match(/\d+/g) || []);
const listItems = (t) =>
  String(t)
    .split(/[,;|•·]/)
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean)
    .sort()
    .join('\n');
/**
 * Whether a rewrite of one paragraph of the developer's own resume can go in: the paragraph isn't locked (name,
 * contact, job/school lines, dates, headings), it fits the space, every number and known technology in it is
 * already somewhere in their resume (or their profile's skills), and a skills list keeps the same skills.
 * Returns '' when it can, else the reason.
 */
export function checkUnitRewrite(unit, text, resumeText, extraSkills = '') {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  if (!unit || unit.locked) return 'locked';
  if (!t) return 'empty';
  if (t.length > (unit.max_chars || unit.text.length)) return 'too long';
  if (t.length < unit.text.length * 0.5) return 'too short';
  const known = digitsIn(resumeText);
  if ([...digitsIn(t)].some((d) => !known.has(d))) return 'new number';
  const tech = new Set(extractSkills(`${resumeText}\n${extraSkills}`, 999));
  if (extractSkills(t, 999).some((x) => !tech.has(x))) return 'new technology';
  if (unit.kind === 'list') {
    // A skills line may reorder, drop ones the job doesn't need, and add ones from their own skills list.
    const mine = String(extraSkills).split(/[,;]/).map((x) => x.trim()).filter(Boolean);
    const allowed = new Set([...listItems(unit.text).split('\n'), ...listItems(mine.join(', ')).split('\n'), ...listItems(mine.map(properSkill).join(', ')).split('\n')].filter(Boolean));
    const items = listItems(t).split('\n').filter(Boolean);
    if (items.length < Math.min(3, listItems(unit.text).split('\n').length) || items.some((x) => !allowed.has(x))) return 'changed the skills';
  }
  return '';
}

// Skills grouped the way a resume lists them ("Frameworks: React, Express"); anything else goes under Other.
const SKILL_GROUPS = [
  ['Languages', /^(javascript|typescript|python|go|golang|rust|java|kotlin|swift|objective-c|c\+\+|c#|ruby|php|elixir|scala|haskell|solidity|sql|html|css|html\/css|bash|dart|r)$/i],
  ['Frameworks', /^(react|react native|next\.js|vue|angular|svelte|node\.js|deno|express|django|flask|fastapi|rails|laravel|\.net|spring|swiftui|flutter|expo|electron|tailwind|redux|graphql|unity|unreal|pytorch|tensorflow)$/i],
  ['Data', /^(postgres|postgresql|mysql|sqlite|mongodb|redis|kafka|snowflake|dbt|airflow|spark|elasticsearch|dynamodb|firebase|supabase)$/i],
  ['Cloud & DevOps', /^(aws|gcp|azure|azure devops|kubernetes|docker|terraform|linux|bazel|ci\/cd|github actions|vercel|netlify|cloudflare)$/i],
  ['Testing', /^(jest|cypress|playwright|vitest|mocha|selenium|react testing library|testing library)$/i],
  ['Practices', /^(agile|scrum|lean|kanban|tdd|code review|code reviews)$/i],
];
function skillGroups(list) {
  const groups = new Map();
  for (const skill of list) {
    const g = SKILL_GROUPS.find(([, re]) => re.test(skill.trim()))?.[0] || 'Other';
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(skill.trim());
  }
  return [...SKILL_GROUPS.map(([g]) => g), 'Other'].filter((g) => groups.has(g)).map((g) => [g, groups.get(g)]);
}

const DATES = /\s*\(([^()]*\b(?:19|20)\d{2}\b[^()]*|[^()]*(?:present|current)[^()]*|\s*\d+\+?\s*(?:years?|yrs?|months?|mos?)\s*)\)\s*$/i;
/** "Title — Company (2019 – present)" → { title, org, when }; a line without " — " is all title. */
function splitHeading(t) {
  const when = t.match(DATES)?.[1] || '';
  const rest = when ? t.replace(DATES, '') : t;
  const [title, ...org] = rest.split(/\s+[—–-]\s+/);
  return { title: title.trim(), org: org.join(' - ').trim(), when };
}

/**
 * The light-markdown resume as a page, laid out like a classic resume: name and contact details centered, one
 * per line; the summary on its own; "Company - Title" with the dates on the right, square bullets under it;
 * degree in bold with the school beneath; skills grouped by kind.
 */
export function resumeHtml(md) {
  const lines = String(md).split('\n').map((l) => l.trimEnd());
  let html = '';
  let inList = false;
  let section = '';
  const closeList = () => {
    if (inList) html += '</ul>';
    inList = false;
  };
  lines.forEach((line, i) => {
    if (!line.trim()) return closeList();
    if (i === 0 && line.startsWith('# ')) return (html += `<header><div class="name">${esc(line.slice(2))}</div>`);
    if (i === 1 && !line.startsWith('#')) return (html += `${line.split(/\s+·\s+|\s+\|\s+/).map((c) => `<div class="contact">${esc(c)}</div>`).join('')}</header>`);
    if (i === 1) html += '</header>';
    if (line.startsWith('## ')) {
      closeList();
      section = line.slice(3).trim().toLowerCase();
      if (section !== 'summary') html += `<h2>${esc(line.slice(3))}</h2>`;
    } else if (line.startsWith('### ')) {
      closeList();
      const { title, org, when } = splitHeading(line.slice(4));
      if (section === 'education') {
        html += `<div class="entry school"><div class="line"><b>${esc(title)}</b>${when ? `<span class="when">${esc(when)}</span>` : ''}</div>${org ? `<div>${esc(org)}</div>` : ''}</div>`;
      } else {
        const what = org ? `<b>${esc(org)}</b> - ${esc(title)}` : `<b>${esc(title)}</b>`;
        html += `<div class="entry"><div class="line"><span>${what}</span>${when ? `<span class="when">${esc(when)}</span>` : ''}</div></div>`;
      }
    } else if (/^[-•*] /.test(line)) {
      if (!inList) (html += '<ul>'), (inList = true);
      html += `<li>${esc(line.slice(2))}</li>`;
    } else {
      closeList();
      if (section === 'skills') {
        const list = line.split(/\s*,\s*/).filter(Boolean);
        html += `<div class="skills">${skillGroups(list).map(([g, xs]) => `<div><b>${esc(g)}</b>: ${xs.map(esc).join(', ')}</div>`).join('')}</div>`;
      } else html += `<p class="${section === 'summary' ? 'summary' : 'entry'}">${esc(line)}</p>`;
    }
  });
  closeList();
  if (!/<\/header>/.test(html) && /<header>/.test(html)) html += '</header>';
  return `<!doctype html><html><head><meta charset="utf-8"><style>
    @page { size: Letter; margin: 0.75in 0.8in; }
    body { font: 10.5pt/1.45 Calibri, Carlito, 'Liberation Sans', Arial, sans-serif; color: #4a4a4a; }
    header { text-align: center; margin-bottom: 14pt; }
    .name { font-size: 13pt; font-weight: bold; color: #3d3d3d; margin-bottom: 3pt; }
    .contact { font-size: 9.5pt; font-weight: bold; color: #4a4a4a; line-height: 1.5; }
    .summary { margin: 0 0 14pt; }
    h2 { font-size: 13.5pt; font-weight: 600; color: #3d3d3d; margin: 14pt 0 3pt; }
    .entry { margin: 0 0 0 16pt; }
    .entry + ul + .entry, ul + .entry { margin-top: 10pt; }
    .line { display: flex; justify-content: space-between; gap: 16pt; color: #3d3d3d; }
    .line b { color: #3d3d3d; }
    .when { font-weight: bold; white-space: nowrap; }
    .school .line + div { color: #4a4a4a; }
    p.entry { margin-bottom: 4pt; }
    ul { margin: 2pt 0 0 34pt; padding: 0; list-style: none; }
    li { margin: 0 0 2pt; padding-left: 9pt; text-indent: -9pt; }
    li::before { content: '▪'; display: inline-block; width: 9pt; text-indent: 0; font-size: 8pt; vertical-align: 1pt; }
    .skills { margin-left: 16pt; }
    .skills div { margin-bottom: 1pt; }
  </style></head><body>${html}</body></html>`;
}

export function letterHtml(text) {
  const paras = String(text)
    .split(/\n{2,}/)
    .map((p) => `<p>${esc(p).replace(/\n/g, '<br>')}</p>`)
    .join('');
  return `<!doctype html><html><head><meta charset="utf-8"><style>
    @page { size: Letter; margin: 1in; }
    body { font: 11pt/1.5 Georgia, serif; color: #111; }
    p { margin: 0 0 11pt; }
  </style></head><body>${paras}</body></html>`;
}

// Which labelled skills line each group belongs on ("Languages: …", "Cloud Services: …").
const GROUP_LABEL = {
  Languages: /language/i,
  Frameworks: /framework|librar/i,
  Data: /data|database|storage/i,
  'Cloud & DevOps': /cloud|devops|infra|platform|deploy/i,
  Testing: /test|qa\b/i,
  Practices: /sdlc|practice|method|process/i,
};
const NOT_SKILLS = /soft|interpersonal|interest|hobb|certif|award|honou?r|spoken/i;
const GENERAL_LABEL = /skill|technical|tech|tool|stack|competenc|expertise/i;

/**
 * Puts skills the developer ticked onto their resume's skills lines, in the PDF's own lines (units from
 * extractUnits): each on the line its group belongs to ("Kafka" on "Data: …"), else a general skills line, else
 * the longest comma list, and only where the line has room. Returns { rewrites: {unitId: text}, placed: {unitId:
 * [skills]}, left: [skills with no room] }. Skills already on the resume are skipped.
 */
export function addSkillsToUnits(units, skills) {
  const label = (u) => (u.text.match(/^([A-Za-z][\w &/+-]{0,30}):\s/) || [])[1] || '';
  // Skills lines: a comma list, or a labelled line even with one item ("Databases: MongoDB")
  const lists = units.filter((u) => !u.locked && u.kind === 'list' && ((u.text.match(/,/g) || []).length >= 1 || label(u)) && !NOT_SKILLS.test(label(u)));
  const all = units.map((u) => u.text.toLowerCase()).join('\n');
  const text = Object.fromEntries(lists.map((u) => [u.id, u.text.replace(/[\s,.;]+$/, '')]));
  const placed = {};
  const left = [];
  const onResume = (s) => new RegExp(`(^|[^a-z0-9+#.])${s.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^a-z0-9+#])`).test(all);
  for (const raw of skills) {
    const s = properSkill(raw);
    if (!s || onResume(s)) continue;
    const group = SKILL_GROUPS.find(([, re]) => re.test(s))?.[0];
    const fit = (u) => !u.max_chars || `${text[u.id]}, ${s}`.length <= u.max_chars;
    const byGroup = group ? lists.filter((u) => GROUP_LABEL[group].test(label(u))) : [];
    const general = lists.filter((u) => GENERAL_LABEL.test(label(u)) || !label(u));
    const longest = [...lists].sort((a, b) => (b.text.match(/,/g) || []).length - (a.text.match(/,/g) || []).length);
    // A skill of a known group never goes on another group's line ("Kafka" isn't a framework).
    const others = longest.filter((u) => !Object.values(GROUP_LABEL).some((re) => re.test(label(u))));
    // Then any other tech line: one for tools first, frameworks next, languages last (never a practices line).
    const tech = group === 'Practices' ? [] : longest.filter((u) => !/sdlc|practice|method|process/i.test(label(u)));
    const rank = (u) => (/language/i.test(label(u)) ? 2 : /framework|librar/i.test(label(u)) ? 1 : 0);
    const loose = [...tech].sort((a, b) => rank(a) - rank(b));
    const u = [...byGroup, ...general, ...others, ...loose].find(fit);
    if (!u) {
      left.push(s);
      continue;
    }
    text[u.id] = `${text[u.id]}, ${s}`;
    (placed[u.id] ||= []).push(s);
  }
  const rewrites = Object.fromEntries(Object.keys(placed).map((id) => [id, text[id]]));
  return { rewrites, placed, left };
}
