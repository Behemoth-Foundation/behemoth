// =============================================================================
// ai.go — Behemoth's AI app talks to an engine on THIS server (Phase 20)
// =============================================================================
// AI engines (Ollama, llama.cpp, vLLM) run as containers Vessels made, each
// publishing its port on 127.0.0.1 only (never the internet). Behemoth on
// another machine reaches one through this agent:
//
//   ai.http { port, method, path, body?, timeoutSec? } → { status, body }
//
// Allowed only:
//   - with Vessels allowed here (the "docker" entry — docker.go);
//   - to 127.0.0.1:<port> where <port> is published on 127.0.0.1 by a RUNNING
//     container labelled org.behemoth.ai-engine (asked of Docker each time);
//   - GET / POST / DELETE, a path starting with "/" (no scheme, no host), a body
//     ≤ 1 MB, an answer ≤ 8 MB, ≤ 10 minutes (a model download).
// So it can't be used to reach anything else on this server or its network.
// =============================================================================

package main

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"regexp"
	"strconv"
	"time"
)

var aiPathRE = regexp.MustCompile(`^/[A-Za-z0-9/_.:\-?=&%]{0,500}$`)

// aiHost: 127.0.0.1 — tests (an agent in a container next to the engine) may override it.
func aiHost() string {
	if h := os.Getenv("BEHEMOTH_AGENT_AI_HOST"); h != "" {
		return h
	}
	return "127.0.0.1"
}

// aiEnginePort: is this port published on 127.0.0.1 by a running AI-engine container?
func aiEnginePort(port int) bool {
	all, err := dk("GET", "/containers/json", nil, 0, "Listing containers")
	if err != nil {
		return false
	}
	for _, c := range asList(all) {
		cm := asMap(c)
		if cm["State"] != "running" || !jsTruthy(asMap(cm["Labels"])["org.behemoth.ai-engine"]) {
			continue
		}
		for _, p := range asList(cm["Ports"]) {
			pm := asMap(p)
			if num(pm["PublicPort"]) == float64(port) && (pm["IP"] == "127.0.0.1" || pm["IP"] == "::1") {
				return true
			}
		}
	}
	return false
}

func aiHTTP(a map[string]any) (any, error) {
	if err := requireDocker(); err != nil {
		return nil, err
	}
	pf, _ := toNumber(a["port"])
	port := int(pf)
	if float64(port) != pf || port < 1 || port > 65535 {
		return nil, Fail(400, "", "Bad port.")
	}
	method := jsStr(a["method"])
	if method != "GET" && method != "POST" && method != "DELETE" { // DELETE: Ollama's "remove a model"
		return nil, Fail(400, "", "GET, POST or DELETE.")
	}
	path := jsStr(a["path"])
	if !aiPathRE.MatchString(path) {
		return nil, Fail(400, "", "Bad path.")
	}
	if !aiEnginePort(port) {
		return nil, Fail(403, "NOT_ENGINE", "Port %d isn't an AI engine Vessels runs on this server (127.0.0.1 only).", port)
	}
	var rd io.Reader
	if a["body"] != nil {
		b, _ := json.Marshal(a["body"])
		if len(b) > 1<<20 {
			return nil, Fail(413, "", "The request is too big.")
		}
		rd = bytes.NewReader(b)
	}
	t, _ := toNumber(a["timeoutSec"])
	timeout := time.Duration(max(5, min(600, int(t)))) * time.Second
	if t == 0 {
		timeout = 120 * time.Second
	}
	req, _ := http.NewRequest(method, "http://"+aiHost()+":"+strconv.Itoa(port)+path, rd)
	if rd != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	cl := &http.Client{Timeout: timeout, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	res, err := cl.Do(req)
	if err != nil {
		return nil, Fail(502, "ENGINE_DOWN", "The engine on port %d isn't answering: %v", port, err)
	}
	defer res.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(res.Body, 8<<20))
	var parsed any
	if json.Unmarshal(body, &parsed) != nil {
		parsed = string(body)
	}
	return map[string]any{"status": res.StatusCode, "body": parsed}, nil
}
