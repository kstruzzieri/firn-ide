package git

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// isolateHostGitConfig keeps the user's own git config out of a test: a
// global safe.bareRepository=explicit would make Firn's refusal look like
// Firn's doing when it is not.
func isolateHostGitConfig(t *testing.T) {
	t.Helper()
	t.Setenv("GIT_CONFIG_GLOBAL", "/dev/null")
	t.Setenv("GIT_CONFIG_SYSTEM", "/dev/null")
}

// The Source Control panel shows this instead of "Not a git repository." when
// git refuses a bare repository, so the user learns why.
const refusedBareDetail = "This folder is in a bare git repository, which Source Control does not use."

// A sandboxed command can leave a bare repository in the workspace whose
// config names a program (#605, go-llm#803). Git that Firn runs from inside
// that folder must not adopt it as a repository, and the program must not run.
func TestService_PlantedBareRepositoryIsRefused(t *testing.T) {
	requireGit(t)
	isolateHostGitConfig(t)
	repo := initRepo(t)
	planted := filepath.Join(repo, "planted")
	gitCmd(t, repo, "init", "-q", "--bare", planted)
	// The marker path reaches the program through the environment, which git
	// passes on, so no temporary path is spelled inside shell code.
	marker := filepath.Join(t.TempDir(), "program-ran")
	t.Setenv("FIRN_TEST_PLANTED_MARKER", marker)
	program := filepath.Join(t.TempDir(), "program.sh")
	if err := os.WriteFile(program, []byte("#!/bin/sh\necho ran > \"$FIRN_TEST_PLANTED_MARKER\"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	// Git runs core.fsmonitor through the shell, so the path is single-quoted.
	quotedProgram := "'" + strings.ReplaceAll(program, "'", `'\''`) + "'"
	// A working tree lets `git status` get as far as asking core.fsmonitor.
	gitCmd(t, repo, "--git-dir="+planted, "config", "core.bare", "false")
	gitCmd(t, repo, "--git-dir="+planted, "config", "core.worktree", planted)
	gitCmd(t, repo, "--git-dir="+planted, "config", "core.fsmonitor", quotedProgram)
	svc := NewService()

	// The file tree's first read lists tracked-ignored files before any status.
	if paths, err := svc.TrackedIgnored(ctx(), planted); err == nil {
		t.Errorf("TrackedIgnored(planted) = %v, nil; want git's refusal as an error", paths)
	}
	status, err := svc.Status(ctx(), planted)
	if err != nil {
		t.Fatalf("Status(planted) error = %v, want nil", err)
	}
	if status.IsRepo || status.Detail != refusedBareDetail {
		t.Errorf("Status(planted) = IsRepo %v, Detail %q; want false, %q", status.IsRepo, status.Detail, refusedBareDetail)
	}
	if top, err := svc.TopLevel(ctx(), planted); err == nil {
		t.Errorf("TopLevel(planted) = %q, want an error", top)
	}
	if _, err := os.Stat(marker); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("the planted repository's core.fsmonitor program ran (marker stat err = %v)", err)
	}

	// The fixture is live: git's default discovery runs the program.
	gitCmd(t, planted, "status")
	if _, err := os.Stat(marker); err != nil {
		t.Fatalf("fixture is inert: plain `git status` did not run core.fsmonitor (%v)", err)
	}
}

// Opening a genuine bare repository as a folder used to report "no working
// tree (core.bare=true)" with a fix that does not apply to it. Git now refuses
// to discover it, so Firn says it is a bare repository and shows no repository;
// the release notes say so.
func TestService_Status_BareRepositoryFolderIsNotARepository(t *testing.T) {
	requireGit(t)
	isolateHostGitConfig(t)
	bare := t.TempDir()
	gitCmd(t, bare, "init", "-q", "--bare")

	// GIT_TRACE=1 puts trace lines on stderr ahead of git's refusal.
	for _, trace := range []string{"", "1"} {
		t.Run("GIT_TRACE="+trace, func(t *testing.T) {
			t.Setenv("GIT_TRACE", trace)

			got, err := NewService().Status(ctx(), bare)

			if err != nil {
				t.Fatalf("Status() error = %v, want nil", err)
			}
			if got.IsRepo || got.Detail != refusedBareDetail {
				t.Errorf("Status(bare folder) = IsRepo %v, Detail %q; want false, %q", got.IsRepo, got.Detail, refusedBareDetail)
			}
		})
	}
}

// TrackedIgnored learns whether git is installed from an unstarted
// hostGitCommand. Without git it lists nothing and reports no error, so the
// file tree and search still work.
func TestTrackedIgnored_WithoutGitIsEmpty(t *testing.T) {
	t.Setenv("PATH", t.TempDir())

	paths, err := NewService().TrackedIgnored(ctx(), t.TempDir())

	if err != nil || paths != nil {
		t.Errorf("TrackedIgnored() without git = %v, %v; want nil, nil", paths, err)
	}
}

// safe.bareRepository=explicit leaves repositories git reaches through a .git
// directory or a gitfile alone.
func TestService_Status_LinkedWorktreeAndSubmoduleStillRepositories(t *testing.T) {
	requireGit(t)
	isolateHostGitConfig(t)

	worktree := func(t *testing.T) string {
		repo := initRepo(t)
		wt := filepath.Join(t.TempDir(), "wt")
		gitCmd(t, repo, "worktree", "add", "-q", "-b", "side", wt)
		return wt
	}
	submodule := func(t *testing.T) string {
		super := initRepo(t)
		sub := initRepo(t)
		gitCmd(t, super, "-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "sub")
		return filepath.Join(super, "sub")
	}
	for name, setup := range map[string]func(*testing.T) string{"linked worktree": worktree, "submodule": submodule} {
		t.Run(name, func(t *testing.T) {
			dir := setup(t)

			got, err := NewService().Status(ctx(), dir)

			if err != nil {
				t.Fatalf("Status() error = %v, want nil", err)
			}
			if want, _ := filepath.EvalSymlinks(dir); !got.IsRepo || got.RepoRoot != want {
				t.Errorf("Status() = IsRepo %v, RepoRoot %q; want true, %q", got.IsRepo, got.RepoRoot, want)
			}
		})
	}
}
