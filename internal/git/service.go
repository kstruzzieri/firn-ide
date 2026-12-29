package git

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
)

// Service runs git operations by shelling out to the user's git binary, so
// their existing credential helpers, SSH agents, and hooks keep working.
type Service struct{}

// ScrubGitEnv drops the repository-local GIT_* variables Git exports to hooks
// (and that hooks re-export to their children). Left in place, an inherited
// GIT_DIR/GIT_INDEX_FILE/GIT_OBJECT_DIRECTORY/etc. overrides cmd.Dir and
// redirects the operation into whatever repository the parent was pointed at.
// The set mirrors Git's own repository-local env (`git rev-parse
// --local-env-vars`): these are exactly the variables Git treats as
// repository-scoped and refuses to leak into submodules, so scrubbing the same
// set is the root-cause fix rather than patching the one variable that happened
// to bite us. Returns a fresh slice; the input is never mutated. Exported so
// package main's git tests share this one list instead of a drifting copy.
func ScrubGitEnv(env []string) []string {
	return scrubGitEnv(env, runtime.GOOS == "windows")
}

// scrubGitEnv is ScrubGitEnv with the platform's name matching made explicit.
// foldCase matches names case-insensitively, as Windows resolves them (git_dir
// is GIT_DIR there). On Unix a lowercase git_dir is a distinct variable a
// user's hook or credential helper may read, so it must pass through.
func scrubGitEnv(env []string, foldCase bool) []string {
	clean := make([]string, 0, len(env))
	for _, variable := range env {
		name, _, _ := strings.Cut(variable, "=")
		if foldCase {
			name = strings.ToUpper(name)
		}
		switch name {
		case "GIT_DIR",
			"GIT_WORK_TREE",
			"GIT_IMPLICIT_WORK_TREE",
			"GIT_INDEX_FILE",
			"GIT_COMMON_DIR",
			"GIT_PREFIX",
			"GIT_OBJECT_DIRECTORY",
			"GIT_ALTERNATE_OBJECT_DIRECTORIES",
			"GIT_GRAFT_FILE",
			"GIT_SHALLOW_FILE",
			"GIT_NAMESPACE",
			"GIT_NO_REPLACE_OBJECTS",
			"GIT_REPLACE_REF_BASE",
			"GIT_CONFIG",
			"GIT_CONFIG_PARAMETERS",
			"GIT_CONFIG_COUNT",
			"GIT_INTERNAL_SUPER_PREFIX":
			continue
		}
		clean = append(clean, variable)
	}
	return clean
}

// NewService returns a Service. It does not verify git is installed; Status
// reports IsRepo=false when git is missing, and operations surface the error.
func NewService() *Service {
	return &Service{}
}

// run executes git with args in dir. GIT_TERMINAL_PROMPT=0 turns interactive
// credential prompts into immediate errors (a desktop app has no terminal to
// answer them); LC_ALL=C pins parseable English output.
func (s *Service) run(ctx context.Context, dir string, args ...string) (string, error) {
	stdout, _, err := s.runEnv(ctx, dir, nil, args...)
	return stdout, err
}

// runEnv is run with extra environment entries, which override inherited
// ones, and returns stderr as well, which git uses for warnings even when the
// command succeeds.
func (s *Service) runEnv(ctx context.Context, dir string, env []string, args ...string) (string, string, error) {
	cmd := hostGitCommand(ctx, args...)
	cmd.Dir = dir
	cmd.Env = append(append(ScrubGitEnv(os.Environ()), "GIT_TERMINAL_PROMPT=0", "LC_ALL=C"), env...)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		msg := strings.TrimSpace(stderr.String())
		if msg == "" {
			msg = strings.TrimSpace(stdout.String())
		}
		if msg == "" {
			msg = err.Error()
		}
		return stdout.String(), stderr.String(), fmt.Errorf("git %s: %s", args[0], msg)
	}
	return stdout.String(), stderr.String(), nil
}

// Status returns the repository snapshot for the repo containing dir.
// A missing git binary or a dir outside any repo yields IsRepo=false, nil.
// A git Firn will not run (older than 2.38, #605) yields IsRepo=false with the
// reason in Detail.
func (s *Service) Status(ctx context.Context, dir string) (RepoStatus, error) {
	var unsupported unsupportedGitError
	if errors.As(hostGitCommand(ctx).Err, &unsupported) {
		return RepoStatus{Files: []FileChange{}, Detail: unsupported.Error()}, nil
	}
	root, err := s.TopLevel(ctx, dir)
	if err != nil {
		// hostGitCommand's safe.bareRepository=explicit made git refuse a bare
		// repository it found here (#605). Say so rather than "not a repository".
		// Matched at the start of a stderr line: git prints the path after
		// this text, GIT_TRACE output can come before it, and a Go chdir error
		// would start "git rev-parse: chdir".
		stderr := "\n" + strings.TrimPrefix(err.Error(), "git rev-parse: ")
		if strings.Contains(stderr, "\nfatal: cannot use bare repository '") {
			return RepoStatus{
				Files:  []FileChange{},
				Detail: "This folder is in a bare git repository, which Source Control does not use.",
			}, nil
		}
		// --show-toplevel needs a working tree. If the directory is still a
		// git dir (e.g. a normal repo wrongly marked core.bare=true), say so
		// with a fix rather than reporting "not a git repository".
		if _, gitErr := s.run(ctx, dir, "rev-parse", "--git-dir"); gitErr == nil {
			return RepoStatus{
				Files:  []FileChange{},
				Detail: "This git repository has no working tree (core.bare=true). Fix it with: git config core.bare false",
			}, nil
		}
		return RepoStatus{Files: []FileChange{}}, nil
	}

	out, err := s.run(ctx, dir, "status", "--porcelain=v2", "--branch", "--untracked-files=all", "-z")
	if err != nil {
		return RepoStatus{}, err
	}

	status := parsePorcelainV2([]byte(out))
	status.IsRepo = true
	status.RepoRoot = root
	return status, nil
}

// Stage adds the given repo-root-relative paths to the index.
func (s *Service) Stage(ctx context.Context, dir string, paths []string) error {
	if err := validateRepoRelPaths(paths); err != nil {
		return err
	}
	_, err := s.runAtRoot(ctx, dir, append([]string{literalPathspecs, "add", "--"}, paths...)...)
	return err
}

// IntentToAdd records untracked paths in the index as empty blobs
// (git add --intent-to-add): the files become tracked and diffable while
// their content stays unstaged, enabling later hunk-by-hunk staging.
func (s *Service) IntentToAdd(ctx context.Context, dir string, paths []string) error {
	if err := validateRepoRelPaths(paths); err != nil {
		return err
	}
	_, err := s.runAtRoot(ctx, dir, append([]string{literalPathspecs, "add", "--intent-to-add", "--"}, paths...)...)
	return err
}

// Unstage removes paths from the index. On an unborn HEAD (no commits yet)
// `restore --staged` cannot resolve HEAD, so fall back to rm --cached.
func (s *Service) Unstage(ctx context.Context, dir string, paths []string) error {
	if err := validateRepoRelPaths(paths); err != nil {
		return err
	}
	if _, err := s.run(ctx, dir, "rev-parse", "--verify", "HEAD"); err != nil {
		_, err := s.runAtRoot(ctx, dir, append([]string{literalPathspecs, "rm", "--cached", "-r", "--"}, paths...)...)
		return err
	}
	_, err := s.runAtRoot(ctx, dir, append([]string{literalPathspecs, "restore", "--staged", "--"}, paths...)...)
	return err
}

// Commit records staged changes. With amend, the previous commit is replaced.
// Returns git's summary output for display.
func (s *Service) Commit(ctx context.Context, dir, message string, amend bool) (string, error) {
	args := []string{"commit", "-m", message}
	if amend {
		args = append(args, "--amend")
	}
	return s.run(ctx, dir, args...)
}

// Pull fetches and integrates the upstream branch. Conflict and divergence
// errors are returned verbatim from git for the UI to display.
func (s *Service) Pull(ctx context.Context, dir string) (string, error) {
	return s.run(ctx, dir, "pull")
}

// Push publishes the current branch. When it has no upstream yet, the branch
// is pushed with -u to origin so subsequent pushes and ahead/behind work.
func (s *Service) Push(ctx context.Context, dir string) (string, error) {
	if _, err := s.run(ctx, dir, "rev-parse", "--abbrev-ref", "@{upstream}"); err != nil {
		return s.run(ctx, dir, "push", "-u", "origin", "HEAD")
	}
	return s.run(ctx, dir, "push")
}

// Branches lists local branch names.
func (s *Service) Branches(ctx context.Context, dir string) ([]string, error) {
	out, err := s.run(ctx, dir, "branch", "--list", "--format=%(refname:short)")
	if err != nil {
		return nil, err
	}
	var branches []string
	for _, line := range strings.Split(out, "\n") {
		if line = strings.TrimSpace(line); line != "" {
			branches = append(branches, line)
		}
	}
	return branches, nil
}

// Checkout switches to branch, creating it from the current HEAD when create
// is set. Overwrite errors (dirty conflicting files) surface verbatim.
func (s *Service) Checkout(ctx context.Context, dir, branch string, create bool) error {
	args := []string{"checkout"}
	if create {
		args = append(args, "-b")
	}
	args = append(args, branch)
	_, err := s.run(ctx, dir, args...)
	return err
}

// maxDiffableBytes caps content shipped over the bindings bridge for diffs.
// Beyond this the UI renders a "diff too large" state instead of a merge view.
const maxDiffableBytes = 1 << 20 // 1MB

// FileContent is file content at a revision, with the states the diff UI must
// special-case: binary files and files past the diffable size cap ship no
// content at all — the flags alone drive the UI.
type FileContent struct {
	Content   string `json:"content"`
	Binary    bool   `json:"binary"`
	Truncated bool   `json:"truncated"`
}

// FileAtRev returns the content of a repo-root-relative path at rev ("HEAD",
// ":0" for the index). A path that does not exist at rev returns empty content
// so new files diff against empty.
func (s *Service) FileAtRev(ctx context.Context, dir, rev, path string) (FileContent, error) {
	if err := validateRev(rev); err != nil {
		return FileContent{}, err
	}
	if err := validateRepoRelPaths([]string{path}); err != nil {
		return FileContent{}, err
	}
	out, err := s.runAtRoot(ctx, dir, "show", rev+":"+path)
	if err != nil {
		if strings.Contains(err.Error(), "does not exist") ||
			strings.Contains(err.Error(), "exists on disk, but not in") ||
			strings.Contains(err.Error(), "but not at stage") ||
			strings.Contains(err.Error(), "invalid object name 'HEAD'") {
			return FileContent{}, nil
		}
		return FileContent{}, err
	}
	if isBinary(out) {
		return FileContent{Binary: true}, nil
	}
	if len(out) > maxDiffableBytes {
		return FileContent{Truncated: true}, nil
	}
	return FileContent{Content: out}, nil
}

// isBinary mirrors git's own heuristic: a NUL byte in the first 8000 bytes.
func isBinary(content string) bool {
	probe := content
	if len(probe) > 8000 {
		probe = probe[:8000]
	}
	return strings.ContainsRune(probe, 0)
}

// StagedChange is one staged path as `git diff --cached --name-status` reports
// it: Status is the status letter (A, M, D, R, C, T, U), Path and OldPath are
// repo-relative, and OldPath is set only for a rename or copy.
type StagedChange struct {
	Status  byte
	Path    string
	OldPath string
}

// ErrRenameDetectionLimited reports that git stopped pairing renames or
// copies because more files changed than diff.renameLimit allows, so a
// modified rename or copy would list as an unrelated addition and could not
// be checked as one change.
var ErrRenameDetectionLimited = errors.New("too many files for git to pair renames and copies, so they cannot be checked against the AI policy; write this message by hand")

// ErrTooManyWithheld reports more withheld paths than one git command line
// can exclude.
var ErrTooManyWithheld = errors.New("too many withheld files to leave out of one git command; unstage some, or write this message by hand")

// ErrPathTooLong reports a staged path too long to pass to git in one copy
// check.
var ErrPathTooLong = errors.New("a staged path is too long to check against the AI policy; write this message by hand")

// ErrUnexpectedCopySource reports a pathspec that admitted an unprotected
// source, which could hide a protected copy by matching more closely.
var ErrUnexpectedCopySource = errors.New("git included an unchecked copy source, so the staged files cannot be checked against the AI policy; write this message by hand")

// copyCheckBatchBytes bounds the pathspecs of one copy-check command: half
// for protected sources, half for additions. Bytes overcount UTF-16 units, so
// two halves plus the fixed arguments stay under Windows' 32,767-character
// command line.
const copyCheckBatchBytes = 12 << 10

// maxCopyCheckRuns bounds the git commands one copy check may run.
const maxCopyCheckRuns = 64

// maxExcludeBytes bounds the exclude pathspecs of the one diff command, which
// cannot be split: Windows caps a command line at 32,767 characters, Unix
// systems allow far more.
var maxExcludeBytes = map[bool]int{true: 24 << 10, false: 256 << 10}[runtime.GOOS == "windows"]

// limitWarnings are the stderr warnings git prints when diff.renameLimit cut
// rename or copy detection short: "inexact" before git 2.48, "exhaustive"
// since, and the copies-harder fallback that drops unmodified sources.
var limitWarnings = []string{"rename detection was skipped", "only found copies from modified paths"}

func limited(warnings string) bool {
	for _, w := range limitWarnings {
		if strings.Contains(warnings, w) {
			return true
		}
	}
	return false
}

// StagedChanges lists the staged paths with rename and copy detection forced
// on, so a rename or copy reports both sides whatever diff.renames says.
// Copies are found from modified and deleted files; an unmodified file is a
// copy source only when copySource reports it, which keeps the check to the
// few files that matter instead of every tracked file. When git cuts either
// detection short, it returns ErrRenameDetectionLimited.
func (s *Service) StagedChanges(ctx context.Context, dir string, copySource func(path string) bool) ([]StagedChange, error) {
	root, err := s.TopLevel(ctx, dir)
	if err != nil {
		return nil, err
	}
	out, warnings, err := s.runEnv(ctx, root, nil, "diff", "--cached", "-M", "-C", "--name-status", "-z")
	if err != nil {
		return nil, err
	}
	if limited(warnings) {
		return nil, ErrRenameDetectionLimited
	}
	changes, err := parseNameStatus(out)
	if err != nil || copySource == nil {
		return changes, err
	}
	return s.markCopiesFrom(ctx, root, changes, copySource)
}

// markCopiesFrom re-pairs each staged new file with the unmodified or deleted
// file copySource reports that git finds it a copy of, so the caller sees the
// protected side; a new file the main listing paired with an allowed file is
// checked too. git considers unmodified files as sources only under
// --find-copies-harder, which past diff.renameLimit falls back to modified
// sources alone, so the check runs with just those files and the new files as
// pathspecs, in batches that fit one command line.
func (s *Service) markCopiesFrom(ctx context.Context, root string, changes []StagedChange, copySource func(string) bool) ([]StagedChange, error) {
	created := map[string]int{}
	var dests []string
	for i, change := range changes {
		isNew := change.Status == 'A' || change.Status == 'C' || change.Status == 'R'
		if isNew && !copySource(change.Path) && (change.OldPath == "" || !copySource(change.OldPath)) {
			created[change.Path] = i
			dests = append(dests, exactFilePathspec(change.Path))
		}
	}
	if len(dests) == 0 {
		return changes, nil
	}
	index, err := s.run(ctx, root, "ls-files", "-z")
	if err != nil {
		return nil, err
	}
	// A deleted file is no index entry: take deleted protected paths from the
	// listing, where a rename may already have consumed one as its source.
	paths := strings.Split(index, "\x00")
	for _, change := range changes {
		switch change.Status {
		case 'D':
			paths = append(paths, change.Path)
		case 'R':
			paths = append(paths, change.OldPath)
		}
	}
	var sources []string
	for _, path := range paths {
		if path != "" && copySource(path) {
			sources = append(sources, exactFilePathspec(path))
		}
	}
	if len(sources) == 0 {
		return changes, nil
	}
	sourceBatches, err := batchPathspecs(sources)
	if err != nil {
		return nil, err
	}
	destBatches, err := batchPathspecs(dests)
	if err != nil {
		return nil, err
	}
	if len(sourceBatches)*len(destBatches) > maxCopyCheckRuns {
		return nil, ErrRenameDetectionLimited
	}
	var deleted []StagedChange
	for _, sourceBatch := range sourceBatches {
		for _, destBatch := range destBatches {
			args := append(append([]string{"diff", "--cached", "-M", "-C", "-C", "--name-status", "-z", "--"}, sourceBatch...), destBatch...)
			out, warnings, err := s.runEnv(ctx, root, pathspecEnv, args...)
			if err != nil {
				return nil, err
			}
			if limited(warnings) {
				return nil, ErrRenameDetectionLimited
			}
			found, err := parseNameStatus(out)
			if err != nil {
				return nil, err
			}
			for _, copied := range found {
				i, ok := created[copied.Path]
				if !ok || copied.OldPath == "" {
					continue
				}
				// Git also tries the pattern's raw spelling as a directory prefix.
				if !copySource(copied.OldPath) {
					return nil, ErrUnexpectedCopySource
				}
				if changes[i].Status == 'R' {
					// The rename's old side was deleted; keep that deletion listed.
					deleted = append(deleted, StagedChange{Status: 'D', Path: changes[i].OldPath})
				}
				changes[i] = copied
				delete(created, copied.Path)
			}
		}
	}
	return append(changes, deleted...), nil
}

// exactFilePathspec escapes a glob's first byte to force whole-path matching:
// a literal selector also includes deleted descendants of a new file's name.
func exactFilePathspec(path string) string {
	var spec strings.Builder
	spec.WriteString(":(top,glob)")
	for i := 0; i < len(path); i++ {
		if i == 0 || strings.ContainsRune(`\*?[]`, rune(path[i])) {
			spec.WriteByte('\\')
		}
		spec.WriteByte(path[i])
	}
	return spec.String()
}

// batchPathspecs splits pathspecs into batches of at most copyCheckBatchBytes
// each, counting three bytes per argument for the separator and quoting. A
// pathspec that cannot fit a batch on its own returns ErrPathTooLong, so every
// batch fits and splitting always progresses.
func batchPathspecs(pathspecs []string) ([][]string, error) {
	var batches [][]string
	var batch []string
	size := 0
	for _, spec := range pathspecs {
		cost := len(spec) + 3
		if cost > copyCheckBatchBytes {
			return nil, ErrPathTooLong
		}
		if size+cost > copyCheckBatchBytes {
			batches = append(batches, batch)
			batch, size = nil, 0
		}
		batch = append(batch, spec)
		size += cost
	}
	return append(batches, batch), nil
}

// parseNameStatus decodes `--name-status -z` output: a status token, NUL, the
// path, NUL; a rename or copy carries the old path first, then the new one.
func parseNameStatus(out string) ([]StagedChange, error) {
	fields := strings.Split(out, "\x00")
	var changes []StagedChange
	for i := 0; i < len(fields); {
		status := fields[i]
		if status == "" { // the terminator after the final entry
			i++
			continue
		}
		if i+1 >= len(fields) {
			return nil, fmt.Errorf("git diff --name-status: truncated entry %q", status)
		}
		change := StagedChange{Status: status[0], Path: fields[i+1]}
		i += 2
		if change.Status == 'R' || change.Status == 'C' {
			if i >= len(fields) {
				return nil, fmt.Errorf("git diff --name-status: truncated rename %q", change.Path)
			}
			change.OldPath, change.Path = change.Path, fields[i]
			i++
		}
		changes = append(changes, change)
	}
	return changes, nil
}

// pathspecEnv restores git's default pathspec handling, so an inherited
// GIT_LITERAL_PATHSPECS cannot switch off the magic these pathspecs rely on,
// and no glob or case folding widens a path.
var pathspecEnv = []string{
	"GIT_LITERAL_PATHSPECS=0",
	"GIT_GLOB_PATHSPECS=0",
	"GIT_NOGLOB_PATHSPECS=0",
	"GIT_ICASE_PATHSPECS=0",
}

// StagedDiff returns the unified diff of the index against HEAD minus exclude,
// repo-relative paths taken literally, as input for commit-message generation
// (#384). Excluding rather than naming what may be sent keeps the command line
// as short as the withheld list, and an excluded path stays out even when it
// sits under a directory staged at another path's name. More exclusions than
// one command line holds return ErrTooManyWithheld. External diff drivers,
// textconv filters and submodule expansion are off, so repository config
// cannot add content from paths the caller never checked.
func (s *Service) StagedDiff(ctx context.Context, dir string, exclude []string) (string, error) {
	root, err := s.TopLevel(ctx, dir)
	if err != nil {
		return "", err
	}
	args := []string{"diff", "--cached", "-M", "--no-color", "--no-ext-diff", "--no-textconv", "--submodule=short", "--", ":(top)"}
	size := 0
	for _, path := range exclude {
		spec := ":(top,literal,exclude)" + path
		if size += len(spec) + 3; size > maxExcludeBytes {
			return "", ErrTooManyWithheld
		}
		args = append(args, spec)
	}
	out, _, err := s.runEnv(ctx, root, pathspecEnv, args...)
	return out, err
}

// TopLevel returns the root of the working tree containing dir. Every read of
// the root goes through here, so a folder name that ends in a space keeps it.
// Callers that read or write a file under the root fail when this does,
// rather than fall back to dir as runAtRoot does.
func (s *Service) TopLevel(ctx context.Context, dir string) (string, error) {
	out, err := s.run(ctx, dir, "rev-parse", "--show-toplevel")
	if err != nil {
		return "", err
	}
	return outputPath(out), nil
}

// outputPath is one path git printed followed by its newline: only that line
// ending goes, because a folder name may end in a space and git keeps it
// (#511). On
// Windows, where a name cannot contain \r, a \r before the \n goes too;
// elsewhere a name may end in \r, so only the \n is stripped.
func outputPath(out string) string {
	out = strings.TrimSuffix(out, "\n")
	if runtime.GOOS == "windows" {
		out = strings.TrimSuffix(out, "\r")
	}
	return out
}

// runAtRoot runs git from the repo top-level, so repo-root-relative path
// arguments (the porcelain contract) resolve even when dir is a subdirectory.
func (s *Service) runAtRoot(ctx context.Context, dir string, args ...string) (string, error) {
	root := dir
	if top, err := s.TopLevel(ctx, dir); err == nil {
		root = top
	}
	return s.run(ctx, root, args...)
}

// TrackedIgnored lists the files git tracks under dir that .gitignore rules
// match, relative to dir and "/"-separated. Git applies .gitignore only to
// untracked files, so these stay tracked and the file tree lists them (#536).
// Only per-directory .gitignore files count, as in the tree's own matching:
// --exclude-per-directory leaves out .git/info/exclude and core.excludesFile,
// which --exclude-standard would add. Without Git or outside a repository it
// returns no paths; a damaged repository still returns an error.
func (s *Service) TrackedIgnored(ctx context.Context, dir string) ([]string, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	// Never started: building the command looks git up, and checks its
	// version, as a launch would. Git too old to use counts as no git; Status
	// tells the user why.
	if err := hostGitCommand(ctx).Err; errors.Is(err, exec.ErrNotFound) || errors.As(err, new(unsupportedGitError)) {
		return nil, nil // Git is optional; plain folder browsing/search still work.
	}
	out, stderr, err := s.runEnv(ctx, dir, nil, "ls-files", "-z", "--cached", "--ignored", "--exclude-per-directory=.gitignore")
	if err != nil {
		// runEnv pins LC_ALL=C. Only Git's explicit discovery failure means
		// empty; cancellation, permissions and a broken index remain errors.
		diagnostic := strings.TrimSpace(stderr)
		notRepo := diagnostic == "fatal: not a git repository (or any of the parent directories): .git" ||
			strings.HasPrefix(diagnostic, "fatal: not a git repository (or any parent up to mount point ")
		if ctx.Err() == nil && notRepo {
			// A damaged .git (e.g. missing HEAD) has the same diagnostic.
			physical, resolveErr := filepath.Abs(dir)
			if resolveErr == nil {
				physical, resolveErr = filepath.EvalSymlinks(physical)
			}
			if resolveErr != nil {
				return nil, err
			}
			for current := physical; ; current = filepath.Dir(current) {
				if _, markerErr := os.Lstat(filepath.Join(current, ".git")); !errors.Is(markerErr, os.ErrNotExist) {
					return nil, err
				}
				if filepath.Dir(current) == current {
					return nil, nil
				}
			}
		}
		return nil, err
	}
	var paths []string
	for _, path := range strings.Split(out, "\x00") {
		if path != "" {
			paths = append(paths, path)
		}
	}
	return paths, nil
}
