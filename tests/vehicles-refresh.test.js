// scripts/vehicles.js --fetch (fr, jp) and the drop guard: the pure parts, no network.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const S = require('../scripts/vehicles');

const FR = require('../data/vehicles/fr-recalls.json');
const JP = require('../data/vehicles/jp-recalls.json');
const MANIFEST = require('../data/vehicles/jp-models.json');

test('drop guard: >10% smaller on any guarded size is refused; equal, larger or ≤10% smaller is fine', () => {
  const g = S.GUARDS['fr-recalls'];
  assert.deepEqual(S.dropProblems(null, { count: 1 }, g), []);
  assert.deepEqual(S.dropProblems({ count: 1000 }, { count: 1000 }, g), []);
  assert.deepEqual(S.dropProblems({ count: 1000 }, { count: 900 }, g), []);
  assert.deepEqual(S.dropProblems({ count: 1000 }, { count: 1200 }, g), []);
  const p = S.dropProblems({ count: 1000 }, { count: 899 }, g);
  assert.equal(p.length, 1);
  assert.match(p[0], /1000 → 899 \(−10\.1%\)/);
  const j = S.dropProblems({ counts: { models: 313, recallFilings: 3283, complaints: 39954 } }, { counts: { models: 313, recallFilings: 3283, complaints: 100 } }, S.GUARDS['jp-recalls']);
  assert.equal(j.length, 1);
  assert.match(j[0], /complaints/);
});

test('UK guard watches the whole source CSV, not the ten-year window that drops a year each January', () => {
  const g = S.GUARDS['uk-recalls'];
  assert.deepEqual(S.dropProblems({ count: 5000, sourceCounts: { recalls: 9000 } }, { count: 4400, sourceCounts: { recalls: 9050 } }, g), []);
  assert.equal(S.dropProblems({ count: 5000, sourceCounts: { recalls: 9000 } }, { count: 5000, sourceCounts: { recalls: 100 } }, g).length, 1);
});

test('writeDataset refuses before writing: the guard runs ahead of the file write', () => {
  const src = fs.readFileSync(path.join(__dirname, '../scripts/vehicles.js'), 'utf8');
  const fn = src.slice(src.indexOf('function writeDataset('));
  assert.ok(fn.indexOf('dropProblems(') < fn.indexOf('fs.writeFileSync(out'), 'guard must run before the write');
  assert.match(fn, /VEHICLES_ALLOW_DROP/);
});

test('mlitNorm matches shaken-data normalize: full-width, spaces, dashes and ー', () => {
  assert.equal(S.mlitNorm('Ｎ－ＢＯＸ'), 'N-BOX');
  assert.equal(S.mlitNorm('ヤリス　クロス'), 'ヤリスクロス');
  assert.equal(S.mlitNorm('1シリーズ'), '1シリ-ズ');
});

test('matchMlitRecalls: any typeList*, maker name removed, split on ／（）, exact match only', () => {
  const rec = (no, lists) => ({ recall_data_car_mlit_notification_no: no, ...lists });
  const tl = (cn, maker = 'トヨタ') => ({ recall_type_data_car_mlit_common_name: cn, recall_type_data_car_mlit_car_name_code: maker });
  const filings = [
    rec('1', { typeList: [tl('トヨタプリウス')] }),
    rec('2', { typeList: [tl('トヨタカローラ')], typeList3: [tl('トヨタ「プリウス」')] }),
    rec('3', { typeList: [tl('トヨタアクア／プリウスα')] }),
    rec('4', { typeList: [tl('トヨタプリウスPHV')] }),
  ];
  assert.deepEqual(S.matchMlitRecalls(filings, [S.mlitNorm('プリウス')]).map((r) => r.recall_data_car_mlit_notification_no), ['1', '2']);
  assert.deepEqual(S.matchMlitRecalls(filings, [S.mlitNorm('アクア')]).map((r) => r.recall_data_car_mlit_notification_no), ['3']);
});

test('jp-models.json: one entry per served JP model, names stored normalised, every maker named', () => {
  assert.equal(MANIFEST.count, Object.keys(MANIFEST.models).length);
  assert.match(String(MANIFEST.exportedFrom.commit), /^[0-9a-f]{7,}$/);
  for (const [id, m] of Object.entries(MANIFEST.models)) {
    assert.ok(m.mlitMaker, id);
    assert.ok(m.recallTargets.length && m.complaintNames.length, id);
    // Names are stored normalised once, as shaken-data stores them (not re-normalised: NFKC is not idempotent on a
    // few spellings with a split voiced mark, and the API side is normalised exactly once too).
    for (const n of [...m.recallTargets, ...m.complaintNames]) assert.doesNotMatch(n, /[\s　a-z]/, `${id}: ${n} not normalised`);
  }
  for (const id of Object.keys(JP.models)) assert.ok(MANIFEST.models[id], `${id} served but not in jp-models.json`);
});

test('buildJpFrom: summary.json shape → served shape; a filing shared by two models is stored once', () => {
  const r = (no, date) => ({ notification_no: no, date, device: 'ブレーキ', car_count: '12', situation: ' s ', measures: 'm', is_recall: true });
  const summary = {
    generated: '2026-12-12T10:00:00Z',
    models: {
      'toyota-prius': { make: 'トヨタ', model: 'プリウス', mlit_complaint_name: 'プリウス', recall_count: 2, recalls: [r('5000', '2026/01/02'), r('5001', '2026/03/04')], complaint_total: 3, complaint_sampled: 3, complaint_by_device: { a: 1, b: 2 } },
      'toyota-aqua': { make: 'トヨタ', model: 'アクア', mlit_complaint_name: 'アクア', recall_count: 1, recalls: [r('5001', '2026/03/04')], complaint_total: 0, complaint_sampled: 0, complaint_by_device: {} },
    },
  };
  const d = S.buildJpFrom(summary, { verificationMethod: 'test' });
  assert.equal(d.verifiedDate, '2026-12-12');
  assert.equal(d.nextScheduledRefresh, '2027-01-12');
  assert.equal(d.verificationMethod, 'test');
  assert.deepEqual(d.counts, { models: 2, recallFilings: 2, modelRecallLinks: 3, complaints: 3 });
  assert.deepEqual(d.models['toyota-prius'].recallNos, ['5001', '5000']);
  assert.equal(d.recalls['5001'].date, '2026-03-04');
  assert.equal(d.recalls['5001'].carCount, 12);
  assert.deepEqual(Object.keys(d.models['toyota-prius'].complaints.byDevice), ['b', 'a']);
});

test('buildFrFrom: curated index passed in (carried forward by fiche id), curatedAsOf recorded', () => {
  const row = (id, date) => ({ id, numero_fiche: `2026-0${id}`, date_publication: `${date}T00:00:00+00:00`, marque_produit: 'peugeot', modeles_ou_references: '208', libelle: 'x', motif_rappel: 'm', risques_encourus: 'a|b', identification_produits: null, lien_vers_la_fiche_rappel: `https://rappel.conso.gouv.fr/fiche-rappel/${id}/Interne` });
  const raw = { dataset: 'd', dataset_url: 'u', source: 'https://rappel.conso.gouv.fr/', publisher: 'p', licence: 'l', filter: {}, fetched: '2026-12-12T09:00:00Z', records: [row(1, '2026-01-01'), row(2, '2026-02-01')] };
  const d = S.buildFrFrom(raw, { 'peugeot-208': { make: 'Peugeot', model: '208', ficheIds: [1] } }, { curatedAsOf: '2026-10-02', verificationMethod: 'v' });
  assert.equal(d.count, 2);
  assert.equal(d.records[0].id, 2);
  assert.deepEqual(d.records[0].risks, ['a', 'b']);
  assert.equal(d.curatedFicheCount, 1);
  assert.equal(d.curatedAsOf, '2026-10-02');
  assert.equal(d.verifiedDate, '2026-12-12');
});

test('served FR file: every curated fiche id is a served record', () => {
  const ids = new Set(FR.records.map((r) => r.id));
  for (const [slug, m] of Object.entries(FR.curatedModels)) for (const id of m.ficheIds) assert.ok(ids.has(id), `${slug}: ${id}`);
});

test('the monthly workflow fetches FR and JP from the official sources', () => {
  const wf = fs.readFileSync(path.join(__dirname, '../.github/workflows/refresh-datasets.yml'), 'utf8');
  assert.match(wf, /node scripts\/vehicles\.js fr --fetch/);
  assert.match(wf, /node scripts\/vehicles\.js jp --fetch/);
  assert.match(wf, /node scripts\/vehicles\.js uk/);
});
