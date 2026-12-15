package watcher

import (
	"os"
	"path/filepath"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// Neither a dangling link nor a FIFO has an ordinary target for fsnotify to
// watch. Deletion and replacement can be separate, debounced changes.
func TestWatchSpecialEntriesInMovedDirectory(t *testing.T) {
	base := t.TempDir()
	root := filepath.Join(base, "project")
	incoming := filepath.Join(base, "incoming")
	for _, dir := range []string{root, incoming} {
		if err := os.Mkdir(dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink("missing", filepath.Join(incoming, "package.json")); err != nil {
		t.Fatal(err)
	}
	if err := unix.Mkfifo(filepath.Join(incoming, "Makefile"), 0o600); err != nil {
		t.Fatal(err)
	}
	w, err := NewFSNotifyWatcher(WatcherConfig{DebounceMs: 20})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = w.Stop() }()
	changed := make(chan FileEvent, 16)
	if err := w.Watch(t.Context(), root, func(e FileEvent) { changed <- e }); err != nil {
		t.Fatal(err)
	}
	waitFor := func(path string, kind EventType) {
		t.Helper()
		timeout := time.After(3 * time.Second)
		for {
			select {
			case e := <-changed:
				if e.Path == path && e.Type == kind {
					return
				}
			case <-timeout:
				t.Fatalf("no %s event for %s", kind, path)
			}
		}
	}
	moved := filepath.Join(root, "moved")
	if err := os.Rename(incoming, moved); err != nil {
		t.Fatal(err)
	}
	waitFor(moved, EventCreated)
	for _, name := range []string{"package.json", "Makefile"} {
		path := filepath.Join(moved, name)
		if err := os.Remove(path); err != nil {
			t.Fatal(err)
		}
		waitFor(path, EventDeleted)
		if err := os.WriteFile(path, nil, 0o600); err != nil {
			t.Fatal(err)
		}
		waitFor(path, EventCreated)
	}
}
