//go:build darwin || linux

package runprofile

import (
	"errors"
	"firn/internal/filesystem"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

// A named pipe at a store file name never ends: a plain read would wait for a
// writer forever and stall the folder's load (#691). The store must refuse it
// at once.
func TestStoreFifoRefusedWithoutBlocking(t *testing.T) {
	for _, name := range []string{profilesFileName, recencyFileName} {
		t.Run(filepath.Base(name), func(t *testing.T) {
			root := latchRepo(t)
			if err := syscall.Mkfifo(filepath.Join(root, name), 0o644); err != nil {
				t.Skipf("cannot make a named pipe here: %v", err)
			}
			s := NewStore(filesystem.NewOS(), root)
			done := make(chan error, 1)
			go func() {
				_, err := s.Load()
				done <- err
			}()
			select {
			case err := <-done:
				if name == profilesFileName && !errors.Is(err, filesystem.ErrPathTypeMismatch) {
					t.Fatalf("Load = %v, want ErrPathTypeMismatch", err)
				}
				if name == recencyFileName && (err != nil || len(s.Warnings) != 1) {
					t.Fatalf("Load = %v, warnings %q; want one sidecar warning", err, s.Warnings)
				}
			case <-time.After(5 * time.Second):
				t.Fatal("Load blocked on a named pipe")
			}
		})
	}
}
