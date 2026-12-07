#!/usr/bin/env bash
# Chaos suite: kills a worker mid-sync, restarts the database mid-sync, makes
# the provider fail and sends duplicate webhooks, then checks every issue was
# stored exactly once. Local only: it restarts the compose Postgres.
set -euo pipefail

cd "$(dirname "$0")/.."

admin_url="${TEST_DATABASE_URL:-postgres://hub:hub@127.0.0.1:5432/hub}"
case "$admin_url" in
*@127.0.0.1:* | *@localhost:*) ;;
*)
	echo "the chaos suite only runs against the local database" >&2
	exit 1
	;;
esac

step() { echo "==> $(date +%H:%M:%S) $*"; }

step "local Postgres"
docker compose up -d --wait postgres
step "build"
rm -rf dist
pnpm exec tsc -p tsconfig.build.json
step "chaos cases"
report="$(mktemp)"
trap 'rm -f "$report"' EXIT
status=0
CHAOS_REPORT="$report" pnpm exec vitest run --config vitest.chaos.config.ts "$@" || status=$?
echo
step "chaos results"
cat "$report"
exit "$status"
