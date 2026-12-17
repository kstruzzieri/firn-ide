package appstate

import (
	"encoding/json"
	"errors"
	"firn/internal/filesystem"
	"io/fs"
	"path/filepath"
	"strings"
	"testing"
)

// Same byte-for-byte mock discipline as internal/workspace/store_test.go.
func newMockFS(t *testing.T) (*filesystem.Mock, map[string][]byte) {
	t.Helper()
	files := map[string][]byte{}
	dirs := map[string]bool{}
	return &filesystem.Mock{
		ReadFileFunc: func(path string) ([]byte, error) {
			data, ok := files[path]
			if !ok {
				return nil, fs.ErrNotExist
			}
			return data, nil
		},
		WriteFileFunc: func(path string, data []byte, perm fs.FileMode) error {
			if perm != 0o600 {
				t.Errorf("WriteFile perm = %v, want 0600", perm)
			}
			files[path] = data
			return nil
		},
		RemoveFunc: func(path string) error { delete(files, path); return nil },
		RenameFunc: func(oldPath, newPath string) error {
			data, ok := files[oldPath]
			if !ok {
				return fs.ErrNotExist
			}
			files[newPath] = data
			delete(files, oldPath)
			return nil
		},
		MkdirAllFunc: func(path string, perm fs.FileMode) error {
			if perm != 0o700 {
				t.Errorf("MkdirAll perm = %v, want 0700", perm)
			}
			dirs[path] = true
			return nil
		},
		ReadDirFunc: func(path string) ([]fs.DirEntry, error) {
			if !dirs[path] {
				return nil, fs.ErrNotExist
			}
			return nil, nil
		},
	}, files
}

var firnDir = filepath.FromSlash("/home/user/.firn")

// save writes the whole state, as one Update.
func save(s *Store, state State) error {
	return s.Update(func(current *State) { *current = state })
}

// The Golem window and the terminal window save on their own, each after its own
// move or resize (#606). A save that wrote only its own part would forget where
// the other window was.
func TestUpdateKeepsTheOtherWindow(t *testing.T) {
	mock, _ := newMockFS(t)
	golem := Window{Mode: ModeUndocked, X: -900, Y: 40, Width: 480, Height: 720}
	terminal := Window{Mode: ModeUndocked, X: 10, Y: 900, Width: 1200, Height: 400}
	// Two stores on one file, as two copies of Firn have.
	one, two := NewStore(mock, firnDir), NewStore(mock, firnDir)
	if err := one.Update(func(s *State) { s.GolemWindow = golem }); err != nil {
		t.Fatal(err)
	}
	if err := two.Update(func(s *State) { s.TerminalWindow = terminal }); err != nil {
		t.Fatal(err)
	}
	golem.X = 100
	if err := one.Update(func(s *State) { s.GolemWindow = golem }); err != nil {
		t.Fatal(err)
	}
	got, err := NewStore(mock, firnDir).Load()
	if want := (State{GolemWindow: golem, TerminalWindow: terminal}); err != nil || got != want {
		t.Fatalf("Load() = %+v, %v; want %+v", got, err, want)
	}
}

// app.json from v0.16.0 and before has no terminal window.
func TestLoadWithoutATerminalWindowIsDocked(t *testing.T) {
	mock, files := newMockFS(t)
	files[filepath.Join(firnDir, "app.json")] = []byte(
		`{"version":1,"state":{"golemWindow":{"mode":"undocked","x":1,"y":2,"width":3,"height":4}}}`)
	got, err := NewStore(mock, firnDir).Load()
	if err != nil || got.TerminalWindow.Mode != ModeDocked || got.GolemWindow.Mode != ModeUndocked {
		t.Fatalf("Load() = %+v, %v; want the terminal docked and Golem undocked", got, err)
	}
}

func TestLoadMissingFileIsDockedDefault(t *testing.T) {
	fsys, _ := newMockFS(t)
	s := NewStore(fsys, firnDir)
	got, err := s.Load()
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if got != Default() {
		t.Fatalf("Load() = %+v, want %+v", got, Default())
	}
}

func TestSaveThenLoadRoundTripsNegativeCoordinates(t *testing.T) {
	fsys, files := newMockFS(t)
	s := NewStore(fsys, firnDir)
	want := State{
		GolemWindow:    GolemWindow{Mode: ModeUndocked, X: -1440, Y: 120, Width: 480, Height: 720},
		TerminalWindow: Window{Mode: ModeUndocked, X: 20, Y: -600, Width: 960, Height: 540},
	}
	if err := save(s, want); err != nil {
		t.Fatalf("Save: %v", err)
	}
	path := filepath.Join(firnDir, "app.json")
	if _, ok := files[path]; !ok {
		t.Fatalf("app.json not written; files = %v", keys(files))
	}
	if !strings.Contains(string(files[path]), `"x": -1440`) {
		t.Fatalf("x not persisted verbatim: %s", files[path])
	}
	got, err := s.Load()
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if got != want {
		t.Fatalf("round trip = %+v, want %+v", got, want)
	}
}

func TestLoadNormalizesInvalidModeAndRejectsUnknownVersion(t *testing.T) {
	fsys, files := newMockFS(t)
	path := filepath.Join(firnDir, "app.json")
	files[path] = []byte(`{"version":1,"state":{"golemWindow":{"mode":"sideways","x":1,"y":2,"width":3,"height":4}}}`)
	s := NewStore(fsys, firnDir)
	got, err := s.Load()
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if got.GolemWindow.Mode != ModeDocked {
		t.Fatalf("invalid mode must normalize to docked, got %q", got.GolemWindow.Mode)
	}

	// A newer schema that no longer decodes is still reported as newer, so
	// Load and the never-loaded probe agree on the same bytes.
	files[path] = []byte(`{"version":2,"state":{"golemWindow":{"x":"10"}}}`)
	if _, err := s.Load(); !errors.Is(err, ErrUnknownVersion) {
		t.Fatalf("unknown version: err = %v, want ErrUnknownVersion", err)
	}
	before := string(files[path])
	if err := save(s, Default()); !errors.Is(err, ErrUnknownVersion) {
		t.Fatalf("Save after future-version Load = %v, want blocked write", err)
	}
	if string(files[path]) != before {
		t.Fatal("future file changed after a later window preference save")
	}
}

// A missing or non-positive version is a corrupt or partial file, not one a
// newer Firn wrote: the latch is the same, the message must not blame the
// future.
func TestLoadTreatsVersionBelowOneAsCorrupt(t *testing.T) {
	for _, raw := range []string{`{}`, `{"version":0,"state":{}}`, `{"version":-1,"state":{}}`} {
		fsys, files := newMockFS(t)
		path := filepath.Join(firnDir, "app.json")
		files[path] = []byte(raw)
		s := NewStore(fsys, firnDir)
		_, err := s.Load()
		if err == nil || errors.Is(err, ErrUnknownVersion) {
			t.Fatalf("Load(%s) = %v, want a corrupt-file error that is not ErrUnknownVersion", raw, err)
		}
		if !strings.Contains(err.Error(), "version") {
			t.Fatalf("Load(%s) = %v, want the version named", raw, err)
		}
		if saveErr := save(s, Default()); saveErr == nil || errors.Is(saveErr, ErrUnknownVersion) {
			t.Fatalf("Save after Load(%s) = %v, want the same corrupt-file latch", raw, saveErr)
		}
		if string(files[path]) != raw {
			t.Fatalf("file %s changed by a blocked Save", raw)
		}

		// The never-loaded probe reaches the same verdict.
		fresh := NewStore(fsys, firnDir)
		if probeErr := save(fresh, Default()); probeErr == nil || errors.Is(probeErr, ErrUnknownVersion) {
			t.Fatalf("Save without Load over %s = %v, want the corrupt-file latch", raw, probeErr)
		}
	}
}

// Zero bytes hold no preference to preserve: an empty app.json reads as
// absent, latches nothing, and the first Save fills it (the rule the
// workspace store follows for #290).
func TestEmptyFileReadsAsAbsentAndDoesNotLatch(t *testing.T) {
	fsys, files := newMockFS(t)
	path := filepath.Join(firnDir, "app.json")
	files[path] = []byte(" \n")
	s := NewStore(fsys, firnDir)
	got, err := s.Load()
	if err != nil || got != Default() {
		t.Fatalf("Load of an empty file = (%+v, %v), want (Default(), nil)", got, err)
	}
	if err := save(s, Default()); err != nil {
		t.Fatalf("Save over an empty file after Load: %v", err)
	}
	if !strings.Contains(string(files[path]), `"version": 1`) {
		t.Fatalf("empty file not replaced by a saved envelope, got %q", files[path])
	}

	// The never-loaded probe reaches the same verdict.
	files[path] = []byte("")
	fresh := NewStore(fsys, firnDir)
	if err := save(fresh, Default()); err != nil {
		t.Fatalf("Save over an empty file without Load: %v", err)
	}
}

func TestSaveDisabledWithoutFirnDir(t *testing.T) {
	fsys, _ := newMockFS(t)
	s := NewStore(fsys, "")
	if err := save(s, Default()); err == nil {
		t.Fatal("Save with no firnDir must fail loudly rather than write a relative path")
	}
	if _, err := s.Load(); err != nil {
		t.Fatalf("Load with no firnDir must still answer defaults: %v", err)
	}
}

func TestSaveWritesVersionedEnvelope(t *testing.T) {
	fsys, files := newMockFS(t)
	s := NewStore(fsys, firnDir)
	if err := save(s, Default()); err != nil {
		t.Fatalf("Save: %v", err)
	}
	var sf StateFile
	if err := json.Unmarshal(files[filepath.Join(firnDir, "app.json")], &sf); err != nil {
		t.Fatal(err)
	}
	if sf.Version != 1 {
		t.Fatalf("Version = %d, want 1", sf.Version)
	}
}

func TestLoadReadErrorBlocksSubsequentSaveAndBytesUnchanged(t *testing.T) {
	fsys, files := newMockFS(t)
	path := filepath.Join(firnDir, "app.json")
	files[path] = []byte(`not json`)
	s := NewStore(fsys, firnDir)
	before := string(files[path])
	if _, err := s.Load(); err == nil {
		t.Fatal("Load with malformed JSON must return an error")
	}
	if err := save(s, Default()); err == nil {
		t.Fatal("Save after a failed Load must stay blocked to avoid clobbering an unreadable file")
	}
	if string(files[path]) != before {
		t.Fatal("malformed file was modified by a blocked Save")
	}
}

func TestSaveWithoutLoadProbesExistingFileAndBlocksOnFutureVersion(t *testing.T) {
	fsys, files := newMockFS(t)
	path := filepath.Join(firnDir, "app.json")
	files[path] = []byte(`{"version":2,"state":{"golemWindow":{"width":"new schema"}}}`)
	before := string(files[path])
	s := NewStore(fsys, firnDir)
	// No Load() call: Save must still refuse to clobber a future-version file.
	if err := save(s, Default()); !errors.Is(err, ErrUnknownVersion) {
		t.Fatalf("Save without a prior Load = %v, want ErrUnknownVersion", err)
	}
	if string(files[path]) != before {
		t.Fatal("future-version file changed by a Save that never called Load")
	}
}

func TestSaveWithoutLoadPreservesInvalidBody(t *testing.T) {
	fsys, files := newMockFS(t)
	path := filepath.Join(firnDir, "app.json")
	raw := `{"version":1,"state":{"golemWindow":{"width":"broken"}}}`
	files[path] = []byte(raw)
	s := NewStore(fsys, firnDir)
	for range 2 {
		err := save(s, Default())
		var decodeErr *json.UnmarshalTypeError
		if !errors.As(err, &decodeErr) {
			t.Errorf("Save without Load = %v, want the body's decode error", err)
		}
		if string(files[path]) != raw {
			t.Fatal("invalid body was overwritten by a never-loaded store")
		}
	}
}

func TestSaveWithoutLoadAndNoExistingFileWritesNormally(t *testing.T) {
	fsys, files := newMockFS(t)
	s := NewStore(fsys, firnDir)
	// No Load() call and no file on disk: Save must proceed.
	if err := save(s, Default()); err != nil {
		t.Fatalf("Save without a prior Load and no existing file: %v", err)
	}
	path := filepath.Join(firnDir, "app.json")
	if _, ok := files[path]; !ok {
		t.Fatalf("app.json not written; files = %v", keys(files))
	}
}

func TestSaveAtomicWriteFailureLeavesFileUnchanged(t *testing.T) {
	fsys, files := newMockFS(t)
	path := filepath.Join(firnDir, "app.json")
	files[path] = []byte(`{"version":1,"state":{"golemWindow":{"mode":"docked"}}}`)
	before := string(files[path])
	fsys.RenameFunc = func(oldPath, newPath string) error { return errors.New("rename failed") }
	s := NewStore(fsys, firnDir)
	if err := save(s, Default()); err == nil {
		t.Fatal("Save must propagate an atomic-write (rename) failure")
	}
	if string(files[path]) != before {
		t.Fatal("file changed despite a failed atomic rename")
	}
}

func keys(m map[string][]byte) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	return out
}
