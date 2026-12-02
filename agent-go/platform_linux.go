// =============================================================================
// platform_linux.go — The Linux side: systemd, nftables / UFW, the journal
// =============================================================================
//   userInfo        getent passwd (LDAP users too), else /etc/passwd
//   checkProcess    systemd unit / PM2 (as the site folder's owner) / Docker
//   serviceRun      restart / status of an approved site's process
//   deployStart     systemd-run as the deploy's user, then follow its journal
//   firewall        nftables (table inet behemoth_agent, sets with timeouts)
//                   or UFW (expiries swept from blocks.json)
//   sshPeers        ss: who has an SSH connection open right now
//   hostSources     nginx access log, SSH + UFW from the journal
//   armWatchdog     a one-shot systemd timer runs the OLD binary's
//                   "rollback" 60 s after a self-update
// =============================================================================

//go:build linux

package main

import (
	"encoding/json"
	"fmt"
	"os"
	"os/user"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

func platformName() string { return "linux" }

type uinfo struct {
	UID, GID int
	Home     string
}

func userInfo(name string) (uinfo, error) {
	if !userRE.MatchString(name) {
		return uinfo{}, Fail(400, "", "Run as: a Linux user name.")
	}
	if r := run(0, "getent", "passwd", name); r.OK {
		f := strings.Split(strings.TrimSpace(r.Stdout), ":")
		if len(f) >= 7 {
			uid, _ := strconv.Atoi(f[2])
			gid, _ := strconv.Atoi(f[3])
			return uinfo{uid, gid, f[5]}, nil
		}
	}
	if u, err := user.Lookup(name); err == nil {
		uid, _ := strconv.Atoi(u.Uid)
		gid, _ := strconv.Atoi(u.Gid)
		return uinfo{uid, gid, u.HomeDir}, nil
	}
	return uinfo{}, Fail(400, "", "There's no user \"%s\" on this server.", name)
}

func userNameOf(uid int) string {
	if r := run(0, "getent", "passwd", strconv.Itoa(uid)); r.OK {
		return strings.Split(r.Stdout, ":")[0]
	}
	if u, err := user.LookupId(strconv.Itoa(uid)); err == nil {
		return u.Username
	}
	return ""
}

func checkProcess(p map[string]any, root string) (*procEntry, error) {
	kind := orEmpty(p["kind"])
	if kind != "systemd" && kind != "pm2" && kind != "docker" {
		return &procEntry{Kind: "none"}, nil
	}
	name := orEmpty(p["name"])
	if !processNameRE.MatchString(name) {
		return nil, Fail(400, "", "Process name: letters, digits and @ . _ - only.")
	}
	switch kind {
	case "systemd":
		unit := name
		if !strings.Contains(name, ".") {
			unit = name + ".service"
		}
		if !run(0, "systemctl", "cat", "--no-pager", unit).OK {
			return nil, Fail(400, "", "There's no systemd unit \"%s\" on this server.", name)
		}
		return &procEntry{Kind: kind, Name: name}, nil
	case "docker":
		if !run(0, "docker", "inspect", "--format", "{{.Name}}", name).OK {
			return nil, Fail(400, "", "There's no Docker container \"%s\" on this server (or Docker isn't installed).", name)
		}
		return &procEntry{Kind: kind, Name: name}, nil
	}
	// PM2 belongs to a user: the owner of the site's folder.
	st, err := os.Stat(root)
	if err != nil {
		return nil, err
	}
	u := userNameOf(fileUID(st))
	if u == "" || fileUID(st) == 0 {
		return nil, Fail(400, "", "PM2: the site folder %s must belong to the user that runs PM2 (not root).", root)
	}
	return &procEntry{Kind: kind, Name: name, User: u}, nil
}

func serviceRun(p *procEntry, action string) runResult {
	long := 120 * time.Second
	switch p.Kind {
	case "systemd":
		if action == "restart" {
			return run(long, "systemctl", "restart", p.Name)
		}
		return run(0, "systemctl", "is-active", p.Name)
	case "docker":
		if action == "restart" {
			return run(long, "docker", "restart", p.Name)
		}
		return run(0, "docker", "inspect", "--format", "{{.State.Status}}", p.Name)
	}
	verb := "describe"
	if action == "restart" {
		verb = "restart"
	}
	return run(long, "runuser", "-u", p.User, "--", "pm2", verb, p.Name)
}

var unitRE = regexp.MustCompile(`^behemoth-agent-deploy-\d{10,}\.service$`)

func deployStart(e *allowEntry, runID string, report reportFn) (string, error) {
	unit := fmt.Sprintf("behemoth-agent-deploy-%d.service", time.Now().UnixMilli())
	args := []string{"--unit", unit, "--quiet", "--property=KillMode=mixed", "--description=Behemoth deploy", "--uid=" + e.User, "--working-directory=" + e.Cwd}
	keys := make([]string, 0, len(e.Env))
	for k := range e.Env {
		keys = append(keys, k)
	}
	sort.Strings(keys) // the same unit every time
	for _, k := range keys {
		args = append(args, "--setenv="+k+"="+e.Env[k])
	}
	args = append(args, fmt.Sprintf("--property=RuntimeMaxSec=%d", e.TimeoutMin*60), "--", e.Script)
	if r := run(0, "systemd-run", args...); !r.OK {
		return "", Fail(500, "", "Couldn't start the deploy: %s", cut(strings.TrimSpace(r.Stderr), 300))
	}
	go follow(unit, runID, report)
	return unit, nil
}

// follow a deploy unit's journal; every new line → report, until it ends.
func follow(unit, runID string, report reportFn) {
	if !unitRE.MatchString(unit) {
		return
	}
	cursor := ""
	for {
		time.Sleep(2 * time.Second)
		show := run(0, "systemctl", "show", unit, "--property=ActiveState,Result,ExecMainStatus", "--no-pager")
		props := map[string]string{}
		for _, l := range strings.Split(show.Stdout, "\n") {
			if i := strings.Index(l, "="); i > 0 {
				props[l[:i]] = l[i+1:]
			}
		}
		jargs := []string{"-u", unit, "-o", "cat", "--no-pager", "--show-cursor", "-n", "5000"}
		if cursor != "" {
			jargs = append(jargs, "--after-cursor="+cursor)
		}
		j := run(20*time.Second, "journalctl", jargs...)
		lines := strings.Split(j.Stdout, "\n")
		if len(lines) > 1 && strings.HasPrefix(lines[len(lines)-2], "-- cursor: ") {
			cursor = strings.TrimPrefix(lines[len(lines)-2], "-- cursor: ")
			lines = append(lines[:len(lines)-2], lines[len(lines)-1])
		}
		fresh := []string{}
		for _, l := range lines {
			if l != "" {
				fresh = append(fresh, l)
			}
		}
		as := props["ActiveState"]
		done := as == "" || as == "inactive" || as == "failed"
		code, hasCode := strconv.Atoi(props["ExecMainStatus"])
		ok := props["Result"] == "success" && code == 0
		st := "running"
		if done {
			st = map[bool]string{true: "success", false: "failed"}[ok]
		}
		var exit any
		if hasCode == nil {
			exit = code
		}
		report(map[string]any{"runId": runID, "unit": unit, "lines": fresh, "done": done, "status": st, "exitCode": exit})
		if done {
			return
		}
	}
}

// ---- firewall -----------------------------------------------------------------------
const nftTable = "behemoth_agent"

var fwBackend struct {
	sync.Once
	kind string
}

func firewallDetect() string {
	fwBackend.Do(func() {
		switch {
		case run(0, "nft", "--version").OK:
			fwBackend.kind = "nft"
		case run(0, "ufw", "--version").OK:
			fwBackend.kind = "ufw"
		default:
			fwBackend.kind = "none"
		}
	})
	return fwBackend.kind
}

func noFirewallHint() string { return "neither nftables nor UFW is installed" }

func nftEnsure() error {
	if run(0, "nft", "list", "table", "inet", nftTable).OK {
		return nil
	}
	script := strings.Join([]string{
		"add table inet " + nftTable,
		"add set inet " + nftTable + " block4 { type ipv4_addr; flags timeout; }",
		"add set inet " + nftTable + " block6 { type ipv6_addr; flags timeout; }",
		"add chain inet " + nftTable + " input { type filter hook input priority -10; policy accept; }",
		"add rule inet " + nftTable + " input ip saddr @block4 drop",
		"add rule inet " + nftTable + " input ip6 saddr @block6 drop",
	}, "\n")
	_ = os.MkdirAll(Paths.State, 0o700)
	tmp := filepath.Join(Paths.State, "nft-setup.nft")
	if err := os.WriteFile(tmp, []byte(script), 0o600); err != nil {
		return err
	}
	defer os.Remove(tmp)
	if r := run(0, "nft", "-f", tmp); !r.OK {
		return Fail(500, "", "nftables setup failed: %s", cut(strings.TrimSpace(r.Stderr), 200))
	}
	return nil
}

func setFor(ip string) string {
	if strings.Contains(ip, ":") {
		return "block6"
	}
	return "block4"
}

func fwAdd(kind, ip string, mins int, existed bool) error {
	if kind == "nft" {
		if err := nftEnsure(); err != nil {
			return err
		}
		run(0, "nft", "delete", "element", "inet", nftTable, setFor(ip), "{ "+ip+" }") // refresh the timeout
		if r := run(0, "nft", "add", "element", "inet", nftTable, setFor(ip), fmt.Sprintf("{ %s timeout %dm }", ip, mins)); !r.OK {
			return Fail(500, "", "nft: %s", cut(strings.TrimSpace(r.Stderr), 200))
		}
		return nil
	}
	if !existed {
		if r := run(0, "ufw", "insert", "1", "deny", "from", ip, "comment", "behemoth-agent"); !r.OK {
			return Fail(500, "", "ufw: %s", cut(strings.TrimSpace(r.Stderr), 200))
		}
	}
	return nil
}

func fwDel(kind, ip string) {
	if kind == "nft" {
		run(0, "nft", "delete", "element", "inet", nftTable, setFor(ip), "{ "+ip+" }")
	} else if kind == "ufw" {
		run(0, "ufw", "delete", "deny", "from", ip)
	}
}

func sshPeers() []string {
	r := run(0, "ss", "-Htn", "state", "established", "( sport = :22 )")
	var out []string
	for _, l := range strings.Split(r.Stdout, "\n") {
		f := strings.Fields(l)
		if len(f) == 0 {
			continue
		}
		a := f[len(f)-1]
		if i := strings.LastIndex(a, ":"); i > 0 {
			a = a[:i]
		}
		a = strings.TrimPrefix(strings.TrimSuffix(strings.TrimPrefix(a, "["), "]"), "::ffff:")
		out = append(out, a)
	}
	return out
}

// ---- logs ---------------------------------------------------------------------------------
func hostSources() []source {
	return []source{
		{ID: "host:nginx", Kind: "file", Path: "/var/log/nginx/access.log", Format: "nginx"},
		{ID: "host:ssh", Kind: "journal", Args: []string{"-u", "ssh", "-u", "sshd"}, Since: "24 hours ago", Format: "ssh"},
		{ID: "host:ufw", Kind: "journal", Args: []string{"-k"}, Since: "1 hour ago", Format: "ufw", Filter: "[UFW BLOCK]"},
	}
}

func readJournal(src source, cur *cursor) readResult {
	args := append(append([]string{}, src.Args...), "-o", "json", "--no-pager", "-n", "2000")
	if cur != nil && cur.Cursor != "" {
		args = append(args, "--after-cursor="+cur.Cursor)
	} else {
		args = append(args, "--since="+src.Since)
	}
	r := run(20*time.Second, "journalctl", args...)
	if !r.OK && r.Stdout == "" {
		return readResult{Next: cur, Missing: true}
	}
	c := ""
	if cur != nil {
		c = cur.Cursor
	}
	var lines []logLine
	for _, raw := range strings.Split(r.Stdout, "\n") {
		if raw == "" {
			continue
		}
		var j map[string]any
		if json.Unmarshal([]byte(raw), &j) != nil {
			continue
		}
		if s, ok := j["__CURSOR"].(string); ok && s != "" {
			c = s
		}
		msg := ""
		switch m := j["MESSAGE"].(type) {
		case string:
			msg = m
		case []any: // binary messages come as byte arrays
			b := make([]byte, 0, len(m))
			for _, x := range m {
				if f, ok := x.(float64); ok {
					b = append(b, byte(f))
				}
			}
			msg = string(b)
		}
		if src.Filter != "" && !strings.Contains(msg, src.Filter) {
			continue
		}
		t := time.Now().UnixMilli()
		if s, ok := j["__REALTIME_TIMESTAMP"].(string); ok {
			if us, err := strconv.ParseInt(s, 10, 64); err == nil && us > 0 {
				t = us / 1000
			}
		}
		lines = append(lines, logLine{T: t, Text: cut(msg, maxLine)})
	}
	return readResult{Lines: lines, Next: &cursor{Cursor: c}, Backfill: cur == nil}
}

// ---- self-update ------------------------------------------------------------------------
func hasSupervisor() bool { return dirExists("/run/systemd/system") }

const watchdogUnit = "behemoth-agent-rollback"

func armWatchdog(prevBinary string, seconds int) error {
	run(0, "systemctl", "stop", watchdogUnit+".timer", watchdogUnit+".service")
	run(0, "systemctl", "reset-failed", watchdogUnit+".timer", watchdogUnit+".service")
	r := run(0, "systemd-run", "--unit="+watchdogUnit, fmt.Sprintf("--on-active=%d", seconds), "--timer-property=AccuracySec=1s", "--description=Behemoth agent: roll back a failed update", prevBinary, "rollback")
	if !r.OK {
		return Fail(500, "NO_WATCHDOG", "Couldn't arm the rollback watchdog: %s", cut(strings.TrimSpace(r.Stderr), 200))
	}
	return nil
}

func disarmWatchdog() { run(0, "systemctl", "stop", watchdogUnit+".timer", watchdogUnit+".service") }

func restartService() error {
	if r := run(30*time.Second, "systemctl", "restart", "behemoth-agent"); !r.OK {
		return fmt.Errorf("systemctl restart behemoth-agent: %s", strings.TrimSpace(r.Stderr))
	}
	return nil
}
