// HTML <title> and meta description lengths (api/_page_meta.js): capped on every fact page and /changes,
// while the page body and JSON-LD keep the full value.
const test = require('node:test');
const assert = require('node:assert/strict');
const F = require('../api/_facts');
const { html } = require('../api/_facts_render');
const { renderChangesHtml, DESCRIPTION } = require('../api/_changes_render');
const { TITLE_MAX, DESCRIPTION_MAX, shorten, factTitle } = require('../api/_page_meta');

const unesc = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
const title = (h) => unesc(h.match(/<title>([\s\S]*?)<\/title>/)[1]);
const description = (h) => unesc(h.match(/<meta name="description" content="([^"]*)">/)[1]);
const suffix = ' — Data Butler';

test('every fact page: title ≤ 70 with the suffix, description ≤ 160; short ones keep the full form', () => {
  for (const key of F.INDEX.keys()) {
    const r = F.getFact(key);
    const h = html(r);
    const t = title(h), d = description(h);
    assert.ok(t.length <= TITLE_MAX && t.endsWith(suffix) && t.length > suffix.length + 5, `${key}: ${t}`);
    assert.ok(d.length <= DESCRIPTION_MAX && d.length > 40, `${key}: ${d}`);
    const claim = JSON.parse(h.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)[1]);
    const full = `${claim.name}: ${h.match(/<p class="big">([\s\S]*?)<\/p>/)[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')}${r.period ? ` (${r.period})` : ''}${suffix}`;
    if (full.length <= TITLE_MAX) assert.equal(t, full, key);
    else assert.ok(t.includes('…') || t === `${claim.name}${r.period ? ` (${r.period})` : ''}${suffix}`, `${key}: ${t}`);
  }
});

test('factTitle: value first, then the label; numbers and words are never split', () => {
  assert.equal(factTitle({ label: 'Rate', value: '4 %', period: '2026', suffix }), 'Rate: 4 % (2026) — Data Butler');
  const long = factTitle({ label: 'A label', value: 'word '.repeat(30).trim(), period: '2026', suffix });
  assert.match(long, /^A label: (word )*word… \(2026\) — Data Butler$/);
  assert.equal(factTitle({ label: 'L'.repeat(46), value: '1234567 GBP', period: '2026', suffix }), `${'L'.repeat(46)} (2026)${suffix}`);
  assert.match(factTitle({ label: 'label '.repeat(20).trim(), value: '1', period: '2026', suffix }), /^(label )*label… \(2026\) — Data Butler$/);
  assert.equal(shorten('[{"from":12348,"rate":4.25}]', 14), '[{"from…');
  assert.equal(shorten('rate:4.25', 8), 'rate…');
});

test('/changes: the meta description is capped, the visible intro is not', () => {
  const h = renderChangesHtml({ entries: [], area: 'all', since: null });
  assert.ok(description(h).length <= DESCRIPTION_MAX);
  assert.ok(unesc(h).includes(`<p>${DESCRIPTION}`));
});
