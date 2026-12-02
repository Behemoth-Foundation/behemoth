// =============================================================================
// sources.go — Reading logs to ship to Behemoth's SOC (= agent/lib/sources.js)
// =============================================================================
//   host:*            the host's own logs (hostSources() per platform) if
//                     hostLogs is on — the installer's choice
//   site:<id>:<n>     each approved site's logs — never a file that isn't on
//                     the allow-list
// Files: remembered by inode + position (a restart carries on); a rotated /
// truncated file starts again from 0; the first read sends only the last
// 64 KB (a "backfill": alerts, never auto-blocks). At most 1 MB per file per
// round. Positions are saved only AFTER Behemoth accepted the lines.
// =============================================================================

package main

import (
	"fmt"
	"io"
	"os"
	"strings"
	"time"
)

const (
	maxBytes = 1024 * 1024
	backfill = 64 * 1024
	maxLine  = 64 * 1024
)

type source struct {
	ID, Kind, Path, Format, Since, Filter, SiteID string
	Args                                          []string
}

type cursor struct {
	Ino    uint64 `json:"ino,omitempty"`
	Pos    int64  `json:"pos,omitempty"`
	Cursor string `json:"cursor,omitempty"`
}

type logLine struct {
	T    int64  `json:"t"`
	Text string `json:"text"`
}

type readResult struct {
	Lines    []logLine
	Next     *cursor
	Missing  bool
	Backfill bool
}

func currentSources(cfg agentConfig) []source {
	var out []source
	if cfg.hostLogsOn() {
		out = append(out, hostSources()...)
	}
	for _, e := range allowList() {
		if e.Kind != "site" {
			continue
		}
		for i, l := range e.Logs {
			out = append(out, source{ID: fmt.Sprintf("site:%s:%d", e.ID, i), Kind: "file", Path: l.Path, Format: l.Format, SiteID: e.ID})
		}
	}
	return out
}

func readFile(src source, cur *cursor) readResult {
	st, err := os.Stat(src.Path)
	if err != nil {
		return readResult{Next: cur, Missing: true}
	}
	ino := fileIno(st)
	size := st.Size()
	var pos int64
	bf := false
	if cur != nil {
		pos = cur.Pos
	}
	if cur == nil || cur.Ino != ino || size < pos {
		// First read (or rotated): the last 64 KB the first time, else from 0.
		if cur == nil {
			pos = max(0, size-backfill)
			bf = true
		} else {
			pos = 0
		}
	}
	if size <= pos {
		return readResult{Next: &cursor{Ino: ino, Pos: pos}}
	}
	n := min(size-pos, maxBytes)
	f, err := os.Open(src.Path)
	if err != nil {
		return readResult{Next: cur, Missing: true}
	}
	buf := make([]byte, n)
	_, err = f.ReadAt(buf, pos)
	f.Close()
	if err != nil && err != io.EOF {
		return readResult{Next: cur}
	}
	text := string(buf)
	// Only whole lines; a half-written last line waits for the next round.
	last := strings.LastIndex(text, "\n")
	if last < 0 {
		next := pos
		if n == maxBytes {
			next = pos + n
		}
		return readResult{Next: &cursor{Ino: ino, Pos: next}}
	}
	text = text[:last]
	consumed := int64(len(text) + 1)
	lines := strings.Split(text, "\n")
	if bf && pos > 0 {
		lines = lines[1:] // the first one is probably cut
	}
	now := time.Now().UnixMilli()
	out := make([]logLine, 0, len(lines))
	for _, l := range lines {
		if l != "" {
			out = append(out, logLine{T: now, Text: cut(l, maxLine)})
		}
	}
	return readResult{Lines: out, Next: &cursor{Ino: ino, Pos: pos + consumed}, Backfill: bf}
}

// collect: one round over every source → batches + a commit to save positions.
func collect(cfg agentConfig) ([]map[string]any, func()) {
	cursors := map[string]*cursor{}
	readJSON(Paths.Cursors, &cursors)
	next := map[string]*cursor{}
	for k, v := range cursors {
		next[k] = v
	}
	var batches []map[string]any
	srcs := currentSources(cfg)
	ids := map[string]bool{}
	for _, s := range srcs {
		ids[s.ID] = true
		var r readResult
		if s.Kind == "file" {
			r = readFile(s, cursors[s.ID])
		} else {
			r = readJournal(s, cursors[s.ID])
		}
		if r.Next != nil {
			next[s.ID] = r.Next
		}
		if len(r.Lines) > 0 {
			var sid any
			if s.SiteID != "" {
				sid = s.SiteID
			}
			batches = append(batches, map[string]any{"source": s.ID, "format": s.Format, "siteId": sid, "backfill": r.Backfill, "lines": r.Lines})
		}
	}
	// Forget positions of sources that are gone (site removed from the list).
	for k := range next {
		if !ids[k] {
			delete(next, k)
		}
	}
	return batches, func() { _ = writeJSONAtomic(Paths.Cursors, next) }
}

func fileExists(p string) bool { st, err := os.Stat(p); return err == nil && !st.IsDir() }
func dirExists(p string) bool  { st, err := os.Stat(p); return err == nil && st.IsDir() }
