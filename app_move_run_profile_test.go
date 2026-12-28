package main

import (
	"errors"
	"firn/internal/filesystem"
	"firn/internal/runprofile"
	"io/fs"
	"os"
	"path/filepath"
	"testing"
)

type moveDisk struct {
	*filesystem.OS
	refuse string
}

func (d *moveDisk) Rename(from, to string) error {
	if to == d.refuse {
		return fs.ErrPermission
	}
	return d.OS.Rename(from, to)
}

func TestMoveRunProfileNotifications(t *testing.T) {
	for _, outcome := range []string{"moved", "partial", "invalid", "changed on disk", "stale epoch", "write refused"} {
		t.Run(outcome, func(t *testing.T) {
			root := t.TempDir()
			if err := os.Mkdir(filepath.Join(root, "frontend"), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(root, "frontend", "package.json"), []byte("{}"), 0o644); err != nil {
				t.Fatal(err)
			}
			disk := &moveDisk{OS: filesystem.NewOS()}
			app := NewApp()
			app.osFS = disk
			app.executor = runprofile.NewExecutor(app.emit, nil)
			if err := app.LoadRunProfiles(root); err != nil {
				t.Fatal(err)
			}
			original := runprofile.RunProfile{ID: "demo", Name: "Demo", Command: "echo demo", Type: runprofile.ProfileTypeSingle, WorkspaceID: "project"}
			if res, err := app.SaveRunProfile(original); err != nil || !res.Valid {
				t.Fatalf("seed: %+v %v", res, err)
			}
			snap := app.GetRunProfilesSnapshot()
			original = snap.Profiles[0]
			edited := original
			edited.WorkspaceID = "frontend"
			epoch := snap.WorkspaceEpoch
			path := filepath.Join(root, ".firn", "run-profiles.json")
			switch outcome {
			case "partial":
				disk.refuse = path
			case "invalid":
				edited.Command = ""
			case "changed on disk":
				if err := os.WriteFile(path, []byte(changedOtherBranch), 0o644); err != nil {
					t.Fatal(err)
				}
			case "stale epoch":
				epoch--
			case "write refused":
				disk.refuse = filepath.Join(root, "frontend", ".firn", "run-profiles.json")
			}

			var emitted []runprofile.RunProfilesSnapshot
			app.emitFn = func(event string, payload any) {
				if event != "runprofiles:changed" {
					t.Errorf("unexpected event: %s", event)
					return
				}
				emitted = append(emitted, payload.(runprofile.RunProfilesSnapshot))
			}
			result, err := app.MoveRunProfile(epoch, original, edited)
			switch outcome {
			case "invalid", "stale epoch", "write refused":
				if result.Validation.Valid || len(emitted) != 0 || (err == nil) != (outcome == "invalid") {
					t.Fatalf("unexpected result or event: %+v, %v, %v", result, err, emitted)
				}
				return
			}
			if len(emitted) != 1 || emitted[0].WorkspaceEpoch != snap.WorkspaceEpoch {
				t.Fatalf("expected one snapshot for the open workspace, got %v", emitted)
			}
			got := emitted[0]
			switch outcome {
			case "moved":
				if err != nil || !result.Validation.Valid || len(got.Profiles) != 1 || got.Profiles[0].WorkspaceID != "frontend" || got.Profiles[0].WorkingDir != "frontend" || len(got.LoadWarnings) != 0 {
					t.Fatalf("move: %+v, %v, %+v", result, err, got)
				}
			case "partial":
				if err != nil || result.Incomplete == "" || len(got.Profiles) != 0 || len(got.LoadWarnings) != 1 {
					t.Fatalf("partial: %+v, %v, %+v", result, err, got)
				}
			case "changed on disk":
				if !errors.Is(err, runprofile.ErrProfilesFileChanged) || len(got.LoadWarnings) != 1 {
					t.Fatalf("change: %v, %+v", err, got)
				}
			}
		})
	}
}
