#!/usr/bin/env bash
# Encrypted backup of the database in DATABASE_URL (set in your own shell).
# pg_dump runs in the same Postgres 16 image as local development and its
# output goes straight into gpg, so no unencrypted copy touches the disk.
# gpg asks for a passphrase; keep it in your password manager, because the
# file can't be restored without it.
# Writes $BACKUP_DIR/hub-<UTC time>.dump.gpg (default ~/hub-backups, outside
# the repository so a dump is never committed). Usage: make backup
set -euo pipefail

PG_IMAGE=postgres:16@sha256:ce81150802644ddfac1db4da9e63be6f2a3818aa6ee98a7a28838aeea65dc37a
BACKUP_DIR=${BACKUP_DIR:-$HOME/hub-backups}

fail() {
	echo "$1" >&2
	exit 1
}

[ -n "${DATABASE_URL:-}" ] || fail "set DATABASE_URL in your shell to the database to back up"
case "$DATABASE_URL" in
postgres://*@* | postgresql://*@*) ;;
*) fail "DATABASE_URL is not a URL" ;;
esac
# Neon's URLs also carry channel_binding=require, which detects an
# interceptor between pg_dump and the database even though the image has
# no CA bundle to verify the certificate with.
case "$DATABASE_URL" in
*[?\&]sslmode=require* | *[?\&]sslmode=verify-full*) ;;
*) fail "DATABASE_URL needs sslmode=require: the database is reached over TLS only" ;;
esac
case "$DATABASE_URL" in
*-pooler.*) fail "use the direct connection string (the host without -pooler)" ;;
esac

umask 077
mkdir -p "$BACKUP_DIR"
# gpg's stdin is the dump, so it must be told which terminal to ask for the
# passphrase on; without this it fails with "Inappropriate ioctl for device".
GPG_TTY=${GPG_TTY:-$(tty 2>/dev/null || true)}
export GPG_TTY
out="$BACKUP_DIR/hub-$(date -u +%Y%m%dT%H%M%SZ).dump.gpg"
# A failed dump must not leave a file that looks like a good backup.
trap 'rm -f "$out"' ERR INT TERM

# The URL reaches the container as an environment variable, so it never
# appears in a process list.
docker run --rm -e DATABASE_URL "$PG_IMAGE" \
	sh -c 'exec pg_dump --format=custom --no-owner --no-privileges --dbname="$DATABASE_URL"' |
	gpg --symmetric --cipher-algo AES256 --output "$out"

trap - ERR INT TERM
echo "backup written to $out ($(du -h "$out" | cut -f1))"
