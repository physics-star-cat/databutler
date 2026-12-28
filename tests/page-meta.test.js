// HTML <title> and meta description of the fact pages (api/_page_meta.js): the full form, or the same line
// without the value when it would run on. Nothing is cut.
const test = require('node:test');
const assert = require('node:assert/strict');
const F = require('../api/_facts');
const { html, valueText } = require('../api/_facts_render');

const unesc = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
const suffix = ' — Data Butler';
const pages = [...F.INDEX.keys()].map((key) => {
  const r = F.getFact(key);
  const h = html(r);
  const value = r.withdrawn ? `withdrawn ${r.withdrawn}` : `${valueText(r.value)}${r.unit ? ` ${r.unit}` : ''}`;
  const period = r.period ? ` (${r.period})` : '';
  const when = [r.period, r.effectiveFrom ? `from ${r.effectiveFrom}` : null].filter(Boolean).join(', ');
  const verified = `${when ? ` (${when})` : ''}. Verified ${r.verifiedDate} against ${r.source}.`;
  return {
    key,
    title: unesc(h.match(/<title>([\s\S]*?)<\/title>/)[1]),
    description: unesc(h.match(/<meta name="description" content="([^"]*)">/)[1]),
    fullTitle: `${r.label}: ${value}${period}${suffix}`, bareTitle: `${r.label}${period}${suffix}`,
    fullDescription: `${r.label}: ${value}${verified}`, bareDescription: `${r.label}${verified}`,
  };
});

test('every fact title is the full form up to 120 characters, else the same without the value', () => {
  for (const p of pages) assert.equal(p.title, p.fullTitle.length <= 120 ? p.fullTitle : p.bareTitle, p.key);
});

test('every fact description is the full sentence up to 300 characters, else the same without the value', () => {
  for (const p of pages) assert.equal(p.description, p.fullDescription.length <= 300 ? p.fullDescription : p.bareDescription, p.key);
});

test('leaving a value out gives no more shared titles than the full titles have', () => {
  const shared = (titles) => {
    const seen = new Map();
    for (const t of titles) seen.set(t, (seen.get(t) || 0) + 1);
    return [...seen].filter(([, n]) => n > 1).map(([t]) => t);
  };
  const now = shared(pages.map((p) => p.title));
  assert.ok(now.length <= shared(pages.map((p) => p.fullTitle)).length, `shared titles: ${now.join(' | ')}`);
});
