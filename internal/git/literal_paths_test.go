package git

import (
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestService_LiteralPaths(t *testing.T) {
	requireGit(t)
	for _, tc := range []struct {
		path      string
		neighbors []string
	}{
		{"[a].md", []string{"a.md", "nested/partial.txt"}},
		{"*.txt", []string{"a.txt", "b.txt", "nested/partial.txt"}},
	} {
		t.Run(tc.path, func(t *testing.T) {
			t.Parallel()
			if runtime.GOOS == "windows" && tc.path == "*.txt" {
				t.Skip("Windows filenames cannot contain *")
			}
			svc := NewService()
			paths := append([]string{tc.path}, tc.neighbors...)

			t.Run("TrackAndUntrack", func(t *testing.T) {
				dir := initRepo(t)
				writeLiteralFiles(t, dir, paths, "new")
				gitCmd(t, dir, "add", "--", "nested/partial.txt")
				writeFile(t, dir, "nested/partial.txt", "working\n")
				before := readNeighbors(t, dir, tc.neighbors)

				if err := svc.IntentToAdd(ctx(), filepath.Join(dir, "nested"), []string{tc.path}); err != nil {
					t.Fatalf("IntentToAdd(%q) error = %v", tc.path, err)
				}
				checkLiteralStatus(t, dir, tc.path, " A")
				checkNeighbors(t, dir, before)

				// Untrack uses Unstage. Give it a matching index entry to protect.
				gitCmd(t, dir, "add", "--", tc.neighbors[0])
				writeFile(t, dir, tc.neighbors[0], "working\n")
				before = readNeighbors(t, dir, tc.neighbors)
				if err := svc.Unstage(ctx(), filepath.Join(dir, "nested"), []string{tc.path}); err != nil {
					t.Fatalf("Untrack(%q) error = %v", tc.path, err)
				}
				checkLiteralStatus(t, dir, tc.path, "??")
				checkNeighbors(t, dir, before)
			})

			t.Run("Unstage", func(t *testing.T) {
				selected := []string{tc.path, "-second"}
				dir := stagedLiteralRepo(t, append(selected, tc.neighbors...))
				writeLiteralFiles(t, dir, tc.neighbors, "working")
				before := readNeighbors(t, dir, tc.neighbors)

				if err := svc.Unstage(ctx(), filepath.Join(dir, "nested"), selected); err != nil {
					t.Fatalf("Unstage(%q) error = %v", selected, err)
				}
				for _, path := range selected {
					checkLiteralStatus(t, dir, path, " M")
				}
				checkNeighbors(t, dir, before)
			})

			t.Run("UnstageBeforeFirstCommit", func(t *testing.T) {
				dir := t.TempDir()
				gitCmd(t, dir, "init", "-b", "main")
				writeLiteralFiles(t, dir, paths, "staged")
				gitCmd(t, dir, "add", "-A")
				writeFile(t, dir, tc.neighbors[0], "working\n")
				before := readNeighbors(t, dir, tc.neighbors)

				if err := svc.Unstage(ctx(), filepath.Join(dir, "nested"), []string{tc.path}); err != nil {
					t.Errorf("Unstage(%q) before first commit error = %v", tc.path, err)
				}
				checkLiteralStatus(t, dir, tc.path, "??")
				checkNeighbors(t, dir, before)
			})

			t.Run("FileHunks", func(t *testing.T) {
				dir := stagedLiteralRepo(t, paths)
				writeLiteralFiles(t, dir, paths, "working")
				before := readNeighbors(t, dir, tc.neighbors)

				for _, staged := range []bool{true, false} {
					got, err := svc.FileHunks(ctx(), filepath.Join(dir, "nested"), tc.path, staged)
					if err != nil {
						t.Fatalf("FileHunks(%q, %t) error = %v", tc.path, staged, err)
					}
					want := "-staged " + tc.path + "\n+working " + tc.path + "\n"
					if staged {
						want = "-base " + tc.path + "\n+staged " + tc.path + "\n"
					}
					header := "diff --git a/" + tc.path + " b/" + tc.path + "\n"
					if len(got.Hunks) != 1 || !strings.HasPrefix(got.Hunks[0].Patch, header) ||
						!strings.HasSuffix(got.Hunks[0].Patch, want) {
						t.Errorf("FileHunks(%q, %t) = %+v, want one hunk ending in %q", tc.path, staged, got.Hunks, want)
					}
					checkNeighbors(t, dir, before)
				}
			})
		})
	}
}

func writeLiteralFiles(t *testing.T, dir string, paths []string, version string) {
	t.Helper()
	for _, path := range paths {
		writeFile(t, dir, path, version+" "+path+"\n")
	}
}

func stagedLiteralRepo(t *testing.T, paths []string) string {
	t.Helper()
	dir := initRepo(t)
	writeLiteralFiles(t, dir, paths, "base")
	gitCmd(t, dir, "add", "-A")
	gitCmd(t, dir, "commit", "-m", "base")
	writeLiteralFiles(t, dir, paths, "staged")
	gitCmd(t, dir, "add", "-A")
	return dir
}

func checkLiteralStatus(t *testing.T, dir, path, xy string) {
	t.Helper()
	got := gitCmd(t, dir, "--literal-pathspecs", "status", "--porcelain", "--", path)
	if want := xy + " " + path + "\n"; got != want {
		t.Errorf("status of %q = %q, want %q", path, got, want)
	}
}

type neighborState struct {
	index, status, working string
}

func readNeighbor(t *testing.T, dir, path string) neighborState {
	t.Helper()
	return neighborState{
		index:   gitCmd(t, dir, "ls-files", "--stage", "--", path),
		status:  gitCmd(t, dir, "status", "--porcelain", "--", path),
		working: string(mustRead(t, filepath.Join(dir, path))),
	}
}

func readNeighbors(t *testing.T, dir string, paths []string) map[string]neighborState {
	t.Helper()
	before := make(map[string]neighborState)
	for _, path := range paths {
		before[path] = readNeighbor(t, dir, path)
	}
	return before
}

func checkNeighbors(t *testing.T, dir string, before map[string]neighborState) {
	t.Helper()
	for path, want := range before {
		if got := readNeighbor(t, dir, path); got != want {
			t.Errorf("neighbor %q (index, status, working) = %q, want %q", path, got, want)
		}
	}
}
