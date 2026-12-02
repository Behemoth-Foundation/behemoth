// =============================================================================
// actions.go — Everything Behemoth can ask this agent to do (= agent/lib/actions.js)
// =============================================================================
//   command            code?  what
//   status             no     version, allow-list, firewall backend, sources
//   inspect            no     does a path exist / what is it — never file
//                             CONTENTS, except the first line of a *.example
//   approve / remove   YES    the allow-list (allow.go)
//   env.read           no     an APPROVED site's .env / .env.example
//   env.write          YES    replace it (atomic, owner + mode kept, backup)
//   service.restart    no     restart an approved site's process
//   service.status     no     is it running?
//   log.tail           no     the last lines of an APPROVED site's log (the
//                             Agents app's test console)
//   deploy.run         YES    run an approved deploy as its user (Linux:
//                             systemd-run; macOS: a child process); the log
//                             streams to Behemoth
//   firewall.block / .unblock / .list   no  (firewall.go safety rules)
//   agent.update       no     a SIGNED newer release only (update.go)
//   hosting.apply      YES    a site's web server from fields (hosting.go)
//   hosting.remove     YES    take it away again
//   host.*             (host.go) only with an approved "host" entry — this
//                      server is Behemoth's own (Behemoth runs in Docker on
//                      it): services, Ubuntu updates + reboot
//   backup.*           (backup.go) an APPROVED backup job run here (restic);
//                      a restore and installing the tools: agent code
//   ai.http            (ai.go) a request to an AI engine container on
//                      127.0.0.1 (with Vessels allowed here)
//   docker             (docker.go) only with an approved "docker" entry —
//                      Vessels here: the Docker helper's checked API subset
//
// "no code" never means "anything": every command only works on what's on
// the allow-list, which only an agent code can change.
// =============================================================================

package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"
)

const maxEnv = 256 * 1024

type command struct {
	ID   string          `json:"id"`
	Type string          `json:"type"`
	Args json.RawMessage `json:"args"`
	By   string          `json:"by"`
}

// reportFn sends a deploy's log lines to Behemoth (POST /api/agent/run).
type reportFn func(chunk map[string]any)

type actx struct {
	cfg    agentConfig
	api    *Client
	report reportFn
}

func site(id string) (*allowEntry, error) {
	e := allowGet(id, "site")
	if e == nil {
		return nil, Fail(404, "NOT_APPROVED", "That site isn't approved on this server (Sites app → Approve on its agent).")
	}
	return e, nil
}

func sha256Hex(b []byte) string {
	s := sha256.Sum256(b)
	return hex.EncodeToString(s[:])
}

// ---- inspect (the Sites wizard's checks) ------------------------------------------
var exampleRE = regexp.MustCompile(`(?i)\.example$`)

func inspect(a map[string]any) []map[string]any {
	out := []map[string]any{}
	arr, _ := a["paths"].([]any)
	for i, q := range arr {
		if i >= 20 {
			break
		}
		qm := asMap(q)
		o := map[string]any{"path": orEmpty(qm["path"])}
		func() {
			p, err := cleanPath(o["path"].(string), "Path")
			if err == nil && p == "" {
				err = Fail(400, "", "Path: an absolute path without \"..\".")
			}
			if err != nil {
				o["exists"], o["error"] = false, err.Error()
				return
			}
			st, err := os.Stat(p)
			if err != nil {
				o["exists"] = false
				if os.IsNotExist(err) {
					o["error"] = "not found"
				} else {
					o["error"] = err.Error()
				}
				return
			}
			o["exists"] = true
			switch {
			case st.IsDir():
				o["type"] = "dir"
			case st.Mode().IsRegular():
				o["type"] = "file"
			default:
				o["type"] = "other"
			}
			if st.Mode().IsRegular() {
				o["size"] = st.Size()
			} else {
				o["size"] = nil
			}
			// Only "# @behemoth-env 1"-style headers of example files — never secrets.
			if b, _ := qm["firstLine"].(bool); b && st.Mode().IsRegular() && exampleRE.MatchString(p) {
				if f, err := os.Open(p); err == nil {
					buf := make([]byte, 200)
					n, _ := f.Read(buf)
					f.Close()
					o["firstLine"] = strings.SplitN(string(buf[:n]), "\n", 2)[0]
				}
			}
		}()
		out = append(out, o)
	}
	return out
}

// ---- env files ---------------------------------------------------------------------
func envRead(a map[string]any) (any, error) {
	e, err := site(jsStr(a["siteId"]))
	if err != nil {
		return nil, err
	}
	which := orEmpty(a["which"])
	p := e.EnvFile
	if which == "example" {
		p = e.EnvExample
	}
	if p == "" {
		w := ".env"
		if which == "example" {
			w = ".env.example"
		}
		return nil, Fail(400, "", "This site has no %s approved.", w)
	}
	text := ""
	if st, err := os.Lstat(p); err == nil {
		if !st.Mode().IsRegular() {
			return nil, Fail(400, "", "%s is not a regular file.", p)
		}
		if st.Size() > maxEnv {
			return nil, Fail(400, "", "%s is too big for an env file.", p)
		}
		b, err := os.ReadFile(p)
		if err != nil {
			return nil, Fail(500, "", "Can't read %s: %v", p, err)
		}
		text = string(b)
	} else if !os.IsNotExist(err) {
		return nil, Fail(500, "", "Can't read %s: %v", p, err)
	}
	return map[string]any{"path": p, "text": text, "sha": sha256Hex([]byte(text))}, nil
}

func envWrite(a map[string]any, who string) (any, error) {
	siteID := jsStr(a["siteId"])
	e, err := site(siteID)
	if err != nil {
		return nil, err
	}
	if e.EnvFile == "" {
		return nil, Fail(400, "", "This site has no .env approved.")
	}
	body := orEmpty(a["text"])
	if len(body) > maxEnv || strings.Contains(body, "\x00") {
		return nil, Fail(400, "", "That is not a sane env file.")
	}
	if err := checkCode(jsStr(a["code"]), who); err != nil {
		return nil, err
	}
	p := e.EnvFile
	old := ""
	st, lerr := os.Lstat(p)
	if lerr == nil {
		if !st.Mode().IsRegular() {
			return nil, Fail(400, "", "%s is not a regular file.", p)
		}
		b, _ := os.ReadFile(p)
		old = string(b)
	} else {
		st = nil
	}
	// Someone changed it since Behemoth read it → don't overwrite their change.
	if exp := orEmpty(a["expectSha"]); exp != "" && sha256Hex([]byte(old)) != exp {
		return nil, Fail(409, "STALE", "%s was changed on the server since it was loaded — reload and try again.", p)
	}
	dir := filepath.Join(Paths.EnvBackups, siteID)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	_ = os.WriteFile(filepath.Join(dir, fmt.Sprintf("%d.env", time.Now().UnixMilli())), []byte(old), 0o600)
	if names, err := os.ReadDir(dir); err == nil && len(names) > 20 {
		ns := make([]string, 0, len(names))
		for _, n := range names {
			ns = append(ns, n.Name())
		}
		sort.Strings(ns)
		for _, n := range ns[:len(ns)-20] {
			_ = os.Remove(filepath.Join(dir, n))
		}
	}
	// Same owner + mode as before (default: the site folder's owner, 0640).
	owner := st
	mode := os.FileMode(0o640)
	if st != nil {
		mode = st.Mode().Perm()
	} else if owner, err = os.Stat(e.Root); err != nil {
		return nil, err
	}
	tmp := fmt.Sprintf("%s.behemoth-%d.tmp", p, os.Getpid())
	if err := os.WriteFile(tmp, []byte(body), mode); err != nil {
		return nil, err
	}
	_ = os.Chmod(tmp, mode)
	if err := os.Chown(tmp, fileUID(owner), fileGID(owner)); err != nil {
		_ = os.Remove(tmp)
		return nil, err
	}
	if err := os.Rename(tmp, p); err != nil {
		return nil, err
	}
	logf("%s: wrote %s (%d bytes)", who, p, len(body))
	return map[string]any{"path": p, "sha": sha256Hex([]byte(body))}, nil
}

// ---- the site's process --------------------------------------------------------------
func service(a map[string]any, action, who string) (any, error) {
	e, err := site(jsStr(a["siteId"]))
	if err != nil {
		return nil, err
	}
	p := e.Process
	if p == nil || p.Kind == "none" || p.Kind == "" {
		return nil, Fail(400, "", "No process is set for this site.")
	}
	r := serviceRun(p, action) // platform_*.go
	if action == "restart" {
		if !r.OK {
			return nil, Fail(500, "", "Restarting %s \"%s\" failed: %s", p.Kind, p.Name, cut(strings.TrimSpace(firstNonEmpty(r.Stderr, r.Stdout)), 300))
		}
		logf("%s: restarted %s %s", who, p.Kind, p.Name)
		return map[string]any{"restarted": true, "kind": p.Kind, "name": p.Name}, nil
	}
	state := strings.SplitN(strings.TrimSpace(r.Stdout), "\n", 2)[0]
	running := r.OK && !regexp.MustCompile(`inactive|failed|exited|stopped`).MatchString(r.Stdout)
	return map[string]any{"kind": p.Kind, "name": p.Name, "running": running, "state": cut(state, 80)}, nil
}

// ---- log tail (the test console) ---------------------------------------------------------
func logTail(a map[string]any) (any, error) {
	e, err := site(jsStr(a["siteId"]))
	if err != nil {
		return nil, err
	}
	iF, _ := toNumber(a["index"])
	i := int(math.Max(0, math.Floor(iF+0.5)))
	if math.IsNaN(iF) {
		i = 0
	}
	if i >= len(e.Logs) {
		return nil, Fail(404, "", "This site has no approved log #%d.", i+1)
	}
	nF, _ := toNumber(a["lines"])
	n := 50
	if nF > 0 && !math.IsNaN(nF) {
		n = int(math.Min(math.Max(math.Floor(nF+0.5), 1), 200))
	}
	p := e.Logs[i].Path
	f, err := os.Open(p)
	if err != nil {
		return map[string]any{"path": p, "lines": []string{}, "missing": true}, nil
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		return nil, err
	}
	size := st.Size()
	ln := min(size, 64*1024)
	buf := make([]byte, ln)
	if _, err := f.ReadAt(buf, size-ln); err != nil && !errors.Is(err, io.EOF) {
		return nil, err
	}
	var all []string
	for _, l := range strings.Split(string(buf), "\n") {
		if l != "" {
			all = append(all, l)
		}
	}
	if ln < size && len(all) > 0 {
		all = all[1:] // the first one is probably cut
	}
	if len(all) > n {
		all = all[len(all)-n:]
	}
	out := make([]string, len(all))
	for j, l := range all {
		out[j] = cut(l, 2000)
	}
	return map[string]any{"path": p, "lines": out}, nil
}

// ---- deploys -----------------------------------------------------------------------------
func deployRun(a map[string]any, who string, report reportFn) (any, error) {
	e := allowGet(jsStr(a["id"]), "deploy")
	if e == nil {
		return nil, Fail(404, "NOT_APPROVED", "That deploy config isn't approved on this server.")
	}
	if _, err := checkScript(e.Script, e.User); err != nil { // still safe? (it may have changed since)
		return nil, err
	}
	if err := checkRunSafety(e); err != nil {
		return nil, err
	}
	if err := checkCode(jsStr(a["code"]), who); err != nil {
		return nil, err
	}
	unit, err := deployStart(e, jsStr(a["runId"]), report) // platform_*.go
	if err != nil {
		return nil, err
	}
	logf("%s: deploy %s: %s as %s → %s", who, firstNonEmpty(e.Name, e.ID), e.Script, e.User, unit)
	return map[string]any{"unit": unit}, nil
}

// ---- status + dispatch -----------------------------------------------------------------
func status(cfg agentConfig) map[string]any {
	srcs := []map[string]any{}
	for _, s := range currentSources(cfg) {
		var p any
		if s.Path != "" {
			p = s.Path
		}
		srcs = append(srcs, map[string]any{"id": s.ID, "path": p, "format": s.Format})
	}
	return map[string]any{"version": version, "flavor": "go", "platform": platformName(), "allow": allowSummary(), "firewall": firewallDetect(), "sources": srcs}
}

func dispatch(cmd command, c actx) (any, error) {
	a := map[string]any{}
	if len(cmd.Args) > 0 {
		_ = json.Unmarshal(cmd.Args, &a)
	}
	who := "behemoth:" + cut(firstNonEmpty(cmd.By, "?"), 60)
	switch cmd.Type {
	case "status":
		return status(c.cfg), nil
	case "inspect":
		return inspect(a), nil
	case "approve":
		return allowApprove(asMap(a["entry"]), jsStr(a["code"]), who)
	case "remove":
		return allowRemove(jsStr(a["id"]), jsStr(a["code"]), who)
	case "env.read":
		return envRead(a)
	case "env.write":
		return envWrite(a, who)
	case "service.restart":
		return service(a, "restart", who)
	case "service.status":
		return service(a, "status", who)
	case "log.tail":
		return logTail(a)
	case "deploy.run":
		return deployRun(a, who, c.report)
	case "firewall.block":
		host := ""
		if u := c.api; u != nil {
			host = u.base.Hostname()
		}
		mins, _ := toNumber(a["minutes"])
		return firewallBlock(orEmpty(a["ip"]), mins, orEmpty(a["reason"]), host, who)
	case "firewall.unblock":
		return firewallUnblock(orEmpty(a["ip"]), who)
	case "firewall.list":
		return firewallList(), nil
	case "hosting.apply": // Phase 16: a site's web server (hosting.go) — agent code
		return hostingApply(a, who)
	case "hosting.remove":
		return hostingRemove(a, who)
	case "host.services": // Phase 18b: this server is Behemoth's host (host.go)
		return hostServices(a)
	case "host.service":
		return hostService(a, who)
	case "host.updates":
		return hostUpdates()
	case "host.upgrade":
		return hostUpgrade(a, who, c.report)
	case "host.reboot":
		return hostReboot(a, who)
	case "host.reboot.cancel":
		return hostRebootCancel(a, who)
	case "ai.http": // Phase 20: an AI engine Vessels runs here, on 127.0.0.1 (ai.go)
		return aiHTTP(a)
	case "docker": // Phase 18b: Vessels on this server (docker.go) — the Docker helper's API
		return dockerCmd(a, who)
	case "backup.run": // Phase 18b: Backups run on this server (backup.go)
		return backupRun(a, who, c.report)
	case "backup.snapshots":
		return backupSnapshots(a)
	case "backup.tools":
		return backupToolsInstall(a, who)
	case "backup.status":
		return backupStatus(), nil
	case "agent.update":
		return selfUpdate(orEmpty(a["version"]), c.api, who)
	}
	return nil, Fail(400, "", "Unknown command \"%s\".", cmd.Type)
}
