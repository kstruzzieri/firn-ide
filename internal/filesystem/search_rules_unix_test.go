//go:build darwin || linux

package filesystem

import (
	"context"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

// A pipe blocks whoever opens it, and a device can be read without end. Every
// ignore file ripgrep used to open is tried, the parents' and git's included.
func TestSearchRulesLeaveOutPipesAndDevices(t *testing.T) {
	plant := map[string]func(path string) error{
		"pipe": func(path string) error { return syscall.Mkfifo(path, 0o600) },
		"link": func(path string) error { return syscall.Symlink("/dev/zero", path) },
	}
	for kind, make := range plant {
		for _, rel := range []string{
			"repo/front/.gitignore", "repo/front/.ignore", "repo/front/.rgignore", "repo/front/sub/.gitignore",
			"repo/.gitignore", "repo/.rgignore", ".ignore", "exclude",
		} {
			t.Run(kind+" "+rel, func(t *testing.T) {
				above := t.TempDir()
				writeTree(t, above, map[string]string{"repo/front/sub/a.txt": "", "repo/front/z/.gitignore": "kept\n"})
				if err := make(filepath.Join(above, filepath.FromSlash(rel))); err != nil {
					t.Fatal(err)
				}
				done := startSearchRules(t, filepath.Join(above, "repo", "front"), IgnoreSources{
					Top: filepath.Join(above, "repo"), Files: []string{filepath.Join(above, "exclude")},
				})
				select {
				case rules := <-done:
					wantLines(t, rules, "/z/**/kept")
				case <-time.After(10 * time.Second):
					t.Fatal("still reading")
				}
			})
		}
	}
}

func startSearchRules(t *testing.T, root string, sources IgnoreSources) <-chan SearchRules {
	t.Helper()
	done := make(chan SearchRules, 1)
	go func() {
		rules, _ := ReadSearchRules(context.Background(), NewOS(), root, false, sources)
		done <- rules
	}()
	return done
}
