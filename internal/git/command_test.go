package git

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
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

// Git before 2.38 ignores safe.bareRepository, so Firn refuses to run it
// (#605, decided 2026-12-10). Git prints "git version X.Y.Z[...]" untranslated.
func TestCheckHostGitVersion(t *testing.T) {
	t.Parallel()
	const unreadable = "Source Control needs git 2.38 or newer and could not read this git's version."
	for _, tc := range []struct {
		out  string
		want string // "" means accepted
	}{
		{"git version 2.38.0\n", ""},
		{"git version 2.50.1 (Apple Git-155)\n", ""},
		{"git version 2.45.1.windows.1\n", ""},
		{"git version 3.0.0\n", ""},
		{"git version 2.37.9\n", "Source Control needs git 2.38 or newer. This git is 2.37.9. Install a newer git to use it."},
		{"git version 2.34.1\n", "Source Control needs git 2.38 or newer. This git is 2.34.1. Install a newer git to use it."},
		{"git version 1.40.0\n", "Source Control needs git 2.38 or newer. This git is 1.40.0. Install a newer git to use it."},
		{"", unreadable},
		{"git version abc\n", unreadable},
		{"git version 2\n", unreadable},
		{"hub version 2.50.0\n", unreadable},
	} {
		got := ""
		if err := checkHostGitVersion(tc.out); err != nil {
			got = err.Error()
		}
		if got != tc.want {
			t.Errorf("checkHostGitVersion(%q) = %q, want %q", tc.out, got, tc.want)
		}
	}
}

// fakeGitOnPath puts a git on PATH that logs each argument list to the
// returned file and otherwise runs script. The real git stays reachable
// through the returned path.
func fakeGitOnPath(t *testing.T, script string) (gitPath, logPath string) {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("the fake git is a shell script")
	}
	dir := t.TempDir()
	gitPath = filepath.Join(dir, "git")
	logPath = filepath.Join(dir, "calls.log")
	t.Setenv("FIRN_TEST_GIT_LOG", logPath)
	writeFakeGit(t, gitPath, script)
	t.Setenv("PATH", dir)
	return gitPath, logPath
}

func writeFakeGit(t *testing.T, gitPath, script string) {
	t.Helper()
	body := "#!/bin/sh\necho \"$*\" >> \"$FIRN_TEST_GIT_LOG\"\n" + script + "\n"
	if err := os.WriteFile(gitPath, []byte(body), 0o755); err != nil {
		t.Fatal(err)
	}
}

func TestService_GitBefore238IsRefused(t *testing.T) {
	requireGit(t)
	repo := initRepo(t)
	_, logPath := fakeGitOnPath(t, `echo "git version 2.37.9"`)
	svc := NewService()

	status, err := svc.Status(ctx(), repo)
	if err != nil {
		t.Fatalf("Status() error = %v, want nil", err)
	}
	const want = "Source Control needs git 2.38 or newer. This git is 2.37.9. Install a newer git to use it."
	if status.IsRepo || status.Detail != want {
		t.Errorf("Status() = IsRepo %v, Detail %q; want false, %q", status.IsRepo, status.Detail, want)
	}
	if paths, err := svc.TrackedIgnored(ctx(), repo); err != nil || paths != nil {
		t.Errorf("TrackedIgnored() = %v, %v; want nil, nil, as without git", paths, err)
	}
	if err := svc.Stage(ctx(), repo, []string{"README.md"}); err == nil || !strings.Contains(err.Error(), want) {
		t.Errorf("Stage() error = %v, want one containing %q", err, want)
	}

	// Only version checks reached the old git: nothing ran in the repository.
	calls, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatal(err)
	}
	for _, call := range strings.Split(strings.TrimSpace(string(calls)), "\n") {
		if call != "-c safe.bareRepository=explicit version" {
			t.Errorf("old git ran %q, want only version checks", call)
		}
	}
}

// A git that cannot report its version is refused too, and the panel says so
// instead of "Not a git repository."
func TestService_GitThatCannotReportItsVersionIsRefused(t *testing.T) {
	requireGit(t)
	repo := initRepo(t)
	gitPath, _ := fakeGitOnPath(t, "echo broken >&2; exit 1")

	status, err := NewService().Status(ctx(), repo)

	want := "Source Control needs git 2.38 or newer and could not check the version of " + gitPath + ": exit status 1"
	if err != nil || status.IsRepo || status.Detail != want {
		t.Errorf("Status() = IsRepo %v, Detail %q, err %v; want false, %q, nil", status.IsRepo, status.Detail, err, want)
	}
}

// A git that cannot be started at all (here a missing interpreter; in life
// also a full process table) proves nothing about its version. It stays an
// error, so the file tree keeps its last listing instead of an empty one.
func TestTrackedIgnored_GitThatCannotStartIsAnError(t *testing.T) {
	requireGit(t)
	repo := initRepo(t)
	gitPath, _ := fakeGitOnPath(t, "")
	if err := os.WriteFile(gitPath, []byte("#!/nonexistent/interpreter\n"), 0o755); err != nil {
		t.Fatal(err)
	}

	paths, err := NewService().TrackedIgnored(ctx(), repo)

	if err == nil {
		t.Errorf("TrackedIgnored() = %v, nil; want an error, as an unstartable git is not a missing or unsupported one", paths)
	}
}

// A refusal is not remembered: once a newer git is installed at the same
// path, Source Control works without restarting Firn.
func TestService_GitUpgradeTakesEffectWithoutRestart(t *testing.T) {
	requireGit(t)
	realGit, err := exec.LookPath("git")
	if err != nil {
		t.Fatal(err)
	}
	repo := initRepo(t)
	gitPath, _ := fakeGitOnPath(t, `echo "git version 2.37.9"`)
	svc := NewService()
	if status, _ := svc.Status(ctx(), repo); status.IsRepo {
		t.Fatal("Status() with git 2.37.9 = IsRepo true, want refused")
	}

	writeFakeGit(t, gitPath, "exec '"+strings.ReplaceAll(realGit, "'", `'\''`)+"' \"$@\"")

	status, err := svc.Status(ctx(), repo)
	if err != nil || !status.IsRepo {
		t.Errorf("Status() after the upgrade = IsRepo %v, Detail %q, err %v; want a repository", status.IsRepo, status.Detail, err)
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
