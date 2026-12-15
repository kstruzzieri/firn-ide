package search

import (
	"context"
	"errors"
	"fmt"
	"math/rand/v2"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"
)

// Rules from the folders above the opened one apply as ripgrep applied them,
// and results keep the opened folder's own paths although ripgrep now runs
// from the repository's top.
func TestManager_ParentRulesAndResultPaths(t *testing.T) {
	requireRipgrep(t)
	top := withWorkspace(t, map[string]string{
		".gitignore":           "/front/dist\nnode_modules/\n",
		"front/a.txt":          "needle\n",
		"front/src/b.txt":      "needle\n",
		"front/dist/c.txt":     "needle\n",
		"front/node_modules/d": "needle\n",
		"back/e.txt":           "needle\n",
		"excludes":             "/front/src/f.txt\n",
		"front/src/f.txt":      "needle\n",
		".git/HEAD":            "",
	})
	root := filepath.Join(top, "front")
	mgr := NewManager()
	mgr.SetGlobalExcludes(func(context.Context, string) string { return filepath.Join(top, "excludes") })

	resp := mgr.Search(context.Background(), SearchRequest{RequestID: "p", Root: root, Query: "needle"})
	got := map[string]string{}
	for _, file := range resp.Files {
		got[file.RelativePath] = file.Path
	}
	want := map[string]string{"a.txt": filepath.Join(root, "a.txt"), "src/b.txt": filepath.Join(root, "src", "b.txt")}
	if resp.Status != StatusSuccess || len(got) != len(want) || got["a.txt"] != want["a.txt"] || got["src/b.txt"] != want["src/b.txt"] {
		t.Fatalf("status %s (%s), files %v, want %v", resp.Status, resp.Message, got, want)
	}
}

// A link in the opened folder hides files only while it leads to a file inside
// that folder, as in the file tree.
func TestManager_LinkedIgnoreFile(t *testing.T) {
	requireRipgrep(t)
	above := withWorkspace(t, map[string]string{
		"outside": "a.txt\n", "repo/inside": "b.txt\n", "repo/a.txt": "needle\n", "repo/b.txt": "needle\n", "repo/c.txt": "needle\n",
	})
	root := filepath.Join(above, "repo")
	for target, want := range map[string][]string{"inside": {"a.txt", "c.txt"}, filepath.Join("..", "outside"): {"a.txt", "b.txt", "c.txt"}} {
		link := filepath.Join(root, ".gitignore")
		if err := os.Symlink(target, link); err != nil {
			t.Skipf("cannot create a symbolic link: %v", err)
		}
		if got := searchedFiles(t, NewManager(), root, SearchOptions{}); !slices.Equal(got, want) {
			t.Errorf(".gitignore linked to %s: files = %v, want %v", target, got, want)
		}
		if err := os.Remove(link); err != nil {
			t.Fatal(err)
		}
	}
}

// Reading the rules is part of the search: it stops with it, and within its
// time limit.
func TestManager_RulesShareTheSearchesLimits(t *testing.T) {
	requireRipgrep(t)
	root := withWorkspace(t, map[string]string{"a.txt": "needle\n"})
	blocked := func(ctx context.Context, _ string) string {
		<-ctx.Done()
		return ""
	}

	mgr := NewManager()
	mgr.cfg.Timeout = 50 * time.Millisecond
	mgr.SetGlobalExcludes(blocked)
	resp := mgr.Search(context.Background(), SearchRequest{RequestID: "slow", Root: root, Query: "needle"})
	if resp.Status != StatusFailed || !strings.Contains(resp.Message, "timed out") {
		t.Errorf("slow rules: status %s, message %q, want failed and timed out", resp.Status, resp.Message)
	}

	mgr = NewManager()
	mgr.SetGlobalExcludes(func(ctx context.Context, root string) string {
		mgr.Cancel("canceled")
		return blocked(ctx, root)
	})
	if resp := mgr.Search(context.Background(), SearchRequest{RequestID: "canceled", Root: root, Query: "needle"}); resp.Status != StatusCanceled {
		t.Errorf("canceled rules: status %s (%s), want canceled", resp.Status, resp.Message)
	}
}

// The rules pass through a temporary folder. It is gone after the search, and
// a search of the folder holding it does not find it.
func TestManager_RulesLeaveNothingBehind(t *testing.T) {
	requireRipgrep(t)
	root := withWorkspace(t, map[string]string{
		".gitignore": "needle-rule\n", "a.txt": "needle\n", ".firn-search-notes.md": "the user's own needle\n",
	})
	temp := filepath.Join(root, "tmp")
	if err := os.Mkdir(temp, 0o755); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"TMPDIR", "TMP", "TEMP"} {
		t.Setenv(name, temp)
	}
	if got, want := searchedFiles(t, NewManager(), root, SearchOptions{IncludeHidden: true}), []string{".firn-search-notes.md", ".gitignore", "a.txt"}; !slices.Equal(got, want) {
		t.Errorf("files = %v, want %v", got, want)
	}
	entries, err := os.ReadDir(temp)
	if err != nil || len(entries) != 0 {
		t.Errorf("left behind: %v, %v", entries, err)
	}
}

// ripgrep runs in the searched folder, so a temporary folder named relative to
// Firn's own must not reach it that way: it passes over a rule file it cannot
// find, and the search would show what the rules hide.
func TestManager_RelativeTemporaryFolder(t *testing.T) {
	requireRipgrep(t)
	if runtime.GOOS == "windows" {
		t.Skip("Windows always names its temporary folder in full")
	}
	root := withWorkspace(t, map[string]string{".gitignore": "b.txt\n", "a.txt": "needle\n", "b.txt": "needle\n"})
	t.Chdir(t.TempDir())
	t.Setenv("TMPDIR", ".")
	if got, want := searchedFiles(t, NewManager(), root, SearchOptions{}), []string{"a.txt"}; !slices.Equal(got, want) {
		t.Errorf("files = %v, want %v", got, want)
	}
}

// TestManager_MatchesRipgrepsOwnIgnoreHandling searches random folders with
// random ignore files, and compares the files found with those ripgrep finds
// when it reads the same ignore files itself.
func TestManager_MatchesRipgrepsOwnIgnoreHandling(t *testing.T) {
	bin := requireRipgrep(t)
	folders := []string{"a", "b", "gen", "é", "x y", "a[1]", "t{z}", "!n", "#h"}
	files := []string{"f", "g.tmp", "keep.tmp", ".env", "é", "!p", "#p", "a", "b"}
	if runtime.GOOS != "windows" {
		folders = append(folders, `q\w`)
		files = append(files, "p ")
	}
	patterns := []string{
		"a", "b", "gen", "gen/", "/gen", "/a/b", "a/b/", "*.tmp", "!keep.tmp", "!gen/", "!a", "?", "?/", "é", `\!p`, `\#p`, "!*",
		"**/b", "a/**", "a/**/b", "/**/g.tmp", "*", "!*/", "x y", `x\ y/`, `p\ `, "f  ", "//a", "/", "[ab]", "[!a]", "!.env", "#c", "",
		"a[1]", `a\[1\]`, "t{z}", "{a,b}", "f\t", "b/*", "/b/*/f", "!/b/a/f", `\a`, "!!n",
	}
	// Before version 15 ripgrep misses a parent folder's "a/**" when "a" itself
	// is searched (BurntSushi/ripgrep#829), so only whole trees compare there.
	version, err := exec.Command(bin, "--version").Output()
	if err != nil {
		t.Fatal(err)
	}
	var major int
	if _, err := fmt.Sscanf(string(version), "ripgrep %d.", &major); err != nil {
		t.Fatalf("version %q: %v", version, err)
	}
	kinds := []struct {
		name string
		odds float64
	}{{".gitignore", .5}, {".ignore", .15}, {".rgignore", .1}, {filepath.Join(".git", "info", "exclude"), .15}}
	for seed := range uint64(120) {
		r := rand.New(rand.NewPCG(seed, 741))
		pick := func(from []string) string { return from[r.IntN(len(from))] }
		above := t.TempDir()
		dirs := []string{above}
		written := make(map[string]bool)
		for range 2 + r.IntN(8) {
			dir := filepath.Join(pick(dirs), pick(folders))
			// The two name pools overlap. Skip only collisions we created.
			if written[dir] {
				continue
			}
			if err := os.MkdirAll(dir, 0o755); err != nil {
				t.Fatalf("seed %d: create folder %q: %v", seed, dir, err)
			}
			dirs = append(dirs, dir)
			for range 1 + r.IntN(5) {
				path := filepath.Join(dir, pick(files))
				if slices.Contains(dirs, path) {
					continue
				}
				if err := os.WriteFile(path, []byte("needle\n"), 0o600); err != nil {
					t.Fatalf("seed %d: write file %q: %v", seed, path, err)
				}
				written[path] = true
			}
		}
		var planted strings.Builder
		repositories := false
		for _, dir := range dirs {
			for _, kind := range kinds {
				if r.Float64() >= kind.odds {
					continue
				}
				if filepath.Base(kind.name) == "exclude" {
					if major < 15 {
						continue // There a nested repository stops the rules above it.
					}
					info := filepath.Join(dir, ".git", "info")
					if err := os.MkdirAll(info, 0o755); err != nil {
						t.Fatalf("seed %d: create folder %q: %v", seed, info, err)
					}
					repositories = true
				}
				var body strings.Builder
				for range 1 + r.IntN(5) {
					body.WriteString(pick(patterns) + "\n")
				}
				path := filepath.Join(dir, kind.name)
				if err := os.WriteFile(path, []byte(body.String()), 0o600); err != nil {
					t.Fatalf("seed %d: write rules %q: %v", seed, path, err)
				}
				fmt.Fprintf(&planted, "%s: %q\n", path, body.String())
			}
		}
		root := dirs[r.IntN(min(3, len(dirs)))]
		if major < 15 || repositories { // Firn, like git, drops .gitignore files from above a repository.
			root = above
		}
		hidden := r.IntN(2) == 0

		args := []string{"--no-config", "--no-require-git", "--no-ignore-global", "--files-with-matches", "--null", "--glob", "!.git"}
		if hidden {
			args = append(args, "--hidden")
		} else {
			args = append(args, "--glob", "!.*/")
		}
		out, err := exec.Command(bin, append(args, "needle", root)...).Output()
		if exit := (*exec.ExitError)(nil); err != nil && (!errors.As(err, &exit) || exit.ExitCode() != 1) { // 1 is no match.
			t.Fatalf("seed %d: ripgrep: %v", seed, err)
		}
		want := []string{}
		for path := range strings.SplitSeq(strings.TrimSuffix(string(out), "\x00"), "\x00") {
			if path != "" {
				want = append(want, path)
			}
		}
		got := []string{}
		resp := NewManager().Search(context.Background(), SearchRequest{RequestID: "r", Root: root, Query: "needle", Options: SearchOptions{IncludeHidden: hidden}})
		if resp.Status != StatusSuccess && resp.Status != StatusNoMatches {
			t.Fatalf("seed %d: search %s: %s", seed, resp.Status, resp.Message)
		}
		for _, file := range resp.Files {
			got = append(got, file.Path)
		}
		slices.Sort(got)
		slices.Sort(want)
		if !slices.Equal(got, want) {
			t.Errorf("seed %d, root %s, hidden %t:\n got %q\nwant %q\n%s", seed, root, hidden, got, want, planted.String())
		}
	}
}
