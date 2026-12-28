// HTML <title> and meta description (api/_page_meta.js): a figure appears whole or not at all, on every fact
// page and /changes, while the page body and JSON-LD keep the full value.
const test = require('node:test');
const assert = require('node:assert/strict');
const F = require('../api/_facts');
const { html, valueText } = require('../api/_facts_render');
const { renderChangesHtml, DESCRIPTION } = require('../api/_changes_render');
const { TITLE_MAX, DESCRIPTION_MAX, shorten, factTitle, factDescription } = require('../api/_page_meta');

const unesc = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
const title = (h) => unesc(h.match(/<title>([\s\S]*?)<\/title>/)[1]);
const description = (h) => unesc(h.match(/<meta name="description" content="([^"]*)">/)[1]);
const suffix = ' — Data Butler';

/**
 * Groups of fact pages that may share a title. One shares it with its value (the two passport processing times);
 * two more share label and period and differ only in a value too long for the title (blue badge / ETA "Decision
 * time", and the zero-emission supplement under ved-electric and ved-expensive-car). A new group means a new
 * fact needs a more specific label.
 */
const SHARED_TITLES = 3;

test('every fact page: no cut title, the value only when it all fits in 70, description ≤ 160, few shared titles', () => {
  const titles = new Map();
  for (const key of F.INDEX.keys()) {
    const r = F.getFact(key);
    const h = html(r);
    const t = title(h), d = description(h);
    const value = r.withdrawn ? `withdrawn ${r.withdrawn}` : `${valueText(r.value)}${r.unit ? ` ${r.unit}` : ''}`;
    const when = r.period ? ` (${r.period})` : '';
    const full = `${r.label}: ${value}${when}${suffix}`;
    const bare = `${r.label}${when}`;
    assert.doesNotMatch(t, /…/, key);
    if (t.startsWith(`${r.label}: ${value}`)) assert.ok(t.length <= TITLE_MAX, `${key}: ${t}`);
    assert.equal(t, full.length <= 70 ? full : `${bare}${suffix}`.length <= 70 ? `${bare}${suffix}` : bare, key);
    assert.ok(d.length <= DESCRIPTION_MAX, `${key}: ${d}`);
    assert.ok(d.startsWith(`${r.label}: ${value}`) || !d.startsWith(`${r.label}: `), `${key}: a value in the description is whole — ${d}`);
    titles.set(t, (titles.get(t) || 0) + 1);
  }
  const shared = [...titles].filter(([, n]) => n > 1).map(([t]) => t);
  assert.ok(shared.length <= SHARED_TITLES, `titles shared by several facts: ${shared.join(' | ')}`);
});

test('factTitle and factDescription: value, then no value, then no suffix; the label stays whole', () => {
  assert.equal(factTitle({ label: 'Rate', value: '4 %', period: '2026' }), 'Rate: 4 % (2026) — Data Butler');
  assert.equal(factTitle({ label: 'Rate', value: 'x'.repeat(60), period: '2026' }), 'Rate (2026) — Data Butler');
  assert.equal(factTitle({ label: 'L'.repeat(90), value: '1', period: '2026' }), `${'L'.repeat(90)} (2026)`);
  const d = { label: 'Rate', when: '2026', verifiedDate: '2026-10-04', source: 'https://example.org/' };
  assert.equal(factDescription({ ...d, value: '4 %' }), 'Rate: 4 % (2026). Verified 2026-10-04 against https://example.org/.');
  assert.equal(factDescription({ ...d, value: 'x'.repeat(160) }), 'Rate (2026). Verified 2026-10-04 against https://example.org/.');
});

test('shorten: cuts at a space, never inside a figure or a date', () => {
  assert.equal(shorten('one two three', 9), 'one two…');
  for (const figure of ['6 February 1961', 'April 2025', 'April 6, 2026', '10 000', '4 %', '1.32 million']) {
    const s = `from about ${figure} and later`;
    for (let max = 12; max < s.length; max++) {
      const out = shorten(s, max);
      assert.ok(out.length <= max && (out.includes(figure) || out === 'from about…' || out === 'from…'), out);
    }
  }
});

test('/changes: the meta description is capped, the visible intro is not', () => {
  const h = renderChangesHtml({ entries: [], area: 'all', since: null });
  assert.ok(description(h).length <= DESCRIPTION_MAX);
  assert.ok(unesc(h).includes(`<p>${DESCRIPTION}`));
});
