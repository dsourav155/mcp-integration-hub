#!/usr/bin/env bash
# Regression gate: lint, typecheck, then every test file listed in tests/DONE.
# A test file joins tests/DONE once it ships; from then on it must stay green.
set -euo pipefail

cd "$(dirname "$0")/.."
done_file="${DONE_FILE:-tests/DONE}"

echo "==> lint"
pnpm exec biome ci .

echo "==> typecheck"
pnpm exec tsc --noEmit

echo "==> tests listed in ${done_file}"
if [[ ! -f "$done_file" ]]; then
	echo "missing ${done_file}" >&2
	exit 1
fi

tests=()
while IFS= read -r line || [[ -n "$line" ]]; do
	line="${line%%#*}"
	line="${line//[[:space:]]/}"
	[[ -z "$line" ]] && continue
	if [[ ! -f "$line" ]]; then
		echo "listed in ${done_file} but missing: ${line}" >&2
		exit 1
	fi
	tests+=("$line")
done <"$done_file"

if [[ ${#tests[@]} -eq 0 ]]; then
	echo "no tests listed yet"
else
	pnpm exec vitest run "${tests[@]}"
fi

if [[ -d ingress ]]; then
	echo "==> go (ingress)"
	(
		cd ingress
		unformatted="$(gofmt -l .)"
		if [[ -n "$unformatted" ]]; then
			echo "gofmt needed: ${unformatted}" >&2
			exit 1
		fi
		go vet ./...
		go run honnef.co/go/tools/cmd/staticcheck@v0.8.2 ./...
		go test ./...
	)
fi

echo "==> check passed"
