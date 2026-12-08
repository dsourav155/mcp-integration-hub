.DEFAULT_GOAL := help
DATABASE_URL ?= postgres://hub:hub@127.0.0.1:5432/hub
export DATABASE_URL
.PHONY: help setup check chaos load lint typecheck test test-unit test-int audit db-up db-down migrate migrate-down migrate-prod backup smoke build cli start go-test go-vet go-lint go-vuln go-run
# Pinned Go tools, run without a global install.
STATICCHECK := honnef.co/go/tools/cmd/staticcheck@v0.8.2
GOVULNCHECK := golang.org/x/vuln/cmd/govulncheck@v1.10.0

help: ## List targets
	@grep -E '^[a-zA-Z0-9_%-]+:.*## ' $(MAKEFILE_LIST) | awk 'BEGIN {FS = ":.*## "}; {printf "  %-12s %s\n", $$1, $$2}'

setup: ## Install exact dependencies and enable the secret-scanning commit hook
	pnpm install --frozen-lockfile
	git config core.hooksPath .githooks

lint: ## Lint and format check (Biome)
	pnpm biome ci .

typecheck: ## Type-check without emitting files
	pnpm tsc --noEmit

test-unit: ## Unit tests
	pnpm vitest run tests/unit

test-int: ## Integration tests (needs make db-up)
	pnpm vitest run tests/integration --passWithNoTests

test: test-unit test-int ## All tests

test-p%: ## Tests for one phase, e.g. make test-p0
	pnpm vitest run p$*-

check: ## Regression gate: lint, typecheck, tests listed in tests/DONE
	./scripts/check.sh

chaos: ## Kill a worker mid-sync, restart the database, fail the provider, repeat webhooks (local only)
	./scripts/chaos.sh

load: build ## Load-test search: 20 requests/s for 60 s over 10,000 items, p50/p95/p99 (local only)
	docker compose up -d --wait postgres
	node scripts/load.mjs

db-up: ## Start local Postgres and wait until healthy
	docker compose up -d --wait postgres

db-down: ## Stop local Postgres (data volume kept)
	docker compose down

build: ## Compile src/ to dist/
	rm -rf dist
	pnpm tsc -p tsconfig.build.json

cli: build ## Run the CLI, e.g. make cli ARGS="dead list"
	node dist/cli.js $(ARGS)

start: build ## Run the service with the roles in HUB_ROLES (Ctrl-C stops it)
	node --import ./dist/obs/register.js dist/main.js

migrate: ## Apply pending migrations to DATABASE_URL (default: local Postgres)
	pnpm node-pg-migrate up -m migrations

migrate-prod: ## Apply pending migrations to production (DATABASE_URL from your shell; asks first)
	node scripts/migrate-prod.mjs

backup: ## Encrypted pg_dump of DATABASE_URL (from your shell) to ~/hub-backups
	./scripts/backup.sh

smoke: ## Smoke-test a deployment: make smoke URL=<hub> INGRESS_URL=<intake> (HUB_SMOKE_KEY, WEBHOOK_TEST_SECRET from your shell)
	HUB_URL=$(URL) node scripts/smoke.mjs

migrate-down: ## Roll back the last migration (local database only)
	@case "$$DATABASE_URL" in *@127.0.0.1:*|*@localhost:*) ;; \
	  *) echo 'migrate-down only runs against a local database'; exit 1 ;; esac
	pnpm node-pg-migrate down -m migrations

audit: ## Dependency advisories (npm high+, Go) and a secret scan of the full git history
	pnpm audit --prod --audit-level high
	cd ingress && go run $(GOVULNCHECK) ./...
	gitleaks git . --redact --no-banner

go-test: ## Go intake tests (with the race detector, as in CI)
	cd ingress && go test -race ./...

go-vet: ## Go intake vet
	cd ingress && go vet ./...

go-lint: ## Go intake lint (staticcheck)
	cd ingress && go run $(STATICCHECK) ./...

go-vuln: ## Known vulnerabilities in the Go intake and its dependencies
	cd ingress && go run $(GOVULNCHECK) ./...

go-run: ## Run the Go intake locally on 127.0.0.1:8081 (Ctrl-C stops it)
	cd ingress && go run .
