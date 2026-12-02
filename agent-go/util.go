// =============================================================================
// util.go — Shared pieces of the Go agent
// =============================================================================
//   Paths            where the agent keeps things (the SAME files as the Node
//                    agent: a server can switch agents and keep its key, its
//                    authenticator entry and its allow-list)
//   Fail / AgentErr  an error with an HTTP-ish status + code (sent to Behemoth)
//   logf()           one line to stdout (→ journalctl / the launchd log)
//   run()            a program with a fixed PATH, never a shell
//   readJSON / writeJSONAtomic / readSecretFile
// =============================================================================

package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"time"
)

// version is set at build time: -ldflags "-X main.version=0.2.0".
var version = "0.0.0-dev"

func envOr(k, def string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return def
}

// Paths — overridable with BEHEMOTH_AGENT_ETC / BEHEMOTH_AGENT_STATE (tests).
type pathSet struct {
	Etc, Config, Key, CA, Totp, Allow, Trusted, ReleaseKeys string
	State, Cursors, EnvBackups, Blocks, LastStep            string
}

var Paths = func() pathSet {
	etc := envOr("BEHEMOTH_AGENT_ETC", "/etc/behemoth-agent")
	st := envOr("BEHEMOTH_AGENT_STATE", "/var/lib/behemoth-agent")
	return pathSet{
		Etc:         etc,
		Config:      filepath.Join(etc, "agent.json"), // { url, agentId, name, pin, hostLogs }
		Key:         filepath.Join(etc, "key.pem"),    // Ed25519 private key (PKCS#8 PEM)
		CA:          filepath.Join(etc, "server.pem"), // Behemoth's pinned certificate
		Totp:        filepath.Join(etc, "totp"),       // the agent's authenticator secret
		Allow:       filepath.Join(etc, "allow.d"),
		Trusted:     filepath.Join(etc, "trusted"),
		ReleaseKeys: filepath.Join(etc, "release-keys"),
		State:       st,
		Cursors:     filepath.Join(st, "cursors.json"),
		EnvBackups:  filepath.Join(st, "env-backups"),
		Blocks:      filepath.Join(st, "blocks.json"),
		LastStep:    filepath.Join(st, "last-step"),
	}
}()

// AgentErr is what a refused command sends back: { message, status, code,
// risky? } — risky: the reasons a Docker create / compose up needs the code
// (docker.go), so Vessels can show them before asking for it.
type AgentErr struct {
	Status  int
	Message string
	Code    string
	Risky   []string
}

func (e *AgentErr) Error() string { return e.Message }

func Fail(status int, code, format string, a ...any) error {
	return &AgentErr{Status: status, Message: fmt.Sprintf(format, a...), Code: code}
}

// errInfo → (status, message, code) for any error.
func errInfo(err error) (int, string, string) {
	var ae *AgentErr
	if errors.As(err, &ae) {
		return ae.Status, ae.Message, ae.Code
	}
	return 500, err.Error(), ""
}

func logf(format string, a ...any) {
	fmt.Printf("%s %s\n", time.Now().UTC().Format("2006-01-02T15:04:05.000Z"), fmt.Sprintf(format, a...))
}

const safePath = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

type runResult struct {
	OK     bool
	Code   int
	Stdout string
	Stderr string
}

// run a program (no shell), fixed PATH + LANG=C (+ extra env). Never panics.
func run(timeout time.Duration, name string, args ...string) runResult {
	return runEnv(timeout, nil, name, args...)
}

func runEnv(timeout time.Duration, env []string, name string, args ...string) runResult {
	if timeout <= 0 {
		timeout = 30 * time.Second
	}
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	bin, err := lookPath(name)
	if err != nil {
		return runResult{OK: false, Code: 127, Stderr: err.Error()}
	}
	cmd := exec.CommandContext(ctx, bin, args...)
	cmd.Env = append([]string{"PATH=" + safePath, "LANG=C"}, env...)
	var out, errb bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = &errb
	err = cmd.Run()
	r := runResult{OK: err == nil, Stdout: out.String(), Stderr: errb.String()}
	if err != nil {
		var ee *exec.ExitError
		if errors.As(err, &ee) {
			r.Code = ee.ExitCode()
		} else {
			r.Code = -1
		}
		if r.Stderr == "" {
			r.Stderr = err.Error()
		}
	}
	return r
}

// lookPath finds a program on the FIXED path only (never the caller's PATH).
func lookPath(name string) (string, error) {
	if filepath.IsAbs(name) {
		return name, nil
	}
	for _, d := range filepath.SplitList(safePath) {
		p := filepath.Join(d, name)
		if st, err := os.Stat(p); err == nil && !st.IsDir() && st.Mode()&0o111 != 0 {
			return p, nil
		}
	}
	return "", fmt.Errorf("%s: not installed", name)
}

func have(name string) bool { _, err := lookPath(name); return err == nil }

// readJSON into v; false if missing / broken.
func readJSON(file string, v any) bool {
	b, err := os.ReadFile(file)
	if err != nil {
		return false
	}
	return json.Unmarshal(b, v) == nil
}

// writeJSONAtomic: a root-only (0600) file, never half-written.
func writeJSONAtomic(file string, v any) error {
	b, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	tmp := fmt.Sprintf("%s.%d.tmp", file, os.Getpid())
	if err := os.WriteFile(tmp, append(b, '\n'), 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, file)
}

// readSecretFile: must be root's alone (owner root, no group / other bits).
func readSecretFile(file, what string) (string, error) {
	st, err := os.Stat(file)
	if err != nil {
		return "", Fail(503, "AGENT_SETUP", "%s is missing (%s) — re-run the agent installer.", what, file)
	}
	if fileUID(st) != 0 || st.Mode().Perm()&0o077 != 0 {
		return "", Fail(503, "AGENT_PERMS", "%s must be owned by root with mode 600.", file)
	}
	b, err := os.ReadFile(file)
	return string(b), err
}

func errorsAs(err error, target any) bool { return errors.As(err, target) }
