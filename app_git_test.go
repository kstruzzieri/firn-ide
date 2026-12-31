package main

import (
	"bytes"
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"firn/internal/filesystem"
	"firn/internal/git"
	"firn/internal/git/gittest"
	"firn/internal/search"
)

// isolatedGitEnv strips the repository-local GIT_* variables (so an inherited
// GIT_DIR or GIT_CONFIG cannot redirect these test git commands into the real
// repo) and pins config to /dev/null.
func isolatedGitEnv() []string {
	return append(git.ScrubGitEnv(os.Environ()),
		"GIT_CONFIG_GLOBAL=/dev/null", "GIT_CONFIG_SYSTEM=/dev/null",
		"GIT_AUTHOR_NAME=Test", "GIT_AUTHOR_EMAIL=test@example.com",
		"GIT_COMMITTER_NAME=Test", "GIT_COMMITTER_EMAIL=test@example.com",
	)
}

func initGitRepoForApp(t *testing.T) string {
	t.Helper()
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not installed")
	}
	dir := t.TempDir()
	for _, args := range [][]string{
		{"init", "-b", "main"},
		{"config", "user.name", "Test"},
		{"config", "user.email", "test@example.com"},
	} {
		cmd := exec.Command("git", args...)
		cmd.Dir = dir
		cmd.Env = isolatedGitEnv()
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, out)
		}
	}
	if err := os.WriteFile(filepath.Join(dir, "f.txt"), []byte("x\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	return dir
}

// TestGitTestHelpers_KeepConfigWritesInTempRepo guards the helpers against the
// leak that left user.name=Test in the real repo's .git/config: a test git
// command that inherits a redirecting variable (a hook's GIT_DIR, a GIT_CONFIG
// file) writes wherever it points instead of into the temp repo.
func TestGitTestHelpers_KeepConfigWritesInTempRepo(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not installed")
	}
	sentinel := t.TempDir()
	cmd := exec.Command("git", "init", "-b", "main")
	cmd.Dir = sentinel
	cmd.Env = isolatedGitEnv()
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("git init: %v\n%s", err, out)
	}
	read := func(path string) []byte {
		t.Helper()
		contents, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		return contents
	}
	gitDir := filepath.Join(sentinel, ".git")
	configPath := filepath.Join(gitDir, "config")
	before := read(configPath)
	// Checked in cleanup so a helper that fails fast on a redirected repo
	// still reports whether it wrote the sentinel first.
	t.Cleanup(func() {
		if after := read(configPath); !bytes.Equal(after, before) {
			t.Errorf("sentinel .git/config changed:\n%s", after)
		}
	})

	t.Setenv("GIT_DIR", gitDir)
	t.Setenv("GIT_WORK_TREE", sentinel)
	t.Setenv("GIT_COMMON_DIR", gitDir)
	t.Setenv("GIT_CONFIG", configPath)
	dir := initGitRepoForApp(t)
	makeAppConflict(t)

	if own := read(filepath.Join(dir, ".git", "config")); !bytes.Contains(own, []byte("email = test@example.com")) {
		t.Errorf("temp repo config lacks the test identity:\n%s", own)
	}
}

func TestGitCommitMessageAvailable_UsesEmbeddedRuntime(t *testing.T) {
	if !NewApp().GitCommitMessageAvailable() {
		t.Fatal("GitCommitMessageAvailable() = false, want true without a binary")
	}
}

func TestGitGenerateCommitMessage_Binding(t *testing.T) {
	dir := initGitRepoForApp(t)
	if err := os.WriteFile(filepath.Join(dir, ".env"), []byte("TOKEN=hunter2\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	app := newGolemApp(t) // startup wires the staged-path policy source (#384)
	provider := gittest.Start(t, "feat: add f.txt", nil)
	if _, err := app.GetWorkspaceInfo(dir); err != nil {
		t.Fatal(err)
	}
	if err := app.GitStage(dir, []string{"f.txt", ".env"}); err != nil {
		t.Fatal(err)
	}

	result, err := app.GitGenerateCommitMessage(dir)

	if err != nil {
		t.Fatalf("GitGenerateCommitMessage() error = %v", err)
	}
	if result.Message != "feat: add f.txt" {
		t.Errorf("Message = %q", result.Message)
	}
	if !slices.Equal(result.Withheld, []git.WithheldPath{{Path: ".env"}}) {
		t.Errorf("Withheld = %+v, want [.env]", result.Withheld)
	}
	if request := string(<-provider.Requests); strings.Contains(request, "hunter2") || strings.Contains(request, "a/.env") {
		t.Errorf("provider request carries the withheld file:\n%s", request)
	}
}

// Without a bound repository there is no chat policy to apply, so nothing is
// sent (#384).
func TestGitGenerateCommitMessage_UnboundRepositoryMakesNoRequest(t *testing.T) {
	dir := initGitRepoForApp(t)
	app := newGolemApp(t)
	provider := gittest.Start(t, "feat: add f.txt", nil)
	if err := app.GitStage(dir, []string{"f.txt"}); err != nil {
		t.Fatal(err)
	}

	if _, err := app.GitGenerateCommitMessage(dir); err == nil {
		t.Fatal("GitGenerateCommitMessage() without a bound repository returned no error")
	}
	if len(provider.Requests) != 0 {
		t.Errorf("provider requests = %d, want 0", len(provider.Requests))
	}
}

func TestGitStatus_Binding(t *testing.T) {
	dir := initGitRepoForApp(t)
	app := NewApp()

	st, err := app.GitStatus(dir)

	if err != nil {
		t.Fatalf("GitStatus() error = %v", err)
	}
	if !st.IsRepo || st.Branch != "main" {
		t.Errorf("status = %+v, want IsRepo=true Branch=main", st)
	}
	if len(st.Files) != 1 || st.Files[0].Index != "?" {
		t.Errorf("Files = %+v, want one untracked entry", st.Files)
	}
}

func TestGitStageAndCommit_Binding(t *testing.T) {
	dir := initGitRepoForApp(t)
	app := NewApp()

	if err := app.GitStage(dir, []string{"f.txt"}); err != nil {
		t.Fatalf("GitStage() error = %v", err)
	}
	if _, err := app.GitCommit(dir, "first commit", false); err != nil {
		t.Fatalf("GitCommit() error = %v", err)
	}

	st, _ := app.GitStatus(dir)
	if len(st.Files) != 0 {
		t.Errorf("Files after commit = %+v, want empty", st.Files)
	}
}

func TestGitFileHunksAndApply_Binding(t *testing.T) {
	dir := initGitRepoForApp(t)
	app := NewApp()
	_ = app.GitStage(dir, []string{"f.txt"})
	if _, err := app.GitCommit(dir, "init", false); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "f.txt"), []byte("x\ny\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	fh, err := app.GitFileHunks(dir, "f.txt", false)
	if err != nil {
		t.Fatalf("GitFileHunks() error = %v", err)
	}
	if len(fh.Hunks) != 1 {
		t.Fatalf("hunks = %d, want 1 (%+v)", len(fh.Hunks), fh.Hunks)
	}

	if err := app.GitApplyHunk(dir, fh.Hunks[0].Patch, false); err != nil {
		t.Fatalf("GitApplyHunk() error = %v", err)
	}

	st, _ := app.GitStatus(dir)
	if len(st.Files) != 1 || st.Files[0].Index != "M" {
		t.Errorf("Files = %+v, want f.txt staged-modified", st.Files)
	}
}

func TestGitBranchesAndCheckout_Binding(t *testing.T) {
	dir := initGitRepoForApp(t)
	app := NewApp()
	_ = app.GitStage(dir, []string{"f.txt"})
	if _, err := app.GitCommit(dir, "init", false); err != nil {
		t.Fatal(err)
	}

	if err := app.GitCheckout(dir, "feature/y", true); err != nil {
		t.Fatalf("GitCheckout(create) error = %v", err)
	}
	branches, err := app.GitBranches(dir)
	if err != nil {
		t.Fatalf("GitBranches() error = %v", err)
	}
	if len(branches) != 2 {
		t.Errorf("branches = %v, want 2", branches)
	}
}

// makeAppConflict builds a real merge conflict in a temp repo and returns dir.
func makeAppConflict(t *testing.T) string {
	t.Helper()
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not installed")
	}
	dir := t.TempDir()
	run := func(allowFail bool, args ...string) {
		cmd := exec.Command("git", args...)
		cmd.Dir = dir
		cmd.Env = isolatedGitEnv()
		if out, err := cmd.CombinedOutput(); err != nil && !allowFail {
			t.Fatalf("git %v: %v\n%s", args, err, out)
		}
	}
	write := func(s string) {
		if err := os.WriteFile(filepath.Join(dir, "f.txt"), []byte(s), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	run(false, "init", "-b", "main")
	run(false, "config", "user.name", "Test")
	run(false, "config", "user.email", "test@example.com")
	write("base\n")
	run(false, "add", ".")
	run(false, "commit", "-m", "base")
	run(false, "checkout", "-b", "feature")
	write("theirs\n")
	run(false, "commit", "-am", "theirs")
	run(false, "checkout", "main")
	write("ours\n")
	run(false, "commit", "-am", "ours")
	run(true, "merge", "feature") // conflicts
	return dir
}

func TestGitMergeBindings_SnapshotStagesHeadsResolve(t *testing.T) {
	dir := makeAppConflict(t)
	app := NewApp()

	snap, err := app.GitConflictSnapshot(dir, "f.txt")
	if err != nil {
		t.Fatalf("GitConflictSnapshot() error = %v", err)
	}
	if len(snap.Regions) != 1 {
		t.Fatalf("regions = %d, want 1", len(snap.Regions))
	}

	heads, err := app.GitMergeHeads(dir)
	if err != nil {
		t.Fatalf("GitMergeHeads() error = %v", err)
	}
	if heads.Operation != "merge" {
		t.Errorf("Operation = %q, want merge", heads.Operation)
	}

	stages, err := app.GitConflictStages(dir, "f.txt")
	if err != nil {
		t.Fatalf("GitConflictStages() error = %v", err)
	}
	if stages.Ours == nil || stages.Theirs == nil {
		t.Errorf("stages incomplete: %+v", stages)
	}

	if err := app.GitResolveConflictSide(dir, "f.txt", "ours"); err != nil {
		t.Fatalf("GitResolveConflictSide() error = %v", err)
	}
	st, _ := app.GitStatus(dir)
	for _, f := range st.Files {
		if f.Unmerged {
			t.Errorf("f.txt still unmerged after resolve: %+v", f)
		}
	}
}

func TestApp_GitConflictState_Binding(t *testing.T) {
	dir := makeAppConflict(t)
	app := NewApp()

	state, err := app.GitConflictState(dir, "f.txt")

	if err != nil {
		t.Fatalf("GitConflictState() error = %v", err)
	}
	if state.SourceVersion == "" {
		t.Error("SourceVersion is empty")
	}
	if state.Snapshot == nil || len(state.Snapshot.Regions) != 1 {
		t.Errorf("Snapshot = %+v, want one region", state.Snapshot)
	}
	if state.Heads == nil || state.Heads.Operation != "merge" {
		t.Errorf("Heads = %+v, want a merge operation", state.Heads)
	}
}

func TestApp_GitConflictGuards_MismatchIsNotAnError(t *testing.T) {
	dir := makeAppConflict(t)
	app := NewApp()
	state, err := app.GitConflictState(dir, "f.txt")
	if err != nil {
		t.Fatal(err)
	}
	stale := state.SourceVersion + "-stale"

	write, err := app.GitWriteConflictResult(dir, "f.txt", stale, "resolved\n", "utf-8", "lf")
	if err != nil {
		t.Fatalf("GitWriteConflictResult() error = %v, want a clean mismatch", err)
	}
	if write.Applied {
		t.Error("write Applied = true, want false")
	}

	stage, err := app.GitStageConflictResult(dir, "f.txt", stale)
	if err != nil {
		t.Fatalf("GitStageConflictResult() error = %v, want a clean mismatch", err)
	}
	if stage.Applied {
		t.Error("stage Applied = true, want false")
	}

	side, err := app.GitApplyConflictSide(dir, "f.txt", "ours", stale)
	if err != nil {
		t.Fatalf("GitApplyConflictSide() error = %v, want a clean mismatch", err)
	}
	if side.Applied {
		t.Error("side Applied = true, want false")
	}

	st, _ := app.GitStatus(dir)
	unmerged := false
	for _, f := range st.Files {
		if f.Unmerged {
			unmerged = true
		}
	}
	if !unmerged {
		t.Error("f.txt is no longer unmerged, want every refused mutation to be a no-op")
	}
}

func TestApp_GitConflictGuards_SucceedWithTheLiveVersion(t *testing.T) {
	dir := makeAppConflict(t)
	app := NewApp()
	state, err := app.GitConflictState(dir, "f.txt")
	if err != nil {
		t.Fatal(err)
	}

	write, err := app.GitWriteConflictResult(dir, "f.txt", state.SourceVersion, "resolved\n", "utf-8", "lf")
	if err != nil || !write.Applied {
		t.Fatalf("GitWriteConflictResult() = %+v, err = %v, want applied", write, err)
	}
	stage, err := app.GitStageConflictResult(dir, "f.txt", write.SourceVersion)
	if err != nil || !stage.Applied {
		t.Fatalf("GitStageConflictResult() = %+v, err = %v, want applied", stage, err)
	}

	st, _ := app.GitStatus(dir)
	for _, f := range st.Files {
		if f.Unmerged {
			t.Errorf("f.txt still unmerged after guarded write and stage: %+v", f)
		}
	}
	got, _ := os.ReadFile(filepath.Join(dir, "f.txt"))
	if string(got) != "resolved\n" {
		t.Errorf("worktree content = %q, want the resolved result", got)
	}
	readAfter, err := app.ReadFile(filepath.Join(dir, "f.txt"))
	if err != nil {
		t.Fatal(err)
	}
	if write.FileVersion != readAfter.Version {
		t.Errorf("GitWriteConflictResult().FileVersion = %q, want %q", write.FileVersion, readAfter.Version)
	}
	saved, err := app.SaveEditorFile(filepath.Join(dir, "f.txt"), "resolved!\n", readAfter.Encoding, readAfter.LineEndings, write.FileVersion)
	if err != nil || saved.Conflict != nil || saved.Version == "" {
		t.Errorf("SaveEditorFile(after merge write) = %+v, %v, want clean save against FileVersion", saved, err)
	}
}

func TestApp_GitConflictState_OperationalErrorStillErrors(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not installed")
	}
	app := NewApp()

	// Not a repository at all: an operational failure must remain an error and
	// never be reported as a benign version mismatch.
	if _, err := app.GitConflictState(t.TempDir(), "f.txt"); err == nil {
		t.Fatal("GitConflictState(non-repo) error = nil, want an operational error")
	}
}

// TestGitStatus_RefreshesTrackedIgnoredFiles (#536): git applies .gitignore
// only to untracked files, so the tree and search list a tracked file a rule
// matches. Each git status refresh re-reads that set, and when it moves the
// app names the tree folders whose listings changed.
func TestGitStatus_RefreshesTrackedIgnoredFiles(t *testing.T) {
	dir := initGitRepoForApp(t)
	gitRun := func(args ...string) {
		t.Helper()
		cmd := exec.Command("git", args...)
		cmd.Dir = dir
		cmd.Env = isolatedGitEnv()
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, out)
		}
	}
	write := func(rel, content string) {
		t.Helper()
		path := filepath.Join(dir, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write("CLAUDE.md", "needle\n")
	write("data/kaggle/a.csv", "needle\n")
	gitRun("add", "CLAUDE.md", "data")
	gitRun("commit", "-m", "track")
	write(".gitignore", "**/CLAUDE.md\ndata/\n")
	write("data/kaggle/u.csv", "needle\n")

	app := NewApp()
	var stale [][]string
	app.emitFn = func(event string, data any) {
		if event == "filetree:stale" {
			stale = append(stale, data.([]string))
		}
	}
	names := func(path string) []string {
		t.Helper()
		entries, err := app.ReadDirectoryShallow(path, dir)
		if err != nil {
			t.Fatalf("ReadDirectoryShallow(%q): %v", path, err)
		}
		var out []string
		for _, entry := range entries {
			out = append(out, entry.Name)
		}
		return out
	}

	if _, err := app.GitStatus(dir); err != nil {
		t.Fatalf("GitStatus: %v", err)
	}
	if got, want := names(dir), []string{"data", ".gitignore", "CLAUDE.md", "f.txt"}; !slices.Equal(got, want) {
		t.Fatalf("root = %v, want %v", got, want)
	}
	if got, want := names(filepath.Join(dir, "data", "kaggle")), []string{"a.csv"}; !slices.Equal(got, want) {
		t.Fatalf("data/kaggle = %v, want %v", got, want)
	}
	wantStale := []string{dir, filepath.Join(dir, "data"), filepath.Join(dir, "data", "kaggle")}
	if len(stale) != 1 || !slices.Equal(stale[0], wantStale) {
		t.Fatalf("filetree:stale = %v, want one event naming %v", stale, wantStale)
	}

	t.Run("search finds the tracked files", func(t *testing.T) {
		if _, err := exec.LookPath("rg"); err != nil {
			t.Skipf("ripgrep not installed: %v", err)
		}
		resp := app.SearchWorkspace(search.SearchRequest{RequestID: "536", Root: dir, Query: "needle"})
		var got []string
		for _, file := range resp.Files {
			got = append(got, file.RelativePath)
		}
		slices.Sort(got)
		if want := []string{"CLAUDE.md", "data/kaggle/a.csv"}; !slices.Equal(got, want) {
			t.Fatalf("search files = %v (status %s %s), want %v", got, resp.Status, resp.Message, want)
		}
	})

	// An unchanged set names nothing; untracking a file takes it back out.
	if _, err := app.GitStatus(dir); err != nil {
		t.Fatalf("GitStatus: %v", err)
	}
	if len(stale) != 1 {
		t.Fatalf("an unchanged set must not emit, got %v", stale)
	}
	gitRun("rm", "--cached", "-q", "CLAUDE.md")
	if _, err := app.GitStatus(dir); err != nil {
		t.Fatalf("GitStatus: %v", err)
	}
	if len(stale) != 2 || !slices.Equal(stale[1], []string{dir}) {
		t.Fatalf("filetree:stale after git rm --cached = %v, want a second event naming %v", stale, dir)
	}
	if got, want := names(dir), []string{"data", ".gitignore", "f.txt"}; !slices.Equal(got, want) {
		t.Fatalf("root after git rm --cached = %v, want %v", got, want)
	}
}

// TestIgnoredDotFolder_TreeAndSearchListOnlyTrackedFiles (#450): a dot-folder
// a .gitignore rule matches holds a tracked and an untracked file. The tree
// lists the folder with only the tracked file (the frontend's Show hidden
// folders toggle filters it), and search follows the toggle: shown, it finds
// text only in the tracked file; hidden, in neither.
func TestIgnoredDotFolder_TreeAndSearchListOnlyTrackedFiles(t *testing.T) {
	dir := initGitRepoForApp(t)
	write := func(rel, content string) {
		t.Helper()
		path := filepath.Join(dir, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write(".cache/tracked.md", "needle\n")
	for _, args := range [][]string{{"add", ".cache"}, {"commit", "-m", "track"}} {
		cmd := exec.Command("git", args...)
		cmd.Dir = dir
		cmd.Env = isolatedGitEnv()
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, out)
		}
	}
	write(".gitignore", ".cache/\n")
	write(".cache/scratch.md", "needle\n")

	app := NewApp()
	entries, err := app.ReadDirectoryShallow(filepath.Join(dir, ".cache"), dir)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 1 || entries[0].Name != "tracked.md" {
		t.Fatalf(".cache = %+v, want only tracked.md", entries)
	}
	root, err := app.ReadDirectoryShallow(dir, dir)
	if err != nil {
		t.Fatal(err)
	}
	if len(root) == 0 || root[0].Name != ".cache" {
		t.Fatalf("root = %+v, want .cache listed first", root)
	}

	if _, err := exec.LookPath("rg"); err != nil {
		t.Skipf("ripgrep not installed: %v", err)
	}
	for _, includeHidden := range []bool{true, false} {
		resp := app.SearchWorkspace(search.SearchRequest{
			RequestID: "450", Root: dir, Query: "needle",
			Options: search.SearchOptions{IncludeHidden: includeHidden},
		})
		var got []string
		for _, file := range resp.Files {
			got = append(got, file.RelativePath)
		}
		var want []string
		if includeHidden {
			want = []string{".cache/tracked.md"}
		}
		files, err := app.ListWorkspaceFiles("461", dir, "", includeHidden)
		if err != nil || slices.Contains(files, ".cache/tracked.md") != includeHidden || slices.Contains(files, ".cache/scratch.md") {
			t.Fatalf("includeHidden=%t: Go to File = %v, %v", includeHidden, files, err)
		}
		if !slices.Equal(got, want) {
			t.Fatalf("includeHidden=%t: search files = %v (status %s %s), want %v", includeHidden, got, resp.Status, resp.Message, want)
		}
	}
}

// TestReadDirectoryShallow_FirstReadListsTrackedIgnoredFiles: the tree's
// first read of a workspace (startup, restore) runs before any git status.
// Reading it without the exceptions would miss the tracked files and let the
// restore prune a saved expanded folder that holds them, so the first read
// lists them itself, and the git status that follows finds nothing to change.
func TestReadDirectoryShallow_FirstReadListsTrackedIgnoredFiles(t *testing.T) {
	dir := initGitRepoForApp(t)
	for _, args := range [][]string{{"add", "f.txt"}, {"commit", "-m", "track"}} {
		cmd := exec.Command("git", args...)
		cmd.Dir = dir
		cmd.Env = isolatedGitEnv()
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, out)
		}
	}
	if err := os.WriteFile(filepath.Join(dir, ".gitignore"), []byte("f.txt\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	app := NewApp()
	stale := 0
	app.emitFn = func(event string, _ any) {
		if event == "filetree:stale" {
			stale++
		}
	}

	entries, err := app.ReadDirectoryShallow(dir, dir)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 2 || entries[1].Name != "f.txt" {
		t.Fatalf("first read = %+v, want .gitignore and the tracked f.txt", entries)
	}
	if _, err := app.GitStatus(dir); err != nil {
		t.Fatalf("GitStatus: %v", err)
	}
	if stale != 0 {
		t.Fatalf("filetree:stale events = %d, want none: the first read already had the set", stale)
	}
}

// TestRefreshTrackedIgnored_FailedListingKeepsLastSet: a failed listing says
// nothing about what git tracks, so the tree keeps the last set it had rather
// than hiding the files #536 brought back.
func TestRefreshTrackedIgnored_FailedListingKeepsLastSet(t *testing.T) {
	dir := initGitRepoForApp(t)
	for _, args := range [][]string{{"add", "f.txt"}, {"commit", "-m", "track"}} {
		cmd := exec.Command("git", args...)
		cmd.Dir = dir
		cmd.Env = isolatedGitEnv()
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, out)
		}
	}
	if err := os.WriteFile(filepath.Join(dir, ".gitignore"), []byte("f.txt\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	app := NewApp()
	stale := 0
	app.emitFn = func(event string, _ any) {
		if event == "filetree:stale" {
			stale++
		}
	}
	if _, err := app.GitStatus(dir); err != nil {
		t.Fatalf("GitStatus: %v", err)
	}

	// A broken index is an operational failure, unlike a confirmed non-repo.
	indexPath := filepath.Join(dir, ".git", "index")
	index, err := os.ReadFile(indexPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(indexPath, []byte("broken index"), 0o644); err != nil {
		t.Fatal(err)
	}
	app.refreshTrackedIgnored(context.Background(), dir)
	if err := os.WriteFile(indexPath, index, 0o644); err != nil {
		t.Fatal(err)
	}

	// The status probe fails: under a cancelled context it reports
	// IsRepo=false although nothing says the repository went away.
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	app.ctx = ctx
	if st, err := app.GitStatus(dir); err != nil || st.IsRepo {
		t.Fatalf("GitStatus under a cancelled context = %+v, %v; want the non-repo shape", st, err)
	}

	if stale != 1 {
		t.Fatalf("filetree:stale events = %d, want only the first refresh's", stale)
	}
	entries, err := app.ReadDirectoryShallow(dir, dir)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 2 || entries[1].Name != "f.txt" {
		t.Fatalf("entries = %+v, want .gitignore and the tracked f.txt", entries)
	}
}

// TestRefreshTrackedIgnored_LaterListingWins: git status refreshes overlap,
// and a listing taken before `git rm --cached` must not land after one taken
// since and put the untracked file back in the tree.
func TestRefreshTrackedIgnored_LaterListingWins(t *testing.T) {
	root := t.TempDir()
	for _, name := range []string{"old.md", "new.md"} {
		if err := os.WriteFile(filepath.Join(root, name), nil, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	app := NewApp()
	app.emitFn = func(string, any) {}
	var calls atomic.Int32
	entered, release := make(chan struct{}), make(chan struct{})
	app.listTrackedIgnored = func(context.Context, string) ([]string, error) {
		if calls.Add(1) == 1 {
			close(entered)
			<-release
			return []string{"old.md"}, nil
		}
		return []string{"new.md"}, nil
	}

	firstDone := make(chan struct{})
	go func() {
		defer close(firstDone)
		app.refreshTrackedIgnored(context.Background(), root)
	}()
	<-entered
	laterDone := make(chan struct{})
	go func() {
		defer close(laterDone)
		app.refreshTrackedIgnored(context.Background(), root)
	}()
	<-laterDone
	close(release)
	<-firstDone

	if got, err := app.dirReader.TrackedIgnoredFiles(t.Context(), root, true); err != nil || !slices.Equal(got, []string{filepath.Join(root, "new.md")}) {
		t.Fatalf("tracked-ignored set = %v, %v; want the later listing new.md", got, err)
	}
}

// TestReadDirectoryShallow_RelistEmitsWhatItChanged: reopening a workspace
// lists it again before any git status, and the frontend may still hold
// listings drawn from the set it had. A listing that moves that set names the
// folders to re-read, as a git status would; the git status that follows then
// diffs against the listing and would not name them again.
func TestReadDirectoryShallow_RelistEmitsWhatItChanged(t *testing.T) {
	root, other := t.TempDir(), t.TempDir()
	app := NewApp()
	var stale [][]string
	app.emitFn = func(event string, data any) {
		if event == "filetree:stale" {
			stale = append(stale, data.([]string))
		}
	}
	listed := []string{"a.md"}
	app.listTrackedIgnored = func(context.Context, string) ([]string, error) { return listed, nil }

	if _, err := app.ReadDirectoryShallow(root, root); err != nil {
		t.Fatal(err)
	}
	// Only a read switches workspaces. A status for another root may be late.
	if _, err := app.ReadDirectoryShallow(other, other); err != nil {
		t.Fatal(err)
	}
	stale = nil
	listed = []string{"b.md"}
	if _, err := app.ReadDirectoryShallow(root, root); err != nil {
		t.Fatal(err)
	}
	if len(stale) != 1 || !slices.Equal(stale[0], []string{root}) {
		t.Fatalf("filetree:stale = %v, want one event naming %v", stale, root)
	}
}

func TestRefreshTrackedIgnored_OlderStatusCannotReplaceFirstRead(t *testing.T) {
	root := t.TempDir()
	for _, name := range []string{"old.md", "new.md"} {
		if err := os.WriteFile(filepath.Join(root, name), nil, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	app := NewApp()
	app.emitFn = func(string, any) {}
	started, release := make(chan struct{}), make(chan struct{})
	var calls atomic.Int32
	app.listTrackedIgnored = func(context.Context, string) ([]string, error) {
		if calls.Add(1) == 1 {
			close(started)
			<-release
			return []string{"old.md"}, nil
		}
		return []string{"new.md"}, nil
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		app.refreshTrackedIgnored(context.Background(), root)
	}()
	<-started
	// The initial tree listing is newer than the status snapshot held open.
	_, readErr := app.ReadDirectoryShallow(root, root)
	before, beforeErr := app.dirReader.TrackedIgnoredFiles(t.Context(), root, true)
	close(release)
	<-done
	if readErr != nil {
		t.Fatal(readErr)
	}
	want := []string{filepath.Join(root, "new.md")}
	if beforeErr != nil || !slices.Equal(before, want) {
		t.Fatalf("first read set = %v, %v; want %v", before, beforeErr, want)
	}
	if got, err := app.dirReader.TrackedIgnoredFiles(t.Context(), root, true); err != nil || !slices.Equal(got, want) {
		t.Fatalf("set after older status = %v, %v; want %v", got, err, want)
	}
}

func TestListWorkspaceFilesCancelTrackedListing(t *testing.T) {
	root := t.TempDir()
	app := NewApp()
	started := make(chan struct{})
	app.listTrackedIgnored = func(ctx context.Context, _ string) ([]string, error) {
		close(started)
		<-ctx.Done()
		return nil, ctx.Err()
	}
	done := make(chan error, 1)
	go func() {
		_, err := app.ListWorkspaceFiles("picker", root, "", false)
		done <- err
	}()
	<-started
	app.CancelSearch("picker")
	select {
	case err := <-done:
		if err == nil || !strings.Contains(err.Error(), "canceled") {
			t.Fatalf("listing error = %v, want cancellation", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("Go to File left the Git lookup running")
	}
}

func TestSearchWorkspace_CancelTrackedListing(t *testing.T) {
	for _, mode := range []string{"cancel", "replace", "shutdown", "parent"} {
		t.Run(mode, func(t *testing.T) {
			root := t.TempDir()
			for name, content := range map[string]string{".gitignore": "*.md\n", "new.md": "needle\n"} {
				if err := os.WriteFile(filepath.Join(root, name), []byte(content), 0o644); err != nil {
					t.Fatal(err)
				}
			}
			app := NewApp()
			parent, stop := context.WithCancel(t.Context())
			defer stop()
			app.ctx = parent
			var calls, stale atomic.Int32
			app.emitFn = func(event string, _ any) {
				if event == "filetree:stale" {
					stale.Add(1)
				}
			}
			started, release := make(chan context.Context, 1), make(chan struct{})
			app.listTrackedIgnored = func(ctx context.Context, _ string) ([]string, error) {
				if calls.Add(1) == 1 {
					started <- ctx
					<-release
					return []string{"old.md"}, nil // Git returned just as cancellation arrived.
				}
				return []string{"new.md"}, nil
			}
			req := search.SearchRequest{RequestID: "same", Root: root, Query: "needle"}
			done := make(chan search.SearchResponse, 1)
			go func() { done <- app.SearchWorkspace(req) }()
			listing := <-started
			if deadline, ok := listing.Deadline(); !ok || time.Until(deadline) > gitLocalTimeout {
				t.Errorf("listing deadline = %v, want Git timeout cap", deadline)
			}
			var next search.SearchResponse
			switch mode {
			case "cancel":
				app.CancelSearch(req.RequestID)
			case "replace":
				next = app.SearchWorkspace(req)
			case "shutdown":
				app.searchManager.CancelAll()
			case "parent":
				stop()
			}
			if !errors.Is(listing.Err(), context.Canceled) {
				t.Errorf("Git listing still running after %s", mode)
			}
			close(release)
			if got := <-done; got.Status != search.StatusCanceled || len(got.Files) != 0 {
				t.Fatalf("first search = %+v, want canceled with no results", got)
			}
			if mode == "parent" {
				return
			}
			if mode != "replace" {
				next = app.SearchWorkspace(req)
			}
			if calls.Load() != 2 || stale.Load() != 0 {
				t.Fatalf("listings = %d, stale events = %d, want a fresh listing and no stale publication", calls.Load(), stale.Load())
			}
			if _, err := exec.LookPath("rg"); err == nil && (next.Status != search.StatusSuccess || len(next.Files) != 1 || next.Files[0].RelativePath != "new.md") {
				t.Fatalf("next search = %+v, want new.md", next)
			}
		})
	}
}

func TestRefreshTrackedIgnored_InitialGitTimeoutWaitsForNextStatus(t *testing.T) {
	root := t.TempDir()
	app := NewApp()
	synctest.Test(t, func(t *testing.T) {
		calls := 0
		app.listTrackedIgnored = func(ctx context.Context, _ string) ([]string, error) {
			calls++
			<-ctx.Done()
			return nil, ctx.Err()
		}
		ctx, cancel := app.gitCtx(gitLocalTimeout)
		defer cancel()
		app.refreshTrackedIgnored(ctx, root)
		if _, err := app.dirReader.TrackedIgnoredFiles(t.Context(), root, true); err != nil || calls != 1 {
			t.Fatalf("search error = %v, listings = %d, want no retry after Git timed out", err, calls)
		}
	})
}

func TestReadDirectoryShallow_FailedRelistKeepsKnownSetUntilStatus(t *testing.T) {
	root, other := t.TempDir(), t.TempDir()
	for name, content := range map[string]string{"a.md": "tracked\n", ".gitignore": "a.md\n"} {
		if err := os.WriteFile(filepath.Join(root, name), []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	app := NewApp()
	var stale [][]string
	app.emitFn = func(event string, data any) {
		if event == "filetree:stale" {
			stale = append(stale, data.([]string))
		}
	}
	app.dirReader.SetTrackedIgnored(root, []string{"a.md"})
	app.dirReader.SetTrackedIgnored(other, nil)
	calls := 0
	app.listTrackedIgnored = func(context.Context, string) ([]string, error) {
		calls++
		if calls == 1 {
			return nil, errors.New("temporary listing failure")
		}
		return nil, nil // A successful retry confirms a.md was untracked.
	}
	entries, err := app.ReadDirectoryShallow(root, root)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 2 || entries[1].Name != "a.md" || len(stale) != 0 {
		t.Fatalf("failed relist = %+v, events = %v; want known a.md and no event", entries, stale)
	}
	entries, err = app.ReadDirectoryShallow(root, root)
	if err != nil || calls != 1 || len(entries) != 2 || entries[1].Name != "a.md" || len(stale) != 0 {
		t.Fatalf("cached fallback = %+v, %v, calls = %d, events = %v; want known a.md without retry", entries, err, calls, stale)
	}
	app.refreshTrackedIgnored(t.Context(), root)
	entries, err = app.ReadDirectoryShallow(root, root)
	if err != nil {
		t.Fatal(err)
	}
	if calls != 2 || len(entries) != 1 || entries[0].Name != ".gitignore" {
		t.Fatalf("retry calls = %d, entries = %+v; want two calls and only .gitignore", calls, entries)
	}
	if len(stale) != 1 || !slices.Equal(stale[0], []string{root}) {
		t.Fatalf("retry events = %v, want one event naming %s", stale, root)
	}
}

// TestReadDirectoryShallow_FirstListingFailureReadsWithoutTrackedFiles (#669):
// the tracked-ignored files are an addition to an ordinary directory read, so
// a failed first listing leaves the tree and search as v0.15.0 had them, and
// ordinary reads reuse that fallback until Git status refreshes the list.
func TestReadDirectoryShallow_FirstListingFailureReadsWithoutTrackedFiles(t *testing.T) {
	root := t.TempDir()
	for name, content := range map[string]string{".gitignore": "kept.md\n", "a.txt": "needle\n", "kept.md": "x\n"} {
		if err := os.WriteFile(filepath.Join(root, name), []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	app := NewApp()
	app.emitFn = func(string, any) {}
	calls := 0
	app.listTrackedIgnored = func(context.Context, string) ([]string, error) {
		calls++
		return nil, errors.New("temporary listing failure")
	}
	names := func(entries []filesystem.FileEntry) []string {
		var out []string
		for _, entry := range entries {
			out = append(out, entry.Name)
		}
		return out
	}
	entries, err := app.ReadDirectoryShallow(root, root)
	if err != nil || !slices.Equal(names(entries), []string{".gitignore", "a.txt"}) {
		t.Fatalf("first directory read = %v, %v; want .gitignore and a.txt, with kept.md still ignored", names(entries), err)
	}
	if entries, err := app.ReadDirectory(root); err != nil || len(entries) != 2 {
		t.Fatalf("recursive read = %v, %v; want .gitignore and a.txt", names(entries), err)
	}
	// Without ripgrep, search gets past its include list and reports the
	// missing tool, not the listing failure.
	response := app.SearchWorkspace(search.SearchRequest{RequestID: "listing-error", Root: root, Query: "needle"})
	if _, rgErr := exec.LookPath("rg"); rgErr != nil {
		if response.Status != search.StatusMissingTool {
			t.Fatalf("search after listing failure without ripgrep = %+v, want missing_tool", response)
		}
	} else if response.Status != search.StatusSuccess || response.TotalFiles != 1 || response.Files[0].RelativePath != "a.txt" {
		t.Fatalf("search after listing failure = %+v, want one match in a.txt", response)
	}
	_, rgErr := exec.LookPath("rg")
	if rgErr == nil {
		files, err := app.ListWorkspaceFiles("461", root, "", false)
		if err != nil || !slices.Equal(files, []string{"a.txt"}) {
			t.Fatalf("listing before status refresh = %v, %v", files, err)
		}
	}
	if calls != 1 {
		t.Fatalf("failed initial listing calls = %d, want one across tree reads and search", calls)
	}
	app.listTrackedIgnored = func(context.Context, string) ([]string, error) { return []string{"kept.md"}, nil }
	app.refreshTrackedIgnored(t.Context(), root)
	if rgErr == nil {
		files, err := app.ListWorkspaceFiles("461", root, "", false)
		if err != nil || !slices.Equal(files, []string{"a.txt", "kept.md"}) {
			t.Fatalf("listing after status refresh = %v, %v", files, err)
		}
	}
	entries, err = app.ReadDirectoryShallow(root, root)
	if err != nil || !slices.Equal(names(entries), []string{".gitignore", "a.txt", "kept.md"}) {
		t.Fatalf("read after the listing recovers = %v, %v; want kept.md back", names(entries), err)
	}
}

// TestReadDirectoryShallow_RecoveryAfterFailedFirstReadMarksTreeStale (#669):
// a read that went ahead without tracked files left the tree without them,
// so the first status refresh that succeeds names the folders to
// re-read even though no earlier set was stored.
func TestReadDirectoryShallow_RecoveryAfterFailedFirstReadMarksTreeStale(t *testing.T) {
	root := t.TempDir()
	for name, content := range map[string]string{".gitignore": "kept.md\n", "kept.md": "x\n"} {
		if err := os.WriteFile(filepath.Join(root, name), []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	app := NewApp()
	var stale [][]string
	app.emitFn = func(event string, data any) {
		if event == "filetree:stale" {
			stale = append(stale, data.([]string))
		}
	}
	calls := 0
	app.listTrackedIgnored = func(context.Context, string) ([]string, error) {
		calls++
		if calls <= 2 {
			return nil, errors.New("temporary listing failure")
		}
		return []string{"kept.md"}, nil
	}
	if _, err := app.ReadDirectoryShallow(root, root); err != nil {
		t.Fatal(err)
	}
	if _, err := app.GitStatus(root); err != nil {
		t.Fatal(err)
	}
	app.SearchWorkspace(search.SearchRequest{RequestID: "fallback", Root: root, Query: "x"})
	if calls != 2 || len(stale) != 0 {
		t.Fatalf("failed refresh: calls = %d, stale = %v; want two attempts and no event", calls, stale)
	}
	if _, err := app.GitStatus(root); err != nil {
		t.Fatal(err)
	}
	if len(stale) != 1 || !slices.Equal(stale[0], []string{root}) {
		t.Fatalf("filetree:stale after recovery = %v, want one event naming %s", stale, root)
	}
	if _, err := app.GitStatus(root); err != nil {
		t.Fatalf("GitStatus: %v", err)
	}
	if len(stale) != 1 || calls != 4 {
		t.Fatalf("filetree:stale after a matching status = %v, want no second event", stale)
	}
}

// TestWorkspace_FolderGitCannotListStillListsAndSearches (#669) runs real git
// in folders where `git ls-files` fails. For an empty .git folder git says
// "not a git repository", but TrackedIgnored keeps that an error because a
// .git exists. v0.15.0 browsed and searched all of them.
func TestWorkspace_FolderGitCannotListStillListsAndSearches(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not installed")
	}
	run := func(t *testing.T, dir string, args ...string) {
		t.Helper()
		cmd := exec.Command("git", args...)
		cmd.Dir = dir
		cmd.Env = isolatedGitEnv()
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, out)
		}
	}
	for _, tc := range []struct {
		name  string
		setup func(t *testing.T, root string)
	}{
		{"empty .git folder", func(t *testing.T, root string) {
			if err := os.Mkdir(filepath.Join(root, ".git"), 0o755); err != nil {
				t.Fatal(err)
			}
		}},
		{"core.bare=true", func(t *testing.T, root string) {
			run(t, root, "init", "-q")
			run(t, root, "config", "core.bare", "true")
		}},
		{"gitfile to a missing repository", func(t *testing.T, root string) {
			missing := filepath.Join(t.TempDir(), "gone", ".git", "worktrees", "w")
			if err := os.WriteFile(filepath.Join(root, ".git"), []byte("gitdir: "+missing+"\n"), 0o644); err != nil {
				t.Fatal(err)
			}
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			if err := os.WriteFile(filepath.Join(root, "a.txt"), []byte("needle\n"), 0o644); err != nil {
				t.Fatal(err)
			}
			tc.setup(t, root)
			app := NewApp()
			app.emitFn = func(string, any) {}
			entries, err := app.ReadDirectoryShallow(root, root)
			if err != nil {
				t.Fatalf("directory read: %v", err)
			}
			if !slices.ContainsFunc(entries, func(e filesystem.FileEntry) bool { return e.Name == "a.txt" }) {
				t.Fatalf("entries = %+v, want a.txt", entries)
			}
			if _, err := exec.LookPath("rg"); err != nil {
				t.Log("ripgrep unavailable; directory behavior verified, search check skipped")
				return
			}
			response := app.SearchWorkspace(search.SearchRequest{RequestID: "git-cannot-list", Root: root, Query: "needle"})
			if response.Status != search.StatusSuccess || response.TotalFiles != 1 || response.Files[0].RelativePath != "a.txt" {
				t.Fatalf("search = %+v, want one match in a.txt", response)
			}
		})
	}
}

// TestSearchWorkspace_AppliesGitsOtherIgnoreFiles (#741): ripgrep no longer
// finds the user's global excludes and the repository's info/exclude by itself,
// so the app names them. The repository's top folder ends the search for parent
// .gitignore files: the "*" above it is another repository's, such as one that
// keeps a home folder's dotfiles.
func TestSearchWorkspace_AppliesGitsOtherIgnoreFiles(t *testing.T) {
	if _, err := exec.LookPath("rg"); err != nil {
		t.Skipf("ripgrep not installed: %v", err)
	}
	home := t.TempDir()
	repo := filepath.Join(home, "repo")
	write := func(rel, content string) {
		t.Helper()
		path := filepath.Join(home, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	write("gitconfig", "[core]\n\texcludesFile = "+filepath.ToSlash(filepath.Join(home, "excludes"))+"\n")
	write("excludes", "global.txt\n")
	write(".gitignore", "*\n")
	for _, name := range []string{"a.txt", "global.txt", "private.txt", "dist/built.txt"} {
		write("repo/front/"+name, "needle\n")
	}
	write("repo/.gitignore", "/front/dist/\n")
	cmd := exec.Command("git", "init", "-q")
	cmd.Dir = repo
	cmd.Env = isolatedGitEnv()
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("git init: %v\n%s", err, out)
	}
	write("repo/.git/info/exclude", "/front/private.txt\n")
	t.Setenv("GIT_CONFIG_GLOBAL", filepath.Join(home, "gitconfig"))

	resp := NewApp().SearchWorkspace(search.SearchRequest{RequestID: "741", Root: filepath.Join(repo, "front"), Query: "needle"})
	if resp.Status != search.StatusSuccess || resp.TotalFiles != 1 || resp.Files[0].RelativePath != "a.txt" {
		t.Fatalf("search = %+v, want only a.txt", resp)
	}
}

func TestWorkspace_MissingGitStillListsAndSearches(t *testing.T) {
	root, bin := t.TempDir(), t.TempDir()
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv("XDG_CONFIG_HOME", "")
	t.Setenv("GIT_CONFIG_GLOBAL", filepath.Join(home, ".gitconfig"))
	if err := os.WriteFile(filepath.Join(root, "a.txt"), []byte("needle\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	// Keep only ripgrep available so the optional Git dependency cannot mask it.
	rgPath, rgErr := exec.LookPath("rg")
	if rgErr == nil {
		binary, err := os.ReadFile(rgPath)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(bin, filepath.Base(rgPath)), binary, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("PATH", bin)
	app := NewApp()
	app.emitFn = func(string, any) {}
	entries, err := app.ReadDirectoryShallow(root, root)
	if err != nil || len(entries) != 1 || entries[0].Name != "a.txt" {
		t.Fatalf("workspace without Git = %+v, %v; want a.txt", entries, err)
	}
	if rgErr != nil {
		t.Log("ripgrep unavailable; directory behavior verified, search check skipped")
		return
	}
	response := app.SearchWorkspace(search.SearchRequest{RequestID: "missing-git", Root: root, Query: "needle"})
	if response.Status != search.StatusSuccess || response.TotalFiles != 1 || response.Files[0].RelativePath != "a.txt" {
		t.Fatalf("search without Git = %+v, want one match in a.txt", response)
	}

	// ripgrep used to read the user's custom excludes even without git (#741).
	for path, body := range map[string]string{
		filepath.Join(home, ".gitconfig"): "[core]\n\texcludesFile = ~/custom\n",
		filepath.Join(home, "custom"):     "debug.log\n",
		filepath.Join(root, "debug.log"):  "needle\n",
	} {
		if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	response = app.SearchWorkspace(search.SearchRequest{RequestID: "missing-git-excludes", Root: root, Query: "needle"})
	if response.Status != search.StatusSuccess || response.TotalFiles != 1 || response.Files[0].RelativePath != "a.txt" {
		t.Errorf("SearchWorkspace without Git using ~/custom = %+v, want only a.txt", response)
	}
}

// TestGitStatus_OutsideRepoLeavesGitignoreAsIs: with no index nothing is
// tracked, so .gitignore hides what it matches, as before #536.
func TestGitStatus_OutsideRepoLeavesGitignoreAsIs(t *testing.T) {
	dir := t.TempDir()
	for name, content := range map[string]string{".gitignore": "CLAUDE.md\n", "CLAUDE.md": "x\n"} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	app := NewApp()
	app.emitFn = func(event string, _ any) {
		if event == "filetree:stale" {
			t.Errorf("a folder outside git must not emit %s", event)
		}
	}
	if st, err := app.GitStatus(dir); err != nil || st.IsRepo {
		t.Fatalf("GitStatus = %+v, %v; want a non-repo status", st, err)
	}
	entries, err := app.ReadDirectoryShallow(dir, dir)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 1 || entries[0].Name != ".gitignore" {
		t.Fatalf("entries = %+v, want only .gitignore", entries)
	}
}
