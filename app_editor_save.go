package main

import "firn/internal/filesystem"

// SaveEditorFile publishes a dirty editor buffer only against reviewed bytes.
func (a *App) SaveEditorFile(path, content, encoding, lineEndings, expectedVersion string) (filesystem.EditorSaveResult, error) {
	return a.fileWriter.SaveEditorFile(path, content, encoding, lineEndings, expectedVersion)
}

// ReadEditorSnapshot rechecks a conflict decision, including a deleted file.
func (a *App) ReadEditorSnapshot(path string) (*filesystem.FileContent, error) {
	return a.fileReader.ReadEditorSnapshot(path)
}
