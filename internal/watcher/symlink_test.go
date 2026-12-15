package watcher

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

// Use the real watcher: calling HandleFileChange directly misses a macOS
// failure where the OS watch stays attached to a link's former target (#735).
func TestWatchReplacedSymlink(t *testing.T) {
	dir := t.TempDir()
	root := filepath.Join(dir, "project")
	if err := os.MkdirAll(filepath.Join(root, "linked"), 0o755); err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(dir, "outside.json")
	manifest := filepath.Join(root, "linked", "package.json")
	write := func(path, body string) {
		t.Helper()
		if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	write(target, "{}")
	if err := os.Symlink(target, manifest); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}
	w, err := NewFSNotifyWatcher(WatcherConfig{DebounceMs: 30})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = w.Stop() }()
	events := make(chan FileEvent, 16)
	if err := w.Watch(t.Context(), root, func(e FileEvent) { events <- e }); err != nil {
		t.Fatal(err)
	}
	expectChange := func(action string) {
		t.Helper()
		timeout := time.After(3 * time.Second)
		for {
			select {
			case e := <-events:
				if e.Path == manifest && (e.Type == EventCreated || e.Type == EventModified) {
					return
				}
			case <-timeout:
				t.Fatalf("no event for %s at %q", action, manifest)
			}
		}
	}
	if err := os.Remove(manifest); err != nil {
		t.Fatal(err)
	}
	write(manifest, `{"scripts":{"now-inside":"echo hi"}}`)
	expectChange("replacing a link")
	write(manifest, "{}")
	expectChange("editing the replacement")
	write(target, `{"name":"outside"}`)
	select {
	case e := <-events:
		t.Fatalf("editing the former target caused a stale event: %+v", e)
	case <-time.After(150 * time.Millisecond):
	}
}
