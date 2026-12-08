# Experiments

Every live run and every measurement gets an entry: what I expected, what happened, and why the two
differ. The gap between prediction and result is where the learning is.

## Template

```
### YYYY-MM-DD · short title

- **Question:** what am I trying to find out?
- **Setup:** where it ran (local compose / Neon branch), data size, versions, exact command.
- **Prediction:** the number or behaviour I expect, written before running.
- **Result:** what actually happened (numbers, logs, screenshots linked).
- **Why they differ:** the explanation, or "unknown yet" plus the next check.
- **Decision:** what changes because of this.
```

## Entries

### 2026-12-01 · Double upsert of 10,000 items

- **Question:** is the item upsert idempotent at scale, and how long does a full re-sync take?
- **Setup:** local compose, Postgres 16.16, Apple M4. 10,000 synthetic issues (500-char bodies) upserted in batches of 500 inside one transaction, then the same 10,000 again. Three runs.
- **Prediction:** second pass writes 0 changes and 0 outbox rows. No timing prediction was written down beforehand.
- **Result:** first pass 516–540 ms (10,000 created, 10,000 change rows, 10,000 outbox rows). Second pass 203–212 ms with 0 created, 0 updated, 0 deleted; change and outbox counts unchanged at 10,000.
- **Why they differ:** they match on correctness. The second pass is about 2.5× faster because `ON CONFLICT … WHERE content_hash IS DISTINCT FROM …` skips the row update, so no new row versions, index entries, change rows or outbox rows are written.
- **Decision:** keep batches of 500 and one statement per batch. Next time, predict the timing first.

### 2026-12-01 · Retry timing of a failing sync job

- **Question:** with the production queue policy (5 retries, exponential from 10 s), when do retries actually happen?
- **Setup:** local compose, pg-boss 12.38.2, a `sync.gcal` worker whose handler always throws; `pgboss.job` sampled every 250 ms for 80 s.
- **Prediction:** retries near 10 s, 20 s, 40 s apart, each within ±20 %.
- **Result:** `created → active → retry`; attempts at t = 0.5 s, 12.0 s, 38.6 s, with the next one scheduled about 42 s later. Gaps: ~11 s, ~26 s, ~42 s.
- **Why they differ:** pg-boss uses its own jitter: each delay falls between 50 % and 100 % of `retryDelay × 2^n`, so 10–20 s, 20–40 s, 40–80 s. Every observed gap is inside those ranges, but the spread is wider than ±20 % and skews short.
- **Decision:** keep pg-boss's built-in retry jitter for job retries (wider spread is fine for avoiding thundering herds); use our own `backoffMs` (±20 %) for rate-limit waits and HTTP retries.

### 2026-12-05 · First live GitHub sync

- **Question:** does the GitHub sync work against the real API, how many requests does it spend, and do repeated syncs of unchanged repositories really cost nothing?
- **Setup:** local compose, Node CLI `sync <source-id>` run in-process. One source with a fine-grained read-only token (Issues, Pull requests, Metadata) on 3 of my own repositories. Rate-limit `core.used` read from `/rate_limit` (free) before and after each sync. Part 1: three repositories with no issues or pull requests. Part 2: two test issues opened in one of them, then one renamed.
- **Prediction:**
  - Part 1: no prediction written down (I didn't know the repositories were empty).
  - Part 2 (written before running):
    - Sync A: 2 created, 1 request (one 200, two 304s).
    - Rename, then sync B: 1 updated, 1 request.
    - Sync C: 0 changes, 1 request (new `since`, overlap item comes back).
    - Sync D: 0 changes, 0 requests.
- **Result:**

  | Run            | Result                                          | Requests                   | Time     |
  | -------------- | ----------------------------------------------- | -------------------------- | -------- |
  | Part 1, first  | 0 items                                         | 3 (`200 []`, one per repo) | 1,666 ms |
  | Part 1, second | 0 items                                         | 0 (all 304)                | 1,829 ms |
  | Part 1, third  | 0 items                                         | 0 (all 304)                | 1,835 ms |
  | A              | **1 created**                                   | 1                          | 1,896 ms |
  | B              | **1 created** (the renamed #2, first seen here) | 1                          | 1,474 ms |
  | C              | 0                                               | 1                          | 1,510 ms |
  | D              | 0                                               | 0                          | 1,435 ms |
  - Source stayed `healthy`; 2 items, 2 change rows.
  - All three empty repositories returned the same ETag, the hash of `[]`.
- **Why they differ:**
  - Sync A ran about 7 s after issue #2 was created and the list endpoint did not return it yet. GitHub's issue list is eventually consistent.
  - #2 was picked up on the next run because its `updated_at` (11:17:29) was later than the stored `since` (11:17:27). Since we had never seen it, the rename counted as a create, not an update.
  - The request counts matched exactly: 304s are free, and only repositories that changed cost a request.
  - Time is ~1.5 s even with nothing to do: process start, connecting, then three sequential HTTPS round trips.
- **Decision:**
  - Conditional requests do their job: an idle source costs 0 requests per sync, so the 15-minute schedule is effectively free.
  - The 1 s `since` overlap assumes the list is consistent when read, and it isn't. An issue updated just before a sync but not yet visible, while a newer issue is, would fall behind the cursor and be missed until it changes again.
  - Widen the overlap to cover the lag. Re-fetched items cost nothing, because the idempotent upsert writes no changes for them.
  - Requests per repository could run in parallel if sync time ever matters.
- **Follow-up (same day):**
  - The overlap is now 5 minutes. A test reproduces the lag: an issue that appears late, behind a newer one, is picked up on the next sync.
  - Live, I commented on issue #1 to bump its `updated_at`. Five syncs in a row used 0, 1, 1, 1 and 0 requests.
  - The first sync got a 304, because the list still lagged.
  - The next one saw the change and moved `since` to exactly 5 minutes before the new `updated_at`. It wrote 0 updates, since a comment doesn't change the stored fields.
  - The same query then got a 200 twice more before settling on a 304. The ETag only stabilises once GitHub's replicas agree, which costs a couple of extra requests per change. Nothing is missed.

### 2026-12-07 · First live calendar sync

- **Question:** does the Google consent flow work end to end, and what does a first and a repeated calendar sync cost against the real API?
- **Setup:**
  - Local compose. A Google Cloud project on the free tier (no billing) with the Calendar API enabled.
  - Consent screen: audience External, publishing status Testing, my own account as the only test user, scope `calendar.readonly` only.
  - OAuth client type Web application, redirect `http://localhost:8080/oauth/google/callback`.
  - `HUB_ROLES=api make start`, then `cli connect google --workspace ws_owner` and the printed link opened in the browser. The server was then stopped and `cli sync <source-id>` was run twice in-process.
- **Prediction** (written before syncing, by the agent; I didn't write my own):
  - First sync: 100–300 events, because recurring meetings expand into one item per occurrence (`singleEvents=true`, no end of the window). Under 3 s, 1–2 pages.
  - Second sync: 0 changes, one request using the sync token.
- **Result:**

  | Run    | Created | Updated | Deleted | Sync time | Process time |
  | ------ | ------- | ------- | ------- | --------- | ------------ |
  | First  | 8       | 0       | 0       | 729 ms    | 1.24 s       |
  | Second | 0       | 0       | 0       | 519 ms    | 0.83 s       |
  - Source `healthy`, sync token stored, one `source.connected` audit row, 8 outbox events.
  - All 8 items have a body and an https link. None has an author. No attendee data or email address appears in any stored field.
  - The 8 events fall on 2 days, 7 Oct and 10 Nov 2026. Nothing is upcoming, and none is an instance of a recurring event.
  - Consent: the first link was opened twice (once to go to Google, then again about 13 s later before consent finished). The second open was refused with 401 because links work once. A fresh link completed the flow.
- **Why they differ:**
  - The count was 10–40× below the guess because this calendar is sparse: a few one-off events and no recurring series, so nothing expanded. One page of up to 250 covered it all.
  - Even so, the 90-day window held: the oldest stored event is exactly 61 days old, and nothing older came back.
  - The second sync was cheaper because it sent only the sync token and got back an empty page. Most of the 519 ms is TLS setup and the token check, not data.
- **Decision:**
  - The sync-token path works live, and an idle calendar costs one small request per sync.
  - Keep `maxResults=250`. A busy calendar with weekly series would be the real test of paging, so check that again when one is connected.
  - Single-use connect links behave as intended, but a reload is an easy mistake. If it keeps happening, make the refusal page say "this link was already used; run `connect google` again".
- **Testing-mode expiry:**
  - While the consent screen is in Testing with an External audience, Google expires refresh tokens 7 days after consent. For this connection that is around 2026-12-14.
  - After that the next sync gets `invalid_grant`. The source moves to `needs_reconnect`, one `source.needs_reconnect` audit row is written, and the job stops without retrying.
  - Fix: run `connect google` again. The source row is reused, keyed by workspace, kind and account, so stored items and history are kept.
  - Publishing the app (or verification) would remove the limit. Not needed for a personal hub.

### 2026-12-07 · First live crawl

- **Question:** does the crawler work against real public feeds, how much does a run cost, and how often does "nothing changed" come back as a cheap 304?
- **Setup:**
  - Local compose. `config/crawl-allowlist.json`: 20 public tech feeds, plus one page (GitHub Status), reviewed and approved by me.
  - Before choosing, each candidate was probed:
    - redirects followed to the final host (`github.blog/feed/` → `blog.github.com/feed/`, `docker.com/blog/feed/` → `www.docker.com/feed/`);
    - robots.txt checked for our User-Agent (all allowed, no Crawl-delay above 1 s);
    - parsed with the extractor.
  - Dropped: danluu.com (feed over the 2 MB cap) and deno.com (to stay at 20).
  - Source added with `cli source add crawl`. Two syncs in one process with every request recorded, then a third with `cli sync`.
- **Prediction** (written before running, by the agent):
  - Run 1: about 1,439 items (the sum of the probe counts), under 10 s, 0 failures.
  - Run 2: 0 changes, 14–16 of 20 answering 304 (16 send ETag or Last-Modified), and the GitHub Status page possibly "changed" because of live timestamps.
- **Result:**

  | Run                  | Created | Time  | Requests                      | Page answers      | Downloaded | Outcomes     |
  | -------------------- | ------- | ----- | ----------------------------- | ----------------- | ---------- | ------------ |
  | 1                    | 1,439   | 7.2 s | 39 (19 robots.txt + 20 pages) | 20 × 200          | 4.9 MB     | 20 stored    |
  | 2                    | 0       | 1.3 s | 20 (robots.txt cached)        | 15 × 304, 5 × 200 | 1.5 MB     | 20 unchanged |
  | 3 (CLI, new process) | 0       | 2.2 s | robots.txt fetched again      |                   |            |              |
  - Source `healthy`, 0 failures, 20 `crawl_pages` rows.
  - 1,438 posts, all with a link and a date; 1 page. The longest bodies are capped at exactly 20,480 characters.
  - The smallest gap between two requests to the same host was 999 ms (see below).
- **Why they differ:**
  - Run 1 matched the prediction exactly, because the probe had just counted the same feeds.
  - Run 2: 15 of the 16 URLs that have validators answered 304. nodejs.org, go.dev, blog.github.com and blog.cloudflare.com send no validators, so they always come back in full. All 5 full downloads produced the same extracted text, so the fingerprint marked them unchanged and nothing was written. The 1.5 MB still downloaded is almost all theirs.
  - I first assumed the remaining 200 was Kubernetes. A fourth instrumented run (14 × 304, 6 × 200, still 0 changes) showed otherwise: www.docker.com and one of the githubstatus.com URLs sometimes answer 200 even when sent a matching validator; why is not checked yet (a CDN edge that ignores the validator is a likely cause). Kubernetes answered 304.
  - The GitHub Status page was unchanged after all: its visible text didn't move in two minutes.
  - Run 3 was slower than run 2 because a new process starts with an empty robots.txt cache.
- **Decision:**
  - Conditional requests plus the fingerprint keep an idle crawl cheap: 20 requests, 1.3 s, no writes. Every 15 minutes that is about 80 requests an hour, spread over 20 hosts.
  - Feeds without validators still cost a full download every run. That is acceptable at this size; if one grows, drop it or crawl it less often.
  - nodejs.org stores 1,079 posts and its guids end in a timestamp query (`?1796212800000`). If those change when the site rebuilds, the posts will come back as new items. Watch the item count on later runs.
  - **999 ms gap:** Node timers can fire about 1 ms early, and the pacer slept once without checking the clock again. Harmless, but the rule is "at most 1 request per second", so the pacer will re-check after sleeping (separate fix).

### 2026-12-07 · Chaos suite: kill, restart, provider errors, duplicate webhooks

- **Question:** when things fail mid-sync, is every item still stored exactly once, and does the hub recover on its own?
- **Setup:**
  - `make chaos`, local compose only. The real worker runs as its own process from the build. GitHub is a local fake serving invented issues (5,000 over 50 pages, 40 ms per page), and the real Go intake takes the webhooks.
  - Cases:
    1. `kill -9` the worker at about 2,000 items stored, then start a new one.
    2. `docker compose restart postgres` at about 2,000 items, with the worker left running.
    3. The fake answers 502 twice, then later a 429 with `Retry-After: 2`.
    4. The same signed delivery is sent to the intake 10 times at once.
- **Prediction** (written before running, by the agent):
  - Cases 3 and 4 pass as built.
  - Case 1 stalls: the killed worker never marks its job failed, so the job stays locked for its 15-minute expiry and nothing syncs that source meanwhile.
  - Case 2 recovers once the database is back.
- **Result** (3 runs in a row after the fixes below, about 2 minutes each):

  | Case                 | Items | Distinct | Created | Recovery                                    |
  | -------------------- | ----- | -------- | ------- | ------------------------------------------- |
  | 1 kill -9 mid-sync   | 5,000 | 5,000    | 5,000   | 47–51 s after the kill, job retried once    |
  | 2 database restart   | 5,000 | 5,000    | 5,000   | 57–64 s after the restart, worker stayed up |
  | 3 provider errors    | 250   | 250      | 250     | 6 requests, 4.0 s, no job retry             |
  | 4 duplicate webhooks | 30    | 30       | 30      | 10 deliveries → 1 inbox row → 1 sync job    |
- **Why they differ:**
  - Case 1 failed as predicted (nothing finished within 4 minutes). Fixed: sync jobs now send a heartbeat every 15 s, and the queue checks for silent jobs every 15 s instead of every 60 s, so a dead worker's job is retried within about a minute.
  - Case 2 was not predicted to fail, but it did in 3 runs out of 3: stuck at 2,300–2,900 items. I first guessed a hang. The worker's log showed a crash instead. A restart sends every session "terminating connection due to administrator command"; a connection the worker had checked out (between two statements of a page's transaction) had no error listener, so Node exited. With the only worker dead, nobody was left to retry the job. Fixed: every pool connection now gets an error listener, so a dead one is logged and discarded. The earlier fix only covered idle connections.
  - Case 3 first counted requests only. Breaking the client's retries still gave 6 requests, because the queue retried the whole job instead. The case now also requires the job to finish without a queue retry.
- **Decision:**
  - Recovery after a dead worker or a database restart takes about a minute, which is fine at a 15-minute schedule.
  - `make chaos` runs nightly in CI and on pull requests labelled `chaos`.

### 2026-12-08 · Search under load

- **Question:** does word search stay under 150 ms at the 95th percentile at 20 requests a second over 10,000 items?
- **Setup:**
  - `make load`, local compose only. The script creates its own database and fills it with 10,000 invented issues (6-word titles, 80-word bodies). Their words come from an 80-word vocabulary where the first words are common and the last are rare, as in real issues.
  - It serves the real API from the build, warms it with one request per key, then runs autocannon at 20 requests a second for 60 s on `/v1/search` (limit 20). Ten queries rotate: one common word, mid and rare words, two-word queries, and a word in no item.
  - The API allows 120 requests a minute per key, so requests rotate over 20 keys (60 a minute each). The rate limiter stays on, and every request still authenticates.
- **Prediction** (written before running, by the agent):
  - All 1,200 requests return 200.
  - p50 about 20 ms, p95 about 45 ms, p99 about 70 ms: under the 150 ms target.
  - The slowest requests are the common words. "sync" is in nearly every item, so Postgres ranks all 10,000 matches before keeping the top 20. The GIN index finds matches fast but doesn't help with ranking. The empty query is the fastest.
- **Result** (2 runs; Apple M4, 10 cores, Postgres 16.16 in Docker, Node 22.23.5):

  | Run | Requests | Status  | p50     | p95     | p99     | Max      |
  | --- | -------- | ------- | ------- | ------- | ------- | -------- |
  | 1   | 1,200    | all 200 | 24.9 ms | 46.5 ms | 53.7 ms | 62.7 ms  |
  | 2   | 1,211    | all 200 | 25.5 ms | 49.4 ms | 81.1 ms | 101.0 ms |

  Each query alone (30 requests each, no other load), median: "sync" (10,000 matches) 10.8 ms, "webhook timeout" (7,513) 12.9 ms, "calendar" (9,218) 8.2 ms, "vacuum checkpoint" (425) 5.4 ms, "kangaroo" (0) 4.6 ms.
- **Why they differ:**
  - The percentiles came in close to the prediction, but the reason was only half right. Common words are slower, as predicted: ranking 10,000 matches takes about 6 ms more than finding none. But every query alone is far faster than the 25 ms median under load.
  - The gap is queueing. autocannon paces each of its 10 connections by sending that second's 2 requests at the start of the second, so about 20 requests land together every second. They wait for each other in Node and in the 10-connection pool. Evenly spaced traffic would sit closer to the single-query times, so this burst pattern is the harder case.
  - About 4.6 ms of every request is fixed cost even with no match: the key lookup and its last-used update, the rate limiter and the JSON envelope.
  - Run 2 drew 1,211 requests because autocannon lets the last second's burst finish.
- **Decision:**
  - The p95 meets the 150 ms target with about 3× headroom locally. The free hosted tier has less CPU and a network hop to the database, so its time will be higher. It is not load-tested there: load tests never run against production.
  - No index or query change is needed now. If search slows as data grows, the first thing to try is ranking fewer matches, for example a cap before `ts_rank_cd`.
