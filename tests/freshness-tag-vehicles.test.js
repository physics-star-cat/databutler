// freshness/0.1 on vehicle recall answers (UK, FR, JP): the dataset's own dates, in the body, merged with the envelope.
const test = require('node:test');
const assert = require('node:assert/strict');
const V = require('../api/_vehicles');
const { withEnvelope } = require('../api/_envelope');
const { ALL_TOOLS } = require('../api/_registry');
const { invoke } = require('./helpers');
const r = require('../api/_routes/r');

const at = (iso) => new Date(`${iso}T12:00:00Z`);
const dayBefore = (d) => new Date(Date.parse(`${d}T12:00:00Z`) - 86400000).toISOString().slice(0, 10);

const CASES = [
  ['UK', V.UK, 'ukRecallsForModel', { make: 'Vauxhall', model: 'Corsa' }],
  ['UK', V.UK, 'ukRecallsSearch', { text: 'airbag' }],
  ['FR', V.FR, 'frRecallsForModel', { brand: 'peugeot', model: '208' }],
  ['FR', V.FR, 'frRecallsSearch', { text: 'airbag' }],
  ['JP', V.JP, 'jpRecallsForModel', { make: 'toyota', model: 'prius' }],
  ['JP', V.JP, 'jpComplaintsSummary', { make: 'honda', model: 'n-box' }],
];

for (const [cc, D, fn, args] of CASES) {
  test(`${cc} ${fn}: tag uses verifiedDate and nextScheduledRefresh; 100 before the refresh date, 0 from it`, () => {
    const before = V[fn](args, at(D.verifiedDate)).freshness;
    assert.equal(before.v, 'freshness/0.1');
    assert.equal(before.verified, D.verifiedDate);
    assert.equal(before.next, D.nextScheduledRefresh);
    assert.equal(before.cadence, 'continuous');
    assert.equal(before.score, 100);
    assert.equal(before.until, dayBefore(D.nextScheduledRefresh));
    assert.equal(before.tag, `FRESH: 100 [v${D.verifiedDate} n${D.nextScheduledRefresh}]`);
    const after = V[fn](args, at(D.nextScheduledRefresh)).freshness;
    assert.equal(after.score, 0);
    assert.equal(after.band, 'unconfirmed');
  });
}

test('coverage misses and input errors carry no tag', () => {
  assert.equal(V.ukRecallsForModel({ make: 'zzzzqx' }).freshness, undefined);
  assert.equal(V.ukRecallsSearch({}).freshness, undefined);
  assert.equal(V.jpRecallsForModel({ make: 'toyota', model: 'zzzz' }).freshness, undefined);
});

test('envelope keeps the tag and merges the dataset block into one freshness; cite text carries the tag', () => {
  const tool = ALL_TOOLS.uk_recalls_for_model;
  const args = { make: 'Vauxhall', model: 'Corsa' };
  const out = withEnvelope(tool, args, tool.run(args));
  assert.equal(out.freshness.verifiedDate, V.UK.verifiedDate);
  assert.ok(['fresh', 'due', 'overdue'].includes(out.freshness.staleness));
  assert.equal(out.freshness.v, 'freshness/0.1');
  assert.match(out.freshness.tag, /^FRESH: (100|0) \[v/);
  assert.ok(out.cite.text.endsWith(`; ${out.freshness.tag}`));
});

test('get_fact over MCP/REST keeps its tag (the envelope no longer overwrites it)', () => {
  const tool = require('../api/_facts_tools').getFact;
  const args = { key: 'uk/income-tax/personal-allowance' };
  const out = withEnvelope(tool, args, tool.run(args));
  assert.equal(out.freshness.v, 'freshness/0.1');
  assert.match(out.freshness.tag, /^FRESH: /);
  assert.ok(out.freshness.verifiedDate);
});

test('/r/ citation page shows the tag as visible text and in <meta name="freshness">', async () => {
  const res = await invoke(r, undefined, { method: 'GET', url: '/api/r?path=vehicles/uk/recalls&make=vauxhall&model=corsa' });
  assert.equal(res.status, 200);
  const html = String(res.raw);
  assert.match(html, /<meta name="freshness" content="FRESH: (100|0) \[v/);
  assert.match(html, /Freshness (100|0) \((current|due|unconfirmed)\): checked /);
});

test('vehicles server instructions describe freshness as a plain statement', () => {
  const vehicles = require('../api/_areas/vehicles');
  assert.match(vehicles.server.instructions, /carries `freshness` \(freshness\/0\.1\)/);
});
