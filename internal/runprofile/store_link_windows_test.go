//go:build windows

package runprofile

import (
	"errors"
	"firn/internal/filesystem"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

// makeJunction replaces path with a junction to target. Unlike a symlink, a
// junction needs no privilege, so this runs on every Windows host, CI included.
func makeJunction(t *testing.T, path, target string) {
	t.Helper()
	if err := os.RemoveAll(path); err != nil {
		t.Fatal(err)
	}
	if output, err := exec.Command("cmd", "/c", "mklink", "/J", path, target).CombinedOutput(); err != nil {
		t.Fatalf("mklink /J: %v: %s", err, output)
	}
}

// A junction is the Windows link a repository can carry without privileges;
// the store refuses one at .firn exactly as it refuses a symlink.
func TestStoreLinkJunctionFirnRefused(t *testing.T) {
	t.Run("load", func(t *testing.T) {
		root := latchRepo(t)
		out := outsideFirn(t)
		before := snapshotTree(t, out)
		makeJunction(t, filepath.Join(root, ".firn"), filepath.Join(out, ".firn"))

		s := NewStore(filesystem.NewOS(), root)
		if _, err := s.Load(); !errors.Is(err, filesystem.ErrPathTypeMismatch) {
			t.Fatalf("Load = %v, want ErrPathTypeMismatch", err)
		}
		if hasProfile(s.GetAll(), "outside-profile") {
			t.Fatal("Load read profiles through the junction")
		}
		assertTreeUnchanged(t, out, before)
	})
	t.Run("save", func(t *testing.T) {
		root := latchRepo(t)
		s := NewStore(filesystem.NewOS(), root)
		if _, err := s.Load(); err != nil {
			t.Fatalf("Load: %v", err)
		}
		out := outsideFirn(t)
		before := snapshotTree(t, out)
		makeJunction(t, filepath.Join(root, ".firn"), filepath.Join(out, ".firn"))

		assertRefused(t, s.Save(latchUserProfile()), filesystem.ErrPathTypeMismatch, profilesPathRefusal)
		assertRefused(t, s.RecordRun("new-user", 1), filesystem.ErrPathTypeMismatch, recencyPathRefusal)
		assertTreeUnchanged(t, out, before)
	})
}
