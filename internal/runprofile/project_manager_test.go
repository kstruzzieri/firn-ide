package runprofile

import (
	"encoding/json"
	"firn/internal/filesystem"
	"firn/internal/workspace"
	"fmt"
	"io/fs"
	"reflect"
	"slices"
	"strings"
	"testing"
)

type projDirEntry struct {
	name string
	dir  bool
}

func (e projDirEntry) Name() string { return e.name }
func (e projDirEntry) IsDir() bool  { return e.dir }
func (e projDirEntry) Type() fs.FileMode {
	if e.dir {
		return fs.ModeDir
	}
	return 0
}
func (e projDirEntry) Info() (fs.FileInfo, error) { return mockFileInfo{name: e.name}, nil }

// newProjectTestFS derives ReadDir from the file map and serves
// ReadFile/Write/Stat/Mkdir/Remove from the same map.
func newProjectTestFS(files map[string][]byte) *filesystem.Mock {
	dirs := map[string]bool{}
	return &filesystem.Mock{
		ReadFileFunc: func(path string) ([]byte, error) {
			if d, ok := files[path]; ok {
				return d, nil
			}
			return nil, fs.ErrNotExist
		},
		WriteFileFunc: func(path string, data []byte, perm fs.FileMode) error {
			files[path] = data
			return nil
		},
		StatFunc:     mockStat(files, dirs),
		MkdirAllFunc: mockMkdirAll(dirs),
		RemoveFunc:   func(path string) error { delete(files, path); return nil },
		ReadDirFunc: func(dir string) ([]fs.DirEntry, error) {
			dir = strings.TrimSuffix(dir, "/")
			childDirs := map[string]bool{}
			var entries []fs.DirEntry
			for f := range files {
				if !strings.HasPrefix(f, dir+"/") {
					continue
				}
				rest := strings.TrimPrefix(f, dir+"/")
				parts := strings.SplitN(rest, "/", 2)
				if len(parts) == 1 {
					entries = append(entries, projDirEntry{name: parts[0], dir: false})
				} else {
					childDirs[parts[0]] = true
				}
			}
			for d := range childDirs {
				entries = append(entries, projDirEntry{name: d, dir: true})
			}
			return entries, nil
		},
		RenameFunc: func(oldpath, newpath string) error {
			data, ok := files[oldpath]
			if !ok {
				return fs.ErrNotExist
			}
			files[newpath] = data
			delete(files, oldpath)
			return nil
		},
	}
}

func monorepoFixture() map[string][]byte {
	return map[string][]byte{
		"/repo/go.mod":                        []byte("module example\ngo 1.21\n"),
		"/repo/frontend/package.json":         []byte(`{"scripts":{"dev":"vite","test":"jest"}}`),
		"/repo/backend/python/pyproject.toml": []byte("[project]\nname='x'\n"),
	}
}

func findProfile(profiles []RunProfile, id string) *RunProfile {
	for i := range profiles {
		if profiles[i].ID == id {
			return &profiles[i]
		}
	}
	return nil
}

func scopedDetectedID(workspaceID, source, name string) string {
	return scopedID(workspaceID, generateID(source, name))
}

func TestProjectManagerDetectsAllWorkspacesWithOwnership(t *testing.T) {
	pm := NewProjectManager(newProjectTestFS(monorepoFixture()), "/repo")
	if err := pm.Load(); err != nil {
		t.Fatalf("Load() error: %v", err)
	}
	all := pm.GetAllProfiles()

	// go (root:go, 4 profiles) + frontend (2 npm) + python (2) = 8
	if len(all) != 8 {
		t.Fatalf("expected 8 profiles, got %d: %+v", len(all), all)
	}

	goBuild := findProfile(all, scopedDetectedID("root:go", "go.mod", "build"))
	if goBuild == nil || goBuild.WorkspaceID != "root:go" || goBuild.WorkingDir != "" {
		t.Errorf("go build ownership wrong: %+v", goBuild)
	}
	feDev := findProfile(all, scopedDetectedID("frontend", "package.json", "dev"))
	if feDev == nil || feDev.WorkspaceID != "frontend" || feDev.WorkingDir != "frontend" {
		t.Errorf("frontend dev ownership wrong: %+v", feDev)
	}
	pyTest := findProfile(all, scopedDetectedID("backend/python", "pyproject.toml", "test"))
	if pyTest == nil || pyTest.WorkspaceID != "backend/python" || pyTest.WorkingDir != "backend/python" {
		t.Errorf("python test ownership wrong: %+v", pyTest)
	}
}

func TestProjectManagerScopesIDsToAvoidCollision(t *testing.T) {
	files := map[string][]byte{
		"/repo/frontend/package.json": []byte(`{"scripts":{"test":"jest"}}`),
		"/repo/web/package.json":      []byte(`{"scripts":{"test":"vitest"}}`),
	}
	pm := NewProjectManager(newProjectTestFS(files), "/repo")
	if err := pm.Load(); err != nil {
		t.Fatalf("Load() error: %v", err)
	}
	all := pm.GetAllProfiles()
	if findProfile(all, scopedDetectedID("frontend", "package.json", "test")) == nil {
		t.Error("missing frontend-scoped test id")
	}
	if findProfile(all, scopedDetectedID("web", "package.json", "test")) == nil {
		t.Error("missing web-scoped test id")
	}
}

func TestProjectManagerRoutesSaveToOwningWorkspaceFile(t *testing.T) {
	files := monorepoFixture()
	pm := NewProjectManager(newProjectTestFS(files), "/repo")
	if err := pm.Load(); err != nil {
		t.Fatalf("Load() error: %v", err)
	}

	res, err := pm.SaveProfile(RunProfile{
		ID:          "custom-fe",
		Name:        "Storybook",
		Type:        ProfileTypeSingle,
		Command:     "npm run storybook",
		WorkspaceID: "frontend",
	})
	if err != nil || !res.Valid {
		t.Fatalf("SaveProfile() err=%v res=%+v", err, res)
	}

	raw, ok := files["/repo/frontend/.firn/run-profiles.json"]
	if !ok {
		t.Fatal("expected saved profile in frontend/.firn, not found")
	}
	var pf ProfilesFile
	if err := json.Unmarshal(raw, &pf); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if pf.Version != 3 || len(pf.Profiles) != 1 || pf.Profiles[0].ID != "custom-fe" {
		t.Errorf("frontend store wrong: %+v", pf)
	}
	if _, leaked := files["/repo/.firn/run-profiles.json"]; leaked {
		t.Error("frontend profile must not be written to repo-root store")
	}
}

func TestProjectManagerSaveEmptyWorkspaceDefaultsToRepoRoot(t *testing.T) {
	files := monorepoFixture()
	pm := NewProjectManager(newProjectTestFS(files), "/repo")
	_ = pm.Load()

	if _, err := pm.SaveProfile(RunProfile{
		ID: "root-custom", Name: "Tidy", Type: ProfileTypeSingle, Command: "go mod tidy",
	}); err != nil {
		t.Fatalf("SaveProfile() error: %v", err)
	}
	if _, ok := files["/repo/.firn/run-profiles.json"]; !ok {
		t.Error("empty workspaceId should route to repo-root store")
	}
}

func TestProjectManagerSaveUnknownWorkspaceErrors(t *testing.T) {
	pm := NewProjectManager(newProjectTestFS(monorepoFixture()), "/repo")
	_ = pm.Load()
	res, err := pm.SaveProfile(RunProfile{
		ID: "x", Name: "X", Type: ProfileTypeSingle, Command: "echo", WorkspaceID: "nope",
	})
	if err != nil {
		t.Fatalf("SaveProfile() returned unexpected transport error: %v", err)
	}
	if res.Valid || len(res.Errors) == 0 || res.Errors[0].Field != "workspaceId" {
		t.Fatalf("expected workspaceId validation error, got %+v", res)
	}
}

func TestProjectManagerSaveProjectOwnerInRootStore(t *testing.T) {
	files := monorepoFixture()
	pm := NewProjectManager(newProjectTestFS(files), "/repo")
	_ = pm.Load()

	res, err := pm.SaveProfile(RunProfile{
		ID: "project-note", Name: "Repo Check", Type: ProfileTypeSingle, Command: "echo ok", WorkspaceID: "project",
	})
	if err != nil || !res.Valid {
		t.Fatalf("SaveProfile() err=%v res=%+v", err, res)
	}
	raw := files["/repo/.firn/run-profiles.json"]
	var pf ProfilesFile
	if err := json.Unmarshal(raw, &pf); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(pf.Profiles) != 1 || pf.Profiles[0].WorkspaceID != "project" {
		t.Fatalf("explicit project owner was not preserved: %+v", pf.Profiles)
	}
}

func TestProjectManagerSaveRejectsCrossWorkspaceDuplicateID(t *testing.T) {
	files := monorepoFixture()
	pm := NewProjectManager(newProjectTestFS(files), "/repo")
	_ = pm.Load()

	res, err := pm.SaveProfile(RunProfile{
		ID: "shared-custom", Name: "Frontend", Type: ProfileTypeSingle, Command: "npm test", WorkspaceID: "frontend",
	})
	if err != nil || !res.Valid {
		t.Fatalf("first SaveProfile() err=%v res=%+v", err, res)
	}
	res, err = pm.SaveProfile(RunProfile{
		ID: "shared-custom", Name: "Python", Type: ProfileTypeSingle, Command: "pytest", WorkspaceID: "backend/python",
	})
	if err != nil {
		t.Fatalf("second SaveProfile() returned unexpected transport error: %v", err)
	}
	if res.Valid || len(res.Errors) == 0 || res.Errors[0].Field != "id" {
		t.Fatalf("expected duplicate id validation error, got %+v", res)
	}
}

func TestProjectManagerRejectsProfileConversion(t *testing.T) {
	single := RunProfile{ID: "custom", Name: "Dev", WorkspaceID: "frontend", Type: ProfileTypeSingle, Command: "npm run dev"}
	pipeline := RunProfile{
		ID: single.ID, Name: "Check", WorkspaceID: single.WorkspaceID, Type: ProfileTypeCompound,
		Steps: []string{scopedDetectedID("root:go", "go.mod", "test")},
	}
	self := pipeline
	self.Steps = []string{pipeline.Steps[0], single.ID}

	for _, tc := range []struct {
		name           string
		original, edit RunProfile
		field          string
	}{
		{"self reference replacing command", single, self, "steps"},
		{"self reference in pipeline", pipeline, self, "steps"},
		{"command to pipeline", single, pipeline, "type"},
		{"pipeline to command", pipeline, single, "type"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			pm := NewProjectManager(newProjectTestFS(monorepoFixture()), "/repo")
			if err := pm.Load(); err != nil {
				t.Fatal(err)
			}
			if result, err := pm.SaveProfile(tc.original); err != nil || !result.Valid {
				t.Fatalf("save original: %v, %+v", err, result)
			}
			before := findProfile(pm.GetAllProfiles(), tc.original.ID)
			assertHasFieldError(t, pm.ValidateProfile(tc.edit), tc.field)
			result, err := pm.SaveProfile(tc.edit)
			if err != nil || result.Valid {
				t.Fatalf("expected validation failure: %v, %+v", err, result)
			}
			assertHasFieldError(t, result, tc.field)
			if err := pm.Load(); err != nil {
				t.Fatal(err)
			}
			got := findProfile(pm.GetAllProfiles(), tc.original.ID)
			if got == nil || !reflect.DeepEqual(got, before) {
				t.Fatalf("original changed on disk: %+v", got)
			}
		})
	}
}

func TestProjectManagerPinRoutesToOwningWorkspace(t *testing.T) {
	files := monorepoFixture()
	pm := NewProjectManager(newProjectTestFS(files), "/repo")
	_ = pm.Load()

	frontendDevID := scopedDetectedID("frontend", "package.json", "dev")
	if err := pm.PinProfile(frontendDevID); err != nil {
		t.Fatalf("PinProfile() error: %v", err)
	}
	raw := files["/repo/frontend/.firn/run-profiles.json"]
	if raw == nil || !strings.Contains(string(raw), frontendDevID) {
		t.Errorf("pinned profile not written to frontend store: %s", raw)
	}
	if len(pm.GetAllProfiles()) != 8 {
		t.Errorf("expected 8 after pin, got %d", len(pm.GetAllProfiles()))
	}
	if err := pm.UnpinProfile(frontendDevID); err != nil {
		t.Fatalf("UnpinProfile() error: %v", err)
	}
	if p := findProfile(pm.GetAllProfiles(), frontendDevID); p == nil || p.Source != ProfileSourceDetected {
		t.Errorf("expected detected profile to resurface, got %+v", p)
	}
}

func TestProjectManagerUnpinRequiresDetectedTwin(t *testing.T) {
	files := monorepoFixture()
	pm := NewProjectManager(newProjectTestFS(files), "/repo")
	if err := pm.Load(); err != nil {
		t.Fatal(err)
	}

	staleID := scopedDetectedID("frontend", "package.json", "dev")
	if err := pm.PinProfile(staleID); err != nil {
		t.Fatal(err)
	}
	files["/repo/frontend/package.json"] = []byte(`{"scripts":{"build":"vite build"}}`)
	if !pm.HandleFileChange("/repo/frontend/package.json") {
		t.Fatal("expected re-detection after removing the dev script")
	}

	shadowID := scopedDetectedID("frontend", "package.json", "test")
	for _, p := range []RunProfile{
		{ID: "custom", Name: "Custom", Type: ProfileTypeSingle, Command: "npm run build", WorkspaceID: "frontend"},
		{ID: "pipeline", Name: "Pipeline", Type: ProfileTypeCompound, Steps: []string{"custom"}, WorkspaceID: "frontend"},
		{ID: shadowID, Name: "Converted pin", Type: ProfileTypeCompound, Steps: []string{"custom"}, WorkspaceID: "frontend"},
	} {
		if result, err := pm.SaveProfile(p); err != nil || !result.Valid {
			t.Fatalf("SaveProfile(%q) err=%v result=%+v", p.ID, err, result)
		}
	}

	// A previously saved pipeline can collide with a newly discovered script.
	files["/repo/frontend/package.json"] = []byte(`{"scripts":{"test":"jest"}}`)
	if !pm.HandleFileChange("/repo/frontend/package.json") {
		t.Fatal("expected re-detection after adding the test script")
	}

	const path = "/repo/frontend/.firn/run-profiles.json"
	before := string(files[path])
	for _, id := range []string{"custom", "pipeline", shadowID, staleID} {
		if err := pm.UnpinProfile(id); err == nil {
			t.Errorf("UnpinProfile(%q) should fail", id)
		}
		if p := findProfile(pm.GetAllProfiles(), id); p == nil || p.Source != ProfileSourceUser {
			t.Errorf("lost saved profile %q", id)
		}
	}
	if string(files[path]) != before {
		t.Error("refused unpins changed the saved profiles on disk")
	}
}

func TestProjectManagerMutationUnknownIDErrors(t *testing.T) {
	pm := NewProjectManager(newProjectTestFS(monorepoFixture()), "/repo")
	_ = pm.Load()
	if err := pm.DeleteProfile("does-not-exist"); err == nil {
		t.Error("expected not-found error from DeleteProfile")
	}
}

func TestProjectManagerHandleFileChangeRedetectsOneWorkspace(t *testing.T) {
	files := monorepoFixture()
	pm := NewProjectManager(newProjectTestFS(files), "/repo")
	_ = pm.Load()

	files["/repo/frontend/package.json"] = []byte(`{"scripts":{"dev":"vite","test":"jest","lint":"eslint ."}}`)
	if !pm.HandleFileChange("/repo/frontend/package.json") {
		t.Fatal("expected HandleFileChange to report a config change")
	}
	if findProfile(pm.GetAllProfiles(), scopedDetectedID("frontend", "package.json", "lint")) == nil {
		t.Error("re-detected frontend lint profile missing")
	}
}

func TestProjectManagerHandleFileChangeRoutesToDeepestWorkspace(t *testing.T) {
	files := monorepoFixture()
	pm := NewProjectManager(newProjectTestFS(files), "/repo")
	_ = pm.Load()

	// Change the nested python workspace's config; only it should re-detect.
	files["/repo/backend/python/pyproject.toml"] = []byte("[project]\nname='x'\n[tool.poetry]\n")
	if !pm.HandleFileChange("/repo/backend/python/pyproject.toml") {
		t.Fatal("expected config change to be handled")
	}
	all := pm.GetAllProfiles()
	// python profiles still present (re-detected), frontend + go untouched.
	if findProfile(all, scopedDetectedID("backend/python", "pyproject.toml", "test")) == nil {
		t.Error("python profile missing after re-detect")
	}
	if findProfile(all, scopedDetectedID("frontend", "package.json", "dev")) == nil {
		t.Error("frontend profile should be unaffected")
	}
	if len(all) != 8 {
		t.Errorf("expected 8 profiles, got %d", len(all))
	}
}

// hasWarningContaining reports whether any warning mentions substr.
func hasWarningContaining(warnings []string, substr string) bool {
	for _, w := range warnings {
		if strings.Contains(w, substr) {
			return true
		}
	}
	return false
}

// Parse warnings follow re-detection in Warnings() (logged), and never reach the
// snapshot: a manifest fails to parse on every save while it is half typed. A
// manifest that could not be read does reach it (detector_link_test.go).
func TestProjectManagerWarningsDropDetectorWarningAfterRedetect(t *testing.T) {
	files := monorepoFixture()
	valid := files["/repo/frontend/package.json"]
	files["/repo/frontend/package.json"] = []byte("{ not valid json")
	pm := NewProjectManager(newProjectTestFS(files), "/repo")
	if err := pm.Load(); err != nil {
		t.Fatalf("Load() error: %v", err)
	}
	if got := pm.Warnings(); !hasWarningContaining(got, "package.json") {
		t.Fatalf("expected a package.json warning in Warnings() after Load, got %q", got)
	}
	if got := pm.Snapshot().LoadWarnings; hasWarningContaining(got, "package.json") {
		t.Errorf("snapshot carries a detector warning: %q", got)
	}

	files["/repo/frontend/package.json"] = valid
	if !pm.HandleFileChange("/repo/frontend/package.json") {
		t.Fatal("expected HandleFileChange to report a config change")
	}
	if got := pm.Warnings(); hasWarningContaining(got, "package.json") {
		t.Errorf("Warnings() still carries the stale package.json warning: %q", got)
	}
	if got := pm.Snapshot().LoadWarnings; hasWarningContaining(got, "package.json") {
		t.Errorf("snapshot carries a detector warning: %q", got)
	}
}

// The reverse: a file that breaks after Load surfaces its warning in Warnings()
// on the next re-detection, again without a Reload, and still not in the snapshot.
func TestProjectManagerWarningsPickUpNewDetectorWarningAfterRedetect(t *testing.T) {
	files := monorepoFixture()
	pm := NewProjectManager(newProjectTestFS(files), "/repo")
	if err := pm.Load(); err != nil {
		t.Fatalf("Load() error: %v", err)
	}
	if got := pm.Snapshot().LoadWarnings; len(got) != 0 {
		t.Fatalf("expected no warnings after a clean Load, got %q", got)
	}

	files["/repo/frontend/package.json"] = []byte("{ not valid json")
	if !pm.HandleFileChange("/repo/frontend/package.json") {
		t.Fatal("expected HandleFileChange to report a config change")
	}
	if got := pm.Warnings(); !hasWarningContaining(got, "package.json") {
		t.Errorf("Warnings() is missing the new package.json warning: %q", got)
	}
	if got := pm.Snapshot().LoadWarnings; hasWarningContaining(got, "package.json") {
		t.Errorf("snapshot carries a detector warning: %q", got)
	}
}

// A prune that cannot rewrite the recency sidecar is a store-related issue: it
// reaches the snapshot and names the workspace by its display name.
func TestProjectManagerPruneFailureWarningNamesWorkspace(t *testing.T) {
	files := monorepoFixture()
	stale, err := json.Marshal(RecencyFile{Version: recencyFileVersion, Recency: map[string]int64{"gone": 1}})
	if err != nil {
		t.Fatal(err)
	}
	files["/repo/frontend/.firn/run-recency.json"] = stale
	fsys := newProjectTestFS(files)
	fsys.WriteFileFunc = func(string, []byte, fs.FileMode) error { return fs.ErrPermission }
	pm := NewProjectManager(fsys, "/repo")
	if err := pm.Load(); err != nil {
		t.Fatalf("Load() error: %v", err)
	}
	var name string
	for _, p := range pm.GetAllProfiles() {
		if p.WorkspaceID == "frontend" {
			name = p.WorkspaceName
			break
		}
	}
	if name == "" || name == "frontend" {
		t.Fatalf("fixture must give the frontend workspace a display name distinct from its ID, got %q", name)
	}
	want := fmt.Sprintf("workspace %q: could not prune stale profile state: ", name)
	if got := pm.Snapshot().LoadWarnings; len(got) != 1 || !strings.HasPrefix(got[0], want) {
		t.Fatalf("want one prune warning starting with %q, got %q", want, got)
	}
}

func TestProjectManagerDegradesOnCorruptWorkspaceStore(t *testing.T) {
	files := monorepoFixture()
	// Corrupt the frontend workspace's saved-profile store with invalid JSON.
	files["/repo/frontend/.firn/run-profiles.json"] = []byte("{ not valid json")

	pm := NewProjectManager(newProjectTestFS(files), "/repo")
	if err := pm.Load(); err != nil {
		t.Fatalf("Load() must not fail when one workspace store is corrupt: %v", err)
	}

	all := pm.GetAllProfiles()
	// Other workspaces are unaffected.
	if findProfile(all, scopedDetectedID("root:go", "go.mod", "build")) == nil {
		t.Error("go profiles should survive a corrupt frontend store")
	}
	if findProfile(all, scopedDetectedID("backend/python", "pyproject.toml", "test")) == nil {
		t.Error("python profiles should survive a corrupt frontend store")
	}
	// The corrupt unit still contributes detected profiles (only its saved
	// store failed to load).
	if findProfile(all, scopedDetectedID("frontend", "package.json", "dev")) == nil {
		t.Error("frontend detected profiles should still show despite the corrupt store")
	}
	// The failure is surfaced as a warning, not swallowed.
	if len(pm.Warnings()) == 0 {
		t.Error("expected a warning for the corrupt frontend store")
	}
	// The snapshot hydrates the panel with the same warnings.
	if got, want := pm.Snapshot().LoadWarnings, pm.Warnings(); !reflect.DeepEqual(got, want) {
		t.Errorf("snapshot load warnings = %q, want %q", got, want)
	}
}

func TestProjectManagerAdoptAndSnapshot(t *testing.T) {
	files := monorepoFixture()
	m := NewProjectManager(newProjectTestFS(files), "/repo")
	if err := m.Load(); err != nil {
		t.Fatalf("Load() error: %v", err)
	}
	all := m.GetAllProfiles()
	if len(all) == 0 {
		t.Fatal("fixture produced no profiles")
	}
	id := all[0].ID

	if err := m.AdoptProfile(id); err != nil {
		t.Fatalf("adopt: %v", err)
	}
	if err := m.RecordRun(id, 12345); err != nil {
		t.Fatalf("record run: %v", err)
	}

	snap := m.Snapshot()
	if len(snap.Profiles) != len(all) {
		t.Errorf("snapshot profiles = %d, want %d", len(snap.Profiles), len(all))
	}
	st, ok := snap.ProfileState[id]
	if !ok || !st.Adopted || st.LastRunAt != 12345 {
		t.Errorf("snapshot state[%s] = %+v, want adopted+ts", id, st)
	}

	if err := m.UnadoptProfile(id); err != nil {
		t.Fatalf("unadopt: %v", err)
	}
	if m.Snapshot().ProfileState[id].Adopted {
		t.Error("expected adopted=false after unadopt")
	}
}

func TestProjectManagerAdoptPersistsToOwningStoreFile(t *testing.T) {
	files := monorepoFixture()
	m := NewProjectManager(newProjectTestFS(files), "/repo")
	if err := m.Load(); err != nil {
		t.Fatalf("Load() error: %v", err)
	}

	// Pick a profile that is deterministically owned by the "frontend" workspace.
	id := scopedDetectedID("frontend", "package.json", "dev")
	if findProfile(m.GetAllProfiles(), id) == nil {
		t.Fatalf("fixture missing expected frontend dev profile %q", id)
	}

	if err := m.AdoptProfile(id); err != nil {
		t.Fatalf("AdoptProfile(%q): %v", id, err)
	}
	if err := m.RecordRun(id, 777); err != nil {
		t.Fatalf("RecordRun(%q, 777): %v", id, err)
	}

	// --- Adoption persists to the OWNING workspace's profiles file. ---
	raw, ok := files["/repo/frontend/.firn/run-profiles.json"]
	if !ok {
		t.Fatal("expected AdoptProfile to write /repo/frontend/.firn/run-profiles.json")
	}
	var pf ProfilesFile
	if err := json.Unmarshal(raw, &pf); err != nil {
		t.Fatalf("unmarshal frontend store: %v", err)
	}
	if pf.Version != 3 {
		t.Errorf("frontend store version = %d, want 3", pf.Version)
	}
	st, exists := pf.ProfileState[id]
	if !exists {
		t.Fatalf("id %q not found in frontend store ProfileState", id)
	}
	if !st.Adopted {
		t.Errorf("ProfileState[%q].Adopted = false, want true", id)
	}
	// Recency must NOT bloat the profiles file — it lives in the sidecar.
	if st.LastRunAt != 0 {
		t.Errorf("profiles file must not carry recency; ProfileState[%q].LastRunAt = %d", id, st.LastRunAt)
	}

	// --- Recency persists to the OWNING workspace's recency sidecar. ---
	recRaw, ok := files["/repo/frontend/.firn/run-recency.json"]
	if !ok {
		t.Fatal("expected RecordRun to write /repo/frontend/.firn/run-recency.json")
	}
	var rf RecencyFile
	if err := json.Unmarshal(recRaw, &rf); err != nil {
		t.Fatalf("unmarshal frontend recency sidecar: %v", err)
	}
	if rf.Recency[id] != 777 {
		t.Errorf("recency sidecar[%q] = %d, want 777", id, rf.Recency[id])
	}

	// --- Assert the state did NOT leak into a different workspace's store file. ---
	otherRaw, leaked := files["/repo/backend/python/.firn/run-profiles.json"]
	if leaked {
		var other ProfilesFile
		if err := json.Unmarshal(otherRaw, &other); err == nil {
			if _, found := other.ProfileState[id]; found {
				t.Errorf("frontend profile %q must not appear in backend/python store", id)
			}
		}
	}
	// Also confirm the root store (if written) does not contain the id.
	if rootRaw, written := files["/repo/.firn/run-profiles.json"]; written {
		var root ProfilesFile
		if err := json.Unmarshal(rootRaw, &root); err == nil {
			if _, found := root.ProfileState[id]; found {
				t.Errorf("frontend profile %q must not appear in root store", id)
			}
		}
	}
}

func TestProjectManagerAdoptUnknownIDErrors(t *testing.T) {
	m := NewProjectManager(newProjectTestFS(monorepoFixture()), "/repo")
	if err := m.Load(); err != nil {
		t.Fatalf("Load() error: %v", err)
	}
	if err := m.AdoptProfile("nope-not-a-real-id"); err == nil {
		t.Error("expected error adopting unknown id")
	}
}

func TestProjectManagerValidateProfileChecksWorkspace(t *testing.T) {
	pm := NewProjectManager(newProjectTestFS(monorepoFixture()), "/repo")
	if err := pm.Load(); err != nil {
		t.Fatalf("Load() error: %v", err)
	}

	// Known workspace → valid.
	if res := pm.ValidateProfile(RunProfile{ID: "a", Name: "A", Type: ProfileTypeSingle, Command: "x", WorkspaceID: "frontend"}); !res.Valid {
		t.Errorf("known workspace should validate: %+v", res)
	}
	// Empty workspace → valid (routes to repo root).
	if res := pm.ValidateProfile(RunProfile{ID: "b", Name: "B", Type: ProfileTypeSingle, Command: "x"}); !res.Valid {
		t.Errorf("empty workspace should validate: %+v", res)
	}
	// Unknown workspace → invalid.
	if res := pm.ValidateProfile(RunProfile{ID: "c", Name: "C", Type: ProfileTypeSingle, Command: "x", WorkspaceID: "ghost"}); res.Valid {
		t.Error("unknown workspace should be invalid")
	}
	// Base validation still applies (missing name) regardless of workspace.
	if res := pm.ValidateProfile(RunProfile{ID: "d", Type: ProfileTypeSingle, Command: "x", WorkspaceID: "frontend"}); res.Valid {
		t.Error("missing name should be invalid")
	}
}

const (
	nodeManifest     = `{"scripts":{"dev":"run"}}`
	frontendManifest = `{"scripts":{"dev":"run"},"dependencies":{"react":"1"}}`
)

// A root workspace's ID carries its type. Profile IDs, adoption, pipelines, live
// runs, open forms and Golem chats all hold that ID, so loading an open folder
// again updates what the workspace is called and keeps what it is known by.
func TestProjectManagerReloadKeepsTheRootWorkspaceID(t *testing.T) {
	files := map[string][]byte{"/repo/package.json": []byte(nodeManifest)}
	pm := NewProjectManager(newProjectTestFS(files), "/repo")
	if err := pm.Load(); err != nil {
		t.Fatalf("Load() error: %v", err)
	}
	dev := scopedDetectedID("root:node", "package.json", "dev")
	if err := pm.AdoptProfile(dev); err != nil {
		t.Fatalf("AdoptProfile: %v", err)
	}
	if res, err := pm.SaveProfile(RunProfile{ID: "mine", Name: "Mine", Type: ProfileTypeSingle, Command: "echo", WorkspaceID: "root:node"}); err != nil || !res.Valid {
		t.Fatalf("SaveProfile: err=%v res=%+v", err, res)
	}

	files["/repo/package.json"] = []byte(frontendManifest)
	files["/repo/api/go.mod"] = []byte("module api\n")
	if err := pm.Load(); err != nil {
		t.Fatalf("Load() error: %v", err)
	}

	snap := pm.Snapshot()
	want := []workspace.WorkspaceDef{
		{ID: "project", Name: "Project", Type: workspace.TypeProject, Accent: "project"},
		{ID: "root:node", Name: "Frontend", Type: workspace.TypeFrontend, Accent: "frontend"},
		{ID: "api", Name: "Go", RelDir: "api", Type: workspace.TypeGo, Accent: "go"},
	}
	if !slices.Equal(snap.Workspaces, want) {
		t.Errorf("Workspaces = %+v, want %+v", snap.Workspaces, want)
	}
	for _, id := range []string{dev, "mine"} {
		p := findProfile(snap.Profiles, id)
		if p == nil || p.WorkspaceID != "root:node" || p.WorkspaceName != "Frontend" {
			t.Errorf("%s = %+v, want it in root:node, now named Frontend", id, p)
		}
	}
	if !snap.ProfileState[dev].Adopted {
		t.Errorf("%s lost its place in the working set: %+v", dev, snap.ProfileState)
	}
}

func TestProjectManagerReloadSeparatesRootFromSameNamedDirectory(t *testing.T) {
	files := map[string][]byte{"/repo/package.json": []byte(nodeManifest)}
	pm := NewProjectManager(newProjectTestFS(files), "/repo")
	load := func() {
		t.Helper()
		if err := pm.Load(); err != nil {
			t.Fatal(err)
		}
	}
	save := func(id, owner, command string) {
		t.Helper()
		result, err := pm.SaveProfile(RunProfile{
			ID: id, Name: id, WorkspaceID: owner, Type: ProfileTypeSingle, Command: command,
		})
		if err != nil || !result.Valid {
			t.Fatalf("save %q in %q: %+v, %v", id, owner, result, err)
		}
	}
	load()
	save("mine", "root:node", "echo original")

	files["/repo/package.json"] = []byte(frontendManifest)
	files["/repo/root:node/package.json"] = []byte(nodeManifest)
	load()
	defs := pm.Snapshot().Workspaces
	if len(defs) != 3 || defs[1].ID != "root:node" || defs[2].RelDir != "root:node" || defs[2].ID == defs[1].ID {
		t.Fatalf("want separate root and child workspaces: %+v", defs)
	}
	save("mine", defs[1].ID, "echo edited")
	save("another", defs[1].ID, "echo new")
	save("child", defs[2].ID, "echo child")
	for path, want := range map[string]map[string]string{
		"/repo/.firn/run-profiles.json":           {"mine": "echo edited", "another": "echo new"},
		"/repo/root:node/.firn/run-profiles.json": {"child": "echo child"},
	} {
		var stored ProfilesFile
		if err := json.Unmarshal(files[path], &stored); err != nil {
			t.Fatalf("%s: %v", path, err)
		}
		if len(stored.Profiles) != len(want) {
			t.Fatalf("%s: unexpected profiles %+v", path, stored.Profiles)
		}
		for id, command := range want {
			if p := findProfile(stored.Profiles, id); p == nil || p.Command != command {
				t.Errorf("%s: profile %q = %+v, want command %q", path, id, p, command)
			}
		}
	}
}

func TestProjectManagerRecognizesLegacyChildOwnerByRelativeDirectory(t *testing.T) {
	files := map[string][]byte{
		"/repo/package.json":           []byte(nodeManifest),
		"/repo/root:node/package.json": []byte(nodeManifest),
		"/repo/root:node/.firn/run-profiles.json": []byte(`{"version":3,"profiles":[
			{"id":"child","name":"Child","type":"single","source":"user","command":"echo child","workspaceId":"root:node","workspaceRelDir":"root:node"},
			{"id":"standalone","name":"Standalone","type":"single","source":"user","command":"echo standalone","workspaceId":"root:node"}
		]}`),
	}
	pm := NewProjectManager(newProjectTestFS(files), "/repo")
	if err := pm.Load(); err != nil {
		t.Fatal(err)
	}
	profiles := pm.GetAllProfiles()
	child := findProfile(profiles, "child")
	if child == nil || child.WorkspaceID != "./root:node" || child.WorkspaceRelDir != "root:node" {
		t.Fatalf("legacy child profile = %+v", child)
	}
	if p := findProfile(profiles, "standalone"); p == nil || p.WorkspaceID != "root:node" || p.WorkspaceRelDir != "" {
		t.Errorf("standalone profile changed owner: %+v", p)
	}
	if res, err := pm.SaveProfile(*child); err != nil || !res.Valid {
		t.Errorf("edit child: %+v, %v", res, err)
	}
}

// The ID follows the type the next time the folder opens. A profile saved under
// the old one is still the folder's own, so it stays listed and editable.
func TestProjectManagerReownsSavedProfilesOfAnEarlierRootType(t *testing.T) {
	files := map[string][]byte{"/repo/package.json": []byte(nodeManifest)}
	fsys := newProjectTestFS(files)
	pm := NewProjectManager(fsys, "/repo")
	if err := pm.Load(); err != nil {
		t.Fatalf("Load() error: %v", err)
	}
	for _, id := range []string{"root:node", "project"} {
		res, err := pm.SaveProfile(RunProfile{ID: "in-" + id, Name: id, Type: ProfileTypeSingle, Command: "echo", WorkspaceID: id})
		if err != nil || !res.Valid {
			t.Fatalf("SaveProfile(%s): err=%v res=%+v", id, err, res)
		}
	}

	files["/repo/package.json"] = []byte(frontendManifest)
	pm = NewProjectManager(fsys, "/repo")
	if err := pm.Load(); err != nil {
		t.Fatalf("Load() error: %v", err)
	}

	for id, want := range map[string][2]string{
		"in-root:node": {"root:frontend", "Frontend"},
		"in-project":   {"project", "Project"}, // still a workspace, so not touched
	} {
		p := findProfile(pm.GetAllProfiles(), id)
		if p == nil || p.WorkspaceID != want[0] || p.WorkspaceName != want[1] {
			t.Fatalf("%s = %+v, want owner %v", id, p, want)
		}
		p.Command = "edited"
		if res, err := pm.SaveProfile(*p); err != nil || !res.Valid {
			t.Errorf("editing %s: err=%v res=%+v", id, err, res)
		}
	}
}

// Switching branches can take the manifest away and bring it back. The folder
// never closed, so the root comes back under the ID it opened with.
func TestProjectManagerReloadRestoresTheRootWorkspaceID(t *testing.T) {
	files := map[string][]byte{"/repo/package.json": []byte(nodeManifest)}
	pm := NewProjectManager(newProjectTestFS(files), "/repo")
	ids := func() []string {
		t.Helper()
		if err := pm.Load(); err != nil {
			t.Fatalf("Load() error: %v", err)
		}
		var ids []string
		for _, w := range pm.Snapshot().Workspaces {
			ids = append(ids, w.ID)
		}
		return ids
	}

	opened := ids()
	delete(files, "/repo/package.json")
	if got := ids(); !slices.Equal(got, []string{"project"}) {
		t.Fatalf("workspaces without a manifest = %v, want only project", got)
	}
	files["/repo/package.json"] = []byte(frontendManifest)
	if got := ids(); !slices.Equal(got, opened) {
		t.Errorf("workspaces = %v, want %v again", got, opened)
	}
}

// A nested folder's store is also the one Firn uses when that folder is opened by
// itself, where its root ID is right. And a folder that moved with its .firn
// still names the old path in its working directories. Neither is the opened
// folder under an earlier type, so both keep the owner they were saved with.
func TestProjectManagerKeepsForeignOwnersInNestedStores(t *testing.T) {
	const store = `{"version":3,"profiles":[{"id":"mine","name":"Mine","type":"single","source":"user","command":"echo","workspaceId":%q,"workspaceName":"Saved"}]}`
	for _, owner := range []string{"root:node", "root:go", "moved"} {
		t.Run(owner, func(t *testing.T) {
			pm := NewProjectManager(newProjectTestFS(map[string][]byte{
				"/repo/go.mod":                      []byte("module x\n"),
				"/repo/api/go.mod":                  []byte("module x\n"),
				"/repo/api/.firn/run-profiles.json": fmt.Appendf(nil, store, owner),
			}), "/repo")
			if err := pm.Load(); err != nil {
				t.Fatalf("Load() error: %v", err)
			}
			if p := findProfile(pm.GetAllProfiles(), "mine"); p == nil || p.WorkspaceID != owner || p.WorkspaceName != "Saved" {
				t.Errorf("mine = %+v, want its saved owner %s", p, owner)
			}
		})
	}
}
