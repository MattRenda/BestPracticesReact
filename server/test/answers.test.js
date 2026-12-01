import { test } from 'node:test';
import assert from 'node:assert/strict';
import { autoAnswer } from '../src/apply/answers.js';
import { formDefaults } from '../src/apply/agent.js';

const profile = {
  name: 'Matthew J Renda', headline: 'Senior Software Engineer · React, Express, JavaScript', location: 'Sacramento, CA', years: 10,
  skills: 'React, Express, JavaScript, Node, HTML, CSS, Azure, Azure DevOps, AWS, Jest', work_pref: 'any', work_authorized: 'yes', needs_sponsorship: 'no',
  experience: 'Senior Software Engineer — California DMV · 7/14/2022 – Present\n- Build and maintain the DMV website with React and Node.\n\nEducation\nBS Computer Science, California State University, Sacramento',
  links: { linkedin: 'https://linkedin.com/in/matt' },
};
const job = { company: 'Acme', title: 'Senior Full-Stack Engineer', description: 'We use TypeScript, React and Postgres.' };
const ask = (question, options = [], short = true) => autoAnswer({ question, options, short, profile, defaults: formDefaults(profile), job });
const YN = ['Select...', 'Yes', 'No'];

test('preferences and availability lean yes', () => {
  assert.equal(ask('Are you willing to relocate to New York?', YN), 'Yes');
  assert.equal(ask('Are you able to work from our SF office 4 days a week?', YN), 'Yes');
  assert.equal(ask('Are you comfortable working in a fast-paced startup environment?', YN), 'Yes');
  assert.equal(ask('When can you start?'), 'Immediately', 'as soon as possible by default');
  assert.equal(ask('When can you start a new role?', ['Select...', 'Within 2 weeks', 'Within 1 month', '1-3 months']), 'Within 2 weeks', 'the earliest choice');
  assert.equal(ask('What is your notice period?', ['None', '1 week', '2 weeks']), 'None');
  assert.equal(ask('How soon could you start?', ['One month', 'Two weeks', 'Three months']), 'Two weeks');
  assert.equal(ask('Are you currently located in New York?'), "No, I'm based in Sacramento, CA, and I'm open to relocating");
  assert.equal(ask('Are you currently located in the US?', YN), 'Yes');
});

test('skills: yes when the resume shows it or something close; honest otherwise', () => {
  assert.equal(ask('Do you have experience with React?', YN), 'Yes');
  assert.equal(ask('Do you have experience with TypeScript?', YN), 'Yes', 'JavaScript is close enough');
  assert.equal(ask('Do you have hands-on experience with Postgres?', YN), 'No', 'nothing database-related on the resume');
  assert.equal(ask('How many years of experience do you have with React?', ['0-2', '3-5', '6-9', '10+']), '10+');
  assert.equal(ask('Rate your Kubernetes experience', ['Beginner', 'Intermediate', 'Advanced', 'Expert']), 'Intermediate', 'Azure DevOps is related; never "Expert"');
  assert.equal(ask('What level are you?', ['Junior', 'Mid-level', 'Senior', 'Staff']), 'Senior');
});

test('the few things that stay strictly accurate', () => {
  assert.equal(ask('Are you legally authorized to work in the United States?', YN), 'Yes');
  assert.equal(ask('Will you now or in the future require visa sponsorship?', YN), 'No');
  assert.equal(ask('Are you a US citizen?', YN), '', 'only what they told HireMe: authorized, not citizenship');
  assert.equal(ask('What is your US citizenship status?'), "Authorized to work in the US; I don't need sponsorship");
  assert.equal(ask('Do you have a Bachelor’s degree in Computer Science?', YN), 'Yes', 'from the education on the resume');
  assert.equal(ask('Do you hold an active security clearance?', YN), 'No');
  assert.equal(ask('Have you ever been convicted of a felony?', YN), '');
  assert.equal(ask('Gender', ['Male', 'Female', 'Decline to self-identify']), 'Decline to self-identify');
});

test('everything else gets a positive, grounded answer', () => {
  assert.equal(ask('I consent to a background check', YN), 'Yes');
  assert.equal(ask('Have you previously applied to Acme?', YN), 'No');
  assert.equal(ask('How did you hear about us?', ['LinkedIn', 'Job board', 'Friend']), 'Job board');
  assert.equal(ask('What are your salary expectations?'), 'Flexible — happy to discuss');
  const why = ask('Why do you want to work at Acme?', [], false);
  assert.match(why, /^Acme's work lines up/);
  assert.match(why, /10 years of experience, working mostly with React/);
  assert.ok(why.length < 500, 'not over the top');
  assert.match(ask('Tell us about a project you are proud of', [], false), /Right now I build and maintain the DMV website/);
  assert.equal(ask('Which team are you most interested in?', ['Select...', 'Platform', 'Growth']), 'Platform');
});

test('where did you find us / who referred you: the truth (HireMe or the HN thread), never blank', async () => {
  const { autoAnswer } = await import('../src/apply/answers.js');
  const profile = { name: 'Dana Dev', skills: 'React' };
  const q = (question, job = {}, options = []) => autoAnswer({ question, options, short: true, profile, defaults: {}, job });
  assert.equal(q('Who referred you or where did you see our job ad?'), 'Found it on HireMe (a job board for startups)');
  assert.equal(q('How did you hear about us?', { source: 'hn' }), 'Found it on Hacker News “Who is hiring?” thread');
  assert.equal(q('Who referred you?'), 'No referral. I found the role on HireMe (a job board for startups).');
  assert.equal(q('Were you referred by a current employee?', {}, ['Yes', 'No']), 'No');
  assert.equal(q('How did you hear about this job?', {}, ['LinkedIn', 'Job board', 'Friend']), 'Job board');
  assert.equal(q('Source of application', { source: 'hn' }, ['LinkedIn', 'Hacker News', 'Other']), 'Hacker News');
});

test('citizenship: answered from the profile once the developer says, never guessed; location reads "currently"', () => {
  const as = (us_citizen) => (question, options = []) => autoAnswer({ question, options, short: true, profile: { ...profile, us_citizen }, defaults: formDefaults(profile), job });
  const citizen = as('yes');
  assert.equal(citizen('Are you a U.S. Citizen? (Required for ITAR)', YN), 'Yes');
  assert.equal(citizen('Are you currently a US Citizen?'), 'Yes');
  assert.equal(citizen('What is your citizenship status?', ['U.S. Citizen', 'Green Card Holder', 'Visa holder']), 'U.S. Citizen');
  assert.equal(citizen('What is your citizenship status?', ['Non-U.S. citizen', 'U.S. citizen']), 'U.S. citizen');
  const not = as('no');
  assert.equal(not('Are you a U.S. Citizen? (Required for ITAR)', YN), 'No');
  assert.equal(not('What is your US citizenship status?'), "Authorized to work in the US; I don't need sponsorship", 'falls back to what they said');
  assert.equal(as('')('Are you currently a US Citizen?', YN), '', 'not said: comes back to the developer');
  assert.equal(ask('Where are you currently located?'), 'Sacramento, CA');
});

test('fallbacks: unknown questions come back to the developer; grades are never made up; other people’s details are never filled in', () => {
  assert.equal(ask('What was (or currently is) your PPA?'), 'Happy to share my transcript on request.', 'never a made-up grade');
  assert.equal(ask('What is your GPA?'), 'Happy to share my transcript on request.');
  assert.equal(ask('What did you study at university, and what were your grades?'), 'BS Computer Science, California State University, Sacramento. Happy to share my transcript on request.');
  assert.equal(ask("What's your referrer's email?"), '');
  assert.equal(ask('Reference name and phone number'), '');
  assert.equal(ask('What is your favorite data structure?'), '', 'not an introduction in disguise');
  assert.match(ask('Tell us about yourself', [], false), /10 years of experience/);
  assert.match(ask('What are you looking for in your next role?', [], false), /own features end to end/);
  const intro = "I'm a full-stack engineer who ships. I like small, steady steps.";
  const bioAnswer = autoAnswer({ question: 'Tell us about yourself', options: [], short: false, profile: { ...profile, bio: intro }, defaults: formDefaults(profile), job });
  assert.equal(bioAnswer, intro, 'a bio that already introduces them is used as is, not repeated');
});

test('time zone, references and address are answered from the profile; ZIP, criminal history and birth date stay theirs', () => {
  const p = { ...profile, location: 'Rocklin, CA' };
  const q = (question, options = []) => autoAnswer({ question, options, short: true, profile: p, defaults: formDefaults(p), job });
  assert.equal(q('What time zone are you in?'), 'Pacific Time (PT)');
  assert.equal(q('Which time zone are you based in?', ['Eastern (ET)', 'Central (CT)', 'Mountain (MT)', 'Pacific (PT)']), 'Pacific (PT)');
  assert.equal(q('Can you provide references?', ['Yes', 'No']), 'Yes');
  assert.equal(q('References'), 'Available on request');
  assert.equal(q("Reference's phone number"), '', 'someone else’s details');
  assert.equal(q('What is your current address?'), 'Rocklin, CA');
  assert.equal(q('Zip code'), '');
  assert.equal(q('What is your date of birth?'), '');
  assert.equal(q('Have you ever been convicted of a felony?', ['Yes', 'No']), '');
});

test('“current place of residence” gets the profile location', () => {
  assert.equal(ask('🏠 What is your current place of residence?'), 'Sacramento, CA');
});

test('Work authorization with sentences for options: the one that matches the profile, never "not authorized" by accident', () => {
  const p = { location: 'Rocklin, CA', work_authorized: 'yes', needs_sponsorship: 'no', skills: 'React' };
  const q = 'Please select the option that best describes your current work authorization status in the country selected above.';
  const opts = ['I am not currently authorized to work in this country', 'I am authorized to work in this country but will require sponsorship', 'I am authorized to work in this country for any employer'];
  const ask = (profile, options = opts) => autoAnswer({ question: q, options, profile, defaults: {}, job: {} });
  assert.equal(ask(p), 'I am authorized to work in this country for any employer');
  assert.equal(ask({ ...p, needs_sponsorship: 'yes' }), 'I am authorized to work in this country but will require sponsorship');
  assert.equal(ask({ ...p, needs_sponsorship: 'yes' }, [opts[0], opts[2]]), ''); // no option says it: ask them
  assert.equal(ask({ ...p, work_authorized: 'no' }), 'I am not currently authorized to work in this country');
  assert.equal(ask({ ...p, needs_sponsorship: '' }), '');
  assert.equal(ask(p, ['Yes', 'No']), 'Yes');
});

test('Which country: from where they live; "job posting" in the question is not "how did you hear about us"', () => {
  const p = { location: 'Rocklin, CA', skills: 'React' };
  const q = 'This role is based in either the United States or Canada, depending on the job posting. In which country are you applying to work?';
  const ask = (options, profile = p) => autoAnswer({ question: q, options, profile, defaults: {}, job: {} });
  assert.equal(ask([]), 'United States');
  assert.equal(ask(['Canada', 'United States']), 'United States');
  assert.equal(ask(['Canada', 'United States of America', 'Mexico']), 'United States of America');
  assert.equal(ask(['Canada', 'Mexico']), '');
  assert.equal(ask([], { location: 'Toronto' }), '');
  assert.match(autoAnswer({ question: 'Where did you see this job posting?', options: [], profile: p, defaults: {}, job: {} }), /HireMe/);
});

test('The positive pick never lands on an option that says no', () => {
  const p = { location: 'Rocklin, CA', skills: 'React' };
  assert.equal(autoAnswer({ question: 'Pick one', options: ["I can't commute", 'I am not able to', 'Yes, I can'], profile: p, defaults: {}, job: {} }), 'Yes, I can');
});

test('"Location" on its own is where they live; with suggestions, the one in their state', () => {
  const p = { location: 'Rocklin, CA', skills: 'React' };
  const ask = (options) => autoAnswer({ question: 'Location', options, profile: p, defaults: {}, job: {} });
  assert.equal(ask([]), 'Rocklin, CA');
  assert.equal(ask(['Rocklin, Nova Scotia, Canada', 'Rocklin, California, United States']), 'Rocklin, California, United States');
  assert.equal(ask(['Rocklin, Nova Scotia, Canada']), '', 'never the same name somewhere else');
});

test('"How did you hear": Other before a guess like "Online community"', () => {
  const o = ['LinkedIn', 'Render careers page', 'Employee referral', 'Online community (Slack, Discord, Reddit, etc.)', 'Search engine (Google, etc.)', 'Other'];
  assert.equal(autoAnswer({ question: 'How did you hear about Render?', options: o, profile: { location: 'Rocklin, CA' }, defaults: {}, job: { company: 'Render' } }), 'Other');
});

test('an open question in a one-line box still gets an answer ("Why are you interested in Overview and this role?")', () => {
  const p = { name: 'Matthew Renda', location: 'Rocklin, CA', skills: 'React, Node.js', headline: 'Full-stack engineer', experience: 'Software Engineer at State of California' };
  const job = { company: 'Overview', title: 'Application Controls Engineer' };
  const ask = (question) => autoAnswer({ question, options: [], short: true, profile: p, defaults: {}, job });
  assert.match(ask('Why are you interested in Overview and this role?'), /^Overview's work lines up/);
  assert.equal(ask('Tell us about a system you installed or integrated on a production line. What was your role?'), '', 'not something to make up');
  assert.ok(!ask('What is your expected base salary range?'), 'salary isn’t an open question');
});
