// =============================================================================
// docker.go — Vessels on THIS server (Phase 18b, slice 2)
// =============================================================================
// On Behemoth's own server, Vessels talks to the root Docker helper
// (docker-helper/helper.js). On an agent's server THIS agent is that helper:
// one command, `docker`, answers the helper's own API —
//
//   { method, path, body? }   e.g. GET /containers, POST /containers/<id>/stop,
//                             POST /containers { spec, code? }, GET /compose?dir=
//
// with the SAME checked subset and the same rules (docker_rules.go = rules.js):
//   - reading (list, inspect without env VALUES, logs, stats), start / stop /
//     restart, pull, remove: no code
//   - creating a container with anything risky, compose up / restart of a
//     risky stack: THIS agent's code; never-mount folders refused outright
//   - a command inside a container (exec): always this agent's code
//   - compose stacks only in the folder of a site APPROVED on this agent
//
// Nothing of it works until a "docker" entry is on the allow-list (approved
// with this agent's code — Vessels → the server → "Allow Vessels here").
// Docker's socket: /var/run/docker.sock (root talks to it; nobody else gets it).
// =============================================================================

package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
)

const dockerMaxRead = 2 * 1024 * 1024

func dockerSocket() string {
	if s := os.Getenv("BEHEMOTH_AGENT_DOCKER_SOCK"); s != "" { // tests only
		return s
	}
	return "/var/run/docker.sock"
}

// cleanDockerEntry: the allow-list entry that switches Vessels on here.
func cleanDockerEntry(e map[string]any) (*allowEntry, error) {
	id := jsStr(e["id"])
	if !idRE.MatchString(id) {
		return nil, Fail(400, "", "Bad id.")
	}
	return &allowEntry{Kind: "docker", ID: id, Name: "Vessels (Docker)", Hash: dockerHash()}, nil
}

// dockerHash = server/src/agents/hash.js dockerHash.
func dockerHash() string { return fp([]any{"docker"}) }

func requireDocker() error {
	for _, e := range allowList() {
		if e.Kind == "docker" {
			return nil
		}
	}
	return Fail(403, "NOT_ALLOWED", "Vessels isn't allowed on this server yet (Vessels → this server → \"Allow Vessels here\", with this agent's code).")
}

// ---- Docker's API over its socket -------------------------------------------------------
type dockerResp struct {
	Status int
	Body   []byte
}

func (r dockerResp) json() any {
	var v any
	if len(r.Body) == 0 {
		return nil
	}
	if json.Unmarshal(r.Body, &v) != nil {
		return string(r.Body)
	}
	return v
}

func dockerCall(method, path string, body any, timeout time.Duration) (dockerResp, error) {
	if timeout <= 0 {
		timeout = 60 * time.Second
	}
	cl := &http.Client{Timeout: timeout, Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		var d net.Dialer
		return d.DialContext(ctx, "unix", dockerSocket())
	}}}
	var rd io.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		rd = bytes.NewReader(b)
	}
	req, _ := http.NewRequest(method, "http://docker"+path, rd)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	res, err := cl.Do(req)
	if err != nil {
		if strings.Contains(err.Error(), "Timeout") || strings.Contains(err.Error(), "deadline") {
			return dockerResp{}, Fail(504, "", "Docker took too long to answer.")
		}
		return dockerResp{}, Fail(503, "NO_DOCKER", "Can't reach Docker (%s) — is Docker installed and running?", dockerSocket())
	}
	defer res.Body.Close()
	b, _ := io.ReadAll(io.LimitReader(res.Body, dockerMaxRead))
	return dockerResp{Status: res.StatusCode, Body: b}, nil
}

// must = helper.js must(): Docker's error → a plain one.
func dockerMust(r dockerResp, err error, what string) (any, error) {
	if err != nil {
		return nil, err
	}
	if r.Status >= 400 {
		st := 400
		if r.Status == 404 || r.Status == 409 {
			st = r.Status
		}
		msg := strconv.Itoa(r.Status)
		if m, ok := r.json().(map[string]any); ok && jsTruthy(m["message"]) {
			msg = jsStr(m["message"])
		}
		return nil, Fail(st, "", "%s: %s", what, msg)
	}
	return r.json(), nil
}

// dockerDemux = helper.js demux(): logs / exec output without a TTY have 8-byte frames.
func dockerDemux(buf []byte) string {
	var out strings.Builder
	i := 0
	for i+8 <= len(buf) {
		kind := buf[i]
		n := int(binary.BigEndian.Uint32(buf[i+4 : i+8]))
		if kind > 2 || i+8+n > len(buf) {
			return string(buf) // not framed (a TTY container)
		}
		out.Write(buf[i+8 : i+8+n])
		i += 8 + n
	}
	if i == len(buf) {
		return out.String()
	}
	return string(buf)
}

func nonEmptyLines(s string) []string {
	out := []string{}
	for _, l := range strings.Split(s, "\n") {
		if l != "" {
			out = append(out, l)
		}
	}
	return out
}

func lastN(xs []string, n int) []string {
	if len(xs) > n {
		return xs[len(xs)-n:]
	}
	return xs
}

func tailOf(q url.Values) int {
	n, err := strconv.Atoi(q.Get("tail"))
	if err != nil || n < 1 {
		n = 200
	}
	if n > 5000 {
		n = 5000
	}
	return n
}

func num(v any) float64 {
	f, _ := v.(float64)
	return f
}

// dockerShort = helper.js short().
func dockerShort(raw any) map[string]any {
	c := asMap(raw)
	id := jsStr(c["Id"])
	if len(id) > 12 {
		id = id[:12]
	}
	name := ""
	if ns := asList(c["Names"]); len(ns) > 0 {
		name = strings.TrimPrefix(jsStr(ns[0]), "/")
	}
	ports := []any{}
	for _, p := range asList(c["Ports"]) {
		pm := asMap(p)
		var ip, host any
		if jsTruthy(pm["IP"]) {
			ip = pm["IP"]
		}
		if jsTruthy(pm["PublicPort"]) {
			host = pm["PublicPort"]
		}
		ports = append(ports, map[string]any{"ip": ip, "host": host, "container": pm["PrivatePort"], "proto": pm["Type"]})
	}
	labels := asMap(c["Labels"])
	var compose any
	if p := jsStr(labels["com.docker.compose.project"]); labels != nil && jsTruthy(labels["com.docker.compose.project"]) {
		var svc any
		if jsTruthy(labels["com.docker.compose.service"]) {
			svc = labels["com.docker.compose.service"]
		}
		compose = map[string]any{"project": p, "service": svc}
	}
	return map[string]any{"id": id, "name": name, "image": c["Image"], "state": c["State"], "status": c["Status"], "created": c["Created"], "ports": ports, "compose": compose, "vessels": labels != nil && labels["org.behemoth.created-by"] == "vessels"}
}

// dockerStats = helper.js statsOf(): one sample → CPU % (of the machine) + memory.
func dockerStats(raw any) map[string]any {
	s := asMap(raw)
	cpu, pre, mem := asMap(s["cpu_stats"]), asMap(s["precpu_stats"]), asMap(s["memory_stats"])
	cpuDelta := num(asMap(cpu["cpu_usage"])["total_usage"]) - num(asMap(pre["cpu_usage"])["total_usage"])
	sysDelta := num(cpu["system_cpu_usage"]) - num(pre["system_cpu_usage"])
	cpus := num(cpu["online_cpus"])
	if cpus == 0 {
		cpus = float64(len(asList(asMap(cpu["cpu_usage"])["percpu_usage"])))
	}
	if cpus == 0 {
		cpus = 1
	}
	st := asMap(mem["stats"])
	cache := 0.0
	if v, ok := st["inactive_file"].(float64); ok {
		cache = v
	} else if v, ok := st["cache"].(float64); ok {
		cache = v
	}
	pct := 0.0
	if sysDelta > 0 {
		pct = jsRound(cpuDelta/sysDelta*cpus*1000) / 10
	}
	var limit any
	if jsTruthy(mem["limit"]) {
		limit = mem["limit"]
	}
	used := num(mem["usage"]) - cache
	if used < 0 {
		used = 0
	}
	return map[string]any{"cpuPct": pct, "memUsed": used, "memLimit": limit}
}

// dockerPull = helper.js pull(): the stream must be read to the end; errors are in it.
func dockerPull(image string) error {
	repo, tag := image, ""
	if !strings.Contains(image, "@") {
		if i := strings.LastIndex(image, ":"); i > strings.LastIndex(image, "/") {
			repo, tag = image[:i], image[i+1:]
		}
	}
	q := "fromImage=" + url.QueryEscape(repo)
	if tag != "" {
		q += "&tag=" + url.QueryEscape(tag)
	}
	r, err := dockerCall("POST", "/images/create?"+q, nil, 15*time.Minute)
	if err != nil {
		return err
	}
	msg := ""
	for _, l := range strings.Split(string(r.Body), "\n") {
		var x map[string]any
		if json.Unmarshal([]byte(l), &x) == nil && jsTruthy(x["error"]) {
			msg = jsStr(x["error"])
			break
		}
	}
	if r.Status >= 400 || msg != "" {
		return Fail(400, "", "Pulling %s failed: %s", image, firstNonEmpty(msg, strconv.Itoa(r.Status)))
	}
	return nil
}

// ---- compose stacks (only in an APPROVED site's folder) ---------------------------------
var composeFiles = []string{"compose.yaml", "compose.yml", "docker-compose.yml", "docker-compose.yaml"}
var composeBadDirs = toSet("/", "/etc", "/root", "/boot", "/proc", "/sys", "/dev", "/usr", "/var", "/opt", "/home", "/tmp", "/srv", "/run")
var projectBadRE = regexp.MustCompile(`[^a-z0-9_-]`)

type stack struct{ Dir, File, Project string }

func stackOf(d string) (*stack, error) {
	if !strings.HasPrefix(d, "/") || strings.Contains(d, "\x00") || containsDotDot(d) {
		return nil, Fail(400, "", "Folder: an absolute path without \"..\".")
	}
	dir, err := filepath.EvalSymlinks(d)
	if err != nil {
		return nil, Fail(404, "", "%s doesn't exist.", d)
	}
	if composeBadDirs[dir] {
		return nil, Fail(400, "", "%s is a system folder.", dir)
	}
	// The agent's own rule on top of the helper's: the folder of a site approved here.
	ok := false
	for _, e := range allowList() {
		if e.Kind == "site" && e.Root != "" {
			if r, err := filepath.EvalSymlinks(e.Root); err == nil && r == dir {
				ok = true
			}
		}
	}
	if !ok {
		return nil, Fail(403, "NOT_APPROVED", "%s isn't the folder of a site approved on this server.", dir)
	}
	file := ""
	for _, f := range composeFiles {
		if st, err := os.Stat(filepath.Join(dir, f)); err == nil && st.Mode().IsRegular() {
			file = filepath.Join(dir, f)
			break
		}
	}
	if file == "" {
		return nil, Fail(404, "", "No compose.yaml in %s.", dir)
	}
	p := strings.TrimLeft(projectBadRE.ReplaceAllString(strings.ToLower(filepath.Base(dir)), "-"), "-")
	p = jsSlice(p, 50)
	if p == "" {
		p = "stack"
	}
	return &stack{Dir: dir, File: file, Project: "site-" + p}, nil
}

func composeRun(st *stack, timeout time.Duration, args ...string) runResult {
	full := append([]string{"compose", "--project-directory", st.Dir, "-f", st.File, "-p", st.Project}, args...)
	return runEnv(timeout, []string{"DOCKER_HOST=unix://" + dockerSocket(), "HOME=/root"}, "docker", full...)
}

func lastLines(s string, n int) string {
	l := nonEmptyLines(strings.TrimSpace(s))
	return strings.Join(lastN(l, n), " ")
}

func stackCheck(st *stack) ([]map[string]any, []string, error) {
	c := composeRun(st, 60*time.Second, "config", "--format", "json")
	if !c.OK {
		return nil, nil, Fail(400, "", "The compose file doesn't parse: %s", cut(lastLines(c.Stderr, 2), 300))
	}
	var cfg any
	if err := json.Unmarshal([]byte(c.Stdout), &cfg); err != nil {
		return nil, nil, Fail(400, "", "The compose file doesn't parse.")
	}
	return dockerComposeRisky(cfg)
}

func stackState(st *stack) (any, error) {
	services, risky, err := stackCheck(st)
	if err != nil {
		return nil, err
	}
	ps := composeRun(st, 60*time.Second, "ps", "-a", "--format", "json")
	rows := []any{}
	for _, l := range nonEmptyLines(ps.Stdout) {
		var v any
		if json.Unmarshal([]byte(l), &v) != nil {
			continue
		}
		if a, ok := v.([]any); ok {
			rows = append(rows, a...)
		} else {
			rows = append(rows, v)
		}
	}
	cs := []any{}
	for _, r := range rows {
		m := asMap(r)
		cs = append(cs, map[string]any{"name": m["Name"], "service": m["Service"], "state": m["State"], "status": m["Status"], "image": m["Image"]})
	}
	return map[string]any{"dir": st.Dir, "file": filepath.Base(st.File), "project": st.Project, "services": services, "risky": risky, "containers": cs}, nil
}

// needsCode: a risky create / stack → refuse without a code (with the reasons), else check it.
func needsCode(risky []string, code, who, what string) error {
	if len(risky) == 0 {
		return nil
	}
	if code == "" {
		return &AgentErr{Status: 403, Code: "NEEDS_CODE", Message: fmt.Sprintf("This %s needs this agent's code: %s.", what, strings.Join(risky, "; ")), Risky: risky}
	}
	return checkCode(code, who)
}

// ---- the command --------------------------------------------------------------------------
func dockerCmd(a map[string]any, who string) (any, error) {
	if err := requireDocker(); err != nil {
		return nil, err
	}
	m := strings.ToUpper(jsStr(a["method"]))
	u, err := url.Parse(jsStr(a["path"]))
	if err != nil || !strings.HasPrefix(u.Path, "/") {
		return nil, Fail(400, "", "Bad path.")
	}
	q := u.Query()
	body := asMap(a["body"])
	if body == nil {
		body = map[string]any{}
	}
	parts := []string{}
	for _, p := range strings.Split(u.Path, "/") {
		if p != "" {
			parts = append(parts, p)
		}
	}
	for len(parts) < 3 {
		parts = append(parts, "")
	}
	pa, pb, pc := parts[0], parts[1], parts[2]
	code := jsStr(body["code"])
	if body["code"] == nil {
		code = ""
	}

	switch {
	case m == "GET" && pa == "status":
		r, err := dockerCall("GET", "/version", nil, 0)
		if err != nil {
			return map[string]any{"ok": false, "error": err.Error()}, nil
		}
		v := asMap(r.json())
		if r.Status >= 300 {
			return map[string]any{"ok": false, "error": v["message"]}, nil
		}
		// Phase 20 (AI engines): memory, CPUs and whether Docker can hand out NVIDIA GPUs.
		info := map[string]any{}
		if ri, err := dockerCall("GET", "/info", nil, 0); err == nil && ri.Status < 300 {
			info = asMap(ri.json())
		}
		var mem, ncpu any
		if jsTruthy(info["MemTotal"]) {
			mem = info["MemTotal"]
		}
		if jsTruthy(info["NCPU"]) {
			ncpu = info["NCPU"]
		}
		_, gpu := asMap(info["Runtimes"])["nvidia"]
		return map[string]any{"ok": true, "version": v["Version"], "api": v["ApiVersion"], "os": v["Os"], "arch": v["Arch"], "memTotal": mem, "ncpu": ncpu, "gpu": gpu}, nil

	case pa == "containers" && pb == "" && m == "GET":
		all, err := dk("GET", "/containers/json?all=1", nil, 0, "Listing containers")
		if err != nil {
			return nil, err
		}
		out := []any{}
		for _, c := range asList(all) {
			out = append(out, dockerShort(c))
		}
		return map[string]any{"containers": out}, nil

	case pa == "containers" && pb == "" && m == "POST":
		name, create, risky, err := dockerCheckCreate(body["spec"])
		if err != nil {
			return nil, err
		}
		if err := needsCode(risky, code, who, "container"); err != nil {
			return nil, err
		}
		img := create["Image"].(string)
		if r, err := dockerCall("GET", "/images/"+url.PathEscape(img)+"/json", nil, 0); err == nil && r.Status == 404 {
			if err := dockerPull(img); err != nil {
				return nil, err
			}
		}
		path := "/containers/create"
		if name != "" {
			path += "?name=" + url.QueryEscape(name)
		}
		made, err := dk("POST", path, create, 0, "Creating the container")
		if err != nil {
			return nil, err
		}
		id := jsStr(asMap(made)["Id"])
		if _, err := dk("POST", "/containers/"+id+"/start", nil, 0, "Starting it"); err != nil {
			return nil, err
		}
		logf("%s: created container %s (%s)%s", who, firstNonEmpty(name, id[:12]), img, map[bool]string{true: " RISKY [" + strings.Join(risky, "; ") + "] — code OK", false: ""}[len(risky) > 0])
		return map[string]any{"id": id[:12], "risky": risky}, nil

	case pa == "containers":
		id, err := dockerRef(pb, "container")
		if err != nil {
			return nil, err
		}
		switch {
		case m == "GET" && pc == "":
			raw, err := dk("GET", "/containers/"+id+"/json", nil, 0, "Inspecting")
			if err != nil {
				return nil, err
			}
			i := asMap(raw)
			cfg, hc := asMap(i["Config"]), asMap(i["HostConfig"])
			envNames := []any{}
			for _, e := range asList(cfg["Env"]) { // env VALUES can be passwords — names only
				envNames = append(envNames, strings.SplitN(jsStr(e), "=", 2)[0])
			}
			mounts := []any{}
			for _, x := range asList(i["Mounts"]) {
				xm := asMap(x)
				src := xm["Source"]
				if xm["Type"] == "volume" {
					src = xm["Name"]
				}
				mounts = append(mounts, map[string]any{"type": xm["Type"], "source": src, "target": xm["Destination"], "rw": xm["RW"]})
			}
			ports := asMap(asMap(i["NetworkSettings"])["Ports"])
			if ports == nil {
				ports = map[string]any{}
			}
			labels := asMap(cfg["Labels"])
			if labels == nil {
				labels = map[string]any{}
			}
			full := jsStr(i["Id"])
			return map[string]any{"id": full[:min(12, len(full))], "name": strings.TrimPrefix(jsStr(i["Name"]), "/"), "image": cfg["Image"], "created": i["Created"], "state": i["State"], "restart": asMap(hc["RestartPolicy"])["Name"], "envNames": envNames, "mounts": mounts, "ports": ports, "privileged": hc["Privileged"] == true, "network": hc["NetworkMode"], "labels": labels}, nil
		case m == "GET" && pc == "logs":
			tail := tailOf(q)
			r, err := dockerCall("GET", fmt.Sprintf("/containers/%s/logs?stdout=1&stderr=1&timestamps=1&tail=%d", id, tail), nil, 0)
			if err != nil {
				return nil, err
			}
			if r.Status >= 400 {
				return nil, Fail(map[bool]int{true: 404, false: 400}[r.Status == 404], "", "Reading its logs failed.")
			}
			return map[string]any{"lines": lastN(nonEmptyLines(dockerDemux(r.Body)), tail)}, nil
		case m == "GET" && pc == "stats":
			raw, err := dk("GET", "/containers/"+id+"/stats?stream=false", nil, 20*time.Second, "Its stats")
			if err != nil {
				return nil, err
			}
			return dockerStats(raw), nil
		case m == "POST" && (pc == "start" || pc == "stop" || pc == "restart"):
			p := "/containers/" + id + "/" + pc
			if pc != "start" {
				p += "?t=10"
			}
			r, err := dockerCall("POST", p, nil, 0)
			if r.Status != 304 {
				if _, err := dockerMust(r, err, strings.ToUpper(pc[:1])+pc[1:]); err != nil {
					return nil, err
				}
			}
			logf("%s: docker %s %s", who, pc, id)
			return map[string]any{"ok": true}, nil
		case m == "DELETE" && pc == "":
			if _, err := dk("DELETE", "/containers/"+id+"?force=1", nil, 0, "Removing it"); err != nil {
				return nil, err
			}
			logf("%s: removed container %s", who, id)
			return map[string]any{"ok": true}, nil
		case m == "POST" && pc == "exec":
			argv, err := dockerCleanExec(body["cmd"])
			if err != nil {
				return nil, err
			}
			if err := checkCode(code, who); err != nil { // always: a shell in a container
				return nil, err
			}
			ex, err := dk("POST", "/containers/"+id+"/exec", map[string]any{"Cmd": argv, "AttachStdout": true, "AttachStderr": true, "Tty": false}, 0, "Starting the command")
			if err != nil {
				return nil, err
			}
			eid := jsStr(asMap(ex)["Id"])
			r, err := dockerCall("POST", "/exec/"+eid+"/start", map[string]any{"Detach": false, "Tty": false}, 120*time.Second)
			if err != nil {
				return nil, err
			}
			info, err := dk("GET", "/exec/"+eid+"/json", nil, 0, "Its result")
			if err != nil {
				return nil, err
			}
			out := dockerDemux(r.Body)
			if len(out) > 200_000 {
				out = out[len(out)-200_000:]
			}
			logf("%s: exec in %s: %s → %v", who, id, cut(strings.Join(argv, " "), 200), asMap(info)["ExitCode"])
			return map[string]any{"exitCode": asMap(info)["ExitCode"], "output": out}, nil
		}

	case pa == "images":
		switch {
		case m == "GET" && pb == "":
			raw, err := dk("GET", "/images/json", nil, 0, "Listing images")
			if err != nil {
				return nil, err
			}
			out := []any{}
			for _, x := range asList(raw) {
				i := asMap(x)
				id := strings.TrimPrefix(jsStr(i["Id"]), "sha256:")
				tags, digests := i["RepoTags"], i["RepoDigests"]
				if tags == nil {
					tags = []any{}
				}
				if digests == nil {
					digests = []any{}
				}
				out = append(out, map[string]any{"id": id[:min(12, len(id))], "tags": tags, "digests": digests, "size": i["Size"], "created": i["Created"]})
			}
			return map[string]any{"images": out}, nil
		case m == "POST" && pb == "pull":
			img, err := dockerImageRef(body["image"])
			if err != nil {
				return nil, err
			}
			if err := dockerPull(img); err != nil {
				return nil, err
			}
			logf("%s: pulled %s", who, img)
			return map[string]any{"ok": true, "image": img}, nil
		case m == "DELETE" && pb != "":
			id, err := dockerRef(pb, "image")
			if err != nil {
				return nil, err
			}
			if _, err := dk("DELETE", "/images/"+id, nil, 0, "Removing the image"); err != nil {
				return nil, err
			}
			logf("%s: removed image %s", who, id)
			return map[string]any{"ok": true}, nil
		}

	case pa == "compose":
		switch {
		case m == "GET" && pb == "":
			st, err := stackOf(q.Get("dir"))
			if err != nil {
				return nil, err
			}
			return stackState(st)
		case m == "GET" && pb == "logs":
			st, err := stackOf(q.Get("dir"))
			if err != nil {
				return nil, err
			}
			tail := tailOf(q)
			args := []string{"logs", "--no-color", "--timestamps", "--tail", strconv.Itoa(tail)}
			if s := q.Get("service"); s != "" {
				svc, err := dockerRef(s, "service")
				if err != nil {
					return nil, err
				}
				args = append(args, svc)
			}
			r := composeRun(st, 60*time.Second, args...)
			return map[string]any{"lines": lastN(nonEmptyLines(r.Stdout), tail)}, nil
		case m == "POST" && pb == "":
			st, err := stackOf(jsStr(body["dir"]))
			if err != nil {
				return nil, err
			}
			op := jsStr(body["op"])
			args := map[string][]string{"up": {"up", "-d", "--remove-orphans"}, "down": {"down"}, "pull": {"pull"}, "restart": {"restart"}}[op]
			if args == nil {
				return nil, Fail(400, "", "up, down, pull or restart.")
			}
			if op == "up" || op == "restart" {
				_, risky, err := stackCheck(st) // the file NOW, not when it was looked at
				if err != nil {
					return nil, err
				}
				if err := needsCode(risky, code, who, "stack"); err != nil {
					return nil, err
				}
			}
			r := composeRun(st, 15*time.Minute, args...)
			logf("%s: compose %s %s (%s) → %s", who, op, st.Project, st.Dir, map[bool]string{true: "ok", false: "FAILED"}[r.OK])
			if !r.OK {
				return nil, Fail(400, "", "docker compose %s failed: %s", op, cut(lastLines(r.Stderr, 3), 400))
			}
			out := r.Stdout + r.Stderr
			if len(out) > 20_000 {
				out = out[len(out)-20_000:]
			}
			return map[string]any{"ok": true, "output": out}, nil
		}

	case m == "GET" && pa == "volumes":
		raw, err := dk("GET", "/volumes", nil, 0, "Listing volumes")
		if err != nil {
			return nil, err
		}
		out := []any{}
		for _, x := range asList(asMap(raw)["Volumes"]) {
			v := asMap(x)
			labels := v["Labels"]
			if labels == nil {
				labels = map[string]any{}
			}
			var mp any
			if jsTruthy(v["Mountpoint"]) {
				mp = v["Mountpoint"]
			}
			out = append(out, map[string]any{"name": v["Name"], "driver": v["Driver"], "created": v["CreatedAt"], "labels": labels, "mountpoint": mp})
		}
		return map[string]any{"volumes": out}, nil

	case m == "GET" && pa == "networks":
		raw, err := dk("GET", "/networks", nil, 0, "Listing networks")
		if err != nil {
			return nil, err
		}
		out := []any{}
		for _, x := range asList(raw) {
			n := asMap(x)
			id := jsStr(n["Id"])
			out = append(out, map[string]any{"id": id[:min(12, len(id))], "name": n["Name"], "driver": n["Driver"], "scope": n["Scope"], "internal": n["Internal"]})
		}
		return map[string]any{"networks": out}, nil
	}
	return nil, Fail(404, "", "Not here.")
}

// dk: one Docker call + must() — "what: Docker's message" on an error.
func dk(method, path string, body any, timeout time.Duration, what string) (any, error) {
	r, err := dockerCall(method, path, body, timeout)
	return dockerMust(r, err, what)
}
