import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { enhanceAnswer } from '../src/apply/ai.js';

test('a brief answer to an open question is written up; facts, yes/no, links and full answers are left alone', async () => {
  const prompts = [];
  const srv = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const msg = JSON.parse(body).messages.at(-1).content;
      prompts.push(msg);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ message: { role: 'assistant', content: 'I built website-building software end to end in React and Node, from the editor to publishing. The hard part was keeping the editor fast as pages grew.' } }));
    });
  });
  await new Promise((r) => srv.listen(0, r));
  const env = { OLLAMA_URL: `http://127.0.0.1:${srv.address().port}` };
  const p = { name: 'Dana Dev', skills: 'React, Node.js', experience: 'Engineer at X' };

  const out = await enhanceAnswer(env, p, 'd@example.com', "What is the most difficult thing you've worked on, or done? Why?", 'I made website building software');
  assert.match(out, /website-building software end to end/);
  assert.match(prompts[0], /Their answer: "I made website building software"/, 'their words are the basis');

  const asked = prompts.length;
  assert.equal(await enhanceAnswer(env, p, 'd@example.com', 'Are you a U.S. citizen?', 'Yes'), 'Yes');
  assert.equal(await enhanceAnswer(env, p, 'd@example.com', 'What is your salary expectation?', '$150k'), '$150k');
  assert.equal(await enhanceAnswer(env, p, 'd@example.com', 'Link to your portfolio', 'https://dana.dev'), 'https://dana.dev');
  const long = 'word '.repeat(45).trim();
  assert.equal(await enhanceAnswer(env, p, 'd@example.com', 'Tell us about yourself', long), long);
  assert.equal(prompts.length, asked, 'none of those went to the model');

  assert.equal(await enhanceAnswer({}, p, 'd@example.com', 'Why us?', 'Great team'), 'Great team', 'no model: unchanged');
  srv.close();
});
