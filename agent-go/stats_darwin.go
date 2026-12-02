// =============================================================================
// stats_darwin.go — A small picture of this Mac (same shape as Linux)
// =============================================================================
// sysctl / vm_stat / sw_vers (a few quick programs each poll). CPU % isn't
// measured on macOS (null) — load averages tell the story.
// =============================================================================

//go:build darwin

package main

import (
	"math"
	"os"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"time"
)

func sysctl(name string) string { return strings.TrimSpace(run(0, "sysctl", "-n", name).Stdout) }

func osName() string {
	n := strings.TrimSpace(run(0, "sw_vers", "-productName").Stdout)
	v := strings.TrimSpace(run(0, "sw_vers", "-productVersion").Stdout)
	if n == "" {
		return "macOS"
	}
	return n + " " + v
}

var vmLine = regexp.MustCompile(`^Pages (free|inactive|speculative|purgeable)[^:]*:\s+(\d+)`)

func memInfo() map[string]any {
	total, _ := strconv.ParseUint(sysctl("hw.memsize"), 10, 64)
	vm := run(0, "vm_stat").Stdout
	page := uint64(4096)
	if m := regexp.MustCompile(`page size of (\d+) bytes`).FindStringSubmatch(vm); m != nil {
		page, _ = strconv.ParseUint(m[1], 10, 64)
	}
	var free uint64
	for _, l := range strings.Split(vm, "\n") {
		if m := vmLine.FindStringSubmatch(l); m != nil && m[1] != "purgeable" {
			v, _ := strconv.ParseUint(m[2], 10, 64)
			free += v * page
		}
	}
	if free > total {
		free = total
	}
	return map[string]any{"total": total, "used": total - free}
}

func snapshot() map[string]any {
	host, _ := os.Hostname()
	var load []float64
	for _, x := range strings.Fields(strings.Trim(sysctl("vm.loadavg"), "{} ")) {
		v, _ := strconv.ParseFloat(x, 64)
		load = append(load, math.Round(v*100)/100)
	}
	up := 0.0
	if m := regexp.MustCompile(`sec = (\d+)`).FindStringSubmatch(sysctl("kern.boottime")); m != nil {
		b, _ := strconv.ParseInt(m[1], 10, 64)
		up = time.Since(time.Unix(b, 0)).Seconds()
	}
	var disk any
	var s syscall.Statfs_t
	if syscall.Statfs("/", &s) == nil {
		bs := uint64(s.Bsize)
		disk = map[string]any{"total": s.Blocks * bs, "used": (s.Blocks - s.Bfree) * bs}
	}
	return map[string]any{"hostname": host, "os": osName(), "kernel": sysctl("kern.osrelease"), "uptimeSec": math.Round(up), "load": load, "cpus": runtime.NumCPU(), "cpuPct": nil, "mem": memInfo(), "disk": disk}
}
