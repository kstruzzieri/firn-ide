package filesystem

import (
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
)

type limitedFileReader interface {
	ReadFileLimited(path string, limit int64) ([]byte, fs.FileInfo, error)
}

type limitedDirReader interface {
	ReadDirLimited(path string, limit int) ([]fs.DirEntry, error)
}

type linkResolver interface {
	EvalSymlinks(path string) (string, error)
}

// ReadFileBounded uses a hard-limited reader when the filesystem provides one.
func ReadFileBounded(fsys FileSystem, path string, limit int64) ([]byte, fs.FileInfo, error) {
	if reader, ok := fsys.(limitedFileReader); ok {
		return reader.ReadFileLimited(path, limit)
	}
	info, err := Lstat(fsys, path)
	if err != nil {
		return nil, nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, info, fmt.Errorf("%w: %s is not a regular file", ErrPathTypeMismatch, path)
	}
	if info.Size() > limit {
		return nil, info, fmt.Errorf("%w: %d bytes", ErrFileTooLarge, limit)
	}
	data, err := fsys.ReadFile(path)
	if err != nil {
		return nil, info, err
	}
	if int64(len(data)) > limit {
		return nil, info, fmt.Errorf("%w: %d bytes", ErrFileTooLarge, limit)
	}
	return data, info, nil
}

// ReadFileWithin reads path, a file below root, as ReadFileBounded does, except
// that links between root and the file are followed while the file they lead to
// is inside root. One that leads elsewhere is refused with ErrOutsideRoot and
// never opened (#735). Root itself is trusted as given, so it may be a link or
// sit under one. A filesystem that cannot resolve links is read as it is.
//
// ponytail: the path is resolved and then read by path, so a process that swaps
// a folder for a link in between still wins; repository content cannot.
func ReadFileWithin(fsys FileSystem, root, path string, limit int64) ([]byte, error) {
	if resolver, ok := fsys.(linkResolver); ok && crossesLink(fsys, root, path) {
		// Only now, because on Windows EvalSymlinks fails on any path that
		// crosses a junction: resolving every path would lose the plain files
		// of a project kept under one. It also means a junction below root is
		// refused, not followed.
		resolved, err := resolver.EvalSymlinks(path)
		if err != nil {
			return nil, err
		}
		if !holds(fsys, root, resolved) {
			return nil, fmt.Errorf("%w: %s", ErrOutsideRoot, resolved)
		}
		path = resolved
	}
	data, _, err := ReadFileBounded(fsys, path, limit)
	return data, err
}

// crossesLink reports whether path is a link, or anything between root and path
// is not a real directory. It reports true when it cannot tell.
func crossesLink(fsys FileSystem, root, path string) bool {
	if info, err := Lstat(fsys, path); err != nil || info.Mode()&fs.ModeSymlink != 0 {
		return true
	}
	root = filepath.Clean(root)
	for dir := filepath.Dir(path); dir != root; dir = filepath.Dir(dir) {
		info, err := Lstat(fsys, dir)
		if err != nil || !info.IsDir() || dir == filepath.Dir(dir) {
			return true
		}
	}
	return false
}

// holds reports whether one of the folders above path, which has no links left
// in it, is root. It compares folders rather than names: two spellings can name
// one folder on a case-insensitive volume, and two folders on Windows can differ
// only in case. A relative path is never held: its parents end in "..", not at a
// volume.
func holds(fsys FileSystem, root, path string) bool {
	want, err := fsys.Stat(root)
	if err != nil || !filepath.IsAbs(path) {
		return false
	}
	for dir := filepath.Dir(path); ; dir = filepath.Dir(dir) {
		if info, err := fsys.Stat(dir); err == nil && os.SameFile(want, info) {
			return true
		}
		if dir == filepath.Dir(dir) {
			return false
		}
	}
}

// ReadDirBounded uses a hard entry limit when the filesystem provides one.
func ReadDirBounded(fsys FileSystem, path string, limit int) ([]fs.DirEntry, error) {
	if reader, ok := fsys.(limitedDirReader); ok {
		return reader.ReadDirLimited(path, limit)
	}
	info, err := Lstat(fsys, path)
	if err != nil {
		return nil, err
	}
	if !info.IsDir() {
		return nil, fmt.Errorf("%w: %s is not a directory", ErrPathTypeMismatch, path)
	}
	entries, err := fsys.ReadDir(path)
	if err != nil {
		return nil, err
	}
	if len(entries) > limit {
		return nil, fmt.Errorf("directory exceeds %d entries", limit)
	}
	return entries, nil
}
