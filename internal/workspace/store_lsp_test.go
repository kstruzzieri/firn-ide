package workspace

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"sync"
	"testing"

	"firn/internal/filesystem"
)

const pythonOverride = "/ws/.venv/bin/python"

func sessionWithActive(n int) State {
	return State{
		WorkspacePath: "/ws",
		WorkspaceName: "ws",
		Editor:        EditorState{ActiveFilePath: fmt.Sprintf("/ws/%d.go", n)},
	}
}

// An interpreter change must never write back an older session than the one
// a concurrent session save just wrote (#401). Before SetLSPInterpreterOverride the
// app loaded the state, set the override and saved it again in two locked
// steps, so a session save landing between them was overwritten with the
// older tabs and layout. Each session save here must read back as itself,
// whatever interpreter changes run alongside it.
//
// This is a stress test: the old window sat between two store calls, outside
// the store, where no filesystem hook can hold it open, so catching the old
// code depends on scheduling (it did in 3 of 3 runs). The fixed code holds
// the lock across the read and the write, so the test cannot fail on it.
func TestSetLSPInterpreterOverrideNeverWritesBackAnOlderSession(t *testing.T) {
	store := NewStore(filesystem.NewOS(), t.TempDir())
	if err := store.Save(sessionWithActive(0)); err != nil {
		t.Fatalf("seed Save: %v", err)
	}

	const rounds = 200
	done := make(chan struct{})
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		for {
			select {
			case <-done:
				return
			default:
			}
			if err := store.SetLSPInterpreterOverride("/ws", ".", pythonOverride); err != nil {
				t.Errorf("SetLSPInterpreterOverride: %v", err)
				return
			}
		}
	}()
	// Stop and join the writer on every exit, t.Fatalf included, so it can
	// neither outlive the test nor race t.TempDir's cleanup.
	defer func() {
		close(done)
		wg.Wait()
	}()

	for n := 1; n <= rounds; n++ {
		if err := store.Save(sessionWithActive(n)); err != nil {
			t.Fatalf("Save %d: %v", n, err)
		}
		got, err := store.Load("/ws")
		if err != nil {
			t.Fatalf("Load after Save %d: %v", n, err)
		}
		if want := sessionWithActive(n).Editor.ActiveFilePath; got.Editor.ActiveFilePath != want {
			t.Fatalf("an interpreter change wrote back an older session: active file %q after saving %q", got.Editor.ActiveFilePath, want)
		}
	}
}

func TestSetLSPInterpreterOverrideKeepsTheSavedSession(t *testing.T) {
	store := NewStore(newMockFS(), testWorkspaceBaseDir)
	if err := store.Save(sessionWithActive(7)); err != nil {
		t.Fatalf("Save: %v", err)
	}

	if err := store.SetLSPInterpreterOverride("/ws", ".", pythonOverride); err != nil {
		t.Fatalf("SetLSPInterpreterOverride: %v", err)
	}
	got, err := store.Load("/ws")
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if got.LSP.InterpreterOverrides["."] != pythonOverride {
		t.Errorf("InterpreterOverride = %q, want %q", got.LSP.InterpreterOverrides["."], pythonOverride)
	}
	if got.Editor.ActiveFilePath != "/ws/7.go" {
		t.Errorf("ActiveFilePath = %q, want the saved session's /ws/7.go", got.Editor.ActiveFilePath)
	}

	// An empty interpreter path clears the override and keeps the session.
	if err := store.SetLSPInterpreterOverride("/ws", ".", ""); err != nil {
		t.Fatalf("SetLSPInterpreterOverride clear: %v", err)
	}
	got, err = store.Load("/ws")
	if err != nil {
		t.Fatalf("Load after clear: %v", err)
	}
	if got.LSP.InterpreterOverrides["."] != "" || got.Editor.ActiveFilePath != "/ws/7.go" {
		t.Errorf("after clear: override %q, active %q; want empty and /ws/7.go", got.LSP.InterpreterOverrides["."], got.Editor.ActiveFilePath)
	}
}

func TestSetLSPInterpreterOverrideWithoutSavedStateStartsFresh(t *testing.T) {
	store := NewStore(newMockFS(), testWorkspaceBaseDir)
	if err := store.SetLSPInterpreterOverride("/ws", ".", pythonOverride); err != nil {
		t.Fatalf("SetLSPInterpreterOverride: %v", err)
	}
	got, err := store.Load("/ws")
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if got == nil || got.WorkspacePath != "/ws" || got.WorkspaceName != "ws" || got.LSP.InterpreterOverrides["."] != pythonOverride {
		t.Fatalf("got %+v, want a fresh /ws state carrying the override", got)
	}
}

func lspStatePath(dir, ws string) string { return filepath.Join(dir, pathToID(ws)+".json") }

func writeRaw(t *testing.T, dir, ws, raw string) {
	t.Helper()
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(lspStatePath(dir, ws), []byte(raw), 0o600); err != nil {
		t.Fatal(err)
	}
}

func readRaw(t *testing.T, dir, ws string) string {
	t.Helper()
	b, err := os.ReadFile(lspStatePath(dir, ws))
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

const legacyFile = `{"version":1,"state":{"workspacePath":"/ws","workspaceName":"ws","lsp":{"interpreterOverride":"/py","serverPathOverride":{"python":"/srv/pyright"}}}}`

func TestReadMigratesLegacyInterpreterToDotKey(t *testing.T) {
	dir := t.TempDir()
	writeRaw(t, dir, "/ws", `{"version":1,"state":{"workspacePath":"/ws","lsp":{"interpreterOverride":"/py"}}}`)
	got, err := NewStore(filesystem.NewOS(), dir).Load("/ws")
	if err != nil {
		t.Fatal(err)
	}
	if want := map[string]string{".": "/py"}; !reflect.DeepEqual(got.LSP.InterpreterOverrides, want) {
		t.Errorf("InterpreterOverrides = %v, want %v", got.LSP.InterpreterOverrides, want)
	}
	if got.LSP.InterpreterOverride != "" {
		t.Errorf("legacy InterpreterOverride = %q, want cleared", got.LSP.InterpreterOverride)
	}
}

func TestMigrationFirstWriteDropsLegacyField(t *testing.T) {
	cases := map[string]struct {
		mutate func(*Store) error
		want   map[string]string
	}{
		"session save": {func(s *Store) error { return s.Save(sessionWithActive(1)) }, map[string]string{".": "/py"}},
		"set sibling": {func(s *Store) error { return s.SetLSPInterpreterOverride("/ws", "svc", "/p2") },
			map[string]string{".": "/py", "svc": "/p2"}},
		"clear dot": {func(s *Store) error { return s.SetLSPInterpreterOverride("/ws", ".", "") }, nil},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			writeRaw(t, dir, "/ws", legacyFile)
			store := NewStore(filesystem.NewOS(), dir)
			if err := c.mutate(store); err != nil {
				t.Fatal(err)
			}
			if raw := readRaw(t, dir, "/ws"); strings.Contains(raw, `"interpreterOverride"`) {
				t.Errorf("file still has the legacy key:\n%s", raw)
			}
			got, err := store.Load("/ws")
			if err != nil {
				t.Fatal(err)
			}
			if len(c.want) == 0 && got.LSP.InterpreterOverrides != nil {
				t.Errorf("InterpreterOverrides = %v, want nil", got.LSP.InterpreterOverrides)
			}
			if len(c.want) > 0 && !reflect.DeepEqual(got.LSP.InterpreterOverrides, c.want) {
				t.Errorf("InterpreterOverrides = %v, want %v", got.LSP.InterpreterOverrides, c.want)
			}
		})
	}
}

func TestMigrationPrecedence(t *testing.T) {
	cases := map[string]struct{ raw, want string }{
		"dot entry wins":      {`{"version":1,"state":{"workspacePath":"/ws","lsp":{"interpreterOverride":"/old","interpreterOverrides":{".":"/new"}}}}`, "/new"},
		"empty dot is legacy": {`{"version":1,"state":{"workspacePath":"/ws","lsp":{"interpreterOverride":"/old","interpreterOverrides":{".":""}}}}`, "/old"},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			writeRaw(t, dir, "/ws", c.raw)
			got, err := NewStore(filesystem.NewOS(), dir).Load("/ws")
			if err != nil {
				t.Fatal(err)
			}
			if got.LSP.InterpreterOverrides["."] != c.want {
				t.Errorf(". = %q, want %q", got.LSP.InterpreterOverrides["."], c.want)
			}
		})
	}
}

func TestMigrationKeepsServerPathOverride(t *testing.T) {
	dir := t.TempDir()
	writeRaw(t, dir, "/ws", legacyFile)
	store := NewStore(filesystem.NewOS(), dir)
	if err := store.SetLSPInterpreterOverride("/ws", "svc", "/p2"); err != nil {
		t.Fatal(err)
	}
	got, err := store.Load("/ws")
	if err != nil {
		t.Fatal(err)
	}
	if got.LSP.ServerPathOverride["python"] != "/srv/pyright" {
		t.Errorf("ServerPathOverride = %v, want python kept", got.LSP.ServerPathOverride)
	}
}

func TestSetLSPInterpreterOverrideKeys(t *testing.T) {
	valid := []string{".", "a", "a/b", "services/my api", "données/app"}
	invalid := []string{"", "./a", "a/../b", "a/", "..", "/a"}
	if runtime.GOOS == "windows" {
		invalid = append(invalid, `C:a`, `\a`, "NUL")
	} else {
		valid = append(valid, `a\b`)
	}
	for _, key := range valid {
		t.Run("valid "+key, func(t *testing.T) {
			store := NewStore(filesystem.NewOS(), t.TempDir())
			if err := store.SetLSPInterpreterOverride("/ws", key, "/py"); err != nil {
				t.Fatalf("key %q: %v", key, err)
			}
			got, err := store.Load("/ws")
			if err != nil || got.LSP.InterpreterOverrides[key] != "/py" {
				t.Errorf("key %q did not round-trip: %+v, %v", key, got, err)
			}
		})
	}
	for _, key := range invalid {
		t.Run("invalid "+key, func(t *testing.T) {
			dir := t.TempDir()
			writeRaw(t, dir, "/ws", legacyFile)
			store := NewStore(filesystem.NewOS(), dir)
			err := store.SetLSPInterpreterOverride("/ws", key, "/py")
			if err == nil || !strings.Contains(err.Error(), fmt.Sprintf("%q", key)) {
				t.Fatalf("key %q: err = %v, want an error naming the key", key, err)
			}
			if readRaw(t, dir, "/ws") != legacyFile {
				t.Errorf("key %q: file changed", key)
			}
		})
	}
}

func TestSetLSPInterpreterOverrideSiblingsSurviveClear(t *testing.T) {
	store := NewStore(filesystem.NewOS(), t.TempDir())
	for _, k := range []string{"a", "b"} {
		if err := store.SetLSPInterpreterOverride("/ws", k, "/py/"+k); err != nil {
			t.Fatal(err)
		}
	}
	if err := store.SetLSPInterpreterOverride("/ws", "a", ""); err != nil {
		t.Fatal(err)
	}
	stale := sessionWithActive(3)
	stale.LSP = LSPState{InterpreterOverrides: map[string]string{"a": "/stale/a", "b": "/stale/b"}}
	if err := store.Save(stale); err != nil {
		t.Fatal(err)
	}
	got, err := store.Load("/ws")
	if err != nil {
		t.Fatal(err)
	}
	if want := map[string]string{"b": "/py/b"}; !reflect.DeepEqual(got.LSP.InterpreterOverrides, want) {
		t.Errorf("InterpreterOverrides = %v, want %v", got.LSP.InterpreterOverrides, want)
	}
}

func TestSetLSPInterpreterOverridePinsDestination(t *testing.T) {
	dir := t.TempDir()
	// The /ws file embeds a different workspacePath.
	writeRaw(t, dir, "/ws", `{"version":1,"state":{"workspacePath":"/other","workspaceName":"other"}}`)
	otherRaw := `{"version":1,"state":{"workspacePath":"/other","workspaceName":"other"}}`
	writeRaw(t, dir, "/other", otherRaw)
	store := NewStore(filesystem.NewOS(), dir)
	if err := store.SetLSPInterpreterOverride("/ws", "svc", "/py"); err != nil {
		t.Fatal(err)
	}
	got, err := store.Load("/ws")
	if err != nil {
		t.Fatal(err)
	}
	if got.WorkspacePath != "/ws" || got.LSP.InterpreterOverrides["svc"] != "/py" {
		t.Errorf("/ws file = %+v, want it to name /ws with the key", got)
	}
	if readRaw(t, dir, "/other") != otherRaw {
		t.Error("/other file changed")
	}
}

func TestSetLSPInterpreterOverrideRefusesEmptyWorkspacePath(t *testing.T) {
	dir := t.TempDir()
	store := NewStore(filesystem.NewOS(), dir)
	if err := store.SetLSPInterpreterOverride("", ".", "/py"); err == nil {
		t.Fatal("empty workspace path accepted")
	}
	if entries, _ := os.ReadDir(dir); len(entries) != 0 {
		t.Errorf("store directory has %d entries, want none", len(entries))
	}
	if err := store.Save(sessionWithActive(1)); err != nil {
		t.Errorf("Save after the refusal: %v", err)
	}
}

func TestSetLSPInterpreterOverrideRefusesUnreadableFile(t *testing.T) {
	dir := t.TempDir()
	writeRaw(t, dir, "/ws", "{not json")
	store := NewStore(filesystem.NewOS(), dir)
	err := store.SetLSPInterpreterOverride("/ws", ".", "/py")
	if err == nil || !strings.Contains(err.Error(), "parsing workspace state file") {
		t.Fatalf("err = %v, want the read failure", err)
	}
	if readRaw(t, dir, "/ws") != "{not json" {
		t.Error("file bytes changed")
	}

	// Repair the file: the refusals below can only come from the latch, not
	// from reading the corrupt bytes again.
	repaired := `{"version":1,"state":{"workspacePath":"/ws","workspaceName":"ws"}}`
	writeRaw(t, dir, "/ws", repaired)
	if err := store.SetLSPInterpreterOverride("/ws", ".", "/py"); err == nil || !strings.Contains(err.Error(), "workspace saving disabled") {
		t.Errorf("keyed call after the repair = %v, want the latched refusal", err)
	}
	if err := store.Save(sessionWithActive(1)); err == nil || !strings.Contains(err.Error(), "workspace saving disabled") {
		t.Errorf("Save after the repair = %v, want the latched refusal", err)
	}
	if got := readRaw(t, dir, "/ws"); got != repaired {
		t.Errorf("repaired file changed to %q", got)
	}
}

type syncFailpointFS struct {
	*filesystem.OS
	failSync bool
}

func (s *syncFailpointFS) SyncDir(path string) error {
	if s.failSync {
		return errors.New("directory sync refused")
	}
	return s.OS.SyncDir(path)
}

func TestSetLSPInterpreterOverrideDurabilityUncertainPassesThrough(t *testing.T) {
	dir := t.TempDir()
	fsys := &syncFailpointFS{OS: filesystem.NewOS()}
	store := NewStore(fsys, dir)
	if err := store.SetLSPInterpreterOverride("/ws", "a", "/py/a"); err != nil {
		t.Fatal(err)
	}
	fsys.failSync = true
	err := store.SetLSPInterpreterOverride("/ws", "b", "/py/b")
	if !errors.Is(err, filesystem.ErrDurabilityUncertain) {
		t.Fatalf("err = %v, want ErrDurabilityUncertain", err)
	}
	if raw := readRaw(t, dir, "/ws"); !bytes.Contains([]byte(raw), []byte(`"b": "/py/b"`)) {
		t.Errorf("file lacks the new key:\n%s", raw)
	}
	fsys.failSync = false
	if err := store.Save(sessionWithActive(2)); err != nil {
		t.Errorf("Save after an uncertain write = %v, want success (not latched)", err)
	}
}
