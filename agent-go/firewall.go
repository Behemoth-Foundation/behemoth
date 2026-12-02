// =============================================================================
// firewall.go — Blocking an IP on THIS server (for the SOC) (= agent/lib/firewall.js)
// =============================================================================
// No code is needed (SOC automations must be able to block at 3 a.m.), so
// the safety rules live HERE, where Behemoth can't change them:
//   never  private / loopback / link-local / CGNAT / multicast addresses,
//          this server's own addresses, Behemoth's address, anyone with an
//          open SSH connection right now, or anything in
//          /etc/behemoth-agent/trusted (one IP or CIDR per line).
//   max    1000 blocks, 30 days each.
// Backends (fw_linux.go / fw_darwin.go): nftables (sets with timeouts) or
// UFW on Linux; pf (a table in an anchor under com.apple/) on macOS. Blocks
// + when they end are kept in /var/lib/behemoth-agent/blocks.json; a sweep
// every minute ends expired ones where the backend has no timeouts.
// =============================================================================

package main

import (
	"math"
	"net"
	"os"
	"strings"
	"sync"
	"time"
)

const maxBlocks = 1000

type blockRec struct {
	Until  int64  `json:"until"`
	Reason string `json:"reason"`
	By     string `json:"by"`
	At     int64  `json:"at"`
}

var fwMu sync.Mutex

var privateNets = func() []*net.IPNet {
	var out []*net.IPNet
	for _, c := range []string{"0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12", "192.168.0.0/16", "224.0.0.0/4", "240.0.0.0/4", "::/128", "::1/128", "fc00::/7", "fe80::/10", "ff00::/8"} {
		_, n, _ := net.ParseCIDR(c)
		out = append(out, n)
	}
	return out
}()

func isPrivateIP(ip net.IP) bool {
	if v4 := ip.To4(); v4 != nil {
		ip = v4
	}
	for _, n := range privateNets {
		if n.Contains(ip) {
			return true
		}
	}
	return false
}

func trustedList() []string {
	b, err := os.ReadFile(Paths.Trusted)
	if err != nil {
		return nil
	}
	var out []string
	for _, l := range strings.Split(string(b), "\n") {
		if i := strings.Index(l, "#"); i >= 0 {
			l = l[:i]
		}
		if l = strings.TrimSpace(l); l != "" {
			out = append(out, l)
		}
	}
	return out
}

func matchesEntry(ip net.IP, entry string) bool {
	if strings.Contains(entry, "/") {
		if _, n, err := net.ParseCIDR(entry); err == nil {
			return n.Contains(ip)
		}
		return false
	}
	e := net.ParseIP(entry)
	return e != nil && e.Equal(ip)
}

func refuseReason(ipS, behemothHost string) string {
	ip := net.ParseIP(ipS)
	if ip == nil {
		return "not an IP address"
	}
	if isPrivateIP(ip) {
		return "a private / local address"
	}
	if addrs, err := net.InterfaceAddrs(); err == nil {
		for _, a := range addrs {
			if n, ok := a.(*net.IPNet); ok && n.IP.Equal(ip) {
				return "this server's own address"
			}
		}
	}
	for _, t := range trustedList() {
		if matchesEntry(ip, t) {
			return "on this server's trusted list (/etc/behemoth-agent/trusted)"
		}
	}
	for _, p := range sshPeers() { // platform: who is connected over SSH right now
		if pi := net.ParseIP(p); pi != nil && pi.Equal(ip) {
			return "connected over SSH right now"
		}
	}
	if behemothHost != "" {
		var addrs []string
		if net.ParseIP(behemothHost) != nil {
			addrs = []string{behemothHost}
		} else {
			addrs, _ = net.LookupHost(behemothHost)
		}
		for _, a := range addrs {
			if pa := net.ParseIP(a); pa != nil && pa.Equal(ip) {
				return "Behemoth's own address"
			}
		}
	}
	return ""
}

func loadBlocks() map[string]blockRec {
	b := map[string]blockRec{}
	readJSON(Paths.Blocks, &b)
	return b
}

func firewallBlock(ipS string, minutes float64, reason, behemothHost, who string) (any, error) {
	ipS = strings.TrimSpace(ipS)
	if why := refuseReason(ipS, behemothHost); why != "" {
		return nil, Fail(400, "REFUSED", "Not blocking %s: %s.", ipS, why)
	}
	ip := net.ParseIP(ipS).String() // one spelling per address
	if minutes == 0 || math.IsNaN(minutes) {
		minutes = 1440
	}
	mins := int(math.Min(math.Max(math.Floor(minutes+0.5), 1), 30*1440))
	fwMu.Lock()
	defer fwMu.Unlock()
	b := loadBlocks()
	if _, ok := b[ip]; !ok && len(b) >= maxBlocks {
		return nil, Fail(409, "", "This server already has %d blocks.", maxBlocks)
	}
	kind := firewallDetect()
	if kind == "none" {
		return nil, Fail(501, "NO_FIREWALL", "No firewall here (%s).", noFirewallHint())
	}
	_, existed := b[ip]
	if err := fwAdd(kind, ip, mins, existed); err != nil {
		return nil, err
	}
	now := time.Now().UnixMilli()
	b[ip] = blockRec{Until: now + int64(mins)*60_000, Reason: cut(reason, 200), By: who, At: now}
	if err := writeJSONAtomic(Paths.Blocks, b); err != nil {
		return nil, err
	}
	extra := ""
	if reason != "" {
		extra = " — " + reason
	}
	logf("%s: blocked %s for %d min (%s)%s", who, ip, mins, kind, extra)
	return map[string]any{"ip": ip, "until": time.UnixMilli(b[ip].Until).UTC(), "backend": kind}, nil
}

func firewallUnblock(ipS, who string) (any, error) {
	p := net.ParseIP(strings.TrimSpace(ipS))
	if p == nil {
		return nil, Fail(400, "", "Not an IP address.")
	}
	ip := p.String()
	fwMu.Lock()
	defer fwMu.Unlock()
	kind := firewallDetect()
	if kind != "none" {
		fwDel(kind, ip)
	}
	b := loadBlocks()
	delete(b, ip)
	if err := writeJSONAtomic(Paths.Blocks, b); err != nil {
		return nil, err
	}
	logf("%s: unblocked %s", who, ip)
	return map[string]any{"ip": ip, "backend": kind}, nil
}

// firewallSweep: every minute, end expired blocks.
func firewallSweep() {
	fwMu.Lock()
	defer fwMu.Unlock()
	b := loadBlocks()
	now := time.Now().UnixMilli()
	changed := false
	kind := firewallDetect()
	for ip, r := range b {
		if r.Until <= now {
			if kind != "none" {
				fwDel(kind, ip)
			}
			delete(b, ip)
			changed = true
		}
	}
	if changed {
		_ = writeJSONAtomic(Paths.Blocks, b)
	}
}

func firewallList() map[string]any {
	out := []map[string]any{}
	for ip, r := range loadBlocks() {
		out = append(out, map[string]any{"ip": ip, "until": time.UnixMilli(r.Until).UTC(), "reason": r.Reason, "by": r.By, "at": time.UnixMilli(r.At).UTC()})
	}
	return map[string]any{"backend": firewallDetect(), "blocks": out}
}
