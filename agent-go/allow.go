// =============================================================================
// allow.go — The agent's allow-list + its code gate (= agent/lib/allow.js)
// =============================================================================
// Behemoth can only make this agent touch what is on its ALLOW-LIST
// (/etc/behemoth-agent/allow.d/<id>.json, root 0600). An entry is added only
// with a code from this agent's own authenticator entry, whose secret only
// root here knows — so a hijacked Behemoth can't add anything by itself.
//
//   site    { kind:'site', id, name, root, envFile, envExample,
//             logs:[{path, format}], process:{kind, name, user?} }
//   deploy  { kind:'deploy', id, siteId, name, script, cwd, user, timeoutMin, env }
//   host    { kind:'host', id, name } — this server is Behemoth's own host
//           (host.go): its services, Ubuntu updates and reboot
//   docker  { kind:'docker', id, name } — Vessels on this server (docker.go)
//   backup  { kind:'backup', id, name, job } — a Backups job run HERE
//           (backup.go): its sources + destination + the destination's secrets
//
// `hash` = fingerprint of what Behemoth SENT (server/src/agents/hash.js) —
// computed here with a JSON writer that matches JavaScript's JSON.stringify
// byte for byte (parity_test.go checks it against Node's output).
//
// Rules (identical to the Node agent): env files look like env files and
// live in the site's folder; logs in the site's folder or /var/log; never
// the agent's own folders or the usual secrets; deploy scripts can't be
// swapped by someone else; risky environment names refused; a ROOT run's
// script AND working folder must be root-owned all the way up.
// =============================================================================

package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

var (
	idRE          = regexp.MustCompile(`^[0-9a-f]{24}$`)
	userRE        = regexp.MustCompile(`^[a-z_][a-z0-9_-]{0,31}$`)
	envKeyRE      = regexp.MustCompile(`^[A-Z_][A-Z0-9_]{0,63}$`)
	processNameRE = regexp.MustCompile(`^[\w@.-]{1,100}$`)
	envNameRE     = regexp.MustCompile(`(?i)env`)
	allowFileRE   = regexp.MustCompile(`^[0-9a-f]{24}\.json$`)
)

var logFormats = []string{"nginx", "json-ecs", "syslog", "plain"}

// SECURITY: environment names a deploy may NOT set (they change WHAT runs).
// Keep identical in ops-helper/helper.js and agent/lib/allow.js.
var riskyEnvNames = toSet("PATH", "HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "BASH_ENV", "ENV", "SHELLOPTS", "BASHOPTS", "PS4", "IFS", "PROMPT_COMMAND", "GLOBIGNORE", "CDPATH", "NODE_OPTIONS", "NODE_PATH", "NODE_EXTRA_CA_CERTS", "PERL5OPT", "PERL5LIB", "PERLLIB", "PERL5DB", "RUBYOPT", "RUBYLIB", "GEM_HOME", "GEM_PATH", "BUNDLE_GEMFILE", "GCONV_PATH", "LOCPATH", "NLSPATH", "HOSTALIASES", "RESOLV_HOST_CONF", "JAVA_TOOL_OPTIONS", "_JAVA_OPTIONS", "JDK_JAVA_OPTIONS", "CLASSPATH", "PHPRC", "PHP_INI_SCAN_DIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CONFIG_DIRS", "XDG_DATA_DIRS", "SSH_ASKPASS", "SUDO_ASKPASS", "EDITOR", "VISUAL", "PAGER", "LESSOPEN", "LESSCLOSE", "MANPAGER", "BROWSER", "DOTNET_STARTUP_HOOKS", "OPENSSL_CONF", "OPENSSL_ENGINES", "SYSTEMD_EDITOR", "SYSTEMD_PAGER")
var riskyPrefixes = []string{"LD_", "DYLD_", "GIT_", "NPM_CONFIG_", "YARN_", "PYTHON", "MALLOC_", "GLIBC_", "BASH_FUNC_", "COMPOSER_", "CARGO_", "RUSTC", "GO"}
var safeEnvNames = toSet("PYTHONUNBUFFERED", "PYTHONDONTWRITEBYTECODE", "PYTHONIOENCODING", "GOMAXPROCS", "GOGC")

// Folders a site can never be (= server/src/sites/index.js).
var badRoots = toSet("/", "/bin", "/boot", "/dev", "/etc", "/home", "/lib", "/lib64", "/opt", "/proc", "/root", "/run", "/sbin", "/srv", "/sys", "/tmp", "/usr", "/var", "/var/www", "/var/log", "/var/lib",
	// macOS system folders too
	"/System", "/Library", "/Applications", "/Users", "/private", "/private/etc", "/private/var", "/private/tmp", "/Volumes")

func toSet(xs ...string) map[string]bool {
	m := make(map[string]bool, len(xs))
	for _, x := range xs {
		m[x] = true
	}
	return m
}

func riskyEnv(k string) bool {
	if safeEnvNames[k] {
		return false
	}
	if riskyEnvNames[k] {
		return true
	}
	for _, p := range riskyPrefixes {
		if strings.HasPrefix(k, p) {
			return true
		}
	}
	return false
}

func checkEnvNames(env map[string]string) error {
	keys := make([]string, 0, len(env))
	for k := range env {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		if riskyEnv(k) {
			return Fail(400, "", "Environment: %s can't be set for a deploy — it changes which programs or files run (set it inside the script instead).", k)
		}
	}
	return nil
}

// never: readable / writable through the agent, whatever is approved.
func neverPaths() []string {
	out := []string{Paths.Etc, Paths.State}
	// The real places too (macOS: /etc and /var are links into /private).
	for _, p := range []string{Paths.Etc, Paths.State} {
		if r, err := filepath.EvalSymlinks(p); err == nil && r != p {
			out = append(out, r)
		} else if r, err := filepath.EvalSymlinks(filepath.Dir(p)); err == nil && r != filepath.Dir(p) {
			out = append(out, filepath.Join(r, filepath.Base(p)))
		}
	}
	return append(out, "/etc/shadow", "/etc/gshadow", "/etc/sudoers", "/etc/sudoers.d", "/root/.ssh", "/proc", "/sys", "/dev", "/boot",
		"/private/etc/sudoers", "/private/etc/sudoers.d", "/private/var/root/.ssh", "/var/root/.ssh", "/private/var/db/dslocal")
}

func inside(p, dir string) bool {
	d := strings.TrimSuffix(dir, "/")
	return p == dir || strings.HasPrefix(p, d+"/")
}

// cleanPath: absolute, no "..", not a never-touch place.
func cleanPath(p, label string) (string, error) {
	s := strings.TrimSpace(p)
	if s == "" {
		return "", nil
	}
	if !strings.HasPrefix(s, "/") || strings.Contains(s, "\x00") || containsDotDot(s) {
		return "", Fail(400, "", "%s: an absolute path without \"..\".", label)
	}
	n := filepath.Clean(s)
	for _, x := range neverPaths() {
		if inside(n, x) {
			return "", Fail(400, "", "%s: %s can't be used through the agent.", label, n)
		}
	}
	return n, nil
}

func containsDotDot(s string) bool {
	for _, part := range strings.Split(s, "/") {
		if part == ".." {
			return true
		}
	}
	return false
}

// realOf: symlinks resolved — the real path must still obey the rules.
func realOf(p, label string) (string, error) {
	real, err := filepath.EvalSymlinks(p)
	if err != nil {
		dir, derr := filepath.EvalSymlinks(filepath.Dir(p))
		if derr != nil {
			return "", Fail(400, "", "%s: the folder %s doesn't exist.", label, filepath.Dir(p))
		}
		real = filepath.Join(dir, filepath.Base(p))
	}
	return cleanPath(real, label)
}

func regularOrMissing(p, label string, mustExist bool) error {
	st, err := os.Stat(p)
	if err != nil {
		if mustExist {
			return Fail(400, "", "%s: %s doesn't exist.", label, p)
		}
		return nil
	}
	if !st.Mode().IsRegular() {
		return Fail(400, "", "%s: %s is not a regular file.", label, p)
	}
	return nil
}

// rootOwnedUpwards: p and every folder above it owned by root, not group/other-writable.
func rootOwnedUpwards(p, what string) error {
	for {
		st, err := os.Stat(p)
		if err != nil {
			return Fail(400, "", "%s: %v", p, err)
		}
		if fileUID(st) != 0 || st.Mode().Perm()&0o022 != 0 {
			return Fail(400, "", "Running as root needs %s%s to be owned by root and not writable by group / others.", what, p)
		}
		if p == "/" {
			return nil
		}
		p = filepath.Dir(p)
	}
}

func checkRootCwd(cwd string) error {
	real, err := filepath.EvalSymlinks(cwd)
	if err != nil {
		return Fail(400, "", "Working folder %s doesn't exist.", cwd)
	}
	return rootOwnedUpwards(real, "the working folder ")
}

// ---- JSON exactly like JavaScript's JSON.stringify ------------------------------
// (fingerprints are SHA-256 of JSON.stringify(...) on the server)

func jsString(s string) string {
	var b strings.Builder
	b.WriteByte('"')
	for _, r := range s {
		switch r {
		case '"':
			b.WriteString(`\"`)
		case '\\':
			b.WriteString(`\\`)
		case '\b':
			b.WriteString(`\b`)
		case '\f':
			b.WriteString(`\f`)
		case '\n':
			b.WriteString(`\n`)
		case '\r':
			b.WriteString(`\r`)
		case '\t':
			b.WriteString(`\t`)
		default:
			if r < 0x20 {
				fmt.Fprintf(&b, `\u%04x`, r)
			} else {
				b.WriteRune(r)
			}
		}
	}
	b.WriteByte('"')
	return b.String()
}

// jsonJS: strings, numbers (ints), and nested []any — all the fingerprints use.
func jsonJS(v any) string {
	switch x := v.(type) {
	case string:
		return jsString(x)
	case int:
		return strconv.Itoa(x)
	case []any:
		parts := make([]string, len(x))
		for i, e := range x {
			parts[i] = jsonJS(e)
		}
		return "[" + strings.Join(parts, ",") + "]"
	case [][2]string:
		parts := make([]string, len(x))
		for i, e := range x {
			parts[i] = "[" + jsString(e[0]) + "," + jsString(e[1]) + "]"
		}
		return "[" + strings.Join(parts, ",") + "]"
	}
	return "null"
}

func fp(v any) string {
	sum := sha256.Sum256([]byte(jsonJS(v)))
	return hex.EncodeToString(sum[:])[:16]
}

// jsString(v) = JavaScript's String(v) for what JSON can carry.
func jsStr(v any) string {
	switch x := v.(type) {
	case nil:
		return "null"
	case string:
		return x
	case bool:
		return strconv.FormatBool(x)
	case float64:
		if x == math.Trunc(x) && math.Abs(x) < 1e21 {
			return strconv.FormatFloat(x, 'f', -1, 64)
		}
		return strconv.FormatFloat(x, 'g', -1, 64)
	}
	b, _ := json.Marshal(v)
	return string(b)
}

// jsKey: String(m.k) — a missing key is "undefined" in JavaScript.
func jsKey(m map[string]any, k string) string {
	v, ok := m[k]
	if !ok {
		return "undefined"
	}
	return jsStr(v)
}

// orEmpty: JavaScript's String(x || ”).
func orEmpty(v any) string {
	switch x := v.(type) {
	case nil:
		return ""
	case string:
		return x
	case bool:
		if !x {
			return ""
		}
	case float64:
		if x == 0 {
			return ""
		}
	}
	return jsStr(v)
}

// sortJSPairs: JavaScript's default array sort on [a, b] pairs compares
// String([a, b]) = "a,b" (UTF-16 order; byte order for these ASCII paths).
func sortJSPairs(p [][2]string) {
	// As Array#sort() ("k,v" as text); a tie (only with a "," in a name) by
	// name — the same as pairOrder in agent/lib/allow.js and agents/hash.js.
	sort.SliceStable(p, func(i, j int) bool {
		x, y := p[i][0]+","+p[i][1], p[j][0]+","+p[j][1]
		if x != y {
			return x < y
		}
		return p[i][0] < p[j][0]
	})
}

func asMap(v any) map[string]any {
	m, _ := v.(map[string]any)
	return m
}

func siteHash(e map[string]any) string {
	var logs [][2]string
	if arr, ok := e["logs"].([]any); ok {
		for _, l := range arr {
			lm := asMap(l)
			logs = append(logs, [2]string{jsKey(lm, "path"), jsKey(lm, "format")})
		}
	}
	if logs == nil {
		logs = [][2]string{}
	}
	sortJSPairs(logs)
	proc := asMap(e["process"])
	kind := orEmpty(proc["kind"])
	if kind == "" {
		kind = "none"
	}
	return fp([]any{"site", orEmpty(e["root"]), orEmpty(e["envFile"]), orEmpty(e["envExample"]), logs, []any{kind, orEmpty(proc["name"])}})
}

func deployHash(e map[string]any) string {
	t := 30
	if n, ok := toNumber(e["timeoutMin"]); ok && n != 0 && !math.IsNaN(n) {
		t = int(math.Floor(n + 0.5)) // Math.round
	}
	env := [][2]string{}
	if m := asMap(e["env"]); m != nil {
		for k, v := range m {
			env = append(env, [2]string{k, jsStr(v)})
		}
	}
	sortJSPairs(env)
	return fp([]any{"deploy", orEmpty(e["script"]), orEmpty(e["cwd"]), orEmpty(e["user"]), t, env})
}

// toNumber: JavaScript's Number(v).
func toNumber(v any) (float64, bool) {
	switch x := v.(type) {
	case float64:
		return x, true
	case string:
		s := strings.TrimSpace(x)
		if s == "" {
			return 0, true
		}
		f, err := strconv.ParseFloat(s, 64)
		if err != nil {
			return math.NaN(), true
		}
		return f, true
	case bool:
		if x {
			return 1, true
		}
		return 0, true
	case nil:
		return 0, true
	}
	return math.NaN(), true
}

// ---- the code gate (same rules as the root ops helper) ---------------------------
var codeFails struct {
	sync.Mutex
	at []time.Time
}

func checkCode(code, who string) error {
	codeFails.Lock()
	defer codeFails.Unlock()
	cut := time.Now().Add(-15 * time.Minute)
	for len(codeFails.at) > 0 && codeFails.at[0].Before(cut) {
		codeFails.at = codeFails.at[1:]
	}
	if len(codeFails.at) >= 5 {
		return Fail(429, "LOCKED", "Too many wrong agent codes — this agent is locked for 15 minutes.")
	}
	secret, err := readSecretFile(Paths.Totp, "The agent code secret")
	if err != nil {
		return err
	}
	var last int64
	if b, err := os.ReadFile(Paths.LastStep); err == nil {
		last, _ = strconv.ParseInt(strings.TrimSpace(string(b)), 10, 64)
	}
	step := int64(0)
	if sixDigits.MatchString(code) {
		step = totpVerify(strings.TrimSpace(secret), code, last, time.Now())
	}
	if step == 0 {
		codeFails.at = append(codeFails.at, time.Now())
		logf("%s: WRONG agent code (%d in 15 min)", who, len(codeFails.at))
		return Fail(403, "BAD_CODE", "Wrong or already-used agent code (the \"Behemoth agent\" entry for this server in your authenticator).")
	}
	return os.WriteFile(Paths.LastStep, []byte(strconv.FormatInt(step, 10)), 0o600)
}

// ---- entries ----------------------------------------------------------------------
type logEntry struct {
	Path   string `json:"path"`
	Format string `json:"format"`
}

type procEntry struct {
	Kind string `json:"kind"`
	Name string `json:"name"`
	User string `json:"user,omitempty"`
}

type allowEntry struct {
	Kind       string            `json:"kind"`
	ID         string            `json:"id"`
	Name       string            `json:"name"`
	Root       string            `json:"root,omitempty"`
	EnvFile    string            `json:"envFile,omitempty"`
	EnvExample string            `json:"envExample,omitempty"`
	Logs       []logEntry        `json:"logs,omitempty"`
	Process    *procEntry        `json:"process,omitempty"`
	SiteID     *string           `json:"siteId,omitempty"`
	Script     string            `json:"script,omitempty"`
	Cwd        string            `json:"cwd,omitempty"`
	User       string            `json:"user,omitempty"`
	TimeoutMin int               `json:"timeoutMin,omitempty"`
	Env        map[string]string `json:"env,omitempty"`
	Job        *backupJob        `json:"job,omitempty"` // kind "backup" (backup.go) — never sent back to Behemoth
	Hash       string            `json:"hash"`
	ApprovedBy string            `json:"approvedBy,omitempty"`
	ApprovedAt string            `json:"approvedAt,omitempty"`
}

// checkScript: same rules as the root ops helper's checkScript.
func checkScript(script, user string) (string, error) {
	if !strings.HasPrefix(script, "/") {
		return "", Fail(400, "", "Script: an absolute path.")
	}
	real, err := filepath.EvalSymlinks(script)
	if err != nil {
		return "", Fail(400, "", "%s doesn't exist.", script)
	}
	if _, err := cleanPath(real, "Script"); err != nil {
		return "", err
	}
	st, err := os.Stat(real)
	if err != nil || !st.Mode().IsRegular() {
		return "", Fail(400, "", "%s is not a file.", real)
	}
	if st.Mode().Perm()&0o111 == 0 {
		return "", Fail(400, "", "%s isn't executable — chmod +x it (and give it a #! line).", real)
	}
	if st.Mode().Perm()&0o002 != 0 {
		return "", Fail(400, "", "%s is writable by everyone — anyone could change what runs. chmod o-w it.", real)
	}
	u, err := userInfo(user)
	if err != nil {
		return "", err
	}
	if u.UID == 0 {
		if err := rootOwnedUpwards(real, ""); err != nil {
			return "", err
		}
	} else {
		if fileUID(st) != 0 && fileUID(st) != u.UID {
			return "", Fail(400, "", "%s belongs to another user — it must belong to root or to %s (who it runs as).", real, user)
		}
		if d, err := os.Stat(filepath.Dir(real)); err == nil && d.Mode().Perm()&0o002 != 0 && d.Mode()&os.ModeSticky == 0 {
			return "", Fail(400, "", "%s is writable by everyone — keep deploy scripts somewhere safer.", filepath.Dir(real))
		}
	}
	return real, nil
}

func cleanSite(e map[string]any) (*allowEntry, error) {
	id := jsStr(e["id"])
	if !idRE.MatchString(id) {
		return nil, Fail(400, "", "Bad site id.")
	}
	rp, err := cleanPath(orEmpty(e["root"]), "Folder")
	if err != nil {
		return nil, err
	}
	if rp == "" {
		return nil, Fail(400, "", "Folder: an absolute path without \"..\".")
	}
	root, err := realOf(rp, "Folder")
	if err != nil {
		return nil, err
	}
	if badRoots[root] {
		return nil, Fail(400, "", "%s is a system folder — use the site's own folder.", root)
	}
	if st, err := os.Stat(root); err != nil || !st.IsDir() {
		return nil, Fail(400, "", "Folder: %s doesn't exist on this server.", root)
	}
	envLike := func(p, label string) (string, error) {
		if p == "" {
			return "", nil
		}
		c, err := cleanPath(p, label)
		if err != nil {
			return "", err
		}
		real, err := realOf(c, label)
		if err != nil {
			return "", err
		}
		if !inside(real, root) {
			return "", Fail(400, "", "%s: must be inside the site's folder (%s).", label, root)
		}
		if !envNameRE.MatchString(filepath.Base(real)) {
			return "", Fail(400, "", "%s: %s doesn't look like an env file.", label, filepath.Base(real))
		}
		return real, nil
	}
	envFile, err := envLike(orEmpty(e["envFile"]), ".env file")
	if err != nil {
		return nil, err
	}
	if envFile != "" {
		if err := regularOrMissing(envFile, ".env file", false); err != nil {
			return nil, err
		}
	}
	envExample, err := envLike(orEmpty(e["envExample"]), ".env.example")
	if err != nil {
		return nil, err
	}
	if envExample != "" {
		if err := regularOrMissing(envExample, ".env.example", true); err != nil {
			return nil, err
		}
	}
	var logs []logEntry
	if arr, ok := e["logs"].([]any); ok {
		for i, l := range arr {
			if i >= 10 {
				break
			}
			lm := asMap(l)
			label := fmt.Sprintf("Log %d", i+1)
			c, err := cleanPath(jsStr(lm["path"]), label)
			if err != nil {
				return nil, err
			}
			real, err := realOf(c, label)
			if err != nil {
				return nil, err
			}
			if !inside(real, root) && !inside(real, "/var/log") {
				return nil, Fail(400, "", "%s: logs must be in the site's folder or /var/log.", label)
			}
			if err := regularOrMissing(real, label, false); err != nil {
				return nil, err
			}
			f := jsStr(lm["format"])
			if !contains(logFormats, f) {
				f = "plain"
			}
			logs = append(logs, logEntry{Path: real, Format: f})
		}
	}
	proc, err := checkProcess(asMap(e["process"]), root)
	if err != nil {
		return nil, err
	}
	name := orEmpty(e["name"])
	return &allowEntry{Kind: "site", ID: id, Name: cut(name, 80), Root: root, EnvFile: envFile, EnvExample: envExample, Logs: logs, Process: proc, Hash: siteHash(e)}, nil
}

func cleanDeploy(e map[string]any) (*allowEntry, error) {
	id := jsStr(e["id"])
	if !idRE.MatchString(id) {
		return nil, Fail(400, "", "Bad deploy config id.")
	}
	user := orEmpty(e["user"])
	script, err := checkScript(orEmpty(e["script"]), user)
	if err != nil {
		return nil, err
	}
	cwd := orEmpty(e["cwd"])
	if cwd == "" {
		cwd = filepath.Dir(script)
	}
	if _, err := cleanPath(cwd, "Working folder"); err != nil {
		return nil, err
	}
	if st, err := os.Stat(cwd); err != nil || !st.IsDir() {
		return nil, Fail(400, "", "Working folder %s doesn't exist.", cwd)
	}
	t := 30
	if n, _ := toNumber(e["timeoutMin"]); n != 0 && !math.IsNaN(n) {
		t = int(math.Floor(n + 0.5))
	}
	if t < 1 || t > 240 {
		return nil, Fail(400, "", "Time limit: 1 to 240 minutes.")
	}
	env := map[string]string{}
	for k, v := range asMap(e["env"]) {
		s := jsStr(v)
		if !envKeyRE.MatchString(k) || strings.ContainsAny(s, "\r\n\x00") {
			return nil, Fail(400, "", "Environment: bad variable %s.", k)
		}
		env[k] = s
	}
	if err := checkEnvNames(env); err != nil {
		return nil, err
	}
	u, err := userInfo(user)
	if err != nil {
		return nil, err
	}
	if u.UID == 0 {
		if err := checkRootCwd(cwd); err != nil {
			return nil, err
		}
	}
	var siteID *string
	if s := jsStr(e["siteId"]); idRE.MatchString(s) {
		siteID = &s
	}
	return &allowEntry{Kind: "deploy", ID: id, SiteID: siteID, Name: cut(orEmpty(e["name"]), 120), Script: script, Cwd: cwd, User: user, TimeoutMin: t, Env: env, Hash: deployHash(e)}, nil
}

func contains(xs []string, x string) bool {
	for _, y := range xs {
		if y == x {
			return true
		}
	}
	return false
}

func cut(s string, n int) string {
	r := []rune(s)
	if len(r) > n {
		return string(r[:n])
	}
	return s
}

// ---- the list on disk ---------------------------------------------------------------
func allowList() []allowEntry {
	ents, err := os.ReadDir(Paths.Allow)
	if err != nil {
		return nil
	}
	var out []allowEntry
	for _, d := range ents {
		if !allowFileRE.MatchString(d.Name()) {
			continue
		}
		var e allowEntry
		if readJSON(filepath.Join(Paths.Allow, d.Name()), &e) && idRE.MatchString(e.ID) {
			out = append(out, e)
		}
	}
	return out
}

func allowGet(id, kind string) *allowEntry {
	if !idRE.MatchString(id) {
		return nil
	}
	var e allowEntry
	if !readJSON(filepath.Join(Paths.Allow, id+".json"), &e) {
		return nil
	}
	if kind != "" && e.Kind != kind {
		return nil
	}
	return &e
}

// allowApprove: checks FIRST (a bad request doesn't cost a code), then the code.
func allowApprove(entry map[string]any, code, who string) (map[string]any, error) {
	var c *allowEntry
	var err error
	switch jsStr(entry["kind"]) {
	case "deploy":
		c, err = cleanDeploy(entry)
	case "site":
		c, err = cleanSite(entry)
	case "host": // Phase 18b (host.go)
		c, err = cleanHost(entry)
	case "docker": // Phase 18b (docker.go)
		c, err = cleanDockerEntry(entry)
	case "backup": // Phase 18b (backup.go)
		c, err = cleanBackupEntry(entry)
	default:
		return nil, Fail(400, "", "Unknown kind of approval.")
	}
	if err != nil {
		return nil, err
	}
	if err := checkCode(code, who); err != nil {
		return nil, err
	}
	if err := os.MkdirAll(Paths.Allow, 0o700); err != nil {
		return nil, err
	}
	c.ApprovedBy = who
	c.ApprovedAt = time.Now().UTC().Format(time.RFC3339Nano)
	if err := writeJSONAtomic(filepath.Join(Paths.Allow, c.ID+".json"), c); err != nil {
		return nil, err
	}
	logf("%s: approved %s %s", who, c.Kind, firstNonEmpty(c.Name, c.ID))
	return map[string]any{"id": c.ID, "kind": c.Kind, "hash": c.Hash}, nil
}

func allowRemove(id, code, who string) (map[string]any, error) {
	if !idRE.MatchString(id) {
		return nil, Fail(400, "", "Bad id.")
	}
	if err := checkCode(code, who); err != nil {
		return nil, err
	}
	_ = os.Remove(filepath.Join(Paths.Allow, id+".json"))
	logf("%s: removed %s from the allow-list", who, id)
	return map[string]any{"ok": true}, nil
}

// allowSummary: what Behemoth sees with every poll (no paths).
func allowSummary() []map[string]any {
	out := []map[string]any{}
	for _, e := range allowList() {
		out = append(out, map[string]any{"id": e.ID, "kind": e.Kind, "name": e.Name, "hash": e.Hash, "approvedBy": e.ApprovedBy, "approvedAt": e.ApprovedAt})
	}
	return out
}

// checkRunSafety: at every run of an approved deploy (entries approved earlier).
func checkRunSafety(e *allowEntry) error {
	if err := checkEnvNames(e.Env); err != nil {
		return err
	}
	u, err := userInfo(e.User)
	if err != nil {
		return err
	}
	if u.UID == 0 {
		return checkRootCwd(e.Cwd)
	}
	return nil
}

func firstNonEmpty(xs ...string) string {
	for _, x := range xs {
		if x != "" {
			return x
		}
	}
	return ""
}
