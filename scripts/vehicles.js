#!/usr/bin/env node
/**
 * Regenerate data/vehicles/*.json.
 *
 *   node scripts/vehicles.js                 # all three datasets
 *   node scripts/vehicles.js fr | jp | uk | us    # one (us: NHTSA recalls + complaints, scripts/vehicles_us.js)
 *
 * FR and JP derive from the sibling car-site repos' committed pipeline
 * outputs — no network: those repos own the fetchers (and their politeness
 * rules); this script only derives compact, agent-shaped files.
 *   ../car_websites/controle-technique/data/rappelconso/{raw-automobiles,summary}.json
 *       (refresh there first: `node data/fetch-rappelconso.js`; override dir with RAPPELCONSO_DIR)
 *   ../car_websites/shaken-data/data/mlit/summary.json
 *       (refresh there first: `node data/fetch-mlit.js`; override dir with MLIT_DIR)
 *
 * --fetch (fr, jp): fetch from the official source instead, with no sibling repo — what the monthly
 * workflow runs (.github/workflows/refresh-datasets.yml):
 *   fr  RappelConso V2 open data, one export request to data.economie.gouv.fr (Explore v2.1). The curated
 *       model index is carried forward from the committed file (fiche ids are stable); new fiches are
 *       found by the query-time whole-word text match until the next sibling-repo derivation.
 *   jp  MLIT renrakuda API: every recall filing and owner report for each maker in
 *       data/vehicles/jp-models.json (exported from shaken-data by scripts/dev/jp-models-manifest.mjs),
 *       matched to models exactly as shaken-data's fetch-mlit.js matches them. ~700 ms between
 *       requests (MLIT publishes no rate limit); several thousand requests, so allow 30–60 minutes.
 *
 * Drop guard: a build whose size falls more than 10% below the committed file (FR fiches; JP models,
 * filings or complaints; UK recalls in the whole source CSV) is refused and nothing is written —
 * a partial upstream answer must not replace a full dataset. VEHICLES_ALLOW_DROP=1 overrides, for a
 * drop that has been checked by hand.
 *
 * UK has no sibling repo: `uk` downloads DVSA's bulk recalls CSV (one
 * request, ~8 MB, Open Government Licence v3.0) straight from the
 * check-vehicle-recalls service, identifying itself as databutler.dev. Set
 * DVSA_RECALLS_CSV=/path/to/RecallsFile.csv to build from a saved copy
 * instead (the fetch date is then the file's mtime).
 *
 * When a count changes against the committed file, a changelog entry
 * (area: vehicles) is appended for what_changed_since — note left blank for
 * the maintainer, same as scripts/changelog.js. The first derivation of a
 * dataset (no committed file yet) appends one `<name>/dataset` entry
 * (null → "covered") whose note carries the counts the script can see, so
 * every dataset's arrival is on record at /changes without hand-editing
 * data/changelog.json.
 */
const fs = require('node:fs');
const path = require('node:path');
const { mergeEntries } = require('../api/_area_kit'); // pure: loads no area module (see scripts/software-eol.js)
const { previousSnapshot } = require('./_git');
const { brandSlugs, norm, ukMakeSlug } = require('../api/_vehicles_text');
const US = require('./vehicles_us');

const ROOT = path.resolve(__dirname, '..');
const OUT_DIR = path.join(ROOT, 'data/vehicles');
const CHANGELOG = path.join(ROOT, 'data/changelog.json');
const RAPPELCONSO_DIR = process.env.RAPPELCONSO_DIR || path.join(ROOT, '../car_websites/controle-technique/data/rappelconso');
const MLIT_DIR = process.env.MLIT_DIR || path.join(ROOT, '../car_websites/shaken-data/data/mlit');

const DVSA_SERVICE = 'https://www.check-vehicle-recalls.service.gov.uk/';
const DVSA_CSV_URL = `${DVSA_SERVICE}documents/RecallsFile.csv`;
const DVSA_GUIDE_URL = `${DVSA_SERVICE}documents/Recalls%20Data%20User%20Guide_v4.doc`;
const UA = 'databutler.dev data curation (+https://databutler.dev)';
// The committed file keeps recalls launched in the ten calendar years before
// the fetch year plus the fetch year — the DVSA guide's own "minimum of ten
// years" promise, and what keeps the file near 3 MB. Older recalls stay in
// the source CSV, which the dataset metadata links.
const UK_YEARS_BACK = 10;

const MAX_DROP = 0.10;

const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const day = (iso) => String(iso).slice(0, 10);
function plusOneMonth(isoDay) {
  const d = new Date(`${isoDay}T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + 1);
  return d.toISOString().slice(0, 10);
}

/* ---------------- FR: RappelConso ---------------- */

const RAPPELCONSO_DATASET = 'rappelconso-v2-gtin-espaces';
const RAPPELCONSO_API = `https://data.economie.gouv.fr/api/explore/v2.1/catalog/datasets/${RAPPELCONSO_DATASET}`;
const RAPPELCONSO_SUB_CATEGORY = 'automobiles, motos, scooters';

function buildFr() {
  const raw = readJson(path.join(RAPPELCONSO_DIR, 'raw-automobiles.json'));
  const summary = readJson(path.join(RAPPELCONSO_DIR, 'summary.json'));
  // Curated model index: the sibling site's reviewed alias matching (568
  // fiches → 94 models on 2026-10-02). Stored as fiche ids so the record is
  // never duplicated.
  const curatedModels = {};
  for (const [slug, m] of Object.entries(summary.models)) {
    curatedModels[slug] = { make: m.make, model: m.model, ficheIds: m.recalls.map((r) => r.id) };
  }
  return buildFrFrom(raw, curatedModels);
}

/** One export request for the whole sub-category (the exports endpoint is unpaginated). */
async function fetchFrRaw() {
  const qs = new URLSearchParams({ where: `sous_categorie_produit="${RAPPELCONSO_SUB_CATEGORY}"`, order_by: 'date_publication desc' });
  const url = `${RAPPELCONSO_API}/exports/json?${qs}`;
  const r = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' } });
  if (!r.ok) throw new Error(`RappelConso export: HTTP ${r.status} for ${url}`);
  const rows = await r.json();
  if (!Array.isArray(rows) || !rows.length) throw new Error('RappelConso export: expected a non-empty JSON array');
  for (const k of ['id', 'numero_fiche', 'date_publication', 'marque_produit', 'lien_vers_la_fiche_rappel']) {
    if (rows.some((x) => x[k] === undefined)) throw new Error(`RappelConso export: field ${k} missing — the dataset schema changed`);
  }
  return {
    dataset: RAPPELCONSO_DATASET,
    dataset_url: `https://data.economie.gouv.fr/explore/dataset/${RAPPELCONSO_DATASET}/`,
    source: 'https://rappel.conso.gouv.fr/',
    publisher: 'DGCCRF (open data RappelConso)',
    licence: 'Licence Ouverte 2.0 (Etalab)',
    filter: { sous_categorie_produit: RAPPELCONSO_SUB_CATEGORY },
    fetched: new Date().toISOString(),
    records: rows,
  };
}

/** --fetch: straight from data.economie.gouv.fr; the curated index carries forward from the committed file. */
async function fetchFr() {
  const raw = await fetchFrRaw();
  const prev = readJson(path.join(OUT_DIR, 'fr-recalls.json'));
  const ids = new Set(raw.records.map((r) => r.id));
  const curatedModels = {};
  for (const [slug, m] of Object.entries(prev.curatedModels || {})) {
    curatedModels[slug] = { ...m, ficheIds: m.ficheIds.filter((id) => ids.has(id)) };
  }
  return buildFrFrom(raw, curatedModels, {
    curatedAsOf: prev.curatedAsOf || prev.verifiedDate,
    verificationMethod:
      'Full export of the RappelConso V2 open-data sub-category "automobiles, motos, scooters" via the ' +
      'data.economie.gouv.fr Explore v2.1 API on `fetched`, by scripts/vehicles.js fr --fetch; records are reshaped, ' +
      'never edited. curatedModels is controle-technique-fiabilite.com\'s reviewed brand/model alias matching as of ' +
      '`curatedAsOf`, carried forward by fiche id; fiches published since are matched by the whole-word text match.',
  });
}

function buildFrFrom(raw, curatedModels, { verificationMethod, curatedAsOf } = {}) {
  const records = raw.records.map((r) => ({
    id: r.id,
    fiche: r.numero_fiche,
    date: day(r.date_publication),
    brand: r.marque_produit,
    brands: [...brandSlugs(r.marque_produit)],
    models: r.modeles_ou_references,
    label: r.libelle,
    motif: r.motif_rappel,
    risks: String(r.risques_encourus || '').split('|').map((s) => s.trim()).filter(Boolean),
    periods: Array.isArray(r.identification_produits) ? r.identification_produits : (r.identification_produits ? [r.identification_produits] : []),
    ...(r.conduites_a_tenir_par_le_consommateur ? { advice: r.conduites_a_tenir_par_le_consommateur } : {}),
    link: r.lien_vers_la_fiche_rappel,
  })).sort((a, b) => b.date.localeCompare(a.date) || b.id - a.id);
  const dates = records.map((r) => r.date).sort();
  const verifiedDate = day(raw.fetched);
  return {
    dataset: raw.dataset,
    datasetUrl: raw.dataset_url,
    source: raw.source,
    publisher: raw.publisher,
    licence: raw.licence,
    filter: raw.filter,
    fetched: raw.fetched,
    verifiedDate,
    nextScheduledRefresh: plusOneMonth(verifiedDate),
    verificationMethod: verificationMethod ||
      'Full export of the RappelConso V2 open-data sub-category "automobiles, motos, scooters" via the ' +
      'data.economie.gouv.fr Explore v2.1 API on `fetched`, as committed in the controle-technique repo; ' +
      'records are reshaped, never edited. curatedModels is that site\'s reviewed brand/model alias matching.',
    ...(curatedAsOf ? { curatedAsOf } : {}),
    count: records.length,
    dateRange: { from: dates[0], to: dates[dates.length - 1] },
    curatedModelCount: Object.keys(curatedModels).length,
    curatedFicheCount: new Set(Object.values(curatedModels).flatMap((m) => m.ficheIds)).size,
    curatedModels,
    records,
  };
}

/* ---------------- JP: MLIT ---------------- */

const MAKES_EN = { toyota: 'Toyota', honda: 'Honda', nissan: 'Nissan', suzuki: 'Suzuki', daihatsu: 'Daihatsu', mazda: 'Mazda', subaru: 'Subaru', mitsubishi: 'Mitsubishi' };
// Marketing spellings the slug loses; anything absent is title-cased from the slug.
const MODELS_EN = {
  'n-box': 'N-BOX', 'n-one': 'N-ONE', 'n-wgn': 'N-WGN', 'cr-v': 'CR-V', 'zr-v': 'ZR-V', stepwgn: 'Step WGN',
  'cx-30': 'CX-30', 'cx-5': 'CX-5', 'cx-60': 'CX-60', 'cx-8': 'CX-8', mazda2: 'Mazda2', mazda3: 'Mazda3',
  'c-hr': 'C-HR', gr86: 'GR86', rav4: 'RAV4', 'land-cruiser': 'Land Cruiser', 'corolla-cross': 'Corolla Cross',
  wrx: 'WRX', brz: 'BRZ', xv: 'XV', rvr: 'RVR', 'ek-cross': 'eK Cross', 'delica-d5': 'Delica D:5', 'eclipse-cross': 'Eclipse Cross',
  'x-trail': 'X-Trail', dayz: 'Dayz', 'wagon-r': 'Wagon R', canbus: 'Move Canbus',
};
const titleCase = (s) => s.split('-').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
const jpDate = (d) => String(d || '').replace(/\//g, '-'); // 2026/01/28 → 2026-01-28

function buildJp() {
  return buildJpFrom(readJson(path.join(MLIT_DIR, 'summary.json')));
}

const MLIT_API = 'https://renrakuda.mlit.go.jp/mt/mt-estraier.cgi';
const MLIT_DELAY_MS = 700;
const MLIT_PAGE = 100;
const MLIT_MAX_COMPLAINTS = 500; // sampled per model for the by-device breakdown, newest first

/** shaken-data's normalize (data/mlit-api.js): NFKC, no spaces, dashes and ー → "-", upper case. */
const mlitNorm = (s) => String(s ?? '').normalize('NFKC').replace(/[\s　]/g, '').replace(/[−–—―ー]/g, '-').toUpperCase();

async function mlitGet(params) {
  const qs = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== null && v !== undefined && v !== ''));
  const url = `${MLIT_API}?${qs}`;
  for (let attempt = 1; ; attempt++) {
    try {
      const r = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' } });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      // The API can end its data array with a trailing comma; MLIT's own front end strips it too.
      const json = JSON.parse((await r.text()).replace(/,\s*(\]\s*\}\s*)$/, '$1'));
      return json.data ?? [];
    } catch (e) {
      if (attempt >= 4) throw new Error(`MLIT ${url}: ${e.message}`);
      await sleep(MLIT_DELAY_MS * 2 ** attempt * 2);
    }
  }
}

/** Every row of one query, newest first; refuses an answer shorter than the total MLIT reports. */
async function mlitAll(params, label) {
  const all = [];
  let total = null;
  for (let offset = 1; ; offset += MLIT_PAGE) {
    const rows = await mlitGet({ ...params, offset, limit: MLIT_PAGE });
    for (let i = rows.length - 1; i >= 0; i--) if (rows[i] && rows[i].count !== undefined) { total = parseInt(rows[i].count, 10); break; }
    const items = rows.filter((r) => r && (r.recall_data_car_mlit_id !== undefined || r.release_data_car_mlit_control_no !== undefined));
    all.push(...items);
    await sleep(MLIT_DELAY_MS);
    if (!items.length || (total !== null && all.length >= total)) break;
  }
  if (total !== null && all.length < total) throw new Error(`MLIT ${label}: got ${all.length} of ${total} rows`);
  console.log(`  ${label}: ${all.length}`);
  return all;
}

/** shaken-data's matchRecalls: a filing counts for a model when a 通称名 on any typeList, maker name removed and split on ／（）, equals a target. */
function matchMlitRecalls(recalls, targets) {
  return recalls.filter((rec) => {
    const names = new Set();
    for (const [k, v] of Object.entries(rec)) {
      if (!/^typeList\d*$/.test(k) || !Array.isArray(v)) continue;
      for (const tl of v) {
        const cn = String(tl.recall_type_data_car_mlit_common_name ?? '').replace(tl.recall_type_data_car_mlit_car_name_code ?? '', '').replace(/[「」]/g, '');
        for (const part of cn.split(/[／（）]/)) if (part) names.add(mlitNorm(part));
      }
    }
    return targets.some((t) => names.has(t));
  });
}

/** --fetch: the shaken-data summary.json shape, built from renrakuda.mlit.go.jp for the models in jp-models.json. */
async function fetchJpSummary(manifest = readJson(path.join(OUT_DIR, 'jp-models.json'))) {
  const makers = [...new Set(Object.values(manifest.models).map((m) => m.mlitMaker))];
  const recallsBy = {}, complaintsBy = {};
  for (const maker of makers) {
    recallsBy[maker] = await mlitAll({ blog_id: 4, class: 'recalldatacar', car_name_code: maker, order_by: 'recall_data_car_mlit_notification_date', order_condition: 'STRD' }, `${maker} recall filings`);
    complaintsBy[maker] = await mlitAll({ blog_id: 4, class: 'releasedatacar', release_data_car_mlit_car_name: maker, order_by: 'release_data_car_mlit_reception_date', order_condition: 'STRD' }, `${maker} owner reports`);
  }
  const models = {};
  for (const [id, m] of Object.entries(manifest.models)) {
    const recalls = matchMlitRecalls(recallsBy[m.mlitMaker], m.recallTargets).map((rec) => ({
      notification_no: rec.recall_data_car_mlit_notification_no,
      date: rec.recall_data_car_mlit_notification_date,
      device: rec.recall_data_car_mlit_defective_device,
      car_count: rec.recall_data_car_mlit_recall_car_count,
      situation: rec.recall_data_car_mlit_situation_explanatory_text,
      measures: rec.recall_data_car_mlit_measures_explanatory_text,
      is_recall: rec.recall_data_car_mlit_recall_campaign_flag === '1',
    }));
    const names = new Set(m.complaintNames);
    const items = complaintsBy[m.mlitMaker].filter((c) => names.has(mlitNorm(c.release_data_car_mlit_car_common_name)));
    const sample = items.slice(0, MLIT_MAX_COMPLAINTS);
    const byDevice = {};
    for (const c of sample) { const d = c.release_data_car_mlit_defective_device || '不明'; byDevice[d] = (byDevice[d] ?? 0) + 1; }
    models[id] = {
      make: m.make, model: m.model, mlit_complaint_name: m.complaintLabel,
      recall_count: recalls.length, recalls,
      complaint_total: items.length, complaint_sampled: sample.length, complaint_by_device: byDevice,
    };
  }
  return { generated: new Date().toISOString(), models };
}

async function fetchJp() {
  const manifest = readJson(path.join(OUT_DIR, 'jp-models.json'));
  return buildJpFrom(await fetchJpSummary(manifest), {
    verificationMethod:
      'Recall filings (class=recalldatacar) and owner reports (class=releasedatacar) pulled per maker from the MLIT ' +
      'renrakuda API on `fetched` by scripts/vehicles.js jp --fetch, and matched to models exactly as the shaken-data ' +
      `pipeline matches them, using its reviewed names exported to data/vehicles/jp-models.json (shaken-data@${manifest.exportedFrom.commit}); ` +
      'the newest ≤500 reports per model are sampled for the by-device breakdown. Reshaped here, never edited.',
  });
}

function buildJpFrom(summary, { verificationMethod } = {}) {
  const recalls = {};
  const models = {};
  let links = 0, complaints = 0;
  for (const [slug, m] of Object.entries(summary.models)) {
    const makeSlug = slug.split('-')[0];
    const modelSlug = slug.slice(makeSlug.length + 1);
    const recallNos = [];
    for (const r of m.recalls) {
      links++;
      recallNos.push(r.notification_no);
      recalls[r.notification_no] = recalls[r.notification_no] || {
        no: r.notification_no,
        date: jpDate(r.date),
        device: r.device,
        carCount: parseInt(r.car_count, 10) || null,
        situation: (r.situation || '').trim(),
        measures: (r.measures || '').trim(),
        isRecall: r.is_recall === true,
        pdf: `https://renrakuda.mlit.go.jp/mt/recallpdf/${r.notification_no}.pdf`,
      };
    }
    complaints += m.complaint_total;
    models[slug] = {
      make: m.make,
      model: m.model,
      makeEn: MAKES_EN[makeSlug] || titleCase(makeSlug),
      modelEn: MODELS_EN[modelSlug] || titleCase(modelSlug),
      complaintName: m.mlit_complaint_name,
      recallNos: recallNos.sort((a, b) => recalls[b].date.localeCompare(recalls[a].date)),
      complaints: {
        total: m.complaint_total,
        sampled: m.complaint_sampled,
        byDevice: Object.fromEntries(Object.entries(m.complaint_by_device).sort((a, b) => b[1] - a[1])),
      },
    };
  }
  const dates = Object.values(recalls).map((r) => r.date).sort();
  const verifiedDate = day(summary.generated);
  return {
    source: 'https://renrakuda.mlit.go.jp/',
    sourceName: '国土交通省 自動車のリコール・不具合情報 (MLIT, Japan — recall filings and owner defect reports)',
    api: 'https://renrakuda.mlit.go.jp/mt/mt-estraier.cgi',
    licence: 'MLIT terms (政府標準利用規約-compliant): reuse with source attribution',
    fetched: summary.generated,
    verifiedDate,
    nextScheduledRefresh: plusOneMonth(verifiedDate),
    verificationMethod: verificationMethod ||
      'Recall filings (class=recalldatacar) pulled per maker and matched to models by MLIT common name; ' +
      'complaints (class=releasedatacar) counted per model with the newest ≤500 sampled for the by-device ' +
      'breakdown — the shaken-data repo pipeline as committed. Reshaped here, never edited.',
    counts: {
      models: Object.keys(models).length,
      recallFilings: Object.keys(recalls).length,
      modelRecallLinks: links,
      complaints,
    },
    dateRange: { from: dates[0], to: dates[dates.length - 1] },
    models,
    recalls,
  };
}

/* ---------------- UK: DVSA ---------------- */

/** RFC 4180 CSV → array of rows (arrays of strings). Handles quoted fields with commas, quotes and newlines. */
function parseCsv(text) {
  const rows = [];
  let row = [], field = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false;
      } else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); field = '';
      rows.push(row); row = [];
    } else field += c;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.length > 1 || (r.length === 1 && r[0] !== ''));
}

/** DVSA dates are dd/mm/yyyy; anything else (blank) → null. */
function ukDate(s) {
  const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(String(s || '').trim());
  return m ? `${m[3]}-${m[2]}-${m[1]}` : null;
}

async function loadDvsaCsv() {
  if (process.env.DVSA_RECALLS_CSV) {
    const p = process.env.DVSA_RECALLS_CSV;
    return { text: fs.readFileSync(p, 'utf8'), fetched: fs.statSync(p).mtime.toISOString(), sourceLastModified: null, via: `local file ${p}` };
  }
  const r = await fetch(DVSA_CSV_URL, { headers: { 'User-Agent': UA, Accept: 'text/csv' } });
  if (!r.ok) throw new Error(`DVSA CSV: HTTP ${r.status}`);
  return { text: await r.text(), fetched: new Date().toISOString(), sourceLastModified: r.headers.get('last-modified'), via: DVSA_CSV_URL };
}

/**
 * One record per recall number (the CSV repeats the recall text once per
 * model); models nest as [model, buildStart, buildEnd, vehiclesAffected]
 * tuples (see `modelFields`). Texts are DVSA's, never edited — including the
 * occasional U+FFFD the source itself contains.
 */
function buildUkFrom(csvText, { fetched, sourceLastModified, via }) {
  const rows = parseCsv(csvText.replace(/^﻿/, ''));
  const header = rows[0].map((h) => h.trim());
  const col = (name) => {
    const i = header.indexOf(name);
    if (i < 0) throw new Error(`DVSA CSV: column "${name}" missing — header is ${header.join(', ')}`);
    return i;
  };
  const C = {
    launch: col('Launch Date'), no: col('Recalls Number'), make: col('Make'), concern: col('Concern'), defect: col('Defect'),
    remedy: col('Remedy'), vehicles: col('Vehicle Numbers'), model: col('Model'), buildStart: col('Build Start'), buildEnd: col('Build End'),
  };
  const fetchYear = Number(fetched.slice(0, 4));
  const floor = `${fetchYear - UK_YEARS_BACK}-01-01`;
  const byNo = new Map();
  let sourceRows = 0;
  for (const r of rows.slice(1)) {
    sourceRows++;
    const no = r[C.no].trim();
    const launch = ukDate(r[C.launch]);
    if (!no || !launch) throw new Error(`DVSA CSV: row without recall number / launch date: ${r.slice(0, 3).join(' | ')}`);
    if (launch < floor) continue;
    const text = (s) => String(s || '').replace(/\s+/g, ' ').trim();
    let rec = byNo.get(no);
    if (!rec) {
      rec = {
        no, date: launch, make: text(r[C.make]), makeSlug: ukMakeSlug(r[C.make]),
        concern: text(r[C.concern]), defect: text(r[C.defect]), remedy: text(r[C.remedy]), models: [],
      };
      byNo.set(no, rec);
    }
    const n = parseInt(String(r[C.vehicles]).replace(/[^\d]/g, ''), 10);
    rec.models.push([text(r[C.model]) || null, ukDate(r[C.buildStart]), ukDate(r[C.buildEnd]), Number.isNaN(n) ? null : n]);
  }
  const records = [...byNo.values()].sort((a, b) => b.date.localeCompare(a.date) || b.no.localeCompare(a.no));
  const dates = records.map((r) => r.date).sort();
  const verifiedDate = day(fetched);
  const makes = new Set(records.map((r) => r.makeSlug));
  return {
    dataset: 'DVSA vehicle safety recalls — bulk download (RecallsFile.csv, "all recalls since 1992")',
    datasetUrl: DVSA_CSV_URL,
    guideUrl: DVSA_GUIDE_URL,
    source: DVSA_SERVICE,
    publisher: 'Driver and Vehicle Standards Agency (DVSA), Vehicle Safety Branch — GOV.UK',
    licence: 'Open Government Licence v3.0 (Crown copyright)',
    updateCadence: 'Source CSV is regenerated by DVSA daily (Last-Modified header); refreshed here monthly.',
    filter: { launchDateFrom: floor, rule: `recalls launched from 1 January ${fetchYear - UK_YEARS_BACK} (${UK_YEARS_BACK} calendar years before the fetch year) to the fetch date` },
    fetched,
    fetchedVia: via,
    sourceLastModified,
    verifiedDate,
    nextScheduledRefresh: plusOneMonth(verifiedDate),
    verificationMethod:
      'Full download of DVSA\'s RecallsFile.csv (the file linked from the check-vehicle-recalls service home page) on ' +
      '`fetched`; rows grouped by recall number (the CSV repeats a recall once per model), dates converted from dd/mm/yyyy, ' +
      'texts never edited. makeSlug is databutler\'s normalisation of the published make (importer suffixes such as ' +
      '"(GB) PLC" dropped); make is as published.',
    modelFields: ['model', 'buildStart', 'buildEnd', 'vehiclesAffected'],
    recallNumberPrefixes: {
      R: 'cars, HGVs and PSVs', RM: 'motorcycles', RCOMP: 'components (primarily aftermarket)', RCT: 'large commercial trailers (> 3,500 kg)',
      RPT: 'light trailers incl. caravans', RSPV: 'special purpose vehicles', RTW: 'wheels and tyres', RPC: 'pedal cycles (now Trading Standards)',
    },
    sourceCounts: { rows: sourceRows, recalls: new Set(rows.slice(1).map((r) => r[C.no].trim())).size },
    count: records.length,
    modelRows: records.reduce((n, r) => n + r.models.length, 0),
    makes: makes.size,
    dateRange: { from: dates[0], to: dates[dates.length - 1] },
    records,
  };
}

async function buildUk() {
  const src = await loadDvsaCsv();
  return buildUkFrom(src.text, src);
}

/* ---------------- write + changelog ---------------- */

/**
 * Changelog entries for one derived dataset, pure. prev === null means first
 * derivation: one `<name>/dataset` entry, effectiveFrom = the snapshot date
 * (data.verifiedDate), verifiedDate = the day it was derived here (today),
 * note = the counts. Otherwise one entry per metric whose value moved.
 */
function datasetEntries(name, prev, data, metrics, { label = name, today = new Date().toISOString().slice(0, 10) } = {}) {
  if (!prev) {
    const counts = metrics.map(([, l, get]) => `${l}: ${get(data)}`).join('; ');
    return [{
      area: 'vehicles', key: `${name}/dataset`, label: `${label} dataset`, from: null, to: 'covered',
      effectiveFrom: data.verifiedDate, source: data.source, verifiedDate: today,
      note: `First derivation of data/vehicles/${name}.json from the snapshot fetched ${data.verifiedDate}${counts ? ` — ${counts}` : ''}.`,
    }];
  }
  const entries = [];
  for (const [key, label, get] of metrics) {
    const from = get(prev), to = get(data);
    if (from === to) continue;
    entries.push({ area: 'vehicles', key: `${name}/${key}`, label, from, to, effectiveFrom: data.verifiedDate, source: data.source, verifiedDate: data.verifiedDate, note: '' });
  }
  return entries;
}

/**
 * Refuse a build that shrank by more than MAX_DROP against the committed file on any guarded size; pure.
 * Returns the list of problems (empty = fine).
 */
function dropProblems(prev, data, guards, maxDrop = MAX_DROP) {
  if (!prev) return [];
  const out = [];
  for (const [label, get] of guards) {
    const before = get(prev), after = get(data);
    if (typeof before !== 'number' || typeof after !== 'number' || before <= 0) continue;
    if (after < before * (1 - maxDrop)) out.push(`${label}: ${before} → ${after} (−${Math.round((1 - after / before) * 1000) / 10}%)`);
  }
  return out;
}

const GUARDS = {
  'fr-recalls': [['RappelConso automobile fiches', (d) => d.count]],
  'jp-recalls': [['JP models', (d) => d.counts && d.counts.models], ['MLIT recall filings', (d) => d.counts && d.counts.recallFilings], ['MLIT owner complaints', (d) => d.counts && d.counts.complaints]],
  // The served UK window drops its oldest year each January, so the guard watches the whole source CSV instead.
  'uk-recalls': [['DVSA recalls in the source CSV', (d) => d.sourceCounts && d.sourceCounts.recalls]],
  // As for the UK, the whole source file: the ten-year window drops a year each January.
  'us-recalls': [['NHTSA campaigns in the source file', (d) => d.sourceCounts && d.sourceCounts.campaigns]],
  'us-complaints': [['NHTSA complaint rows in the source file', (d) => d.sourceCounts && d.sourceCounts.rows], ['US complaints counted', (d) => d.complaints]],
};

function writeDataset(name, data, metrics, opts) {
  const out = path.join(OUT_DIR, `${name}.json`);
  const prev = previousSnapshot(`data/vehicles/${name}.json`); // the committed file: a re-run before committing appends nothing new
  const drops = dropProblems(prev, data, GUARDS[name] || []);
  if (drops.length && process.env.VEHICLES_ALLOW_DROP !== '1') {
    throw new Error(`${name}: refusing to write — more than ${MAX_DROP * 100}% smaller than the committed file (${drops.join('; ')}). ` +
      'A partial upstream answer is the usual cause; nothing was written. VEHICLES_ALLOW_DROP=1 overrides after a check by hand.');
  }
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(out, JSON.stringify(data) + '\n');
  const kb = Math.round(Buffer.byteLength(JSON.stringify(data)) / 1024);
  console.log(`${name}.json: ${kb} KB, verifiedDate ${data.verifiedDate}${prev ? '' : ' (first derivation)'}`);
  return datasetEntries(name, prev, data, metrics, opts);
}

async function main() {
  const args = process.argv.slice(2);
  const fetchDirect = args.includes('--fetch');
  const which = args.filter((a) => !a.startsWith('--'))[0] || 'all';
  if (!['all', 'fr', 'jp', 'uk', 'us'].includes(which)) throw new Error(`usage: node scripts/vehicles.js [all|fr|jp|uk|us] [--fetch] (got "${which}")`);
  let incoming = [];
  if (which === 'all' || which === 'fr') {
    incoming.push(...writeDataset('fr-recalls', fetchDirect ? await fetchFr() : buildFr(), [
      ['count', 'RappelConso automobile fiches', (d) => d.count],
      ['curated-fiches', 'fiches matched to curated models', (d) => d.curatedFicheCount],
    ], { label: 'RappelConso automobile recalls' }));
  }
  if (which === 'all' || which === 'jp') {
    incoming.push(...writeDataset('jp-recalls', fetchDirect ? await fetchJp() : buildJp(), [
      ['recall-filings', 'MLIT recall filings matched to covered models', (d) => d.counts.recallFilings],
      ['complaints', 'MLIT owner complaints across covered models', (d) => d.counts.complaints],
    ], { label: 'MLIT recall filings and owner complaints' }));
  }
  if (which === 'all' || which === 'uk') {
    incoming.push(...writeDataset('uk-recalls', await buildUk(), [
      ['count', 'DVSA recalls in the served window', (d) => d.count],
      ['model-rows', 'DVSA recall × model rows in the served window', (d) => d.modelRows],
    ]));
  }
  if (which === 'all' || which === 'us') {
    incoming.push(...writeDataset('us-recalls', await US.fetchUsRecalls(UA), [
      ['count', 'NHTSA vehicle recall campaigns in the served window', (d) => d.count],
    ], { label: 'NHTSA vehicle recalls' }));
    incoming.push(...writeDataset('us-complaints', await US.fetchUsComplaints(UA), [
      ['complaints', 'NHTSA owner complaints counted (model years 2000 on)', (d) => d.complaints],
    ], { label: 'NHTSA owner complaints' }));
  }
  if (incoming.length) {
    const existing = fs.existsSync(CHANGELOG) ? readJson(CHANGELOG) : [];
    const { merged, added } = mergeEntries(existing, incoming);
    fs.writeFileSync(CHANGELOG, JSON.stringify(merged, null, 2) + '\n');
    console.log(`changelog: ${added.length} entr${added.length === 1 ? 'y' : 'ies'} added — review each note (blank for metric moves), then commit data/ together; they publish at /changes, /changes.rss, /changes.atom:`);
    for (const e of added) console.log(`  ${e.key}: ${e.from} → ${e.to}`);
  }
}

if (require.main === module) main().catch((e) => { console.error(e.message || e); process.exit(1); });
module.exports = { buildFr, buildFrFrom, buildJp, buildJpFrom, matchMlitRecalls, mlitNorm, dropProblems, GUARDS, buildUk, buildUkFrom, parseCsv, ukDate, datasetEntries, MODELS_EN, MAKES_EN, DVSA_CSV_URL, UK_YEARS_BACK };
