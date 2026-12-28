/**
 * The HTML <title> and meta description of a fact page: the full form, or the same line without the value when a
 * table or a long rule would make it run on. Nothing is ever cut; the page itself always carries the full value.
 */
const TITLE_MAX = 120;
const DESCRIPTION_MAX = 300;

function factTitle({ label, value, period }) {
  const tail = `${period ? ` (${period})` : ''} — Data Butler`;
  const full = `${label}: ${value}${tail}`;
  return full.length <= TITLE_MAX ? full : `${label}${tail}`;
}

function factDescription({ label, value, when, verifiedDate, source }) {
  const tail = `${when ? ` (${when})` : ''}. Verified ${verifiedDate} against ${source}.`;
  const full = `${label}: ${value}${tail}`;
  return full.length <= DESCRIPTION_MAX ? full : `${label}${tail}`;
}

module.exports = { factTitle, factDescription };
