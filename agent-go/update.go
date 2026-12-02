// =============================================================================
// update.go — The agent updates ITSELF: signed, newer only, with rollback
// =============================================================================
// Same design + the same release.json format as the Node agent
// (agent/lib/release.js, agent/lib/update.js):
//
//   { "manifest": "<JSON string, signed byte for byte>", "keyId", "signature" }
//   manifest = { "product": "behemoth-agent-go-<os>-<arch>", "version",
//                "files": { "behemoth-agent": "<sha256 hex>" } }
//   signature = Ed25519 over "behemoth-release-v1\n" + manifest
//
//   1. GET /agent/go/<os>-<arch>/release.json from ITS Behemoth; the
//      signature must check out against releaseKeys (built in) or a
//      root-owned /etc/behemoth-agent/release-keys/*.pub — never a key
//      Behemoth supplies. Newer versions only (no replayed downgrades).
//   2. GET the binary, check its SHA-256 against the signed manifest.
//   3. <dir>.next/behemoth-agent → swap folders (current → .prev), note the
//      update, arm the WATCHDOG (the OLD binary's "rollback", 60 s later).
//   4. exit; the supervisor (systemd / launchd) starts the new binary; its
//      first good poll confirms (note cleared, watchdog off). Otherwise the
//      watchdog puts the old one back and restarts it.
// =============================================================================

package main

import (
	"crypto/ed25519"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"time"
)

const sigPrefix = "behemoth-release-v1\n"

// releaseKeys: Behemoth's release key(s), base64 SPKI DER of Ed25519 keys.
// scripts/sign-agent.js keygen prints the line (the same one as agent/lib/release.js RELEASE_KEYS).
var releaseKeys = []string{
	"MCowBQYDK2VwAyEAtDmCMbziv5HdWLewcouW1dXr6nDqjy6M1KxSe5EpwaQ=", // keyId 01a93f16e7cc1aca, made 2026-11-13
}

const deadlineSeconds = 60

func target() string  { return runtime.GOOS + "-" + runtime.GOARCH }
func product() string { return "behemoth-agent-go-" + target() }

func keyIDOf(spki []byte) string {
	s := sha256.Sum256(spki)
	return hex.EncodeToString(s[:])[:16]
}

func trustedKeys() map[string]ed25519.PublicKey {
	out := map[string]ed25519.PublicKey{}
	add := func(b64 string) {
		der, err := base64.StdEncoding.DecodeString(strings.TrimSpace(b64))
		if err != nil {
			return
		}
		k, err := x509.ParsePKIXPublicKey(der)
		if err != nil {
			return
		}
		if ek, ok := k.(ed25519.PublicKey); ok {
			out[keyIDOf(der)] = ek
		}
	}
	for _, k := range releaseKeys {
		add(k)
	}
	ents, _ := os.ReadDir(Paths.ReleaseKeys)
	for _, d := range ents {
		if !strings.HasSuffix(d.Name(), ".pub") {
			continue
		}
		f := filepath.Join(Paths.ReleaseKeys, d.Name())
		st, err := os.Lstat(f)
		// Root-owned, nobody else can write it, a real file (not a link).
		if err != nil || !st.Mode().IsRegular() || fileUID(st) != 0 || st.Mode().Perm()&0o022 != 0 {
			continue
		}
		if b, err := os.ReadFile(f); err == nil {
			add(string(b))
		}
	}
	return out
}

// compareVersions: "0.10.2" vs "0.9.9" → 1 / 0 / -1 (numbers only).
func compareVersions(a, b string) int {
	split := func(v string) []int {
		v = regexp.MustCompile(`[-+].*$`).ReplaceAllString(v, "")
		var out []int
		for _, p := range strings.Split(v, ".") {
			n, _ := strconv.Atoi(p)
			out = append(out, n)
		}
		return out
	}
	pa, pb := split(a), split(b)
	for i := 0; i < max(len(pa), len(pb)); i++ {
		var x, y int
		if i < len(pa) {
			x = pa[i]
		}
		if i < len(pb) {
			y = pb[i]
		}
		if x != y {
			if x > y {
				return 1
			}
			return -1
		}
	}
	return 0
}

type releaseDoc struct {
	Manifest  string `json:"manifest"`
	KeyID     string `json:"keyId"`
	Signature string `json:"signature"`
}

type manifest struct {
	Product string            `json:"product"`
	Version string            `json:"version"`
	Files   map[string]string `json:"files"`
}

var versionRE = regexp.MustCompile(`^\d+\.\d+\.\d+([-+][\w.]+)?$`)
var shaRE = regexp.MustCompile(`^[0-9a-f]{64}$`)

func verifyRelease(doc releaseDoc, want string) (*manifest, error) {
	if doc.Manifest == "" || doc.Signature == "" {
		return nil, Fail(502, "NO_RELEASE", "Behemoth sent no signed release.")
	}
	keys := trustedKeys()
	if len(keys) == 0 {
		return nil, Fail(409, "NO_RELEASE_KEY", "This agent trusts no release key yet, so it can't update itself — re-run the installer instead.")
	}
	key, ok := keys[doc.KeyID]
	if !ok {
		return nil, Fail(403, "UNTRUSTED_KEY", "That release is signed with a key this agent doesn't trust (%s).", cut(doc.KeyID, 16))
	}
	sig, err := base64.StdEncoding.DecodeString(doc.Signature)
	if err != nil || !ed25519.Verify(key, []byte(sigPrefix+doc.Manifest), sig) {
		return nil, Fail(403, "BAD_RELEASE_SIGNATURE", "The release's signature is wrong — refusing to install it.")
	}
	var m manifest
	if json.Unmarshal([]byte(doc.Manifest), &m) != nil {
		return nil, Fail(403, "BAD_RELEASE", "The signed manifest is not JSON.")
	}
	if m.Product != want {
		return nil, Fail(403, "WRONG_PRODUCT", "That release is for %s, not %s.", m.Product, want)
	}
	if !versionRE.MatchString(m.Version) {
		return nil, Fail(403, "BAD_RELEASE", "The release has no proper version.")
	}
	if len(m.Files) != 1 || !shaRE.MatchString(m.Files["behemoth-agent"]) {
		return nil, Fail(403, "BAD_RELEASE", "A Go agent release is exactly one file: behemoth-agent.")
	}
	return &m, nil
}

type pendingNote struct {
	From     string `json:"from"`
	To       string `json:"to"`
	At       string `json:"at"`
	Deadline int64  `json:"deadline"`
	By       string `json:"by"`
}

func pendingFile() string { return filepath.Join(Paths.State, "update.json") }
func resultFile() string  { return filepath.Join(Paths.State, "update-result.json") }

// installDir: the folder this binary runs from (/opt/behemoth-agent).
func installDir() (string, error) {
	exe, err := os.Executable()
	if err != nil {
		return "", err
	}
	if real, err := filepath.EvalSymlinks(exe); err == nil {
		exe = real
	}
	return filepath.Dir(exe), nil
}

func selfUpdate(want string, api *Client, who string) (any, error) {
	supervised := os.Getenv("BEHEMOTH_AGENT_SUPERVISED") == "1" // tests: their own restart loop
	if !hasSupervisor() && !supervised {
		return nil, Fail(409, "NO_SUPERVISOR", "Self-update needs the agent's service (systemd / launchd).")
	}
	var p pendingNote
	if readJSON(pendingFile(), &p) && time.Now().UnixMilli() < p.Deadline+30_000 {
		return nil, Fail(409, "UPDATE_RUNNING", "An update to %s is already in progress.", p.To)
	}
	base := "/agent/go/" + target()
	var doc releaseDoc
	if err := api.JSON("GET", base+"/release.json", nil, &doc); err != nil {
		return nil, err
	}
	m, err := verifyRelease(doc, product())
	if err != nil {
		return nil, err
	}
	if want != "" && want != m.Version {
		return nil, Fail(409, "VERSION_MISMATCH", "Behemoth offers %s, not %s.", m.Version, want)
	}
	if compareVersions(m.Version, version) <= 0 {
		return nil, Fail(409, "UP_TO_DATE", "This agent already runs %s (Behemoth offers %s) — nothing to do.", version, m.Version)
	}
	bin, err := api.Request("GET", base+"/behemoth-agent", nil, 128<<20)
	if err != nil {
		return nil, err
	}
	if sha256Hex(bin) != m.Files["behemoth-agent"] {
		return nil, Fail(403, "BAD_BUNDLE", "behemoth-agent doesn't match the signed release.")
	}
	dest, err := installDir()
	if err != nil {
		return nil, err
	}
	next, prev := dest+".next", dest+".prev"
	_ = os.RemoveAll(next)
	if err := os.MkdirAll(next, 0o755); err != nil {
		return nil, err
	}
	if err := os.WriteFile(filepath.Join(next, "behemoth-agent"), bin, 0o755); err != nil {
		_ = os.RemoveAll(next)
		return nil, err
	}
	// Anything else that lives beside the binary (unit / plist copies) comes along.
	if ents, err := os.ReadDir(dest); err == nil {
		for _, d := range ents {
			if d.Name() == "behemoth-agent" || d.IsDir() {
				continue
			}
			if b, err := os.ReadFile(filepath.Join(dest, d.Name())); err == nil {
				_ = os.WriteFile(filepath.Join(next, d.Name()), b, 0o644)
			}
		}
	}
	_ = os.MkdirAll(Paths.State, 0o700)
	note := pendingNote{From: version, To: m.Version, At: time.Now().UTC().Format(time.RFC3339Nano), Deadline: time.Now().UnixMilli() + deadlineSeconds*1000, By: who}
	if err := writeJSONAtomic(pendingFile(), note); err != nil {
		return nil, err
	}
	_ = os.RemoveAll(prev)
	if err := os.Rename(dest, prev); err != nil {
		_ = os.Remove(pendingFile())
		return nil, err
	}
	if err := os.Rename(next, dest); err != nil {
		_ = os.Rename(prev, dest)
		_ = os.Remove(pendingFile())
		return nil, err
	}
	if hasSupervisor() {
		if err := armWatchdog(filepath.Join(prev, "behemoth-agent"), deadlineSeconds); err != nil {
			// No watchdog → don't risk it: put the old one straight back.
			_ = os.Rename(dest, next)
			_ = os.Rename(prev, dest)
			_ = os.RemoveAll(next)
			_ = os.Remove(pendingFile())
			return nil, err
		}
	}
	logf("updating %s → %s (asked by %s); restarting into the new version", version, m.Version, who)
	return map[string]any{"from": version, "to": m.Version, "restart": true, "deadlineSeconds": deadlineSeconds}, nil
}

// confirmUpdate: after the first good poll — the running version is the new one.
func confirmUpdate() {
	var p pendingNote
	if !readJSON(pendingFile(), &p) || p.To != version {
		return
	}
	_ = writeJSONAtomic(resultFile(), map[string]any{"status": "updated", "from": p.From, "to": p.To, "at": time.Now().UTC().Format(time.RFC3339Nano)})
	_ = os.Remove(pendingFile())
	disarmWatchdog()
	logf("update to %s confirmed (Behemoth reached) — the watchdog is off", p.To)
}

func lastUpdateResult() any {
	var r map[string]any
	if readJSON(resultFile(), &r) {
		return r
	}
	return nil
}

// rollbackMain: the WATCHDOG, run from the OLD copy (<dir>.prev).
func rollbackMain(wait int) int {
	if wait > 0 {
		time.Sleep(time.Duration(wait) * time.Second)
	}
	var p pendingNote
	if !readJSON(pendingFile(), &p) {
		return 0 // the new version confirmed itself — all good
	}
	here, err := installDir()
	if err != nil || !strings.HasSuffix(here, ".prev") {
		logf("rollback: refusing — not running from a .prev copy (%s)", here)
		return 1
	}
	dest := strings.TrimSuffix(here, ".prev")
	failed := dest + ".failed"
	_ = os.RemoveAll(failed)
	if dirExists(dest) {
		if err := os.Rename(dest, failed); err != nil {
			logf("rollback: %v", err)
			return 1
		}
	}
	if err := os.Rename(here, dest); err != nil {
		logf("rollback: %v", err)
		return 1
	}
	_ = writeJSONAtomic(resultFile(), map[string]any{"status": "rolled-back", "from": p.From, "to": p.To, "at": time.Now().UTC().Format(time.RFC3339Nano), "reason": fmt.Sprintf("%s didn't reach Behemoth within %d s", p.To, deadlineSeconds)})
	_ = os.Remove(pendingFile())
	logf("rollback: %s never reached Behemoth — back to %s (the failed copy is in %s)", p.To, p.From, failed)
	if hasSupervisor() {
		if err := restartService(); err != nil {
			logf("rollback: %v", err)
			return 1
		}
	}
	return 0
}
