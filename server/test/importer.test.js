import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { openDb } from '../src/db.js';
import { extractSkills, findBoardLinks, htmlToText, isDevRole } from '../src/importer.js';

// A fake internet: the YC company list, a few company websites and their job boards.
const YC = 'https://yc-oss.github.io/api/companies/hiring.json';
let companies, boards;
function resetWorld() {
  companies = [
    { name: 'Tiny Rocket', slug: 'tiny-rocket', website: 'https://tinyrocket.example', team_size: 6, batch: 'Winter 2025', status: 'Active', isHiring: true, one_liner: 'Scheduling for clinics', long_description: 'We help clinics.', all_locations: 'San Francisco, CA, USA' },
    { name: 'Quiet Lab', slug: 'quiet-lab', website: 'quietlab.example', team_size: 3, batch: 'Summer 2024', status: 'Active', isHiring: true, one_liner: 'Focus tools' },
    { name: 'Sphere', slug: 'sphere', website: 'https://getsphere.example', team_size: 7, status: 'Active', isHiring: true, one_liner: 'Tax' },
    { name: 'BigCo', slug: 'bigco', website: 'https://bigco.example', team_size: 120, status: 'Active', isHiring: true, one_liner: 'Huge' },
    { name: 'Staffwise', slug: 'staffwise', website: 'https://staffwise.example', team_size: 5, status: 'Active', isHiring: true, one_liner: 'Tech staffing for startups' },
  ];
  boards = {
    'https://api.ashbyhq.com/posting-api/job-board/tinyrocket?includeCompensation=true': {
      jobs: [
        {
          id: 'a1', title: 'Founding Engineer', location: 'San Francisco', isRemote: true, workplaceType: 'Remote', isListed: true,
          descriptionPlain: 'Build our React and Node.js app with Postgres.', applyUrl: 'https://jobs.ashbyhq.com/tinyrocket/a1/application', publishedAt: '2026-11-01T00:00:00Z',
          compensation: { summaryComponents: [{ compensationType: 'Salary', interval: '1 YEAR', currencyCode: 'USD', minValue: 150000, maxValue: 180000 }, { compensationType: 'EquityPercentage', interval: 'NONE' }] },
        },
        { id: 'a2', title: 'Account Executive', location: 'SF', isListed: true, descriptionPlain: 'Sell', applyUrl: 'x' },
        { id: 'a3', title: 'Backend Engineer', location: 'SF', isListed: false, descriptionPlain: 'Hidden', applyUrl: 'x' },
      ],
    },
    'https://boards-api.greenhouse.io/v1/boards/quiet-lab/jobs?content=true': {
      jobs: [{ id: 7, title: 'Senior Software Engineer', location: { name: 'Remote - US' }, absolute_url: 'https://job-boards.greenhouse.io/quiet-lab/jobs/7', content: '&lt;p&gt;At Quiet Lab you&amp;#39;ll use TypeScript &amp;amp; Go.&lt;/p&gt;' }],
    },
    // A different company that happens to be called "sphere" on Lever — must not be matched.
    'https://api.lever.co/v0/postings/sphere?mode=json': [{ id: 'l1', text: 'Software Engineer', categories: { location: 'Paris' }, descriptionPlain: 'Join Orbital Paris SAS.', hostedUrl: 'https://jobs.lever.co/sphere/l1' }],
  };
}
const pages = {
  'https://tinyrocket.example/': '<a href="https://jobs.ashbyhq.com/tinyrocket">Careers</a>',
  'https://quietlab.example/robots.txt': 'User-agent: *\nDisallow: /careers',
  'https://quietlab.example/careers': '<a href="https://jobs.lever.co/wrong-board">should not be read</a>',
};
// Hacker News "Who is hiring?": one thread, a few posts (only two qualify)
const HN_SEARCH = 'https://hn.algolia.com/api/v1/search_by_date?tags=story,author_whoishiring&hitsPerPage=12';
pages[HN_SEARCH] = { hits: [{ objectID: '9000', title: 'Ask HN: Who is hiring? (November 2026)' }, { objectID: '8999', title: 'Ask HN: Who wants to be hired? (November 2026)' }] };
pages['https://hn.algolia.com/api/v1/items/9000'] = {
  children: [
    { id: 9101, created_at: '2026-11-02T16:00:00Z', text: 'Tiny Rocket (YC W25) | Senior Backend Engineer | Remote (US) | <a href="https:&#x2F;&#x2F;tinyrocket.example">https://tinyrocket.example</a><p>We build scheduling for clinics in Node.js and Postgres.<p>Email jobs [at] tinyrocket [dot] example with your resume.' },
    { id: 9102, created_at: '2026-11-02T17:00:00Z', text: 'Lumen Labs | Full-stack Engineer (React, Python) | San Francisco, CA | ONSITE<p>We&#x27;re a team of 8 building tools for labs.<p>Apply: hiring@lumenlabs.example' },
    { id: 9103, text: 'MegaCorp | Software Engineer | NYC<p>We have 400 employees. Email jobs@megacorp.example' },
    { id: 9104, text: 'NoMail Inc | Backend Engineer | Remote<p>A team of 5. Apply at <a href="https://jobs.ashbyhq.com/nomail">our board</a>' },
    { id: 9105, text: 'Acme | Sales Lead | Remote<p>A team of 4. sales-lead@acme.example' },
    { id: 9106, text: 'Mystery Co | Backend Engineer | Remote<p>Email me: dev@mystery.example' },
  ],
};
const requested = [];
async function fakeFetch(url) {
  requested.push(url);
  const body = url === YC ? companies : boards[url] ?? pages[url];
  if (body === undefined) return { ok: false, status: 404, json: async () => ({}), text: async () => '' };
  return { ok: true, status: 200, json: async () => body, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) };
}

const mailer = { configured: false, send: async () => {} };
const quiet = { info() {}, warn() {}, error() {} };
let server, base, app;
before(async () => {
  resetWorld();
  app = createApp(openDb(':memory:'), { mailer, adminEmails: ['admin@hireme.test'], log: quiet, ipLimit: 1000, dataDir: mkdtempSync(path.join(tmpdir(), 'hireme-')), applierOptions: { autoStart: false }, fetchImpl: fakeFetch });
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}/api`;
});
after(() => server.close());

function client() {
  let cookie = '';
  const req = async (method, path, body) => {
    const res = await fetch(base + path, {
      method,
      headers: { ...(method !== 'GET' ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}) },
      body: method !== 'GET' ? JSON.stringify(body ?? {}) : undefined,
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    return { status: res.status, body: res.status === 204 ? null : await res.json() };
  };
  return {
    req,
    async signIn(email, intent) {
      const r = await req('POST', '/auth/start', { email, intent });
      await req('POST', '/auth/verify', { token: r.body.devLink.split('/signin/')[1] });
      return (await req('GET', '/me')).body;
    },
  };
}

test('boards shared by several companies (VC portfolio, recruiters) are recognized', async () => {
  const { looksShared } = await import('../src/importer.js');
  const shared = [
    { title: 'Staff Full Stack Engineer - Pay-i', description: 'About Pay-i. We are…' },
    { title: 'Founding Engineer - Frontend - Oodle (Bangalore, India)', description: 'About Oodle AI…' },
  ];
  const own = [
    { title: 'Software Engineer - Backend', description: 'About Tiny Rocket. About the role.' },
    { title: 'Senior Engineer - Remote', description: 'About us.' },
  ];
  assert.equal(looksShared(shared, 'Spur'), true);
  assert.equal(looksShared(own, 'Tiny Rocket'), false);
});

test('helpers: dev-role filter, skills, board links, html', () => {
  assert.ok(isDevRole('Founding Engineer'));
  assert.ok(isDevRole('Senior iOS Developer'));
  assert.ok(!isDevRole('Account Executive'));
  assert.ok(!isDevRole('Solutions Engineer'));
  assert.ok(!isDevRole('Product Designer'));
  assert.deepEqual(extractSkills('We use React, Node.js and Postgres. Not Javascriptish. Go is great.').sort(), ['Go', 'Node.js', 'Postgres', 'React']);
  assert.deepEqual(extractSkills('Join our Google team'), [], '"Go" inside another word is not a skill');
  assert.deepEqual(findBoardLinks('<a href="https://boards.greenhouse.io/embed/job_board?for=acme">x</a> <a href="//jobs.lever.co/globex/123">y</a>'), [
    { ats: 'greenhouse', slug: 'acme' },
    { ats: 'lever', slug: 'globex' },
  ]);
  assert.equal(htmlToText('&lt;ul&gt;&lt;li&gt;A &amp;amp; B&lt;/li&gt;&lt;/ul&gt;'), '• A & B');
});

test('import: small YC startups and their developer roles, nothing else', async () => {
  const stats = await app.locals.importer.start();
  assert.deepEqual(stats.errors, []);
  const db = app.locals.db;
  const startups = db.prepare('SELECT name, status, headcount, stage, ats, ats_slug FROM startups ORDER BY name').all();
  assert.deepEqual(
    startups.map((s) => [s.name, s.headcount]),
    [['BigCo', 120], ['Lumen Labs', 8], ['MegaCorp', 400], ['Quiet Lab', 3], ['Sphere', 7], ['Tiny Rocket', 6]],
    'listed even without a job board; companies up to 1,000 are kept (shown only to developers who include them); never Staffwise',
  );
  assert.equal(stats.startups_added, 6);

  // Hacker News: only engineering posts that take email applications, at companies of a known size up to 1,000
  const hn = db.prepare("SELECT r.title, r.apply_email, r.apply_url, r.work_mode, s.name, s.headcount, s.source FROM roles r JOIN startups s ON s.id = r.startup_id WHERE r.source = 'hn' ORDER BY s.name").all();
  assert.deepEqual(
    hn.map((r) => [r.name, r.title, r.apply_email, r.headcount]),
    [
      ['Lumen Labs', 'Full-stack Engineer (React, Python)', 'hiring@lumenlabs.example', 8],
      ['MegaCorp', hn.find((r) => r.name === 'MegaCorp')?.title, hn.find((r) => r.name === 'MegaCorp')?.apply_email, 400],
      ['Tiny Rocket', 'Senior Backend Engineer', 'jobs@tinyrocket.example', 6],
    ],
    'size from the post or from YC; never NoMail (no email), Acme (sales) or Mystery (size unknown)',
  );
  const tiny = hn.find((r) => r.name === 'Tiny Rocket');
  assert.equal(tiny.source, 'yc', 'joined to the YC startup it already knows');
  assert.equal(tiny.apply_url, 'https://news.ycombinator.com/item?id=9101');
  assert.equal(tiny.work_mode, 'remote');
  const byName = Object.fromEntries(startups.map((s) => [s.name, s]));
  assert.equal(byName['Tiny Rocket'].ats, 'ashby', 'found from the link on its homepage');
  assert.equal(byName['Tiny Rocket'].stage, 'YC W25');
  assert.equal(byName['Quiet Lab'].ats, 'greenhouse', 'found by name guess, confirmed by the post mentioning Quiet Lab');
  assert.equal(byName.BigCo.status, 'listed', 'over 50 people: kept, for developers who include bigger companies');
  assert.ok(!byName.Staffwise, 'staffing agency');
  assert.ok(!requested.includes('https://quietlab.example/careers'), 'robots.txt disallowed /careers');
  assert.equal(byName.Sphere.ats, 'none', 'a same-named board that never mentions the company is not trusted');

  const roles = db.prepare("SELECT title, work_mode, salary_min, salary_max, equity, skills, apply_url, status FROM roles WHERE source = 'ats' ORDER BY title").all();
  assert.deepEqual(roles.map((r) => r.title), ['Founding Engineer', 'Senior Software Engineer']);
  const fe = roles[0];
  assert.equal(fe.work_mode, 'remote');
  assert.equal(fe.salary_min, 150000);
  assert.equal(fe.equity, 'Offers');
  assert.match(fe.skills, /React/);
  assert.equal(roles[1].work_mode, 'remote');
  assert.match(roles[1].skills, /TypeScript/);

  // Running again updates the same roles instead of duplicating them
  boards['https://boards-api.greenhouse.io/v1/boards/quiet-lab/jobs?content=true'].jobs[0].title = 'Staff Software Engineer';
  const again = await app.locals.importer.start();
  assert.deepEqual(again.errors, []);
  assert.equal(again.roles_added, 0);
  assert.equal(again.roles_updated, 5);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM roles WHERE source = 'ats'").get().n, 2);
  assert.equal(db.prepare("SELECT title FROM roles WHERE external_id = 'greenhouse:7'").get().title, 'Staff Software Engineer');
});

test('developers see imported roles, ranked by shared skills; a yes starts an application', async () => {
  const dev = client();
  await dev.signIn('dev@example.com', 'dev');
  await dev.req('PUT', '/profile', { name: 'Dee Example', headline: 'Engineer', skills: 'React, Node.js' });
  // By default everything is in the deck: email roles and form roles
  let deck = (await dev.req('GET', '/deck')).body;
  assert.ok(deck.some((c) => c.title === 'Founding Engineer'));
  assert.ok(deck.some((c) => c.title === 'Senior Backend Engineer'));
  // Companies over 50 people only with "Include companies over 50 people" on
  assert.ok(!deck.some((c) => c.startup.name === 'MegaCorp'), 'over 50: not by default');
  let prof = (await dev.req('PUT', '/profile', { name: 'Dee Example', headline: 'Engineer', skills: 'React, Node.js', include_larger: true })).body;
  assert.equal(prof.include_larger, true);
  assert.ok((await dev.req('GET', '/deck')).body.some((c) => c.startup.name === 'MegaCorp' && c.startup.headcount === 400));
  prof = (await dev.req('PUT', '/profile', { name: 'Dee Example', headline: 'Engineer', skills: 'React, Node.js', include_larger: false })).body;
  assert.equal(prof.include_larger, false);
  deck = (await dev.req('GET', '/deck')).body;
  assert.ok(!deck.some((c) => c.startup.name === 'MegaCorp'));

  // An admin switches everything but email and Ashby off
  const admin = client();
  await admin.signIn('admin@hireme.test', 'dev');
  const methods = (await admin.req('GET', '/admin/apply-methods')).body;
  assert.deepEqual(methods.map((m) => [m.id, m.openRoles]).slice(0, 2), [['email', 2], ['ashby', 1]]);
  await admin.req('POST', '/admin/apply-methods', { enabled: ['ashby'] });
  deck = (await dev.req('GET', '/deck')).body;
  const tr = deck.find((c) => c.title === 'Founding Engineer');
  assert.ok(tr.apply_url.includes('ashbyhq.com'));
  assert.deepEqual(tr.sharedSkills.sort(), ['node.js', 'react']);
  assert.ok(!deck.some((c) => c.startup.name === 'Quiet Lab'), 'Greenhouse switched off');

  const r = (await dev.req('POST', `/deck/${tr.id}`, { liked: true })).body;
  assert.ok(r.apply_url.includes('/application'));
  assert.equal(r.waiting, 'profile', 'kept until the phone and work questions are filled in');
  const saved = (await dev.req('GET', '/saved')).body;
  assert.equal(saved[0].startup_name, 'Tiny Rocket');
});

test('re-import: removed posts close, companies that grow past 1,000 are retired', async () => {
  const db = app.locals.db;
  boards['https://api.ashbyhq.com/posting-api/job-board/tinyrocket?includeCompensation=true'].jobs.shift(); // Founding Engineer filled
  companies.find((c) => c.name === 'Quiet Lab').team_size = 1200;
  const stats = await app.locals.importer.start();
  assert.deepEqual(stats.errors, []);
  assert.ok(stats.roles_closed >= 1);
  assert.equal(db.prepare("SELECT status FROM roles WHERE title = 'Founding Engineer'").get().status, 'closed', 'claimed startups still sync from their board');
  assert.equal(db.prepare("SELECT status FROM startups WHERE name = 'Quiet Lab'").get().status, 'retired');
  assert.equal(db.prepare("SELECT status FROM roles WHERE external_id = 'greenhouse:7'").get().status, 'closed');
  assert.equal(db.prepare("SELECT COUNT(*) n FROM import_runs WHERE finished_at IS NOT NULL").get().n, 3);
});

test('admin can see import history and start a run', async () => {
  const admin = client();
  await admin.signIn('admin@hireme.test', 'dev');
  const info = (await admin.req('GET', '/admin/import')).body;
  assert.equal(info.runs.length, 3);
  assert.equal(info.running, false);
  assert.equal((await admin.req('POST', '/admin/import')).status, 202);
  const dev = client();
  await dev.signIn('nope@example.com', 'dev');
  assert.equal((await dev.req('POST', '/admin/import')).status, 403);
  await app.locals.importer.start(); // let it finish before the server closes
});

test('a guessed Greenhouse board that names another company is not this startup’s', async () => {
  const { belongsToOther } = await import('../src/importer.js');
  const xion = [{ title: 'Frontend', company: 'XION' }, { title: 'Design', company: 'XION' }];
  assert.equal(belongsToOther(xion, 'Burnt'), true);
  assert.equal(belongsToOther(xion, 'XION'), false);
  assert.equal(belongsToOther([{ company: 'Burnt Labs' }], 'Burnt'), false);
  assert.equal(belongsToOther([{ title: 'x' }], 'Burnt'), false, 'boards that don’t name a company are judged other ways');
});

test('Workable: board links on a company site, and its public jobs feed', async () => {
  const { fetchBoard } = await import('../src/importer.js');
  assert.deepEqual(findBoardLinks('<a href="https://apply.workable.com/acme/">Jobs</a> <a href="https://apply.workable.com/j/81B46579FE">one job</a> <a href="https://globex.workable.com">old</a>'), [
    { ats: 'workable', slug: 'acme' },
    { ats: 'workable', slug: 'globex' },
  ]);
  const feed = {
    name: 'Acme',
    jobs: [
      { title: 'Software Engineer', shortcode: 'A1', telecommuting: true, country: 'United States', city: 'Austin', state: 'Texas', application_url: 'https://apply.workable.com/j/A1/apply', published_on: '2026-11-20', description: '<p>React and Node</p>' },
      { title: 'Software Engineer', shortcode: 'B2', telecommuting: true, country: 'Mexico', city: '', state: '', description: '<p>US hours</p>' },
      { title: 'Backend Engineer', shortcode: 'C3', telecommuting: false, country: 'United States', city: 'San Francisco', state: 'California', description: '' },
    ],
  };
  const urls = [];
  const jobs = await fetchBoard('workable', 'acme', async (u) => (urls.push(u), feed));
  assert.equal(urls[0], 'https://www.workable.com/api/accounts/acme?details=true');
  assert.deepEqual(
    jobs.map((j) => [j.external_id, j.location, j.work_mode]),
    [
      ['workable:A1', 'Remote', 'remote'],
      ['workable:B2', 'Remote · Mexico', 'remote'],
      ['workable:C3', 'San Francisco, California, United States', 'onsite'],
    ],
  );
  assert.equal(jobs[0].apply_url, 'https://apply.workable.com/j/A1/apply');
  assert.equal(jobs[1].apply_url, 'https://apply.workable.com/j/B2/apply');
  assert.equal(jobs[0].description, 'React and Node');
  assert.equal(jobs[0].company, 'Acme');
  assert.equal(await fetchBoard('workable', 'gone', async () => null), null, 'no such account');
});
