// freshness/0.1 (docs/FRESHNESS_TAG.md): the score, band, tag, aggregation, and where they appear in served records.
const test = require('node:test');
const assert = require('node:assert/strict');
const T = require('../api/_freshness_tag');
const F = require('../api/_facts');
const R = require('../api/_facts_render');
const { getFact: getFactTool } = require('../api/_facts_tools');

const at = (iso) => new Date(`${iso}T16:00:00Z`);
const BANK = { verifiedDate: '2026-12-12', changeCadence: 'scheduled', nextExpectedChange: '2026-12-17' };
const PA = { verifiedDate: '2026-10-04', changeCadence: 'annual', nextExpectedChange: '2027-04-06' };
const FEE = { verifiedDate: '2026-10-04', changeCadence: 'irregular', nextExpectedChange: null };

test('calendar fact: 100 until next, due within 7 days, 0 from next on', () => {
  const t = T.tagOf(BANK, { now: at('2026-12-12') });
  assert.equal(t.score, 100);
  assert.equal(t.band, 'due');
  assert.equal(t.until, '2026-12-16');
  assert.equal(t.tag, 'FRESH: 100 [v2026-12-12 n2026-12-17]');
  assert.equal(T.tagOf(BANK, { now: at('2026-12-09') }).band, 'current');
  const after = T.tagOf(BANK, { now: at('2026-12-17') });
  assert.equal(after.score, 0);
  assert.equal(after.band, 'unconfirmed');
  assert.equal(after.until, null);
});

test('calendar fact ignores age and the caller horizon: Personal Allowance at 69 days is 100', () => {
  const t = T.tagOf(PA, { now: at('2026-12-12'), horizonDays: 30 });
  assert.equal(t.score, 100);
  assert.equal(t.band, 'current');
  assert.equal(t.horizonDays, undefined);
});

test('undated fact decays linearly over the horizon (default 90 days)', () => {
  assert.equal(T.tagOf(FEE, { now: at('2026-12-12') }).score, 23.3);
  assert.equal(T.tagOf(FEE, { now: at('2026-12-12') }).tag, 'FRESH: 23.3 [v2026-10-04 n- h90]');
  assert.equal(T.tagOf(FEE, { now: at('2026-12-12'), horizonDays: 365 }).score, 81.1);
  assert.equal(T.tagOf(FEE, { now: at('2026-12-12'), horizonDays: 30 }).band, 'unconfirmed');
  assert.equal(T.tagOf(FEE, { now: at('2026-10-04') }).band, 'current');
  assert.equal(T.tagOf(FEE, { now: at('2026-11-01') }).band, 'ageing');
});

test('stale reasons other than max-age force 0; max-age does not', () => {
  for (const staleReason of ['expected-change-passed', 'source-changed', 'cadence-overdue']) {
    assert.equal(T.tagOf({ ...PA, staleReason }, { now: at('2026-12-12') }).score, 0, staleReason);
  }
  assert.equal(T.tagOf({ ...PA, staleReason: 'max-age' }, { now: at('2026-12-12') }).score, 100);
});

test('model recall gets no score', () => {
  const t = T.tagOf(PA, { now: at('2026-12-12'), origin: 'model' });
  assert.equal(t.score, null);
  assert.equal(t.band, 'unverified');
  assert.equal(t.tag, 'FRESH: unverified');
});

test('aggregate: lowest score, range, earliest until, counts', () => {
  const now = at('2026-12-12');
  const a = T.aggregate([T.tagOf(BANK, { now }), T.tagOf(PA, { now }), T.tagOf(FEE, { now })]);
  assert.equal(a.score, 23.3);
  assert.deepEqual(a.range, [23.3, 100]);
  assert.equal(a.until, '2026-12-16');
  assert.equal(a.n, 3);
  assert.equal(a.tag, 'FRESH: 23.3–100 n3 until 2026-12-16');
  const m = T.aggregate([T.tagOf(PA, { now }), T.tagOf(PA, { now, origin: 'model' })]);
  assert.equal(m.score, 100);
  assert.equal(m.unverified, 1);
  assert.equal(T.aggregate([]), null);
});

test('plain text for people names dates, not the score', () => {
  assert.equal(T.plainText(T.tagOf(BANK, { now: at('2026-12-12') })), 'checked 12 Dec 2026; may change on 17 Dec 2026');
  assert.equal(T.plainText(T.tagOf(BANK, { now: at('2026-12-18') })), 'checked 12 Dec 2026; could have changed on 17 Dec 2026; not re-checked since');
});

test('served records carry freshness in the body; past periods do not; batches carry the aggregate', () => {
  const key = 'uk/income-tax/personal-allowance';
  const rec = F.INDEX.get(key);
  const now = at(rec.verifiedDate);
  const r = F.getFact(key, {}, now);
  assert.equal(r.freshness.v, 'freshness/0.1');
  assert.equal(r.freshness.verified, rec.verifiedDate);
  assert.equal(r.freshness.next, rec.nextExpectedChange);
  assert.equal(r.freshness.score, 100);
  assert.match(R.txt(r), /; FRESH: 100 \[v/);
  const prev = F.getFact(key, { period: '2025-26' }, now);
  assert.equal(prev.freshness, undefined);
  const b = F.getFact(`${key},uk/bank-rate`, {}, now);
  assert.equal(b.freshness.n, 2);
  assert.match(b.freshness.tag, /^FRESH: /);
});

test('the fact page shows the tag as visible text and in metadata', () => {
  const key = 'uk/income-tax/personal-allowance';
  const r = F.getFact(key, {}, at(F.INDEX.get(key).verifiedDate));
  const html = R.html(r);
  assert.match(html, /<meta name="freshness" content="FRESH: 100 \[v/);
  assert.match(html, /Freshness 100 \(current\): checked /);
  assert.match(html, /Best before /);
  assert.match(html, /"dateModified":"/);
});

test('get_fact tells the model how to use freshness', () => {
  assert.match(getFactTool.description, /carries `freshness` \(freshness\/0\.1\)/);
  assert.match(getFactTool.description, /lowest score and holds until the earliest `until`/);
});
