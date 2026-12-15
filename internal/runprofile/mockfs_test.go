package runprofile

import (
	"io/fs"
	"path/filepath"
	"strings"
)

// mockStat answers Stat for a mock filesystem backed by files and dirs. A key of
// files is a regular file; a key of dirs, or any folder above a key of files, is
// a directory. The store checks every folder on the way to its files (#691), so
// a fixture that knew only files would report those folders absent. A top-level
// folder always exists: every mock workspace is one ("/workspace", "/repo"), and
// the store never creates the opened folder.
func mockStat(files map[string][]byte, dirs map[string]bool) func(string) (fs.FileInfo, error) {
	return func(path string) (fs.FileInfo, error) {
		if _, ok := files[path]; ok {
			return mockFileInfo{name: path}, nil
		}
		parent := filepath.Dir(path)
		if dirs[path] || parent == filepath.Dir(parent) {
			return mockFileInfo{name: path, dir: true}, nil
		}
		prefix := filepath.ToSlash(path) + "/"
		for f := range files {
			if strings.HasPrefix(filepath.ToSlash(f), prefix) {
				return mockFileInfo{name: path, dir: true}, nil
			}
		}
		return nil, fs.ErrNotExist
	}
}

// mockMkdirAll records path and every folder above it in dirs.
func mockMkdirAll(dirs map[string]bool) func(string, fs.FileMode) error {
	return func(path string, _ fs.FileMode) error {
		for p := path; ; p = filepath.Dir(p) {
			dirs[p] = true
			if filepath.Dir(p) == p {
				return nil
			}
		}
	}
}
