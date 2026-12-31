package filesystem

import (
	"bytes"
	"log"
	"path/filepath"
	"strings"
	"testing"
)

// listedNames lists dir in the tree rooted at root, and returns what was logged.
func listedNames(t *testing.T, fsys FileSystem, root, dir string) (names, logged string) {
	t.Helper()
	var buf bytes.Buffer
	defer log.SetOutput(log.Writer())
	log.SetOutput(&buf)
	entries, err := NewDirectoryReader(fsys).ReadDirectoryShallow(t.Context(), dir, root)
	if err != nil {
		t.Fatal(err)
	}
	list := make([]string, 0, len(entries))
	for _, entry := range entries {
		list = append(list, entry.Name)
	}
	return strings.Join(list, " "), buf.String()
}

func TestGitignoreLinkedInsideRootStillApplies(t *testing.T) {
	root := t.TempDir()
	writeWithin(t, filepath.Join(root, "config", "ignore"), "*.log\n")
	writeWithin(t, filepath.Join(root, "web", "keep.txt"), "")
	writeWithin(t, filepath.Join(root, "web", "debug.log"), "")
	linkWithin(t, filepath.Join("..", "config", "ignore"), filepath.Join(root, "web", ".gitignore"))

	if names, logged := listedNames(t, NewOS(), root, filepath.Join(root, "web")); names != ".gitignore keep.txt" || logged != "" {
		t.Errorf("listed %q and logged %q; want \".gitignore keep.txt\" and nothing", names, logged)
	}
}

// A refused file hides nothing, so the tree shows more rather than less, and the
// log says why.
func TestRefusedGitignoreHidesNothing(t *testing.T) {
	for _, tc := range []struct {
		name  string
		setup func(t *testing.T, base, ignore string)
	}{
		{"linked outside root", func(t *testing.T, base, ignore string) {
			writeWithin(t, filepath.Join(base, "outside"), "*.log\n")
			linkWithin(t, filepath.Join(base, "outside"), ignore)
		}},
		{"over the limit", func(t *testing.T, _, ignore string) {
			writeWithin(t, ignore, "*.log\n"+strings.Repeat("#", int(RepoFileLimit)))
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			base := t.TempDir()
			root := filepath.Join(base, "repo")
			writeWithin(t, filepath.Join(root, "debug.log"), "")
			tc.setup(t, base, filepath.Join(root, ".gitignore"))

			fsys := &readRecorder{OS: NewOS()}
			names, logged := listedNames(t, fsys, root, root)
			if names != ".gitignore debug.log" {
				t.Errorf("listed %q, want \".gitignore debug.log\"", names)
			}
			if !strings.Contains(logged, filepath.Join(root, ".gitignore")) {
				t.Errorf("logged %q, want a line naming the file", logged)
			}
			if tc.name == "linked outside root" && len(fsys.reads) != 0 {
				t.Errorf("opened %q, want nothing opened", fsys.reads)
			}
		})
	}
}

func TestMissingGitignoreIsNotLogged(t *testing.T) {
	root := t.TempDir()
	writeWithin(t, filepath.Join(root, "web", "debug.log"), "")
	if names, logged := listedNames(t, NewOS(), root, filepath.Join(root, "web")); names != "debug.log" || logged != "" {
		t.Errorf("listed %q and logged %q; want debug.log and nothing", names, logged)
	}
}
