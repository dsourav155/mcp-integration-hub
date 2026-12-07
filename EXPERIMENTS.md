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
