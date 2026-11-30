.DEFAULT_GOAL := help
.PHONY: help setup check lint typecheck test test-unit test-int audit db-up db-down

help: ## List targets
	@grep -E '^[a-zA-Z0-9_%-]+:.*## ' $(MAKEFILE_LIST) | awk 'BEGIN {FS = ":.*## "}; {printf "  %-12s %s\n", $$1, $$2}'

setup: ## Install exact dependencies from the lockfile
	pnpm install --frozen-lockfile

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

db-up: ## Start local Postgres and wait until healthy
	docker compose up -d --wait postgres

db-down: ## Stop local Postgres (data volume kept)
	docker compose down

audit: ## Fail on high-severity advisories in production deps
	pnpm audit --prod --audit-level high
