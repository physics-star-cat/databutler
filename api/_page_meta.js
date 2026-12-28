/**
 * The HTML <title> and <meta name="description"> of generated pages, kept to search-result lengths. Pure text
 * in, text out, unescaped. A figure appears whole or not at all, so a shortened line never misstates one; the
 * visible page, JSON-LD and every API answer keep the full value.
 */
const TITLE_MAX = 70;
const DESCRIPTION_MAX = 160;
const SUFFIX = ' — Data Butler';

/** Figures written with spaces, never cut inside: "6 February 1961", "April 2025", "April 6", "10 000", "4 %", "1.32 million". */
const MONTH = '(?:January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sept?|Oct|Nov|Dec)';
const SPACED_FIGURE = new RegExp(`\\b\\d{1,2} ${MONTH}\\b(?: \\d{4})?|\\b${MONTH} \\d+(?:, \\d{4})?|\\d+(?: \\d{3})+\\b|\\d[\\d.,]* (?:%|percent|thousand|million|billion|trillion)`, 'g');

/** Text of at most `max` characters: unchanged when it fits, else cut at a space, outside any figure, and ended with "…". */
function shorten(text, max) {
  const s = String(text);
  if (s.length <= max) return s;
  let cut = s.lastIndexOf(' ', max - 1);
  for (const m of s.matchAll(SPACED_FIGURE)) if (m.index < cut && cut < m.index + m[0].length) cut = m.index;
  return `${s.slice(0, Math.max(cut, 0)).replace(/[\s,;:.([–—-]+$/, '')}…`;
}

/** "<label>: <value> (<period>) — Data Butler" when it fits; else without the value; else without the suffix too. The label is never cut. */
function factTitle({ label, value, period }) {
  const when = period ? ` (${period})` : '';
  const full = `${label}: ${value}${when}${SUFFIX}`;
  if (full.length <= TITLE_MAX) return full;
  const bare = `${label}${when}`;
  return bare.length + SUFFIX.length <= TITLE_MAX ? bare + SUFFIX : bare;
}

/** "<label>: <value> (<when>). Verified … against ….", without the value when that is too long, and only then cut. */
function factDescription({ label, value, when, verifiedDate, source }) {
  const tail = `${when ? ` (${when})` : ''}. Verified ${verifiedDate} against ${source}.`;
  const full = `${label}: ${value}${tail}`;
  return full.length <= DESCRIPTION_MAX ? full : metaDescription(`${label}${tail}`);
}

const metaDescription = (text) => shorten(text, DESCRIPTION_MAX);

module.exports = { TITLE_MAX, DESCRIPTION_MAX, shorten, factTitle, factDescription, metaDescription };
