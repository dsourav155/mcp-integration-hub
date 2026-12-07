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
)

func main() {
	logger := newLogger(os.Stdout)
	srv := newServer(listenAddr(os.Getenv), newMux())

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

func newMux() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
	})
	return mux
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}
