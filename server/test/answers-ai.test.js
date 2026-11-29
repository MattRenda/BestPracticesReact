import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { draftAnswer, matchOption, NOT_AVAILABLE } from '../src/apply/ai.js';

test('a model reply that is close to an option still picks that option', () => {
  const opts = ['Yes', 'No', 'I prefer not to say'];
  assert.equal(matchOption(opts, 'Yes.'), 'Yes');
  assert.equal(matchOption(opts, 'Yes, I am'), 'Yes');
  assert.equal(matchOption(opts, '- No'), 'No');
  assert.equal(matchOption(opts, '"I prefer not to say"'), 'I prefer not to say');
  assert.equal(matchOption(opts, 'UNKNOWN'), 'I prefer not to say');
  assert.equal(matchOption(['Bachelor’s degree', 'Master’s degree'], 'bachelor’s'), 'Bachelor’s degree');
  assert.equal(matchOption(['Red', 'Blue'], 'Green'), '');
});

test('the model never puts UNKNOWN on a form: it says "Not available."; date fields get a date or nothing', async () => {
  const replies = { zip: 'UNKNOWN', grad: 'I graduated on 2017-05-20.', gpa: 'Not available.', pair: 'Yes, definitely.' };
  const srv = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const q = JSON.parse(body).messages.at(-1).content;
      const key = /ZIP/.test(q) ? 'zip' : /graduat/.test(q) ? 'grad' : /GPA/.test(q) ? 'gpa' : 'pair';
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ message: { role: 'assistant', content: replies[key] } }));
    });
  });
  await new Promise((r) => srv.listen(0, r));
  const env = { OLLAMA_URL: `http://127.0.0.1:${srv.address().port}` };
  const profile = { name: 'Dana Dev', skills: 'React' };
  const job = { company: 'Lumen', title: 'Engineer' };
  assert.equal(await draftAnswer(env, profile, 'd@example.com', job, 'ZIP code', true), NOT_AVAILABLE);
  assert.equal(await draftAnswer(env, profile, 'd@example.com', job, 'What is your GPA?', true), NOT_AVAILABLE);
  assert.equal(await draftAnswer(env, profile, 'd@example.com', job, 'When did you graduate?', true, [], 'date'), '2017-05-20');
  assert.equal(await draftAnswer(env, profile, 'd@example.com', job, 'Do you enjoy pairing?', true, ['Yes', 'No']), 'Yes');
  srv.close();
});
