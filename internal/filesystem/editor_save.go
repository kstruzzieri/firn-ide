package filesystem

import (
	"crypto/sha256"
	"errors"
	"fmt"
	"io/fs"
)

const missingVersion = "missing"

func fileVersion(data []byte) string {
	return fmt.Sprintf("%x", sha256.Sum256(data))
}

// EditorSaveResult carries either the bytes that prevented publication or the
// version of the encoded edit. A sync warning keeps the editor dirty for retry.
type EditorSaveResult struct {
	Version  string       `json:"version"`
	Conflict *FileContent `json:"conflict"`
	Warning  string       `json:"warning"`
}

// A deletion is distinct from an empty file. Never open a replacement device
// or pipe, or treat an unreadable file as permission to recreate it.
func (r *FileReader) editorBytes(path string) ([]byte, string, error) {
	info, err := r.fs.Stat(path)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, missingVersion, nil
	}
	if err != nil {
		return nil, "", err
	}
	if !info.Mode().IsRegular() {
		return nil, "", fmt.Errorf("%w: %s is not a regular file", ErrPathTypeMismatch, path)
	}
	data, err := r.fs.ReadFile(path)
	if err != nil {
		return nil, "", err
	}
	return data, fileVersion(data), nil
}

func (r *FileReader) editorSnapshot(data []byte, version string) *FileContent {
	if version == missingVersion {
		return &FileContent{Version: missingVersion}
	}
	snap := r.DecodeBytes(data)
	if snap.IsBinary {
		snap.Content = ""
	}
	return snap
}

func (r *FileReader) ReadEditorSnapshot(path string) (*FileContent, error) {
	data, version, err := r.editorBytes(path)
	if err != nil {
		return nil, err
	}
	return r.editorSnapshot(data, version), nil
}

// SaveEditorFile guards the same atomic writer as WriteFileWithOptions. The UI
// serializes by path. An independent OS writer can still race the last check
// and rename, which are separate filesystem calls.
func (w *FileWriter) SaveEditorFile(path, content, encoding, lineEndings, expected string) (EditorSaveResult, error) {
	var result EditorSaveResult
	reader := NewFileReader(w.fs)
	check := func() error {
		data, version, err := reader.editorBytes(path)
		if err != nil {
			return err
		}
		if version != expected {
			result.Conflict = reader.editorSnapshot(data, version)
			return ErrPathChanged
		}
		return nil
	}
	if err := check(); err != nil {
		if result.Conflict != nil {
			return result, nil
		}
		return result, err
	}
	opts := &WriteOptions{Encoding: encoding, LineEndings: lineEndings, BeforeRename: check}
	data, err := w.prepare(content, opts)
	if err != nil {
		return result, err
	}
	err = w.save(path, data, opts)
	if result.Conflict != nil {
		return result, nil
	}
	if errors.Is(err, ErrDurabilityUncertain) {
		// Only adopt our own encoded bytes as a retry base. Another editor
		// may already have changed the file again during directory sync.
		live, readErr := reader.ReadEditorSnapshot(path)
		if readErr != nil {
			return result, errors.Join(err, readErr)
		}
		if live.Version != fileVersion(data) {
			result.Conflict = live
			return result, nil
		}
		result.Warning = err.Error()
	} else if err != nil {
		return result, err
	}
	result.Version = fileVersion(data)
	return result, nil
}
