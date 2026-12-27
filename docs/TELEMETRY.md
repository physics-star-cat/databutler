# Telemetry

What Data Butler records, where it goes, and how to read it. Added 2026-12-27; the public statement is
`public/privacy.html`.

Two separate systems, on purpose:

| | Measures | Where | Code |
|---|---|---|---|
| Machine telemetry | every API, MCP, page and feed request that reaches the server | CloudWatch Logs, then daily aggregates | `api/_telemetry.js` |
| Website analytics | people in browsers | Google Analytics 4, only after "Allow"; plus a cookieless beacon | `public/a.js`, `api/_routes/beacon.js` |

Until 2026-12-27 every server request sent events to GA4 with a random client id per event, so GA4 "users"
counted events and nothing told a crawler from a customer. Those figures stay in the GA4 property as history
and should not be compared with anything after the switch-over date (written below when it happens).

**Switch-over date: 2026-12-27.**

## Machine telemetry

The router starts a record for each request (`begin`), handlers add what only they know (`note`, and the
older `trackEvent`/`trackFacts` calls), and when the response ends the record becomes **one event**. A
front-door `call` and a fact lookup are fields on that one event, never extra events, so nothing is counted twice.

### Event fields

| Field | Meaning |
|---|---|
| `v`, `ts`, `rid` | schema version (1), UTC timestamp, request id (the host's, else random) |
| `surface` | `mcp`, `rest`, `page`, `feed` or `beacon` |
| `route` | the declared route (`mcp`, `mcp/facts`, `f`, `uk/rates`…), or `(unknown)` for a path nobody declared |
| `op` | what was done on the route (`f_get`, `f_batch`, `fact_page_view`, a tool name, `view`…) |
| `http`, `status`, `ms`, `bytes` | method, HTTP status, time to answer, response size |
| `result` | `ok`, `miss`, `invalid`, `error` or `na` (see below) |
| `cacheable` | the answer may be cached at the edge, so repeats of it will not be seen |
| `caller`, `family`, `ua` | caller class, the word that decided it, the first 120 characters of the User-Agent |
| `cid`, `iid` | pseudonymous caller ids (see Identity) |
| `country` | two letters, from the host's header |
| `mcp_method`, `tool`, `via`, `rpc_code` | JSON-RPC method, the tool that ran, `call` when the front door delegated, JSON-RPC error code |
| `client_app`, `client_ver` | what an MCP client calls itself at `initialize` |
| `probe` | a `tools/call` for a tool we do not serve |
| `datasets`, `facts`, `batch` | datasets touched; up to 20 `{k, r, near}` fact lookups; the full number of keys in a batch |
| `hist`, `since`, `max_age` | the request asked for a past period, for changes since a date, or set a freshness limit |
| `page`, `ref`, `wd` | beacon only: page path, referring host, browser says it is automated |

**`result`** is what makes a 200 honest:

- `ok`: data was returned. For facts, at least one key was found (`hit`, `stale`, `resolved`).
- `miss`: the request was well formed and we had nothing (`covered: false`, an unknown fact, a 404).
- `invalid`: bad or missing arguments, an unknown tool, an unknown method, unparseable JSON.
- `error`: a tool or an upstream failed.
- `na`: protocol traffic that is not an execution (`initialize`, `tools/list`, `ping`, notifications, redirects).

A successful MCP execution is `mcp_method: tools/call` with `result: ok`. Nothing else is.

### Never recorded

IP addresses, request bodies, tool arguments, questions sent to `resolve_fact`, query values, cookies,
authorization headers, and the name of any tool or path we do not serve. A fact key is recorded only when it
is one of ours or has the key format; free text becomes `(free-text)`. `tests/telemetry.test.js` pins this.

### Caller classes

Decided from the User-Agent, first match wins (`RULES` in `api/_telemetry.js`). Crawlers and AI fetchers are
matched before the vendor names inside them, so ClaudeBot and GPTBot are crawlers, not Claude or OpenAI clients.

| Class | Examples |
|---|---|
| `owner` | the `X-Databutler-Owner: 1` header, webmon, `scripts/verify-hub.sh` |
| `search_crawler` | Googlebot, bingbot, YandexBot, Applebot |
| `ai_training_crawler` | GPTBot, ClaudeBot, CCBot, Bytespider, Amazonbot |
| `ai_search_crawler` | OAI-SearchBot, PerplexityBot, ExaSearchBot |
| `ai_user_fetch` | ChatGPT-User, Claude-User, Perplexity-User: possibly a person's question |
| `mcp_directory` | Smithery, PulseMCP, AgentValCon, BrickBlueBot, KitScout |
| `security_scanner` | verifymcp auth probes, PhpRegexScanner, anything calling itself a probe or scanner |
| `uptime_monitor` | UptimeRobot, Pingdom and similar |
| `other_crawler` | any other bot, spider, feed reader or headless browser |
| `mcp_client` | Cursor, Claude Code, VS Code, anything naming MCP: developer applications |
| `http_library` | python-httpx, node, curl, Go: someone's program |
| `browser`, `unknown` | a browser User-Agent; anything else or none |

"Possible production integration" is not a class. It is a behaviour the report looks for among
`mcp_client`, `http_library`, `browser` and `unknown` callers.

A User-Agent is whatever the caller says it is. A class is a best reading, not proof.

### Identity, and its limits

- `cid` = keyed hash (HMAC-SHA256, 16 hex characters) of the network prefix (/24 for IPv4, /48 for IPv6) and
  the User-Agent, under `TELEMETRY_SALT`. It answers "probably the same caller as before".
- It is **not** a person or an organisation. One office, cloud region or assistant vendor shares a prefix, so
  many callers can merge into one id; a caller on changing addresses, or after a library upgrade, splits into several.
- `iid` = keyed hash of an `X-Client-Id` header a client may choose to send (8 to 64 characters of
  `A-Z a-z 0-9 . _ -`). Optional, and better than `cid` when present, because it survives address changes.
- Without `TELEMETRY_SALT` there is no id at all. Changing the salt starts every caller afresh, so keep it for
  at least the 90 days the retention figures span.
- MCP here is stateless: `client_app` arrives only on `initialize`, and is tied to later calls through `cid`.

### Where events go

| Environment | Effect |
|---|---|
| `TELEMETRY_AWS_ACCESS_KEY_ID`, `TELEMETRY_AWS_SECRET_ACCESS_KEY` | write to CloudWatch Logs (`TELEMETRY_AWS_REGION` default `us-east-1`, `TELEMETRY_LOG_GROUP` default `/databutler/telemetry`, `TELEMETRY_LOG_STREAM` default `app`) |
| `TELEMETRY_SINK=stdout` | one JSON line per event on stdout: on an AWS Lambda host that is already CloudWatch, with no extra call |
| neither, but `GA4_MEASUREMENT_ID` and `GA4_MP_API_SECRET` | the old GA4 events, one request per response, with the caller id instead of a random one |
| `TELEMETRY_SALT` | the key for `cid` and `iid` |

Events are sent after the response, in one batch per warm instance (1.5 s window), through the host's
`waitUntil`. If the host has none, the event is sent before the response ends, capped at 500 ms. Any sink
failure is swallowed. With no sink configured nothing is sent and nothing waits.

Not visible to this telemetry, on the current host: answers served from the edge cache, and requests the
firewall refused (403, 429). Reports mark both as unknown.

## Website analytics

`public/a.js` is included on every HTML page.

- **Beacon, no consent needed:** `view` on load and `engaged` after the first real pointer, key or scroll
  event at least two seconds in. Page path, referring host, `navigator.webdriver`. No cookie, no storage,
  no identifier. This is the only count of people who decline analytics.
- **GA4 (`G-H34VHWQJHD`), only after "Allow":** the choice is kept in `localStorage` (`db-analytics`).
  Global Privacy Control or Do Not Track means no banner and no GA4. One `page_view` per page, with
  `content_group` (`home`, `facts_index`, `fact`, `changes`, `docs`, `citation`, `commercial`, `legal`) and `fact_area`.
- **GA4 events:** `code_copy`, `mcp_install` (`method`: copy or click), `dest_click` (`dest`: github or npm),
  `docs_open` (`target`), `commercial_interest` (`method`). Other outbound clicks, scrolls and engagement
  time come from GA4's own enhanced measurement.

Running JavaScript does not prove a person. Headless browsers run it too. `engaged` and
`navigator.webdriver` narrow it; neither settles it.

## The adoption report

```bash
node scripts/adoption-report.js --pull --monthly-cost 0
```

Pulls any new days from CloudWatch, reduces each to `daily/<date>.json`, and writes `latest.md`,
`latest.json` and `weekly/<date>.{md,json}` under `../webmon/reports/databutler/` (a private repository:
the aggregates hold caller ids and are refused inside this public one). The daily files are what remain
after CloudWatch deletes the detail at 90 days.

Every figure is labelled **measured** (counted from events), **inferred** (rests on the caller id) or
**unknown**. The headline is the number of outside clients with successful calls in two or more ISO weeks
of the last 28 days. A "possible production integration" has successful calls on three or more days across
two or more weeks, with at least half of its requests succeeding. webmon's dashboard prints the headline,
and `webmon/.github/workflows/databutler-adoption.yml` runs the report every Monday.

`--pull` needs `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` with read access to the log group.
Locally: `eval "$(aws configure export-credentials --format env)"` first.

## Setup (AWS and host done 2026-12-27; GA4 steps and the budget alert still to do)

### AWS, once

```bash
aws logs create-log-group --log-group-name /databutler/telemetry --region us-east-1
aws logs put-retention-policy --log-group-name /databutler/telemetry --retention-in-days 90 --region us-east-1
aws logs create-log-stream --log-group-name /databutler/telemetry --log-stream-name app --region us-east-1
```

Two IAM users, each with one inline policy and one access key (replace `ACCOUNT`):

- `databutler-telemetry-writer`: `logs:PutLogEvents` on
  `arn:aws:logs:us-east-1:ACCOUNT:log-group:/databutler/telemetry:*` (the console rejects the narrower
  `:log-stream:app` form as granting nothing). Its key goes to the host.
- `databutler-telemetry-reader`: `logs:FilterLogEvents` on
  `arn:aws:logs:us-east-1:ACCOUNT:log-group:/databutler/telemetry:*`. Its key goes to webmon's GitHub
  secrets `DATABUTLER_TELEMETRY_READ_KEY_ID` and `DATABUTLER_TELEMETRY_READ_SECRET`.

Neither can read anything else, create anything, or spend beyond log ingestion. Add an AWS Budgets alert
(Billing → Budgets → monthly cost budget, 5 USD, email at 80%).

### Host (Vercel today)

Set `TELEMETRY_AWS_ACCESS_KEY_ID`, `TELEMETRY_AWS_SECRET_ACCESS_KEY` and `TELEMETRY_SALT`
(`openssl rand -hex 32`) for Production, then deploy. From that deploy the GA4 server events stop. Write the
date at the top of this file. `GA4_MP_API_SECRET` can then be deleted.

First check after deploying: events appear in the log group within a few seconds of a request, and response
times are unchanged. That confirms the host's `waitUntil` is in use, which could not be tested locally.

### GA4, by hand in Admin

1. Data streams → databutler → Enhanced measurement: on, with Page views, Scrolls and Outbound clicks.
2. Custom definitions → event-scoped dimensions: `dest`, `method`, `target`, `fact_area`.
3. Events → mark `commercial_interest` and `mcp_install` as key events (once each has been seen).
4. Data retention: 14 months.
5. Add an annotation on the switch-over date: "server events stopped, browser tag started".
6. For history, the old `agent_*` and `fact_lookup` events stay queryable by event name. Users, sessions and
   engagement before the switch-over date mean nothing.

### Rollback

Remove the three `TELEMETRY_*` variables and redeploy: the log stops and, if `GA4_MP_API_SECRET` is still
set, the old GA4 events resume. Remove the `<script src="/a.js">` tags to stop the browser side. Nothing
is deleted by either.

## Cost

At about 0.6 KB an event. CloudWatch Logs list prices in us-east-1 as last checked by the author
(0.50 USD per GB ingested, 0.03 USD per GB-month stored; reading with FilterLogEvents is not charged);
check the pricing page before relying on them.

| Requests reaching the server per month | Log volume | Ingestion | 90 days stored | Total per month |
|---|---:|---:|---:|---:|
| 85,000 (now) | 0.05 GB | 0.03 | under 0.01 | about 0.03 USD |
| 850,000 (10×) | 0.5 GB | 0.25 | 0.05 | about 0.30 USD |
| 8,500,000 (100×) | 5 GB | 2.50 | 0.45 | about 3 USD |

Writes are batched and sent after the response, and PutLogEvents has no per-request charge, so a request to
the site does not buy a paid AWS request. At 100× the 2 USD target is passed; crawler page views are more
than four fifths of volume, so sampling them one in ten would bring that row to about 0.60 USD. Not built,
because it is not needed below roughly 50×.
