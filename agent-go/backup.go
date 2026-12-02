// =============================================================================
// backup.go — Backups of THIS server's sites, run HERE (Phase 18b, slice 3)
// =============================================================================
// A Backups job for a site on an agent's server runs restic ON that server
// and sends straight to the destination — the data never passes through
// Behemoth. Like the root ops helper on Behemoth's own server, the agent
// only runs jobs a person APPROVED with this agent's code: the job (its
// sources, destination and the destination's secrets) is written to the
// allow-list as kind "backup" — a backup reads anything here and sends it
// off the server, so a taken-over Behemoth must not be able to add one.
//
//   approve {kind:'backup'}   cleanBackupJob (= ops-helper/helper.js) checks it
//   backup.run   { id, op: backup|test|unlock|restore, runId, restore?, code? }
//                a systemd unit runs THIS binary as the runner (backup-runner,
//                backup_runner.go); its JSON lines stream to Behemoth like a
//                deploy's (follow()). A restore needs the agent's code.
//   backup.snapshots { id }   the job's snapshots (read-only, answered at once)
//   backup.tools  { code }    restic + rclone: the SAME pinned versions and
//                SHA-256 as the ops helper, into /usr/local/lib/behemoth/bin
//   backup.status             which tools are here
//
// The agent's own folders (its key, its code secret, its state) are excluded
// from every backup, whatever the job says.
// =============================================================================

package main

import (
	"archive/zip"
	"bytes"
	"compress/bzip2"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strings"
	"time"
)

const (
	backupBinDir = "/usr/local/lib/behemoth/bin"
	backupWork   = "/var/lib/behemoth-backup"
)

// The tools, PINNED — keep identical to ops-helper/helper.js BACKUP_TOOLS.
var backupTools = map[string]struct {
	Version string
	URL     func(arch string) string
	SHA256  map[string]string
}{
	"restic": {"0.19.1", func(a string) string {
		return "https://github.com/restic/restic/releases/download/v0.19.1/restic_0.19.1_linux_" + a + ".bz2"
	}, map[string]string{"amd64": "f415415624dcc452f2a02b8c33641791a8c6d6d3b65bbb3543fcf9a25151585c", "arm64": "a5f64aaab53d51e311fa3829124c5b703f2d14cf187d8640b6be3b2b49376465"}},
	"rclone": {"1.75.2", func(a string) string {
		return "https://downloads.rclone.org/v1.75.2/rclone-v1.75.2-linux-" + a + ".zip"
	}, map[string]string{"amd64": "349ac8fba6ff65d6247043f1750cdcb518ec5d500ef91463a10d37c0ccdf3702", "arm64": "7e1e8d69654941b7b7df84ee74c5f7fb09cce7d5496947fb7bf16b55ff427d10"}},
}

// SECURITY: a job's environment reaches restic / rclone running as ROOT — only
// these exact names (= helper.js BACKUP_ENV_OK; RESTIC_PASSWORD_COMMAND or
// rclone's sftp "ssh" option would run any command as root).
var backupEnvOK = func() map[string]bool {
	m := toSet("AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_DEFAULT_REGION")
	for _, k := range []string{"TYPE", "HOST", "PORT", "USER", "PASS", "KEY_PEM", "SHELL_TYPE", "URL", "VENDOR", "DOMAIN", "TOKEN", "DRIVE_ID", "DRIVE_TYPE", "EXPLICIT_TLS", "TLS"} {
		m["RCLONE_CONFIG_BHM_"+k] = true
	}
	return m
}()
var rcloneTypes = toSet("sftp", "ftp", "webdav", "smb", "drive", "onedrive", "dropbox")
var backupBadSource = []string{"/proc", "/sys", "/dev", "/run"}
var (
	dumpNameRE  = regexp.MustCompile(`^[\w.-]{1,80}$`)
	mongoURIRE  = regexp.MustCompile(`^mongodb(\+srv)?://`)
	snapshotRE  = regexp.MustCompile(`^[0-9a-f]{8,64}$`)
	hostCleanRE = regexp.MustCompile(`[^\w.-]`)
)

// backupJob = what the allow-list keeps (and the runner reads).
type backupJob struct {
	ID        string            `json:"id"`
	Name      string            `json:"name"`
	Host      string            `json:"host"`
	Repo      backupRepo        `json:"repo"`
	Sources   backupSources     `json:"sources"`
	Excludes  []string          `json:"excludes"`
	Retention map[string]int    `json:"retention"`
	Extra     map[string]string `json:"-"`
}
type backupRepo struct {
	URL      string            `json:"url"`
	Env      map[string]string `json:"env"`
	Obscure  []string          `json:"obscure"`
	Password string            `json:"password"`
}
type backupDump struct {
	Name string `json:"name"`
	URI  string `json:"uri"`
}
type backupFile struct {
	Name string `json:"name"`
	From string `json:"from"`
}
type backupSources struct {
	Paths []string     `json:"paths"`
	Dumps []backupDump `json:"dumps"`
	Files []backupFile `json:"files"`
}

// cleanBackupJob = ops-helper/helper.js cleanBackupJob (the same checks + words).
func cleanBackupJob(j map[string]any) (*backupJob, error) {
	bad := func(f string, a ...any) error { return Fail(400, "", "Backup job: "+f, a...) }
	id := jsStr(j["id"])
	if !idRE.MatchString(id) {
		return nil, bad("bad id.")
	}
	repo := asMap(j["repo"])
	url := orEmpty(repo["url"])
	okURL := strings.HasPrefix(url, "s3:https://") || strings.HasPrefix(url, "rclone:bhm:") || (strings.HasPrefix(url, "/") && !containsDotDot(url))
	if !okURL || len(url) > 2000 || strings.ContainsAny(url, "\x00\n") {
		return nil, bad("the destination must be S3 (https), rclone:bhm:… or an absolute folder.")
	}
	env := map[string]string{}
	keys := []string{}
	for k := range asMap(repo["env"]) {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		if !backupEnvOK[k] {
			return nil, bad("%s isn't allowed in a backup job's environment.", k)
		}
		s := jsStr(asMap(repo["env"])[k])
		if len(s) > 20000 || strings.Contains(s, "\x00") {
			return nil, bad("%s is too long.", k)
		}
		env[k] = s
	}
	if strings.HasPrefix(url, "rclone:") && !rcloneTypes[env["RCLONE_CONFIG_BHM_TYPE"]] {
		return nil, bad("unknown rclone destination type.")
	}
	obscure := []string{}
	for _, k := range asList(repo["obscure"]) {
		if backupEnvOK[jsStr(k)] {
			obscure = append(obscure, jsStr(k))
		}
	}
	pw := orEmpty(repo["password"])
	if len(pw) < 16 || len(pw) > 200 {
		return nil, bad("the repository key looks wrong.")
	}
	abs := func(p any) (string, error) {
		s := orEmpty(p)
		if !strings.HasPrefix(s, "/") || strings.Contains(s, "\x00") || containsDotDot(s) || len(s) > 1000 {
			return "", bad("%s isn't an absolute path.", firstNonEmpty(s, "(empty)"))
		}
		for _, x := range backupBadSource {
			if s == x || strings.HasPrefix(s, x+"/") {
				return "", bad("%s is a system area.", s)
			}
		}
		return s, nil
	}
	src := asMap(j["sources"])
	out := &backupJob{ID: id, Name: jsSlice(orEmpty(j["name"]), 60), Repo: backupRepo{URL: url, Env: env, Obscure: obscure, Password: pw}, Sources: backupSources{Paths: []string{}, Dumps: []backupDump{}, Files: []backupFile{}}, Excludes: []string{}}
	out.Host = jsSlice(hostCleanRE.ReplaceAllString(firstNonEmpty(orEmpty(j["host"]), "behemoth"), ""), 64)
	if out.Host == "" {
		out.Host = "behemoth"
	}
	for _, p := range firstN(asList(src["paths"]), 100) {
		s, err := abs(p)
		if err != nil {
			return nil, err
		}
		out.Sources.Paths = append(out.Sources.Paths, s)
	}
	for _, x := range firstN(asList(src["dumps"]), 50) {
		d := asMap(x)
		name, uri := orEmpty(d["name"]), orEmpty(d["uri"])
		if !dumpNameRE.MatchString(name) {
			return nil, bad("a database dump has a bad name.")
		}
		if !mongoURIRE.MatchString(uri) || len(uri) > 2000 || strings.ContainsAny(uri, "\x00\n") {
			return nil, bad("%s: not a MongoDB connection string.", name)
		}
		out.Sources.Dumps = append(out.Sources.Dumps, backupDump{name, uri})
	}
	for _, x := range firstN(asList(src["files"]), 50) {
		f := asMap(x)
		name := orEmpty(f["name"])
		if !dumpNameRE.MatchString(name) {
			return nil, bad("a file has a bad name.")
		}
		from, err := abs(f["from"])
		if err != nil {
			return nil, err
		}
		out.Sources.Files = append(out.Sources.Files, backupFile{name, from})
	}
	for _, e := range firstN(asList(j["excludes"]), 200) {
		s := jsSlice(jsStr(e), 300)
		if !strings.Contains(s, "\x00") {
			out.Excludes = append(out.Excludes, s)
		}
	}
	r := asMap(j["retention"])
	n := func(v any) int {
		f, _ := toNumber(v)
		if f != f { // NaN
			return 0
		}
		return int(max(0, min(1000, jsRound(f))))
	}
	out.Retention = map[string]int{"hourly": n(r["hourly"]), "daily": n(r["daily"]), "weekly": n(r["weekly"]), "monthly": n(r["monthly"])}
	if len(out.Sources.Paths)+len(out.Sources.Dumps)+len(out.Sources.Files) == 0 {
		return nil, bad("nothing to back up.")
	}
	return out, nil
}

// backupHash = server/src/agents/hash.js backupHash: what was approved, in a
// fixed order (strings / numbers only — the same bytes on both sides).
func backupHash(j *backupJob) string {
	env := [][2]string{}
	for k, v := range j.Repo.Env {
		env = append(env, [2]string{k, v})
	}
	sortJSPairs(env)
	strs := func(xs []string) []any {
		out := make([]any, len(xs))
		for i, x := range xs {
			out[i] = x
		}
		return out
	}
	dumps := [][2]string{}
	for _, d := range j.Sources.Dumps {
		dumps = append(dumps, [2]string{d.Name, d.URI})
	}
	files := [][2]string{}
	for _, f := range j.Sources.Files {
		files = append(files, [2]string{f.Name, f.From})
	}
	r := j.Retention
	return fp([]any{"backup", j.Host, j.Repo.URL, env, strs(j.Repo.Obscure), j.Repo.Password, strs(j.Sources.Paths), dumps, files, strs(j.Excludes), []any{r["hourly"], r["daily"], r["weekly"], r["monthly"]}})
}

// cleanBackupEntry: approve { kind:'backup', id, name, job } → the allow-list entry.
func cleanBackupEntry(e map[string]any) (*allowEntry, error) {
	if runtime.GOOS != "linux" {
		return nil, Fail(400, "", "Backups run on a Linux server.")
	}
	j, err := cleanBackupJob(asMap(e["job"]))
	if err != nil {
		return nil, err
	}
	if jsStr(e["id"]) != j.ID {
		return nil, Fail(400, "", "Backup job: the id doesn't match.")
	}
	return &allowEntry{Kind: "backup", ID: j.ID, Name: firstNonEmpty(j.Name, "backup job"), Hash: backupHash(j), Job: j}, nil
}

func approvedJob(id string) (*backupJob, error) {
	e := allowGet(id, "backup")
	if e == nil || e.Job == nil {
		return nil, Fail(404, "NOT_APPROVED", "That backup job isn't approved on this server (Backups → Approve, with this agent's code).")
	}
	// Still within the rules (the entry may be older than a rule).
	j, err := cleanBackupJob(jobAsMap(e.Job))
	if err != nil {
		return nil, err
	}
	return j, nil
}

func jobAsMap(j *backupJob) map[string]any {
	var m map[string]any
	b, _ := jsonMarshal(j)
	_ = jsonUnmarshal(b, &m)
	return m
}

// ---- tools -------------------------------------------------------------------------------
func backupBin(name string) string {
	for _, p := range []string{filepath.Join(backupBinDir, name), "/usr/bin/" + name, "/usr/local/bin/" + name} {
		if st, err := os.Stat(p); err == nil && !st.IsDir() && st.Mode()&0o111 != 0 {
			return p
		}
	}
	return ""
}

func backupStatus() map[string]any {
	return map[string]any{"restic": backupBin("restic") != "", "rclone": backupBin("rclone") != "", "mongodump": backupBin("mongodump") != "", "linux": runtime.GOOS == "linux"}
}

func backupToolsInstall(a map[string]any, who string) (any, error) {
	if runtime.GOOS != "linux" {
		return nil, Fail(400, "", "Backups run on a Linux server.")
	}
	if err := checkCode(jsStr(a["code"]), who); err != nil {
		return nil, err
	}
	arch := runtime.GOARCH
	if err := os.MkdirAll(backupBinDir, 0o755); err != nil {
		return nil, err
	}
	installed := map[string]string{}
	for _, name := range []string{"restic", "rclone"} {
		t := backupTools[name]
		want, ok := t.SHA256[arch]
		if !ok {
			return nil, Fail(400, "", "%s: no pinned build for %s.", name, arch)
		}
		cl := &http.Client{Timeout: 10 * time.Minute}
		res, err := cl.Get(t.URL(arch))
		if err != nil {
			return nil, Fail(502, "", "%s: download failed: %v", name, err)
		}
		data, err := io.ReadAll(io.LimitReader(res.Body, 256<<20))
		res.Body.Close()
		if err != nil || res.StatusCode != 200 {
			return nil, Fail(502, "", "%s: download failed (HTTP %d).", name, res.StatusCode)
		}
		sum := sha256.Sum256(data)
		if hex.EncodeToString(sum[:]) != want {
			return nil, Fail(502, "", "%s: the download's SHA-256 doesn't match the pinned one — NOT installed.", name)
		}
		var bin []byte
		if name == "restic" {
			bin, err = io.ReadAll(bzip2.NewReader(bytes.NewReader(data)))
		} else {
			bin, err = unzipOne(data, fmt.Sprintf("rclone-v%s-linux-%s/rclone", t.Version, arch))
		}
		if err != nil {
			return nil, Fail(502, "", "%s: couldn't unpack it: %v", name, err)
		}
		dst := filepath.Join(backupBinDir, name)
		tmp := dst + ".new"
		if err := os.WriteFile(tmp, bin, 0o755); err != nil {
			return nil, err
		}
		if err := os.Rename(tmp, dst); err != nil {
			return nil, err
		}
		installed[name] = t.Version
	}
	logf("%s: installed the backup tools (restic %s, rclone %s)", who, installed["restic"], installed["rclone"])
	return map[string]any{"installed": installed, "tools": backupStatus()}, nil
}

func unzipOne(data []byte, name string) ([]byte, error) {
	z, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		return nil, err
	}
	for _, f := range z.File {
		if f.Name == name {
			rc, err := f.Open()
			if err != nil {
				return nil, err
			}
			defer rc.Close()
			return io.ReadAll(io.LimitReader(rc, 256<<20))
		}
	}
	return nil, fmt.Errorf("%s isn't in the archive", name)
}

// ---- runs ----------------------------------------------------------------------------------
func backupRun(a map[string]any, who string, report reportFn) (any, error) {
	if runtime.GOOS != "linux" {
		return nil, Fail(400, "", "Backups run on a Linux server.")
	}
	id := jsStr(a["id"])
	op := jsStr(a["op"])
	if op != "backup" && op != "test" && op != "unlock" && op != "restore" {
		return nil, Fail(400, "", "backup, test, unlock or restore.")
	}
	if _, err := approvedJob(id); err != nil {
		return nil, err
	}
	runID := jsStr(a["runId"])
	if !idRE.MatchString(runID) {
		return nil, Fail(400, "", "Bad run id.")
	}
	if backupBin("restic") == "" {
		return nil, Fail(409, "TOOLS_MISSING", "restic isn't on this server yet (Backups → this server's tools).")
	}
	env := []string{}
	if op == "restore" {
		r := asMap(a["restore"])
		if !snapshotRE.MatchString(jsStr(r["snapshot"])) {
			return nil, Fail(400, "", "Pick a snapshot.")
		}
		if err := checkCode(jsStr(a["code"]), who); err != nil { // a restore writes over things
			return nil, err
		}
		b, _ := jsonMarshal(r)
		env = append(env, "--setenv=BHM_RESTORE="+string(b))
	}
	exe, err := os.Executable()
	if err != nil {
		return nil, err
	}
	unit := fmt.Sprintf("behemoth-agent-deploy-%d.service", time.Now().UnixMilli()) // follow() streams these
	args := append([]string{"--unit", unit, "--quiet", "--property=KillMode=mixed", "--description=Behemoth backup " + op, "--property=RuntimeMaxSec=86400"}, env...)
	args = append(args, "--", exe, "backup-runner", op, id)
	if r := run(0, "systemd-run", args...); !r.OK {
		return nil, Fail(500, "", "Couldn't start the %s: %s", op, cut(strings.TrimSpace(r.Stderr), 300))
	}
	go follow(unit, runID, report)
	logf("%s: backup %s of %s → %s", who, op, id, unit)
	return map[string]any{"unit": unit}, nil
}

// backupSnapshots: read-only, answered at once (restic snapshots --json).
func backupSnapshots(a map[string]any) (any, error) {
	j, err := approvedJob(jsStr(a["id"]))
	if err != nil {
		return nil, err
	}
	if backupBin("restic") == "" {
		return nil, Fail(409, "TOOLS_MISSING", "restic isn't on this server yet.")
	}
	list, err := (&runner{job: j, quiet: true}).snapshots()
	if err != nil {
		return nil, err
	}
	return map[string]any{"snapshots": list}, nil
}
