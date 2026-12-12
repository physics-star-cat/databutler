/**
 * Freshness Tag, freshness/0.1 (docs/FRESHNESS_TAG.md): a 0–100 score, a band and a compact tag, derived only from the
 * record's own dates and the moment of reading. Nothing here is estimated: a calendar fact (one with nextExpectedChange)
 * scores 100 until that date and 0 after it; a fact with no calendar decays linearly over the caller's horizon
 * (max_age, default 90 days). Pure: no I/O; `now` is passed in.
 *
 *   tagOf(record, { now, horizonDays })  → { v, verified, cadence, next, origin, at, horizonDays?, score, band, until, tag }
 *   aggregate(tags)                      → { v, n, score, range, until, unconfirmed?, unverified?, tag } | null
 */
const FRESHNESS_TAG = 'freshness/0.1';
const DEFAULT_HORIZON_DAYS = 90;
const DUE_WINDOW_DAYS = 7;
const DAY_MS = 86400000;
/** v0.3 stale reasons that mean "the value may have moved since the check", whatever the calendar says. */
const FORCE_ZERO = new Set(['expected-change-passed', 'source-changed', 'cadence-overdue']);

const dayOf = (now) => now.toISOString().slice(0, 10);
const days = (from, to) => Math.floor((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);
const minusDay = (d) => new Date(Date.parse(`${d}T00:00:00Z`) - DAY_MS).toISOString().slice(0, 10);
const round1 = (x) => Math.round(x * 10) / 10;
const fmt = (s) => (Number.isInteger(s) ? String(s) : s.toFixed(1));

/** The compact single-fact tag (option A): FRESH: 100 [v2026-12-12 n2026-12-17], or …[v2026-10-04 n- h90] with no calendar. */
function compact(t) {
  if (t.score === null) return 'FRESH: unverified';
  return `FRESH: ${fmt(t.score)} [v${t.verified} n${t.next || '-'}${t.horizonDays !== undefined ? ` h${t.horizonDays}` : ''}]`;
}

/**
 * One fact's tag. `record` uses verified-facts field names (verifiedDate, changeCadence, nextExpectedChange, staleReason);
 * origin 'model' (a figure recalled, not fetched) gets no score.
 */
function tagOf(record, { now = new Date(), horizonDays = null, origin = 'source' } = {}) {
  const today = dayOf(now);
  const next = record.nextExpectedChange || null;
  const H = Number.isInteger(horizonDays) && horizonDays >= 0 ? horizonDays : DEFAULT_HORIZON_DAYS;
  const out = { v: FRESHNESS_TAG, verified: record.verifiedDate || null, cadence: record.changeCadence || null, next, origin, at: now.toISOString().slice(0, 19) + 'Z' };
  let score;
  let band;
  let until = null;
  if (origin === 'model' || !out.verified) {
    score = null; band = 'unverified';
  } else if (FORCE_ZERO.has(record.staleReason)) {
    score = 0; band = 'unconfirmed';
  } else if (next) {
    if (today < next && out.verified < next) {
      score = 100; band = days(today, next) <= DUE_WINDOW_DAYS ? 'due' : 'current'; until = minusDay(next);
    } else { score = 0; band = 'unconfirmed'; }
  } else {
    out.horizonDays = H;
    const age = Math.max(0, days(out.verified, today));
    score = H === 0 ? (age === 0 ? 100 : 0) : round1(100 * Math.max(0, 1 - age / H));
    band = score === 100 ? 'current' : score === 0 ? 'unconfirmed' : 'ageing';
  }
  Object.assign(out, { score, band, until });
  out.tag = compact(out);
  return out;
}

/**
 * Several facts behind one answer: the lowest score (an average would hide one stale input), the low–high range, and the
 * earliest `until` (the day the whole answer needs a re-check). Unscored (model) inputs are counted, not scored.
 */
function aggregate(tags) {
  const list = (tags || []).filter(Boolean);
  if (!list.length) return null;
  const scored = list.filter((t) => t.score !== null);
  const untils = list.map((t) => t.until).filter(Boolean).sort();
  const lo = scored.length ? Math.min(...scored.map((t) => t.score)) : null;
  const hi = scored.length ? Math.max(...scored.map((t) => t.score)) : null;
  const out = { v: FRESHNESS_TAG, n: list.length, score: lo, range: lo === null ? null : [lo, hi], until: untils[0] || null };
  const unconfirmed = list.filter((t) => t.band === 'unconfirmed').length;
  const unverified = list.length - scored.length;
  if (unconfirmed) out.unconfirmed = unconfirmed;
  if (unverified) out.unverified = unverified;
  const range = lo === null ? 'unverified' : lo === hi ? fmt(lo) : `${fmt(lo)}–${fmt(hi)}`;
  out.tag = `FRESH: ${range} n${list.length}${out.until ? ` until ${out.until}` : ''}${unconfirmed ? ` unconfirmed ${unconfirmed}` : ''}${unverified && lo !== null ? ` unverified ${unverified}` : ''}`;
  return out;
}

const longDate = (s) => new Date(`${s}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });

/** The plain-text line for people: dates, not the score. */
function plainText(t) {
  if (!t || t.score === null) return 'not checked against a source';
  const parts = [`checked ${longDate(t.verified)}`];
  if (t.band === 'unconfirmed') {
    if (t.next && t.next <= t.at.slice(0, 10)) parts.push(`could have changed on ${longDate(t.next)}; not re-checked since`);
    else parts.push('not re-checked on schedule, so it may have changed');
  } else if (t.next) parts.push(`may change on ${longDate(t.next)}`);
  else parts.push('no set review date, so it may have changed');
  return parts.join('; ');
}

module.exports = { longDate, tagOf, aggregate, plainText, compact, FRESHNESS_TAG, DEFAULT_HORIZON_DAYS, DUE_WINDOW_DAYS };
