//go:build darwin || linux

package filesystem

import (
	"errors"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

// A named pipe with no writer blocks a plain open for good.
func TestReadFileWithinRefusesPipesWithoutBlocking(t *testing.T) {
	root := t.TempDir()
	if err := syscall.Mkfifo(filepath.Join(root, "pipe"), 0o600); err != nil {
		t.Fatal(err)
	}
	linkWithin(t, "pipe", filepath.Join(root, "link"))
	for _, name := range []string{"pipe", "link"} {
		done := make(chan error, 1)
		go func() {
			_, err := ReadFileWithin(NewOS(), root, filepath.Join(root, name), withinLimit)
			done <- err
		}()
		select {
		case err := <-done:
			if !errors.Is(err, ErrPathTypeMismatch) {
				t.Errorf("%s: %v, want ErrPathTypeMismatch", name, err)
			}
		case <-time.After(10 * time.Second):
			t.Fatalf("%s: read is still blocked", name)
		}
	}
}
