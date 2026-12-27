/**
 * Machine telemetry: ONE structured event per request, written after the answer is known.
 * Schema, caller classes, privacy rules and the AWS setup are in docs/TELEMETRY.md.
 *
 * The router calls begin(req, res, route). Handlers add what only they know with note(req, {...})
 * (MCP method and tool, result class, dataset) and the old trackEvent/trackFacts calls (api/_track.js)
 * now write to the same record. When the response ends, the record becomes one event and goes to the
 * configured sinks in a batch, off the response path where the platform allows it.
 *
 * Sinks, chosen by environment:
 *   TELEMETRY_AWS_ACCESS_KEY_ID + TELEMETRY_AWS_SECRET_ACCESS_KEY  → CloudWatch Logs (PutLogEvents)
 *   TELEMETRY_SINK=stdout                                          → one JSON line per event (a Lambda host logs it for free)
 *   neither, and GA4_MEASUREMENT_ID + GA4_MP_API_SECRET are set    → the old GA4 Measurement Protocol events (legacy)
 * With none of these nothing is sent and nothing waits. A sink failure is swallowed: telemetry must never break the API.
 *
 * Privacy: never the IP address, a request body, a tool argument, a question or an unrecognised tool name.
 * A caller is identified only by `cid`, a keyed hash of its network prefix and User-Agent (TELEMETRY_SALT),
 * which says "probably the same caller", never who.
 */
const crypto = require('node:crypto');
const { logsCall } = require('./_aws_sigv4');

const OWNER_HEADER = 'x-databutler-owner';
const CLIENT_ID_HEADER = 'x-client-id';
const BATCH_MS = 1500;
const SEND_TIMEOUT_MS = 1500;

/**
 * Caller class from the User-Agent, first match wins. Order matters: named crawlers and AI fetchers come
 * before the vendor names they contain (ClaudeBot is a crawler, not a Claude client), named directory
 * collectors before the generic "probe"/"bot" words, generic HTTP libraries last.
 */
const RULES = [
  [/webmon|databutler-(?:internal|hub|provenance)/, 'owner'],
  [/chatgpt-user|claude-user|perplexity-user|duckassistbot|mistralai-user|meta-externalfetcher/, 'ai_user_fetch'],
  [/oai-searchbot|claude-searchbot|perplexitybot|exasearchbot|exabot|youbot|phindbot|andibot|linerbot|kagibot/, 'ai_search_crawler'],
  [/gptbot|claudebot|anthropic-ai|claude-web|ccbot|bytespider|meta-externalagent|cohere-training|diffbot|applebot-extended|ai2bot|omgili|timpibot|imagesiftbot|amazonbot|googleother|facebookbot/, 'ai_training_crawler'],
  [/googlebot|google-inspectiontool|bingbot|bingpreview|adidxbot|msnbot|yandex|baiduspider|duckduckbot|applebot|petalbot|seznambot|sogou|slurp|yeti\/|mojeek|qwantbot|bravebot/, 'search_crawler'],
  [/smithery|pulsemcp|glama|mcp-index|agentvalcon|brickbluebot|kitscout|rokmcp|faceabot|mcpyp|prongbot|agentconcierge|toolhub|agentnativebot|agent2tool|mcpcheckup|mcp\.so|mcphub/, 'mcp_directory'],
  [/verifymcp|auth[-_ ]?probe|scanner|radialscout|aisonar|mcp-check|mcp-tower|nuclei|nmap|zgrab|masscan|censys|shodan|expanse|internet-measurement|l9explore|nikto|sqlmap|probe/, 'security_scanner'],
  [/uptimerobot|pingdom|statuscake|site24x7|checkly|hetrixtools|updown\.io|freshping|betteruptime|better stack|cron-job\.org|healthcheck|uptime|monitor/, 'uptime_monitor'],
  [/collector|registry|directory|livecheck/, 'mcp_directory'],
  [/bot|crawl|spider|scrape|archive|turnitin|feed|rss|pubsub|headless|phantomjs|puppeteer|playwright|selenium/, 'other_crawler'],
  [/claude|anthropic|cursor|windsurf|cline|vscode|visual studio code|zed|goose|openai|chatgpt|gemini|copilot|librechat|lmstudio|mcp/, 'mcp_client'],
  [/python|httpx|aiohttp|requests|urllib|node|undici|axios|go-http-client|curl|wget|okhttp|java|ruby|guzzle|php|libwww|postman|insomnia|httpie|reqwest|deno|bun\//, 'http_library'],
  [/mozilla|opera/, 'browser'],
];

/** { caller, family } for a User-Agent. `family` is the matched word, so it stays low-cardinality. */
function classifyUa(ua) {
  const s = String(ua || '').toLowerCase();
  if (!s) return { caller: 'unknown', family: '(none)' };
  for (const [pattern, caller] of RULES) {
    const m = pattern.exec(s);
    if (!m) continue;
    const family = m[0].trim().replace(/\/$/, '');
    // A full browser User-Agent that also names an app (a desktop app's built-in browser) is a browser.
    return { caller: caller === 'mcp_client' && s.startsWith('mozilla/') ? 'browser' : caller, family };
  }
  return { caller: 'unknown', family: 'other' };
}

const header = (req, name) => String((req && req.headers && req.headers[name]) || '');

/** Class, family and owner flag for a request. The owner marker wins over everything else. */
function classifyCaller(req) {
  const c = classifyUa(header(req, 'user-agent'));
  return header(req, OWNER_HEADER) === '1' ? { caller: 'owner', family: c.family } : c;
}

/** /24 of an IPv4 address or /48 of an IPv6 one: enough to group a caller, too coarse to be an address. */
function networkPrefix(ip) {
  const s = String(ip || '').trim().replace(/^::ffff:/, '');
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(s)) return s.split('.').slice(0, 3).join('.');
  if (s.includes(':')) return s.split(':').slice(0, 3).join(':');
  return '';
}

function clientIp(req) {
  return header(req, 'x-real-ip') || header(req, 'x-forwarded-for').split(',')[0] || (req && req.socket && req.socket.remoteAddress) || '';
}

const keyed = (salt, s) => crypto.createHmac('sha256', salt).update(s).digest('hex').slice(0, 16);

/**
 * Pseudonymous ids. cid: keyed hash of network prefix + User-Agent. iid: keyed hash of the optional
 * X-Client-Id a client chooses to send (docs/TELEMETRY.md). Both are '' without TELEMETRY_SALT.
 */
function clientIds(req) {
  const salt = process.env.TELEMETRY_SALT;
  if (!salt) return { cid: '', iid: '' };
  const prefix = networkPrefix(clientIp(req));
  const sent = header(req, CLIENT_ID_HEADER);
  return {
    cid: prefix ? keyed(salt, `${prefix}|${header(req, 'user-agent')}`) : '',
    iid: /^[A-Za-z0-9._-]{8,64}$/.test(sent) ? keyed(salt, `i|${sent}`) : '',
  };
}

/** Historical and freshness demand from a query or argument object: only flags and a validated max_age. */
function demandFlags(o) {
  const q = o && typeof o === 'object' ? o : {};
  const has = (k) => q[k] !== undefined && q[k] !== null && q[k] !== '';
  const out = {};
  if (has('as_of') || has('period')) out.hist = true;
  if (has('since')) out.since = true;
  if (has('max_age')) out.max_age = /^\d{1,4}[smhdwy]$/.test(String(q.max_age)) ? String(q.max_age) : 'other';
  return out;
}

const clean = (s, n) => String(s || '').replace(/[^\w .\-/+()]/g, '').slice(0, n);

function surfaceOf(t) {
  if (t.surface) return t.surface;
  if (/^mcp(\/|$)/.test(t.route)) return 'mcp';
  const op = t.legacy[0] || '';
  if (/page_view$/.test(op)) return 'page';
  if (/feed_view$/.test(op)) return 'feed';
  return 'rest';
}

const GOOD_FACT = new Set(['hit', 'stale', 'resolved', 'resolve_best']);

function resultOf(t, status) {
  if (t.result) return t.result;
  if (status >= 500) return 'error';
  if (status === 404) return 'miss';
  if (status >= 400) return 'invalid';
  if (status === 301 || status === 302) return 'na';
  if (t.facts.length) return t.facts.some((f) => GOOD_FACT.has(f.fact_result)) ? 'ok' : 'miss';
  return 'ok';
}

/** The event for a finished request. Pure: everything it needs is on the record. */
function buildEvent(req, t, { status, bytes, cacheControl, now = Date.now() }) {
  const { caller, family } = classifyCaller(req);
  const { cid, iid } = clientIds(req);
  const facts = t.facts.slice(0, 20).map((f) => ({ k: f.fact_key, r: f.fact_result, ...(f.fact_nearest ? { near: f.fact_nearest } : {}) }));
  const datasets = new Set(t.dataset ? [t.dataset] : []);
  for (const f of t.facts) if (/^[a-z]{2}\//.test(f.fact_key)) datasets.add(f.fact_key.split('/').slice(0, 2).join('/'));
  const ev = {
    v: 1,
    ts: new Date(now).toISOString(),
    rid: clean(header(req, 'x-vercel-id'), 60) || crypto.randomBytes(6).toString('hex'),
    surface: surfaceOf(t),
    route: t.route,
    op: t.op || (t.legacy[0] || '').replace(/^agent_(?:api|mcp)_/, '') || undefined,
    http: String(req.method || '').slice(0, 7),
    status,
    result: resultOf(t, status),
    ms: Math.max(0, now - t.t0),
    bytes,
    cacheable: /s-maxage=[1-9]|max-age=[1-9]/.test(String(cacheControl || '')) && !/no-store/.test(String(cacheControl || '')),
    caller,
    family,
    ua: header(req, 'user-agent').slice(0, 120) || undefined,
    cid: cid || undefined,
    iid: iid || undefined,
    country: /^[A-Z]{2}$/.test(header(req, 'x-vercel-ip-country')) ? header(req, 'x-vercel-ip-country') : undefined,
    mcp_method: t.mcp_method,
    tool: t.tool,
    via: t.via,
    rpc_code: t.rpc_code,
    client_app: t.client_app,
    client_ver: t.client_ver,
    probe: t.probe || undefined,
    datasets: datasets.size ? [...datasets].slice(0, 5) : undefined,
    facts: facts.length ? facts : undefined,
    batch: t.batch,
    hist: t.hist,
    since: t.since,
    max_age: t.max_age,
    page: t.page,
    ref: t.ref,
    wd: t.wd,
  };
  for (const k of Object.keys(ev)) if (ev[k] === undefined) delete ev[k];
  // For the legacy GA4 sink only; not enumerable, so they are never written to a log.
  Object.defineProperty(ev, 'legacy', { value: t.legacy });
  Object.defineProperty(ev, 'legacyCaller', { value: t.legacyCaller });
  Object.defineProperty(ev, 'legacyFacts', { value: t.facts.slice(0, 20) });
  return ev;
}

/* ---------------- sinks ---------------- */

const cloudwatchOn = () => !!(process.env.TELEMETRY_AWS_ACCESS_KEY_ID && process.env.TELEMETRY_AWS_SECRET_ACCESS_KEY);
const stdoutOn = () => process.env.TELEMETRY_SINK === 'stdout';
const ga4LegacyOn = () => !cloudwatchOn() && !stdoutOn() && !!(process.env.GA4_MEASUREMENT_ID && process.env.GA4_MP_API_SECRET);

async function toCloudwatch(events) {
  await logsCall('PutLogEvents', {
    logGroupName: process.env.TELEMETRY_LOG_GROUP || '/databutler/telemetry',
    logStreamName: process.env.TELEMETRY_LOG_STREAM || 'app',
    logEvents: events.map((e) => ({ timestamp: Date.parse(e.ts), message: JSON.stringify(e) })).sort((a, b) => a.timestamp - b.timestamp),
  }, {
    region: process.env.TELEMETRY_AWS_REGION || 'us-east-1',
    accessKey: process.env.TELEMETRY_AWS_ACCESS_KEY_ID,
    secretKey: process.env.TELEMETRY_AWS_SECRET_ACCESS_KEY,
    signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
  });
}

async function toStdout(events) {
  for (const e of events) console.log(JSON.stringify(e));
}

/** Extra sinks for tests: functions (events) => void|Promise. */
const extraSinks = [];

function activeSinks() {
  const sinks = [...extraSinks];
  if (cloudwatchOn()) sinks.push(toCloudwatch);
  if (stdoutOn()) sinks.push(toStdout);
  if (ga4LegacyOn()) sinks.push(require('./_track').toGa4Legacy);
  return sinks;
}

const queue = [];
let pending = null;

async function flush() {
  const events = queue.splice(0);
  if (!events.length) return;
  await Promise.all(activeSinks().map((sink) => Promise.resolve().then(() => sink(events)).catch(() => { /* never break the API */ })));
}

/** Vercel's waitUntil, without the @vercel/functions package: keeps the instance alive for a promise. */
function waitUntil(promise) {
  try {
    const ctx = globalThis[Symbol.for('@vercel/request-context')];
    const fn = ctx && typeof ctx.get === 'function' && ctx.get() && ctx.get().waitUntil;
    if (typeof fn === 'function') { fn(promise); return true; }
  } catch { /* fall through */ }
  return false;
}

/**
 * Queue an event. Where the platform can finish work after the response (waitUntil), events from the
 * same warm instance are sent together after BATCH_MS and nothing is returned. Otherwise the event is
 * sent now and the returned promise is what the response waits for, capped at 500 ms.
 */
function emit(ev) {
  if (!activeSinks().length) return null;
  queue.push(ev);
  if (pending) return null; // a batch is already scheduled and held open
  const batch = new Promise((r) => setTimeout(r, BATCH_MS)).then(flush).finally(() => { pending = null; });
  if (waitUntil(batch)) { pending = batch; return null; }
  return Promise.race([flush(), new Promise((r) => setTimeout(r, 500))]);
}

/* ---------------- request lifecycle ---------------- */

/** Start a record for this request and finish it when the response ends. Safe to call once per request. */
function begin(req, res, route) {
  if (req.tel) return req.tel;
  const t = { t0: Date.now(), route: String(route || '').slice(0, 60), legacy: [], facts: [] };
  req.tel = t;
  let bytes = 0;
  let done = false;
  const size = (chunk) => { if (chunk && typeof chunk !== 'function') bytes += Buffer.byteLength(chunk); };
  let cacheControl = '';
  const writeHead = res.writeHead;
  const write = res.write;
  const end = res.end;
  // Headers passed straight to writeHead are not readable back from the response, so read them here.
  res.writeHead = function (status, ...rest) {
    const headers = rest.find((x) => x && typeof x === 'object' && !Array.isArray(x));
    if (headers) for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() === 'cache-control') cacheControl = String(v);
    return writeHead.call(this, status, ...rest);
  };
  res.write = function (chunk, ...rest) { size(chunk); return write.call(this, chunk, ...rest); };
  res.end = function (chunk, ...rest) {
    size(chunk);
    let wait = null;
    if (!done) {
      done = true;
      try {
        const fromSet = typeof res.getHeader === 'function' ? res.getHeader('cache-control') : '';
        wait = emit(buildEvent(req, t, { status: res.statusCode, bytes, cacheControl: cacheControl || fromSet }));
      } catch { /* never break the API */ }
    }
    if (wait) { wait.then(() => end.call(this, chunk, ...rest), () => end.call(this, chunk, ...rest)); return this; }
    return end.call(this, chunk, ...rest);
  };
  return t;
}

/** Add fields to this request's record. A no-op for a request the router did not start (unit tests). */
function note(req, fields) {
  if (req && req.tel) Object.assign(req.tel, fields);
}

module.exports = {
  begin, note, emit, flush, buildEvent, classifyUa, classifyCaller, clientIds, networkPrefix, demandFlags, clean,
  cloudwatchOn, stdoutOn, ga4LegacyOn, extraSinks, GOOD_FACT, OWNER_HEADER, CLIENT_ID_HEADER, RULES,
};
