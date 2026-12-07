package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// testDB creates a throwaway database with the hub's schema, built from the
// same migration files the hub runs, and drops it when the test ends.
func testDB(t *testing.T) *pgxpool.Pool {
	t.Helper()
	ctx := context.Background()
	admin := os.Getenv("TEST_DATABASE_URL")
	if admin == "" {
		admin = "postgres://hub:hub@127.0.0.1:5432/hub"
	}
	suffix := make([]byte, 4)
	_, _ = rand.Read(suffix)
	name := "ingress_test_" + hex.EncodeToString(suffix)

	conn, err := pgx.Connect(ctx, admin)
	if err != nil {
		t.Fatalf("connect (is the compose database up? make db-up): %v", err)
	}
	if _, err := conn.Exec(ctx, "CREATE DATABASE "+name); err != nil {
		t.Fatalf("create database: %v", err)
	}
	t.Cleanup(func() {
		_, _ = conn.Exec(context.Background(), "DROP DATABASE IF EXISTS "+name+" WITH (FORCE)")
		_ = conn.Close(context.Background())
	})

	cfg, err := pgxpool.ParseConfig(admin)
	if err != nil {
		t.Fatal(err)
	}
	cfg.ConnConfig.Database = name
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	files, _ := filepath.Glob("../migrations/*.sql")
	sort.Strings(files)
	if len(files) == 0 {
		t.Fatal("no migrations found")
	}
	for _, f := range files {
		sql, err := os.ReadFile(f)
		if err != nil {
			t.Fatal(err)
		}
		up, _, _ := strings.Cut(string(sql), "-- Down Migration")
		if _, err := pool.Exec(ctx, up); err != nil {
			t.Fatalf("%s: %v", f, err)
		}
	}
	return pool
}

func TestSameDeliveryStoredOnce(t *testing.T) {
	pool := testDB(t)
	ctx := context.Background()
	d := &delivery{Event: "issues", ID: "72d3162e-cc78-11e3-81ab-4c9367dc0958", HookID: "292430182", Body: []byte(`{"action":"opened"}`)}

	// Ten copies at once, as a retrying sender or an attacker might send them.
	var wg sync.WaitGroup
	results := make([]bool, 10)
	errs := make([]error, 10)
	for i := range results {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			results[i], errs[i] = insertDelivery(ctx, pool, "github", d)
		}(i)
	}
	wg.Wait()
	inserted := 0
	for i, ok := range results {
		if errs[i] != nil {
			t.Fatalf("insert %d: %v", i, errs[i])
		}
		if ok {
			inserted++
		}
	}
	if inserted != 1 {
		t.Fatalf("inserted = %d of 10, want exactly 1", inserted)
	}
	var rows int
	_ = pool.QueryRow(ctx, "SELECT count(*) FROM inbox").Scan(&rows)
	if rows != 1 {
		t.Fatalf("rows = %d, want 1", rows)
	}
}

func TestStoredRowIsExact(t *testing.T) {
	pool := testDB(t)
	ctx := context.Background()
	body := []byte("{\"action\":\"opened\",  \"x\":\"\\u0000 ' ; DROP TABLE inbox; --\"}")
	d := &delivery{Event: "pull_request", ID: "abc-123", HookID: "", Body: body}
	if ok, err := insertDelivery(ctx, pool, "github", d); err != nil || !ok {
		t.Fatalf("insert: %v %v", ok, err)
	}
	var (
		provider, id string
		headers      map[string]string
		stored       []byte
	)
	err := pool.QueryRow(ctx, "SELECT provider, delivery_id, headers, body FROM inbox").Scan(&provider, &id, &headers, &stored)
	if err != nil {
		t.Fatal(err)
	}
	if provider != "github" || id != "abc-123" || !bytes.Equal(stored, body) {
		t.Fatalf("row = %s %s %q", provider, id, stored)
	}
	// Only the allow-listed headers; an absent hook id isn't stored.
	if len(headers) != 2 || headers["event"] != "pull_request" || headers["delivery"] != "abc-123" {
		t.Fatalf("headers = %v", headers)
	}
}

func TestSameIDFromAnotherProviderIsSeparate(t *testing.T) {
	pool := testDB(t)
	ctx := context.Background()
	d := &delivery{Event: "ping", ID: "same-id", Body: []byte("{}")}
	a, _ := insertDelivery(ctx, pool, "github", d)
	b, _ := insertDelivery(ctx, pool, "test", d)
	if !a || !b {
		t.Fatalf("inserted github=%v test=%v, want both", a, b)
	}
}
