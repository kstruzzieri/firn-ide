package runprofile

import (
	"errors"
	"firn/internal/filesystem"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"
)

// Issue #691: a workspace's .firn folder comes from the repository. The store
// must keep its reads and writes inside the workspace, refuse links on the way
// to its two files, and bound what it reads.

// Windows grants SeCreateSymbolicLinkPrivilege only under Developer Mode or
// elevation. Probe once, so a host without it skips for exactly that reason and
// any other os.Symlink failure stays a test failure.
var linkTestSymlinksSupported = func() bool {
	dir, err := os.MkdirTemp("", "firn-runprofile-symlink-probe")
	if err != nil {
		return false
	}
	defer func() { _ = os.RemoveAll(dir) }()
	target := filepath.Join(dir, "target")
	if err := os.Mkdir(target, 0o700); err != nil {
		return false
	}
	return os.Symlink(target, filepath.Join(dir, "link")) == nil
}()

func requireSymlinks(t *testing.T) {
	t.Helper()
	if !linkTestSymlinksSupported {
		t.Skipf("symlink creation is unavailable on %s", runtime.GOOS)
	}
}

const (
	outsideProfiles = `{"version":3,"profiles":[{"id":"outside-profile","name":"Outside","type":"single","source":"user","command":"echo outside"}]}`
	outsideRecency  = `{"version":1,"recency":{"outside-profile":5}}`
)

// outsideFirnAt fills dir with valid store files, both at its top level and in
// a .firn folder, so a followed link would read real data rather than fail on
// a missing file.
func outsideFirnAt(t *testing.T, dir string) string {
	t.Helper()
	for _, d := range []string{dir, filepath.Join(dir, ".firn")} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(d, filepath.Base(profilesFileName)), []byte(outsideProfiles), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(d, filepath.Base(recencyFileName)), []byte(outsideRecency), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return dir
}

func outsideFirn(t *testing.T) string {
	t.Helper()
	return outsideFirnAt(t, t.TempDir())
}

// snapshotTree records every entry under dir: a file's bytes, a link's target,
// or that a folder exists.
func snapshotTree(t *testing.T, dir string) map[string]string {
	t.Helper()
	out := map[string]string{}
	err := filepath.WalkDir(dir, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, _ := filepath.Rel(dir, path)
		switch {
		case d.Type()&fs.ModeSymlink != 0:
			target, err := os.Readlink(path)
			if err != nil {
				return err
			}
			out[rel] = "link:" + target
		case d.IsDir():
			out[rel] = "dir"
		default:
			data, err := os.ReadFile(path)
			if err != nil {
				return err
			}
			out[rel] = "file:" + string(data)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	return out
}

func assertTreeUnchanged(t *testing.T, dir string, before map[string]string) {
	t.Helper()
	if after := snapshotTree(t, dir); !reflect.DeepEqual(before, after) {
		t.Fatalf("contents outside the workspace changed:\nbefore %v\nafter  %v", before, after)
	}
}

// replaceWithLink removes whatever is at path and puts a link to target there.
func replaceWithLink(t *testing.T, path, target string) {
	t.Helper()
	requireSymlinks(t)
	if err := os.RemoveAll(path); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, path); err != nil {
		t.Fatal(err)
	}
}

func hasProfile(profiles []RunProfile, id string) bool {
	for _, p := range profiles {
		if p.ID == id {
			return true
		}
	}
	return false
}

func TestStoreLinkFirnRefusedOnLoad(t *testing.T) {
	root := latchRepo(t)
	out := outsideFirn(t)
	before := snapshotTree(t, out)
	replaceWithLink(t, filepath.Join(root, ".firn"), filepath.Join(out, ".firn"))

	s := NewStore(filesystem.NewOS(), root)
	if _, err := s.Load(); !errors.Is(err, filesystem.ErrPathTypeMismatch) {
		t.Fatalf("Load = %v, want ErrPathTypeMismatch", err)
	}
	if hasProfile(s.GetAll(), "outside-profile") {
		t.Fatal("Load read profiles through the linked .firn")
	}
	if _, ok := s.GetState()["outside-profile"]; ok {
		t.Fatal("Load read recency through the linked .firn")
	}

	warnings := latchLoad(t, root).Snapshot().LoadWarnings
	if len(warnings) != 2 {
		t.Fatalf("want a warning for each store file, got %q", warnings)
	}
	for _, w := range warnings {
		if !strings.Contains(w, ".firn") || !strings.Contains(w, "Make the path named above") {
			t.Fatalf("warning must name .firn and the remedy, got %q", w)
		}
	}
	assertTreeUnchanged(t, out, before)
}

func TestStoreLinkProfilesFileRefusedOnLoad(t *testing.T) {
	root := latchRepo(t)
	out := outsideFirn(t)
	before := snapshotTree(t, out)
	replaceWithLink(t, latchProfilesPath(root), filepath.Join(out, filepath.Base(profilesFileName)))

	s := NewStore(filesystem.NewOS(), root)
	if _, err := s.Load(); !errors.Is(err, filesystem.ErrSymlinkRefused) {
		t.Fatalf("Load = %v, want ErrSymlinkRefused", err)
	}
	if hasProfile(s.GetAll(), "outside-profile") {
		t.Fatal("Load read the linked profiles file")
	}

	warnings := latchLoad(t, root).Snapshot().LoadWarnings
	if len(warnings) != 1 || !strings.Contains(warnings[0], "run-profiles.json") {
		t.Fatalf("want one warning naming run-profiles.json, got %q", warnings)
	}
	assertTreeUnchanged(t, out, before)
}

func TestStoreLinkRecencyFileRefusedOnLoad(t *testing.T) {
	root := latchRepo(t)
	out := outsideFirn(t)
	before := snapshotTree(t, out)
	replaceWithLink(t, filepath.Join(root, recencyFileName), filepath.Join(out, filepath.Base(recencyFileName)))

	s := NewStore(filesystem.NewOS(), root)
	if _, err := s.Load(); err != nil {
		t.Fatalf("Load: %v", err)
	}
	if _, ok := s.GetState()["outside-profile"]; ok {
		t.Fatal("Load read the linked recency sidecar")
	}
	if len(s.Warnings) != 1 || !strings.Contains(s.Warnings[0], "last-run times are not being recorded") {
		t.Fatalf("want one sidecar warning, got %q", s.Warnings)
	}
	assertTreeUnchanged(t, out, before)
}

func TestStoreLinkWorkspaceFolderRefusedOnLoad(t *testing.T) {
	for _, tc := range []struct {
		name   string
		relDir string
		link   string // relDir component replaced by a link
		target func(t *testing.T) string
	}{
		{"one level", "frontend", "frontend", outsideFirn},
		{"two levels", "backend/python", "backend", func(t *testing.T) string {
			outer := t.TempDir()
			outsideFirnAt(t, filepath.Join(outer, "python"))
			return outer
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			out := tc.target(t)
			before := snapshotTree(t, out)
			replaceWithLink(t, filepath.Join(root, tc.link), out)

			s := NewStore(filesystem.NewOS(), filepath.Join(root, filepath.FromSlash(tc.relDir)))
			s.SetScope(MigrationScope{WorkspaceID: "w", WorkspaceName: "W", WorkspaceRelDir: tc.relDir})
			if _, err := s.Load(); !errors.Is(err, filesystem.ErrPathTypeMismatch) {
				t.Fatalf("Load = %v, want ErrPathTypeMismatch", err)
			}
			if len(s.GetAll()) != 0 || len(s.GetState()) != 0 {
				t.Fatal("Load read through the linked workspace folder")
			}
			assertTreeUnchanged(t, out, before)
		})
	}
}

func TestStoreLinkFirnRegularFileRefused(t *testing.T) {
	root := latchRepo(t)
	firn := filepath.Join(root, ".firn")
	if err := os.RemoveAll(firn); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(firn, []byte("not a folder\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := NewStore(filesystem.NewOS(), root).Load(); !errors.Is(err, filesystem.ErrPathTypeMismatch) {
		t.Fatalf("Load = %v, want ErrPathTypeMismatch", err)
	}
}

// padTo right-pads JSON with spaces to exactly n bytes.
func padTo(t *testing.T, data string, n int64) []byte {
	t.Helper()
	if int64(len(data)) > n {
		t.Fatalf("fixture is already %d bytes, over %d", len(data), n)
	}
	return []byte(data + strings.Repeat(" ", int(n)-len(data)))
}

func TestStoreLinkSizeLimit(t *testing.T) {
	profiles := fmt.Sprintf(latchSavedProfiles, 3)

	t.Run("profiles at limit", func(t *testing.T) {
		root := latchRepo(t)
		if err := os.WriteFile(latchProfilesPath(root), padTo(t, profiles, storeFileLimit), 0o644); err != nil {
			t.Fatal(err)
		}
		got, err := NewStore(filesystem.NewOS(), root).Load()
		if err != nil || len(got) != 2 {
			t.Fatalf("Load = %d profiles, %v; want 2, nil", len(got), err)
		}
	})
	t.Run("profiles over limit", func(t *testing.T) {
		root := latchRepo(t)
		if err := os.WriteFile(latchProfilesPath(root), padTo(t, profiles, storeFileLimit+1), 0o644); err != nil {
			t.Fatal(err)
		}
		if _, err := NewStore(filesystem.NewOS(), root).Load(); err == nil || !strings.Contains(err.Error(), "exceeds") {
			t.Fatalf("Load = %v, want a size refusal", err)
		}
	})
	t.Run("sidecar over limit", func(t *testing.T) {
		root := latchRepo(t)
		if err := os.WriteFile(filepath.Join(root, recencyFileName), padTo(t, `{"version":1,"recency":{}}`, storeFileLimit+1), 0o644); err != nil {
			t.Fatal(err)
		}
		s := NewStore(filesystem.NewOS(), root)
		if _, err := s.Load(); err != nil {
			t.Fatalf("Load: %v", err)
		}
		if len(s.Warnings) != 1 || !strings.Contains(s.Warnings[0], "exceeds") {
			t.Fatalf("want one size warning, got %q", s.Warnings)
		}
	})
}

// The folder the user opened is trusted as given, link or not: only folders
// inside it are checked.
func TestStoreLinkOpenedFolderMayBeALink(t *testing.T) {
	requireSymlinks(t)
	real := latchRepo(t)
	opened := filepath.Join(t.TempDir(), "opened")
	if err := os.Symlink(real, opened); err != nil {
		t.Fatal(err)
	}

	s := NewStore(filesystem.NewOS(), opened)
	if _, err := s.Load(); err != nil {
		t.Fatalf("Load: %v", err)
	}
	if err := s.Save(latchUserProfile()); err != nil {
		t.Fatalf("Save: %v", err)
	}
	if err := s.RecordRun("new-user", 1); err != nil {
		t.Fatalf("RecordRun: %v", err)
	}
	for _, name := range []string{profilesFileName, recencyFileName} {
		info, err := os.Lstat(filepath.Join(real, name))
		if err != nil || !info.Mode().IsRegular() {
			t.Fatalf("%s in the opened folder: %v, %v; want a regular file", name, info, err)
		}
	}
}
