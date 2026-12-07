package main

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"net/http"
	"regexp"
	"strings"
)

// maxBody is the largest webhook body accepted (GitHub caps payloads at 25 MB,
// but issue and pull request events are a few KB).
const maxBody = 1 << 20

var (
	deliveryID = regexp.MustCompile(`^[A-Za-z0-9-]{1,64}$`)
	eventName  = regexp.MustCompile(`^[a-z_]{1,64}$`)
	hookID     = regexp.MustCompile(`^[0-9]{1,20}$`)
)

// delivery is a verified webhook: only allow-listed headers are kept, and the
// body is the exact bytes that were signed.
type delivery struct {
	Event  string
	ID     string
	HookID string
	Body   []byte
}

// validSignature checks GitHub's X-Hub-Signature-256 ("sha256=" + hex HMAC of
// the raw body) in constant time. An empty secret never verifies: anyone
// could compute that signature.
func validSignature(secret, body []byte, header string) bool {
	if len(secret) == 0 {
		return false
	}
	hexSig, ok := strings.CutPrefix(header, "sha256=")
	if !ok {
		return false
	}
	got, err := hex.DecodeString(hexSig)
	if err != nil || len(got) != sha256.Size {
		return false
	}
	mac := hmac.New(sha256.New, secret)
	mac.Write(body)
	return hmac.Equal(got, mac.Sum(nil))
}

// readGitHubDelivery reads and verifies a GitHub webhook. On failure it
// returns nil and the status to answer with: 400 for missing or malformed
// headers, 413 for a body over 1 MB, 401 for a bad signature, 503 when no
// secret is configured. Nothing is stored before this returns a delivery.
func readGitHubDelivery(w http.ResponseWriter, r *http.Request, secret []byte) (*delivery, int) {
	if len(secret) == 0 {
		return nil, http.StatusServiceUnavailable
	}
	d := &delivery{
		Event:  r.Header.Get("X-GitHub-Event"),
		ID:     r.Header.Get("X-GitHub-Delivery"),
		HookID: r.Header.Get("X-GitHub-Hook-ID"),
	}
	signature := r.Header.Get("X-Hub-Signature-256")
	if !eventName.MatchString(d.Event) || !deliveryID.MatchString(d.ID) || signature == "" ||
		(d.HookID != "" && !hookID.MatchString(d.HookID)) {
		return nil, http.StatusBadRequest
	}

	body, status := readBody(w, r)
	if body == nil {
		return nil, status
	}
	if !validSignature(secret, body, signature) {
		return nil, http.StatusUnauthorized
	}
	d.Body = body
	return d, 0
}

// readBody reads at most maxBody bytes: 413 beyond that, 400 if the read fails.
func readBody(w http.ResponseWriter, r *http.Request) ([]byte, int) {
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxBody))
	if err != nil {
		var tooBig *http.MaxBytesError
		if errors.As(err, &tooBig) {
			return nil, http.StatusRequestEntityTooLarge
		}
		return nil, http.StatusBadRequest
	}
	return body, 0
}
