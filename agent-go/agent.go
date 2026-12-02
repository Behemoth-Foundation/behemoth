// =============================================================================
// agent.go — `behemoth-agent run`: the service (= agent/agent.js)
// =============================================================================
// No open port: three loops, all calling OUT to Behemoth (signed requests):
//   poll   POST /api/agent/poll — "here I am" (version, allow-list, stats,
//          last self-update); held up to 25 s, answered with commands. Each
//          command runs in its own goroutine; its result → /api/agent/result.
//   ship   every 10 s: new log lines → POST /api/agent/ingest (in parts)
//   sweep  every minute: end expired firewall blocks
// Can't reach Behemoth → keeps trying (5 s, growing to 60 s). Removed in
// Behemoth (401 REVOKED) → stops polling and says so.
// =============================================================================

package main

import (
	"errors"
	"os"
	"os/signal"
	"sync/atomic"
	"syscall"
	"time"
)

func runAgent() int {
	var cfg agentConfig
	if !readJSON(Paths.Config, &cfg) || cfg.URL == "" || cfg.AgentID == "" {
		logf("Not enrolled yet — run: sudo behemoth-agent enroll --url … --token …")
		return 78 // EX_CONFIG: the service manager won't hammer-restart
	}
	_ = os.MkdirAll(Paths.State, 0o700)
	key, err := loadKey()
	if err != nil {
		logf("%v", err)
		return 78
	}
	api, err := newClient(cfg, key, 40*time.Second)
	if err != nil {
		logf("%v", err)
		return 78
	}
	short, _ := newClient(cfg, key, 20*time.Second)
	big, _ := newClient(cfg, key, 180*time.Second) // downloads (self-update)

	var stopping, revoked atomic.Bool
	exit := make(chan int, 1)

	report := func(chunk map[string]any) {
		for i := 0; i < 5; i++ {
			err := short.JSON("POST", "/api/agent/run", chunk, nil)
			if err == nil {
				return
			}
			if st, _, _ := errInfo(err); st < 500 {
				return
			}
			time.Sleep(3 * time.Second)
		}
	}

	runCommand := func(cmd command) {
		data, err := dispatch(cmd, actx{cfg: cfg, api: big, report: report})
		body := map[string]any{"id": cmd.ID, "ok": err == nil}
		if err != nil {
			st, msg, code := errInfo(err)
			var c any
			if code != "" {
				c = code
			}
			e := map[string]any{"message": cut(msg, 500), "status": st, "code": c}
			var ae *AgentErr
			if errors.As(err, &ae) && len(ae.Risky) > 0 {
				e["risky"] = ae.Risky
			}
			body["error"] = e
		} else {
			body["data"] = data
		}
		if err := short.JSON("POST", "/api/agent/result", body, nil); err != nil {
			logf("couldn't send the result of %s: %v", cmd.Type, err)
		}
		// A self-update swapped the binary: exit so the service manager
		// starts the new one (the rollback watchdog is armed).
		if m, ok := data.(map[string]any); ok && err == nil && m["restart"] == true {
			stopping.Store(true)
			go func() { time.Sleep(300 * time.Millisecond); exit <- 0 }()
		}
	}

	go func() { // poll
		wait := 5 * time.Second
		announced := false
		for !stopping.Load() && !revoked.Load() {
			var res struct {
				Commands []command `json:"commands"`
				Name     string    `json:"name"`
			}
			body := map[string]any{"version": version, "flavor": "go", "platform": target(), "allow": allowSummary(), "firewall": firewallDetect(), "stats": snapshot(), "update": lastUpdateResult()}
			err := api.JSON("POST", "/api/agent/poll", body, &res)
			if err != nil {
				if st, _, code := errInfo(err); st == 401 && code == "REVOKED" {
					revoked.Store(true)
					logf("This agent was REMOVED in Behemoth — it stops here. Re-enrol it (sudo behemoth-agent enroll …) or uninstall it.")
					break
				}
				logf("poll failed: %v — trying again in %d s", err, int(wait.Seconds()))
				announced = false
				time.Sleep(wait)
				wait = min(wait*2, 60*time.Second)
				continue
			}
			if !announced {
				// Reaching Behemoth is what proves a fresh update works.
				confirmUpdate()
				logf("connected to %s as \"%s\"", cfg.URL, firstNonEmpty(res.Name, cfg.AgentID))
				announced = true
			}
			wait = 5 * time.Second
			for _, c := range res.Commands {
				go runCommand(c) // a deploy mustn't hold the queue
			}
		}
	}()

	go func() { // ship
		for !stopping.Load() && !revoked.Load() {
			batches, commit := collect(cfg)
			ok := true
			var part []map[string]any
			size := 0
			send := func() {
				if len(part) == 0 || !ok {
					return
				}
				if err := short.JSON("POST", "/api/agent/ingest", map[string]any{"batches": part}, nil); err != nil {
					ok = false
					if _, _, code := errInfo(err); code == "REVOKED" {
						revoked.Store(true)
					} else {
						logf("log shipping failed: %v", err)
					}
				}
				part, size = nil, 0
			}
			for _, b := range batches {
				n := 200
				for _, l := range b["lines"].([]logLine) {
					n += len(l.Text) + 24
				}
				if size+n > 700_000 {
					send()
				}
				part = append(part, b)
				size += n
			}
			send()
			if ok {
				commit()
			}
			time.Sleep(10 * time.Second)
		}
	}()

	go func() { // sweep
		for !stopping.Load() {
			firewallSweep()
			time.Sleep(time.Minute)
		}
	}()

	sig := make(chan os.Signal, 1)
	signal.Notify(sig, syscall.SIGTERM, syscall.SIGINT)
	go func() {
		<-sig
		stopping.Store(true)
		logf("stopping")
		time.Sleep(500 * time.Millisecond)
		exit <- 0
	}()

	logf("Behemoth agent %s (Go, %s) starting (%s)", version, target(), cfg.URL)
	return <-exit
}
