package search

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"path/filepath"
	"slices"
	"strings"
	"unicode/utf8"
)

// Bound both the number of candidates and the size of the Wails payload.
// Never silently offer a partial workspace as a complete search.
const (
	maxFileCount = 100_000
	maxPathBytes = 8 << 20
)

type fileListing struct {
	prefix string
	seen   map[string]bool
	paths  []string
	bytes  int
}

// ListFiles runs the same walk as Search, without reading file contents.
// Only a complete result may be cached by the caller.
func (m *Manager) ListFiles(ctx context.Context, requestID, root, scope string, includeHidden bool) ([]string, error) {
	list := &fileListing{seen: make(map[string]bool), paths: []string{}}
	// Keep search's root for rule collection and the shared Git exceptions.
	// A named subdirectory would bypass an ignore rule on the directory.
	if scope != "" {
		if scope == "." || !fs.ValidPath(scope) {
			return nil, errors.New("invalid workspace directory")
		}
		list.prefix = scope + "/"
	}
	req := SearchRequest{RequestID: requestID, Root: root, Options: SearchOptions{IncludeHidden: includeHidden}, listing: list}
	outcome := m.run(ctx, req, nil)
	if isMissingTool(outcome.Err) {
		return nil, errors.New("install ripgrep (rg) to use Go to File")
	}
	if outcome.Err != nil {
		return nil, outcome.Err
	}
	slices.Sort(list.paths)
	return list.paths, nil
}

// A newline is legal in a file name. rg --files --null terminates even
// the last path with NUL. Reject broken records rather than opening a
// different file after JSON encoding or path normalization.
func (l *fileListing) read(stdout io.Reader, run *ripgrepRun) error {
	reader := bufio.NewReaderSize(stdout, 128<<10)
	for {
		line, err := reader.ReadSlice(0)
		if err == io.EOF && len(line) == 0 {
			return nil
		}
		if err != nil {
			return fmt.Errorf("read ripgrep path: %w", err)
		}
		path := run.absolute(string(line[:len(line)-1]))
		rel, err := filepath.Rel(run.root, path)
		if err != nil || !filepath.IsLocal(rel) || rel == "." || !utf8.ValidString(rel) {
			return errors.New("ripgrep returned an invalid workspace path")
		}
		rel, within := strings.CutPrefix(filepath.ToSlash(rel), l.prefix)
		if !within || l.seen[rel] {
			continue
		}
		l.bytes += len(rel)
		if len(l.paths) >= maxFileCount || l.bytes > maxPathBytes {
			return fmt.Errorf("workspace exceeds the Go to File limit (%d files or %d MiB of paths). Open a smaller folder", maxFileCount, maxPathBytes>>20)
		}
		l.seen[rel] = true
		l.paths = append(l.paths, rel)
	}
}
