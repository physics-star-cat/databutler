#!/usr/bin/env node
/**
 * Export the Japanese model list and its reviewed MLIT name matching from the shakendata.com repo into
 * data/vehicles/jp-models.json, so `node scripts/vehicles.js jp --fetch` can refresh the MLIT recalls and complaints
 * from renrakuda.mlit.go.jp on its own (in CI, where the sibling repo is not checked out).
 *
 *   node scripts/dev/jp-models-manifest.mjs [path/to/shaken-data]     (default ../car_websites/shaken-data)
 *
 * Run it again whenever shaken-data adds a model or reviews a spelling (vehicles.js, recall-names.js,
 * mlit-only-models.json, domestic-variants.json, or COMPLAINT_ALIASES in data/fetch-mlit.js). It writes data only;
 * the names it exports are the ones that repo's fetch-mlit.js matches with, assembled the same way:
 *   recall targets    recallTargetNames(id, model)               (recall-names.js, normalised)
 *   complaint names   COMPLAINT_ALIASES[id] ∪ RECALL_ALIASES[id] ∪ model, first spelling of each normalised form kept
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const SHAKEN = resolve(process.argv[2] || join(ROOT, '../car_websites/shaken-data'));
const imp = (p) => import(pathToFileURL(join(SHAKEN, p)).href);

const { vehicles } = await imp('client/src/data/vehicles.js');
const { MAKER_TO_MLIT, MAKE_SLUGS, normalize } = await imp('data/mlit-api.js');
const { RECALL_ALIASES, recallTargetNames } = await imp('data/recall-names.js');

// COMPLAINT_ALIASES is module-private in shaken-data/data/fetch-mlit.js; this table is copied from it (as of the commit
// recorded in the output) and then extended exactly as that file extends it.
const COMPLAINT_ALIASES = {
  'suzuki-wagon-r': ['ワゴンＲ'], 'subaru-brz': ['ＢＲＺ'], 'subaru-wrx': ['ＷＲＸ'], 'subaru-xv': ['ＸＶ'],
  'toyota-c-hr': ['Ｃ－ＨＲ'], 'toyota-gr86': ['ＧＲ８６'], 'toyota-rav4': ['ＲＡＶ４'], 'honda-cr-v': ['ＣＲ－Ｖ'],
  'honda-n-box': ['Ｎ－ＢＯＸ'], 'honda-n-one': ['Ｎ－ＯＮＥ'], 'honda-n-wgn': ['Ｎ－ＷＧＮ'], 'honda-zr-v': ['ＺＲ－Ｖ'],
  'honda-vezel': ['ＶＥＺＥＬ'], 'mazda-cx-30': ['ＣＸ－３０'], 'mazda-cx-5': ['ＣＸ－５'], 'mazda-cx-60': ['ＣＸ－６０'],
  'mazda-cx-8': ['ＣＸ－８'], 'mazda-mazda2': ['ＭＡＺＤＡ２'], 'mazda-mazda3': ['ＭＡＺＤＡ３'],
  'mitsubishi-ek-cross': ['ｅＫクロス'], 'mitsubishi-rvr': ['ＲＶＲ'], 'mitsubishi-delica-d5': ['デリカＤ：５'],
  'daihatsu-move': ['ムーヴ'],
};
const mlitOnly = JSON.parse(readFileSync(join(SHAKEN, 'data/mlit-only-models.json'), 'utf8')).models;
for (const m of mlitOnly) if (m.complaintNames?.length) COMPLAINT_ALIASES[`${MAKE_SLUGS[m.make]}-${m.slug}`] = m.complaintNames;
const domestic = JSON.parse(readFileSync(join(SHAKEN, 'data/domestic-variants.json'), 'utf8')).models;
for (const [id, names] of Object.entries(domestic)) COMPLAINT_ALIASES[id] = [...new Set([...names, ...(COMPLAINT_ALIASES[id] ?? [])])];

const models = {};
for (const v of vehicles) {
  const names = [...new Set([...(COMPLAINT_ALIASES[v.id] ?? []), ...(RECALL_ALIASES[v.id] ?? []), v.model])];
  const distinct = [...new Map(names.map((n) => [normalize(n), n])).values()];
  models[v.id] = {
    make: v.make,
    model: v.model,
    mlitMaker: MAKER_TO_MLIT[v.make],
    recallTargets: [...recallTargetNames(v.id, v.model)],
    complaintNames: distinct.map(normalize),
    complaintLabel: distinct.length > 1 ? `${distinct[0]} ほか${distinct.length - 1}表記` : distinct[0] ?? null,
  };
  if (!models[v.id].mlitMaker) throw new Error(`${v.id}: no MLIT maker name for ${v.make}`);
}

let commit = null;
try { commit = execFileSync('git', ['-C', SHAKEN, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim(); } catch {}
const out = {
  note:
    'Model list and reviewed MLIT name matching exported from the shakendata.com repo (scripts/dev/jp-models-manifest.mjs). ' +
    'recallTargets and complaintNames are already normalised (NFKC, no spaces, dashes → "-", upper case) and are matched exactly.',
  exportedFrom: { repo: 'shaken-data', commit, exported: new Date().toISOString().slice(0, 10) },
  normalize: 'NFKC; remove whitespace and U+3000; [−–—―ー] → "-"; upper case',
  count: Object.keys(models).length,
  models,
};
writeFileSync(join(ROOT, 'data/vehicles/jp-models.json'), JSON.stringify(out, null, 1) + '\n');
console.log(`jp-models.json: ${out.count} models from shaken-data@${commit}`);
