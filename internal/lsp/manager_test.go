package lsp

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"firn/internal/lsp/provision"
	"firn/internal/lsp/pythonenv"
)

// newTestManager creates a Manager with a mock transport factory.
func newTestManager(t *testing.T) (*Manager, *eventCollector) {
	t.Helper()

	collector := &eventCollector{}
	mgr := NewManager(collector.emit)
	mgr.registry = &Registry{}

	return mgr, collector
}

// eventCollector captures emitted events for test assertions.
type eventCollector struct {
	mu     sync.Mutex
	events []collectedEvent
	// after, when set, runs after each event is recorded, outside mu, in the
	// goroutine that emitted it.
	after func(event string)
}

type collectedEvent struct {
	name string
	data []any
}

func (ec *eventCollector) emit(event string, data any) {
	var args []any
	if data != nil {
		args = []any{data}
	}
	ec.mu.Lock()
	ec.events = append(ec.events, collectedEvent{name: event, data: args})
	after := ec.after
	ec.mu.Unlock()
	if after != nil {
		after(event)
	}
}

// setAfter installs fn as the collector's after hook.
func (ec *eventCollector) setAfter(fn func(event string)) {
	ec.mu.Lock()
	defer ec.mu.Unlock()
	ec.after = fn
}

func (ec *eventCollector) eventsByName(name string) []collectedEvent {
	ec.mu.Lock()
	defer ec.mu.Unlock()
	var result []collectedEvent
	for _, e := range ec.events {
		if e.name == name {
			result = append(result, e)
		}
	}
	return result
}

func (ec *eventCollector) hasDiagnostics() bool {
	ec.mu.Lock()
	defer ec.mu.Unlock()
	for _, e := range ec.events {
		if e.name == "lsp:diagnostics" {
			return true
		}
	}
	return false
}

func writeTestExecutable(t *testing.T, dir, name string) string {
	t.Helper()

	if runtime.GOOS == "windows" && filepath.Ext(name) == "" {
		name += ".cmd"
	}

	if err := os.MkdirAll(dir, 0755); err != nil {
		t.Fatalf("MkdirAll(%s): %v", dir, err)
	}

	path := filepath.Join(dir, name)
	content := []byte("#!/bin/sh\nexit 0\n")
	if runtime.GOOS == "windows" {
		content = []byte("@echo off\r\nexit /b 0\r\n")
	}

	if err := os.WriteFile(path, content, 0755); err != nil {
		t.Fatalf("WriteFile(%s): %v", path, err)
	}
	return path
}

func TestRegistry_LanguageIDMapping(t *testing.T) {
	r := NewRegistry()

	tests := []struct {
		ext    string
		langID string
		family string
	}{
		{".ts", "typescript", "typescript"},
		{".tsx", "typescriptreact", "typescript"},
		{".js", "javascript", "typescript"},
		{".jsx", "javascriptreact", "typescript"},
		{".mts", "typescript", "typescript"},
		{".cts", "typescript", "typescript"},
		{".mjs", "javascript", "typescript"},
		{".cjs", "javascript", "typescript"},
		{".go", "go", "go"},
		{".py", "python", "python"},
		{".pyw", "python", "python"},
		{".pyi", "python", "python"},
		{".pyt", "python", "python"},
		{".PYT", "python", "python"},
		{".rs", "rust", "rust"},
		{".txt", "", ""},
	}

	for _, tt := range tests {
		if got := r.LanguageIDForExtension(tt.ext); got != tt.langID {
			t.Errorf("LanguageIDForExtension(%q) = %q, want %q", tt.ext, got, tt.langID)
		}
		if got := r.FamilyForExtension(tt.ext); got != tt.family {
			t.Errorf("FamilyForExtension(%q) = %q, want %q", tt.ext, got, tt.family)
		}
	}
}

func TestRegistry_GoServerConfigUsesGoplsFromPath(t *testing.T) {
	r := NewRegistry()
	binDir := t.TempDir()
	goplsPath := writeTestExecutable(t, binDir, "gopls")
	t.Setenv("PATH", binDir)

	workspace := t.TempDir()
	config, err := r.ServerConfigFor("go", workspace)
	if err != nil {
		t.Fatalf("ServerConfigFor(go): %v", err)
	}

	if config.LanguageFamily != "go" {
		t.Errorf("LanguageFamily = %q, want go", config.LanguageFamily)
	}
	if config.Command != goplsPath {
		t.Errorf("Command = %q, want %q", config.Command, goplsPath)
	}
	if len(config.Args) != 0 {
		t.Errorf("Args = %v, want none", config.Args)
	}
	if config.Dir != workspace {
		t.Errorf("Dir = %q, want %q", config.Dir, workspace)
	}
}

func TestRegistry_GoServerConfigUsesDetectedProjectRoot(t *testing.T) {
	r := NewRegistry()
	binDir := t.TempDir()
	writeTestExecutable(t, binDir, "gopls")
	t.Setenv("PATH", binDir)

	repoRoot := t.TempDir()
	moduleRoot := filepath.Join(repoRoot, "services", "api")
	if err := os.MkdirAll(moduleRoot, 0755); err != nil {
		t.Fatalf("MkdirAll: %v", err)
	}

	config, err := r.ServerConfigFor("go", moduleRoot)
	if err != nil {
		t.Fatalf("ServerConfigFor(go): %v", err)
	}

	if config.Dir != moduleRoot {
		t.Errorf("Dir = %q, want detected module root %q", config.Dir, moduleRoot)
	}
}

func TestRegistry_GoServerConfigReportsMissingGopls(t *testing.T) {
	r := NewRegistry()
	t.Setenv("PATH", "")
	// Point HOME at a temp directory so findGoBinary fallback doesn't
	// accidentally find a real gopls installed on the host machine.
	t.Setenv("HOME", t.TempDir())

	_, err := r.ServerConfigFor("go", t.TempDir())
	if err == nil {
		t.Fatal("expected error when gopls is not found")
	}
	// Typed miss: go has no managed provisioner, so it is unprovisionable and
	// the gopls install guidance must be preserved as the hint.
	var miss *ServerMissError
	if !errors.As(err, &miss) {
		t.Fatalf("err = %v, want *ServerMissError", err)
	}
	if miss.Provisionable {
		t.Error("go has no managed provisioner; expected Provisionable=false")
	}
	if !contains(miss.Hint, "go install golang.org/x/tools/gopls@latest") {
		t.Errorf("hint should include install instructions, got: %s", miss.Hint)
	}
}

func TestRegistry_PythonServerConfigPrefersWorkspaceLocalPyright(t *testing.T) {
	r := NewRegistry()
	t.Setenv("VIRTUAL_ENV", "")
	workspace := t.TempDir()
	localBin := filepath.Join(workspace, "node_modules", ".bin")
	if err := os.MkdirAll(localBin, 0755); err != nil {
		t.Fatalf("MkdirAll: %v", err)
	}
	pyrightPath := writeTestExecutable(t, localBin, "pyright-langserver")
	t.Setenv("PATH", "")

	config, err := r.ServerConfigFor("python", workspace)
	if err != nil {
		t.Fatalf("ServerConfigFor(python): %v", err)
	}

	if config.LanguageFamily != "python" {
		t.Errorf("LanguageFamily = %q, want python", config.LanguageFamily)
	}
	if config.Command != pyrightPath {
		t.Errorf("Command = %q, want %q", config.Command, pyrightPath)
	}
	if len(config.Args) != 1 || config.Args[0] != "--stdio" {
		t.Errorf("Args = %v, want [--stdio]", config.Args)
	}
	if config.Dir != workspace {
		t.Errorf("Dir = %q, want %q", config.Dir, workspace)
	}
}

func TestRegistry_PythonServerConfigPrefersActiveVirtualEnvPyright(t *testing.T) {
	r := NewRegistry()
	projectRoot := t.TempDir()

	venvPath := t.TempDir()
	venvPyrightPath := writeTestExecutable(t, pythonVirtualEnvScriptDir(venvPath), "pyright-langserver")
	t.Setenv("VIRTUAL_ENV", venvPath)

	localBin := filepath.Join(projectRoot, "node_modules", ".bin")
	if err := os.MkdirAll(localBin, 0755); err != nil {
		t.Fatalf("MkdirAll: %v", err)
	}
	writeTestExecutable(t, localBin, "pyright-langserver")

	systemBin := t.TempDir()
	writeTestExecutable(t, systemBin, "pyright-langserver")
	t.Setenv("PATH", systemBin)

	config, err := r.ServerConfigFor("python", projectRoot)
	if err != nil {
		t.Fatalf("ServerConfigFor(python): %v", err)
	}

	if config.Command != venvPyrightPath {
		t.Errorf("Command = %q, want active virtualenv %q", config.Command, venvPyrightPath)
	}
	if config.Dir != projectRoot {
		t.Errorf("Dir = %q, want detected project root %q", config.Dir, projectRoot)
	}
}

func TestRegistry_PythonServerConfigUsesProjectVirtualEnvBeforePath(t *testing.T) {
	r := NewRegistry()
	projectRoot := t.TempDir()

	venvPath := filepath.Join(projectRoot, ".venv")
	venvPyrightPath := writeTestExecutable(t, pythonVirtualEnvScriptDir(venvPath), "pyright-langserver")

	systemBin := t.TempDir()
	writeTestExecutable(t, systemBin, "pyright-langserver")
	t.Setenv("PATH", systemBin)

	config, err := r.ServerConfigFor("python", projectRoot)
	if err != nil {
		t.Fatalf("ServerConfigFor(python): %v", err)
	}

	if config.Command != venvPyrightPath {
		t.Errorf("Command = %q, want project virtualenv %q", config.Command, venvPyrightPath)
	}
}

func TestRegistry_PythonServerConfigPrefersDetectedProjectLocalPyright(t *testing.T) {
	r := NewRegistry()
	t.Setenv("VIRTUAL_ENV", "")
	repoRoot := t.TempDir()
	projectRoot := filepath.Join(repoRoot, "services", "api")
	localBin := filepath.Join(projectRoot, "node_modules", ".bin")
	if err := os.MkdirAll(localBin, 0755); err != nil {
		t.Fatalf("MkdirAll: %v", err)
	}
	pyrightPath := writeTestExecutable(t, localBin, "pyright-langserver")

	systemBin := t.TempDir()
	writeTestExecutable(t, systemBin, "pyright-langserver")
	t.Setenv("PATH", systemBin)

	config, err := r.ServerConfigFor("python", projectRoot)
	if err != nil {
		t.Fatalf("ServerConfigFor(python): %v", err)
	}

	if config.Command != pyrightPath {
		t.Errorf("Command = %q, want project-local %q", config.Command, pyrightPath)
	}
	if config.Dir != projectRoot {
		t.Errorf("Dir = %q, want detected project root %q", config.Dir, projectRoot)
	}
}

func TestRegistry_PythonServerConfigReportsMissingPyright(t *testing.T) {
	r := NewRegistry()
	t.Setenv("PATH", "")
	t.Setenv("VIRTUAL_ENV", filepath.Join(t.TempDir(), "missing-venv"))

	_, err := r.ServerConfigFor("python", t.TempDir())
	if err == nil {
		t.Fatal("expected error when pyright-langserver is not found")
	}
	// Typed miss with actionable hint. No managed provisioner is wired on a bare
	// registry, so this resolves as unprovisionable.
	var miss *ServerMissError
	if !errors.As(err, &miss) {
		t.Fatalf("err = %v, want *ServerMissError", err)
	}
	if miss.Provisionable {
		t.Error("no provisioner wired; expected Provisionable=false")
	}
	if !contains(miss.Hint, "basedpyright/pyright") {
		t.Errorf("hint should include install guidance, got: %s", miss.Hint)
	}
}

func pythonVirtualEnvScriptDir(venvPath string) string {
	if runtime.GOOS == "windows" {
		return filepath.Join(venvPath, "Scripts")
	}
	return filepath.Join(venvPath, "bin")
}

func TestRegistry_CaseInsensitive(t *testing.T) {
	r := NewRegistry()
	if got := r.LanguageIDForExtension(".TS"); got != "typescript" {
		t.Errorf("LanguageIDForExtension(.TS) = %q, want typescript", got)
	}
}

func TestManager_DidOpenUnsupported(t *testing.T) {
	mgr, _ := newTestManager(t)
	mgr.SetWorkspaceRoot("/tmp/test")

	ctx := context.Background()
	err := mgr.DidOpen(ctx, "/tmp/test/notes.txt", "", 1, "just some notes")
	if err != nil {
		t.Errorf("DidOpen unsupported file should be no-op, got: %v", err)
	}
}

func TestManager_DocumentSymbolNoServer(t *testing.T) {
	mgr, _ := newTestManager(t)
	mgr.SetWorkspaceRoot("/tmp/test")

	// No language server covers .txt in the test registry, so DocumentSymbol
	// must return (nil, nil) rather than erroring.
	symbols, err := mgr.DocumentSymbol(context.Background(), "/tmp/test/notes.txt")
	if err != nil {
		t.Errorf("DocumentSymbol on unsupported file should not error, got: %v", err)
	}
	if symbols != nil {
		t.Errorf("expected nil symbols for unsupported file, got %+v", symbols)
	}
}

func TestManager_DocumentSymbolProviderFalseSkipsRequest(t *testing.T) {
	mgr, _ := newTestManager(t)
	root := t.TempDir()
	mgr.SetWorkspaceRoot(root)

	path := filepath.Join(root, "main.ts")
	uri, err := FileToURI(path)
	if err != nil {
		t.Fatalf("FileToURI: %v", err)
	}

	transport := newFakeTransport()
	client := NewClient(transport, nil)
	t.Cleanup(func() { _ = transport.Close() })
	client.capabilities = ServerCapabilities{DocumentSymbolProvider: json.RawMessage(`false`)}

	key := serverKey{family: "typescript", workspace: root}
	mgr.mu.Lock()
	mgr.servers[key] = &serverEntry{
		client: client,
		config: &ServerConfig{Command: "typescript-language-server"},
		openDocs: map[string]*docState{
			uri: {refCount: 1, version: 1},
		},
	}
	mgr.docKeys[uri] = key
	mgr.mu.Unlock()

	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	symbols, err := mgr.DocumentSymbol(ctx, path)
	if err != nil {
		t.Fatalf("DocumentSymbol: %v", err)
	}
	if symbols != nil {
		t.Fatalf("symbols = %+v, want nil", symbols)
	}
	select {
	case msg := <-transport.outgoing:
		t.Fatalf("sent %s despite documentSymbolProvider=false", msg.Method)
	default:
	}
}

func TestDocumentSymbolSupported(t *testing.T) {
	tests := []struct {
		name string
		raw  json.RawMessage
		want bool
	}{
		{name: "missing", raw: nil, want: false},
		{name: "null", raw: json.RawMessage(`null`), want: false},
		{name: "false", raw: json.RawMessage(`false`), want: false},
		{name: "true", raw: json.RawMessage(`true`), want: true},
		{name: "options", raw: json.RawMessage(`{"workDoneProgress":true}`), want: true},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := documentSymbolSupported(tt.raw); got != tt.want {
				t.Fatalf("documentSymbolSupported(%s) = %v, want %v", string(tt.raw), got, tt.want)
			}
		})
	}
}

func TestManager_SetWorkspaceRootClearsStoppedFlag(t *testing.T) {
	mgr, _ := newTestManager(t)
	mgr.SetWorkspaceRoot("/tmp/old")
	mgr.ShutdownAll(time.Millisecond)

	mgr.mu.Lock()
	stoppedAfterShutdown := mgr.stopped
	mgr.mu.Unlock()
	if !stoppedAfterShutdown {
		t.Fatal("stopped should be true after ShutdownAll")
	}

	mgr.SetWorkspaceRoot("/tmp/new")

	mgr.mu.Lock()
	stoppedAfterSwitch := mgr.stopped
	mgr.mu.Unlock()
	if stoppedAfterSwitch {
		t.Fatal("stopped should be false after setting a new workspace root")
	}
}

func TestManager_InitializingServerAbandonedAfterWorkspaceSwitch(t *testing.T) {
	if os.Getenv("FIRN_MOCK_LSP") == "1" {
		t.Skip("running as mock server")
	}

	oldWorkspace := t.TempDir()
	newWorkspace := t.TempDir()
	collector := &eventCollector{}
	mgr := &Manager{
		registry: NewRegistry(),
		emitter:  collector.emit,
		servers:  make(map[serverKey]*serverEntry),
		docKeys:  make(map[string]serverKey),
	}
	mgr.SetWorkspaceRoot(oldWorkspace)

	config := &ServerConfig{
		LanguageFamily: "typescript",
		Command:        os.Args[0],
		Args:           []string{"-test.run=^TestMockServerProcess$"},
	}

	t.Setenv("FIRN_MOCK_LSP", "1")
	t.Setenv("FIRN_MOCK_LSP_INITIALIZE_DELAY_MS", "200")

	key := serverKey{family: "typescript", workspace: oldWorkspace}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	type startResult struct {
		entry *serverEntry
		err   error
	}
	resultCh := make(chan startResult, 1)
	lifetime := mgr.workspaceContext()
	go func() {
		entry, err := mgr.startServer(ctx, lifetime, key, config)
		resultCh <- startResult{entry: entry, err: err}
	}()

	time.Sleep(50 * time.Millisecond)
	mgr.ShutdownAll(time.Second)
	mgr.SetWorkspaceRoot(newWorkspace)

	var result startResult
	select {
	case result = <-resultCh:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for delayed startServer")
	}

	if result.err == nil {
		t.Fatal("expected stale initializing server to return an error")
	}
	if result.entry != nil {
		t.Fatal("expected stale initializing server not to return an entry")
	}

	mgr.mu.Lock()
	_, oldExists := mgr.servers[key]
	serverCount := len(mgr.servers)
	mgr.mu.Unlock()
	if oldExists || serverCount != 0 {
		t.Fatalf("stale server remained registered: oldExists=%v serverCount=%d", oldExists, serverCount)
	}

	for _, event := range collector.eventsByName("lsp:status") {
		if len(event.data) == 0 {
			continue
		}
		status, ok := event.data[0].(ServerStatus)
		if ok && status.Workspace == oldWorkspace && status.State == "ready" {
			t.Fatal("stale initializing server emitted ready after workspace switch")
		}
	}
}

func TestManager_InitializeFailureStatusIncludesBoundedStderrAndCommand(t *testing.T) {
	if os.Getenv("FIRN_MOCK_LSP") == "1" {
		t.Skip("running as mock server")
	}

	workspace := t.TempDir()
	mgr, collector := newTestManager(t)
	mgr.SetWorkspaceRoot(workspace)

	stderrPrefix := "mock initialize failed: "
	stderrBody := strings.Repeat("x", maxStderrCapture+256) + "UNCAPTURED_TAIL"
	t.Setenv("FIRN_MOCK_LSP", "1")
	t.Setenv("FIRN_MOCK_LSP_INITIALIZE_STDERR", stderrPrefix+stderrBody)

	key := serverKey{family: "typescript", workspace: workspace}
	config := &ServerConfig{
		LanguageFamily: "typescript",
		Command:        os.Args[0],
		Args:           []string{"-test.run=^TestMockServerProcess$"},
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	_, err := mgr.startServer(ctx, mgr.workspaceContext(), key, config)
	if err == nil {
		t.Fatal("expected initialize failure")
	}
	if !strings.Contains(err.Error(), stderrPrefix) {
		t.Fatalf("returned error should include stderr prefix, got: %s", err)
	}
	if strings.Contains(err.Error(), "UNCAPTURED_TAIL") {
		t.Fatalf("returned error should include bounded stderr, got tail in: %s", err)
	}

	var errorStatus *ServerStatus
	for _, event := range collector.eventsByName("lsp:status") {
		if len(event.data) == 0 {
			continue
		}
		status, ok := event.data[0].(ServerStatus)
		if ok && status.State == "error" && status.Family == key.family && status.Workspace == key.workspace {
			errorStatus = &status
		}
	}
	if errorStatus == nil {
		t.Fatal("expected error status event")
	}
	if errorStatus.Command != os.Args[0] {
		t.Fatalf("status command = %q, want %q", errorStatus.Command, os.Args[0])
	}
	if !strings.Contains(errorStatus.Error, stderrPrefix) {
		t.Fatalf("status error should include stderr prefix, got: %s", errorStatus.Error)
	}
	if strings.Contains(errorStatus.Error, "UNCAPTURED_TAIL") {
		t.Fatalf("status error should include bounded stderr, got tail in: %s", errorStatus.Error)
	}
}

func TestManager_DropsDiagnosticsAfterWorkspaceSwitch(t *testing.T) {
	oldWorkspace := t.TempDir()
	newWorkspace := t.TempDir()
	mgr, collector := newTestManager(t)
	mgr.SetWorkspaceRoot(oldWorkspace)
	mgr.SetWorkspaceRoot(newWorkspace)

	uri, err := FileToURI(filepath.Join(oldWorkspace, "main.ts"))
	if err != nil {
		t.Fatalf("FileToURI: %v", err)
	}
	paramsJSON, err := json.Marshal(PublishDiagnosticsParams{
		URI: uri,
		Diagnostics: []Diagnostic{
			{
				Range:   Range{Start: Position{Line: 0, Character: 0}, End: Position{Line: 0, Character: 1}},
				Message: "stale diagnostic",
			},
		},
	})
	if err != nil {
		t.Fatalf("Marshal: %v", err)
	}

	mgr.handleNotification(serverKey{family: "typescript", workspace: oldWorkspace}, "textDocument/publishDiagnostics", paramsJSON)

	if diagnostics := collector.eventsByName("lsp:diagnostics"); len(diagnostics) != 0 {
		t.Fatalf("expected stale diagnostics to be dropped, got %d events", len(diagnostics))
	}
}

func TestManager_StartupFailureStatusIncludesCommandAndInstallHint(t *testing.T) {
	workspace := t.TempDir()
	mgr, collector := newTestManager(t)
	mgr.SetWorkspaceRoot(workspace)

	// Make gopls resolution fail deterministically regardless of the host: clear
	// PATH (defeats exec.LookPath) and point the well-known-dir fallback at an
	// empty temp dir (defeats findGoBinary, which otherwise resolves $HOME/go/bin
	// or /opt/homebrew/bin on a developer machine that has gopls installed).
	t.Setenv("PATH", "")
	emptyDir := t.TempDir()
	origDirs := goBinarySearchDirs
	goBinarySearchDirs = func() []string { return []string{emptyDir} }
	t.Cleanup(func() { goBinarySearchDirs = origDirs })

	err := mgr.DidOpen(context.Background(), filepath.Join(workspace, "main.go"), "go", 1, "package main")
	if err == nil {
		t.Fatal("expected missing gopls error")
	}

	statusEvents := collector.eventsByName("lsp:status")
	if len(statusEvents) == 0 {
		t.Fatal("expected lsp:status event")
	}

	last := statusEvents[len(statusEvents)-1]
	if len(last.data) != 1 {
		t.Fatalf("status event data len = %d, want 1", len(last.data))
	}
	status, ok := last.data[0].(ServerStatus)
	if !ok {
		t.Fatalf("status payload type = %T, want ServerStatus", last.data[0])
	}
	if status.Family != "go" {
		t.Fatalf("status family = %q, want go", status.Family)
	}
	if status.Workspace != workspace {
		t.Fatalf("status workspace = %q, want %q", status.Workspace, workspace)
	}
	if status.Command != "gopls" {
		t.Fatalf("status command = %q, want gopls", status.Command)
	}
	if status.State != "error" {
		t.Fatalf("status state = %q, want error", status.State)
	}
	if !strings.Contains(status.Error, "go install golang.org/x/tools/gopls@latest") {
		t.Fatalf("status error should include install guidance, got: %s", status.Error)
	}
}

func TestManager_NoWorkspaceRoot(t *testing.T) {
	mgr, _ := newTestManager(t)

	ctx := context.Background()
	err := mgr.DidOpen(ctx, "/tmp/test/main.ts", "", 1, "const x = 1;")
	if err == nil {
		t.Error("expected error when workspace root is not set")
	}
}

func TestHover_UnsupportedPath_ReturnsNil(t *testing.T) {
	mgr := NewManager(nil)
	mgr.SetWorkspaceRoot("/tmp/ws")
	result, err := mgr.Hover(context.Background(), "/tmp/ws/readme.md", 0, 0)
	if err != nil {
		t.Fatalf("expected nil error for unsupported path, got: %v", err)
	}
	if result != nil {
		t.Fatalf("expected nil result for unsupported path, got: %+v", result)
	}
}

func TestDefinition_UnsupportedPath_ReturnsNil(t *testing.T) {
	mgr := NewManager(nil)
	mgr.SetWorkspaceRoot("/tmp/ws")
	result, err := mgr.Definition(context.Background(), "/tmp/ws/readme.md", 0, 0)
	if err != nil {
		t.Fatalf("expected nil error for unsupported path, got: %v", err)
	}
	if result != nil {
		t.Fatalf("expected nil result for unsupported path, got: %+v", result)
	}
}

func TestComplete_UnsupportedPath_ReturnsNil(t *testing.T) {
	mgr := NewManager(nil)
	mgr.SetWorkspaceRoot("/tmp/ws")
	result, err := mgr.Complete(context.Background(), "/tmp/ws/readme.md", 0, 0, "")
	if err != nil {
		t.Fatalf("expected nil error for unsupported path, got: %v", err)
	}
	if result != nil {
		t.Fatalf("expected nil result for unsupported path, got: %+v", result)
	}
}

func TestManager_GetStatusEmpty(t *testing.T) {
	mgr, _ := newTestManager(t)
	statuses := mgr.GetStatus()
	if len(statuses) != 0 {
		t.Errorf("GetStatus on empty manager = %d servers, want 0", len(statuses))
	}
}

func TestManager_ShutdownAllEmpty(t *testing.T) {
	mgr, _ := newTestManager(t)
	mgr.ShutdownAll(time.Second)
}

// startMockManager creates a Manager with a running mock LSP server.
// Returns the manager, event collector, and the server key.
func startMockManager(t *testing.T) (*Manager, *eventCollector, serverKey) {
	t.Helper()

	tmpDir := t.TempDir()
	collector := &eventCollector{}
	mgr := &Manager{
		registry: NewRegistry(),
		emitter:  collector.emit,
		servers:  make(map[serverKey]*serverEntry),
		docKeys:  make(map[string]serverKey),
	}
	mgr.SetWorkspaceRoot(tmpDir)

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	t.Cleanup(cancel)

	key := serverKey{family: "typescript", workspace: tmpDir}
	config := &ServerConfig{
		LanguageFamily: "typescript",
		Command:        os.Args[0],
		Args:           []string{"-test.run=^TestMockServerProcess$"},
	}

	t.Setenv("FIRN_MOCK_LSP", "1")

	_, err := mgr.startServer(ctx, mgr.workspaceContext(), key, config)
	if err != nil {
		t.Fatalf("startServer: %v", err)
	}

	t.Cleanup(func() {
		mgr.ShutdownAll(5 * time.Second)
	})

	return mgr, collector, key
}

func TestManager_IntegrationWithMockServer(t *testing.T) {
	if os.Getenv("FIRN_MOCK_LSP") == "1" {
		t.Skip("running as mock server")
	}

	mgr, collector, key := startMockManager(t)
	tmpDir := key.workspace

	// Verify server is ready
	statuses := mgr.GetStatus()
	if len(statuses) != 1 {
		t.Fatalf("expected 1 server, got %d", len(statuses))
	}
	if statuses[0].State != "ready" {
		t.Errorf("server state = %q, want ready", statuses[0].State)
	}
	// Mock server advertises triggerCharacters: [".", ":"]
	if len(statuses[0].CompletionTriggerCharacters) != 2 {
		t.Errorf("CompletionTriggerCharacters = %v, want 2 entries", statuses[0].CompletionTriggerCharacters)
	}

	// Use Manager.DidOpen (not direct client call)
	tsFile := filepath.Join(tmpDir, "main.ts")
	_ = os.WriteFile(tsFile, []byte("const x: number = 1;"), 0644)

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	if err := mgr.DidOpen(ctx, tsFile, "typescript", 1, "const x: number = 1;"); err != nil {
		t.Fatalf("DidOpen: %v", err)
	}

	// Wait for diagnostics
	waitFor(t, 3*time.Second, "diagnostics", collector.hasDiagnostics)

	// Test hover via manager
	hover, err := mgr.Hover(ctx, tsFile, 0, 0)
	if err != nil {
		t.Fatalf("Hover: %v", err)
	}
	if hover == nil {
		t.Fatal("Hover returned nil")
	}

	// Test completion via manager
	list, err := mgr.Complete(ctx, tsFile, 0, 0, "")
	if err != nil {
		t.Fatalf("Complete: %v", err)
	}
	if list == nil || len(list.Items) == 0 {
		t.Fatal("Complete returned no items")
	}

	// Test definition via manager
	locs, err := mgr.Definition(ctx, tsFile, 0, 0)
	if err != nil {
		t.Fatalf("Definition: %v", err)
	}
	if len(locs) == 0 {
		t.Fatal("Definition returned no locations")
	}

	// Verify document is tracked
	mgr.mu.Lock()
	entry := mgr.servers[key]
	docCount := len(entry.openDocs)
	mgr.mu.Unlock()
	if docCount != 1 {
		t.Errorf("open doc count = %d, want 1", docCount)
	}

	// Verify status events were emitted
	statusEvents := collector.eventsByName("lsp:status")
	if len(statusEvents) == 0 {
		t.Error("no lsp:status events emitted")
	}
}

func TestManager_ZeroDocTeardown(t *testing.T) {
	if os.Getenv("FIRN_MOCK_LSP") == "1" {
		t.Skip("running as mock server")
	}

	mgr, _, key := startMockManager(t)
	tmpDir := key.workspace

	tsFile := filepath.Join(tmpDir, "main.ts")
	_ = os.WriteFile(tsFile, []byte("const x = 1;"), 0644)

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	// Open a file
	if err := mgr.DidOpen(ctx, tsFile, "typescript", 1, "const x = 1;"); err != nil {
		t.Fatalf("DidOpen: %v", err)
	}

	// Verify server is running
	mgr.mu.Lock()
	_, serverExists := mgr.servers[key]
	mgr.mu.Unlock()
	if !serverExists {
		t.Fatal("server should exist after DidOpen")
	}

	// Close the file — should tear down the server
	if err := mgr.DidClose(ctx, tsFile); err != nil {
		t.Fatalf("DidClose: %v", err)
	}

	// Verify server was removed
	mgr.mu.Lock()
	_, serverExists = mgr.servers[key]
	mgr.mu.Unlock()
	if serverExists {
		t.Error("server should be removed after closing last document")
	}
}

func TestManager_RefCounting(t *testing.T) {
	if os.Getenv("FIRN_MOCK_LSP") == "1" {
		t.Skip("running as mock server")
	}

	mgr, _, key := startMockManager(t)
	tmpDir := key.workspace

	tsFile := filepath.Join(tmpDir, "main.ts")
	_ = os.WriteFile(tsFile, []byte("const x = 1;"), 0644)

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	// Open the same file twice (simulating two panes/tabs)
	if err := mgr.DidOpen(ctx, tsFile, "typescript", 1, "const x = 1;"); err != nil {
		t.Fatalf("DidOpen 1: %v", err)
	}
	if err := mgr.DidOpen(ctx, tsFile, "typescript", 1, "const x = 1;"); err != nil {
		t.Fatalf("DidOpen 2: %v", err)
	}

	// Verify refCount is 2
	uri, _ := FileToURI(tsFile)
	mgr.mu.Lock()
	entry := mgr.servers[key]
	ds := entry.openDocs[uri]
	mgr.mu.Unlock()
	if ds.refCount != 2 {
		t.Fatalf("refCount = %d, want 2", ds.refCount)
	}

	// Close once — server should still be running
	if err := mgr.DidClose(ctx, tsFile); err != nil {
		t.Fatalf("DidClose 1: %v", err)
	}

	mgr.mu.Lock()
	_, serverExists := mgr.servers[key]
	ds = entry.openDocs[uri]
	mgr.mu.Unlock()
	if !serverExists {
		t.Error("server should still exist after first close (refCount was 2)")
	}
	if ds.refCount != 1 {
		t.Errorf("refCount after first close = %d, want 1", ds.refCount)
	}

	// Close again — should tear down
	if err := mgr.DidClose(ctx, tsFile); err != nil {
		t.Fatalf("DidClose 2: %v", err)
	}

	mgr.mu.Lock()
	_, serverExists = mgr.servers[key]
	mgr.mu.Unlock()
	if serverExists {
		t.Error("server should be removed after closing last reference")
	}
}

func TestManager_ConcurrentMultiFile(t *testing.T) {
	if os.Getenv("FIRN_MOCK_LSP") == "1" {
		t.Skip("running as mock server")
	}

	mgr, collector, key := startMockManager(t)
	tmpDir := key.workspace

	// Create multiple TS files
	files := []string{"a.ts", "b.tsx", "c.js"}
	for _, f := range files {
		_ = os.WriteFile(filepath.Join(tmpDir, f), []byte("const x = 1;"), 0644)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	// Open 3 files concurrently via Manager API
	var wg sync.WaitGroup
	for _, f := range files {
		wg.Add(1)
		go func(filename string) {
			defer wg.Done()
			path := filepath.Join(tmpDir, filename)
			_ = mgr.DidOpen(ctx, path, "", 1, "const x = 1;")
		}(f)
	}
	wg.Wait()

	// Verify all 3 are tracked
	mgr.mu.Lock()
	entry := mgr.servers[key]
	docCount := len(entry.openDocs)
	mgr.mu.Unlock()
	if docCount != 3 {
		t.Fatalf("open doc count = %d, want 3", docCount)
	}

	// Edit two files concurrently via Manager API
	for _, f := range files[:2] {
		wg.Add(1)
		go func(filename string) {
			defer wg.Done()
			path := filepath.Join(tmpDir, filename)
			_ = mgr.DidChange(path, 2, []TextDocumentContentChangeEvent{
				{Text: "const x = 2;"},
			})
		}(f)
	}
	wg.Wait()

	// Close one file via Manager API — should keep server running
	closePath := filepath.Join(tmpDir, files[0])
	_ = mgr.DidClose(ctx, closePath)

	mgr.mu.Lock()
	remaining := len(entry.openDocs)
	mgr.mu.Unlock()
	if remaining != 2 {
		t.Errorf("after closing 1 of 3: doc count = %d, want 2", remaining)
	}

	// Server should still be running
	if entry.client.State() != ClientStateReady {
		t.Errorf("server state after partial close = %d, want Ready", entry.client.State())
	}

	// Wait for diagnostics from the concurrent operations
	waitFor(t, 3*time.Second, "diagnostics", collector.hasDiagnostics)
}

func TestManager_DiagnosticsRouting(t *testing.T) {
	if os.Getenv("FIRN_MOCK_LSP") == "1" {
		t.Skip("running as mock server")
	}

	mgr, _, key := startMockManager(t)
	tmpDir := key.workspace

	var diagMu sync.Mutex
	var diagnostics []PublishDiagnosticsParams

	mgr.emitter = func(event string, data any) {
		if event == "lsp:diagnostics" {
			diagMu.Lock()
			defer diagMu.Unlock()
			payload, ok := data.(map[string]any)
			if !ok {
				return
			}
			uri, _ := payload["uri"].(string)
			diags, _ := payload["diagnostics"].([]Diagnostic)
			version, _ := payload["version"].(int)
			diagnostics = append(diagnostics, PublishDiagnosticsParams{
				URI:         uri,
				Version:     version,
				Diagnostics: diags,
			})
		}
	}

	tsFile := filepath.Join(tmpDir, "main.ts")
	_ = os.WriteFile(tsFile, []byte("const x = 1;"), 0644)

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	// Open via Manager API
	if err := mgr.DidOpen(ctx, tsFile, "typescript", 1, "const x = 1;"); err != nil {
		t.Fatalf("DidOpen: %v", err)
	}
	uri, _ := FileToURI(tsFile)

	// Wait for diagnostics
	waitFor(t, 3*time.Second, "diagnostics", func() bool {
		diagMu.Lock()
		defer diagMu.Unlock()
		return len(diagnostics) > 0
	})

	diagMu.Lock()
	first := diagnostics[0]
	diagMu.Unlock()

	if first.URI != uri {
		t.Errorf("diagnostic URI = %q, want %q", first.URI, uri)
	}
	if len(first.Diagnostics) == 0 {
		t.Error("expected at least one diagnostic")
	} else if first.Diagnostics[0].Severity != SeverityError {
		t.Errorf("diagnostic severity = %d, want %d", first.Diagnostics[0].Severity, SeverityError)
	}
}

func TestManager_CrashRestart(t *testing.T) {
	if os.Getenv("FIRN_MOCK_LSP") == "1" {
		t.Skip("running as mock server")
	}

	mgr, collector, key := startMockManager(t)
	tmpDir := key.workspace

	tsFile := filepath.Join(tmpDir, "main.ts")
	if err := os.WriteFile(tsFile, []byte("const x = 1;"), 0644); err != nil {
		t.Fatalf("WriteFile: %v", err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	if err := mgr.DidOpen(ctx, tsFile, "typescript", 1, "const x = 1;"); err != nil {
		t.Fatalf("DidOpen: %v", err)
	}

	uri, err := FileToURI(tsFile)
	if err != nil {
		t.Fatalf("FileToURI: %v", err)
	}

	mgr.mu.Lock()
	oldEntry := mgr.servers[key]
	transport, ok := oldEntry.client.transport.(*StdioTransport)
	mgr.mu.Unlock()
	if !ok {
		t.Fatalf("transport type = %T, want *StdioTransport", oldEntry.client.transport)
	}

	if err := transport.cmd.Process.Kill(); err != nil {
		t.Fatalf("Kill: %v", err)
	}

	waitFor(t, 5*time.Second, "reconnect event", func() bool {
		return len(collector.eventsByName("lsp:reconnect")) > 0
	})

	waitFor(t, 5*time.Second, "server restart", func() bool {
		mgr.mu.Lock()
		defer mgr.mu.Unlock()
		current, ok := mgr.servers[key]
		return ok && current != oldEntry && current.client.State() == ClientStateReady
	})

	reconnectEvents := collector.eventsByName("lsp:reconnect")
	reconnect := reconnectEvents[len(reconnectEvents)-1]
	if len(reconnect.data) != 1 {
		t.Fatalf("reconnect event data len = %d, want 1", len(reconnect.data))
	}
	payload, ok := reconnect.data[0].(map[string]any)
	if !ok {
		t.Fatalf("reconnect payload type = %T, want map[string]any", reconnect.data[0])
	}

	if family, _ := payload["family"].(string); family != key.family {
		t.Errorf("reconnect family = %q, want %q", family, key.family)
	}
	if workspace, _ := payload["workspace"].(string); workspace != key.workspace {
		t.Errorf("reconnect workspace = %q, want %q", workspace, key.workspace)
	}
	docs, ok := payload["documents"].([]string)
	if !ok {
		t.Fatalf("reconnect documents type = %T, want []string", payload["documents"])
	}
	if len(docs) != 1 || docs[0] != uri {
		t.Errorf("reconnect documents = %v, want [%q]", docs, uri)
	}

	mgr.mu.Lock()
	newEntry := mgr.servers[key]
	mgr.mu.Unlock()
	if newEntry.crashCount != 1 {
		t.Fatalf("crashCount after restart = %d, want 1", newEntry.crashCount)
	}

	statusEvents := collector.eventsByName("lsp:status")
	var sawCrashStatus bool
	for _, event := range statusEvents {
		if len(event.data) == 0 {
			continue
		}
		status, ok := event.data[0].(ServerStatus)
		if ok && status.State == "error" && status.Family == key.family && status.Workspace == key.workspace {
			sawCrashStatus = true
			break
		}
	}
	if !sawCrashStatus {
		t.Error("expected crash status event before restart")
	}

	// Simulate the frontend reconnect flow by re-opening the document on the restarted server.
	if err := mgr.DidOpen(ctx, tsFile, "typescript", 2, "const x = 2;"); err != nil {
		t.Fatalf("DidOpen after restart: %v", err)
	}

	mgr.mu.Lock()
	ds := newEntry.openDocs[uri]
	mgr.mu.Unlock()
	if ds == nil {
		t.Fatal("document state missing after reconnect DidOpen")
	}
	if ds.refCount != 1 {
		t.Errorf("refCount after reconnect DidOpen = %d, want 1", ds.refCount)
	}
	if ds.version != 2 {
		t.Errorf("version after reconnect DidOpen = %d, want 2", ds.version)
	}
}

// Giving up on a crashing server must not forget the files open on it: Retry
// starts a new one, which has to stay up for them and ask for them again.
func TestRetryAfterCrashGiveUp_restoresOpenFiles(t *testing.T) {
	if os.Getenv("FIRN_MOCK_LSP") == "1" {
		t.Skip("running as mock server")
	}
	t.Setenv("FIRN_MOCK_LSP", "1")

	mgr, collector, workspace, key := newRunningPythonManager(t)
	open := map[string]string{}
	a := openPy(t, mgr, workspace, "a.py", open)
	mgr.mu.Lock()
	entry := mgr.servers[key]
	entry.crashCount = maxCrashRetries // the next crash is one too many
	mgr.mu.Unlock()
	if err := entry.client.transport.(*StdioTransport).cmd.Process.Kill(); err != nil {
		t.Fatalf("Kill: %v", err)
	}
	waitFor(t, 5*time.Second, "the manager to give up", func() bool {
		s, ok := latestPythonStatus(collector)
		return ok && s.State == "error" && s.Action == "retry"
	})

	if err := mgr.RetryProvision("python", workspace); err != nil {
		t.Fatalf("RetryProvision: %v", err)
	}
	waitFor(t, 5*time.Second, "lsp:reconnect", func() bool {
		return slices.Contains(reconnectDocsSince(collector, workspace, 0), a)
	})
	answerReconnects(t, mgr, collector, workspace, 0, open)
	if got := docRefCount(mgr, key, a); got != 1 {
		t.Errorf("a.py refCount = %d, want 1", got)
	}
}

func TestManager_CrashGiveUpAfterMaxRetries(t *testing.T) {
	if os.Getenv("FIRN_MOCK_LSP") == "1" {
		t.Skip("running as mock server")
	}

	mgr, collector, key := startMockManager(t)
	tmpDir := key.workspace

	tsFile := filepath.Join(tmpDir, "main.ts")
	if err := os.WriteFile(tsFile, []byte("const x = 1;"), 0644); err != nil {
		t.Fatalf("WriteFile: %v", err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	if err := mgr.DidOpen(ctx, tsFile, "typescript", 1, "const x = 1;"); err != nil {
		t.Fatalf("DidOpen: %v", err)
	}

	mgr.mu.Lock()
	entry := mgr.servers[key]
	entry.crashCount = maxCrashRetries
	transport, ok := entry.client.transport.(*StdioTransport)
	mgr.mu.Unlock()
	if !ok {
		t.Fatalf("transport type = %T, want *StdioTransport", entry.client.transport)
	}

	if err := transport.cmd.Process.Kill(); err != nil {
		t.Fatalf("Kill: %v", err)
	}

	waitFor(t, 3*time.Second, "lsp:error event", func() bool {
		return len(collector.eventsByName("lsp:error")) > 0
	})

	mgr.mu.Lock()
	_, serverExists := mgr.servers[key]
	mgr.mu.Unlock()
	if serverExists {
		t.Fatal("server should be removed after exceeding max crash retries")
	}

	if reconnects := collector.eventsByName("lsp:reconnect"); len(reconnects) != 0 {
		t.Fatalf("unexpected reconnect events after giving up: %d", len(reconnects))
	}

	errorEvents := collector.eventsByName("lsp:error")
	lastError := errorEvents[len(errorEvents)-1]
	if len(lastError.data) != 1 {
		t.Fatalf("lsp:error data len = %d, want 1", len(lastError.data))
	}
	payload, ok := lastError.data[0].(map[string]string)
	if !ok {
		t.Fatalf("lsp:error payload type = %T, want map[string]string", lastError.data[0])
	}
	if payload["family"] != key.family {
		t.Errorf("lsp:error family = %q, want %q", payload["family"], key.family)
	}
	if payload["workspace"] != key.workspace {
		t.Errorf("lsp:error workspace = %q, want %q", payload["workspace"], key.workspace)
	}
	if payload["message"] == "" {
		t.Error("expected non-empty lsp:error message")
	}
}

// waitFor polls a condition with a timeout, failing the test if not satisfied.
func waitFor(t *testing.T, timeout time.Duration, desc string, cond func() bool) {
	t.Helper()
	deadline := time.After(timeout)
	for {
		if cond() {
			return
		}
		select {
		case <-deadline:
			t.Fatalf("timed out waiting for %s", desc)
		default:
			time.Sleep(10 * time.Millisecond)
		}
	}
}

// --- Per-project-root routing (#20) ---

func TestManager_ProjectRootForPath_TypeScriptUsesNearestMarker(t *testing.T) {
	mgr, _ := newTestManager(t)
	ws := t.TempDir()
	touch(t, filepath.Join(ws, "package.json"))              // repo-root
	touch(t, filepath.Join(ws, "frontend", "tsconfig.json")) // package-local
	file := filepath.Join(ws, "frontend", "src", "App.tsx")
	touch(t, file)
	mgr.SetWorkspaceRoot(ws)

	root, err := mgr.projectRootForPath("typescript", file)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	want := filepath.Join(ws, "frontend")
	if root != want {
		t.Errorf("root = %q, want %q (nearest tsconfig.json should win)", root, want)
	}
}

func TestManager_ProjectRootForPath_GoUsesNearestGoMod(t *testing.T) {
	mgr, _ := newTestManager(t)
	ws := t.TempDir()
	touch(t, filepath.Join(ws, "go.mod"))
	touch(t, filepath.Join(ws, "cmd", "tool", "go.mod"))
	file := filepath.Join(ws, "cmd", "tool", "main.go")
	touch(t, file)
	mgr.SetWorkspaceRoot(ws)

	root, err := mgr.projectRootForPath("go", file)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	want := filepath.Join(ws, "cmd", "tool")
	if root != want {
		t.Errorf("Go project root = %q, want nearest go.mod root %q", root, want)
	}
}

func TestManager_ProjectRootForPath_RustUsesNearestCargoToml(t *testing.T) {
	mgr, _ := newTestManager(t)
	ws := t.TempDir()
	touch(t, filepath.Join(ws, "Cargo.toml"))
	touch(t, filepath.Join(ws, "crates", "tool", "Cargo.toml"))
	file := filepath.Join(ws, "crates", "tool", "src", "main.rs")
	touch(t, file)
	mgr.SetWorkspaceRoot(ws)

	root, err := mgr.projectRootForPath("rust", file)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	want := filepath.Join(ws, "crates", "tool")
	if root != want {
		t.Errorf("Rust project root = %q, want nearest Cargo.toml root %q", root, want)
	}
}

func TestManager_ProjectRootForPath_PythonUsesNearestProjectMarker(t *testing.T) {
	for _, marker := range []string{"pyproject.toml", "requirements.txt", "setup.py"} {
		t.Run(marker, func(t *testing.T) {
			mgr, _ := newTestManager(t)
			ws := t.TempDir()
			touch(t, filepath.Join(ws, "pyproject.toml"))

			project := filepath.Join(ws, "service")
			touch(t, filepath.Join(project, marker))
			file := filepath.Join(project, "src", "app.py")
			touch(t, file)
			mgr.SetWorkspaceRoot(ws)

			root, err := mgr.projectRootForPath("python", file)
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if root != project {
				t.Errorf("Python project root = %q, want nearest %s root %q", root, marker, project)
			}
		})
	}
}

func TestManager_ProjectRootForPath_PathOutsideWorkspaceReturnsError(t *testing.T) {
	mgr, _ := newTestManager(t)
	ws := t.TempDir()
	outside := t.TempDir()
	file := filepath.Join(outside, "stray.ts")
	touch(t, file)
	mgr.SetWorkspaceRoot(ws)

	_, err := mgr.projectRootForPath("typescript", file)
	if !errors.Is(err, ErrPathOutsideWorkspace) {
		t.Fatalf("got error %v, want ErrPathOutsideWorkspace", err)
	}
}

func TestManager_ProjectRootForPath_NoWorkspaceReturnsSentinel(t *testing.T) {
	mgr, _ := newTestManager(t)
	_, err := mgr.projectRootForPath("typescript", "/tmp/foo.ts")
	if !errors.Is(err, errNoWorkspaceRoot) {
		t.Fatalf("got error %v, want errNoWorkspaceRoot", err)
	}
}

func TestManager_DidOpen_PathOutsideWorkspaceIsSilentNoop(t *testing.T) {
	mgr, collector := newTestManager(t)
	ws := t.TempDir()
	outside := t.TempDir()
	file := filepath.Join(outside, "stray.ts")
	touch(t, file)
	mgr.SetWorkspaceRoot(ws)

	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()

	if err := mgr.DidOpen(ctx, file, "typescript", 1, ""); err != nil {
		t.Fatalf("DidOpen for out-of-workspace path must be a silent no-op, got %v", err)
	}
	mgr.mu.Lock()
	serverCount := len(mgr.servers)
	mgr.mu.Unlock()
	if serverCount != 0 {
		t.Errorf("expected no servers, got %d", serverCount)
	}
	if len(collector.eventsByName("lsp:status")) != 0 {
		t.Errorf("expected no status events for out-of-workspace path")
	}
}

// startMockManagerAtRoot starts a mock LSP server at the given project root
// inside the active workspace, returning the manager and the server key. The
// caller is responsible for SetWorkspaceRoot before calling.
func startMockServerAt(t *testing.T, mgr *Manager, family, root string) serverKey {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	t.Cleanup(cancel)

	t.Setenv("FIRN_MOCK_LSP", "1")

	key := serverKey{family: family, workspace: root}
	cfg := &ServerConfig{
		LanguageFamily: family,
		Command:        os.Args[0],
		Args:           []string{"-test.run=^TestMockServerProcess$"},
	}
	if _, err := mgr.startServer(ctx, mgr.workspaceContext(), key, cfg); err != nil {
		t.Fatalf("startServer at %s: %v", root, err)
	}
	return key
}

func TestManager_DistinctProjectRootsKeepSeparateServers(t *testing.T) {
	if os.Getenv("FIRN_MOCK_LSP") == "1" {
		t.Skip("running as mock server")
	}

	ws := t.TempDir()
	touch(t, filepath.Join(ws, "frontend", "tsconfig.json"))
	touch(t, filepath.Join(ws, "admin", "package.json"))
	fileA := filepath.Join(ws, "frontend", "src", "a.ts")
	fileB := filepath.Join(ws, "admin", "src", "b.ts")
	touch(t, fileA)
	touch(t, fileB)

	collector := &eventCollector{}
	mgr := &Manager{
		registry: NewRegistry(),
		emitter:  collector.emit,
		servers:  make(map[serverKey]*serverEntry),
		docKeys:  make(map[string]serverKey),
	}
	mgr.SetWorkspaceRoot(ws)
	t.Cleanup(func() { mgr.ShutdownAll(5 * time.Second) })

	rootA, err := mgr.projectRootForPath("typescript", fileA)
	if err != nil {
		t.Fatalf("rootA: %v", err)
	}
	rootB, err := mgr.projectRootForPath("typescript", fileB)
	if err != nil {
		t.Fatalf("rootB: %v", err)
	}
	if rootA == rootB {
		t.Fatalf("expected distinct project roots, got both = %q", rootA)
	}

	keyA := startMockServerAt(t, mgr, "typescript", rootA)
	keyB := startMockServerAt(t, mgr, "typescript", rootB)

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := mgr.DidOpen(ctx, fileA, "typescript", 1, "// a"); err != nil {
		t.Fatalf("DidOpen A: %v", err)
	}
	if err := mgr.DidOpen(ctx, fileB, "typescript", 1, "// b"); err != nil {
		t.Fatalf("DidOpen B: %v", err)
	}

	uriA, _ := FileToURI(fileA)
	uriB, _ := FileToURI(fileB)
	mgr.mu.Lock()
	entryA, hasA := mgr.servers[keyA]
	entryB, hasB := mgr.servers[keyB]
	mgr.mu.Unlock()
	if !hasA || !hasB {
		t.Fatalf("expected two servers, got hasA=%v hasB=%v", hasA, hasB)
	}
	if entryA == entryB {
		t.Fatal("expected distinct serverEntry pointers per project root")
	}

	mgr.mu.Lock()
	_, aOwnsItsDoc := entryA.openDocs[uriA]
	_, aLeakedB := entryA.openDocs[uriB]
	_, bOwnsItsDoc := entryB.openDocs[uriB]
	_, bLeakedA := entryB.openDocs[uriA]
	mgr.mu.Unlock()
	if !aOwnsItsDoc || !bOwnsItsDoc {
		t.Errorf("server missing its own document: a=%v b=%v", aOwnsItsDoc, bOwnsItsDoc)
	}
	if aLeakedB || bLeakedA {
		t.Errorf("cross-root document leak: aLeakedB=%v bLeakedA=%v", aLeakedB, bLeakedA)
	}

	// Closing the document at root A must only tear down server A.
	if err := mgr.DidClose(ctx, fileA); err != nil {
		t.Fatalf("DidClose A: %v", err)
	}
	mgr.mu.Lock()
	_, aStillExists := mgr.servers[keyA]
	_, bStillExists := mgr.servers[keyB]
	mgr.mu.Unlock()
	if aStillExists {
		t.Error("server A should be torn down after its last document closed")
	}
	if !bStillExists {
		t.Error("server B should remain after closing only A's document")
	}
}

func TestManager_SameProjectRootSharesOneServer(t *testing.T) {
	if os.Getenv("FIRN_MOCK_LSP") == "1" {
		t.Skip("running as mock server")
	}

	ws := t.TempDir()
	touch(t, filepath.Join(ws, "pkg", "tsconfig.json"))
	fileA := filepath.Join(ws, "pkg", "src", "a.ts")
	fileB := filepath.Join(ws, "pkg", "src", "deeper", "b.tsx")
	touch(t, fileA)
	touch(t, fileB)

	collector := &eventCollector{}
	mgr := &Manager{
		registry: NewRegistry(),
		emitter:  collector.emit,
		servers:  make(map[serverKey]*serverEntry),
		docKeys:  make(map[string]serverKey),
	}
	mgr.SetWorkspaceRoot(ws)
	t.Cleanup(func() { mgr.ShutdownAll(5 * time.Second) })

	root, err := mgr.projectRootForPath("typescript", fileA)
	if err != nil {
		t.Fatalf("root: %v", err)
	}
	key := startMockServerAt(t, mgr, "typescript", root)

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := mgr.DidOpen(ctx, fileA, "typescript", 1, "// a"); err != nil {
		t.Fatalf("DidOpen A: %v", err)
	}
	if err := mgr.DidOpen(ctx, fileB, "typescriptreact", 1, "// b"); err != nil {
		t.Fatalf("DidOpen B: %v", err)
	}

	mgr.mu.Lock()
	serverCount := len(mgr.servers)
	docCount := len(mgr.servers[key].openDocs)
	mgr.mu.Unlock()
	if serverCount != 1 {
		t.Errorf("expected 1 shared server, got %d", serverCount)
	}
	if docCount != 2 {
		t.Errorf("expected 2 documents on shared server, got %d", docCount)
	}
}

func TestManager_DocKeysCachePopulatedOnDidOpenClearedOnDidClose(t *testing.T) {
	// The cache eliminates per-keystroke filesystem walks for DidChange/
	// DidSave/Hover/Definition/Complete. Verify that DidOpen populates it,
	// DidClose tears it down, and refcount > 1 keeps it alive.
	if os.Getenv("FIRN_MOCK_LSP") == "1" {
		t.Skip("running as mock server")
	}

	ws := t.TempDir()
	touch(t, filepath.Join(ws, "pkg", "tsconfig.json"))
	file := filepath.Join(ws, "pkg", "src", "main.ts")
	touch(t, file)

	collector := &eventCollector{}
	mgr := &Manager{
		registry: NewRegistry(),
		emitter:  collector.emit,
		servers:  make(map[serverKey]*serverEntry),
		docKeys:  make(map[string]serverKey),
	}
	mgr.SetWorkspaceRoot(ws)
	t.Cleanup(func() { mgr.ShutdownAll(5 * time.Second) })

	root, err := mgr.projectRootForPath("typescript", file)
	if err != nil {
		t.Fatalf("root: %v", err)
	}
	startMockServerAt(t, mgr, "typescript", root)

	uri, _ := FileToURI(file)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	// Before DidOpen, cache is empty.
	mgr.mu.Lock()
	_, hasBefore := mgr.docKeys[uri]
	mgr.mu.Unlock()
	if hasBefore {
		t.Fatal("docKeys should be empty before DidOpen")
	}

	// First DidOpen populates cache with the resolved project root.
	if err := mgr.DidOpen(ctx, file, "typescript", 1, "// a"); err != nil {
		t.Fatalf("DidOpen 1: %v", err)
	}
	mgr.mu.Lock()
	cachedKey, ok := mgr.docKeys[uri]
	mgr.mu.Unlock()
	if !ok {
		t.Fatal("docKeys should contain entry after DidOpen")
	}
	if cachedKey.workspace != root || cachedKey.family != "typescript" {
		t.Errorf("cached key = %+v, want {typescript, %s}", cachedKey, root)
	}

	// Second DidOpen (refcount 2) keeps cache alive.
	if err := mgr.DidOpen(ctx, file, "typescript", 1, "// a"); err != nil {
		t.Fatalf("DidOpen 2: %v", err)
	}
	mgr.mu.Lock()
	_, stillCached := mgr.docKeys[uri]
	mgr.mu.Unlock()
	if !stillCached {
		t.Fatal("docKeys entry should persist while refcount > 0")
	}

	// First DidClose (refcount 1) leaves cache in place.
	if err := mgr.DidClose(ctx, file); err != nil {
		t.Fatalf("DidClose 1: %v", err)
	}
	mgr.mu.Lock()
	_, afterFirstClose := mgr.docKeys[uri]
	mgr.mu.Unlock()
	if !afterFirstClose {
		t.Error("docKeys entry should persist after DidClose with refcount > 0")
	}

	// Final DidClose (refcount 0) clears the cache.
	if err := mgr.DidClose(ctx, file); err != nil {
		t.Fatalf("DidClose 2: %v", err)
	}
	mgr.mu.Lock()
	_, afterLastClose := mgr.docKeys[uri]
	mgr.mu.Unlock()
	if afterLastClose {
		t.Error("docKeys entry should be removed after final DidClose")
	}
}

func TestManager_DidChangeUsesCacheNotFilesystem(t *testing.T) {
	// Proves the perf invariant: once DidOpen has cached the document's
	// project root, subsequent DidChange / Hover / Definition / Complete
	// calls route through serverForPath WITHOUT walking the filesystem.
	//
	// We assert this indirectly by deleting the marker file after DidOpen.
	// If the hot path re-resolved on every call, removing the marker would
	// cause routing to fall back to workspaceRoot — a different key — and
	// the request would land on no server. With the cache, routing remains
	// pinned to the original project root.
	if os.Getenv("FIRN_MOCK_LSP") == "1" {
		t.Skip("running as mock server")
	}

	ws := t.TempDir()
	marker := filepath.Join(ws, "pkg", "tsconfig.json")
	touch(t, marker)
	file := filepath.Join(ws, "pkg", "src", "main.ts")
	touch(t, file)

	collector := &eventCollector{}
	mgr := &Manager{
		registry: NewRegistry(),
		emitter:  collector.emit,
		servers:  make(map[serverKey]*serverEntry),
		docKeys:  make(map[string]serverKey),
	}
	mgr.SetWorkspaceRoot(ws)
	t.Cleanup(func() { mgr.ShutdownAll(5 * time.Second) })

	pkgRoot := filepath.Join(ws, "pkg")
	startMockServerAt(t, mgr, "typescript", pkgRoot)

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := mgr.DidOpen(ctx, file, "typescript", 1, "// a"); err != nil {
		t.Fatalf("DidOpen: %v", err)
	}

	// Remove the marker — if the hot path were re-resolving, this would
	// shift the resolved root to ws and the request would miss our pkg
	// server.
	if err := os.Remove(marker); err != nil {
		t.Fatalf("remove marker: %v", err)
	}

	// serverForPath must still find the pkg-rooted server via the cache.
	uri, _ := FileToURI(file)
	entry, gotURI, key := mgr.serverForPath(file)
	if entry == nil {
		t.Fatal("serverForPath returned nil after marker removal — cache not honored on hot path")
	}
	if gotURI != uri {
		t.Errorf("uri = %q, want %q", gotURI, uri)
	}
	if key.workspace != pkgRoot {
		t.Errorf("routed to workspace %q, want cached %q", key.workspace, pkgRoot)
	}
}

func TestManager_ShutdownAllTearsDownAllRoots(t *testing.T) {
	if os.Getenv("FIRN_MOCK_LSP") == "1" {
		t.Skip("running as mock server")
	}

	ws := t.TempDir()
	touch(t, filepath.Join(ws, "a", "tsconfig.json"))
	touch(t, filepath.Join(ws, "b", "tsconfig.json"))

	collector := &eventCollector{}
	mgr := &Manager{
		registry: NewRegistry(),
		emitter:  collector.emit,
		servers:  make(map[serverKey]*serverEntry),
		docKeys:  make(map[string]serverKey),
	}
	mgr.SetWorkspaceRoot(ws)

	startMockServerAt(t, mgr, "typescript", filepath.Join(ws, "a"))
	startMockServerAt(t, mgr, "typescript", filepath.Join(ws, "b"))

	mgr.mu.Lock()
	beforeCount := len(mgr.servers)
	mgr.mu.Unlock()
	if beforeCount != 2 {
		t.Fatalf("expected 2 servers before shutdown, got %d", beforeCount)
	}

	mgr.ShutdownAll(5 * time.Second)

	mgr.mu.Lock()
	afterCount := len(mgr.servers)
	mgr.mu.Unlock()
	if afterCount != 0 {
		t.Errorf("expected 0 servers after ShutdownAll, got %d", afterCount)
	}
}

func TestEmitStatus_PythonReadyEnriched(t *testing.T) {
	var got ServerStatus
	m := NewManager(func(event string, data any) {
		if event == "lsp:status" {
			if s, ok := data.(ServerStatus); ok {
				got = s
			}
		}
	})
	m.configProvider = &envConfigProvider{
		detectPython: func(string, pythonenv.Deps) pythonenv.Env {
			return pythonenv.Env{
				InterpreterPath: "/proj/.venv/bin/python",
				VenvDir:         "/proj/.venv",
				ExtraPaths:      []string{"src"},
				Source:          ".venv",
				Confidence:      "high",
			}
		},
		pythonDeps: pythonenv.Deps{},
	}

	m.emitStatus("python", "/proj", "ready", "", "pyright-langserver")

	if got.SetupState != "ready" {
		t.Fatalf("SetupState = %q, want ready", got.SetupState)
	}
	if got.InterpreterPath != "/proj/.venv/bin/python" {
		t.Errorf("InterpreterPath = %q", got.InterpreterPath)
	}
	if len(got.ExtraPaths) != 1 || got.ExtraPaths[0] != "src" {
		t.Errorf("ExtraPaths = %v, want [src]", got.ExtraPaths)
	}
	if got.ConfigSource != "detected" {
		t.Errorf("ConfigSource = %q, want detected", got.ConfigSource)
	}
}

func TestEmitStatus_PythonMisconfiguredVenv(t *testing.T) {
	var got ServerStatus
	m := NewManager(func(event string, data any) {
		if event == "lsp:status" {
			got, _ = data.(ServerStatus)
		}
	})
	m.configProvider = &envConfigProvider{
		detectPython: func(string, pythonenv.Deps) pythonenv.Env {
			return pythonenv.Env{
				Source:      "none",
				Confidence:  "low",
				Diagnostics: []string{"venv_without_interpreter:/proj/.venv"},
			}
		},
		pythonDeps: pythonenv.Deps{},
	}

	m.emitStatus("python", "/proj", "ready", "", "pyright-langserver")

	if got.SetupState != "misconfigured_env" {
		t.Fatalf("SetupState = %q, want misconfigured_env", got.SetupState)
	}
	if got.DetailCode != "venv_without_interpreter" {
		t.Errorf("DetailCode = %q, want venv_without_interpreter", got.DetailCode)
	}
}

func TestEmitStatus_PythonMissingInterpreter(t *testing.T) {
	var got ServerStatus
	m := NewManager(func(event string, data any) {
		if event == "lsp:status" {
			got, _ = data.(ServerStatus)
		}
	})
	m.configProvider = &envConfigProvider{
		detectPython: func(string, pythonenv.Deps) pythonenv.Env {
			return pythonenv.Env{Source: "none", Confidence: "low"}
		},
		pythonDeps: pythonenv.Deps{},
	}

	m.emitStatus("python", "/proj", "ready", "", "pyright-langserver")

	if got.SetupState != "missing_interpreter" {
		t.Fatalf("SetupState = %q, want missing_interpreter", got.SetupState)
	}
	if got.Action != "create_venv" {
		t.Errorf("Action = %q, want create_venv", got.Action)
	}
	if got.ConfigSource != "none" {
		t.Errorf("ConfigSource = %q, want none", got.ConfigSource)
	}
}

func TestEmitStatus_PythonConfigDegraded(t *testing.T) {
	var got ServerStatus
	m := NewManager(func(event string, data any) {
		if event == "lsp:status" {
			got, _ = data.(ServerStatus)
		}
	})
	m.configProvider = &envConfigProvider{
		detectPython: func(string, pythonenv.Deps) pythonenv.Env {
			return pythonenv.Env{
				InterpreterPath: "/proj/.venv/bin/python",
				Source:          "system",
				Confidence:      "low",
			}
		},
		pythonDeps: pythonenv.Deps{},
	}

	m.emitStatus("python", "/proj", "ready", "", "pyright-langserver")

	if got.SetupState != "config_degraded" {
		t.Fatalf("SetupState = %q, want config_degraded", got.SetupState)
	}
}

func TestEmitStatus_PythonMissingServer(t *testing.T) {
	var got ServerStatus
	m := NewManager(func(event string, data any) {
		if event == "lsp:status" {
			got, _ = data.(ServerStatus)
		}
	})

	// The error path does not invoke pythonEnvFromProvider, so no configProvider
	// override is needed here.
	m.emitStatus("python", "/proj", "error", "pyright-langserver not found: install it", "pyright-langserver")

	if got.SetupState != "missing_server" {
		t.Fatalf("SetupState = %q, want missing_server", got.SetupState)
	}
	if got.DetailCode != "server_not_found" {
		t.Errorf("DetailCode = %q, want server_not_found", got.DetailCode)
	}
}

func TestEmitStatus_NonPythonUnaffected(t *testing.T) {
	var got ServerStatus
	m := NewManager(func(event string, data any) {
		if event == "lsp:status" {
			got, _ = data.(ServerStatus)
		}
	})

	m.emitStatus("go", "/proj", "error", "gopls not found", "gopls")

	if got.SetupState != "" {
		t.Fatalf("SetupState = %q, want empty for non-python", got.SetupState)
	}
}

func TestGetStatus_PythonReadyEnriched(t *testing.T) {
	m := NewManager(nil)
	m.configProvider = &envConfigProvider{
		detectPython: func(string, pythonenv.Deps) pythonenv.Env {
			return pythonenv.Env{
				InterpreterPath: "/proj/.venv/bin/python",
				VenvDir:         "/proj/.venv",
				ExtraPaths:      []string{"src"},
				Source:          ".venv",
				Confidence:      "high",
			}
		},
		pythonDeps: pythonenv.Deps{},
	}

	m.mu.Lock()
	m.servers[serverKey{family: "python", workspace: "/proj"}] = &serverEntry{
		client: &Client{state: ClientStateReady},
		config: &ServerConfig{Command: "pyright-langserver"},
	}
	m.mu.Unlock()

	statuses := m.GetStatus()
	if len(statuses) != 1 {
		t.Fatalf("len(statuses) = %d, want 1", len(statuses))
	}
	got := statuses[0]
	if got.SetupState != "ready" {
		t.Fatalf("SetupState = %q, want ready", got.SetupState)
	}
	if got.InterpreterPath != "/proj/.venv/bin/python" {
		t.Errorf("InterpreterPath = %q", got.InterpreterPath)
	}
	if len(got.ExtraPaths) != 1 || got.ExtraPaths[0] != "src" {
		t.Errorf("ExtraPaths = %v, want [src]", got.ExtraPaths)
	}
	if got.ConfigSource != "detected" {
		t.Errorf("ConfigSource = %q, want detected", got.ConfigSource)
	}
}

func TestEmitStatus_PythonOverrideEmitsOverrideConfigSource(t *testing.T) {
	var got ServerStatus
	m := NewManager(func(event string, data any) {
		if event == "lsp:status" {
			got, _ = data.(ServerStatus)
		}
	})
	m.configProvider = &envConfigProvider{
		detectPython: func(string, pythonenv.Deps) pythonenv.Env {
			return pythonenv.Env{
				InterpreterPath: "/proj/.venv/bin/python",
				VenvDir:         "/proj/.venv",
				ExtraPaths:      []string{"src"},
				PythonVersion:   "3.11",
				Source:          ".venv",
				Confidence:      "high",
				Diagnostics:     []string{"venv_without_interpreter:/proj/.venv"},
			}
		},
		pythonDeps:  pythonenv.Deps{},
		overrideFor: func(string) string { return "/manual/bin/python" },
	}

	m.emitStatus("python", "/proj", "ready", "", "pyright-langserver")

	if got.SetupState != "ready" {
		t.Fatalf("SetupState = %q, want ready", got.SetupState)
	}
	if got.ConfigSource != "override" {
		t.Errorf("ConfigSource = %q, want override", got.ConfigSource)
	}
	if got.InterpreterPath != "/manual/bin/python" {
		t.Errorf("InterpreterPath = %q, want /manual/bin/python", got.InterpreterPath)
	}
	if len(got.ExtraPaths) != 1 || got.ExtraPaths[0] != "src" || got.PythonVersion != "3.11" {
		t.Errorf("detected metadata lost from override status: %+v", got)
	}
}

// --- Managed provisioning orchestration (#112) ---

// scriptedProv is a test Provisioner whose Resolve flips to StateAvailable only
// after Install runs, and whose Install returns a scripted Resolution. When the
// install resolves to StateAvailable, Path/Args point at the mock LSP server so
// restartFamily can actually launch it.
type scriptedProv struct {
	family     string
	installRes provision.Resolution
	mu         sync.Mutex
	installed  bool
	calls      int
	// resolving, when set, runs during server lookup before reading the cache.
	resolving func()
	// published, when set, runs after Install marks the server installed and
	// before a final progress report, as the gopls installer publishes its
	// cache before reporting 100%.
	published func()
	// hold, when set, keeps Install from finishing until it is closed.
	hold <-chan struct{}
}

func (p *scriptedProv) Family() string { return p.family }

func (p *scriptedProv) Resolve() provision.Resolution {
	if p.resolving != nil {
		p.resolving()
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.installed && p.installRes.State == provision.StateAvailable {
		return p.installRes
	}
	return provision.Resolution{State: provision.StateMissing}
}

func (p *scriptedProv) Install(ctx context.Context, progress func(provision.Progress)) provision.Resolution {
	if progress != nil {
		progress(provision.Progress{Phase: "download", Pct: 50})
	}
	if p.hold != nil {
		select {
		case <-p.hold:
		case <-ctx.Done():
			return provision.Resolution{State: provision.StateMissing, Err: ctx.Err()}
		}
	}
	p.mu.Lock()
	p.calls++
	p.installed = true
	res := p.installRes
	published := p.published
	p.mu.Unlock()
	if published != nil {
		published()
		if progress != nil {
			progress(provision.Progress{Phase: "done", Pct: 100})
		}
	}
	return res
}

func (p *scriptedProv) installCalls() int {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.calls
}

// mockServerResolution returns a StateAvailable Resolution whose launch command
// is the current test binary re-invoked as the mock LSP server.
func mockServerResolution() provision.Resolution {
	return provision.Resolution{
		State: provision.StateAvailable,
		Path:  os.Args[0],
		Args:  []string{"-test.run=^TestMockServerProcess$"},
	}
}

// newProvisionManager builds a Manager whose registry resolves the python family
// only via the supplied managed provisioner (no host binary), with the workspace
// root set to a temp dir.
func newProvisionManager(t *testing.T, prov provision.Provisioner) (*Manager, *eventCollector, string) {
	t.Helper()
	// Defeat any host pyright/basedpyright so the python resolver falls through
	// to managedOrMiss deterministically.
	t.Setenv("PATH", "")
	t.Setenv("VIRTUAL_ENV", "")

	workspace := t.TempDir()
	collector := &eventCollector{}
	mgr := NewManager(collector.emit)
	mgr.SetProvisioners(map[string]provision.Provisioner{"python": prov})
	mgr.SetWorkspaceRoot(workspace)
	t.Cleanup(func() { mgr.ShutdownAll(5 * time.Second) })
	return mgr, collector, workspace
}

// latestPythonStatus returns the most recent lsp:status ServerStatus for the
// python family, or false if none was emitted.
func latestPythonStatus(ec *eventCollector) (ServerStatus, bool) {
	var found ServerStatus
	var ok bool
	for _, e := range ec.eventsByName("lsp:status") {
		if len(e.data) == 0 {
			continue
		}
		s, isStatus := e.data[0].(ServerStatus)
		if isStatus && s.Family == "python" {
			found = s
			ok = true
		}
	}
	return found, ok
}

func TestManager_provisionsOnMiss(t *testing.T) {
	if os.Getenv("FIRN_MOCK_LSP") == "1" {
		t.Skip("running as mock server")
	}
	t.Setenv("FIRN_MOCK_LSP", "1")

	// Hold the install until the open has returned, so the open is queued
	// rather than finding the installed server already registered.
	hold := make(chan struct{})
	var releaseOnce sync.Once
	releaseHold := func() { releaseOnce.Do(func() { close(hold) }) }
	prov := &scriptedProv{family: "python", installRes: mockServerResolution(), hold: hold}
	mgr, collector, workspace := newProvisionManager(t, prov)
	t.Cleanup(releaseHold)

	pyFile := filepath.Join(workspace, "main.py")
	if err := mgr.DidOpen(context.Background(), pyFile, "python", 1, "x = 1"); err != nil {
		t.Fatalf("DidOpen must be non-blocking on a provisionable miss, got: %v", err)
	}
	if err := mgr.DidChange(pyFile, 2, []TextDocumentContentChangeEvent{{Text: "x = 2"}}); err != nil {
		t.Fatalf("DidChange during provisioning must be a no-op, got: %v", err)
	}
	releaseHold()
	uri, err := FileToURI(pyFile)
	if err != nil {
		t.Fatalf("FileToURI: %v", err)
	}

	// A provisioning status must be emitted promptly.
	waitFor(t, 2*time.Second, "provisioning status", func() bool {
		for _, e := range collector.eventsByName("lsp:status") {
			if len(e.data) == 0 {
				continue
			}
			if s, ok := e.data[0].(ServerStatus); ok && s.Family == "python" && s.SetupState == "provisioning" {
				return true
			}
		}
		return false
	})

	// After install completes, restartFamily starts the mock server -> ready.
	waitFor(t, 5*time.Second, "python server ready", func() bool {
		mgr.mu.Lock()
		defer mgr.mu.Unlock()
		entry, ok := mgr.servers[serverKey{family: "python", workspace: workspace}]
		return ok && entry.client.State() == ClientStateReady
	})
	waitFor(t, 2*time.Second, "provision reconnect event", func() bool {
		for _, e := range collector.eventsByName("lsp:reconnect") {
			if len(e.data) == 0 {
				continue
			}
			payload, ok := e.data[0].(map[string]any)
			if !ok || payload["family"] != "python" || payload["workspace"] != workspace {
				continue
			}
			documents, ok := payload["documents"].([]string)
			if !ok {
				continue
			}
			for _, got := range documents {
				if got == uri {
					return true
				}
			}
		}
		return false
	})

	if got := prov.installCalls(); got != 1 {
		t.Errorf("Install called %d times, want 1 (single-flight)", got)
	}
}

// A file closed before its freshly installed server has it leaves that server
// nothing to serve, and no later close would stop it, so the server must not
// stay up: whether the close comes during the install, during the server's
// start, or once the server has asked for the file and not yet received it.
func TestCloseBeforeInstalledServerHasFile_leavesNoServerRunning(t *testing.T) {
	if os.Getenv("FIRN_MOCK_LSP") == "1" {
		t.Skip("running as mock server")
	}

	tests := []struct {
		name string
		// closeWhen waits for the moment to close the file; release lets the
		// install finish.
		closeWhen func(t *testing.T, ec *eventCollector, workspace string, release func())
	}{
		{"during the install", func(*testing.T, *eventCollector, string, func()) {}},
		{"during the start", func(t *testing.T, ec *eventCollector, _ string, release func()) {
			t.Setenv("FIRN_MOCK_LSP_INITIALIZE_DELAY_MS", "1000")
			release()
			waitFor(t, 5*time.Second, "server start", func() bool {
				s, ok := latestPythonStatus(ec)
				return ok && s.SetupState != "provisioning"
			})
			if pythonStatusSince(ec, 0, "ready") {
				t.Skip("the server was up before the test saw it start; scheduler too slow to exercise the window")
			}
		}},
		{"before its replay", func(t *testing.T, ec *eventCollector, workspace string, release func()) {
			release()
			waitFor(t, 5*time.Second, "lsp:reconnect", func() bool {
				return len(reconnectDocsSince(ec, workspace, 0)) == 1
			})
		}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Setenv("FIRN_MOCK_LSP", "1")
			hold := make(chan struct{})
			release := sync.OnceFunc(func() { close(hold) })
			prov := &scriptedProv{family: "python", installRes: mockServerResolution(), hold: hold}
			mgr, collector, workspace := newProvisionManager(t, prov)
			t.Cleanup(release)
			key := serverKey{family: "python", workspace: workspace}
			open := map[string]string{}

			a := openPy(t, mgr, workspace, "a.py", open)
			tt.closeWhen(t, collector, workspace, release)
			if err := mgr.DidClose(context.Background(), open[a]); err != nil {
				t.Fatalf("DidClose: %v", err)
			}
			release()

			waitFor(t, 5*time.Second, "python status to settle on stopped", func() bool {
				s, ok := latestPythonStatus(collector)
				return ok && s.State == "stopped" && s.SetupState == ""
			})
			if mgr.serverRunning(key) {
				t.Fatal("a server is running with no open files")
			}

			// The next open still gets a server.
			b := openPy(t, mgr, workspace, "b.py", open)
			if got := docRefCount(mgr, key, b); got != 1 {
				t.Errorf("b.py refCount = %d, want 1", got)
			}
		})
	}
}

// Closing one of two files that wait for an installed server must not stop it:
// the other one's replay is still on its way.
func TestCloseBeforeInstalledServerHasFile_sparesServerForOtherFile(t *testing.T) {
	if os.Getenv("FIRN_MOCK_LSP") == "1" {
		t.Skip("running as mock server")
	}
	t.Setenv("FIRN_MOCK_LSP", "1")

	hold := make(chan struct{})
	release := sync.OnceFunc(func() { close(hold) })
	prov := &scriptedProv{family: "python", installRes: mockServerResolution(), hold: hold}
	mgr, collector, workspace := newProvisionManager(t, prov)
	t.Cleanup(release)
	key := serverKey{family: "python", workspace: workspace}
	open := map[string]string{}
	a := openPy(t, mgr, workspace, "a.py", open)
	b := openPy(t, mgr, workspace, "b.py", open)
	c := openPy(t, mgr, workspace, "c.py", open)

	closeDoc := func(uri string) {
		t.Helper()
		if err := mgr.DidClose(context.Background(), open[uri]); err != nil {
			t.Fatalf("DidClose: %v", err)
		}
		delete(open, uri)
	}
	closeDoc(a) // during the install
	release()
	waitFor(t, 5*time.Second, "lsp:reconnect", func() bool {
		return len(reconnectDocsSince(collector, workspace, 0)) == 2
	})
	mgr.mu.Lock()
	started := mgr.servers[key]
	mgr.mu.Unlock()
	closeDoc(b) // before its replay
	answerReconnects(t, mgr, collector, workspace, 0, open)

	if got := docRefCount(mgr, key, c); got != 1 {
		t.Errorf("c.py refCount = %d, want 1", got)
	}
	mgr.mu.Lock()
	current := mgr.servers[key]
	mgr.mu.Unlock()
	if started == nil || current != started {
		t.Error("the installed server was replaced while a file still waited for it")
	}
}

// An open that is still resolving its server when the last waiting file closes
// is in no queue, but it needs the server the install starts. Stopping that
// server would lose the file if the open had already missed the install: it
// would queue the file after the only start that could replay it.
func TestCloseBeforeInstalledServerHasFile_sparesServerForOpenInFlight(t *testing.T) {
	if os.Getenv("FIRN_MOCK_LSP") == "1" {
		t.Skip("running as mock server")
	}
	t.Setenv("FIRN_MOCK_LSP", "1")

	hold := make(chan struct{})
	release := sync.OnceFunc(func() { close(hold) })
	prov := &scriptedProv{family: "python", installRes: mockServerResolution(), hold: hold}
	mgr, collector, workspace := newProvisionManager(t, prov)
	t.Cleanup(release)
	key := serverKey{family: "python", workspace: workspace}
	a := filepath.Join(workspace, "a.py")
	if err := mgr.DidOpen(context.Background(), a, "python", 1, "x = 1"); err != nil {
		t.Fatalf("DidOpen: %v", err)
	}

	// Hold b.py's open, the next to look the server up, inside that lookup.
	resolving, resume := make(chan struct{}), make(chan struct{})
	resumeOpen := sync.OnceFunc(func() { close(resume) })
	t.Cleanup(resumeOpen)
	var held atomic.Bool
	prov.resolving = func() {
		if held.CompareAndSwap(false, true) {
			close(resolving)
			<-resume
		}
	}
	opened := make(chan error, 1)
	b := filepath.Join(workspace, "b.py")
	go func() { opened <- mgr.DidOpen(context.Background(), b, "python", 1, "x = 1") }()
	select {
	case <-resolving:
	case <-time.After(5 * time.Second):
		t.Fatal("b.py's open never looked the server up")
	}

	if err := mgr.DidClose(context.Background(), a); err != nil {
		t.Fatalf("DidClose: %v", err)
	}
	release()
	waitFor(t, 5*time.Second, "python server ready", func() bool {
		return pythonStatusSince(collector, 0, "ready")
	})
	// A stop would follow the ready status at once.
	time.Sleep(300 * time.Millisecond)
	if pythonStatusSince(collector, 0, "stopping") {
		t.Error("the installed server was stopped while an open was on its way to it")
	}

	resumeOpen()
	if err := <-opened; err != nil {
		t.Fatalf("DidOpen b.py: %v", err)
	}
	uri, err := FileToURI(b)
	if err != nil {
		t.Fatalf("FileToURI: %v", err)
	}
	if got := docRefCount(mgr, key, uri); got != 1 {
		t.Errorf("b.py refCount = %d, want 1", got)
	}
	// The open is counted off: closing its file stops the server as usual.
	if err := mgr.DidClose(context.Background(), b); err != nil {
		t.Fatalf("DidClose b.py: %v", err)
	}
	if mgr.serverRunning(key) {
		t.Error("a server is running with no open files")
	}
}

// An open still on its way when its folder is closed must not keep a server of
// the next folder up. The next folder can be the old open's project root, and
// then both use one key.
func TestOpenInFlightAcrossWorkspaceSwitch_doesNotKeepServer(t *testing.T) {
	if os.Getenv("FIRN_MOCK_LSP") == "1" {
		t.Skip("running as mock server")
	}
	t.Setenv("FIRN_MOCK_LSP", "1")

	prov := &scriptedProv{family: "python", installRes: mockServerResolution(), installed: true}
	mgr, _, workspace := newProvisionManager(t, prov)
	nested := filepath.Join(workspace, "pkg")
	if err := os.Mkdir(nested, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(nested, "pyproject.toml"), nil, 0o644); err != nil {
		t.Fatal(err)
	}
	key := serverKey{family: "python", workspace: nested}

	// Hold the first open inside its server lookup across the switch.
	resolving, resume := make(chan struct{}), make(chan struct{})
	resumeOpen := sync.OnceFunc(func() { close(resume) })
	t.Cleanup(resumeOpen)
	var held atomic.Bool
	prov.resolving = func() {
		if held.CompareAndSwap(false, true) {
			close(resolving)
			<-resume
		}
	}
	opened := make(chan error, 1)
	go func() {
		opened <- mgr.DidOpen(context.Background(), filepath.Join(nested, "a.py"), "python", 1, "x = 1")
	}()
	select {
	case <-resolving:
	case <-time.After(5 * time.Second):
		t.Fatal("a.py's open never looked the server up")
	}
	mgr.ShutdownAll(time.Second)
	mgr.ActivateWorkspace(nested, nil)

	openAndClose := func(name string) {
		t.Helper()
		open := map[string]string{}
		uri := openPy(t, mgr, nested, name, open)
		if got := docRefCount(mgr, key, uri); got != 1 {
			t.Fatalf("%s refCount = %d, want 1", name, got)
		}
		if err := mgr.DidClose(context.Background(), open[uri]); err != nil {
			t.Fatalf("DidClose %s: %v", name, err)
		}
		if mgr.serverRunning(key) {
			t.Errorf("closing %s left a server running with no open files", name)
		}
	}
	openAndClose("b.py")
	resumeOpen()
	if err := <-opened; err != nil {
		t.Fatalf("DidOpen a.py: %v", err)
	}
	// Nor may the old open's return upset the new folder's count.
	openAndClose("c.py")
	mgr.mu.Lock()
	defer mgr.mu.Unlock()
	if got := mgr.resolving[key]; got != 0 {
		t.Errorf("opens in flight = %d, want 0", got)
	}
}

// A project file created while a document waits for its replay moves the
// document to a new root's server. The old root's server, kept up for it, must
// not stay behind with nothing to serve.
func TestReplayInNewProjectRoot_stopsTheServerThatWaited(t *testing.T) {
	if os.Getenv("FIRN_MOCK_LSP") == "1" {
		t.Skip("running as mock server")
	}
	t.Setenv("FIRN_MOCK_LSP", "1")

	mgr, collector, workspace, key := newRunningPythonManager(t)
	sub := filepath.Join(workspace, "sub")
	if err := os.Mkdir(sub, 0o755); err != nil {
		t.Fatal(err)
	}
	open := map[string]string{}
	a := openPy(t, mgr, workspace, "a.py", open)
	b := openPy(t, mgr, sub, "b.py", open)
	if err := mgr.SetInterpreterOverride(workspace, writeInterpreter(t, workspace)); err != nil {
		t.Fatalf("SetInterpreterOverride: %v", err)
	}
	if err := os.WriteFile(filepath.Join(sub, "pyproject.toml"), nil, 0o644); err != nil {
		t.Fatal(err)
	}

	// a.py closes before its replay; b.py is still to come, so the server stays.
	if err := mgr.DidClose(context.Background(), open[a]); err != nil {
		t.Fatalf("DidClose: %v", err)
	}
	delete(open, a)
	if !mgr.serverRunning(key) {
		t.Fatal("the server was stopped while a file still waited for it")
	}
	answerReconnects(t, mgr, collector, workspace, 0, open)
	if got := docRefCount(mgr, serverKey{family: "python", workspace: sub}, b); got != 1 {
		t.Fatalf("b.py refCount in its new root = %d, want 1", got)
	}
	if mgr.serverRunning(key) {
		t.Error("the old root's server is running with no open files")
	}
}

// The same move, when the new root's server must be installed first: the
// document has to wait for that server, not for the one it left.
func TestReplayInNewProjectRoot_waitsForItsInstall(t *testing.T) {
	if os.Getenv("FIRN_MOCK_LSP") == "1" {
		t.Skip("running as mock server")
	}
	t.Setenv("FIRN_MOCK_LSP", "1")

	hold := make(chan struct{})
	release := sync.OnceFunc(func() { close(hold) })
	prov := &scriptedProv{family: "python", installRes: mockServerResolution(), installed: true, hold: hold}
	mgr, collector, workspace := newProvisionManager(t, prov)
	t.Cleanup(release)
	key := serverKey{family: "python", workspace: workspace}
	sub := filepath.Join(workspace, "sub")
	if err := os.Mkdir(sub, 0o755); err != nil {
		t.Fatal(err)
	}
	open := map[string]string{}
	b := openPy(t, mgr, sub, "b.py", open)
	if err := mgr.SetInterpreterOverride(workspace, writeInterpreter(t, workspace)); err != nil {
		t.Fatalf("SetInterpreterOverride: %v", err)
	}
	if err := os.WriteFile(filepath.Join(sub, "pyproject.toml"), nil, 0o644); err != nil {
		t.Fatal(err)
	}
	prov.mu.Lock()
	prov.installed = false
	prov.mu.Unlock()

	answerReconnects(t, mgr, collector, workspace, 0, open)
	release()
	waitFor(t, 5*time.Second, "lsp:reconnect from the new root", func() bool {
		return slices.Contains(reconnectDocsSince(collector, sub, 0), b)
	})
	answerReconnects(t, mgr, collector, sub, 0, open)
	if got := docRefCount(mgr, serverKey{family: "python", workspace: sub}, b); got != 1 {
		t.Errorf("b.py refCount in its new root = %d, want 1", got)
	}
	if mgr.serverRunning(key) {
		t.Error("the old root's server is running with no open files")
	}
}

// A file whose open failed to start the server is on screen with a Retry
// button, but in no queue: the error made the frontend stop tracking it. The
// server Retry starts must stay up for it, as the editor still sends its hover
// and definition requests.
func TestRetryAfterFailedOpen_keepsServerWithNothingQueued(t *testing.T) {
	if os.Getenv("FIRN_MOCK_LSP") == "1" {
		t.Skip("running as mock server")
	}
	t.Setenv("FIRN_MOCK_LSP", "1")

	broken := mockServerResolution()
	broken.Path = filepath.Join(t.TempDir(), "missing-server")
	prov := &scriptedProv{family: "python", installRes: broken, installed: true}
	mgr, collector, workspace := newProvisionManager(t, prov)
	key := serverKey{family: "python", workspace: workspace}

	path := filepath.Join(workspace, "a.py")
	if err := mgr.DidOpen(context.Background(), path, "python", 1, "x = 1"); err == nil {
		t.Fatal("expected DidOpen to fail while the server binary is missing")
	}
	prov.mu.Lock()
	prov.installRes = mockServerResolution()
	prov.mu.Unlock()
	if err := mgr.RetryProvision("python", workspace); err != nil {
		t.Fatalf("RetryProvision: %v", err)
	}
	waitFor(t, 5*time.Second, "python server ready", func() bool {
		s, ok := latestPythonStatus(collector)
		return ok && s.State == "ready"
	})
	// A stop would follow the ready status at once.
	time.Sleep(300 * time.Millisecond)
	if s, _ := latestPythonStatus(collector); s.State != "ready" || !mgr.serverRunning(key) {
		t.Fatalf("latest python status = %q, want the retried server to stay ready", s.State)
	}

	// The file is still on screen after a restart, so the replacement stays too.
	if err := mgr.SetInterpreterOverride(workspace, writeInterpreter(t, workspace)); err != nil {
		t.Fatalf("SetInterpreterOverride: %v", err)
	}
	mgr.mu.Lock()
	replacement := mgr.servers[key]
	mgr.mu.Unlock()
	if replacement == nil {
		t.Fatal("no server after an interpreter restart")
	}
	statuses := len(collector.eventsByName("lsp:status"))
	if err := replacement.client.transport.(*StdioTransport).cmd.Process.Kill(); err != nil {
		t.Fatalf("Kill: %v", err)
	}
	waitFor(t, 10*time.Second, "crash restart", func() bool {
		return pythonStatusSince(collector, statuses, "ready")
	})
	time.Sleep(300 * time.Millisecond) // as above
	if !mgr.serverRunning(key) {
		t.Fatal("no server after a crash restart")
	}
}

// Switch just before lookup returns a miss, as can happen during the
// login environment wait, without depending on the scheduler or sleeps.
func TestOpenAcrossWorkspaceSwitchProvisionsOnlyActiveWorkspace(t *testing.T) {
	t.Setenv("FIRN_MOCK_LSP", "1")
	hold := make(chan struct{})
	release := sync.OnceFunc(func() { close(hold) })
	prov := &scriptedProv{family: "python", installRes: mockServerResolution(), hold: hold}
	mgr, collector, first := newProvisionManager(t, prov)
	t.Cleanup(release)
	second := t.TempDir()
	prov.resolving = sync.OnceFunc(func() {
		mgr.ShutdownAll(time.Second)
		mgr.ActivateWorkspace(second, nil)
	})

	// Both documents need the same managed install. If the stale request
	// claims it, its completion will only try to restart the old workspace.
	open := map[string]string{}
	oldURI := openPy(t, mgr, first, "a.py", open)
	if s, ok := latestPythonStatus(collector); ok {
		t.Fatalf("stale open started work for %q: %s", s.Workspace, s.SetupState)
	}
	if queuedRefs(mgr, serverKey{family: "python", workspace: first}, oldURI) != 0 {
		t.Fatal("stale open queued a document after teardown")
	}
	uri := openPy(t, mgr, second, "b.py", open)
	release()
	waitFor(t, 5*time.Second, "active document reconnect", func() bool {
		docs := reconnectDocsSince(collector, second, 0)
		return len(docs) == 1 && docs[0] == uri
	})
	if got := prov.installCalls(); got != 1 {
		t.Errorf("installs = %d, want 1", got)
	}
}

// An install that was already running when the switch canceled it may
// still be unwinding when the active workspace opens its first document.
func TestCanceledInstallDoesNotBlockTheNextWorkspace(t *testing.T) {
	prov := &scriptedProv{family: "python", installRes: provision.Resolution{State: provision.StateOffline}}
	mgr, collector, first := newProvisionManager(t, prov)
	finishing, release := make(chan struct{}), make(chan struct{})
	finish := sync.OnceFunc(func() { close(release) })
	defer finish()
	prov.published = sync.OnceFunc(func() {
		close(finishing)
		<-release
	})
	open := map[string]string{}
	openPy(t, mgr, first, "a.py", open)
	select {
	case <-finishing:
	case <-time.After(5 * time.Second):
		t.Fatal("first install never started")
	}

	second := t.TempDir()
	mgr.ShutdownAll(time.Second)
	mgr.ActivateWorkspace(second, nil)
	openPy(t, mgr, second, "b.py", open)
	if s, ok := latestPythonStatus(collector); !ok || s.Workspace != second {
		t.Fatal("canceled install blocked provisioning in the active workspace")
	}
	finish()
	waitFor(t, 5*time.Second, "active workspace installation result", func() bool {
		s, ok := latestPythonStatus(collector)
		return ok && s.Workspace == second && s.SetupState == "offline"
	})
}

func TestManager_provisionOfflineSurfacesCard(t *testing.T) {
	prov := &scriptedProv{
		family:     "python",
		installRes: provision.Resolution{State: provision.StateOffline, Err: errors.New("network down")},
	}
	mgr, collector, workspace := newProvisionManager(t, prov)

	if err := mgr.DidOpen(context.Background(), filepath.Join(workspace, "main.py"), "python", 1, "x = 1"); err != nil {
		t.Fatalf("DidOpen non-blocking, got: %v", err)
	}

	waitFor(t, 2*time.Second, "offline status", func() bool {
		s, ok := latestPythonStatus(collector)
		return ok && s.SetupState == "offline"
	})

	s, _ := latestPythonStatus(collector)
	if s.Action != "retry" {
		t.Errorf("Action = %q, want retry", s.Action)
	}
	if s.DetailCode != "download_offline" {
		t.Errorf("DetailCode = %q, want download_offline", s.DetailCode)
	}
}

func TestManager_provisionChecksumFailed(t *testing.T) {
	prov := &scriptedProv{
		family:     "python",
		installRes: provision.Resolution{State: provision.StateChecksumFailed, Err: errors.New("hash mismatch")},
	}
	mgr, collector, workspace := newProvisionManager(t, prov)

	if err := mgr.DidOpen(context.Background(), filepath.Join(workspace, "main.py"), "python", 1, "x = 1"); err != nil {
		t.Fatalf("DidOpen non-blocking, got: %v", err)
	}

	waitFor(t, 2*time.Second, "provision_failed status", func() bool {
		s, ok := latestPythonStatus(collector)
		return ok && s.SetupState == "provision_failed"
	})

	s, _ := latestPythonStatus(collector)
	if s.Action != "retry" {
		t.Errorf("Action = %q, want retry", s.Action)
	}
	if s.DetailCode != "checksum_mismatch" {
		t.Errorf("DetailCode = %q, want checksum_mismatch", s.DetailCode)
	}
}

// One install serves every project root that waits for it, so each must hear how
// it ended: a root left out would show no Retry, or keep its file without a
// server until the next open there. A Retry that succeeds in one root also
// starts the servers of the others.
func TestInstallResult_reachesEveryWaitingRoot(t *testing.T) {
	if os.Getenv("FIRN_MOCK_LSP") == "1" {
		t.Skip("running as mock server")
	}
	t.Setenv("FIRN_MOCK_LSP", "1")

	hold := make(chan struct{})
	release := sync.OnceFunc(func() { close(hold) })
	prov := &scriptedProv{family: "python", installRes: provision.Resolution{State: provision.StateOffline}, hold: hold}
	mgr, collector, workspace := newProvisionManager(t, prov)
	t.Cleanup(release)
	roots := []string{filepath.Join(workspace, "api"), filepath.Join(workspace, "web")}
	open := map[string]string{}
	uris := map[string]string{}
	for _, root := range roots {
		if err := os.Mkdir(root, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(root, "pyproject.toml"), nil, 0o644); err != nil {
			t.Fatal(err)
		}
		uris[root] = openPy(t, mgr, root, "a.py", open)
	}
	release()

	offline := func(root string) bool {
		var last ServerStatus
		for _, e := range collector.eventsByName("lsp:status") {
			if s, ok := e.data[0].(ServerStatus); ok && s.Workspace == root {
				last = s
			}
		}
		return last.SetupState == "offline" && last.Action == "retry"
	}
	waitFor(t, 5*time.Second, "both roots to offer Retry", func() bool {
		return offline(roots[0]) && offline(roots[1])
	})

	prov.mu.Lock()
	prov.installRes = mockServerResolution()
	prov.mu.Unlock()
	if err := mgr.RetryProvision("python", roots[1]); err != nil {
		t.Fatalf("RetryProvision: %v", err)
	}
	for _, root := range roots {
		waitFor(t, 5*time.Second, "lsp:reconnect for "+filepath.Base(root), func() bool {
			return slices.Contains(reconnectDocsSince(collector, root, 0), uris[root])
		})
	}
	if got := prov.installCalls(); got != 2 {
		t.Errorf("installs = %d, want 2: the shared one and the Retry", got)
	}
}

// A failed open keeps a later server up only until the manager learns more: the
// file is opened again, the server's last document closes, or the folder does.
func TestFailedOpen_isForgotten(t *testing.T) {
	if os.Getenv("FIRN_MOCK_LSP") == "1" {
		t.Skip("running as mock server")
	}
	t.Setenv("FIRN_MOCK_LSP", "1")

	tests := []struct {
		name string
		then func(t *testing.T, mgr *Manager, workspace string)
	}{
		{"file opened again", func(t *testing.T, mgr *Manager, workspace string) {
			openPy(t, mgr, workspace, "a.py", map[string]string{})
		}},
		{"last close of another file", func(t *testing.T, mgr *Manager, workspace string) {
			open := map[string]string{}
			b := openPy(t, mgr, workspace, "b.py", open)
			if err := mgr.DidClose(context.Background(), open[b]); err != nil {
				t.Fatalf("DidClose: %v", err)
			}
		}},
		{"folder switched", func(_ *testing.T, mgr *Manager, workspace string) {
			mgr.ShutdownAll(time.Second)
			mgr.ActivateWorkspace(workspace, nil)
		}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			broken := mockServerResolution()
			broken.Path = filepath.Join(t.TempDir(), "missing-server")
			prov := &scriptedProv{family: "python", installRes: broken, installed: true}
			mgr, _, workspace := newProvisionManager(t, prov)
			if err := mgr.DidOpen(context.Background(), filepath.Join(workspace, "a.py"), "python", 1, "x = 1"); err == nil {
				t.Fatal("expected DidOpen to fail while the server binary is missing")
			}
			prov.mu.Lock()
			prov.installRes = mockServerResolution()
			prov.mu.Unlock()
			key := serverKey{family: "python", workspace: workspace}
			awaited := func() bool {
				mgr.mu.Lock()
				defer mgr.mu.Unlock()
				return mgr.awaitedLocked(key)
			}
			if !awaited() {
				t.Fatal("the failed open does not keep a server for its file")
			}
			tt.then(t, mgr, workspace)
			if awaited() {
				t.Error("the failed open is still remembered")
			}
		})
	}
}

func TestRetryProvision_usesProvidedProjectRoot(t *testing.T) {
	prov := &scriptedProv{
		family:     "python",
		installRes: provision.Resolution{State: provision.StateOffline, Err: errors.New("network down")},
	}
	mgr, collector, workspace := newProvisionManager(t, prov)
	nested := filepath.Join(workspace, "services", "api")

	if err := mgr.RetryProvision("python", nested); err != nil {
		t.Fatalf("RetryProvision: %v", err)
	}

	waitFor(t, 2*time.Second, "offline status for nested root", func() bool {
		s, ok := latestPythonStatus(collector)
		return ok && s.SetupState == "offline"
	})
	s, _ := latestPythonStatus(collector)
	if s.ProjectRoot != nested {
		t.Errorf("ProjectRoot = %q, want nested root %q", s.ProjectRoot, nested)
	}
}

func TestRetryProvision_emptyRootFallsBackToWorkspaceRoot(t *testing.T) {
	prov := &scriptedProv{
		family:     "python",
		installRes: provision.Resolution{State: provision.StateOffline, Err: errors.New("network down")},
	}
	mgr, collector, workspace := newProvisionManager(t, prov)

	if err := mgr.RetryProvision("python", ""); err != nil {
		t.Fatalf("RetryProvision: %v", err)
	}

	waitFor(t, 2*time.Second, "offline status for workspace root", func() bool {
		s, ok := latestPythonStatus(collector)
		return ok && s.SetupState == "offline"
	})
	s, _ := latestPythonStatus(collector)
	if s.ProjectRoot != workspace {
		t.Errorf("ProjectRoot = %q, want workspace root %q", s.ProjectRoot, workspace)
	}
}

func TestSetInterpreterOverride_rejectsMissingPath(t *testing.T) {
	m := NewManager(nil)
	err := m.SetInterpreterOverride(t.TempDir(), filepath.Join(t.TempDir(), "nope", "python"))
	if err == nil {
		t.Fatal("expected error for non-existent interpreter")
	}
}

func TestSetInterpreterOverride_rejectsDirectory(t *testing.T) {
	m := NewManager(nil)
	root := t.TempDir()
	if err := m.SetInterpreterOverride(root, root); err == nil {
		t.Fatal("expected error when interpreter path is a directory")
	}
}

func TestSetAndClearInterpreterOverride_roundTrip(t *testing.T) {
	m := NewManager(nil)
	root := t.TempDir()
	interp := filepath.Join(root, "python")
	if err := os.WriteFile(interp, []byte("#!py"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := m.SetInterpreterOverride(root, interp); err != nil {
		t.Fatalf("set: %v", err)
	}
	if got := m.overrideForRoot(root); got != interp {
		t.Errorf("override = %q, want %q", got, interp)
	}
	if err := m.ClearInterpreterOverride(root); err != nil {
		t.Fatalf("clear: %v", err)
	}
	if got := m.overrideForRoot(root); got != "" {
		t.Errorf("override after clear = %q, want empty", got)
	}
}

func TestReplaceInterpreterOverrides_setsWithoutRestart(t *testing.T) {
	m := NewManager(nil)
	root := t.TempDir()
	interp := filepath.Join(root, "python")
	if err := os.WriteFile(interp, []byte("#!py"), 0o755); err != nil {
		t.Fatal(err)
	}
	m.replaceInterpreterOverrides(map[string]string{root: interp})
	if got := m.overrideForRoot(root); got != interp {
		t.Errorf("seeded override = %q, want %q", got, interp)
	}
}

func TestActivateWorkspace_ignoresMissingPath(t *testing.T) {
	m := NewManager(nil)
	root := t.TempDir()
	m.ActivateWorkspace(root, map[string]string{".": filepath.Join(root, "deleted-python")})
	if got := m.overrideForRoot(root); got != "" {
		t.Errorf("seeded override = %q, want empty for missing path", got)
	}
}

func TestOverrideFeedsConfigProvider(t *testing.T) {
	m := NewManager(nil)
	root := t.TempDir()
	interp := filepath.Join(root, "python")
	if err := os.WriteFile(interp, []byte("#!py"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := m.SetInterpreterOverride(root, interp); err != nil {
		t.Fatalf("set: %v", err)
	}
	env := pythonEnvFromProvider(m.configProvider, root)
	if env.InterpreterPath != interp || env.Source != "override" {
		t.Errorf("provider env = %+v, want interpreter %q source override", env, interp)
	}
}

func TestClearInterpreterOverride_restoresDetectedEnvironment(t *testing.T) {
	m := NewManager(nil)
	root := t.TempDir()
	auto := filepath.Join(root, ".venv", "bin", "python")
	manual := filepath.Join(root, "manual", "python")
	if err := os.MkdirAll(filepath.Dir(manual), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(manual, []byte("#!py"), 0o755); err != nil {
		t.Fatal(err)
	}
	provider := m.configProvider.(*envConfigProvider)
	provider.detectPython = func(string, pythonenv.Deps) pythonenv.Env {
		return pythonenv.Env{
			InterpreterPath: auto,
			VenvDir:         filepath.Join(root, ".venv"),
			ExtraPaths:      []string{"src"},
			PythonVersion:   "3.11",
			Source:          ".venv",
			Confidence:      "high",
		}
	}

	m.replaceInterpreterOverrides(map[string]string{root: manual})
	overridden := provider.PythonEnv(root)
	if overridden.InterpreterPath != manual || overridden.Source != "override" {
		t.Fatalf("overridden env = %+v", overridden)
	}
	if err := m.ClearInterpreterOverride(root); err != nil {
		t.Fatalf("clear: %v", err)
	}
	detected := provider.PythonEnv(root)
	if detected.InterpreterPath != auto || detected.Source != ".venv" || detected.VenvDir != filepath.Join(root, ".venv") {
		t.Fatalf("detected env after clear = %+v", detected)
	}
	if len(detected.ExtraPaths) != 1 || detected.ExtraPaths[0] != "src" || detected.PythonVersion != "3.11" {
		t.Errorf("detected metadata after clear = %+v", detected)
	}
}

func (m *Manager) serverRunning(key serverKey) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	_, ok := m.servers[key]
	return ok
}

// reconnectDocsSince returns the documents of every python lsp:reconnect event
// emitted after the first `skip` reconnect events.
func reconnectDocsSince(ec *eventCollector, workspace string, skip int) []string {
	var docs []string
	for i, e := range ec.eventsByName("lsp:reconnect") {
		if i < skip || len(e.data) == 0 {
			continue
		}
		payload, ok := e.data[0].(map[string]any)
		if !ok || payload["family"] != "python" || payload["workspace"] != workspace {
			continue
		}
		got, _ := payload["documents"].([]string)
		docs = append(docs, got...)
	}
	return docs
}

// An interpreter change restarts the python server, and the new server starts
// with no documents. The frontend only re-sends didOpen when told to, so the
// restart must emit lsp:reconnect naming the documents that were open (#622).
func TestInterpreterOverrideRestart_reconnectsOpenDocuments(t *testing.T) {
	if os.Getenv("FIRN_MOCK_LSP") == "1" {
		t.Skip("running as mock server")
	}
	t.Setenv("FIRN_MOCK_LSP", "1")

	// Start with the managed server installed, so the first open starts it
	// and registers the file itself.
	prov := &scriptedProv{family: "python", installRes: mockServerResolution(), installed: true}
	mgr, collector, workspace := newProvisionManager(t, prov)
	key := serverKey{family: "python", workspace: workspace}

	pyFile := filepath.Join(workspace, "buffers.py")
	uri, err := FileToURI(pyFile)
	if err != nil {
		t.Fatalf("FileToURI: %v", err)
	}
	ctx := context.Background()
	if err := mgr.DidOpen(ctx, pyFile, "python", 1, "import os"); err != nil {
		t.Fatalf("DidOpen: %v", err)
	}

	interp := filepath.Join(workspace, "python")
	if err := os.WriteFile(interp, []byte("#!py"), 0o755); err != nil {
		t.Fatal(err)
	}

	steps := []struct {
		name string
		run  func() error
	}{
		{"select interpreter", func() error { return mgr.SetInterpreterOverride(workspace, interp) }},
		{"reset to auto", func() error { return mgr.ClearInterpreterOverride(workspace) }},
	}
	for _, step := range steps {
		mgr.mu.Lock()
		oldEntry := mgr.servers[key]
		mgr.mu.Unlock()
		before := len(collector.eventsByName("lsp:reconnect"))

		if err := step.run(); err != nil {
			t.Fatalf("%s: %v", step.name, err)
		}

		mgr.mu.Lock()
		newEntry := mgr.servers[key]
		mgr.mu.Unlock()
		if newEntry == nil || newEntry == oldEntry {
			t.Fatalf("%s: python server was not restarted", step.name)
		}
		docs := reconnectDocsSince(collector, workspace, before)
		if len(docs) != 1 || docs[0] != uri {
			t.Fatalf("%s: reconnect documents = %v, want [%q]", step.name, docs, uri)
		}
		// The frontend answers the reconnect by re-opening on the new server.
		if err := mgr.DidOpen(ctx, pyFile, "python", 3, "import os"); err != nil {
			t.Fatalf("%s: reconnect DidOpen: %v", step.name, err)
		}
		mgr.mu.Lock()
		_, reopened := newEntry.openDocs[uri]
		mgr.mu.Unlock()
		if !reopened {
			t.Fatalf("%s: document not open on the restarted server", step.name)
		}
	}
}

// If the replacement server fails to start, the documents queued by the
// restart stay queued until Retry runs restartFamily again, which replays the
// ones still open. Closing a queued document drops it and its cached route.
func TestInterpreterOverrideRestart_failedStartReplaysOnRetry(t *testing.T) {
	if os.Getenv("FIRN_MOCK_LSP") == "1" {
		t.Skip("running as mock server")
	}
	t.Setenv("FIRN_MOCK_LSP", "1")

	// Start with the managed server installed, so the first open starts it
	// and registers the file itself.
	prov := &scriptedProv{family: "python", installRes: mockServerResolution(), installed: true}
	mgr, collector, workspace := newProvisionManager(t, prov)
	key := serverKey{family: "python", workspace: workspace}

	kept := filepath.Join(workspace, "buffers.py")
	closed := filepath.Join(workspace, "closed.py")
	keptURI, err := FileToURI(kept)
	if err != nil {
		t.Fatalf("FileToURI: %v", err)
	}
	closedURI, err := FileToURI(closed)
	if err != nil {
		t.Fatalf("FileToURI: %v", err)
	}
	ctx := context.Background()
	for _, path := range []string{kept, closed} {
		if err := mgr.DidOpen(ctx, path, "python", 2, "import os"); err != nil {
			t.Fatalf("DidOpen %s: %v", path, err)
		}
	}

	// Point the managed server at a missing binary so the restart fails.
	prov.mu.Lock()
	prov.installRes.Path = filepath.Join(workspace, "missing-server")
	prov.mu.Unlock()
	interp := filepath.Join(workspace, "python")
	if err := os.WriteFile(interp, []byte("#!py"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := mgr.SetInterpreterOverride(workspace, interp); err != nil {
		t.Fatalf("SetInterpreterOverride: %v", err)
	}
	if mgr.serverRunning(key) {
		t.Fatal("restart should have failed to start a server")
	}

	if err := mgr.DidClose(ctx, closed); err != nil {
		t.Fatalf("DidClose: %v", err)
	}
	mgr.mu.Lock()
	_, cached := mgr.docKeys[closedURI]
	mgr.mu.Unlock()
	if cached {
		t.Error("closing a queued document left its docKeys entry")
	}

	before := len(collector.eventsByName("lsp:reconnect"))
	prov.mu.Lock()
	prov.installRes = mockServerResolution()
	prov.mu.Unlock()
	if err := mgr.RetryProvision("python", workspace); err != nil {
		t.Fatalf("RetryProvision: %v", err)
	}
	waitFor(t, 5*time.Second, "retry reconnect", func() bool {
		return len(reconnectDocsSince(collector, workspace, before)) > 0
	})
	docs := reconnectDocsSince(collector, workspace, before)
	if len(docs) != 1 || docs[0] != keptURI {
		t.Fatalf("reconnect documents = %v, want [%q]", docs, keptURI)
	}
}

// The setup card answers a failed start with "Reopen the file to retry". The
// reopen starts the server, and the other tabs queued by the restart must be
// replayed then, since no Retry will follow.
func TestInterpreterOverrideRestart_failedStartReplaysOnReopen(t *testing.T) {
	if os.Getenv("FIRN_MOCK_LSP") == "1" {
		t.Skip("running as mock server")
	}
	t.Setenv("FIRN_MOCK_LSP", "1")

	// Start with the managed server installed, so the first open starts it
	// and registers the file itself.
	prov := &scriptedProv{family: "python", installRes: mockServerResolution(), installed: true}
	mgr, collector, workspace := newProvisionManager(t, prov)
	key := serverKey{family: "python", workspace: workspace}

	reopened := filepath.Join(workspace, "a.py")
	other := filepath.Join(workspace, "b.py")
	otherURI, err := FileToURI(other)
	if err != nil {
		t.Fatalf("FileToURI: %v", err)
	}
	ctx := context.Background()
	for _, path := range []string{reopened, other} {
		if err := mgr.DidOpen(ctx, path, "python", 2, "x = 1"); err != nil {
			t.Fatalf("DidOpen %s: %v", path, err)
		}
	}

	prov.mu.Lock()
	prov.installRes.Path = filepath.Join(workspace, "missing-server")
	prov.mu.Unlock()
	interp := filepath.Join(workspace, "python")
	if err := os.WriteFile(interp, []byte("#!py"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := mgr.SetInterpreterOverride(workspace, interp); err != nil {
		t.Fatalf("SetInterpreterOverride: %v", err)
	}
	if mgr.serverRunning(key) {
		t.Fatal("restart should have failed to start a server")
	}

	before := len(collector.eventsByName("lsp:reconnect"))
	prov.mu.Lock()
	prov.installRes = mockServerResolution()
	prov.mu.Unlock()
	if err := mgr.DidClose(ctx, reopened); err != nil {
		t.Fatalf("DidClose: %v", err)
	}
	if err := mgr.DidOpen(ctx, reopened, "python", 3, "x = 1"); err != nil {
		t.Fatalf("reopen DidOpen: %v", err)
	}
	if !mgr.serverRunning(key) {
		t.Fatal("reopen did not start the server")
	}
	docs := reconnectDocsSince(collector, workspace, before)
	if len(docs) != 1 || docs[0] != otherURI {
		t.Fatalf("reconnect documents = %v, want [%q]", docs, otherURI)
	}
}

// A failed DidOpen of a document the restart queued must leave it in
// queuedDocs, so a subsequent Retry still replays every queued file.
func TestInterpreterOverrideRestart_failedDidOpenPreservesRestartQueue(t *testing.T) {
	if os.Getenv("FIRN_MOCK_LSP") == "1" {
		t.Skip("running as mock server")
	}
	t.Setenv("FIRN_MOCK_LSP", "1")

	// Start with the managed server installed, so the first open starts it
	// and registers the file itself.
	prov := &scriptedProv{family: "python", installRes: mockServerResolution(), installed: true}
	mgr, collector, workspace := newProvisionManager(t, prov)

	a := filepath.Join(workspace, "a.py")
	b := filepath.Join(workspace, "b.py")
	aURI, err := FileToURI(a)
	if err != nil {
		t.Fatalf("FileToURI: %v", err)
	}
	bURI, err := FileToURI(b)
	if err != nil {
		t.Fatalf("FileToURI: %v", err)
	}
	ctx := context.Background()
	for _, path := range []string{a, b} {
		if err := mgr.DidOpen(ctx, path, "python", 2, "x = 1"); err != nil {
			t.Fatalf("DidOpen %s: %v", path, err)
		}
	}

	prov.mu.Lock()
	prov.installRes.Path = filepath.Join(workspace, "missing-server")
	prov.mu.Unlock()
	interp := filepath.Join(workspace, "python")
	if err := os.WriteFile(interp, []byte("#!py"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := mgr.SetInterpreterOverride(workspace, interp); err != nil {
		t.Fatalf("SetInterpreterOverride: %v", err)
	}

	// Reopening a.py while the server binary is still broken fails in ensureServer
	// and must not drop a.py from queuedDocs.
	if err := mgr.DidOpen(ctx, a, "python", 3, "x = 1"); err == nil {
		t.Fatal("expected DidOpen to fail while server binary is missing")
	}

	before := len(collector.eventsByName("lsp:reconnect"))
	prov.mu.Lock()
	prov.installRes = mockServerResolution()
	prov.mu.Unlock()
	if err := mgr.RetryProvision("python", workspace); err != nil {
		t.Fatalf("RetryProvision: %v", err)
	}
	waitFor(t, 5*time.Second, "retry reconnect", func() bool {
		return len(reconnectDocsSince(collector, workspace, before)) > 0
	})
	docs := reconnectDocsSince(collector, workspace, before)
	got := make(map[string]bool, len(docs))
	for _, d := range docs {
		got[d] = true
	}
	if len(docs) != 2 || !got[aURI] || !got[bURI] {
		t.Fatalf("reconnect documents = %v, want {%q, %q}", docs, aURI, bURI)
	}
}

// --- Opens racing a server start or restart (#626) ---

// newRunningPythonManager is newProvisionManager with the managed server
// already installed, so a DidOpen starts the mock server itself.
func newRunningPythonManager(t *testing.T) (*Manager, *eventCollector, string, serverKey) {
	t.Helper()
	prov := &scriptedProv{family: "python", installRes: mockServerResolution(), installed: true}
	mgr, collector, workspace := newProvisionManager(t, prov)
	return mgr, collector, workspace, serverKey{family: "python", workspace: workspace}
}

// openPy opens name in workspace the way the frontend does and records it in
// open (URI -> path), the frontend's set of open files. An error fails the test
// but the file stays in open, as it stays open in the editor.
func openPy(t *testing.T, mgr *Manager, workspace, name string, open map[string]string) string {
	t.Helper()
	path := filepath.Join(workspace, name)
	uri, err := FileToURI(path)
	if err != nil {
		t.Fatalf("FileToURI: %v", err)
	}
	open[uri] = path
	if err := mgr.DidOpen(context.Background(), path, "python", 1, "x = 1"); err != nil {
		t.Errorf("DidOpen %s: %v", name, err)
	}
	return uri
}

// answerReconnects re-sends didOpen for every file in open that a python
// lsp:reconnect emitted after the first skip reconnects names, as the
// frontend's reconnect handler does.
func answerReconnects(t *testing.T, mgr *Manager, ec *eventCollector, workspace string, skip int, open map[string]string) {
	t.Helper()
	for _, uri := range reconnectDocsSince(ec, workspace, skip) {
		path, ok := open[uri]
		if !ok {
			continue
		}
		if err := mgr.DidOpen(context.Background(), path, "python", 2, "x = 1"); err != nil {
			t.Errorf("reconnect DidOpen %s: %v", path, err)
		}
	}
}

// queuedRefs returns the references queued for uri under key.
func queuedRefs(mgr *Manager, key serverKey, uri string) int {
	mgr.mu.Lock()
	defer mgr.mu.Unlock()
	if q := mgr.queuedDocs[uri]; q != nil && q.key == key {
		return q.refs
	}
	return 0
}

// docRefCount returns uri's reference count on the key's current server, or 0
// when that server does not have it.
func docRefCount(mgr *Manager, key serverKey, uri string) int {
	mgr.mu.Lock()
	defer mgr.mu.Unlock()
	entry, ok := mgr.servers[key]
	if !ok {
		return 0
	}
	if ds, ok := entry.openDocs[uri]; ok {
		return ds.refCount
	}
	return 0
}

// pythonStatusSince reports whether a python lsp:status with state was emitted
// after the first skip status events.
func pythonStatusSince(ec *eventCollector, skip int, state string) bool {
	for i, e := range ec.eventsByName("lsp:status") {
		if i < skip || len(e.data) == 0 {
			continue
		}
		if s, ok := e.data[0].(ServerStatus); ok && s.Family == "python" && s.State == state {
			return true
		}
	}
	return false
}

// awaitRestart waits for a restart a test started in a goroutine, failing
// rather than hanging when the hook that starts it never ran.
func awaitRestart(t *testing.T, restarted <-chan error) {
	t.Helper()
	select {
	case err := <-restarted:
		if err != nil {
			t.Fatalf("restart: %v", err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("restart did not run")
	}
}

func writeInterpreter(t *testing.T, workspace string) string {
	t.Helper()
	interp := filepath.Join(workspace, "python")
	if err := os.WriteFile(interp, []byte("#!py"), 0o755); err != nil {
		t.Fatal(err)
	}
	return interp
}

// Window 1: a file opened while a restart's replacement server is starting has
// its own DidOpen in flight, which registers it. If the restart's replay names
// it too, the frontend opens it a second time and one close leaves it open on
// the server.
func TestOpenDuringReplacementStart_countsOnce(t *testing.T) {
	if os.Getenv("FIRN_MOCK_LSP") == "1" {
		t.Skip("running as mock server")
	}
	t.Setenv("FIRN_MOCK_LSP", "1")

	mgr, collector, workspace, key := newRunningPythonManager(t)
	open := map[string]string{}
	a := openPy(t, mgr, workspace, "a.py", open)
	interp := writeInterpreter(t, workspace)

	// Slow every later server's initialize, so the file below is opened while
	// the restart's replacement is still starting.
	t.Setenv("FIRN_MOCK_LSP_INITIALIZE_DELAY_MS", "1000")
	reconnectsBefore := len(collector.eventsByName("lsp:reconnect"))
	statusesBefore := len(collector.eventsByName("lsp:status"))
	restarted := make(chan error, 1)
	restartDone := make(chan struct{})
	go func() {
		defer close(restartDone)
		restarted <- mgr.SetInterpreterOverride(workspace, interp)
	}()
	t.Cleanup(func() { <-restartDone })
	waitFor(t, 5*time.Second, "replacement starting", func() bool {
		return pythonStatusSince(collector, statusesBefore, "starting")
	})
	if mgr.serverRunning(key) {
		t.Skip("replacement registered before the open began; scheduler too slow to exercise the window")
	}
	// The open waits for the replacement, then registers on it while the
	// restart replays its queue.
	f := openPy(t, mgr, workspace, "f.py", open)
	if err := <-restarted; err != nil {
		t.Fatalf("SetInterpreterOverride: %v", err)
	}
	if got := startsOf(collector); got != 2 {
		t.Errorf("%d server starts, want the first one and its replacement", got)
	}
	answerReconnects(t, mgr, collector, workspace, reconnectsBefore, open)

	for name, uri := range map[string]string{"a.py": a, "f.py": f} {
		if got := docRefCount(mgr, key, uri); got != 1 {
			t.Errorf("%s refCount on the replacement = %d, want 1", name, got)
		}
	}
}

// Window 2: a DidOpen whose server a restart detaches before the open
// registers the file must open it on the replacement, not on the dead server.
func TestOpenWhileRestartDetachesServer_opensOnReplacement(t *testing.T) {
	if os.Getenv("FIRN_MOCK_LSP") == "1" {
		t.Skip("running as mock server")
	}
	t.Setenv("FIRN_MOCK_LSP", "1")

	mgr, collector, workspace, key := newRunningPythonManager(t)
	interp := writeInterpreter(t, workspace)

	// The open below starts the server itself. When that server announces
	// ready, still inside DidOpen, restart it and hold DidOpen until the
	// restart has detached it.
	restarted := make(chan error, 1)
	var once sync.Once
	emit := mgr.emitter
	mgr.emitter = func(event string, data any) {
		emit(event, data)
		if s, ok := data.(ServerStatus); !ok || event != "lsp:status" || s.State != "ready" {
			return
		}
		once.Do(func() {
			mgr.mu.Lock()
			started := mgr.servers[key]
			mgr.mu.Unlock()
			go func() { restarted <- mgr.SetInterpreterOverride(workspace, interp) }()
			waitFor(t, 5*time.Second, "restart to detach the server", func() bool {
				mgr.mu.Lock()
				defer mgr.mu.Unlock()
				return mgr.servers[key] != started
			})
		})
	}

	open := map[string]string{}
	f := openPy(t, mgr, workspace, "f.py", open)
	awaitRestart(t, restarted)
	answerReconnects(t, mgr, collector, workspace, 0, open)

	if got := docRefCount(mgr, key, f); got != 1 {
		t.Errorf("f.py refCount on the replacement = %d, want 1", got)
	}
}

// A server removed under an open whose retry then fails to start a
// replacement must leave the file queued, as the restart leaves the files that
// were already open, so the Retry that brings the server back replays it.
func TestOpenWhoseRetryFailsToStart_replaysOnRetry(t *testing.T) {
	if os.Getenv("FIRN_MOCK_LSP") == "1" {
		t.Skip("running as mock server")
	}
	t.Setenv("FIRN_MOCK_LSP", "1")

	prov := &scriptedProv{family: "python", installRes: mockServerResolution(), installed: true}
	mgr, collector, workspace := newProvisionManager(t, prov)
	key := serverKey{family: "python", workspace: workspace}
	interp := writeInterpreter(t, workspace)

	// When the server the open starts announces ready, point the managed
	// server at a missing binary, restart, and hold the open until the restart
	// has removed the server. Its replacement and the open's retry both fail.
	restarted := make(chan error, 1)
	var once sync.Once
	emit := mgr.emitter
	mgr.emitter = func(event string, data any) {
		emit(event, data)
		if s, ok := data.(ServerStatus); !ok || event != "lsp:status" || s.State != "ready" {
			return
		}
		once.Do(func() {
			mgr.mu.Lock()
			started := mgr.servers[key]
			mgr.mu.Unlock()
			prov.mu.Lock()
			prov.installRes.Path = filepath.Join(workspace, "missing-server")
			prov.mu.Unlock()
			go func() { restarted <- mgr.SetInterpreterOverride(workspace, interp) }()
			waitFor(t, 5*time.Second, "restart to remove the server", func() bool {
				mgr.mu.Lock()
				defer mgr.mu.Unlock()
				return mgr.servers[key] != started
			})
		})
	}

	open := map[string]string{}
	f := openPy(t, mgr, workspace, "f.py", open)
	awaitRestart(t, restarted)

	before := len(collector.eventsByName("lsp:reconnect"))
	prov.mu.Lock()
	prov.installRes = mockServerResolution()
	prov.mu.Unlock()
	if err := mgr.RetryProvision("python", workspace); err != nil {
		t.Fatalf("RetryProvision: %v", err)
	}
	waitFor(t, 5*time.Second, "Retry to replay f.py", func() bool {
		for _, uri := range reconnectDocsSince(collector, workspace, before) {
			if uri == f {
				return true
			}
		}
		return false
	})
	answerReconnects(t, mgr, collector, workspace, before, open)
	if got := docRefCount(mgr, key, f); got != 1 {
		t.Errorf("f.py refCount on the restarted server = %d, want 1", got)
	}
}

// An interpreter restart of a server with no files must still start a
// replacement: an open that resolved the old server can queue itself while
// that server shuts down, and only the replacement's start then replays the
// file, or reports its start error after the old server's stopped status.
func TestRestartWhileOpenQueuesDuringShutdown_stillReplaces(t *testing.T) {
	if os.Getenv("FIRN_MOCK_LSP") == "1" {
		t.Skip("running as mock server")
	}
	t.Setenv("FIRN_MOCK_LSP", "1")
	// The server the open starts takes a second to shut down.
	t.Setenv("FIRN_MOCK_LSP_SHUTDOWN_DELAY_MS", "1000")

	prov := &scriptedProv{family: "python", installRes: mockServerResolution(), installed: true}
	mgr, collector, workspace := newProvisionManager(t, prov)
	key := serverKey{family: "python", workspace: workspace}
	interp := writeInterpreter(t, workspace)

	// When the server the open starts announces ready, before the open
	// registers on it, break the managed server and restart: the old server
	// has no files and nothing is queued yet. The open's retry then fails and
	// queues the file while the old server is still shutting down.
	restarted := make(chan error, 1)
	var once sync.Once
	emit := mgr.emitter
	mgr.emitter = func(event string, data any) {
		emit(event, data)
		if s, ok := data.(ServerStatus); !ok || event != "lsp:status" || s.State != "ready" {
			return
		}
		once.Do(func() {
			mgr.mu.Lock()
			started := mgr.servers[key]
			mgr.mu.Unlock()
			prov.mu.Lock()
			prov.installRes.Path = filepath.Join(workspace, "missing-server")
			prov.mu.Unlock()
			go func() { restarted <- mgr.SetInterpreterOverride(workspace, interp) }()
			waitFor(t, 5*time.Second, "restart to remove the server", func() bool {
				mgr.mu.Lock()
				defer mgr.mu.Unlock()
				return mgr.servers[key] != started
			})
		})
	}

	f := openPy(t, mgr, workspace, "f.py", map[string]string{})
	queued := queuedRefs(mgr, key, f) > 0
	select {
	case <-restarted:
		t.Skip("the restart finished before the open queued its file; scheduler too slow to exercise the window")
	default:
	}
	if !queued {
		t.Fatal("f.py was not queued after its retry failed")
	}
	awaitRestart(t, restarted)

	if s, _ := latestPythonStatus(collector); s.State != "error" {
		t.Fatalf("latest python status = %q, want error from the restart's attempt", s.State)
	}
}

// A server removed on every attempt of one open, as in a crash loop, stops
// the open after maxOpenAttempts starts rather than starting server after
// server; the file waits in the queue for the key's next start.
func TestOpenWhileServerKeepsBeingReplaced_queuesAfterBound(t *testing.T) {
	if os.Getenv("FIRN_MOCK_LSP") == "1" {
		t.Skip("running as mock server")
	}
	t.Setenv("FIRN_MOCK_LSP", "1")

	mgr, collector, workspace, key := newRunningPythonManager(t)

	// Remove each server this open starts as soon as it announces ready, a few
	// more times than the bound allows, so a looser bound opens the file.
	var removed []*serverEntry
	var settled atomic.Bool
	emit := mgr.emitter
	mgr.emitter = func(event string, data any) {
		emit(event, data)
		if s, ok := data.(ServerStatus); !ok || event != "lsp:status" || s.State != "ready" {
			return
		}
		if settled.Load() || len(removed) == 5 {
			return
		}
		mgr.mu.Lock()
		removed = append(removed, mgr.servers[key])
		delete(mgr.servers, key)
		mgr.mu.Unlock()
	}

	path := filepath.Join(workspace, "f.py")
	uri, err := FileToURI(path)
	if err != nil {
		t.Fatalf("FileToURI: %v", err)
	}
	openErr := mgr.DidOpen(context.Background(), path, "python", 1, "x = 1")
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	for _, entry := range removed {
		mgr.doShutdown(ctx, key, entry, mgr.nextStatusGen(key))
	}
	if openErr != nil {
		t.Fatalf("DidOpen: %v", openErr)
	}
	if len(removed) != 3 {
		t.Errorf("servers started = %d, want 3", len(removed))
	}
	if queued := queuedRefs(mgr, key, uri); queued != 1 {
		t.Fatalf("f.py queued references = %d, want 1 for the key's next start", queued)
	}

	// The next start of the key's server, here another file's open, replays it.
	settled.Store(true)
	before := len(collector.eventsByName("lsp:reconnect"))
	open := map[string]string{uri: path}
	openPy(t, mgr, workspace, "g.py", open)
	answerReconnects(t, mgr, collector, workspace, before, open)
	if got := docRefCount(mgr, key, uri); got != 1 {
		t.Errorf("f.py refCount after the next start = %d, want 1", got)
	}
}

// A server's ready that is held up (python setup detection can take seconds)
// past a restart that removed the server must not land after the restart's
// own statuses: it would announce a server that no longer runs, and with
// nothing left to replay no later status would correct it.
func TestRemovedServerReady_doesNotLandLast(t *testing.T) {
	if os.Getenv("FIRN_MOCK_LSP") == "1" {
		t.Skip("running as mock server")
	}
	t.Setenv("FIRN_MOCK_LSP", "1")

	prov := &scriptedProv{family: "python", installRes: mockServerResolution(), installed: true}
	mgr, collector, workspace := newProvisionManager(t, prov)
	key := serverKey{family: "python", workspace: workspace}
	interp := writeInterpreter(t, workspace)

	// Python setup detection runs only to enrich a ready status. Hold the
	// first one, the ready of the server Retry starts below.
	provider := mgr.configProvider.(*envConfigProvider)
	detect := provider.detectPython
	release := make(chan struct{})
	var released sync.Once
	releaseHeld := func() { released.Do(func() { close(release) }) }
	t.Cleanup(releaseHeld)
	var held sync.Once
	provider.detectPython = func(root string, deps pythonenv.Deps) pythonenv.Env {
		held.Do(func() { <-release })
		return detect(root, deps)
	}

	// restartFamily is the start a Retry runs; calling it directly tells the
	// test when the held ready has been sent or dropped.
	started := make(chan struct{})
	go func() {
		defer close(started)
		mgr.restartFamily(mgr.workspaceContext(), "python", workspace)
	}()
	waitFor(t, 5*time.Second, "Retry to register a server", func() bool { return mgr.serverRunning(key) })
	// A file open on it, so the restart below replaces it.
	openPy(t, mgr, workspace, "a.py", map[string]string{})

	// While its ready is held, restart onto a missing binary: the old server
	// stops and the replacement fails.
	prov.mu.Lock()
	prov.installRes.Path = filepath.Join(workspace, "missing-server")
	prov.mu.Unlock()
	if err := mgr.SetInterpreterOverride(workspace, interp); err != nil {
		t.Fatalf("SetInterpreterOverride: %v", err)
	}
	if s, _ := latestPythonStatus(collector); s.State != "error" {
		t.Fatalf("status after the failed restart = %q, want error", s.State)
	}

	releaseHeld()
	select {
	case <-started:
	case <-time.After(10 * time.Second):
		t.Fatal("the held start did not finish")
	}
	if s, _ := latestPythonStatus(collector); s.State != "error" {
		t.Fatalf("latest python status = %q, want error: the removed server's ready landed last", s.State)
	}
}

// A restart superseded by a second restart before it replays its queue must
// leave the queue to the server that is current. Replaying into the gap sends
// the file to an open that fails while the second replacement cannot start,
// and the file is then queued nowhere, so the Retry that brings the server
// back never sends it.
func TestSupersededRestart_leavesQueueForCurrentServer(t *testing.T) {
	if os.Getenv("FIRN_MOCK_LSP") == "1" {
		t.Skip("running as mock server")
	}
	t.Setenv("FIRN_MOCK_LSP", "1")

	prov := &scriptedProv{family: "python", installRes: mockServerResolution(), installed: true}
	mgr, collector, workspace := newProvisionManager(t, prov)
	key := serverKey{family: "python", workspace: workspace}
	interp := writeInterpreter(t, workspace)

	// When the first restart's replacement announces ready, before that
	// restart replays its queue, point the managed server at a missing binary
	// and restart again, holding the first restart until the second has
	// removed its replacement.
	var armed atomic.Bool
	second := make(chan error, 1)
	emit := mgr.emitter
	mgr.emitter = func(event string, data any) {
		emit(event, data)
		if s, ok := data.(ServerStatus); !ok || event != "lsp:status" || s.State != "ready" || !armed.CompareAndSwap(true, false) {
			return
		}
		mgr.mu.Lock()
		replacement := mgr.servers[key]
		mgr.mu.Unlock()
		prov.mu.Lock()
		prov.installRes.Path = filepath.Join(workspace, "missing-server")
		prov.mu.Unlock()
		go func() { second <- mgr.ClearInterpreterOverride(workspace) }()
		waitFor(t, 5*time.Second, "second restart to remove the first replacement", func() bool {
			mgr.mu.Lock()
			defer mgr.mu.Unlock()
			return mgr.servers[key] != replacement
		})
	}

	open := map[string]string{}
	a := openPy(t, mgr, workspace, "a.py", open)
	before := len(collector.eventsByName("lsp:reconnect"))
	armed.Store(true)
	if err := mgr.SetInterpreterOverride(workspace, interp); err != nil {
		t.Fatalf("SetInterpreterOverride: %v", err)
	}
	awaitRestart(t, second)
	answerReconnects(t, mgr, collector, workspace, before, open)

	before = len(collector.eventsByName("lsp:reconnect"))
	prov.mu.Lock()
	prov.installRes = mockServerResolution()
	prov.mu.Unlock()
	if err := mgr.RetryProvision("python", workspace); err != nil {
		t.Fatalf("RetryProvision: %v", err)
	}
	waitFor(t, 5*time.Second, "Retry to replay a.py", func() bool {
		for _, uri := range reconnectDocsSince(collector, workspace, before) {
			if uri == a {
				return true
			}
		}
		return false
	})
	answerReconnects(t, mgr, collector, workspace, before, open)
	if got := docRefCount(mgr, key, a); got != 1 {
		t.Errorf("a.py refCount on the restarted server = %d, want 1", got)
	}
}

// A managed installer that publishes its server before its last progress
// report (gopls does) can report after a concurrent open has started that
// server and announced it ready. The late provisioning status must not land
// last: the install's restart reuses the running server and sends no ready.
func TestInstallProgressAfterServerReady_doesNotLandLast(t *testing.T) {
	if os.Getenv("FIRN_MOCK_LSP") == "1" {
		t.Skip("running as mock server")
	}
	t.Setenv("FIRN_MOCK_LSP", "1")

	prov := &scriptedProv{family: "python", installRes: mockServerResolution()}
	mgr, collector, workspace := newProvisionManager(t, prov)
	b := filepath.Join(workspace, "b.py")
	prov.published = func() {
		if err := mgr.DidOpen(context.Background(), b, "python", 1, "x = 1"); err != nil {
			t.Errorf("DidOpen b.py: %v", err)
		}
	}

	open := map[string]string{}
	openPy(t, mgr, workspace, "a.py", open)
	waitFor(t, 5*time.Second, "install to finish", func() bool {
		mgr.mu.Lock()
		defer mgr.mu.Unlock()
		return prov.installCalls() == 1 && mgr.provisioning["python"] == nil
	})

	if s, _ := latestPythonStatus(collector); s.State != "ready" {
		t.Fatalf("latest python status = %q (setup %q), want ready", s.State, s.SetupState)
	}
}

// shutdownServerIfEmpty stops only the server it is given. A last close
// decides to stop the server its file was on and stops it after releasing the
// lock; if a restart or crash has replaced that server by then, the
// replacement, still empty while its replays are in flight, must survive:
// nothing else would start one, and the queue it drained would stay
// unanswered. The fixture empties the old server by hand around a restart and
// then runs the shutdown such a close would run, so it checks the identity
// guard rather than reproducing DidClose's own sequence.
func TestLastCloseShutdown_sparesReplacement(t *testing.T) {
	if os.Getenv("FIRN_MOCK_LSP") == "1" {
		t.Skip("running as mock server")
	}
	t.Setenv("FIRN_MOCK_LSP", "1")

	mgr, _, workspace, key := newRunningPythonManager(t)
	open := map[string]string{}
	a := openPy(t, mgr, workspace, "a.py", open)
	b := openPy(t, mgr, workspace, "b.py", open)
	interp := writeInterpreter(t, workspace)

	// Remove a.py from the old server as its close would; b.py stays.
	mgr.mu.Lock()
	closed := mgr.servers[key]
	delete(closed.openDocs, a)
	delete(mgr.docKeys, a)
	mgr.mu.Unlock()

	// A restart replaces the server. b.py, still open on it, is queued and
	// replayed; the replay goes unanswered, so the replacement has no
	// documents yet. Then empty the old server, as b.py's close would have
	// before the restart, and the queue, whose b.py would spare the
	// replacement too, so only the identity check can spare it.
	if err := mgr.SetInterpreterOverride(workspace, interp); err != nil {
		t.Fatalf("SetInterpreterOverride: %v", err)
	}
	mgr.mu.Lock()
	delete(closed.openDocs, b)
	closed.stopping = false // a crash removes a server without setting it
	mgr.queuedDocs = nil
	empty := len(closed.openDocs) == 0
	mgr.mu.Unlock()
	if !empty {
		t.Fatal("the closed server still has documents")
	}
	mgr.mu.Lock()
	replacement := mgr.servers[key]
	mgr.mu.Unlock()

	// The shutdown a close of a.py decided on before the restart runs now.
	mgr.shutdownServerIfEmpty(key, closed)

	mgr.mu.Lock()
	current := mgr.servers[key]
	mgr.mu.Unlock()
	if current == nil || current != replacement {
		t.Fatal("a stale last-close shutdown stopped the restart's replacement")
	}
}

// Two closes of a document opened twice must take the last-reference decision
// under the lock: read after it, both can see zero and send didClose twice,
// and the read races the other close's decrement (go test -race reports it).
func TestDidClose_concurrentClosesOfSharedDocument(t *testing.T) {
	if os.Getenv("FIRN_MOCK_LSP") == "1" {
		t.Skip("running as mock server")
	}
	t.Setenv("FIRN_MOCK_LSP", "1")

	mgr, _, workspace, key := newRunningPythonManager(t)
	path := filepath.Join(workspace, "a.py")
	ctx := context.Background()
	for i := 0; i < 2; i++ {
		if err := mgr.DidOpen(ctx, path, "python", 1, "x = 1"); err != nil {
			t.Fatalf("DidOpen: %v", err)
		}
	}
	var wg sync.WaitGroup
	for i := 0; i < 2; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if err := mgr.DidClose(ctx, path); err != nil {
				t.Errorf("DidClose: %v", err)
			}
		}()
	}
	wg.Wait()
	waitFor(t, 5*time.Second, "server to stop after the last close", func() bool { return !mgr.serverRunning(key) })
}

// A provisioning miss after ShutdownAll must not queue the document: the
// teardown cleared the queue, and a later start under a revived manager would
// replay a file from the old session.
func TestOpenAfterShutdownAll_doesNotQueue(t *testing.T) {
	prov := &scriptedProv{
		family:     "python",
		installRes: provision.Resolution{State: provision.StateOffline, Err: errors.New("network down")},
	}
	mgr, _, workspace := newProvisionManager(t, prov)
	mgr.ShutdownAll(time.Second)

	if err := mgr.DidOpen(context.Background(), filepath.Join(workspace, "a.py"), "python", 1, "x = 1"); err != nil {
		t.Fatalf("DidOpen: %v", err)
	}
	mgr.mu.Lock()
	queued := len(mgr.queuedDocs)
	mgr.mu.Unlock()
	if queued != 0 {
		t.Errorf("queuedDocs has %d keys after ShutdownAll, want 0", queued)
	}
}

// If ShutdownAll removes the server DidOpen resolved before DidOpen takes the
// lock to register its document, DidOpen must not retry ensureServer and spawn
// another LSP child process after teardown.
func TestOpenWhileShutdownAllRemovesServer_doesNotRestart(t *testing.T) {
	if os.Getenv("FIRN_MOCK_LSP") == "1" {
		t.Skip("running as mock server")
	}
	t.Setenv("FIRN_MOCK_LSP", "1")

	mgr, _, workspace, key := newRunningPythonManager(t)

	var starts atomic.Int32
	shutdownDone := make(chan struct{})
	var once sync.Once
	emit := mgr.emitter
	mgr.emitter = func(event string, data any) {
		emit(event, data)
		s, ok := data.(ServerStatus)
		if !ok || event != "lsp:status" || s.Family != "python" {
			return
		}
		if s.State == "starting" {
			starts.Add(1)
			return
		}
		if s.State != "ready" {
			return
		}
		once.Do(func() {
			go func() {
				defer close(shutdownDone)
				mgr.ShutdownAll(5 * time.Second)
			}()
			// Wait only for ShutdownAll to mark the manager stopped and detach
			// the server; doShutdown's status emit waits on statusMu until this
			// emitter returns.
			waitFor(t, 5*time.Second, "ShutdownAll to detach server", func() bool {
				mgr.mu.Lock()
				defer mgr.mu.Unlock()
				return mgr.stopped && mgr.servers[key] == nil
			})
		})
	}
	t.Cleanup(func() {
		select {
		case <-shutdownDone:
		case <-time.After(5 * time.Second):
		}
	})

	if err := mgr.DidOpen(context.Background(), filepath.Join(workspace, "a.py"), "python", 1, "x = 1"); err != nil {
		t.Fatalf("DidOpen: %v", err)
	}
	select {
	case <-shutdownDone:
	case <-time.After(10 * time.Second):
		t.Fatal("ShutdownAll did not finish")
	}
	if got := starts.Load(); got != 1 {
		t.Errorf("server starts = %d, want 1 (DidOpen must not spawn a replacement after ShutdownAll)", got)
	}
	mgr.mu.Lock()
	queued := len(mgr.queuedDocs)
	mgr.mu.Unlock()
	if queued != 0 {
		t.Errorf("queuedDocs has %d keys after ShutdownAll, want 0", queued)
	}
}

// A slow last-file close's stopped status must not overwrite the error status
// of a newer open whose server failed to start while the old server was still
// shutting down.
func TestSlowLastCloseShutdown_doesNotOverrideNewStartError(t *testing.T) {
	if os.Getenv("FIRN_MOCK_LSP") == "1" {
		t.Skip("running as mock server")
	}
	t.Setenv("FIRN_MOCK_LSP", "1")
	t.Setenv("FIRN_MOCK_LSP_SHUTDOWN_DELAY_MS", "2000")

	prov := &scriptedProv{family: "python", installRes: mockServerResolution(), installed: true}
	mgr, collector, workspace := newProvisionManager(t, prov)

	aPath := filepath.Join(workspace, "a.py")
	bPath := filepath.Join(workspace, "b.py")
	if err := mgr.DidOpen(context.Background(), aPath, "python", 1, "x = 1"); err != nil {
		t.Fatalf("DidOpen a.py: %v", err)
	}
	t.Setenv("FIRN_MOCK_LSP_SHUTDOWN_DELAY_MS", "")

	prov.mu.Lock()
	prov.installRes.Path = filepath.Join(workspace, "missing-server")
	prov.mu.Unlock()

	statusesBefore := len(collector.eventsByName("lsp:status"))
	closed := make(chan error, 1)
	closeDone := make(chan struct{})
	go func() {
		defer close(closeDone)
		closed <- mgr.DidClose(context.Background(), aPath)
	}()
	t.Cleanup(func() { <-closeDone })

	waitFor(t, 5*time.Second, "old server stopping", func() bool {
		return pythonStatusSince(collector, statusesBefore, "stopping")
	})

	if err := mgr.DidOpen(context.Background(), bPath, "python", 1, "x = 1"); err == nil {
		t.Fatal("expected DidOpen b.py to fail with missing-server")
	}
	select {
	case err := <-closed:
		if err != nil {
			t.Fatalf("DidClose a.py: %v", err)
		}
		t.Skip("the old server stopped before the new open failed; scheduler too slow to exercise the window")
	default:
	}
	select {
	case err := <-closed:
		if err != nil {
			t.Fatalf("DidClose a.py: %v", err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("DidClose a.py did not finish")
	}

	if s, _ := latestPythonStatus(collector); s.State != "error" {
		t.Fatalf("latest python status = %q, want error", s.State)
	}
}

// Window 3: the old server's stopping and stopped statuses must not land after
// the ready of a replacement that a concurrent open started, or the editor
// keeps hover, completion and Structure off while the server runs.
func TestRestart_oldServerStatusDoesNotOverrideReplacementReady(t *testing.T) {
	if os.Getenv("FIRN_MOCK_LSP") == "1" {
		t.Skip("running as mock server")
	}
	t.Setenv("FIRN_MOCK_LSP", "1")
	// A slow shutdown holds the old server's stopped status back for two
	// seconds, well past the replacement's start; later servers stop at once.
	t.Setenv("FIRN_MOCK_LSP_SHUTDOWN_DELAY_MS", "2000")

	mgr, collector, workspace, _ := newRunningPythonManager(t)
	open := map[string]string{}
	openPy(t, mgr, workspace, "a.py", open)
	t.Setenv("FIRN_MOCK_LSP_SHUTDOWN_DELAY_MS", "")
	interp := writeInterpreter(t, workspace)

	statusesBefore := len(collector.eventsByName("lsp:status"))
	restarted := make(chan error, 1)
	restartDone := make(chan struct{})
	go func() {
		defer close(restartDone)
		restarted <- mgr.SetInterpreterOverride(workspace, interp)
	}()
	t.Cleanup(func() { <-restartDone })
	waitFor(t, 5*time.Second, "old server stopping", func() bool {
		return pythonStatusSince(collector, statusesBefore, "stopping")
	})
	// While the old server stops, a new open starts the replacement.
	openPy(t, mgr, workspace, "b.py", open)
	select {
	case <-restarted:
		t.Skip("the old server stopped before the open started its replacement; scheduler too slow to exercise the window")
	default:
	}
	awaitRestart(t, restarted)

	if s, _ := latestPythonStatus(collector); s.State != "ready" {
		t.Fatalf("latest python status = %q, want ready", s.State)
	}
}

// Window 4: a file closed and reopened while a crashed server waits out its
// backoff is registered by its own reopen. The crash restart must not replay
// it from a snapshot taken at the crash.
func TestCrashRestart_reopenDuringBackoffCountsOnce(t *testing.T) {
	if os.Getenv("FIRN_MOCK_LSP") == "1" {
		t.Skip("running as mock server")
	}
	t.Setenv("FIRN_MOCK_LSP", "1")

	mgr, collector, workspace, key := newRunningPythonManager(t)
	open := map[string]string{}
	f := openPy(t, mgr, workspace, "f.py", open)
	g := openPy(t, mgr, workspace, "g.py", open)

	mgr.mu.Lock()
	crashed := mgr.servers[key]
	transport, ok := crashed.client.transport.(*StdioTransport)
	mgr.mu.Unlock()
	if !ok {
		t.Fatalf("transport type = %T, want *StdioTransport", crashed.client.transport)
	}
	reconnectsBefore := len(collector.eventsByName("lsp:reconnect"))
	if err := transport.cmd.Process.Kill(); err != nil {
		t.Fatalf("Kill: %v", err)
	}
	waitFor(t, 5*time.Second, "monitor to detach the crashed server", func() bool {
		mgr.mu.Lock()
		defer mgr.mu.Unlock()
		return mgr.servers[key] != crashed
	})

	// Close and reopen f during the one-second backoff. The reopen starts a
	// server of its own. If the scheduler stalled past the backoff and the
	// monitor's restart has already asked for f, its late replay finds the
	// reopen registered and must add nothing (#630), so either order ends
	// with each file registered once.
	if err := mgr.DidClose(context.Background(), open[f]); err != nil {
		t.Fatalf("DidClose: %v", err)
	}
	openPy(t, mgr, workspace, "f.py", open)
	mgr.mu.Lock()
	replacement := mgr.servers[key]
	mgr.mu.Unlock()
	if replacement == nil {
		t.Fatal("reopen did not start a server")
	}
	// The monitor's restart finds the replacement running and carries its
	// crash count over; its lsp:reconnect, if any, is emitted just after, so
	// give it a moment.
	waitFor(t, 5*time.Second, "monitor restart", func() bool {
		mgr.mu.Lock()
		defer mgr.mu.Unlock()
		return replacement.crashCount == 1
	})
	time.Sleep(200 * time.Millisecond)
	answerReconnects(t, mgr, collector, workspace, reconnectsBefore, open)

	for name, uri := range map[string]string{"f.py": f, "g.py": g} {
		if got := docRefCount(mgr, key, uri); got != 1 {
			t.Errorf("%s refCount on the replacement = %d, want 1", name, got)
		}
	}
}

// --- Replays lsp:reconnect asked for (#630) ---

// serverSawText reports whether the mock server received a didOpen or didChange
// that left uri with text: its diagnostics quote that text.
func serverSawText(ec *eventCollector, uri, text string) bool {
	for _, e := range ec.eventsByName("lsp:diagnostics") {
		if len(e.data) == 0 {
			continue
		}
		payload, ok := e.data[0].(map[string]any)
		if !ok || payload["uri"] != uri {
			continue
		}
		diagnostics, _ := payload["diagnostics"].([]Diagnostic)
		for _, d := range diagnostics {
			if strings.HasSuffix(d.Message, ": "+text) {
				return true
			}
		}
	}
	return false
}

// A replay that arrives after its server was removed, and whose own start
// fails, must stay queued and return nil. An error makes the frontend stop
// tracking the file, and nothing would ask for it again.
func TestReplayWhoseStartFails_staysQueued(t *testing.T) {
	if os.Getenv("FIRN_MOCK_LSP") == "1" {
		t.Skip("running as mock server")
	}
	t.Setenv("FIRN_MOCK_LSP", "1")

	prov := &scriptedProv{family: "python", installRes: mockServerResolution(), installed: true}
	mgr, collector, workspace := newProvisionManager(t, prov)
	key := serverKey{family: "python", workspace: workspace}
	interp := writeInterpreter(t, workspace)
	open := map[string]string{}
	a := openPy(t, mgr, workspace, "a.py", open)

	// A restart asks for a.py. Before the frontend answers, a second restart
	// removes the replacement and fails to start another.
	if err := mgr.SetInterpreterOverride(workspace, interp); err != nil {
		t.Fatalf("SetInterpreterOverride: %v", err)
	}
	if docs := reconnectDocsSince(collector, workspace, 0); len(docs) != 1 || docs[0] != a {
		t.Fatalf("first restart's reconnect documents = %v, want [%q]", docs, a)
	}
	prov.mu.Lock()
	prov.installRes.Path = filepath.Join(workspace, "missing-server")
	prov.mu.Unlock()
	if err := mgr.ClearInterpreterOverride(workspace); err != nil {
		t.Fatalf("ClearInterpreterOverride: %v", err)
	}
	if mgr.serverRunning(key) {
		t.Fatal("the second restart should have failed to start a server")
	}

	// The replay arrives now, and the start it attempts fails too.
	if err := mgr.DidOpen(context.Background(), open[a], "python", 2, "x = 1"); err != nil {
		t.Errorf("replay DidOpen = %v, want nil with the file queued", err)
	}

	before := len(collector.eventsByName("lsp:reconnect"))
	prov.mu.Lock()
	prov.installRes = mockServerResolution()
	prov.mu.Unlock()
	if err := mgr.RetryProvision("python", workspace); err != nil {
		t.Fatalf("RetryProvision: %v", err)
	}
	waitFor(t, 5*time.Second, "Retry to replay a.py", func() bool {
		for _, uri := range reconnectDocsSince(collector, workspace, before) {
			if uri == a {
				return true
			}
		}
		return false
	})
	answerReconnects(t, mgr, collector, workspace, before, open)
	if got := docRefCount(mgr, key, a); got != 1 {
		t.Errorf("a.py refCount on the restarted server = %d, want 1", got)
	}
}

// A file closed and reopened while its replay is pending, with no server able
// to start, must be queued too: the backend cannot tell the reopen from the
// replay that follows it, and an error on either makes the frontend stop
// tracking a file it still has open.
func TestReopenWhileReplayPending_queuesWhenStartFails(t *testing.T) {
	if os.Getenv("FIRN_MOCK_LSP") == "1" {
		t.Skip("running as mock server")
	}
	t.Setenv("FIRN_MOCK_LSP", "1")

	prov := &scriptedProv{family: "python", installRes: mockServerResolution(), installed: true}
	mgr, collector, workspace := newProvisionManager(t, prov)
	key := serverKey{family: "python", workspace: workspace}
	interp := writeInterpreter(t, workspace)
	open := map[string]string{}
	a := openPy(t, mgr, workspace, "a.py", open)

	// A restart asks for a.py; a second restart removes the replacement and
	// fails to start another.
	if err := mgr.SetInterpreterOverride(workspace, interp); err != nil {
		t.Fatalf("SetInterpreterOverride: %v", err)
	}
	prov.mu.Lock()
	prov.installRes.Path = filepath.Join(workspace, "missing-server")
	prov.mu.Unlock()
	if err := mgr.ClearInterpreterOverride(workspace); err != nil {
		t.Fatalf("ClearInterpreterOverride: %v", err)
	}

	// The user closes and reopens a.py, then the frontend handles the
	// reconnect; every start fails.
	ctx := context.Background()
	if err := mgr.DidClose(ctx, open[a]); err != nil {
		t.Fatalf("DidClose: %v", err)
	}
	if err := mgr.DidOpen(ctx, open[a], "python", 3, "x = 1"); err != nil {
		t.Errorf("reopen DidOpen = %v, want nil with the file queued", err)
	}
	if err := mgr.DidOpen(ctx, open[a], "python", 4, "x = 1"); err != nil {
		t.Errorf("replay DidOpen = %v, want nil with the file queued", err)
	}

	before := len(collector.eventsByName("lsp:reconnect"))
	prov.mu.Lock()
	prov.installRes = mockServerResolution()
	prov.mu.Unlock()
	if err := mgr.RetryProvision("python", workspace); err != nil {
		t.Fatalf("RetryProvision: %v", err)
	}
	waitFor(t, 5*time.Second, "Retry to replay a.py", func() bool {
		return len(reconnectDocsSince(collector, workspace, before)) > 0
	})
	answerReconnects(t, mgr, collector, workspace, before, open)
	if got := docRefCount(mgr, key, a); got != 1 {
		t.Errorf("a.py refCount on the restarted server = %d, want 1", got)
	}
}

// A server removed while replays it asked for are in flight must leave them
// owed: the next start asks for them again, since nothing tells the backend
// whether the first replays will arrive, and answering both requests registers
// each file once.
func TestServerRemovedWhileReplayInFlight_nextStartAsksAgain(t *testing.T) {
	if os.Getenv("FIRN_MOCK_LSP") == "1" {
		t.Skip("running as mock server")
	}
	t.Setenv("FIRN_MOCK_LSP", "1")

	mgr, collector, workspace, key := newRunningPythonManager(t)
	interp := writeInterpreter(t, workspace)
	open := map[string]string{}
	a := openPy(t, mgr, workspace, "a.py", open)
	b := openPy(t, mgr, workspace, "b.py", open)

	if err := mgr.SetInterpreterOverride(workspace, interp); err != nil {
		t.Fatalf("SetInterpreterOverride: %v", err)
	}
	// Another file opened on the same replacement registers there without
	// asking again for the files that server already asked for.
	asked := len(collector.eventsByName("lsp:reconnect"))
	c := openPy(t, mgr, workspace, "c.py", open)
	if docs := reconnectDocsSince(collector, workspace, asked); len(docs) != 0 {
		t.Fatalf("an open on the same server asked again for %v", docs)
	}
	first := len(collector.eventsByName("lsp:reconnect"))
	// A second restart removes the first replacement, with c.py open on it,
	// before either replay arrives.
	if err := mgr.ClearInterpreterOverride(workspace); err != nil {
		t.Fatalf("ClearInterpreterOverride: %v", err)
	}
	docs := reconnectDocsSince(collector, workspace, first)
	got := map[string]bool{}
	for _, d := range docs {
		got[d] = true
	}
	if len(docs) != 3 || !got[a] || !got[b] || !got[c] {
		t.Fatalf("second restart's reconnect documents = %v, want {%q, %q, %q}", docs, a, b, c)
	}

	// The frontend answers both reconnects.
	answerReconnects(t, mgr, collector, workspace, 0, open)
	for name, uri := range map[string]string{"a.py": a, "b.py": b, "c.py": c} {
		if got := docRefCount(mgr, key, uri); got != 1 {
			t.Errorf("%s refCount on the second replacement = %d, want 1", name, got)
		}
	}
}

// A file closed and reopened before the frontend handles a reconnect that
// names it is registered by the reopen. The late replay must add no reference,
// and must bring the server its content, which carries any edit made since the
// reopen: the frontend drops its pending change when it replays.
func TestCloseAndReopenBeforeReplay_countsOnceAndSendsContent(t *testing.T) {
	if os.Getenv("FIRN_MOCK_LSP") == "1" {
		t.Skip("running as mock server")
	}
	t.Setenv("FIRN_MOCK_LSP", "1")

	mgr, collector, workspace, key := newRunningPythonManager(t)
	interp := writeInterpreter(t, workspace)
	open := map[string]string{}
	a := openPy(t, mgr, workspace, "a.py", open)
	if err := mgr.SetInterpreterOverride(workspace, interp); err != nil {
		t.Fatalf("SetInterpreterOverride: %v", err)
	}
	if docs := reconnectDocsSince(collector, workspace, 0); len(docs) != 1 || docs[0] != a {
		t.Fatalf("restart's reconnect documents = %v, want [%q]", docs, a)
	}

	ctx := context.Background()
	if err := mgr.DidClose(ctx, open[a]); err != nil {
		t.Fatalf("DidClose: %v", err)
	}
	if err := mgr.DidOpen(ctx, open[a], "python", 3, "x = 1"); err != nil {
		t.Fatalf("reopen DidOpen: %v", err)
	}
	// The frontend handles the reconnect now, with an edit the reopen did not
	// carry.
	if err := mgr.DidOpen(ctx, open[a], "python", 4, "x = 2"); err != nil {
		t.Fatalf("replay DidOpen: %v", err)
	}

	if got := docRefCount(mgr, key, a); got != 1 {
		t.Errorf("a.py refCount = %d, want 1", got)
	}
	waitFor(t, 2*time.Second, "the server to receive the replay's content", func() bool {
		return serverSawText(collector, a, "x = 2")
	})
}

// The queue counts references. A document opened twice and closed once while
// it is queued stays queued with the reference its caller still holds, and a
// replay restores every reference the caller holds.
func TestQueuedDocument_keepsReferenceCounts(t *testing.T) {
	if os.Getenv("FIRN_MOCK_LSP") == "1" {
		t.Skip("running as mock server")
	}
	t.Setenv("FIRN_MOCK_LSP", "1")

	prov := &scriptedProv{family: "python", installRes: mockServerResolution(), installed: true}
	mgr, collector, workspace := newProvisionManager(t, prov)
	key := serverKey{family: "python", workspace: workspace}
	interp := writeInterpreter(t, workspace)
	ctx := context.Background()
	open := map[string]string{}
	uris := map[string]string{}
	for _, name := range []string{"a.py", "b.py"} {
		path := filepath.Join(workspace, name)
		uri, err := FileToURI(path)
		if err != nil {
			t.Fatalf("FileToURI: %v", err)
		}
		open[uri] = path
		uris[name] = uri
		for i := 0; i < 2; i++ {
			if err := mgr.DidOpen(ctx, path, "python", 1, "x = 1"); err != nil {
				t.Fatalf("DidOpen %s: %v", name, err)
			}
		}
	}

	// A restart whose replacement fails to start queues both documents, as a
	// crash queues them for its backoff.
	prov.mu.Lock()
	prov.installRes.Path = filepath.Join(workspace, "missing-server")
	prov.mu.Unlock()
	if err := mgr.SetInterpreterOverride(workspace, interp); err != nil {
		t.Fatalf("SetInterpreterOverride: %v", err)
	}
	if mgr.serverRunning(key) {
		t.Fatal("the restart should have failed to start a server")
	}
	if err := mgr.DidClose(ctx, open[uris["a.py"]]); err != nil {
		t.Fatalf("DidClose a.py: %v", err)
	}

	before := len(collector.eventsByName("lsp:reconnect"))
	prov.mu.Lock()
	prov.installRes = mockServerResolution()
	prov.mu.Unlock()
	if err := mgr.RetryProvision("python", workspace); err != nil {
		t.Fatalf("RetryProvision: %v", err)
	}
	waitFor(t, 5*time.Second, "Retry to replay", func() bool {
		return len(reconnectDocsSince(collector, workspace, before)) > 0
	})
	answerReconnects(t, mgr, collector, workspace, before, open)

	for name, want := range map[string]int{"a.py": 1, "b.py": 2} {
		if got := docRefCount(mgr, key, uris[name]); got != want {
			t.Errorf("%s refCount after the replay = %d, want %d", name, got, want)
		}
	}
}

func TestDoctor_reportsOverrideAndCandidates(t *testing.T) {
	m := NewManager(nil)
	root := t.TempDir()
	interp := filepath.Join(root, "python")
	if err := os.WriteFile(interp, []byte("#!py"), 0o755); err != nil {
		t.Fatal(err)
	}
	_ = m.SetInterpreterOverride(root, interp)
	rep := m.Doctor(root)
	if rep.Family != "python" || rep.Override != interp {
		t.Fatalf("report = %+v", rep)
	}
	found := false
	for _, c := range rep.Candidates {
		if c == interp {
			found = true
		}
	}
	if !found {
		t.Errorf("candidates %v missing override %q", rep.Candidates, interp)
	}
}

// Set refuses a relative interpreter, so the setup card must not offer one,
// even when a saved override holds it.
func TestDoctor_offersOnlyAbsoluteCandidates(t *testing.T) {
	m := NewManager(nil)
	root := t.TempDir()
	m.replaceInterpreterOverrides(map[string]string{root: filepath.Join("venv", "bin", "python")})
	for _, c := range m.Doctor(root).Candidates {
		if !filepath.IsAbs(c) {
			t.Errorf("candidate %q is relative; Set refuses it", c)
		}
	}
}

func writeInterpFile(t *testing.T, dir, name string) string {
	t.Helper()
	p := filepath.Join(dir, name)
	if err := os.WriteFile(p, []byte("#!py"), 0o755); err != nil {
		t.Fatal(err)
	}
	return p
}

func TestActivateWorkspaceReplacesWholeMap(t *testing.T) {
	m := NewManager(nil)
	rootA, rootB := t.TempDir(), t.TempDir()
	pyA, pyB := writeInterpFile(t, rootA, "py"), writeInterpFile(t, rootB, "py")
	m.ActivateWorkspace(rootA, map[string]string{".": pyA})
	m.ActivateWorkspace(rootB, map[string]string{".": pyB})
	if got := m.overrideForRoot(rootA); got != "" {
		t.Errorf("rootA override = %q, want empty", got)
	}
	if got := m.overrideForRoot(rootB); got != pyB {
		t.Errorf("rootB override = %q, want %q", got, pyB)
	}
	m.ActivateWorkspace(rootB, nil)
	if got := m.overrideForRoot(rootB); got != "" {
		t.Errorf("override after nil = %q, want empty", got)
	}
}

func TestActivateWorkspaceDropsInvalidInterpreters(t *testing.T) {
	m := NewManager(nil)
	root := t.TempDir()
	dir := filepath.Join(root, "adir")
	if err := os.Mkdir(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	pyC := writeInterpFile(t, root, "pyc")
	t.Chdir(root) // "pyc" names a real file from here, and is still relative
	m.ActivateWorkspace(root, map[string]string{"a": filepath.Join(root, "missing"), "b": dir, "c": pyC, "d": "pyc"})
	m.overrideMu.RLock()
	defer m.overrideMu.RUnlock()
	want := map[string]string{filepath.Join(root, "c"): pyC}
	if len(m.interpreterOverrides) != 1 || m.interpreterOverrides[filepath.Join(root, "c")] != pyC {
		t.Errorf("overrides = %v, want %v", m.interpreterOverrides, want)
	}
}

func TestActivateWorkspaceKeysUseTheManagersRoot(t *testing.T) {
	m := NewManager(nil)
	root := t.TempDir()
	py := writeInterpFile(t, root, "py")
	m.ActivateWorkspace(root+string(filepath.Separator), map[string]string{".": py})
	if got := m.overrideForRoot(m.WorkspaceRoot()); got != py {
		t.Errorf("override = %q, want %q", got, py)
	}
}

func TestActivateWorkspaceEmptyRootClearsEverything(t *testing.T) {
	m := NewManager(nil)
	root := t.TempDir()
	py := writeInterpFile(t, root, "py")
	m.ActivateWorkspace(root, map[string]string{".": py})
	m.ActivateWorkspace("", map[string]string{".": py, "a": py})
	m.overrideMu.RLock()
	n := len(m.interpreterOverrides)
	m.overrideMu.RUnlock()
	if n != 0 || m.WorkspaceRoot() != "" {
		t.Errorf("overrides = %d, root = %q; want none and empty", n, m.WorkspaceRoot())
	}
}

func TestActivateWorkspacePublishesRootAfterOverrides(t *testing.T) {
	m := NewManager(nil)
	old, newRoot := t.TempDir(), t.TempDir()
	py := writeInterpFile(t, newRoot, "py")
	m.SetWorkspaceRoot(old)
	m.overrideMu.Lock()
	done := make(chan struct{})
	go func() {
		defer close(done)
		m.ActivateWorkspace(newRoot, map[string]string{".": py})
	}()
	time.Sleep(200 * time.Millisecond)
	if got := m.WorkspaceRoot(); got != old {
		m.overrideMu.Unlock()
		<-done
		t.Fatalf("root = %q before overrides were written, want %q", got, old)
	}
	m.overrideMu.Unlock()
	<-done
	if got := m.WorkspaceRoot(); got != newRoot {
		t.Errorf("root = %q, want %q", got, newRoot)
	}
	if got := m.overrideForRoot(newRoot); got != py {
		t.Errorf("override = %q, want %q", got, py)
	}
}

func TestPublishInterpreterOverrideSkipsValidation(t *testing.T) {
	m := NewManager(nil)
	root := t.TempDir()
	missing := filepath.Join(root, "nope")
	m.PublishInterpreterOverride(root, missing)
	if got := m.overrideForRoot(root); got != missing {
		t.Errorf("override = %q, want %q", got, missing)
	}
}

func TestCheckInterpreterPath(t *testing.T) {
	dir := t.TempDir()
	py := writeInterpFile(t, dir, "py")
	for _, p := range []string{"", filepath.Join(dir, "missing"), dir} {
		err := CheckInterpreterPath(p)
		if err == nil || err.Error() != fmt.Sprintf("interpreter not found: %q", p) {
			t.Errorf("CheckInterpreterPath(%q) = %v", p, err)
		}
	}
	if err := CheckInterpreterPath(py); err != nil {
		t.Errorf("executable: %v", err)
	}
	// Names a real file from this working directory, and is still refused: a
	// launch from another directory would resolve it to something else.
	t.Chdir(dir)
	if err := CheckInterpreterPath("py"); err == nil || err.Error() != `interpreter path must be absolute: "py"` {
		t.Errorf(`CheckInterpreterPath("py") = %v, want the absolute-path refusal`, err)
	}
}

// A replay that registers its document on a server a restart removes before
// the replay's didOpen is written must still return nil. The write to the
// removed server fails, but the restart queued the document with the
// reference the replay restored: an error would make the frontend stop
// tracking the file, so its later edits would never arrive.
func TestReplayWriteToRemovedServer_keepsTheReference(t *testing.T) {
	if os.Getenv("FIRN_MOCK_LSP") == "1" {
		t.Skip("running as mock server")
	}
	t.Setenv("FIRN_MOCK_LSP", "1")

	prov := &scriptedProv{family: "python", installRes: mockServerResolution(), installed: true}
	mgr, collector, workspace := newProvisionManager(t, prov)
	key := serverKey{family: "python", workspace: workspace}
	interp := writeInterpreter(t, workspace)
	open := map[string]string{}
	a := openPy(t, mgr, workspace, "a.py", open)
	openPy(t, mgr, workspace, "b.py", open)

	// A restart asks for both files; a second restart removes the replacement
	// before they are answered and fails to start another.
	if err := mgr.SetInterpreterOverride(workspace, interp); err != nil {
		t.Fatalf("SetInterpreterOverride: %v", err)
	}
	prov.mu.Lock()
	prov.installRes.Path = filepath.Join(workspace, "missing-server")
	prov.mu.Unlock()
	if err := mgr.ClearInterpreterOverride(workspace); err != nil {
		t.Fatalf("ClearInterpreterOverride: %v", err)
	}
	if mgr.serverRunning(key) {
		t.Fatal("the second restart should have failed to start a server")
	}
	prov.mu.Lock()
	prov.installRes = mockServerResolution()
	prov.mu.Unlock()

	// a.py's replay starts a server and registers on it, and asks for b.py.
	// That reconnect goes out between the registration and a.py's didOpen;
	// a restart there removes the server the didOpen is about to be written
	// to.
	var restarted atomic.Bool
	collector.setAfter(func(event string) {
		if event == "lsp:reconnect" && restarted.CompareAndSwap(false, true) {
			mgr.restartRunningFamily("python", workspace)
		}
	})
	openErr := mgr.DidOpen(context.Background(), open[a], "python", 2, "x = 1")
	if openErr != nil {
		t.Errorf("replay DidOpen = %v, want nil: the frontend stops tracking a.py and sends no more edits", openErr)
	}
	if !restarted.Load() {
		t.Fatal("the replay's reconnect for b.py should have triggered the restart")
	}

	// The frontend closes a.py; the reference the restart queued goes back.
	if err := mgr.DidClose(context.Background(), open[a]); err != nil {
		t.Fatalf("DidClose a.py: %v", err)
	}
	if got := queuedRefs(mgr, key, a); got != 0 {
		t.Errorf("a.py queued references after its close = %d, want 0", got)
	}
	if got := docRefCount(mgr, key, a); got != 0 {
		t.Errorf("a.py refCount on the current server after its close = %d, want 0", got)
	}
}

// A manager with no event emitter cannot deliver lsp:reconnect, so draining
// the queue must not record phantom pending replays or mark documents as asked.
func TestDrainCurrentLocked_nilEmitterDoesNotMarkPendingReplays(t *testing.T) {
	mgr := NewManager(nil)
	key := serverKey{family: "python", workspace: t.TempDir()}
	entry := &serverEntry{openDocs: map[string]*docState{}}
	uri := "file:///tmp/a.py"

	mgr.mu.Lock()
	mgr.servers[key] = entry
	mgr.queueDocLocked(key, uri, 1)
	docs := mgr.drainCurrentLocked(key, entry)
	q := mgr.queuedDocs[uri]
	mgr.mu.Unlock()

	if len(docs) != 0 {
		t.Errorf("drainCurrentLocked with nil emitter = %v, want nil/empty", docs)
	}
	if q == nil {
		t.Fatal("queued entry was unexpectedly dropped")
	}
	if q.replays != 0 {
		t.Errorf("queued replays = %d, want 0", q.replays)
	}
	if q.askedOf != nil {
		t.Errorf("queued askedOf = %v, want nil", q.askedOf)
	}
}

// A replay whose caller context is already canceled must still leave its
// references queued, count off the pending replay, and return nil so the
// frontend does not untrack the file.
func TestReplayWithCanceledContext_staysQueuedAndReturnsNil(t *testing.T) {
	if os.Getenv("FIRN_MOCK_LSP") == "1" {
		t.Skip("running as mock server")
	}
	t.Setenv("FIRN_MOCK_LSP", "1")

	prov := &scriptedProv{family: "python", installRes: mockServerResolution(), installed: true}
	mgr, collector, workspace := newProvisionManager(t, prov)
	key := serverKey{family: "python", workspace: workspace}
	interp := writeInterpreter(t, workspace)
	open := map[string]string{}
	a := openPy(t, mgr, workspace, "a.py", open)

	// A restart asks for a.py; a second restart removes the replacement and
	// fails to start another, leaving a.py queued with a pending replay.
	if err := mgr.SetInterpreterOverride(workspace, interp); err != nil {
		t.Fatalf("SetInterpreterOverride: %v", err)
	}
	prov.mu.Lock()
	prov.installRes.Path = filepath.Join(workspace, "missing-server")
	prov.mu.Unlock()
	if err := mgr.ClearInterpreterOverride(workspace); err != nil {
		t.Fatalf("ClearInterpreterOverride: %v", err)
	}
	if mgr.serverRunning(key) {
		t.Fatal("the second restart should have failed to start a server")
	}

	canceledCtx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := mgr.DidOpen(canceledCtx, open[a], "python", 2, "x = 1"); err != nil {
		t.Fatalf("replay DidOpen with canceled ctx = %v, want nil", err)
	}

	mgr.mu.Lock()
	q := mgr.queuedDocs[a]
	var refs, replays int
	if q != nil {
		refs, replays = q.refs, q.replays
	}
	mgr.mu.Unlock()
	if refs != 1 {
		t.Errorf("a.py queued refs = %d, want 1", refs)
	}
	if replays != 0 {
		t.Errorf("a.py pending replays = %d, want 0", replays)
	}

	// The next start asks for a.py again and registers it once.
	before := len(collector.eventsByName("lsp:reconnect"))
	prov.mu.Lock()
	prov.installRes = mockServerResolution()
	prov.mu.Unlock()
	if err := mgr.RetryProvision("python", workspace); err != nil {
		t.Fatalf("RetryProvision: %v", err)
	}
	waitFor(t, 5*time.Second, "Retry to replay a.py", func() bool {
		return len(reconnectDocsSince(collector, workspace, before)) > 0
	})
	answerReconnects(t, mgr, collector, workspace, before, open)
	if got := docRefCount(mgr, key, a); got != 1 {
		t.Errorf("a.py refCount after retry replay = %d, want 1", got)
	}
}

// startsOf counts the server starts the python status events report.
func startsOf(ec *eventCollector) int {
	starts := 0
	for _, e := range ec.eventsByName("lsp:status") {
		if len(e.data) == 0 {
			continue
		}
		if s, ok := e.data[0].(ServerStatus); ok && s.State == "starting" {
			starts++
		}
	}
	return starts
}

// Tabs restored with a folder open together. One start serves them all: with a
// start each, all but one server are stopped again, and in a large project
// every tab waits for the server it started itself.
func TestFilesOpenedTogether_startOneServer(t *testing.T) {
	if os.Getenv("FIRN_MOCK_LSP") == "1" {
		t.Skip("running as mock server")
	}
	t.Setenv("FIRN_MOCK_LSP", "1")
	t.Setenv("FIRN_MOCK_LSP_INITIALIZE_DELAY_MS", "150")

	prov := &scriptedProv{family: "python", installRes: mockServerResolution(), installed: true}
	mgr, collector, workspace := newProvisionManager(t, prov)
	const files = 4
	var wg sync.WaitGroup
	for i := range files {
		wg.Go(func() {
			path := filepath.Join(workspace, fmt.Sprintf("f%d.py", i))
			if err := mgr.DidOpen(context.Background(), path, "python", 1, "x = 1"); err != nil {
				t.Errorf("DidOpen: %v", err)
			}
		})
	}
	wg.Wait()

	if got := startsOf(collector); got != 1 {
		t.Errorf("%d server starts for %d files opened together, want 1", got, files)
	}
	mgr.mu.Lock()
	defer mgr.mu.Unlock()
	entry := mgr.servers[serverKey{family: "python", workspace: workspace}]
	if entry == nil || len(entry.openDocs) != files {
		t.Fatalf("server entry = %+v, want one with %d files", entry, files)
	}
}

// The editor closes a file whose open failed. A server kept up for that file
// alone, after a Retry, has nothing left to serve.
func TestCloseAfterFailedOpen_stopsTheServerKeptForIt(t *testing.T) {
	if os.Getenv("FIRN_MOCK_LSP") == "1" {
		t.Skip("running as mock server")
	}
	t.Setenv("FIRN_MOCK_LSP", "1")

	broken := mockServerResolution()
	broken.Path = filepath.Join(t.TempDir(), "missing-server")
	prov := &scriptedProv{family: "python", installRes: broken, installed: true}
	mgr, collector, workspace := newProvisionManager(t, prov)
	path := filepath.Join(workspace, "a.py")
	if err := mgr.DidOpen(context.Background(), path, "python", 1, "x = 1"); err == nil {
		t.Fatal("expected DidOpen to fail while the server binary is missing")
	}
	prov.mu.Lock()
	prov.installRes = mockServerResolution()
	prov.mu.Unlock()
	if err := mgr.RetryProvision("python", workspace); err != nil {
		t.Fatalf("RetryProvision: %v", err)
	}
	waitFor(t, 5*time.Second, "python server ready", func() bool {
		s, ok := latestPythonStatus(collector)
		return ok && s.State == "ready"
	})

	if err := mgr.DidClose(context.Background(), path); err != nil {
		t.Fatalf("DidClose: %v", err)
	}
	if mgr.serverRunning(serverKey{family: "python", workspace: workspace}) {
		t.Error("the server still runs after its last file was closed")
	}
}

// heldStart puts a start of the python server of workspace in flight that ends
// only when the test ends it.
func heldStart(t *testing.T, mgr *Manager, workspace string) (serverKey, *serverStart) {
	t.Helper()
	config, err := mgr.registry.ServerConfigFor("python", workspace)
	if err != nil {
		t.Fatalf("ServerConfigFor: %v", err)
	}
	key := serverKey{family: "python", workspace: workspace}
	mgr.mu.Lock()
	defer mgr.mu.Unlock()
	start := &serverStart{config: config, lifetime: mgr.workspaceContextLocked(), gen: mgr.nextStatusGenLocked(key), done: make(chan struct{})}
	mgr.starting = map[serverKey]*serverStart{key: start}
	return key, start
}

// waitForJoin waits until something that reported itself after start did waits
// for start: start then takes the newer status generation.
func waitForJoin(t *testing.T, mgr *Manager, start *serverStart, gen uint64) {
	t.Helper()
	waitFor(t, 5*time.Second, "a start to wait for the one in flight", func() bool {
		mgr.mu.Lock()
		defer mgr.mu.Unlock()
		return start.gen > gen
	})
}

// A Retry pressed while a start is under way reports itself, then waits for
// that start and fails with it. The failure must replace the Retry's status, or
// the card says "starting" for good and never offers Retry again.
func TestRetryDuringFailingStart_reportsTheFailure(t *testing.T) {
	if os.Getenv("FIRN_MOCK_LSP") == "1" {
		t.Skip("running as mock server")
	}
	prov := &scriptedProv{family: "python", installRes: mockServerResolution(), installed: true}
	mgr, collector, workspace := newProvisionManager(t, prov)
	key, start := heldStart(t, mgr, workspace)
	gen := start.gen
	if err := mgr.RetryProvision("python", workspace); err != nil {
		t.Fatalf("RetryProvision: %v", err)
	}
	waitForJoin(t, mgr, start, gen)

	mgr.failStart(key, start, errors.New("no answer"), "no answer")
	if s, _ := latestPythonStatus(collector); s.State != "error" {
		t.Errorf("latest python status = %q, want error", s.State)
	}
}

// An install that fails while an earlier start is still under way has the
// newer status, which offers Retry. That start failing later must not hide it.
func TestStartFailingAfterNewerStatus_keepsTheNewer(t *testing.T) {
	if os.Getenv("FIRN_MOCK_LSP") == "1" {
		t.Skip("running as mock server")
	}
	prov := &scriptedProv{family: "python", installRes: mockServerResolution(), installed: true}
	mgr, collector, workspace := newProvisionManager(t, prov)
	key, start := heldStart(t, mgr, workspace)
	prov.mu.Lock()
	prov.installed, prov.installRes = false, provision.Resolution{State: provision.StateOffline}
	prov.mu.Unlock()
	if err := mgr.RetryProvision("python", workspace); err != nil {
		t.Fatalf("RetryProvision: %v", err)
	}
	offersRetry := func() bool {
		s, ok := latestPythonStatus(collector)
		return ok && s.SetupState == "offline" && s.Action == "retry"
	}
	waitFor(t, 5*time.Second, "the failed install's status", offersRetry)

	mgr.failStart(key, start, errors.New("no answer"), "no answer")
	if !offersRetry() {
		s, _ := latestPythonStatus(collector)
		t.Errorf("latest python status = %+v, want the failed install's", s)
	}
}

// Whether a start that waited for another one takes over its failure.
func TestStartAfterAnotherFailed(t *testing.T) {
	if os.Getenv("FIRN_MOCK_LSP") == "1" {
		t.Skip("running as mock server")
	}
	t.Setenv("FIRN_MOCK_LSP", "1")

	failure := errors.New("no answer")

	tests := []struct {
		name    string
		change  func(start *serverStart)
		wantErr error
	}{
		{"same server", func(*serverStart) {}, failure},
		{"another interpreter chosen since", func(start *serverStart) {
			config := *start.config
			config.InitOptions = map[string]any{"pythonPath": "/other/python"}
			start.config = &config
		}, nil},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			prov := &scriptedProv{family: "python", installRes: mockServerResolution(), installed: true}
			mgr, collector, workspace := newProvisionManager(t, prov)
			key, start := heldStart(t, mgr, workspace)
			config := start.config
			tt.change(start)
			mgr.mu.Lock()
			gen := start.gen
			mgr.nextStatusGenLocked(key) // so that joining start shows
			mgr.mu.Unlock()

			result := make(chan error, 1)
			go func() {
				_, err := mgr.startServer(context.Background(), mgr.workspaceContext(), key, config)
				result <- err
			}()
			waitForJoin(t, mgr, start, gen)
			mgr.failStart(key, start, failure, failure.Error())
			select {
			case err := <-result:
				if !errors.Is(err, tt.wantErr) {
					t.Fatalf("startServer error = %v, want %v", err, tt.wantErr)
				}
			case <-time.After(5 * time.Second):
				t.Fatal("startServer still waits after the other start ended")
			}
			wantStarts := 0
			if tt.wantErr == nil {
				wantStarts = 1
			}
			if got := startsOf(collector); got != wantStarts {
				t.Errorf("%d more server starts, want %d", got, wantStarts)
			}
		})
	}
}

// A start belongs to the folder it was made for. Switching to a folder inside
// that one can ask for the same server again; it must not wait for, or fail
// with, one the previous folder was still starting.
func TestFolderSwitch_endsStartsInFlight(t *testing.T) {
	if os.Getenv("FIRN_MOCK_LSP") == "1" {
		t.Skip("running as mock server")
	}
	t.Setenv("FIRN_MOCK_LSP", "1")
	t.Setenv("FIRN_MOCK_LSP_INITIALIZE_DELAY_MS", "30000")
	prov := &scriptedProv{family: "python", installRes: mockServerResolution(), installed: true}
	mgr, collector, workspace := newProvisionManager(t, prov)
	pkg := filepath.Join(workspace, "pkg")
	if err := os.MkdirAll(pkg, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(pkg, "pyproject.toml"), nil, 0o644); err != nil {
		t.Fatal(err)
	}

	var wg sync.WaitGroup
	for _, name := range []string{"a.py", "b.py"} {
		wg.Go(func() {
			if err := mgr.DidOpen(context.Background(), filepath.Join(pkg, name), "python", 1, "x = 1"); err != nil {
				t.Errorf("DidOpen %s: %v", name, err)
			}
		})
	}
	waitFor(t, 5*time.Second, "both files to look for their server", func() bool {
		mgr.mu.Lock()
		defer mgr.mu.Unlock()
		return mgr.resolving[serverKey{family: "python", workspace: pkg}] == 2
	})
	waitFor(t, 5*time.Second, "the first folder's start", func() bool { return startsOf(collector) == 1 })
	time.Sleep(200 * time.Millisecond) // for the server process to begin its slow answer
	t.Setenv("FIRN_MOCK_LSP_INITIALIZE_DELAY_MS", "0")
	mgr.ShutdownAll(5 * time.Second)
	mgr.ActivateWorkspace(pkg, nil)

	switched := time.Now()
	openPy(t, mgr, pkg, "c.py", map[string]string{})
	if took := time.Since(switched); took > 3*time.Second {
		t.Errorf("the new folder's file took %v to open; it waited for the old start", took)
	}
	// The old opens end too, once the old process is closed and not after the
	// request timeout: the same file opened in the new folder waits for them.
	wg.Wait()
	if took := time.Since(switched); took > processExitTimeout+4*time.Second {
		t.Errorf("the old folder's opens took %v to end; the switch did not cancel them", took)
	}
	if got := startsOf(collector); got != 2 {
		t.Errorf("%d server starts, want one for each folder", got)
	}
	mgr.mu.Lock()
	defer mgr.mu.Unlock()
	entry := mgr.servers[serverKey{family: "python", workspace: pkg}]
	if entry == nil || len(entry.openDocs) != 1 {
		t.Errorf("server entry = %+v, want one with c.py alone", entry)
	}
}

// The folder can change just before a start begins, or just after its server
// has answered. Neither may leave the next folder a server.
func TestStartForPreviousFolder_neverRegisters(t *testing.T) {
	if os.Getenv("FIRN_MOCK_LSP") == "1" {
		t.Skip("running as mock server")
	}
	t.Setenv("FIRN_MOCK_LSP", "1")
	prov := &scriptedProv{family: "python", installRes: mockServerResolution(), installed: true}
	mgr, collector, workspace := newProvisionManager(t, prov)
	key, start := heldStart(t, mgr, workspace)
	previousFolder, leave := context.WithCancel(context.Background())
	leave()

	start.lifetime = previousFolder
	if _, err := mgr.launchServer(context.Background(), key, start); err == nil {
		t.Error("a server that answered after the switch was kept")
	}
	if _, err := mgr.startServer(context.Background(), previousFolder, key, start.config); !errors.Is(err, context.Canceled) {
		t.Errorf("startServer after the switch = %v, want %v", err, context.Canceled)
	}
	if got := startsOf(collector); got != 0 {
		t.Errorf("%d server starts after the switch, want none", got)
	}
	if mgr.serverRunning(key) {
		t.Error("the next folder has a server it did not start")
	}

	// Nor may it hold up the next folder's own start.
	_, start = heldStart(t, mgr, workspace)
	start.lifetime = previousFolder
	started := make(chan error, 1)
	go func() {
		_, err := mgr.startServer(context.Background(), mgr.workspaceContext(), key, start.config)
		started <- err
	}()
	select {
	case err := <-started:
		if err != nil {
			t.Errorf("startServer in the next folder: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("startServer waits for a start of the previous folder")
	}
	mgr.failStart(key, start, context.Canceled, "")
	if s, _ := latestPythonStatus(collector); s.State != "ready" {
		t.Errorf("latest python status = %q after the old start ended, want ready", s.State)
	}

	// An old start that ends leaves one of the next folder in flight.
	_, old := heldStart(t, mgr, workspace)
	old.lifetime = previousFolder
	_, current := heldStart(t, mgr, workspace)
	mgr.failStart(key, old, context.Canceled, "")
	mgr.mu.Lock()
	inFlight := mgr.starting[key]
	mgr.mu.Unlock()
	if inFlight != current {
		t.Error("the old start took the next folder's start out of flight")
	}
}

// A file waiting for a start stops waiting when its folder is left, even if
// the start itself takes longer to end.
func TestFolderSwitch_releasesWaitingFiles(t *testing.T) {
	if os.Getenv("FIRN_MOCK_LSP") == "1" {
		t.Skip("running as mock server")
	}
	prov := &scriptedProv{family: "python", installRes: mockServerResolution(), installed: true}
	mgr, _, workspace := newProvisionManager(t, prov)
	key, start := heldStart(t, mgr, workspace)
	mgr.mu.Lock()
	gen := start.gen
	mgr.nextStatusGenLocked(key) // so that joining start shows
	mgr.mu.Unlock()
	opened := make(chan error, 1)
	go func() {
		opened <- mgr.DidOpen(context.Background(), filepath.Join(workspace, "a.py"), "python", 1, "x = 1")
	}()
	waitForJoin(t, mgr, start, gen)

	mgr.ShutdownAll(time.Second)
	select {
	case err := <-opened:
		if err != nil {
			t.Errorf("DidOpen = %v, want nil: its folder is gone", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the open still waits for a start of the folder that was left")
	}
}

// Switching to a nested folder during a server's crash backoff must cancel the
// old session's restart even though the project root is still inside the new
// workspace: it must neither launch a server nor carry its crash count into a
// server the new folder starts.
func TestCrashRestart_abortsWhenWorkspaceSwitchesToNestedFolder(t *testing.T) {
	if os.Getenv("FIRN_MOCK_LSP") == "1" {
		t.Skip("running as mock server")
	}
	t.Setenv("FIRN_MOCK_LSP", "1")
	prov := &scriptedProv{family: "python", installRes: mockServerResolution(), installed: true}
	mgr, collector, root := newProvisionManager(t, prov)
	pkg := filepath.Join(root, "pkg")
	if err := os.MkdirAll(pkg, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(pkg, "pyproject.toml"), nil, 0o644); err != nil {
		t.Fatal(err)
	}
	key := serverKey{family: "python", workspace: pkg}

	openPy(t, mgr, pkg, "a.py", map[string]string{})
	mgr.mu.Lock()
	oldEntry := mgr.servers[key]
	mgr.mu.Unlock()
	if oldEntry == nil {
		t.Fatal("expected python server for nested pkg")
	}
	if err := oldEntry.client.transport.(*StdioTransport).cmd.Process.Kill(); err != nil {
		t.Fatalf("Kill: %v", err)
	}
	waitFor(t, 5*time.Second, "crash to remove old server", func() bool {
		return !mgr.serverRunning(key)
	})

	// Switch into pkg during the 1s crash backoff and start a fresh server there.
	mgr.ShutdownAll(5 * time.Second)
	mgr.ActivateWorkspace(pkg, nil)
	startsBeforeNewOpen := startsOf(collector)
	openPy(t, mgr, pkg, "b.py", map[string]string{})

	// Wait past the old session's 1s backoff to confirm monitorServer exited
	// rather than waking up and carrying its crashCount onto the new server.
	time.Sleep(1300 * time.Millisecond)

	mgr.mu.Lock()
	newEntry := mgr.servers[key]
	crashCount := -1
	if newEntry != nil {
		crashCount = newEntry.crashCount
	}
	mgr.mu.Unlock()
	if newEntry == nil {
		t.Fatal("expected fresh python server in nested folder")
	}
	if crashCount != 0 {
		t.Errorf("new server crashCount = %d, want 0 (old session monitorServer leaked into new workspace)", crashCount)
	}
	if got := startsOf(collector) - startsBeforeNewOpen; got != 1 {
		t.Errorf("starts after switch = %d, want 1", got)
	}
}
