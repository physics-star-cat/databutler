// Machine telemetry (api/_telemetry.js): one structured event per request, honest result classes,
// caller classes, pseudonymous ids, and nothing private in the record. docs/TELEMETRY.md.
const test = require('node:test');
const assert = require('node:assert/strict');
const T = require('../api/_telemetry');
const { signingKey, signedHeaders } = require('../api/_aws_sigv4');
const { classifyClient } = require('../api/_track');
const router = require('../api/router');
const { invoke } = require('./helpers');

const events = [];
const capture = (batch) => { events.push(...batch); };
T.extraSinks.push(capture);
process.env.TELEMETRY_SALT = 'test-salt';

/** One request through the router; returns the response and the single event it produced. */
async function hit(url, { method = 'GET', body, headers = {} } = {}) {
  events.length = 0;
  const u = new URL(url, 'https://databutler.dev');
  const route = u.pathname.replace(/^\/api\/?/, '');
  u.searchParams.set('route', route);
  const res = await invoke(router, body, { method, url: `/api/router${u.search}`, headers: { 'user-agent': 'python-httpx/0.28.1', 'x-real-ip': '203.0.113.77', ...headers } });
  assert.equal(events.length, 1, `exactly one event for ${url}`);
  return { res, ev: events[0] };
}
const mcp = (params, method = 'tools/call', opts = {}) => hit('/api/mcp', { method: 'POST', body: { jsonrpc: '2.0', id: 1, method, params }, ...opts });

test('callers are classed by what they are, crawlers before the vendor names they contain', () => {
  const cases = {
    'Mozilla/5.0 (compatible; ClaudeBot/1.0; +claudebot@anthropic.com)': 'ai_training_crawler',
    'Mozilla/5.0 AppleWebKit/537.36 (compatible; GPTBot/1.2; +https://openai.com/gptbot)': 'ai_training_crawler',
    'Mozilla/5.0 (compatible; OAI-SearchBot/1.0; +https://openai.com/searchbot)': 'ai_search_crawler',
    'Mozilla/5.0 (compatible; PerplexityBot/1.0)': 'ai_search_crawler',
    'Mozilla/5.0 AppleWebKit/537.36 (compatible; ChatGPT-User/1.0; +https://openai.com/bot)': 'ai_user_fetch',
    'Mozilla/5.0 (compatible; Claude-User/1.0; +Claude-User@anthropic.com)': 'ai_user_fetch',
    'Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)': 'search_crawler',
    'Mozilla/5.0 (compatible; Googlebot/2.1)': 'search_crawler',
    'AgentValCon-collector/1.0': 'mcp_directory',
    'FaceabotProbe/0.3': 'mcp_directory',
    'BrickBlueBot/1.0': 'mcp_directory',
    'verifymcp/1.0 (auth probe)': 'security_scanner',
    'PhpRegexScanner/1.0': 'security_scanner',
    'Mozilla/5.0+(compatible; UptimeRobot/2.0)': 'uptime_monitor',
    'Mozilla/5.0 (compatible; SemrushBot/7~bl)': 'other_crawler',
    'claude-code/2.0': 'mcp_client',
    'Cursor/1.2.3': 'mcp_client',
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Claude/2.1 Chrome/140.0 Electron/38 Safari/537.36': 'browser',
    'python-httpx/0.28.1': 'http_library',
    'curl/8.7.1': 'http_library',
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15': 'browser',
    'Mozilla/5.0 (webmon search-gaps)': 'owner',
    'something-new/1.0': 'unknown',
    '': 'unknown',
  };
  for (const [ua, want] of Object.entries(cases)) assert.equal(T.classifyUa(ua).caller, want, ua);
  assert.equal(T.classifyCaller({ headers: { 'user-agent': 'curl/8.7.1', 'x-databutler-owner': '1' } }).caller, 'owner');
  // The GA4 label kept for the transition had the same fault: ClaudeBot and GPTBot counted as claude and openai.
  assert.equal(classifyClient('Mozilla/5.0 (compatible; ClaudeBot/1.0)'), 'bot');
  assert.equal(classifyClient('GPTBot/1.2'), 'bot');
  assert.equal(classifyClient('claude-code/2.0'), 'claude');
});

test('a successful get_fact is one event: tool, result ok, the canonical key, its dataset', async () => {
  const { res, ev } = await mcp({ name: 'get_fact', arguments: { key: 'uk/income-tax/personal-allowance', max_age: '30d' } });
  assert.equal(res.status, 200);
  assert.deepEqual([ev.surface, ev.route, ev.mcp_method, ev.tool, ev.result, ev.status], ['mcp', 'mcp', 'tools/call', 'get_fact', 'ok', 200]);
  assert.equal(ev.facts.length, 1);
  assert.equal(ev.facts[0].k, 'uk/income-tax/personal-allowance');
  assert.ok(['hit', 'stale'].includes(ev.facts[0].r)); // stale is still a successful retrieval
  assert.ok(ev.datasets.includes('uk/income-tax'));
  assert.equal(ev.max_age, '30d');
  assert.ok(ev.bytes > 100 && ev.ms >= 0 && /^\d{4}-\d\d-\d\dT/.test(ev.ts) && ev.rid);
  assert.deepEqual([ev.caller, ev.family], ['http_library', 'python']);
});

test('HTTP 200 is not success: a free-text get_fact is a miss and the text is never recorded', async () => {
  const question = 'what is the personal allowance for a 67 year old pensioner in Leeds';
  const { res, ev } = await mcp({ name: 'get_fact', arguments: { key: question } });
  assert.equal(res.status, 200);
  assert.equal(ev.result, 'miss');
  assert.equal(ev.facts[0].k, '(free-text)');
  assert.ok(!JSON.stringify(ev).includes('pensioner'));
});

test('a tool we do not serve is counted as an invalid probe and its name is not written down', async () => {
  const { res, ev } = await mcp({ name: '__verifymcp_auth_probe_7f3a', arguments: { token: 'sk-secret-123' } });
  assert.equal(res.body.result.isError, true);
  assert.deepEqual([ev.tool, ev.result, ev.probe, ev.status], ['(unknown)', 'invalid', true, 200]);
  assert.ok(!/verifymcp_auth|sk-secret/.test(JSON.stringify(ev)));
});

test('initialize, tools/list and notifications are protocol traffic, not executions; initialize names the client', async () => {
  const init = await mcp({ protocolVersion: '2025-06-18', clientInfo: { name: 'Cursor <script>', version: '1.4.2' } }, 'initialize');
  assert.deepEqual([init.ev.mcp_method, init.ev.result, init.ev.client_app, init.ev.client_ver], ['initialize', 'na', 'Cursor script', '1.4.2']);
  assert.equal(init.ev.tool, undefined);
  const list = await mcp(undefined, 'tools/list');
  assert.deepEqual([list.ev.mcp_method, list.ev.result], ['tools/list', 'na']);
  const note = await hit('/api/mcp', { method: 'POST', body: { jsonrpc: '2.0', method: 'notifications/initialized' } });
  assert.deepEqual([note.ev.mcp_method, note.ev.result, note.ev.status], ['notification', 'na', 202]);
  const odd = await mcp(undefined, 'resources/subscribe-to-everything');
  assert.deepEqual([odd.ev.mcp_method, odd.ev.result, odd.ev.rpc_code], ['(other)', 'invalid', -32601]);
});

test("the front door's call is one event naming the inner tool, not two", async () => {
  const { ev } = await mcp({ name: 'call', arguments: { tool: 'uk_rates_lookup', arguments: { category: 'vat' } } });
  assert.deepEqual([ev.tool, ev.via, ev.result], ['uk_rates_lookup', 'call', 'ok']);
  const miss = await mcp({ name: 'uk_rates_lookup', arguments: { category: 'zzzz-not-a-category' } });
  assert.deepEqual([miss.ev.tool, miss.ev.result], ['uk_rates_lookup', 'miss']);
});

test('REST: ok, miss, invalid and an undeclared path each get their own class', async () => {
  const ok = await hit('/api/uk/rates?category=vat');
  assert.deepEqual([ok.ev.surface, ok.ev.route, ok.ev.op, ok.ev.result, ok.ev.cacheable], ['rest', 'uk/rates', 'uk_rates', 'ok', true]);
  const miss = await hit('/api/uk/rates?category=zzzz-not-a-category');
  assert.deepEqual([miss.ev.result, miss.ev.cacheable], ['miss', false]);
  const invalid = await hit('/api/tax/take-home?country=uk');
  assert.deepEqual([invalid.ev.status, invalid.ev.result], [400, 'invalid']);
  const unknown = await hit('/api/wp-admin/setup-config.php');
  assert.deepEqual([unknown.ev.route, unknown.ev.status, unknown.ev.result], ['(unknown)', 404, 'miss']);
  assert.ok(!JSON.stringify(unknown.ev).includes('wp-admin'));
});

test('facts over REST: batch size is the full count, kept lookups stop at 20, history and freshness are flags', async () => {
  const keys = Array.from({ length: 30 }, (_, i) => (i ? `zz/none/k${i}` : 'uk/income-tax/personal-allowance'));
  const batch = await hit('/api/f', { method: 'POST', body: { keys, as_of: '2025-06-01' } });
  assert.deepEqual([batch.ev.batch, batch.ev.facts.length, batch.ev.result, batch.ev.hist], [30, 20, 'ok', true]);
  const one = await hit('/api/f?key=uk/income-tax/personal-allowance&max_age=banana');
  assert.deepEqual([one.ev.op, one.ev.result, one.ev.max_age], ['f_get', 'invalid', 'other']); // a bad max_age is refused, and never recorded as typed
  const none = await hit('/api/f?key=zz/none/such-fact');
  assert.deepEqual([none.ev.status, none.ev.result, none.ev.facts[0].r], [404, 'miss', 'miss']);
});

test('a caller is a keyed hash of network prefix and User-Agent: stable, not an address, absent without a salt', async () => {
  const a = await hit('/api/uk/rates?category=vat', { headers: { 'x-real-ip': '203.0.113.77' } });
  const b = await hit('/api/uk/rates?category=vat', { headers: { 'x-real-ip': '203.0.113.200' } });
  const c = await hit('/api/uk/rates?category=vat', { headers: { 'x-real-ip': '198.51.100.9' } });
  const d = await hit('/api/uk/rates?category=vat', { headers: { 'x-real-ip': '203.0.113.77', 'user-agent': 'curl/8.7.1' } });
  assert.match(a.ev.cid, /^[0-9a-f]{16}$/);
  assert.equal(a.ev.cid, b.ev.cid, 'same /24, same User-Agent');
  assert.notEqual(a.ev.cid, c.ev.cid);
  assert.notEqual(a.ev.cid, d.ev.cid);
  for (const e of [a, b, c, d]) assert.ok(!/203\.0\.113|198\.51\.100/.test(JSON.stringify(e.ev)), 'no address in the event');
  const named = await hit('/api/uk/rates?category=vat', { headers: { 'x-client-id': 'my-install-0001' } });
  assert.match(named.ev.iid, /^[0-9a-f]{16}$/);
  assert.ok(!JSON.stringify(named.ev).includes('my-install-0001'));
  assert.equal((await hit('/api/uk/rates?category=vat', { headers: { 'x-client-id': 'bad id!' } })).ev.iid, undefined);
  assert.equal(T.networkPrefix('2001:db8:abcd:12::1'), '2001:db8:abcd');
  delete process.env.TELEMETRY_SALT;
  const bare = await hit('/api/uk/rates?category=vat');
  assert.equal(bare.ev.cid, undefined);
  process.env.TELEMETRY_SALT = 'test-salt';
});

test('an event holds only the documented fields', async () => {
  const allowed = new Set(['v', 'ts', 'rid', 'surface', 'route', 'op', 'http', 'status', 'result', 'ms', 'bytes', 'cacheable', 'caller', 'family', 'ua',
    'cid', 'iid', 'country', 'mcp_method', 'tool', 'via', 'rpc_code', 'client_app', 'client_ver', 'probe', 'datasets', 'facts', 'batch', 'hist', 'since',
    'max_age', 'page', 'ref', 'wd']);
  const seen = [
    await mcp({ name: 'resolve_fact', arguments: { question: 'my salary is 48211 and my name is Alex' } }),
    await hit('/api/changes?since=2026-06-01', { headers: { 'x-vercel-ip-country': 'GB', authorization: 'Bearer abc', cookie: 'sid=1' } }),
    await hit('/api/beacon', { method: 'POST', body: { e: 'view', p: '/facts/uk/bank-rate', r: 'www.google.com', wd: true } }),
  ];
  for (const { ev } of seen) {
    for (const k of Object.keys(ev)) assert.ok(allowed.has(k), `unexpected field ${k}`);
    assert.ok(!/48211|Alex|Bearer|sid=1/.test(JSON.stringify(ev)));
  }
  assert.deepEqual([seen[1].ev.since, seen[1].ev.country, seen[1].ev.datasets], [true, 'GB', ['changes']]);
  assert.deepEqual([seen[2].ev.surface, seen[2].ev.op, seen[2].ev.page, seen[2].ev.ref, seen[2].ev.wd, seen[2].res.status], ['beacon', 'view', '/facts/uk/bank-rate', 'www.google.com', true, 204]);
});

test('the beacon drops anything that is not one of our own paths', async () => {
  for (const body of [{ e: 'view', p: '/facts?email=a@b.c' }, { e: 'purchase', p: '/' }, { e: 'view', p: 'https://evil.example/' }, 'not json']) {
    const { res, ev } = await hit('/api/beacon', { method: 'POST', body });
    assert.deepEqual([res.status, ev.result, ev.page], [400, 'invalid', undefined]);
  }
});

test('a failing sink never changes the answer', async () => {
  const boom = () => { throw new Error('sink down'); };
  T.extraSinks.push(boom);
  const { res } = await hit('/api/uk/rates?category=vat');
  T.extraSinks.splice(T.extraSinks.indexOf(boom), 1);
  assert.equal(res.status, 200);
  assert.ok(res.body.figures.length > 0);
});

test('CloudWatch sink: one signed PutLogEvents for the batch, and the legacy GA4 events stop', async (t) => {
  Object.assign(process.env, { TELEMETRY_AWS_ACCESS_KEY_ID: 'AKIDEXAMPLE', TELEMETRY_AWS_SECRET_ACCESS_KEY: 'secret', GA4_MEASUREMENT_ID: 'G-TEST', GA4_MP_API_SECRET: 'x' });
  t.after(() => { for (const k of ['TELEMETRY_AWS_ACCESS_KEY_ID', 'TELEMETRY_AWS_SECRET_ACCESS_KEY', 'GA4_MEASUREMENT_ID', 'GA4_MP_API_SECRET']) delete process.env[k]; });
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => { calls.push({ url, init }); return { ok: true, text: async () => '{}' }; });
  await hit('/api/uk/rates?category=vat');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://logs.us-east-1.amazonaws.com/');
  assert.equal(calls[0].init.headers['x-amz-target'], 'Logs_20140328.PutLogEvents');
  assert.match(calls[0].init.headers.authorization, /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/us-east-1\/logs\/aws4_request, SignedHeaders=content-type;host;x-amz-date;x-amz-target, Signature=[0-9a-f]{64}$/);
  const sent = JSON.parse(calls[0].init.body);
  assert.deepEqual([sent.logGroupName, sent.logStreamName, sent.logEvents.length], ['/databutler/telemetry', 'app', 1]);
  assert.equal(JSON.parse(sent.logEvents[0].message).route, 'uk/rates');
  assert.ok(!('legacy' in JSON.parse(sent.logEvents[0].message)));
});

test('legacy GA4 (no AWS sink yet): one request per response, and the client id is no longer random', async (t) => {
  Object.assign(process.env, { GA4_MEASUREMENT_ID: 'G-TEST', GA4_MP_API_SECRET: 'x' });
  t.after(() => { delete process.env.GA4_MEASUREMENT_ID; delete process.env.GA4_MP_API_SECRET; });
  const bodies = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => { bodies.push(JSON.parse(init.body)); return { ok: true }; });
  await mcp({ name: 'get_fact', arguments: { key: 'uk/income-tax/personal-allowance' } });
  await mcp({ name: 'get_fact', arguments: { key: 'uk/income-tax/personal-allowance' } });
  assert.equal(bodies.length, 2);
  assert.deepEqual(bodies[0].events.map((e) => e.name), ['agent_mcp_get_fact', 'fact_lookup']);
  assert.equal(bodies[0].events[1].params.fact_key, 'uk/income-tax/personal-allowance');
  assert.equal(bodies[0].client_id, bodies[1].client_id);
  assert.match(bodies[0].client_id, /^agent\.[0-9a-f]{16}$/);
  process.env.TELEMETRY_SINK = 'stdout';
  t.mock.method(console, 'log', () => {});
  await hit('/api/uk/rates?category=vat');
  delete process.env.TELEMETRY_SINK;
  assert.equal(bodies.length, 2, 'no GA4 request once a telemetry sink is configured');
});

test('Signature V4: the signing key matches the example in the AWS documentation', () => {
  const key = signingKey('wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY', '20120215', 'us-east-1', 'iam');
  assert.equal(key.toString('hex'), 'f4780e2d9f65fa895f9c67b32ce1baf0b0d8a43505a000a1a9e090d414db404d');
  const h = signedHeaders({ host: 'logs.us-east-1.amazonaws.com', region: 'us-east-1', service: 'logs', body: '{}', accessKey: 'A', secretKey: 'B', now: new Date('2026-12-27T10:00:00Z') });
  assert.equal(h['x-amz-date'], '20261227T100000Z');
  assert.equal(h.host, undefined);
});
