package main

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"firn/internal/filesystem"
)

// Fail after writing a prefix, whether the writer chose a temp or the target.
type interruptedSaveFS struct{ *filesystem.OS }

func (f interruptedSaveFS) WriteFile(path string, data []byte, perm fs.FileMode) error {
	if err := f.OS.WriteFile(path, data[:1], perm); err != nil {
		return err
	}
	return fs.ErrInvalid
}

func (f interruptedSaveFS) WriteFileSync(path string, data []byte, perm fs.FileMode) error {
	return f.WriteFile(path, data, perm)
}

func TestApp_AtomicSave(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name  string
		fsys  filesystem.FileSystem
		want  string
		cause error
	}{
		{"interrupted write", interruptedSaveFS{filesystem.NewOS()}, "original\n", fs.ErrInvalid},
		{"directory sync", &syncFailFS{OS: filesystem.NewOS(), fail: true}, "edited\n", filesystem.ErrDurabilityUncertain},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			path := filepath.Join(dir, "file.txt")
			if err := os.WriteFile(path, []byte("original\n"), 0o600); err != nil {
				t.Fatal(err)
			}
			app := &App{fileWriter: filesystem.NewFileWriter(tc.fsys)}
			err := app.WriteFile(path, "edited\n", "utf-8", "lf", false)
			if !errors.Is(err, tc.cause) {
				t.Errorf("WriteFile = %v, want %v", err, tc.cause)
			}
			if tc.cause == filesystem.ErrDurabilityUncertain && (err == nil || !strings.Contains(err.Error(), "written")) {
				t.Errorf("WriteFile = %v, want notice that the file was written", err)
			}
			if got, err := os.ReadFile(path); err != nil || string(got) != tc.want {
				t.Errorf("after WriteFile = %q, %v, want %q", got, err, tc.want)
			}
			if files, err := os.ReadDir(dir); err != nil || len(files) != 1 || files[0].Name() != "file.txt" {
				t.Errorf("after WriteFile = %v, %v, want only file.txt", files, err)
			}
		})
	}
}

func TestApp_WriteFileLatin1(t *testing.T) {
	t.Parallel()
	path := filepath.Join(t.TempDir(), "latin1.txt")
	if err := os.WriteFile(path, []byte("caf\xe9\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	osFS := filesystem.NewOS()
	app := &App{fileReader: filesystem.NewFileReader(osFS), fileWriter: filesystem.NewFileWriter(osFS)}
	file, err := app.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := app.WriteFile(path, file.Content+"edit\n", file.Encoding, file.LineEndings, false); err != nil {
		t.Fatal(err)
	}
	reopened, err := app.ReadFile(path)
	if err != nil || reopened.Content != "café\nedit\n" || reopened.Encoding != "latin-1" {
		t.Fatalf("ReadFile = %+v, %v, want Latin-1 with the edit", reopened, err)
	}
	if err := app.WriteFile(path, reopened.Content+"€", reopened.Encoding, reopened.LineEndings, false); err == nil {
		t.Error("WriteFile accepted € in Latin-1")
	}
	want := "caf\xe9\nedit\n"
	if got, err := os.ReadFile(path); err != nil || string(got) != want {
		t.Errorf("file after refusal = % x, %v, want % x", got, err, want)
	}
}
