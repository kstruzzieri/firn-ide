package main

import (
	"encoding/json"
	"firn/internal/ai"
	"firn/internal/filesystem"
	"firn/internal/runprofile"
	"os"
	"path/filepath"
	"testing"
)

func writePackageJSON(t *testing.T, root, dependencies string) {
	t.Helper()
	data := `{"scripts":{"dev":"run"},"dependencies":{` + dependencies + `}}`
	if err := os.WriteFile(filepath.Join(root, "package.json"), []byte(data), 0o644); err != nil {
		t.Fatal(err)
	}
}

// Reload detects workspaces again. The snapshot has to carry what it found, or
// the frontend keeps the list from when the folder opened and scopes the panel
// with it. Read as JSON, because that is what crosses the boundary.
func TestReloadRunProfilesSnapshotCarriesTheDetectedWorkspaces(t *testing.T) {
	root := t.TempDir()
	writePackageJSON(t, root, "")
	app := NewApp()
	app.osFS = filesystem.NewOS()
	var emitted any
	app.emitFn = func(_ string, data any) { emitted = data }
	if err := app.LoadRunProfiles(root); err != nil {
		t.Fatalf("LoadRunProfiles: %v", err)
	}

	writePackageJSON(t, root, `"react":"^19.0.0"`)
	returned, err := app.ReloadRunProfiles()
	if err != nil {
		t.Fatalf("ReloadRunProfiles: %v", err)
	}

	for name, snap := range map[string]any{"emitted": emitted, "returned": returned} {
		data, err := json.Marshal(snap)
		if err != nil {
			t.Fatal(err)
		}
		var wire struct {
			Profiles []struct {
				WorkspaceID string `json:"workspaceId"`
			} `json:"profiles"`
			Workspaces []struct {
				ID   string `json:"id"`
				Type string `json:"type"`
			} `json:"workspaces"`
		}
		if err := json.Unmarshal(data, &wire); err != nil {
			t.Fatal(err)
		}
		if len(wire.Workspaces) != 2 || wire.Workspaces[0].Type != "project" || wire.Workspaces[1].Type != "frontend" {
			t.Fatalf("%s: workspaces = %+v, want project then the Frontend root", name, wire.Workspaces)
		}
		if len(wire.Profiles) == 0 || wire.Profiles[0].WorkspaceID != wire.Workspaces[1].ID {
			t.Errorf("%s: profiles = %+v, want them in %s", name, wire.Profiles, wire.Workspaces[1].ID)
		}
	}
}

func TestGetRunProfilesSnapshotWithoutWorkspaceHasAnEmptyWorkspaceList(t *testing.T) {
	if got := (&App{}).GetRunProfilesSnapshot().Workspaces; got == nil || len(got) != 0 {
		t.Errorf("Workspaces = %#v, want an empty, non-nil list", got)
	}
}

// The Golem bridge and profile loader start independently. A bind that finishes
// last sees the new type on disk, but must accept the ID the open folder kept.
func TestGolemBindingAfterReloadUsesLoadedWorkspaceID(t *testing.T) {
	app := newGolemApp(t)
	root := t.TempDir()
	writePackageJSON(t, root, "")
	if err := app.LoadRunProfiles(root); err != nil {
		t.Fatal(err)
	}
	writePackageJSON(t, root, `"react":"^19.0.0"`)
	snap, err := app.ReloadRunProfiles()
	if err != nil {
		t.Fatal(err)
	}
	if len(snap.Workspaces) != 2 || snap.Workspaces[1].ID != "root:node" || snap.Workspaces[1].Name != "Frontend" {
		t.Fatalf("unexpected reloaded workspaces: %+v", snap.Workspaces)
	}
	info, err := app.GetWorkspaceInfo(root)
	if err != nil {
		t.Fatal(err)
	}
	status, err := app.GetGolemStatus(ai.StatusRequest{RepoEpoch: info.RepoEpoch, WorkspaceID: snap.Workspaces[1].ID})
	if err != nil || status.WorkspaceLabel != snap.Workspaces[1].Name {
		t.Fatalf("Golem label = %q, want Frontend (status %q, err %v)", status.WorkspaceLabel, status.InitError, err)
	}
}

// Golem accepts only the workspaces it was given, so one that a load finds in the
// open folder has to reach it before the frontend can select it, and a new type
// has to reach its label.
func TestLoadingRunProfilesUpdatesGolemsWorkspaces(t *testing.T) {
	for name, load := range map[string]func(*App, string) error{
		"reload":    func(app *App, _ string) error { _, err := app.ReloadRunProfiles(); return err },
		"full load": func(app *App, root string) error { return app.LoadRunProfiles(root) },
	} {
		t.Run(name, func(t *testing.T) {
			app := newGolemApp(t)
			root := t.TempDir()
			writePackageJSON(t, root, "")
			info, err := app.GetWorkspaceInfo(root)
			if err != nil {
				t.Fatalf("GetWorkspaceInfo: %v", err)
			}
			label := func(workspaceID string) string {
				t.Helper()
				status, err := app.GetGolemStatus(ai.StatusRequest{RepoEpoch: info.RepoEpoch, WorkspaceID: workspaceID})
				if err != nil {
					t.Fatalf("GetGolemStatus(%s): %v", workspaceID, err)
				}
				return status.WorkspaceLabel
			}
			var events []string
			app.emitFn = func(event string, data any) {
				events = append(events, event)
				if _, ok := data.(runprofile.RunProfilesSnapshot); ok && label("api") != "Go" {
					t.Error("the frontend heard of api before Golem did")
				}
			}
			if err := app.LoadRunProfiles(root); err != nil {
				t.Fatalf("LoadRunProfiles: %v", err)
			}
			if len(events) != 0 {
				t.Fatalf("a load that found nothing new emitted %v", events)
			}

			writePackageJSON(t, root, `"react":"^19.0.0"`)
			if err := os.MkdirAll(filepath.Join(root, "api"), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(root, "api", "go.mod"), []byte("module api\n"), 0o644); err != nil {
				t.Fatal(err)
			}
			if err := load(app, root); err != nil {
				t.Fatalf("%s: %v", name, err)
			}

			if got := label("root:node"); got != "Frontend" {
				t.Errorf("root label = %q, want Frontend", got)
			}
			if got := label("api"); got != "Go" {
				t.Errorf("api label = %q, want Go", got)
			}
			// The selected workspace keeps its ID, so nothing else makes the
			// frontend ask for the new label.
			if len(events) == 0 || events[0] != ai.EventGolemStatusChanged {
				t.Errorf("events = %v, want %s first", events, ai.EventGolemStatusChanged)
			}
		})
	}
}
