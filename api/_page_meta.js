/**
 * Lengths for the HTML <title> and <meta name="description"> of generated pages. Pure text in, text out,
 * unescaped; the visible page, JSON-LD and every API answer keep the full value.
 */
const TITLE_MAX = 70;
const DESCRIPTION_MAX = 160;

const ELLIPSIS = '…';
/** Scripts written without spaces: a cut between two of these characters is allowed. */
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ー]/u;
const WORD = /[\p{L}\p{N}\p{M}]/u;

/** True when text[i - 1] and text[i] belong to one word or one number (12,570 and 4.25 are never split). */
function insideWord(text, i) {
  const a = text[i - 1], b = text[i];
  if (/[\uD800-\uDBFF]/.test(a)) return true;
  if (/\d/.test(a) && /[.,]/.test(b) && /\d/.test(text[i + 1] || '')) return true;
  if (/[.,]/.test(a) && /\d/.test(b) && /\d/.test(text[i - 2] || '')) return true;
  if (CJK.test(a) && CJK.test(b)) return false;
  return WORD.test(a) && WORD.test(b);
}

/**
 * Text of at most `max` characters: unchanged when it fits, else cut and ended with "…". The cut is at a space;
 * when the only spaces are in the first half (compact JSON, Japanese), at the last edge between words.
 * '' when no whole word fits.
 */
function shorten(text, max) {
  const s = String(text);
  if (s.length <= max) return s;
  const room = max - ELLIPSIS.length;
  if (room < 1) return '';
  let cut = s.lastIndexOf(' ', room);
  if (cut < room / 2) {
    cut = room;
    while (cut > 0 && insideWord(s, cut)) cut -= 1;
  }
  const kept = s.slice(0, cut).replace(/[\s,;:.([{"'–—-]+$/u, '');
  return WORD.test(kept) ? kept + ELLIPSIS : '';
}

/** "<label>: <value> (<period>)<suffix>" within TITLE_MAX: the value gives way first, then the label. */
function factTitle({ label, value, period, suffix }) {
  const tail = `${period ? ` (${period})` : ''}${suffix}`;
  const full = `${label}: ${value}${tail}`;
  if (full.length <= TITLE_MAX) return full;
  const short = shorten(value, TITLE_MAX - `${label}: ${tail}`.length);
  if (short) return `${label}: ${short}${tail}`;
  return `${shorten(label, TITLE_MAX - tail.length)}${tail}`;
}

const metaDescription = (text) => shorten(text, DESCRIPTION_MAX);

module.exports = { TITLE_MAX, DESCRIPTION_MAX, shorten, factTitle, metaDescription };
