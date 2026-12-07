package main

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"net/http/httptest"
	"strconv"
	"testing"
	"time"
)

var t0 = time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC)

func signTimestamped(secret []byte, ts string, body []byte) string {
	mac := hmac.New(sha256.New, secret)
	mac.Write([]byte(ts + "."))
	mac.Write(body)
	return "sha256=" + hex.EncodeToString(mac.Sum(nil))
}

func testRequest(body []byte, ts string, sig string) *http.Request {
	r := httptest.NewRequest(http.MethodPost, "/webhooks/test", bytes.NewReader(body))
	r.Header.Set("X-Hub-Event", "ping")
	r.Header.Set("X-Hub-Delivery", "test-0001")
	if ts != "" {
		r.Header.Set("X-Hub-Timestamp", ts)
	}
	if sig != "" {
		r.Header.Set("X-Hub-Signature-256", sig)
	}
	return r
}

func readTest(r *http.Request, secret []byte) (*delivery, int) {
	return readTestDelivery(httptest.NewRecorder(), r, secret, func() time.Time { return t0 })
}

func TestTimestampWindow(t *testing.T) {
	body := []byte(`{"zen":"Keep it logically awesome."}`)
	at := func(offset time.Duration) string { return strconv.FormatInt(t0.Add(offset).Unix(), 10) }
	cases := []struct {
		name   string
		offset time.Duration
		want   int
	}{
		{"now", 0, 0},
		{"300 s old", -300 * time.Second, 0},
		{"301 s old", -301 * time.Second, http.StatusUnauthorized},
		{"an hour old", -time.Hour, http.StatusUnauthorized},
		{"30 s ahead", 30 * time.Second, 0},
		{"31 s ahead", 31 * time.Second, http.StatusUnauthorized},
	}
	for _, c := range cases {
		ts := at(c.offset)
		d, status := readTest(testRequest(body, ts, signTimestamped(testSecret, ts, body)), testSecret)
		if status != c.want {
			t.Errorf("%s: status = %d, want %d", c.name, status, c.want)
		}
		if c.want == 0 && (d == nil || !bytes.Equal(d.Body, body) || d.ID != "test-0001" || d.Event != "ping") {
			t.Errorf("%s: delivery = %+v", c.name, d)
		}
	}
}

func TestTimestampIsSigned(t *testing.T) {
	body := []byte(`{}`)
	now := strconv.FormatInt(t0.Unix(), 10)
	old := strconv.FormatInt(t0.Add(-time.Hour).Unix(), 10)

	// A signature over the body alone doesn't cover the timestamp.
	if _, s := readTest(testRequest(body, now, sign(testSecret, body)), testSecret); s != http.StatusUnauthorized {
		t.Errorf("body-only signature: status = %d, want 401", s)
	}
	// Replaying an old request with a fresh timestamp breaks the signature.
	if _, s := readTest(testRequest(body, now, signTimestamped(testSecret, old, body)), testSecret); s != http.StatusUnauthorized {
		t.Errorf("re-stamped replay: status = %d, want 401", s)
	}
}

func TestTimestampHeaderRequired(t *testing.T) {
	body := []byte(`{}`)
	for name, ts := range map[string]string{"missing": "", "not a number": "yesterday", "negative": "-5", "fractional": "1796212800.5"} {
		if _, s := readTest(testRequest(body, ts, signTimestamped(testSecret, ts, body)), testSecret); s != http.StatusBadRequest {
			t.Errorf("%s timestamp: status = %d, want 400", name, s)
		}
	}
}
