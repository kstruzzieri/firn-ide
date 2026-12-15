package workspace

import (
	"firn/internal/filesystem"
	"os"
	"path/filepath"
	"testing"
)

const reactManifest = `{"dependencies":{"react":"1"}}`

func writeManifest(t *testing.T, path, body string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
}

// linkManifest skips where the host withholds symlink creation (Windows without
// Developer Mode); see filesystem's requireSymlinks.
func linkManifest(t *testing.T, target, link string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(link), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, link); err != nil {
		t.Skipf("symlink creation is unavailable: %v", err)
	}
}

func detectedType(t *testing.T, root, relDir string) WorkspaceType {
	t.Helper()
	defs, err := DetectWorkspaces(filesystem.NewOS(), root)
	if err != nil {
		t.Fatal(err)
	}
	for _, def := range defs {
		if def.RelDir == relDir && def.Type != TypeProject {
			return def.Type
		}
	}
	t.Fatalf("no workspace at %q in %+v", relDir, defs)
	return ""
}

// The boundary is the opened folder, not the workspace the link sits in.
func TestDetectWorkspacesReadsManifestLinkedWithinRepo(t *testing.T) {
	root := t.TempDir()
	writeManifest(t, filepath.Join(root, "shared", "base.json"), reactManifest)
	linkManifest(t, filepath.Join("..", "..", "shared", "base.json"), filepath.Join(root, "packages", "web", "package.json"))

	if got := detectedType(t, root, "packages/web"); got != TypeFrontend {
		t.Errorf("type = %q, want %q", got, TypeFrontend)
	}
}

func TestDetectWorkspacesIgnoresManifestLinkedOutsideRepo(t *testing.T) {
	root, outside := t.TempDir(), t.TempDir()
	writeManifest(t, filepath.Join(outside, "base.json"), reactManifest)
	linkManifest(t, filepath.Join(outside, "base.json"), filepath.Join(root, "web", "package.json"))

	if got := detectedType(t, root, "web"); got != TypeNode {
		t.Errorf("type = %q, want %q: the outside manifest was read", got, TypeNode)
	}
}

func TestDetectWorkspacesStopsAtTheSizeLimit(t *testing.T) {
	root := t.TempDir()
	pad := func(size int) string {
		body := make([]byte, size)
		for i := range body {
			body[i] = ' '
		}
		copy(body, reactManifest)
		return string(body)
	}
	writeManifest(t, filepath.Join(root, "full", "package.json"), pad(int(filesystem.RepoFileLimit)))
	writeManifest(t, filepath.Join(root, "over", "package.json"), pad(int(filesystem.RepoFileLimit)+1))

	if got := detectedType(t, root, "full"); got != TypeFrontend {
		t.Errorf("at the limit: type = %q, want %q", got, TypeFrontend)
	}
	if got := detectedType(t, root, "over"); got != TypeNode {
		t.Errorf("over the limit: type = %q, want %q", got, TypeNode)
	}
}
