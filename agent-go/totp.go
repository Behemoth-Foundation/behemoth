// =============================================================================
// totp.go — 6-digit codes (RFC 6238), the same as agent/lib/totp.js
// =============================================================================
// The agent's own "Behemoth agent — <host>" authenticator entry. Its secret
// is in /etc/behemoth-agent/totp (root 600); Behemoth never knows it.
// verify accepts the current 30 s step ±1 and REFUSES any step at or before
// afterStep, so a used code can't be replayed.
// =============================================================================

package main

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha1" //nolint:gosec // TOTP is HMAC-SHA1 by spec (RFC 6238 / every authenticator app)
	"crypto/subtle"
	"encoding/base32"
	"encoding/binary"
	"fmt"
	"net/url"
	"regexp"
	"strings"
	"time"
)

var b32 = base32.StdEncoding.WithPadding(base32.NoPadding)
var sixDigits = regexp.MustCompile(`^\d{6}$`)

func totpGenerateSecret() string {
	b := make([]byte, 20)
	_, _ = rand.Read(b)
	return b32.EncodeToString(b)
}

func totpURI(secret, account, issuer string) string {
	label := url.PathEscape(issuer + ":" + account)
	q := url.Values{"secret": {secret}, "issuer": {issuer}, "algorithm": {"SHA1"}, "digits": {"6"}, "period": {"30"}}
	return "otpauth://totp/" + label + "?" + q.Encode()
}

func totpStepAt(t time.Time) int64 { return t.Unix() / 30 }

func totpCodeAt(secret string, step int64) (string, error) {
	clean := strings.ToUpper(strings.NewReplacer(" ", "", "=", "", "\n", "", "\t", "").Replace(secret))
	key, err := b32.DecodeString(clean)
	if err != nil {
		return "", err
	}
	var c [8]byte
	binary.BigEndian.PutUint64(c[:], uint64(step))
	m := hmac.New(sha1.New, key)
	m.Write(c[:])
	h := m.Sum(nil)
	off := h[len(h)-1] & 0x0f
	bin := (uint32(h[off])&0x7f)<<24 | uint32(h[off+1])<<16 | uint32(h[off+2])<<8 | uint32(h[off+3])
	return fmt.Sprintf("%06d", bin%1_000_000), nil
}

// totpVerify → the matched step, or 0 (wrong / reused / malformed).
func totpVerify(secret, code string, afterStep int64, now time.Time) int64 {
	typed := strings.Join(strings.Fields(code), "")
	if !sixDigits.MatchString(typed) {
		return 0
	}
	cur := totpStepAt(now)
	for d := int64(-1); d <= 1; d++ {
		step := cur + d
		if step <= afterStep {
			continue
		}
		want, err := totpCodeAt(secret, step)
		if err == nil && subtle.ConstantTimeCompare([]byte(want), []byte(typed)) == 1 {
			return step
		}
	}
	return 0
}
