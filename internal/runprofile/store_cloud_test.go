package runprofile

import (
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
