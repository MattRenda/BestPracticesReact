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

import { faithfulToSource, resumeHeader, prettyPhone, properSkill } from '../src/apply/resume.js';
import { tailorResumeFromText } from '../src/apply/ai.js';

const pdfTextSample = `Dana Dev dana@example.com 555 010 0000
Experience Developer State of California 2019 present Maintain a Node.js API serving 2M requests a day
Built React forms for a public site Education B.S. Computer Science Sac State 2017 Skills React Node.js Unity Postgres`;
const header = resumeHeader(profile, 'dana@example.com');
const fromPdf = `${header.join('\n')}
## Summary
Full-stack developer building React forms and Node.js APIs for public sites.
## Experience
### Developer — State of California (2019 – present)
- Built React forms for a public site
- Maintain a Node.js API serving 2M requests a day
## Education
### B.S. Computer Science — Sac State (2017)
## Skills
React, Postgres, Node.js, Unity`;

test('a resume rebuilt from the uploaded PDF must come from that PDF: no new numbers, tech, jobs or schools', () => {
  assert.ok(faithfulToSource(pdfTextSample, fromPdf));
  assert.equal(faithfulToSource(pdfTextSample, fromPdf.replace('2M requests', '3M requests')), false, 'changed number');
  assert.equal(faithfulToSource(pdfTextSample, fromPdf.replace('React, Postgres', 'React, TypeScript, Postgres')), false, 'added tech');
  assert.equal(faithfulToSource(pdfTextSample, fromPdf.replace('### Developer — State of California', '### Staff Engineer — Google')), false, 'invented job');
  assert.equal(faithfulToSource(pdfTextSample, `${header.join('\n')}\nJust a paragraph.`), false, 'not a resume');
});

test('tailorResumeFromText puts HireMe’s header on top and returns nothing when the check fails', async () => {
  let reply = fromPdf.split('\n').slice(2).join('\n');
  const srv = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ message: { role: 'assistant', content: reply } }));
    });
  });
  await new Promise((r) => srv.listen(0, r));
  const env = { OLLAMA_URL: `http://127.0.0.1:${srv.address().port}` };
  const text = pdfTextSample.repeat(2);
  const check = (m) => faithfulToSource(text, m);
  assert.equal(await tailorResumeFromText(env, text, header, job, check), fromPdf);
  reply = `# Someone Else\n${reply}`;
  assert.equal(await tailorResumeFromText(env, text, header, job, check), fromPdf, 'a name line from the model is dropped');
  reply = reply.replace('2M requests', '9M requests');
  assert.equal(await tailorResumeFromText(env, text, header, job, check), '');
  srv.close();
});

test('the resume spells phones and skills the usual way', () => {
  assert.equal(prettyPhone('9168354633'), '(916) 835-4633');
  assert.equal(prettyPhone('+1 916-835-4633'), '(916) 835-4633');
  assert.equal(properSkill('next.js'), 'Next.js');
  assert.equal(properSkill('typescript'), 'TypeScript');
  assert.equal(properSkill('Godot'), 'Godot');
});
