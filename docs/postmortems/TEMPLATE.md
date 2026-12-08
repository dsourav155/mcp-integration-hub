# Postmortem: <short title>

Write it within 48 hours of the end of the incident. Blameless: describe what the system and the process allowed, not who made a mistake. Copy this file to `YYYY-MM-DD-<slug>.md`.

- **Date:** YYYY-MM-DD
- **Duration:** from first impact to full recovery (and from detection to recovery)
- **Severity:** high (data lost, exposed or wrong; service down) · medium (a source or feature down, data delayed) · low (degraded, no user impact)
- **Kind:** provider outage · rate-limit storm · dead-letter pile-up · leaked key · database full · bad deploy · other
- **Drill or real:** drill / real

## Summary

Two or three sentences: what broke, who or what was affected, and how it was fixed.

## Impact

- What stopped working, and for how long.
- Data: delayed, lost, duplicated or exposed? Give counts from the database, not estimates.
- Secrets: was any secret exposed, and for how long before it was revoked?

## Timeline (UTC)

| Time  | Event                                       |
| ----- | ------------------------------------------- |
| hh:mm | First impact                                |
| hh:mm | Detected (how: alert, status page, user, …) |
| hh:mm | Contained                                   |
| hh:mm | Fixed                                       |
| hh:mm | Verified                                    |

## Detection

How it was noticed, how long that took, and what would have caught it sooner.

## Root cause

What happened and why, down to the cause that, once fixed, stops it from happening again. Quote log lines, metrics and audit rows (never secrets or content).

## What went well

## What went badly

## Where the runbook was wrong or missing

Steps that didn't work as written, and what was changed in `docs/runbook.md`.

## Action items

| Action | Kind (prevent, detect, mitigate) | Due | Done |
| ------ | -------------------------------- | --- | ---- |
|        |                                  |     |      |
