package git

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"testing"

	"firn/internal/filesystem"
)

type conflictSaveFS struct {
	*filesystem.OS
	renameErr, syncErr error
	afterWrite         func() error
}

func (f conflictSaveFS) Rename(from, to string) error {
	if f.renameErr != nil {
		return f.renameErr
	}
	return f.OS.Rename(from, to)
}

func (f conflictSaveFS) SyncDir(dir string) error {
	if f.syncErr != nil {
		return f.syncErr
	}
	return f.OS.SyncDir(dir)
}

func TestService_ConflictGuard_AtomicSave(t *testing.T) {
	requireGit(t)
	for _, tc := range []struct {
		name      string
		fsys      conflictSaveFS
		published bool
	}{
		{"rename", conflictSaveFS{OS: filesystem.NewOS(), renameErr: fs.ErrPermission}, false},
		{"directory sync", conflictSaveFS{OS: filesystem.NewOS(), syncErr: fs.ErrPermission}, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := makeConflict(t, "base\n", "ours\n", "theirs\n", false)
			path := filepath.Join(dir, "f.txt")
			original, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			version := versionOf(t, dir, "f.txt")
			index := gitCmd(t, dir, "ls-files", "--stage")
			const draft = "resolved\n"
			res, err := NewService().writeConflictResult(ctx(), dir, "f.txt", version, draft, "utf-8", "lf", tc.fsys)
			if res.Applied || !errors.Is(err, fs.ErrPermission) || errors.Is(err, filesystem.ErrDurabilityUncertain) != tc.published {
				t.Errorf("writeConflictResult = %+v, %v, want failure with published=%t", res, err, tc.published)
			}
			want := string(original)
			if tc.published {
				want = draft
			}
			if got, err := os.ReadFile(path); err != nil || string(got) != want {
				t.Errorf("worktree after %s failure = %q, %v, want %q", tc.name, got, err, want)
			}
			if files, err := os.ReadDir(dir); err != nil || len(files) != 2 {
				t.Errorf("after write = %v, %v, want only .git and f.txt", files, err)
			}
			if got := gitCmd(t, dir, "ls-files", "--stage"); got != index {
				t.Errorf("index after write = %q, want %q", got, index)
			}
			if changed := versionOf(t, dir, "f.txt") != version; changed != tc.published {
				t.Errorf("source version changed = %t, want %t", changed, tc.published)
			}
		})
	}
}

func (f conflictSaveFS) WriteFileSync(path string, data []byte, perm fs.FileMode) error {
	if err := f.OS.WriteFileSync(path, data, perm); err != nil {
		return err
	}
	if f.afterWrite != nil {
		return f.afterWrite()
	}
	return nil
}

func TestService_ConflictGuard_ChangeDuringAtomicSave(t *testing.T) {
	requireGit(t)
	dir := makeConflict(t, "base\n", "ours\n", "theirs\n", false)
	path := filepath.Join(dir, "f.txt")
	version := versionOf(t, dir, "f.txt")
	fsys := conflictSaveFS{OS: filesystem.NewOS(), afterWrite: func() error {
		return os.WriteFile(path, []byte("outside edit\n"), 0o600)
	}}
	res, err := NewService().writeConflictResult(ctx(), dir, "f.txt", version, "resolved\n", "utf-8", "lf", fsys)
	if err != nil || res.Applied || res.SourceVersion != versionOf(t, dir, "f.txt") {
		t.Errorf("writeConflictResult = %+v, %v, want mismatch with live version", res, err)
	}
	if got, err := os.ReadFile(path); err != nil || string(got) != "outside edit\n" {
		t.Errorf("worktree after refused write = %q, %v, want outside edit", got, err)
	}
	if !isUnmerged(t, dir, "f.txt") {
		t.Error("stale resolution staged")
	}
}
