// scripts/adoption-report.js: daily aggregates and the 7/28/90-day adoption report, on synthetic events.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { aggregateDay, buildReport, markdown, isoWeek, main } = require('../scripts/adoption-report');

const DAY = 86400000;
const TODAY = '2026-12-28'; // a Monday; the report covers up to Sunday 2026-12-27
const day = (back) => new Date(Date.parse(`${TODAY}T00:00:00Z`) - back * DAY).toISOString().slice(0, 10);
const ev = (date, minute, fields) => ({ v: 1, ts: `${date}T10:${String(minute).padStart(2, '0')}:00.000Z`, surface: 'mcp', route: 'mcp', mcp_method: 'tools/call', http: 'POST', status: 200, ms: 5, bytes: 900, ...fields });

/** 35 days: a real integration, a failing sampler, a one-off developer, crawlers, the owner, an assistant, page beacons. */
function scenario() {
  const byDay = {};
  for (let back = 35; back >= 1; back--) {
    const d = day(back);
    const e = (byDay[d] = []);
    // A payroll script: every weekday-ish, uk_rates_lookup and one fact, always succeeding. Starts 30 days back.
    if (back <= 30 && back % 7 !== 0) {
      e.push(ev(d, 1, { caller: 'http_library', family: 'python', ua: 'python-httpx/0.28.1', cid: 'aaaa', country: 'GB', tool: 'uk_rates_lookup', result: 'ok', datasets: ['uk-rates'], since: back === 3 ? true : undefined }));
      e.push(ev(d, 2, { caller: 'http_library', family: 'python', ua: 'python-httpx/0.28.1', cid: 'aaaa', tool: 'get_fact', result: 'ok', datasets: ['facts', 'uk/income-tax'], facts: [{ k: 'uk/income-tax/personal-allowance', r: 'hit' }] }));
    }
    // A sampler: one free-text get_fact every day, always a miss, plus one rates lookup that works.
    e.push(ev(d, 17, { caller: 'http_library', family: 'python', ua: 'python-httpx/0.27.2', cid: 'bbbb', tool: 'get_fact', result: 'miss', facts: [{ k: '(free-text)', r: 'miss' }] }));
    e.push(ev(d, 18, { caller: 'http_library', family: 'python', ua: 'python-httpx/0.27.2', cid: 'bbbb', tool: 'get_fact', result: 'miss', facts: [{ k: 'uk/corporation-tax/main-rate', r: 'miss' }] }));
    if (back % 3 === 0) e.push(ev(d, 19, { caller: 'http_library', family: 'python', ua: 'python-httpx/0.27.2', cid: 'bbbb', tool: 'uk_rates_lookup', result: 'ok', datasets: ['uk-rates'] }));
    // Noise that must not count as outside use.
    e.push(ev(d, 20, { surface: 'page', route: 'f', mcp_method: undefined, caller: 'ai_training_crawler', family: 'gptbot', result: 'ok', facts: [{ k: 'uk/bank-rate', r: 'hit' }] }));
    e.push(ev(d, 21, { caller: 'mcp_directory', family: 'agentvalcon', tool: '(unknown)', result: 'invalid', probe: true }));
    e.push(ev(d, 22, { caller: 'owner', family: 'curl', tool: 'call', result: 'ok' }));
    e.push(ev(d, 23, { caller: 'mcp_directory', family: 'kitscout', mcp_method: 'initialize', result: 'na', client_app: 'KitScout' }));
    if (back === 10) {
      e.push(ev(d, 30, { caller: 'mcp_client', family: 'cursor', cid: 'cccc', mcp_method: 'initialize', result: 'na', client_app: 'Cursor' }));
      e.push(ev(d, 31, { caller: 'mcp_client', family: 'cursor', cid: 'cccc', tool: 'get_fact', result: 'ok', datasets: ['uk/vat'], facts: [{ k: 'uk/vat/standard-rate', r: 'hit' }] }));
      e.push(ev(d, 32, { caller: 'mcp_client', family: 'cursor', cid: 'cccc', tool: 'get_fact', result: 'miss', facts: [{ k: 'uk/corporation-tax/main-rate', r: 'miss' }] }));
    }
    if (back <= 8) e.push(ev(d, 40, { surface: 'page', route: 'f', mcp_method: undefined, caller: 'ai_user_fetch', family: 'chatgpt-user', result: 'ok', facts: [{ k: 'us/social-security/cola', r: 'hit' }] }));
    e.push(ev(d, 50, { surface: 'beacon', route: 'beacon', mcp_method: undefined, op: 'view', page: '/facts/uk/bank-rate', ref: 'www.google.com', caller: 'browser', family: 'mozilla', result: 'ok', status: 204 }));
    if (back % 2) e.push(ev(d, 51, { surface: 'beacon', route: 'beacon', mcp_method: undefined, op: 'engaged', page: '/facts/uk/bank-rate', caller: 'browser', family: 'mozilla', result: 'ok', status: 204 }));
  }
  return byDay;
}

const aggregates = () => Object.entries(scenario()).map(([d, events]) => aggregateDay(d, events));

test('a day is reduced to counts: crawlers, directories and the owner never become clients', () => {
  const a = aggregateDay(day(10), scenario()[day(10)]);
  assert.deepEqual(Object.keys(a.clients).sort(), ['c:aaaa', 'c:bbbb', 'c:cccc']);
  assert.deepEqual([a.mcp.initialize, a.mcp.probes, a.by_caller.owner], [2, 1, 1]);
  assert.deepEqual(a.apps, { KitScout: 1, Cursor: 1 });
  assert.deepEqual([a.nonbot.mcp_ok, a.nonbot.free_text_miss], [3, 1]);
  assert.equal(a.misses['uk/corporation-tax/main-rate'], 2);
  assert.equal(a.facts_ok['uk/bank-rate'], undefined, 'a crawler reading a fact page is not consumption');
  assert.deepEqual([a.beacon.view, a.beacon.refs['www.google.com']], [1, 1]);
  assert.ok(!JSON.stringify(a).includes('python-httpx/0.28.1') || a.clients['c:aaaa'].ua, 'the User-Agent is kept only on client rows');
});

test('the report finds the one real integration and sets the failing sampler apart', () => {
  const r = buildReport(aggregates(), { today: TODAY, monthlyCost: 3 });
  assert.equal(r.as_of, '2026-12-27');
  const d28 = r.windows.d28;
  assert.equal(d28.coverage.value, '28 of 28 days have telemetry');
  assert.equal(d28.external_clients.value, 3, 'payroll script, sampler (its rates lookups work) and the Cursor user');
  assert.deepEqual(d28.clients_successful_in_weeks.value, { '2+': 2, '3+': 2, '4+': 2 });
  assert.equal(d28.external_clients.basis, 'inferred');
  assert.equal(d28.successful_nonbot_mcp_executions.basis, 'measured');
  assert.equal(d28.edge_cache_hits.basis, 'unknown');
  const candidates = r.adoption.integration_candidates.value;
  assert.deepEqual(candidates.map((c) => c.id), ['c:aaaa']);
  assert.equal(candidates[0].success_rate, 1);
  assert.deepEqual(r.adoption.recurring_but_failing.value.map((c) => c.id), ['c:bbbb']);
  assert.match(r.adoption.paid_product_evidence.value.verdict, /^One outside integration/);
  assert.equal(r.adoption.paid_product_evidence.value.candidates_wanting_history_or_changes, 1);
  assert.deepEqual(r.adoption.dataset_opportunities.value, { 'uk/corporation-tax/main-rate': 2 });
  assert.equal(d28.mcp.value.probes, 28);
  assert.equal(d28.ai_user_fetches.value['chatgpt-user'], 8);
  assert.ok(d28.repeated_fact_retrievals.value > 10);
  assert.ok(d28.cost_per_1000_successful.value.all_callers > 0);
  assert.ok(d28.concentration.value.top_client_share > 0.5);
  const first = r.retention.weekly.value.find((c) => c.new_clients > 0);
  assert.ok(first.returned_week_plus_1 >= 1);
  assert.equal(r.retention.weekly.value.at(-1).returned_week_plus_1, null, 'a week that has not happened yet is null, not zero');
});

test('an integration that stops is reported as disappeared; a new one as new', () => {
  const all = aggregates();
  for (const a of all) if (a.date > day(15)) delete a.clients['c:aaaa'];
  const r = buildReport(all, { today: TODAY });
  assert.deepEqual(r.adoption.disappeared.value.map((c) => c.id), []);
  // 28 days later the previous window holds its good weeks and the last 14 days hold nothing.
  const later = buildReport(all, { today: day(-14) });
  assert.deepEqual(later.adoption.disappeared.value.map((c) => c.id), ['c:aaaa']);
  assert.deepEqual(buildReport(aggregates(), { today: TODAY }).adoption.new_candidates.value.map((c) => c.id), ['c:aaaa']);
});

test('the markdown leads with the headline and marks what is unknown', () => {
  const md = markdown(buildReport(aggregates(), { today: TODAY }));
  assert.match(md, /^# Data Butler adoption, week to 2026-12-27\n\n\*\*2 outside clients got data successfully in two or more weeks/);
  assert.match(md, /\| Edge cache hits, firewall blocks, people \| unknown/);
  assert.match(md, /Possible production integrations: 1/);
  assert.ok(md.length < 6000, 'concise');
});

test('ISO weeks and the public-repository guard', async () => {
  assert.deepEqual([isoWeek('2026-12-27'), isoWeek('2026-12-28'), isoWeek('2027-01-03'), isoWeek('2027-01-04')], ['2026-W52', '2026-W53', '2026-W53', '2027-W01']);
  await assert.rejects(main(['--store', path.join(__dirname, '..', 'reports')], { log() {} }), /outside this public repository/);
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'adoption-'));
  const file = path.join(store, 'events.ndjson');
  fs.writeFileSync(file, Object.values(scenario()).flat().map((e) => JSON.stringify(e)).join('\n'));
  assert.equal(await main(['--store', store, '--events', file, '--today', TODAY], { log() {} }), 0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(store, 'latest.json'), 'utf8')).adoption.integration_candidates.value.length, 1);
  assert.ok(fs.existsSync(path.join(store, 'weekly', '2026-12-27.md')));
  fs.rmSync(store, { recursive: true });
});
