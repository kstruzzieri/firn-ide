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
}
