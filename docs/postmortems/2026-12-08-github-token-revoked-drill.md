# Postmortem: GitHub token revoked (drill)

- **Date:** 2026-12-08
- **Duration:** about 3.5 minutes from the token being deleted to the source syncing again; the hub detected it on the first sync after the delete.
- **Severity:** medium (one source stopped syncing; no data lost or exposed)
- **Kind:** leaked key (drill: the token was revoked as if it had leaked)
- **Drill or real:** drill, run on the local deployment with the owner's real GitHub account

## Summary

The GitHub token the hub uses was deleted on GitHub, as the first step of handling a leaked token. The next sync got a 401, and the hub marked the source as needing a reconnect without retrying. A new read-only token was created and given to the existing source with `cli source reconnect`. The next sync succeeded with every item kept. Writing the runbook before the drill showed that this recovery path didn't exist: the only way to give the source a new token was to delete it with all its data. The command was added before the drill.

## Impact

- The GitHub source stopped syncing for about 3.5 minutes. The other sources (calendar, crawl) were unaffected.
- Data: none lost, duplicated or exposed. The source had 2 items before and 2 distinct items after; the sync after the reconnect reported 0 created, 0 updated, 0 deleted.
- Secrets: the old token was deleted at GitHub, so it can't be used anywhere. The new token was typed into a hidden prompt and never appeared in logs, chat or the audit log.

## Timeline (UTC)

| Time     | Event                                                                                                                |
| -------- | -------------------------------------------------------------------------------------------------------------------- |
| ~14:44   | Token deleted on GitHub (start of impact)                                                                            |
| 14:44:56 | First sync after the delete gets 401; source set to `needs_reconnect`, audit row `source.needs_reconnect` (detected) |
| 14:45:27 | A second manual sync fails the same way, with no retry ("GitHub rejected the token (401); reconnect the source")     |
| ~14:47   | New fine-grained token created: the source's 3 repos only, Issues read-only                                          |
| 14:48:01 | `cli source reconnect`: new token stored, status `new`, audit row `source.connected` (fixed)                         |
| 14:48:21 | Sync succeeds in 1.9 s; source `healthy`, 2 items, 2 distinct (verified)                                             |

## Detection

The first sync after the delete detected it, and the status, error and audit row were all correct and specific. But nothing told the owner. Locally, the drill was watched by hand. Deployed, a source in `needs_reconnect` shows only on the status page and in `GET /v1/sources`. Scheduled syncs skip it, so no further errors appear, and it could stay broken unnoticed until someone looks.

## Root cause

A drill, so the cause was deliberate. The finding is in the recovery path: GitHub sources had no way to take a new token. `source add github` refuses a second source for the same account, and `source delete` removes all items and history. The calendar has reconnected in place since it was built (the consent callback reuses its source); GitHub's token-based setup never got the equivalent. The runbook couldn't be written as executable steps until `cli source reconnect` was added.

## What went well

- 401 is treated as permanent: one failure, a clear message, no retry loop against GitHub with a dead token.
- The status, `last_error` and audit rows told the whole story without reading logs.
- Reconnecting kept the items, cursor and history. The next sync was incremental and changed nothing.
- The new token was scoped tighter than "the same as before": 3 named repos, Issues read-only.

## What went badly

- Before this drill, recovering from a leaked GitHub token meant deleting the source and its history.
- No alert reaches the owner when a source needs a reconnect.
- The first failing sync at 14:44:56 wasn't recorded by hand, so who ran it isn't known; the timeline relies on the audit log.

## Where the runbook was wrong or missing

- "Create a new one with the same read-only access" didn't say which access. The row now names the setting ("Only select repositories", the source's repos, Issues read-only) and the SQL to look up the repos.
- The token row needed a reconnect command that didn't exist; it was added before the drill (see root cause).

## Action items

| Action                                                                                             | Kind     | Due        | Done |
| -------------------------------------------------------------------------------------------------- | -------- | ---------- | ---- |
| Add `cli source reconnect` so a GitHub source takes a new token and keeps its data                 | mitigate | 2026-12-08 | yes  |
| Name the exact token scope in the runbook's GitHub token row                                       | mitigate | 2026-12-08 | yes  |
| Make the daily smoke check fail when any source is in `needs_reconnect`, so it emails the owner    | detect   | at deploy  | no   |
| Note the time of every manual step during drills, so the timeline doesn't depend on reconstruction | process  | next drill | no   |
