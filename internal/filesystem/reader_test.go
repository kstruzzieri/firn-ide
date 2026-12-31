package filesystem

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io/fs"
	"log"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// mockDirEntry implements fs.DirEntry for testing.
type mockDirEntry struct {
	name  string
	isDir bool
	mode  fs.FileMode
	info  fs.FileInfo
}

func (m *mockDirEntry) Name() string               { return m.name }
func (m *mockDirEntry) IsDir() bool                { return m.isDir }
func (m *mockDirEntry) Type() fs.FileMode          { return m.mode }
func (m *mockDirEntry) Info() (fs.FileInfo, error) { return m.info, nil }

// mockFileInfo implements fs.FileInfo for testing.
type mockFileInfo struct {
	name    string
	size    int64
	mode    fs.FileMode
	modTime time.Time
	isDir   bool
}

func (m *mockFileInfo) Name() string       { return m.name }
func (m *mockFileInfo) Size() int64        { return m.size }
func (m *mockFileInfo) Mode() fs.FileMode  { return m.mode }
func (m *mockFileInfo) ModTime() time.Time { return m.modTime }
func (m *mockFileInfo) IsDir() bool        { return m.isDir }
func (m *mockFileInfo) Sys() any           { return nil }

func TestMockImplementsInterface(t *testing.T) {
	var _ FileSystem = (*Mock)(nil)
}

func TestMockReadFile(t *testing.T) {
	mock := &Mock{
		ReadFileFunc: func(path string) ([]byte, error) {
			return []byte("test content"), nil
		},
	}

	content, err := mock.ReadFile("/test/path")
	if err != nil {
		t.Errorf("Unexpected error: %v", err)
	}
	if string(content) != "test content" {
		t.Errorf("Expected 'test content', got %q", string(content))
	}
}

func TestReadDirectory_ReturnsEntries(t *testing.T) {
	modTime := time.Now()
	mockFS := &Mock{
		ReadDirFunc: func(path string) ([]fs.DirEntry, error) {
			if path == "/test" {
				return []fs.DirEntry{
					&mockDirEntry{name: "file1.txt", isDir: false},
					&mockDirEntry{name: "file2.go", isDir: false},
					&mockDirEntry{name: "subdir", isDir: true},
				}, nil
			}
			return nil, nil
		},
		StatFunc: func(path string) (fs.FileInfo, error) {
			return &mockFileInfo{
				name:    "test",
				size:    100,
				modTime: modTime,
				isDir:   false,
			}, nil
		},
	}

	reader := NewDirectoryReader(mockFS)
	entries, err := reader.ReadDirectory(t.Context(), "/test")

	if err != nil {
		t.Fatalf("Unexpected error: %v", err)
	}
	if len(entries) != 3 {
		t.Errorf("Expected 3 entries, got %d", len(entries))
	}
}

func TestReadDirectory_IncludesMetadata(t *testing.T) {
	modTime := time.Date(2024, 1, 15, 10, 30, 0, 0, time.UTC)
	mockFS := &Mock{
		ReadDirFunc: func(path string) ([]fs.DirEntry, error) {
			return []fs.DirEntry{
				&mockDirEntry{
					name:  "test.txt",
					isDir: false,
					info: &mockFileInfo{
						name:    "test.txt",
						size:    1024,
						modTime: modTime,
						isDir:   false,
					},
				},
			}, nil
		},
		StatFunc: func(path string) (fs.FileInfo, error) {
			return &mockFileInfo{
				name:    "test.txt",
				size:    1024,
				modTime: modTime,
				isDir:   false,
			}, nil
		},
	}

	reader := NewDirectoryReader(mockFS)
	entries, err := reader.ReadDirectory(t.Context(), "/test")

	if err != nil {
		t.Fatalf("Unexpected error: %v", err)
	}
	if len(entries) != 1 {
		t.Fatalf("Expected 1 entry, got %d", len(entries))
	}

	entry := entries[0]
	if entry.Name != "test.txt" {
		t.Errorf("Expected name 'test.txt', got %q", entry.Name)
	}
	if entry.Size != 1024 {
		t.Errorf("Expected size 1024, got %d", entry.Size)
	}
	if !entry.ModTime.Equal(modTime) {
		t.Errorf("Expected modTime %v, got %v", modTime, entry.ModTime)
	}
	if entry.IsDir {
		t.Error("Expected IsDir to be false")
	}
}

func TestReadDirectory_StatFailureKeepsEntryUnreadable(t *testing.T) {
	unknownPath := filepath.Join("/test", "unknown.txt")
	mockFS := &Mock{
		ReadDirFunc: func(path string) ([]fs.DirEntry, error) {
			return []fs.DirEntry{
				&mockDirEntry{name: "healthy.txt"},
				&mockDirEntry{name: "unknown.txt"},
			}, nil
		},
		StatFunc: func(path string) (fs.FileInfo, error) {
			if path == unknownPath {
				return nil, errors.New("metadata unavailable")
			}
			return &mockFileInfo{name: "healthy.txt", size: 12, modTime: time.Now()}, nil
		},
	}

	entries, err := NewDirectoryReader(mockFS).ReadDirectory(t.Context(), "/test")
	if err != nil {
		t.Fatalf("ReadDirectory(/test): %v", err)
	}
	if len(entries) != 2 {
		t.Fatalf("visible DirEntry must not disappear on Stat failure, got %+v", entries)
	}
	if entries[0].Name != "healthy.txt" || entries[0].Unreadable {
		t.Errorf("healthy entry changed: %+v", entries[0])
	}
	if entries[1].Name != "unknown.txt" || entries[1].Path != unknownPath || !entries[1].Unreadable {
		t.Errorf("failed metadata must remain visible and marked unreadable: %+v", entries[1])
	}
}

func TestReadDirectory_StatFailureDoesNotDescend(t *testing.T) {
	restrictedPath := filepath.Join("/test", "restricted")
	readablePath := filepath.Join("/test", "readable")
	restrictedRead := false
	mockFS := &Mock{
		ReadDirFunc: func(path string) ([]fs.DirEntry, error) {
			switch path {
			case "/test":
				return []fs.DirEntry{
					&mockDirEntry{name: "restricted", isDir: true},
					&mockDirEntry{name: "readable", isDir: true},
				}, nil
			case restrictedPath:
				restrictedRead = true
				return []fs.DirEntry{&mockDirEntry{name: "unknown.txt"}}, nil
			case readablePath:
				return []fs.DirEntry{&mockDirEntry{name: "visible.txt"}}, nil
			}
			return nil, nil
		},
		StatFunc: func(path string) (fs.FileInfo, error) {
			if path == restrictedPath {
				return nil, errors.New("metadata unavailable")
			}
			return &mockFileInfo{modTime: time.Now()}, nil
		},
	}

	entries, err := NewDirectoryReader(mockFS).ReadDirectory(t.Context(), "/test")
	if err != nil {
		t.Fatalf("ReadDirectory(/test): %v", err)
	}
	if restrictedRead {
		t.Fatal("must not descend after the directory metadata read failed")
	}
	if !entries[1].Unreadable || entries[1].Children != nil {
		t.Errorf("restricted directory must stay visible, marked, and unloaded: %+v", entries[1])
	}
	if len(entries[0].Children) != 1 || entries[0].Children[0].Name != "visible.txt" {
		t.Errorf("readable sibling descendants changed: %+v", entries[0])
	}
}

func TestFileEntryJSON_OmitsFalseAndCarriesTrueUnreadable(t *testing.T) {
	readable, err := json.Marshal(FileEntry{Name: "readable"})
	if err != nil {
		t.Fatalf("Marshal(readable): %v", err)
	}
	if strings.Contains(string(readable), "Unreadable") || strings.Contains(string(readable), "unreadable") {
		t.Fatalf("readable JSON must omit unreadable, got %s", readable)
	}

	unreadable, err := json.Marshal(FileEntry{Name: "restricted", Unreadable: true})
	if err != nil {
		t.Fatalf("Marshal(unreadable): %v", err)
	}
	if !strings.Contains(string(unreadable), `"unreadable":true`) {
		t.Fatalf("unreadable JSON must carry the optional marker, got %s", unreadable)
	}
}

func TestReadDirectory_NestedStructure(t *testing.T) {
	modTime := time.Now()
	root := filepath.FromSlash("/test")
	subdir := filepath.Join(root, "subdir")
	mockFS := &Mock{
		ReadDirFunc: func(path string) ([]fs.DirEntry, error) {
			switch path {
			case root:
				return []fs.DirEntry{
					&mockDirEntry{name: "subdir", isDir: true},
				}, nil
			case subdir:
				return []fs.DirEntry{
					&mockDirEntry{name: "nested.txt", isDir: false},
				}, nil
			}
			return nil, nil
		},
		StatFunc: func(path string) (fs.FileInfo, error) {
			return &mockFileInfo{
				size:    100,
				modTime: modTime,
			}, nil
		},
	}

	reader := NewDirectoryReader(mockFS)
	entries, err := reader.ReadDirectory(t.Context(), root)

	if err != nil {
		t.Fatalf("Unexpected error: %v", err)
	}
	if len(entries) != 1 {
		t.Fatalf("Expected 1 entry, got %d", len(entries))
	}
	if !entries[0].IsDir {
		t.Error("Expected first entry to be a directory")
	}
	if len(entries[0].Children) != 1 {
		t.Errorf("Expected 1 child in subdir, got %d", len(entries[0].Children))
	}
	if entries[0].Children[0].Name != "nested.txt" {
		t.Errorf("Expected nested file name 'nested.txt', got %q", entries[0].Children[0].Name)
	}
}

func TestReadDirectory_RespectsGitignore(t *testing.T) {
	modTime := time.Now()
	root := filepath.FromSlash("/test")
	gitignorePath := filepath.Join(root, ".gitignore")
	mockFS := &Mock{
		ReadDirFunc: func(path string) ([]fs.DirEntry, error) {
			if path == root {
				return []fs.DirEntry{
					&mockDirEntry{name: ".gitignore", isDir: false},
					&mockDirEntry{name: "keep.txt", isDir: false},
					&mockDirEntry{name: "node_modules", isDir: true},
					&mockDirEntry{name: "dist", isDir: true},
				}, nil
			}
			return nil, nil
		},
		ReadFileFunc: func(path string) ([]byte, error) {
			if path == gitignorePath {
				return []byte("node_modules/\ndist/\n"), nil
			}
			return nil, nil
		},
		StatFunc: func(path string) (fs.FileInfo, error) {
			return &mockFileInfo{
				size:    100,
				modTime: modTime,
			}, nil
		},
	}

	reader := NewDirectoryReader(mockFS)
	entries, err := reader.ReadDirectory(t.Context(), root)

	if err != nil {
		t.Fatalf("Unexpected error: %v", err)
	}

	// Should only have .gitignore and keep.txt, not node_modules or dist
	if len(entries) != 2 {
		t.Errorf("Expected 2 entries (gitignore + keep.txt), got %d", len(entries))
	}

	names := make(map[string]bool)
	for _, e := range entries {
		names[e.Name] = true
	}

	if names["node_modules"] {
		t.Error("node_modules should be filtered by .gitignore")
	}
	if names["dist"] {
		t.Error("dist should be filtered by .gitignore")
	}
}

// TestReadDirectory_ListsDotFoldersButNotVCSMetadata (#450): the tree lists
// dot-folders such as .github, and the frontend's Show hidden folders toggle
// filters them; version-control metadata never reaches it.
func TestReadDirectory_ListsDotFoldersButNotVCSMetadata(t *testing.T) {
	modTime := time.Now()
	mockFS := &Mock{
		ReadDirFunc: func(path string) ([]fs.DirEntry, error) {
			if path == "/test" {
				return []fs.DirEntry{
					&mockDirEntry{name: ".git", isDir: true},
					&mockDirEntry{name: ".hg", isDir: true},
					&mockDirEntry{name: ".svn", isDir: true},
					&mockDirEntry{name: ".github", isDir: true},
					&mockDirEntry{name: "src", isDir: true},
					&mockDirEntry{name: ".env", isDir: false},
					&mockDirEntry{name: "main.go", isDir: false},
				}, nil
			}
			return nil, nil
		},
		StatFunc: func(path string) (fs.FileInfo, error) {
			return &mockFileInfo{
				size:    100,
				modTime: modTime,
			}, nil
		},
	}

	reader := NewDirectoryReader(mockFS)
	entries, err := reader.ReadDirectory(t.Context(), "/test")
	if err != nil {
		t.Fatalf("Unexpected error: %v", err)
	}

	names := make(map[string]bool)
	for _, e := range entries {
		names[e.Name] = true
	}

	for _, vcs := range []string{".git", ".hg", ".svn"} {
		if names[vcs] {
			t.Errorf("%s directory should be hidden from the tree", vcs)
		}
	}
	if !names[".github"] {
		t.Error(".github directory should be listed")
	}
	// Normal dir and dot-files must remain visible.
	if !names["src"] {
		t.Error("src directory should be visible")
	}
	if !names[".env"] {
		t.Error(".env file should remain visible")
	}
	if !names["main.go"] {
		t.Error("main.go file should be visible")
	}
}

func TestReadDirectory_HandlesPermissionError(t *testing.T) {
	modTime := time.Now()
	permErr := errors.New("permission denied")
	root := filepath.FromSlash("/test")
	accessiblePath := filepath.Join(root, "accessible")
	restrictedPath := filepath.Join(root, "restricted")

	mockFS := &Mock{
		ReadDirFunc: func(path string) ([]fs.DirEntry, error) {
			switch path {
			case root:
				return []fs.DirEntry{
					&mockDirEntry{name: "accessible", isDir: true},
					&mockDirEntry{name: "restricted", isDir: true},
				}, nil
			case accessiblePath:
				return []fs.DirEntry{
					&mockDirEntry{name: "file.txt", isDir: false},
				}, nil
			case restrictedPath:
				return nil, permErr
			}
			return nil, nil
		},
		StatFunc: func(path string) (fs.FileInfo, error) {
			return &mockFileInfo{
				size:    100,
				modTime: modTime,
			}, nil
		},
	}

	reader := NewDirectoryReader(mockFS)
	entries, err := reader.ReadDirectory(t.Context(), root)

	// Should not return error for permission denied on subdirectory
	if err != nil {
		t.Fatalf("Should not error on subdirectory permission denied: %v", err)
	}

	// Should still return accessible directory
	if len(entries) != 2 {
		t.Errorf("Expected 2 entries, got %d", len(entries))
	}

	// accessible should have children, restricted should remain unreadable and unloaded
	for _, entry := range entries {
		if entry.Name == "accessible" {
			if entry.Unreadable {
				t.Error("Expected accessible to remain readable")
			}
			if len(entry.Children) != 1 {
				t.Errorf("Expected accessible to have 1 child, got %d", len(entry.Children))
			}
		}
		if entry.Name == "restricted" {
			if !entry.Unreadable {
				t.Error("Expected restricted to be marked unreadable")
			}
			if entry.Children != nil {
				t.Errorf("Expected restricted children to remain unknown, got %v", entry.Children)
			}
		}
	}
}

func TestReadDirectory_PermissionSmoke(t *testing.T) {
	root := t.TempDir()
	writeDirectoryFixture(t, root, map[string]string{
		"readable/file.txt":     "",
		"restricted/hidden.txt": "",
	})
	restrictedPath := filepath.Join(root, "restricted")
	if err := os.Chmod(restrictedPath, 0); err != nil {
		t.Skipf("cannot create an unreadable directory on this platform: %v", err)
	}
	t.Cleanup(func() {
		if err := os.Chmod(restrictedPath, 0o755); err != nil {
			t.Errorf("restore restricted directory permissions: %v", err)
		}
	})
	if _, err := os.ReadDir(restrictedPath); err == nil {
		t.Skip("mode 000 does not deny directory reads for this platform or account")
	}

	entries, err := NewDirectoryReader(&OS{}).ReadDirectory(t.Context(), root)
	if err != nil {
		t.Fatalf("ReadDirectory(root): %v", err)
	}
	if len(entries) != 2 {
		t.Fatalf("want both readable and restricted siblings, got %+v", entries)
	}
	for _, entry := range entries {
		switch entry.Name {
		case "readable":
			if entry.Unreadable || len(entry.Children) != 1 {
				t.Errorf("readable sibling changed: %+v", entry)
			}
		case "restricted":
			if !entry.Unreadable {
				t.Errorf("restricted sibling must be marked unreadable: %+v", entry)
			}
		}
	}
}

func TestReadDirectory_InvalidPath(t *testing.T) {
	mockFS := &Mock{
		ReadDirFunc: func(path string) ([]fs.DirEntry, error) {
			return nil, errors.New("no such file or directory")
		},
	}

	reader := NewDirectoryReader(mockFS)
	_, err := reader.ReadDirectory(t.Context(), "/nonexistent")

	if err == nil {
		t.Error("Expected error for invalid path")
	}
}

func TestReadDirectory_EmptyDirectory(t *testing.T) {
	mockFS := &Mock{
		ReadDirFunc: func(path string) ([]fs.DirEntry, error) {
			return []fs.DirEntry{}, nil
		},
	}

	reader := NewDirectoryReader(mockFS)
	entries, err := reader.ReadDirectory(t.Context(), "/empty")

	if err != nil {
		t.Fatalf("Unexpected error: %v", err)
	}
	if entries == nil {
		t.Error("Expected empty slice, got nil")
	}
	if len(entries) != 0 {
		t.Errorf("Expected 0 entries, got %d", len(entries))
	}
}

func TestReadDirectoryShallow_ImmediateChildrenOnly(t *testing.T) {
	modTime := time.Now()
	root := filepath.FromSlash("/test")
	subdir := filepath.Join(root, "subdir")
	calledPaths := map[string]bool{}
	mockFS := &Mock{
		ReadDirFunc: func(path string) ([]fs.DirEntry, error) {
			calledPaths[path] = true
			switch path {
			case root:
				return []fs.DirEntry{
					&mockDirEntry{name: "subdir", isDir: true},
					&mockDirEntry{name: "top.txt", isDir: false},
				}, nil
			case subdir:
				return []fs.DirEntry{
					&mockDirEntry{name: "deep.txt", isDir: false},
				}, nil
			}
			return nil, nil
		},
		StatFunc: func(path string) (fs.FileInfo, error) {
			return &mockFileInfo{size: 100, modTime: modTime}, nil
		},
	}

	reader := NewDirectoryReader(mockFS)
	entries, err := reader.ReadDirectoryShallow(t.Context(), root, root)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(entries) != 2 {
		t.Fatalf("want 2 entries, got %d", len(entries))
	}
	if !entries[0].IsDir || entries[0].Name != "subdir" {
		t.Fatalf("want dir 'subdir' first, got %+v", entries[0])
	}
	if entries[0].Children != nil {
		t.Fatalf("want nil children for shallow dir, got %v", entries[0].Children)
	}
	if calledPaths[subdir] {
		t.Fatalf("shallow read must NOT descend into %s", subdir)
	}
}

func TestReadDirectoryShallow_EmptyDir(t *testing.T) {
	mockFS := &Mock{
		ReadDirFunc: func(path string) ([]fs.DirEntry, error) { return []fs.DirEntry{}, nil },
		StatFunc:    func(path string) (fs.FileInfo, error) { return &mockFileInfo{}, nil },
	}
	entries, err := NewDirectoryReader(mockFS).ReadDirectoryShallow(t.Context(), "/empty", "/empty")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(entries) != 0 {
		t.Fatalf("want 0 entries, got %d", len(entries))
	}
}

func TestReadDirectoryShallow_RootFailureReturnsError(t *testing.T) {
	permissionErr := errors.New("permission denied")
	mockFS := &Mock{
		ReadDirFunc: func(path string) ([]fs.DirEntry, error) {
			return nil, permissionErr
		},
	}

	_, err := NewDirectoryReader(mockFS).ReadDirectoryShallow(t.Context(), "/test", "/test")
	if !errors.Is(err, permissionErr) {
		t.Fatalf("root failure must remain actionable, got %v", err)
	}
}

func TestReadDirectoryShallow_RespectsGitignoreAndDotDirs(t *testing.T) {
	modTime := time.Now()
	root := filepath.FromSlash("/test")
	gitignorePath := filepath.Join(root, ".gitignore")
	mockFS := &Mock{
		ReadDirFunc: func(path string) ([]fs.DirEntry, error) {
			if path == root {
				return []fs.DirEntry{
					&mockDirEntry{name: ".gitignore", isDir: false},
					&mockDirEntry{name: "keep.txt", isDir: false},
					&mockDirEntry{name: "node_modules", isDir: true},
					&mockDirEntry{name: ".git", isDir: true},
				}, nil
			}
			return nil, nil
		},
		ReadFileFunc: func(path string) ([]byte, error) {
			if path == gitignorePath {
				return []byte("node_modules/\n"), nil
			}
			return nil, nil
		},
		StatFunc: func(path string) (fs.FileInfo, error) {
			return &mockFileInfo{size: 100, modTime: modTime}, nil
		},
	}
	entries, err := NewDirectoryReader(mockFS).ReadDirectoryShallow(t.Context(), root, root)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	names := map[string]bool{}
	for _, e := range entries {
		names[e.Name] = true
	}
	if names["node_modules"] || names[".git"] {
		t.Fatalf("gitignore/dot-dir not respected: %v", names)
	}
	if !names[".gitignore"] || !names["keep.txt"] {
		t.Fatalf("expected .gitignore + keep.txt visible: %v", names)
	}
}

func TestReadDirectoryShallow_UsesParentGitignore(t *testing.T) {
	modTime := time.Now()
	root := filepath.FromSlash("/test")
	src := filepath.Join(root, "src")
	gitignorePath := filepath.Join(root, ".gitignore")
	mockFS := &Mock{
		ReadDirFunc: func(path string) ([]fs.DirEntry, error) {
			if path == src {
				return []fs.DirEntry{
					&mockDirEntry{name: "keep.txt", isDir: false},
					&mockDirEntry{name: "debug.log", isDir: false},
					&mockDirEntry{name: "node_modules", isDir: true},
				}, nil
			}
			return nil, nil
		},
		ReadFileFunc: func(path string) ([]byte, error) {
			if path == gitignorePath {
				return []byte("node_modules/\n*.log\n"), nil
			}
			return nil, fs.ErrNotExist
		},
		StatFunc: func(path string) (fs.FileInfo, error) {
			return &mockFileInfo{size: 100, modTime: modTime}, nil
		},
	}
	entries, err := NewDirectoryReader(mockFS).ReadDirectoryShallow(t.Context(), src, root)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(entries) != 1 || entries[0].Name != "keep.txt" {
		t.Fatalf("expected only keep.txt after parent .gitignore, got %+v", entries)
	}
}

func TestReadDirectory_NestedGitignoreRules(t *testing.T) {
	root := nestedGitignoreFixture(t)

	entries, err := NewDirectoryReader(&OS{}).ReadDirectory(t.Context(), root)
	if err != nil {
		t.Fatalf("ReadDirectory() error = %v", err)
	}
	paths := entryPaths(t, root, entries)

	for _, path := range []string{
		".gitignore",
		"artifacts",
		"builder",
		"builder/root.txt",
		"class-1.txt",
		"keep.tmp",
		"src/.gitignore",
		"src/keep.log",
		"src/nested/.gitignore",
		"src/nested/drop.log",
		"src/nested/local-only.txt",
		"sibling/local-only.txt",
		"sibling/nested-only.txt",
		"sibling/vendor",
	} {
		if !paths[path] {
			t.Errorf("expected %q to be visible", path)
		}
	}
	for _, path := range []string{
		"build",
		"class-a.txt",
		"drop.tmp",
		"artifacts/output.bin",
		"src/drop.log",
		"src/local-only.txt",
		"src/nested/nested-only.txt",
		"src/vendor",
		"sibling/keep.log",
	} {
		if paths[path] {
			t.Errorf("expected %q to be ignored", path)
		}
	}
}

func TestReadDirectoryShallow_NestedGitignoreRules(t *testing.T) {
	root := nestedGitignoreFixture(t)

	tests := []struct {
		path    string
		visible []string
		hidden  []string
	}{
		{root, []string{".gitignore", "artifacts", "builder", "class-1.txt", "keep.tmp", "src", "sibling"}, []string{"build", "class-a.txt", "drop.tmp"}},
		{filepath.Join(root, "artifacts"), nil, []string{"output.bin"}},
		{filepath.Join(root, "src"), []string{".gitignore", "keep.log", "nested"}, []string{"drop.log", "local-only.txt", "vendor"}},
		{filepath.Join(root, "src", "nested"), []string{".gitignore", "drop.log", "local-only.txt"}, []string{"nested-only.txt"}},
		{filepath.Join(root, "src", "vendor"), nil, []string{"dependency.go"}},
		{filepath.Join(root, "sibling"), []string{"local-only.txt", "nested-only.txt", "vendor"}, []string{"keep.log"}},
	}

	reader := NewDirectoryReader(&OS{})
	for _, test := range tests {
		entries, err := reader.ReadDirectoryShallow(t.Context(), test.path, root)
		if err != nil {
			t.Fatalf("ReadDirectoryShallow(%q) error = %v", test.path, err)
		}
		names := make(map[string]bool, len(entries))
		for _, entry := range entries {
			names[entry.Name] = true
		}
		for _, name := range test.visible {
			if !names[name] {
				t.Errorf("ReadDirectoryShallow(%q): expected %q to be visible", test.path, name)
			}
		}
		for _, name := range test.hidden {
			if names[name] {
				t.Errorf("ReadDirectoryShallow(%q): expected %q to be ignored", test.path, name)
			}
		}
	}
}

func TestReadDirectory_MalformedAndEmptyPatternsAreSkipped(t *testing.T) {
	root := t.TempDir()
	writeDirectoryFixture(t, root, map[string]string{
		// "bad[pattern" is an unterminated character class (path.Match rejects
		// it); "/" normalizes to an empty pattern. Both must be dropped at load
		// without disturbing the valid rules around them, and "logs/**" must
		// still match through the double-star fast path.
		".gitignore":      "*.log\nbad[pattern\n/\nlogs/**\n",
		"app.log":         "",
		"keep.txt":        "",
		"bad[pattern":     "",
		"logs/deep/a.txt": "",
		"logs/b.txt":      "",
	})

	entries, err := NewDirectoryReader(&OS{}).ReadDirectory(t.Context(), root)
	if err != nil {
		t.Fatalf("ReadDirectory() error = %v", err)
	}
	paths := entryPaths(t, root, entries)

	for _, p := range []string{"keep.txt", "bad[pattern", "logs"} {
		if !paths[p] {
			t.Errorf("expected %q to be visible (invalid/empty rule must not hide it)", p)
		}
	}
	for _, p := range []string{"app.log", "logs/deep/a.txt", "logs/b.txt"} {
		if paths[p] {
			t.Errorf("expected %q to be ignored by a valid rule", p)
		}
	}
}

func nestedGitignoreFixture(t *testing.T) string {
	t.Helper()
	root := t.TempDir()
	writeDirectoryFixture(t, root, map[string]string{
		".gitignore":                 "*.log\n/build/\nvendor/\n*.tmp\n!keep.tmp\nartifacts/**\nclass-[!0-9].txt\n",
		"artifacts/output.bin":       "",
		"build/root.txt":             "",
		"builder/root.txt":           "",
		"class-1.txt":                "",
		"class-a.txt":                "",
		"drop.tmp":                   "",
		"keep.tmp":                   "",
		"src/.gitignore":             "!keep.log\n/local-only.txt\nnested-only.txt\n",
		"src/keep.log":               "",
		"src/drop.log":               "",
		"src/local-only.txt":         "",
		"src/nested/.gitignore":      "!drop.log\n",
		"src/nested/drop.log":        "",
		"src/nested/local-only.txt":  "",
		"src/nested/nested-only.txt": "",
		"src/vendor/dependency.go":   "",
		"sibling/keep.log":           "",
		"sibling/local-only.txt":     "",
		"sibling/nested-only.txt":    "",
		"sibling/vendor":             "",
	})
	return root
}

func writeDirectoryFixture(t *testing.T, root string, files map[string]string) {
	t.Helper()
	for name, content := range files {
		path := filepath.Join(root, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatalf("MkdirAll(%q) error = %v", filepath.Dir(path), err)
		}
		if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
			t.Fatalf("WriteFile(%q) error = %v", path, err)
		}
	}
}

func entryPaths(t *testing.T, root string, entries []FileEntry) map[string]bool {
	t.Helper()
	paths := make(map[string]bool)
	var walk func([]FileEntry)
	walk = func(entries []FileEntry) {
		for _, entry := range entries {
			rel, err := filepath.Rel(root, entry.Path)
			if err != nil {
				t.Fatalf("Rel(%q, %q) error = %v", root, entry.Path, err)
			}
			paths[filepath.ToSlash(rel)] = true
			walk(entry.Children)
		}
	}
	walk(entries)
	return paths
}

// trackedIgnoredFixture is a workspace whose .gitignore matches files git
// tracks (#536): CLAUDE.md was committed before "**/CLAUDE.md" was added, and
// data/kaggle/a.csv was committed before "data/" was. Untracked files beside
// them, and the untracked-only cache/ folder, stay hidden.
func trackedIgnoredFixture(t *testing.T) (*DirectoryReader, string) {
	t.Helper()
	root := t.TempDir()
	writeDirectoryFixture(t, root, map[string]string{
		".gitignore":          "**/CLAUDE.md\ndata/\ncache/\n*.log\n",
		"CLAUDE.md":           "tracked",
		"keep.txt":            "",
		"untracked.log":       "",
		"data/top.csv":        "",
		"data/kaggle/a.csv":   "tracked",
		"data/kaggle/u.csv":   "",
		"data/kaggle/.hidden": "",
		"data/raw/u.csv":      "",
		"cache/u.bin":         "",
	})
	reader := NewDirectoryReader(&OS{})
	reader.SetTrackedIgnored(root, []string{"CLAUDE.md", "data/kaggle/a.csv"})
	return reader, root
}

func TestReadDirectory_ListsTrackedFilesIgnoreRulesMatch(t *testing.T) {
	reader, root := trackedIgnoredFixture(t)

	entries, err := reader.ReadDirectory(t.Context(), root)
	if err != nil {
		t.Fatalf("ReadDirectory() error = %v", err)
	}
	paths := entryPaths(t, root, entries)
	want := map[string]bool{
		".gitignore":        true,
		"CLAUDE.md":         true,
		"keep.txt":          true,
		"data":              true,
		"data/kaggle":       true,
		"data/kaggle/a.csv": true,
	}
	for path := range want {
		if !paths[path] {
			t.Errorf("expected %q to be visible", path)
		}
	}
	for path := range paths {
		if !want[path] {
			t.Errorf("expected %q to stay hidden", path)
		}
	}
}

func TestReadDirectoryShallow_ListsTrackedFilesIgnoreRulesMatch(t *testing.T) {
	reader, root := trackedIgnoredFixture(t)

	tests := []struct {
		path string
		want []string
	}{
		{root, []string{"data", ".gitignore", "CLAUDE.md", "keep.txt"}},
		// Inside an ignored folder only the tracked files and the folders
		// leading to them are listed, though no rule matches them on their own.
		{filepath.Join(root, "data"), []string{"kaggle"}},
		{filepath.Join(root, "data", "kaggle"), []string{"a.csv"}},
		{filepath.Join(root, "data", "raw"), nil},
		{filepath.Join(root, "cache"), nil},
	}
	for _, test := range tests {
		entries, err := reader.ReadDirectoryShallow(t.Context(), test.path, root)
		if err != nil {
			t.Fatalf("ReadDirectoryShallow(%q) error = %v", test.path, err)
		}
		var got []string
		for _, entry := range entries {
			got = append(got, entry.Name)
		}
		if strings.Join(got, ",") != strings.Join(test.want, ",") {
			t.Errorf("ReadDirectoryShallow(%q) = %v, want %v", test.path, got, test.want)
		}
	}
}

// TestReadDirectory_IgnoredDotFoldersFollowTheTrackedSet (#450): .gitignore
// rules apply to dot-folders as to any folder, and #536's exception does too:
// an ignored dot-folder holding a tracked file lists only that file.
func TestReadDirectory_IgnoredDotFoldersFollowTheTrackedSet(t *testing.T) {
	root := t.TempDir()
	writeDirectoryFixture(t, root, map[string]string{
		".gitignore":        ".venv/\n.cache/\n",
		".venv/lib.py":      "",
		".cache/tracked.md": "tracked",
		".cache/scratch.md": "",
		".github/ci.yml":    "",
	})
	reader := NewDirectoryReader(&OS{})
	reader.SetTrackedIgnored(root, []string{".cache/tracked.md"})

	entries, err := reader.ReadDirectory(t.Context(), root)
	if err != nil {
		t.Fatal(err)
	}
	got := entryPaths(t, root, entries)
	want := map[string]bool{
		".cache":            true,
		".cache/tracked.md": true,
		".github":           true,
		".github/ci.yml":    true,
		".gitignore":        true,
	}
	for path := range want {
		if !got[path] {
			t.Errorf("expected %q to be listed", path)
		}
	}
	for path := range got {
		if !want[path] {
			t.Errorf("expected %q to stay hidden", path)
		}
	}

	shallow, err := reader.ReadDirectoryShallow(t.Context(), filepath.Join(root, ".cache"), root)
	if err != nil {
		t.Fatal(err)
	}
	if len(shallow) != 1 || shallow[0].Name != "tracked.md" {
		t.Fatalf("ReadDirectoryShallow(.cache) = %+v, want only tracked.md", shallow)
	}
}

// TestReadDirectory_ReopenedRootIsListedAgain: one workspace is open at a
// time, and a root's set goes stale while another is open (its .gitignore can
// change meanwhile). Opening another root forgets the first, so reopening it
// lists it afresh rather than restoring the tree against the old set.
func TestReadDirectory_ReopenedRootIsListedAgain(t *testing.T) {
	_, root := trackedIgnoredFixture(t)
	reader := NewDirectoryReader(&OS{})
	listed := map[string]int{}
	reader.SetTrackedLister(func(_ context.Context, root string) ([]string, error) {
		listed[root]++
		return []string{"CLAUDE.md"}, nil
	}, nil)
	other := filepath.Join(root, "data")

	for _, read := range []string{root, other, root} {
		if _, err := reader.ReadDirectoryShallow(t.Context(), read, read); err != nil {
			t.Fatal(err)
		}
	}
	if listed[root] != 2 || listed[other] != 1 {
		t.Fatalf("lister calls = %v, want %s twice and %s once", listed, root, other)
	}
}

func TestSetTrackedIgnored_ReportsFoldersWhoseListingsChange(t *testing.T) {
	root := filepath.FromSlash("/ws")
	reader := NewDirectoryReader(&Mock{})
	abs := func(rels ...string) []string {
		out := make([]string, 0, len(rels))
		for _, rel := range rels {
			out = append(out, filepath.Join(root, filepath.FromSlash(rel)))
		}
		return out
	}

	steps := []struct {
		paths []string
		want  []string
	}{
		// An unknown root counts as an empty set.
		{nil, nil},
		{[]string{"data/kaggle/a.csv"}, abs(".", "data", "data/kaggle")},
		{[]string{"data/kaggle/a.csv"}, nil},
		{[]string{"data/kaggle/a.csv", "CLAUDE.md"}, abs(".")},
		{nil, abs(".", "data", "data/kaggle")},
	}
	for i, step := range steps {
		got := reader.SetTrackedIgnored(root, step.paths)
		if strings.Join(got, "|") != strings.Join(step.want, "|") {
			t.Errorf("step %d: SetTrackedIgnored(%v) = %v, want %v", i, step.paths, got, step.want)
		}
	}
}

// TestTrackedIgnoredFiles_FollowsShowHiddenFolders (#450): ripgrep applies no
// --glob to a path named on its command line, so the named list does the
// toggle's filtering itself. A file inside .git, .hg or .svn is never named.
func TestTrackedIgnoredFiles_FollowsShowHiddenFolders(t *testing.T) {
	reader, root := trackedIgnoredFixture(t)
	writeDirectoryFixture(t, root, map[string]string{".github/ci.yml": "", ".env": "", ".hg/store/x": "", "data/.svn/y": ""})
	reader.SetTrackedIgnored(root, []string{
		"CLAUDE.md",
		"data/kaggle/a.csv",
		".env",
		".github/ci.yml",
		".hg/store/x",
		"data/.svn/y",
		// Deleted from the working tree but still in the index: ripgrep fails
		// the whole search on a missing path.
		"gone.txt",
	})

	visible := []string{
		filepath.Join(root, ".env"),
		filepath.Join(root, "CLAUDE.md"),
		filepath.Join(root, "data", "kaggle", "a.csv"),
	}
	for _, includeHidden := range []bool{false, true} {
		want := visible
		if includeHidden {
			want = []string{visible[0], filepath.Join(root, ".github", "ci.yml"), visible[1], visible[2]}
		}
		got, err := reader.TrackedIgnoredFiles(t.Context(), root, includeHidden)
		if err != nil {
			t.Fatal(err)
		}
		if strings.Join(got, "|") != strings.Join(want, "|") {
			t.Fatalf("TrackedIgnoredFiles(includeHidden=%t) = %v, want %v", includeHidden, got, want)
		}
	}
	if other, err := reader.TrackedIgnoredFiles(t.Context(), filepath.Join(root, "data"), true); err != nil || len(other) != 0 {
		t.Fatalf("a root with no set has no files, got %v, %v", other, err)
	}
}

func TestTrackedIgnoredFiles_SkipsSymlinksAndTheirDescendants(t *testing.T) {
	root, outside := t.TempDir(), t.TempDir()
	if err := os.WriteFile(filepath.Join(outside, "a.txt"), []byte("outside\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(outside, "a.txt"), filepath.Join(root, "link.txt")); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}
	if err := os.Symlink(outside, filepath.Join(root, "dir")); err != nil {
		t.Fatal(err)
	}
	reader := NewDirectoryReader(&OS{})
	reader.SetTrackedIgnored(root, []string{"link.txt", "dir/a.txt"})
	if files, err := reader.TrackedIgnoredFiles(t.Context(), root, true); err != nil || len(files) != 0 {
		t.Fatalf("tracked symlinks and descendants = %v, %v; want no explicit search paths", files, err)
	}
}

func TestTrackedIgnoredFiles_CancelBetweenPathComponents(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	calls := 0
	reader := NewDirectoryReader(&Mock{StatFunc: func(string) (fs.FileInfo, error) {
		calls++
		cancel()
		return &mockFileInfo{isDir: true}, nil
	}})
	root := t.TempDir()
	reader.SetTrackedIgnored(root, []string{"data/sub/a.txt"})
	files, err := reader.TrackedIgnoredFiles(ctx, root, true)
	if !errors.Is(err, context.Canceled) || len(files) != 0 || calls != 1 {
		t.Fatalf("files = %v, err = %v, metadata reads = %d, want cancellation after one read", files, err, calls)
	}
}

func TestTrackedIgnoredFiles_ReportsMetadataErrors(t *testing.T) {
	root := filepath.FromSlash("/ws")
	reader := NewDirectoryReader(&Mock{StatFunc: func(string) (fs.FileInfo, error) {
		return nil, fs.ErrPermission
	}})
	reader.SetTrackedIgnored(root, []string{"data/a.txt"})
	if files, err := reader.TrackedIgnoredFiles(t.Context(), root, true); !errors.Is(err, fs.ErrPermission) {
		t.Fatalf("tracked files with inaccessible metadata = %v, %v; want permission error", files, err)
	}
}

func TestSetTrackedLister_ListsAnUnknownRootOnce(t *testing.T) {
	_, root := trackedIgnoredFixture(t)
	reader := NewDirectoryReader(&OS{})
	var listed []string
	reader.SetTrackedLister(func(_ context.Context, root string) ([]string, error) {
		listed = append(listed, root)
		return []string{"CLAUDE.md"}, nil
	}, nil)

	for range 2 {
		entries, err := reader.ReadDirectoryShallow(t.Context(), root, root)
		if err != nil {
			t.Fatal(err)
		}
		if !entryPaths(t, root, entries)["CLAUDE.md"] {
			t.Fatalf("the lister's set must apply to the first read: %+v", entries)
		}
	}
	if len(listed) != 1 || listed[0] != root {
		t.Fatalf("lister calls = %v, want one for %s", listed, root)
	}

	// Switching read roots relists even when a late status already covered it.
	other := filepath.Join(root, "data")
	reader.SetTrackedIgnored(other, nil)
	if _, err := reader.ReadDirectoryShallow(t.Context(), other, other); err != nil {
		t.Fatal(err)
	}
	if len(listed) != 2 || listed[1] != other {
		t.Fatalf("lister calls after switching roots = %v, want %s then %s", listed, root, other)
	}
}

// TestSetTrackedIgnored_LateOtherRootKeepsTheBaseline: a git status for the
// previous workspace can land after a switch. It must not erase the open
// workspace's set, which its next refresh diffs against: erased, removing
// the last tracked, ignored file would name no folder to re-read.
func TestSetTrackedIgnored_LateOtherRootKeepsTheBaseline(t *testing.T) {
	open, previous := filepath.FromSlash("/ws/b"), filepath.FromSlash("/ws/a")
	reader := NewDirectoryReader(&Mock{})
	reader.SetTrackedIgnored(open, []string{"CLAUDE.md"})
	reader.SetTrackedIgnored(previous, []string{"x.md"})

	if got := reader.SetTrackedIgnored(open, nil); strings.Join(got, "|") != open {
		t.Fatalf("SetTrackedIgnored(open, nil) = %v, want [%s]", got, open)
	}
}

// TestSetTrackedLister_StatusDuringARelistWins: a git status for a root that
// lands while a read is listing that root is newer than the listing, even
// when another root's status lands after it: the listing must not replace it.
func TestSetTrackedLister_StatusDuringARelistWins(t *testing.T) {
	root, other := filepath.FromSlash("/ws/a"), filepath.FromSlash("/ws/b")
	reader := NewDirectoryReader(&Mock{})
	started, release := make(chan struct{}), make(chan struct{})
	reader.SetTrackedLister(func(context.Context, string) ([]string, error) {
		close(started)
		<-release
		return []string{"old.md"}, nil
	}, nil)
	reader.SetTrackedIgnored(other, nil)

	done := make(chan struct{})
	go func() {
		defer close(done)
		_, _ = reader.TrackedIgnoredFiles(t.Context(), root, true) // Only publication ordering matters here.
	}()
	<-started
	reader.SetTrackedIgnored(root, []string{"new.md"})
	reader.SetTrackedIgnored(other, nil)
	close(release)
	<-done

	if got := reader.SetTrackedIgnored(root, []string{"new.md"}); len(got) != 0 {
		t.Fatalf("the listing replaced the newer set: SetTrackedIgnored(root, [new.md]) = %v, want none", got)
	}
}

// TestSetTrackedLister_RelistReportsFoldersWhoseListingsChange: reopening a
// root lists it again, and the tree may still hold listings drawn from the
// set it had. A listing that moves that set names the folders to re-read, as
// a git status would; a root's first listing replaces nothing a read used.
func TestSetTrackedLister_RelistReportsFoldersWhoseListingsChange(t *testing.T) {
	root, other := filepath.FromSlash("/ws/a"), filepath.FromSlash("/ws/b")
	reader := NewDirectoryReader(&Mock{})
	var reported [][]string
	reader.SetTrackedLister(func(context.Context, string) ([]string, error) {
		return []string{"data/a.csv"}, nil
	}, func(dirs []string) {
		reported = append(reported, dirs)
	})

	if _, err := reader.TrackedIgnoredFiles(t.Context(), root, true); err != nil {
		t.Fatal(err)
	}
	if len(reported) != 0 {
		t.Fatalf("a first listing reported %v, want nothing", reported)
	}
	reader.SetTrackedIgnored(root, []string{"CLAUDE.md"})
	if _, err := reader.ReadDirectory(t.Context(), other); err != nil {
		t.Fatal(err)
	}
	if _, err := reader.TrackedIgnoredFiles(t.Context(), root, true); err != nil {
		t.Fatal(err)
	}
	want := []string{root, filepath.Join(root, "data")}
	if len(reported) != 1 || strings.Join(reported[0], "|") != strings.Join(want, "|") {
		t.Fatalf("relisting reported %v, want one report naming %v", reported, want)
	}
}

func TestSetTrackedLister_OverlappingFirstReadsReportReplacement(t *testing.T) {
	root := t.TempDir()
	for name, content := range map[string]string{"old.md": "", "new.md": "", ".gitignore": "*.md\n"} {
		if err := os.WriteFile(filepath.Join(root, name), []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	reader := NewDirectoryReader(&OS{})
	firstStarted, secondStarted := make(chan struct{}), make(chan struct{})
	firstRelease, secondRelease := make(chan struct{}), make(chan struct{})
	var calls atomic.Int32
	var reported [][]string
	reader.SetTrackedLister(func(context.Context, string) ([]string, error) {
		if calls.Add(1) == 1 {
			close(firstStarted)
			<-firstRelease
			return []string{"old.md"}, nil
		}
		close(secondStarted)
		<-secondRelease
		return []string{"new.md"}, nil
	}, func(dirs []string) { reported = append(reported, dirs) })
	firstDone, secondDone := make(chan error, 1), make(chan error, 1)
	go func() { _, err := reader.ReadDirectoryShallow(t.Context(), root, root); firstDone <- err }()
	<-firstStarted
	go func() { _, err := reader.ReadDirectoryShallow(t.Context(), root, root); secondDone <- err }()
	<-secondStarted
	close(firstRelease)
	firstErr := <-firstDone
	close(secondRelease)
	secondErr := <-secondDone
	if firstErr != nil || secondErr != nil {
		t.Fatalf("overlapping first reads = %v, %v; want success", firstErr, secondErr)
	}
	if len(reported) != 1 || strings.Join(reported[0], "|") != root {
		t.Fatalf("overlapping first-read events = %v, want one replacement naming %s", reported, root)
	}
	if dirs := reader.SetTrackedIgnored(root, []string{"new.md"}); len(dirs) != 0 {
		t.Fatalf("newer first read did not publish: changed dirs = %v", dirs)
	}
}

func TestSetTrackedLister_ReadSwitchAlwaysRelistsReopenedRoot(t *testing.T) {
	for _, test := range []struct {
		name       string
		otherFails bool
	}{{"late status for previous root", false}, {"failed read of other root", true}} {
		t.Run(test.name, func(t *testing.T) {
			root, other := t.TempDir(), t.TempDir()
			for _, name := range []string{"old.md", "new.md"} {
				if err := os.WriteFile(filepath.Join(root, name), nil, 0o644); err != nil {
					t.Fatal(err)
				}
			}
			reader := NewDirectoryReader(&OS{})
			listed := "old.md"
			reader.SetTrackedLister(func(_ context.Context, path string) ([]string, error) {
				if path == root {
					return []string{listed}, nil
				}
				if test.otherFails {
					return nil, errors.New("temporary failure")
				}
				return nil, nil
			}, nil)
			if _, err := reader.TrackedIgnoredFiles(t.Context(), root, true); err != nil {
				t.Fatal(err)
			}
			// A failed listing reads on without tracked files (#669).
			if otherFiles, otherErr := reader.TrackedIgnoredFiles(t.Context(), other, true); otherErr != nil || len(otherFiles) != 0 {
				t.Fatalf("other root = %v, %v; want no files and no error", otherFiles, otherErr)
			}
			if !test.otherFails {
				reader.SetTrackedIgnored(root, []string{"old.md"}) // A late status while other is open.
			}
			listed = "new.md"
			files, err := reader.TrackedIgnoredFiles(t.Context(), root, true)
			if err != nil || strings.Join(files, "|") != filepath.Join(root, "new.md") {
				t.Fatalf("reopened root = %v, %v; want fresh new.md", files, err)
			}
		})
	}
}

// TestRefreshTrackedIgnored_FirstSetAfterReadWithoutReportsReplaced (#669):
// the listing that stores root's first set after a read went ahead without
// one reports replaced itself, under the lock that stores it, so whichever
// overlapping caller wins reports the folders. Another root's first set
// stays an ordinary first publication.
func TestRefreshTrackedIgnored_FirstSetAfterReadWithoutReportsReplaced(t *testing.T) {
	root, other := filepath.FromSlash("/ws/a"), filepath.FromSlash("/ws/b")
	reader := NewDirectoryReader(&Mock{})
	reader.SetTrackedLister(func(context.Context, string) ([]string, error) { return nil, errors.New("listing unavailable") }, nil)
	if _, err := reader.TrackedIgnoredFiles(t.Context(), root, true); err != nil {
		t.Fatal(err)
	}
	dirs, replaced, err := reader.RefreshTrackedIgnored(t.Context(), root, func() ([]string, error) { return []string{"a.md"}, nil })
	if err != nil || !replaced || len(dirs) != 1 || dirs[0] != root {
		t.Fatalf("first set after a read without = %v, %t, %v; want replaced naming %s", dirs, replaced, err, root)
	}
	if _, replaced, err := reader.RefreshTrackedIgnored(t.Context(), other, func() ([]string, error) { return []string{"b.md"}, nil }); err != nil || replaced {
		t.Fatalf("first set of a root read normally = %t, %v; want not replaced", replaced, err)
	}
}

func TestSetTrackedLister_FailedReopenWaitsForStatus(t *testing.T) {
	root, other := filepath.FromSlash("/ws/a"), filepath.FromSlash("/ws/b")
	reader := NewDirectoryReader(&Mock{})
	calls := 0
	reader.SetTrackedLister(func(_ context.Context, path string) ([]string, error) {
		if path == other {
			return nil, errors.New("other root unavailable")
		}
		calls++
		if calls == 2 {
			return nil, errors.New("reopen unavailable")
		}
		return []string{"a.md"}, nil
	}, nil)
	for _, path := range []string{root, other, root, root} {
		files, err := reader.TrackedIgnoredFiles(t.Context(), path, true)
		if err != nil {
			t.Fatalf("TrackedIgnoredFiles(%s) error = %v; a failed listing must not fail the read (#669)", path, err)
		}
		if path == other && len(files) != 0 {
			t.Fatalf("TrackedIgnoredFiles(%s) = %v; an uncached root whose listing failed has no tracked files", path, files)
		}
	}
	if calls != 2 {
		t.Fatalf("root listing calls = %d, want only the initial listing and failed reopen", calls)
	}
}

func TestSetTrackedLister_TimeoutAndCancellation(t *testing.T) {
	for _, test := range []struct {
		name          string
		cancelRequest bool
		wantCalls     int
	}{
		{"Git timeout", false, 1},
		{"request canceled", true, 2},
	} {
		t.Run(test.name, func(t *testing.T) {
			reader := NewDirectoryReader(&Mock{})
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			calls := 0
			reader.SetTrackedLister(func(context.Context, string) ([]string, error) {
				calls++
				if test.cancelRequest {
					cancel()
				}
				return nil, context.DeadlineExceeded
			}, nil)
			root := t.TempDir()
			if _, err := reader.TrackedIgnoredFiles(ctx, root, true); !errors.Is(err, ctx.Err()) {
				t.Fatalf("first search error = %v, want %v", err, ctx.Err())
			}
			if _, err := reader.ReadDirectory(t.Context(), root); err != nil || calls != test.wantCalls {
				t.Fatalf("next read error = %v, calls = %d, want nil and %d", err, calls, test.wantCalls)
			}
		})
	}
}

func TestSetTrackedLister_CanceledErrorDoesNotLogOrLatchFallback(t *testing.T) {
	reader := NewDirectoryReader(&Mock{})
	calls := 0
	reader.SetTrackedLister(func(context.Context, string) ([]string, error) {
		calls++
		if calls == 1 {
			return nil, context.Canceled
		}
		return nil, nil
	}, nil)
	var buf bytes.Buffer
	prev := log.Writer()
	log.SetOutput(&buf)
	defer log.SetOutput(prev)

	root := t.TempDir()
	if _, err := reader.ReadDirectory(t.Context(), root); err != nil {
		t.Fatalf("first read error = %v, want nil", err)
	}
	if buf.Len() != 0 {
		t.Fatalf("unexpected log for canceled listing: %q", buf.String())
	}
	if _, err := reader.ReadDirectory(t.Context(), root); err != nil || calls != 2 {
		t.Fatalf("second read error = %v, calls = %d, want nil and retry (2)", err, calls)
	}
}

func TestSetTrackedLister_ReopenWhileOtherReadIsPending(t *testing.T) {
	root, other := t.TempDir(), t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "new.md"), nil, 0o644); err != nil {
		t.Fatal(err)
	}
	reader := NewDirectoryReader(&OS{})
	started, release := make(chan struct{}), make(chan struct{})
	calls := 0
	reader.SetTrackedLister(func(_ context.Context, path string) ([]string, error) {
		if path == other {
			close(started)
			<-release
			return nil, nil
		}
		calls++
		if calls == 1 {
			return nil, nil
		}
		return []string{"new.md"}, nil
	}, nil)
	if _, err := reader.ReadDirectory(t.Context(), root); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() {
		_, err := reader.ReadDirectory(t.Context(), other)
		done <- err
	}()
	<-started
	files, err := reader.TrackedIgnoredFiles(t.Context(), root, true)
	close(release)
	if otherErr := <-done; otherErr != nil {
		t.Fatal(otherErr)
	}
	if err != nil || len(files) != 1 || files[0] != filepath.Join(root, "new.md") {
		t.Fatalf("reopened while another read was pending: got %v, %v, want new.md", files, err)
	}
	if _, err := reader.ReadDirectory(t.Context(), root); err != nil || calls != 2 {
		t.Fatalf("after late completion: err = %v, listings = %d, want two", err, calls)
	}
}

func TestSetTrackedLister_CanceledSwitchKeepsActiveFallback(t *testing.T) {
	root, other := t.TempDir(), t.TempDir()
	reader := NewDirectoryReader(&Mock{})
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	calls := 0
	reader.SetTrackedLister(func(_ context.Context, path string) ([]string, error) {
		if path == root {
			calls++
			return nil, errors.New("listing failed")
		}
		cancel()
		// The replacement starts before the canceled command has exited.
		if _, err := reader.TrackedIgnoredFiles(t.Context(), root, true); err != nil {
			t.Fatal(err)
		}
		return nil, ctx.Err()
	}, nil)
	if _, err := reader.ReadDirectory(t.Context(), root); err != nil {
		t.Fatal(err)
	}
	if _, err := reader.TrackedIgnoredFiles(ctx, other, true); !errors.Is(err, context.Canceled) || calls != 1 {
		t.Fatalf("error = %v, active listings = %d, want canceled and no retry", err, calls)
	}
}

func TestRefreshTrackedIgnored_CanceledSearchCannotInvalidateFirstStatus(t *testing.T) {
	root := t.TempDir()
	reader := NewDirectoryReader(&Mock{})
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	calls := 0
	reader.SetTrackedLister(func(context.Context, string) ([]string, error) {
		calls++
		cancel()
		return nil, ctx.Err()
	}, nil)
	failure := errors.New("Git listing failed")
	_, _, err := reader.RefreshTrackedIgnored(t.Context(), root, func() ([]string, error) {
		if _, err := reader.TrackedIgnoredFiles(ctx, root, true); !errors.Is(err, context.Canceled) {
			t.Fatalf("search error = %v, want canceled", err)
		}
		return nil, failure
	})
	if !errors.Is(err, failure) {
		t.Fatalf("refresh error = %v, want %v", err, failure)
	}
	if _, err := reader.ReadDirectory(t.Context(), root); err != nil || calls != 1 {
		t.Fatalf("read error = %v, listings = %d, want no retry after the failed status", err, calls)
	}
}

func TestSetTrackedLister_LateCompletionKeepsActiveRoot(t *testing.T) {
	for _, mode := range []string{"failed read", "successful read", "status"} {
		t.Run(mode, func(t *testing.T) {
			root, other := t.TempDir(), t.TempDir()
			reader := NewDirectoryReader(&Mock{})
			started, release := make(chan struct{}), make(chan struct{})
			var calls atomic.Int32
			list := func(_ context.Context, path string) ([]string, error) {
				if path == other {
					close(started)
					<-release
					if mode != "failed read" {
						return []string{"old.md"}, nil
					}
				} else {
					calls.Add(1)
				}
				return nil, errors.New("listing failed")
			}
			reader.SetTrackedLister(list, nil)
			done := make(chan error, 1)
			go func() {
				if mode == "status" {
					_, _, err := reader.RefreshTrackedIgnored(t.Context(), other, func() ([]string, error) {
						return list(t.Context(), other)
					})
					done <- err
					return
				}
				_, err := reader.ReadDirectory(t.Context(), other)
				done <- err
			}()
			<-started
			_, firstErr := reader.ReadDirectoryShallow(t.Context(), root, root)
			close(release)
			otherErr := <-done
			_, nextErr := reader.TrackedIgnoredFiles(t.Context(), root, true)
			if firstErr != nil || otherErr != nil || nextErr != nil || calls.Load() != 1 {
				t.Fatalf("read errors = %v, %v, %v, active listings = %d, want one", firstErr, otherErr, nextErr, calls.Load())
			}
		})
	}
}

func TestSetTrackedLister_LateFailureKeepsNewerSuccess(t *testing.T) {
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "kept.md"), nil, 0o644); err != nil {
		t.Fatal(err)
	}
	reader := NewDirectoryReader(&OS{})
	started, release := make(chan struct{}), make(chan struct{})
	var calls atomic.Int32
	reader.SetTrackedLister(func(context.Context, string) ([]string, error) {
		if calls.Add(1) == 1 {
			close(started)
			<-release
			return nil, errors.New("late failure")
		}
		return []string{"kept.md"}, nil
	}, func(dirs []string) { t.Errorf("unexpected stale folders: %v", dirs) })
	done := make(chan error, 1)
	go func() {
		_, err := reader.ReadDirectory(t.Context(), root)
		done <- err
	}()
	<-started
	_, readErr := reader.ReadDirectoryShallow(t.Context(), root, root)
	close(release)
	firstErr := <-done
	files, err := reader.TrackedIgnoredFiles(t.Context(), root, true)
	if firstErr != nil || readErr != nil || err != nil || calls.Load() != 2 || strings.Join(files, "|") != filepath.Join(root, "kept.md") {
		t.Fatalf("read errors = %v, %v, %v, listings = %d, files = %v, want kept.md after two listings", firstErr, readErr, err, calls.Load(), files)
	}
}

func TestRefreshTrackedIgnored_FailedNewerListingDoesNotSupersedeSuccess(t *testing.T) {
	reader := NewDirectoryReader(&Mock{})
	root := filepath.FromSlash("/ws")
	failure := errors.New("temporary failure")
	dirs, replaced, err := reader.RefreshTrackedIgnored(t.Context(), root, func() ([]string, error) {
		_, _, newerErr := reader.RefreshTrackedIgnored(t.Context(), root, func() ([]string, error) { return nil, failure })
		if !errors.Is(newerErr, failure) {
			t.Fatalf("newer listing error = %v, want %v", newerErr, failure)
		}
		return []string{"a.md"}, nil
	})
	if err != nil || replaced || strings.Join(dirs, "|") != root {
		t.Fatalf("older successful listing = %v, %v, %v; want first publication at %s", dirs, replaced, err, root)
	}
	if dirs := reader.SetTrackedIgnored(root, []string{"a.md"}); len(dirs) != 0 {
		t.Fatalf("failed newer listing suppressed success: changed dirs = %v", dirs)
	}
}
