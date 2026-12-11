package git

import (
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

// The guard in this file keeps every git process Firn starts on the host
// inside hostGitCommand (#605), so each one carries the
// safe.bareRepository=explicit prefix. It flags any string literal in
// production Go code that names the git binary ("git", "/usr/bin/git",
// "git.exe") outside that one function. A literal is how a launch names its
// program, whether it is exec.Command("git", ...), exec.LookPath("git") whose
// result is started later, or a constant handed to a library.
//
// Its limits: it reads Firn's own source, not dependencies, and it does not
// read shell command strings ("sh -c 'git status'"), because error text such
// as "git included an unchecked copy source, ..." also starts with the word.

const (
	gitLaunchSeamFile = "internal/git/command.go"
	gitLaunchSeamFunc = "hostGitCommand"
	gitLaunchScanRoot = "../.."
)

// gitLaunchScanSkipDirs are skipped at any depth; the React app in the
// top-level frontend folder is skipped by path, so a Go package that happens
// to be named frontend is still read.
var gitLaunchScanSkipDirs = map[string]bool{
	".git":         true,
	"node_modules": true,
	".claude":      true,
	".superpowers": true,
	"testdata":     true,
}

// namesGitBinary reports whether a string literal's value names the git
// executable: its last path element, with any ".exe" removed, is "git" in
// any letter case (Windows resolves names case-insensitively).
func namesGitBinary(value string) bool {
	base := strings.ToLower(path.Base(strings.ReplaceAll(value, `\`, "/")))
	return strings.TrimSuffix(base, ".exe") == "git"
}

func isGitLaunchSeam(relPath string, fn *ast.FuncDecl) bool {
	return relPath == gitLaunchSeamFile && fn.Recv == nil && fn.Name.Name == gitLaunchSeamFunc
}

// scanGitBinaryLiterals returns how many git-binary literals sit inside the
// seam and a violation for each one anywhere else in file. relPath is
// slash-separated and relative to the repository root.
func scanGitBinaryLiterals(fset *token.FileSet, relPath string, file *ast.File) (int, []string) {
	allowed := 0
	var violations []string
	for _, decl := range file.Decls {
		if gen, ok := decl.(*ast.GenDecl); ok && gen.Tok == token.IMPORT {
			continue // An import path such as "firn/internal/git" starts nothing.
		}
		inSeam := false
		if fn, ok := decl.(*ast.FuncDecl); ok {
			inSeam = isGitLaunchSeam(relPath, fn)
		}
		ast.Inspect(decl, func(node ast.Node) bool {
			lit, ok := node.(*ast.BasicLit)
			if !ok || lit.Kind != token.STRING {
				return true
			}
			value, err := strconv.Unquote(lit.Value)
			if err != nil || !namesGitBinary(value) {
				return true
			}
			if inSeam {
				allowed++
				return true
			}
			violations = append(violations, fmt.Sprintf(
				"%s: %s names the git binary outside %s in %s; start git through %s",
				fset.Position(lit.Pos()), lit.Value, gitLaunchSeamFunc, gitLaunchSeamFile, gitLaunchSeamFunc))
			return true
		})
	}
	return allowed, violations
}

func TestGitLaunchGuardFlagsGitOutsideTheHelper(t *testing.T) {
	t.Parallel()

	bypasses := map[string]struct {
		path string
		body string
	}{
		"exec.Command":            {"internal/search/runner.go", `func f() { exec.Command("git", "status") }`},
		"exec.CommandContext":     {"app.go", `func f(ctx context.Context) { exec.CommandContext(ctx, "git") }`},
		"LookPath handed on":      {"internal/git/service.go", `func f() { p, _ := exec.LookPath("git"); exec.Command(p) }`},
		"package-level constant":  {"internal/git/command.go", `const bin = "git"`},
		"absolute Unix path":      {"internal/lsp/registry.go", `func f() { exec.Command("/usr/bin/git") }`},
		"Windows path":            {"app.go", "func f() { exec.Command(`C:\\Program Files\\Git\\cmd\\Git.EXE`) }"},
		"helper name, wrong file": {"internal/git/service.go", `func hostGitCommand() { exec.Command("git") }`},
		"helper name as a method": {"internal/git/command.go", `func (s *Service) hostGitCommand() { exec.Command("git") }`},
	}

	for name, tc := range bypasses {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			source := "package x\nimport (\n\"context\"\n\"os/exec\"\n)\nvar _ context.Context\nvar _ = exec.Command\n" + tc.body
			fset := token.NewFileSet()
			file, err := parser.ParseFile(fset, tc.path, source, 0)
			if err != nil {
				t.Fatalf("parser.ParseFile(bypass fixture) error = %v, want nil", err)
			}
			allowed, violations := scanGitBinaryLiterals(fset, tc.path, file)
			if allowed != 0 || len(violations) != 1 {
				t.Errorf("scanGitBinaryLiterals(%s) = %d allowed, %d violations %v; want 0 allowed, 1 violation", tc.path, allowed, len(violations), violations)
			}
		})
	}
}

func TestGitLaunchGuardIgnoresTextThatOnlyMentionsGit(t *testing.T) {
	t.Parallel()

	source := "package x\nimport (\n\"fmt\"\ngitpkg \"firn/internal/git\"\n)\nvar _ gitpkg.Service\n" +
		"type T struct{ Dir string `json:\"git\"` }\n" +
		`func f(args []string, msg string) error { _ = ".git"; _ = "gitignore"; return fmt.Errorf("git %s: %s", args[0], msg) }`
	fset := token.NewFileSet()
	file, err := parser.ParseFile(fset, "internal/git/service.go", source, 0)
	if err != nil {
		t.Fatalf("parser.ParseFile(fixture) error = %v, want nil", err)
	}
	if allowed, violations := scanGitBinaryLiterals(fset, "internal/git/service.go", file); allowed != 0 || len(violations) != 0 {
		t.Errorf("scanGitBinaryLiterals(text mentioning git) = %d allowed, violations %v; want none", allowed, violations)
	}
}

func TestOnlyHostGitCommandNamesTheGitBinary(t *testing.T) {
	t.Parallel()

	fset := token.NewFileSet()
	allowed := 0
	var violations []string
	err := filepath.WalkDir(gitLaunchScanRoot, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			if p != gitLaunchScanRoot && (gitLaunchScanSkipDirs[d.Name()] || p == filepath.Join(gitLaunchScanRoot, "frontend")) {
				return filepath.SkipDir
			}
			return nil
		}
		if !strings.HasSuffix(p, ".go") || strings.HasSuffix(p, "_test.go") {
			return nil
		}
		rel, err := filepath.Rel(gitLaunchScanRoot, p)
		if err != nil {
			return err
		}
		file, err := parser.ParseFile(fset, p, nil, 0)
		if err != nil {
			violations = append(violations, fmt.Sprintf("%s: parse error: %v", p, err))
			return nil
		}
		fileAllowed, fileViolations := scanGitBinaryLiterals(fset, filepath.ToSlash(rel), file)
		allowed += fileAllowed
		violations = append(violations, fileViolations...)
		return nil
	})
	if err != nil {
		t.Fatalf("walk repository for production .go files: %v", err)
	}

	if allowed == 0 {
		violations = append(violations, fmt.Sprintf("guard found no git-binary literal inside %s in %s", gitLaunchSeamFunc, gitLaunchSeamFile))
	}
	if len(violations) > 0 {
		t.Fatalf("git launches outside the safe.bareRepository helper:\n%s", strings.Join(violations, "\n"))
	}
}
