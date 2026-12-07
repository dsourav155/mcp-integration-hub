package main

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

// app holds what the handlers need. Secrets are []byte so they never print
// through %v of a string field by accident; nil means not configured.
type app struct {
	db           *pgxpool.Pool
	githubSecret []byte
	testSecret   []byte
	logger       *slog.Logger
	now          func() time.Time
}

type config struct {
	databaseURL  string
	githubSecret []byte
	testSecret   []byte
}

func loadConfig(getenv func(string) string) (config, error) {
	c := config{databaseURL: getenv("DATABASE_URL")}
	if c.databaseURL == "" {
		return c, errors.New("DATABASE_URL is required")
	}
	if s := getenv("GITHUB_WEBHOOK_SECRET"); s != "" {
		c.githubSecret = []byte(s)
	}
	if s := getenv("WEBHOOK_TEST_SECRET"); s != "" {
		c.testSecret = []byte(s)
	}
	return c, nil
}

func newMux(a *app) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
	})
	mux.Handle("POST /webhooks/github", a.webhook("github", func(w http.ResponseWriter, r *http.Request) (*delivery, int) {
		return readGitHubDelivery(w, r, a.githubSecret)
	}))
	mux.Handle("POST /webhooks/test", a.webhook("test", func(w http.ResponseWriter, r *http.Request) (*delivery, int) {
		return readTestDelivery(w, r, a.testSecret, a.now)
	}))
	return mux
}

type reader func(http.ResponseWriter, *http.Request) (*delivery, int)

// webhook verifies, stores once, announces new rows and answers 202. It
// never processes the event or calls a provider: that's the hub's job.
func (a *app) webhook(provider string, read reader) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		start := time.Now()
		d, status := read(w, r)
		if d == nil {
			a.logger.Warn("webhook refused", "provider", provider, "status", status)
			writeJSON(w, status, map[string]string{"status": http.StatusText(status)})
			return
		}
		inserted, err := insertDelivery(r.Context(), a.db, provider, d)
		if err != nil {
			// The sender retries on 5xx, so nothing is lost while the database is away.
			a.logger.Error("inbox insert failed", "provider", provider, "delivery", d.ID, "error", err.Error())
			writeJSON(w, http.StatusServiceUnavailable, map[string]string{"status": "retry later"})
			return
		}
		if inserted {
			// Best effort: the hub also polls the inbox every few seconds.
			ctx, cancel := context.WithTimeout(r.Context(), time.Second)
			if _, err := a.db.Exec(ctx, "SELECT pg_notify('inbox_new', $1)", provider); err != nil {
				a.logger.Warn("inbox notify failed", "error", err.Error())
			}
			cancel()
		}
		a.logger.Info("webhook accepted", "provider", provider, "event", d.Event, "delivery", d.ID,
			"new", inserted, "status", http.StatusAccepted, "ms", time.Since(start).Milliseconds())
		writeJSON(w, http.StatusAccepted, map[string]string{"status": "accepted"})
	})
}
