package git

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"testing"
)

// userHome gives git an empty home and returns its default excludes file.
func userHome(t *testing.T) (home, defaultExcludes string) {
	t.Helper()
	home = t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv("XDG_CONFIG_HOME", "")
	t.Setenv("GIT_CONFIG_NOSYSTEM", "1")
	t.Setenv("GIT_CONFIG_GLOBAL", "") // Restored after the test; git reads an empty one as no config.
	if err := os.Unsetenv("GIT_CONFIG_GLOBAL"); err != nil {
		t.Fatal(err)
	}
	return home, filepath.Join(home, ".config", "git", "ignore")
}

func realPath(t *testing.T, path string) string {
	t.Helper()
	resolved, err := filepath.EvalSymlinks(path)
	if err != nil {
		t.Fatal(err)
	}
	return resolved
}

func wantExcludeFiles(t *testing.T, name, dir string, want ...string) {
	t.Helper()
	got := NewService().ExcludeFiles(context.Background(), dir)
	for i := range got {
		got[i] = filepath.Clean(got[i])
	}
	if !slices.Equal(got, want) {
		t.Errorf("%s: got %q, want %q", name, got, want)
	}
}

func TestExcludeFilesOfARepository(t *testing.T) {
	requireGit(t)
	_, defaultExcludes := userHome(t)
	repo := initRepo(t)
	writeFile(t, repo, "pkg/a.txt", "a\n")
	gitCmd(t, repo, "add", "-A")
	gitCmd(t, repo, "commit", "-qm", "a")
	linked := filepath.Join(t.TempDir(), "linked")
	gitCmd(t, repo, "worktree", "add", "-q", "-b", "side", linked)
	exclude := filepath.Join(realPath(t, repo), ".git", "info", "exclude")

	// A repository's own config must not name a file for Firn to read.
	gitCmd(t, repo, "config", "core.excludesFile", filepath.Join(repo, "pkg", "a.txt"))

	wantExcludeFiles(t, "repository", repo, defaultExcludes, exclude)
	wantExcludeFiles(t, "subfolder", filepath.Join(repo, "pkg"), defaultExcludes, exclude)
	wantExcludeFiles(t, "linked worktree", linked, defaultExcludes, exclude)
}

func TestExcludeFilesOfTheUser(t *testing.T) {
	requireGit(t)
	home, defaultExcludes := userHome(t)
	wantExcludeFiles(t, "nothing set", home, defaultExcludes)

	t.Setenv("XDG_CONFIG_HOME", filepath.Join(home, "xdg"))
	wantExcludeFiles(t, "XDG folder", home, filepath.Join(home, "xdg", "git", "ignore"))

	writeFile(t, home, "xdg/git/config", "[core]\n\texcludesFile = ~/from-xdg\n")
	writeFile(t, home, ".gitconfig", "[user]\n\tname = Someone\n")
	wantExcludeFiles(t, "set beside an unrelated .gitconfig", home, filepath.Join(home, "from-xdg"))

	writeFile(t, home, "more", "[core]\n\texcludesFile = ~/included\n")
	writeFile(t, home, ".gitconfig", "[include]\n\tpath = ~/more\n")
	wantExcludeFiles(t, "set in an included file", home, filepath.Join(home, "included"))

	// An empty value is how git turns the file off.
	writeFile(t, home, ".gitconfig", "[core]\n\texcludesFile =\n")
	wantExcludeFiles(t, "turned off", home)
}

// ripgrep reads the default excludes file whether or not git is installed.
func TestExcludeFilesWithoutGit(t *testing.T) {
	home, defaultExcludes := userHome(t)
	t.Setenv("PATH", t.TempDir())
	if err := os.MkdirAll(filepath.Join(home, ".git"), 0o755); err != nil {
		t.Fatal(err)
	}
	wantExcludeFiles(t, "no git", home, defaultExcludes)
}
