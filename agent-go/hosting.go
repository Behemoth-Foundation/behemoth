// =============================================================================
// hosting.go — A site's web server on THIS server, from fields (Phase 16)
// =============================================================================
// The Go port of ops-helper/hosting.js (Behemoth's own server uses that one
// through its root ops helper). Same fields, same checks, the SAME template
// text — parity_test.go renders a set of specs with both and compares them
// byte for byte.
//
//   hosting.apply  { spec, code, cert? }  — the agent's own code; the spec is
//                  checked again here (never trusted): domain, folders (real
//                  paths, no system folders, no odd characters), the app's
//                  program + user (never root), Let's Encrypt's terms.
//                  static / proxy (+ an app unit) / php (apt php-fpm);
//                  none / letsencrypt (certbot --webroot) / cloudflare
//                  (a pasted origin certificate, written root 600 here).
//                  nginx -t, reload — any failure puts the previous file back.
//   hosting.remove { slug, code } — the nginx file + its app unit (certificates kept)
// Linux only (nginx + systemd); a Mac answers "not supported yet".
// =============================================================================

package main

import (
	"crypto/tls"
	"crypto/x509"
	"encoding/pem"
	"fmt"
	"math"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"time"
)

var (
	hostSlugRE   = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$`)
	hostDomainRE = regexp.MustCompile(`^([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$`)
	hostPathRE   = regexp.MustCompile(`^/[A-Za-z0-9._@+/-]*$`)
	hostSubRE    = regexp.MustCompile(`^[A-Za-z0-9._@+/-]+$`)
	hostArgRE    = regexp.MustCompile(`^[A-Za-z0-9@+=:,./_-]+$`)
	hostEmailRE  = regexp.MustCompile(`(?i)^[^\s@"'<>;,]{1,64}@[a-z0-9.-]{1,190}\.[a-z]{2,63}$`)
	hostNameRE   = regexp.MustCompile(`[^\w .,()&'-]`)
)

var hostBadRoots = toSet("/", "/bin", "/boot", "/dev", "/etc", "/lib", "/lib64", "/proc", "/root", "/run", "/sbin", "/sys", "/usr", "/var", "/opt", "/home", "/tmp", "/srv", "/var/www", "/var/log", "/var/lib")
var hostNever = []string{"/etc", "/proc", "/sys", "/dev", "/boot", "/root", "/run", "/var/lib/behemoth", "/opt/behemoth", "/opt/behemoth-ops", "/opt/behemoth-files", "/opt/behemoth-agent"}

const (
	nginxAvailable = "/etc/nginx/sites-available"
	nginxEnabled   = "/etc/nginx/sites-enabled"
	acmeRoot       = "/var/www/certbot"
	siteCertDir    = "/etc/behemoth/site-certs"
)

type hostApp struct {
	Argv    []string `json:"argv"`
	User    string   `json:"user"`
	Cwd     string   `json:"cwd"`
	EnvFile string   `json:"envFile"`
}

type hostSpec struct {
	Slug, Name, Domain, Type, HTTPS, Docroot, Email string
	WWW, SPA                                        bool
	Port, MaxBodyMB                                 int
	App                                             *hostApp
}

func hostFail(format string, a ...any) error { return Fail(400, "", format, a...) }

func hostCleanPath(p, label string) (string, error) {
	s := strings.TrimSpace(p)
	if !hostPathRE.MatchString(s) || containsDotDot(s) || len(s) > 300 {
		return "", hostFail("%s: an absolute path of letters, digits and . _ - @ + / only.", label)
	}
	n := strings.TrimSuffix(path.Clean(s), "/")
	if n == "" {
		n = "/"
	}
	if hostBadRoots[n] {
		return "", hostFail("%s: %s is a system folder — use the site's own folder.", label, n)
	}
	for _, x := range hostNever {
		if inside(n, x) {
			return "", hostFail("%s: %s can't be served.", label, n)
		}
	}
	return n, nil
}

// hostClean = ops-helper/hosting.js clean() (the same rules + messages).
func hostClean(r map[string]any) (*hostSpec, error) {
	slug := jsStr(r["slug"])
	if !hostSlugRE.MatchString(slug) {
		return nil, hostFail("Bad site slug.")
	}
	domain := strings.ToLower(strings.TrimSpace(orEmpty(r["domain"])))
	if len(domain) < 4 || len(domain) > 253 || !hostDomainRE.MatchString(domain) {
		return nil, hostFail("Hosting needs the site's domain (e.g. shop.example.com) — set it in Basics.")
	}
	typ := orEmpty(r["type"])
	if typ != "static" && typ != "proxy" && typ != "php" {
		return nil, hostFail("Hosting: pick static, an app on a port, or PHP.")
	}
	https := orEmpty(r["https"])
	if https != "none" && https != "letsencrypt" && https != "cloudflare" {
		https = "letsencrypt"
	}
	name := orEmpty(r["name"])
	if name == "" {
		name = slug
	}
	name = cut(hostNameRE.ReplaceAllString(name, ""), 80)
	mb := 50
	if n, _ := toNumber(r["maxBodyMB"]); n != 0 && !math.IsNaN(n) {
		mb = int(math.Floor(n + 0.5))
	}
	mb = min(max(mb, 1), 1024)
	www, _ := r["www"].(bool)
	s := &hostSpec{Slug: slug, Name: name, Domain: domain, WWW: www && !strings.HasPrefix(domain, "www."), Type: typ, HTTPS: https, MaxBodyMB: mb}
	if typ == "static" || typ == "php" {
		root, err := hostCleanPath(orEmpty(r["root"]), "Site folder")
		if err != nil {
			return nil, err
		}
		sub := strings.Trim(orEmpty(r["webRoot"]), "/")
		if sub != "" && (!hostSubRE.MatchString(sub) || containsDotDot(sub)) {
			return nil, hostFail("Web folder: a folder inside the site's folder (e.g. public or dist).")
		}
		dr := root
		if sub != "" {
			dr = root + "/" + sub
		}
		if s.Docroot, err = hostCleanPath(dr, "Web folder"); err != nil {
			return nil, err
		}
		if typ == "static" {
			s.SPA, _ = r["spa"].(bool)
		}
	}
	if typ == "proxy" {
		pn, _ := toNumber(r["port"])
		port := int(math.Floor(pn + 0.5))
		if math.IsNaN(pn) || pn != math.Trunc(pn) || port < 1024 || port > 65535 {
			return nil, hostFail("App port: 1024 to 65535 (the port your app listens on, on 127.0.0.1).")
		}
		s.Port = port
		if a := asMap(r["app"]); a != nil && strings.TrimSpace(orEmpty(a["command"])) != "" {
			argv := strings.Fields(orEmpty(a["command"]))
			ok := len(argv) <= 30
			for _, x := range argv {
				if !hostArgRE.MatchString(x) || len(x) > 200 {
					ok = false
				}
			}
			if !ok {
				return nil, hostFail("App command: plain words only — no quotes, $, %%, ;, | or other shell characters (it runs without a shell).")
			}
			if !strings.HasPrefix(argv[0], "/") {
				return nil, hostFail("App command: start with the program's full path (e.g. /usr/bin/node server.js).")
			}
			user := orEmpty(a["user"])
			if !userRE.MatchString(user) || user == "root" {
				return nil, hostFail("App user: the Linux user that runs the app — never root.")
			}
			root, err := hostCleanPath(orEmpty(r["root"]), "Site folder")
			if err != nil {
				return nil, err
			}
			env := ""
			if e := orEmpty(a["envFile"]); e != "" {
				if env, err = hostCleanPath(e, ".env file"); err != nil {
					return nil, err
				}
				if !inside(env, root) {
					return nil, hostFail(".env file: must be inside the site's folder.")
				}
			}
			s.App = &hostApp{Argv: argv, User: user, Cwd: root, EnvFile: env}
		}
	}
	if https == "letsencrypt" {
		email := strings.TrimSpace(orEmpty(r["email"]))
		if !hostEmailRE.MatchString(email) {
			return nil, hostFail("Let's Encrypt: an email address for expiry notices.")
		}
		if agree, _ := r["agree"].(bool); !agree {
			return nil, hostFail("Let's Encrypt: agree to its Subscriber Agreement first (letsencrypt.org/repository).")
		}
		s.Email = email
	}
	return s, nil
}

func hostNames(s *hostSpec) string {
	if s.WWW {
		return s.Domain + " www." + s.Domain
	}
	return s.Domain
}

func hostCertPaths(s *hostSpec) (string, string) {
	switch s.HTTPS {
	case "letsencrypt":
		d := "/etc/letsencrypt/live/behemoth-site-" + s.Slug
		return d + "/fullchain.pem", d + "/privkey.pem"
	case "cloudflare":
		return siteCertDir + "/" + s.Slug + ".crt", siteCertDir + "/" + s.Slug + ".key"
	}
	return "", ""
}

func hostConnVar(s *hostSpec) string {
	return "$behemoth_site_" + strings.ReplaceAll(s.Slug, "-", "_") + "_connection"
}

func hostBody(s *hostSpec, phpSocket string) []string {
	hide := []string{`    # Never serve dot files (.env, .git …) — except Let's Encrypt's. 404: not even "it exists".`, `    location ~ /\.(?!well-known/) {`, "        return 404;", "    }"}
	switch s.Type {
	case "static":
		fb := "=404"
		if s.SPA {
			fb = "/index.html"
		}
		return append([]string{"    root " + s.Docroot + ";", "    index index.html index.htm;", "    location / {", "        try_files $uri $uri/ " + fb + ";", "    }"}, hide...)
	case "php":
		return append([]string{
			"    root " + s.Docroot + ";",
			"    index index.php index.html;",
			fmt.Sprintf("    client_max_body_size %dm;", s.MaxBodyMB),
			"    location / {",
			"        try_files $uri $uri/ /index.php?$query_string;",
			"    }",
			`    location ~ \.php$ {`,
			"        try_files $uri =404;",
			`        fastcgi_split_path_info ^(.+\.php)(/.+)$;`,
			"        include fastcgi_params;",
			"        fastcgi_param SCRIPT_FILENAME $realpath_root$fastcgi_script_name;",
			"        fastcgi_param DOCUMENT_ROOT $realpath_root;",
			"        fastcgi_pass unix:" + phpSocket + ";",
			"    }",
		}, hide...)
	}
	return []string{
		fmt.Sprintf("    client_max_body_size %dm;", s.MaxBodyMB),
		"    location / {",
		fmt.Sprintf("        proxy_pass http://127.0.0.1:%d;", s.Port),
		"        proxy_http_version 1.1;",
		"        proxy_set_header Host $host;",
		"        proxy_set_header X-Real-IP $remote_addr;",
		"        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;",
		"        proxy_set_header X-Forwarded-Proto $scheme;",
		"        proxy_set_header Upgrade $http_upgrade;",
		"        proxy_set_header Connection " + hostConnVar(s) + ";",
		"        proxy_read_timeout 300s;",
		"    }",
	}
}

// hostRender = ops-helper/hosting.js render() — byte for byte.
func hostRender(s *hostSpec, stage, phpSocket string) string {
	if phpSocket == "" {
		phpSocket = "/run/php/php-fpm.sock"
	}
	cert, key := "", ""
	if stage != "acme" {
		cert, key = hostCertPaths(s)
	}
	logs := []string{"    access_log /var/log/nginx/behemoth-site-" + s.Slug + ".access.log;", "    error_log /var/log/nginx/behemoth-site-" + s.Slug + ".error.log;"}
	acme := []string{"    location ^~ /.well-known/acme-challenge/ {", "        root " + acmeRoot + ";", `        default_type "text/plain";`, "    }"}
	site := hostBody(s, phpSocket)
	www := ""
	if s.WWW {
		www = " +www"
	}
	out := []string{
		fmt.Sprintf(`# Behemoth site "%s" (%s) — GENERATED by Behemoth from the site's fields.`, s.Name, s.Slug),
		"# Do not edit: Behemoth rewrites this file (Sites → the site → Hosting).",
		fmt.Sprintf("# type=%s https=%s domain=%s%s", s.Type, s.HTTPS, s.Domain, www),
		"",
	}
	if s.Type == "proxy" {
		out = append(out, "map $http_upgrade "+hostConnVar(s)+" {", "    default upgrade;", "    ''      close;", "}", "")
	}
	out = append(out, "server {", "    listen 80;", "    listen [::]:80;", "    server_name "+hostNames(s)+";")
	out = append(out, logs...)
	out = append(out, acme...)
	if cert != "" {
		out = append(out, "    location / {", "        return 301 https://$host$request_uri;", "    }")
	} else {
		out = append(out, site...)
	}
	out = append(out, "}")
	if cert != "" {
		out = append(out, "", "server {", "    listen 443 ssl http2;", "    listen [::]:443 ssl http2;", "    server_name "+hostNames(s)+";", "    ssl_certificate "+cert+";", "    ssl_certificate_key "+key+";", "    ssl_protocols TLSv1.2 TLSv1.3;", `    add_header Strict-Transport-Security "max-age=31536000" always;`)
		out = append(out, logs...)
		out = append(out, site...)
		out = append(out, "}")
	}
	return strings.Join(out, "\n") + "\n"
}

// hostRenderUnit = ops-helper/hosting.js renderUnit().
func hostRenderUnit(s *hostSpec) string {
	a := s.App
	l := []string{
		fmt.Sprintf(`# Behemoth site "%s" (%s) — its app. GENERATED by Behemoth; do not edit.`, s.Name, s.Slug),
		"[Unit]",
		fmt.Sprintf("Description=%s (Behemoth site %s)", s.Name, s.Slug),
		"After=network-online.target",
		"Wants=network-online.target",
		"",
		"[Service]",
		"Type=simple",
		"User=" + a.User,
		"WorkingDirectory=" + a.Cwd,
	}
	if a.EnvFile != "" {
		l = append(l, "EnvironmentFile=-"+a.EnvFile)
	}
	l = append(l, fmt.Sprintf("Environment=PORT=%d", s.Port), "ExecStart="+strings.Join(a.Argv, " "), "Restart=on-failure", "RestartSec=3", "NoNewPrivileges=yes", "PrivateTmp=yes", "ProtectSystem=full", "", "[Install]", "WantedBy=multi-user.target")
	return strings.Join(l, "\n") + "\n"
}

// ---- applying (as root) -------------------------------------------------------------
type hostLog struct{ lines []string }

func (h *hostLog) say(format string, a ...any) {
	m := fmt.Sprintf(format, a...)
	h.lines = append(h.lines, m)
	logf("hosting: %s", m)
}

func nginxTest() string {
	r := run(60*time.Second, "nginx", "-t", "-q")
	if r.OK {
		return ""
	}
	l := strings.Split(strings.TrimSpace(firstNonEmpty(r.Stderr, r.Stdout)), "\n")
	return strings.Join(l[max(0, len(l)-4):], " ")
}

func nginxReload() error {
	var r runResult
	if dirExists("/run/systemd/system") {
		r = run(60*time.Second, "systemctl", "reload-or-restart", "nginx")
	} else {
		r = run(60*time.Second, "nginx", "-s", "reload")
	}
	if !r.OK {
		return Fail(500, "", "reloading nginx failed: %s", cut(strings.TrimSpace(r.Stderr), 300))
	}
	return nil
}

// nginxInstall: write, test, reload — or put the previous file back.
func nginxInstall(text, slug string) error {
	file := filepath.Join(nginxAvailable, "behemoth-site-"+slug+".conf")
	link := filepath.Join(nginxEnabled, "behemoth-site-"+slug+".conf")
	prev, perr := os.ReadFile(file)
	_, lerr := os.Lstat(link)
	if err := os.WriteFile(file+".tmp", []byte(text), 0o644); err != nil {
		return err
	}
	if err := os.Rename(file+".tmp", file); err != nil {
		return err
	}
	if lerr != nil {
		_ = os.Symlink(file, link)
	}
	if bad := nginxTest(); bad != "" {
		if perr == nil {
			_ = os.WriteFile(file, prev, 0o644)
		} else {
			_ = os.Remove(link)
			_ = os.Remove(file)
		}
		return Fail(400, "", "nginx refused the new config (the previous one is back): %s", bad)
	}
	return nginxReload()
}

func phpSocket(h *hostLog) (string, error) {
	find := func() string {
		m, _ := filepath.Glob("/run/php/php*-fpm.sock")
		best := ""
		for _, f := range m {
			if regexp.MustCompile(`^php[\d.]*-fpm\.sock$`).MatchString(filepath.Base(f)) && f > best {
				best = f
			}
		}
		return best
	}
	if s := find(); s != "" {
		return s, nil
	}
	bins, _ := filepath.Glob("/usr/sbin/php-fpm*")
	if len(bins) == 0 {
		h.say("Installing PHP-FPM (apt)…")
		run(10*time.Minute, "apt-get", "update", "-qq")
		if r := runEnv(15*time.Minute, []string{"DEBIAN_FRONTEND=noninteractive"}, "apt-get", "install", "-y", "-qq", "php-fpm"); !r.OK {
			return "", Fail(500, "", "installing php-fpm failed: %s", cut(strings.TrimSpace(r.Stderr), 300))
		}
		bins, _ = filepath.Glob("/usr/sbin/php-fpm*")
	}
	if len(bins) > 0 {
		bin := bins[len(bins)-1]
		if dirExists("/run/systemd/system") {
			run(time.Minute, "systemctl", "enable", "--now", filepath.Base(bin))
		} else {
			run(time.Minute, bin, "-D")
		}
	}
	for i := 0; i < 20; i++ {
		if s := find(); s != "" {
			return s, nil
		}
		time.Sleep(500 * time.Millisecond)
	}
	return "", Fail(500, "", "PHP-FPM is installed but its socket (/run/php/php*-fpm.sock) is missing.")
}

// hostCheckDisk = hosting.js checkOnDisk.
func hostCheckDisk(s *hostSpec) error {
	realDir := func(p, label string) (string, error) {
		r, err := filepath.EvalSymlinks(p)
		if err != nil {
			return "", hostFail("%s: %s doesn't exist.", label, p)
		}
		if st, err := os.Stat(r); err != nil || !st.IsDir() {
			return "", hostFail("%s: %s is not a folder.", label, r)
		}
		return hostCleanPath(r, label)
	}
	var err error
	if s.Docroot != "" {
		if s.Docroot, err = realDir(s.Docroot, "Web folder"); err != nil {
			return err
		}
	}
	if s.App != nil {
		if s.App.Cwd, err = realDir(s.App.Cwd, "Site folder"); err != nil {
			return err
		}
		prog, err := filepath.EvalSymlinks(s.App.Argv[0])
		if err != nil {
			return hostFail("App command: %s doesn't exist.", s.App.Argv[0])
		}
		st, err := os.Stat(prog)
		if err != nil || !st.Mode().IsRegular() || st.Mode().Perm()&0o111 == 0 {
			return hostFail("App command: %s isn't an executable program.", prog)
		}
		if st.Mode().Perm()&0o002 != 0 {
			return hostFail("App command: %s is writable by everyone.", prog)
		}
		u, err := userInfo(s.App.User)
		if err != nil {
			return hostFail("App user: there's no user \"%s\" on this server.", s.App.User)
		}
		if u.UID == 0 {
			return hostFail("App user: never root.")
		}
	}
	return nil
}

// hostWriteCert: a pasted origin certificate — parses, in date, its key belongs to it.
func hostWriteCert(slug string, c map[string]any) error {
	crt := strings.TrimSpace(orEmpty(c["crt"]))
	key := strings.TrimSpace(orEmpty(c["key"]))
	if len(crt) > 20000 || len(key) > 20000 {
		return hostFail("Origin certificate: paste the certificate and its private key (PEM).")
	}
	if _, err := tls.X509KeyPair([]byte(crt), []byte(key)); err != nil {
		return hostFail("Origin certificate: that isn't a certificate + its own private key (PEM).")
	}
	blk, _ := pem.Decode([]byte(crt))
	if x, err := x509.ParseCertificate(blk.Bytes); err != nil || time.Now().After(x.NotAfter) {
		return hostFail("Origin certificate: it has expired.")
	}
	if err := os.MkdirAll(siteCertDir, 0o700); err != nil {
		return err
	}
	for ext, text := range map[string]string{"crt": crt, "key": key} {
		f := filepath.Join(siteCertDir, slug+"."+ext)
		if err := os.WriteFile(f+".tmp", []byte(text+"\n"), 0o600); err != nil {
			return err
		}
		if err := os.Rename(f+".tmp", f); err != nil {
			return err
		}
	}
	return nil
}

func hostingApply(a map[string]any, who string) (any, error) {
	if runtime.GOOS != "linux" {
		return nil, Fail(501, "NOT_SUPPORTED", "Setting up a web server through the agent is for Linux servers (nginx) — not supported on this Mac yet.")
	}
	s, err := hostClean(asMap(a["spec"]))
	if err != nil {
		return nil, err
	}
	if err := hostCheckDisk(s); err != nil {
		return nil, err
	}
	if !run(0, "nginx", "-v").OK {
		return nil, Fail(400, "NO_NGINX", "nginx is not installed on this server (apt install nginx certbot).")
	}
	if err := checkCode(jsStr(a["code"]), who); err != nil {
		return nil, err
	}
	h := &hostLog{}
	_ = os.MkdirAll(acmeRoot, 0o755)
	if s.HTTPS == "cloudflare" {
		if c := asMap(a["cert"]); c != nil {
			if err := hostWriteCert(s.Slug, c); err != nil {
				return nil, err
			}
		}
		cert, key := hostCertPaths(s)
		if !fileExists(cert) || !fileExists(key) {
			return nil, hostFail("The Cloudflare origin certificate is missing — paste it again.")
		}
	}
	php := ""
	if s.Type == "php" {
		if php, err = phpSocket(h); err != nil {
			return nil, err
		}
		h.say("PHP-FPM: %s", php)
	}
	var unit any
	if s.App != nil {
		if !dirExists("/run/systemd/system") {
			return nil, hostFail("The app's own service needs systemd.")
		}
		u := "behemoth-site-" + s.Slug + ".service"
		if err := os.WriteFile(filepath.Join("/etc/systemd/system", u), []byte(hostRenderUnit(s)), 0o644); err != nil {
			return nil, err
		}
		run(time.Minute, "systemctl", "daemon-reload")
		if r := run(2*time.Minute, "systemctl", "enable", "--now", u); !r.OK {
			return nil, Fail(500, "", "starting %s failed: %s", u, cut(strings.TrimSpace(r.Stderr), 300))
		}
		run(2*time.Minute, "systemctl", "restart", u)
		h.say("%s is running (as %s)", u, s.App.User)
		unit = u
	}
	var certificate any
	certFile, _ := hostCertPaths(s)
	if s.HTTPS == "letsencrypt" {
		if !fileExists(certFile) {
			if err := nginxInstall(hostRender(s, "acme", php), s.Slug); err != nil {
				return nil, err
			}
			args := []string{"certonly", "--webroot", "-w", acmeRoot, "--cert-name", "behemoth-site-" + s.Slug}
			for _, d := range strings.Fields(hostNames(s)) {
				args = append(args, "-d", d)
			}
			args = append(args, "--email", s.Email, "--agree-tos", "--no-eff-email", "--non-interactive", "--keep-until-expiring")
			h.say("Asking Let's Encrypt for %s…", hostNames(s))
			if r := run(5*time.Minute, "certbot", args...); !r.OK {
				l := strings.Split(strings.TrimSpace(firstNonEmpty(r.Stderr, r.Stdout)), "\n")
				return nil, Fail(400, "", "Let's Encrypt refused: %s — does %s point at this server, and is port 80 open?", strings.Join(l[max(0, len(l)-3):], " "), s.Domain)
			}
		}
	}
	if certFile != "" {
		c := map[string]any{"mode": s.HTTPS, "file": certFile}
		if b, err := os.ReadFile(certFile); err == nil {
			if blk, _ := pem.Decode(b); blk != nil {
				if x, err := x509.ParseCertificate(blk.Bytes); err == nil {
					c["expires"] = x.NotAfter.UTC().Format(time.RFC3339)
				}
			}
		}
		certificate = c
	}
	if err := nginxInstall(hostRender(s, "final", php), s.Slug); err != nil {
		return nil, err
	}
	scheme := "https"
	if s.HTTPS == "none" {
		scheme = "http"
	}
	url := scheme + "://" + s.Domain + "/"
	h.say("nginx serves %s", url)
	logf("%s: hosting %s (%s, %s, %s)", who, s.Slug, s.Type, s.HTTPS, s.Domain)
	return map[string]any{"ok": true, "url": url, "certificate": certificate, "unit": unit, "accessLog": "/var/log/nginx/behemoth-site-" + s.Slug + ".access.log", "log": h.lines}, nil
}

func hostingRemove(a map[string]any, who string) (any, error) {
	if runtime.GOOS != "linux" {
		return nil, Fail(501, "NOT_SUPPORTED", "Not supported on this Mac yet.")
	}
	slug := jsStr(a["slug"])
	if !hostSlugRE.MatchString(slug) {
		return nil, hostFail("Bad site slug.")
	}
	if err := checkCode(jsStr(a["code"]), who); err != nil {
		return nil, err
	}
	file := filepath.Join(nginxAvailable, "behemoth-site-"+slug+".conf")
	link := filepath.Join(nginxEnabled, "behemoth-site-"+slug+".conf")
	prev, perr := os.ReadFile(file)
	_ = os.Remove(link)
	_ = os.Remove(file)
	if bad := nginxTest(); bad != "" {
		if perr == nil {
			_ = os.WriteFile(file, prev, 0o644)
			_ = os.Symlink(file, link)
		}
		return nil, Fail(500, "", "nginx is unhappy without it (put back): %s", bad)
	}
	if err := nginxReload(); err != nil {
		return nil, err
	}
	u := "behemoth-site-" + slug + ".service"
	if fileExists(filepath.Join("/etc/systemd/system", u)) {
		run(2*time.Minute, "systemctl", "disable", "--now", u)
		_ = os.Remove(filepath.Join("/etc/systemd/system", u))
		run(time.Minute, "systemctl", "daemon-reload")
	}
	logf("%s: hosting removed %s", who, slug)
	return map[string]any{"ok": true}, nil
}
