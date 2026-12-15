package git

import (
	"context"
	"os"
	"path/filepath"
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

func wantGlobalExcludes(t *testing.T, name, dir, want string) {
	t.Helper()
	got := NewService().GlobalExcludes(context.Background(), dir)
	if got != "" {
		got = filepath.Clean(got)
	}
	if got != want {
		t.Errorf("%s: got %q, want %q", name, got, want)
	}
}

// A repository's own config must not name a file for Firn to read.
func TestGlobalExcludesAreTheUsers(t *testing.T) {
	requireGit(t)
	_, defaultExcludes := userHome(t)
	repo := initRepo(t)
	gitCmd(t, repo, "config", "core.excludesFile", filepath.Join(repo, "README.md"))
	wantGlobalExcludes(t, "set by the repository", repo, defaultExcludes)
}

func TestGlobalExcludes(t *testing.T) {
	requireGit(t)
	home, defaultExcludes := userHome(t)
	wantGlobalExcludes(t, "nothing set", home, defaultExcludes)

	t.Setenv("XDG_CONFIG_HOME", filepath.Join(home, "xdg"))
	wantGlobalExcludes(t, "XDG folder", home, filepath.Join(home, "xdg", "git", "ignore"))

	writeFile(t, home, "xdg/git/config", "[core]\n\texcludesFile = ~/from-xdg\n")
	writeFile(t, home, ".gitconfig", "[user]\n\tname = Someone\n")
	wantGlobalExcludes(t, "set beside an unrelated .gitconfig", home, filepath.Join(home, "from-xdg"))

	writeFile(t, home, "more", "[core]\n\texcludesFile = ~/included\n")
	writeFile(t, home, ".gitconfig", "[include]\n\tpath = ~/more\n")
	wantGlobalExcludes(t, "set in an included file", home, filepath.Join(home, "included"))

	// Git takes it from the top of each repository.
	writeFile(t, home, ".gitconfig", "[core]\n\texcludesFile = .gitignore.local\n")
	wantGlobalExcludes(t, "relative", home, ".gitignore.local")

	// An empty value is how git turns the file off.
	writeFile(t, home, ".gitconfig", "[core]\n\texcludesFile =\n")
	wantGlobalExcludes(t, "turned off", home, "")
}

// ripgrep reads the user's excludes file whether or not git is installed.
func TestGlobalExcludesWithoutGit(t *testing.T) {
	home, defaultExcludes := userHome(t)
	t.Setenv("PATH", t.TempDir())
	repo := filepath.Join(home, "repo")
	writeFile(t, repo, ".git/config", "[core]\nexcludesFile = local\n")
	wantGlobalExcludes(t, "default, ignoring repository config", repo, defaultExcludes)

	t.Setenv("XDG_CONFIG_HOME", filepath.Join(home, "xdg"))
	writeFile(t, home, "xdg/git/config", "[core]\nexcludesFile = ~/from-xdg\n")
	wantGlobalExcludes(t, "XDG config", repo, filepath.Join(home, "from-xdg"))
	writeFile(t, home, ".gitconfig", "[CoRe]\r\nExcludesFile = \"~/my #rules\" ; comment\r\n[other]\r\nexcludesFile = unrelated\r\n")
	wantGlobalExcludes(t, "home overrides XDG", repo, filepath.Join(home, "my #rules"))

	writeFile(t, home, ".gitconfig", "[core]\nexcludesFile = first\n[include]\npath = more\n")
	writeFile(t, home, "more", "[core]\nexcludesFile = .gitignore.local\n")
	wantGlobalExcludes(t, "included relative excludes", repo, ".gitignore.local")

	t.Setenv("GIT_CONFIG_GLOBAL", filepath.Join(home, "chosen"))
	writeFile(t, home, "chosen", "[core]\nexcludesFile = ~/custom\n")
	wantGlobalExcludes(t, "explicit global config", repo, filepath.Join(home, "custom"))
	writeFile(t, home, "chosen", "[core]\nexcludesFile =\n")
	wantGlobalExcludes(t, "explicitly disabled", repo, "")
	t.Setenv("GIT_CONFIG_GLOBAL", "")
	wantGlobalExcludes(t, "no user config", repo, filepath.Join(home, "xdg", "git", "ignore"))
}

func TestGlobalExcludesWithUnsupportedGit(t *testing.T) {
	home, _ := userHome(t)
	fakeGitOnPath(t, "echo 'git version 2.37.9'")
	writeFile(t, home, ".gitconfig", "[core]\nexcludesFile = ~/custom\n")
	wantGlobalExcludes(t, "unsupported git", home, filepath.Join(home, "custom"))
}

func TestGlobalExcludesWithoutGitSkipsBadIncludes(t *testing.T) {
	home, _ := userHome(t)
	t.Setenv("PATH", t.TempDir())
	writeFile(t, home, ".gitconfig", "[include]\npath = ~/.gitconfig\n[core]\nexcludesFile = ~/custom\n[include]\npath = broken\n")
	writeFile(t, home, "broken", "[core]\nexcludesFile = invalid\n[unfinished\n")
	wantGlobalExcludes(t, "recursive and malformed includes", home, filepath.Join(home, "custom"))
}
