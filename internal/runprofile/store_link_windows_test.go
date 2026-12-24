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

// A junction placed directly at a store file reports ModeIrregular to Lstat,
// the same mode as a OneDrive placeholder. The store must still refuse it on
// both load and save rather than treating it as a cloud file.
func TestStoreLinkJunctionStoreFilesRefused(t *testing.T) {
	t.Run("load", func(t *testing.T) {
		root := latchRepo(t)
		out := outsideFirn(t)
		before := snapshotTree(t, out)
		makeJunction(t, filepath.Join(root, profilesFileName), filepath.Join(out, ".firn"))

		s := NewStore(filesystem.NewOS(), root)
		if _, err := s.Load(); !errors.Is(err, filesystem.ErrSymlinkRefused) {
			t.Fatalf("Load = %v, want ErrSymlinkRefused", err)
		}
		if hasProfile(s.GetAll(), "outside-profile") {
			t.Fatal("Load read profiles through the junction")
		}
		assertTreeUnchanged(t, out, before)
	})
	t.Run("load recency", func(t *testing.T) {
		root := latchRepo(t)
		out := outsideFirn(t)
		before := snapshotTree(t, out)
		makeJunction(t, filepath.Join(root, recencyFileName), filepath.Join(out, ".firn"))

		s := NewStore(filesystem.NewOS(), root)
		if _, err := s.Load(); err != nil {
			t.Fatalf("Load = %v, want nil with recency warning", err)
		}
		if len(s.Warnings) == 0 {
			t.Fatal("Load recorded no warning for recency junction")
		}
		if err := s.RecordRun("new-user", 1); !errors.Is(err, filesystem.ErrSymlinkRefused) {
			t.Fatalf("RecordRun = %v, want ErrSymlinkRefused", err)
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
		makeJunction(t, filepath.Join(root, profilesFileName), filepath.Join(out, ".firn"))
		makeJunction(t, filepath.Join(root, recencyFileName), filepath.Join(out, ".firn"))

		assertRefused(t, s.Save(latchUserProfile()), filesystem.ErrSymlinkRefused, profilesPathRefusal)
		assertRefused(t, s.RecordRun("new-user", 1), filesystem.ErrSymlinkRefused, recencyPathRefusal)
		assertTreeUnchanged(t, out, before)
	})
}
