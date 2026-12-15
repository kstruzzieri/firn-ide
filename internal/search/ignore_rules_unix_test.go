//go:build darwin || linux

package search

import (
	"context"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"

	"firn/internal/filesystem"
)

// Opening a pipe waits for a writer that never comes, so one anywhere ripgrep
// looks for ignore rules used to hang the search (#741). A link to /dev/zero in
// the same place filled memory; a pipe proves the same thing at no risk.
func TestManager_RipgrepOpensNoIgnoreFile(t *testing.T) {
	requireRipgrep(t)
	for _, rel := range []string{
		"repo/front/.gitignore", "repo/front/.ignore", "repo/front/.rgignore", "repo/front/sub/.gitignore", "repo/front/sub/.rgignore",
		"repo/.gitignore", "repo/.ignore", ".rgignore", "repo/.git/info/exclude", "repo/front/.git/info/exclude",
	} {
		t.Run(rel, func(t *testing.T) {
			above := withWorkspace(t, map[string]string{"repo/front/sub/a.txt": "needle\n"})
			pipe := filepath.Join(above, filepath.FromSlash(rel))
			if err := os.MkdirAll(filepath.Dir(pipe), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := syscall.Mkfifo(pipe, 0o600); err != nil {
				t.Fatal(err)
			}
			mgr := NewManager()
			mgr.cfg.Timeout = 5 * time.Second
			mgr.SetIgnoreSources(ignoreSourcesAre(filesystem.IgnoreSources{
				Top: filepath.Join(above, "repo"), Files: []string{filepath.Join(above, "repo", ".git", "info", "exclude")},
			}))
			resp := mgr.Search(context.Background(), SearchRequest{RequestID: "pipe", Root: filepath.Join(above, "repo", "front"), Query: "needle"})
			if resp.Status != StatusSuccess || resp.TotalLines != 1 {
				t.Errorf("status %s (%s), %d lines, want the one match", resp.Status, resp.Message, resp.TotalLines)
			}
		})
	}
}
