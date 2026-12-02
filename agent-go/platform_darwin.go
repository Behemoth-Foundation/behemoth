// =============================================================================
// platform_darwin.go — The macOS side: launchd, pf, child-process deploys
// =============================================================================
//   userInfo        the directory service (os/user — no cgo needed on macOS)
//   checkProcess    a launchd job (label; "systemd" isn't on macOS) / PM2 (as
//                   the site folder's owner) / Docker
//   serviceRun      launchctl kickstart -k system/<label> / print, pm2, docker
//   deployStart     the script as a CHILD, as its user (setuid in the child,
//                   new process group, time limit); output streams to Behemoth
//   firewall        pf: table <behemoth_block> in the anchor
//                   com.apple/250.behemoth-agent (Apple's pf.conf already
//                   loads com.apple/*, so /etc/pf.conf is never edited);
//                   pf tables have no timeouts → the minute sweep ends blocks
//   sshPeers        netstat: who has an SSH connection open right now
//   hostSources     nginx's access log (Homebrew's places); no journal here
//   armWatchdog     the OLD binary's "rollback" as a detached process (its
//                   own session, so launchd doesn't take it down with us)
// =============================================================================

//go:build darwin

package main

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/user"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

func platformName() string { return "darwin" }

type uinfo struct {
	UID, GID int
	Home     string
}

func userInfo(name string) (uinfo, error) {
	if !userRE.MatchString(name) {
		return uinfo{}, Fail(400, "", "Run as: a macOS user name.")
	}
	u, err := user.Lookup(name)
	if err != nil {
		return uinfo{}, Fail(400, "", "There's no user \"%s\" on this Mac.", name)
	}
	uid, _ := strconv.Atoi(u.Uid)
	gid, _ := strconv.Atoi(u.Gid)
	return uinfo{uid, gid, u.HomeDir}, nil
}

func userNameOf(uid int) string {
	if u, err := user.LookupId(strconv.Itoa(uid)); err == nil {
		return u.Username
	}
	return ""
}

func checkProcess(p map[string]any, root string) (*procEntry, error) {
	kind := orEmpty(p["kind"])
	if kind != "launchd" && kind != "systemd" && kind != "pm2" && kind != "docker" {
		return &procEntry{Kind: "none"}, nil
	}
	name := orEmpty(p["name"])
	if !processNameRE.MatchString(name) {
		return nil, Fail(400, "", "Process name: letters, digits and @ . _ - only.")
	}
	switch kind {
	case "systemd":
		return nil, Fail(400, "", "macOS has no systemd — use the launchd job's label (kind \"launchd\").")
	case "launchd":
		if !run(0, "launchctl", "print", "system/"+name).OK {
			return nil, Fail(400, "", "There's no launchd job \"%s\" in the system domain on this Mac.", name)
		}
		return &procEntry{Kind: kind, Name: name}, nil
	case "docker":
		if !run(0, "docker", "inspect", "--format", "{{.Name}}", name).OK {
			return nil, Fail(400, "", "There's no Docker container \"%s\" on this Mac (or Docker isn't installed).", name)
		}
		return &procEntry{Kind: kind, Name: name}, nil
	}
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
	case "launchd":
		if action == "restart" {
			return run(long, "launchctl", "kickstart", "-k", "system/"+p.Name)
		}
		r := run(0, "launchctl", "print", "system/"+p.Name)
		state := "stopped"
		for _, l := range strings.Split(r.Stdout, "\n") {
			if s := strings.TrimSpace(l); strings.HasPrefix(s, "state = ") {
				state = strings.TrimPrefix(s, "state = ")
				break
			}
		}
		return runResult{OK: r.OK && state == "running", Stdout: state}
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
	return run(long, "sudo", "-u", p.User, "-H", "--", "pm2", verb, p.Name)
}

// follow: host updates (host.go) are Linux only — requireHost refuses them
// on macOS before this could ever be reached.
func follow(unit, runID string, report reportFn) {}

// deployStart: no systemd-run on macOS → the script as our child, as its user.
func deployStart(e *allowEntry, runID string, report reportFn) (string, error) {
	u, err := userInfo(e.User)
	if err != nil {
		return "", err
	}
	unit := fmt.Sprintf("behemoth-agent-deploy-%d", time.Now().UnixMilli())
	ctx, cancel := context.WithTimeout(context.Background(), time.Duration(e.TimeoutMin)*time.Minute)
	cmd := exec.CommandContext(ctx, e.Script)
	cmd.Dir = e.Cwd
	env := []string{"PATH=" + safePath, "LANG=C", "HOME=" + u.Home, "USER=" + e.User, "LOGNAME=" + e.User}
	for k, v := range e.Env {
		env = append(env, k+"="+v)
	}
	cmd.Env = env
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if u.UID != 0 {
		cmd.SysProcAttr.Credential = &syscall.Credential{Uid: uint32(u.UID), Gid: uint32(u.GID)}
	}
	// The whole process group goes when the time limit hits.
	cmd.Cancel = func() error { return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL) }
	pr, pw := io.Pipe()
	cmd.Stdout, cmd.Stderr = pw, pw
	if err := cmd.Start(); err != nil {
		cancel()
		return "", Fail(500, "", "Couldn't start the deploy: %v", err)
	}
	var mu sync.Mutex
	var pending []string
	go func() {
		sc := bufio.NewScanner(pr)
		sc.Buffer(make([]byte, 64*1024), 1024*1024)
		for sc.Scan() {
			mu.Lock()
			pending = append(pending, sc.Text())
			mu.Unlock()
		}
	}()
	go func() {
		defer cancel()
		done := make(chan error, 1)
		go func() { done <- cmd.Wait() }()
		tick := time.NewTicker(2 * time.Second)
		defer tick.Stop()
		take := func() []string {
			mu.Lock()
			defer mu.Unlock()
			l := pending
			pending = nil
			if l == nil {
				l = []string{}
			}
			return l
		}
		for {
			select {
			case <-tick.C:
				report(map[string]any{"runId": runID, "unit": unit, "lines": take(), "done": false, "status": "running", "exitCode": nil})
			case err := <-done:
				pw.Close()
				time.Sleep(200 * time.Millisecond) // let the reader drain
				code := 0
				if err != nil {
					code = -1
					if ee, ok := err.(*exec.ExitError); ok {
						code = ee.ExitCode()
					}
				}
				st := "success"
				if code != 0 {
					st = "failed"
				}
				report(map[string]any{"runId": runID, "unit": unit, "lines": take(), "done": true, "status": st, "exitCode": code})
				return
			}
		}
	}()
	return unit, nil
}

// ---- firewall (pf) ------------------------------------------------------------------
const pfAnchor = "com.apple/250.behemoth-agent"
const pfTable = "behemoth_block"

var fwBackend struct {
	sync.Once
	kind string
}

func firewallDetect() string {
	fwBackend.Do(func() {
		if have("pfctl") {
			fwBackend.kind = "pf"
		} else {
			fwBackend.kind = "none"
		}
	})
	return fwBackend.kind
}

func noFirewallHint() string { return "pfctl is missing" }

var pfReady bool

func pfEnsure() error {
	if pfReady {
		return nil
	}
	rules := fmt.Sprintf("table <%s> persist\nblock drop in quick from <%s>\n", pfTable, pfTable)
	cmd := exec.Command("/sbin/pfctl", "-a", pfAnchor, "-f", "-")
	cmd.Env = []string{"PATH=" + safePath, "LANG=C"}
	cmd.Stdin = strings.NewReader(rules)
	if out, err := cmd.CombinedOutput(); err != nil {
		return Fail(500, "", "pf setup failed: %s", cut(strings.TrimSpace(string(out)), 200))
	}
	// pf is off by default on macOS: switch it on (Apple's own rules stay as they are).
	run(0, "pfctl", "-E")
	pfReady = true
	return nil
}

func fwAdd(_ string, ip string, _ int, _ bool) error {
	if err := pfEnsure(); err != nil {
		return err
	}
	if r := run(0, "pfctl", "-a", pfAnchor, "-t", pfTable, "-T", "add", ip); !r.OK {
		return Fail(500, "", "pfctl: %s", cut(strings.TrimSpace(r.Stderr), 200))
	}
	// Drop connections that are already open from it.
	run(0, "pfctl", "-k", ip)
	return nil
}

func fwDel(_ string, ip string) {
	run(0, "pfctl", "-a", pfAnchor, "-t", pfTable, "-T", "delete", ip)
}

func sshPeers() []string {
	r := run(0, "netstat", "-anp", "tcp")
	var out []string
	for _, l := range strings.Split(r.Stdout, "\n") {
		f := strings.Fields(l)
		// Proto Recv-Q Send-Q Local Foreign (state)
		if len(f) < 6 || f[5] != "ESTABLISHED" || !strings.HasSuffix(f[3], ".22") {
			continue
		}
		a := f[4]
		if i := strings.LastIndex(a, "."); i > 0 {
			a = a[:i]
		}
		out = append(out, a)
	}
	return out
}

// ---- logs -------------------------------------------------------------------------------
func hostSources() []source {
	for _, p := range []string{"/opt/homebrew/var/log/nginx/access.log", "/usr/local/var/log/nginx/access.log", "/var/log/nginx/access.log"} {
		if _, err := os.Stat(p); err == nil {
			return []source{{ID: "host:nginx", Kind: "file", Path: p, Format: "nginx"}}
		}
	}
	return nil
}

func readJournal(_ source, cur *cursor) readResult { return readResult{Next: cur, Missing: true} }

// ---- self-update -------------------------------------------------------------------------
func hasSupervisor() bool { return fileExists("/Library/LaunchDaemons/com.behemoth.agent.plist") }

func armWatchdog(prevBinary string, seconds int) error {
	cmd := exec.Command(prevBinary, "rollback", "--wait", strconv.Itoa(seconds))
	cmd.Env = []string{"PATH=" + safePath, "LANG=C", "BEHEMOTH_AGENT_ETC=" + Paths.Etc, "BEHEMOTH_AGENT_STATE=" + Paths.State}
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err := cmd.Start(); err != nil {
		return Fail(500, "NO_WATCHDOG", "Couldn't start the rollback watchdog: %v", err)
	}
	_ = cmd.Process.Release()
	return nil
}

func disarmWatchdog() {} // it finds no pending update and exits by itself

func restartService() error {
	if r := run(30*time.Second, "launchctl", "kickstart", "-k", "system/com.behemoth.agent"); !r.OK {
		return fmt.Errorf("launchctl kickstart: %s", strings.TrimSpace(r.Stderr))
	}
	return nil
}
