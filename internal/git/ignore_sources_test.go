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
	t.Setenv("GIT_CONFIG_GLOBAL", filepath.Join(home, ".gitconfig"))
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

func TestIgnoreSources(t *testing.T) {
	requireGit(t)
	home, defaultExcludes := userHome(t)
	repo := initRepo(t)
	writeFile(t, repo, "pkg/a.txt", "a\n")
	gitCmd(t, repo, "add", "-A")
	gitCmd(t, repo, "commit", "-qm", "a")
	linked := filepath.Join(t.TempDir(), "linked")
	gitCmd(t, repo, "worktree", "add", "-q", "-b", "side", linked)
	exclude := filepath.Join(realPath(t, repo), ".git", "info", "exclude")

	// A repository's own config must not name a file for Firn to read.
	gitCmd(t, repo, "config", "core.excludesFile", filepath.Join(repo, "pkg", "a.txt"))

	check := func(name, dir, top string, files ...string) {
		t.Helper()
		got := NewService().IgnoreSources(context.Background(), dir)
		if got.Top != "" {
			got.Top = realPath(t, got.Top)
		}
		for i := range got.Files {
			got.Files[i] = filepath.Clean(got.Files[i])
		}
		if got.Top != top || !slices.Equal(got.Files, files) {
			t.Errorf("%s: got %+v, want top %q files %q", name, got, top, files)
		}
	}
	check("repository", repo, realPath(t, repo), defaultExcludes, exclude)
	check("subfolder", filepath.Join(repo, "pkg"), realPath(t, repo), defaultExcludes, exclude)
	check("linked worktree", linked, realPath(t, linked), defaultExcludes, exclude)
	check("plain folder", home, "", defaultExcludes)

	t.Setenv("XDG_CONFIG_HOME", filepath.Join(home, "xdg"))
	check("XDG folder", home, "", filepath.Join(home, "xdg", "git", "ignore"))

	writeFile(t, home, ".gitconfig", "[core]\n\texcludesFile = ~/mine\n")
	check("configured", home, "", filepath.Join(home, "mine"))

	// An empty value is how git turns the file off.
	writeFile(t, home, ".gitconfig", "[core]\n\texcludesFile =\n")
	check("turned off", home, "")
}

// ripgrep reads the default excludes file whether or not git is installed.
func TestIgnoreSourcesWithoutGit(t *testing.T) {
	home, defaultExcludes := userHome(t)
	t.Setenv("PATH", t.TempDir())
	if err := os.MkdirAll(filepath.Join(home, ".git"), 0o755); err != nil {
		t.Fatal(err)
	}
	got := NewService().IgnoreSources(context.Background(), home)
	if got.Top != "" || !slices.Equal(got.Files, []string{defaultExcludes}) {
		t.Errorf("got %+v, want only %q", got, defaultExcludes)
	}
}
