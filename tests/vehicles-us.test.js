// US recalls and owner complaints (NHTSA): parsing, grouping, aggregation, drop guard and the served answers.
const test = require('node:test');
const assert = require('node:assert/strict');
const US = require('../scripts/vehicles_us');
const S = require('../scripts/vehicles');
const V = require('../api/_vehicles');
const { withEnvelope } = require('../api/_envelope');
const { ALL_TOOLS } = require('../api/_registry');

// One RCL row: 29 tab-separated fields, 1-based positions as in NHTSA's RCL.txt.
function rcl(f) {
  const c = Array(29).fill('');
  const set = { 2: f.no, 3: f.make, 4: f.model, 5: f.year, 7: f.comp, 8: f.mfr, 11: f.type || 'V', 12: f.potaff, 13: f.odate, 14: 'MFR', 16: f.rcdate, 20: f.defect || 'defect text', 21: 'consequence text', 22: 'remedy text', 28: f.dnd || 'No', 29: 'No' };
  for (const [i, v] of Object.entries(set)) c[i - 1] = v === undefined ? '' : String(v);
  return c.join('\t');
}

// One CMPL row: 49 fields, 1-based positions as in CMPL.txt.
function cmpl(f) {
  const c = Array(49).fill('');
  const set = { 2: f.odi, 4: f.make, 5: f.model, 6: f.year, 7: f.crash || 'N', 9: f.fire || 'N', 10: f.injured || 0, 11: f.deaths || 0, 12: f.comp, 17: f.ldate || '20260101', 46: f.prod || 'V' };
  for (const [i, v] of Object.entries(set)) c[i - 1] = String(v);
  return c.join('\t');
}

const FETCH = { fetched: '2026-12-12T08:00:00.000Z', sourceLastModified: 'Sat, 12 Dec 2026 08:04:00 GMT', via: 'test' };

test('parseRclLine reads the documented positions and converts YYYYMMDD', () => {
  const r = US.parseRclLine(rcl({ no: '26V001000', make: 'FORD', model: 'F-150', year: 2021, comp: 'BRAKES', mfr: 'Ford Motor Company', potaff: 1200, odate: '20270201', rcdate: '20261201', dnd: 'Yes' }));
  assert.equal(r.no, '26V001000');
  assert.equal(r.make, 'FORD');
  assert.equal(r.year, 2021);
  assert.equal(r.received, '2026-12-01');
  assert.equal(r.ownerNotified, '2027-02-01');
  assert.equal(r.potaff, 1200);
  assert.equal(r.doNotDrive, true);
  assert.equal(US.parseRclLine('too\tshort'), null);
});

test('buildUsRecallsFrom groups rows by campaign, keeps vehicle campaigns in the ten-year window, ranges model years', () => {
  const lines = [
    rcl({ no: '26V001000', make: 'FORD', model: 'F-150', year: 2021, comp: 'BRAKES', rcdate: '20261201', potaff: 100 }),
    rcl({ no: '26V001000', make: 'FORD', model: 'F-150', year: 2022, comp: 'BRAKES', rcdate: '20261201', potaff: 100 }),
    rcl({ no: '26V001000', make: 'FORD', model: 'F-150', year: 2023, comp: 'ELECTRICAL', rcdate: '20261201', potaff: 100 }),
    rcl({ no: '26V001000', make: 'LINCOLN', model: 'NAVIGATOR', year: 2019, comp: 'BRAKES', rcdate: '20261201', potaff: 100 }),
    rcl({ no: '26V001000', make: 'LINCOLN', model: 'NAVIGATOR', year: 2022, comp: 'BRAKES', rcdate: '20261201', potaff: 100 }),
    rcl({ no: '26E002000', make: 'ACME', model: 'TYRE', year: 9999, comp: 'TIRES', rcdate: '20260301', type: 'E' }),
    rcl({ no: '15V003000', make: 'HONDA', model: 'CIVIC', year: 2014, comp: 'AIR BAGS', rcdate: '20151230' }),
    'not a row',
  ];
  const d = US.buildUsRecallsFrom(lines, FETCH);
  assert.equal(d.count, 1, 'equipment and pre-window campaigns are left out');
  assert.deepEqual(d.sourceCounts, { rows: 7, campaigns: 3, vehicleRows: 6 });
  assert.equal(d.filter.receivedFrom, '2016-01-01');
  const r = d.records[0];
  assert.deepEqual(r.components, ['BRAKES', 'ELECTRICAL']);
  assert.deepEqual(r.vehicles, [['FORD', 'F-150', 2021, 2023], ['LINCOLN', 'NAVIGATOR', 2019, 2022, [2019, 2022]]]);
  assert.deepEqual(r.makeSlugs, ['ford', 'lincoln']);
  assert.equal(d.verifiedDate, '2026-12-12');
  assert.equal(d.nextScheduledRefresh, '2027-01-12');
  assert.equal(d.sourceLastModified, FETCH.sourceLastModified);
});

test('ComplaintAggregator counts a complaint once per model year and per component, and keeps counts only', () => {
  const agg = new US.ComplaintAggregator({ maxYear: 2028 });
  // One complaint (ODI 1) is filed as one row per component: two rows, one complaint.
  agg.add(cmpl({ odi: '1', make: 'TESLA', model: 'MODEL Y', year: 2022, comp: 'STEERING', crash: 'Y', injured: 2, deaths: 300 }));
  agg.add(cmpl({ odi: '1', make: 'TESLA', model: 'MODEL Y', year: 2022, comp: 'SERVICE BRAKES', crash: 'Y', injured: 2, deaths: 300 }));
  agg.add(cmpl({ odi: '2', make: 'TESLA', model: 'Model-Y', year: 2023, comp: 'STEERING', fire: 'Y', ldate: '20260601' }));
  agg.add(cmpl({ odi: '3', make: 'TESLA', model: 'MODEL Y', year: 1999, comp: 'STEERING' })); // before 2000
  agg.add(cmpl({ odi: '4', make: 'ACME', model: 'SEAT', year: 2022, comp: 'CHILD SEAT', prod: 'C' })); // not a vehicle
  const out = agg.result();
  assert.deepEqual(Object.keys(out), ['tesla|modely'], '"MODEL Y" and "Model-Y" are one model');
  const m = out['tesla|modely'];
  assert.equal(m.complaints, 2);
  assert.deepEqual(m.years['2022'], [1, 1, 0, 1, 1], 'injury and death count complaints reporting one, not the stated numbers');
  assert.deepEqual(m.years['2023'], [1, 0, 1, 0, 0]);
  assert.deepEqual(m.components, [['STEERING', 2], ['SERVICE BRAKES', 1]]);
  assert.deepEqual(m.recent[0], ['2', '2026-06-01', 2023]);
  assert.equal(agg.kept, 2);
  assert.equal(agg.rows, 5);
  assert.ok(!JSON.stringify(m).includes('300'));
});

test('US drop guards: the whole source file, not the rolling window', () => {
  assert.deepEqual(S.dropProblems({ count: 9000, sourceCounts: { campaigns: 15000 } }, { count: 8000, sourceCounts: { campaigns: 15100 } }, S.GUARDS['us-recalls']), []);
  assert.equal(S.dropProblems({ sourceCounts: { campaigns: 15000 } }, { sourceCounts: { campaigns: 9000 } }, S.GUARDS['us-recalls']).length, 1);
  const c = S.dropProblems({ complaints: 1_000_000, sourceCounts: { rows: 2_000_000 } }, { complaints: 500_000, sourceCounts: { rows: 2_000_000 } }, S.GUARDS['us-complaints']);
  assert.equal(c.length, 1);
});

test('committed US files: shape, window, no complaint text, size budget', () => {
  assert.ok(V.US.count > 5000);
  assert.ok(V.US.records.every((r) => r.date >= V.US.filter.receivedFrom && /^\d\dV[0-9A-Z]{6}$/.test(r.no)));
  assert.ok(V.USC.complaints > 500000);
  assert.deepEqual(Object.keys(V.USC.models['ford|f150']).sort(), ['complaints', 'components', 'make', 'model', 'recent', 'years']);
  const size = (f) => require('node:fs').statSync(require.resolve(`../data/vehicles/${f}`)).size;
  assert.ok(size('us-recalls.json') + size('us-complaints.json') < 15 * 1024 * 1024);
});

test('us_recalls_for_model: make aliases, compact model names, model-year filter, nhtsa.gov link, FRESH tag', () => {
  const now = new Date(`${V.US.verifiedDate}T12:00:00Z`);
  const a = V.usRecallsForModel({ make: 'Ford', model: 'F150', year: 2021 }, now);
  assert.ok(a.count > 0);
  assert.equal(a.recalls[0].matchedBy, 'exact');
  assert.ok(a.recalls[0].link.startsWith('https://www.nhtsa.gov/recalls?nhtsaId='));
  assert.ok(a.recalls.every((r) => r.vehicles.length && r.vehicles.every((v) => v.make === 'FORD')));
  assert.equal(a.freshness.score, 100);
  assert.match(a.freshness.tag, /^FRESH: 100 \[v\d{4}-\d\d-\d\d n\d{4}-\d\d-\d\d\]$/);
  const chevy = V.usRecallsForModel({ make: 'Chevy', model: 'Silverado 1500' });
  assert.equal(chevy.make, 'chevrolet');
  assert.ok(chevy.count > 0);
  const late = V.usRecallsForModel({ make: 'Ford', model: 'F-150' }, new Date(`${V.US.nextScheduledRefresh}T12:00:00Z`));
  assert.equal(late.freshness.score, 0);
  const miss = V.usRecallsForModel({ make: 'Nosuchmake' });
  assert.equal(miss.covered, false);
  assert.equal(miss.freshness, undefined, 'coverage misses stay untagged');
  assert.equal(V.usRecallsForModel({ make: 'Ford', year: 'soon' }).covered, false);
});

test('us_recalls_search and us_complaints_summary answer from the committed files', () => {
  const s = V.usRecallsSearch({ text: 'fuel pump', since: '2020-01-01' });
  assert.ok(s.count > 0);
  assert.ok(s.recalls.every((r) => r.reportReceived >= '2020-01-01'));
  const c = V.usComplaintsSummary({ make: 'tesla', model: 'model y' });
  assert.equal(c.matchedBy, 'exact');
  assert.ok(c.models[0].complaints > 0);
  assert.ok(c.models[0].newest[0].link.startsWith('https://api.nhtsa.gov/complaints/odinumber?odinumber='));
  assert.ok(c.freshness.tag.startsWith('FRESH: ') || c.freshness.tag.startsWith('STALE: '));
  const y = V.usComplaintsSummary({ make: 'ford', model: 'f-150', year: 2018 });
  assert.deepEqual(y.models[0].byModelYear.map((r) => r.modelYear), [2018]);
});

test('served over the envelope: the US answer keeps its freshness/0.1 tag next to the dataset block', () => {
  const tool = ALL_TOOLS.us_recalls_for_model;
  const args = { make: 'Ford', model: 'F-150', year: 2021 };
  const out = withEnvelope(tool, args, tool.run(args));
  assert.ok(out.freshness);
  assert.match(JSON.stringify(out), /FRESH: \d+ \[v/);
});
