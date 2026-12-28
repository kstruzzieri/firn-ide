package filesystem

import (
	"errors"
	"fmt"
	"io/fs"
	"path/filepath"
	"strings"
	"unicode/utf16"
)

// WriteOptions configures file writing behavior.
type WriteOptions struct {
	Encoding     string // Target encoding: "utf-8", "utf-8-bom", "utf-16le", "utf-16be", "latin-1"
	LineEndings  string // Target line endings: "lf", "crlf"
	CreateBackup bool   // Create .bak file before overwrite
	CreateDirs   bool   // Create parent directories if they don't exist
	// BeforeRename lets a guarded save reject a stale source after temporary
	// I/O completes. Returning an error discards the prepared file.
	BeforeRename func() error
}

// FileWriter provides file writing functionality with encoding support.
type FileWriter struct {
	fs FileSystem
}

// NewFileWriter creates a new FileWriter with the given filesystem.
func NewFileWriter(fs FileSystem) *FileWriter {
	return &FileWriter{fs: fs}
}

// WriteFileWithOptions writes content to a file with the specified options.
// If options is nil, defaults to UTF-8 encoding with original line endings preserved.
func (w *FileWriter) WriteFileWithOptions(path string, content string, opts *WriteOptions) error {
	_, err := w.WriteFileVersion(path, content, opts)
	return err
}

// WriteFileVersion writes content with opts and returns the exact-byte version
// of the encoded bytes published to disk.
func (w *FileWriter) WriteFileVersion(path string, content string, opts *WriteOptions) (string, error) {
	// Default options
	if opts == nil {
		opts = &WriteOptions{
			Encoding: "utf-8",
		}
	}

	data, err := w.prepare(content, opts)
	if err != nil {
		return "", err
	}

	// Create parent directories if requested
	if opts.CreateDirs {
		dir := filepath.Dir(path)
		if err := w.fs.MkdirAll(dir, 0755); err != nil {
			return "", err
		}
	}

	if err := w.save(path, data, opts); err != nil {
		return "", err
	}
	return fileVersion(data), nil
}

// Refuse unrepresentable edits before touching the file or its backup.
func (w *FileWriter) prepare(content string, opts *WriteOptions) ([]byte, error) {
	if opts.LineEndings != "" {
		content = w.convertLineEndings(content, opts.LineEndings)
	}
	return w.encodeContent(content, opts.Encoding)
}

func (w *FileWriter) save(path string, data []byte, opts *WriteOptions) error {
	target, info, err := w.saveTarget(path)
	if err != nil {
		return err
	}
	perm := DefaultFileMode
	if info != nil {
		perm = info.Mode().Perm()
		if opts.CreateBackup {
			original, err := w.fs.ReadFile(target)
			if err == nil {
				// Back up beside the name the editor opened, even for a link.
				if err := w.save(path+".bak", original, &WriteOptions{}); err != nil {
					return fmt.Errorf("saving backup: %w", err)
				}
			}
		}
	}

	err = writeFileAtomic(w.fs, target, data, perm, func(temp string) error {
		// Creation applied the umask. Restore an existing file's permissions
		// on the sibling so a chmod failure cannot affect the original.
		if chmod, ok := w.fs.(chmodFileSystem); ok && info != nil {
			if err := chmod.Chmod(temp, perm); err != nil {
				return err
			}
		}
		if opts.BeforeRename != nil {
			// A byte check through a retargeted link would validate a different
			// file from the one rename is about to replace.
			if target != path {
				resolved, err := w.fs.(linkResolver).EvalSymlinks(path)
				if err != nil || resolved != target {
					return fmt.Errorf("%w: %s", ErrPathChanged, path)
				}
			}
			if err := opts.BeforeRename(); err != nil {
				return err
			}
		}
		// A link installed during the write would be replaced by rename.
		// Also refuse to undo a concurrent permission change.
		current, err := Lstat(w.fs, target)
		if info == nil && errors.Is(err, fs.ErrNotExist) {
			return nil
		}
		if err != nil {
			return err
		}
		if info == nil || current.Mode() != info.Mode() {
			return fmt.Errorf("%w: %s", ErrPathChanged, target)
		}
		return nil
	})
	if errors.Is(err, ErrDurabilityUncertain) {
		return fmt.Errorf("file written, but the save may not survive a crash: %w", err)
	}
	return err
}

// Rename replaces the directory entry itself. Resolve a final link first and
// never treat a dangling or unresolvable link as a new file.
func (w *FileWriter) saveTarget(path string) (string, fs.FileInfo, error) {
	info, err := Lstat(w.fs, path)
	if errors.Is(err, fs.ErrNotExist) {
		return path, nil, nil
	}
	if err != nil {
		return "", nil, err
	}
	if info.Mode()&fs.ModeSymlink != 0 {
		resolver, ok := w.fs.(linkResolver)
		if !ok {
			return "", nil, fmt.Errorf("%w: cannot resolve %s", ErrSymlinkRefused, path)
		}
		path, err = resolver.EvalSymlinks(path)
		if err != nil {
			return "", nil, err
		}
		info, err = Lstat(w.fs, path)
		if err != nil {
			return "", nil, err
		}
	}
	if !info.Mode().IsRegular() {
		return "", nil, fmt.Errorf("%w: %s is not a regular file", ErrPathTypeMismatch, path)
	}
	if checker, ok := w.fs.(interface{ checkWritable(string) error }); ok {
		if err := checker.checkWritable(path); err != nil {
			return "", nil, err
		}
	}
	return path, info, nil
}

// convertLineEndings normalizes and converts line endings.
func (w *FileWriter) convertLineEndings(content string, target string) string {
	// First normalize all line endings to LF
	normalized := strings.ReplaceAll(content, "\r\n", "\n")
	normalized = strings.ReplaceAll(normalized, "\r", "\n")

	// Then convert to target
	switch target {
	case "crlf":
		return strings.ReplaceAll(normalized, "\n", "\r\n")
	case "lf":
		return normalized
	default:
		return content
	}
}

// encodeContent encodes the string content to bytes with the specified encoding.
func (w *FileWriter) encodeContent(content string, encoding string) ([]byte, error) {
	switch encoding {
	case "utf-8-bom":
		// UTF-8 with BOM
		bom := []byte{0xEF, 0xBB, 0xBF}
		return append(bom, []byte(content)...), nil

	case "utf-16le":
		return w.encodeUTF16LE(content), nil

	case "utf-16be":
		return w.encodeUTF16BE(content), nil

	case "latin-1":
		// Inverse of decodeLatin1: every code point maps to its own byte.
		data := make([]byte, 0, len(content))
		for _, r := range content {
			if r > 0xff {
				return nil, fmt.Errorf("cannot save %q (%U) in Latin-1", r, r)
			}
			data = append(data, byte(r))
		}
		return data, nil

	default:
		return []byte(content), nil
	}
}

// encodeUTF16LE encodes a string to UTF-16 Little Endian with BOM.
func (w *FileWriter) encodeUTF16LE(content string) []byte {
	runes := []rune(content)
	u16s := utf16.Encode(runes)

	// BOM + content
	result := make([]byte, 2+len(u16s)*2)
	result[0] = 0xFF // LE BOM
	result[1] = 0xFE

	for i, u := range u16s {
		result[2+i*2] = byte(u)
		result[2+i*2+1] = byte(u >> 8)
	}

	return result
}

// encodeUTF16BE encodes a string to UTF-16 Big Endian with BOM.
func (w *FileWriter) encodeUTF16BE(content string) []byte {
	runes := []rune(content)
	u16s := utf16.Encode(runes)

	// BOM + content
	result := make([]byte, 2+len(u16s)*2)
	result[0] = 0xFE // BE BOM
	result[1] = 0xFF

	for i, u := range u16s {
		result[2+i*2] = byte(u >> 8)
		result[2+i*2+1] = byte(u)
	}

	return result
}

// DefaultFileMode is the default permission mode for new files.
const DefaultFileMode fs.FileMode = 0644
