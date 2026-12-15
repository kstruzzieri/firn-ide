package filesystem

import (
	"fmt"
	"io/fs"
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

// ReadFileWithin reads path as ReadFileBounded does, except that links on the way
// to it, or at it, are followed while the file they lead to is inside root. One
// that leads elsewhere is refused with ErrOutsideRoot and never opened (#735).
// Root is resolved too, so opening a folder through a link keeps working. A
// filesystem that cannot resolve links is read as it is.
//
// ponytail: the path is resolved and then read by path, so a process that swaps
// a folder for a link in between still wins; repository content cannot. On
// Windows EvalSymlinks leaves junctions in place, so a folder replaced by one is
// followed: git cannot store a junction, and detection skips folders that are.
func ReadFileWithin(fsys FileSystem, root, path string, limit int64) ([]byte, error) {
	if resolver, ok := fsys.(linkResolver); ok {
		realRoot, err := resolver.EvalSymlinks(root)
		if err != nil {
			return nil, err
		}
		realPath, err := resolver.EvalSymlinks(path)
		if err != nil {
			return nil, err
		}
		rel, err := filepath.Rel(realRoot, realPath)
		if err != nil || !filepath.IsLocal(rel) {
			return nil, fmt.Errorf("%w: %s", ErrOutsideRoot, realPath)
		}
		path = realPath
	}
	data, _, err := ReadFileBounded(fsys, path, limit)
	return data, err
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
