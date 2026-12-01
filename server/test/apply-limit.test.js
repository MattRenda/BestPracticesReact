import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDb } from '../src/db.js';
import { createApplier } from '../src/apply/agent.js';

test('the daily limit says when the next application can go: when the oldest send that counts turns 24 hours old', () => {
  const db = openDb(':memory:');
  const logs = [];
  const applier = createApplier(db, {
    dataDir: mkdtempSync(path.join(tmpdir(), 'hireme-limit-')),
    autoStart: false,
    dailyCap: 2,
    log: { info: (m) => logs.push(m), warn() {}, error() {} },
  });
  const dev = db.prepare("INSERT INTO users (email, role) VALUES ('d@example.com', 'dev')").run().lastInsertRowid;
  const sid = db.prepare("INSERT INTO startups (name, website, domain, headcount) VALUES ('Acme', 'https://acme.example', 'acme.example', 8)").run().lastInsertRowid;
  const role = () => db.prepare("INSERT INTO roles (startup_id, title) VALUES (?, 'Engineer')").run(sid).lastInsertRowid;
  const app = (state, ago) => db.prepare(`INSERT INTO applications (dev_id, role_id, state, updated_at) VALUES (?, ?, ?, datetime('now', ?))`).run(dev, role(), state, ago);

  app('submitted', '-30 hours'); // too old to count
  app('submitted', '-20 hours');
  let l = applier.limitFor(dev);
  assert.deepEqual([l.used, l.cap, l.nextAt], [1, 2, null]);

  app('submitted', '-5 hours');
  app('queued', '-1 minutes');
  l = applier.limitFor(dev);
  assert.equal(l.used, 2);
  assert.equal(l.queued, 1);
  // The -20h send turns 24 hours old in about 4 hours.
  const inMs = new Date(l.nextAt).getTime() - Date.now();
  assert.ok(Math.abs(inMs - 4 * 3600_000) < 60_000, `next in ${inMs}ms`);

  // The queue holds it, and says so in the logs once.
  applier.tick();
  applier.tick();
  assert.equal(logs.filter((m) => /daily limit reached/.test(m)).length, 1);
  assert.equal(db.prepare("SELECT state FROM applications WHERE state = 'queued'").all().length, 1);
  applier.stop();
});

test('no daily limit by default: after 40 sends in a day the next one still goes', async () => {
  const db = openDb(':memory:');
  const applier = createApplier(db, { dataDir: mkdtempSync(path.join(tmpdir(), 'hireme-nolimit-')), autoStart: false, env: {}, log: { info() {}, warn() {}, error() {} } });
  const dev = db.prepare("INSERT INTO users (email, role) VALUES ('d@example.com', 'dev')").run().lastInsertRowid;
  const sid = db.prepare("INSERT INTO startups (name, website, domain, headcount) VALUES ('Acme', 'https://acme.example', 'acme.example', 8)").run().lastInsertRowid;
  const role = () => db.prepare("INSERT INTO roles (startup_id, title) VALUES (?, 'Engineer')").run(sid).lastInsertRowid;
  for (let i = 0; i < 40; i++) db.prepare("INSERT INTO applications (dev_id, role_id, state, updated_at) VALUES (?, ?, 'submitted', datetime('now', '-1 hours'))").run(dev, role());
  const queued = db.prepare("INSERT INTO applications (dev_id, role_id, state, updated_at) VALUES (?, ?, 'queued', datetime('now', '-1 minutes'))").run(dev, role()).lastInsertRowid;
  const l = applier.limitFor(dev);
  assert.deepEqual([l.used, l.cap, l.nextAt], [40, null, null]);
  await applier.tick();
  assert.notEqual(db.prepare('SELECT state FROM applications WHERE id = ?').get(queued).state, 'queued', 'it was picked up');
  applier.stop();
});
