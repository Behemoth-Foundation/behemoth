// =============================================================================
// backup_runner.go — The backup RUNNER on an agent's server (= ops-helper/backup.js)
// =============================================================================
//   behemoth-agent backup-runner <op> <jobId>     (root, inside a systemd unit
//                                                  started by backup.run)
// The job comes from the APPROVED allow-list entry (backup.go), never from
// the command line; a restore's WHAT (snapshot, in place?, databases) comes
// in BHM_RESTORE. One JSON object per line on stdout — the same events as
// backup.js, so Behemoth reads both the same way:
//   { t:'log', msg } · { t:'progress', pct, files, bytes } · { t:'result', … }
//   · { t:'error', msg }        exit 0 = done, 1 = failed
// Ops: backup (creating the repository first when the destination has none
// yet — a folder destination is a folder on THIS server) · test (repository
// check + test restore + every database archive checked) · restore · unlock.
// Secrets never go on a command line: RESTIC_PASSWORD, credentials as env
// vars, a database URI in a 600 --config file, rclone obscure reads stdin.
// =============================================================================

package main

import (
	"bufio"
	"compress/gzip"
	"context"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
)

const archiveMagic = 0x8199e26d // mongodump --archive files start with it (little-endian)

var jsonMarshal = json.Marshal
var jsonUnmarshal = json.Unmarshal

type runner struct {
	job   *backupJob
	quiet bool // snapshots for the answer: no event lines
}

func (r *runner) out(m map[string]any) {
	if r.quiet {
		return
	}
	m["at"] = time.Now().UnixMilli()
	b, _ := json.Marshal(m)
	fmt.Println(string(b))
}
func (r *runner) say(msg string) { r.out(map[string]any{"t": "log", "msg": msg}) }

type runOut struct {
	ok     bool
	code   int
	stdout string
	stderr string
}

// exe runs a program (no shell; env only; stdout lines → onLine; stderr → log).
func (r *runner) exe(bin string, args []string, env []string, input string, onLine func(string), quiet bool) runOut {
	ctx, cancel := context.WithTimeout(context.Background(), 24*time.Hour)
	defer cancel()
	cmd := exec.CommandContext(ctx, bin, args...)
	cmd.Env = append([]string{"PATH=" + safePath, "HOME=" + os.TempDir(), "LANG=C"}, env...)
	if input != "" {
		cmd.Stdin = strings.NewReader(input)
	}
	so, _ := cmd.StdoutPipe()
	se, _ := cmd.StderrPipe()
	if err := cmd.Start(); err != nil {
		return runOut{ok: false, code: -1, stderr: err.Error()}
	}
	var stdout, stderr strings.Builder
	done := make(chan struct{})
	go func() {
		sc := bufio.NewScanner(se)
		sc.Buffer(make([]byte, 64*1024), 4<<20)
		for sc.Scan() {
			l := sc.Text()
			stderr.WriteString(l + "\n")
			if !quiet && strings.TrimSpace(l) != "" {
				r.say(cut(strings.TrimSpace(l), 500))
			}
		}
		close(done)
	}()
	sc := bufio.NewScanner(so)
	sc.Buffer(make([]byte, 64*1024), 16<<20)
	for sc.Scan() {
		l := sc.Text()
		if stdout.Len() < 64<<20 {
			stdout.WriteString(l + "\n")
		}
		if onLine != nil {
			onLine(l)
		}
	}
	<-done
	err := cmd.Wait()
	code := 0
	if err != nil {
		code = 1
		if ee, ok := err.(*exec.ExitError); ok {
			code = ee.ExitCode()
		}
	}
	return runOut{ok: err == nil, code: code, stdout: stdout.String(), stderr: stderr.String()}
}

func (r *runner) stagingRoot() string { return filepath.Join(backupWork, "staging") }
func (r *runner) restoreRoot() string { return filepath.Join(backupWork, "restores") }

func (r *runner) resticEnv() ([]string, error) {
	j := r.job
	env := map[string]string{}
	for k, v := range j.Repo.Env {
		env[k] = v
	}
	// rclone wants some secrets "obscured" (its own reversible encoding).
	for _, k := range j.Repo.Obscure {
		if env[k] == "" {
			continue
		}
		o := r.exe(backupBin("rclone"), []string{"obscure", "-"}, nil, env[k], nil, true)
		if !o.ok {
			return nil, fmt.Errorf("rclone obscure failed: %s", cut(strings.TrimSpace(o.stderr), 200))
		}
		env[k] = strings.TrimSpace(o.stdout)
	}
	out := []string{"RESTIC_REPOSITORY=" + j.Repo.URL, "RESTIC_PASSWORD=" + j.Repo.Password, "RESTIC_CACHE_DIR=" + filepath.Join(r.stagingRoot(), ".restic-cache"), "RESTIC_PROGRESS_FPS=0.2"}
	for k, v := range env {
		out = append(out, k+"="+v)
	}
	return out, nil
}

func (r *runner) restic(args []string, onLine func(string), quiet bool) (runOut, error) {
	env, err := r.resticEnv()
	if err != nil {
		return runOut{}, err
	}
	if strings.HasPrefix(r.job.Repo.URL, "rclone:") {
		args = append([]string{"-o", "rclone.program=" + backupBin("rclone")}, args...)
	}
	return r.exe(backupBin("restic"), args, env, "", onLine, quiet), nil
}

func (r *runner) tag() string { return "bhm-job:" + r.job.ID }

var (
	lockedRE   = regexp.MustCompile(`(?i)repository is already locked`)
	wrongKeyRE = regexp.MustCompile(`(?i)wrong password|no key found`)
	noRepoRE   = regexp.MustCompile(`(?i)Is there a repository at the following location|unable to open config file|repository does not exist|does not exist`)
)

// why = backup.js why(): restic's message → a clearer one.
func why(o runOut, what string) error {
	e := strings.TrimSpace(o.stderr)
	switch {
	case lockedRE.MatchString(e):
		return fmt.Errorf("%s: the repository is locked by another run (if none is running, use \"Unlock\")", what)
	case wrongKeyRE.MatchString(e):
		return fmt.Errorf("%s: wrong recovery key for this repository", what)
	case noRepoRE.MatchString(e):
		return fmt.Errorf("%s: no backup repository there yet", what)
	}
	l := nonEmptyLines(e)
	return fmt.Errorf("%s failed: %s", what, cut(strings.Join(lastN(l, 3), " "), 400))
}

// ensureRepo: a destination without a repository yet (a folder on THIS server) gets one.
func (r *runner) ensureRepo() error {
	p, err := r.restic([]string{"cat", "config"}, nil, true)
	if err != nil {
		return err
	}
	if p.ok {
		return nil
	}
	if !noRepoRE.MatchString(p.stderr) {
		return why(p, "Checking the repository")
	}
	r.say("No repository at the destination yet — creating it (encrypted with the job's recovery key)…")
	i, err := r.restic([]string{"init"}, nil, false)
	if err != nil {
		return err
	}
	if !i.ok {
		return why(i, "Creating the repository")
	}
	return nil
}

// stage: dumps + copied files into the job's staging folder (always the same path).
func (r *runner) stage() (string, error) {
	dir := filepath.Join(r.stagingRoot(), r.job.ID)
	_ = os.RemoveAll(dir)
	for _, d := range []string{"db", "files"} {
		if err := os.MkdirAll(filepath.Join(dir, d), 0o700); err != nil {
			return "", err
		}
	}
	meta := map[string]any{"job": r.job.ID, "name": r.job.Name, "at": time.Now().UTC().Format(time.RFC3339), "dumps": []any{}, "files": []any{}, "paths": r.job.Sources.Paths}
	dumps, files := []any{}, []any{}
	for _, d := range r.job.Sources.Dumps {
		r.say(fmt.Sprintf("Dumping database %q…", d.Name))
		bin := backupBin("mongodump")
		if bin == "" {
			return "", fmt.Errorf("mongodump isn't on this server — install the MongoDB database tools to back up %q", d.Name)
		}
		cfg := filepath.Join(dir, "."+d.Name+".mongo.yaml")
		q, _ := json.Marshal(d.URI)
		if err := os.WriteFile(cfg, []byte("uri: "+string(q)+"\n"), 0o600); err != nil {
			return "", err
		}
		file := filepath.Join(dir, "db", d.Name+".archive.gz")
		o := r.exe(bin, []string{"--config=" + cfg, "--archive=" + file, "--gzip", "--quiet"}, nil, "", nil, false)
		_ = os.Remove(cfg)
		if !o.ok {
			return "", fmt.Errorf("mongodump of %q failed: %s", d.Name, cut(strings.TrimSpace(o.stderr), 300))
		}
		var db any
		if u, err := url.Parse(regexp.MustCompile(`^mongodb(\+srv)?:`).ReplaceAllString(d.URI, "http:")); err == nil {
			if n := strings.TrimPrefix(u.Path, "/"); n != "" {
				db = n
			}
		}
		st, _ := os.Stat(file)
		dumps = append(dumps, map[string]any{"name": d.Name, "file": "db/" + d.Name + ".archive.gz", "db": db, "bytes": st.Size()})
	}
	for _, f := range r.job.Sources.Files {
		b, err := os.ReadFile(f.From)
		if err != nil {
			return "", fmt.Errorf("couldn't copy %s: %v", f.From, err)
		}
		if err := os.WriteFile(filepath.Join(dir, "files", f.Name), b, 0o600); err != nil {
			return "", err
		}
		files = append(files, map[string]any{"name": f.Name, "from": f.From})
	}
	meta["dumps"], meta["files"] = dumps, files
	b, _ := json.MarshalIndent(meta, "", "  ")
	return dir, os.WriteFile(filepath.Join(dir, "meta.json"), b, 0o600)
}

func num64(v any) any {
	if f, ok := v.(float64); ok {
		return f
	}
	return nil
}

func (r *runner) opBackup() error {
	started := time.Now()
	if err := r.ensureRepo(); err != nil {
		return err
	}
	for _, p := range r.job.Sources.Paths {
		if _, err := os.Stat(p); err != nil {
			return fmt.Errorf("%s doesn't exist (any more)", p)
		}
	}
	staged, err := r.stage()
	if err != nil {
		return err
	}
	defer os.RemoveAll(staged)
	paths := append(append([]string{}, r.job.Sources.Paths...), staged)
	args := []string{"backup", "--json", "--host", r.job.Host, "--tag", "behemoth", "--tag", r.tag(), "--exclude-caches"}
	// The agent's own folders (its key, its code secret, its state) — never, whatever the job says.
	for _, e := range append(append([]string{}, r.job.Excludes...), Paths.Etc, Paths.State, r.restoreRoot(), filepath.Join(r.stagingRoot(), ".restic-cache")) {
		args = append(args, "--exclude", e)
	}
	args = append(args, paths...)
	r.say(fmt.Sprintf("Backing up %d location(s)…", len(paths)))
	var summary map[string]any
	o, err := r.restic(args, func(l string) {
		var m map[string]any
		if json.Unmarshal([]byte(l), &m) != nil {
			return
		}
		switch m["message_type"] {
		case "status":
			r.out(map[string]any{"t": "progress", "pct": jsRound(num(m["percent_done"]) * 100), "files": num(m["files_done"]), "bytes": num(m["bytes_done"])})
		case "summary":
			summary = m
		case "error":
			r.say(cut(fmt.Sprintf("warning: %v (%v)", asMap(m["error"])["message"], m["item"]), 400))
		}
	}, false)
	if err != nil {
		return err
	}
	// restic exit 3 = "some files couldn't be read" — a snapshot WAS made.
	if !o.ok && !(o.code == 3 && summary != nil) {
		return why(o, "The backup")
	}
	keep := []string{}
	for _, k := range []string{"hourly", "daily", "weekly", "monthly"} {
		if v := r.job.Retention[k]; v > 0 {
			keep = append(keep, "--keep-"+k, strconv.Itoa(v))
		}
	}
	var removed any
	if len(keep) > 0 {
		r.say("Applying the retention policy (forget --prune)…")
		f, err := r.restic(append(append([]string{"forget", "--json", "--tag", r.tag(), "--group-by", "tags"}, keep...), "--prune"), nil, true)
		if err != nil {
			return err
		}
		if !f.ok {
			r.say("warning: " + why(f, "Forget / prune").Error())
		} else {
			for _, l := range strings.Split(f.stdout, "\n") {
				if strings.HasPrefix(l, "[") {
					var groups []map[string]any
					if json.Unmarshal([]byte(l), &groups) == nil {
						n := 0
						for _, g := range groups {
							n += len(asList(g["remove"]))
						}
						removed = n
					}
					break
				}
			}
		}
	}
	var snap any
	if s := jsStr(summary["snapshot_id"]); summary != nil && len(s) >= 8 {
		snap = s[:8]
	}
	r.out(map[string]any{"t": "result", "snapshot": snap, "filesNew": num64(summary["files_new"]), "filesChanged": num64(summary["files_changed"]), "files": num64(summary["total_files_processed"]), "bytes": num64(summary["total_bytes_processed"]), "added": num64(summary["data_added"]), "partial": o.code == 3, "removed": removed, "seconds": int(time.Since(started).Seconds() + 0.5)})
	return nil
}

func (r *runner) snapshots() ([]map[string]any, error) {
	o, err := r.restic([]string{"snapshots", "--json", "--tag", r.tag()}, nil, true)
	if err != nil {
		return nil, err
	}
	if !o.ok {
		return nil, Fail(502, "", "%s", why(o, "Listing snapshots").Error())
	}
	var raw []map[string]any
	_ = json.Unmarshal([]byte(firstNonEmpty(strings.TrimSpace(o.stdout), "[]")), &raw)
	out := []map[string]any{}
	for _, s := range raw {
		id := firstNonEmpty(jsStr(s["short_id"]), jsSlice(jsStr(s["id"]), 8))
		sum := asMap(s["summary"])
		out = append(out, map[string]any{"id": id, "time": s["time"], "paths": s["paths"], "files": num64(sum["total_files_processed"]), "bytes": num64(sum["total_bytes_processed"])})
	}
	// newest first
	for i := 1; i < len(out); i++ {
		for k := i; k > 0 && jsStr(out[k]["time"]) > jsStr(out[k-1]["time"]); k-- {
			out[k], out[k-1] = out[k-1], out[k]
		}
	}
	return out, nil
}

// checkArchive: gzip OK + the mongodump archive magic number.
func checkArchive(file string) (int64, error) {
	f, err := os.Open(file)
	if err != nil {
		return 0, err
	}
	defer f.Close()
	gz, err := gzip.NewReader(f)
	if err != nil {
		return 0, err
	}
	head := make([]byte, 4)
	if _, err := io.ReadFull(gz, head); err != nil || binary.LittleEndian.Uint32(head) != archiveMagic {
		return 0, fmt.Errorf("not a mongodump archive")
	}
	n, err := io.Copy(io.Discard, gz)
	if err != nil {
		return 0, err
	}
	return n + 4, nil
}

func countFiles(dir string) int {
	n := 0
	_ = filepath.WalkDir(dir, func(_ string, d os.DirEntry, err error) error {
		if err == nil && !d.IsDir() {
			n++
		}
		return nil
	})
	return n
}

func (r *runner) opTest() error {
	started := time.Now()
	r.say("Checking the repository (re-reading 5 % of the data)…")
	c, err := r.restic([]string{"check", "--read-data-subset=5%"}, nil, true)
	if err != nil {
		return err
	}
	if !c.ok {
		return why(c, "The repository check")
	}
	list, err := r.snapshots()
	if err != nil {
		return err
	}
	if len(list) == 0 {
		return fmt.Errorf("no snapshot to test yet — run a backup first")
	}
	snap := list[0]
	target, err := os.MkdirTemp(r.restoreRoot(), ".test-"+r.job.ID+"-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(target)
	r.say(fmt.Sprintf("Test-restoring snapshot %s (%v)…", snap["id"], snap["time"]))
	o, err := r.restic([]string{"restore", jsStr(snap["id"]), "--target", target}, nil, true)
	if err != nil {
		return err
	}
	if !o.ok {
		return why(o, "The test restore")
	}
	files := countFiles(target)
	staged := filepath.Join(target, r.stagingRoot(), r.job.ID)
	var meta map[string]any
	b, err := os.ReadFile(filepath.Join(staged, "meta.json"))
	if err != nil || json.Unmarshal(b, &meta) != nil {
		return fmt.Errorf("the snapshot has no meta.json — it wasn't made by Behemoth")
	}
	dumps := []any{}
	for _, x := range asList(meta["dumps"]) {
		d := asMap(x)
		n, err := checkArchive(filepath.Join(staged, jsStr(d["file"])))
		if err != nil {
			return fmt.Errorf("the database archive %q in the backup is damaged: %v", d["name"], err)
		}
		dumps = append(dumps, map[string]any{"name": d["name"], "bytes": n})
	}
	r.out(map[string]any{"t": "result", "snapshot": snap["id"], "snapshotTime": snap["time"], "files": files, "expectedFiles": snap["files"], "dumps": dumps, "seconds": int(time.Since(started).Seconds() + 0.5)})
	return nil
}

func (r *runner) opRestore() error {
	var rs map[string]any
	_ = json.Unmarshal([]byte(os.Getenv("BHM_RESTORE")), &rs)
	snap := jsStr(rs["snapshot"])
	if !snapshotRE.MatchString(snap) {
		return fmt.Errorf("pick a snapshot")
	}
	target := filepath.Join(r.restoreRoot(), time.Now().UTC().Format("2006-01-02T15-04-05")+"-"+r.job.ID)
	if rs["inPlace"] == true {
		target = "/"
	}
	include := []string{}
	if rs["onlyDatabases"] == true {
		include = append(include, filepath.Join(r.stagingRoot(), r.job.ID))
	}
	if err := os.MkdirAll(target, 0o700); err != nil {
		return err
	}
	r.say(fmt.Sprintf("Restoring %s to %s…", snap, target))
	args := []string{"restore", snap, "--target", target, "--json"}
	for _, i := range include {
		args = append(args, "--include", i)
	}
	var summary map[string]any
	o, err := r.restic(args, func(l string) {
		var m map[string]any
		if json.Unmarshal([]byte(l), &m) != nil {
			return
		}
		if m["message_type"] == "status" {
			r.out(map[string]any{"t": "progress", "pct": jsRound(num(m["percent_done"]) * 100), "files": num(m["files_restored"]), "bytes": num(m["bytes_restored"])})
		}
		if m["message_type"] == "summary" {
			summary = m
		}
	}, false)
	if err != nil {
		return err
	}
	if !o.ok {
		return why(o, "The restore")
	}
	restored := []any{}
	want := asList(rs["databases"])
	if len(want) > 0 {
		staged := filepath.Join(target, r.stagingRoot(), r.job.ID)
		var meta map[string]any
		b, err := os.ReadFile(filepath.Join(staged, "meta.json"))
		if err != nil || json.Unmarshal(b, &meta) != nil {
			return fmt.Errorf("this snapshot has no database dumps (no meta.json)")
		}
		bin := backupBin("mongorestore")
		if bin == "" {
			return fmt.Errorf("mongorestore isn't on this server — install the MongoDB database tools")
		}
		for _, x := range want {
			w := asMap(x)
			var d map[string]any
			for _, y := range asList(meta["dumps"]) {
				if asMap(y)["name"] == w["name"] {
					d = asMap(y)
				}
			}
			if d == nil {
				return fmt.Errorf("no dump called %q in this snapshot", w["name"])
			}
			uri := ""
			for _, jd := range r.job.Sources.Dumps {
				if jd.Name == jsStr(d["name"]) {
					uri = jd.URI
				}
			}
			if uri == "" {
				return fmt.Errorf("the job no longer has the database %q — can't restore it", d["name"])
			}
			cfg := filepath.Join(staged, "."+jsStr(d["name"])+".restore.yaml")
			q, _ := json.Marshal(uri)
			if err := os.WriteFile(cfg, []byte("uri: "+string(q)+"\n"), 0o600); err != nil {
				return err
			}
			db := jsStr(d["db"])
			into := db + "_restored_" + time.Now().UTC().Format("200601021504")
			args := []string{"--config=" + cfg, "--archive=" + filepath.Join(staged, jsStr(d["file"])), "--gzip", "--quiet"}
			mode := "new"
			if w["mode"] == "replace" {
				mode, into = "replace", db
				args = append(args, "--drop")
			} else {
				args = append(args, "--nsFrom="+db+".*", "--nsTo="+into+".*")
			}
			r.say(fmt.Sprintf("Restoring database %q into %s (%s)…", d["name"], into, mode))
			m := r.exe(bin, args, nil, "", nil, false)
			_ = os.Remove(cfg)
			if !m.ok {
				return fmt.Errorf("mongorestore of %q failed: %s", d["name"], cut(strings.TrimSpace(m.stderr), 300))
			}
			restored = append(restored, map[string]any{"name": d["name"], "into": into, "mode": mode})
		}
	}
	r.out(map[string]any{"t": "result", "target": target, "databases": restored, "files": num64(summary["files_restored"]), "bytes": num64(summary["bytes_restored"])})
	return nil
}

func (r *runner) opUnlock() error {
	o, err := r.restic([]string{"unlock"}, nil, true)
	if err != nil {
		return err
	}
	if !o.ok {
		return why(o, "Unlock")
	}
	r.out(map[string]any{"t": "result", "unlocked": true})
	return nil
}

// cmdBackupRunner: `behemoth-agent backup-runner <op> <jobId>` → exit code.
func cmdBackupRunner(args []string) int {
	r := &runner{}
	fail := func(err error) int {
		r.out(map[string]any{"t": "error", "msg": err.Error()})
		return 1
	}
	if len(args) != 2 {
		return fail(fmt.Errorf("usage: backup-runner <op> <jobId>"))
	}
	j, err := approvedJob(args[1])
	if err != nil {
		return fail(err)
	}
	r.job = j
	for _, d := range []string{r.stagingRoot(), r.restoreRoot()} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			return fail(err)
		}
	}
	ops := map[string]func() error{"backup": r.opBackup, "test": r.opTest, "restore": r.opRestore, "unlock": r.opUnlock}
	op, ok := ops[args[0]]
	if !ok {
		return fail(fmt.Errorf("unknown operation %q", args[0]))
	}
	if err := op(); err != nil {
		return fail(err)
	}
	return 0
}
