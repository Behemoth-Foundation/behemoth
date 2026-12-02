// =============================================================================
// main.go — `behemoth-agent …` (the Go agent: one static binary)
// =============================================================================
//   behemoth-agent run                 the service (systemd / launchd run this)
//   behemoth-agent enroll --url https://… --token T [--pin B64] [--name "Web 1"]
//                         [--no-host-logs] [--new-code]
//       Makes this agent's key pair (the private key never leaves this
//       server), sets up its "Behemoth agent — <name>" code (QR via
//       qrencode if installed — scan it, then type a code to prove it works)
//       and registers with Behemoth using the one-time token.
//       Already enrolled with the Node agent? The Go agent uses the SAME
//       files — no need to enrol again.
//   behemoth-agent status              what's set up + the allow-list
//   behemoth-agent forget <id>         take an entry off the allow-list
//   behemoth-agent new-code            a new authenticator entry
//   behemoth-agent rollback [--wait N] the update watchdog (update.go)
//   behemoth-agent version
// Everything except `version` needs root.
// =============================================================================

package main

import (
	"bufio"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/x509"
	"encoding/base64"
	"encoding/pem"
	"fmt"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
)

func die(format string, a ...any) {
	fmt.Fprintf(os.Stderr, "✖  %s\n", fmt.Sprintf(format, a...))
	os.Exit(1)
}

func okf(format string, a ...any) { fmt.Printf("✔  %s\n", fmt.Sprintf(format, a...)) }

type cliArgs struct {
	pos   []string
	opt   map[string]string
	flags map[string]bool
}

func parseArgs(argv []string) cliArgs {
	a := cliArgs{opt: map[string]string{}, flags: map[string]bool{}}
	for i := 0; i < len(argv); i++ {
		s := argv[i]
		if strings.HasPrefix(s, "--") {
			k := s[2:]
			switch k {
			case "no-host-logs", "new-code", "yes":
				a.flags[k] = true
			default:
				if i+1 < len(argv) {
					i++
					a.opt[k] = argv[i]
				}
			}
		} else {
			a.pos = append(a.pos, s)
		}
	}
	return a
}

func ask(q string) string {
	tty, err := os.Open("/dev/tty") // even when the installer was piped into bash
	if err != nil {
		return ""
	}
	defer tty.Close()
	fmt.Print(q)
	l, _ := bufio.NewReader(tty).ReadString('\n')
	return strings.TrimSpace(l)
}

// hasTTY: a terminal we can really open (a container has /dev/tty but none behind it).
func hasTTY() bool {
	f, err := os.Open("/dev/tty")
	if err != nil {
		return false
	}
	f.Close()
	return true
}

func showCode(secret, name string) {
	uri := totpURI(secret, name, "Behemoth agent")
	fmt.Printf("\nAdd this server's code to your authenticator app — entry \"Behemoth agent: %s\".\n", name)
	fmt.Print("Behemoth asks for it to approve a script / .env / site on this server, to run a deploy and to save a .env.\n\n")
	if bin, err := lookPath("qrencode"); err == nil {
		c := exec.Command(bin, "-t", "ANSIUTF8", uri)
		c.Stdout = os.Stdout
		if c.Run() != nil {
			fmt.Println(uri)
		}
	} else {
		fmt.Printf("(No qrencode here — add it by hand.)\n%s\n\n", uri)
	}
	spaced := regexp.MustCompile(`(.{4})`).ReplaceAllString(secret, "$1 ")
	fmt.Printf("Secret (type it in instead of scanning): %s\n\n", strings.TrimSpace(spaced))
}

func setupCode(name string, fresh bool) {
	if !fresh {
		if b, err := os.ReadFile(Paths.Totp); err == nil && strings.TrimSpace(string(b)) != "" {
			okf("Keeping this server's existing authenticator entry (--new-code for a new one).")
			return
		}
	}
	secret := totpGenerateSecret()
	showCode(secret, name)
	if hasTTY() {
		for i := 0; i < 5; i++ {
			code := ask("Type the 6-digit code it shows now (proves the entry works): ")
			if code != "" && totpVerify(secret, code, 0, time.Now()) != 0 {
				break
			}
			if i == 4 {
				die("The codes didn't match — run enroll again (and check the phone's clock).")
			}
			fmt.Println("That code doesn't match — try the current one.")
		}
	} else {
		fmt.Println("(No terminal to type a code into — make sure the entry is in your authenticator.)")
	}
	if err := os.WriteFile(Paths.Totp, []byte(secret+"\n"), 0o600); err != nil {
		die("%v", err)
	}
	okf("Authenticator entry set up.")
}

func enroll(a cliArgs) {
	rawURL, token := a.opt["url"], a.opt["token"]
	if rawURL == "" || token == "" {
		die("Usage: behemoth-agent enroll --url https://… --token … [--pin …] [--name …]")
	}
	u, err := url.Parse(rawURL)
	if err != nil || u.Scheme != "https" {
		die("Behemoth's address must be https://.")
	}
	origin := u.Scheme + "://" + u.Host
	for _, d := range []string{Paths.Etc, Paths.Allow, Paths.State} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			die("%v", err)
		}
	}
	_ = os.Chmod(Paths.Etc, 0o700)
	host, _ := os.Hostname()
	name := cut(firstNonEmpty(a.opt["name"], host), 60)
	pin := a.opt["pin"]
	if pin != "" {
		pemB, err := fetchPinnedCert(origin, pin)
		if err != nil {
			die("%v", err)
		}
		if err := os.WriteFile(Paths.CA, pemB, 0o644); err != nil {
			die("%v", err)
		}
		okf("Behemoth's certificate matches the pin — trusted.")
	} else {
		_ = os.Remove(Paths.CA)
	}
	// A new identity for every enrolment (the old one is useless once removed).
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		die("%v", err)
	}
	der, _ := x509.MarshalPKCS8PrivateKey(priv)
	if err := os.WriteFile(Paths.Key, pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der}), 0o600); err != nil {
		die("%v", err)
	}
	setupCode(name, a.flags["new-code"])
	spki, _ := x509.MarshalPKIXPublicKey(pub)
	api, err := newClient(agentConfig{URL: origin, AgentID: "enroll", Pin: pin}, priv, 30*time.Second)
	if err != nil {
		die("%v", err)
	}
	s := snapshot()
	var r struct {
		AgentID string `json:"agentId"`
		Name    string `json:"name"`
	}
	if err := api.JSON("POST", "/api/agent/enroll", map[string]any{"token": token, "publicKey": base64.StdEncoding.EncodeToString(spki), "name": name, "hostname": s["hostname"], "os": s["os"], "version": version}, &r); err != nil {
		die("Behemoth refused the enrolment: %v", err)
	}
	hl := !a.flags["no-host-logs"]
	cfg := agentConfig{URL: origin, AgentID: r.AgentID, Name: firstNonEmpty(r.Name, name), Pin: pin, HostLogs: &hl, EnrolledAt: time.Now().UTC().Format(time.RFC3339)}
	if err := writeJSONAtomic(Paths.Config, cfg); err != nil {
		die("%v", err)
	}
	okf("Enrolled as \"%s\" (%s).", cfg.Name, r.AgentID)
}

func statusCmd() {
	var cfg agentConfig
	if !readJSON(Paths.Config, &cfg) {
		die("Not enrolled.")
	}
	pinned := ""
	if cfg.Pin != "" {
		pinned = " (pinned certificate)"
	}
	logs := "on"
	if !cfg.hostLogsOn() {
		logs = "off"
	}
	fmt.Printf("Behemoth agent %s (Go, %s)\n  Behemoth:  %s%s\n  Agent:     %s (%s)\n  Host logs: %s\n\nAllow-list:\n", version, target(), cfg.URL, pinned, cfg.Name, cfg.AgentID, logs)
	list := allowList()
	if len(list) == 0 {
		fmt.Println("  (empty — approve sites / deploy configs in Behemoth)")
	}
	for _, e := range list {
		fmt.Printf("  %s  %-6s  %s  — approved by %s %s\n", e.ID, e.Kind, e.Name, e.ApprovedBy, e.ApprovedAt)
	}
}

func main() {
	if len(os.Args) < 2 {
		fmt.Println("Usage: behemoth-agent run | enroll --url … --token … [--pin …] [--name …] [--no-host-logs] [--new-code]\n       behemoth-agent status | forget <id> | new-code | version")
		os.Exit(2)
	}
	cmd := os.Args[1]
	a := parseArgs(os.Args[2:])
	if cmd == "version" || cmd == "--version" {
		fmt.Printf("%s (%s)\n", version, target())
		return
	}
	if os.Geteuid() != 0 {
		die("Run it as root (sudo behemoth-agent …).")
	}
	switch cmd {
	case "run":
		os.Exit(runAgent())
	case "enroll":
		enroll(a)
	case "status":
		statusCmd()
	case "forget":
		id := ""
		if len(a.pos) > 0 {
			id = a.pos[0]
		}
		if allowGet(id, "") == nil {
			die("No entry %s.", id)
		}
		_ = os.Remove(filepath.Join(Paths.Allow, id+".json"))
		okf("Removed %s from the allow-list.", id)
	case "new-code":
		var cfg agentConfig
		readJSON(Paths.Config, &cfg)
		host, _ := os.Hostname()
		setupCode(firstNonEmpty(cfg.Name, host), true)
		fmt.Println("The agent picks it up immediately (no restart needed).")
	case "backup-runner": // Phase 18b: started by backup.run in a systemd unit (backup_runner.go)
		os.Exit(cmdBackupRunner(a.pos))
	case "rollback":
		w, _ := strconv.Atoi(a.opt["wait"])
		os.Exit(rollbackMain(w))
	default:
		die("Unknown command %q.", cmd)
	}
}
