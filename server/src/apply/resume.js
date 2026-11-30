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
  return [`# ${p.name || 'Applicant'}`, [email, prettyPhone(p.phone), p.location, ...links].filter(Boolean).join(' · ')];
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
  if (unit.kind === 'list' && listItems(t) !== listItems(unit.text)) return 'changed the skills';
  return '';
}

export function resumeHtml(md) {
  const lines = String(md).split('\n');
  let html = '';
  let inList = false;
  let section = '';
  const closeList = () => {
    if (inList) html += '</ul>';
    inList = false;
  };
  lines.forEach((raw, i) => {
    const line = raw.trimEnd();
    if (!line.trim()) return closeList();
    if (line.startsWith('### ')) {
      closeList();
      // "Title — Company (2019 – present)": the dates go to the right.
      const m = line.slice(4).match(/^(.*?)\s*\(([^()]*\b(?:19|20)\d{2}\b[^()]*|[^()]*present[^()]*)\)\s*$/i);
      html += m ? `<h3><span>${esc(m[1])}</span><span class="when">${esc(m[2])}</span></h3>` : `<h3><span>${esc(line.slice(4))}</span></h3>`;
    } else if (line.startsWith('## ')) closeList(), (section = line.slice(3).toLowerCase()), (html += `<h2>${esc(line.slice(3))}</h2>`);
    else if (line.startsWith('# ')) closeList(), (html += `<h1>${esc(line.slice(2))}</h1>`);
    else if (/^[-•*] /.test(line)) {
      if (!inList) (html += '<ul>'), (inList = true);
      html += `<li>${esc(line.slice(2))}</li>`;
    } else {
      closeList();
      if (i === 1) html += `<p class="contact">${esc(line)}</p>`;
      else if (section === 'skills') html += `<p class="skills">${line.split(/\s*,\s*/).filter(Boolean).map((k) => `<span>${esc(k)}</span>`).join('')}</p>`;
      else html += `<p>${esc(line)}</p>`;
    }
  });
  closeList();
  return `<!doctype html><html><head><meta charset="utf-8"><style>
    @page { size: Letter; margin: 0.6in 0.65in; }
    body { font: 10pt/1.45 'Liberation Sans', Arial, Helvetica, sans-serif; color: #1d2329; }
    h1 { font-size: 22pt; line-height: 1.1; margin: 0 0 3pt; letter-spacing: -0.01em; color: #0f1418; }
    .contact { margin: 0 0 10pt; color: #4a5560; font-size: 9pt; }
    h2 { font-size: 8.5pt; text-transform: uppercase; letter-spacing: 0.12em; color: #2c5d4a; margin: 13pt 0 5pt; padding-bottom: 3pt; border-bottom: 1.2px solid #2c5d4a; }
    h3 { display: flex; justify-content: space-between; gap: 12pt; font-size: 10.5pt; margin: 8pt 0 2pt; color: #0f1418; }
    h3 .when { font-weight: normal; color: #4a5560; font-size: 9.5pt; white-space: nowrap; }
    p { margin: 0 0 5pt; }
    ul { margin: 2pt 0 5pt; padding-left: 13pt; }
    li { margin: 0 0 2.5pt; }
    li::marker { color: #2c5d4a; }
    .skills { display: flex; flex-wrap: wrap; gap: 4pt 5pt; }
    .skills span { border: 1px solid #c9d3cf; border-radius: 3pt; padding: 1pt 5pt; font-size: 9pt; }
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
