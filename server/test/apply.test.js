// End-to-end: HireMe applies for a developer to a local Greenhouse-style form in a real headless browser.
// Skips when no browser is available (set CHROME_PATH, or run `npx playwright install chromium`).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { mkdtempSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/app.js';
import { openDb } from '../src/db.js';
import { FACTUAL } from '../src/apply/ai.js';
import { profileResume } from '../src/apply/resume.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const env = { CHROME_PATH: process.env.CHROME_PATH || (existsSync('/opt/google/chrome/chrome') ? '/opt/google/chrome/chrome' : '') }; // no ANTHROPIC_API_KEY: templates only

let site, siteBase, server, base, app, db, applier;
const submissions = [];
const picked = []; // places chosen in the type-ahead test page
let cookiesDeclined = false;
let browserOk = true;

before(async () => {
  const s = express();
  s.use(express.json());
  s.get('/job', (_req, res) => res.sendFile(path.join(here, 'fixtures/apply.html')));
  s.get('/ashby', (_req, res) => res.sendFile(path.join(here, 'fixtures/ashby.html')));
  s.get('/gh-attach', (_req, res) => res.sendFile(path.join(here, 'fixtures/greenhouse-attach.html')));
  s.get('/typeahead', (_req, res) => res.sendFile(path.join(here, 'fixtures/typeahead.html')));
  s.get('/slow-submit', (_req, res) => res.sendFile(path.join(here, 'fixtures/slow-submit.html')));
  s.get('/workable', (_req, res) => res.sendFile(path.join(here, 'fixtures/workable.html')));
  s.get('/cookies-declined', (_req, res) => ((cookiesDeclined = true), res.end()));
  s.get('/slow-done', (_req, res) => res.end());
  s.get('/picked', (req, res) => (picked.push(String(req.query.v)), res.end()));
  // A stand-in for a real check: tapping it tells the page it passed (the page then removes it)
  s.get('/recaptcha/api2/anchor', (_req, res) =>
    res.send('<body style="margin:0"><div id="recaptcha-anchor" aria-checked="false" style="height:80px;cursor:pointer" onclick="this.setAttribute(\'aria-checked\', \'true\'); this.textContent = \'✓\'; parent.postMessage(\'hireme-test-solved\', \'*\')">I am not a robot</div></body>'),
  );
  s.get('/recaptcha/api2/bframe', (_req, res) => res.send('<body>challenge</body>'));
  s.post('/submit', (req, res) => (submissions.push(req.body), res.json({ ok: true })));
  s.get('/thanks', (_req, res) => res.send('<h1>Thank you for applying!</h1>'));
  site = s.listen(0);
  await new Promise((r) => site.once('listening', r));
  siteBase = `http://127.0.0.1:${site.address().port}`;

  db = openDb(':memory:');
  db.prepare("INSERT INTO settings (key, value) VALUES ('form_ats', '[\"other\"]')").run(); // the test form counts as "other"
  app = createApp(db, {
    mailer: { configured: false, send: async () => {} },
    log: { info() {}, warn() {}, error() {} },
    ipLimit: 1000,
    dataDir: mkdtempSync(path.join(tmpdir(), 'hireme-')),
    applierOptions: { env, autoStart: false, gapMs: 0 },
  });
  applier = app.locals.applier;
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}/api`;

  // An imported (listed) startup whose application form is the local mock
  const sid = db.prepare("INSERT INTO startups (name, website, domain, headcount, source, status) VALUES ('Acme', 'https://acme.example', 'acme.example', 8, 'yc', 'listed')").run().lastInsertRowid;
  for (const q of ['', '?captcha=1', '?extra=1', '?extra=1&b=1', '?invisible=1', '?office=1', '?captcha=2', '?wipe=1'])
    db.prepare("INSERT INTO roles (startup_id, source, external_id, title, description, apply_url, skills) VALUES (?, 'ats', ?, ?, 'React and Node at Acme.', ?, 'React')").run(sid, `ashby:${q || 'main'}`, `Senior React Engineer${q ? ` ${q}` : ''}`, `${siteBase}/job${q}`);
  db.prepare("INSERT INTO roles (startup_id, source, external_id, title, description, apply_url, skills) VALUES (?, 'ats', 'ashby:form', 'Senior Engineer (form)', 'React and Node at Acme.', ?, 'React')").run(sid, `${siteBase}/ashby`);
  db.prepare("INSERT INTO roles (startup_id, source, external_id, title, description, apply_url, skills) VALUES (?, 'ats', 'ashby:ppa', 'Senior Engineer (ppa)', 'React and Node at Acme.', ?, 'React')").run(sid, `${siteBase}/ashby?ppa=1`);
  for (const q of ['chile', 'typeform', 'inline', 'date', 'transcript'])
    db.prepare("INSERT INTO roles (startup_id, source, external_id, title, description, apply_url, skills) VALUES (?, 'ats', ?, ?, 'React and Node at Acme.', ?, 'React')").run(sid, `ashby:${q}`, `Senior Engineer (${q})`, `${siteBase}/ashby?${q}=1`);
  db.prepare("INSERT INTO roles (startup_id, source, external_id, title, description, location, apply_url, skills) VALUES (?, 'ats', 'ashby:latam', 'Software Engineer - Latam', 'React and Node at Acme.', 'Remote', ?, 'React')").run(sid, `${siteBase}/ashby`);

  try {
    await applier.testRun(`${siteBase}/thanks`, { company: 'x', title: 'y' });
  } catch {
    browserOk = false;
  }
});
after(async () => {
  await applier?.stop();
  server?.close();
  site?.close();
});

function client() {
  let cookie = '';
  const req = async (method, p, body) => {
    const res = await fetch(base + p, {
      method,
      headers: { ...(method !== 'GET' ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}) },
      body: method !== 'GET' ? JSON.stringify(body ?? {}) : undefined,
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const type = res.headers.get('content-type') || '';
    return { status: res.status, body: res.status === 204 ? null : type.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer()) };
  };
  return {
    req,
    async signIn(email) {
      const r = await req('POST', '/auth/start', { email, intent: 'dev' });
      await req('POST', '/auth/verify', { token: r.body.devLink.split('/signin/')[1] });
    },
  };
}

const PROFILE = {
  name: 'Matt Renda', headline: 'Senior full-stack engineer', skills: 'React, Node.js', location: 'Sacramento, CA', years: 10,
  experience: 'Senior Software Engineer — CA DMV (2022 – present)\n• Rebuilt legacy apps in React', links: { linkedin: 'https://linkedin.com/in/matt' },
};
const roleId = (q) => db.prepare('SELECT id FROM roles WHERE external_id = ?').get(`ashby:${q}`).id;

test('helpers: factual questions are never drafted; resume comes from the profile', () => {
  for (const q of ['Are you legally authorized to work in the US?', 'Will you require visa sponsorship?', 'What are your salary expectations?', 'When can you start?', 'Can you work onsite in SF 3 days a week?', 'Gender'])
    assert.ok(FACTUAL.test(q), q);
  for (const q of ['Why do you want to work at Acme?', 'Tell us about a project you are proud of']) assert.ok(!FACTUAL.test(q), q);
  const md = profileResume({ ...PROFILE, phone: '916-555-0100', bio: 'I ship.' }, 'matt@example.com');
  assert.match(md, /^# Matt Renda\nSacramento, CA · \(916\) 555-0100 · matt@example.com/);
  assert.match(md, /### Senior Software Engineer — CA DMV/);
  assert.match(md, /- Rebuilt legacy apps in React/);
});

test('a right swipe without application details waits instead of applying', async () => {
  const dev = client();
  await dev.signIn('early@example.com');
  await dev.req('PUT', '/profile', PROFILE);
  const r = (await dev.req('POST', `/deck/${roleId('main')}`, { liked: true })).body;
  assert.equal(r.application, null);
  assert.equal(r.waiting, 'profile');
  assert.deepEqual((await dev.req('GET', '/profile')).body.applyMissing.sort(), ['needs_sponsorship', 'phone', 'us_citizen', 'work_authorized']);
  assert.equal((await dev.req('POST', '/applications', { roleId: roleId('main') })).status, 400, 'still missing details');
});

test('HireMe fills, uploads, answers and submits the form for the developer', async (t) => {
  if (!browserOk) return t.skip('no browser available');
  const dev = client();
  await dev.signIn('matt@example.com');
  await dev.req('PUT', '/profile', { ...PROFILE, phone: '916-555-0100', work_authorized: 'yes', needs_sponsorship: 'no', us_citizen: 'yes' });
  // Upload a resume PDF
  const pdf = Buffer.from('%PDF-1.4\n' + 'x'.repeat(200));
  assert.equal((await dev.req('POST', '/profile/resume', { name: 'Matt Renda Resume.pdf', data: pdf.toString('base64') })).status, 200);
  assert.equal((await dev.req('POST', '/profile/resume', { name: 'x.pdf', data: Buffer.from('not a pdf').toString('base64') })).status, 400);

  // Swiping right is the go-ahead: it queues straight away
  const swipe = (await dev.req('POST', `/deck/${roleId('main')}`, { liked: true })).body;
  assert.equal(swipe.application.state, 'queued');
  await applier.tick();

  const list = (await dev.req('GET', '/applications')).body;
  const a = list.find((x) => x.role_id === roleId('main'));
  assert.equal(a.state, 'submitted', `${a.state}: ${a.error}`);
  const s = submissions.at(-1);
  assert.equal(s.first_name, 'Matt');
  assert.equal(s.last_name, 'Renda');
  assert.equal(s.email, 'matt@example.com');
  assert.equal(s.phone, '916-555-0100');
  assert.equal(s['urls[LinkedIn]'], 'https://linkedin.com/in/matt');
  assert.equal(s.auth, '1');
  assert.equal(s.sponsor, 'no');
  assert.equal(s.gender, "I don't wish to answer");
  assert.match(s.why, /Acme/, 'open question drafted (template without an API key)');
  assert.equal(s.consent, 'on');
  assert.equal(s.resume.name, 'Matt Renda Resume.pdf');
  assert.ok(a.answers.some((x) => /why/i.test(x.question) && x.source === 'drafted'), 'what was sent is recorded');
  assert.match(a.cover_note, /Acme/);
  assert.equal((await dev.req('GET', `/applications/${a.id}/screenshot`)).status, 200);
  // The resume that went out is kept with the application: their uploaded PDF here (no model, so not tailored)
  assert.equal(a.has_resume, true);
  assert.equal(a.has_resume_shot, false);
  assert.equal((await dev.req('GET', `/applications/${a.id}/resume`)).status, 200);
  assert.equal((await dev.req('GET', `/applications/${a.id}/resume-shot`)).status, 404);

  // Later yeses apply right away
  const r2 = (await dev.req('POST', `/deck/${roleId('?captcha=1')}`, { liked: true })).body;
  assert.equal(r2.application.state, 'queued');
});

test('A CAPTCHA fails quietly; unanswerable questions come back to the developer; answers are saved and reused', async (t) => {
  if (!browserOk) return t.skip('no browser available');
  const dev = client();
  await dev.signIn('matt@example.com');
  const before = submissions.length;
  await applier.tick(); // the CAPTCHA one queued in the last test
  let list = (await dev.req('GET', '/applications')).body;
  const cap = list.find((x) => x.role_id === roleId('?captcha=1'));
  assert.equal(cap.state, 'failed');
  assert.match(cap.error, /human/);
  assert.equal(submissions.length, before, 'nothing submitted');
  assert.equal((await dev.req('GET', '/me')).body.counts.needsYou, 0, 'a failure is not a to-do');
  assert.equal((await dev.req('POST', `/applications/${cap.id}/self`)).status, 204);

  // A required question HireMe can't answer
  await dev.req('POST', `/deck/${roleId('?extra=1')}`, { liked: true });
  await applier.tick();
  list = (await dev.req('GET', '/applications')).body;
  const ex = list.find((x) => x.role_id === roleId('?extra=1'));
  assert.equal(ex.state, 'needs_you');
  assert.deepEqual(ex.missing, ['Have you ever been convicted of a felony? If so, please explain.']);

  const again = (await dev.req('POST', `/applications/${ex.id}/answers`, { answers: [{ question: ex.missing[0], answer: 'No' }] })).body;
  assert.equal(again.state, 'queued');
  await applier.tick();
  list = (await dev.req('GET', '/applications')).body;
  assert.equal(list.find((x) => x.id === ex.id).state, 'submitted');
  assert.equal(submissions.at(-1).clearance, 'No');
  const profile = (await dev.req('GET', '/profile')).body;
  assert.equal(profile.saved_answers[0].answer, 'No', 'saved for next time');
});

test('Prove you’re human: the developer does the site’s check themselves, then HireMe sends it', async (t) => {
  if (!browserOk) return t.skip('no browser available');
  const dev = client();
  await dev.signIn('matt@example.com');
  await dev.req('POST', `/deck/${roleId('?captcha=2')}`, { liked: true });
  await applier.tick();
  let a = (await dev.req('GET', '/applications')).body.find((x) => x.role_id === roleId('?captcha=2'));
  assert.equal(a.state, 'failed');
  assert.equal(a.human_check, true);
  const before = submissions.length;

  assert.equal((await dev.req('POST', `/applications/${a.id}/check`)).status, 200);
  let poll;
  let tapped = false;
  for (let i = 0; i < 120; i++) {
    poll = (await dev.req('GET', `/applications/${a.id}/check`)).body;
    if (poll.finished) break;
    if (poll.image && !tapped) {
      assert.ok(poll.w >= 250 && poll.h >= 60, 'a picture of just the check');
      assert.match(poll.message, /human/);
      await dev.req('POST', `/applications/${a.id}/check/input`, { x: 0.5, y: 0.5 });
      tapped = true;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  assert.ok(tapped, 'the check was shown');
  assert.deepEqual(poll.result, { state: 'submitted', error: '' });
  assert.equal(submissions.length, before + 1, 'sent once the developer passed the check');
  a = (await dev.req('GET', '/applications')).body.find((x) => x.id === a.id);
  assert.equal(a.state, 'submitted');
  assert.equal(a.human_check, false);
  // Somebody else can't watch or tap
  const other = client();
  await other.signIn('nosy@example.com');
  assert.equal((await other.req('GET', `/applications/${a.id}/check`)).status, 404);
});

test('a form wiped after HireMe filled it (late page load) is filled again before submitting', async (t) => {
  if (!browserOk) return t.skip('no browser available');
  const dev = client();
  await dev.signIn('wipe@example.com'); // its own developer, so the daily limit of the others isn't touched
  await dev.req('PUT', '/profile', { ...PROFILE, name: 'Wes Ipe', phone: '916-555-0102', work_authorized: 'yes', needs_sponsorship: 'no', us_citizen: 'yes' });
  const before = submissions.length;
  await dev.req('POST', `/deck/${roleId('?wipe=1')}`, { liked: true });
  await applier.tick();
  const a = (await dev.req('GET', '/applications')).body.find((x) => x.role_id === roleId('?wipe=1'));
  assert.equal(a.state, 'submitted', a.error);
  assert.equal(submissions.length, before + 1);
  assert.ok(submissions.at(-1).first_name && submissions.at(-1).email, JSON.stringify(submissions.at(-1)));
});

test('Ashby-style invisible reCAPTCHA doesn’t stop an application', async (t) => {
  if (!browserOk) return t.skip('no browser available');
  const dev = client();
  await dev.signIn('matt@example.com');
  await dev.req('POST', `/deck/${roleId('?invisible=1')}`, { liked: true });
  await applier.tick();
  const a = (await dev.req('GET', '/applications')).body.find((x) => x.role_id === roleId('?invisible=1'));
  assert.equal(a.state, 'submitted', `${a.state}: ${a.error}`);
});

test('common questions are answered from the profile and its form defaults; one answer clears every application asking it', async (t) => {
  if (!browserOk) return t.skip('no browser available');
  const dev = client();
  await dev.signIn('kit@example.com');
  await dev.req('PUT', '/profile', { ...PROFILE, name: 'Kit Lee', phone: '916-555-0101', work_authorized: 'yes', needs_sponsorship: 'no', us_citizen: 'yes', work_pref: 'hybrid', salary_min: 150000 });
  const p = (await dev.req('GET', '/profile')).body;
  assert.deepEqual([p.form_defaults.salary, p.form_defaults.notice, p.form_defaults.onsite], ['$150,000', 'Immediately', 'yes']);

  await dev.req('POST', `/deck/${roleId('?office=1')}`, { liked: true });
  await applier.tick();
  let list = (await dev.req('GET', '/applications')).body;
  const office = list.find((x) => x.role_id === roleId('?office=1'));
  assert.equal(office.state, 'submitted', `${office.state}: ${office.error} ${office.missing}`);
  const s = submissions.at(-1);
  assert.deepEqual([s.office, s.where, s.salary, s.start], ['Yes', 'Yes', '$150,000', 'Immediately']);

  // Two applications stuck on the same question: answering once sends both
  for (const q of ['?extra=1', '?extra=1&b=1']) await dev.req('POST', `/deck/${roleId(q)}`, { liked: true });
  await applier.tick();
  list = (await dev.req('GET', '/applications')).body.filter((x) => x.state === 'needs_you');
  assert.equal(list.length, 2);
  const r = (await dev.req('POST', '/applications/answers', { answers: [{ question: list[0].missing[0], answer: 'No' }] })).body;
  assert.equal(r.requeued, 2);
  await applier.tick();
  list = (await dev.req('GET', '/applications')).body;
  assert.equal(list.filter((x) => x.state === 'submitted').length, 3);
});

test('nothing waits for the developer: an old “check first” setting is ignored and the application goes straight out', async (t) => {
  if (!browserOk) return t.skip('no browser available');
  const dev = client();
  await dev.signIn('careful@example.com');
  await dev.req('PUT', '/profile', { ...PROFILE, name: 'Cam Ray', phone: '916-555-0102', work_authorized: 'yes', needs_sponsorship: 'no', us_citizen: 'yes', review_first: true, verify_resume: true });
  const uid = db.prepare("SELECT id FROM users WHERE email = 'careful@example.com'").get().id;
  db.prepare('UPDATE dev_profiles SET review_first = 1, verify_resume = 1 WHERE user_id = ?').run(uid); // as an older account had it
  const before = submissions.length;
  const sw = await dev.req('POST', `/deck/${roleId('main')}`, { liked: true });
  assert.equal(sw.body.application?.state, 'queued', JSON.stringify(sw.body));
  await applier.tick();
  const a = (await dev.req('GET', '/applications')).body[0];
  assert.equal(a.state, 'submitted', `${a.state}: ${a.error}`);
  assert.equal(submissions.length, before + 1);
});

test('Ashby forms: Yes/No buttons and choice questions titled by a label are answered, so required ones aren’t left empty', async (t) => {
  if (!browserOk) return t.skip('no browser available');
  const dev = client();
  await dev.signIn('ashby@example.com');
  await dev.req('PUT', '/profile', { ...PROFILE, name: 'Ash By', phone: '916-555-0103', work_authorized: 'yes', needs_sponsorship: 'no', us_citizen: 'yes' });
  await dev.req('POST', `/deck/${roleId('form')}`, { liked: true });
  await applier.tick();
  const a = (await dev.req('GET', '/applications')).body.find((x) => x.role_id === roleId('form'));
  assert.equal(a.state, 'submitted', `${a.state}: ${a.error} ${JSON.stringify(a.missing)}`);
  const s = submissions.at(-1);
  assert.equal(s.email, 'ashby@example.com');
  assert.equal(s.onsite, 'yes', 'open to the office by default');
  assert.equal(s.sponsor, 'no', 'from the profile');
  assert.equal(s.start, 'Immediately', 'the start question is read as itself, and answered as soon as possible');
  assert.equal(s.location, 'Sacramento, California, United States', 'picked from suggestions that load after typing');
});

test('saying you’re a U.S. citizen on your profile sends the applications that were waiting on it', async () => {
  const dev = client();
  await dev.signIn('citizen@example.com');
  const P = { ...PROFILE, name: 'Cit Izen', phone: '916-555-0104', work_authorized: 'yes', needs_sponsorship: 'no' };
  await dev.req('PUT', '/profile', P);
  const uid = db.prepare("SELECT id FROM users WHERE email = 'citizen@example.com'").get().id;
  db.prepare("INSERT INTO applications (dev_id, role_id, state, missing) VALUES (?, ?, 'needs_you', ?)").run(uid, roleId('?office=1'), JSON.stringify(['Are you a U.S. Citizen? (Required for ITAR)', 'Where are you currently located?']));
  const state = () => db.prepare('SELECT state FROM applications WHERE dev_id = ? AND role_id = ?').get(uid, roleId('?office=1')).state;
  await dev.req('PUT', '/profile', P);
  assert.equal(state(), 'needs_you', 'citizenship not said yet: still waiting');
  const saved = (await dev.req('PUT', '/profile', { ...P, us_citizen: 'yes' })).body;
  assert.equal(saved.us_citizen, 'yes');
  assert.equal(state(), 'queued');
});

test('grades are answered without a made-up number; a referrer’s email is never their own', async (t) => {
  if (!browserOk) return t.skip('no browser available');
  const dev = client();
  await dev.signIn('grades@example.com');
  await dev.req('PUT', '/profile', { ...PROFILE, name: 'Gra Des', phone: '916-555-0105', work_authorized: 'yes', needs_sponsorship: 'no', us_citizen: 'yes', bio: "I'm a software engineer with 10 years of experience." });
  await dev.req('POST', `/deck/${roleId('ppa')}`, { liked: true });
  const mine = () => db.prepare("SELECT a.* FROM applications a JOIN users u ON u.id = a.dev_id WHERE u.email = 'grades@example.com'").get();
  for (let i = 0; i < 6 && ['queued', 'running'].includes(mine()?.state); i++) await applier.tick(); // other tests may have left some queued
  const a = mine();
  assert.equal(a.state, 'submitted', `${a.state}: ${a.error} ${a.missing}`);
  const sent = submissions.findLast((x) => typeof x.ppa === 'string');
  assert.equal(sent.ppa, 'Happy to share my transcript on request.');
  assert.equal(sent.referrerEmail, '', 'their own email never goes in a referrer box');
});

test('roles for another region stay out of the deck, and a form limited to another region is skipped quietly', async (t) => {
  const dev = client();
  await dev.signIn('region@example.com');
  await dev.req('PUT', '/profile', { ...PROFILE, location: 'Sacramento, CA', name: 'Re Gion', phone: '916-555-0106', work_authorized: 'yes', needs_sponsorship: 'no', us_citizen: 'yes' });
  const deck = (await dev.req('GET', '/deck')).body;
  assert.ok(Array.isArray(deck) && deck.length > 0, JSON.stringify(deck).slice(0, 200));
  assert.ok(!deck.some((r) => r.id === roleId('latam')), 'the Latam role is not offered');

  if (!browserOk) return t.skip('no browser available');
  const mine = (q) => db.prepare("SELECT a.* FROM applications a JOIN users u ON u.id = a.dev_id WHERE u.email = 'region@example.com' AND a.role_id = ?").get(roleId(q));
  const run = async (q) => {
    await dev.req('POST', `/deck/${roleId(q)}`, { liked: true });
    for (let i = 0; i < 6 && ['queued', 'running'].includes(mine(q)?.state); i++) await applier.tick();
    return mine(q);
  };
  const chile = await run('chile');
  assert.equal(chile.state, 'canceled', `${chile.state}: ${chile.error}`);
  assert.match(chile.error, /only for people based in Latin America/);

  const tf = await run('typeform');
  assert.equal(tf.state, 'needs_you', `${tf.state}: ${tf.error}`);
  assert.match(tf.error, /separate form .*typeform\.com/);
  assert.deepEqual(JSON.parse(tf.missing), ['https://form.typeform.com/to/WxLuvoDv']);
});

test('on restart, waiting applications are re-checked: other-region roles dropped, newly answerable ones re-sent', async () => {
  const dev = client();
  await dev.signIn('sweep@example.com');
  await dev.req('PUT', '/profile', { ...PROFILE, location: 'Rocklin, CA', name: 'Sw Eep', phone: '916-555-0107', work_authorized: 'yes', needs_sponsorship: 'no', us_citizen: 'yes' });
  const uid = db.prepare("SELECT id FROM users WHERE email = 'sweep@example.com'").get().id;
  const add = (q, missing) => db.prepare("INSERT INTO applications (dev_id, role_id, state, missing) VALUES (?, ?, 'needs_you', ?)").run(uid, roleId(q), JSON.stringify(missing));
  add('latam', ['https://form.typeform.com/to/WxLuvoDv']);
  add('?wipe=1', ['What did you study / are you studying at university, and what were / are your grades?', 'What were your high school grades?']);
  add('?invisible=1', ['Have you ever been convicted of a felony?']);
  const crashedId = db.prepare("INSERT INTO applications (dev_id, role_id, state, error) VALUES (?, ?, 'failed', 'checkPassed is not defined')").run(uid, roleId('?captcha=1')).lastInsertRowid;
  const again = createApp(db, { mailer: { configured: false, send: async () => {} }, log: { info() {}, warn() {}, error() {} }, dataDir: mkdtempSync(path.join(tmpdir(), 'hireme-')), applierOptions: { env, autoStart: false, gapMs: 0 } });
  await again.locals.applier.stop();
  const state = (q) => db.prepare('SELECT state, error FROM applications WHERE dev_id = ? AND role_id = ?').get(uid, roleId(q));
  assert.equal(state('latam').state, 'canceled');
  assert.match(state('latam').error, /Latin America/);
  assert.equal(state('?wipe=1').state, 'queued', 'grade questions are answered now');
  assert.equal(state('?invisible=1').state, 'needs_you', 'still only theirs to answer');
  assert.equal(db.prepare('SELECT state FROM applications WHERE id = ?').get(crashedId).state, 'queued', 'a failure from a HireMe bug is retried');
  db.prepare("UPDATE applications SET state = 'canceled' WHERE dev_id = ?").run(uid); // don't leave work for later tests
});

test('a confirmation on the page counts as sent, even with a challenge frame still showing', async (t) => {
  if (!browserOk) return t.skip('no browser available');
  const dev = client();
  await dev.signIn('inline@example.com');
  await dev.req('PUT', '/profile', { ...PROFILE, name: 'In Line', phone: '916-555-0108', work_authorized: 'yes', needs_sponsorship: 'no', us_citizen: 'yes' });
  await dev.req('POST', `/deck/${roleId('inline')}`, { liked: true });
  const mine = () => db.prepare("SELECT a.* FROM applications a JOIN users u ON u.id = a.dev_id WHERE u.email = 'inline@example.com'").get();
  for (let i = 0; i < 6 && ['queued', 'running'].includes(mine()?.state); i++) await applier.tick();
  const a = mine();
  assert.equal(a.state, 'submitted', `${a.state}: ${a.error}`);
});

test('“It went through”: a failed application the site actually confirmed can be marked sent', async () => {
  const dev = client();
  await dev.signIn('marked@example.com');
  await dev.req('PUT', '/profile', { ...PROFILE, name: 'Mar Ked', phone: '916-555-0109', work_authorized: 'yes', needs_sponsorship: 'no', us_citizen: 'yes' });
  const uid = db.prepare("SELECT id FROM users WHERE email = 'marked@example.com'").get().id;
  const id = db.prepare("INSERT INTO applications (dev_id, role_id, state, error) VALUES (?, ?, 'failed', 'The site wants to check you’re human')").run(uid, roleId('main')).lastInsertRowid;
  assert.equal((await dev.req('POST', `/applications/${id}/sent`)).status, 204);
  const a = (await dev.req('GET', '/applications')).body.find((x) => x.id === Number(id));
  assert.equal(a.state, 'submitted');
  assert.equal((await dev.req('POST', `/applications/${id}/sent`)).status, 409, 'only one that didn’t go through');
  const other = client();
  await other.signIn('someone-else@example.com');
  assert.notEqual((await other.req('POST', `/applications/${id}/sent`)).status, 204, 'not someone else’s');
});

test('a start date picker (Ashby, Twenty) gets a real date, as soon as possible, instead of a word it clears', async (t) => {
  if (!browserOk) return t.skip('no browser available');
  const dev = client();
  await dev.signIn('datepick@example.com');
  await dev.req('PUT', '/profile', { ...PROFILE, name: 'Da Te', phone: '916-555-0110', work_authorized: 'yes', needs_sponsorship: 'no', us_citizen: 'yes' });
  await dev.req('POST', `/deck/${roleId('date')}`, { liked: true });
  const mine = () => db.prepare("SELECT a.* FROM applications a JOIN users u ON u.id = a.dev_id WHERE u.email = 'datepick@example.com'").get();
  for (let i = 0; i < 6 && ['queued', 'running'].includes(mine()?.state); i++) await applier.tick();
  const a = mine();
  assert.equal(a.state, 'submitted', `${a.state}: ${a.error} ${a.missing}`);
  const s = submissions.findLast((x) => /^\d{2}\/\d{2}\/\d{4}$/.test(x.start || ''));
  assert.ok(s, 'a MM/DD/YYYY start date was sent');
  const [m, d, y] = s.start.split('/').map(Number);
  const days = (Date.UTC(y, m - 1, d) - Date.now()) / 86_400_000;
  assert.ok(days > -2 && days < 3, `as soon as possible (${s.start})`);
});

test('Clear hides applications that didn’t go through but keeps them on record; sent ones stay; a re-post of a job already applied to is never applied to again', async () => {
  const dev = client();
  await dev.signIn('clear@example.com');
  await dev.req('PUT', '/profile', { ...PROFILE, name: 'Cle Ar', phone: '916-555-0111', work_authorized: 'yes', needs_sponsorship: 'no', us_citizen: 'yes' });
  const uid = db.prepare("SELECT id FROM users WHERE email = 'clear@example.com'").get().id;
  const sid = db.prepare("SELECT startup_id FROM roles WHERE id = ?").get(roleId('main')).startup_id;
  // Applied to "Platform Engineer" at Acme; the company re-posts it as a new listing.
  const first = db.prepare("INSERT INTO roles (startup_id, source, external_id, title, description, apply_url, skills) VALUES (?, 'ats', 'ashby:plat-1', 'Platform Engineer', 'React', ?, 'React')").run(sid, 'https://acme.example/p1').lastInsertRowid;
  const repost = db.prepare("INSERT INTO roles (startup_id, source, external_id, title, description, apply_url, skills) VALUES (?, 'ats', 'ashby:plat-2', ' platform engineer ', 'React', ?, 'React')").run(sid, 'https://acme.example/p2').lastInsertRowid;
  db.prepare("INSERT INTO applications (dev_id, role_id, state, submitted_at) VALUES (?, ?, 'submitted', datetime('now'))").run(uid, first);
  db.prepare("INSERT INTO applications (dev_id, role_id, state, missing) VALUES (?, ?, 'needs_you', '[\"Why us?\"]')").run(uid, roleId('?extra=1'));
  const failedId = db.prepare("INSERT INTO applications (dev_id, role_id, state, error) VALUES (?, ?, 'failed', 'Didn’t go through')").run(uid, roleId('?office=1')).lastInsertRowid;

  const deck = (await dev.req('GET', '/deck')).body;
  assert.ok(!deck.some((r) => r.id === Number(repost)), 'the re-post is not in the deck');
  const sw = (await dev.req('POST', `/deck/${repost}`, { liked: true })).body;
  assert.equal(sw.application.state, 'canceled', 'a swipe on it anyway is not applied');
  assert.match(sw.application.error, /Already applied/);

  const r = (await dev.req('POST', '/applications/clear')).body;
  assert.equal(r.cleared, 2, 'the failed one and the skipped re-post');
  const after = (await dev.req('GET', '/applications')).body;
  assert.ok(!after.some((a) => a.id === Number(failedId)), 'the failed one is cleared');
  assert.ok(db.prepare('SELECT 1 FROM applications WHERE id = ?').get(failedId), 'but still on record');
  const sent = after.find((a) => a.role_id === Number(first));
  assert.equal(sent?.state, 'submitted', 'sent ones stay');
  assert.ok(sent.submitted_at, 'with when they were sent');
  assert.ok(after.some((a) => a.state === 'needs_you'), 'one waiting on them stays');
  db.prepare("UPDATE applications SET state = 'canceled' WHERE dev_id = ?").run(uid);
});

test('the same title in a different city is a different opening, not a re-post', async () => {
  const dev = client();
  await dev.signIn('cities@example.com');
  await dev.req('PUT', '/profile', { ...PROFILE, name: 'Ci Ty', phone: '916-555-0112', work_authorized: 'yes', needs_sponsorship: 'no', us_citizen: 'yes' });
  const uid = db.prepare("SELECT id FROM users WHERE email = 'cities@example.com'").get().id;
  const sid = db.prepare('SELECT startup_id FROM roles WHERE id = ?').get(roleId('main')).startup_id;
  const nyc = db.prepare("INSERT INTO roles (startup_id, source, external_id, title, location, description, apply_url, skills) VALUES (?, 'ats', 'ashby:se-nyc', 'Staff Engineer', 'New York, NY', 'React', ?, 'React')").run(sid, 'https://acme.example/nyc').lastInsertRowid;
  const sf = db.prepare("INSERT INTO roles (startup_id, source, external_id, title, location, description, apply_url, skills) VALUES (?, 'ats', 'ashby:se-sf', 'Staff Engineer', 'San Francisco, CA', 'React', ?, 'React')").run(sid, 'https://acme.example/sf').lastInsertRowid;
  db.prepare("INSERT INTO applications (dev_id, role_id, state) VALUES (?, ?, 'submitted')").run(uid, nyc);
  const sw = (await dev.req('POST', `/deck/${sf}`, { liked: true })).body;
  assert.equal(sw.application.state, 'queued');
  db.prepare("UPDATE applications SET state = 'canceled' WHERE dev_id = ?").run(uid);
});

test('Remove takes an unsent application off the list; a sent one can’t be removed', async () => {
  const dev = client();
  await dev.signIn('remove@example.com');
  await dev.req('PUT', '/profile', { ...PROFILE, name: 'Re Move', phone: '916-555-0113', work_authorized: 'yes', needs_sponsorship: 'no', us_citizen: 'yes' });
  const uid = db.prepare("SELECT id FROM users WHERE email = 'remove@example.com'").get().id;
  const waiting = db.prepare("INSERT INTO applications (dev_id, role_id, state, missing) VALUES (?, ?, 'needs_you', '[\"Why us?\"]')").run(uid, roleId('?extra=1')).lastInsertRowid;
  const sent = db.prepare("INSERT INTO applications (dev_id, role_id, state) VALUES (?, ?, 'submitted')").run(uid, roleId('?office=1')).lastInsertRowid;
  assert.equal((await dev.req('DELETE', `/applications/${waiting}`)).status, 204);
  assert.equal((await dev.req('DELETE', `/applications/${sent}`)).status, 409);
  const list = (await dev.req('GET', '/applications')).body;
  assert.ok(!list.some((a) => a.id === Number(waiting)), 'removed');
  assert.ok(list.some((a) => a.id === Number(sent)), 'the sent one stays');
  db.prepare("UPDATE applications SET state = 'canceled' WHERE dev_id = ?").run(uid);
});

test('a form that needs a transcript asks for the file once; after the upload it is attached and sent', async (t) => {
  if (!browserOk) return t.skip('no browser available');
  const dev = client();
  await dev.signIn('transcript@example.com');
  await dev.req('PUT', '/profile', { ...PROFILE, name: 'Trans Cript', phone: '916-555-0114', work_authorized: 'yes', needs_sponsorship: 'no', us_citizen: 'yes' });
  await dev.req('POST', `/deck/${roleId('transcript')}`, { liked: true });
  const mine = () => db.prepare("SELECT a.* FROM applications a JOIN users u ON u.id = a.dev_id WHERE u.email = 'transcript@example.com'").get();
  for (let i = 0; i < 6 && ['queued', 'running'].includes(mine()?.state); i++) await applier.tick();
  let a = mine();
  assert.equal(a.state, 'needs_you', `${a.state}: ${a.error}`);
  assert.deepEqual(JSON.parse(a.missing), ['Transcript']);

  assert.equal((await dev.req('POST', '/profile/documents', { question: 'Transcript', name: 'notes.exe', data: Buffer.from('MZ not a document at all......').toString('base64') })).status, 400, 'only documents');
  const pdf = Buffer.from('%PDF-1.4\n' + 'x'.repeat(300)).toString('base64');
  const up = (await dev.req('POST', '/profile/documents', { question: 'Transcript', name: 'Transcript.pdf', data: pdf })).body;
  assert.equal(up.kind, 'transcript');
  assert.equal(up.requeued, 1, 'the waiting application goes again');
  assert.deepEqual((await dev.req('GET', '/profile')).body.documents, [{ kind: 'transcript', name: 'Transcript.pdf' }]);

  for (let i = 0; i < 6 && ['queued', 'running'].includes(mine()?.state); i++) await applier.tick();
  a = mine();
  assert.equal(a.state, 'submitted', `${a.state}: ${a.error}`);
  assert.equal(submissions.findLast((x) => x.transcript)?.transcript, 'Transcript.pdf');
});

test('an upload whose button says “Attach” is read by its heading: the resume and cover letter go in, nobody is asked', async (t) => {
  if (!browserOk) return t.skip('no headless browser available');
  const r = await applier.testRun(`${siteBase}/gh-attach`, { company: 'Coast', title: 'Full-Stack Engineer' });
  assert.deepEqual(r.missing, []);
  assert.equal(r.state, 'practiced');
});

test('an application that was waiting on a bare “Attach” question goes back in the queue on restart', async () => {
  const dev = db.prepare("SELECT user_id FROM dev_profiles LIMIT 1").get()?.user_id;
  const role = db.prepare("SELECT id FROM roles WHERE external_id = 'ashby:form'").get().id;
  assert.ok(dev, 'a developer profile exists from the earlier tests');
  db.prepare("INSERT INTO applications (dev_id, role_id, state, missing) VALUES (?, ?, 'needs_you', '[\"Attach\"]') ON CONFLICT (dev_id, role_id) DO UPDATE SET state = 'needs_you', missing = '[\"Attach\"]'").run(dev, role);
  app.locals.sweepWaiting();
  const a = db.prepare('SELECT state FROM applications WHERE dev_id = ? AND role_id = ?').get(dev, role);
  assert.equal(a.state, 'queued');
});

test('a resume HireMe builds (no PDF uploaded) is kept with the application, with a picture of it', async (t) => {
  if (!browserOk) return t.skip('no browser available');
  const dev = client();
  await dev.signIn('nopdf@example.com');
  await dev.req('PUT', '/profile', { ...PROFILE, name: 'Nia Nopdf', phone: '916-555-0111', work_authorized: 'yes', needs_sponsorship: 'no', us_citizen: 'yes' });
  await dev.req('POST', `/deck/${roleId('main')}`, { liked: true });
  await applier.tick();
  const a = (await dev.req('GET', '/applications')).body.find((x) => x.role_id === roleId('main'));
  assert.equal(a.state, 'submitted', `${a.state}: ${a.error}`);
  assert.equal(a.has_resume, true);
  assert.equal(a.has_resume_shot, true);
  assert.equal((await dev.req('GET', `/applications/${a.id}/resume`)).status, 200);
  assert.equal((await dev.req('GET', `/applications/${a.id}/resume-shot`)).status, 200);
});

test('a resume can be uploaded as an image: it’s kept as a PDF of the page', async (t) => {
  const { execFileSync } = await import('node:child_process');
  try {
    execFileSync('tesseract', ['--version']);
    execFileSync('python3', ['-c', 'import pymupdf, PIL']);
  } catch {
    return t.skip('PyMuPDF, Pillow or Tesseract not installed');
  }
  const dev = client();
  await dev.signIn('screenshot@example.com');
  const img = readFileSync(path.join(here, 'fixtures/resume-screenshot.jpg'));
  const r = await dev.req('POST', '/profile/resume', { name: 'Screenshot_2026.jpg', data: img.toString('base64') });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.resume_name, 'Screenshot_2026.pdf');
  const got = await dev.req('GET', '/profile/resume');
  assert.equal(got.status, 200);
  assert.equal((await dev.req('POST', '/profile/resume', { name: 'x.png', data: Buffer.from('\x89PNGnot really an image at all').toString('base64') })).status, 400);
});

test('a "Start typing…" box that lists nothing until you type still gets answered (How did you hear about…?)', async (t) => {
  if (!browserOk) return t.skip('no headless browser available');
  const r = await applier.testRun(`${siteBase}/typeahead`, { company: 'Acme', title: 'Product Engineer' });
  assert.deepEqual(r.missing, [], `asked: ${r.missing}`);
  assert.equal(r.state, 'practiced');
  const a = r.answers.find((x) => /hear about/i.test(x.question));
  assert.equal(a?.answer, 'Other', 'HireMe isn’t a choice, so the honest pick is Other');
  // "Location" alone, places only after typing: their city, in their state (not the Nova Scotia one listed first).
  assert.deepEqual(picked, ['Sacramento, California, United States']);
});

test('a Workable-style form behind a cookie banner: cookies declined, then everything filled', async (t) => {
  if (!browserOk) return t.skip('no headless browser available');
  const r = await applier.testRun(`${siteBase}/workable`, { company: 'Acme', title: 'Software Engineer' });
  assert.equal(cookiesDeclined, true, 'the privacy-preserving choice');
  assert.deepEqual(r.missing, [], `asked: ${r.missing}`);
  assert.equal(r.state, 'practiced');
});

test('a Submit button still spinning past 25 seconds is waited out, and the thank-you counts', async (t) => {
  if (!browserOk) return t.skip('no headless browser available');
  const dev = client();
  await dev.signIn('slow@example.com');
  await dev.req('PUT', '/profile', { ...PROFILE, name: 'Slow Poke', phone: '916-555-0177', work_authorized: 'yes', needs_sponsorship: 'no', us_citizen: 'yes' });
  const sid = db.prepare("SELECT startup_id FROM roles WHERE external_id = 'ashby:main'").get().startup_id;
  const rid = db.prepare("INSERT INTO roles (startup_id, source, external_id, title, description, apply_url, skills) VALUES (?, 'ats', 'ashby:slow', 'Senior Field Engineer', 'Controls.', ?, 'React')").run(sid, `${siteBase}/slow-submit`).lastInsertRowid;
  await dev.req('POST', `/deck/${rid}`, { liked: true });
  await applier.tick();
  const a = (await dev.req('GET', '/applications')).body.find((x) => x.role_id === rid);
  assert.equal(a.state, 'submitted', `${a.state}: ${a.error}`);
});

test('upload and fill are two steps: uploading saves the file; “Fill profile from resume” reads the saved one', async () => {
  const dev = client();
  await dev.signIn('twostep@example.com');
  assert.equal((await dev.req('POST', '/profile/resume/fill')).status, 404, 'nothing to read before an upload');
  const pdf = readFileSync(path.join(here, 'fixtures/resume-classic.pdf'));
  const up = await dev.req('POST', '/profile/resume', { name: 'Matthew_Renda.pdf', data: pdf.toString('base64') });
  assert.equal(up.status, 200);
  assert.equal(up.body.parsed, undefined, 'uploading alone doesn’t read it');
  const fill = await dev.req('POST', '/profile/resume/fill');
  assert.equal(fill.status, 200);
  assert.equal(fill.body.resume_name, 'Matthew_Renda.pdf');
  assert.equal(fill.body.unreadable, false);
  assert.equal(typeof fill.body.parsed, 'object');
  assert.match(JSON.stringify(fill.body.parsed), /React|TypeScript|Renda/i);
});

test('an application left waiting by the old check step: tick skills, watch the resume change, edit an answer, send it word for word', async (t) => {
  if (!browserOk) return t.skip('no headless browser available');
  const sid = db.prepare("SELECT startup_id FROM roles WHERE external_id = 'ashby:main'").get().startup_id;
  const first = db.prepare("INSERT INTO roles (startup_id, source, external_id, title, description, apply_url, skills) VALUES (?, 'ats', 'ashby:skills-1', 'Full-Stack Engineer', 'We use React, TypeScript, Postgres and AWS.', ?, 'React')").run(sid, `${siteBase}/job`).lastInsertRowid;
  const dev = client();
  await dev.signIn('verifier@example.com');
  await dev.req('PUT', '/profile', {
    ...PROFILE, name: 'Vera Verifier', phone: '916-555-0144', work_authorized: 'yes', needs_sponsorship: 'no', us_citizen: 'yes',
    headline: 'Senior full-stack engineer who builds and maintains public websites used by millions of Californians every year',
    experience: `${PROFILE.experience}\n• Led the move of the public site to a component library shared across several teams and products`,
  });
  await dev.req('POST', `/deck/${first}`, { liked: true });
  await applier.tick();
  let a = (await dev.req('GET', '/applications')).body.find((x) => x.role_id === first);
  assert.equal(a.state, 'submitted', `${a.state}: ${a.error}`);
  // As one held by the old check step would be: filled, with its resume, waiting with the posting's skills to tick.
  db.prepare("UPDATE applications SET state = 'review', approved = 0, resume_locked = 0, skill_suggestions = ? WHERE id = ?").run(JSON.stringify(['AWS', 'Postgres', 'TypeScript']), a.id);
  a = (await dev.req('GET', '/applications')).body.find((x) => x.role_id === first);
  assert.equal(a.state, 'review');

  // Ticking redraws the resume with the skill on it.
  const pv = await dev.req('POST', `/applications/${a.id}/resume-preview`, { skills: ['TypeScript'] });
  assert.equal(pv.status, 200, JSON.stringify(pv.body));
  assert.match(String(pv.body.image), /^data:image\/jpeg;base64,/);
  assert.deepEqual(pv.body.placed, ['TypeScript'], JSON.stringify(pv.body.placed));
  assert.deepEqual((await dev.req('POST', `/applications/${a.id}/resume-preview`, { skills: ['Kubernetes'] })).body.placed, [], 'only the posting’s skills');
  const { extractUnits } = await import('../src/apply/pdf-tailor.js');
  const resumeFile = path.join(applier.shotsDir, `${a.id}-resume.pdf`);
  assert.doesNotMatch((await extractUnits(resumeFile)).text, /TypeScript/);

  const why = a.answers.find((x) => /why/i.test(x.question));
  const edits = why ? [{ question: why.question, answer: 'I love what Acme builds.' }] : [];
  const sent = await dev.req('POST', `/applications/${a.id}/send`, { answers: edits, skills: ['TypeScript', 'Kubernetes'], declined: ['Postgres', 'AWS'] });
  assert.equal(sent.status, 200);
  const approved = readFileSync(resumeFile);
  assert.match((await extractUnits(resumeFile)).text, /TypeScript/, 'the resume they looked at is the one kept');
  const prof = (await dev.req('GET', '/profile')).body;
  assert.match(prof.skills, /TypeScript/, 'a ticked skill is theirs now');
  assert.doesNotMatch(prof.skills, /Kubernetes/, 'only skills the posting offered can be added this way');
  await applier.tick();
  a = (await dev.req('GET', '/applications')).body.find((x) => x.role_id === first);
  assert.equal(a.state, 'submitted', `${a.state}: ${a.error}`);
  assert.ok(readFileSync(resumeFile).equals(approved), 'sent word for word, not rewritten again');
  if (why) assert.equal(submissions.at(-1).why, 'I love what Acme builds.');
});
