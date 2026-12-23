package filesystem

import (
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
)

// RepoFileLimit bounds each file Firn reads from a repository to learn about the
// project: manifests, .gitignore, Python config and env files. Real manifests
// pass the 1 MiB that bounds .firn: GitLens' package.json is 1.1 MB, and GCC's
// Makefile template is 2.4 MB (#735).
const RepoFileLimit int64 = 8 << 20

type limitedFileReader interface {
	ReadFileLimited(path string, limit int64) ([]byte, fs.FileInfo, error)
}

type cloudFileOpener interface {
	openCloudFile(path string) (io.ReadCloser, error)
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
	if resolver, ok := fsys.(linkResolver); ok {
		info, err := Lstat(fsys, path)
		if err != nil {
			return nil, err
		}
		// Plain paths are left alone, because on Windows EvalSymlinks fails on
		// any path that crosses a junction: resolving every path would lose the
		// plain files of a project kept under one. It also means a junction
		// below root is refused, not followed.
		if info.Mode()&fs.ModeSymlink != 0 || crossesLink(fsys, root, path) {
			resolved, err := resolveLinks(fsys, resolver, path)
			if err != nil {
				return nil, err
			}
			if !holds(fsys, root, resolved) {
				return nil, fmt.Errorf("%w: %s", ErrOutsideRoot, resolved)
			}
			path = resolved
		}
	}
	return ReadFileHydrated(fsys, path, limit)
}

// ReadFileLinked reads path as ReadFileWithin does, but follows links wherever
// they lead. It suits a file whose content Firn never shows and which another
// program opens through the same link anyway.
func ReadFileLinked(fsys FileSystem, path string, limit int64) ([]byte, error) {
	if resolver, ok := fsys.(linkResolver); ok {
		info, err := Lstat(fsys, path)
		if err != nil {
			return nil, err
		}
		// Folders on the way may be links: only the last name is opened without
		// following. Resolving just when that one is a link keeps the files of a
		// project under a Windows junction, as in ReadFileWithin.
		if info.Mode()&fs.ModeSymlink != 0 {
			if path, err = resolveLinks(fsys, resolver, path); err != nil {
				return nil, err
			}
		}
	}
	return ReadFileHydrated(fsys, path, limit)
}

// resolveLinks returns the file path leads to. Windows cannot resolve a path
// that crosses a junction and calls the file missing; one that is there is
// refused instead, because callers pass over a missing file without a word.
func resolveLinks(fsys FileSystem, resolver linkResolver, path string) (string, error) {
	resolved, err := resolver.EvalSymlinks(path)
	if errors.Is(err, fs.ErrNotExist) {
		if _, err = fsys.Stat(path); err == nil {
			err = fmt.Errorf("%w: %s cannot be resolved", ErrSymlinkRefused, path)
		}
	}
	return resolved, err
}

// ReadFileHydrated is ReadFileBounded for files that may sit in a cloud folder.
// Windows marks a OneDrive file with a reparse point, which Go reports as
// irregular and the bounded reader refuses. The bounded reader has by then ruled
// out links and junctions. Reopen normally to hydrate the placeholder and cap
// the stream even if the contents have grown since the size check.
func ReadFileHydrated(fsys FileSystem, path string, limit int64) ([]byte, error) {
	data, info, err := ReadFileBounded(fsys, path, limit)
	if !errors.Is(err, ErrPathTypeMismatch) || info == nil || info.Mode().Type() != fs.ModeIrregular {
		return data, err
	}
	if info.Size() > limit {
		return nil, fmt.Errorf("%w: %d bytes", ErrFileTooLarge, limit)
	}
	opener, ok := fsys.(cloudFileOpener)
	if !ok {
		return nil, err
	}
	file, err := opener.openCloudFile(path)
	if err != nil {
		return nil, err
	}
	defer func() { _ = file.Close() }()
	return readLimited(file, limit)
}

func readLimited(r io.Reader, limit int64) ([]byte, error) {
	data, err := io.ReadAll(io.LimitReader(r, limit+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > limit {
		return nil, fmt.Errorf("%w: %d bytes", ErrFileTooLarge, limit)
	}
	return data, nil
}

// crossesLink reports whether anything between root and path is not a real
// directory. It reports true when it cannot tell.
func crossesLink(fsys FileSystem, root, path string) bool {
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
