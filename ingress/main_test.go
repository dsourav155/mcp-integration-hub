package main

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestHealthz(t *testing.T) {
	h := newMux(&app{logger: newLogger(io.Discard)})

	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/healthz", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", rec.Code)
	}
	if got := rec.Header().Get("Content-Type"); got != "application/json" {
		t.Fatalf("content-type = %q", got)
	}
	var body map[string]string
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil || body["status"] != "ok" {
		t.Fatalf("body = %q", rec.Body.String())
	}
}

func TestOnlyGETAndKnownPaths(t *testing.T) {
	h := newMux(&app{logger: newLogger(io.Discard)})
	cases := []struct {
		method, path string
		want         int
	}{
		{http.MethodPost, "/healthz", http.StatusMethodNotAllowed},
		{http.MethodGet, "/", http.StatusNotFound},
		{http.MethodGet, "/webhooks/github", http.StatusMethodNotAllowed},
		{http.MethodGet, "/webhooks/other", http.StatusNotFound},
	}
	for _, c := range cases {
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(c.method, c.path, nil))
		if rec.Code != c.want {
			t.Errorf("%s %s = %d, want %d", c.method, c.path, rec.Code, c.want)
		}
	}
}

func TestServerTimeouts(t *testing.T) {
	srv := newServer("127.0.0.1:0", http.NewServeMux())
	if srv.ReadTimeout != 5*time.Second || srv.WriteTimeout != 5*time.Second || srv.IdleTimeout != 30*time.Second {
		t.Fatalf("timeouts = read %v write %v idle %v", srv.ReadTimeout, srv.WriteTimeout, srv.IdleTimeout)
	}
	if srv.ReadHeaderTimeout <= 0 || srv.ReadHeaderTimeout > 5*time.Second {
		t.Fatalf("read header timeout = %v", srv.ReadHeaderTimeout)
	}
	if srv.MaxHeaderBytes <= 0 || srv.MaxHeaderBytes > 64<<10 {
		t.Fatalf("max header bytes = %d", srv.MaxHeaderBytes)
	}
}

func TestListenAddr(t *testing.T) {
	env := func(m map[string]string) func(string) string {
		return func(k string) string { return m[k] }
	}
	if got := listenAddr(env(nil)); got != "127.0.0.1:8081" {
		t.Errorf("local default = %q", got)
	}
	if got := listenAddr(env(map[string]string{"INGRESS_PORT": "9000"})); got != "127.0.0.1:9000" {
		t.Errorf("local port = %q", got)
	}
	// The hosting platform sets PORT and routes traffic in from outside.
	if got := listenAddr(env(map[string]string{"PORT": "10000"})); got != "0.0.0.0:10000" {
		t.Errorf("platform = %q", got)
	}
}

func TestJSONLogs(t *testing.T) {
	var logs bytes.Buffer
	newLogger(&logs).Info("started", "addr", "127.0.0.1:8081")
	line := strings.TrimSpace(logs.String())
	var entry map[string]any
	if err := json.Unmarshal([]byte(line), &entry); err != nil {
		t.Fatalf("not JSON: %q", line)
	}
	if entry["msg"] != "started" || entry["addr"] != "127.0.0.1:8081" {
		t.Fatalf("entry = %v", entry)
	}
}
