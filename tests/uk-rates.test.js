const test = require('node:test');
const assert = require('node:assert/strict');
const AREA_MODULE = require('../api/_areas/uk-rates');
const facts = require('../api/_facts');

test('facts: UK tax and wage changes follow the later of verification and effective dates', () => {
  const { expected } = AREA_MODULE.facts;
  const tax = { key: 'uk/income-tax/personal-allowance', period: '2027-28', effectiveFrom: '2027-04-06', verifiedDate: '2027-03-20' };
  const wage = { ...tax, key: 'uk/minimum-wage/18-to-20', effectiveFrom: '2027-04-01' };
  assert.deepEqual(expected(tax), { changeCadence: 'annual', nextExpectedChange: '2028-04-06' });
  assert.deepEqual(expected(wage), { changeCadence: 'annual', nextExpectedChange: '2028-04-01' });

  const current = { ...tax, period: '2026-27', effectiveFrom: '2026-04-06', verifiedDate: '2026-12-01' };
  assert.deepEqual(expected(current), { changeCadence: 'annual', nextExpectedChange: '2027-04-06' });
  // A threshold already in force for more than a year still rolls forward from verification.
  assert.deepEqual(expected({ ...current, effectiveFrom: '2025-04-06' }), { changeCadence: 'annual', nextExpectedChange: '2027-04-06' });
  assert.deepEqual(expected({ ...wage, period: null }), { changeCadence: 'irregular', dates: [] });
});

test('facts: no UK tax, NI, wage or standard VED change has passed on 2026-12-31', () => {
  const now = new Date('2026-12-31T12:00:00Z');
  const entries = facts.listFacts({ namespace: 'uk' });
  for (const category of ['income-tax', 'national-insurance', 'minimum-wage', 'ved-standard']) {
    const rates = entries.filter(({ key }) => key.startsWith(`uk/${category}/`));
    assert.ok(rates.length, category);
    for (const { key } of rates) {
      const r = facts.getFact(key, {}, now);
      assert.notEqual(r.staleReason, 'expected-change-passed', key);
    }
  }
});
