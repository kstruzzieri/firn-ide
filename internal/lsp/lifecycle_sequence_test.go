package lsp

import (
	"context"
	"fmt"
	"math/rand"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"firn/internal/lsp/provision"
)

// These tests run sequences of user actions and failures against a real
// Manager and mock server processes, with editorSync standing in for the
// frontend. However the steps overlap, everything must settle on one state:
//
//   - each project folder with open files has one server, holding each of its
//     open files once, and its last status is ready;
//   - no other server runs, and no other folder is left starting or stopping.
//
// A file whose open failed is the exception: the frontend stops tracking it,
// so nothing is expected for it, and a server may stay up in its folder until
// it is closed.
//
// The frontend holds a folder's opens back until the backend has switched to
// it, so no step opens a file earlier than that. lspDocumentSync.test.ts checks
// that it does.
//
// Single-race tests live in manager_test.go. A change to when servers start or
// stop should pass a longer random run as well:
//
//	FIRN_LSP_SEQUENCES=1000 go test ./internal/lsp -run TestLifecycle_random

// lifecycleSettleLimit is how long a sequence may take to settle. Only a
// failing sequence uses it up, so it can be generous for a slow machine.
const lifecycleSettleLimit = 20 * time.Second

// lifecycleQuiet is how long the settled state must hold. It outlasts the
// one-second wait before a crash restart, which can still bring a server up.
const lifecycleQuiet = 1500 * time.Millisecond

// The files the sequences use: a.py and b.py in the opened folder, c.py in
// pkg, a project folder inside it.
var lifecycleFiles = map[string]string{"a": "a.py", "b": "b.py", "c": "pkg/c.py"}

// lifecycleStep is one action, written "action[:argument]/wait", with the wait
// after it in milliseconds.
type lifecycleStep struct {
	action, arg string
	wait        time.Duration
}

func parseLifecycle(t *testing.T, sequence string) []lifecycleStep {
	t.Helper()
	var steps []lifecycleStep
	for _, field := range strings.Fields(sequence) {
		what, wait, _ := strings.Cut(field, "/")
		ms, err := strconv.Atoi(wait)
		if err != nil {
			t.Fatalf("step %q: %v", field, err)
		}
		action, arg, _ := strings.Cut(what, ":")
		steps = append(steps, lifecycleStep{action, arg, time.Duration(ms) * time.Millisecond})
	}
	return steps
}

// Each of these left a server running with no files, or a file without a
// server, before every start was followed by the same check and an install's
// result went to every folder waiting for it. Servers take 300 ms to start
// here, so a step 100 ms after a start lands inside it. "ready" waits until
// everything has settled.
func TestLifecycle_knownSequences(t *testing.T) {
	if os.Getenv("FIRN_MOCK_LSP") == "1" {
		t.Skip("running as mock server")
	}
	setLifecycleEnv(t, 300, 10)

	tests := []struct {
		name      string
		installed bool
		sequence  string
	}{
		{"closed during the install", false, "open:a/100 close:a/50 install:ok/0"},
		{"closed during the installed server's start", false, "open:a/100 install:ok/100 close:a/0"},
		{"closed during the wait before a crash restart", true, "open:a/0 ready/0 crash/200 close:a/0"},
		{"closed during a crash restart", true, "open:a/0 ready/0 crash/1150 close:a/0"},
		{"closed during an interpreter restart", true, "open:a/0 ready/0 restart/100 close:a/0"},
		{"folder switched while its server starts", true, "open:c/100 switch/0"},
		{"second folder waits for the first one's install", false, "open:a/100 open:c/100 install:ok/0"},
		{"first folder's file closed, second folder's still open", false, "open:a/100 open:c/100 close:a/50 install:ok/0"},
		{"install fails while two folders wait", false, "open:c/100 open:a/100 close:c/50 install:fail/0"},
		{"closed after its open failed and a Retry", true, "break/0 open:a/100 repair/0 retry/600 close:a/0"},
		{"interpreter restart fails, then its files wait for Retry", true, "open:a/0 open:b/0 ready/0 break/0 restart/200 close:a/0 repair/0"},
	}
	var wg sync.WaitGroup
	base := t.TempDir()
	for i, tt := range tests {
		steps := parseLifecycle(t, tt.sequence)
		wg.Go(func() {
			if problems := runLifecycle(filepath.Join(base, strconv.Itoa(i)), tt.installed, steps); len(problems) > 0 {
				t.Errorf("%s: settled with %s\n  sequence: %s", tt.name, strings.Join(problems, "; "), tt.sequence)
			}
		})
	}
	wg.Wait()
}

// Random sequences, half of them in a folder whose server is already
// installed. The seeds are fixed, but the steps race real processes, so a
// failure may need its sequence repeated to show again.
func TestLifecycle_randomSequences(t *testing.T) {
	if os.Getenv("FIRN_MOCK_LSP") == "1" {
		t.Skip("running as mock server")
	}
	count := 64
	if v := os.Getenv("FIRN_LSP_SEQUENCES"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil {
			t.Fatalf("FIRN_LSP_SEQUENCES: %v", err)
		}
		count = n
	}
	setLifecycleEnv(t, 30, 10)

	base := t.TempDir()
	seeds := make(chan int)
	var wg sync.WaitGroup
	for range 16 {
		wg.Go(func() {
			for seed := range seeds {
				installed := seed%2 == 0
				sequence := randomLifecycle(rand.New(rand.NewSource(int64(seed))), installed)
				if problems := runLifecycle(filepath.Join(base, strconv.Itoa(seed)), installed, parseLifecycle(t, sequence)); len(problems) > 0 {
					t.Errorf("seed %d (installed: %v): settled with %s\n  sequence: %s", seed, installed, strings.Join(problems, "; "), sequence)
				}
			}
		})
	}
	for seed := range count {
		seeds <- seed
	}
	close(seeds)
	wg.Wait()
}

func randomLifecycle(r *rand.Rand, installed bool) string {
	actions := []string{"open:a", "open:b", "open:c", "close:a", "close:a", "close:b", "close:c", "crash", "restart", "switch", "break", "repair"}
	if installed {
		actions = append(actions, "crash", "restart")
	} else {
		actions = append(actions, "install:ok", "install:ok", "install:fail", "retry")
	}
	waits := []int{0, 0, 5, 15, 35, 250}
	step := func(action string) string { return fmt.Sprintf("%s/%d", action, waits[r.Intn(len(waits))]) }
	steps := []string{step([]string{"open:a", "open:b", "open:c"}[r.Intn(3)])}
	crashed := false
	for range 2 + r.Intn(6) {
		action := actions[r.Intn(len(actions))]
		if action == "crash" {
			if crashed {
				continue // each further crash doubles the wait before a restart
			}
			crashed = true
		}
		steps = append(steps, step(action))
	}
	return strings.Join(steps, " ")
}

// setLifecycleEnv hides any python server on this machine and makes the test
// binary act as the mock server, with the given delays.
func setLifecycleEnv(t *testing.T, startMS, stopMS int) {
	t.Helper()
	t.Setenv("PATH", "")
	t.Setenv("VIRTUAL_ENV", "")
	t.Setenv("FIRN_MOCK_LSP", "1")
	t.Setenv("FIRN_MOCK_LSP_INITIALIZE_DELAY_MS", strconv.Itoa(startMS))
	t.Setenv("FIRN_MOCK_LSP_SHUTDOWN_DELAY_MS", strconv.Itoa(stopMS))
}

// runLifecycle runs steps in a new folder at root and returns what is wrong
// with the state they settle on, or nil.
func runLifecycle(root string, installed bool, steps []lifecycleStep) []string {
	nested := filepath.Join(root, "pkg")
	interpreter := filepath.Join(root, "python")
	if err := os.MkdirAll(nested, 0o755); err != nil {
		return []string{err.Error()}
	}
	if err := os.WriteFile(filepath.Join(nested, "pyproject.toml"), nil, 0o644); err != nil {
		return []string{err.Error()}
	}
	if err := os.WriteFile(interpreter, []byte("#!py"), 0o755); err != nil {
		return []string{err.Error()}
	}
	path := func(file string) string { return filepath.Join(root, filepath.FromSlash(lifecycleFiles[file])) }

	editor := newEditorSync(root)
	defer close(editor.done)
	prov := &steppedProv{installed: installed, results: make(chan bool), rest: make(chan struct{})}
	mgr := NewManager(editor.emit)
	editor.mgr = mgr
	mgr.SetProvisioners(map[string]provision.Provisioner{"python": prov})
	mgr.SetWorkspaceRoot(root)
	defer mgr.ShutdownAll(5 * time.Second)

	folder, override := root, false
	var app sync.Mutex // App.lspMu: interpreter changes and folder switches take turns
	for _, step := range steps {
		switch step.action {
		case "open":
			if pathContains(folder, path(step.arg)) {
				editor.open(path(step.arg))
			}
		case "close":
			editor.close(path(step.arg))
		case "install":
			prov.finish(step.arg == "ok")
		case "retry":
			editor.pressRetry()
		case "ready":
			for deadline := time.Now().Add(lifecycleSettleLimit); len(editor.problems()) > 0; time.Sleep(10 * time.Millisecond) {
				if time.Now().After(deadline) {
					return append(editor.problems(), "never ready")
				}
			}
		case "break":
			prov.setBroken(true)
		case "repair":
			prov.setBroken(false)
		case "crash":
			killOneServer(mgr)
		case "restart":
			override = !override
			set, target := override, folder
			editor.run(func() {
				app.Lock()
				defer app.Unlock()
				if mgr.WorkspaceRoot() != target {
					return // App refuses a change for a folder no longer open
				}
				if set {
					_ = mgr.SetInterpreterOverride(target, interpreter)
				} else {
					_ = mgr.ClearInterpreterOverride(target)
				}
			})
		case "switch":
			if folder == root {
				folder = nested
			} else {
				folder = root
			}
			// The previous folder's closes go out while the backend switches.
			editor.switched(folder)
			app.Lock()
			mgr.ShutdownAll(5 * time.Second)
			mgr.ActivateWorkspace(folder, nil)
			app.Unlock()
		default:
			return []string{"unknown step " + step.action}
		}
		time.Sleep(step.wait)
	}

	// Installs still running, and later ones, succeed from here on, servers
	// start again, and the user presses Retry while something is wrong.
	prov.setBroken(false)
	prov.finishRest()
	deadline := time.Now().Add(lifecycleSettleLimit)
	var settled time.Time
	for {
		problems := editor.problems()
		now := time.Now()
		switch {
		case len(problems) > 0:
			settled = time.Time{}
			if now.After(deadline) {
				return problems
			}
			editor.pressRetry()
		case settled.IsZero():
			settled = now
		case now.Sub(settled) > lifecycleQuiet:
			return nil
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func killOneServer(mgr *Manager) {
	mgr.mu.Lock()
	defer mgr.mu.Unlock()
	for _, entry := range mgr.servers {
		if transport, ok := entry.client.transport.(*StdioTransport); ok {
			_ = transport.cmd.Process.Kill()
			return
		}
	}
}

// steppedProv is a Provisioner whose installs end when a step says so.
type steppedProv struct {
	results chan bool     // ends one install
	rest    chan struct{} // closed: every install succeeds from here on

	mu        sync.Mutex
	installed bool
	broken    bool // the installed server cannot start
	waiting   int
}

func (p *steppedProv) Family() string { return "python" }

func (p *steppedProv) Resolve() provision.Resolution {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.resolveLocked()
}

func (p *steppedProv) resolveLocked() provision.Resolution {
	if !p.installed {
		return provision.Resolution{State: provision.StateMissing}
	}
	server := mockServerResolution()
	if p.broken {
		server.Path = filepath.Join(filepath.Dir(server.Path), "missing-server")
	}
	return server
}

func (p *steppedProv) Install(ctx context.Context, _ func(provision.Progress)) provision.Resolution {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.installed {
		return p.resolveLocked()
	}
	p.waiting++
	p.mu.Unlock()
	var ok bool
	select {
	case ok = <-p.results:
	case <-p.rest:
		ok = true
	case <-ctx.Done():
	}
	p.mu.Lock()
	p.waiting--
	switch {
	case ctx.Err() != nil:
		return provision.Resolution{State: provision.StateMissing, Err: ctx.Err()}
	case !ok:
		return provision.Resolution{State: provision.StateOffline}
	}
	p.installed = true
	return p.resolveLocked()
}

func (p *steppedProv) setBroken(broken bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.broken = broken
}

// finish ends one install in progress, if there is one.
func (p *steppedProv) finish(ok bool) {
	p.mu.Lock()
	waiting := p.waiting
	p.mu.Unlock()
	if waiting == 0 {
		return
	}
	select {
	case p.results <- ok:
	case <-time.After(time.Second): // canceled by a folder switch meanwhile
	}
}

func (p *steppedProv) finishRest() { close(p.rest) }

// editorSync stands in for the frontend: frontend/src/utils/lspDocumentSync.ts
// and useLSPDocumentSync.ts. It sends one path's calls in order, waits for an
// open before it closes the same path, drops an open its file was closed
// before, stops tracking a file whose open failed but still sends its close,
// and answers lsp:reconnect for the files still on screen.
type editorSync struct {
	mgr     *Manager
	events  chan func()  // backend events, delivered in order
	pending atomic.Int64 // calls and events not yet handled
	done    chan struct{}

	mu       sync.Mutex
	folder   string                // the opened folder
	onScreen map[string]*editorDoc // by path
	version  map[string]int
	calls    map[string]chan func() // by path
	status   map[string]ServerStatus
}

// editorDoc is one tab's TrackedDocument, replaced when a replay reopens it.
type editorDoc struct {
	sent   bool // its open reached the backend
	failed bool
}

func newEditorSync(folder string) *editorSync {
	e := &editorSync{
		folder:   folder,
		events:   make(chan func(), 1024),
		done:     make(chan struct{}),
		onScreen: map[string]*editorDoc{},
		version:  map[string]int{},
		calls:    map[string]chan func(){},
		status:   map[string]ServerStatus{},
	}
	go e.handle(e.events, 2*time.Millisecond)
	return e
}

// handle runs queued work until the sequence ends, each after delay, the time
// an event takes to reach the webview.
func (e *editorSync) handle(work <-chan func(), delay time.Duration) {
	for {
		select {
		case fn := <-work:
			time.Sleep(delay)
			fn()
			e.pending.Add(-1)
		case <-e.done:
			return
		}
	}
}

// emit is the Manager's event emitter. Like the frontend, it ignores events
// for a folder outside the opened one, which can arrive late after a switch.
func (e *editorSync) emit(event string, data any) {
	switch event {
	case "lsp:status":
		status := data.(ServerStatus)
		e.mu.Lock()
		if pathContains(e.folder, status.Workspace) {
			e.status[status.Workspace] = status
		}
		e.mu.Unlock()
	case "lsp:reconnect":
		documents := data.(map[string]any)["documents"].([]string)
		e.pending.Add(1)
		e.events <- func() {
			e.mu.Lock()
			defer e.mu.Unlock()
			for path := range e.onScreen {
				if uri, err := FileToURI(path); err == nil && slices.Contains(documents, uri) {
					e.openLocked(path, true)
				}
			}
		}
	}
}

// run makes a call that is ordered with no other.
func (e *editorSync) run(fn func()) {
	e.pending.Add(1)
	go func() {
		fn()
		e.pending.Add(-1)
	}()
}

// callLocked makes a call after path's earlier ones. Callers hold e.mu.
func (e *editorSync) callLocked(path string, fn func()) {
	queue := e.calls[path]
	if queue == nil {
		queue = make(chan func(), 256)
		e.calls[path] = queue
		go e.handle(queue, 0)
	}
	e.pending.Add(1)
	queue <- fn
}

func (e *editorSync) open(path string) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.onScreen[path] == nil {
		e.openLocked(path, false)
	}
}

// openLocked is trackOpen: a replay goes out even if its file was closed since,
// a first open does not. Callers hold e.mu.
func (e *editorSync) openLocked(path string, replay bool) {
	doc := &editorDoc{}
	e.onScreen[path] = doc
	e.callLocked(path, func() {
		e.mu.Lock()
		if !replay && e.onScreen[path] != doc {
			e.mu.Unlock()
			return
		}
		e.version[path]++
		version := e.version[path]
		e.mu.Unlock()
		err := e.mgr.DidOpen(context.Background(), path, "python", version, "x = 1")
		e.mu.Lock()
		defer e.mu.Unlock()
		doc.sent, doc.failed = true, err != nil
	})
}

func (e *editorSync) close(path string) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.closeLocked(path)
}

func (e *editorSync) closeLocked(path string) {
	doc := e.onScreen[path]
	if doc == nil {
		return
	}
	delete(e.onScreen, path)
	e.callLocked(path, func() {
		e.mu.Lock()
		sent := doc.sent
		e.mu.Unlock()
		if sent {
			_ = e.mgr.DidClose(context.Background(), path)
		}
	})
}

// switched opens folder and clears the previous one's files and statuses.
func (e *editorSync) switched(folder string) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.folder = folder
	clear(e.status)
	for path := range e.onScreen {
		e.closeLocked(path)
	}
}

// pressRetry presses Retry on the setup card of every file on screen that
// offers it, twice for two files of one folder. A file shows the status of the
// closest folder around it (findServerStatusForFile).
func (e *editorSync) pressRetry() {
	e.mu.Lock()
	var folders []string
	for path := range e.onScreen {
		closest := ""
		for folder := range e.status {
			if pathContains(folder, path) && len(folder) > len(closest) {
				closest = folder
			}
		}
		if e.status[closest].Action == "retry" {
			folders = append(folders, closest)
		}
	}
	e.mu.Unlock()
	for _, folder := range folders {
		_ = e.mgr.RetryProvision("python", folder)
	}
}

// problems lists how the current state differs from the one described at the
// top of this file.
func (e *editorSync) problems() []string {
	if e.pending.Load() > 0 {
		return []string{"calls still in flight"}
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	e.mgr.mu.Lock()
	defer e.mgr.mu.Unlock()

	var problems []string
	add := func(format string, args ...any) { problems = append(problems, fmt.Sprintf(format, args...)) }
	open := map[string]map[string]bool{} // project folder -> URIs of tracked files
	failed := map[string]bool{}          // project folders with a file whose open failed
	for path, doc := range e.onScreen {
		folder := filepath.Dir(path)
		if doc.failed {
			failed[folder] = true
			continue
		}
		if open[folder] == nil {
			open[folder] = map[string]bool{}
		}
		uri, err := FileToURI(path)
		if err != nil {
			add("%v", err)
		}
		open[folder][uri] = true
	}
	running := map[string]*serverEntry{}
	for key, entry := range e.mgr.servers {
		folder := filepath.Base(key.workspace)
		running[key.workspace] = entry
		if len(open[key.workspace]) == 0 && !failed[key.workspace] {
			add("a server with no files in %s", folder)
		}
		for uri, doc := range entry.openDocs {
			if !open[key.workspace][uri] {
				add("closed file %s still on a server", filepath.Base(uri))
			} else if doc.refCount != 1 {
				add("%s counted %d times", filepath.Base(uri), doc.refCount)
			}
		}
		if state := e.status[key.workspace].State; state != "ready" {
			add("status %q for the running server in %s", state, folder)
		}
	}
	for folder, uris := range open {
		for uri := range uris {
			if entry := running[folder]; entry == nil {
				add("open file %s with no server", filepath.Base(uri))
			} else if entry.openDocs[uri] == nil {
				add("open file %s missing from its server", filepath.Base(uri))
			}
		}
	}
	for folder, status := range e.status {
		if running[folder] == nil && (status.State == "starting" || status.State == "stopping") {
			add("status %q with no server in %s", status.State, filepath.Base(folder))
		}
	}
	slices.Sort(problems)
	return problems
}
