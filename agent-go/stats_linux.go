// =============================================================================
// stats_linux.go — A small picture of this host (= agent/lib/stats.js)
// =============================================================================
// { hostname, os, kernel, uptimeSec, load:[1,5,15], cpus, cpuPct,
//   mem:{total, used}, disk:{total, used} }  — from /proc, no programs run.
// CPU % is measured between two calls (the first reports null).
// =============================================================================

//go:build linux

package main

import (
	"bufio"
	"math"
	"os"
	"runtime"
	"strconv"
	"strings"
	"syscall"
)

var lastCPU struct{ idle, total uint64 }

func cpuPct() any {
	b, err := os.ReadFile("/proc/stat")
	if err != nil {
		return nil
	}
	f := strings.Fields(strings.SplitN(string(b), "\n", 2)[0])
	if len(f) < 5 {
		return nil
	}
	var total, idle uint64
	for i, x := range f[1:] {
		v, _ := strconv.ParseUint(x, 10, 64)
		total += v
		if i == 3 || i == 4 { // idle + iowait
			idle += v
		}
	}
	prev := lastCPU
	lastCPU.idle, lastCPU.total = idle, total
	if prev.total == 0 || total == prev.total {
		return nil
	}
	return math.Round((1-float64(idle-prev.idle)/float64(total-prev.total))*1000) / 10
}

func osName() string {
	if f, err := os.Open("/etc/os-release"); err == nil {
		defer f.Close()
		sc := bufio.NewScanner(f)
		for sc.Scan() {
			if v, ok := strings.CutPrefix(sc.Text(), "PRETTY_NAME="); ok {
				return strings.Trim(v, `"`)
			}
		}
	}
	return "Linux"
}

func kernel() string {
	b, _ := os.ReadFile("/proc/sys/kernel/osrelease")
	return strings.TrimSpace(string(b))
}

func memInfo() map[string]any {
	b, err := os.ReadFile("/proc/meminfo")
	if err != nil {
		return nil
	}
	vals := map[string]uint64{}
	for _, l := range strings.Split(string(b), "\n") {
		f := strings.Fields(l)
		if len(f) >= 2 {
			v, _ := strconv.ParseUint(f[1], 10, 64)
			vals[strings.TrimSuffix(f[0], ":")] = v * 1024
		}
	}
	// = Node's os.freemem() (MemAvailable)
	return map[string]any{"total": vals["MemTotal"], "used": vals["MemTotal"] - vals["MemAvailable"]}
}

func snapshot() map[string]any {
	host, _ := os.Hostname()
	var load []float64
	if b, err := os.ReadFile("/proc/loadavg"); err == nil {
		for _, x := range strings.Fields(string(b))[:3] {
			v, _ := strconv.ParseFloat(x, 64)
			load = append(load, math.Round(v*100)/100)
		}
	}
	up := 0.0
	if b, err := os.ReadFile("/proc/uptime"); err == nil {
		up, _ = strconv.ParseFloat(strings.Fields(string(b))[0], 64)
	}
	var disk any
	var s syscall.Statfs_t
	if syscall.Statfs("/", &s) == nil {
		bs := uint64(s.Bsize)
		disk = map[string]any{"total": s.Blocks * bs, "used": (s.Blocks - s.Bfree) * bs}
	}
	return map[string]any{"hostname": host, "os": osName(), "kernel": kernel(), "uptimeSec": math.Round(up), "load": load, "cpus": runtime.NumCPU(), "cpuPct": cpuPct(), "mem": memInfo(), "disk": disk}
}
