package runprofile

import (
	"encoding/json"
	"errors"
	"firn/internal/filesystem"
	"firn/internal/workspace"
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

const (
	profilesPathRefusal = "run profile changes are not saved, because the path to the profiles file is unsafe"
	recencyPathRefusal  = "last-run times are not being recorded, because the path to the run-recency sidecar is unsafe"
)

func assertRefused(t *testing.T, err, sentinel error, text string) {
	t.Helper()
	if !errors.Is(err, sentinel) || err == nil || !strings.Contains(err.Error(), text) {
		t.Fatalf("got %v; want %v with %q", err, sentinel, text)
	}
}

// A .firn replaced by a link after Load (a branch checkout) refuses every
// durable write, and keeps refusing after the link is repaired until Reload.
func TestStoreLinkFirnRefusedOnSave(t *testing.T) {
	for _, a := range latchActions {
		t.Run(a.name, func(t *testing.T) {
			root := latchRepo(t)
			m := latchLoad(t, root)
			out := outsideFirn(t)
			before := snapshotTree(t, out)
			firn := filepath.Join(root, ".firn")
			replaceWithLink(t, firn, filepath.Join(out, ".firn"))

			assertRefused(t, a.run(t, m), filesystem.ErrPathTypeMismatch, profilesPathRefusal)

			if err := os.Remove(firn); err != nil {
				t.Fatal(err)
			}
			if err := os.Mkdir(firn, 0o755); err != nil {
				t.Fatal(err)
			}
			assertRefused(t, a.run(t, m), filesystem.ErrPathTypeMismatch, profilesPathRefusal)
			assertTreeUnchanged(t, out, before)
		})
	}
}

// assertStillLink fails unless path is still a link: the store refused rather
// than replacing it. The target's contents are checked by assertTreeUnchanged;
// os.Readlink is not compared because Windows may report the target in another
// form.
func assertStillLink(t *testing.T, path string) {
	t.Helper()
	if info, err := os.Lstat(path); err != nil || info.Mode()&fs.ModeSymlink == 0 {
		t.Fatalf("%s is no longer a link: %v, %v", path, info, err)
	}
}

func TestStoreLinkFilesRefusedOnSave(t *testing.T) {
	t.Run("profiles", func(t *testing.T) {
		root := latchRepo(t)
		s := NewStore(filesystem.NewOS(), root)
		if _, err := s.Load(); err != nil {
			t.Fatalf("Load: %v", err)
		}
		out := outsideFirn(t)
		before := snapshotTree(t, out)
		target := filepath.Join(out, filepath.Base(profilesFileName))
		replaceWithLink(t, latchProfilesPath(root), target)

		// The change check re-reads the file first, so the read refuses the link.
		assertRefused(t, s.Save(latchUserProfile()), filesystem.ErrSymlinkRefused, profilesPathRefusal)
		assertTreeUnchanged(t, out, before)
		assertStillLink(t, latchProfilesPath(root))
	})
	t.Run("recency", func(t *testing.T) {
		root := latchRepo(t)
		s := NewStore(filesystem.NewOS(), root)
		if _, err := s.Load(); err != nil {
			t.Fatalf("Load: %v", err)
		}
		if err := s.Save(latchUserProfile()); err != nil {
			t.Fatalf("Save: %v", err)
		}
		out := outsideFirn(t)
		before := snapshotTree(t, out)
		link := filepath.Join(root, recencyFileName)
		target := filepath.Join(out, filepath.Base(recencyFileName))
		replaceWithLink(t, link, target)

		assertRefused(t, s.RecordRun("new-user", 1), filesystem.ErrPathTypeMismatch, recencyPathRefusal)
		assertTreeUnchanged(t, out, before)
		assertStillLink(t, link)
	})
}

// scopedStore opens a store for the workspace at relDir under root, as the
// project manager does.
func scopedStore(t *testing.T, root, relDir string) *Store {
	t.Helper()
	s := NewStore(filesystem.NewOS(), filepath.Join(root, filepath.FromSlash(relDir)))
	s.SetScope(MigrationScope{WorkspaceID: "w", WorkspaceName: "W", WorkspaceRelDir: relDir})
	return s
}

func TestStoreLinkWorkspaceFolderReplacedAfterLoad(t *testing.T) {
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, "frontend", ".firn"), 0o755); err != nil {
		t.Fatal(err)
	}
	s := scopedStore(t, root, "frontend")
	if _, err := s.Load(); err != nil {
		t.Fatalf("Load: %v", err)
	}
	out := outsideFirn(t)
	before := snapshotTree(t, out)
	replaceWithLink(t, filepath.Join(root, "frontend"), out)

	assertRefused(t, s.Save(latchUserProfile()), filesystem.ErrPathTypeMismatch, profilesPathRefusal)
	assertRefused(t, s.RecordRun("new-user", 1), filesystem.ErrPathTypeMismatch, recencyPathRefusal)
	if got := s.PathRefusals(); len(got) != 2 {
		t.Fatalf("PathRefusals = %v, want one per file", got)
	}
	assertTreeUnchanged(t, out, before)
}

func TestStoreLinkPathLatchIsPerFile(t *testing.T) {
	root := latchRepo(t)
	s := NewStore(filesystem.NewOS(), root)
	if _, err := s.Load(); err != nil {
		t.Fatalf("Load: %v", err)
	}
	out := outsideFirn(t)
	replaceWithLink(t, filepath.Join(root, recencyFileName), filepath.Join(out, filepath.Base(recencyFileName)))

	assertRefused(t, s.RecordRun("new-user", 1), filesystem.ErrPathTypeMismatch, recencyPathRefusal)
	if err := s.Save(latchUserProfile()); err != nil {
		t.Fatalf("Save must not be blocked by the sidecar's refusal: %v", err)
	}
	if got := s.PathRefusals(); len(got) != 1 {
		t.Fatalf("PathRefusals = %v, want only the sidecar's", got)
	}
}

func TestStoreLinkDanglingFirnRefusedOnSave(t *testing.T) {
	root := latchRepo(t)
	s := NewStore(filesystem.NewOS(), root)
	if _, err := s.Load(); err != nil {
		t.Fatalf("Load: %v", err)
	}
	target := filepath.Join(t.TempDir(), "missing")
	replaceWithLink(t, filepath.Join(root, ".firn"), target)

	assertRefused(t, s.Save(latchUserProfile()), filesystem.ErrPathTypeMismatch, profilesPathRefusal)
	assertRefused(t, s.RecordRun("new-user", 1), filesystem.ErrPathTypeMismatch, recencyPathRefusal)
	if _, err := os.Lstat(target); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("something was created at the dangling link's target: %v", err)
	}
}

func TestStoreLinkFirstSaveCreatesRealFirn(t *testing.T) {
	root := latchRepo(t)
	if err := os.RemoveAll(filepath.Join(root, ".firn")); err != nil {
		t.Fatal(err)
	}
	s := NewStore(filesystem.NewOS(), root)
	if _, err := s.Load(); err != nil {
		t.Fatalf("Load: %v", err)
	}
	if err := s.Save(latchUserProfile()); err != nil {
		t.Fatalf("Save: %v", err)
	}
	if info, err := os.Lstat(filepath.Join(root, ".firn")); err != nil || !info.IsDir() {
		t.Fatalf(".firn: %v, %v; want a real folder", info, err)
	}
	if info, err := os.Lstat(latchProfilesPath(root)); err != nil || !info.Mode().IsRegular() {
		t.Fatalf("profiles file: %v, %v; want a regular file", info, err)
	}
}

// A save never recreates a folder that was deleted while Firn had it open: only
// .firn is created, and only inside a folder that exists.
func TestStoreLinkMissingWorkspaceFolderNotRecreated(t *testing.T) {
	for name, relDir := range map[string]string{"opened folder": "", "folder inside it": "frontend"} {
		t.Run(name, func(t *testing.T) {
			opened := filepath.Join(t.TempDir(), "opened")
			workspaceDir := filepath.Join(opened, relDir)
			if err := os.MkdirAll(workspaceDir, 0o755); err != nil {
				t.Fatal(err)
			}
			s := scopedStore(t, opened, relDir)
			if _, err := s.Load(); err != nil {
				t.Fatalf("Load: %v", err)
			}
			if err := os.RemoveAll(workspaceDir); err != nil {
				t.Fatal(err)
			}

			err := s.Save(latchUserProfile())
			if !errors.Is(err, fs.ErrNotExist) || errors.Is(err, filesystem.ErrUnsafePath) || !strings.Contains(err.Error(), "preparing the folder for "+profilesFileName) {
				t.Errorf("Save = %v, want a plain not-exist failure naming the step", err)
			}
			if _, err := os.Lstat(workspaceDir); !errors.Is(err, fs.ErrNotExist) {
				t.Errorf("Save recreated the deleted folder: %v", err)
			}
		})
	}
}

// A destination the store cannot look up is never written: the write must know
// what it would replace.
func TestStoreLinkDestinationLookupFailsClosed(t *testing.T) {
	mock, files := newMockFSWithFiles()
	root := filepath.FromSlash("/workspace")
	dest := filepath.Join(root, profilesFileName)
	stat := mock.StatFunc
	mock.StatFunc = func(path string) (fs.FileInfo, error) {
		if path == dest {
			return nil, fs.ErrPermission
		}
		return stat(path)
	}
	writes, renames := 0, 0
	write, rename := mock.WriteFileFunc, mock.RenameFunc
	mock.WriteFileFunc = func(path string, data []byte, perm fs.FileMode) error {
		writes++
		return write(path, data, perm)
	}
	mock.RenameFunc = func(oldpath, newpath string) error {
		renames++
		return rename(oldpath, newpath)
	}

	s := NewStore(mock, root)
	if _, err := s.Load(); err != nil {
		t.Fatalf("Load: %v", err)
	}
	if err := s.Save(latchUserProfile()); !errors.Is(err, fs.ErrPermission) {
		t.Fatalf("Save = %v, want the lookup's permission error", err)
	}
	if writes != 0 || renames != 0 || len(files) != 0 {
		t.Fatalf("Save wrote %d, renamed %d, files %v; want nothing", writes, renames, files)
	}
}

func TestStoreLinkWriteOverLimitRefused(t *testing.T) {
	root := latchRepo(t)
	s := NewStore(filesystem.NewOS(), root)
	if _, err := s.Load(); err != nil {
		t.Fatalf("Load: %v", err)
	}
	big := latchUserProfile()
	big.Command = strings.Repeat("x", int(storeFileLimit))
	if err := s.Save(big); err == nil || !strings.Contains(err.Error(), profilesFileName+" would be larger than 1 MiB") {
		t.Fatalf("Save = %v, want a size refusal", err)
	}
	if _, err := os.Lstat(latchProfilesPath(root)); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("an over-limit profiles file was written: %v", err)
	}
}

func v1ProfilesFile(t *testing.T) []byte {
	t.Helper()
	data, err := json.Marshal(ProfilesFile{Version: 1, Profiles: []RunProfile{
		{ID: "detected-package-json-test", Name: "npm run test", Type: ProfileTypeSingle, Source: ProfileSourceUser, Command: "npm run test"},
	}})
	if err != nil {
		t.Fatal(err)
	}
	return data
}

var v1Scope = MigrationScope{WorkspaceID: "frontend", WorkspaceName: "Frontend", WorkspaceRelDir: ""}

// A refusal found during Load's own migration write is reported once, by the
// latch, not again as a migration warning.
func TestStoreLinkMigrationRefusalReportedOnce(t *testing.T) {
	mock, files := newMockFSWithFiles()
	root := filepath.FromSlash("/repo")
	files[filepath.Join(root, profilesFileName)] = v1ProfilesFile(t)
	firn := filepath.Join(root, ".firn")
	stat := mock.StatFunc
	firnLookups := 0
	mock.StatFunc = func(path string) (fs.FileInfo, error) {
		if path == firn {
			firnLookups++
			// A real folder for Load's read, then replaced before its write.
			return mockFileInfo{name: path, dir: firnLookups == 1}, nil
		}
		return stat(path)
	}

	s := NewStore(mock, root)
	s.SetScope(v1Scope)
	got, err := s.Load()
	if err != nil || len(got) != 1 {
		t.Fatalf("Load = %d profiles, %v; want the migrated profile", len(got), err)
	}
	for _, w := range s.Warnings {
		if strings.Contains(w, "could not write migrated profiles") {
			t.Fatalf("the refusal was reported again as a migration warning: %q", w)
		}
	}
	if refusals := s.PathRefusals(); len(refusals) != 1 {
		t.Fatalf("PathRefusals = %v, want the profiles file's", refusals)
	}
}

// A valid .firn keeps working: the v1 migration is written back and legacy
// recency moves to the sidecar on Load.
func TestStoreLinkValidFirnUnchanged(t *testing.T) {
	t.Run("v1 migration", func(t *testing.T) {
		root := latchRepo(t)
		if err := os.WriteFile(latchProfilesPath(root), v1ProfilesFile(t), 0o644); err != nil {
			t.Fatal(err)
		}
		s := NewStore(filesystem.NewOS(), root)
		s.SetScope(v1Scope)
		if _, err := s.Load(); err != nil {
			t.Fatalf("Load: %v", err)
		}
		data, err := os.ReadFile(latchProfilesPath(root))
		if err != nil {
			t.Fatal(err)
		}
		var pf ProfilesFile
		if err := json.Unmarshal(data, &pf); err != nil || pf.Version != profilesFileVersion {
			t.Fatalf("profiles file version %d, %v; want %d", pf.Version, err, profilesFileVersion)
		}
		if s.PathRefusals() != nil || len(s.Warnings) != 0 {
			t.Fatalf("refusals %v, warnings %q; want none", s.PathRefusals(), s.Warnings)
		}
	})
	t.Run("legacy recency", func(t *testing.T) {
		root := latchRepo(t)
		legacy := `{"version":3,"profiles":[{"id":"keep-a","name":"Keep A","type":"single","source":"user","command":"echo a"}],"profileState":{"keep-a":{"lastRunAt":7}}}`
		if err := os.WriteFile(latchProfilesPath(root), []byte(legacy), 0o644); err != nil {
			t.Fatal(err)
		}
		s := NewStore(filesystem.NewOS(), root)
		if _, err := s.Load(); err != nil {
			t.Fatalf("Load: %v", err)
		}
		data, err := os.ReadFile(filepath.Join(root, recencyFileName))
		if err != nil {
			t.Fatalf("sidecar was not written on Load: %v", err)
		}
		var rf RecencyFile
		if err := json.Unmarshal(data, &rf); err != nil || rf.Recency["keep-a"] != 7 {
			t.Fatalf("sidecar %s, %v; want keep-a at 7", data, err)
		}
		if s.PathRefusals() != nil || len(s.Warnings) != 0 {
			t.Fatalf("refusals %v, warnings %q; want none", s.PathRefusals(), s.Warnings)
		}
	})
}

const linkRemedy = "Make the path named above a regular folder or file inside the workspace, not a link, then choose Reload in the Run Profiles panel"

// linkRefusedRepo loads a clean repo, then replaces its .firn with a link, as a
// branch checkout could, and returns the manager and the link's path.
func linkRefusedRepo(t *testing.T) (*ProjectRunProfileManager, string, string, map[string]string) {
	t.Helper()
	root := latchRepo(t)
	m := latchLoad(t, root)
	out := outsideFirn(t)
	before := snapshotTree(t, out)
	firn := filepath.Join(root, ".firn")
	replaceWithLink(t, firn, filepath.Join(out, ".firn"))
	if _, err := m.SaveProfile(latchUserProfile()); !errors.Is(err, filesystem.ErrPathTypeMismatch) {
		t.Fatalf("SaveProfile = %v, want ErrPathTypeMismatch", err)
	}
	return m, firn, out, before
}

func TestProjectLinkWriteRefusalInSnapshot(t *testing.T) {
	m, _, out, before := linkRefusedRepo(t)
	warnings := m.Snapshot().LoadWarnings
	if len(warnings) != 1 || !strings.HasPrefix(warnings[0], `workspace "`) || !strings.Contains(warnings[0], linkRemedy) {
		t.Fatalf("want one workspace notice with the remedy, got %q", warnings)
	}
	assertTreeUnchanged(t, out, before)
}

func TestProjectLinkReloadClearsPathRefusal(t *testing.T) {
	m, firn, _, _ := linkRefusedRepo(t)
	if err := os.Remove(firn); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(firn, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := m.Load(); err != nil {
		t.Fatalf("Load: %v", err)
	}
	if w := m.Snapshot().LoadWarnings; len(w) != 0 {
		t.Fatalf("Reload must clear the notice, got %q", w)
	}
	if _, err := m.SaveProfile(latchUserProfile()); err != nil {
		t.Fatalf("SaveProfile after Reload: %v", err)
	}
}

// A detected two-level workspace whose outer folder became a link after Load
// refuses the write and names that folder.
func TestProjectLinkOuterWorkspaceFolderReplaced(t *testing.T) {
	root := latchRepo(t)
	python := filepath.Join(root, "backend", "python")
	if err := os.MkdirAll(python, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(python, "pyproject.toml"), []byte("[project]\nname = \"svc\"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	defs, err := workspace.DetectWorkspaces(filesystem.NewOS(), root)
	if err != nil {
		t.Fatal(err)
	}
	var ownerID string
	for _, d := range defs {
		if d.RelDir == "backend/python" {
			ownerID = d.ID
		}
	}
	if ownerID == "" {
		t.Fatalf("fixture did not detect backend/python: %+v", defs)
	}
	m := latchLoad(t, root)

	outer := t.TempDir()
	outsideFirnAt(t, filepath.Join(outer, "python"))
	before := snapshotTree(t, outer)
	replaceWithLink(t, filepath.Join(root, "backend"), outer)

	p := latchUserProfile()
	p.WorkspaceID = ownerID
	if _, err := m.SaveProfile(p); !errors.Is(err, filesystem.ErrPathTypeMismatch) {
		t.Fatalf("SaveProfile = %v, want ErrPathTypeMismatch", err)
	}
	warnings := m.Snapshot().LoadWarnings
	if len(warnings) != 1 || !strings.Contains(warnings[0], filepath.Join(root, "backend")+" is not a directory") {
		t.Fatalf("want one notice naming the backend folder, got %q", warnings)
	}
	assertTreeUnchanged(t, outer, before)
}

// The sidecar's refusal holds after the link is repaired, until the next Load
// clears it; the profiles file's twin is TestStoreLinkFirnRefusedOnSave.
func TestStoreLinkRecencyLatchHoldsUntilLoad(t *testing.T) {
	root := latchRepo(t)
	s := NewStore(filesystem.NewOS(), root)
	if _, err := s.Load(); err != nil {
		t.Fatalf("Load: %v", err)
	}
	out := outsideFirn(t)
	link := filepath.Join(root, recencyFileName)
	replaceWithLink(t, link, filepath.Join(out, filepath.Base(recencyFileName)))
	assertRefused(t, s.RecordRun("new-user", 1), filesystem.ErrPathTypeMismatch, recencyPathRefusal)

	if err := os.Remove(link); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(link, []byte(`{"version":1}`), 0o644); err != nil {
		t.Fatal(err)
	}
	assertRefused(t, s.RecordRun("new-user", 2), filesystem.ErrPathTypeMismatch, recencyPathRefusal)

	if _, err := s.Load(); err != nil {
		t.Fatalf("Load: %v", err)
	}
	if got := s.PathRefusals(); got != nil {
		t.Fatalf("Load must clear the refusal, got %v", got)
	}
	if err := s.RecordRun("new-user", 3); err != nil {
		t.Fatalf("RecordRun after Load: %v", err)
	}
}
