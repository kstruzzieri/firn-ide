package lsp

import (
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"strings"
)

// ErrPathOutsideWorkspace is returned when a file path resolves to a location
// outside the active workspace root after cleaning. Callers should treat this
// as a guard against `..` escapes and refuse to start a language server for
// the file.
var ErrPathOutsideWorkspace = errors.New("path outside workspace root")

// ResolveProjectRoot walks upward from filePath's containing directory toward
// workspaceRoot, returning the absolute path of the nearest directory that
// contains any of the given markers. If no marker is found within the
// workspace boundary, workspaceRoot itself is returned.
//
// markers is searched in slice order at each directory: when multiple markers
// coexist in the same directory the first one in the slice wins. This only
// affects determinism — the resolved root is the same directory either way.
//
// skipDirs names path segments (e.g. "node_modules") that, if present in the
// directory's relative path from workspaceRoot, suppress marker matching for
// that directory. The walk continues upward so that files inside a skipped
// segment route to the consuming package above rather than spawning a server
// rooted at the dependency itself. A nil or empty skipDirs disables this
// filtering.
//
// Returns ErrPathOutsideWorkspace if filePath resolves outside workspaceRoot
// after cleaning. Symlinks are not evaluated in this first cut; callers that
// need symlink-aware policy should resolve before calling.
//
// markers may be empty, in which case workspaceRoot is returned without
// walking. This makes the helper safe to call for language families that do
// not yet have project-root detection wired in.
func ResolveProjectRoot(filePath, workspaceRoot string, markers []string, skipDirs []string) (string, error) {
	if workspaceRoot == "" {
		return "", errors.New("workspaceRoot is empty")
	}
	if filePath == "" {
		return "", errors.New("filePath is empty")
	}

	absWorkspace, err := absClean(workspaceRoot)
	if err != nil {
		return "", fmt.Errorf("clean workspaceRoot: %w", err)
	}
	absFile, err := absClean(filePath)
	if err != nil {
		return "", fmt.Errorf("clean filePath: %w", err)
	}

	if !pathContains(absWorkspace, absFile) {
		return "", ErrPathOutsideWorkspace
	}

	if len(markers) == 0 {
		return absWorkspace, nil
	}

	for dir := filepath.Dir(absFile); ; {
		// A file directly in a bare share root has a Dir with a trailing
		// separator. Take the root's own spelling so the stop check matches,
		// the returned root is the folder's runtime key, and filepath.Rel
		// never compares the two spellings (it would not return).
		if sameDir(dir, absWorkspace) {
			dir = absWorkspace
		}
		if !dirHasSkippedSegment(dir, absWorkspace, skipDirs) {
			for _, marker := range markers {
				if fileExists(filepath.Join(dir, marker)) {
					return dir, nil
				}
			}
		}

		if dir == absWorkspace {
			return absWorkspace, nil
		}

		parent := filepath.Dir(dir)
		if parent == dir {
			return absWorkspace, nil
		}
		dir = parent
	}
}

// dirHasSkippedSegment reports whether dir's relative path from workspace
// contains any of the named segments. Used to suppress marker matching inside
// directories like node_modules without halting the upward walk.
func dirHasSkippedSegment(dir, workspace string, skipDirs []string) bool {
	if len(skipDirs) == 0 {
		return false
	}
	rel, err := filepath.Rel(workspace, dir)
	if err != nil || rel == "." || rel == "" {
		return false
	}
	segments := strings.Split(rel, string(filepath.Separator))
	for _, seg := range segments {
		for _, skip := range skipDirs {
			if seg == skip {
				return true
			}
		}
	}
	return false
}

// sameDir reports whether a and b are non-empty paths that differ at most by a
// trailing separator. Windows spells a bare share root both ways: Clean gives
// `\\host\share`, but Dir of a file in it gives `\\host\share\`.
func sameDir(a, b string) bool {
	if a == "" || b == "" {
		return false
	}
	sep := string(filepath.Separator)
	return strings.TrimSuffix(a, sep) == strings.TrimSuffix(b, sep)
}

// absClean returns an absolute, lexically cleaned path.
func absClean(p string) (string, error) {
	abs, err := filepath.Abs(p)
	if err != nil {
		return "", err
	}
	return filepath.Clean(abs), nil
}

// pathContains reports whether child is at or below parent. Both paths must be
// absolute and cleaned. Uses a separator-suffixed prefix check so that
// `/foo/bar` is not treated as a child of `/foo/ba`.
//
// Empty inputs are explicitly NOT contained: pathContains("", x) and
// pathContains(x, "") both return false. This guards manager.go's crash-
// recovery checks (lines 439, 568, 707) so that a missing workspace root
// cannot cause the empty-string + leading-slash combination to be classified
// as containing every absolute path.
func pathContains(parent, child string) bool {
	if parent == "" || child == "" {
		return false
	}
	if parent == child {
		return true
	}
	sep := string(filepath.Separator)
	parentWithSep := parent
	if !strings.HasSuffix(parentWithSep, sep) {
		parentWithSep += sep
	}
	return strings.HasPrefix(child, parentWithSep)
}

// fileExists reports whether the given path exists as a regular file.
// Stat errors other than NotExist (e.g. permission denied) are treated as
// "not present" so marker probing during the walk never aborts the resolution.
func fileExists(path string) bool {
	info, err := os.Stat(path)
	if err != nil {
		return false
	}
	return !info.IsDir()
}

// ProjectKey returns the saved-state key for projectRoot inside workspaceRoot:
// the slash-separated path relative to the workspace ("." for the workspace
// itself), plus the cleaned absolute project path. Containment is lexical, as
// in pathContains. Empty inputs are errors (absClean would turn them into the
// working directory).
func ProjectKey(workspaceRoot, projectRoot string) (key, absProject string, err error) {
	if workspaceRoot == "" || projectRoot == "" {
		return "", "", errors.New("workspace root and project root are required")
	}
	absRoot, err := absClean(workspaceRoot)
	if err != nil {
		return "", "", err
	}
	absProject, err = absClean(projectRoot)
	if err != nil {
		return "", "", err
	}
	// filepath.Rel never returns for a bare share root spelled with and
	// without its trailing separator (its element loop stops advancing), so
	// the folder itself is answered here. This comes before pathContains,
	// which refuses the root with the separator against the project without.
	if sameDir(absProject, absRoot) {
		return ".", absRoot, nil
	}
	if !pathContains(absRoot, absProject) {
		return "", "", ErrPathOutsideWorkspace
	}
	rel, err := filepath.Rel(absRoot, absProject)
	if err != nil {
		return "", "", err
	}
	return filepath.ToSlash(rel), absProject, nil
}

// resolveSavedOverrides decodes the state file's relative keys against the
// cleaned absRoot. Entries with a key that fails filepath.Localize or an empty
// value are skipped and logged. Localize-valid keys are canonical, so two kept
// keys never produce the same runtime key and map order cannot change the
// result. "." is absRoot itself: joining it can add a trailing separator (a
// bare Windows share root), which would miss the folder's runtime key.
func resolveSavedOverrides(absRoot string, saved map[string]string) map[string]string {
	out := make(map[string]string, len(saved))
	for key, interp := range saved {
		local, err := filepath.Localize(key)
		if err != nil || interp == "" {
			log.Printf("lsp: skipping saved interpreter override %q -> %q: invalid key or empty interpreter", key, interp)
			continue
		}
		if key == "." {
			out[absRoot] = interp
			continue
		}
		out[filepath.Join(absRoot, local)] = interp
	}
	return out
}
