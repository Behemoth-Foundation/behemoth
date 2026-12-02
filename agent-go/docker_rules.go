// =============================================================================
// docker_rules.go — What the agent passes on to Docker (= docker-helper/rules.js)
// =============================================================================
// The Go port of the Docker helper's rules, byte for byte in what they allow,
// refuse and call risky (parity_test.go runs both on the same inputs):
//
//   dockerRef(x)          a container / image / volume / network id or name
//   dockerImageRef(x)     an image to pull: [registry/]name[:tag][@sha256:…]
//   dockerCheckCreate(b)  the New-container form → Docker's create body (from
//                         the allowed fields ONLY — an unknown one is refused)
//                         + why it's risky (→ this agent's code). Some host
//                         folders are never mounted, not even with the code.
//   dockerComposeRisky(c) a compose project's normalised config → its
//                         services + why it's risky (the same rules)
//   dockerCleanExec(cmd)  a command to run inside a container (always code)
// =============================================================================

package main

import (
	"math"
	"regexp"
	"sort"
	"strings"
	"unicode"
)

var (
	dockerRefRE   = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$`)
	dockerImageRE = regexp.MustCompile(`^(?:[a-z0-9.-]+(?::[0-9]{1,5})?/)?[a-z0-9]+(?:[._-][a-z0-9]+)*(?:/[a-z0-9]+(?:[._-][a-z0-9]+)*)*(?::[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})?(?:@sha256:[a-f0-9]{64})?$`)
	// rules.js ENV_RE = KEY + "=" + up to 8192 characters without NUL. Go's
	// regexp stops at {0,1000}, so the value's length is checked by hand.
	dockerEnvKeyRE = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]{0,127}=`)
	dockerPortRE   = regexp.MustCompile(`^([0-9]{1,5})/(tcp|udp)$`)
	dockerLabelRE  = regexp.MustCompile(`^[a-zA-Z0-9._/-]{1,128}$`)
	dockerCapRE    = regexp.MustCompile(`^(CAP_)?[A-Z_]{2,40}$`)
	dockerDevRE    = regexp.MustCompile(`^/dev/[A-Za-z0-9._/-]{1,100}$`)
)

var dockerRestart = []string{"no", "always", "unless-stopped", "on-failure"}

// Never mounted — not even with the code (= rules.js NEVER_BIND).
var dockerNeverBind = []string{"/", "/etc", "/root", "/boot", "/proc", "/sys", "/dev", "/var/run/docker.sock", "/run/docker.sock", "/var/lib/docker", "/run/behemoth-ops", "/run/behemoth-docker", "/etc/behemoth",
	"/etc/behemoth-agent", "/var/lib/behemoth-agent", "/opt/behemoth-agent"}

var dockerKnown = toSet("name", "image", "env", "cmd", "ports", "volumes", "restart", "memoryMB", "cpus", "shmSizeMB", "labels", "privileged", "network", "pid", "ipc", "capAdd", "devices", "gpus", "securityOpt", "usernsMode")
var noNewPrivRE = regexp.MustCompile(`^no-new-privileges(:true)?$`)

// AI agents that run tools (Phase 20): a container from OpenClaw's or
// Hermes Agent's image is risky by itself (= docker-helper/rules.js
// AGENT_IMAGES, in the same order).
var agentImages = []struct {
	re   *regexp.Regexp
	name string
}{
	{regexp.MustCompile(`(?i)(^|/)openclaw([:@]|$)`), "OpenClaw"},
	{regexp.MustCompile(`(?i)(^|/)hermes-agent([:@]|$)`), "Hermes Agent"},
}

// agentWhy → the reason an image is risky as an AI agent, or "".
func agentWhy(image string) string {
	for _, a := range agentImages {
		if a.re.MatchString(image) {
			return "runs " + a.name + ", an AI agent that runs tools"
		}
	}
	return ""
}

// jsTruthy = JavaScript's Boolean(v) for what JSON can carry.
func jsTruthy(v any) bool {
	switch x := v.(type) {
	case nil:
		return false
	case bool:
		return x
	case string:
		return x != ""
	case float64:
		return x != 0 && !math.IsNaN(x)
	}
	return true
}

func jsRound(x float64) float64 { return math.Floor(x + 0.5) }

// jsSlice = String.prototype.slice(0, n) (UTF-16 units ≈ runes here).
func jsSlice(s string, n int) string {
	r := []rune(s)
	if len(r) > n {
		return string(r[:n])
	}
	return s
}

func hasSpaceColonComma(s string) bool {
	for _, c := range s {
		if unicode.IsSpace(c) || c == ':' || c == ',' || c == '\uFEFF' {
			return true
		}
	}
	return false
}

func dockerRef(x any, what string) (string, error) {
	s := orEmpty(x) // String(x || '')
	if !dockerRefRE.MatchString(s) {
		return "", Fail(400, "", "Bad %s.", what)
	}
	return s, nil
}

func dockerImageRef(x any) (string, error) {
	s := ""
	if jsTruthy(x) {
		s = strings.TrimSpace(jsStr(x))
	}
	if len([]rune(s)) > 300 || !dockerImageRE.MatchString(s) {
		return "", Fail(400, "", "Image: like nginx:1.27, ghcr.io/owner/app:2.1 or name@sha256:…")
	}
	return s, nil
}

func asList(v any) []any {
	if a, ok := v.([]any); ok {
		return a
	}
	return nil
}

func firstN(a []any, n int) []any {
	if len(a) > n {
		return a[:n]
	}
	return a
}

// a never-mount: the folder itself, anything under it (except under "/"), or a parent of it.
func dockerNeverMounted(n string) bool {
	for _, x := range dockerNeverBind {
		if n == x || (x != "/" && inside(n, x)) || inside(x, n) {
			return true
		}
	}
	return false
}

func dockerCleanPorts(list any) (map[string]any, map[string]any, error) {
	exposed := map[string]any{}
	bindings := map[string]any{}
	for _, raw := range firstN(asList(list), 50) {
		p := asMap(raw)
		host, hostOK := toNumber(p["host"])
		cont, contOK := toNumber(p["container"])
		proto := "tcp"
		if p["proto"] == "udp" {
			proto = "udp"
		}
		ip := "127.0.0.1" // only this server unless asked
		if p["ip"] == "0.0.0.0" {
			ip = "0.0.0.0"
		}
		if !contOK || cont != math.Trunc(cont) || cont < 1 || cont > 65535 {
			return nil, nil, Fail(400, "", "Port: the container port is 1 to 65535.")
		}
		hasHost := p["host"] != nil && p["host"] != ""
		if hasHost && (!hostOK || host != math.Trunc(host) || host < 1 || host > 65535) {
			return nil, nil, Fail(400, "", "Port: the host port is 1 to 65535.")
		}
		key := jsStr(cont) + "/" + proto
		if !dockerPortRE.MatchString(key) {
			return nil, nil, Fail(400, "", "Bad port.")
		}
		exposed[key] = map[string]any{}
		if hasHost {
			cur, _ := bindings[key].([]any)
			bindings[key] = append(cur, map[string]any{"HostIp": ip, "HostPort": jsStr(host)})
		}
	}
	return exposed, bindings, nil
}

// dockerCheckCreate → (name, create body, risky reasons).
func dockerCheckCreate(body any) (string, map[string]any, []string, error) {
	b := asMap(body)
	if b == nil {
		b = map[string]any{}
	}
	keys := make([]string, 0, len(b))
	for k := range b {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		if !dockerKnown[k] {
			return "", nil, nil, Fail(400, "", "Unknown setting \"%s\" — not passed on to Docker.", k)
		}
	}
	risky := []string{}
	name := ""
	if jsTruthy(b["name"]) {
		n, err := dockerRef(b["name"], "container name")
		if err != nil {
			return "", nil, nil, err
		}
		name = n
	}
	image, err := dockerImageRef(b["image"])
	if err != nil {
		return "", nil, nil, err
	}
	env := []any{}
	for _, e := range firstN(asList(b["env"]), 200) {
		s := jsStr(e)
		loc := dockerEnvKeyRE.FindStringIndex(s)
		if loc == nil || strings.Contains(s, "\x00") || len([]rune(s[loc[1]:])) > 8192 {
			return "", nil, nil, Fail(400, "", "Environment: KEY=value lines (%s).", jsSlice(s, 40))
		}
		env = append(env, s)
	}
	var cmd []any
	if c := asList(b["cmd"]); len(c) > 0 {
		for _, a := range firstN(c, 50) {
			cmd = append(cmd, jsSlice(jsStr(a), 2000))
		}
	}
	exposed, bindings, err := dockerCleanPorts(b["ports"])
	if err != nil {
		return "", nil, nil, err
	}
	outside := false
	for _, list := range bindings {
		for _, x := range list.([]any) {
			if x.(map[string]any)["HostIp"] == "0.0.0.0" {
				outside = true
			}
		}
	}
	if outside {
		risky = append(risky, "publishes a port to the outside world (0.0.0.0)")
	}
	binds := []any{}
	mounts := []any{}
	for _, raw := range firstN(asList(b["volumes"]), 30) {
		v := asMap(raw)
		source, target := "", ""
		if jsTruthy(v["source"]) {
			source = jsStr(v["source"])
		}
		if jsTruthy(v["target"]) {
			target = jsStr(v["target"])
		}
		if !strings.HasPrefix(target, "/") || strings.Contains(target, "..") || hasSpaceColonComma(target) {
			return "", nil, nil, Fail(400, "", "Volume: the path inside the container is absolute (no spaces, : or ,).")
		}
		ro := jsTruthy(v["readOnly"])
		if strings.HasPrefix(source, "/") {
			if strings.Contains(source, "..") || hasSpaceColonComma(source) {
				return "", nil, nil, Fail(400, "", "Volume: a host folder is an absolute path (no spaces, : or ,).")
			}
			n := strings.TrimRight(source, "/")
			if n == "" {
				n = "/"
			}
			if dockerNeverMounted(n) {
				return "", nil, nil, Fail(403, "", "%s is never mounted into a container — it would hand over this server.", n)
			}
			risky = append(risky, "mounts the host folder "+n)
			bind := n + ":" + target
			if ro {
				bind += ":ro"
			}
			binds = append(binds, bind)
		} else {
			if _, err := dockerRef(source, "volume name"); err != nil {
				return "", nil, nil, err
			}
			mounts = append(mounts, map[string]any{"Type": "volume", "Source": source, "Target": target, "ReadOnly": ro})
		}
	}
	restart := "unless-stopped"
	if r, ok := b["restart"].(string); ok && contains(dockerRestart, r) {
		restart = r
	}
	mem := 0.0
	if jsTruthy(b["memoryMB"]) {
		n, _ := toNumber(b["memoryMB"])
		mem = jsRound(n)
	}
	if jsTruthy(mem) && (mem < 6 || mem > 1024*1024) {
		return "", nil, nil, Fail(400, "", "Memory limit: 6 MB or more.")
	}
	cpus := 0.0
	if jsTruthy(b["cpus"]) {
		cpus, _ = toNumber(b["cpus"])
	}
	if jsTruthy(cpus) && (!(cpus > 0) || cpus > 512) {
		return "", nil, nil, Fail(400, "", "CPU limit: e.g. 0.5 or 2.")
	}
	// Shared memory (/dev/shm) — what vLLM needs instead of the host's IPC. Not risky.
	shm := 0.0
	if jsTruthy(b["shmSizeMB"]) {
		n, _ := toNumber(b["shmSizeMB"])
		shm = jsRound(n)
	}
	if jsTruthy(shm) && (shm < 1 || shm > 65536) {
		return "", nil, nil, Fail(400, "", "Shared memory: 1 MB to 64 GB.")
	}
	labels := map[string]any{}
	if lm := asMap(b["labels"]); lm != nil {
		lk := make([]string, 0, len(lm))
		for k := range lm {
			lk = append(lk, k)
		}
		sort.Strings(lk)
		if len(lk) > 50 {
			lk = lk[:50]
		}
		for _, k := range lk {
			if !dockerLabelRE.MatchString(k) {
				return "", nil, nil, Fail(400, "", "Bad label name.")
			}
			labels[k] = jsSlice(jsStr(lm[k]), 1000)
		}
	}
	labels["org.behemoth.created-by"] = "vessels"
	hc := map[string]any{"PortBindings": bindings, "RestartPolicy": map[string]any{"Name": restart}}
	if len(binds) > 0 {
		hc["Binds"] = binds
	}
	if len(mounts) > 0 {
		hc["Mounts"] = mounts
	}
	if jsTruthy(mem) {
		hc["Memory"] = mem * 1024 * 1024
	}
	if jsTruthy(cpus) {
		hc["NanoCpus"] = jsRound(cpus * 1e9)
	}
	if jsTruthy(shm) {
		hc["ShmSize"] = shm * 1024 * 1024
	}
	// ---- the risky switches (this agent's code) ----
	if b["privileged"] == true {
		risky = append(risky, "privileged (full access to the host)")
		hc["Privileged"] = true
	}
	network := "bridge"
	if jsTruthy(b["network"]) {
		network = jsStr(b["network"])
	}
	if network == "host" {
		risky = append(risky, "uses the host's network")
		hc["NetworkMode"] = "host"
	} else if network != "bridge" {
		n, err := dockerRef(network, "network")
		if err != nil {
			return "", nil, nil, err
		}
		hc["NetworkMode"] = n
	}
	if b["pid"] == "host" {
		risky = append(risky, "sees the host's processes (PID host)")
		hc["PidMode"] = "host"
	}
	if b["ipc"] == "host" {
		risky = append(risky, "shares the host's IPC")
		hc["IpcMode"] = "host"
	}
	if b["usernsMode"] == "host" {
		risky = append(risky, "no user-namespace isolation")
		hc["UsernsMode"] = "host"
	}
	capAdd := []any{}
	capNames := []string{}
	for _, c := range asList(b["capAdd"]) {
		s := jsStr(c)
		if !dockerCapRE.MatchString(s) {
			return "", nil, nil, Fail(400, "", "Bad capability.")
		}
		capAdd = append(capAdd, s)
		capNames = append(capNames, s)
	}
	if len(capAdd) > 0 {
		risky = append(risky, "extra capabilities: "+strings.Join(capNames, ", "))
		hc["CapAdd"] = capAdd
	}
	devices := []any{}
	devNames := []string{}
	for _, d := range asList(b["devices"]) {
		p := jsStr(d)
		if !dockerDevRE.MatchString(p) || strings.Contains(p, "..") {
			return "", nil, nil, Fail(400, "", "Devices: /dev/… paths.")
		}
		devices = append(devices, map[string]any{"PathOnHost": p, "PathInContainer": p, "CgroupPermissions": "rwm"})
		devNames = append(devNames, p)
	}
	if len(devices) > 0 {
		risky = append(risky, "host devices: "+strings.Join(devNames, ", "))
		hc["Devices"] = devices
	}
	// The host's GPUs (NVIDIA): all of them, or a number.
	if g := b["gpus"]; g != nil && g != "" && g != false {
		n := -1.0
		if g != "all" {
			n, _ = toNumber(g)
			if n != math.Trunc(n) || n < 1 || n > 16 {
				return "", nil, nil, Fail(400, "", "GPUs: \"all\" or 1 to 16.")
			}
		}
		what := "all"
		if n != -1 {
			what = jsStr(n)
		}
		risky = append(risky, "uses the host's GPUs ("+what+")")
		hc["DeviceRequests"] = []any{map[string]any{"Driver": "nvidia", "Count": n, "Capabilities": []any{[]any{"gpu"}}}}
	}
	secOpt := []any{}
	secNames := []string{}
	for _, o := range asList(b["securityOpt"]) {
		s := jsSlice(jsStr(o), 200)
		secOpt = append(secOpt, s)
		secNames = append(secNames, s)
	}
	if len(secOpt) > 0 {
		risky = append(risky, "security options: "+strings.Join(secNames, ", "))
		hc["SecurityOpt"] = secOpt
	}
	if w := agentWhy(image); w != "" {
		risky = append(risky, w)
	}
	create := map[string]any{"Image": image, "Env": env, "ExposedPorts": exposed, "Labels": labels, "HostConfig": hc}
	if cmd != nil {
		create["Cmd"] = cmd
	}
	return name, create, risky, nil
}

// dockerComposeRisky = rules.js composeRisky (services in name order).
func dockerComposeRisky(cfg any) ([]map[string]any, []string, error) {
	svcs := asMap(asMap(cfg)["services"])
	names := make([]string, 0, len(svcs))
	for k := range svcs {
		names = append(names, k)
	}
	sort.Strings(names)
	services := []map[string]any{}
	risky := []string{}
	for _, name := range names {
		sv := asMap(svcs[name])
		if sv == nil {
			sv = map[string]any{}
		}
		img := "?"
		if jsTruthy(sv["image"]) {
			img = jsStr(sv["image"])
		} else if jsTruthy(sv["build"]) {
			img = "(built here)"
		}
		services = append(services, map[string]any{"name": name, "image": img})
		why := func(r string) { risky = append(risky, name+": "+r) }
		strs := func(v any) []string {
			out := []string{}
			for _, x := range asList(v) {
				out = append(out, jsStr(x))
			}
			return out
		}
		if jsTruthy(sv["privileged"]) {
			why("privileged (full access to the host)")
		}
		if sv["network_mode"] == "host" {
			why("uses the host's network")
		}
		if sv["pid"] == "host" {
			why("sees the host's processes")
		}
		if sv["ipc"] == "host" {
			why("shares the host's IPC")
		}
		if sv["userns_mode"] == "host" {
			why("no user-namespace isolation")
		}
		if c := strs(sv["cap_add"]); len(c) > 0 {
			why("extra capabilities: " + strings.Join(c, ", "))
		}
		if len(asList(sv["devices"])) > 0 {
			why("host devices")
		}
		// no-new-privileges only HARDENS a container — not risky.
		o := []string{}
		for _, x := range strs(sv["security_opt"]) {
			if !noNewPrivRE.MatchString(x) {
				o = append(o, x)
			}
		}
		if len(o) > 0 {
			why("security options: " + strings.Join(o, ", "))
		}
		if jsTruthy(sv["gpus"]) || len(asList(asMap(asMap(asMap(sv["deploy"])["resources"])["reservations"])["devices"])) > 0 {
			why("uses the host's GPUs")
		}
		if jsTruthy(sv["image"]) {
			if w := agentWhy(jsStr(sv["image"])); w != "" {
				why(w)
			}
		}
		for _, raw := range asList(sv["volumes"]) {
			v := asMap(raw)
			if v["type"] != "bind" {
				continue
			}
			src := ""
			if jsTruthy(v["source"]) {
				src = jsStr(v["source"])
			}
			n := strings.TrimRight(src, "/")
			if n == "" {
				n = "/"
			}
			if dockerNeverMounted(n) {
				return nil, nil, Fail(403, "", "%s: %s is never mounted into a container — it would hand over this server.", name, n)
			}
			why("mounts the host folder " + n)
		}
		for _, raw := range asList(sv["ports"]) {
			p := asMap(raw)
			hip := jsStr(p["host_ip"])
			if !jsTruthy(p["host_ip"]) {
				hip = ""
			}
			if jsTruthy(p["published"]) && (hip == "" || hip == "0.0.0.0" || hip == "::") {
				why("publishes port " + jsStr(p["published"]) + " to the outside world")
			}
		}
	}
	return services, risky, nil
}

// dockerCleanExec = rules.js cleanExec: an argv (no shell unless asked for by name).
func dockerCleanExec(cmd any) ([]string, error) {
	var argv []string
	if a, ok := cmd.([]any); ok {
		for _, x := range a {
			argv = append(argv, jsStr(x))
		}
	} else if jsTruthy(cmd) {
		argv = strings.Fields(jsStr(cmd))
	}
	bad := len(argv) == 0 || len(argv) > 50
	for _, x := range argv {
		if len([]rune(x)) > 2000 || strings.Contains(x, "\x00") {
			bad = true
		}
	}
	if bad {
		return nil, Fail(400, "", "Command: one line, up to 50 words.")
	}
	return argv, nil
}
