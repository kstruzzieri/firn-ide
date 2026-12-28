package filesystem

import (
	"io/fs"
	"os"
	"path/filepath"
	"testing"
)

type competingEditorFS struct {
	*OS
	afterSync func()
}

func (f competingEditorFS) WriteFileSync(path string, data []byte, mode fs.FileMode) error {
	if err := f.OS.WriteFileSync(path, data, mode); err != nil {
		return err
	}
	f.afterSync()
	return nil
}

func TestWriteFileStaleEditor(t *testing.T) {
	t.Parallel()
	path := filepath.Join(t.TempDir(), "notes")
	write := func(s string) {
		t.Helper()
		if err := os.WriteFile(path, []byte(s), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	write("original")
	disk := competingEditorFS{NewOS(), func() { write("external") }}
	opened, err := NewFileReader(disk).ReadFileWithMetadata(path)
	if err != nil {
		t.Fatal(err)
	}
	result, err := NewFileWriter(disk).SaveEditorFile(path, "my draft", opened.Encoding, opened.LineEndings, opened.Version)
	if err != nil || result.Conflict == nil || result.Conflict.Content != "external" {
		t.Errorf("SaveEditorFile after competing write = %+v, %v, want external conflict", result, err)
	}
	if got, readErr := os.ReadFile(path); readErr != nil || string(got) != "external" {
		t.Errorf("editor save after competing write = %q, %v (save error %v), want external", got, readErr, err)
	}
}

type syncCompetition struct {
	*OS
	path string
}

func (f syncCompetition) SyncDir(string) error {
	if err := os.WriteFile(f.path, []byte("other"), 0o600); err != nil {
		return err
	}
	return fs.ErrInvalid
}

func TestWriteFileVersionAfterSyncFailure(t *testing.T) {
	t.Parallel()
	path := filepath.Join(t.TempDir(), "notes")
	if err := os.WriteFile(path, []byte("start"), 0o600); err != nil {
		t.Fatal(err)
	}
	disk := syncCompetition{NewOS(), path}
	result, err := NewFileWriter(disk).SaveEditorFile(path, "mine", "utf-8", "lf", fileVersion([]byte("start")))
	if err != nil || result.Conflict == nil || result.Conflict.Content != "other" || result.Version != "" {
		t.Errorf("SaveEditorFile(competing sync failure) = %+v, %v, want other conflict without retry version", result, err)
	}
}
