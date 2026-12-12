/**
 * US NHTSA recalls and owner complaints for scripts/vehicles.js (`node scripts/vehicles.js us`).
 *
 * Source: NHTSA Office of Defects Investigation flat files, linked from https://www.nhtsa.gov/nhtsa-datasets-and-apis
 *   recalls     https://static.nhtsa.gov/odi/ffdd/rcl/FLAT_RCL_POST_2010.zip   (field list RCL.txt; tab-separated)
 *   complaints  https://static.nhtsa.gov/odi/ffdd/cmpl/FLAT_CMPL.zip           (field list CMPL.txt; tab-separated)
 * Both are regenerated daily (Last-Modified, checked 2026-12-12). NHTSA_DIR=dir builds from saved copies of the two
 * ZIPs instead (the fetch date is then the files' mtime).
 *
 * Kept, so the committed files stay small:
 *   recalls     vehicle campaigns (RCLTYPECD V) whose Part 573 report NHTSA received in the ten calendar years before
 *               the fetch year or since (the UK window); one record per campaign, the per-model rows nested.
 *               Defect, consequence and remedy texts as published; NOTES and manufacturer part numbers are left out.
 *   complaints  aggregates only, never the complaint text or anything identifying the owner (city, VIN, dealer):
 *               per make + model, counts per model year (complaints, crashes, fires, injuries, deaths), the most
 *               reported components and the newest few ODI numbers. Vehicles (PROD_TYPE V), model years 2000 on.
 *               A complaint (ODI number) listing several components counts once per model year and once per component.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const { norm, ukMakeSlug } = require('../api/_vehicles_text');

const NHTSA_DATASETS = 'https://www.nhtsa.gov/nhtsa-datasets-and-apis';
const RCL_URL = 'https://static.nhtsa.gov/odi/ffdd/rcl/FLAT_RCL_POST_2010.zip';
const CMPL_URL = 'https://static.nhtsa.gov/odi/ffdd/cmpl/FLAT_CMPL.zip';
const US_YEARS_BACK = 10;
const COMPLAINT_MIN_MODEL_YEAR = 2000;
const TOP_COMPONENTS = 8;
const RECENT_PER_MODEL = 5;

const ymd = (s) => (/^\d{8}$/.test(String(s || '').trim()) ? `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}` : null);
const text = (s) => String(s || '').replace(/\s+/g, ' ').trim();
const int = (s) => { const n = parseInt(String(s || '').trim(), 10); return Number.isFinite(n) ? n : null; };
/** make slug: the UK normalisation (drops company suffixes); models: databutler's norm (case, accents, punctuation). */
const usMakeSlug = (m) => ukMakeSlug(m);
// Compact model key: "F-150", "F150" and "f 150" are one model; "CR-V" is crv.
const modelKey = (m) => norm(m).replace(/[^a-z0-9]/g, '');

/* ---------------- recalls ---------------- */

// RCL.txt fields (1-based): 2 CAMPNO, 3 MAKETXT, 4 MODELTXT, 5 YEARTXT, 7 COMPNAME, 8 MFGNAME, 11 RCLTYPECD, 12 POTAFF,
// 13 ODATE, 14 INFLUENCED_BY, 16 RCDATE, 20 DESC_DEFECT, 21 CONEQUENCE_DEFECT, 22 CORRECTIVE_ACTION, 28 DO_NOT_DRIVE, 29 PARK_OUTSIDE
function parseRclLine(line) {
  const c = line.split('\t');
  if (c.length < 22) return null;
  return {
    no: text(c[1]), make: text(c[2]), model: text(c[3]), year: int(c[4]), component: text(c[6]), mfr: text(c[7]),
    type: text(c[10]), potaff: int(c[11]), ownerNotified: ymd(c[12]), initiatedBy: text(c[13]), received: ymd(c[15]),
    defect: text(c[19]), consequence: text(c[20]), remedy: text(c[21]),
    doNotDrive: text(c[27]) === 'Yes' || text(c[27]) === 'Y', parkOutside: text(c[28]) === 'Yes' || text(c[28]) === 'Y',
  };
}

/** Recall campaigns from RCL lines; pure. */
function buildUsRecallsFrom(lines, { fetched, sourceLastModified, via }) {
  const fetchYear = Number(fetched.slice(0, 4));
  const floor = `${fetchYear - US_YEARS_BACK}-01-01`;
  const byNo = new Map();
  let rows = 0, vehicleRows = 0;
  const allCampaigns = new Set();
  for (const line of lines) {
    const r = parseRclLine(line);
    if (!r || !r.no) continue;
    rows++;
    allCampaigns.add(r.no);
    if (r.type !== 'V') continue;
    vehicleRows++;
    if (!r.received || r.received < floor) continue;
    let rec = byNo.get(r.no);
    if (!rec) {
      rec = {
        no: r.no, date: r.received, mfr: r.mfr, components: [], potentiallyAffected: r.potaff, ownerNotified: r.ownerNotified,
        initiatedBy: r.initiatedBy, defect: r.defect, consequence: r.consequence, remedy: r.remedy,
        ...(r.doNotDrive ? { doNotDrive: true } : {}), ...(r.parkOutside ? { parkOutside: true } : {}), vehicles: new Map(),
      };
      byNo.set(r.no, rec);
    }
    if (r.component && !rec.components.includes(r.component)) rec.components.push(r.component);
    if (r.potaff !== null && (rec.potentiallyAffected === null || r.potaff > rec.potentiallyAffected)) rec.potentiallyAffected = r.potaff;
    const k = `${r.make}\u0000${r.model}`;
    const v = rec.vehicles.get(k) || { make: r.make, model: r.model, years: [] };
    if (r.year && r.year !== 9999 && !v.years.includes(r.year)) v.years.push(r.year);
    rec.vehicles.set(k, v);
  }
  const records = [...byNo.values()].map((rec) => {
    const vehicles = [...rec.vehicles.values()].map((v) => {
      const ys = v.years.sort((a, b) => a - b);
      const out = [v.make, v.model, ys[0] || null, ys[ys.length - 1] || null];
      // A fifth element lists the model years only when the range has gaps ("2015, 2019" is not 2015–2019).
      return ys.length > 1 && ys[ys.length - 1] - ys[0] + 1 !== ys.length ? [...out, ys] : out;
    }).sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
    return { ...rec, makeSlugs: [...new Set(vehicles.map((v) => usMakeSlug(v[0])))], vehicles };
  }).sort((a, b) => b.date.localeCompare(a.date) || b.no.localeCompare(a.no));
  const dates = records.map((r) => r.date).sort();
  const verifiedDate = fetched.slice(0, 10);
  return {
    dataset: 'NHTSA ODI recalls flat file (FLAT_RCL_POST_2010)',
    datasetUrl: RCL_URL,
    fieldsUrl: 'https://static.nhtsa.gov/odi/ffdd/rcl/RCL.txt',
    source: NHTSA_DATASETS,
    recallPageBase: 'https://www.nhtsa.gov/recalls?nhtsaId=',
    publisher: 'National Highway Traffic Safety Administration (NHTSA), Office of Defects Investigation — U.S. Department of Transportation',
    licence: 'U.S. federal government work: not subject to copyright in the United States (17 U.S.C. § 105); NHTSA states no other terms on the datasets page (checked 2026-12-12).',
    updateCadence: 'NHTSA regenerates the flat file daily (Last-Modified header); refreshed here monthly.',
    filter: { type: 'V (vehicle campaigns; equipment, tyre and child-seat campaigns left out)', receivedFrom: floor, rule: `Part 573 reports received from 1 January ${fetchYear - US_YEARS_BACK} to the fetch date` },
    fetched,
    fetchedVia: via,
    sourceLastModified,
    verifiedDate,
    nextScheduledRefresh: plusOneMonth(verifiedDate),
    verificationMethod:
      'Full download of NHTSA\'s FLAT_RCL_POST_2010.zip on `fetched`; rows grouped by campaign number (the file repeats a ' +
      'campaign once per make, model, model year and component), dates converted from YYYYMMDD, texts never edited. ' +
      'NOTES and manufacturer part fields are not kept.',
    vehicleFields: ['make', 'model', 'modelYearFrom', 'modelYearTo', 'modelYears (only when the range has gaps)'],
    sourceCounts: { rows, campaigns: allCampaigns.size, vehicleRows },
    count: records.length,
    vehicleRows: records.reduce((n, r) => n + r.vehicles.length, 0),
    makes: new Set(records.flatMap((r) => r.makeSlugs)).size,
    dateRange: { from: dates[0], to: dates[dates.length - 1] },
    records,
  };
}

/* ---------------- complaints ---------------- */

// CMPL.txt fields (1-based): 2 ODINO, 4 MAKETXT, 5 MODELTXT, 6 YEARTXT, 7 CRASH, 9 FIRE, 10 INJURED, 11 DEATHS, 12 COMPDESC, 17 LDATE, 46 PROD_TYPE
function parseCmplLine(line) {
  const c = line.split('\t');
  if (c.length < 46) return null;
  return {
    odi: text(c[1]), make: text(c[3]), model: text(c[4]), year: int(c[5]), crash: text(c[6]) === 'Y', fire: text(c[8]) === 'Y',
    injured: int(c[9]) || 0, deaths: int(c[10]) || 0, component: text(c[11]), received: ymd(c[16]), prodType: text(c[45]),
  };
}

/** Streaming aggregator for complaint lines; pure apart from memory. */
class ComplaintAggregator {
  constructor({ maxYear }) { this.maxYear = maxYear; this.models = new Map(); this.rows = 0; this.kept = 0; this.seen = new Set(); }
  add(line) {
    const r = parseCmplLine(line);
    if (!r || !r.odi) return;
    this.rows++;
    if (r.prodType !== 'V' || !r.year || r.year < COMPLAINT_MIN_MODEL_YEAR || r.year > this.maxYear || !r.make || !r.model) return;
    const key = `${usMakeSlug(r.make)}|${modelKey(r.model)}`;
    let m = this.models.get(key);
    if (!m) { m = { make: r.make, model: r.model, years: new Map(), components: new Map(), recent: new Map() }; this.models.set(key, m); }
    const once = `${r.odi}|${key}|${r.year}`;
    if (!this.seen.has(once)) {
      this.seen.add(once);
      this.kept++;
      const y = m.years.get(r.year) || [0, 0, 0, 0, 0];
      y[0]++; if (r.crash) y[1]++; if (r.fire) y[2]++; if (r.injured > 0) y[3]++; if (r.deaths > 0) y[4]++;
      m.years.set(r.year, y);
      if (r.received) m.recent.set(r.odi, [r.odi, r.received, r.year]);
    }
    if (r.component) {
      const ck = `${r.odi}|${key}|${r.component}`;
      if (!this.seen.has(ck)) {
        this.seen.add(ck);
        m.components.set(r.component, (m.components.get(r.component) || 0) + 1);
      }
    }
  }
  result() {
    const out = {};
    for (const [key, m] of [...this.models.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      const years = {};
      let total = 0;
      for (const [y, v] of [...m.years.entries()].sort((a, b) => a[0] - b[0])) { years[y] = v; total += v[0]; }
      out[key] = {
        make: m.make, model: m.model, complaints: total, years,
        components: [...m.components.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, TOP_COMPONENTS),
        recent: [...m.recent.values()].sort((a, b) => b[1].localeCompare(a[1]) || b[0].localeCompare(a[0])).slice(0, RECENT_PER_MODEL),
      };
    }
    return out;
  }
}

function buildUsComplaintsFrom(lines, { fetched, sourceLastModified, via }) {
  const maxYear = Number(fetched.slice(0, 4)) + 2;
  const agg = new ComplaintAggregator({ maxYear });
  for (const line of lines) agg.add(line);
  return usComplaintsData(agg, { fetched, sourceLastModified, via });
}

function usComplaintsData(agg, { fetched, sourceLastModified, via }) {
  const models = agg.result();
  const verifiedDate = fetched.slice(0, 10);
  return {
    dataset: 'NHTSA ODI owner complaints flat file (FLAT_CMPL)',
    datasetUrl: CMPL_URL,
    fieldsUrl: 'https://static.nhtsa.gov/odi/ffdd/cmpl/CMPL.txt',
    source: NHTSA_DATASETS,
    complaintApi: 'https://api.nhtsa.gov/complaints/odinumber?odinumber=',
    publisher: 'National Highway Traffic Safety Administration (NHTSA), Office of Defects Investigation — U.S. Department of Transportation',
    licence: 'U.S. federal government work: not subject to copyright in the United States (17 U.S.C. § 105); NHTSA states no other terms on the datasets page (checked 2026-12-12).',
    updateCadence: 'NHTSA regenerates the flat file daily (Last-Modified header); refreshed here monthly.',
    filter: {
      productType: 'V (vehicles)', modelYearFrom: COMPLAINT_MIN_MODEL_YEAR,
      kept: 'counts only: no complaint text, owner location, VIN or dealer details',
      rule: `vehicle complaints for model years ${COMPLAINT_MIN_MODEL_YEAR} to ${agg.maxYear}; per make + model, counts by model year, the ${TOP_COMPONENTS} most reported components and the ${RECENT_PER_MODEL} newest ODI numbers`,
    },
    fetched,
    fetchedVia: via,
    sourceLastModified,
    verifiedDate,
    nextScheduledRefresh: plusOneMonth(verifiedDate),
    verificationMethod:
      'Full download of NHTSA\'s FLAT_CMPL.zip on `fetched`, aggregated here: a complaint (ODI number) counts once per ' +
      'make, model and model year, and once per component it lists. Crashes, fires, withInjury and withDeath count complaints that ' +
      'report one (the complainant\'s own numbers of people hurt are not summed: some are implausible). Complaints are unverified owner reports.',
    yearFields: ['complaints', 'crashes', 'fires', 'withInjury', 'withDeath'],
    recentFields: ['odiNumber', 'received', 'modelYear'],
    sourceCounts: { rows: agg.rows },
    complaints: agg.kept,
    modelCount: Object.keys(models).length,
    makes: new Set(Object.keys(models).map((k) => k.split('|')[0])).size,
    models,
  };
}

function plusOneMonth(isoDay) {
  const d = new Date(`${isoDay}T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + 1);
  return d.toISOString().slice(0, 10);
}

/* ---------------- fetch ---------------- */

async function download(url, ua) {
  const r = await fetch(url, { headers: { 'User-Agent': ua } });
  if (!r.ok) throw new Error(`NHTSA ${url}: HTTP ${r.status}`);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nhtsa-'));
  const file = path.join(tmpDir, path.basename(url));
  fs.writeFileSync(file, Buffer.from(await r.arrayBuffer()));
  return { file, tmpDir, fetched: new Date().toISOString(), sourceLastModified: r.headers.get('last-modified'), via: url };
}

async function source(url, ua) {
  if (process.env.NHTSA_DIR) {
    const file = path.join(process.env.NHTSA_DIR, path.basename(url));
    return { file, fetched: fs.statSync(file).mtime.toISOString(), sourceLastModified: null, via: `local file ${file}` };
  }
  return download(url, ua);
}

/** Lines of the one text file inside a ZIP (latin1: the ODI files are not UTF-8). */
async function* zipLines(file) {
  const p = spawn('unzip', ['-p', file]);
  p.stdout.setEncoding('latin1');
  const rl = createInterface({ input: p.stdout, crlfDelay: Infinity });
  for await (const line of rl) yield line;
  const code = await new Promise((res) => (p.exitCode !== null ? res(p.exitCode) : p.on('close', res)));
  if (code) throw new Error(`unzip ${file}: exit ${code}`);
}

/** Deletes a downloaded zip (never a saved copy named by NHTSA_DIR). */
function cleanup(s) { if (s.tmpDir) fs.rmSync(s.tmpDir, { recursive: true, force: true }); }

async function collect(iter) { const out = []; for await (const x of iter) out.push(x); return out; }

async function fetchUsRecalls(ua) {
  const s = await source(RCL_URL, ua);
  try { return buildUsRecallsFrom(await collect(zipLines(s.file)), s); } finally { cleanup(s); }
}

async function fetchUsComplaints(ua) {
  const s = await source(CMPL_URL, ua);
  const agg = new ComplaintAggregator({ maxYear: Number(s.fetched.slice(0, 4)) + 2 });
  try { for await (const line of zipLines(s.file)) agg.add(line); } finally { cleanup(s); }
  return usComplaintsData(agg, s);
}

module.exports = {
  parseRclLine, parseCmplLine, buildUsRecallsFrom, buildUsComplaintsFrom, ComplaintAggregator, fetchUsRecalls, fetchUsComplaints,
  usMakeSlug, modelKey, RCL_URL, CMPL_URL, US_YEARS_BACK, COMPLAINT_MIN_MODEL_YEAR,
};
