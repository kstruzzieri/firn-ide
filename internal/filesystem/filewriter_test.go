package filesystem

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestWriteFile_BasicWrite(t *testing.T) {
	t.Parallel()
	path := filepath.Join(t.TempDir(), "new.txt")
	if err := NewFileWriter(NewOS()).WriteFileWithOptions(path, "Hello, World!", nil); err != nil {
		t.Fatal(err)
	}
	assertFileBytes(t, path, "Hello, World!")
}

func assertFileBytes(t *testing.T, path, want string) {
	t.Helper()
	if got, err := os.ReadFile(path); err != nil || string(got) != want {
		t.Errorf("ReadFile(%q) = %q, %v, want %q", path, got, err, want)
	}
}

func TestWriteFile_PreservesFormat(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		encoding, endings, content, want string
	}{
		{"utf-8", "lf", "café\r\nok\r\n", "café\nok\n"},
		{"utf-8-bom", "crlf", "café\nok", "\xef\xbb\xbfcafé\r\nok"},
		{"utf-16le", "lf", "Hi\n", "\xff\xfeH\x00i\x00\n\x00"},
		{"utf-16be", "none", "Hi", "\xfe\xff\x00H\x00i"},
		{"latin-1", "crlf", "\u0080ÿ\ncafé\n", "\x80\xff\r\ncaf\xe9\r\n"},
	} {
		t.Run(tc.encoding, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "file.txt")
			if err := os.WriteFile(path, []byte("old"), 0o600); err != nil {
				t.Fatal(err)
			}
			opts := &WriteOptions{Encoding: tc.encoding, LineEndings: tc.endings}
			if err := NewFileWriter(NewOS()).WriteFileWithOptions(path, tc.content, opts); err != nil {
				t.Fatal(err)
			}
			assertFileBytes(t, path, tc.want)
		})
	}
}

func TestWriteFile_Backup(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name           string
		exists, backup bool
	}{
		{"enabled", true, true},
		{"disabled", true, false},
		{"new file", false, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "file.txt")
			if tc.exists {
				if err := os.WriteFile(path, []byte("old\xe9"), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			opts := &WriteOptions{CreateBackup: tc.backup}
			if err := NewFileWriter(NewOS()).WriteFileWithOptions(path, "new", opts); err != nil {
				t.Fatal(err)
			}
			assertFileBytes(t, path, "new")
			if tc.exists && tc.backup {
				assertFileBytes(t, path+".bak", "old\xe9")
			} else if _, err := os.Stat(path + ".bak"); !errors.Is(err, fs.ErrNotExist) {
				t.Errorf("Stat(backup) = %v, want no backup", err)
			}
		})
	}
}

func TestWriteFile_ThroughSymlink(t *testing.T) {
	t.Parallel()
	requireSymlinks(t)
	dir := t.TempDir()
	target := filepath.Join(dir, "sub", "script")
	link := filepath.Join(dir, "link")
	if err := os.Mkdir(filepath.Dir(target), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(target, []byte("old"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(target, 0o775); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join("sub", "script"), link); err != nil {
		t.Fatal(err)
	}
	writer := NewFileWriter(NewOS())
	if err := writer.WriteFileWithOptions(link, "new", &WriteOptions{CreateBackup: true}); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Readlink(link); err != nil {
		t.Errorf("link replaced: %v", err)
	}
	assertFileBytes(t, target, "new")
	assertFileBytes(t, link+".bak", "old")
	if info, err := os.Stat(target); err != nil {
		t.Fatal(err)
	} else if runtime.GOOS != "windows" && info.Mode().Perm() != 0o775 {
		t.Errorf("saved mode = %o, want 0775", info.Mode().Perm())
	}
}

func TestWriteFile_CreatesParentDirectories(t *testing.T) {
	t.Parallel()
	path := filepath.Join(t.TempDir(), "nested", "dir", "file.txt")
	writer := NewFileWriter(NewOS())
	if err := writer.WriteFileWithOptions(path, "content", nil); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("save without CreateDirs = %v, want missing parent", err)
	}
	if err := writer.WriteFileWithOptions(path, "content", &WriteOptions{CreateDirs: true}); err != nil {
		t.Fatal(err)
	}
	assertFileBytes(t, path, "content")
}

type chmodFailure struct{ *OS }

func (chmodFailure) Chmod(string, fs.FileMode) error { return fs.ErrPermission }

func TestWriteFile_PermissionError(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	path := filepath.Join(dir, "private.txt")
	if err := os.WriteFile(path, []byte("private"), 0o600); err != nil {
		t.Fatal(err)
	}
	err := NewFileWriter(chmodFailure{NewOS()}).WriteFileWithOptions(path, "new", nil)
	if !errors.Is(err, fs.ErrPermission) {
		t.Errorf("save with chmod failure = %v, want permission error", err)
	}
	assertFileBytes(t, path, "private")
	if entries, err := os.ReadDir(dir); err != nil || len(entries) != 1 {
		t.Errorf("after chmod failure = %v, %v, want only private.txt", entries, err)
	}
}

func TestWriteFile_DanglingSymlink(t *testing.T) {
	t.Parallel()
	requireSymlinks(t)
	link := filepath.Join(t.TempDir(), "link")
	if err := os.Symlink("missing", link); err != nil {
		t.Fatal(err)
	}
	if err := NewFileWriter(NewOS()).WriteFileWithOptions(link, "new", nil); err == nil {
		t.Error("save through a dangling link succeeded")
	}
	if got, err := os.Readlink(link); err != nil || got != "missing" {
		t.Errorf("Readlink after failed save = %q, %v, want missing", got, err)
	}
}

func TestWriteFile_Latin1(t *testing.T) {
	t.Parallel()
	path := filepath.Join(t.TempDir(), "latin1.txt")
	if err := os.WriteFile(path, []byte("caf\xe9\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	fsys := NewOS()
	file, err := NewFileReader(fsys).ReadFileWithMetadata(path)
	if err != nil {
		t.Fatal(err)
	}
	if file.Encoding != "latin-1" || file.Content != "café\n" {
		t.Fatalf("ReadFileWithMetadata = %+v, want Latin-1 café with LF", file)
	}

	writer := NewFileWriter(fsys)
	opts := &WriteOptions{Encoding: file.Encoding, LineEndings: file.LineEndings}
	if err := writer.WriteFileWithOptions(path, file.Content+"edited", opts); err != nil {
		t.Fatal(err)
	}
	const want = "caf\xe9\nedited"
	if got, err := os.ReadFile(path); err != nil || string(got) != want {
		t.Fatalf("Latin-1 save = % x, %v, want % x", got, err, want)
	}

	opts.CreateBackup = true
	err = writer.WriteFileWithOptions(path, "€", opts)
	if err == nil || !strings.Contains(err.Error(), "Latin-1") || !strings.Contains(err.Error(), "€") {
		t.Errorf("saving € returned %v, want the character and encoding in the error", err)
	}
	if got, err := os.ReadFile(path); err != nil || string(got) != want {
		t.Errorf("after refused save = % x, %v, want % x", got, err, want)
	}
	if _, err := os.Stat(path + ".bak"); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("backup after refused save: %v, want no backup", err)
	}
}

func TestWriteFile_RefusesLinkInstalledDuringSave(t *testing.T) {
	t.Parallel()
	requireSymlinks(t)
	dir := t.TempDir()
	path := filepath.Join(dir, "file.txt")
	original := filepath.Join(dir, "original")
	if err := os.WriteFile(path, []byte("old"), 0o600); err != nil {
		t.Fatal(err)
	}
	opts := &WriteOptions{BeforeRename: func() error {
		if err := os.Rename(path, original); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(original, path); err != nil {
			t.Fatal(err)
		}
		return nil
	}}
	err := NewFileWriter(NewOS()).WriteFileWithOptions(path, "new", opts)
	if !errors.Is(err, ErrPathChanged) {
		t.Errorf("save over a new symlink = %v, want ErrPathChanged", err)
	}
	if _, err := os.Readlink(path); err != nil {
		t.Errorf("link replaced: %v", err)
	}
	assertFileBytes(t, original, "old")
}

func TestWriteFile_MaxLengthBasename(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("Windows MAX_PATH caps the full path rather than just the basename")
	}
	dir := t.TempDir()
	name := strings.Repeat("a", 255)
	path := filepath.Join(dir, name)
	if err := os.WriteFile(path, []byte("before\n"), 0o600); err != nil {
		t.Fatalf("seed 255-byte file: %v", err)
	}
	if err := NewFileWriter(NewOS()).WriteFileWithOptions(path, "after\n", nil); err != nil {
		t.Fatalf("WriteFileWithOptions on 255-byte basename: %v", err)
	}
	assertFileBytes(t, path, "after\n")
	if entries, err := os.ReadDir(dir); err != nil || len(entries) != 1 || entries[0].Name() != name {
		t.Errorf("directory after save = %v, %v, want only the target file", entries, err)
	}
}
