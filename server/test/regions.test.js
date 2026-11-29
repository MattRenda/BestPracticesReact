import { test } from 'node:test';
import assert from 'node:assert/strict';
import { regionLimit, livesInRegion } from '../src/regions.js';

test('roles for another region are recognized; ones open to the US are not', () => {
  const limited = [
    [{ title: 'Software Engineer - Latam', location: 'Remote' }, 'latam'],
    [{ title: 'Software Engineer', location: 'Denver, Colorado', description: 'This application is open specifically for Chile based engineers.' }, 'latam'],
    [{ title: 'Senior Engineer', location: 'Remote (EMEA)' }, 'europe'],
    [{ title: 'Backend Engineer', location: 'London, UK' }, 'europe'],
    [{ title: 'Full Stack Engineer', location: 'Bengaluru, India' }, 'apac'],
    [{ title: 'Engineer', location: 'Remote', description: 'You must be based in Brazil to apply.' }, 'latam'],
  ];
  for (const [role, g] of limited) assert.ok(regionLimit(role)?.includes(g), JSON.stringify(role));
  const open = [
    { title: 'Engineer', location: 'Remote - US or Canada' },
    { title: 'Engineer', location: 'Remote (Americas)' },
    { title: 'Engineer', location: 'San Francisco, CA' },
    { title: 'Engineer (US only)', location: 'Remote' },
    { title: 'Engineer', location: 'Remote', description: 'Join us! We build tools for teams in Brazil and Mexico.' },
    { title: 'Engineer', location: 'Remote', description: 'Candidates must be located in the US.' },
  ];
  for (const role of open) assert.equal(regionLimit(role), null, JSON.stringify(role));
});

test('a developer sees a region’s roles only when based there', () => {
  assert.equal(livesInRegion('Lincoln, CA', ['latam']), false);
  assert.equal(livesInRegion('', ['latam']), false);
  assert.equal(livesInRegion('Santiago, Chile', ['latam']), true);
  assert.equal(livesInRegion('Lincoln, CA', null), true);
});

test('anything outside the US is filtered for a US developer: cities and foreign-currency pay too', () => {
  const out = (role) => !livesInRegion('Rocklin, CA', regionLimit(role));
  for (const role of [
    { title: 'Product Engineer (all levels)', location: 'Remote; London', description: 'Range based on experience and location £75K - £200K' },
    { title: 'Engineer', location: 'Berlin' },
    { title: 'Engineer', location: 'Toronto, ON' },
    { title: 'Engineer', location: 'Bengaluru' },
    { title: 'Engineer', location: 'Remote', description: 'Salary: €60,000 - €80,000' },
  ])
    assert.ok(out(role), JSON.stringify(role));
  for (const role of [
    { title: 'Engineer', location: 'Remote', description: 'Salary $150k-$180k. We also have an office in London.' },
    { title: 'Engineer', location: 'New York or London' },
    { title: 'Engineer', location: 'Dublin, CA' },
    { title: 'Engineer', location: 'Paris, TX' },
    { title: 'Engineer', location: 'Waterloo, IA' },
    { title: 'Engineer', location: 'Remote' },
  ])
    assert.ok(!out(role), JSON.stringify(role));
  assert.equal(livesInRegion('London, UK', regionLimit({ title: 'Engineer', location: 'Remote; London' })), true, 'someone in London still sees it');
});
