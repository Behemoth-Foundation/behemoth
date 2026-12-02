// =============================================================================
// host.go — "This is Behemoth's host" (Phase 18b, slice 1)
// =============================================================================
// When Behemoth itself runs in Docker, it can't see or touch the server it
// runs on (that would need root on the host from inside a container — the
// very thing the container is there to prevent). So Services, Ubuntu updates
// + reboot and the host firewall were hidden. Run THIS agent on the Docker
// host and approve one allow-list entry of kind "host" (with this agent's
// own code, like every approval), and Behemoth gets those back — through
// the agent, which keeps its own rules:
//
//   command              code?  what
//   host.services        no     systemctl show for the units Behemoth asks
//                               about (names checked; status only)
//   host.service         YES    start / stop / restart / reload ONE unit —
//                               never stop nginx, SSH, Docker or containerd
//                               (Behemoth / your way back in live on them),
//                               never touch this agent itself (Agents app →
//                               Update is how it restarts)
//   host.updates         no     `apt list --upgradable` + reboot needed?
//                               (the same answer as services/security.js)
//   host.upgrade         YES    apt (security only / all) and, after it, a
//                               reboot in N minutes — always, or only when
//                               the packages need one. Runs in a systemd
//                               unit; its log streams to Behemoth like a
//                               deploy's (follow() in platform_linux.go)
//   host.reboot          YES    shutdown -r +N
//   host.reboot.cancel   YES    shutdown -c
//
// Every one of them first checks that a "host" entry is approved — without
// it the commands don't exist, whatever Behemoth sends. Linux only.
// =============================================================================

package main

import (
	"fmt"
	"os"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"time"
)

var (
	// A systemd unit name (without ".service"): no paths, no options.
	unitNameRE = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9@._-]{0,99}$`)
	// "openssl/noble-updates,noble-security 3.0.13-0ubuntu3.5 amd64 [upgradable from: 3.0.13-0ubuntu3.4]"
	aptLineRE = regexp.MustCompile(`^([^/\s]+)/(\S+)\s+(\S+)\s+\S+\s+\[upgradable from:\s*([^\]]+)\]`)
	usecRE    = regexp.MustCompile(`USEC=(\d+)`)
)

var hostActions = []string{"restart", "reload", "stop", "start"}

// Never STOPPED from Behemoth: the web server in front of it, your SSH way
// back in, and the Docker engine Behemoth itself runs in. = server's
// NEVER_STOP (services/services.js) + docker / containerd.
var hostNeverStop = toSet("nginx", "ssh", "sshd", "docker", "containerd")

// Not touched at all: this agent (it would cut its own answer off).
var hostNeverTouch = toSet("behemoth-agent")

// cleanHost: the allow-list entry that turns the host commands on.
// { kind:'host', id, name } — the id is Behemoth's id for THIS agent.
func cleanHost(e map[string]any) (*allowEntry, error) {
	id := jsStr(e["id"])
	if !idRE.MatchString(id) {
		return nil, Fail(400, "", "Bad id.")
	}
	if runtime.GOOS != "linux" {
		return nil, Fail(400, "", "Only a Linux server can be Behemoth's host.")
	}
	return &allowEntry{Kind: "host", ID: id, Name: cut(firstNonEmpty(orEmpty(e["name"]), "Behemoth's host"), 120), Hash: hostHash()}, nil
}

// hostHash = server/src/agents/hash.js hostHash (nothing to change in it but its kind).
func hostHash() string { return fp([]any{"host"}) }

// requireHost: the host commands only exist with an approved "host" entry.
func requireHost() error {
	if runtime.GOOS != "linux" {
		return Fail(400, "", "Host commands are for a Linux server.")
	}
	for _, e := range allowList() {
		if e.Kind == "host" {
			return nil
		}
	}
	return Fail(403, "NOT_HOST", "This server isn't approved as Behemoth's host (Agents app → the agent → \"Behemoth's host\", with this agent's code).")
}

// ---- system services -------------------------------------------------------------
var hostProps = []string{"Id", "Description", "LoadState", "ActiveState", "SubState", "MainPID", "ActiveEnterTimestamp", "MemoryCurrent"}

func hostUnits(a map[string]any) ([]string, error) {
	arr, _ := a["units"].([]any)
	if len(arr) == 0 || len(arr) > 40 {
		return nil, Fail(400, "", "Ask about 1 to 40 services.")
	}
	out := []string{}
	for _, u := range arr {
		n := strings.TrimSuffix(jsStr(u), ".service")
		if !unitNameRE.MatchString(n) {
			return nil, Fail(400, "", "\"%s\" isn't a service name.", cut(n, 60))
		}
		out = append(out, n)
	}
	return out, nil
}

// hostServices → { available, units: [...] } — the same shape as the server's systemdList().
func hostServices(a map[string]any) (any, error) {
	if err := requireHost(); err != nil {
		return nil, err
	}
	units, err := hostUnits(a)
	if err != nil {
		return nil, err
	}
	args := []string{"show"}
	for _, u := range units {
		args = append(args, u+".service")
	}
	args = append(args, "--property="+strings.Join(hostProps, ","), "--no-pager")
	r := run(10*time.Second, "systemctl", args...)
	if !r.OK && r.Stdout == "" {
		return map[string]any{"available": false, "reason": "systemctl failed: " + cut(strings.TrimSpace(r.Stderr), 200), "units": []any{}}, nil
	}
	list := []map[string]any{}
	for _, block := range regexp.MustCompile(`\n\s*\n`).Split(strings.TrimSpace(r.Stdout), -1) {
		u := map[string]string{}
		for _, l := range strings.Split(block, "\n") {
			if i := strings.Index(l, "="); i > 0 {
				u[l[:i]] = l[i+1:]
			}
		}
		name := strings.TrimSuffix(u["Id"], ".service")
		if name == "" {
			continue
		}
		var mem, pid, started any
		if m, err := strconv.ParseUint(u["MemoryCurrent"], 10, 64); err == nil && m < 1<<60 { // [not set] = a huge number
			mem = m
		}
		if p, _ := strconv.Atoi(u["MainPID"]); p > 0 {
			pid = p
		}
		// "Sun 2026-11-15 09:12:03 UTC" → ms since 1970 (as the server sends it).
		if u["ActiveState"] == "active" {
			if t, err := time.Parse("Mon 2006-01-02 15:04:05 MST", u["ActiveEnterTimestamp"]); err == nil {
				started = t.UnixMilli()
			}
		}
		list = append(list, map[string]any{
			"name": name, "description": u["Description"], "installed": u["LoadState"] == "loaded",
			"active": u["ActiveState"], "sub": u["SubState"], "pid": pid, "memory": mem, "startedAt": started,
			"canStop": !hostNeverStop[name] && !hostNeverTouch[name],
		})
	}
	return map[string]any{"available": true, "units": list}, nil
}

func hostService(a map[string]any, who string) (any, error) {
	if err := requireHost(); err != nil {
		return nil, err
	}
	name := strings.TrimSuffix(jsStr(a["unit"]), ".service")
	act := jsStr(a["action"])
	if !unitNameRE.MatchString(name) {
		return nil, Fail(400, "", "That isn't a service name.")
	}
	if !contains(hostActions, act) {
		return nil, Fail(400, "", "Action must be one of: %s.", strings.Join(hostActions, ", "))
	}
	if hostNeverTouch[name] {
		return nil, Fail(403, "", "The agent doesn't restart itself from here — the Agents app's Update does that safely.")
	}
	if act == "stop" && hostNeverStop[name] {
		why := map[string]string{
			"nginx": "Stopping nginx would cut off Behemoth itself (and every site behind nginx). Restart it instead.",
			"ssh":   "Stopping SSH would remove your way back into the server. Restart it instead.",
		}
		why["sshd"] = why["ssh"]
		msg := firstNonEmpty(why[name], fmt.Sprintf("Stopping %s would stop Behemoth itself (it runs in Docker here). Restart it instead.", name))
		return nil, Fail(403, "", "%s", msg)
	}
	if err := checkCode(jsStr(a["code"]), who); err != nil {
		return nil, err
	}
	r := run(120*time.Second, "systemctl", act, name+".service")
	logf("%s: host service %s %s%s", who, act, name, map[bool]string{true: "", false: " FAILED"}[r.OK])
	if !r.OK {
		return nil, Fail(500, "", "systemctl %s %s failed: %s", act, name, cut(strings.TrimSpace(r.Stderr), 300))
	}
	return map[string]any{"ok": true}, nil
}

// ---- Ubuntu updates ------------------------------------------------------------------
// hostUpdates = services/security.js updates(), read on the host.
func hostUpdates() (any, error) {
	if err := requireHost(); err != nil {
		return nil, err
	}
	r := run(60*time.Second, "apt", "list", "--upgradable")
	if !r.OK && r.Stdout == "" {
		return map[string]any{"available": false, "reason": "apt failed: " + cut(strings.TrimSpace(r.Stderr), 200)}, nil
	}
	pkgs := []map[string]any{}
	sec := 0
	for _, l := range strings.Split(r.Stdout, "\n") {
		if m := aptLineRE.FindStringSubmatch(l); m != nil {
			s := strings.Contains(m[2], "-security")
			if s {
				sec++
			}
			pkgs = append(pkgs, map[string]any{"name": m[1], "to": m[3], "from": m[4], "security": s})
		}
	}
	reboot := map[string]any{"required": false, "packages": []string{}}
	if _, err := os.Stat("/var/run/reboot-required"); err == nil {
		because := []string{}
		seen := map[string]bool{}
		if b, err := os.ReadFile("/var/run/reboot-required.pkgs"); err == nil {
			for _, p := range strings.Split(string(b), "\n") {
				if p != "" && !seen[p] {
					seen[p] = true
					because = append(because, p)
				}
			}
		}
		reboot = map[string]any{"required": true, "packages": because}
	}
	var listsAt any
	for _, p := range []string{"/var/lib/apt/periodic/update-success-stamp", "/var/lib/apt/lists"} {
		if st, err := os.Stat(p); err == nil {
			listsAt = st.ModTime().UnixMilli()
			break
		}
	}
	return map[string]any{"available": true, "packages": pkgs, "security": sec, "reboot": reboot, "listsUpdatedAt": listsAt, "scheduled": rebootScheduled()}, nil
}

// rebootScheduled: a planned shutdown (/run/systemd/shutdown/scheduled) → its time, or nil.
func rebootScheduled() any {
	b, err := os.ReadFile("/run/systemd/shutdown/scheduled")
	if err != nil {
		return nil
	}
	m := usecRE.FindStringSubmatch(string(b))
	if m == nil {
		return nil
	}
	us, _ := strconv.ParseInt(m[1], 10, 64)
	return time.UnixMicro(us).UTC().Format(time.RFC3339)
}

func rebootMinutes(v any) (int, error) {
	n, ok := toNumber(v)
	m := int(n)
	if !ok || float64(m) != n || m < 1 || m > 1440 {
		return 0, Fail(400, "", "Reboot in 1 to 1440 minutes.")
	}
	return m, nil
}

// hostUpgradeScript: the fixed script a host update runs (only enums and an
// integer go into it — nothing Behemoth sends is pasted in as text).
func hostUpgradeScript(apt string, rebootMin int, always bool) string {
	var b strings.Builder
	b.WriteString("set -e\nexport DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=l\n")
	switch apt {
	case "security":
		b.WriteString("echo '— apt (security updates)'\napt-get update\n")
		b.WriteString("if command -v unattended-upgrade >/dev/null; then unattended-upgrade -v; else echo 'unattended-upgrades is not installed — apt-get install unattended-upgrades, or pick \"all updates\"' >&2; exit 1; fi\n")
	case "all":
		b.WriteString("echo '— apt (all updates)'\napt-get update\n")
		b.WriteString("apt-get -y -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold upgrade\n")
	}
	if rebootMin > 0 {
		cond := "[ -f /var/run/reboot-required ]"
		if always {
			cond = "true"
		}
		fmt.Fprintf(&b, "if %s; then echo '— reboot in %d minutes'; shutdown -r +%d 'Behemoth: reboot after updates'; else echo '— no reboot needed'; fi\n", cond, rebootMin, rebootMin)
	}
	b.WriteString("echo '— done'\n")
	return b.String()
}

func hostUpgrade(a map[string]any, who string, report reportFn) (any, error) {
	if err := requireHost(); err != nil {
		return nil, err
	}
	apt := jsStr(a["apt"])
	if apt != "" && apt != "security" && apt != "all" {
		return nil, Fail(400, "", "apt: security or all.")
	}
	rebootMin, always := 0, false
	if rm := asMap(a["reboot"]); rm != nil {
		m, err := rebootMinutes(rm["minutes"])
		if err != nil {
			return nil, err
		}
		rebootMin, always = m, rm["always"] == true
	}
	if apt == "" && rebootMin == 0 {
		return nil, Fail(400, "", "Pick something to update.")
	}
	runID := jsStr(a["runId"])
	if !idRE.MatchString(runID) {
		return nil, Fail(400, "", "Bad run id.")
	}
	// One at a time: dpkg has a lock anyway — say it clearly instead.
	if r := run(0, "systemctl", "list-units", "--state=active", "--no-legend", "--plain", "behemoth-agent-deploy-*"); strings.Contains(r.Stdout, "behemoth-agent-deploy-") {
		return nil, Fail(409, "BUSY", "A deploy or an update is already running on this server.")
	}
	if err := checkCode(jsStr(a["code"]), who); err != nil {
		return nil, err
	}
	unit := fmt.Sprintf("behemoth-agent-deploy-%d.service", time.Now().UnixMilli())
	r := run(0, "systemd-run", "--unit", unit, "--quiet", "--property=KillMode=mixed", "--description=Behemoth host updates", "--property=RuntimeMaxSec=7200", "--", "/bin/sh", "-c", hostUpgradeScript(apt, rebootMin, always))
	if !r.OK {
		return nil, Fail(500, "", "Couldn't start the update: %s", cut(strings.TrimSpace(r.Stderr), 300))
	}
	go follow(unit, runID, report)
	logf("%s: host update (apt %s, reboot %d min, always %v) → %s", who, firstNonEmpty(apt, "-"), rebootMin, always, unit)
	return map[string]any{"unit": unit}, nil
}

func hostReboot(a map[string]any, who string) (any, error) {
	if err := requireHost(); err != nil {
		return nil, err
	}
	m, err := rebootMinutes(a["minutes"])
	if err != nil {
		return nil, err
	}
	if err := checkCode(jsStr(a["code"]), who); err != nil {
		return nil, err
	}
	if r := run(0, "shutdown", "-r", fmt.Sprintf("+%d", m), "Behemoth: reboot requested by "+cut(who, 60)); !r.OK {
		return nil, Fail(500, "", "shutdown failed: %s", cut(strings.TrimSpace(r.Stderr), 200))
	}
	logf("%s: host reboot in %d min", who, m)
	return map[string]any{"scheduledAt": rebootScheduled()}, nil
}

func hostRebootCancel(a map[string]any, who string) (any, error) {
	if err := requireHost(); err != nil {
		return nil, err
	}
	if err := checkCode(jsStr(a["code"]), who); err != nil {
		return nil, err
	}
	if r := run(0, "shutdown", "-c"); !r.OK {
		return nil, Fail(500, "", "shutdown -c failed: %s", cut(strings.TrimSpace(r.Stderr), 200))
	}
	logf("%s: host reboot cancelled", who)
	return map[string]any{"ok": true}, nil
}
