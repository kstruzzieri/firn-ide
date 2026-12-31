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
func TestRepositoryReadsRefusePipesWithoutBlocking(t *testing.T) {
	root := t.TempDir()
	if err := syscall.Mkfifo(filepath.Join(root, "pipe"), 0o600); err != nil {
		t.Fatal(err)
	}
	linkWithin(t, "pipe", filepath.Join(root, "link"))
	for reader, read := range map[string]func(path string) ([]byte, error){
		"ReadFileWithin": func(path string) ([]byte, error) { return ReadFileWithin(NewOS(), root, path, withinLimit) },
		"ReadFileLinked": func(path string) ([]byte, error) { return ReadFileLinked(NewOS(), path, withinLimit) },
	} {
		for _, name := range []string{"pipe", "link"} {
			done := make(chan error, 1)
			go func() {
				_, err := read(filepath.Join(root, name))
				done <- err
			}()
			select {
			case err := <-done:
				if !errors.Is(err, ErrPathTypeMismatch) {
					t.Errorf("%s %s: %v, want ErrPathTypeMismatch", reader, name, err)
				}
			case <-time.After(10 * time.Second):
				t.Fatalf("%s %s: read is still blocked", reader, name)
			}
		}
	}
}

// Every listing of a folder reads its .gitignore, so a pipe there stopped the
// file tree from loading.
func TestReadDirectoryShallowDoesNotBlockOnAPipedGitignore(t *testing.T) {
	root := t.TempDir()
	writeWithin(t, filepath.Join(root, "keep.txt"), "")
	if err := syscall.Mkfifo(filepath.Join(root, ".gitignore"), 0o600); err != nil {
		t.Fatal(err)
	}
	done := make(chan []FileEntry, 1)
	go func() {
		entries, _ := NewDirectoryReader(NewOS()).ReadDirectoryShallow(t.Context(), root, root)
		done <- entries
	}()
	select {
	case entries := <-done:
		if len(entries) != 2 {
			t.Errorf("listed %+v, want .gitignore and keep.txt", entries)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("listing is still blocked")
	}
}
