import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { tailorResume, tailoredResumeOk } from '../src/apply/ai.js';
import { profileResume } from '../src/apply/resume.js';

const profile = {
  name: 'Dana Dev',
  phone: '555-010-0000',
  location: 'Sacramento, CA',
  headline: 'Full-stack developer',
  bio: 'I build web apps and Chrome extensions.',
  experience: 'Developer — State of California (2019 – present)\n• Maintain a Node.js API serving 2M requests a day\n• Built React forms for a public site\n\nEducation\nB.S. Computer Science — Sac State (2017)',
  skills: 'React, Node.js, Unity, Postgres',
  links: {},
};
const original = profileResume(profile, 'dana@example.com');
const job = { company: 'Coast', title: 'Full-Stack Engineer', description: 'React, TypeScript and Postgres. 4-10 years.' };

const good = original
  .replace('Full-stack developer. I build web apps and Chrome extensions.', 'Full-stack developer who builds React and Node.js web apps, a fit for Coast’s product engineering.')
  .replace('- Maintain a Node.js API serving 2M requests a day\n- Built React forms for a public site', '- Built React forms for a public site\n- Maintain a Node.js API serving 2M requests a day')
  .replace('React, Node.js, Unity, Postgres', 'React, Postgres, Node.js, Unity');

test('a tailored resume that only reorders and re-emphasizes passes the fact check', () => {
  assert.ok(tailoredResumeOk(original, good));
});

test('a tailored resume that adds or changes a fact is rejected', () => {
  assert.equal(tailoredResumeOk(original, good.replace('React, Postgres, Node.js, Unity', 'React, Postgres, Node.js, Unity, TypeScript')), false, 'added a skill');
  assert.equal(tailoredResumeOk(original, good.replace('React, Postgres, Node.js, Unity', 'React, Postgres, Node.js')), false, 'dropped a skill');
  assert.equal(tailoredResumeOk(original, good.replace('### Developer — State of California', '### Senior Developer — State of California')), false, 'changed a title');
  assert.equal(tailoredResumeOk(original, good.replace('2M requests', '5M requests')), false, 'changed a number');
  assert.equal(tailoredResumeOk(original, good.replace('for Coast’s product engineering', 'with 10 years of experience')), false, 'invented a number');
  assert.equal(tailoredResumeOk(original, good.replace('- Built React forms for a public site\n', '')), false, 'dropped a bullet');
  assert.equal(tailoredResumeOk(original, good.replace('# Dana Dev', '# Dana D.')), false, 'changed the name');
});

test('tailorResume uses the model’s version when it passes, and the original when it doesn’t (or there is no model)', async () => {
  let reply = good;
  const srv = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ message: { role: 'assistant', content: reply } }));
    });
  });
  await new Promise((r) => srv.listen(0, r));
  const env = { OLLAMA_URL: `http://127.0.0.1:${srv.address().port}` };

  assert.deepEqual(await tailorResume(env, original, job), { md: good, tailored: true });
  reply = '```markdown\n' + good + '\n```';
  assert.deepEqual(await tailorResume(env, original, job), { md: good, tailored: true }, 'fences are stripped');
  reply = good.replace('React, Postgres, Node.js, Unity', 'React, Postgres, Node.js, Unity, TypeScript');
  assert.deepEqual(await tailorResume(env, original, job), { md: original, tailored: false });
  assert.deepEqual(await tailorResume({}, original, job), { md: original, tailored: false });
  srv.close();
});

import { checkUnitRewrite, hasJobLines, prettyPhone, properSkill, resumeHeader, resumeHtml, structuredOk } from '../src/apply/resume.js';
import { tailorUnits } from '../src/apply/ai.js';
import { applyRewrites, extractUnits, imageKind, pdfFromImage } from '../src/apply/pdf-tailor.js';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'resume-classic.pdf');
let pymupdf = true;
try {
  execFileSync(process.env.PYTHON || 'python3', ['-c', 'import pymupdf']);
} catch {
  pymupdf = false;
}
let ocr = pymupdf;
try {
  execFileSync('tesseract', ['--version']);
} catch {
  ocr = false;
}
const SCREENSHOT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'resume-screenshot.jpg');

test('a rewrite of one paragraph of their own resume goes in only if it adds nothing and fits', () => {
  const resumeText = 'Rebuilt legacy pages in React and TypeScript, cutting page load time by 40 percent. Skills React, TypeScript, Node.js, CSS';
  const bullet = { id: 'p0-8', kind: 'bullet', locked: false, max_chars: 100, text: 'Rebuilt legacy pages in React and TypeScript, cutting page load time by 40 percent.' };
  const skills = { id: 'p0-19', kind: 'list', locked: false, max_chars: 60, text: 'React, TypeScript, Node.js, CSS' };
  assert.equal(checkUnitRewrite(bullet, 'Cut page load time 40 percent by rebuilding legacy pages in React and TypeScript.', resumeText), '');
  assert.equal(checkUnitRewrite(bullet, 'Cut page load time 60 percent by rebuilding legacy pages in React.', resumeText), 'new number');
  assert.equal(checkUnitRewrite(bullet, 'Rebuilt legacy pages in React, TypeScript and GraphQL for 40 percent faster loads.', resumeText), 'new technology');
  assert.equal(checkUnitRewrite(bullet, 'x'.repeat(101), resumeText), 'too long');
  assert.equal(checkUnitRewrite(bullet, 'Rebuilt pages.', resumeText), 'too short');
  assert.equal(checkUnitRewrite({ ...bullet, locked: true }, bullet.text, resumeText), 'locked');
  assert.equal(checkUnitRewrite(skills, 'TypeScript, React, CSS, Node.js', resumeText), '');
  assert.equal(checkUnitRewrite(skills, 'TypeScript, React, Node.js', resumeText), '', 'dropping one the job doesn’t need is fine');
  assert.equal(checkUnitRewrite(skills, 'TypeScript, React, Node.js, Elm', resumeText), 'changed the skills', 'adding one that isn’t theirs isn’t');
});

test('their own PDF: names, contact, job lines and headings are locked; summary, bullets and skills can change', async (t) => {
  if (!pymupdf) return t.skip('PyMuPDF not installed');
  const { units, text } = await extractUnits(FIXTURE);
  const find = (s) => units.find((u) => u.text.startsWith(s));
  assert.ok(/MATTHEW RENDA/.test(text));
  for (const s of ['MATTHEW RENDA', 'Roseville, CA', 'Summary', 'Lead Software Engineer, State of California', '2017 – Present', 'B.S. Computer Science']) assert.equal(find(s)?.locked, true, s);
  assert.equal(find('Full-stack software engineer')?.kind, 'para');
  assert.equal(find('Rebuilt legacy pages')?.kind, 'bullet');
  assert.equal(find('React, TypeScript, JavaScript')?.kind, 'list');
  for (const s of ['Full-stack software engineer', 'Rebuilt legacy pages', 'React, TypeScript, JavaScript']) assert.equal(find(s).locked, false, s);
});

test('rewrites go into their own PDF in place: old wording removed from the text, new wording in, the rest untouched', async (t) => {
  if (!pymupdf) return t.skip('PyMuPDF not installed');
  const { units } = await extractUnits(FIXTURE);
  const id = (s) => units.find((u) => u.text.startsWith(s)).id;
  const out = path.join(mkdtempSync(path.join(tmpdir(), 'tailor-')), 'out.pdf');
  const r = await applyRewrites(FIXTURE, out, {
    [id('Full-stack software engineer')]: 'Full-stack engineer with 10+ years of experience building fast, public-facing React and Node.js applications. I care about clean interfaces and shipping work real people rely on.',
    [id('React, TypeScript, JavaScript')]: 'TypeScript, React, Next.js, Node.js, Postgres, JavaScript, CSS, Unity',
    [id('Lead Software Engineer')]: 'Staff Engineer, Google',
  });
  assert.equal(r.applied.length, 2);
  assert.deepEqual(r.skipped.map((x) => x.reason), ['locked']);
  const after = (await extractUnits(out)).text.replace(/\s+/g, ' ');
  assert.ok(after.includes('fast, public-facing React and Node.js applications'));
  assert.ok(!after.includes('building public-facing web applications'), 'the old summary is gone from the text, not just covered');
  assert.ok(after.includes('TypeScript, React, Next.js, Node.js, Postgres'));
  assert.ok(after.includes('Lead Software Engineer, State of California') && !after.includes('Google'));
});

test('tailorUnits asks only about paragraphs it may change and keeps answers for real ids', async () => {
  const units = [
    { id: 'p0-0', kind: 'para', locked: true, text: 'MATTHEW RENDA' },
    { id: 'p0-3', kind: 'para', locked: false, max_chars: 200, text: 'Full-stack engineer.' },
  ];
  let asked = '';
  const srv = createServer((req, res) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      asked = JSON.parse(b).messages.at(-1).content;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ message: { role: 'assistant', content: 'Here you go: {"p0-3": "Full-stack React engineer.", "p9-9": "nope"}' } }));
    });
  });
  await new Promise((r) => srv.listen(0, r));
  const out = await tailorUnits({ OLLAMA_URL: `http://127.0.0.1:${srv.address().port}` }, units, job);
  assert.deepEqual(out, { 'p0-3': 'Full-stack React engineer.' });
  assert.match(asked, /\[p0-0\] LOCKED: MATTHEW RENDA/);
  assert.match(asked, /\[p0-3\] para, max 200 characters/);
  assert.deepEqual(await tailorUnits({}, units, job), {});
  srv.close();
});

test('the resume spells phones and skills the usual way', () => {
  assert.equal(prettyPhone('9168354633'), '(916) 835-4633');
  assert.equal(prettyPhone('+1 916-835-4633'), '(916) 835-4633');
  assert.equal(properSkill('next.js'), 'Next.js');
  assert.equal(properSkill('typescript'), 'TypeScript');
  assert.equal(properSkill('Godot'), 'Godot');
});

test('an application gets their own PDF reworded in place, with a picture; a failed check leaves it as uploaded', async (t) => {
  if (!pymupdf) return t.skip('PyMuPDF not installed');
  const { openDb } = await import('../src/db.js');
  const { createApplier } = await import('../src/apply/agent.js');
  const { copyFileSync } = await import('node:fs');
  const { units } = await extractUnits(FIXTURE);
  const summary = units.find((u) => u.text.startsWith('Full-stack software engineer')).id;
  let reply = { [summary]: 'Full-stack engineer with 10+ years of experience building fast, public-facing React and Node.js applications. I care about clean interfaces and shipping work real people rely on.' };
  const srv = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ message: { role: 'assistant', content: JSON.stringify(reply) } }));
    });
  });
  await new Promise((r) => srv.listen(0, r));
  const dataDir = mkdtempSync(path.join(tmpdir(), 'hireme-own-'));
  const applier = createApplier(openDb(':memory:'), { dataDir, autoStart: false, env: { OLLAMA_URL: `http://127.0.0.1:${srv.address().port}` }, log: { info() {}, warn() {}, error() {} } });
  copyFileSync(FIXTURE, path.join(applier.resumesDir, 'own.pdf'));
  const p = { name: 'Matthew Renda', email: 'm@example.com', resume_file: 'own.pdf', resume_name: 'Matthew_Renda_Resume.pdf', skills: 'React', links: {} };

  const r = await applier.resumeFor(p, job);
  assert.equal(r.tailored, true);
  assert.equal(r.name, 'Matthew_Renda_Resume.pdf', 'keeps their file name');
  assert.ok(r.preview?.length > 1000, 'a picture of it');
  const out = path.join(dataDir, 'check.pdf');
  (await import('node:fs')).writeFileSync(out, r.buffer);
  assert.ok((await extractUnits(out)).text.includes('fast, public-facing React and Node.js'));

  reply = { [summary]: 'Full-stack engineer with 15 years building React apps.' }; // a number that isn't theirs
  const same = await applier.resumeFor(p, job);
  assert.equal(same.tailored, undefined);
  assert.ok(same.preview?.length > 1000, 'their PDF as uploaded, still with a picture');
  assert.equal(Buffer.compare(same.buffer, (await import('node:fs')).readFileSync(FIXTURE)), 0);
  await applier.stop();
  srv.close();
});

test('a screenshot of a resume becomes a PDF of the page (phone bars and buttons cropped off) with readable text, never reworded', async (t) => {
  if (!ocr) return t.skip('PyMuPDF or Tesseract not installed');
  const fs = await import('node:fs');
  assert.equal(imageKind(fs.readFileSync(SCREENSHOT)), 'jpg');
  assert.equal(imageKind(Buffer.from('%PDF-1.4 xxxxxxxx')), '');
  const out = path.join(mkdtempSync(path.join(tmpdir(), 'img-')), 'r.pdf');
  await pdfFromImage(SCREENSHOT, out);
  const { units, text } = await extractUnits(out);
  assert.match(text, /MATTHEW RENDA/);
  assert.match(text, /Lead Software Engineer/);
  assert.doesNotMatch(text, /11:42|24%/, 'the phone status bar is cropped off');
  assert.ok(units.length > 5);
  assert.ok(units.every((u) => u.locked), 'an image can’t be reworded in place');
});

test('the built-in resume is laid out like a classic resume: Company - Title with dates, degree over school, grouped skills', () => {
  const html = resumeHtml(`# Matthew J Renda
Sacramento CA · (916) 835-4633 · m@example.com
## Summary
Senior developer.
## Experience
### Lead React Engineer — CA Dept of Technology (3/4/2020 - 7/14/2022)
- Technical lead, running weekly Q/A meetings.
### Startup Lead — Fizld (8+ years)
## Education
### Bachelor of Science in Computer Science — California State University, Sacramento
## Skills
React, Express, JavaScript, AWS, Jest, Agile, Godot`);
  assert.match(html, /<b>Fizld<\/b> - Startup Lead<\/span><span class="when">8\+ years<\/span>/, 'a length counts as dates');
  assert.match(html, /<div class="name">Matthew J Renda<\/div><div class="contact">Sacramento CA<\/div><div class="contact">\(916\) 835-4633<\/div>/);
  assert.doesNotMatch(html, /<h2>Summary<\/h2>/, 'the summary has no heading');
  assert.match(html, /<b>CA Dept of Technology<\/b> - Lead React Engineer<\/span><span class="when">3\/4\/2020 - 7\/14\/2022<\/span>/);
  assert.match(html, /<b>Bachelor of Science in Computer Science<\/b><\/div><div>California State University, Sacramento<\/div>/);
  assert.match(html, /<b>Languages<\/b>: JavaScript<\/div><div><b>Frameworks<\/b>: React, Express<\/div><div><b>Cloud &amp; DevOps<\/b>: AWS<\/div><div><b>Testing<\/b>: Jest<\/div><div><b>Practices<\/b>: Agile<\/div><div><b>Other<\/b>: Godot/);
});

const thin = {
  name: 'Matthew Renda', email: 'm@example.com', phone: '9168354633', location: 'Roseville, CA', links: {},
  headline: 'Software engineer · React, TypeScript, JavaScript',
  bio: "Been developing for 10+ years, bachelor's in computer science, love creating and finding new ways to ship beautiful work in a streamlined fashion",
  experience: 'Working for the state of California for over 8 years as a lead software engineer, led a private sector startup called fizld for website building before that',
  skills: 'react, typescript, javascript, next.js, node.js, css',
};
const organized = `## Summary
Lead software engineer with 10+ years of development experience and a bachelor's in computer science. Works across React, TypeScript, JavaScript, Next.js and Node.js, building web applications for the State of California. Driven by finding new ways to ship beautiful work in a streamlined fashion.
## Experience
### Lead Software Engineer — State of California (8+ years)
- Lead software engineering work on web applications for the State of California.
- Build front ends with React, TypeScript and Next.js, and back-end services with Node.js.
- Guide engineering decisions and help the team ship polished, reliable work.
### Startup Lead — Fizld
- Led Fizld, a private sector startup building websites for its customers.
- Built website features with JavaScript and CSS.
## Education
### Bachelor's Degree in Computer Science`;

test('a thin profile organized into a resume must only use what they wrote', () => {
  const source = [thin.headline, thin.bio, thin.experience].join('\n');
  const md = `${resumeHeader(thin, thin.email).join('\n')}\n${organized}\n## Skills\nReact, TypeScript, JavaScript, Next.js, Node.js, CSS`;
  assert.equal(hasJobLines(thin.experience), false);
  assert.equal(hasJobLines('Lead Engineer — Acme (2019 – present)\n• Built things'), true);
  assert.ok(structuredOk(source, md, thin.skills));
  const bad = {
    'a team size': md.replace('help the team ship', 'lead a team of 12 engineers to ship'),
    'a product': md.replace('Built website features', 'Launched the DMV Online Portal and built website features'),
    'an employer': md.replace('State of California (8+ years)', 'Google (8+ years)'),
    'a title': md.replace('### Startup Lead — Fizld', '### Founder and CEO — Fizld'),
    'a number': md.replace('(8+ years)', '(12+ years)'),
    'a technology': md.replace('back-end services with Node.js', 'back-end services with Node.js and Kubernetes'),
    'a school': md.replace("Bachelor's Degree in Computer Science", "Bachelor's Degree in Computer Science — Stanford University"),
    'a skill': md.replace('Node.js, CSS', 'Node.js, CSS, Python'),
  };
  for (const [what, v] of Object.entries(bad)) assert.equal(structuredOk(source, v, thin.skills), false, what);
});

test('the built-in resume for a thin profile is organized by the AI when it passes the check, and done once', { timeout: 90_000 }, async (t) => {
  const chrome = process.env.CHROME_PATH || ['/usr/bin/google-chrome', '/opt/google/chrome/chrome'].find((f) => existsSync(f));
  if (!chrome) return t.skip('no browser to render the PDF');
  const { openDb } = await import('../src/db.js');
  const { createApplier } = await import('../src/apply/agent.js');
  let calls = 0;
  let reply = organized;
  const srv = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      calls++;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ message: { role: 'assistant', content: reply } }));
    });
  });
  await new Promise((r) => srv.listen(0, r));
  const applier = createApplier(openDb(':memory:'), { dataDir: mkdtempSync(path.join(tmpdir(), 'hireme-thin-')), autoStart: false, env: { OLLAMA_URL: `http://127.0.0.1:${srv.address().port}`, CHROME_PATH: chrome }, log: { info() {}, warn() {}, error() {} } });
  const r = await applier.resumeFor({ ...thin, user_id: 1 });
  assert.ok(r.buffer.length > 1000);
  assert.equal(calls, 1);
  await applier.resumeFor({ ...thin, user_id: 1 });
  assert.equal(calls, 1, 'organized once per profile, not on every application');
  reply = organized.replace('Startup Lead — Fizld', 'Founder and CEO — Fizld');
  await applier.resumeFor({ ...thin, user_id: 2 });
  assert.equal(calls, 2);
  await applier.stop();
  srv.close();
});

test('a skills line may take skills from their own list and drop ones the job doesn’t need, nothing else', () => {
  const resumeText = 'Skills React, TypeScript, Node.js, CSS, Unity';
  const skills = { id: 'p0-19', kind: 'list', locked: false, max_chars: 80, text: 'React, TypeScript, Node.js, CSS, Unity' };
  assert.equal(checkUnitRewrite(skills, 'TypeScript, React, Node.js, AWS', resumeText, 'React, TypeScript, Node.js, CSS, Unity, AWS'), '', 'AWS is on their profile (they confirmed it)');
  assert.equal(checkUnitRewrite(skills, 'TypeScript, React, Node.js, Kubernetes', resumeText, 'React, TypeScript, Node.js, CSS, Unity, AWS'), 'new technology');
  assert.notEqual(checkUnitRewrite(skills, 'TypeScript, React', resumeText, ''), '', 'keeps at least a few');
  assert.equal(checkUnitRewrite(skills, 'React, TypeScript, Node.js, CSS, Unity, GameMaker', resumeText, ''), 'changed the skills', 'nothing that isn’t theirs');
});

const LABELS = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'resume-labels.pdf');
test('“Label: items” lines stay one per line with their label; a bullet mark typed into the text stays', async (t) => {
  if (!pymupdf) return t.skip('PyMuPDF not installed');
  const { units } = await extractUnits(LABELS);
  const u = (s) => units.find((x) => x.text.startsWith(s));
  assert.equal(u('Languages:').text, 'Languages: Python, JavaScript, Node.js, HTML/CSS', 'its own line, not run into the next');
  assert.equal(u('Frameworks:').kind, 'list');
  assert.equal(u('Fizld is a SaaS').kind, 'bullet');
  assert.ok(!u('Fizld is a SaaS').text.startsWith('▪'));
  const out = path.join(mkdtempSync(path.join(tmpdir(), 'labels-')), 'out.pdf');
  const r = await applyRewrites(LABELS, out, {
    [u('Languages:').id]: 'Languages: JavaScript, Node.js, Python, HTML/CSS, TypeScript',
    [u('Frameworks:').id]: 'Tools: React, Redux',
    [u('Fizld is a SaaS').id]: 'Fizld is a SaaS company. Using AWS and Azure, it offered customers high quality, scalable services at low cost and low maintenance.',
  });
  assert.deepEqual(r.skipped.map((x) => x.reason), ['changed the label']);
  const after = await extractUnits(out);
  const lines = after.text.split('\n');
  assert.ok(lines.some((l) => /^Languages\s*:\s*JavaScript, Node\.js, Python, HTML\/CSS, TypeScript$/.test(l.trim())), 'label kept, items changed, on one line');
  assert.ok(lines.some((l) => /^Frameworks\s*:\s*React, Redux, Express, React Native$/.test(l.trim())), 'a rewrite that changed the label is skipped');
  assert.match(after.text, /▪\s*Fizld is a SaaS company\. Using AWS/, 'the bullet mark stays');
});

test('ticked skills go on the skills line they belong on, only where there is room, never twice', async (t) => {
  const { extractUnits } = await import('../src/apply/pdf-tailor.js');
  const { addSkillsToUnits } = await import('../src/apply/resume.js');
  let units;
  try {
    ({ units } = await extractUnits(LABELS));
  } catch (e) {
    return t.skip(`no PDF tools: ${e.message}`);
  }
  const r = addSkillsToUnits(units, ['Go', 'Kubernetes', 'react', 'GraphQL', 'Kafka']);
  const line = (start) => Object.values(r.rewrites).find((x) => x.startsWith(start)) || '';
  assert.match(line('Languages:'), /, Go$/);
  assert.match(line('Cloud Services:'), /Kubernetes/);
  assert.match(line('Databases:'), /MongoDB, Kafka$/, 'a data tool goes on the data line, even a one-item one');
  assert.match(line('Frameworks:'), /GraphQL/);
  assert.ok(Object.values(r.rewrites).every((x) => !/, React(,|$)/.test(x)), 'React is already on it');
  assert.ok(!Object.values(r.rewrites).some((x) => x.startsWith('SDLC')));
  for (const [id, text] of Object.entries(r.rewrites)) assert.ok(text.length <= units.find((u) => u.id === id).max_chars);
  const tight = addSkillsToUnits(units, Array.from({ length: 80 }, (_, i) => `Tool${i}`));
  assert.ok(tight.left.length > 0, 'what doesn’t fit is left off, not squeezed');
});

test('the posting’s skills that are on their profile go onto their own resume’s skills lines (no model needed)', async (t) => {
  if (!pymupdf) return t.skip('PyMuPDF not installed');
  const { openDb } = await import('../src/db.js');
  const { createApplier } = await import('../src/apply/agent.js');
  const { copyFileSync, writeFileSync } = await import('node:fs');
  const dataDir = mkdtempSync(path.join(tmpdir(), 'hireme-jobskills-'));
  const applier = createApplier(openDb(':memory:'), { dataDir, autoStart: false, env: {}, log: { info() {}, warn() {}, error() {} } });
  copyFileSync(LABELS, path.join(applier.resumesDir, 'own.pdf'));
  const p = { name: 'Matthew J Renda', email: 'm@example.com', resume_file: 'own.pdf', skills: 'React, Python, Kafka, Go', links: {} };
  const posting = { company: 'Acme', title: 'Backend Engineer', description: 'We use Go, Kafka, Kubernetes and Python.' };
  const r = await applier.resumeFor(p, posting);
  const out = path.join(dataDir, 'check.pdf');
  writeFileSync(out, r.buffer);
  const text = (await extractUnits(out)).text;
  assert.match(text, /HTML\/CSS, Go/, 'Go on the Languages line');
  assert.match(text, /MongoDB, Kafka/, 'Kafka on the Databases line');
  assert.doesNotMatch(text, /Kubernetes/, 'not on their profile: not added');
  assert.equal(r.tailored, true);
});
