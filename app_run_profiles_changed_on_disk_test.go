package main

import (
	"bytes"
	"errors"
	"firn/internal/filesystem"
	"firn/internal/runprofile"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

// Issue #397: a write refused because run-profiles.json changed on disk names
// Reload as the remedy, and the panel draws Reload only while the snapshot
// carries a load warning. So the refusal itself must emit that snapshot; a
// failed write otherwise emits nothing.

const changedOtherBranch = `{
  "version": 3,
  "profiles": [
    {"id": "other-branch", "name": "Other branch", "type": "single", "source": "user", "command": "echo other"}
  ]
}
`

func TestIssue397RefusedWriteEmitsSnapshotWithReloadNotice(t *testing.T) {
	detectedID := func(t *testing.T, app *App) string {
		t.Helper()
		for _, p := range app.GetAllRunProfiles() {
			if p.Source == runprofile.ProfileSourceDetected {
				return p.ID
			}
		}
		t.Fatal("fixture detected no profiles")
		return ""
	}
	actions := []struct {
		name string
		run  func(t *testing.T, app *App) error
	}{
		{"SaveRunProfile", func(t *testing.T, app *App) error {
			_, err := app.SaveRunProfile(reloadUserProfile(app))
			return err
		}},
		{"DeleteRunProfile", func(t *testing.T, app *App) error { return app.DeleteRunProfile("keep-a") }},
		{"PinRunProfile", func(t *testing.T, app *App) error { return app.PinRunProfile(detectedID(t, app)) }},
	}
	for _, a := range actions {
		t.Run(a.name, func(t *testing.T) {
			root := t.TempDir()
			if err := os.WriteFile(filepath.Join(root, "package.json"), []byte(`{"scripts":{"dev":"vite","test":"jest"}}`), 0o644); err != nil {
				t.Fatal(err)
			}
			if err := os.MkdirAll(filepath.Join(root, ".firn"), 0o755); err != nil {
				t.Fatal(err)
			}
			path := filepath.Join(root, ".firn", "run-profiles.json")
			if err := os.WriteFile(path, []byte(reloadSavedProfiles), 0o644); err != nil {
				t.Fatal(err)
			}
			app := NewApp()
			app.osFS = filesystem.NewOS()
			var snaps []runprofile.RunProfilesSnapshot
			app.emitFn = func(event string, data any) {
				if snap, ok := data.(runprofile.RunProfilesSnapshot); ok && event == "runprofiles:changed" {
					snaps = append(snaps, snap)
				}
			}
			if err := app.LoadRunProfiles(root); err != nil {
				t.Fatalf("LoadRunProfiles: %v", err)
			}
			if err := os.WriteFile(path, []byte(changedOtherBranch), 0o644); err != nil {
				t.Fatal(err)
			}
			snaps = nil

			err := a.run(t, app)

			if err == nil {
				t.Fatalf("%s must refuse after the profiles file changed on disk", a.name)
			}
			if got, _ := os.ReadFile(path); !bytes.Equal(got, []byte(changedOtherBranch)) {
				t.Fatalf("%s rewrote the changed file:\n%s", a.name, got)
			}
			if len(snaps) != 1 {
				t.Fatalf("want one runprofiles:changed snapshot from the refusal, got %d", len(snaps))
			}
			w := snaps[0].LoadWarnings
			if len(w) != 1 || !strings.Contains(w[0], "changed on disk") || !strings.Contains(w[0], "Reload in the Run Profiles panel") {
				t.Fatalf("the emitted snapshot must carry the change notice, got %q", w)
			}
		})
	}
}

// A failed write that latches nothing still emits nothing: the snapshot is
// unchanged, and re-applying it would be noise.
func TestIssue397OrdinaryWriteFailureEmitsNoSnapshot(t *testing.T) {
	app, _, got := reloadApp(t)
	got.events, got.snaps = nil, nil
	if err := app.DeleteRunProfile("no-such-profile"); err == nil {
		t.Fatal("deleting an unknown profile must fail")
	}
	if len(got.events) != 0 {
		t.Fatalf("an ordinary failure must not emit, got %v", got.events)
	}
}

// Do not deliver a watcher event between the edit and Unpin. The saved
// profile is the only remaining definition during this window.
func TestUnpinRechecksManifestBeforeWatcherRefresh(t *testing.T) {
	root := t.TempDir()
	manifest := filepath.Join(root, "package.json")
	write := func(text string) {
		t.Helper()
		if err := os.WriteFile(manifest, []byte(text), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write(`{"scripts":{"dev":"vite"}}`)
	app := NewApp()
	var snapshot runprofile.RunProfilesSnapshot
	app.emitFn = func(event string, data any) {
		if event == "runprofiles:changed" {
			snapshot = data.(runprofile.RunProfilesSnapshot)
		}
	}
	if err := app.LoadRunProfiles(root); err != nil {
		t.Fatal(err)
	}
	profiles := app.GetAllRunProfiles()
	if len(profiles) != 1 {
		t.Fatalf("unexpected profiles: %v", profiles)
	}
	p := profiles[0]
	if err := app.PinRunProfile(p.ID); err != nil {
		t.Fatal(err)
	}
	p.Command = "npm run dev -- --port 8592"
	if result, err := app.SaveRunProfile(p); err != nil || !result.Valid {
		t.Fatalf("edit: %v, %v", result, err)
	}
	if !slices.Contains(snapshot.PinnedProfileIDs, p.ID) {
		t.Fatal("missing Unpin for a valid pin")
	}
	path := filepath.Join(root, ".firn", "run-profiles.json")
	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	for _, manifestText := range []string{`{"scripts":{}}`, `{"scripts":`} {
		write(manifestText)
		snapshot = runprofile.RunProfilesSnapshot{}
		if err := app.UnpinRunProfile(p.ID); !errors.Is(err, runprofile.ErrUnpinUnavailable) {
			t.Fatalf("unpin: %v", err)
		}
		if len(snapshot.PinnedProfileIDs) != 0 || len(snapshot.Profiles) != 1 || snapshot.Profiles[0].Command != p.Command {
			t.Fatalf("want only the saved copy without Unpin, got %+v", snapshot)
		}
		after, err := os.ReadFile(path)
		if err != nil || !bytes.Equal(before, after) {
			t.Fatalf("unpin changed the saved profile: %v", err)
		}
	}
	write(`{"scripts":{"dev":"vite"}}`)
	if err := app.UnpinRunProfile(p.ID); err != nil {
		t.Fatal(err)
	}
	if len(snapshot.Profiles) != 1 || snapshot.Profiles[0].Source != runprofile.ProfileSourceDetected || len(snapshot.PinnedProfileIDs) != 0 {
		t.Fatalf("expected detected profile after unpin, got %+v", snapshot)
	}
}

// Issue #681: if the run-recency sidecar becomes unreadable or is upgraded by
// a newer Firn after Load, RecordRun latches a refusal whose remedy names
// Reload. recordRunProfile must emit that snapshot so the panel shows Reload.
func TestIssue681RefusedRecencyAfterLoadEmitsSnapshotWithReloadNotice(t *testing.T) {
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "package.json"), []byte(`{"scripts":{"dev":"vite"}}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(root, ".firn"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, ".firn", "run-profiles.json"), []byte(reloadSavedProfiles), 0o644); err != nil {
		t.Fatal(err)
	}

	app := NewApp()
	app.osFS = filesystem.NewOS()
	var snaps []runprofile.RunProfilesSnapshot
	app.emitFn = func(event string, data any) {
		if snap, ok := data.(runprofile.RunProfilesSnapshot); ok && event == "runprofiles:changed" {
			snaps = append(snaps, snap)
		}
	}
	if err := app.LoadRunProfiles(root); err != nil {
		t.Fatalf("LoadRunProfiles: %v", err)
	}

	rpath := filepath.Join(root, ".firn", "run-recency.json")
	future := []byte(`{"version":2,"recency":{"keep-a":5},"future":true}`)
	if err := os.WriteFile(rpath, future, 0o644); err != nil {
		t.Fatal(err)
	}
	snaps = nil

	app.recordRunProfile("keep-a", 99)

	if got, _ := os.ReadFile(rpath); !bytes.Equal(got, future) {
		t.Fatalf("recordRunProfile rewrote the v2 sidecar:\n%s", got)
	}
	if len(snaps) != 1 {
		t.Fatalf("want one runprofiles:changed snapshot from the recency refusal, got %d", len(snaps))
	}
	w := snaps[0].LoadWarnings
	if len(w) != 1 || !strings.Contains(w[0], "newer Firn") || !strings.Contains(w[0], "Reload in the Run Profiles panel") {
		t.Fatalf("emitted snapshot must carry the newer-sidecar Reload notice, got %q", w)
	}

	if err := os.WriteFile(rpath, []byte(`{"version":1,"recency":{"keep-a":5}}`), 0o644); err != nil {
		t.Fatal(err)
	}
	snaps = nil
	reloaded, err := app.ReloadRunProfiles()
	if err != nil {
		t.Fatalf("ReloadRunProfiles: %v", err)
	}
	if len(reloaded.LoadWarnings) != 0 {
		t.Fatalf("ReloadRunProfiles after repair left warnings: %q", reloaded.LoadWarnings)
	}
	app.recordRunProfile("keep-a", 100)
	if len(snaps) < 2 {
		t.Fatalf("want reload + record snapshots, got %d", len(snaps))
	}
	if got := snaps[len(snaps)-1].ProfileState["keep-a"].LastRunAt; got != 100 {
		t.Fatalf("LastRunAt after repair and reload = %d, want 100", got)
	}
}
