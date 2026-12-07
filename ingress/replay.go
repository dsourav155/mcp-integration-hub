package main

import (
	"net/http"
	"regexp"
	"strconv"
	"time"
)

// The window a signed timestamp must fall in: up to 5 minutes old (network
// delay, sender retries), at most 30 s ahead (clock skew).
const (
	maxAge  = 300 * time.Second
	maxSkew = 30 * time.Second
)

var unixSeconds = regexp.MustCompile(`^[0-9]{1,12}$`)

// readTestDelivery reads the generic signed endpoint used by tests and
// tooling. Unlike GitHub, the sender signs a timestamp with the body
// (HMAC of timestamp + "." + body), so a captured request stops working
// after five minutes. Within the window, the delivery id stops a replay.
func readTestDelivery(w http.ResponseWriter, r *http.Request, secret []byte, now func() time.Time) (*delivery, int) {
	if len(secret) == 0 {
		return nil, http.StatusServiceUnavailable
	}
	d := &delivery{
		Event: r.Header.Get("X-Hub-Event"),
		ID:    r.Header.Get("X-Hub-Delivery"),
	}
	ts := r.Header.Get("X-Hub-Timestamp")
	signature := r.Header.Get("X-Hub-Signature-256")
	if !eventName.MatchString(d.Event) || !deliveryID.MatchString(d.ID) || signature == "" || !unixSeconds.MatchString(ts) {
		return nil, http.StatusBadRequest
	}
	body, status := readBody(w, r)
	if body == nil {
		return nil, status
	}
	// The timestamp is part of what was signed, so it can't be refreshed.
	signed := make([]byte, 0, len(ts)+1+len(body))
	signed = append(append(append(signed, ts...), '.'), body...)
	if !validSignature(secret, signed, signature) {
		return nil, http.StatusUnauthorized
	}
	secs, _ := strconv.ParseInt(ts, 10, 64)
	age := now().Sub(time.Unix(secs, 0))
	if age > maxAge || age < -maxSkew {
		return nil, http.StatusUnauthorized
	}
	d.Body = body
	return d, 0
}
