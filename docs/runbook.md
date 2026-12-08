# Runbook

What to do when something goes wrong, one section per kind of incident. Every incident follows the same order:

1. **Contain:** stop the damage first (revoke, disable, stop the worker).
2. **Assess:** what happened and what it touched, from `/ready`, the status page, `/metrics`, the logs and the audit log.
3. **Fix:** the smallest change that restores service.
4. **Verify:** prove it works again, with the checks given in each section.
5. **Postmortem** within 48 hours, from [`postmortems/TEMPLATE.md`](postmortems/TEMPLATE.md).

## Before you start

- CLI commands below run from a checkout with `make cli ARGS="…"`, which builds first. They act on the database in `DATABASE_URL` with the keys in `HUB_ENCRYPTION_KEYS`. Use the environment of the deployment that has the incident, and double-check `DATABASE_URL` before any command that changes data.
- SQL below runs in `psql "$DATABASE_URL"`, in the database provider's SQL editor, or locally with `docker compose exec postgres psql -U hub hub`. Find ids with:

  ```sql
  SELECT id, workspace_id, kind, status, last_error FROM sources ORDER BY created_at;
  ```

- Where to look:

  | Signal                   | Where                                                                                |
  | ------------------------ | ------------------------------------------------------------------------------------ |
  | Up and serving           | `GET /health` (process) and `GET /ready` (database and queue)                        |
  | Source state at a glance | the status page at `/`: sources by kind and status, queue depth, dead jobs           |
  | Numbers over time        | `GET /metrics` (names below)                                                         |
  | What happened            | JSON logs; messages quoted below                                                     |
  | Who did what             | `SELECT at, actor, action, target, result FROM audit_log ORDER BY at DESC LIMIT 50;` |

- Metrics used below: `hub_jobs_total{queue,state}`, `hub_dead_letters{queue}`, `hub_queue_depth{queue}`, `hub_provider_rate_limited_total{provider}`, `hub_http_requests_total{host,status}`, `hub_sync_duration_seconds`.
- **To stop all syncing** without taking the API down, restart the service with `HUB_ROLES=api,mcp` (no `worker`). Queued jobs wait and nothing is lost. Put `worker` back to resume.

## Provider outage

GitHub, Google or a crawled site is down or returning errors.

- **Signs:** `hub_http_requests_total` shows 5xx or `error` for one host. Logs show `"sync failed"`, and that kind's sources turn `failing` on the status page. `/ready` stays 200, because the hub itself is fine.
- **Contain:** usually nothing to do. Each request retries 502/503/504 up to 3 times, each sync job retries 5 times with growing delays, and the schedule tries again every 15 minutes. For a crawled site, the circuit opens after 3 failures and the other sites keep syncing.
- **Assess:** check the provider's status page. Confirm that only one host is failing in `hub_http_requests_total`; if every host fails, suspect the network or DNS instead.
- **Fix:** wait. If the outage outlasts the job retries (about 5 minutes), those jobs go to the dead-letter queue (see [Dead-letter pile-up](#dead-letter-pile-up)).
- **Verify:** the next scheduled sync logs `"sync finished"` and the source returns to `healthy`. Syncs resume from the saved cursor; items are upserted, so nothing is duplicated.

## Rate-limit storm

A provider keeps answering 429 or 403 with a rate-limit reset.

- **Signs:** `hub_provider_rate_limited_total` keeps rising, logs show `"sync paused by rate limit"` with a `retryAt`, and `hub_queue_depth` grows.
- **Contain:** a rate-limited sync is re-queued for the reset time, so it doesn't spin. GitHub syncs also stop on their own when fewer than 50 requests remain. If something keeps creating jobs (a loop of manual syncs or webhooks), stop syncing (see above).
- **Assess:**
  - Who is asking? Look for `sync.requested` rows in the audit log, grouped by actor:

    ```sql
    SELECT actor, count(*) FROM audit_log
    WHERE action = 'sync.requested' AND at > now() - interval '1 hour'
    GROUP BY actor ORDER BY 2 DESC;
    ```

  - Remember that a GitHub token's limit (5,000 requests an hour) is shared with anything else using the same token.
- **Fix:** remove the cause. Revoke an API key that is hammering `POST /v1/sources/:id/sync` (`make cli ARGS="key revoke <prefix>"`), use a token that isn't shared, or reduce the repos per source.
- **Verify:** `hub_provider_rate_limited_total` stops rising, and the paused syncs run at their `retryAt` and log `"sync finished"`.

## Dead-letter pile-up

Jobs that failed every retry are piling up.

- **Signs:** `hub_dead_letters` above 0 and rising; the status page's queue table shows dead jobs; `hub_jobs_total{state="failed"}` rising.
- **Contain:** if the same failure keeps repeating, stop syncing (see above) so it doesn't keep adding dead jobs.
- **Assess:**

  ```sh
  make cli ARGS="dead list"
  ```

  Each line shows the job id, its queue and its data (which source, and why it was queued). Group them by source and queue: one cause usually explains them all. The `"sync failed"` log lines for those sources give the error name.
- **Fix:** fix the cause first (a bug fix, a reconnected source, a provider that's back). Replaying before that only sends the jobs back to the dead-letter queue.
- **Replay** each job once the cause is fixed:

  ```sh
  make cli ARGS="dead replay <job-id>"
  ```

  Every replay writes a `dead.replayed` audit row. Replaying is safe: syncs upsert by natural key, so a replayed job never duplicates items.
- **Verify:** `dead list` is empty, `hub_dead_letters` is back to 0, and the replayed syncs log `"sync finished"`.

## Leaked key or token

A secret has been pasted somewhere public, committed or shared. **Revoke first, then clean up.** Assume the secret has been used from the moment it leaked.

| Secret                | Revoke                                                                                                                      | Then                                                                                                                                                                                                                                                                                                   |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Hub API key (`hub_…`) | `make cli ARGS="key revoke <prefix>"`; its next request gets 401                                                            | `make cli ARGS="key create <workspace> --scopes …"`, then update the client that used it                                                                                                                                                                                                               |
| GitHub token          | delete it at GitHub → Settings → Developer settings → Personal access tokens                                                | create a fine-grained token: "Only select repositories" with the source's repos (`SELECT settings FROM sources WHERE id = '<source-id>';`), Issues: read-only, nothing else. Then `make cli ARGS="source reconnect <source-id> --workspace <workspace-id>"` (hidden prompt). The source keeps its data |
| Google consent        | remove the app at myaccount.google.com → Security → Third-party connections                                                 | `make cli ARGS="connect google --workspace <workspace-id>"` and open the printed link                                                                                                                                                                                                                  |
| Webhook secret        | generate a new one and set it in the GitHub webhook settings and in `GITHUB_WEBHOOK_SECRET` for the intake at the same time | deliveries signed with the old secret now get 401; redeliver any missed ones from GitHub's webhook page                                                                                                                                                                                                |
| Encryption key        | add a new key **first** in `HUB_ENCRYPTION_KEYS` (`new:…,old:…`) and restart                                                | `make cli ARGS="rotate-credentials"`, then remove the old key and restart                                                                                                                                                                                                                              |
| Database password     | reset it in the database provider's dashboard                                                                               | update `DATABASE_URL` everywhere and restart                                                                                                                                                                                                                                                           |

- **Assess:** what the secret could reach and whether it was used.
  - Audit log rows for the key's prefix as actor: `SELECT at, action, target, result FROM audit_log WHERE actor = '<prefix>' ORDER BY at;`
  - `auth.failed` rows after the revoke show who is still trying.
  - For GitHub tokens, the token's security log on GitHub.
- **Clean up:** if the secret reached git, rewriting history doesn't un-leak it, because it was already public. The revoke is what protects you. Remove it from the current files so it isn't copied again, and run `make audit` (gitleaks) before the next push.
- **Verify:** the old secret is refused (401 from the hub or the provider), and the new one works: one successful request or sync.

## Database full

The database has reached its storage limit.

- **Signs:** writes fail while reads still work. Syncs log `"sync failed"` and sources turn `failing`. The provider's dashboard shows storage at its limit. `/ready` may stay 200, because its check only reads.
- **Contain:** stop syncing (see above) so jobs don't fail and pile up while you work.
- **Assess:** what is taking the space.

  ```sql
  SELECT pg_size_pretty(pg_database_size(current_database()));
  SELECT relid::regclass AS table, pg_size_pretty(pg_total_relation_size(relid)) AS size
  FROM pg_catalog.pg_statio_user_tables ORDER BY pg_total_relation_size(relid) DESC LIMIT 10;
  ```

- **Fix:** free space where it is safe.
  - A source that isn't needed: `make cli ARGS="source delete <id> --workspace <id> --yes"` removes it with all its items and changes in one transaction. It can't be undone.
  - A crawl that grew too big: shorten `config/crawl-allowlist.json`, then delete and re-add the crawl source.
  - Never delete rows from `audit_log` (it is append-only by design), and never delete from the `pgboss` schema by hand.
  - If the data is all needed, the hub has outgrown the free plan, and that needs a decision before anything is paid for.
- **Verify:** the database size is below the limit with room to spare, then restart with `worker` and see one sync log `"sync finished"`.

## Bad deploy

A new release breaks something that worked.

- **Signs:** `/ready` fails, errors in the logs, or the smoke test fails right after a deploy.
- **Contain:** roll back at once; debug afterwards.
  1. List releases: `git tag --sort=-creatordate | head`.
  2. Deploy the previous tag the same way releases are deployed.
  3. Migrations only ever add (columns, tables, indexes), so the previous version runs against the newer schema. **Never run a down migration against production.**
- **Assess:** compare the two tags (`git diff <previous>..<bad> --stat`) and reproduce the failure locally against compose Postgres.
- **Fix:** fix it on a branch, with a test that fails before the fix, then release a new tag. Don't re-deploy the bad tag.
- **Verify:** run the smoke test against the deployment (`make smoke URL=<hub> INGRESS_URL=<intake>` with `HUB_SMOKE_KEY` and `WEBHOOK_TEST_SECRET` set in your shell, or the `smoke` workflow from the Actions tab), and see one sync per source kind log `"sync finished"`.

## Production migrations and backups

Routine tasks against the production database, not incidents. Both read `DATABASE_URL` from your shell. Use the **direct** connection string (the host without `-pooler`) with `sslmode=require`; the commands refuse anything else. To keep the URL out of your shell history, enter it at a hidden prompt:

```sh
read -rs DATABASE_URL && export DATABASE_URL
```

- **Migrations:** `make migrate-prod` lists the pending migrations, asks you to type the database host, then applies them. Typing anything else applies nothing. It holds an advisory lock, so a second run at the same time (or the service starting) fails instead of migrating twice. There is no production down migration. The service also applies pending migrations when it starts, with the same lock; running `make migrate-prod` first lets you see what will run.
- **Backups:** the provider keeps point-in-time history for the window its free plan allows. On top of that, take a weekly encrypted dump:

  ```sh
  make backup
  ```

  It needs Docker and gpg. `pg_dump` (Postgres 16, the same image as local development and CI; the production database runs 16 too, because `pg_dump` refuses a newer server) streams straight into `gpg --symmetric` (AES-256), so no unencrypted copy is written. gpg asks for a passphrase: keep it in your password manager, because the file can't be restored without it. The file goes to `~/hub-backups/hub-<UTC time>.dump.gpg` (or `BACKUP_DIR`), outside the repository, readable only by you. If the dump fails, no file is left behind. Keep a second copy somewhere else; it is encrypted, so any storage will do.

### Restore from a backup

Prefer the provider's point-in-time restore while the damage is inside its history window (6 hours on the free plan); use a backup for anything older. Always restore into a **new branch and an empty database**, never over production, then check it before pointing anything at it.

1. Create the target (the Neon CLI; any empty Postgres 16 database works):

   ```sh
   neon branches create --project-id <project> --name restore-<date> --parent main
   neon databases create --project-id <project> --branch restore-<date> --name hub_restore --owner-name hub
   export RESTORE_URL=$(neon connection-string restore-<date> --project-id <project> --database-name hub_restore --role-name hub)
   ```

2. Decrypt and restore. gpg asks for the backup passphrase on the terminal; the plaintext only ever streams through the pipe. `--exit-on-error` stops at the first problem instead of leaving a half-restored database that looks fine.

   ```sh
   export GPG_TTY=$(tty)
   IMG=postgres:16@sha256:ce81150802644ddfac1db4da9e63be6f2a3818aa6ee98a7a28838aeea65dc37a
   R='exec pg_restore --no-owner --no-privileges --exit-on-error --dbname="$RESTORE_URL"'
   time (gpg --decrypt ~/hub-backups/<file>.dump.gpg | docker run --rm -i -e RESTORE_URL $IMG sh -c "$R")
   ```

3. Check it: run this on the source (if it still exists) and on the restored database and compare. Every table should be present with the expected number of rows.

   ```sql
   SELECT table_schema || '.' || table_name AS "table",
          (xpath('/row/n/text()', query_to_xml(format('SELECT count(*) AS n FROM %I.%I', table_schema, table_name), false, true, '')))[1]::text::bigint AS "rows"
   FROM information_schema.tables
   WHERE table_type = 'BASE TABLE' AND table_schema IN ('public', 'pgboss')
   ORDER BY 1;
   ```

4. To serve from it: set `DATABASE_URL` on both services to the restored database's direct connection string, deploy, and run the smoke test. Delete drill branches when done (`neon branches delete restore-<date> --project-id <project>`).

**Drill record**

| Date       | Backup                                         | Restore time                                                                                                                                                                                                | Result                                                                                                                                                                           |
| ---------- | ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 2026-12-08 | 16 KB (`make backup` of production, 19:07 UTC) | 1 min 08 s wall clock including typing the passphrase; 0.2 s of CPU. Most of it is round trips to the database region (~270 ms each from the laptop used). The same restore into local Postgres took 0.9 s. | All 26 tables present with the same row counts as production two minutes after the backup; content checksums of workspaces, API keys, audit log, inbox and migrations identical. |
