#!/usr/bin/env node
/**
 * Adoption report: who, outside the owner and the crawlers, keeps coming back and getting data?
 *
 *   node scripts/adoption-report.js --pull                 # fetch new days from CloudWatch Logs, then report
 *   node scripts/adoption-report.js --events day.ndjson    # aggregate a local file of events instead
 *   node scripts/adoption-report.js                        # report from the daily aggregates already stored
 *     --store <dir>        where aggregates and reports live (default ../webmon/reports/databutler, a private repo:
 *                          aggregates hold pseudonymous caller ids and must never be committed to this public one)
 *     --monthly-cost <usd> infrastructure cost to spread over successful requests (default 0)
 *     --today YYYY-MM-DD   report as of this day (default: today, UTC); windows end the day before
 *
 * Reads the events api/_telemetry.js writes (docs/TELEMETRY.md). Each UTC day is reduced once to
 * daily/<date>.json, which is what survives after CloudWatch drops the detail at 90 days. The report covers
 * the last 7, 28 and 90 days and writes latest.md, latest.json and weekly/<date>.{md,json}.
 *
 * Every figure says what it is: measured (counted from events), inferred (rests on the caller id, which is a
 * hash of network prefix and User-Agent and so can merge or split real callers) or unknown.
 * --pull needs AWS credentials in the environment with logs:FilterLogEvents on the log group.
 */
const fs = require('node:fs');
const path = require('node:path');
const { logsCall } = require('../api/_aws_sigv4');

const DAY = 86400000;
const iso = (t) => new Date(t).toISOString().slice(0, 10);
const NON_BOT = new Set(['http_library', 'mcp_client', 'unknown', 'browser', 'ai_user_fetch']);
// Callers that could be someone's program or app. AI assistants fetching for a user arrive from shared
// vendor addresses, so they are counted by family, never as clients.
const CLIENT_CLASSES = new Set(['http_library', 'mcp_client', 'unknown', 'browser']);
const API_SURFACES = new Set(['rest', 'mcp']);
const RATE_LIMIT_10MIN = 80; // the firewall rule: 80 requests per 600 s per address

const bump = (o, k, n = 1) => { o[k] = (o[k] || 0) + n; };
const top = (o, n = 10) => Object.entries(o || {}).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, n);

/** ISO week label (2026-W52) of a YYYY-MM-DD date. */
function isoWeek(date) {
  const d = new Date(`${date}T00:00:00Z`);
  const day = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - day + 3);
  const first = new Date(Date.UTC(d.getUTCFullYear(), 0, 4));
  const week = 1 + Math.round(((d - first) / DAY - 3 + ((first.getUTCDay() + 6) % 7)) / 7);
  return `${d.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

/* ---------------- one day of events → one aggregate ---------------- */

function aggregateDay(date, events) {
  const a = {
    date, events: 0, by_caller: {}, by_surface: {}, by_result: {}, status: {}, bytes: 0, ms: 0, ok_all: 0,
    mcp: { initialize: 0, tools_list: 0, call_attempts: 0, call_ok: 0, call_miss: 0, call_invalid: 0, call_error: 0, probes: 0 },
    nonbot: { api_ok: 0, mcp_ok: 0, fact_ok: 0, fact_miss: 0, free_text_miss: 0, hist: 0, changes: 0, max_age: 0 },
    beacon: { view: 0, engaged: 0, webdriver: 0, consent_yes: 0, consent_no: 0, refs: {}, pages: {} },
    ai_user_fetch: {}, crawlers: {}, families: {}, apps: {}, datasets_ok: {}, facts_ok: {}, misses: {}, clients: {},
  };
  const buckets = {};
  for (const e of events) {
    if (!e || e.v !== 1 || iso(e.ts) !== date) continue;
    a.events++;
    bump(a.by_caller, e.caller);
    bump(a.by_surface, e.surface);
    bump(a.by_result, e.result);
    bump(a.status, `${String(e.status)[0]}xx`);
    a.bytes += e.bytes || 0;
    a.ms += e.ms || 0;
    if (e.result === 'ok') a.ok_all++;
    const call = e.surface === 'mcp' && e.mcp_method === 'tools/call';
    if (e.surface === 'mcp') {
      if (e.mcp_method === 'initialize') { a.mcp.initialize++; if (e.client_app) bump(a.apps, e.client_app); }
      if (e.mcp_method === 'tools/list') a.mcp.tools_list++;
      if (call) { a.mcp.call_attempts++; a.mcp[`call_${e.result}`] = (a.mcp[`call_${e.result}`] || 0) + 1; if (e.probe) a.mcp.probes++; }
    }
    if (e.surface === 'beacon') {
      if (e.op in a.beacon) a.beacon[e.op]++;
      if (e.op === 'view') { if (e.wd) a.beacon.webdriver++; if (e.ref) bump(a.beacon.refs, e.ref); if (e.page) bump(a.beacon.pages, e.page.split('/').slice(0, 3).join('/')); }
      continue;
    }
    if (e.caller === 'ai_user_fetch') { const f = (a.ai_user_fetch[e.family] ||= { n: 0, ok: 0 }); f.n++; if (e.result === 'ok') f.ok++; }
    if (!NON_BOT.has(e.caller)) { if (e.caller !== 'owner') bump(a.crawlers, `${e.caller}:${e.family}`); continue; }

    // From here on: callers that are not the owner and not a declared crawler, monitor, scanner or directory.
    const api = API_SURFACES.has(e.surface);
    const ok = e.result === 'ok' && (e.surface === 'rest' || call);
    if (ok) {
      if (e.surface === 'rest') a.nonbot.api_ok++; else a.nonbot.mcp_ok++;
      for (const d of e.datasets || []) bump(a.datasets_ok, d);
    }
    for (const f of e.facts || []) {
      if (f.r === 'miss') { a.nonbot.fact_miss++; if (f.k === '(free-text)' || f.k === '(empty)') a.nonbot.free_text_miss++; else bump(a.misses, f.k); }
      else if (f.r !== 'resolve_none' && f.r !== 'resolve_ambiguous') { a.nonbot.fact_ok++; bump(a.facts_ok, f.k); }
    }
    if (e.hist) a.nonbot.hist++;
    if (e.max_age) a.nonbot.max_age++;
    if (e.since || (e.datasets || []).includes('changes') || e.surface === 'feed') a.nonbot.changes++;
    if (!api || !CLIENT_CLASSES.has(e.caller)) continue;

    const id = e.iid ? `i:${e.iid}` : e.cid ? `c:${e.cid}` : `u:${e.family}`;
    const c = (a.clients[id] ||= { caller: e.caller, family: e.family, ua: e.ua, n: 0, ok: 0, api_ok: 0, mcp_ok: 0, calls: 0, miss: 0, invalid: 0, error: 0, probe: 0, hist: 0, changes: 0, tools: {}, datasets: {}, miss_keys: {}, facts: {} });
    c.n++;
    if (e.client_app) c.app = e.client_app;
    if (e.country) c.country = e.country;
    if (call) c.calls++;
    if (ok) { c.ok++; if (e.surface === 'rest') c.api_ok++; else c.mcp_ok++; for (const d of e.datasets || []) bump(c.datasets, d); }
    else if (e.result in c) c[e.result]++;
    if (e.probe) c.probe++;
    if (e.hist) c.hist++;
    if (e.since || (e.datasets || []).includes('changes')) c.changes++;
    if (e.tool) bump(c.tools, e.tool);
    for (const f of e.facts || []) if (f.r === 'miss' && Object.keys(c.miss_keys).length < 10) bump(c.miss_keys, f.k);
    for (const f of e.facts || []) if (['hit', 'stale', 'resolved', 'resolve_best'].includes(f.r) && (f.k in c.facts || Object.keys(c.facts).length < 30)) bump(c.facts, f.k);
    const f = (a.families[e.family] ||= { n: 0, ok: 0 });
    f.n++; if (ok) f.ok++;
    const b = `${id}|${Math.floor(Date.parse(e.ts) / 600000)}`;
    buckets[b] = (buckets[b] || 0) + 1;
  }
  for (const [b, n] of Object.entries(buckets)) { const c = a.clients[b.split('|')[0]]; c.peak10 = Math.max(c.peak10 || 0, n); }
  a.facts_ok = Object.fromEntries(top(a.facts_ok, 200));
  a.misses = Object.fromEntries(top(a.misses, 100));
  a.crawlers = Object.fromEntries(top(a.crawlers, 60));
  a.beacon.refs = Object.fromEntries(top(a.beacon.refs, 30));
  a.beacon.pages = Object.fromEntries(top(a.beacon.pages, 30));
  return a;
}

/* ---------------- aggregates → report ---------------- */

const M = (value, note) => ({ value, basis: 'measured', ...(note ? { note } : {}) });
const I = (value, note) => ({ value, basis: 'inferred', ...(note ? { note } : {}) });
const U = (note) => ({ value: null, basis: 'unknown', note });
const ID_NOTE = 'a caller id is a hash of network prefix and User-Agent: it can merge several callers or split one';

/** Per-client roll-up over a set of daily aggregates. */
function rollClients(days) {
  const out = {};
  for (const d of days) {
    for (const [id, c] of Object.entries(d.clients)) {
      const r = (out[id] ||= { id, caller: c.caller, family: c.family, ua: c.ua, n: 0, ok: 0, api_ok: 0, mcp_ok: 0, calls: 0, miss: 0, invalid: 0, error: 0, probe: 0, hist: 0, changes: 0, peak10: 0, days: new Set(), okDays: new Set(), okWeeks: new Set(), tools: {}, datasets: {}, miss_keys: {}, facts: {}, first: d.date, last: d.date });
      for (const k of ['n', 'ok', 'api_ok', 'mcp_ok', 'calls', 'miss', 'invalid', 'error', 'probe', 'hist', 'changes']) r[k] += c[k] || 0;
      r.peak10 = Math.max(r.peak10, c.peak10 || 0);
      r.days.add(d.date);
      if (c.ok) { r.okDays.add(d.date); r.okWeeks.add(isoWeek(d.date)); }
      if (c.app) r.app = c.app;
      if (c.country) r.country = c.country;
      for (const [k, n] of Object.entries(c.tools)) bump(r.tools, k, n);
      for (const [k, n] of Object.entries(c.datasets)) bump(r.datasets, k, n);
      for (const [k, n] of Object.entries(c.miss_keys)) bump(r.miss_keys, k, n);
      for (const [k, n] of Object.entries(c.facts || {})) bump(r.facts, k, n);
      if (d.date < r.first) r.first = d.date;
      if (d.date > r.last) r.last = d.date;
    }
  }
  return out;
}

/**
 * A possible production integration: successful calls on 3 or more days spread over 2 or more ISO weeks,
 * at least half of its requests succeeding, and few probes. A scheduled sampler that mostly misses fails this.
 */
const isCandidate = (c) => c.okDays.size >= 3 && c.okWeeks.size >= 2 && c.ok / c.n >= 0.5 && c.probe / c.n < 0.2;

const publicClient = (c) => ({
  id: c.id, class: c.caller, family: c.family, app: c.app, ua: c.ua, country: c.country, requests: c.n, successful: c.ok,
  success_rate: Number((c.ok / c.n).toFixed(2)), active_days: c.days.size, successful_days: c.okDays.size, successful_weeks: c.okWeeks.size,
  first_seen: c.first, last_seen: c.last, tools: top(c.tools, 5).map(([k]) => k), datasets: top(c.datasets, 5).map(([k]) => k),
});

function windowReport(all, end, n, monthlyCost) {
  const start = iso(Date.parse(`${end}T00:00:00Z`) - (n - 1) * DAY);
  const days = all.filter((d) => d.date >= start && d.date <= end);
  const sum = (f) => days.reduce((s, d) => s + (f(d) || 0), 0);
  const merge = (f) => { const o = {}; for (const d of days) for (const [k, v] of Object.entries(f(d) || {})) bump(o, k, v); return o; };
  const clients = Object.values(rollClients(days));
  const external = clients.filter((c) => c.ok > 0);
  const okCalls = external.reduce((s, c) => s + c.ok, 0);
  const ranked = [...external].sort((a, b) => b.ok - a.ok);
  const share = (p) => (okCalls ? Number((ranked.slice(0, Math.max(1, Math.ceil(ranked.length * p))).reduce((s, c) => s + c.ok, 0) / okCalls).toFixed(3)) : null);
  const activeOn = (k) => external.filter((c) => c.okDays.size >= k).length;
  const recurring = external.filter((c) => c.okWeeks.size >= 2);
  const datasetRecurring = {};
  for (const c of recurring) for (const [d, k] of Object.entries(c.datasets)) { const r = (datasetRecurring[d] ||= { successful_calls: 0, clients: 0 }); r.successful_calls += k; r.clients++; }
  const okAll = sum((d) => d.ok_all);
  const cost = monthlyCost * (days.length / 30);
  const nonbotOk = sum((d) => d.nonbot.api_ok) + sum((d) => d.nonbot.mcp_ok);
  return {
    window_days: n, from: start, to: end,
    coverage: M(`${days.length} of ${n} days have telemetry`),
    requests_at_origin: M(sum((d) => d.events), 'requests that reached the function; answers served from the edge cache are not seen'),
    by_caller_class: M(merge((d) => d.by_caller)),
    by_result: M(merge((d) => d.by_result)),
    mcp: M({
      initialize: sum((d) => d.mcp.initialize), tools_list: sum((d) => d.mcp.tools_list), call_attempts: sum((d) => d.mcp.call_attempts),
      successful_executions: sum((d) => d.mcp.call_ok), misses: sum((d) => d.mcp.call_miss), invalid: sum((d) => d.mcp.call_invalid),
      errors: sum((d) => d.mcp.call_error), probes: sum((d) => d.mcp.probes), client_apps: merge((d) => d.apps),
    }, 'all callers, crawlers and directories included'),
    successful_nonbot_api_calls: M(sum((d) => d.nonbot.api_ok)),
    successful_nonbot_mcp_executions: M(sum((d) => d.nonbot.mcp_ok)),
    successful_fact_retrievals_nonbot: M(sum((d) => d.nonbot.fact_ok)),
    invalid_fact_requests_nonbot: M(sum((d) => d.nonbot.fact_miss), `${sum((d) => d.nonbot.free_text_miss)} of them free text or empty, which is never recorded`),
    external_clients: I(external.length, ID_NOTE),
    returning_clients: I(activeOn(2), 'successful calls on 2 or more days'),
    clients_active_days: I({ '3+': activeOn(3), '7+': activeOn(7), '14+': activeOn(14), '28+': activeOn(28) }),
    clients_successful_in_weeks: I({ '2+': recurring.length, '3+': external.filter((c) => c.okWeeks.size >= 3).length, '4+': external.filter((c) => c.okWeeks.size >= 4).length },
      'THE headline: independent outside clients that repeatedly and successfully consume data across several weeks'),
    clients_with_multiple_datasets: I(external.filter((c) => Object.keys(c.datasets).length >= 2).length),
    distinct_facts_per_client: I((() => {
      const counts = external.map((c) => Object.keys(c.facts).length).filter(Boolean).sort((x, y) => x - y);
      return { clients_retrieving_facts: counts.length, median: counts.length ? counts[Math.floor(counts.length / 2)] : 0, most: counts.length ? counts[counts.length - 1] : 0 };
    })(), 'distinct facts each outside client retrieved (the first 30 per client per day are kept)'),
    repeated_fact_retrievals: I(external.reduce((s, c) => s + Object.values(c.facts).reduce((t, k) => t + k - 1, 0), 0), 'retrievals of a fact the same client had already retrieved in the window'),
    datasets_by_recurring_consumption: I(Object.fromEntries(Object.entries(datasetRecurring).sort((a, b) => b[1].successful_calls - a[1].successful_calls).slice(0, 10))),
    datasets_by_successful_calls: M(Object.fromEntries(top(merge((d) => d.datasets_ok), 10)), 'non-bot callers'),
    top_facts: M(Object.fromEntries(top(merge((d) => d.facts_ok), 10)), 'non-bot callers'),
    missing_facts: M(Object.fromEntries(top(merge((d) => d.misses), 15)), 'key-shaped requests we could not answer, non-bot callers'),
    ai_user_fetches: M(merge((d) => Object.fromEntries(Object.entries(d.ai_user_fetch).map(([k, v]) => [k, v.ok]))), 'successful fetches by assistants acting for a user, by family; the header can be forged'),
    library_families: M(Object.fromEntries(top(merge((d) => Object.fromEntries(Object.entries(d.families).map(([k, v]) => [k, v.ok]))), 10)), 'successful API and MCP calls by client family, for when caller ids split'),
    historical_demand: M(sum((d) => d.nonbot.hist), 'non-bot requests with as_of or period'),
    change_notification_demand: M(sum((d) => d.nonbot.changes), 'non-bot requests to the changes endpoints, feeds or with since'),
    freshness_requirements: M(sum((d) => d.nonbot.max_age), 'non-bot requests that set max_age'),
    near_rate_limit: I(external.filter((c) => c.peak10 >= RATE_LIMIT_10MIN * 0.75).map((c) => ({ id: c.id, family: c.family, peak_10min: c.peak10 })),
      `callers that reached 75% of the firewall's ${RATE_LIMIT_10MIN} requests per 10 minutes; requests the firewall refused never reach telemetry`),
    concentration: I({ clients: external.length, top_client_share: ranked.length ? Number((ranked[0].ok / okCalls).toFixed(3)) : null, top_1pct: share(0.01), top_5pct: share(0.05), top_10pct: share(0.1) }, 'share of successful calls'),
    cost_per_1000_successful: I({ monthly_cost_usd: monthlyCost, all_callers: okAll ? Number((cost / okAll * 1000).toFixed(4)) : null, nonbot_only: nonbotOk ? Number((cost / nonbotOk * 1000).toFixed(4)) : null },
      'the monthly cost passed with --monthly-cost, spread over the days covered'),
    page_views_with_javascript: M({ views: sum((d) => d.beacon.view), engaged: sum((d) => d.beacon.engaged), automated: sum((d) => d.beacon.webdriver), consent_yes: sum((d) => d.beacon.consent_yes), consent_no: sum((d) => d.beacon.consent_no), referrers: Object.fromEntries(top(merge((d) => d.beacon.refs), 8)) },
      'the cookieless beacon; "engaged" needs a real input event. A script can still imitate both'),
    edge_cache_hits: U('not visible on the current host: a cached answer never runs the function'),
    firewall_blocked: U('403 and 429 answers from the host firewall are only in its dashboard'),
    people: U('how many people these callers are; GA4 counts only visitors who allow it'),
  };
}

function cohorts(all, end, keyOf, steps, label) {
  const first = {};
  const active = {};
  for (const d of all.filter((x) => x.date <= end)) {
    const k = keyOf(d.date);
    for (const [id, c] of Object.entries(d.clients)) {
      if (!c.ok) continue;
      if (!first[id] || k < first[id]) first[id] = k;
      (active[id] ||= new Set()).add(k);
    }
  }
  const periods = [...new Set(all.filter((x) => x.date <= end).map((d) => keyOf(d.date)))].sort();
  return periods.map((p, i) => {
    const members = Object.keys(first).filter((id) => first[id] === p);
    const row = { [label]: p, new_clients: members.length };
    for (const s of steps) {
      const later = periods[i + s];
      row[`returned_${label}_plus_${s}`] = later === undefined ? null : members.filter((id) => active[id].has(later)).length; // null: not reached yet
    }
    return row;
  });
}

function buildReport(all, { today = iso(Date.now()), monthlyCost = 0 } = {}) {
  all = [...all].sort((a, b) => a.date.localeCompare(b.date));
  const end = iso(Date.parse(`${today}T00:00:00Z`) - DAY);
  const before = (k) => iso(Date.parse(`${end}T00:00:00Z`) - k * DAY);
  const windows = Object.fromEntries([7, 28, 90].map((n) => [`d${n}`, windowReport(all, end, n, monthlyCost)]));
  const span = (from, to) => Object.values(rollClients(all.filter((d) => d.date > from && d.date <= to)));
  const now28 = span(before(28), end);
  const prev28 = span(before(56), before(28));
  const last14 = Object.fromEntries(span(before(14), end).map((c) => [c.id, c]));
  const prev14 = Object.fromEntries(span(before(28), before(14)).map((c) => [c.id, c]));
  const candidates = now28.filter(isCandidate);
  const prevCandidates = new Set(prev28.filter(isCandidate).map((c) => c.id));
  const weekly = cohorts(all, end, isoWeek, [1, 2, 4], 'week');
  // "Genuine AI consumption": assistants fetching for a user plus named MCP apps, successful only, by ISO week.
  const aiByWeek = {};
  for (const d of all.filter((x) => x.date <= end)) {
    const w = isoWeek(d.date);
    const mcpClients = Object.values(d.clients).filter((c) => c.caller === 'mcp_client').reduce((s, c) => s + c.ok, 0);
    bump(aiByWeek, w, Object.values(d.ai_user_fetch).reduce((s, f) => s + f.ok, 0) + mcpClients);
  }
  const aiWeeks = Object.entries(aiByWeek).sort().slice(-5, -1); // the last four complete weeks
  const aiGrowing = aiWeeks.length === 4 && aiWeeks.every(([, v], i) => i === 0 || v >= aiWeeks[i - 1][1]) && aiWeeks[3][1] >= Math.max(10, aiWeeks[0][1] * 1.5);
  const missClients = {};
  for (const c of now28) for (const k of Object.keys(c.miss_keys)) if (!k.startsWith('(')) bump(missClients, k);
  const adoption = {
    integration_candidates: I(candidates.map(publicClient), 'successful calls on 3+ days across 2+ weeks, half or more of its requests succeeding. ' + ID_NOTE),
    new_candidates: I(candidates.filter((c) => !prevCandidates.has(c.id)).map(publicClient)),
    increasing: I(candidates.filter((c) => (last14[c.id]?.ok || 0) >= 10 && (last14[c.id]?.ok || 0) > 1.5 * (prev14[c.id]?.ok || 0)).map((c) => ({ id: c.id, family: c.family, last_14_days: last14[c.id].ok, previous_14_days: prev14[c.id]?.ok || 0 }))),
    disappeared: I(prev28.filter((c) => isCandidate(c) && !last14[c.id]).map(publicClient), 'a candidate in the previous 28 days with nothing in the last 14'),
    recurring_but_failing: I(now28.filter((c) => c.days.size >= 5 && !isCandidate(c)).sort((a, b) => b.n - a.n).slice(0, 8).map(publicClient), 'seen on 5+ days but not a candidate: mostly misses, errors or probes. Worth a look, not a customer'),
    ai_consumption_by_week: M(Object.fromEntries(aiWeeks), 'successful fetches by assistants for a user plus named MCP apps, last four complete weeks'),
    ai_consumption_growing: M(aiGrowing, 'four complete weeks, never falling, and the last at least 1.5 times the first and at least 10'),
    dataset_opportunities: I(Object.fromEntries(top(missClients, 8).filter(([, n]) => n >= 2)), 'missing facts asked for by 2 or more outside clients in 28 days'),
    paid_product_evidence: I({
      recurring_clients_28d: windows.d28.clients_successful_in_weeks.value['2+'],
      integration_candidates: candidates.length,
      candidates_wanting_history_or_changes: candidates.filter((c) => c.hist || c.changes).length,
      verdict: candidates.length >= 2 ? 'Two or more outside integrations look real. Worth asking them what they would pay for.' : candidates.length === 1 ? 'One outside integration looks real. Not enough for a price test on its own.' : 'No outside integration yet. Nothing here supports a paid product.',
    }),
  };
  return {
    generated: new Date().toISOString(), as_of: end,
    headline: windows.d28.clients_successful_in_weeks,
    windows, adoption,
    retention: { weekly: I(weekly.slice(-13)), monthly: I(cohorts(all, end, (d) => d.slice(0, 7), [1], 'month').slice(-6)) },
    days_stored: all.length,
  };
}

/* ---------------- markdown ---------------- */

function markdown(r) {
  const w = r.windows;
  const col = (f) => [7, 28, 90].map((n) => f(w[`d${n}`])).join(' | ');
  const v = (x) => (x === null || x === undefined ? 'unknown' : x);
  const list = (o, n = 5) => top(o, n).map(([k, c]) => `${k} (${c})`).join(', ') || 'none';
  const clientLine = (c) => `- \`${c.id}\` ${c.app || c.family} (${c.class}${c.country ? `, ${c.country}` : ''}): ${c.successful} of ${c.requests} requests succeeded, ${c.successful_days} days in ${c.successful_weeks} weeks, ${c.first_seen} to ${c.last_seen}. Uses ${[...c.tools, ...c.datasets].slice(0, 5).join(', ') || 'nothing named'}.`;
  const a = r.adoption;
  const lines = [
    `# Data Butler adoption, week to ${r.as_of}`,
    '',
    `**${r.headline.value['2+']} outside clients got data successfully in two or more weeks of the last 28 days** (${r.headline.value['3+']} in three or more, ${r.headline.value['4+']} in four). Inferred: ${ID_NOTE}.`,
    '',
    a.paid_product_evidence.value.verdict,
    '',
    '| | 7 days | 28 days | 90 days | Basis |',
    '|---|---:|---:|---:|---|',
    `| Days with telemetry | ${col((x) => x.coverage.value.split(' of ')[0])} | measured |`,
    `| Requests that reached the server | ${col((x) => x.requests_at_origin.value)} | measured |`,
    `| Outside clients with a successful call | ${col((x) => x.external_clients.value)} | inferred |`,
    `| Successful non-bot API calls | ${col((x) => x.successful_nonbot_api_calls.value)} | measured |`,
    `| Successful non-bot MCP executions | ${col((x) => x.successful_nonbot_mcp_executions.value)} | measured |`,
    `| Returning clients (2+ days) | ${col((x) => x.returning_clients.value)} | inferred |`,
    `| Clients active 3+ / 7+ / 14+ / 28+ days | ${col((x) => Object.values(x.clients_active_days.value).join(' / '))} | inferred |`,
    `| Clients successful in 2+ / 3+ / 4+ weeks | ${col((x) => Object.values(x.clients_successful_in_weeks.value).join(' / '))} | inferred |`,
    `| Clients using 2+ datasets | ${col((x) => x.clients_with_multiple_datasets.value)} | inferred |`,
    `| MCP: initialize / tools/list / call attempts | ${col((x) => `${x.mcp.value.initialize} / ${x.mcp.value.tools_list} / ${x.mcp.value.call_attempts}`)} | measured |`,
    `| MCP calls: ok / miss / invalid / error | ${col((x) => `${x.mcp.value.successful_executions} / ${x.mcp.value.misses} / ${x.mcp.value.invalid} / ${x.mcp.value.errors}`)} | measured |`,
    `| Repeated fact retrievals by the same client | ${col((x) => x.repeated_fact_retrievals.value)} | inferred |`,
    `| Fact retrievals / invalid fact requests (non-bot) | ${col((x) => `${x.successful_fact_retrievals_nonbot.value} / ${x.invalid_fact_requests_nonbot.value}`)} | measured |`,
    `| History / change / freshness requests (non-bot) | ${col((x) => `${x.historical_demand.value} / ${x.change_notification_demand.value} / ${x.freshness_requirements.value}`)} | measured |`,
    `| Top client's share of successful calls | ${col((x) => v(x.concentration.value.top_client_share))} | inferred |`,
    `| Callers near the rate limit | ${col((x) => x.near_rate_limit.value.length)} | inferred |`,
    `| Cost per 1,000 successful requests (USD) | ${col((x) => v(x.cost_per_1000_successful.value.all_callers))} | inferred |`,
    `| Page views with JavaScript / engaged | ${col((x) => `${x.page_views_with_javascript.value.views} / ${x.page_views_with_javascript.value.engaged}`)} | measured |`,
    '| Edge cache hits, firewall blocks, people | unknown | unknown | unknown | unknown |',
    '',
    '## Commercial adoption (28 days)',
    '',
    `**Possible production integrations: ${a.integration_candidates.value.length}**`,
    ...a.integration_candidates.value.map(clientLine),
    '',
    `**New: ${a.new_candidates.value.length}. Increasing: ${a.increasing.value.length}. Disappeared: ${a.disappeared.value.length}.**`,
    ...a.new_candidates.value.map((c) => `- New: \`${c.id}\` ${c.app || c.family}`),
    ...a.increasing.value.map((c) => `- Increasing: \`${c.id}\` ${c.family}, ${c.previous_14_days} then ${c.last_14_days} successful calls`),
    ...a.disappeared.value.map((c) => `- Disappeared: \`${c.id}\` ${c.app || c.family}, last seen ${c.last_seen}`),
    '',
    `**Recurring but mostly failing: ${a.recurring_but_failing.value.length}** (seen on 5+ days; samplers, monitors or a broken integration)`,
    ...a.recurring_but_failing.value.map(clientLine),
    '',
    `**AI consumption by week:** ${Object.entries(a.ai_consumption_by_week.value).map(([k, n]) => `${k}: ${n}`).join(', ') || 'no complete weeks yet'}. Sustained growth: ${a.ai_consumption_growing.value ? 'yes' : 'no'}.`,
    '',
    `**Datasets by recurring use:** ${Object.entries(w.d28.datasets_by_recurring_consumption.value).map(([k, x]) => `${k} (${x.successful_calls} calls, ${x.clients} clients)`).join(', ') || 'none'}.`,
    `**Datasets by all successful non-bot calls:** ${list(w.d28.datasets_by_successful_calls.value)}.`,
    `**Missing facts asked for:** ${list(w.d28.missing_facts.value, 8)}.`,
    `**Asked for by 2+ clients:** ${list(a.dataset_opportunities.value)}.`,
    `**Assistants fetching for a user:** ${list(w.d28.ai_user_fetches.value)}.`,
    `**MCP apps named at connect:** ${list(w.d28.mcp.value.client_apps)}.`,
    '',
    '## Callers by class (28 days, all requests)',
    '',
    list(w.d28.by_caller_class.value, 12),
    '',
    '## Weekly cohorts (first successful week, then who came back)',
    '',
    '| First week | New clients | +1 week | +2 weeks | +4 weeks |',
    '|---|---:|---:|---:|---:|',
    ...r.retention.weekly.value.slice(-8).map((c) => `| ${c.week} | ${c.new_clients} | ${v(c.returned_week_plus_1)} | ${v(c.returned_week_plus_2)} | ${v(c.returned_week_plus_4)} |`),
    '',
    `Measured: counted from events. Inferred: depends on the caller id. Unknown: not visible to this telemetry. ${r.days_stored} days of aggregates stored.`,
    '',
  ];
  return lines.join('\n');
}

/* ---------------- storage and CloudWatch ---------------- */

function loadDaily(store) {
  const dir = path.join(store, 'daily');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => /^\d{4}-\d\d-\d\d\.json$/.test(f)).sort().map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')));
}

function saveDay(store, agg) {
  fs.mkdirSync(path.join(store, 'daily'), { recursive: true });
  fs.writeFileSync(path.join(store, 'daily', `${agg.date}.json`), JSON.stringify(agg) + '\n');
}

async function pullDay(date, creds, group) {
  const startTime = Date.parse(`${date}T00:00:00Z`);
  const events = [];
  let nextToken;
  do {
    const page = await logsCall('FilterLogEvents', { logGroupName: group, startTime, endTime: startTime + DAY - 1, limit: 10000, ...(nextToken ? { nextToken } : {}) }, creds);
    for (const e of page.events || []) { try { events.push(JSON.parse(e.message)); } catch { /* not ours */ } }
    nextToken = page.nextToken;
  } while (nextToken);
  return events;
}

async function main(argv = process.argv.slice(2), { log = console.log } = {}) {
  const at = (flag) => { const i = argv.indexOf(flag); return i >= 0 ? argv[i + 1] : undefined; };
  const store = path.resolve(at('--store') || path.join(__dirname, '..', '..', 'webmon', 'reports', 'databutler'));
  const today = at('--today') || iso(Date.now());
  if (path.resolve(store).startsWith(path.resolve(__dirname, '..') + path.sep)) throw new Error('--store must be outside this public repository: aggregates hold pseudonymous caller ids');

  if (at('--events')) {
    const byDay = {};
    for (const line of fs.readFileSync(at('--events'), 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try { const e = JSON.parse(line); (byDay[iso(e.ts)] ||= []).push(e); } catch { /* skip a bad line */ }
    }
    for (const [date, events] of Object.entries(byDay)) saveDay(store, aggregateDay(date, events));
    log(`aggregated ${Object.keys(byDay).length} day(s) from ${at('--events')}`);
  }
  if (argv.includes('--pull')) {
    const creds = { region: process.env.TELEMETRY_AWS_REGION || process.env.AWS_REGION || 'us-east-1', accessKey: process.env.AWS_ACCESS_KEY_ID, secretKey: process.env.AWS_SECRET_ACCESS_KEY, sessionToken: process.env.AWS_SESSION_TOKEN };
    if (!creds.accessKey || !creds.secretKey) throw new Error('--pull needs AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY in the environment (read access to the log group)');
    const have = new Set(loadDaily(store).map((d) => d.date));
    const group = process.env.TELEMETRY_LOG_GROUP || '/databutler/telemetry';
    // Yesterday back to 89 days ago: whatever is not stored yet and CloudWatch still holds. Yesterday is always re-read.
    for (let k = 1; k <= 89; k++) {
      const date = iso(Date.parse(`${today}T00:00:00Z`) - k * DAY);
      if (have.has(date) && k > 1) continue;
      const events = await pullDay(date, creds, group);
      if (events.length || k === 1) saveDay(store, aggregateDay(date, events));
      log(`${date}: ${events.length} events`);
    }
  }
  const all = loadDaily(store);
  if (!all.length) { log(`no daily aggregates in ${store}: run with --pull or --events`); return 1; }
  const report = buildReport(all, { today, monthlyCost: Number(at('--monthly-cost') || 0) });
  const md = markdown(report);
  fs.mkdirSync(path.join(store, 'weekly'), { recursive: true });
  fs.writeFileSync(path.join(store, 'latest.json'), JSON.stringify(report, null, 1) + '\n');
  fs.writeFileSync(path.join(store, 'latest.md'), md);
  fs.writeFileSync(path.join(store, 'weekly', `${report.as_of}.json`), JSON.stringify(report, null, 1) + '\n');
  fs.writeFileSync(path.join(store, 'weekly', `${report.as_of}.md`), md);
  log(md.split('\n').slice(0, 6).join('\n'));
  log(`\nwritten: ${path.join(store, 'latest.md')}`);
  return 0;
}

if (require.main === module) main().then((code) => process.exit(code), (e) => { console.error(e.message); process.exit(1); });

module.exports = { aggregateDay, buildReport, markdown, isoWeek, isCandidate, rollClients, main };
