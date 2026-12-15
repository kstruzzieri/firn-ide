package filesystem

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
)

// writeTree writes files under root, keyed by "/"-separated relative path.
func writeTree(t *testing.T, root string, files map[string]string) {
	t.Helper()
	for rel, body := range files {
		writeWithin(t, filepath.Join(root, filepath.FromSlash(rel)), body)
	}
}

func readSearchRules(t *testing.T, root, globalExcludes string) SearchRules {
	t.Helper()
	rules, err := ReadSearchRules(context.Background(), NewOS(), root, false, globalExcludes)
	if err != nil {
		t.Fatal(err)
	}
	return rules
}

// lines is every rule ripgrep gets, in the order it gets them.
func (r SearchRules) lines() []string {
	return strings.Split(strings.TrimSuffix(strings.Join(r.Groups, ""), "\n"), "\n")
}

func wantLines(t *testing.T, rules SearchRules, want ...string) {
	t.Helper()
	if got := rules.lines(); !slices.Equal(got, want) {
		t.Errorf("rules:\n got %q\nwant %q", got, want)
	}
}

func physical(t *testing.T, path string) string {
	t.Helper()
	resolved, err := filepath.EvalSymlinks(path)
	if err != nil {
		t.Fatal(err)
	}
	return resolved
}

// --ignore-file rules apply from the folder ripgrep runs in, so a nested
// file's rules carry their folder.
func TestSearchRulesCarryTheirFolder(t *testing.T) {
	root := t.TempDir()
	writeTree(t, root, map[string]string{
		".gitignore":       "# note\n\n*.log\n/top\ndocs/api\nout/\n",
		"pkg/a/.gitignore": "!keep.log\r\n/only\nsub/*.tmp\n!\n/\n\\#hash\n\\!bang\npad  \nkept\\ \n",
	})

	rules := readSearchRules(t, root, "")
	wantLines(t, rules,
		"/**/*.log", "/top", "/docs/api", "/**/out/",
		"!/pkg/a/**/keep.log", "/pkg/a/only", "/pkg/a/sub/*.tmp",
		`/pkg/a/**/\#hash`, `/pkg/a/**/\!bang`, "/pkg/a/**/pad", `/pkg/a/**/kept\ `,
	)
	if rules.Base != physical(t, root) || rules.Path != "./" {
		t.Errorf("base %q path %q, want %q and ./", rules.Base, rules.Path, physical(t, root))
	}
}

// ripgrep prefers .rgignore to .ignore to .gitignore whatever the folder, and
// a deeper folder's file within one kind. Later rules win.
func TestSearchRulesFollowRipgrepPrecedence(t *testing.T) {
	root := t.TempDir()
	writeTree(t, root, map[string]string{
		".rgignore": "r1\n", ".ignore": "i1\n", ".gitignore": "g1\n",
		"a/.rgignore": "r2\n", "a/.ignore": "i2\n", "a/.gitignore": "g2\n",
		"user": "u1\n", ".git/info/exclude": "e1\n", "a/.git/info/exclude": "e2\n",
	})
	rules := readSearchRules(t, root, filepath.Join(root, "user"))
	wantLines(t, rules, "/**/u1", "/**/e1", "/a/**/e2", "/**/g1", "/a/**/g2", "/**/i1", "/a/**/i2", "/**/r1", "/a/**/r2")
}

// The walk leaves out a folder only when a plain name ignores it for certain:
// rules inside a folder ripgrep does enter must not be lost.
func TestSearchRulesSkipOnlyFoldersIgnoredForCertain(t *testing.T) {
	cases := map[string]struct {
		files   map[string]string
		entered bool
	}{
		"by name":               {map[string]string{".gitignore": "gen\n"}, false},
		"by folder name":        {map[string]string{".gitignore": "gen/\n"}, false},
		"by path":               {map[string]string{".gitignore": "/a/gen\n"}, false},
		"by nested path":        {map[string]string{"a/.gitignore": "/gen\n"}, false},
		"path of another":       {map[string]string{".gitignore": "/gen\n"}, true},
		"by wildcard":           {map[string]string{".gitignore": "ge?\n"}, true},
		"brought back later":    {map[string]string{".gitignore": "gen\n!gen\n"}, true},
		"perhaps brought back":  {map[string]string{".gitignore": "gen\n!g*\n"}, true},
		"brought back by kind":  {map[string]string{".gitignore": "gen\n", ".ignore": "!gen\n"}, true},
		"brought back and gone": {map[string]string{".gitignore": "!gen\n", ".ignore": "gen\n"}, false},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			root := t.TempDir()
			writeTree(t, root, tc.files)
			writeTree(t, root, map[string]string{"a/gen/.gitignore": "inside\n"})
			entered := slices.Contains(readSearchRules(t, root, "").lines(), "/a/gen/**/inside")
			if entered != tc.entered {
				t.Errorf("entered a/gen = %t, want %t", entered, tc.entered)
			}
		})
	}
}

func TestSearchRulesSkipHiddenAndVersionControlFolders(t *testing.T) {
	root := t.TempDir()
	writeTree(t, root, map[string]string{
		".git/.gitignore": "g\n", "a/.svn/.gitignore": "s\n", ".github/.gitignore": "h\n", "a/.gitignore": "a\n",
	})
	wantLines(t, readSearchRules(t, root, ""), "/a/**/a")

	shown, err := ReadSearchRules(context.Background(), NewOS(), root, true, "")
	if err != nil {
		t.Fatal(err)
	}
	wantLines(t, shown, "/.github/**/h", "/a/**/a")
}

// A folder name is data from the repository. It must stay one literal part of
// one rule: a line break in it would otherwise start a rule of its own.
func TestSearchRulesEscapeFolderNames(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows does not allow these names")
	}
	root := t.TempDir()
	writeTree(t, root, map[string]string{
		"a[1]{b}*?\\c/.gitignore":  "x\n",
		"b\n!.env\nsrc/.gitignore": "x\n",
		"c é/.gitignore":           "x\n",
	})
	wantLines(t, readSearchRules(t, root, ""),
		`/a\[1\]\{b\}\*\?\\c/**/x`, "/b?!.env?src/**/x", "/c é/**/x")
}

// One line that is not UTF-8 stops ripgrep 13 to 15 reading the rest of a file,
// which here holds other folders' rules too.
func TestSearchRulesAreUTF8(t *testing.T) {
	root := t.TempDir()
	writeTree(t, root, map[string]string{".gitignore": "\xef\xbb\xbffirst\nbad\xff\xfename\nlast\n"})
	wantLines(t, readSearchRules(t, root, ""), "/**/first", "/**/bad??name", "/**/last")
}

// As in the tree, a link counts while its target is inside the opened folder.
func TestSearchRulesLinks(t *testing.T) {
	base := t.TempDir()
	root := filepath.Join(base, "repo")
	writeTree(t, base, map[string]string{"outside": "secret\n", "repo/shared": "in\n", "repo/b/.gitignore": "b\n"})
	linkWithin(t, filepath.Join("..", "outside"), filepath.Join(root, ".gitignore"))
	linkWithin(t, filepath.Join("..", "shared"), filepath.Join(root, "a", ".gitignore"))
	linkWithin(t, filepath.Join("..", "b"), filepath.Join(root, "c", "linked"))

	recorder := &readRecorder{OS: NewOS()}
	rules, err := ReadSearchRules(context.Background(), recorder, root, false, "")
	if err != nil {
		t.Fatal(err)
	}
	wantLines(t, rules, "/a/**/in", "/b/**/b")
	if slices.ContainsFunc(recorder.reads, func(path string) bool { return filepath.Base(path) == "outside" }) {
		t.Errorf("opened the outside file: %q", recorder.reads)
	}
}

// Opening a subfolder keeps the repository's rules. ripgrep then runs from the
// highest folder that has any, so a rule such as /front/dist keeps its meaning.
func TestSearchRulesFromParentFolders(t *testing.T) {
	above := t.TempDir()
	top := filepath.Join(above, "repo")
	root := filepath.Join(top, "pkgs", "front")
	writeTree(t, above, map[string]string{
		".gitignore":                                "above\n",
		"repo/.gitignore":                           "/pkgs/front/dist\nnode_modules/\n",
		"repo/pkgs/.ignore":                         "mid\n",
		"repo/pkgs/front/.gitignore":                "own\n",
		"repo/pkgs/front/node_modules/x/.gitignore": "ignored\n",
		"repo/pkgs/back/.gitignore":                 "sibling\n",
		"repo/.git/info/exclude":                    "/pkgs/front/private\n",
	})

	rules := readSearchRules(t, root, "")
	wantLines(t, rules, "/pkgs/front/private", "/pkgs/front/dist", "/**/node_modules/", "/pkgs/front/**/own", "/pkgs/**/mid")
	if rules.Base != physical(t, top) || rules.Path != "./pkgs/front" {
		t.Errorf("base %q path %q, want %q and ./pkgs/front", rules.Base, rules.Path, physical(t, top))
	}

	// Git applies no rule from above the repository; .ignore is ripgrep's own.
	writeTree(t, above, map[string]string{".ignore": "everywhere\n"})
	rules = readSearchRules(t, root, "")
	if rules.Base != physical(t, above) || rules.Path != "./repo/pkgs/front" {
		t.Errorf("base %q path %q, want %q and ./repo/pkgs/front", rules.Base, rules.Path, physical(t, above))
	}
	wantLines(t, rules, "/repo/pkgs/front/private", "/repo/pkgs/front/dist", "/repo/**/node_modules/",
		"/repo/pkgs/front/**/own", "/**/everywhere", "/repo/pkgs/**/mid")
}

// Outside a repository ripgrep reads every parent's .gitignore, and so does Firn.
func TestSearchRulesOutsideARepository(t *testing.T) {
	above := t.TempDir()
	root := filepath.Join(above, "plain")
	writeTree(t, above, map[string]string{".gitignore": "above\n", "plain/a.txt": "", "user": "/mine\n"})
	wantLines(t, readSearchRules(t, root, filepath.Join(above, "user")), "/plain/mine", "/**/above")
}

// A parent file between the opened folder and the top of the repository comes
// from the repository, so its link must stay inside. Files above belong to the
// user, and dotfiles are often links.
func TestSearchRulesParentLinks(t *testing.T) {
	above := t.TempDir()
	top := filepath.Join(above, "repo")
	root := filepath.Join(top, "front")
	writeTree(t, above, map[string]string{
		"dotfiles/ignore": "mine\n", "dotfiles/excludes": "global\n", "repo/shared": "in\n", "repo/front/a.txt": "", "repo/.git/HEAD": "",
	})
	linkWithin(t, filepath.Join("dotfiles", "ignore"), filepath.Join(above, ".ignore"))
	linkWithin(t, filepath.Join("..", "dotfiles", "ignore"), filepath.Join(top, ".ignore"))
	linkWithin(t, "shared", filepath.Join(top, ".gitignore"))
	linkWithin(t, filepath.Join("dotfiles", "excludes"), filepath.Join(above, "excludes"))

	wantLines(t, readSearchRules(t, root, filepath.Join(above, "excludes")),
		"/repo/**/global", "/repo/**/in", "/**/mine")
}

// The opened folder may be a link: its rules and its parents' are those of the
// folder it leads to.
func TestSearchRulesOpenedThroughALink(t *testing.T) {
	above := t.TempDir()
	top := filepath.Join(above, "repo")
	writeTree(t, above, map[string]string{"repo/.gitignore": "/front/dist\n", "repo/front/a.txt": "", "repo/.git/HEAD": ""})
	link := filepath.Join(above, "elsewhere", "opened")
	linkWithin(t, filepath.Join(top, "front"), link)

	rules := readSearchRules(t, link, "")
	wantLines(t, rules, "/front/dist")
	if rules.Base != physical(t, top) || rules.Path != "./front" {
		t.Errorf("base %q path %q, want %q and ./front", rules.Base, rules.Path, physical(t, top))
	}
}

// A file that would pass a limit is left out whole. Half of one could keep a
// rule and lose the exception after it.
func TestSearchRulesLimits(t *testing.T) {
	long := strings.Repeat("d", 100)
	for name, tc := range map[string]struct {
		folder, body string
		kept         int // Rules kept besides the first and the last file's.
	}{
		"comments within the bytes":   {"d", strings.Repeat("#", searchRuleBytes/2) + "\na\n", 1},
		"one file past the bytes":     {"d", strings.Repeat("#", searchRuleBytes+1), 0},
		"folder name past the bytes":  {long, strings.Repeat("a\n", searchRuleBytes/len(long)), 0},
		"as many rules as fit":        {"d", strings.Repeat("a\n", searchRuleCount-2), searchRuleCount - 2},
		"one rule more than that":     {"d", strings.Repeat("a\n", searchRuleCount), 0},
		"a file that fits after that": {"d", "a\n", 1},
	} {
		t.Run(name, func(t *testing.T) {
			root := t.TempDir()
			writeTree(t, root, map[string]string{".gitignore": "first\n", tc.folder + "/.gitignore": tc.body, "z/.gitignore": "last\n"})
			got := readSearchRules(t, root, "").lines()
			if len(got) != tc.kept+2 || got[0] != "/**/first" || got[len(got)-1] != "/z/**/last" {
				t.Errorf("%d rules, first %q, last %q; want %d between /**/first and /z/**/last", len(got), got[0], got[len(got)-1], tc.kept)
			}
		})
	}
}

// ripgrep drops a whole file when its rules together compile too large.
func TestSearchRulesAreGrouped(t *testing.T) {
	root := t.TempDir()
	var body strings.Builder
	for i := range 2500 {
		fmt.Fprintf(&body, "n%d\n", i)
	}
	writeTree(t, root, map[string]string{".gitignore": body.String()})
	rules := readSearchRules(t, root, "")
	if len(rules.Groups) != 3 || len(rules.lines()) != 2500 {
		t.Fatalf("%d rules in %d groups, want 2500 in 3", len(rules.lines()), len(rules.Groups))
	}
	if got := strings.Count(rules.Groups[0], "\n"); got != searchRuleGroup {
		t.Errorf("first group holds %d rules, want %d", got, searchRuleGroup)
	}
}

func TestSearchRulesNone(t *testing.T) {
	root := t.TempDir()
	rules := readSearchRules(t, root, "")
	if len(rules.Groups) != 0 || rules.Base != physical(t, root) || rules.Path != "./" {
		t.Errorf("got %+v, want no groups and the folder itself", rules)
	}
}

func TestSearchRulesStopWhenCancelled(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := ReadSearchRules(ctx, NewOS(), t.TempDir(), false, ""); !errors.Is(err, context.Canceled) {
		t.Fatalf("err = %v, want context.Canceled", err)
	}
}

// A folder may hold millions of files, so listing one stops too, and the last
// folder's listing counts.
func TestSearchRulesStopWhileListing(t *testing.T) {
	root := t.TempDir()
	writeTree(t, root, map[string]string{"a/.gitignore": "a\n", "b/.gitignore": "b\n", "b/.git": "gitdir: elsewhere\n"})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	recorder := &readRecorder{OS: NewOS()}
	fsys := &listing{readRecorder: recorder, before: func(path string) error {
		if filepath.Base(path) == "b" {
			cancel()
		}
		return nil
	}}
	if _, err := ReadSearchRules(ctx, fsys, root, false, ""); !errors.Is(err, context.Canceled) {
		t.Fatalf("err = %v, want context.Canceled", err)
	}
	if want := []string{filepath.Join(physical(t, root), "a", ".gitignore")}; !slices.Equal(recorder.reads, want) {
		t.Errorf("read %q, want only %q", recorder.reads, want)
	}
}

func TestReadDirBatches(t *testing.T) {
	root := t.TempDir()
	want := map[string]bool{"folder": true}
	if err := os.Mkdir(filepath.Join(root, "folder"), 0o755); err != nil {
		t.Fatal(err)
	}
	for i := range dirBatch + 10 {
		name := fmt.Sprintf("f%d", i)
		writeWithin(t, filepath.Join(root, name), "")
		want[name] = false
	}
	batches := 0
	if err := NewOS().ReadDirBatches(root, func(entries []fs.DirEntry) error {
		batches++
		for _, entry := range entries {
			if isDir, ok := want[entry.Name()]; !ok || isDir != entry.IsDir() {
				t.Errorf("unexpected entry %s, folder %t", entry.Name(), entry.IsDir())
			}
			delete(want, entry.Name())
		}
		return nil
	}); err != nil || len(want) != 0 || batches < 2 {
		t.Errorf("err %v, %d entries missing, %d batches", err, len(want), batches)
	}
	stop := errors.New("stop")
	batches = 0
	if err := NewOS().ReadDirBatches(root, func([]fs.DirEntry) error { batches++; return stop }); !errors.Is(err, stop) || batches != 1 {
		t.Errorf("err %v after %d batches, want stop after 1", err, batches)
	}
}

// ripgrep matches names exactly, and a case-insensitive disk opens a folder by
// any spelling. A parent's rule names the folder as it is on disk.
func TestSearchRulesUseTheNamesOnDisk(t *testing.T) {
	top := t.TempDir()
	writeTree(t, top, map[string]string{
		".gitignore":                 "gen/\n!/pkgs/front/gen/\n/pkgs/front/dist\n",
		"pkgs/front/gen/.gitignore":  "inside\n",
		"pkgs/front/dist/.gitignore": "ignored\n",
	})
	root := filepath.Join(top, "PKGS", "Front")
	if _, err := os.Stat(root); err != nil {
		t.Skip("this disk tells upper case from lower case")
	}
	rules := readSearchRules(t, root, "")
	wantLines(t, rules, "/**/gen/", "!/pkgs/front/gen/", "/pkgs/front/dist", "/pkgs/front/gen/**/inside")
	if rules.Path != "./pkgs/front" {
		t.Errorf("path %q, want ./pkgs/front", rules.Path)
	}
}

// Before version 16 ripgrep trims a tab after a name, and an invalid byte is
// handed over as a wildcard. Either exception can bring the folder back.
func TestSearchRulesEnterAFolderAnOddExceptionMayBringBack(t *testing.T) {
	for exception, rule := range map[string]string{"!gen\t": "!/**/gen\t", "!g\xedn": "!/**/g?n"} {
		root := t.TempDir()
		writeTree(t, root, map[string]string{".gitignore": "gen/\n" + exception + "\n", "gen/.gitignore": "inside\n"})
		wantLines(t, readSearchRules(t, root, ""), "/**/gen/", rule, "/gen/**/inside")
	}
}

// Every repository has excludes of its own, wherever it is: a folder of
// checkouts may be opened. A linked worktree or submodule has a .git file that
// leads to them.
func TestSearchRulesOfEachRepository(t *testing.T) {
	root := t.TempDir()
	main := filepath.Join(root, "main")
	writeTree(t, root, map[string]string{
		"main/.git/info/exclude":             "notes\n",
		"main/.git/worktrees/side/commondir": "../..\n",
		"main/.git/modules/sub/info/exclude": "sub-notes\n",
		"main/sub/.git":                      "gitdir: ../.git/modules/sub\n",
		"side/.git":                          "gitdir: " + filepath.ToSlash(filepath.Join(main, ".git", "worktrees", "side")) + "\n",
		"odd/.git":                           "nothing git wrote\n",
		"odd/info/exclude":                   "not excludes\n",
		"elsewhere/global":                   "global\n",
		"side/.gitignore":                    "side-own\n",
	})
	wantLines(t, readSearchRules(t, root, filepath.Join(root, "elsewhere", "global")),
		"/**/global", "/main/**/notes", "/main/sub/**/sub-notes", "/side/**/notes", "/side/**/side-own")
	wantLines(t, readSearchRules(t, filepath.Join(root, "side"), ""), "/**/notes", "/**/side-own")
}

// Git takes a relative core.excludesFile from the top of the repository.
func TestSearchRulesRelativeGlobalExcludes(t *testing.T) {
	top := t.TempDir()
	writeTree(t, top, map[string]string{".git/HEAD": "", "mine": "/front/a\n", "front/a": ""})
	wantLines(t, readSearchRules(t, filepath.Join(top, "front"), "mine"), "/front/a")

	above := t.TempDir()
	writeTree(t, above, map[string]string{"mine": "outside\n", "app/.git/HEAD": "", "app/mine": "scratch\n", "plain/mine": "outside\n"})
	wantLines(t, readSearchRules(t, above, "mine"), "/app/**/scratch")
}

// Comments count as well, or files of them could hold any amount of memory.
func TestSearchRulesCountComments(t *testing.T) {
	root := t.TempDir()
	note := "#" + strings.Repeat("-", searchRuleBytes*2/3) + "\n"
	writeTree(t, root, map[string]string{".gitignore": note + "first\n", "a/.gitignore": note + "second\n", "b/.gitignore": "third\n"})
	wantLines(t, readSearchRules(t, root, ""), "/**/first", "/b/**/third")
}

// Typing on cancels a search, whichever file it is reading.
func TestSearchRulesStopBetweenFiles(t *testing.T) {
	root := t.TempDir()
	writeTree(t, root, map[string]string{".gitignore": "g\n", ".ignore": "i\n", ".rgignore": "r\n"})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	fsys := &cancelOnRead{readRecorder: &readRecorder{OS: NewOS()}, cancel: cancel}
	if _, err := ReadSearchRules(ctx, fsys, root, false, ""); !errors.Is(err, context.Canceled) {
		t.Fatalf("err = %v, want context.Canceled", err)
	}
	if len(fsys.reads) != 1 {
		t.Errorf("read %q, want only the first file", fsys.reads)
	}
}

type cancelOnRead struct {
	*readRecorder
	cancel context.CancelFunc
}

func (c *cancelOnRead) ReadFileLimited(path string, limit int64) ([]byte, fs.FileInfo, error) {
	c.cancel()
	return c.readRecorder.ReadFileLimited(path, limit)
}

// An unreadable folder has no rules; ripgrep reports it when it gets there.
func TestSearchRulesPassOverAnUnreadableFolder(t *testing.T) {
	root := t.TempDir()
	writeTree(t, root, map[string]string{"a/.gitignore": "a\n", "b/.gitignore": "b\n"})
	fsys := &listing{readRecorder: &readRecorder{OS: NewOS()}, before: func(path string) error {
		if filepath.Base(path) == "a" {
			return os.ErrPermission
		}
		return nil
	}}
	rules, err := ReadSearchRules(context.Background(), fsys, root, false, "")
	if err != nil {
		t.Fatal(err)
	}
	wantLines(t, rules, "/b/**/b")
}

// listing is the real filesystem with a hook before each folder is listed.
type listing struct {
	*readRecorder
	before func(path string) error
}

func (l *listing) ReadDirBatches(path string, visit func([]fs.DirEntry) error) error {
	if err := l.before(path); err != nil {
		return err
	}
	return l.OS.ReadDirBatches(path, visit)
}
