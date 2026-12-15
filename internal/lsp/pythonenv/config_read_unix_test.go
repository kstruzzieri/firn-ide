//go:build darwin || linux

package pythonenv

import (
	"context"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"

	"firn/internal/filesystem"
)

func pythonDeps() Deps {
	deps := OSDeps()
	deps.Getenv = func(string) string { return "" }
	deps.LookPath = func(string) (string, error) { return "", os.ErrNotExist }
	return deps
}

// A monorepo may share one config through a link, and the language server reads
// it through that link, so Firn has to see the same file.
func TestDetectReadsConfigLinkedFromOutsideTheProject(t *testing.T) {
	base := t.TempDir()
	root := filepath.Join(base, "repo", "service")
	if err := os.MkdirAll(root, 0o755); err != nil {
		t.Fatal(err)
	}
	shared := filepath.Join(base, "pyproject.toml")
	if err := os.WriteFile(shared, []byte("[project]\nrequires-python = \">=3.11\"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(shared, filepath.Join(root, "pyproject.toml")); err != nil {
		t.Fatal(err)
	}
	if env := Detect(root, pythonDeps()); env.PythonVersion != "3.11" {
		t.Errorf("PythonVersion = %q, want 3.11", env.PythonVersion)
	}
}

func TestDetectionDoesNotBlockOnPipedConfig(t *testing.T) {
	for _, name := range []string{".python-version", "pyrightconfig.json", "pyproject.toml"} {
		t.Run(name, func(t *testing.T) {
			root := t.TempDir()
			if err := syscall.Mkfifo(filepath.Join(root, name), 0o600); err != nil {
				t.Fatal(err)
			}
			done := make(chan struct{})
			go func() {
				defer close(done)
				Detect(root, pythonDeps())
				DiscoverInterpreter(context.Background(), root, func(context.Context, string, ...string) (string, error) {
					return "", os.ErrNotExist
				})
			}()
			select {
			case <-done:
			case <-time.After(10 * time.Second):
				t.Fatal("detection is still blocked")
			}
		})
	}
}

func TestDetectIgnoresConfigOverTheLimit(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, "pyproject.toml")
	if err := os.WriteFile(path, []byte("requires-python = \">=3.11\"\n[tool.uv]\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if env := Detect(root, pythonDeps()); env.PythonVersion != "3.11" || !hasUVMarker(root) {
		t.Fatalf("PythonVersion = %q, uv marker %v; want 3.11, true", env.PythonVersion, hasUVMarker(root))
	}
	if err := os.Truncate(path, filesystem.RepoFileLimit+1); err != nil {
		t.Fatal(err)
	}
	if env := Detect(root, pythonDeps()); env.PythonVersion != "" || hasUVMarker(root) {
		t.Errorf("PythonVersion = %q, uv marker %v; want none", env.PythonVersion, hasUVMarker(root))
	}
}
