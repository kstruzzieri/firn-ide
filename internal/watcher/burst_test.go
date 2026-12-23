package watcher

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/fsnotify/fsnotify"
)

// On Windows fsnotify reports events and answers Add on one goroutine, and
// Firn adds new folders while it handles an event. The reporting side must
// never block, or that Add is never answered.
func TestPumpEventsNeverBlocksTheReportingSide(t *testing.T) {
	fw := &fsnotify.Watcher{Events: make(chan fsnotify.Event), Errors: make(chan error)}
	done := make(chan struct{})
	out := pumpEvents(fw, done)

	const burst = 500
	report := func(from int) {
		t.Helper()
		for i := range burst {
			select {
			case fw.Events <- fsnotify.Event{Name: fmt.Sprint(from + i)}:
			case <-time.After(5 * time.Second):
				t.Fatalf("event %d blocked", from+i)
			}
			select {
			case fw.Errors <- errors.New("overflow"):
			case <-time.After(5 * time.Second):
				t.Fatalf("error %d blocked", from+i)
			}
		}
	}
	report(0) // nobody reads out yet
	for i := range burst {
		if event := <-out; event.Name != fmt.Sprint(i) {
			t.Fatalf("event %d arrived as %q", i, event.Name)
		}
	}

	close(done)
	report(burst) // the watcher is closed a moment later, and may still report
	close(fw.Events)
	select {
	case _, ok := <-out:
		if ok {
			t.Error("an event arrived after done")
		}
	case <-time.After(5 * time.Second):
		t.Error("the pump did not end with the watcher")
	}
}

func TestWatchingAnotherFolderDuringABurst(t *testing.T) {
	first, second := t.TempDir(), t.TempDir()
	w, err := NewFSNotifyWatcher(WatcherConfig{DebounceMs: 10})
	if err != nil {
		t.Fatal(err)
	}
	if err := w.Watch(context.Background(), first, func(FileEvent) {}); err != nil {
		t.Fatal(err)
	}
	for d := range 60 {
		dir := filepath.Join(first, fmt.Sprintf("d%d", d), "nested", "deep")
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		for f := range 20 {
			if err := os.WriteFile(filepath.Join(dir, fmt.Sprintf("f%d", f)), []byte("x"), 0o644); err != nil {
				t.Fatal(err)
			}
		}
	}

	switched := make(chan error, 1)
	seen := make(chan struct{}, 1)
	go func() {
		switched <- w.Watch(context.Background(), second, func(FileEvent) {
			select {
			case seen <- struct{}{}:
			default:
			}
		})
	}()
	select {
	case err := <-switched:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(20 * time.Second):
		t.Fatal("Watch did not return: the first folder's event loop is stuck")
	}
	defer func() { _ = w.Stop() }()
	if err := os.WriteFile(filepath.Join(second, "new.txt"), []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	select {
	case <-seen:
	case <-time.After(10 * time.Second):
		t.Fatal("the second folder is not watched")
	}
}
