package search

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"firn/internal/filesystem"
)

func TestListFilesSearchParity(t *testing.T) {
	requireRipgrep(t)
	top := withWorkspace(t, map[string]string{
		".git/HEAD": "", ".gitignore": "dist/\n*.log\n", "other.txt": "needle",
		"app/.svn/meta": "needle",
		"app/.rgignore": "rg.txt\ntracked.log\n", "app/.ignore": "ignored.txt\n",
		"app/src/greet.ts": "needle", "app/.hidden/code": "needle", "app/.env": "needle",
		"app/rg.txt": "needle", "app/ignored.txt": "needle", "app/other.log": "needle",
		"app/tracked.log": "needle", "app/dist/output": "needle", "app/global.txt": "needle",
		"excludes": "global.txt\n",
	})
	root := filepath.Join(top, "app")
	// A named tracked file still overrides .rgignore (#670). A file reached
	// both by name and by the walk should only be offered once.
	m := includingManager(filepath.Join(root, "tracked.log"), filepath.Join(root, "src", "greet.ts"))
	m.SetGlobalExcludes(func(context.Context, string) string { return filepath.Join(top, "excludes") })
	for _, hidden := range []bool{false, true} {
		want := searchedFiles(t, m, root, SearchOptions{IncludeHidden: hidden})
		got, err := m.ListFiles(t.Context(), "picker", root, "", hidden)
		if err != nil {
			t.Fatal(err)
		}
		if hidden {
			// The ignore files themselves have no matching content.
			want = append(want, ".ignore", ".rgignore")
			slices.Sort(want)
		}
		if !slices.Equal(got, want) || !slices.Contains(got, "tracked.log") || slices.Contains(got, "other.log") {
			t.Fatalf("hidden=%v: files %q, search %q", hidden, got, want)
		}
	}
}

func TestListFilesEmptyFailureAndChanges(t *testing.T) {
	requireRipgrep(t)
	root := t.TempDir()
	m := NewManager()
	check := func(want ...string) {
		t.Helper()
		got, err := m.ListFiles(t.Context(), "picker", root, "", false)
		if err != nil || got == nil || !slices.Equal(got, want) {
			t.Fatalf("listing %q, %v, want %q", got, err, want)
		}
	}
	check()
	a, b := filepath.Join(root, "a"), filepath.Join(root, "-b")
	if err := os.WriteFile(a, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	check("a")
	if err := os.Rename(a, b); err != nil {
		t.Fatal(err)
	}
	check("-b")
	if err := os.Remove(b); err != nil {
		t.Fatal(err)
	}
	check()
	for _, bad := range []string{"", "relative", filepath.Join(root, "missing")} {
		if got, err := m.ListFiles(t.Context(), "picker", bad, "", false); err == nil || got != nil {
			t.Fatalf("bad root %q: got %v, %v", bad, got, err)
		}
	}
	m.SetIncludes(func(context.Context, string, bool) ([]string, error) {
		return nil, errors.New("cannot inspect tracked paths")
	})
	if files, err := m.ListFiles(t.Context(), "picker", root, "", false); files != nil || err == nil || !strings.Contains(err.Error(), "cannot inspect") {
		t.Fatalf("inspection failure = %v, %v", files, err)
	}
}

func TestFileListingBoundaries(t *testing.T) {
	root := t.TempDir()
	run := &ripgrepRun{root: root, rules: filesystem.SearchRules{Path: "./"}}
	for _, test := range []struct {
		name, output string
		count, size  int
	}{
		{"missing delimiter", "./incomplete", 0, 0},
		{"invalid encoding", "./bad\xff\x00", 0, 0},
		{"outside", "./../escape\x00", 0, 0},
		{"count", "./next\x00", maxFileCount, 0},
		{"size", "./next\x00", 0, maxPathBytes - 1},
	} {
		t.Run(test.name, func(t *testing.T) {
			list := fileListing{seen: map[string]bool{}, paths: make([]string, test.count), bytes: test.size}
			if err := list.read(strings.NewReader(test.output), run); err == nil {
				t.Fatal("expected a listing error")
			}
		})
	}
}

func TestListFilesNewlineAndNamedBatches(t *testing.T) {
	requireRipgrep(t)
	if runtime.GOOS == "windows" {
		t.Skip("newlines are not Windows file names")
	}
	root := withWorkspace(t, map[string]string{"src/a\nb": "needle", ".gitignore": "*.log\n", "tracked.log": "needle"})
	path := filepath.Join(root, "tracked.log")
	m := includingManager(slices.Repeat([]string{path}, commandLineBudget/len(path)+1)...)
	got, err := m.ListFiles(t.Context(), "picker", root, "", false)
	if err != nil || !slices.Equal(got, []string{"src/a\nb", "tracked.log"}) {
		t.Fatalf("list: %q, %v", got, err)
	}
}

// Naming a focused directory as the walk root would bypass ignores on the
// directory itself. Project search visibility must hold even in that view.
func TestListFilesFocusedWorkspace(t *testing.T) {
	requireRipgrep(t)
	root := withWorkspace(t, map[string]string{
		".gitignore": "app/out/\nignored/\n", "app/src/a": "", "app/out/x": "",
		"app-other/b": "", "ignored/x": "", "ignored/kept": "",
	})
	m := includingManager(filepath.Join(root, "ignored", "kept"))
	for scope, want := range map[string]string{"app": "src/a", "ignored": "kept"} {
		got, err := m.ListFiles(t.Context(), "picker", root, scope, false)
		if err != nil || !slices.Equal(got, []string{want}) {
			t.Fatalf("scope %s: %v, %v, want %s", scope, got, err, want)
		}
	}
}

func TestListFilesMidRecordTimeoutReportsTimeout(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX shell stub")
	}
	root := t.TempDir()
	wrapper := filepath.Join(t.TempDir(), "fake-rg")
	if err := os.WriteFile(wrapper, []byte("#!/bin/sh\nprintf './partial'\nexec sleep 5\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	prevLookup := rgLookup
	t.Cleanup(func() { rgLookup = prevLookup })
	rgLookup = func(string) (string, error) { return wrapper, nil }

	m := NewManager()
	m.cfg.Timeout = 100 * time.Millisecond
	_, err := m.ListFiles(t.Context(), "picker", root, "", false)
	if err == nil || !strings.Contains(err.Error(), "timed out") {
		t.Fatalf("ListFiles timeout error = %v, want timeout message", err)
	}
}
