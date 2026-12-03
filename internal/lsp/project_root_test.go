package lsp

import (
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

// tsMarkers mirrors the TypeScript family marker priority that manager.go will
// pass at the call site.
var tsMarkers = []string{"tsconfig.json", "jsconfig.json", "package.json"}

// touch creates an empty file at path, creating parent directories as needed.
func touch(t *testing.T, path string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatalf("mkdirall: %v", err)
	}
	f, err := os.Create(path)
	if err != nil {
		t.Fatalf("create %s: %v", path, err)
	}
	_ = f.Close()
}

func TestResolveProjectRoot_NearestTsconfigWins(t *testing.T) {
	ws := t.TempDir()
	touch(t, filepath.Join(ws, "package.json"))              // repo-root package
	touch(t, filepath.Join(ws, "frontend", "tsconfig.json")) // package-local config
	touch(t, filepath.Join(ws, "frontend", "package.json"))  // package-local manifest
	file := filepath.Join(ws, "frontend", "src", "App.tsx")
	touch(t, file)

	got, err := ResolveProjectRoot(file, ws, tsMarkers, nil)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	want := filepath.Join(ws, "frontend")
	if got != want {
		t.Errorf("got %q, want %q", got, want)
	}
}

func TestResolveProjectRoot_NearestJsconfigWins(t *testing.T) {
	ws := t.TempDir()
	touch(t, filepath.Join(ws, "package.json"))
	touch(t, filepath.Join(ws, "admin", "jsconfig.json"))
	file := filepath.Join(ws, "admin", "src", "main.js")
	touch(t, file)

	got, err := ResolveProjectRoot(file, ws, tsMarkers, nil)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	want := filepath.Join(ws, "admin")
	if got != want {
		t.Errorf("got %q, want %q", got, want)
	}
}

func TestResolveProjectRoot_PackageJsonFallback(t *testing.T) {
	ws := t.TempDir()
	touch(t, filepath.Join(ws, "packages", "ui", "package.json"))
	file := filepath.Join(ws, "packages", "ui", "src", "Button.tsx")
	touch(t, file)

	got, err := ResolveProjectRoot(file, ws, tsMarkers, nil)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	want := filepath.Join(ws, "packages", "ui")
	if got != want {
		t.Errorf("got %q, want %q", got, want)
	}
}

func TestResolveProjectRoot_SameDirectoryMarkerPriority(t *testing.T) {
	// tsconfig.json should beat package.json when both live in the same dir.
	// (Same directory wins either way; this only affects determinism.)
	ws := t.TempDir()
	touch(t, filepath.Join(ws, "tsconfig.json"))
	touch(t, filepath.Join(ws, "package.json"))
	file := filepath.Join(ws, "src", "index.ts")
	touch(t, file)

	got, err := ResolveProjectRoot(file, ws, tsMarkers, nil)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if got != ws {
		t.Errorf("got %q, want %q", got, ws)
	}
}

func TestResolveProjectRoot_FallbackToWorkspaceRoot(t *testing.T) {
	ws := t.TempDir()
	file := filepath.Join(ws, "src", "index.ts")
	touch(t, file)

	got, err := ResolveProjectRoot(file, ws, tsMarkers, nil)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if got != ws {
		t.Errorf("got %q, want workspace root %q", got, ws)
	}
}

func TestResolveProjectRoot_FileAtWorkspaceRoot(t *testing.T) {
	ws := t.TempDir()
	touch(t, filepath.Join(ws, "tsconfig.json"))
	file := filepath.Join(ws, "index.ts")
	touch(t, file)

	got, err := ResolveProjectRoot(file, ws, tsMarkers, nil)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if got != ws {
		t.Errorf("got %q, want %q", got, ws)
	}
}

func TestResolveProjectRoot_PathOutsideWorkspace(t *testing.T) {
	ws := t.TempDir()
	outside := t.TempDir()
	file := filepath.Join(outside, "evil.ts")
	touch(t, file)

	_, err := ResolveProjectRoot(file, ws, tsMarkers, nil)
	if !errors.Is(err, ErrPathOutsideWorkspace) {
		t.Fatalf("got error %v, want ErrPathOutsideWorkspace", err)
	}
}

func TestResolveProjectRoot_DotDotEscapeRejected(t *testing.T) {
	ws := t.TempDir()
	parent := filepath.Dir(ws)
	// Construct a path that escapes via `..` to a sibling of ws. After
	// cleaning this resolves outside ws — the boundary check must reject it
	// with a typed error so future cleaning-error refactors cannot silently
	// regress this guard.
	escapePath := filepath.Join(ws, "..", filepath.Base(parent), "outside.ts")

	_, err := ResolveProjectRoot(escapePath, ws, tsMarkers, nil)
	if !errors.Is(err, ErrPathOutsideWorkspace) {
		t.Fatalf("expected ErrPathOutsideWorkspace for `..` escape, got %v", err)
	}
}

func TestResolveProjectRoot_EmptyMarkersReturnsWorkspace(t *testing.T) {
	ws := t.TempDir()
	file := filepath.Join(ws, "src", "main.go")
	touch(t, file)

	got, err := ResolveProjectRoot(file, ws, nil, nil)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if got != ws {
		t.Errorf("got %q, want workspace %q", got, ws)
	}
}

func TestResolveProjectRoot_PathWithSpacesAndUnicode(t *testing.T) {
	ws := t.TempDir()
	pkg := filepath.Join(ws, "my package — ünicode")
	touch(t, filepath.Join(pkg, "tsconfig.json"))
	file := filepath.Join(pkg, "src", "app.ts")
	touch(t, file)

	got, err := ResolveProjectRoot(file, ws, tsMarkers, nil)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if got != pkg {
		t.Errorf("got %q, want %q", got, pkg)
	}
}

func TestResolveProjectRoot_RejectsPrefixCollision(t *testing.T) {
	// `/foo/bar` must not be treated as a child of `/foo/ba`.
	if runtime.GOOS == "windows" {
		t.Skip("path semantics differ on Windows; covered separately")
	}
	parent := t.TempDir()
	ws := filepath.Join(parent, "ba")
	if err := os.MkdirAll(ws, 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	sibling := filepath.Join(parent, "bar")
	touch(t, filepath.Join(sibling, "tsconfig.json"))
	file := filepath.Join(sibling, "index.ts")
	touch(t, file)

	_, err := ResolveProjectRoot(file, ws, tsMarkers, nil)
	if !errors.Is(err, ErrPathOutsideWorkspace) {
		t.Fatalf("expected ErrPathOutsideWorkspace for prefix collision, got %v", err)
	}
}

func TestResolveProjectRoot_EmptyArgsRejected(t *testing.T) {
	if _, err := ResolveProjectRoot("", "/tmp", tsMarkers, nil); err == nil {
		t.Error("expected error for empty filePath")
	}
	if _, err := ResolveProjectRoot("/tmp/foo.ts", "", tsMarkers, nil); err == nil {
		t.Error("expected error for empty workspaceRoot")
	}
}

// --- node_modules skip behavior ---

func TestResolveProjectRoot_NodeModulesPackageDoesNotBecomeRoot(t *testing.T) {
	// Cmd+Click into a dependency must NOT spawn a server rooted at the
	// dep — it should fall through to the consuming package above.
	ws := t.TempDir()
	consumer := filepath.Join(ws, "packages", "ui")
	touch(t, filepath.Join(consumer, "package.json"))
	depFile := filepath.Join(consumer, "node_modules", "lodash", "index.js")
	touch(t, filepath.Join(consumer, "node_modules", "lodash", "package.json"))
	touch(t, depFile)

	got, err := ResolveProjectRoot(depFile, ws, tsMarkers, []string{"node_modules"})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if got != consumer {
		t.Errorf("got %q, want consumer root %q (node_modules/lodash/package.json must not become project root)", got, consumer)
	}
}

func TestResolveProjectRoot_NestedNodeModulesAlsoSkipped(t *testing.T) {
	// node_modules/<dep>/node_modules/<transitive>/index.js must skip the
	// transitive dep AND its parent dep, falling through to the consumer.
	ws := t.TempDir()
	consumer := filepath.Join(ws, "app")
	touch(t, filepath.Join(consumer, "package.json"))
	transitive := filepath.Join(consumer, "node_modules", "react", "node_modules", "scheduler")
	touch(t, filepath.Join(transitive, "package.json"))
	depFile := filepath.Join(transitive, "src", "scheduler.js")
	touch(t, depFile)

	got, err := ResolveProjectRoot(depFile, ws, tsMarkers, []string{"node_modules"})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if got != consumer {
		t.Errorf("got %q, want consumer root %q", got, consumer)
	}
}

func TestResolveProjectRoot_NodeModulesAtWorkspaceRootFallsBackToWorkspace(t *testing.T) {
	// File inside a top-level node_modules with no consuming package above
	// should fall back to workspaceRoot, not spawn a server inside the dep.
	ws := t.TempDir()
	depFile := filepath.Join(ws, "node_modules", "lodash", "index.js")
	touch(t, filepath.Join(ws, "node_modules", "lodash", "package.json"))
	touch(t, depFile)

	got, err := ResolveProjectRoot(depFile, ws, tsMarkers, []string{"node_modules"})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if got != ws {
		t.Errorf("got %q, want workspace root %q", got, ws)
	}
}

func TestResolveProjectRoot_NodeModulesSkipDoesNotAffectSiblingPackages(t *testing.T) {
	// A directory literally named like node_modules but not actually inside
	// a node_modules path segment should match normally. (Covers e.g.
	// `/repo/node_modules_archive/<...>` which is a sibling of `node_modules`,
	// not inside it.)
	ws := t.TempDir()
	pkg := filepath.Join(ws, "node_modules_backup", "ui")
	touch(t, filepath.Join(pkg, "tsconfig.json"))
	file := filepath.Join(pkg, "src", "App.tsx")
	touch(t, file)

	got, err := ResolveProjectRoot(file, ws, tsMarkers, []string{"node_modules"})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if got != pkg {
		t.Errorf("got %q, want %q (node_modules_backup is not node_modules)", got, pkg)
	}
}

func TestResolveProjectRoot_SkipDirsNilHasNoEffect(t *testing.T) {
	// nil skipDirs preserves the no-skip behavior so the helper is safe to
	// call from non-TS families that don't want filtering.
	ws := t.TempDir()
	depFile := filepath.Join(ws, "node_modules", "lodash", "index.js")
	touch(t, filepath.Join(ws, "node_modules", "lodash", "package.json"))
	touch(t, depFile)

	got, err := ResolveProjectRoot(depFile, ws, tsMarkers, nil)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	wantDepRoot := filepath.Join(ws, "node_modules", "lodash")
	if got != wantDepRoot {
		t.Errorf("with nil skipDirs got %q, want %q (no skipping)", got, wantDepRoot)
	}
}

// Sanity: pathContains is load-bearing for the boundary guard.
func TestPathContains(t *testing.T) {
	sep := string(filepath.Separator)
	cases := []struct {
		parent, child string
		want          bool
	}{
		{"/a/b", "/a/b", true},
		{"/a/b", "/a/b/c", true},
		{"/a/b", "/a/bc", false}, // prefix collision must be false
		{"/a/b", "/a", false},
		{strings.TrimRight("/a/b/", sep), "/a/b/c", true},
		// Empty-input guard: an unset workspace must not be classified as
		// containing every absolute path. Without this guard the crash-
		// recovery checks in manager.go would resurrect servers after
		// SetWorkspaceRoot("").
		{"", "/a/b", false},
		{"/a/b", "", false},
		{"", "", false},
	}
	for _, tc := range cases {
		if got := pathContains(tc.parent, tc.child); got != tc.want {
			t.Errorf("pathContains(%q, %q) = %v, want %v", tc.parent, tc.child, got, tc.want)
		}
	}
}

func TestResolveSavedOverrides(t *testing.T) {
	root := t.TempDir()
	in := map[string]string{
		".": "pyRoot", "services/api": "py", "services/other": "",
		"./services/web": "py2", "services/web2/": "py2", "a/../services/web3": "py2",
		"": "py2", "../x": "py2", "/abs": "py2",
	}
	if runtime.GOOS == "windows" {
		in["C:a"], in["NUL"], in["\\a"] = "py2", "py2", "py2"
	}
	want := map[string]string{root: "pyRoot", filepath.Join(root, "services", "api"): "py"}
	got := resolveSavedOverrides(root, in)
	if len(got) != len(want) {
		t.Fatalf("got %v, want %v", got, want)
	}
	for k, v := range want {
		if got[k] != v {
			t.Errorf("got[%q] = %q, want %q", k, got[k], v)
		}
	}

	// "." decodes to the root string itself, the runtime key of the folder. A
	// joined "." is not always that string: on Windows a bare share root gains
	// a trailing separator.
	roots := []string{root}
	if runtime.GOOS == "windows" {
		roots = append(roots, `\\host\share`)
	}
	for _, r := range roots {
		got := resolveSavedOverrides(r, map[string]string{".": "py"})
		if len(got) != 1 || got[r] != "py" {
			t.Errorf("resolveSavedOverrides(%q, {\".\": py}) = %v, want exactly {%q: py}", r, got, r)
		}
	}
}

func TestProjectKey(t *testing.T) {
	root := t.TempDir()
	app := filepath.Join(root, "app")
	cases := []struct {
		name, ws, proj, key string
		err                 error
		anyErr              bool
	}{
		{name: "root", ws: root, proj: root, key: "."},
		{name: "nested", ws: root, proj: filepath.Join(root, "a", "b"), key: "a/b"},
		{name: "trailing sep", ws: root, proj: filepath.Join(root, "a") + string(filepath.Separator), key: "a"},
		{name: "sibling prefix", ws: app, proj: filepath.Join(root, "app-worker"), err: ErrPathOutsideWorkspace},
		{name: "outside", ws: app, proj: root, err: ErrPathOutsideWorkspace},
		{name: "empty root", ws: "", proj: root, anyErr: true},
		{name: "empty project", ws: root, proj: "", anyErr: true},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			key, abs, err := ProjectKey(c.ws, c.proj)
			switch {
			case c.anyErr:
				if err == nil || errors.Is(err, ErrPathOutsideWorkspace) {
					t.Fatalf("err = %v, want a non-outside error", err)
				}
			case c.err != nil:
				if !errors.Is(err, c.err) {
					t.Fatalf("err = %v, want %v", err, c.err)
				}
			default:
				if err != nil || key != c.key {
					t.Fatalf("key = %q err = %v, want %q", key, err, c.key)
				}
				if want, _ := absClean(c.proj); abs != want {
					t.Errorf("abs = %q, want %q", abs, want)
				}
			}
		})
	}
}

func TestSameDir(t *testing.T) {
	sep := string(filepath.Separator)
	a := sep + "a"
	cases := []struct {
		a, b string
		want bool
	}{
		{a, a, true},
		{a, a + sep, true},
		{a + sep, a, true},
		{a, sep + "b", false},
		{a, a + sep + "b", false},
		{sep, "", false},
		{"", sep, false},
		{"", "", false},
	}
	for _, c := range cases {
		if got := sameDir(c.a, c.b); got != c.want {
			t.Errorf("sameDir(%q, %q) = %v, want %v", c.a, c.b, got, c.want)
		}
	}
}

// returnsWithin fails the test if f is still running after d, so a hang
// fails the test instead of stalling the suite.
func returnsWithin(t *testing.T, d time.Duration, f func()) {
	t.Helper()
	done := make(chan struct{})
	go func() {
		defer close(done)
		f()
	}()
	select {
	case <-done:
	case <-time.After(d):
		t.Fatalf("still running after %v", d)
	}
}

// A bare Windows share root is `\\host\share` once cleaned but
// `\\host\share\` as the Dir of a file in it, and filepath.Rel between the
// two spellings never returns. The folder must get one spelling: the root's.
func TestBareShareRoot(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("UNC share roots exist only on Windows")
	}
	const share = `\\host\share`

	// Either argument may carry the trailing separator.
	for _, c := range []struct{ ws, proj string }{{share, share + `\`}, {share + `\`, share}} {
		var key, abs string
		var err error
		returnsWithin(t, 2*time.Second, func() { key, abs, err = ProjectKey(c.ws, c.proj) })
		if want, _ := absClean(c.ws); err != nil || key != "." || abs != want {
			t.Errorf("ProjectKey(%q, %q) = %q, %q, %v; want \".\", %q, nil", c.ws, c.proj, key, abs, err, want)
		}
	}

	// Windows refuses a name with a NUL byte before any system call, so this
	// marker is never found and never sends a lookup to the fake host. The
	// walk still runs its root comparison and skip-segment check.
	var root string
	var err error
	returnsWithin(t, 2*time.Second, func() {
		root, err = ResolveProjectRoot(share+`\main.py`, share, []string{"marker\x00"}, []string{"node_modules"})
	})
	if err != nil || root != share {
		t.Errorf("ResolveProjectRoot = %q, %v; want %q", root, err, share)
	}
}
