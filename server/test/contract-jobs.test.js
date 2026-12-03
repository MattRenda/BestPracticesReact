import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { employmentOf, fetchBoard } from '../src/importer.js';
import { importHn, parseFreelancerPost, parseHiringPost } from '../src/hn.js';

test('job type from each job system’s own label, else the title', () => {
  assert.equal(employmentOf('Contract'), 'contract'); // Ashby employmentType
  assert.equal(employmentOf('PartTime'), 'parttime');
  assert.equal(employmentOf('FullTime'), 'fulltime');
  assert.equal(employmentOf('Intern'), 'internship');
  assert.equal(employmentOf('Freelance'), 'contract'); // Lever commitment
  assert.equal(employmentOf('Temporary'), 'contract');
  assert.equal(employmentOf('', 'Frontend Engineer (Contract)'), 'contract'); // Greenhouse: the title
  assert.equal(employmentOf('', 'Fractional CTO'), 'contract');
  assert.equal(employmentOf('', 'Senior Software Engineer'), '');
});

test('Workable and Lever feeds carry the job type', async () => {
  const wk = await fetchBoard('workable', 'acme', async () => ({ name: 'Acme', jobs: [{ title: 'Engineer', shortcode: 'A', telecommuting: true, country: 'United States', employment_type: 'Contract', description: '' }] }));
  assert.equal(wk[0].employment, 'contract');
  const lv = await fetchBoard('lever', 'acme', async () => [{ id: '1', text: 'Engineer', categories: { commitment: 'Part-time', location: 'Remote' }, lists: [] }]);
  assert.equal(lv[0].employment, 'parttime');
});

test('Hacker News: "Who is hiring?" headers say contract; freelancer gigs are read, people seeking work are not', () => {
  assert.equal(parseHiringPost('Acme | Backend Engineer | Remote | Contract<p>Email jobs@acme.io').employment, 'contract');
  assert.equal(parseHiringPost('Acme | Backend Engineer | Remote | Full-time<p>Email jobs@acme.io').employment, 'fulltime');
  const gig = parseFreelancerPost('SEEKING FREELANCER | Remote | React developer to finish our Next.js dashboard<p>About 3 weeks, $80/hr. Email jobs@acme.io');
  assert.deepEqual([gig.company, gig.title, gig.workMode, gig.email, gig.employment], ['Acme', 'React developer to finish our Next.js dashboard', 'remote', 'jobs@acme.io', 'contract']);
  const anon = parseFreelancerPost('SEEKING FREELANCER | Remote | Python script for scraping invoices<p>Small job. sam@gmail.com');
  assert.deepEqual([anon.company, anon.title], ['Freelance client', 'Python script for scraping invoices'], 'a description of the work isn’t a company');
  assert.equal(parseFreelancerPost('SEEKING WORK | Remote | Full-stack developer<p>me@gmail.com'), null, 'a freelancer advertising themselves');
  assert.equal(parseFreelancerPost('SEEKING FREELANCER | Remote | Logo designer<p>hi@x.com'), null, 'not developer work');
  assert.equal(parseFreelancerPost('SEEKING FREELANCER | Remote | React developer<p>Apply on our site.'), null, 'no email to reply to');
});

test('the freelancer thread is imported as contract gigs that take email applications', async () => {
  const db = openDb(':memory:');
  const pages = {
    'https://hn.algolia.com/api/v1/search_by_date?tags=story,author_whoishiring&hitsPerPage=12': {
      hits: [
        { objectID: '7000', title: 'Ask HN: Freelancer? Seeking freelancer? (December 2026)' },
        { objectID: '7001', title: 'Ask HN: Who is hiring? (December 2026)' },
      ],
    },
    'https://hn.algolia.com/api/v1/items/7000': {
      children: [
        { id: 7101, created_at: '2026-12-01T16:00:00Z', text: 'SEEKING FREELANCER | Remote | React developer to finish our Next.js dashboard<p>About 3 weeks, $80/hr. Email jobs@acme.io' },
        { id: 7102, created_at: '2026-12-01T17:00:00Z', text: 'SEEKING FREELANCER | Remote | Python script for scraping invoices<p>Small job. sam@gmail.com' },
        { id: 7103, created_at: '2026-12-01T18:00:00Z', text: 'SEEKING WORK | Remote | Full-stack developer<p>me@gmail.com' },
      ],
    },
    'https://hn.algolia.com/api/v1/items/7001': { children: [] },
  };
  const fetchImpl = async (url) => ({ ok: !!pages[url], status: pages[url] ? 200 : 404, json: async () => pages[url] });
  const stats = { startups_added: 0, roles_added: 0, roles_updated: 0, roles_closed: 0 };
  const n = await importHn(db, { fetchImpl, stats, log: {} });
  assert.equal(n.gigs, 2);
  const roles = db.prepare('SELECT r.title, r.employment, r.apply_email, r.work_mode, s.name, s.headcount, s.stage FROM roles r JOIN startups s ON s.id = r.startup_id ORDER BY r.id').all();
  assert.deepEqual(
    roles.map((r) => [r.name, r.title, r.employment, r.apply_email, r.work_mode, r.headcount, r.stage]),
    [
      ['Acme', 'React developer to finish our Next.js dashboard', 'contract', 'jobs@acme.io', 'remote', 0, 'Freelance gig'],
      ['Freelance client', 'Python script for scraping invoices', 'contract', 'sam@gmail.com', 'remote', 0, 'Freelance gig'],
    ],
  );
});
