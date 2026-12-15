//go:build windows

package filesystem

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

func junctionWithin(t *testing.T, target, junction string) {
	t.Helper()
	if output, err := exec.Command("cmd", "/c", "mklink", "/J", junction, target).CombinedOutput(); err != nil {
		t.Fatalf("mklink /J: %v: %s", err, output)
	}
}

// filepath.EvalSymlinks fails on a path that crosses a junction, so resolving
// every path would lose each ordinary file of a project kept under one.
func TestReadFileWithinReadsPlainFilesUnderJunctions(t *testing.T) {
	base := t.TempDir()
	writeWithin(t, filepath.Join(base, "real", "repo", "web", "Makefile"), "body")
	junctionWithin(t, filepath.Join(base, "real"), filepath.Join(base, "src"))
	junctionWithin(t, filepath.Join(base, "real", "repo"), filepath.Join(base, "opened"))

	for _, root := range []string{filepath.Join(base, "src", "repo"), filepath.Join(base, "opened")} {
		data, err := ReadFileWithin(NewOS(), root, filepath.Join(root, "web", "Makefile"), withinLimit)
		if err != nil || string(data) != "body" {
			t.Errorf("root %s: ReadFileWithin = %q, %v; want body, nil", root, data, err)
		}
	}
}

func TestReadFileWithinNeverFollowsAJunctionBelowRoot(t *testing.T) {
	base := t.TempDir()
	root := filepath.Join(base, "repo")
	writeWithin(t, filepath.Join(base, "outside", "Makefile"), "secret")
	if err := os.Mkdir(root, 0o755); err != nil {
		t.Fatal(err)
	}
	junctionWithin(t, filepath.Join(base, "outside"), filepath.Join(root, "web"))

	fsys := &readRecorder{OS: NewOS()}
	data, err := ReadFileWithin(fsys, root, filepath.Join(root, "web", "Makefile"), withinLimit)
	if !errors.Is(err, ErrSymlinkRefused) || errors.Is(err, os.ErrNotExist) || data != nil || len(fsys.reads) != 0 {
		t.Fatalf("ReadFileWithin = %q, %v after opening %q; want ErrSymlinkRefused with nothing opened", data, err, fsys.reads)
	}
}
