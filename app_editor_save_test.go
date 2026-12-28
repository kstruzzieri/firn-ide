package main

import (
	"os"
	"path/filepath"
	"testing"

	"firn/internal/filesystem"
)

func TestAppEditorVersion(t *testing.T) {
	t.Parallel()
	path := filepath.Join(t.TempDir(), "notes.txt")
	write := func(s string) {
		t.Helper()
		if err := os.WriteFile(path, []byte(s), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	write("caf\xe9\r\n")
	disk := &syncFailFS{OS: filesystem.NewOS()}
	app := &App{fileReader: filesystem.NewFileReader(disk), fileWriter: filesystem.NewFileWriter(disk)}
	opened, err := app.ReadFile(path)
	if err != nil || opened.Version == "" {
		t.Fatalf("ReadFile = %+v, %v, want raw version", opened, err)
	}
	save := func(version string) filesystem.EditorSaveResult {
		t.Helper()
		result, err := app.SaveEditorFile(path, "café!\n", opened.Encoding, opened.LineEndings, version)
		if err != nil {
			t.Fatal(err)
		}
		return result
	}
	// Same visible text with different bytes is a different version.
	write("café\r\n")
	stale := save(opened.Version)
	if stale.Conflict == nil || stale.Conflict.Version == opened.Version || stale.Conflict.Content != opened.Content {
		t.Fatalf("SaveEditorFile(encoding change) = %+v, want conflict", stale)
	}
	write("later")
	if got := save(stale.Conflict.Version); got.Conflict == nil || got.Conflict.Content != "later" {
		t.Fatalf("SaveEditorFile(stale approval) = %+v, want later conflict", got)
	}
	reviewed, err := app.ReadEditorSnapshot(path)
	if err != nil {
		t.Fatal(err)
	}
	disk.fail = true
	uncertain := save(reviewed.Version)
	if raw, err := os.ReadFile(path); err != nil || string(raw) != "caf\xe9!\r\n" {
		t.Fatalf("SaveEditorFile(Latin-1 CRLF) = %x, %v, want 636166e9210d0a", raw, err)
	}
	visible, err := app.ReadFile(path)
	if err != nil || uncertain.Warning == "" || visible.Version != uncertain.Version {
		t.Fatalf("SaveEditorFile(sync failure) = %+v, want warning and visible version %+v, %v", uncertain, visible, err)
	}
	disk.fail = false
	if got := save(uncertain.Version); got.Version != visible.Version || got.Warning != "" || got.Conflict != nil {
		t.Errorf("SaveEditorFile(retry) = %+v, want success against visible version", got)
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	deleted := save(visible.Version)
	if deleted.Conflict == nil || deleted.Conflict.Version != "missing" {
		t.Fatalf("SaveEditorFile(deleted) = %+v, want missing conflict", deleted)
	}
	write("")
	if got := save(deleted.Conflict.Version); got.Conflict == nil || got.Conflict.Version == deleted.Conflict.Version {
		t.Errorf("SaveEditorFile(empty replacement) = %+v, want new conflict", got)
	}
	write("\x00binary")
	if got := save(deleted.Conflict.Version); got.Conflict == nil || !got.Conflict.IsBinary || got.Conflict.Content != "" {
		t.Errorf("SaveEditorFile(binary replacement) = %+v, want binary conflict without content", got)
	}
}
