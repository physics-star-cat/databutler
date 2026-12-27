/**
 * The handlers' tracking calls. Since 2026-12-27 they no longer send anything themselves: trackEvent and
 * trackFacts write to the request's telemetry record (api/_telemetry.js), which becomes ONE structured
 * event when the response ends. docs/TELEMETRY.md has the schema and the history.
 *
 * Legacy GA4: until the AWS sink is configured, the same record is also turned into the old GA4
 * Measurement Protocol events (toGa4Legacy below), one request per response instead of one per call, so
 * the dashboard's agent_* series continues. GA4 discards user_agent and ip_override, so the caller
 * travels as event params: agent_client, agent_ua (100 chars) and agent_owner. The client_id is no
 * longer random per event: it is the caller's pseudonymous id (or one shared id without a salt), so
 * GA4 "users" stops counting events. The moment TELEMETRY_AWS_* or TELEMETRY_SINK=stdout is set, the GA4
 * events stop and the property is left to the browser tag (public/a.js).
 *
 * agent_owner separates the owner's own calls from everyone else's. The owner's MCP configs and scripts
 * send the header below. It is not a secret and grants nothing: it changes one label, and all a stranger
 * can do by sending it is leave their own calls out of our counts. "unmarked" means no marker, not
 * "proven third party".
 */
const T = require('./_telemetry');

const OWNER_HEADER = T.OWNER_HEADER;

// Ordered: crawlers and registry collectors first, so ClaudeBot and GPTBot are bots and not "claude" or
// "openai" (they were, until 2026-12-27); named clients next; generic HTTP libraries last.
const CLIENTS = [
  [/verifymcp/, 'verifymcp'],
  [/smithery/, 'smithery'],
  [/pulsemcp/, 'pulsemcp'],
  [/bot|crawler|spider|collector|probe|scanner/, 'bot'],
  [/claude|anthropic/, 'claude'],
  [/cursor/, 'cursor'],
  [/windsurf/, 'windsurf'],
  [/cline/, 'cline'],
  [/vscode|visual studio code/, 'vscode'],
  [/openai|chatgpt/, 'openai'],
  [/mcp/, 'mcp-other'],
  [/curl|wget/, 'curl'],
  [/python|httpx|aiohttp|requests/, 'python'],
  [/node|undici|axios/, 'node'],
  [/go-http-client/, 'go'],
  [/mozilla/, 'browser'],
];

function classifyClient(ua) {
  if (!ua) return '(none)';
  const s = ua.toLowerCase();
  for (const [pattern, label] of CLIENTS) if (pattern.test(s)) return label;
  return 'other';
}

function callerParams(req) {
  const ua = String((req && req.headers && req.headers['user-agent']) || '');
  const marked = String((req && req.headers && req.headers[OWNER_HEADER]) || '') === '1';
  return {
    agent_client: classifyClient(ua),
    agent_ua: ua.slice(0, 100) || '(none)',
    agent_owner: marked ? 'owner' : 'unmarked',
  };
}

/** Legacy sink: the old GA4 events for a batch of telemetry events, one Measurement Protocol request per caller. */
async function toGa4Legacy(events) {
  const id = process.env.GA4_MEASUREMENT_ID;
  const secret = process.env.GA4_MP_API_SECRET;
  if (!id || !secret) return;
  for (const e of events) {
    if (!e.legacy || !e.legacy.length) continue;
    const caller = e.legacyCaller;
    const out = e.legacy.map((name) => ({ name, params: caller }));
    for (const f of e.legacyFacts || []) out.push({ name: 'fact_lookup', params: { ...caller, ...f } });
    try {
      await fetch(`https://www.google-analytics.com/mp/collect?measurement_id=${id}&api_secret=${secret}`, {
        method: 'POST',
        signal: AbortSignal.timeout(600),
        body: JSON.stringify({ client_id: `agent.${e.cid || 'unidentified'}`, events: out.slice(0, 25) }),
      });
    } catch {
      /* tracking must never break the API */
    }
  }
}

/** Record the event name on this request (the first is the request's own, a second is a front-door delegation). */
async function trackEvent(name, req) {
  if (!req) return;
  if (!req.tel) T.begin(req, { end() {}, write() {}, writeHead() {} }, '');
  req.tel.legacy.push(String(name));
  req.tel.legacyCaller = callerParams(req);
}

// Fact-demand tracking: which facts agents ask for, and which we do not have. Privacy rule
// (public/privacy.html): only key-shaped strings are ever recorded — a canonical key from our own
// index, or a requested key that matches the key grammar. Free text (resolve questions, loose keys)
// is never sent; for those we record only the key we matched it to.
const KEY_SHAPE = /^[a-z]{2}(?:\/[a-z0-9][a-z0-9-]{0,47}){1,4}$/;
function keyShaped(k) {
  const s = String(k || '').trim().toLowerCase();
  return s.length <= 100 && KEY_SHAPE.test(s) && !/\d{5,}/.test(s) ? s : '';
}

/** One {fact_key, fact_result, fact_nearest} per lookup, from a facts get/batch/resolve result. */
function factLookups(kind, r, max = 20) {
  if (!r || typeof r !== 'object') return [];
  if (kind === 'resolve') {
    const top = (r.best && r.best.key) || ((r.candidates || [])[0] || {}).key || '';
    return [{ fact_key: top || '(none)', fact_result: r.best ? 'resolve_best' : top ? 'resolve_ambiguous' : 'resolve_none', fact_nearest: '' }];
  }
  if (Array.isArray(r.results)) return r.results.slice(0, max).flatMap((x) => factLookups('get', x));
  if (r.covered === false) {
    const nearest = ((r.candidates || [])[0] || {}).key || '';
    return [{ fact_key: keyShaped(r.requestedKey) || (String(r.requestedKey || '').trim() ? '(free-text)' : '(empty)'), fact_result: 'miss', fact_nearest: nearest }];
  }
  if (!r.key) return [];
  const result = r.requestedKey ? 'resolved' : r.status === 'stale' ? 'stale' : 'hit';
  return [{ fact_key: r.key, fact_result: result, fact_nearest: '' }];
}

/** Record the fact lookups of this request: every one counts towards `batch`, the first 20 are kept. */
async function trackFacts(req, channel, kind, result) {
  if (!req || !req.tel) return;
  const lookups = factLookups(kind, result, Infinity);
  if (result && Array.isArray(result.results)) req.tel.batch = result.results.length;
  for (const l of lookups) req.tel.facts.push({ fact_channel: channel, ...l });
}

module.exports = { trackEvent, trackFacts, toGa4Legacy, factLookups, keyShaped, classifyClient, callerParams };
