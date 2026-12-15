//go:build darwin || linux

package runprofile

import (
	"firn/internal/filesystem"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

// A named pipe with no writer blocked the whole load before #735, and with it
// profileMu in the app.
func TestDetectionDoesNotBlockOnPipes(t *testing.T) {
	for _, name := range []string{"package.json", "Makefile"} {
		t.Run(name, func(t *testing.T) {
			root := t.TempDir()
			if err := syscall.Mkfifo(filepath.Join(root, name), 0o600); err != nil {
				t.Fatal(err)
			}
			m := NewProjectManager(filesystem.NewOS(), root)
			done := make(chan error, 1)
			go func() { done <- m.Load() }()
			select {
			case err := <-done:
				if err != nil {
					t.Fatal(err)
				}
				w := m.Snapshot().LoadWarnings
				if want := name + " was not read because it is not a regular file"; len(w) != 1 || !strings.Contains(w[0], want) {
					t.Errorf("notice = %q, want one containing %q", w, want)
				}
			case <-time.After(10 * time.Second):
				t.Fatal("detection is still blocked")
			}
		})
	}
}

// A manifest the user may not read was only logged before #735.
func TestDetectionNoticeShowsPermissionError(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root reads files whatever their mode")
	}
	root := t.TempDir()
	path := filepath.Join(root, "Makefile")
	writeDetectFile(t, path, "build:\n")
	if err := os.Chmod(path, 0); err != nil {
		t.Fatal(err)
	}
	w := loadRealProject(t, root).Snapshot().LoadWarnings
	if len(w) != 1 || !strings.Contains(w[0], "Makefile was not read") || !strings.Contains(w[0], "permission denied") {
		t.Errorf("notice = %q, want one naming Makefile and the permission error", w)
	}
}
