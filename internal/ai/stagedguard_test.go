package ai

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"firn/internal/filesystem"
)

func newStagedGuardService(t *testing.T) *Service {
	t.Helper()
	svc := NewService(context.Background(), filesystem.NewOS(), "", nil, "")
	svc.credStore = newFakeCredentialStore()
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if err := svc.Close(ctx); err != nil {
			t.Errorf("Close: %v", err)
		}
	})
	return svc
}

// stagedConfig is a config Golem chat can run: commit generation refuses one
// it cannot (#491).
const stagedConfig = `{
  "providers": {"local": {"base_url": "http://127.0.0.1:1", "api_format": "openai-compat"}},
  "models": {"agent-m": {"name": "wire-model", "provider": "local", "type": "dense", "capabilities": ["chat", "stream", "tool_call"]}},
  "defaults": {"agent": "agent-m"}
}`

// outsideConfig points GO_LLM_CONFIG at a config file outside every
// repository under test.
func outsideConfig(t *testing.T) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "models.json")
	writeFile(t, path, stagedConfig)
	t.Setenv("GO_LLM_CONFIG", path)
}

func bindStaged(t *testing.T, svc *Service, root string) {
	t.Helper()
	if _, _, err := svc.BindRepository(root); err != nil {
		t.Fatalf("BindRepository: %v", err)
	}
}

func assertDenied(t *testing.T, guard func(string, bool) error, paths ...string) {
	t.Helper()
	for _, path := range paths {
		if err := guard(path, false); err == nil {
			t.Errorf("guard(%q) = nil, want denied", path)
		}
	}
}

func assertAllowed(t *testing.T, guard func(string, bool) error, paths ...string) {
	t.Helper()
	for _, path := range paths {
		if err := guard(path, false); err != nil {
			t.Errorf("guard(%q) = %v, want allowed", path, err)
		}
	}
}

// StagedScope is the bound repository's own chat policy: the floor, the
// manifest rules read now (no watcher event needed), and the go-llm config
// source as discovery finds it now (#384), beside the Golem model chat has
// loaded (#491).
func TestStagedScope_AppliesTheBoundChatPolicy(t *testing.T) {
	outsideConfig(t) // the configuration chat loads
	root := t.TempDir()
	svc := newStagedGuardService(t)
	bindStaged(t, svc, root)
	svc.snapshotOrBuild()
	config := filepath.Join(root, "models.json")
	writeFile(t, config, stagedConfig)
	t.Setenv("GO_LLM_CONFIG", config) // what discovery finds now
	writeFile(t, filepath.Join(root, "ai-kit.yaml"), "sensitive_paths:\n  - fixtures/private/**\n")

	scope, err := svc.StagedScope(root)

	if err != nil {
		t.Fatalf("StagedScope: %v", err)
	}
	t.Cleanup(scope.Release)
	if model, err := scope.Model(context.Background()); err != nil || model.target.model.Name != "wire-model" {
		t.Errorf("model = (%+v, %v), want the loaded configuration's", model, err)
	}
	assertDenied(t, scope.Guard, ".env", "keys/deploy.pem", "fixtures/private/customers.csv", "models.json")
	assertAllowed(t, scope.Guard, "main.go", "fixtures/public/data.csv")
	for _, path := range []string{".env", "fixtures/private/customers.csv"} {
		if !scope.Protected(path) {
			t.Errorf("Protected(%q) = false, want true", path)
		}
	}
	if scope.Protected("main.go") {
		t.Error("Protected(main.go) = true, want false")
	}
}

func TestStagedScope_NoBindingIsAnError(t *testing.T) {
	outsideConfig(t)
	svc := newStagedGuardService(t)

	if _, err := svc.StagedScope(t.TempDir()); !errors.Is(err, errPolicyDetached) {
		t.Fatalf("StagedScope without a bound repository = %v, want errPolicyDetached", err)
	}
}

func TestStagedScope_IssuedGuardDeniesAfterUnbindOrSwitch(t *testing.T) {
	outsideConfig(t)
	svc := newStagedGuardService(t)
	root := t.TempDir()
	bindStaged(t, svc, root)
	scope, err := svc.StagedScope(root)
	if err != nil {
		t.Fatalf("StagedScope: %v", err)
	}
	assertAllowed(t, scope.Guard, "main.go")

	bindStaged(t, svc, t.TempDir())
	assertDenied(t, scope.Guard, "main.go")

	bindStaged(t, svc, root)
	scope, err = svc.StagedScope(root)
	if err != nil {
		t.Fatalf("StagedScope after rebind: %v", err)
	}
	svc.UnbindRepository()
	assertDenied(t, scope.Guard, "main.go")
}

// The bound repository may sit below or above the git top level. Paths are
// mapped onto the bound root, and a staged path outside it is denied, because
// chat cannot see it either.
func TestStagedScope_MapsGitTopLevelOntoBoundRoot(t *testing.T) {
	outsideConfig(t)
	t.Run("bound below the top level", func(t *testing.T) {
		top := t.TempDir()
		bound := filepath.Join(top, "app")
		writeFile(t, filepath.Join(bound, "ai-kit.yaml"), "sensitive_paths:\n  - private/**\n")
		svc := newStagedGuardService(t)
		bindStaged(t, svc, bound)

		scope, err := svc.StagedScope(top)

		if err != nil {
			t.Fatalf("StagedScope: %v", err)
		}
		assertAllowed(t, scope.Guard, "app/main.go")
		assertDenied(t, scope.Guard, "app/private/data.csv", "other/main.go", "README.md")
		// Outside the open project is withheld, but only a path the immutable
		// floor names is protected there, and so a copy source; the
		// manifest's rules describe the project alone.
		for path, want := range map[string]bool{
			"app/private/data.csv": true,
			".env":                 true,
			"certs/server.key":     true,
			"other/main.go":        false,
			"README.md":            false,
			"private/data.csv":     false,
		} {
			if got := scope.Protected(path); got != want {
				t.Errorf("Protected(%q) = %v, want %v", path, got, want)
			}
		}
	})
	t.Run("bound above the top level", func(t *testing.T) {
		bound := t.TempDir()
		top := filepath.Join(bound, "repo")
		if err := os.MkdirAll(top, 0o755); err != nil {
			t.Fatal(err)
		}
		writeFile(t, filepath.Join(bound, "ai-kit.yaml"), "sensitive_paths:\n  - repo/private/**\n")
		svc := newStagedGuardService(t)
		bindStaged(t, svc, bound)

		scope, err := svc.StagedScope(top)

		if err != nil {
			t.Fatalf("StagedScope: %v", err)
		}
		assertAllowed(t, scope.Guard, "main.go")
		assertDenied(t, scope.Guard, "private/data.csv", ".env")
	})
}

// The guard says when a path is denied only for lying outside the open
// folder, so the Git panel can tell that apart from Golem's file access rules
// (#513). Outside the folder the rules still protect what Protected names
// there, the floor and the config source, so such a path is theirs.
func TestStagedScope_GuardNamesPathsOutsideTheOpenFolder(t *testing.T) {
	top := t.TempDir()
	bound := filepath.Join(top, "app")
	writeFile(t, filepath.Join(bound, "ai-kit.yaml"), "sensitive_paths:\n  - private/**\n")
	config := filepath.Join(top, "models.json")
	writeFile(t, config, stagedConfig)
	t.Setenv("GO_LLM_CONFIG", config)
	svc := newStagedGuardService(t)
	bindStaged(t, svc, bound)

	scope, err := svc.StagedScope(top)

	if err != nil {
		t.Fatalf("StagedScope: %v", err)
	}
	for path, outside := range map[string]bool{
		"other/main.go":        true,
		"README.md":            true,
		"private/data.csv":     true, // the manifest describes the open folder alone
		".env":                 false,
		"certs/server.key":     false,
		"models.json":          false,
		"app/private/data.csv": false,
		"app/.env":             false,
	} {
		err := scope.Guard(path, false)
		if err == nil {
			t.Errorf("guard(%q) = nil, want denied", path)
			continue
		}
		if got := errors.Is(err, ErrOutsideProject); got != outside {
			t.Errorf("guard(%q) = %v; outside the open folder = %v, want %v", path, err, got, outside)
		}
	}
}

func TestStagedScope_UnresolvableConfigIsAnError(t *testing.T) {
	outsideConfig(t)
	svc := newStagedGuardService(t)
	root := t.TempDir()
	bindStaged(t, svc, root)
	t.Setenv("GO_LLM_CONFIG", t.TempDir()) // a directory, not a config file

	_, err := svc.StagedScope(root)

	if !errors.Is(err, ErrAgentConfigInvalid) {
		t.Fatalf("StagedScope error = %v, want ErrAgentConfigInvalid", err)
	}
}

func TestStagedScope_ClosedServiceIsAnError(t *testing.T) {
	outsideConfig(t)
	svc := NewService(context.Background(), filesystem.NewOS(), "", nil, "")
	svc.credStore = newFakeCredentialStore()
	root := t.TempDir()
	bindStaged(t, svc, root)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := svc.Close(ctx); err != nil {
		t.Fatalf("Close: %v", err)
	}

	if _, err := svc.StagedScope(root); !errors.Is(err, errServiceClosing) {
		t.Fatalf("StagedScope on a closed service = %v, want errServiceClosing", err)
	}
}

// On a case-insensitive filesystem a project opened through a differently
// cased path is the same directory git reports, so paths map one to one.
func TestStagedScope_SameDirectoryInAnotherCaseMapsDirectly(t *testing.T) {
	outsideConfig(t)
	top := filepath.Join(t.TempDir(), "Repo")
	if err := os.MkdirAll(top, 0o755); err != nil {
		t.Fatal(err)
	}
	lower := filepath.Join(filepath.Dir(top), "repo")
	if _, err := os.Stat(lower); err != nil {
		t.Skip("case-sensitive filesystem")
	}
	svc := newStagedGuardService(t)
	bindStaged(t, svc, lower)

	scope, err := svc.StagedScope(top)

	if err != nil {
		t.Fatalf("StagedScope: %v", err)
	}
	assertAllowed(t, scope.Guard, "main.go")
	assertDenied(t, scope.Guard, ".env")
}

// With a subfolder open, the go-llm config source outside it, and any hard
// link to it, is still a protected copy source: a staged copy of models.json
// would carry its API keys.
func TestStagedScope_ConfigSourceOutsideProjectIsProtected(t *testing.T) {
	top := t.TempDir()
	bound := filepath.Join(top, "app")
	if err := os.MkdirAll(bound, 0o755); err != nil {
		t.Fatal(err)
	}
	config := filepath.Join(top, "models.json")
	writeFile(t, config, stagedConfig)
	if err := os.Link(config, filepath.Join(top, "alias.json")); err != nil {
		t.Fatal(err)
	}
	t.Setenv("GO_LLM_CONFIG", config)
	svc := newStagedGuardService(t)
	bindStaged(t, svc, bound)

	scope, err := svc.StagedScope(top)

	if err != nil {
		t.Fatalf("StagedScope: %v", err)
	}
	for path, want := range map[string]bool{"models.json": true, "alias.json": true, "README.md": false} {
		if got := scope.Protected(path); got != want {
			t.Errorf("Protected(%q) = %v, want %v", path, got, want)
		}
	}
}

// On a case-insensitive filesystem the config may be named in another case
// than git reports; identity still matches it.
func TestStagedScope_ConfigSourceInAnotherCaseIsProtected(t *testing.T) {
	top := t.TempDir()
	bound := filepath.Join(top, "app")
	if err := os.MkdirAll(bound, 0o755); err != nil {
		t.Fatal(err)
	}
	writeFile(t, filepath.Join(top, "models.json"), stagedConfig)
	variant := filepath.Join(top, "MODELS.json")
	if _, err := os.Stat(variant); err != nil {
		t.Skip("case-sensitive filesystem")
	}
	t.Setenv("GO_LLM_CONFIG", variant)
	svc := newStagedGuardService(t)
	bindStaged(t, svc, bound)

	scope, err := svc.StagedScope(top)

	if err != nil {
		t.Fatalf("StagedScope: %v", err)
	}
	if !scope.Protected("models.json") {
		t.Error("Protected(models.json) = false for a config named MODELS.json, want true")
	}
}

// On a case-insensitive filesystem a project opened at a subfolder through
// another case still maps git's paths inside it: the subfolder is found by
// identity and spelled as git reports it.
func TestStagedScope_SubfolderInAnotherCaseMapsByIdentity(t *testing.T) {
	outsideConfig(t)
	top := t.TempDir()
	if err := os.MkdirAll(filepath.Join(top, "app"), 0o755); err != nil {
		t.Fatal(err)
	}
	opened := filepath.Join(top, "APP")
	if _, err := os.Stat(opened); err != nil {
		t.Skip("case-sensitive filesystem")
	}
	svc := newStagedGuardService(t)
	bindStaged(t, svc, opened)

	scope, err := svc.StagedScope(top)

	if err != nil {
		t.Fatalf("StagedScope: %v", err)
	}
	assertAllowed(t, scope.Guard, "app/main.go")
	assertDenied(t, scope.Guard, "app/.env", "README.md", "other/main.go")
	if !scope.Protected("app/.env") || scope.Protected("app/main.go") {
		t.Error("Protected must follow the policy inside the subfolder")
	}
}

// The configuration chat has loaded may no longer be the one discovery finds
// now (a repointed GO_LLM_CONFIG or symlink). Outside the open subfolder both
// are protected as copy sources, hard-link aliases included (#491).
func TestStagedScope_LoadedAndDiscoveredSourcesAreBothProtected(t *testing.T) {
	top := t.TempDir()
	bound := filepath.Join(top, "app")
	if err := os.MkdirAll(bound, 0o755); err != nil {
		t.Fatal(err)
	}
	loaded := filepath.Join(top, "loaded.json")
	writeFile(t, loaded, stagedConfig)
	if err := os.Link(loaded, filepath.Join(top, "loaded-alias.json")); err != nil {
		t.Fatal(err)
	}
	t.Setenv("GO_LLM_CONFIG", loaded)
	svc := newStagedGuardService(t)
	bindStaged(t, svc, bound)
	svc.snapshotOrBuild()
	discovered := filepath.Join(top, "discovered.json")
	writeFile(t, discovered, stagedConfig)
	t.Setenv("GO_LLM_CONFIG", discovered)

	scope, err := svc.StagedScope(top)

	if err != nil {
		t.Fatalf("StagedScope: %v", err)
	}
	t.Cleanup(scope.Release)
	for path, want := range map[string]bool{
		"loaded.json": true, "loaded-alias.json": true, "discovered.json": true, "README.md": false,
	} {
		if got := scope.Protected(path); got != want {
			t.Errorf("Protected(%q) = %v, want %v", path, got, want)
		}
	}
}
