// Command ingress receives provider webhooks, verifies them and stores them
// in the hub's inbox. It does nothing else: no processing, no calls out.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

func main() {
	logger := newLogger(os.Stdout)
	cfg, err := loadConfig(os.Getenv)
	if err != nil {
		logger.Error("config", "error", err.Error())
		os.Exit(1)
	}
	if cfg.githubSecret == nil {
		logger.Warn("GITHUB_WEBHOOK_SECRET is not set: GitHub webhooks are refused with 503")
	}

	startup, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	db, err := newPool(startup, cfg.databaseURL)
	cancel()
	if err != nil {
		logger.Error("database", "error", err.Error())
		os.Exit(1)
	}
	defer db.Close()

	a := &app{db: db, githubSecret: cfg.githubSecret, testSecret: cfg.testSecret, logger: logger, now: time.Now}
	srv := newServer(listenAddr(os.Getenv), newMux(a))

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	errc := make(chan error, 1)
	go func() {
		logger.Info("ingress listening", "addr", srv.Addr)
		errc <- srv.ListenAndServe()
	}()

	select {
	case err := <-errc:
		if !errors.Is(err, http.ErrServerClosed) {
			logger.Error("server stopped", "error", err.Error())
			os.Exit(1)
		}
	case <-ctx.Done():
		// Stop accepting, let requests in flight finish.
		shutdown, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if err := srv.Shutdown(shutdown); err != nil {
			logger.Error("shutdown", "error", err.Error())
		}
		logger.Info("ingress stopped")
	}
}

// newLogger writes JSON lines. Request bodies and headers are never logged.
func newLogger(w io.Writer) *slog.Logger {
	return slog.New(slog.NewJSONHandler(w, nil))
}

// listenAddr is loopback for local runs. On the hosting platform PORT is set
// and traffic arrives from its proxy, so it listens on all interfaces.
func listenAddr(getenv func(string) string) string {
	if port := getenv("PORT"); port != "" {
		return "0.0.0.0:" + port
	}
	if port := getenv("INGRESS_PORT"); port != "" {
		return "127.0.0.1:" + port
	}
	return "127.0.0.1:8081"
}

// newPool opens a small pool and checks the database answers. The intake
// only inserts, so a few connections are plenty.
func newPool(ctx context.Context, url string) (*pgxpool.Pool, error) {
	cfg, err := pgxpool.ParseConfig(url)
	if err != nil {
		return nil, errors.New("DATABASE_URL is not a valid connection string")
	}
	cfg.MaxConns = 4
	db, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		return nil, err
	}
	if err := db.Ping(ctx); err != nil {
		db.Close()
		return nil, err
	}
	return db, nil
}

// newServer sets every timeout, so a slow or idle client can't hold a
// connection open: headers within 2 s, the whole request within 5 s.
func newServer(addr string, h http.Handler) *http.Server {
	return &http.Server{
		Addr:              addr,
		Handler:           h,
		ReadHeaderTimeout: 2 * time.Second,
		ReadTimeout:       5 * time.Second,
		WriteTimeout:      5 * time.Second,
		IdleTimeout:       30 * time.Second,
		MaxHeaderBytes:    16 << 10,
	}
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}
