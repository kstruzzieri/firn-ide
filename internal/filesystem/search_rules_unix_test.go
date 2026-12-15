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
	for kind, plantAt := range plant {
		for _, rel := range []string{
			"repo/front/.gitignore", "repo/front/.ignore", "repo/front/.rgignore", "repo/front/sub/.gitignore",
			"repo/.gitignore", "repo/.rgignore", ".ignore", "exclude",
		} {
			t.Run(kind+" "+rel, func(t *testing.T) {
				above := t.TempDir()
				writeTree(t, above, map[string]string{"repo/.git/HEAD": "", "repo/front/sub/a.txt": "", "repo/front/z/.gitignore": "kept\n"})
				if err := plantAt(filepath.Join(above, filepath.FromSlash(rel))); err != nil {
					t.Fatal(err)
				}
				done := make(chan SearchRules, 1)
				go func() {
					rules, _ := ReadSearchRules(context.Background(), NewOS(), filepath.Join(above, "repo", "front"), false, []string{filepath.Join(above, "exclude")})
					done <- rules
				}()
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
