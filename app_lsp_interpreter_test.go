package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"firn/internal/filesystem"
	"firn/internal/lsp"
	"firn/internal/workspace"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

// folderChangedText is the card's refusal, kept verbatim.
const folderChangedText = "The open folder changed; try again."

// interpreterGateTimeout bounds every gate, so a broken implementation fails
// instead of hanging the suite.
const interpreterGateTimeout = 10 * time.Second

func newInterpreterTestApp(t *testing.T, fsys filesystem.FileSystem) (*App, string) {
	t.Helper()
	storeDir := filepath.Join(t.TempDir(), "workspaces")
	return interpreterAppOn(fsys, storeDir), storeDir
}

// interpreterAppOn is a fresh App (fresh manager) over storeDir, as after a
// restart.
func interpreterAppOn(fsys filesystem.FileSystem, storeDir string) *App {
	return &App{lspManager: lsp.NewManager(nil), workspaceStore: workspace.NewStore(fsys, storeDir)}
}

type interpreterFixture struct {
	repo, api, other, py, py2 string
}

func newInterpreterFixture(t *testing.T) interpreterFixture {
	t.Helper()
	dir := t.TempDir()
	f := interpreterFixture{
		repo:  filepath.Join(dir, "repo"),
		other: filepath.Join(dir, "other"),
		py:    fakeInterpreter(t, "py"),
		py2:   fakeInterpreter(t, "py2"),
	}
	f.api = filepath.Join(f.repo, "services", "api")
	for _, d := range []string{f.api, f.other} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(f.api, "pyproject.toml"), []byte("[project]\nname = \"api\"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	return f
}

func fakeInterpreter(t *testing.T, name string) string {
	t.Helper()
	p := filepath.Join(t.TempDir(), name)
	if err := os.WriteFile(p, []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	return p
}

// stateFilePath mirrors workspace.pathToID: the first 16 hex chars of
// SHA-256(filepath.Clean(path)).
func stateFilePath(storeDir, ws string) string {
	sum := sha256.Sum256([]byte(filepath.Clean(ws)))
	return filepath.Join(storeDir, hex.EncodeToString(sum[:8])+".json")
}

func writeStateRaw(t *testing.T, storeDir, ws, raw string) {
	t.Helper()
	if err := os.MkdirAll(storeDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(stateFilePath(storeDir, ws), []byte(raw), 0o600); err != nil {
		t.Fatal(err)
	}
}

// writeSavedChoices writes a v1 state file for ws holding only these choices.
func writeSavedChoices(t *testing.T, storeDir, ws string, choices map[string]string) {
	t.Helper()
	data, err := json.Marshal(workspace.StateFile{Version: 1, State: workspace.State{
		WorkspacePath: ws,
		WorkspaceName: filepath.Base(ws),
		LSP:           workspace.LSPState{InterpreterOverrides: choices},
	}})
	if err != nil {
		t.Fatal(err)
	}
	writeStateRaw(t, storeDir, ws, string(data))
}

// stateBytes returns ws's state file, or nil when there is none.
func stateBytes(t *testing.T, storeDir, ws string) []byte {
	t.Helper()
	b, err := os.ReadFile(stateFilePath(storeDir, ws))
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// savedChoices reads ws's saved map through a fresh store, so the read never
// latches the store under test.
func savedChoices(t *testing.T, storeDir, ws string) map[string]string {
	t.Helper()
	st, err := workspace.NewStore(filesystem.NewOS(), storeDir).Load(ws)
	if err != nil {
		t.Fatalf("Load(%q): %v", ws, err)
	}
	if st == nil {
		return nil
	}
	return st.LSP.InterpreterOverrides
}

// gate blocks callers until opened, reporting the first entry.
type gate struct {
	entered, release       chan struct{}
	enterOnce, releaseOnce sync.Once
}

func newGate(t *testing.T) *gate {
	g := &gate{entered: make(chan struct{}), release: make(chan struct{})}
	t.Cleanup(g.open)
	return g
}

func (g *gate) wait() {
	g.enterOnce.Do(func() { close(g.entered) })
	select {
	case <-g.release:
	case <-time.After(interpreterGateTimeout):
	}
}

func (g *gate) open() { g.releaseOnce.Do(func() { close(g.release) }) }

func (g *gate) awaitEntry(t *testing.T) {
	t.Helper()
	select {
	case <-g.entered:
	case <-time.After(interpreterGateTimeout):
		t.Fatal("gate never entered")
	}
}

func awaitDone(t *testing.T, done <-chan struct{}, what string) {
	t.Helper()
	select {
	case <-done:
	case <-time.After(interpreterGateTimeout):
		t.Fatalf("%s never returned", what)
	}
}

// readGateFS blocks reads of path on g. Both are set before the reading
// goroutine starts.
type readGateFS struct {
	*filesystem.OS
	path string
	g    *gate
}

func (r *readGateFS) ReadFile(path string) ([]byte, error) {
	if r.g != nil && path == r.path {
		r.g.wait()
	}
	return r.OS.ReadFile(path)
}

// syncFailFS fails every directory sync once armed: the post-rename failure
// WriteFileAtomic reports as ErrDurabilityUncertain.
type syncFailFS struct {
	*filesystem.OS
	fail bool
}

func (s *syncFailFS) SyncDir(path string) error {
	if s.fail {
		return errors.New("directory sync refused")
	}
	return s.OS.SyncDir(path)
}

// writeFailFS refuses every temp-file write once armed: a save refused before
// the rename.
type writeFailFS struct {
	*filesystem.OS
	fail bool
}

func (w *writeFailFS) WriteFileSync(path string, data []byte, perm fs.FileMode) error {
	if w.fail {
		return errors.New("write refused")
	}
	return w.OS.WriteFileSync(path, data, perm)
}

// renameHookFS runs before ahead of every rename.
type renameHookFS struct {
	*filesystem.OS
	before func()
}

func (r *renameHookFS) Rename(oldpath, newpath string) error {
	if r.before != nil {
		r.before()
	}
	return r.OS.Rename(oldpath, newpath)
}

func TestInterpreterChoiceSurvivesRestart(t *testing.T) {
	f := newInterpreterFixture(t)
	a, storeDir := newInterpreterTestApp(t, filesystem.NewOS())
	a.SetLSPWorkspaceRoot(f.repo)
	if err := a.LSPSetInterpreter(f.repo, f.api, f.py); err != nil {
		t.Fatalf("Set: %v", err)
	}

	restarted := interpreterAppOn(filesystem.NewOS(), storeDir)
	restarted.SetLSPWorkspaceRoot(f.repo)
	if got := restarted.lspManager.Doctor(f.api).Override; got != f.py {
		t.Errorf("after restart Doctor(api).Override = %q, want %q", got, f.py)
	}
}

func TestInterpreterChoiceWritesNoSubFolderFile(t *testing.T) {
	f := newInterpreterFixture(t)
	a, storeDir := newInterpreterTestApp(t, filesystem.NewOS())
	a.SetLSPWorkspaceRoot(f.repo)
	if err := a.LSPSetInterpreter(f.repo, f.api, f.py); err != nil {
		t.Fatalf("Set: %v", err)
	}
	st, err := workspace.NewStore(filesystem.NewOS(), storeDir).Load(f.api)
	if st != nil || err != nil {
		t.Errorf("Load(api) = %+v, %v; want nil, nil (no file for the sub-project)", st, err)
	}
}

func TestInterpreterChoicesDoNotLeakBetweenFolders(t *testing.T) {
	f := newInterpreterFixture(t)
	a, storeDir := newInterpreterTestApp(t, filesystem.NewOS())
	writeSavedChoices(t, storeDir, f.repo, map[string]string{"services/api": f.py})
	a.SetLSPWorkspaceRoot(f.repo)
	if got := a.lspManager.Doctor(f.api).Override; got != f.py {
		t.Fatalf("precondition: Doctor(api).Override = %q, want %q", got, f.py)
	}

	steps := []struct {
		name, folder string
		prepare      func()
	}{
		{name: "sub-folder with no file", folder: f.api},
		{name: "sub-folder with an empty-choices file", folder: f.api, prepare: func() {
			writeSavedChoices(t, storeDir, f.api, nil)
		}},
		{name: "sub-folder with an unreadable file", folder: f.api, prepare: func() {
			writeStateRaw(t, storeDir, f.api, "{not json")
		}},
		{name: "no folder", folder: ""},
	}
	for _, step := range steps {
		if step.prepare != nil {
			step.prepare()
		}
		a.SetLSPWorkspaceRoot(step.folder)
		for _, p := range []string{f.api, f.repo} {
			if got := a.lspManager.Doctor(p).Override; got != "" {
				t.Errorf("%s: Doctor(%q).Override = %q, want none", step.name, p, got)
			}
		}
		a.SetLSPWorkspaceRoot(f.repo)
		if got := a.lspManager.Doctor(f.api).Override; got != f.py {
			t.Errorf("%s: back on repo, Doctor(api).Override = %q, want %q", step.name, got, f.py)
		}
	}
}

func TestActivationPublishesRootAfterOverrides(t *testing.T) {
	f := newInterpreterFixture(t)
	fsys := &readGateFS{OS: filesystem.NewOS()}
	a, storeDir := newInterpreterTestApp(t, fsys)
	writeSavedChoices(t, storeDir, f.repo, map[string]string{".": f.py})
	a.SetLSPWorkspaceRoot(f.other)

	fsys.path, fsys.g = stateFilePath(storeDir, f.repo), newGate(t)
	done := make(chan struct{})
	go func() {
		a.SetLSPWorkspaceRoot(f.repo)
		close(done)
	}()
	fsys.g.awaitEntry(t)
	if got := a.lspManager.WorkspaceRoot(); got != filepath.Clean(f.other) {
		t.Errorf("root published before the saved choices were read: WorkspaceRoot() = %q, want %q", got, filepath.Clean(f.other))
	}
	fsys.g.open()
	awaitDone(t, done, "SetLSPWorkspaceRoot")

	rep := a.lspManager.Doctor(f.repo)
	if rep.Override != f.py || rep.InterpreterPath != f.py {
		t.Errorf("Doctor(repo) = override %q, interpreter %q; want both %q", rep.Override, rep.InterpreterPath, f.py)
	}
}

func TestActivationSkipsInvalidEntries(t *testing.T) {
	f := newInterpreterFixture(t)
	a, storeDir := newInterpreterTestApp(t, filesystem.NewOS())
	writeSavedChoices(t, storeDir, f.repo, map[string]string{"services/api": f.py, "": f.py2, "../x": f.py2})
	a.SetLSPWorkspaceRoot(f.repo)

	want := map[string]string{
		f.api:                                    f.py,
		f.repo:                                   "",
		filepath.Join(filepath.Dir(f.repo), "x"): "",
	}
	for p, w := range want {
		if got := a.lspManager.Doctor(p).Override; got != w {
			t.Errorf("Doctor(%q).Override = %q, want %q", p, got, w)
		}
	}
}

func TestRootLevelChoiceRoundTrips(t *testing.T) {
	f := newInterpreterFixture(t)
	a, storeDir := newInterpreterTestApp(t, filesystem.NewOS())
	a.SetLSPWorkspaceRoot(f.repo)
	if err := a.LSPSetInterpreter(f.repo, f.repo, f.py); err != nil {
		t.Fatalf("Set: %v", err)
	}
	if got := savedChoices(t, storeDir, f.repo); got["."] != f.py || len(got) != 1 {
		t.Fatalf("saved = %v, want {\".\": %q}", got, f.py)
	}

	restarted := interpreterAppOn(filesystem.NewOS(), storeDir)
	restarted.SetLSPWorkspaceRoot(f.repo)
	if got := restarted.lspManager.Doctor(f.repo).Override; got != f.py {
		t.Errorf("after restart Doctor(repo).Override = %q, want %q", got, f.py)
	}
}

func TestTrailingSlashFolderAccepted(t *testing.T) {
	f := newInterpreterFixture(t)
	a, storeDir := newInterpreterTestApp(t, filesystem.NewOS())
	a.SetLSPWorkspaceRoot(f.repo + string(filepath.Separator))
	if err := a.LSPSetInterpreter(f.repo, f.api, f.py); err != nil {
		t.Fatalf("Set: %v", err)
	}
	if got := savedChoices(t, storeDir, f.repo)["services/api"]; got != f.py {
		t.Errorf("saved services/api = %q, want %q", got, f.py)
	}
	if got := a.lspManager.Doctor(f.api).Override; got != f.py {
		t.Errorf("Doctor(api).Override = %q, want %q", got, f.py)
	}
}

func TestLegacySessionFileAppliesRootChoice(t *testing.T) {
	f := newInterpreterFixture(t)
	a, storeDir := newInterpreterTestApp(t, filesystem.NewOS())
	q := func(s string) string { b, _ := json.Marshal(s); return string(b) }
	mainPy := filepath.Join(f.repo, "main.py")
	writeStateRaw(t, storeDir, f.repo, fmt.Sprintf(`{"version":1,"state":{
		"workspacePath":%s,"workspaceName":"repo","lastOpened":"2026-11-01T00:00:00Z",
		"layout":{"panelSizes":{"left":240,"right":300,"bottom":200},"leftCollapsed":false,"rightCollapsed":true,"bottomCollapsed":false},
		"editor":{"openFiles":[{"path":%s}],"activeFilePath":%s},
		"explorer":{"expandedPaths":[%s],"treeSnapshot":[]},
		"activeSidebar":"files",
		"lsp":{"interpreterOverride":%s}}}`,
		q(f.repo), q(mainPy), q(mainPy), q(f.repo), q(f.py)))

	a.SetLSPWorkspaceRoot(f.repo)
	if got := a.lspManager.Doctor(f.repo).Override; got != f.py {
		t.Fatalf("Doctor(repo).Override = %q, want the legacy choice %q", got, f.py)
	}

	session := workspace.State{WorkspacePath: f.repo, WorkspaceName: "repo", Editor: workspace.EditorState{ActiveFilePath: mainPy}}
	if err := a.workspaceStore.Save(session); err != nil {
		t.Fatalf("session Save: %v", err)
	}
	raw := stateBytes(t, storeDir, f.repo)
	if bytes.Contains(raw, []byte(`"interpreterOverride"`)) {
		t.Errorf("legacy field written back:\n%s", raw)
	}
	if got := savedChoices(t, storeDir, f.repo); got["."] != f.py || len(got) != 1 {
		t.Errorf("after session Save, saved = %v, want {\".\": %q}", got, f.py)
	}
}

func TestClearWithoutSavedEntryClearsRuntime(t *testing.T) {
	f := newInterpreterFixture(t)
	a, storeDir := newInterpreterTestApp(t, filesystem.NewOS())
	writeSavedChoices(t, storeDir, f.repo, map[string]string{"other": f.py2})
	a.SetLSPWorkspaceRoot(f.repo)
	a.lspManager.PublishInterpreterOverride(f.api, f.py) // runtime only

	if err := a.LSPClearInterpreter(f.repo, f.api); err != nil {
		t.Fatalf("Clear: %v", err)
	}
	if got := a.lspManager.Doctor(f.api).Override; got != "" {
		t.Errorf("Doctor(api).Override = %q, want none", got)
	}
	if got := savedChoices(t, storeDir, f.repo); len(got) != 1 || got["other"] != f.py2 {
		t.Errorf("saved = %v, want {\"other\": %q}", got, f.py2)
	}
}

// interpreterCall is Set (choosing py2) or Clear, for checks both must pass.
type interpreterCall struct {
	name string
	call func(a *App, f interpreterFixture, opened, project string) error
}

var interpreterCalls = []interpreterCall{
	{"set", func(a *App, f interpreterFixture, opened, project string) error {
		return a.LSPSetInterpreter(opened, project, f.py2)
	}},
	{"clear", func(a *App, _ interpreterFixture, opened, project string) error {
		return a.LSPClearInterpreter(opened, project)
	}},
}

func TestSetRefusedSaveKeepsRuntime(t *testing.T) {
	for _, c := range interpreterCalls {
		t.Run(c.name, func(t *testing.T) {
			f := newInterpreterFixture(t)
			a, storeDir := newInterpreterTestApp(t, filesystem.NewOS())
			a.SetLSPWorkspaceRoot(f.repo)
			if err := a.LSPSetInterpreter(f.repo, f.api, f.py); err != nil {
				t.Fatalf("first Set: %v", err)
			}
			writeStateRaw(t, storeDir, f.repo, "{not json")

			if err := c.call(a, f, f.repo, f.api); err == nil {
				t.Fatal("call succeeded against an unreadable state file")
			}
			if got := a.lspManager.Doctor(f.api).Override; got != f.py {
				t.Errorf("Doctor(api).Override = %q, want the previous %q", got, f.py)
			}
			if got := string(stateBytes(t, storeDir, f.repo)); got != "{not json" {
				t.Errorf("file bytes changed: %q", got)
			}
		})
	}
}

func TestSetRefusedOnLatchedStoreKeepsDiskAndRuntime(t *testing.T) {
	for _, c := range interpreterCalls {
		t.Run(c.name, func(t *testing.T) {
			f := newInterpreterFixture(t)
			a, storeDir := newInterpreterTestApp(t, filesystem.NewOS())
			a.SetLSPWorkspaceRoot(f.repo)
			if err := a.LSPSetInterpreter(f.repo, f.api, f.py); err != nil {
				t.Fatalf("first Set: %v", err)
			}
			validBytes := stateBytes(t, storeDir, f.repo)

			// Latch the store on f.repo via a transient unreadable read, then
			// restore the valid state file holding f.py so the refusal below
			// comes strictly from the session latch.
			writeStateRaw(t, storeDir, f.repo, "{not json")
			if _, err := a.workspaceStore.Load(f.repo); err == nil {
				t.Fatal("Load on corrupt file succeeded")
			}
			if err := os.WriteFile(stateFilePath(storeDir, f.repo), validBytes, 0o600); err != nil {
				t.Fatal(err)
			}

			err := c.call(a, f, f.repo, f.api)
			if err == nil || !strings.Contains(err.Error(), "workspace saving disabled") {
				t.Fatalf("call on latched store = %v, want latched refusal", err)
			}
			if got := a.lspManager.Doctor(f.api).Override; got != f.py {
				t.Errorf("Doctor(api).Override = %q, want unchanged %q", got, f.py)
			}
			if got := savedChoices(t, storeDir, f.repo); got["services/api"] != f.py || len(got) != 1 {
				t.Errorf("disk choices = %v, want {services/api: %q}", got, f.py)
			}
		})
	}
}

// Not parallel: captures the standard logger.
func TestSetDurabilityUncertainPublishes(t *testing.T) {
	for _, c := range interpreterCalls {
		t.Run(c.name, func(t *testing.T) {
			f := newInterpreterFixture(t)
			fsys := &syncFailFS{OS: filesystem.NewOS()}
			a, storeDir := newInterpreterTestApp(t, fsys)
			a.SetLSPWorkspaceRoot(f.repo)
			if err := a.LSPSetInterpreter(f.repo, f.api, f.py); err != nil {
				t.Fatalf("first Set: %v", err)
			}
			logs := captureGolemLog(t)

			fsys.fail = true
			if err := c.call(a, f, f.repo, f.api); err != nil {
				t.Fatalf("call = %v, want nil (the file was published)", err)
			}
			fsys.fail = false

			want := f.py2
			if c.name == "clear" {
				want = ""
			}
			if got := a.lspManager.Doctor(f.api).Override; got != want {
				t.Errorf("Doctor(api).Override = %q, want %q", got, want)
			}
			if got := savedChoices(t, storeDir, f.repo)["services/api"]; got != want {
				t.Errorf("saved services/api = %q, want %q", got, want)
			}
			if out := logs(); !strings.Contains(out, "directory sync refused") {
				t.Errorf("no durability warning logged; log:\n%s", out)
			}
			if err := a.workspaceStore.Save(workspace.State{WorkspacePath: f.repo, WorkspaceName: "repo"}); err != nil {
				t.Errorf("session Save after an uncertain write = %v, want success (not latched)", err)
			}
		})
	}
}

func TestSetPublishesWithoutSecondCheck(t *testing.T) {
	f := newInterpreterFixture(t)
	fsys := &renameHookFS{OS: filesystem.NewOS()}
	a, storeDir := newInterpreterTestApp(t, fsys)
	a.SetLSPWorkspaceRoot(f.repo)
	fsys.before = func() {
		if err := os.Remove(f.py); err != nil {
			t.Errorf("removing the interpreter in the rename hook: %v", err)
		}
	}

	if err := a.LSPSetInterpreter(f.repo, f.api, f.py); err != nil {
		t.Fatalf("Set: %v", err)
	}
	if _, err := os.Stat(f.py); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("interpreter still present after Set (stat err = %v): the rename hook never ran", err)
	}
	if got := a.lspManager.Doctor(f.api).Override; got != f.py {
		t.Errorf("Doctor(api).Override = %q, want the saved %q", got, f.py)
	}
	if got := savedChoices(t, storeDir, f.repo)["services/api"]; got != f.py {
		t.Errorf("saved services/api = %q, want %q", got, f.py)
	}
}

// A relative interpreter path names a file from this process's working
// directory only; a later launch (from Finder, cwd "/") would resolve it to
// something else, so it is refused before anything is saved.
func TestSetRefusesRelativeInterpreter(t *testing.T) {
	f := newInterpreterFixture(t)
	a, storeDir := newInterpreterTestApp(t, filesystem.NewOS())
	a.SetLSPWorkspaceRoot(f.repo)
	if err := a.LSPSetInterpreter(f.repo, f.api, f.py); err != nil {
		t.Fatalf("first Set: %v", err)
	}
	before := stateBytes(t, storeDir, f.repo)
	t.Chdir(filepath.Dir(f.py2))
	rel := filepath.Base(f.py2) // exists from here

	err := a.LSPSetInterpreter(f.repo, f.api, rel)
	if err == nil || err.Error() != fmt.Sprintf("interpreter path must be absolute: %q", rel) {
		t.Fatalf("Set(%q) = %v, want the absolute-path refusal", rel, err)
	}
	if after := stateBytes(t, storeDir, f.repo); !bytes.Equal(after, before) {
		t.Errorf("file bytes changed:\nbefore %s\nafter  %s", before, after)
	}
	if got := a.lspManager.Doctor(f.api).Override; got != f.py {
		t.Errorf("Doctor(api).Override = %q, want unchanged %q", got, f.py)
	}
}

func TestRefusedSaveDoesNotRepublishStaleChoice(t *testing.T) {
	for _, c := range interpreterCalls {
		t.Run(c.name, func(t *testing.T) {
			f := newInterpreterFixture(t)
			fsys := &writeFailFS{OS: filesystem.NewOS()}
			a, storeDir := newInterpreterTestApp(t, fsys)
			stale := fakeInterpreter(t, "stale")
			writeSavedChoices(t, storeDir, f.repo, map[string]string{"services/api": stale})
			if err := os.Remove(stale); err != nil {
				t.Fatal(err)
			}
			a.SetLSPWorkspaceRoot(f.repo)
			if got := a.lspManager.Doctor(f.api).Override; got != "" {
				t.Fatalf("precondition: missing saved interpreter applied: %q", got)
			}

			fsys.fail = true
			if err := c.call(a, f, f.repo, f.api); err == nil {
				t.Fatal("call succeeded although the write was refused")
			}
			if got := a.lspManager.Doctor(f.api).Override; got != "" {
				t.Errorf("Doctor(api).Override = %q, want none", got)
			}
		})
	}
}

func TestInterpreterGuards(t *testing.T) {
	cases := []struct {
		name string
		// folder is activated first ("" leaves the App unactivated); opened
		// and project are the call's arguments; watch is the runtime entry a
		// guard failure would change.
		folder, opened, project, watch func(f interpreterFixture) string
		chdir                          bool
		wantText                       string
	}{
		{
			name:     "opened folder mismatch",
			folder:   func(f interpreterFixture) string { return f.repo },
			opened:   func(f interpreterFixture) string { return f.other },
			project:  func(f interpreterFixture) string { return f.api },
			watch:    func(f interpreterFixture) string { return f.api },
			wantText: folderChangedText,
		},
		{
			name:    "no activation",
			folder:  func(f interpreterFixture) string { return "" },
			opened:  func(f interpreterFixture) string { return f.repo },
			project: func(f interpreterFixture) string { return f.api },
			watch:   func(f interpreterFixture) string { return f.api },
		},
		{
			name:    "empty opened folder",
			folder:  func(f interpreterFixture) string { return f.repo },
			opened:  func(f interpreterFixture) string { return "" },
			project: func(f interpreterFixture) string { return f.api },
			watch:   func(f interpreterFixture) string { return f.api },
		},
		{
			name:    "empty project root",
			folder:  func(f interpreterFixture) string { return f.repo },
			opened:  func(f interpreterFixture) string { return f.repo },
			project: func(f interpreterFixture) string { return "" },
			watch:   func(f interpreterFixture) string { return f.repo },
			chdir:   true,
		},
		{
			name:    "project outside the folder",
			folder:  func(f interpreterFixture) string { return f.repo },
			opened:  func(f interpreterFixture) string { return f.repo },
			project: func(f interpreterFixture) string { return f.other },
			watch:   func(f interpreterFixture) string { return f.other },
		},
		{
			name:    "sibling prefix",
			folder:  func(f interpreterFixture) string { return filepath.Join(f.repo, "app") },
			opened:  func(f interpreterFixture) string { return filepath.Join(f.repo, "app") },
			project: func(f interpreterFixture) string { return filepath.Join(f.repo, "app-worker") },
			watch:   func(f interpreterFixture) string { return filepath.Join(f.repo, "app-worker") },
		},
	}
	for _, c := range interpreterCalls {
		for _, tc := range cases {
			t.Run(c.name+"/"+tc.name, func(t *testing.T) {
				f := newInterpreterFixture(t)
				for _, d := range []string{"app", "app-worker"} {
					if err := os.MkdirAll(filepath.Join(f.repo, d), 0o755); err != nil {
						t.Fatal(err)
					}
				}
				if tc.chdir {
					t.Chdir(f.repo)
					if abs, err := filepath.Abs(""); err != nil || abs != f.repo {
						t.Fatalf("filepath.Abs(\"\") = %q, %v; want %q, or the case would refuse an outside path instead of the empty input", abs, err, f.repo)
					}
				}
				a, storeDir := newInterpreterTestApp(t, filesystem.NewOS())
				fileOwner := tc.folder(f)
				if fileOwner == "" {
					fileOwner = f.repo
				}
				writeSavedChoices(t, storeDir, fileOwner, map[string]string{".": f.py})
				if folder := tc.folder(f); folder != "" {
					a.SetLSPWorkspaceRoot(folder)
				}
				watch := tc.watch(f)
				a.lspManager.PublishInterpreterOverride(watch, f.py)
				before := stateBytes(t, storeDir, fileOwner)

				err := c.call(a, f, tc.opened(f), tc.project(f))
				if err == nil {
					t.Fatal("call succeeded, want a refusal")
				}
				if tc.wantText != "" && err.Error() != tc.wantText {
					t.Errorf("error = %q, want %q", err.Error(), tc.wantText)
				}
				if tc.wantText == "" && err.Error() == folderChangedText {
					t.Errorf("error = %q; that text is for a folder mismatch only", err.Error())
				}
				if after := stateBytes(t, storeDir, fileOwner); !bytes.Equal(after, before) {
					t.Errorf("file bytes changed:\nbefore %s\nafter  %s", before, after)
				}
				if got := a.lspManager.Doctor(watch).Override; got != f.py {
					t.Errorf("Doctor(%q).Override = %q, want unchanged %q", watch, got, f.py)
				}
			})
		}
	}
}

// lockProbeFS gates the opened folder's temp-file write and records, in
// order, that write and the reads of watchRead. Fields are set before the
// goroutines that use them start.
type lockProbeFS struct {
	*filesystem.OS
	writePrefix string
	writeGate   *gate
	watchRead   string
	onRead      func()
	mu          sync.Mutex
	events      []string
}

func (p *lockProbeFS) record(e string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.events = append(p.events, e)
}

func (p *lockProbeFS) recorded() []string {
	p.mu.Lock()
	defer p.mu.Unlock()
	return slices.Clone(p.events)
}

func (p *lockProbeFS) WriteFileSync(path string, data []byte, perm fs.FileMode) error {
	if p.writeGate == nil || !strings.HasPrefix(path, p.writePrefix) {
		return p.OS.WriteFileSync(path, data, perm)
	}
	p.writeGate.wait()
	err := p.OS.WriteFileSync(path, data, perm)
	p.record("write")
	return err
}

func (p *lockProbeFS) ReadFile(path string) ([]byte, error) {
	if p.watchRead != "" && path == p.watchRead {
		p.record("read")
		if p.onRead != nil {
			p.onRead()
		}
	}
	return p.OS.ReadFile(path)
}

func TestSetHoldsLockThroughActivation(t *testing.T) {
	f := newInterpreterFixture(t)
	fsys := &lockProbeFS{OS: filesystem.NewOS()}
	a, storeDir := newInterpreterTestApp(t, fsys)
	a.SetLSPWorkspaceRoot(f.repo)

	var overrideAtRead string
	fsys.writePrefix = filepath.Join(storeDir, ".firn-tmp-")
	fsys.writeGate = newGate(t)
	fsys.watchRead = stateFilePath(storeDir, f.other)
	fsys.onRead = func() { overrideAtRead = a.lspManager.Doctor(f.api).Override }

	setErr := make(chan error, 1)
	go func() { setErr <- a.LSPSetInterpreter(f.repo, f.api, f.py) }()
	fsys.writeGate.awaitEntry(t)

	activated := make(chan struct{})
	go func() {
		a.SetLSPWorkspaceRoot(f.other)
		close(activated)
	}()
	time.Sleep(200 * time.Millisecond)
	if got := fsys.recorded(); slices.Contains(got, "read") {
		t.Errorf("activation read the new folder's file while Set held the lock: %v", got)
	}
	// The store's own lock already holds activation's read behind the write,
	// so the events alone cannot see lspMu. The session path can: activation
	// records it before reading, so it must still be repo here. (Unlocked
	// read: under lspMu nothing writes it until after the release below; an
	// implementation that lets activation in also fails -race here.)
	if got := a.lspSessionPath; got != f.repo {
		t.Errorf("activation ran while Set was saving: session path = %q, want %q", got, f.repo)
	}
	fsys.writeGate.open()

	select {
	case err := <-setErr:
		if err != nil {
			t.Errorf("Set: %v", err)
		}
	case <-time.After(interpreterGateTimeout):
		t.Fatal("Set never returned")
	}
	awaitDone(t, activated, "SetLSPWorkspaceRoot")
	if got := fsys.recorded(); !slices.Equal(got, []string{"write", "read"}) {
		t.Errorf("events = %v, want [write read]", got)
	}
	if overrideAtRead != f.py {
		t.Errorf("activation read before Set published: override at read = %q, want %q", overrideAtRead, f.py)
	}

	if err := a.LSPSetInterpreter(f.repo, f.api, f.py2); err == nil || err.Error() != folderChangedText {
		t.Errorf("Set naming the previous folder = %v, want %q", err, folderChangedText)
	}
}

func TestActivationHoldsLockAgainstOldFolderCall(t *testing.T) {
	for _, c := range interpreterCalls {
		t.Run(c.name, func(t *testing.T) {
			f := newInterpreterFixture(t)
			fsys := &readGateFS{OS: filesystem.NewOS()}
			a, storeDir := newInterpreterTestApp(t, fsys)
			a.SetLSPWorkspaceRoot(f.repo)
			if err := a.LSPSetInterpreter(f.repo, f.api, f.py); err != nil {
				t.Fatalf("initial Set: %v", err)
			}
			repoBefore := stateBytes(t, storeDir, f.repo)

			fsys.path, fsys.g = stateFilePath(storeDir, f.other), newGate(t)
			activated := make(chan struct{})
			go func() {
				a.SetLSPWorkspaceRoot(f.other)
				close(activated)
			}()
			fsys.g.awaitEntry(t)

			callErr := make(chan error, 1)
			go func() { callErr <- c.call(a, f, f.repo, f.api) }()

			// The call must wait behind lspMu until activation finishes rather
			// than sneaking in against the old folder.
			select {
			case err := <-callErr:
				t.Fatalf("call returned while activation still held lspMu: %v", err)
			case <-time.After(150 * time.Millisecond):
			}

			fsys.g.open()
			awaitDone(t, activated, "SetLSPWorkspaceRoot")

			select {
			case err := <-callErr:
				if err == nil || err.Error() != folderChangedText {
					t.Errorf("call after activation = %v, want %q", err, folderChangedText)
				}
			case <-time.After(interpreterGateTimeout):
				t.Fatal("call never returned")
			}
			if got := stateBytes(t, storeDir, f.repo); !bytes.Equal(got, repoBefore) {
				t.Error("refused call modified the previous folder's state file")
			}
			if got := a.lspManager.Doctor(f.api).Override; got != "" {
				t.Errorf("Doctor(api).Override = %q, want none while %q is active", got, f.other)
			}
		})
	}
}

func TestSiblingChoiceSurvivesClearAndStaleSessionSaveOnReopen(t *testing.T) {
	f := newInterpreterFixture(t)
	worker := filepath.Join(f.repo, "services", "worker")
	if err := os.MkdirAll(worker, 0o755); err != nil {
		t.Fatal(err)
	}
	a, storeDir := newInterpreterTestApp(t, filesystem.NewOS())
	a.SetLSPWorkspaceRoot(f.repo)
	if err := a.LSPSetInterpreter(f.repo, f.api, f.py); err != nil {
		t.Fatalf("Set(api): %v", err)
	}
	if err := a.LSPSetInterpreter(f.repo, worker, f.py2); err != nil {
		t.Fatalf("Set(worker): %v", err)
	}
	if err := a.LSPClearInterpreter(f.repo, f.api); err != nil {
		t.Fatalf("Clear(api): %v", err)
	}

	stale := workspace.State{
		WorkspacePath: f.repo,
		WorkspaceName: "repo",
		LSP: workspace.LSPState{
			InterpreterOverrides: map[string]string{
				"services/api":    f.py,
				"services/worker": f.py,
			},
		},
	}
	if err := a.workspaceStore.Save(stale); err != nil {
		t.Fatalf("stale session Save: %v", err)
	}

	if got := savedChoices(t, storeDir, f.repo); len(got) != 1 || got["services/worker"] != f.py2 {
		t.Fatalf("disk choices = %v, want {services/worker: %q}", got, f.py2)
	}

	restarted := interpreterAppOn(filesystem.NewOS(), storeDir)
	restarted.SetLSPWorkspaceRoot(f.repo)
	if got := restarted.lspManager.Doctor(f.api).Override; got != "" {
		t.Errorf("after restart Doctor(api).Override = %q, want none", got)
	}
	if got := restarted.lspManager.Doctor(worker).Override; got != f.py2 {
		t.Errorf("after restart Doctor(worker).Override = %q, want %q", got, f.py2)
	}
}

func TestSessionPathSpellingsAreDistinct(t *testing.T) {
	work := t.TempDir()
	repo := filepath.Join(work, "repo")
	api := filepath.Join(repo, "services", "api")
	if err := os.MkdirAll(api, 0o755); err != nil {
		t.Fatal(err)
	}
	t.Chdir(work)
	if abs, err := filepath.Abs("repo"); err != nil || abs != repo {
		t.Fatalf("filepath.Abs(\"repo\") = %q, %v; want %q", abs, err, repo)
	}
	py, py2 := fakeInterpreter(t, "py"), fakeInterpreter(t, "py2")
	a, storeDir := newInterpreterTestApp(t, filesystem.NewOS())

	a.SetLSPWorkspaceRoot("repo")
	if err := a.LSPSetInterpreter("repo", api, py); err != nil {
		t.Fatalf("Set via the relative spelling: %v", err)
	}
	a.SetLSPWorkspaceRoot(repo)
	if err := a.LSPSetInterpreter(repo, api, py2); err != nil {
		t.Fatalf("Set via the absolute spelling: %v", err)
	}
	if rel, abs := savedChoices(t, storeDir, "repo")["services/api"], savedChoices(t, storeDir, repo)["services/api"]; rel != py || abs != py2 {
		t.Fatalf("saved relative = %q, absolute = %q; want %q and %q in two files", rel, abs, py, py2)
	}
	relBytes, absBytes := stateBytes(t, storeDir, "repo"), stateBytes(t, storeDir, repo)

	a.SetLSPWorkspaceRoot("repo")
	if err := a.LSPSetInterpreter(repo, api, py2); err == nil || err.Error() != folderChangedText {
		t.Errorf("Set naming the absolute spelling = %v, want %q", err, folderChangedText)
	}
	if err := a.LSPClearInterpreter(repo, api); err == nil || err.Error() != folderChangedText {
		t.Errorf("Clear naming the absolute spelling = %v, want %q", err, folderChangedText)
	}
	if !bytes.Equal(stateBytes(t, storeDir, "repo"), relBytes) || !bytes.Equal(stateBytes(t, storeDir, repo), absBytes) {
		t.Error("a refused call changed a state file")
	}
}

// The editor points the language servers at a folder before it opens the
// folder's files. Loading run profiles must not do it again: that shuts down
// the servers of files already open, and nothing reopens those files.
func TestLoadRunProfiles_leavesLanguageServersAlone(t *testing.T) {
	app := NewApp()
	app.osFS = filesystem.NewOS()
	app.lspManager = lsp.NewManager(nil)
	app.workspaceStore = workspace.NewStore(app.osFS, t.TempDir())
	opened, other := t.TempDir(), t.TempDir()
	app.SetLSPWorkspaceRoot(opened)

	if err := app.LoadRunProfiles(other); err != nil {
		t.Fatalf("LoadRunProfiles: %v", err)
	}
	if got := app.lspManager.WorkspaceRoot(); got != opened {
		t.Errorf("language server folder = %q after loading run profiles, want %q", got, opened)
	}
}
