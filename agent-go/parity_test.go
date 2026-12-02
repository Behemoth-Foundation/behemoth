// =============================================================================
// parity_test.go — The Go agent answers EXACTLY like the JavaScript side
// =============================================================================
// Vectors come fresh from testdata/gen-parity.js (Node, the real server /
// Node-agent code). Skipped if node isn't installed.
// =============================================================================

package main

import (
	"crypto/ed25519"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"os/exec"
	"reflect"
	"testing"
	"time"
)

type parity struct {
	KeyPem string `json:"keyPem"`
	Reqs   []struct {
		Method, Path, AgentID, Nonce, Body, Canonical, Signature string
		Time                                                     int64
	} `json:"reqs"`
	Sites []struct {
		Entry map[string]any `json:"entry"`
		Hash  string         `json:"hash"`
	} `json:"sites"`
	Deploys []struct {
		Entry map[string]any `json:"entry"`
		Hash  string         `json:"hash"`
	} `json:"deploys"`
	HostHash string `json:"hostHash"`
	Backups  []struct {
		Job  map[string]any `json:"job"`
		Hash string         `json:"hash"`
	} `json:"backups"`
	Docker struct {
		Hash     string       `json:"hash"`
		Creates  []dockerCase `json:"creates"`
		Composes []dockerCase `json:"composes"`
		Execs    []dockerCase `json:"execs"`
		Images   []dockerCase `json:"images"`
	} `json:"docker"`
	Totp struct {
		Secret string `json:"secret"`
		Codes  []struct {
			Step int64  `json:"step"`
			Code string `json:"code"`
		} `json:"codes"`
	} `json:"totp"`
	EnvNames []struct {
		Name  string `json:"name"`
		Risky bool   `json:"risky"`
	} `json:"envNames"`
	Hosting []struct {
		Raw   map[string]any `json:"raw"`
		Stage string         `json:"stage"`
		Conf  string         `json:"conf"`
		Unit  *string        `json:"unit"`
		Error string         `json:"error"`
	} `json:"hosting"`
	Release struct {
		Doc       releaseDoc `json:"doc"`
		PublicKey string     `json:"publicKey"`
	} `json:"release"`
}

func loadParity(t *testing.T) parity {
	t.Helper()
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("node isn't installed — parity vectors need it")
	}
	out, err := exec.Command("node", "testdata/gen-parity.js").Output()
	if err != nil {
		t.Fatalf("gen-parity.js: %v", err)
	}
	var p parity
	if err := json.Unmarshal(out, &p); err != nil {
		t.Fatal(err)
	}
	return p
}

func TestProtocolParity(t *testing.T) {
	p := loadParity(t)
	blk, _ := pem.Decode([]byte(p.KeyPem))
	k, err := x509.ParsePKCS8PrivateKey(blk.Bytes)
	if err != nil {
		t.Fatal(err)
	}
	key := k.(ed25519.PrivateKey)
	for _, r := range p.Reqs {
		c := canonical(r.Method, r.Path, r.AgentID, r.Time, r.Nonce, []byte(r.Body))
		if c != r.Canonical {
			t.Errorf("canonical %s %s:\n go %q\n js %q", r.Method, r.Path, c, r.Canonical)
		}
		// Ed25519 is deterministic: the same key + message → the same signature.
		if got := base64.StdEncoding.EncodeToString(ed25519.Sign(key, []byte(c))); got != r.Signature {
			t.Errorf("signature differs for %s", r.Path)
		}
	}
}

func TestFingerprintParity(t *testing.T) {
	p := loadParity(t)
	for i, s := range p.Sites {
		if got := siteHash(s.Entry); got != s.Hash {
			t.Errorf("siteHash #%d %v: go %s, js %s", i, s.Entry, got, s.Hash)
		}
	}
	if len(p.Backups) == 0 {
		t.Error("no backup job vectors")
	}
	for i, b := range p.Backups {
		j, err := cleanBackupJob(b.Job)
		if err != nil {
			t.Errorf("backup job #%d refused: %v", i, err)
			continue
		}
		if got := backupHash(j); got != b.Hash {
			t.Errorf("backupHash #%d: go %s, js %s", i, got, b.Hash)
		}
	}
	if got := dockerHash(); got != p.Docker.Hash {
		t.Errorf("dockerHash: go %s, js %s", got, p.Docker.Hash)
	}
	checkDocker(t, "checkCreate", p.Docker.Creates, func(c dockerCase) (any, error) {
		name, create, risky, err := dockerCheckCreate(c.Spec)
		if err != nil {
			return nil, err
		}
		out := map[string]any{"create": create, "risky": risky}
		if name != "" {
			out["name"] = name
		}
		return out, nil
	})
	checkDocker(t, "composeRisky", p.Docker.Composes, func(c dockerCase) (any, error) {
		services, risky, err := dockerComposeRisky(c.Cfg)
		return map[string]any{"services": services, "risky": risky}, err
	})
	checkDocker(t, "cleanExec", p.Docker.Execs, func(c dockerCase) (any, error) {
		v, err := dockerCleanExec(c.Cmd)
		return v, err
	})
	checkDocker(t, "imageRef", p.Docker.Images, func(c dockerCase) (any, error) {
		v, err := dockerImageRef(c.Image)
		return v, err
	})
	if got := hostHash(); got != p.HostHash {
		t.Errorf("hostHash: go %s, js %s", got, p.HostHash)
	}
	for i, d := range p.Deploys {
		if got := deployHash(d.Entry); got != d.Hash {
			t.Errorf("deployHash #%d %v: go %s, js %s", i, d.Entry, got, d.Hash)
		}
	}
}

func TestTotpParity(t *testing.T) {
	p := loadParity(t)
	for _, c := range p.Totp.Codes {
		got, err := totpCodeAt(p.Totp.Secret, c.Step)
		if err != nil || got != c.Code {
			t.Errorf("step %d: go %s, js %s (%v)", c.Step, got, c.Code, err)
		}
	}
	// verify: ±1 step, and a used step is refused.
	now := time.Unix(1763000000, 0)
	cur := totpStepAt(now)
	code, _ := totpCodeAt(p.Totp.Secret, cur-1)
	if totpVerify(p.Totp.Secret, code, 0, now) != cur-1 {
		t.Error("a code one step old should pass")
	}
	if totpVerify(p.Totp.Secret, code, cur-1, now) != 0 {
		t.Error("a used step must be refused")
	}
	if totpVerify(p.Totp.Secret, "12345", 0, now) != 0 {
		t.Error("five digits must be refused")
	}
}

func TestRiskyEnvParity(t *testing.T) {
	p := loadParity(t)
	for _, e := range p.EnvNames {
		if riskyEnv(e.Name) != e.Risky {
			t.Errorf("riskyEnv(%s): go %v, js %v", e.Name, riskyEnv(e.Name), e.Risky)
		}
	}
}

func TestReleaseParity(t *testing.T) {
	p := loadParity(t)
	old := releaseKeys
	defer func() { releaseKeys = old }()
	releaseKeys = []string{p.Release.PublicKey}
	m, err := verifyRelease(p.Release.Doc, "behemoth-agent-go-linux-amd64")
	if err != nil {
		t.Fatalf("a release signed by scripts/sign-agent.js should verify: %v", err)
	}
	if m.Version != "0.3.0" {
		t.Errorf("version %s", m.Version)
	}
	if _, err := verifyRelease(p.Release.Doc, "behemoth-agent-go-darwin-arm64"); err == nil {
		t.Error("another platform's release must be refused")
	}
	bad := p.Release.Doc
	bad.Manifest = bad.Manifest[:len(bad.Manifest)-1] + " }"
	if _, err := verifyRelease(bad, "behemoth-agent-go-linux-amd64"); err == nil {
		t.Error("a changed manifest must be refused")
	}
	releaseKeys = nil
	if _, err := verifyRelease(p.Release.Doc, "behemoth-agent-go-linux-amd64"); err == nil {
		t.Error("an untrusted key must be refused")
	}
}

func TestHostingParity(t *testing.T) {
	p := loadParity(t)
	if len(p.Hosting) < 10 {
		t.Fatal("no hosting vectors")
	}
	for i, c := range p.Hosting {
		s, err := hostClean(c.Raw)
		if c.Error != "" {
			if err == nil || err.Error() != c.Error {
				t.Errorf("#%d %v: js refuses %q, go says %v", i, c.Raw, c.Error, err)
			}
			continue
		}
		if err != nil {
			t.Errorf("#%d %v: js accepts, go refuses: %v", i, c.Raw, err)
			continue
		}
		if got := hostRender(s, c.Stage, ""); got != c.Conf {
			t.Errorf("#%d render differs:\n--- go\n%s\n--- js\n%s", i, got, c.Conf)
		}
		if c.Unit != nil && (s.App == nil || hostRenderUnit(s) != *c.Unit) {
			t.Errorf("#%d unit differs", i)
		}
	}
}

func TestVersionsAndPaths(t *testing.T) {
	cases := []struct {
		a, b string
		want int
	}{{"0.10.0", "0.9.9", 1}, {"0.2.0", "0.2.0", 0}, {"0.2.0-rc1", "0.2.0", 0}, {"1.0", "1.0.1", -1}}
	for _, c := range cases {
		if got := compareVersions(c.a, c.b); got != c.want {
			t.Errorf("compareVersions(%s, %s) = %d", c.a, c.b, got)
		}
	}
	for _, bad := range []string{"relative/path", "/srv/../etc/passwd", "/etc/shadow", "/proc/1/environ", Paths.Etc + "/key.pem"} {
		if _, err := cleanPath(bad, "Path"); err == nil {
			t.Errorf("cleanPath(%s) should refuse", bad)
		}
	}
	if p, err := cleanPath("/srv//shop/./.env", "Path"); err != nil || p != "/srv/shop/.env" {
		t.Errorf("cleanPath normalises: %s %v", p, err)
	}
}

func TestFirewallRefusals(t *testing.T) {
	for _, ip := range []string{"10.1.2.3", "127.0.0.1", "192.168.1.1", "100.64.0.1", "::1", "fe80::1", "fd00::1", "::ffff:10.0.0.1", "not-an-ip"} {
		if refuseReason(ip, "") == "" {
			t.Errorf("%s should be refused", ip)
		}
	}
	if r := refuseReason("192.0.2.123", "192.0.2.123"); r != "Behemoth's own address" {
		t.Errorf("Behemoth's address: %q", r)
	}
}

// ---- Docker rules: Go ↔ docker-helper/rules.js ----------------------------------------
type dockerCase struct {
	Spec  any `json:"spec"`
	Cfg   any `json:"cfg"`
	Cmd   any `json:"cmd"`
	Image any `json:"image"`
	Out   struct {
		Ok     any    `json:"ok"`
		Error  string `json:"error"`
		Status int    `json:"status"`
	} `json:"out"`
}

// checkDocker: the same answer (compared as JSON values) or the same refusal.
func checkDocker(t *testing.T, what string, cases []dockerCase, fn func(dockerCase) (any, error)) {
	t.Helper()
	if len(cases) == 0 {
		t.Errorf("%s: no vectors", what)
	}
	for i, c := range cases {
		got, err := fn(c)
		if c.Out.Error != "" {
			if err == nil {
				t.Errorf("%s #%d: js refused (%s), go accepted", what, i, c.Out.Error)
				continue
			}
			st, msg, _ := errInfo(err)
			if msg != c.Out.Error || st != c.Out.Status {
				t.Errorf("%s #%d: go %d %q, js %d %q", what, i, st, msg, c.Out.Status, c.Out.Error)
			}
			continue
		}
		if err != nil {
			t.Errorf("%s #%d: go refused: %v", what, i, err)
			continue
		}
		var g any
		b, _ := json.Marshal(got)
		_ = json.Unmarshal(b, &g)
		w, _ := json.Marshal(c.Out.Ok)
		if string(b) != string(w) && !jsonEqual(g, c.Out.Ok) {
			t.Errorf("%s #%d:\n go %s\n js %s", what, i, b, w)
		}
	}
}

func jsonEqual(a, b any) bool {
	x, _ := json.Marshal(a)
	y, _ := json.Marshal(b)
	var xa, ya any
	_ = json.Unmarshal(x, &xa)
	_ = json.Unmarshal(y, &ya)
	return reflect.DeepEqual(xa, ya)
}
