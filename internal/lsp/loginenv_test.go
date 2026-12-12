package lsp

import (
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"firn/internal/loginenv/loginenvtest"
)

// loginBin is a directory only the login environment puts on PATH, as
// Homebrew's .zprofile line does, holding a stand-in for each named tool.
func loginBin(t *testing.T, tools ...string) string {
	t.Helper()
	bin := t.TempDir()
	for _, tool := range tools {
		if err := os.WriteFile(filepath.Join(bin, tool), []byte("#!/bin/sh\n"), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	loginenvtest.Start(t, 500*time.Millisecond, "PATH="+bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	return bin
}

// TestServerConfigWaitsForTheLoginEnvironment: a language server looked up
// while Firn is still resolving the login environment is the one the user's
// PATH names, not a fallback or a managed install (#562 A3).
func TestServerConfigWaitsForTheLoginEnvironment(t *testing.T) {
	bin := loginBin(t, "gopls")

	config, err := NewRegistry().ServerConfigFor("go", t.TempDir())
	if err != nil {
		t.Fatalf("ServerConfigFor: %v", err)
	}
	if want := filepath.Join(bin, "gopls"); config.Command != want {
		t.Errorf("gopls = %q, want %q from the login PATH", config.Command, want)
	}
}

// TestDoctorWaitsForTheLoginEnvironment: the interpreters the Python setup
// card offers include the one the user's PATH names.
func TestDoctorWaitsForTheLoginEnvironment(t *testing.T) {
	bin := loginBin(t, "python3")

	candidates := NewManager(nil).Doctor(t.TempDir()).Candidates

	if want := filepath.Join(bin, "python3"); !slices.Contains(candidates, want) {
		t.Errorf("candidates %q lack %q from the login PATH", candidates, want)
	}
}
