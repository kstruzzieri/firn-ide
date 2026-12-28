package runprofile

import (
	"bytes"
	"errors"
	"firn/internal/filesystem"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

// Intercept publication, leaving the real store, disk reads and atomic writes intact.
type moveFS struct {
	*filesystem.OS
	rename     func(string, string) error
	afterWrite func(string)
	writeSync  func(string, []byte, fs.FileMode) error
	syncDir    func(string) error
}

func (f *moveFS) WriteFile(path string, data []byte, perm fs.FileMode) error {
	if err := f.OS.WriteFile(path, data, perm); err != nil {
		return err
	}
	if f.afterWrite != nil {
		f.afterWrite(path)
	}
	return nil
}

func (f *moveFS) WriteFileSync(path string, data []byte, perm fs.FileMode) error {
	if f.writeSync != nil {
		if err := f.writeSync(path, data, perm); err != nil {
			return err
		}
	} else if err := f.OS.WriteFileSync(path, data, perm); err != nil {
		return err
	}
	if f.afterWrite != nil {
		f.afterWrite(path)
	}
	return nil
}

func (f *moveFS) SyncDir(path string) error {
	if f.syncDir != nil {
		return f.syncDir(path)
	}
	return f.OS.SyncDir(path)
}

func (f *moveFS) Rename(from, to string) error {
	if f.rename != nil {
		return f.rename(from, to)
	}
	return f.OS.Rename(from, to)
}

func openMoveProject(t *testing.T, fsys filesystem.FileSystem, root string) *ProjectRunProfileManager {
	t.Helper()
	m := NewProjectManager(fsys, root)
	if err := m.Load(); err != nil {
		t.Fatal(err)
	}
	return m
}

func moveFixture(t *testing.T) (*ProjectRunProfileManager, *moveFS, RunProfile, RunProfile) {
	t.Helper()
	root := t.TempDir()
	if err := os.Mkdir(filepath.Join(root, "frontend"), 0o755); err != nil {
		t.Fatal(err)
	}
	for file, data := range map[string]string{
		"go.mod":                "module example\ngo 1.21\n",
		"frontend/package.json": `{"scripts":{"dev":"vite"}}`,
	} {
		if err := os.WriteFile(filepath.Join(root, file), []byte(data), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	disk := &moveFS{OS: filesystem.NewOS()}
	m := openMoveProject(t, disk, root)
	p := RunProfile{ID: "custom", Name: "Preview", Type: ProfileTypeSingle, Command: "echo preview", WorkspaceID: "frontend"}
	if result, err := m.SaveProfile(p); err != nil || !result.Valid {
		t.Fatalf("seed profile: %+v, %v", result, err)
	}
	original := *findProfile(m.GetAllProfiles(), p.ID)
	edited := original
	edited.WorkspaceID = "project"
	edited.Name = "Moved preview"
	return m, disk, original, edited
}

func TestMoveDestinationFailureLeavesSourceAlone(t *testing.T) {
	m, disk, original, edited := moveFixture(t)
	disk.rename = func(_, to string) error {
		if to != filepath.Join(m.repoRoot, profilesFileName) {
			t.Fatalf("unexpected write to %s", to)
		}
		return fs.ErrPermission
	}

	if _, err := m.MoveProfile(original, edited); !errors.Is(err, fs.ErrPermission) {
		t.Fatalf("expected destination refusal, got %v", err)
	}
	reopened := openMoveProject(t, disk.OS, m.repoRoot)
	for _, manager := range []*ProjectRunProfileManager{m, reopened} {
		got := findProfile(manager.GetAllProfiles(), original.ID)
		if got == nil || got.WorkspaceID != original.WorkspaceID || got.Name != original.Name {
			t.Fatalf("source lost: %+v", got)
		}
	}
}

func readMoveFile(t *testing.T, root, rel string) []byte {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(root, rel, profilesFileName))
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

func TestMoveInterruptedAfterPublication(t *testing.T) {
	for _, scenario := range []string{"cleanup refused", "source changed"} {
		t.Run(scenario, func(t *testing.T) {
			changed := scenario == "source changed"
			m, disk, original, edited := moveFixture(t)
			source := filepath.Join(m.repoRoot, "frontend", profilesFileName)
			before := readMoveFile(t, m.repoRoot, "frontend")
			disk.rename = func(from, to string) error {
				if to == source {
					return fs.ErrPermission
				}
				if err := disk.OS.Rename(from, to); err != nil {
					return err
				}
				// Simulate a second writer just after destination publication.
				if !bytes.Equal(before, readMoveFile(t, m.repoRoot, "frontend")) {
					t.Fatal("source changed before publication")
				}
				if changed {
					before = bytes.Replace(before, []byte("echo preview"), []byte("echo newer"), 1)
					if err := os.WriteFile(source, before, 0o644); err != nil {
						t.Fatal(err)
					}
				}
				return nil
			}

			result, err := m.MoveProfile(original, edited)
			if err != nil || result.Validation.Valid || !strings.Contains(result.Incomplete, edited.Name) ||
				!strings.Contains(result.Incomplete, "frontend") || strings.Count(result.Incomplete, "run-profiles.json") < 2 {
				t.Fatalf("expected named incomplete move and both files: %+v, %v", result, err)
			}
			if changed && !strings.Contains(result.Incomplete, "changed on disk") {
				t.Fatalf("source was not rechecked: %s", result.Incomplete)
			}
			after := readMoveFile(t, m.repoRoot, "")
			if !bytes.Contains(after, []byte(edited.Name)) || !bytes.Equal(before, readMoveFile(t, m.repoRoot, "frontend")) {
				t.Fatal("lost a definition")
			}

			reopened := openMoveProject(t, disk.OS, m.repoRoot)
			for _, manager := range []*ProjectRunProfileManager{m, reopened} {
				snap := manager.Snapshot()
				if findProfile(snap.Profiles, edited.ID) != nil || findProfile(manager.GetAllProfiles(), edited.ID) != nil {
					t.Fatal("ambiguous ID still runnable")
				}
				for _, want := range []string{original.Name, edited.Name, original.ID, "frontend", "Reload"} {
					if !hasWarningContaining(snap.LoadWarnings, want) {
						t.Fatalf("missing %q in recovery notice: %v", want, snap.LoadWarnings)
					}
				}
				if err := manager.DeleteProfile(edited.ID); err == nil {
					t.Fatal("ambiguous deletion")
				}
				if res, err := manager.MoveProfile(original, edited); err == nil && res.Validation.Valid {
					t.Fatal("unsafe retry")
				}
				if res, err := manager.SaveProfile(edited); err == nil && res.Valid {
					t.Fatal("ambiguous save")
				}
			}
			if !bytes.Equal(before, readMoveFile(t, m.repoRoot, "frontend")) || !bytes.Equal(after, readMoveFile(t, m.repoRoot, "")) {
				t.Fatal("retry changed one of the copies")
			}

			// The user keeps both versions, assigning a new ID to the old copy.
			resolved := bytes.Replace(before, []byte(`"custom"`), []byte(`"backup"`), 1)
			if err := os.WriteFile(source, resolved, 0o644); err != nil {
				t.Fatal(err)
			}
			if err := reopened.Load(); err != nil {
				t.Fatal(err)
			}
			snap := reopened.Snapshot()
			if len(snap.LoadWarnings) != 0 || findProfile(snap.Profiles, "backup") == nil || findProfile(snap.Profiles, original.ID) == nil {
				t.Fatalf("both versions should be available after recovery: %+v", snap)
			}
			// A delayed retry must not overwrite the surviving destination
			// after the old ID has been reassigned during recovery.
			if res, err := reopened.MoveProfile(original, edited); err == nil && res.Validation.Valid {
				t.Fatal("accepted stale retry after recovery")
			}
			if !bytes.Equal(resolved, readMoveFile(t, m.repoRoot, "frontend")) || !bytes.Equal(after, readMoveFile(t, m.repoRoot, "")) {
				t.Fatal("stale retry touched a recovered definition")
			}
		})
	}
}

func TestMovePreservesReferencesAndPinsAcrossReload(t *testing.T) {
	m, disk, original, edited := moveFixture(t)
	detected := scopedDetectedID("frontend", "package.json", "dev")
	if err := m.PinProfile(detected); err != nil {
		t.Fatal(err)
	}
	pipeline := RunProfile{ID: "pipeline", Name: "Check", Type: ProfileTypeCompound, WorkspaceID: "frontend", Steps: []string{original.ID, detected, original.ID}}
	if res, err := m.SaveProfile(pipeline); err != nil || !res.Valid {
		t.Fatalf("save pipeline: %+v %v", res, err)
	}
	if res, err := m.MoveProfile(original, edited); err != nil || !res.Validation.Valid || res.Incomplete != "" {
		t.Fatalf("move: %+v %v", res, err)
	}
	reopened := openMoveProject(t, disk.OS, m.repoRoot)
	snap := reopened.Snapshot()
	got := findProfile(snap.Profiles, original.ID)
	if got == nil || got.WorkspaceID != edited.WorkspaceID || got.WorkspaceRelDir != "" || got.WorkingDir != "frontend" || got.Name != edited.Name {
		t.Fatalf("wrong definition: %+v", got)
	}
	if !slices.Contains(snap.PinnedProfileIDs, detected) || !slices.Equal(findProfile(snap.Profiles, pipeline.ID).Steps, pipeline.Steps) {
		t.Fatalf("pin or references lost: %+v", snap)
	}
	pin := *findProfile(snap.Profiles, detected)
	moved := pin
	moved.WorkspaceID = "project"
	if res, err := reopened.MoveProfile(pin, moved); err == nil && res.Validation.Valid {
		t.Fatal("move would expose the pinned ID twice")
	}
	if !slices.Contains(reopened.Snapshot().PinnedProfileIDs, detected) {
		t.Fatal("pin lost")
	}

	// Project and root:go are different owners sharing one physical file.
	writes := 0
	disk.rename = func(from, to string) error { writes++; return disk.OS.Rename(from, to) }
	sameStore := *got
	sameStore.WorkspaceID = "root:go"
	if res, err := m.MoveProfile(*got, sameStore); err != nil || !res.Validation.Valid || writes != 1 {
		t.Fatalf("same-store move: %+v %v, writes=%d", res, err, writes)
	}
	if p := findProfile(openMoveProject(t, disk.OS, m.repoRoot).GetAllProfiles(), got.ID); p == nil || p.WorkspaceID != "root:go" {
		t.Fatalf("same-store profile lost: %+v", p)
	}
}

func TestMoveWorkingDirectoryFromProject(t *testing.T) {
	for _, tc := range []struct{ dir, want string }{
		{"", "frontend"},
		{".", "."},
	} {
		t.Run("directory="+tc.dir, func(t *testing.T) {
			m, disk, _, _ := moveFixture(t)
			p := RunProfile{ID: "root-command", Name: "Root", Type: ProfileTypeSingle, Command: "pwd", WorkspaceID: "project", WorkingDir: tc.dir}
			if res, err := m.SaveProfile(p); err != nil || !res.Valid {
				t.Fatalf("seed: %+v %v", res, err)
			}
			original := *findProfile(m.GetAllProfiles(), p.ID)
			edited := original
			edited.WorkspaceID = "frontend"
			if res, err := m.MoveProfile(original, edited); err != nil || !res.Validation.Valid {
				t.Fatalf("move: %+v %v", res, err)
			}
			reopened := openMoveProject(t, disk.OS, m.repoRoot)
			if got := findProfile(reopened.GetAllProfiles(), p.ID); got == nil || got.WorkingDir != tc.want {
				t.Fatalf("reopened profile = %+v, want working directory %q", got, tc.want)
			}
		})
	}
}

func TestMoveSharedFileSyncFailures(t *testing.T) {
	m, disk, original, edited := moveFixture(t)
	if res, err := m.MoveProfile(original, edited); err != nil || !res.Validation.Valid {
		t.Fatalf("move to Project: %+v %v", res, err)
	}
	current := *findProfile(m.GetAllProfiles(), original.ID)
	target := current
	target.WorkspaceID = "root:go"
	before := readMoveFile(t, m.repoRoot, "")

	// Both owners share one file. A failed temp-file sync must leave it intact.
	disk.writeSync = func(string, []byte, fs.FileMode) error { return fs.ErrPermission }
	if res, err := m.MoveProfile(current, target); !errors.Is(err, fs.ErrPermission) || res.Validation.Valid || res.Incomplete != "" {
		t.Fatalf("refused write: %+v %v", res, err)
	}
	if !bytes.Equal(before, readMoveFile(t, m.repoRoot, "")) {
		t.Fatal("file changed before a successful sync")
	}

	// A failure after rename needs guidance for one published file.
	disk.writeSync = nil
	disk.syncDir = func(path string) error {
		if path == filepath.Join(m.repoRoot, ".firn") {
			return errors.New("directory sync failed")
		}
		return disk.OS.SyncDir(path)
	}
	res, err := m.MoveProfile(current, target)
	if err != nil || res.Validation.Valid || !strings.Contains(res.Incomplete, "directory sync failed") ||
		!strings.Contains(res.Incomplete, "Reload") || strings.Contains(res.Incomplete, "copies") {
		t.Fatalf("uncertain move: %+v %v", res, err)
	}
	snap := m.Snapshot()
	if findProfile(snap.Profiles, current.ID) != nil || len(snap.LoadWarnings) != 1 ||
		!strings.Contains(snap.LoadWarnings[0], current.Name) || strings.Count(snap.LoadWarnings[0], "run-profiles.json") != 1 {
		t.Fatalf("expected warning and blocked ID until Reload: %+v", snap)
	}
	disk.syncDir = nil
	if err := m.Load(); err != nil {
		t.Fatal(err)
	}
	snap = m.Snapshot()
	if got := findProfile(snap.Profiles, current.ID); got == nil || got.WorkspaceID != target.WorkspaceID || len(snap.LoadWarnings) != 0 {
		t.Fatalf("Reload did not recover published owner: %+v", snap)
	}
}

func TestMoveRejectsInvalidOrStaleEditsBeforePublication(t *testing.T) {
	m, disk, original, edited := moveFixture(t)
	disk.rename = func(_, to string) error { t.Fatalf("unexpected write: %s", to); return nil }
	for name, mutate := range map[string]func(*RunProfile, *RunProfile){
		"wrong source":        func(p, _ *RunProfile) { p.WorkspaceID = "project" },
		"missing source":      func(p, _ *RunProfile) { p.WorkspaceID = "missing" },
		"stale form":          func(p, _ *RunProfile) { p.Command = "echo obsolete" },
		"changed id":          func(_, p *RunProfile) { p.ID = "another" },
		"invalid command":     func(_, p *RunProfile) { p.Command = "" },
		"invalid destination": func(_, p *RunProfile) { p.WorkspaceID = "missing" },
		"changed type":        func(_, p *RunProfile) { p.Type = ProfileTypeCompound; p.Steps = []string{"other"} },
	} {
		t.Run(name, func(t *testing.T) {
			a, b := original, edited
			mutate(&a, &b)
			if result, err := m.MoveProfile(a, b); err == nil && (result.Validation.Valid || len(result.Validation.Errors) == 0) {
				t.Fatalf("not refused: %+v", result)
			}
		})
	}
}

func TestMoveChangedOnDisk(t *testing.T) {
	for _, dir := range []string{"frontend", ""} {
		t.Run("changed "+dir, func(t *testing.T) {
			m, disk, original, edited := moveFixture(t)
			path := filepath.Join(m.repoRoot, dir, profilesFileName)
			if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
				t.Fatal(err)
			}
			newer := bytes.Replace(readMoveFile(t, m.repoRoot, "frontend"), []byte("echo preview"), []byte("echo newer"), 1)
			if err := os.WriteFile(path, newer, 0o644); err != nil {
				t.Fatal(err)
			}
			disk.rename = func(_, to string) error { t.Fatalf("unexpected write: %s", to); return nil }
			if _, err := m.MoveProfile(original, edited); !errors.Is(err, ErrProfilesFileChanged) {
				t.Fatalf("got %v", err)
			}
			if err := m.Load(); err != nil {
				t.Fatal(err)
			}
			if r, err := m.MoveProfile(original, edited); err == nil && r.Validation.Valid {
				t.Fatal("stale move accepted after reload")
			}
			if !bytes.Equal(newer, readMoveFile(t, m.repoRoot, dir)) {
				t.Fatal("newer definition overwritten")
			}
		})
	}
}

func TestMoveKeepsSourceIfDestinationDisappears(t *testing.T) {
	m, disk, original, edited := moveFixture(t)
	disk.rename = func(from, to string) error {
		if to != filepath.Join(m.repoRoot, profilesFileName) {
			t.Fatalf("source removal after lost publication: %s", to)
		}
		if err := disk.OS.Rename(from, to); err != nil {
			return err
		}
		return os.Remove(to)
	}
	result, err := m.MoveProfile(original, edited)
	if err != nil || result.Validation.Valid || !strings.Contains(result.Incomplete, "changed on disk") {
		t.Fatalf("lost publication: %+v %v", result, err)
	}
	if warnings := m.Snapshot().LoadWarnings; hasWarningContaining(warnings, "Conflicting profiles") || !hasWarningContaining(warnings, "incomplete") {
		t.Errorf("must not claim that the missing destination exists: %v", warnings)
	}
	reopened := openMoveProject(t, disk.OS, m.repoRoot)
	if p := findProfile(reopened.GetAllProfiles(), original.ID); p == nil || p.WorkspaceID != original.WorkspaceID {
		t.Fatalf("lost source: %+v", p)
	}
}

func TestMoveChangesDuringStaging(t *testing.T) {
	for _, scenario := range []string{"new destination", "lost destination", "newer source"} {
		t.Run(scenario, func(t *testing.T) {
			m, disk, original, edited := moveFixture(t)
			dest := filepath.Join(m.repoRoot, profilesFileName)
			source := filepath.Join(m.repoRoot, "frontend", profilesFileName)
			wantSource := readMoveFile(t, m.repoRoot, "frontend")
			newer := bytes.Replace(wantSource, []byte("echo preview"), []byte("echo newer"), 1)
			// An external write can land after the initial guard, while the
			// sibling temp file is being written but before its rename.
			disk.afterWrite = func(tmp string) {
				var err error
				switch {
				case scenario == "new destination" && filepath.Dir(tmp) == filepath.Dir(dest):
					err = os.WriteFile(dest, newer, 0o644)
				case scenario == "lost destination" && filepath.Dir(tmp) == filepath.Dir(source):
					err = os.Remove(dest)
				case scenario == "newer source" && filepath.Dir(tmp) == filepath.Dir(source):
					wantSource = newer
					err = os.WriteFile(source, newer, 0o644)
				}
				if err != nil {
					t.Fatal(err)
				}
			}
			result, err := m.MoveProfile(original, edited)
			if scenario == "new destination" {
				if !errors.Is(err, ErrProfilesFileChanged) || !bytes.Equal(newer, readMoveFile(t, m.repoRoot, "")) {
					t.Fatalf("overwrote a new destination: %+v, %v", result, err)
				}
			} else if err != nil || result.Validation.Valid || !strings.Contains(result.Incomplete, "changed on disk") {
				t.Fatalf("reported success despite %s: %+v, %v", scenario, result, err)
			}
			if !bytes.Equal(wantSource, readMoveFile(t, m.repoRoot, "frontend")) {
				t.Fatal("source lost or overwritten")
			}
			reopened := openMoveProject(t, disk.OS, m.repoRoot)
			if scenario == "lost destination" {
				if findProfile(reopened.GetAllProfiles(), original.ID) == nil {
					t.Fatal("both copies lost")
				}
			} else if len(reopened.Snapshot().LoadWarnings) == 0 {
				t.Fatal("expected conflict after reopening")
			}
		})
	}
}

func TestMoveSnapshotUsesOnlyCurrentOwnerState(t *testing.T) {
	m, _, original, edited := moveFixture(t)
	if err := m.RecordRun(original.ID, 10); err != nil {
		t.Fatal(err)
	}
	if err := m.AdoptProfile(original.ID); err != nil {
		t.Fatal(err)
	}
	if result, err := m.MoveProfile(original, edited); err != nil || !result.Validation.Valid {
		t.Fatalf("move: %+v %v", result, err)
	}
	if err := m.RecordRun(original.ID, 20); err != nil {
		t.Fatal(err)
	}
	for _, phase := range []string{"before reload", "after reload"} {
		if phase == "after reload" {
			if err := m.Load(); err != nil {
				t.Fatal(err)
			}
		}
		if got := m.Snapshot().ProfileState[original.ID]; got.LastRunAt != 20 || got.Adopted {
			t.Errorf("%s: old workspace state leaked: %+v", phase, got)
		}
	}

	// Moving back must keep the newer recency and never resurrect the old adoption.
	current := *findProfile(m.GetAllProfiles(), original.ID)
	back := current
	back.WorkspaceID = "frontend"
	if result, err := m.MoveProfile(current, back); err != nil || !result.Validation.Valid {
		t.Fatalf("move back: %+v %v", result, err)
	}
	for _, phase := range []string{"back before reload", "back after reload"} {
		if phase == "back after reload" {
			if err := m.Load(); err != nil {
				t.Fatal(err)
			}
		}
		if got := m.Snapshot().ProfileState[original.ID]; got.LastRunAt != 20 || got.Adopted {
			t.Errorf("%s: stale source state resurrected: %+v", phase, got)
		}
	}
}

func TestSavedProfileCollidingWithOtherWorkspaceDetectedIDIsConflicted(t *testing.T) {
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, ".firn"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(root, "frontend"), 0o755); err != nil {
		t.Fatal(err)
	}
	detectedID := scopedDetectedID("frontend", "package.json", "dev")
	for file, data := range map[string]string{
		"go.mod":                "module example\ngo 1.21\n",
		"frontend/package.json": `{"scripts":{"dev":"vite"}}`,
		".firn/run-profiles.json": `{"version":3,"profiles":[
			{"id":"` + detectedID + `","name":"Saved dev","type":"single","source":"user","command":"echo saved","workspaceId":"project"},
			{"id":"pipe","name":"Pipe","type":"compound","source":"user","steps":["` + detectedID + `"],"workspaceId":"project"}
		]}`,
	} {
		if err := os.WriteFile(filepath.Join(root, file), []byte(data), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	m := openMoveProject(t, filesystem.NewOS(), root)
	snap := m.Snapshot()
	if findProfile(snap.Profiles, detectedID) != nil || findProfile(m.GetAllProfiles(), detectedID) != nil {
		t.Fatalf("colliding saved/detected ID should be withheld, got %+v", snap.Profiles)
	}
	if !hasWarningContaining(snap.LoadWarnings, detectedID) {
		t.Fatalf("expected conflict warning for %s, got %v", detectedID, snap.LoadWarnings)
	}
	if _, err := ResolveSteps(*findProfile(snap.Profiles, "pipe"), snap.Profiles); err == nil {
		t.Fatal("pipeline should not resolve conflicting ID")
	}
	if err := m.PinProfile(detectedID); err == nil {
		t.Fatal("PinProfile must refuse colliding ID")
	}
	if _, err := os.Stat(filepath.Join(root, "frontend", profilesFileName)); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("PinProfile created duplicate file: %v", err)
	}
	if err := m.DeleteProfile(detectedID); err == nil {
		t.Fatal("DeleteProfile must refuse colliding ID")
	}
	if err := m.AdoptProfile(detectedID); err == nil {
		t.Fatal("AdoptProfile must refuse colliding ID")
	}

	// Removing the conflicting detected script clears the conflict on file change.
	pkgPath := filepath.Join(root, "frontend", "package.json")
	if err := os.WriteFile(pkgPath, []byte(`{"scripts":{}}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if !m.HandleFileChange(pkgPath) {
		t.Fatal("expected HandleFileChange to re-detect")
	}
	if findProfile(m.GetAllProfiles(), detectedID) == nil || len(m.Snapshot().LoadWarnings) != 0 {
		t.Fatalf("conflict should clear when detected script disappears: %+v", m.Snapshot())
	}

	// Re-adding the script re-triggers the conflict live via HandleFileChange.
	if err := os.WriteFile(pkgPath, []byte(`{"scripts":{"dev":"vite"}}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if !m.HandleFileChange(pkgPath) {
		t.Fatal("expected HandleFileChange to re-detect")
	}
	if findProfile(m.GetAllProfiles(), detectedID) != nil || !hasWarningContaining(m.Snapshot().LoadWarnings, detectedID) {
		t.Fatalf("conflict should trigger on live manifest change: %+v", m.Snapshot())
	}
}

func TestMoveForeignWorkspaceMetadataProfileFromNestedStore(t *testing.T) {
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, "frontend", ".firn"), 0o755); err != nil {
		t.Fatal(err)
	}
	for file, data := range map[string]string{
		"go.mod":                "module example\ngo 1.21\n",
		"frontend/package.json": `{"scripts":{"dev":"vite"}}`,
		"frontend/.firn/run-profiles.json": `{"version":3,"profiles":[
			{"id":"as-project","name":"Standalone project","type":"single","source":"user","command":"echo p","workspaceId":"project","workspaceName":"Project"},
			{"id":"as-root-node","name":"Standalone node","type":"single","source":"user","command":"echo n","workspaceId":"root:node","workspaceName":"Node"}
		]}`,
	} {
		if err := os.WriteFile(filepath.Join(root, file), []byte(data), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	disk := &moveFS{OS: filesystem.NewOS()}
	m := openMoveProject(t, disk, root)

	// Reassigning a standalone root:node profile to its containing frontend unit takes one write.
	writes := 0
	disk.rename = func(from, to string) error { writes++; return disk.OS.Rename(from, to) }
	origNode := *findProfile(m.GetAllProfiles(), "as-root-node")
	editNode := origNode
	editNode.WorkspaceID = "frontend"
	if res, err := m.MoveProfile(origNode, editNode); err != nil || !res.Validation.Valid || writes != 1 {
		t.Fatalf("reassign foreign root:node to frontend: %+v %v writes=%d", res, err, writes)
	}

	// Moving a standalone "project" profile out of frontend into root publishes to root and removes from frontend.
	disk.rename = nil
	origProj := *findProfile(m.GetAllProfiles(), "as-project")
	editProj := origProj
	editProj.WorkspaceID = "project"
	if res, err := m.MoveProfile(origProj, editProj); err != nil || !res.Validation.Valid || res.Incomplete != "" {
		t.Fatalf("move foreign project out of frontend: %+v %v", res, err)
	}
	reopened := openMoveProject(t, disk.OS, root)
	if len(reopened.Snapshot().LoadWarnings) != 0 {
		t.Fatalf("unexpected warnings after moving foreign profiles: %v", reopened.Snapshot().LoadWarnings)
	}
	if !bytes.Contains(readMoveFile(t, root, ""), []byte(`"as-project"`)) ||
		bytes.Contains(readMoveFile(t, root, "frontend"), []byte(`"as-project"`)) {
		t.Fatal("as-project not moved cleanly from frontend to root")
	}
	gotNode := findProfile(reopened.GetAllProfiles(), "as-root-node")
	if gotNode == nil || gotNode.WorkspaceID != "frontend" || gotNode.WorkspaceRelDir != "frontend" {
		t.Fatalf("as-root-node not updated cleanly: %+v", gotNode)
	}
}

func TestMoveSyncsDestinationBeforeDeletingSource(t *testing.T) {
	t.Run("sync order including new firn parent", func(t *testing.T) {
		m, disk, original, edited := moveFixture(t)
		destFile := filepath.Join(m.repoRoot, profilesFileName)
		destDir := filepath.Dir(destFile)
		srcFile := filepath.Join(m.repoRoot, "frontend", profilesFileName)
		var events []string
		disk.writeSync = func(path string, data []byte, perm fs.FileMode) error {
			if filepath.Dir(path) == destDir {
				events = append(events, "dest-write-sync")
			}
			return disk.OS.WriteFileSync(path, data, perm)
		}
		disk.rename = func(from, to string) error {
			switch to {
			case destFile:
				events = append(events, "dest-rename")
			case srcFile:
				events = append(events, "src-rename")
			}
			return disk.OS.Rename(from, to)
		}
		disk.syncDir = func(path string) error {
			switch path {
			case m.repoRoot:
				events = append(events, "dest-parent-sync-dir")
			case destDir:
				events = append(events, "dest-sync-dir")
			}
			return disk.OS.SyncDir(path)
		}
		if res, err := m.MoveProfile(original, edited); err != nil || !res.Validation.Valid {
			t.Fatalf("move: %+v %v", res, err)
		}
		want := []string{"dest-parent-sync-dir", "dest-write-sync", "dest-rename", "dest-sync-dir", "src-rename"}
		if !slices.Equal(events, want) {
			t.Fatalf("durability order = %v, want %v", events, want)
		}
	})

	t.Run("new firn parent sync failure refuses before publication", func(t *testing.T) {
		m, disk, original, edited := moveFixture(t)
		srcBefore := readMoveFile(t, m.repoRoot, "frontend")
		disk.syncDir = func(path string) error {
			if path == m.repoRoot {
				return errors.New("parent dir sync io error")
			}
			return disk.OS.SyncDir(path)
		}
		for _, step := range []string{"first attempt", "retry", "retry after Reload"} {
			if step == "retry after Reload" {
				if err := m.Load(); err != nil {
					t.Fatal(err)
				}
			}
			if res, err := m.MoveProfile(original, edited); err == nil || res.Validation.Valid {
				t.Fatalf("%s: accepted a move while syncing the parent still fails: %+v, %v", step, res, err)
			}
			if _, err := os.Stat(filepath.Join(m.repoRoot, profilesFileName)); !errors.Is(err, fs.ErrNotExist) {
				t.Fatalf("%s: destination should not be published after parent sync failure: %v", step, err)
			}
			if !bytes.Equal(srcBefore, readMoveFile(t, m.repoRoot, "frontend")) {
				t.Fatalf("%s: source changed after parent sync refusal", step)
			}
		}

		disk.syncDir = nil
		if res, err := m.MoveProfile(original, edited); err != nil || !res.Validation.Valid {
			t.Fatalf("retry after parent sync recovered: %+v, %v", res, err)
		}
	})

	t.Run("uncertain destination sync keeps source", func(t *testing.T) {
		m, disk, original, edited := moveFixture(t)
		srcBefore := readMoveFile(t, m.repoRoot, "frontend")
		destDir := filepath.Dir(filepath.Join(m.repoRoot, profilesFileName))
		disk.syncDir = func(path string) error {
			if path == destDir {
				return errors.New("dir sync io error")
			}
			return disk.OS.SyncDir(path)
		}
		res, err := m.MoveProfile(original, edited)
		if err != nil || res.Validation.Valid || res.Incomplete == "" {
			t.Fatalf("expected incomplete move on SyncDir failure, got %+v %v", res, err)
		}
		if !bytes.Equal(srcBefore, readMoveFile(t, m.repoRoot, "frontend")) {
			t.Fatal("source was removed despite uncertain destination durability")
		}
		if findProfile(m.GetAllProfiles(), original.ID) != nil {
			t.Fatal("conflicted ID still exposed after uncertain sync")
		}
	})
}

func TestReloadWithMalformedConflictingFileKeepsConflictBlocked(t *testing.T) {
	m, disk, original, edited := moveFixture(t)
	source := filepath.Join(m.repoRoot, "frontend", profilesFileName)
	disk.rename = func(from, to string) error {
		if to == source {
			return fs.ErrPermission
		}
		return disk.OS.Rename(from, to)
	}
	res, err := m.MoveProfile(original, edited)
	if err != nil || res.Incomplete == "" {
		t.Fatalf("expected partial move, got %+v %v", res, err)
	}
	disk.rename = nil

	// User accidentally introduces malformed JSON in frontend while reconciling.
	broken := []byte(`{"version":3,"profiles":[broken`)
	if err := os.WriteFile(source, broken, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := m.Load(); err != nil {
		t.Fatal(err)
	}
	if findProfile(m.GetAllProfiles(), original.ID) != nil {
		t.Fatal("conflicting ID unblocked while other file is malformed")
	}
	if !hasWarningContaining(m.Snapshot().LoadWarnings, "remains unavailable") {
		t.Fatalf("expected unreconciled conflict warning, got %v", m.Snapshot().LoadWarnings)
	}
	if !bytes.Equal(broken, readMoveFile(t, m.repoRoot, "frontend")) {
		t.Fatal("malformed file was modified")
	}

	// Fixing the malformed file without the duplicate copy unblocks the surviving profile.
	if err := os.WriteFile(source, []byte(`{"version":3,"profiles":[]}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := m.Load(); err != nil {
		t.Fatal(err)
	}
	snap := m.Snapshot()
	if len(snap.LoadWarnings) != 0 || findProfile(snap.Profiles, original.ID) == nil {
		t.Fatalf("expected clean recovery after fixing file: %+v", snap)
	}
}

func TestSameFileDuplicateIDWarningUsesSingleFileWording(t *testing.T) {
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, ".firn"), 0o755); err != nil {
		t.Fatal(err)
	}
	raw := `{"version":3,"profiles":[
		{"id":"dup","name":"First","type":"single","source":"user","command":"echo 1","workspaceId":"project"},
		{"id":"dup","name":"Second","type":"single","source":"user","command":"echo 2","workspaceId":"project"}
	]}`
	if err := os.WriteFile(filepath.Join(root, profilesFileName), []byte(raw), 0o644); err != nil {
		t.Fatal(err)
	}
	m := openMoveProject(t, filesystem.NewOS(), root)
	snap := m.Snapshot()
	if findProfile(snap.Profiles, "dup") != nil {
		t.Fatal("duplicate ID in same file should be blocked")
	}
	if !hasWarningContaining(snap.LoadWarnings, "Back up the file") || hasWarningContaining(snap.LoadWarnings, "Back up both files") {
		t.Fatalf("unexpected same-file duplicate warning: %v", snap.LoadWarnings)
	}
}

func TestUnpinRecomputesConflictsOnManifestChange(t *testing.T) {
	for _, tc := range []struct {
		name     string
		manifest string
		wantErr  error
	}{
		{
			name:     "successful unpin",
			manifest: `{"scripts":{"dev":"vite","build":"vite build"}}`,
		},
		{
			name:     "refused unpin",
			manifest: `{"scripts":{"build":"vite build"}}`,
			wantErr:  ErrUnpinUnavailable,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			m, _, _, _ := moveFixture(t)
			dev := scopedDetectedID("frontend", "package.json", "dev")
			if err := m.PinProfile(dev); err != nil {
				t.Fatal(err)
			}
			buildID := scopedDetectedID("frontend", "package.json", "build")
			savedBuild := RunProfile{ID: buildID, Name: "Saved build", Type: ProfileTypeSingle, Command: "echo saved", WorkspaceID: "project"}
			if res, err := m.SaveProfile(savedBuild); err != nil || !res.Valid {
				t.Fatalf("save build: %+v %v", res, err)
			}
			pipe := RunProfile{ID: "pipe", Name: "Pipe", Type: ProfileTypeCompound, Steps: []string{buildID}, WorkspaceID: "project"}
			if res, err := m.SaveProfile(pipe); err != nil || !res.Valid {
				t.Fatalf("save pipe: %+v %v", res, err)
			}
			if err := os.WriteFile(filepath.Join(m.repoRoot, "frontend", "package.json"), []byte(tc.manifest), 0o644); err != nil {
				t.Fatal(err)
			}

			err := m.UnpinProfile(dev)
			if tc.wantErr != nil {
				if !errors.Is(err, tc.wantErr) {
					t.Fatalf("UnpinProfile = %v, want %v", err, tc.wantErr)
				}
			} else if err != nil {
				t.Fatalf("UnpinProfile: %v", err)
			}

			snap := m.Snapshot()
			if findProfile(snap.Profiles, buildID) != nil || !hasWarningContaining(snap.LoadWarnings, buildID) {
				t.Fatalf("build conflict not enforced after unpin: profiles=%+v warnings=%v", snap.Profiles, snap.LoadWarnings)
			}
			if _, err := ResolveSteps(*findProfile(snap.Profiles, "pipe"), snap.Profiles); err == nil {
				t.Fatal("pipeline resolved conflicting build ID")
			}
			if err := m.DeleteProfile(buildID); err == nil {
				t.Fatal("DeleteProfile accepted conflicting build ID")
			}
			if err := m.PinProfile(buildID); err == nil {
				t.Fatal("PinProfile accepted conflicting build ID")
			}
		})
	}
}

func TestConsecutiveIncompleteReloadsKeepConflictBlocked(t *testing.T) {
	m, disk, original, edited := moveFixture(t)
	src := filepath.Join(m.repoRoot, "frontend", profilesFileName)
	dest := filepath.Join(m.repoRoot, profilesFileName)
	disk.rename = func(from, to string) error {
		if to == src {
			return fs.ErrPermission
		}
		return disk.OS.Rename(from, to)
	}
	if res, err := m.MoveProfile(original, edited); err != nil || res.Incomplete == "" {
		t.Fatalf("expected partial move, got %+v %v", res, err)
	}
	disk.rename = nil
	destData, err := os.ReadFile(dest)
	if err != nil {
		t.Fatal(err)
	}

	// Reload 1: both files malformed.
	for _, p := range []string{src, dest} {
		if err := os.WriteFile(p, []byte("{"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if err := m.Load(); err != nil {
		t.Fatal(err)
	}

	// Reload 2: destination repaired, source still malformed.
	if err := os.WriteFile(dest, destData, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := m.Load(); err != nil {
		t.Fatal(err)
	}
	if findProfile(m.GetAllProfiles(), original.ID) != nil {
		t.Fatalf("conflicted ID %q exposed while source still malformed", original.ID)
	}
	if !hasWarningContaining(m.Snapshot().LoadWarnings, "remains unavailable") {
		t.Fatalf("expected unreconciled conflict warning, got %v", m.Snapshot().LoadWarnings)
	}

	// Reload 3: source repaired without the duplicate ID restores clean state.
	if err := os.WriteFile(src, []byte(`{"version":3,"profiles":[]}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := m.Load(); err != nil {
		t.Fatal(err)
	}
	snap := m.Snapshot()
	if len(snap.LoadWarnings) != 0 || findProfile(snap.Profiles, original.ID) == nil {
		t.Fatalf("expected clean recovery after repairing both files: %+v", snap)
	}
}

func TestMoveRecencyTransferFailureRetainsSourceTimestamp(t *testing.T) {
	m, disk, original, edited := moveFixture(t)
	if err := m.RecordRun(original.ID, 123); err != nil {
		t.Fatal(err)
	}
	destRecency := filepath.Join(m.repoRoot, recencyFileName)
	disk.rename = func(from, to string) error {
		if to == destRecency {
			return fs.ErrPermission
		}
		return disk.OS.Rename(from, to)
	}

	res, err := m.MoveProfile(original, edited)
	if err != nil || !res.Validation.Valid || res.Incomplete != "" {
		t.Fatalf("move should succeed for profile definition: %+v %v", res, err)
	}
	if got := findProfile(m.GetAllProfiles(), original.ID); got == nil || got.WorkspaceID != "project" {
		t.Fatalf("moved profile definition missing: %+v", got)
	}
	if !hasWarningContaining(m.Snapshot().LoadWarnings, recencyFileName) {
		t.Fatalf("expected warning naming recency sidecar failure, got %v", m.Snapshot().LoadWarnings)
	}
	if got := m.units["frontend"].store.lastRunAt(original.ID); got != 123 {
		t.Fatalf("source timestamp lost on dest recency refusal: got %d, want 123", got)
	}

	// Reload must retain the untransferred timestamp while the destination refuses writes.
	if err := m.Load(); err != nil {
		t.Fatal(err)
	}
	if got := m.units["frontend"].store.lastRunAt(original.ID); got != 123 {
		t.Fatalf("Reload pruned untransferred source timestamp: got %d, want 123", got)
	}
	if !hasWarningContaining(m.Snapshot().LoadWarnings, recencyFileName) {
		t.Fatal("Reload cleared the warning before the transfer succeeded")
	}

	// Moving back to frontend reuses the retained timestamp.
	disk.rename = nil
	current := *findProfile(m.GetAllProfiles(), original.ID)
	back := current
	back.WorkspaceID = "frontend"
	if res, err := m.MoveProfile(current, back); err != nil || !res.Validation.Valid {
		t.Fatalf("move back: %+v %v", res, err)
	}
	if got := m.Snapshot().ProfileState[original.ID].LastRunAt; got != 123 {
		t.Fatalf("retained timestamp missing after move back: got %d, want 123", got)
	}
}

func TestMoveRecencyWaitsForOneReadableOwner(t *testing.T) {
	m, _, original, _ := moveFixture(t)
	// Simulate a transfer left behind in Project after moving to Frontend.
	if err := m.units[""].store.RecordRun(original.ID, 20); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(m.repoRoot, "frontend", profilesFileName)
	saved := readMoveFile(t, m.repoRoot, "frontend")
	for _, content := range [][]byte{
		[]byte(`{"version":3,"profiles":[broken`),
		[]byte(`{"version":3,"profiles":[{"id":"custom"},{"id":"custom"}]}`),
	} {
		if err := os.WriteFile(path, content, 0o644); err != nil {
			t.Fatal(err)
		}
		if err := m.Load(); err != nil {
			t.Fatal(err)
		}
		if m.units[""].store.lastRunAt(original.ID) != 20 || m.units["frontend"].store.lastRunAt(original.ID) != 0 {
			t.Fatalf("transferred or pruned time without one readable owner: %s", content)
		}
	}
	if err := os.WriteFile(path, saved, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := m.Load(); err != nil {
		t.Fatal(err)
	}
	if m.units["frontend"].store.lastRunAt(original.ID) != 20 || m.units[""].store.lastRunAt(original.ID) != 0 {
		t.Fatal("did not recover the timestamp after repairing the owner")
	}
}

func TestMoveRecencyRoundTripWithStaleDestination(t *testing.T) {
	m, disk, original, edited := moveFixture(t)
	if err := m.RecordRun(original.ID, 10); err != nil {
		t.Fatal(err)
	}
	// Refuse cleanup on the way out, then refuse the newer time on the way back.
	stalePath := filepath.Join(m.repoRoot, "frontend", recencyFileName)
	disk.rename = func(from, to string) error {
		if to == stalePath {
			return fs.ErrPermission
		}
		return disk.OS.Rename(from, to)
	}
	if res, err := m.MoveProfile(original, edited); err != nil || !res.Validation.Valid {
		t.Fatalf("move out: %+v %v", res, err)
	}
	if err := m.RecordRun(original.ID, 20); err != nil {
		t.Fatal(err)
	}
	current := *findProfile(m.GetAllProfiles(), original.ID)
	back := current
	back.WorkspaceID = original.WorkspaceID
	if res, err := m.MoveProfile(current, back); err != nil || !res.Validation.Valid {
		t.Fatalf("move back: %+v %v", res, err)
	}

	if snap := m.Snapshot(); snap.ProfileState[original.ID].LastRunAt != 20 || !hasWarningContaining(snap.LoadWarnings, recencyFileName) {
		t.Fatalf("stale time immediately after move: %+v", snap)
	}

	// A fresh manager has no in-memory knowledge of the failed writes.
	m = openMoveProject(t, disk, m.repoRoot)
	if got := m.units[""].store.lastRunAt(original.ID); got != 20 {
		t.Fatalf("lost newer timestamp on reopen: got %d", got)
	}
	if snap := m.Snapshot(); snap.ProfileState[original.ID].LastRunAt != 20 || !hasWarningContaining(snap.LoadWarnings, recencyFileName) {
		t.Fatalf("expected newest time and a transfer warning: %+v", snap)
	}

	disk.rename = nil
	if err := m.Load(); err != nil {
		t.Fatal(err)
	}
	m = openMoveProject(t, disk.OS, m.repoRoot)
	if m.units["frontend"].store.lastRunAt(original.ID) != 20 || m.units[""].store.lastRunAt(original.ID) != 0 ||
		len(m.Snapshot().LoadWarnings) != 0 {
		t.Fatalf("newer time not transferred and cleaned up: %+v", m.Snapshot())
	}
}
