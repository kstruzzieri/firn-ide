package runprofile

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"firn/internal/filesystem"
)

// cloudFS reports files as Windows does a OneDrive placeholder: irregular, so
// the bounded reader refuses them, while an ordinary open works.
type cloudFS struct{ *filesystem.OS }

type irregularInfo struct{ fs.FileInfo }

func (irregularInfo) Mode() fs.FileMode { return fs.ModeIrregular | 0o644 }

func (c cloudFS) Lstat(path string) (fs.FileInfo, error) {
	info, err := c.OS.Lstat(path)
	if err == nil && info.Mode().IsRegular() {
		info = irregularInfo{info}
	}
	return info, err
}

func (c cloudFS) ReadFileLimited(path string, limit int64) ([]byte, fs.FileInfo, error) {
	info, err := c.Lstat(path)
	if err != nil {
		return nil, nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, info, filesystem.ErrPathTypeMismatch
	}
	return c.OS.ReadFileLimited(path, limit)
}

func TestStoreCloudPlaceholderLoadsAndSaves(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, profilesFileName)
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	saved := `{"version": 1, "profiles": [{"id": "p1", "name": "Dev", "type": "single", "source": "user", "command": "npm run dev"}]}`
	if err := os.WriteFile(path, []byte(saved), 0o644); err != nil {
		t.Fatal(err)
	}
	store := NewStore(cloudFS{filesystem.NewOS()}, root)

	profiles, err := store.Load()
	if err != nil || len(profiles) != 1 || profiles[0].Name != "Dev" {
		t.Fatalf("Load = %+v, %v; want the saved profile", profiles, err)
	}
	profiles[0].Name = "Renamed"
	if err := store.Save(profiles[0]); err != nil {
		t.Fatalf("Save: %v", err)
	}
	if data, err := os.ReadFile(path); err != nil || !strings.Contains(string(data), "Renamed") {
		t.Errorf("the file has %q, %v; want the new name", data, err)
	}
}

// Reading a placeholder can bring down a version newer than the one the save
// has just compared.
func TestStoreCloudRevisionArrivingDuringASaveIsKept(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, profilesFileName)
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	const saved = `{"version": 1, "profiles": [{"id": "p1", "name": "Dev", "type": "single", "source": "user", "command": "npm run dev"}]}`
	if err := os.WriteFile(path, []byte(saved), 0o644); err != nil {
		t.Fatal(err)
	}
	newer := strings.Replace(saved, "npm run dev", "npm start", 1)
	cloud := &syncingFS{cloudFS: cloudFS{filesystem.NewOS()}, path: path, newer: newer}
	store := NewStore(cloud, root)
	profiles, err := store.Load()
	if err != nil {
		t.Fatal(err)
	}
	cloud.reads = 0
	profiles[0].Name = "Renamed"

	if err := store.Save(profiles[0]); err == nil {
		t.Error("Save reported success over a newer file")
	}
	if data, _ := os.ReadFile(path); string(data) != newer {
		t.Errorf("the newer file was replaced with %s", data)
	}
}

// syncingFS receives newer from the cloud after the first read counted.
type syncingFS struct {
	cloudFS
	path, newer string
	reads       int
}

func (s *syncingFS) ReadFileLimited(path string, limit int64) ([]byte, fs.FileInfo, error) {
	if path == s.path {
		if s.reads++; s.reads == 2 {
			_ = os.WriteFile(path, []byte(s.newer), 0o644)
		}
	}
	return s.cloudFS.ReadFileLimited(path, limit)
}

func TestStoreCloudRecencyLoadsAndRecords(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, recencyFileName)
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(`{"version": 1, "recency": {"p1": 100}}`), 0o644); err != nil {
		t.Fatal(err)
	}
	store := NewStore(cloudFS{filesystem.NewOS()}, root)

	if _, err := store.Load(); err != nil {
		t.Fatalf("Load: %v", err)
	}
	if got := store.GetState()["p1"].LastRunAt; got != 100 {
		t.Fatalf("LastRunAt = %d, want 100", got)
	}
	if err := store.RecordRun("p1", 200); err != nil {
		t.Fatalf("RecordRun: %v", err)
	}
	if data, err := os.ReadFile(path); err != nil || !strings.Contains(string(data), "200") {
		t.Errorf("recency file has %q, %v; want 200", data, err)
	}
}

// An irregular entry at run-recency.json that fails the bounded read (a link
// or an oversized file) must not be replaced by RecordRun.
func TestStoreCloudIrregularRecencyWriteRefused(t *testing.T) {
	t.Run("unsafe path latches", func(t *testing.T) {
		root := t.TempDir()
		path := filepath.Join(root, recencyFileName)
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(`{"version": 1, "recency": {"p1": 100}}`), 0o644); err != nil {
			t.Fatal(err)
		}
		fsys := &refusedIrregularFS{cloudFS: cloudFS{filesystem.NewOS()}, target: path}
		store := NewStore(fsys, root)
		if _, err := store.Load(); err != nil {
			t.Fatalf("Load: %v", err)
		}
		fsys.refuse = true

		assertRefused(t, store.RecordRun("p1", 200), filesystem.ErrSymlinkRefused, recencyPathRefusal)
		if got := store.PathRefusals(); len(got) != 1 {
			t.Fatalf("PathRefusals = %v, want one latched refusal", got)
		}
		if data, err := os.ReadFile(path); err != nil || strings.Contains(string(data), "200") {
			t.Errorf("recency file was overwritten: %q, %v", data, err)
		}
	})

	t.Run("oversized fails without latching", func(t *testing.T) {
		root := t.TempDir()
		path := filepath.Join(root, recencyFileName)
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(`{"version": 1, "recency": {"p1": 100}}`), 0o644); err != nil {
			t.Fatal(err)
		}
		store := NewStore(cloudFS{filesystem.NewOS()}, root)
		if _, err := store.Load(); err != nil {
			t.Fatalf("Load: %v", err)
		}
		oversized := strings.Repeat(" ", int(storeFileLimit)+1)
		if err := os.WriteFile(path, []byte(oversized), 0o644); err != nil {
			t.Fatal(err)
		}

		err := store.RecordRun("p1", 200)
		if !errors.Is(err, filesystem.ErrFileTooLarge) {
			t.Fatalf("RecordRun = %v, want ErrFileTooLarge", err)
		}
		if got := store.PathRefusals(); len(got) != 0 {
			t.Fatalf("PathRefusals = %v, want none for a size limit refusal", got)
		}
	})
}

// refusedIrregularFS simulates a Windows junction at target after Load: Lstat
// reports ModeIrregular while ReadFileLimited refuses it with ErrSymlinkRefused.
type refusedIrregularFS struct {
	cloudFS
	target string
	refuse bool
}

func (r *refusedIrregularFS) ReadFileLimited(path string, limit int64) ([]byte, fs.FileInfo, error) {
	if r.refuse && path == r.target {
		return nil, nil, filesystem.ErrSymlinkRefused
	}
	return r.cloudFS.ReadFileLimited(path, limit)
}
