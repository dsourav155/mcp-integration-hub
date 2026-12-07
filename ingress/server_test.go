package main

import (
	"bytes"
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
)

var testOnlySecret = []byte("test-endpoint-secret-0123456789")

func newTestApp(t *testing.T, logs io.Writer) (*app, http.Handler) {
	t.Helper()
	a := &app{
		db:           testDB(t),
		githubSecret: testSecret,
		testSecret:   testOnlySecret,
		logger:       newLogger(logs),
		now:          func() time.Time { return t0 },
	}
	return a, newMux(a)
}

func post(h http.Handler, path string, body []byte, headers map[string]string) *httptest.ResponseRecorder {
	rec := httptest.NewRecorder()
	r := httptest.NewRequest(http.MethodPost, path, bytes.NewReader(body))
	for k, v := range headers {
		r.Header.Set(k, v)
	}
	h.ServeHTTP(rec, r)
	return rec
}

func inboxRows(t *testing.T, a *app) int {
	t.Helper()
	var n int
	if err := a.db.QueryRow(context.Background(), "SELECT count(*) FROM inbox").Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

// listen opens a separate connection that LISTENs on inbox_new.
func listen(t *testing.T, a *app) *pgx.Conn {
	t.Helper()
	conn, err := pgx.ConnectConfig(context.Background(), a.db.Config().ConnConfig)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close(context.Background()) })
	if _, err := conn.Exec(context.Background(), "LISTEN inbox_new"); err != nil {
		t.Fatal(err)
	}
	return conn
}

func notification(conn *pgx.Conn, wait time.Duration) (string, bool) {
	ctx, cancel := context.WithTimeout(context.Background(), wait)
	defer cancel()
	n, err := conn.WaitForNotification(ctx)
	if err != nil {
		return "", false
	}
	return n.Payload, true
}

func TestGitHubWebhookStoredNotifiedAndAccepted(t *testing.T) {
	var logs bytes.Buffer
	a, h := newTestApp(t, &logs)
	conn := listen(t, a)
	body := []byte(`{"action":"opened","issue":{"number":7,"title":"secret-title-in-body"}}`)

	rec := post(h, "/webhooks/github", body, validHeaders(body))
	if rec.Code != http.StatusAccepted {
		t.Fatalf("status = %d, want 202", rec.Code)
	}
	if inboxRows(t, a) != 1 {
		t.Fatal("expected one inbox row")
	}
	if payload, ok := notification(conn, 2*time.Second); !ok || payload != "github" {
		t.Fatalf("notification = %q %v, want github", payload, ok)
	}

	// The retry is acknowledged too, but stored and announced only once.
	if rec := post(h, "/webhooks/github", body, validHeaders(body)); rec.Code != http.StatusAccepted {
		t.Fatalf("duplicate status = %d, want 202", rec.Code)
	}
	if inboxRows(t, a) != 1 {
		t.Fatal("duplicate was stored again")
	}
	if payload, ok := notification(conn, 300*time.Millisecond); ok {
		t.Fatalf("duplicate notified again: %q", payload)
	}

	// Logs say what happened, never what the body or signature contained.
	out := logs.String()
	for _, want := range []string{`"provider":"github"`, `"event":"issues"`, `"new":true`, `"new":false`, `"status":202`} {
		if !strings.Contains(out, want) {
			t.Errorf("logs miss %s: %s", want, out)
		}
	}
	for _, leak := range []string{"secret-title-in-body", validHeaders(body)["X-Hub-Signature-256"][7:]} {
		if strings.Contains(out, leak) {
			t.Errorf("logs contain %q", leak)
		}
	}
}

func TestRejectedWebhooksStoreNothing(t *testing.T) {
	a, h := newTestApp(t, io.Discard)
	conn := listen(t, a)
	body := []byte(`{"action":"opened"}`)
	bad := validHeaders(body)
	bad["X-Hub-Signature-256"] = sign([]byte("wrong"), body)
	big := bytes.Repeat([]byte("a"), maxBody+1)
	missing := validHeaders(body)
	delete(missing, "X-GitHub-Delivery")

	for name, c := range map[string]struct {
		body    []byte
		headers map[string]string
		want    int
	}{
		"bad signature":    {body, bad, http.StatusUnauthorized},
		"oversize":         {big, validHeaders(big), http.StatusRequestEntityTooLarge},
		"missing delivery": {body, missing, http.StatusBadRequest},
	} {
		if rec := post(h, "/webhooks/github", c.body, c.headers); rec.Code != c.want {
			t.Errorf("%s: status = %d, want %d", name, rec.Code, c.want)
		}
	}
	if n := inboxRows(t, a); n != 0 {
		t.Fatalf("rows = %d, want 0", n)
	}
	if payload, ok := notification(conn, 300*time.Millisecond); ok {
		t.Fatalf("rejected request notified: %q", payload)
	}
}

func TestTestEndpoint(t *testing.T) {
	a, h := newTestApp(t, io.Discard)
	body := []byte(`{"zen":"Design for failure."}`)
	headers := func(ts time.Time) map[string]string {
		s := strconv.FormatInt(ts.Unix(), 10)
		return map[string]string{
			"X-Hub-Event":         "ping",
			"X-Hub-Delivery":      "chaos-" + s,
			"X-Hub-Timestamp":     s,
			"X-Hub-Signature-256": signTimestamped(testOnlySecret, s, body),
		}
	}
	if rec := post(h, "/webhooks/test", body, headers(t0.Add(-10*time.Minute))); rec.Code != http.StatusUnauthorized {
		t.Fatalf("stale: status = %d, want 401", rec.Code)
	}
	if rec := post(h, "/webhooks/test", body, headers(t0)); rec.Code != http.StatusAccepted {
		t.Fatalf("fresh: status = %d, want 202", rec.Code)
	}
	var provider string
	_ = a.db.QueryRow(context.Background(), "SELECT provider FROM inbox").Scan(&provider)
	if provider != "test" || inboxRows(t, a) != 1 {
		t.Fatalf("provider = %q, rows = %d", provider, inboxRows(t, a))
	}
	// GitHub's secret doesn't open the test endpoint, and vice versa.
	gh := validHeaders(body)
	if rec := post(h, "/webhooks/github", body, map[string]string{
		"X-GitHub-Event":      gh["X-GitHub-Event"],
		"X-GitHub-Delivery":   "x-1",
		"X-Hub-Signature-256": sign(testOnlySecret, body),
	}); rec.Code != http.StatusUnauthorized {
		t.Fatalf("test secret on github route: status = %d, want 401", rec.Code)
	}
}

func TestDatabaseDownAsksForRetry(t *testing.T) {
	var logs bytes.Buffer
	a, h := newTestApp(t, &logs)
	a.db.Close()
	body := []byte(`{"action":"opened"}`)
	if rec := post(h, "/webhooks/github", body, validHeaders(body)); rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("status = %d, want 503 so the sender retries", rec.Code)
	}
	if !strings.Contains(logs.String(), `"level":"ERROR"`) {
		t.Fatalf("database failure not logged: %s", logs.String())
	}
}

func TestUnconfiguredSecretsRefuse(t *testing.T) {
	a, _ := newTestApp(t, io.Discard)
	a.githubSecret, a.testSecret = nil, nil
	h := newMux(a)
	body := []byte(`{}`)
	if rec := post(h, "/webhooks/github", body, validHeaders(body)); rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("github without secret: %d, want 503", rec.Code)
	}
	if inboxRows(t, a) != 0 {
		t.Fatal("stored without a secret")
	}
}

func TestConfigFromEnv(t *testing.T) {
	env := func(m map[string]string) func(string) string { return func(k string) string { return m[k] } }
	if _, err := loadConfig(env(map[string]string{})); err == nil {
		t.Fatal("DATABASE_URL must be required")
	}
	c, err := loadConfig(env(map[string]string{
		"DATABASE_URL":          "postgres://hub:hub@127.0.0.1:5432/hub",
		"GITHUB_WEBHOOK_SECRET": "gh-secret",
		"WEBHOOK_TEST_SECRET":   "",
	}))
	if err != nil {
		t.Fatal(err)
	}
	if string(c.githubSecret) != "gh-secret" || c.testSecret != nil {
		t.Fatalf("config = %+v", c)
	}
}
