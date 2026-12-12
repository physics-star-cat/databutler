# Freshness Tag, v0.1

Identifier: `freshness/0.1`. Status: draft. Reference implementation: Data Butler (`api/_freshness_tag.js`).

A small object that travels with one fact, so the next agent or person knows how current it is. The source sets the
dates; the score is derived from them and anyone can recompute it. Records served under `verified-facts/0.3` carry it as
`freshness`.

## Rules

1. The source sets the dates, never the model. A figure recalled from model memory has no score (band `unverified`).
2. Freshness is measured against the fact's own change calendar, not a fixed age.
3. The score is a pure function of the dates and the moment it is read. Nothing is estimated.

## Fields

| Field | Kind | Meaning |
|---|---|---|
| `v` | `"freshness/0.1"` | version |
| `verified` | date | the day the value was read against its authority (`verifiedDate`) |
| `cadence` | `scheduled` \| `annual` \| `continuous` \| `irregular` \| null | how the authority changes it (`changeCadence`) |
| `next` | date \| null | first day after `verified` on which the authority's calendar lets it move (`nextExpectedChange`) |
| `origin` | `source` \| `derived` \| `model` | where the value came from |
| `at` | timestamp | when the score was computed; a score is a reading at this moment |
| `horizonDays` | integer, only when `next` is null | the horizon used: the caller's `max_age`, default 90 |
| `score` | 0–100 (one decimal) \| null | below |
| `band` | `current` \| `due` \| `ageing` \| `unconfirmed` \| `unverified` | the score in words |
| `until` | date \| null | last day the score stays 100 without a re-check (`next` − 1 day) |
| `tag` | string | the compact form |

## Score

1. `origin` is `model`: null, `unverified`.
2. `staleReason` is `expected-change-passed`, `source-changed` or `cadence-overdue`: 0, `unconfirmed`.
3. `next` set: 100 while the day of `at` is before `next` (`due` when `next` is 7 days away or less, else `current`); 0 from `next` on.
4. `next` null: `100 × max(0, 1 − ageDays / H)`, H = `horizonDays`. `current` at 100, `ageing` between, `unconfirmed` at 0.

0 means "not re-checked since it could have changed", not "wrong". The value is still returned.

## Several facts

An answer resting on several facts takes the lowest score, the low–high `range`, the earliest `until`, and counts of
`unconfirmed` and `unverified` inputs. A value an agent computes from tagged facts has `origin: derived` and the
aggregate of its inputs. An agent passing an answer on may lower a score, never raise it.

## Forms

- JSON: a `freshness` object in the result body the model reads. Not only in MCP `_meta`: some clients strip it.
- Single-fact tag: `FRESH: 100 [v2026-12-12 n2026-12-17]`; with no calendar `FRESH: 23.3 [v2026-10-04 n- h90]`.
- Answer tag: `FRESH: 23.3–100 n3 until 2026-12-16`.
- Page: the plain-text line as visible text ("checked 12 Dec 2026; may change on 17 Dec 2026"), plus
  `<meta name="freshness" content="FRESH: …">` and schema.org `dateModified` = `verified`.

## Where Data Butler serves it

- Verified Facts (`get_fact`, `/f`, `/facts/<key>`): per fact, from the fact's own `verifiedDate` and `nextExpectedChange`.
- Vehicle recalls (UK DVSA, French RappelConso, Japanese MLIT; MCP and `/api/vehicles/...` REST): per answer, from the
  dataset file's `verifiedDate` (the day it was fetched from the official source) with `nextScheduledRefresh` as `next`,
  cadence `continuous`. 100 until the scheduled re-fetch, 0 once it has passed without one. Coverage misses carry none.
- Over MCP and REST the response envelope merges its dataset block (`verifiedDate`, `nextScheduledRefresh`,
  `staleness`) and the tag into the one `freshness` object; `cite.text` ends with the compact tag; `/r/` citation pages
  show the plain-text line and `<meta name="freshness">`.
