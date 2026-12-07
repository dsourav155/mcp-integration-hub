package main

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// GitHub's documented example ("Validating webhook deliveries").
const (
	docSecret    = "It's a Secret to Everybody"
	docPayload   = "Hello, World!"
	docSignature = "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17"
)

var testSecret = []byte("test-webhook-secret-0123456789")

func sign(secret, body []byte) string {
	mac := hmac.New(sha256.New, secret)
	mac.Write(body)
	return "sha256=" + hex.EncodeToString(mac.Sum(nil))
}

func TestGitHubExampleVector(t *testing.T) {
	if !validSignature([]byte(docSecret), []byte(docPayload), docSignature) {
		t.Fatal("GitHub's documented example must verify")
	}
}

func TestSignatureRejects(t *testing.T) {
	body := []byte(docPayload)
	flippedBody := []byte("Hello, World?")
	flippedSig := docSignature[:len(docSignature)-1] + "8"
	cases := map[string]struct {
		secret []byte
		body   []byte
		header string
	}{
		"one flipped byte in the body":       {[]byte(docSecret), flippedBody, docSignature},
		"one flipped character in the sig":   {[]byte(docSecret), body, flippedSig},
		"wrong secret":                       {[]byte("another secret"), body, docSignature},
		"sha1 prefix":                        {[]byte(docSecret), body, "sha1=" + docSignature[7:]},
		"no prefix":                          {[]byte(docSecret), body, docSignature[7:]},
		"not hex":                            {[]byte(docSecret), body, "sha256=" + strings.Repeat("z", 64)},
		"truncated":                          {[]byte(docSecret), body, docSignature[:20]},
		"empty header":                       {[]byte(docSecret), body, ""},
		"empty secret, even if it matches":   {nil, body, sign(nil, body)},
		"empty secret, even with a []byte{}": {[]byte{}, body, sign([]byte{}, body)},
	}
	for name, c := range cases {
		if validSignature(c.secret, c.body, c.header) {
			t.Errorf("%s: accepted", name)
		}
	}
}

// A stand-in for the real route (wired up with storage later): 202 when the
// delivery verifies, otherwise the status the reader chose.
func testHandler(secret []byte) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		d, status := readGitHubDelivery(w, r, secret)
		if d == nil {
			w.WriteHeader(status)
			return
		}
		w.Header().Set("X-Test-Event", d.Event)
		w.Header().Set("X-Test-Delivery", d.ID)
		w.Header().Set("X-Test-Hook", d.HookID)
		w.WriteHeader(http.StatusAccepted)
		_, _ = w.Write(d.Body)
	})
}

func request(body []byte, headers map[string]string) *http.Request {
	r := httptest.NewRequest(http.MethodPost, "/webhooks/github", bytes.NewReader(body))
	for k, v := range headers {
		if v != "" {
			r.Header.Set(k, v)
		}
	}
	return r
}

func validHeaders(body []byte) map[string]string {
	return map[string]string{
		"X-GitHub-Event":      "issues",
		"X-GitHub-Delivery":   "72d3162e-cc78-11e3-81ab-4c9367dc0958",
		"X-GitHub-Hook-ID":    "292430182",
		"X-Hub-Signature-256": sign(testSecret, body),
		"Content-Type":        "application/json",
	}
}

func TestReadVerifiedDelivery(t *testing.T) {
	body := []byte(`{"action":"opened",  "issue":{"number":1}}`)
	rec := httptest.NewRecorder()
	testHandler(testSecret).ServeHTTP(rec, request(body, validHeaders(body)))
	if rec.Code != http.StatusAccepted {
		t.Fatalf("status = %d, want 202", rec.Code)
	}
	// The exact bytes that were signed, untouched (whitespace included).
	if !bytes.Equal(rec.Body.Bytes(), body) {
		t.Fatalf("body = %q", rec.Body.String())
	}
	if rec.Header().Get("X-Test-Event") != "issues" ||
		rec.Header().Get("X-Test-Delivery") != "72d3162e-cc78-11e3-81ab-4c9367dc0958" ||
		rec.Header().Get("X-Test-Hook") != "292430182" {
		t.Fatalf("headers = %v", rec.Header())
	}
}

func TestReadRejects(t *testing.T) {
	body := []byte(`{"action":"opened"}`)
	with := func(k, v string) map[string]string {
		h := validHeaders(body)
		h[k] = v
		return h
	}
	cases := []struct {
		name    string
		body    []byte
		headers map[string]string
		secret  []byte
		want    int
	}{
		{"missing event", body, with("X-GitHub-Event", ""), testSecret, 400},
		{"missing delivery", body, with("X-GitHub-Delivery", ""), testSecret, 400},
		{"missing signature", body, with("X-Hub-Signature-256", ""), testSecret, 400},
		{"malformed delivery id", body, with("X-GitHub-Delivery", "../../etc/passwd"), testSecret, 400},
		{"over-long delivery id", body, with("X-GitHub-Delivery", strings.Repeat("a", 65)), testSecret, 400},
		{"malformed event name", body, with("X-GitHub-Event", "issues; DROP"), testSecret, 400},
		{"malformed hook id", body, with("X-GitHub-Hook-ID", "12ab"), testSecret, 400},
		{"bad signature", body, with("X-Hub-Signature-256", sign([]byte("wrong"), body)), testSecret, 401},
		{"no secret configured", body, validHeaders(body), nil, 503},
	}
	for _, c := range cases {
		rec := httptest.NewRecorder()
		testHandler(c.secret).ServeHTTP(rec, request(c.body, c.headers))
		if rec.Code != c.want {
			t.Errorf("%s: status = %d, want %d", c.name, rec.Code, c.want)
		}
	}
}

func TestBodyCap(t *testing.T) {
	exact := bytes.Repeat([]byte("a"), maxBody)
	rec := httptest.NewRecorder()
	testHandler(testSecret).ServeHTTP(rec, request(exact, validHeaders(exact)))
	if rec.Code != http.StatusAccepted {
		t.Fatalf("exactly 1 MB: status = %d, want 202", rec.Code)
	}

	over := bytes.Repeat([]byte("a"), maxBody+1)
	rec = httptest.NewRecorder()
	testHandler(testSecret).ServeHTTP(rec, request(over, validHeaders(over)))
	if rec.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("1 MB + 1: status = %d, want 413", rec.Code)
	}
	if maxBody != 1<<20 {
		t.Fatalf("maxBody = %d, want 1 MiB", maxBody)
	}
}
