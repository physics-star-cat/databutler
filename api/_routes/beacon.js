/**
 * POST /api/beacon: the cookieless page beacon sent by public/a.js. It answers "did a browser that runs
 * JavaScript load this page, and did anyone touch it", without a cookie, an identifier or consent-gated
 * storage. Running JavaScript does not prove a person: headless browsers do it too, which is why the
 * script also reports navigator.webdriver and sends `engaged` only after a real input event.
 *
 * Body: { e: 'view' | 'engaged' | 'consent_yes' | 'consent_no', p: '/path', r: 'referrer.host', wd: bool }.
 * Anything else is dropped. The path must be one of this site's own, with no query string.
 */
const { CORS, handleOptions } = require('../_lib');
const T = require('../_telemetry');

const EVENTS = new Set(['view', 'engaged', 'consent_yes', 'consent_no']);

async function body(req) {
  if (req.body !== undefined) return typeof req.body === 'object' && req.body !== null ? req.body : JSON.parse(String(req.body));
  let raw = '';
  for await (const c of req) { raw += c; if (raw.length > 2000) throw new Error('too long'); }
  return JSON.parse(raw);
}

module.exports = async (req, res) => {
  if (handleOptions(req, res)) return;
  const done = (status, result) => {
    T.note(req, { surface: 'beacon', result });
    res.writeHead(status, { 'Cache-Control': 'no-store', ...CORS });
    res.end();
  };
  if (req.method !== 'POST') return done(405, 'invalid');
  let b;
  try { b = await body(req); } catch { return done(400, 'invalid'); }
  const e = String((b && b.e) || '');
  const p = String((b && b.p) || '');
  if (!EVENTS.has(e) || !/^\/[A-Za-z0-9._~\-/]{0,119}$/.test(p)) return done(400, 'invalid');
  const r = String(b.r || '').toLowerCase();
  T.note(req, { op: e, page: p, ref: /^[a-z0-9.-]{1,60}$/.test(r) ? r : undefined, wd: b.wd === true ? true : undefined });
  return done(204, 'ok');
};
