package runprofile

import (
	"encoding/json"
	"errors"
	"firn/internal/filesystem"
	"fmt"
	"io/fs"
	"maps"
	"os"
	"strings"
	"testing"
	"time"
)

func openRecencyStore(t *testing.T, root string) *Store {
	t.Helper()
	s := NewStore(filesystem.NewOS(), root)
	if _, err := s.Load(); err != nil || len(s.Warnings) != 0 {
		t.Fatalf("Load(%s) = %v, warnings %q", root, err, s.Warnings)
	}
	return s
}

func checkRecency(t *testing.T, root string, want map[string]int64) {
	t.Helper()
	data, err := os.ReadFile(latchRecencyPath(root))
	if err != nil {
		t.Fatal(err)
	}
	var rf RecencyFile
	if err := json.Unmarshal(data, &rf); err != nil {
		t.Fatal(err)
	}
	if rf.Version != recencyFileVersion || !maps.Equal(rf.Recency, want) {
		t.Errorf("saved sidecar = %s, want version %d with %v", data, recencyFileVersion, want)
	}
	if got := recencyMap(openRecencyStore(t, root).GetState()); !maps.Equal(got, want) {
		t.Errorf("reopened recency = %v, want %v", got, want)
	}
}

func TestStoreRecencyIndependentWriters(t *testing.T) {
	t.Parallel()
	root := latchRepo(t)
	profiles := staleValidProfiles()
	staleSet(t, latchProfilesPath(root), profiles)
	a, b := openRecencyStore(t, root), openRecencyStore(t, root)
	if err := a.RecordRun("build", 100); err != nil {
		t.Fatal(err)
	}
	if err := b.RecordRun("test", 200); err != nil {
		t.Fatal(err)
	}
	checkRecency(t, root, map[string]int64{"build": 100, "test": 200})
	if err := a.RecordRun("test", 150); err != nil {
		t.Fatal(err)
	}
	if got := a.lastRunAt("test"); got != 200 {
		t.Errorf("RecordRun(test, 150) left %d in memory, want 200", got)
	}
	if err := b.RecordRun("build", 300); err != nil {
		t.Fatal(err)
	}
	checkRecency(t, root, map[string]int64{"build": 300, "test": 200})
	staleAssertFile(t, latchProfilesPath(root), profiles, "RecordRun")
}

func TestStoreRecencyOlderCopyOnDisk(t *testing.T) {
	t.Parallel()
	root := latchRepo(t)
	latchSeedRecency(t, root, map[string]int64{"build": 50, "test": 70})
	s := openRecencyStore(t, root)
	// A writer using an older copy can regress one ID while adding another.
	latchSeedRecency(t, root, map[string]int64{"build": 10, "test": 20, "lint": 80})
	if err := s.RecordRun("build", 30); err != nil {
		t.Fatal(err)
	}
	checkRecency(t, root, map[string]int64{"build": 50, "test": 70, "lint": 80})
}

func TestStoreRecencyClearAfterTransfer(t *testing.T) {
	t.Parallel()
	root := latchRepo(t)
	latchSeedRecency(t, root, map[string]int64{"moved": 1, "rerun": 2})
	a, b := openRecencyStore(t, root), openRecencyStore(t, root)
	if err := b.RecordRun("rerun", 3); err != nil {
		t.Fatal(err)
	}
	if err := a.clearRecency("rerun"); err != nil {
		t.Fatal(err)
	}
	if err := a.clearRecency("moved"); err != nil {
		t.Fatal(err)
	}
	if err := b.RecordRun("other", 4); err != nil {
		t.Fatal(err)
	}
	checkRecency(t, root, map[string]int64{"rerun": 3, "other": 4})
}

func TestStoreRecencyConcurrentWriters(t *testing.T) {
	t.Parallel()
	root := t.TempDir() // first writes must coordinate even before .firn exists
	a, b := openRecencyStore(t, root), openRecencyStore(t, root)
	start := make(chan struct{})
	done := make(chan error, 2)
	want := map[string]int64{"shared": 100}
	for _, writer := range []struct {
		store *Store
		id    string
		ts    int64
	}{{a, "build", 100}, {b, "test", 90}} {
		for ts := int64(1); ts <= 8; ts++ {
			want[fmt.Sprintf("%s-%d", writer.id, ts)] = ts
		}
		go func() {
			<-start
			for ts := int64(1); ts <= 8; ts++ {
				if err := writer.store.RecordRun(fmt.Sprintf("%s-%d", writer.id, ts), ts); err != nil {
					done <- err
					return
				}
			}
			done <- writer.store.RecordRun("shared", writer.ts)
		}()
	}
	close(start)
	for range 2 {
		if err := <-done; err != nil {
			t.Errorf("concurrent RecordRun: %v", err)
		}
	}
	checkRecency(t, root, want)
}

type recencyStartFS struct {
	*filesystem.OS
	started chan struct{}
}

func (f *recencyStartFS) Lstat(path string) (fs.FileInfo, error) {
	if f.started != nil {
		close(f.started)
		f.started = nil
	}
	return f.OS.Lstat(path)
}

func TestStoreRecencyPruneOverlapsRun(t *testing.T) {
	t.Parallel()
	root := latchRepo(t)
	latchSeedRecency(t, root, map[string]int64{"gone": 1, "build": 2})
	writer := &moveFS{OS: filesystem.NewOS()}
	pruner := &recencyStartFS{OS: filesystem.NewOS()}
	a, b := NewStore(writer, root), NewStore(pruner, root)
	for _, s := range []*Store{a, b} {
		if _, err := s.Load(); err != nil {
			t.Fatal(err)
		}
	}
	// Pause after staging the run but before rename. Require B to enter
	// PruneState and reach the filesystem while A's write is still in flight.
	done := make(chan error, 1)
	writer.afterWrite = func(string) {
		started := make(chan struct{})
		pruner.started = started
		go func() { done <- b.PruneState(nil) }()
		select {
		case <-started:
		case <-time.After(5 * time.Second):
			t.Fatal("PruneState did not enter the filesystem during RecordRun")
		}
	}
	if err := a.RecordRun("build", 10); err != nil {
		t.Fatal(err)
	}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	checkRecency(t, root, map[string]int64{"build": 10})
}

func TestStoreRecencyPruneAcrossWriters(t *testing.T) {
	t.Parallel()
	root := latchRepo(t)
	latchSeedRecency(t, root, map[string]int64{"gone": 1, "keep": 2, "changed": 3})
	a, b := openRecencyStore(t, root), openRecencyStore(t, root)
	if err := b.RecordRun("keep", 10); err != nil {
		t.Fatal(err)
	}
	if err := b.RecordRun("new", 11); err != nil {
		t.Fatal(err)
	}
	if err := b.RecordRun("changed", 12); err != nil {
		t.Fatal(err)
	}
	// A's list predates B's runs. Only "gone" is still known to be stale.
	if err := a.PruneState(map[string]bool{"keep": true}); err != nil {
		t.Fatal(err)
	}
	want := map[string]int64{"keep": 10, "new": 11, "changed": 12}
	checkRecency(t, root, want)
	// B still remembers "gone". Its next run must not resurrect that entry.
	if err := b.RecordRun("keep", 20); err != nil {
		t.Fatal(err)
	}
	want["keep"] = 20
	checkRecency(t, root, want)
}

func TestStoreRecencyNewerVersion(t *testing.T) {
	t.Parallel()
	root := latchRepo(t)
	path := latchRecencyPath(root)
	future := []byte(`{"version":2, "recency":{"gone":42}, "future":true}`)
	staleSet(t, path, future)
	s := NewStore(filesystem.NewOS(), root)
	if _, err := s.Load(); err != nil {
		t.Fatal(err)
	}
	if len(s.Warnings) != 1 || !strings.Contains(s.Warnings[0], "newer Firn") || s.lastRunAt("gone") != 0 {
		t.Errorf("Load(version 2) = %v, %q, want no recency and a newer Firn warning", s.GetState(), s.Warnings)
	}
	if err := s.PruneState(nil); err != nil {
		t.Errorf("PruneState while latched: %v", err)
	}
	staleAssertFile(t, path, future, "PruneState")
	if err := s.RecordRun("build", 50); err == nil || !strings.Contains(err.Error(), "newer Firn") {
		t.Errorf("RecordRun(version 2) = %v, want a newer Firn refusal", err)
	}
	staleAssertFile(t, path, future, "RecordRun")
}

func TestStoreRecencyChangedAfterLoad(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name  string
		write func(*Store) error
	}{
		{"record", func(s *Store) error { return s.RecordRun("build", 10) }},
		{"prune", func(s *Store) error { return s.PruneState(nil) }},
		{"clear", func(s *Store) error { return s.clearRecency("gone") }},
	} {
		for _, damage := range []struct {
			name string
			data string
		}{
			{"newer", `{"version":2,"recency":{"gone":4},"other":5}`},
			{"malformed", `{"version":1,`},
			{"oversized", strings.Repeat(" ", int(storeFileLimit)+1)},
		} {
			t.Run(tc.name+"/"+damage.name, func(t *testing.T) {
				root := latchRepo(t)
				latchSeedRecency(t, root, map[string]int64{"gone": 4})
				s := openRecencyStore(t, root)
				path := latchRecencyPath(root)
				staleSet(t, path, []byte(damage.data))
				if err := tc.write(s); err == nil {
					t.Errorf("%s after replacement succeeded, want refusal", tc.name)
				}
				staleAssertFile(t, path, []byte(damage.data), tc.name)
				if got := recencyMap(s.GetState()); !maps.Equal(got, map[string]int64{"gone": 4}) {
					t.Errorf("%s after refusal left %v, want only gone=4", tc.name, got)
				}
			})
		}
	}
}

func TestStoreRecencyUnreadableAfterLoad(t *testing.T) {
	t.Parallel()
	skipWithoutPosixModes(t)
	root := latchRepo(t)
	path := latchRecencyPath(root)
	data := []byte(`{"version":1, "recency":{"keep":5}}`)
	staleSet(t, path, data)
	s := openRecencyStore(t, root)
	if err := os.Chmod(path, 0); err != nil {
		t.Fatal(err)
	}
	if err := s.RecordRun("other", 10); !errors.Is(err, fs.ErrPermission) {
		t.Errorf("RecordRun after chmod = %v, want permission error", err)
	}
	if err := os.Chmod(path, 0o600); err != nil {
		t.Fatal(err)
	}
	staleAssertFile(t, path, data, "unreadable RecordRun")
	if err := s.RecordRun("other", 11); !errors.Is(err, fs.ErrPermission) {
		t.Errorf("RecordRun before Reload = %v, want latched refusal", err)
	}
	if _, err := s.Load(); err != nil {
		t.Fatal(err)
	}
	if err := s.RecordRun("other", 12); err != nil {
		t.Fatal(err)
	}
	checkRecency(t, root, map[string]int64{"keep": 5, "other": 12})
}

func TestStoreRecencyReplacedBeforeRename(t *testing.T) {
	t.Parallel()
	for _, op := range []string{"migration", "record", "prune", "clear"} {
		t.Run(op, func(t *testing.T) {
			root := latchRepo(t)
			path := latchRecencyPath(root)
			future := []byte(`{"version":2, "recency":["different schema"]}`)
			disk := &moveFS{OS: filesystem.NewOS(), afterWrite: func(string) {
				staleSet(t, path, future)
			}}
			if op == "migration" {
				staleSet(t, latchProfilesPath(root), []byte(`{"version":3,"profileState":{"old":{"lastRunAt":1}}}`))
			} else {
				latchSeedRecency(t, root, map[string]int64{"old": 1})
			}
			s := NewStore(disk, root)
			if _, err := s.Load(); err != nil {
				t.Fatal(err)
			}
			var err error
			switch op {
			case "migration":
				if len(s.Warnings) != 1 || !strings.Contains(s.Warnings[0], "newer Firn") {
					t.Errorf("migration warnings = %q, want a newer Firn warning", s.Warnings)
				}
				err = s.RecordRun("build", 2)
			case "record":
				err = s.RecordRun("build", 2)
			case "prune":
				err = s.PruneState(nil)
			case "clear":
				err = s.clearRecency("old")
			}
			if !errors.Is(err, errNewerRecencyVersion) {
				t.Errorf("%s after staging = %v, want a newer version refusal", op, err)
			}
			staleAssertFile(t, path, future, op)
		})
	}
}

func TestStoreRecencyNoopEditPreservesMemoryMaxima(t *testing.T) {
	t.Parallel()
	root := latchRepo(t)
	latchSeedRecency(t, root, map[string]int64{"gone": 1, "keep": 100})
	s := openRecencyStore(t, root)
	// An older copy updates "gone" (making PruneState a no-op) while regressing "keep".
	older := []byte(`{"version":1,"recency":{"gone":5,"keep":50}}`)
	staleSet(t, latchRecencyPath(root), older)
	if err := s.PruneState(map[string]bool{"keep": true}); err != nil {
		t.Fatal(err)
	}
	staleAssertFile(t, latchRecencyPath(root), older, "no-op PruneState")
	if got := s.lastRunAt("keep"); got != 100 {
		t.Errorf("no-op PruneState regressed in-memory keep to %d, want 100", got)
	}
}

func TestStoreRecencyRefusalAfterLoadSurfacesInSnapshotUntilReload(t *testing.T) {
	t.Parallel()
	root := latchRepo(t)
	staleSet(t, latchProfilesPath(root), staleValidProfiles())
	m := latchLoad(t, root)
	if w := m.Snapshot().LoadWarnings; len(w) != 0 {
		t.Fatalf("clean load produced warnings: %q", w)
	}

	rpath := latchRecencyPath(root)
	future := []byte(`{"version":2,"recency":{"keep-a":5},"future":true}`)
	staleSet(t, rpath, future)
	id := latchDetectedID(t, m)

	err := m.RecordRun(id, 99)
	if !errors.Is(err, ErrRecencyRefused) {
		t.Fatalf("RecordRun after v2 replacement = %v, want ErrRecencyRefused", err)
	}
	// A second refused run must not stack a second notice.
	if err := m.RecordRun(id, 100); !errors.Is(err, ErrRecencyRefused) {
		t.Fatalf("second RecordRun = %v, want latched ErrRecencyRefused", err)
	}
	staleAssertFile(t, rpath, future, "RecordRun")

	warnings := m.Snapshot().LoadWarnings
	if len(warnings) != 1 {
		t.Fatalf("want exactly one notice in Snapshot().LoadWarnings, got %q", warnings)
	}
	for _, want := range []string{rpath, "newer Firn", "Reload in the Run Profiles panel"} {
		if !strings.Contains(warnings[0], want) {
			t.Errorf("notice %q does not name %q", warnings[0], want)
		}
	}

	latchSeedRecency(t, root, map[string]int64{"keep-a": 5})
	if err := m.Load(); err != nil {
		t.Fatalf("reload: %v", err)
	}
	if w := m.Snapshot().LoadWarnings; len(w) != 0 {
		t.Fatalf("reload after repair left warnings: %q", w)
	}
	if err := m.RecordRun(id, 101); err != nil {
		t.Fatalf("RecordRun after repair and reload: %v", err)
	}
	checkRecency(t, root, map[string]int64{"keep-a": 5, id: 101})
}
