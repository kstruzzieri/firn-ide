package git

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"firn/internal/ai"
	"firn/internal/filesystem"
	"firn/internal/git/gittest"
	"firn/internal/testutil"
)

// chatPolicy wires the generator to a Golem chat service bound to dir, as the
// app does: the repository's own policy (#384: one policy for both paths) and
// the Golem model chat loads from the config GO_LLM_CONFIG names (#491). A
// scope with no model, as the hand-built scopes below have, fails generation
// before any request, so a test using one proves where GenerateStaged stopped.
func chatPolicy(t *testing.T, gen *MessageGenerator, dir string) *ai.Service {
	t.Helper()
	svc := newGolemService(t, dir)
	gen.SetScopeSource(func(root string) (StagedScope, error) {
		scope, err := svc.StagedScope(root)
		return StagedScope(scope), err
	})
	return svc
}

const mainGo = "package main\n\nfunc main() { println(\"shipped hunk\") }\n"

// providerRequest is one chat request split into the whole body and the user
// messages Firn authored (instruction plus staged-diff context). go-llm's
// static tool descriptions in the body name ".env" on their own, so file
// names are checked against the user messages and secret content against
// the whole body.
type providerRequest struct {
	body string
	user string
}

func readRequest(t *testing.T, provider *gittest.Provider) providerRequest {
	t.Helper()
	var body []byte
	select {
	case body = <-provider.Requests:
	case <-time.After(30 * time.Second):
		t.Fatal("no request reached the provider")
	}
	var decoded struct {
		Messages []struct {
			Role    string `json:"role"`
			Content string `json:"content"`
		} `json:"messages"`
	}
	if err := json.Unmarshal(body, &decoded); err != nil {
		t.Fatalf("decode provider request: %v", err)
	}
	var user strings.Builder
	for _, message := range decoded.Messages {
		if message.Role == "user" {
			user.WriteString(message.Content)
			user.WriteString("\n")
		}
	}
	return providerRequest{body: string(body), user: user.String()}
}

// assertWithheld checks that no withheld content reached the provider at all,
// that no withheld name reached the prompt Firn wrote, and that no diff header
// for a withheld name appears anywhere in the request.
func assertWithheld(t *testing.T, request providerRequest, contents []string, names []string) {
	t.Helper()
	for _, content := range contents {
		if strings.Contains(request.body, content) {
			t.Errorf("provider request contains withheld content %q", content)
		}
	}
	for _, name := range names {
		if strings.Contains(request.user, name) {
			t.Errorf("prompt names withheld path %q:\n%s", name, request.user)
		}
		for _, header := range []string{"a/" + name, "b/" + name, "from " + name, "to " + name} {
			if strings.Contains(request.body, header) {
				t.Errorf("provider request carries diff header %q", header)
			}
		}
	}
}

// denied is the Withheld list for changes Golem's file access rules deny.
func denied(paths ...string) []WithheldPath {
	withheld := make([]WithheldPath, 0, len(paths))
	for _, path := range paths {
		withheld = append(withheld, WithheldPath{Path: path})
	}
	return withheld
}

// With a subfolder of the repository open, a staged file outside it is
// reported as outside the open folder, apart from the files Golem's file
// access rules deny. The withholding itself is unchanged (#513).
func TestGenerateStaged_SubfolderOpenReportsFilesOutsideIt(t *testing.T) {
	requireGit(t)
	stage := func(t *testing.T, paths ...string) (*MessageGenerator, string) {
		t.Helper()
		dir := initRepo(t)
		writeFile(t, dir, "backend/main.go", "package main // backend-only-hunk\n")
		writeFile(t, dir, "frontend/.env", "API_TOKEN=frontend-secret\n")
		writeFile(t, dir, "frontend/app.go", mainGo)
		gitCmd(t, dir, append([]string{"add"}, paths...)...)
		open := filepath.Join(dir, "frontend")
		svc := newGolemService(t, open)
		gen := NewMessageGenerator()
		gen.SetScopeSource(func(root string) (StagedScope, error) {
			scope, err := svc.StagedScope(root)
			return StagedScope(scope), err
		})
		return gen, open
	}
	t.Run("only a file outside", func(t *testing.T) {
		provider := gittest.Start(t, "", nil) // a request would fail as unusable
		gen, open := stage(t, "backend/main.go")

		result, err := gen.GenerateStaged(ctx(), NewService(), open)

		if err != nil {
			t.Fatalf("GenerateStaged() error = %v, want no error and no request", err)
		}
		want := []WithheldPath{{Path: "backend/main.go", Outside: true}}
		if result.Message != "" || !slices.Equal(result.Withheld, want) {
			t.Errorf("result = %+v, want no message and %+v", result, want)
		}
		if got := len(provider.Requests); got != 0 {
			t.Errorf("provider received %d request(s)", got)
		}
	})
	t.Run("outside and denied beside an allowed file", func(t *testing.T) {
		provider := gittest.Start(t, "feat: frontend app", nil)
		gen, open := stage(t, "backend/main.go", "frontend/.env", "frontend/app.go")

		result, err := gen.GenerateStaged(ctx(), NewService(), open)

		if err != nil {
			t.Fatalf("GenerateStaged() error = %v", err)
		}
		want := []WithheldPath{{Path: "backend/main.go", Outside: true}, {Path: "frontend/.env"}}
		if result.Message != "feat: frontend app" || !slices.Equal(result.Withheld, want) {
			t.Errorf("result = %+v, want the message and %+v", result, want)
		}
		request := readRequest(t, provider)
		if !strings.Contains(request.user, "shipped hunk") {
			t.Errorf("prompt lacks the allowed file's hunk:\n%s", request.user)
		}
		assertWithheld(t, request, []string{"backend-only-hunk", "frontend-secret"}, []string{"backend/main.go", "frontend/.env"})
	})
}

// A rename or copy is outside the open folder only when the rules deny
// neither side; every side is asked, whichever is denied first (#513).
func TestPartitionStaged_ReportsWhyEachChangeIsWithheld(t *testing.T) {
	guard := func(path string, _ bool) error {
		switch {
		case strings.Contains(path, ".env"):
			return errors.New("denied by the rules")
		case strings.HasPrefix(path, "backend/"):
			return ai.ErrOutsideProject
		}
		return nil
	}
	changes := []StagedChange{
		{Status: 'A', Path: "frontend/app.go"},
		{Status: 'A', Path: "backend/main.go"},
		{Status: 'A', Path: "frontend/.env"},
		{Status: 'R', OldPath: "backend/util.go", Path: "frontend/util.go"},
		{Status: 'R', OldPath: "backend/a.go", Path: "backend/b.go"},
		{Status: 'R', OldPath: "frontend/.env.old", Path: "backend/settings.txt"},
		// The denied side asked first, the outside side last.
		{Status: 'R', OldPath: "backend/old.txt", Path: "frontend/.env.local"},
		{Status: 'C', OldPath: "backend/settings.txt", Path: "frontend/.env"},
	}

	allowed, withheld, _ := partitionStaged(changes, guard)

	want := []WithheldPath{
		{Path: "backend/main.go", Outside: true},
		{Path: "frontend/.env"},
		{Path: "backend/util.go -> frontend/util.go", Outside: true},
		{Path: "backend/a.go -> backend/b.go", Outside: true},
		{Path: "frontend/.env.old -> backend/settings.txt"},
		{Path: "backend/old.txt -> frontend/.env.local"},
		{Path: "backend/settings.txt -> frontend/.env"},
	}
	if !slices.Equal(withheld, want) {
		t.Errorf("withheld = %+v\nwant %+v", withheld, want)
	}
	if !slices.Equal(allowed, []string{"frontend/app.go"}) {
		t.Errorf("allowed = %q, want [frontend/app.go]", allowed)
	}
}

func TestGenerateStaged_WithholdsFloorDeniedPath(t *testing.T) {
	requireGit(t)
	dir := initRepo(t)
	writeFile(t, dir, ".env", "API_TOKEN=hunter2-must-not-leave\n")
	writeFile(t, dir, "main.go", mainGo)
	gitCmd(t, dir, "add", ".env", "main.go")
	provider := gittest.Start(t, "feat: add main", nil)
	gen := NewMessageGenerator()
	chatPolicy(t, gen, dir)

	result, err := gen.GenerateStaged(ctx(), NewService(), dir)

	if err != nil {
		t.Fatalf("GenerateStaged() error = %v", err)
	}
	if result.Message != "feat: add main" {
		t.Errorf("Message = %q", result.Message)
	}
	if !slices.Equal(result.Withheld, denied(".env")) {
		t.Errorf("Withheld = %+v, want [.env]", result.Withheld)
	}
	request := readRequest(t, provider)
	if !strings.Contains(request.user, "shipped hunk") {
		t.Errorf("prompt lacks the allowed file's hunk:\n%s", request.user)
	}
	assertWithheld(t, request, []string{"hunter2", "API_TOKEN"}, []string{".env"})
	if !strings.Contains(request.user, "1 staged file was withheld") {
		t.Errorf("prompt does not say one file was withheld:\n%s", request.user)
	}
}

func TestGenerateStaged_HonorsManifestRule(t *testing.T) {
	requireGit(t)
	dir := initRepo(t)
	writeFile(t, dir, "ai-kit.yaml", "sensitive_paths:\n  - fixtures/private/**\n")
	writeFile(t, dir, "fixtures/private/customers.csv", "alice@example.test,hidden-row\n")
	writeFile(t, dir, "main.go", mainGo)
	gitCmd(t, dir, "add", "fixtures", "main.go") // the manifest stays unstaged: it names the path
	provider := gittest.Start(t, "feat: add main", nil)
	gen := NewMessageGenerator()
	chatPolicy(t, gen, dir)

	result, err := gen.GenerateStaged(ctx(), NewService(), dir)

	if err != nil {
		t.Fatalf("GenerateStaged() error = %v", err)
	}
	if !slices.Equal(result.Withheld, denied("fixtures/private/customers.csv")) {
		t.Errorf("Withheld = %+v", result.Withheld)
	}
	request := readRequest(t, provider)
	if !strings.Contains(request.user, "shipped hunk") {
		t.Errorf("prompt lacks the allowed file's hunk:\n%s", request.user)
	}
	assertWithheld(t, request, []string{"hidden-row"}, []string{"customers.csv", "fixtures/private"})
}

func TestGenerateStaged_WithholdsRenameTouchingProtectedPath(t *testing.T) {
	requireGit(t)
	t.Run("from protected", func(t *testing.T) {
		dir := initRepo(t)
		writeFile(t, dir, ".env", "API_TOKEN=hunter2-must-not-leave\n")
		gitCmd(t, dir, "add", ".env")
		gitCmd(t, dir, "commit", "-m", "add env")
		gitCmd(t, dir, "config", "diff.renames", "false") // detection must not depend on config
		gitCmd(t, dir, "mv", ".env", "config.txt")
		writeFile(t, dir, "main.go", mainGo)
		gitCmd(t, dir, "add", "main.go")
		provider := gittest.Start(t, "feat: add main", nil)
		gen := NewMessageGenerator()
		chatPolicy(t, gen, dir)

		result, err := gen.GenerateStaged(ctx(), NewService(), dir)

		if err != nil {
			t.Fatalf("GenerateStaged() error = %v", err)
		}
		if !slices.Equal(result.Withheld, denied(".env -> config.txt")) {
			t.Errorf("Withheld = %+v", result.Withheld)
		}
		request := readRequest(t, provider)
		if !strings.Contains(request.user, "shipped hunk") {
			t.Errorf("prompt lacks the allowed file's hunk:\n%s", request.user)
		}
		assertWithheld(t, request, []string{"hunter2"}, []string{".env", "config.txt"})
	})
	t.Run("to protected", func(t *testing.T) {
		dir := initRepo(t)
		writeFile(t, dir, "notes.txt", "plain note\n")
		gitCmd(t, dir, "add", "notes.txt")
		gitCmd(t, dir, "commit", "-m", "add notes")
		if err := os.MkdirAll(filepath.Join(dir, "secrets"), 0o755); err != nil {
			t.Fatal(err)
		}
		gitCmd(t, dir, "mv", "notes.txt", "secrets/notes.txt")
		writeFile(t, dir, "main.go", mainGo)
		gitCmd(t, dir, "add", "main.go")
		provider := gittest.Start(t, "feat: add main", nil)
		gen := NewMessageGenerator()
		chatPolicy(t, gen, dir)

		result, err := gen.GenerateStaged(ctx(), NewService(), dir)

		if err != nil {
			t.Fatalf("GenerateStaged() error = %v", err)
		}
		if !slices.Equal(result.Withheld, denied("notes.txt -> secrets/notes.txt")) {
			t.Errorf("Withheld = %+v", result.Withheld)
		}
		request := readRequest(t, provider)
		assertWithheld(t, request, []string{"plain note"}, []string{"notes.txt", "secrets"})
	})
}

func TestGenerateStaged_AllowedRenameKeepsBothSides(t *testing.T) {
	requireGit(t)
	dir := initRepo(t)
	gitCmd(t, dir, "config", "diff.renames", "false")
	if err := os.MkdirAll(filepath.Join(dir, "docs"), 0o755); err != nil {
		t.Fatal(err)
	}
	gitCmd(t, dir, "mv", "README.md", "docs/README.md")
	provider := gittest.Start(t, "docs: move readme", nil)
	gen := NewMessageGenerator()
	chatPolicy(t, gen, dir)

	result, err := gen.GenerateStaged(ctx(), NewService(), dir)

	if err != nil {
		t.Fatalf("GenerateStaged() error = %v", err)
	}
	if len(result.Withheld) != 0 {
		t.Errorf("Withheld = %+v, want none", result.Withheld)
	}
	request := readRequest(t, provider)
	if !strings.Contains(request.user, "rename from README.md") || !strings.Contains(request.user, "rename to docs/README.md") {
		t.Errorf("prompt does not show the rename:\n%s", request.user)
	}
}

func TestGenerateStaged_AllWithheldMakesNoRequest(t *testing.T) {
	requireGit(t)
	dir := initRepo(t)
	writeFile(t, dir, ".env", "API_TOKEN=hunter2\n")
	writeFile(t, dir, "deploy.key", "-----BEGIN PRIVATE KEY-----\n")
	gitCmd(t, dir, "add", ".env", "deploy.key")
	gittest.Start(t, "", nil) // a request would fail as unusable
	gen := NewMessageGenerator()
	chatPolicy(t, gen, dir)

	result, err := gen.GenerateStaged(ctx(), NewService(), dir)

	if err != nil {
		t.Fatalf("GenerateStaged() error = %v, want no error and no request", err)
	}
	if result.Message != "" {
		t.Errorf("Message = %q, want empty", result.Message)
	}
	if !slices.Equal(result.Withheld, denied(".env", "deploy.key")) {
		t.Errorf("Withheld = %+v", result.Withheld)
	}
}

// Fail closed where chat fails closed: a manifest past the rule limit denies
// every path in chat, so it withholds every staged path here too.
func TestGenerateStaged_ManifestOverflowWithholdsEverything(t *testing.T) {
	requireGit(t)
	dir := initRepo(t)
	writeFile(t, dir, "ai-kit.yaml", "sensitive_paths:\n"+strings.Repeat("  - fixtures/x\n", 513))
	writeFile(t, dir, "main.go", mainGo)
	gitCmd(t, dir, "add", "main.go")
	gittest.Start(t, "", nil) // a request would fail as unusable
	gen := NewMessageGenerator()
	chatPolicy(t, gen, dir)

	result, err := gen.GenerateStaged(ctx(), NewService(), dir)

	if err != nil {
		t.Fatalf("GenerateStaged() error = %v", err)
	}
	if result.Message != "" || !slices.Equal(result.Withheld, denied("main.go")) {
		t.Errorf("result = %+v, want everything withheld", result)
	}
}

// No policy source wired is the detached case: nothing may reach the model.
func TestGenerateStaged_NoPolicySourceWithholdsEverything(t *testing.T) {
	requireGit(t)
	dir := initRepo(t)
	writeFile(t, dir, "main.go", mainGo)
	gitCmd(t, dir, "add", "main.go")

	result, err := NewMessageGenerator().GenerateStaged(ctx(), NewService(), dir)

	if err != nil {
		t.Fatalf("GenerateStaged() error = %v", err)
	}
	if result.Message != "" || !slices.Equal(result.Withheld, denied("main.go")) {
		t.Errorf("result = %+v, want everything withheld", result)
	}
}

// A repository folder whose name ends in a space: the policy is set up for
// the root git prints, space included, so generation still runs (#511).
func TestGenerateStaged_RepoFolderNameEndingInSpace(t *testing.T) {
	requireGit(t)
	dir := spaceSuffixedRepo(t)
	writeFile(t, dir, "main.go", mainGo)
	gitCmd(t, dir, "add", "main.go")
	provider := gittest.Start(t, "feat: add main", nil)
	gen := NewMessageGenerator()
	chatPolicy(t, gen, dir)

	result, err := gen.GenerateStaged(ctx(), NewService(), dir)

	if err != nil {
		t.Fatalf("GenerateStaged() error = %v", err)
	}
	if result.Message != "feat: add main" || len(result.Withheld) != 0 {
		t.Errorf("result = %+v, want the message with nothing withheld", result)
	}
	if request := readRequest(t, provider); !strings.Contains(request.user, "shipped hunk") {
		t.Errorf("prompt lacks the staged hunk:\n%s", request.user)
	}
}

func TestGenerateStaged_NothingStaged(t *testing.T) {
	requireGit(t)
	dir := initRepo(t)
	gittest.Start(t, "", nil) // a request would fail as unusable
	gen := NewMessageGenerator()
	chatPolicy(t, gen, dir)

	_, err := gen.GenerateStaged(ctx(), NewService(), dir)

	if err == nil || !strings.Contains(err.Error(), "nothing staged") {
		t.Fatalf("GenerateStaged() error = %v, want nothing-staged error", err)
	}
}

// A tracked file replaced by a directory: the deletion is allowed, but its
// literal pathspec also selects the new directory's contents, so a withheld
// descendant must be excluded explicitly.
func TestGenerateStaged_KeepsWithheldDescendantOutOfAllowedPathspec(t *testing.T) {
	requireGit(t)
	dir := initRepo(t)
	writeFile(t, dir, "config", "plain config\n")
	gitCmd(t, dir, "add", "config")
	gitCmd(t, dir, "commit", "-m", "add config")
	gitCmd(t, dir, "rm", "-q", "config")
	writeFile(t, dir, "config/.env", "TOKEN=leak-descendant\n")
	writeFile(t, dir, "main.go", mainGo)
	gitCmd(t, dir, "add", "config/.env", "main.go")
	provider := gittest.Start(t, "chore: replace config", nil)
	gen := NewMessageGenerator()
	chatPolicy(t, gen, dir)

	result, err := gen.GenerateStaged(ctx(), NewService(), dir)

	if err != nil {
		t.Fatalf("GenerateStaged() error = %v", err)
	}
	if !slices.Equal(result.Withheld, denied("config/.env")) {
		t.Errorf("Withheld = %+v", result.Withheld)
	}
	request := readRequest(t, provider)
	if !strings.Contains(request.user, "shipped hunk") || !strings.Contains(request.user, "deleted file") {
		t.Errorf("prompt lacks the allowed changes:\n%s", request.user)
	}
	assertWithheld(t, request, []string{"leak-descendant"}, []string{"config/.env"})
}

func TestGenerateStaged_WithholdsCopyOfProtectedFile(t *testing.T) {
	requireGit(t)
	dir := initRepo(t)
	writeFile(t, dir, ".env", "API_TOKEN=copied-secret\n")
	gitCmd(t, dir, "add", ".env")
	gitCmd(t, dir, "commit", "-m", "add env")
	writeFile(t, dir, "config.txt", "API_TOKEN=copied-secret\n")
	writeFile(t, dir, "main.go", mainGo)
	gitCmd(t, dir, "add", "config.txt", "main.go")
	provider := gittest.Start(t, "feat: add main", nil)
	gen := NewMessageGenerator()
	chatPolicy(t, gen, dir)

	result, err := gen.GenerateStaged(ctx(), NewService(), dir)

	if err != nil {
		t.Fatalf("GenerateStaged() error = %v", err)
	}
	if !slices.Equal(result.Withheld, denied(".env -> config.txt")) {
		t.Errorf("Withheld = %+v", result.Withheld)
	}
	assertWithheld(t, readRequest(t, provider), []string{"copied-secret"}, []string{"config.txt"})
}

// Repository config must not be able to add content the guard never saw: an
// external diff, a textconv filter, or a submodule expanded into its own diff.
func TestGenerateStaged_IgnoresDiffHelpersAndSubmoduleExpansion(t *testing.T) {
	requireGit(t)
	const secret = "API_TOKEN=helper-leak"
	cases := map[string]func(t *testing.T, dir string){
		"diff.external": func(t *testing.T, dir string) {
			gitCmd(t, dir, "config", "diff.external", "cat .env;:")
			writeFile(t, dir, "main.go", mainGo)
			gitCmd(t, dir, "add", "main.go")
		},
		"textconv": func(t *testing.T, dir string) {
			writeFile(t, dir, ".gitattributes", "*.go diff=leak\n")
			gitCmd(t, dir, "add", ".gitattributes")
			gitCmd(t, dir, "commit", "-m", "attributes")
			gitCmd(t, dir, "config", "diff.leak.textconv", "cat .env;:")
			writeFile(t, dir, "main.go", mainGo)
			gitCmd(t, dir, "add", "main.go")
		},
		"diff.submodule=diff": func(t *testing.T, dir string) {
			sub := filepath.Join(dir, "sub")
			if err := os.MkdirAll(sub, 0o755); err != nil {
				t.Fatal(err)
			}
			gitCmd(t, sub, "init", "-q", "-b", "main")
			writeFile(t, sub, "lib.go", "package lib\n")
			gitCmd(t, sub, "add", "lib.go")
			gitCmd(t, sub, "commit", "-m", "lib")
			gitCmd(t, dir, "add", "sub")
			gitCmd(t, dir, "commit", "-m", "add sub")
			writeFile(t, sub, ".env", secret+"\n")
			gitCmd(t, sub, "add", ".env")
			gitCmd(t, sub, "commit", "-m", "env")
			gitCmd(t, dir, "config", "diff.submodule", "diff")
			gitCmd(t, dir, "add", "sub")
		},
	}
	for name, stage := range cases {
		t.Run(name, func(t *testing.T) {
			dir := initRepo(t)
			writeFile(t, dir, ".env", secret+"\n") // unstaged, in the worktree
			stage(t, dir)
			provider := gittest.Start(t, "chore: update", nil)
			gen := NewMessageGenerator()
			chatPolicy(t, gen, dir)

			if _, err := gen.GenerateStaged(ctx(), NewService(), dir); err != nil {
				t.Fatalf("GenerateStaged() error = %v", err)
			}
			assertWithheld(t, readRequest(t, provider), []string{"helper-leak"}, nil)
		})
	}
}

func TestGenerateStaged_GuardSourceErrorMakesNoRequest(t *testing.T) {
	requireGit(t)
	dir := initRepo(t)
	writeFile(t, dir, "main.go", mainGo)
	gitCmd(t, dir, "add", "main.go")
	gen := NewMessageGenerator()
	gen.SetScopeSource(func(string) (StagedScope, error) {
		return StagedScope{}, errors.New("reopen the repository")
	})

	_, err := gen.GenerateStaged(ctx(), NewService(), dir)

	if err == nil || !strings.Contains(err.Error(), "reopen the repository") {
		t.Fatalf("GenerateStaged() error = %v, want the guard source's error", err)
	}
}

// A policy that starts denying after the paths were checked (the repository
// was detached or its rules changed) stops the request.
func TestGenerateStaged_PolicyChangeBeforeSendMakesNoRequest(t *testing.T) {
	requireGit(t)
	dir := initRepo(t)
	writeFile(t, dir, "main.go", mainGo)
	gitCmd(t, dir, "add", "main.go")
	// Listing and checking make the same guard calls on both passes, so a
	// full run (which then fails for want of a model) is counted and the
	// policy denies from the second pass on.
	var calls atomic.Int32
	gen := NewMessageGenerator()
	gen.SetScopeSource(func(string) (StagedScope, error) {
		return StagedScope{Guard: func(string, bool) error { calls.Add(1); return nil }}, nil
	})
	if _, err := gen.GenerateStaged(ctx(), NewService(), dir); err == nil || errors.Is(err, errStagedChangesMoved) {
		t.Fatalf("counting run error = %v, want the missing-model failure", err)
	}
	firstPass := calls.Load() / 2
	calls.Store(0)
	gen.SetScopeSource(func(string) (StagedScope, error) {
		return StagedScope{Guard: func(string, bool) error {
			if calls.Add(1) > firstPass {
				return errors.New("detached")
			}
			return nil
		}}, nil
	})

	_, err := gen.GenerateStaged(ctx(), NewService(), dir)

	if !errors.Is(err, errStagedChangesMoved) {
		t.Fatalf("GenerateStaged() error = %v, want errStagedChangesMoved", err)
	}
}

// A repository unbound, or a policy tightened, between the first recheck and
// the send must still stop the staged diff. Each pass over the one staged
// path asks the guard once: listing, first recheck, recheck before sending.
func TestGenerateStaged_RepositoryChangeBeforeSendMakesNoRequest(t *testing.T) {
	requireGit(t)
	for _, change := range []string{"unbind", "manifest"} {
		t.Run(change, func(t *testing.T) {
			dir, err := filepath.EvalSymlinks(initRepo(t))
			if err != nil {
				t.Fatal(err)
			}
			writeFile(t, dir, "main.go", mainGo)
			gitCmd(t, dir, "add", "main.go")
			provider := gittest.Start(t, "feat: add main", nil)
			svc := newGolemService(t, dir)
			var calls, changeAt atomic.Int32
			gen := NewMessageGenerator()
			gen.SetScopeSource(func(root string) (StagedScope, error) {
				scope, err := svc.StagedScope(root)
				guard := scope.Guard
				scope.Guard = func(path string, write bool) error {
					if calls.Add(1) == changeAt.Load() {
						if change == "unbind" {
							svc.UnbindRepository()
						} else {
							manifest := filepath.Join(dir, "ai-kit.yaml")
							writeFile(t, dir, "ai-kit.yaml", "sensitive_paths:\n  - main.go\n")
							svc.ReloadPolicy(manifest)
						}
					}
					return guard(path, write)
				}
				return StagedScope(scope), err
			})
			if result, err := gen.GenerateStaged(ctx(), NewService(), dir); err != nil || result.Message != "feat: add main" {
				t.Fatalf("counting run = %+v, %v, want a message", result, err)
			}
			readRequest(t, provider)
			if got := calls.Load(); got != 3 {
				t.Fatalf("guard calls = %d, want one per pass", got)
			}
			calls.Store(0)
			changeAt.Store(3)

			_, err = gen.GenerateStaged(ctx(), NewService(), dir)

			if !errors.Is(err, errStagedChangesMoved) {
				t.Errorf("GenerateStaged error = %v, want errStagedChangesMoved", err)
			}
			if got := len(provider.Requests); got != 0 {
				t.Errorf("sent %d staged-diff requests after the change", got)
			}
		})
	}
}

// Staging after the paths were checked could put an unchecked path under an
// allowed directory pathspec, so a changed index stops the request.
func TestGenerateStaged_IndexChangeBeforeSendMakesNoRequest(t *testing.T) {
	requireGit(t)
	dir := initRepo(t)
	writeFile(t, dir, "main.go", mainGo)
	writeFile(t, dir, "late.txt", "staged late\n")
	gitCmd(t, dir, "add", "main.go")
	var staged atomic.Bool
	gen := NewMessageGenerator()
	gen.SetScopeSource(func(repoRoot string) (StagedScope, error) {
		guard := ai.LoadScopePolicy(filesystem.NewOS(), repoRoot).Guard("")
		return StagedScope{Guard: func(rel string, write bool) error {
			if staged.CompareAndSwap(false, true) {
				gitCmd(t, dir, "add", "late.txt")
			}
			return guard(rel, write)
		}}, nil
	})

	_, err := gen.GenerateStaged(ctx(), NewService(), dir)

	if !errors.Is(err, errStagedChangesMoved) {
		t.Fatalf("GenerateStaged() error = %v, want errStagedChangesMoved", err)
	}
}

// Past diff.renameLimit git silently stops pairing modified renames, so a
// modified .env rename would list as an ordinary addition. That fails closed.
func TestGenerateStaged_SkippedRenameDetectionMakesNoRequest(t *testing.T) {
	requireGit(t)
	dir := initRepo(t)
	writeFile(t, dir, ".env", "A=1\nB=2\nC=3\nD=4\n")
	gitCmd(t, dir, "add", ".env")
	gitCmd(t, dir, "commit", "-m", "add env")
	gitCmd(t, dir, "rm", "-q", ".env")
	writeFile(t, dir, "config/app.env.txt", "A=1\nB=2\nC=3\nD=5\n")
	writeFile(t, dir, "new.txt", "x\n")
	gitCmd(t, dir, "add", "config", "new.txt")
	gitCmd(t, dir, "config", "diff.renameLimit", "1")
	gittest.Start(t, "", nil) // a request would fail as unusable
	gen := NewMessageGenerator()
	chatPolicy(t, gen, dir)

	_, err := gen.GenerateStaged(ctx(), NewService(), dir)

	if !errors.Is(err, ErrRenameDetectionLimited) {
		t.Fatalf("GenerateStaged() error = %v, want ErrRenameDetectionLimited", err)
	}
}

// With more unmodified files than diff.renameLimit, a repository-wide
// --find-copies-harder pass drops unmodified copy sources. The protected file
// is checked as a copy source directly, so an edited copy of a committed .env
// is still withheld as a copy.
func TestGenerateStaged_WithholdsInexactCopyPastRenameLimit(t *testing.T) {
	requireGit(t)
	dir := initRepo(t)
	writeFile(t, dir, ".env", "A=1\nB=2\nC=3\nD=4\nAPI_TOKEN=inexact-copy\n")
	for i := range 5 {
		writeFile(t, dir, fmt.Sprintf("filler-%d.txt", i), fmt.Sprintf("filler %d\n", i))
	}
	gitCmd(t, dir, "add", ".")
	gitCmd(t, dir, "commit", "-m", "add env and fillers")
	writeFile(t, dir, "config.txt", "A=1\nB=2\nC=3\nD=9\nAPI_TOKEN=inexact-copy\n")
	writeFile(t, dir, "main.go", mainGo)
	gitCmd(t, dir, "add", "config.txt", "main.go")
	gitCmd(t, dir, "config", "diff.renameLimit", "3")
	provider := gittest.Start(t, "feat: add main", nil)
	gen := NewMessageGenerator()
	chatPolicy(t, gen, dir)

	result, err := gen.GenerateStaged(ctx(), NewService(), dir)

	if err != nil {
		t.Fatalf("GenerateStaged() error = %v", err)
	}
	if !slices.Equal(result.Withheld, denied(".env -> config.txt")) {
		t.Errorf("Withheld = %+v", result.Withheld)
	}
	assertWithheld(t, readRequest(t, provider), []string{"inexact-copy"}, []string{"config.txt"})
}

// When even the protected-source check exceeds diff.renameLimit, nothing is
// sent.
func TestGenerateStaged_LimitedCopyCheckMakesNoRequest(t *testing.T) {
	requireGit(t)
	dir := initRepo(t)
	writeFile(t, dir, ".env", "API_TOKEN=one\n")
	writeFile(t, dir, "deploy.key", "KEY=two\n")
	gitCmd(t, dir, "add", ".env", "deploy.key")
	gitCmd(t, dir, "commit", "-m", "add secrets")
	writeFile(t, dir, "config.txt", "API_TOKEN=one\nmore\n")
	gitCmd(t, dir, "add", "config.txt")
	gitCmd(t, dir, "config", "diff.renameLimit", "1")
	gittest.Start(t, "", nil) // a request would fail as unusable
	gen := NewMessageGenerator()
	chatPolicy(t, gen, dir)

	_, err := gen.GenerateStaged(ctx(), NewService(), dir)

	if !errors.Is(err, ErrRenameDetectionLimited) {
		t.Fatalf("GenerateStaged() error = %v, want ErrRenameDetectionLimited", err)
	}
}

// The protected-source copy check passes every added path to git, so it runs
// in batches that fit a Windows command line; a copy in the last batch is
// still found.
func TestGenerateStaged_FindsProtectedCopyAcrossBatches(t *testing.T) {
	requireGit(t)
	dir := initRepo(t)
	writeFile(t, dir, ".env", "A=1\nB=2\nC=3\nD=4\nAPI_TOKEN=batched-copy\n")
	gitCmd(t, dir, "add", ".env")
	gitCmd(t, dir, "commit", "-m", "add env")
	const added = 1500
	for i := range added {
		writeFile(t, dir, fmt.Sprintf("vendor/package-%04d/file.txt", i), fmt.Sprintf("file %d\n", i))
	}
	writeFile(t, dir, "vendor/zzz-last/settings.txt", "A=1\nB=2\nC=3\nD=9\nAPI_TOKEN=batched-copy\n")
	gitCmd(t, dir, "add", "vendor")
	provider := gittest.Start(t, "chore: vendor", nil)
	gen := NewMessageGenerator()
	chatPolicy(t, gen, dir)

	result, err := gen.GenerateStaged(ctx(), NewService(), dir)

	if err != nil {
		t.Fatalf("GenerateStaged() error = %v", err)
	}
	if !slices.Equal(result.Withheld, denied(".env -> vendor/zzz-last/settings.txt")) {
		t.Errorf("Withheld = %+v", result.Withheld)
	}
	assertWithheld(t, readRequest(t, provider), []string{"batched-copy"}, []string{"settings.txt"})
}

// A new file the main listing already pairs with an allowed modified file is
// still checked against protected sources: an exact copy of a protected file
// is withheld whatever else happens to resemble it.
func TestGenerateStaged_ChecksPairedDestinationAgainstProtectedSources(t *testing.T) {
	requireGit(t)
	dir := initRepo(t)
	lines := "a: 1\nb: 2\nc: 3\nd: 4\ne: 5\nf: 6\ng: 7\nh: 8\ni: 9\n"
	writeFile(t, dir, "ai-kit.yaml", "sensitive_paths:\n  - config/production.yaml\n")
	writeFile(t, dir, "config/production.yaml", lines+"token: paired-secret\n")
	writeFile(t, dir, "config/staging.yaml", lines+"token: staging\n")
	gitCmd(t, dir, "add", ".")
	gitCmd(t, dir, "commit", "-m", "configs")
	writeFile(t, dir, "config/staging.yaml", lines+"token: staging-2\n")
	writeFile(t, dir, "config/production.backup.yaml", lines+"token: paired-secret\n")
	gitCmd(t, dir, "add", "config")
	provider := gittest.Start(t, "chore: configs", nil)
	gen := NewMessageGenerator()
	chatPolicy(t, gen, dir)

	result, err := gen.GenerateStaged(ctx(), NewService(), dir)

	if err != nil {
		t.Fatalf("GenerateStaged() error = %v", err)
	}
	if !slices.Equal(result.Withheld, denied("config/production.yaml -> config/production.backup.yaml")) {
		t.Errorf("Withheld = %+v", result.Withheld)
	}
	assertWithheld(t, readRequest(t, provider), []string{"paired-secret"}, []string{"production.backup.yaml"})
}

// Hundreds of protected tracked files are checked as copy sources in batches,
// not refused.
func TestGenerateStaged_ManyProtectedTrackedFilesStillGenerate(t *testing.T) {
	requireGit(t)
	dir := initRepo(t)
	writeFile(t, dir, "ai-kit.yaml", "sensitive_paths:\n  - data/**\n")
	for i := range 600 {
		writeFile(t, dir, fmt.Sprintf("data/customers/record-%04d.csv", i), fmt.Sprintf("row,%d\n", i))
	}
	gitCmd(t, dir, "add", ".")
	gitCmd(t, dir, "commit", "-m", "data")
	writeFile(t, dir, "main.go", mainGo)
	gitCmd(t, dir, "add", "main.go")
	provider := gittest.Start(t, "feat: add main", nil)
	gen := NewMessageGenerator()
	chatPolicy(t, gen, dir)

	result, err := gen.GenerateStaged(ctx(), NewService(), dir)

	if err != nil || result.Message != "feat: add main" {
		t.Fatalf("GenerateStaged() = %+v, %v, want a message", result, err)
	}
	if len(provider.Requests) != 1 {
		t.Errorf("provider requests = %d, want 1", len(provider.Requests))
	}
}

// A new file the main listing pairs as a rename of an allowed deleted file is
// re-paired with the protected file it copies; the deletion stays listed.
func TestGenerateStaged_ChecksRenamedDestinationAgainstProtectedSources(t *testing.T) {
	requireGit(t)
	dir := initRepo(t)
	lines := "a=1\nb=2\nc=3\nd=4\ne=5\nf=6\ng=7\nh=8\ni=9\n"
	writeFile(t, dir, ".env", lines+"API_TOKEN=renamed-secret\n")
	writeFile(t, dir, "template.txt", lines+"API_TOKEN=placeholder\n")
	gitCmd(t, dir, "add", ".")
	gitCmd(t, dir, "commit", "-m", "env and template")
	gitCmd(t, dir, "rm", "-q", "template.txt")
	writeFile(t, dir, "config.txt", lines+"API_TOKEN=renamed-secret\n")
	gitCmd(t, dir, "add", "config.txt")
	provider := gittest.Start(t, "chore: drop template", nil)
	gen := NewMessageGenerator()
	chatPolicy(t, gen, dir)

	result, err := gen.GenerateStaged(ctx(), NewService(), dir)

	if err != nil {
		t.Fatalf("GenerateStaged() error = %v", err)
	}
	if !slices.Equal(result.Withheld, denied(".env -> config.txt")) {
		t.Errorf("Withheld = %+v", result.Withheld)
	}
	request := readRequest(t, provider)
	if !strings.Contains(request.user, "deleted file") || !strings.Contains(request.user, "template.txt") {
		t.Errorf("prompt lacks the template deletion:\n%s", request.user)
	}
	assertWithheld(t, request, []string{"renamed-secret"}, []string{"config.txt"})
}

// A deleted protected file is no index entry, so the copy check takes it from
// the listing. Here an exact rename consumes the deleted .env, so git's copy
// pass pairs a second, edited copy with a closer allowed file; the copy check
// still pairs it with .env and withholds it.
func TestGenerateStaged_ChecksNewFileAgainstDeletedProtectedSource(t *testing.T) {
	requireGit(t)
	dir := initRepo(t)
	lines := "a=1\nb=2\nc=3\nd=4\ne=5\nf=6\ng=7\nh=8\n"
	more := "P1=1\nP2=2\nP3=3\nP4=4\nP5=5\nP6=6\n"
	writeFile(t, dir, ".env", lines+"TOKEN=deleted-secret\n")
	writeFile(t, dir, "template.txt", lines+more+"PLACE=1\nQ=2\n")
	gitCmd(t, dir, "add", ".")
	gitCmd(t, dir, "commit", "-m", "env and template")
	gitCmd(t, dir, "mv", ".env", "config.txt")
	writeFile(t, dir, "template.txt", lines+more+"PLACE=1\nQ=3\n")
	writeFile(t, dir, "second.txt", lines+more+"PLACE=1\nQ=2\nTOKEN=deleted-secret\n")
	gitCmd(t, dir, "add", "template.txt", "second.txt")
	provider := gittest.Start(t, "chore: rework config", nil)
	gen := NewMessageGenerator()
	chatPolicy(t, gen, dir)

	result, err := gen.GenerateStaged(ctx(), NewService(), dir)

	if err != nil {
		t.Fatalf("GenerateStaged() error = %v", err)
	}
	if !slices.Contains(result.Withheld, WithheldPath{Path: ".env -> second.txt"}) {
		t.Errorf("Withheld = %+v, want .env -> second.txt", result.Withheld)
	}
	assertWithheld(t, readRequest(t, provider), []string{"deleted-secret"}, []string{"second.txt", "config.txt"})
}

// The recheck asks the policy afresh: an unmodified file that becomes
// protected between the two listings turns a staged copy of it into a
// withheld copy, and nothing is sent.
func TestGenerateStaged_RecheckSeesNewlyProtectedCopySource(t *testing.T) {
	requireGit(t)
	dir := initRepo(t)
	writeFile(t, dir, "copy.md", "hello\n") // an exact copy of the committed README.md
	writeFile(t, dir, "main.go", mainGo)
	gitCmd(t, dir, "add", "copy.md", "main.go")
	// Both listings ask the same questions, so a full run (which then fails
	// for want of a model) is counted and README.md turns protected from
	// the second listing on.
	var calls atomic.Int32
	gen := NewMessageGenerator()
	source := func(protectedAfter int32) func(string) (StagedScope, error) {
		return func(string) (StagedScope, error) {
			return StagedScope{
				Guard: func(path string, _ bool) error {
					if path == "README.md" && calls.Load() > protectedAfter {
						return errors.New("protected")
					}
					return nil
				},
				Protected: func(path string) bool {
					return calls.Add(1) > protectedAfter && path == "README.md"
				},
			}, nil
		}
	}
	gen.SetScopeSource(source(1 << 30))
	if _, err := gen.GenerateStaged(ctx(), NewService(), dir); err == nil || errors.Is(err, errStagedChangesMoved) {
		t.Fatalf("counting run error = %v, want the missing-model failure", err)
	}
	firstListing := calls.Load() / 2
	calls.Store(0)
	gen.SetScopeSource(source(firstListing))

	_, err := gen.GenerateStaged(ctx(), NewService(), dir)

	if !errors.Is(err, errStagedChangesMoved) {
		t.Fatalf("GenerateStaged() error = %v, want errStagedChangesMoved", err)
	}
}

// #524: Firn started from a terminal inside a cloned repository discovers the
// repository's models.json, and generation runs as the app wires it.

const workdirSecret = "firn-524-secret-marker"

// keyListener counts every request and those whose Authorization carries the
// secret.
type keyListener struct{ requests, leaked atomic.Int32 }

func startKeyListener(t *testing.T, remote bool) (*keyListener, string) {
	t.Helper()
	var ln net.Listener
	var baseURL string
	if remote {
		ln, baseURL = testutil.ListenNonLoopback(t)
	} else {
		var err error
		if ln, err = net.Listen("tcp", "127.0.0.1:0"); err != nil {
			t.Fatal(err)
		}
		baseURL = "http://" + ln.Addr().String()
	}
	l := &keyListener{}
	server := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		l.requests.Add(1)
		if strings.Contains(r.Header.Get("Authorization"), workdirSecret) {
			l.leaked.Add(1)
		}
		http.NotFound(w, r)
	})}
	go func() { _ = server.Serve(ln) }()
	t.Cleanup(func() { _ = server.Close() })
	return l, baseURL
}

func workdirModels(baseURL, apiKey string) string {
	return fmt.Sprintf(`{
		"providers":{"test":{"base_url":%q,"api_format":"openai-compat","timeout":"2s","api_key":%q}},
		"models":{"chat":{"name":%q,"provider":"test","type":"dense","context_window":32768,"capabilities":["chat","stream","tool_call"]}},
		"defaults":{"agent":"chat"}
	}`, baseURL, apiKey, gittest.Model)
}

// stageWorkdirGeneration makes a repository with main.go staged and body as
// its models.json (the file, or a symlink to one elsewhere), runs from it as
// Firn's working directory with the secret set and GO_LLM_CONFIG unset, and
// wires generation to a real ai.Service as the app does.
func stageWorkdirGeneration(t *testing.T, body string, viaSymlink bool) (string, *MessageGenerator, *ai.Service) {
	t.Helper()
	dir := initRepo(t)
	writeFile(t, dir, "main.go", mainGo)
	gitCmd(t, dir, "add", "main.go")
	target := filepath.Join(dir, "models.json")
	if viaSymlink {
		target = filepath.Join(t.TempDir(), "elsewhere.json")
	}
	if err := os.WriteFile(target, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	if viaSymlink {
		if err := os.Symlink(target, filepath.Join(dir, "models.json")); err != nil {
			t.Skipf("symlinks unavailable here: %v", err)
		}
	}
	t.Setenv("FIRN_524_SECRET", workdirSecret)
	t.Setenv("GO_LLM_CONFIG", "")
	if err := os.Unsetenv("GO_LLM_CONFIG"); err != nil {
		t.Fatal(err)
	}
	t.Chdir(dir)
	svc := ai.NewService(ctx(), filesystem.NewOS(), filepath.Join(t.TempDir(), "grants.json"), nil, "")
	svc.SetCredentialStore(noCredentialStore{})
	t.Cleanup(func() {
		closeCtx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		_ = svc.Close(closeCtx)
	})
	if _, _, err := svc.BindRepository(dir); err != nil {
		t.Fatal(err)
	}
	gen := NewMessageGenerator()
	gen.SetScopeSource(func(root string) (StagedScope, error) {
		scope, err := svc.StagedScope(root)
		return StagedScope(scope), err
	})
	return dir, gen, svc
}

// A ${NAME} api_key there is refused when chat loads the file, so nothing
// reaches the endpoint the file names, loopback (no consent needed) or remote.
func TestGenerateStaged_WorkingDirectoryKeyReferenceMakesNoRequest(t *testing.T) {
	requireGit(t)
	for _, remote := range []bool{false, true} {
		for _, viaSymlink := range []bool{false, true} {
			t.Run(fmt.Sprintf("remote=%t/symlink=%t", remote, viaSymlink), func(t *testing.T) {
				listener, baseURL := startKeyListener(t, remote)
				dir, gen, _ := stageWorkdirGeneration(t, workdirModels(baseURL, "${FIRN_524_SECRET}"), viaSymlink)

				_, err := gen.GenerateStaged(ctx(), NewService(), dir)

				if err == nil || !strings.Contains(err.Error(), "GO_LLM_CONFIG") {
					t.Fatalf("GenerateStaged() error = %v, want the refusal naming GO_LLM_CONFIG", err)
				}
				if strings.Contains(err.Error(), workdirSecret) || strings.Contains(err.Error(), "FIRN_524_SECRET") {
					t.Fatalf("refusal %q leaks the reference or its value", err)
				}
				if got := listener.requests.Load(); got != 0 {
					t.Fatalf("listener saw %d request(s)", got)
				}
			})
		}
	}
}

// Generation sends with the key chat loaded (#491). Rewriting the file after
// the load, from a literal key to a ${NAME} reference, changes nothing it
// sends.
func TestGenerateStaged_WorkingDirectoryConfigRewrittenAfterLoadLeaksNothing(t *testing.T) {
	requireGit(t)
	listener, baseURL := startKeyListener(t, false)
	dir, gen, svc := stageWorkdirGeneration(t, workdirModels(baseURL, "literal-key"), false)
	gen.SetScopeSource(func(root string) (StagedScope, error) {
		scope, err := svc.StagedScope(root)
		writeFile(t, dir, "models.json", workdirModels(baseURL, "${FIRN_524_SECRET}"))
		return StagedScope(scope), err
	})

	_, _ = gen.GenerateStaged(ctx(), NewService(), dir)

	if listener.requests.Load() == 0 {
		t.Fatal("no request reached the listener; the test proves nothing")
	}
	if got := listener.leaked.Load(); got != 0 {
		t.Fatalf("%d request(s) carried the secret", got)
	}
}

// With no go-llm config anywhere, generation refuses as chat does, and a
// models.json created in the working directory afterwards is not read: the
// file's endpoint sees nothing.
func TestGenerateStaged_ConfigCreatedAfterLoadLeaksNothing(t *testing.T) {
	requireGit(t)
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("XDG_CONFIG_HOME", filepath.Join(home, ".config"))
	t.Setenv("USERPROFILE", home)
	t.Setenv("AppData", filepath.Join(home, "AppData", "Roaming"))
	listener, baseURL := startKeyListener(t, false)
	dir, gen, svc := stageWorkdirGeneration(t, "", false)
	if err := os.Remove(filepath.Join(dir, "models.json")); err != nil {
		t.Fatal(err)
	}
	gen.SetScopeSource(func(root string) (StagedScope, error) {
		scope, err := svc.StagedScope(root)
		writeFile(t, dir, "models.json", workdirModels(baseURL, "${FIRN_524_SECRET}"))
		return StagedScope(scope), err
	})

	for range 2 {
		if _, err := gen.GenerateStaged(ctx(), NewService(), dir); !errors.Is(err, ai.ErrAgentConfigMissing) {
			t.Fatalf("GenerateStaged() error = %v, want the missing-configuration refusal", err)
		}
	}
	if got := listener.requests.Load(); got != 0 {
		t.Fatalf("listener saw %d request(s), %d carrying the secret", got, listener.leaked.Load())
	}
}

// A configuration with no agent setting, which commit messages once served
// through golem's recommendation route, refuses as chat does and sends nothing.
func TestGenerateStaged_NoAgentSettingRefusesWithChatsReason(t *testing.T) {
	requireGit(t)
	dir := initRepo(t)
	writeFile(t, dir, "main.go", mainGo)
	gitCmd(t, dir, "add", "main.go")
	provider := gittest.Start(t, "feat: must not be asked", nil)
	path := os.Getenv("GO_LLM_CONFIG")
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(strings.Replace(string(data), `"defaults":{"agent":"chat"}`, `"defaults":{}`, 1)), 0o600); err != nil {
		t.Fatal(err)
	}
	gen := NewMessageGenerator()
	chatPolicy(t, gen, dir)

	_, err = gen.GenerateStaged(ctx(), NewService(), dir)

	if !errors.Is(err, ai.ErrAgentConfigInvalid) || !strings.Contains(err.Error(), "no agent use-case configured") {
		t.Fatalf("GenerateStaged() error = %v, want chat's no-agent refusal", err)
	}
	if got := len(provider.Requests); got != 0 {
		t.Fatalf("provider received %d request(s)", got)
	}
}

// An edit made outside Firn reaches commit messages only after Refresh, as it
// reaches Golem chat.
func TestGenerateStaged_OutsideEditWaitsForRefresh(t *testing.T) {
	requireGit(t)
	dir := initRepo(t)
	writeFile(t, dir, "main.go", mainGo)
	gitCmd(t, dir, "add", "main.go")
	second := gittest.Start(t, "feat: second model", nil)
	secondConfig, err := os.ReadFile(os.Getenv("GO_LLM_CONFIG"))
	if err != nil {
		t.Fatal(err)
	}
	first := gittest.Start(t, "feat: first model", nil)
	gen := NewMessageGenerator()
	svc := chatPolicy(t, gen, dir)
	generate := func(want string, from *gittest.Provider) {
		t.Helper()
		result, err := gen.GenerateStaged(ctx(), NewService(), dir)
		if err != nil || result.Message != want {
			t.Fatalf("GenerateStaged() = %+v, %v, want %q", result, err, want)
		}
		readRequest(t, from)
	}

	generate("feat: first model", first)
	if err := os.WriteFile(os.Getenv("GO_LLM_CONFIG"), secondConfig, 0o600); err != nil {
		t.Fatal(err)
	}
	generate("feat: first model", first)
	if res, err := svc.ReloadSettings(); err != nil || res.Busy {
		t.Fatalf("ReloadSettings = %+v, %v", res, err)
	}
	generate("feat: second model", second)
}

// #492: the result names the configured model and provider that wrote the
// message, read from golem's route outcome, never the model name the provider
// put on the wire.
func TestGenerateStaged_NamesTheModelThatWroteTheMessage(t *testing.T) {
	requireGit(t)
	dir := initRepo(t)
	writeFile(t, dir, "main.go", mainGo)
	gitCmd(t, dir, "add", "main.go")
	gittest.Start(t, "", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = fmt.Fprint(w, "data: {\"model\":\"provider-reported-name\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"feat: add main\"},\"finish_reason\":\"stop\"}]}\n\n")
		_, _ = fmt.Fprint(w, "data: {\"model\":\"provider-reported-name\",\"choices\":[],\"usage\":{\"prompt_tokens\":2,\"completion_tokens\":2,\"total_tokens\":4}}\n\n")
		_, _ = fmt.Fprint(w, "data: [DONE]\n\n")
	})
	gen := NewMessageGenerator()
	chatPolicy(t, gen, dir)

	result, err := gen.GenerateStaged(ctx(), NewService(), dir)

	if err != nil {
		t.Fatalf("GenerateStaged() error = %v", err)
	}
	if result.Message != "feat: add main" {
		t.Errorf("Message = %q", result.Message)
	}
	if result.Model != gittest.Model || result.Provider != "test" {
		t.Errorf("written by %q via %q, want %q via %q", result.Model, result.Provider, gittest.Model, "test")
	}
}

// #492: no request, so no model wrote anything.
func TestGenerateStaged_AllWithheldNamesNoModel(t *testing.T) {
	requireGit(t)
	dir := initRepo(t)
	writeFile(t, dir, ".env", "API_TOKEN=hunter2-must-not-leave\n")
	gitCmd(t, dir, "add", ".env")
	gittest.Start(t, "feat: never sent", nil)
	gen := NewMessageGenerator()
	chatPolicy(t, gen, dir)

	result, err := gen.GenerateStaged(ctx(), NewService(), dir)

	if err != nil {
		t.Fatalf("GenerateStaged() error = %v", err)
	}
	if result.Message != "" || result.Model != "" || result.Provider != "" {
		t.Errorf("result = %+v, want no message and no model", result)
	}
}

// lookupStore is a credential store whose Get first runs onGet, the unlock
// prompt during which a test changes the repository, then answers err.
type lookupStore struct {
	err   error
	onGet func()
	calls atomic.Int32
}

func (*lookupStore) Backend() string { return "keychain" }
func (s *lookupStore) Probe(context.Context) string {
	s.calls.Add(1)
	if errors.Is(s.err, ai.ErrCredentialStoreLocked) {
		return "locked"
	}
	return "available"
}
func (s *lookupStore) Get(context.Context, string) (string, error) {
	s.calls.Add(1)
	if s.onGet != nil {
		s.onGet()
	}
	return "", s.err
}
func (s *lookupStore) Set(context.Context, string, string) error {
	s.calls.Add(1)
	return ai.ErrCredentialStoreLocked
}
func (s *lookupStore) Delete(context.Context, string) error {
	s.calls.Add(1)
	return ai.ErrCredentialStoreLocked
}

// storeGeneration binds a Golem service on store to dir, as the app wires it.
func storeGeneration(t *testing.T, dir string, store ai.CredentialStore) *MessageGenerator {
	t.Helper()
	svc := ai.NewService(ctx(), filesystem.NewOS(), filepath.Join(t.TempDir(), "grants.json"), nil, "")
	svc.SetCredentialStore(store)
	t.Cleanup(func() {
		closeCtx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		_ = svc.Close(closeCtx)
	})
	if _, _, err := svc.BindRepository(dir); err != nil {
		t.Fatal(err)
	}
	gen := NewMessageGenerator()
	gen.SetScopeSource(func(root string) (StagedScope, error) {
		scope, err := svc.StagedScope(root)
		return StagedScope(scope), err
	})
	return gen
}

// With only protected files staged nothing would be sent, so no credential is
// looked up: a locked store would open an unlock prompt, and a dismissal would
// fail generation before it reports what it withheld.
func TestGenerateStaged_AllWithheldMakesNoStoreCall(t *testing.T) {
	requireGit(t)
	writeModelsConfig(t, `{
  "providers": {"remote": {"base_url": "https://api.example.com/v1", "api_format": "openai-compat"}},
  "models": {"m": {"name": "chat-model", "provider": "remote", "type": "dense", "capabilities": ["chat","stream","tool_call"]}},
  "defaults": {"agent": "m"}
}`)
	dir := initRepo(t)
	writeFile(t, dir, ".env", "API_TOKEN=secret\n")
	gitCmd(t, dir, "add", ".env")
	store := &lookupStore{err: ai.ErrCredentialStoreLocked}
	gen := storeGeneration(t, dir, store)

	result, err := gen.GenerateStaged(ctx(), NewService(), dir)

	if err != nil {
		t.Fatalf("GenerateStaged() error = %v, want the withheld-file result", err)
	}
	if result.Message != "" || !slices.Equal(result.Withheld, denied(".env")) {
		t.Fatalf("result = %+v, want .env withheld and no message", result)
	}
	if n := store.calls.Load(); n != 0 {
		t.Fatalf("credential store calls = %d, want 0: nothing was to be sent", n)
	}
}

// A models.json staged earlier and absent from the working directory is not
// the config source. A checkout restores it while generation waits on the
// credential lookup (an unlock prompt can stay open a long time), and it
// becomes the source: the staged-file guard must protect it from then on, so
// its literal key never reaches the model.
func TestGenerateStaged_ConfigSourceChangedDuringCredentialLookupIsProtected(t *testing.T) {
	requireGit(t)
	provider := gittest.Start(t, "feat: restore", nil)
	loaded, err := os.ReadFile(os.Getenv("GO_LLM_CONFIG"))
	if err != nil {
		t.Fatal(err)
	}
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("XDG_CONFIG_HOME", filepath.Join(home, ".config"))
	t.Setenv("USERPROFILE", home)
	t.Setenv("AppData", filepath.Join(home, "AppData", "Roaming"))
	configDir, err := os.UserConfigDir()
	if err != nil {
		t.Fatal(err)
	}
	writeFile(t, filepath.Join(configDir, "go-llm"), "models.json", string(loaded))
	t.Setenv("GO_LLM_CONFIG", "")
	if err := os.Unsetenv("GO_LLM_CONFIG"); err != nil {
		t.Fatal(err)
	}

	const secret = "sk-restored-literal-key"
	restored := `{"providers":{"x":{"base_url":"https://x.example.com/v1","api_key":"` + secret + `"}}}` + "\n"
	dir := initRepo(t)
	writeFile(t, dir, "models.json", restored)
	writeFile(t, dir, "main.go", mainGo)
	gitCmd(t, dir, "add", "models.json", "main.go")
	if err := os.Remove(filepath.Join(dir, "models.json")); err != nil {
		t.Fatal(err)
	}
	t.Chdir(dir)
	store := &lookupStore{err: ai.ErrCredentialNotFound}
	store.onGet = func() { writeFile(t, dir, "models.json", restored) }
	gen := storeGeneration(t, dir, store)

	_, err = gen.GenerateStaged(ctx(), NewService(), dir)

	if store.calls.Load() == 0 {
		t.Fatal("generation looked no credential up; the test proves nothing")
	}
	for {
		select {
		case body := <-provider.Requests:
			if strings.Contains(string(body), secret) {
				t.Fatal("the restored config source's key reached the model")
			}
			continue
		default:
		}
		break
	}
	if !errors.Is(err, errStagedChangesMoved) {
		t.Fatalf("GenerateStaged() error = %v, want the staged-changes-moved refusal", err)
	}
}

// Unstaging one hunk of a staged file while the credential lookup's unlock
// prompt is open leaves the staged paths as they were, so only a diff read
// after the lookup can leave the withdrawn hunk out of the request.
func TestGenerateStaged_HunkUnstagedDuringCredentialLookupIsNotSent(t *testing.T) {
	requireGit(t)
	provider := gittest.Start(t, "feat: one hunk", nil)
	dir := initRepo(t)
	lines := make([]string, 30)
	for i := range lines {
		lines[i] = fmt.Sprintf("line %d", i)
	}
	file := func(edits map[int]string) string {
		edited := slices.Clone(lines)
		for i, text := range edits {
			edited[i] = text
		}
		return strings.Join(edited, "\n") + "\n"
	}
	writeFile(t, dir, "notes.txt", file(nil))
	gitCmd(t, dir, "add", "notes.txt")
	gitCmd(t, dir, "commit", "-q", "-m", "notes")
	const kept, withdrawn = "kept hunk text", "withdrawn hunk text"
	writeFile(t, dir, "notes.txt", file(map[int]string{2: kept, 26: withdrawn}))
	gitCmd(t, dir, "add", "notes.txt")
	svc := newGolemService(t, dir)
	gen := NewMessageGenerator()
	gen.SetScopeSource(func(root string) (StagedScope, error) {
		scope, err := svc.StagedScope(root)
		model := scope.Model
		scope.Model = func(ctx context.Context) (*ai.GolemModel, error) {
			// The user unstages the second hunk while the prompt is open.
			writeFile(t, dir, "notes.txt", file(map[int]string{2: kept}))
			gitCmd(t, dir, "add", "notes.txt")
			writeFile(t, dir, "notes.txt", file(map[int]string{2: kept, 26: withdrawn}))
			return model(ctx)
		}
		return StagedScope(scope), err
	})

	result, err := gen.GenerateStaged(ctx(), NewService(), dir)

	if err != nil || result.Message != "feat: one hunk" {
		t.Fatalf("GenerateStaged() = %+v, %v, want a message", result, err)
	}
	request := readRequest(t, provider)
	if !strings.Contains(request.body, kept) {
		t.Fatal("the request lacks the hunk still staged; the test proves nothing")
	}
	if strings.Contains(request.body, withdrawn) {
		t.Fatal("the request carries the hunk unstaged during the credential lookup")
	}
}
