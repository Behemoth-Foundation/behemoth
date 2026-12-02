// =============================================================================
// httpc.go — The agent's ONLY connection: signed HTTPS to Behemoth
// =============================================================================
// Byte-for-byte the protocol of agent/lib/http.js (the Node agent) and
// server/src/agents/index.js verifyRequest():
//   X-Agent-Id, X-Agent-Time (ms), X-Agent-Nonce (16 random bytes, hex),
//   X-Agent-Signature = Ed25519 over canonical():
//     "behemoth-agent-v1\n<METHOD>\n<path?query>\n<agentId>\n<time>\n<nonce>\n<sha256 hex of the body>"
// TLS: normal verification, or — for a self-signed Behemoth — ONLY the
// pinned certificate (server.pem) and its key must still match the pin.
// =============================================================================

package main

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"
)

const protocol = "behemoth-agent-v1"

func canonical(method, path, agentID string, t int64, nonce string, body []byte) string {
	sum := sha256.Sum256(body)
	return strings.Join([]string{protocol, strings.ToUpper(method), path, agentID, strconv.FormatInt(t, 10), nonce, hex.EncodeToString(sum[:])}, "\n")
}

// spkiPin: base64 SHA-256 of a certificate's public key (curl's --pinnedpubkey).
func spkiPin(cert *x509.Certificate) string {
	sum := sha256.Sum256(cert.RawSubjectPublicKeyInfo)
	return base64.StdEncoding.EncodeToString(sum[:])
}

type agentConfig struct {
	URL        string `json:"url"`
	AgentID    string `json:"agentId"`
	Name       string `json:"name"`
	Pin        string `json:"pin,omitempty"`
	HostLogs   *bool  `json:"hostLogs,omitempty"`
	EnrolledAt string `json:"enrolledAt,omitempty"`
}

func (c agentConfig) hostLogsOn() bool { return c.HostLogs == nil || *c.HostLogs }

type Client struct {
	base    *url.URL
	agentID string
	key     ed25519.PrivateKey
	http    *http.Client
}

// tlsConfigFor: pinned (only server.pem, and the key must match the pin) or normal.
func tlsConfigFor(pin string, caPEM []byte) *tls.Config {
	cfg := &tls.Config{MinVersion: tls.VersionTLS12}
	if pin == "" {
		return cfg
	}
	pool := x509.NewCertPool()
	pool.AppendCertsFromPEM(caPEM)
	cfg.RootCAs = pool
	cfg.VerifyConnection = func(cs tls.ConnectionState) error {
		if len(cs.PeerCertificates) == 0 || spkiPin(cs.PeerCertificates[0]) != pin {
			return Fail(502, "PIN_MISMATCH", "Behemoth's certificate key changed — it no longer matches this agent's pin.")
		}
		return nil
	}
	return cfg
}

func newClient(cfg agentConfig, key ed25519.PrivateKey, timeout time.Duration) (*Client, error) {
	u, err := url.Parse(cfg.URL)
	if err != nil || u.Scheme != "https" {
		return nil, fmt.Errorf("Behemoth's address must be https://")
	}
	var ca []byte
	if cfg.Pin != "" {
		ca, _ = os.ReadFile(Paths.CA)
	}
	tr := &http.Transport{TLSClientConfig: tlsConfigFor(cfg.Pin, ca), Proxy: nil, ForceAttemptHTTP2: false, MaxIdleConns: 4, IdleConnTimeout: 60 * time.Second}
	return &Client{base: u, agentID: cfg.AgentID, key: key, http: &http.Client{Transport: tr, Timeout: timeout, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}}, nil
}

// Request: signed; body (any) as JSON; → the raw response body.
func (c *Client) Request(method, path string, body any, maxBytes int64) ([]byte, error) {
	var data []byte
	if body != nil {
		var err error
		if data, err = json.Marshal(body); err != nil {
			return nil, err
		}
	}
	t := time.Now().UnixMilli()
	nb := make([]byte, 16)
	_, _ = rand.Read(nb)
	nonce := hex.EncodeToString(nb)
	sig := ed25519.Sign(c.key, []byte(canonical(method, path, c.agentID, t, nonce, data)))
	req, err := http.NewRequest(method, c.base.Scheme+"://"+c.base.Host+path, bytes.NewReader(data))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", "behemoth-agent-go/"+version)
	req.Header.Set("X-Agent-Id", c.agentID)
	req.Header.Set("X-Agent-Time", strconv.FormatInt(t, 10))
	req.Header.Set("X-Agent-Nonce", nonce)
	req.Header.Set("X-Agent-Signature", base64.StdEncoding.EncodeToString(sig))
	res, err := c.http.Do(req)
	if err != nil {
		var ae *AgentErr
		if errorsAs(err, &ae) {
			return nil, ae
		}
		return nil, Fail(503, "UNREACHABLE", "Can't reach Behemoth: %s", shortNetErr(err))
	}
	defer res.Body.Close()
	if maxBytes <= 0 {
		maxBytes = 4 << 20
	}
	b, err := io.ReadAll(io.LimitReader(res.Body, maxBytes+1))
	if err != nil {
		return nil, Fail(503, "UNREACHABLE", "Behemoth's answer broke off: %v", err)
	}
	if int64(len(b)) > maxBytes {
		return nil, Fail(413, "TOO_BIG", "Behemoth's answer is bigger than expected.")
	}
	if res.StatusCode >= 400 {
		var e struct {
			Error string `json:"error"`
			Code  string `json:"code"`
		}
		_ = json.Unmarshal(b, &e)
		if e.Error == "" {
			e.Error = fmt.Sprintf("Behemoth answered %d.", res.StatusCode)
		}
		return nil, &AgentErr{Status: res.StatusCode, Message: e.Error, Code: e.Code}
	}
	return b, nil
}

// JSON: Request + decode into out.
func (c *Client) JSON(method, path string, body, out any) error {
	b, err := c.Request(method, path, body, 0)
	if err != nil {
		return err
	}
	if out == nil || len(b) == 0 {
		return nil
	}
	return json.Unmarshal(b, out)
}

func shortNetErr(err error) string {
	var op *net.OpError
	if errorsAs(err, &op) && op.Err != nil {
		return op.Err.Error()
	}
	s := err.Error()
	if i := strings.LastIndex(s, ": "); i > 0 && len(s)-i < 120 {
		return s[i+2:]
	}
	return s
}

// fetchPinnedCert: Behemoth's certificate WITHOUT trusting it — kept only if
// its key matches the pin from the install command. → PEM
func fetchPinnedCert(origin, pin string) ([]byte, error) {
	u, err := url.Parse(origin)
	if err != nil {
		return nil, err
	}
	host := u.Hostname()
	port := u.Port()
	if port == "" {
		port = "443"
	}
	conf := &tls.Config{InsecureSkipVerify: true} //nolint:gosec // checked against the pin right below
	if net.ParseIP(host) == nil {
		conf.ServerName = host
	}
	d := &net.Dialer{Timeout: 15 * time.Second}
	conn, err := tls.DialWithDialer(d, "tcp", net.JoinHostPort(host, port), conf)
	if err != nil {
		return nil, Fail(504, "", "No answer from %s: %v", u.Host, err)
	}
	defer conn.Close()
	certs := conn.ConnectionState().PeerCertificates
	if len(certs) == 0 {
		return nil, Fail(502, "", "Behemoth sent no certificate.")
	}
	if got := spkiPin(certs[0]); got != pin {
		return nil, Fail(502, "PIN_MISMATCH", "Behemoth's certificate doesn't match the pin in the install command (got %s). Copy the command again from the Sites app.", got)
	}
	return pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: certs[0].Raw}), nil
}

// loadKey: the agent's Ed25519 key (PKCS#8 PEM — the Node agent's format too).
func loadKey() (ed25519.PrivateKey, error) {
	s, err := readSecretFile(Paths.Key, "The agent's key")
	if err != nil {
		return nil, err
	}
	blk, _ := pem.Decode([]byte(s))
	if blk == nil {
		return nil, Fail(503, "AGENT_SETUP", "%s is not a PEM key.", Paths.Key)
	}
	k, err := x509.ParsePKCS8PrivateKey(blk.Bytes)
	if err != nil {
		return nil, Fail(503, "AGENT_SETUP", "%s: %v", Paths.Key, err)
	}
	ek, ok := k.(ed25519.PrivateKey)
	if !ok {
		return nil, Fail(503, "AGENT_SETUP", "%s is not an Ed25519 key.", Paths.Key)
	}
	return ek, nil
}
