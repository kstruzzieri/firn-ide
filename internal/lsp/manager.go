package lsp

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"time"

	"firn/internal/loginenv"
	"firn/internal/lsp/provision"
	"firn/internal/lsp/pythonenv"
)

// errNoWorkspaceRoot signals that an LSP method was called before
// SetWorkspaceRoot. Only DidOpen surfaces this to the caller; other entry
// points treat it as a silent no-op.
var errNoWorkspaceRoot = errors.New("no workspace root set")

const (
	// serverShutdownTimeout is the time allowed for a single server to shut down gracefully.
	serverShutdownTimeout = 5 * time.Second
	// maxCrashRetries is the maximum number of crash recovery attempts before giving up.
	maxCrashRetries = 5
	// maxCrashBackoff caps the exponential backoff duration.
	maxCrashBackoff = 30 * time.Second
	// crashRestartTimeout is the timeout for a crash-recovery server restart.
	crashRestartTimeout = 30 * time.Second
	// maxOpenAttempts bounds the server starts DidOpen makes when the server
	// it resolved is removed before it registers the document. Rationale: a
	// server removed this often during one open is crash-looping; the document
	// then waits in queuedDocs for the key's next start instead of DidOpen
	// starting server after server.
	maxOpenAttempts = 3
)

// ServerStatus represents the current status of a language server.
type ServerStatus struct {
	Family                      string   `json:"family"`
	Workspace                   string   `json:"workspace"`
	Command                     string   `json:"command,omitempty"`
	State                       string   `json:"state"` // "starting", "ready", "stopping", "stopped", "error"
	Error                       string   `json:"error,omitempty"`
	CompletionTriggerCharacters []string `json:"completionTriggerCharacters,omitempty"`
	SetupState                  string   `json:"setupState,omitempty"` // ready|missing_server|missing_interpreter|misconfigured_env|config_degraded|retryable|provisioning|offline|provision_failed
	InterpreterPath             string   `json:"interpreterPath,omitempty"`
	ProjectRoot                 string   `json:"projectRoot,omitempty"`
	ConfigSource                string   `json:"configSource,omitempty"`
	ExtraPaths                  []string `json:"extraPaths,omitempty"`
	PythonVersion               string   `json:"pythonVersion,omitempty"`
	Action                      string   `json:"action,omitempty"` // create_venv|select_interpreter|retry|""
	DetailCode                  string   `json:"detailCode,omitempty"`
	ProvisionPct                int      `json:"provisionPct,omitempty"` // 0-100 during managed install
}

// EventEmitter is the callback signature for emitting events to the frontend.
type EventEmitter func(event string, data any)

// Manager owns workspace-scoped language server instances.
type Manager struct {
	registry       *Registry
	emitter        EventEmitter
	configProvider WorkspaceConfigProvider

	mu      sync.Mutex
	servers map[serverKey]*serverEntry

	// docKeys maps an open document URI to the serverKey of the server
	// that owns it. Populated by DidOpen after ensureServer succeeds, used
	// by serverForPath / DidClose to skip the project-root filesystem walk
	// on every subsequent call (DidChange, DidSave, Hover, Definition,
	// Complete, ResolveCompletionItem). Removed when the document's
	// refCount hits zero.
	//
	// The plan explicitly defers hot-migration when a marker appears mid-
	// session, so caching the resolved root is consistent with the spec:
	// the next open/reopen picks up the new root.
	docKeys map[string]serverKey

	// workspaceRoot is the active workspace root path (not URI).
	workspaceRoot string

	// stopped is set by ShutdownAll to prevent crash-recovery restarts
	// from resurrecting servers after intentional teardown.
	stopped bool

	// provisioners maps a language family to its managed provisioner. Populated
	// by SetProvisioners and shared with the registry so a resolver miss can be
	// classified as provisionable. Set once via SetProvisioners before the first
	// DidOpen and not mutated after; reads are unsynchronized on that basis.
	provisioners map[string]provision.Provisioner

	// provisioning tracks installs for this workspace lifetime only: the project
	// roots waiting for each family's install. mu protects admission and
	// completion, never the install itself.
	provisioning map[string]map[string]bool

	// queuedDocs tracks, by URI, documents the caller has open that no server
	// has registered, and the replays lsp:reconnect has asked for and not yet
	// received. See queuedDoc.
	queuedDocs map[string]*queuedDoc

	// resolving counts, by key, the DidOpen calls between looking up their
	// server and registering or queueing their document. Each registers on the
	// key's server if one is up by then, so an empty server is not unused while
	// one is on its way: an open that missed a managed install would queue its
	// document after the only start that could replay it. SetWorkspaceRoot
	// clears it: an open from the previous workspace registers no document and
	// is not counted off. Guarded by mu.
	resolving map[serverKey]int

	// starting holds the server start in flight for each key. Other starts of
	// the key wait for it, so files opened together start one server, not one
	// each. Guarded by mu.
	starting map[serverKey]*serverStart

	// failedOpens holds, by URI, the documents whose DidOpen returned an error.
	// The frontend then stops tracking the document, but the editor still shows
	// it and sends its hover and definition requests, so a server that comes up
	// later (Retry) stays up for it with no documents until its close arrives.
	// The last close of a document that server does have still stops
	// it, and clears the key's entries; so does SetWorkspaceRoot. Guarded by mu.
	failedOpens map[string]serverKey

	// statusGen is a per-key monotonic counter guarding unregistered
	// (entry == nil) lsp:status events. Each transition that starts, installs,
	// registers, shuts down, or crashes a server advances the counter so a
	// stale unregistered status (such as a slow shutdown's stopped) cannot land
	// after a newer start's starting or error status. Guarded by mu.
	statusGen map[serverKey]uint64

	// statusMu orders lsp:status events; see emitStatusFor. Lock order:
	// statusMu before mu.
	statusMu sync.Mutex

	// ctx is the manager's lifetime context, cancelled by ShutdownAll so
	// background installs stop when the workspace is torn down.
	ctx    context.Context
	cancel context.CancelFunc

	// interpreterOverrides maps an absolute project root -> manual interpreter
	// path. Filled at activation from the state file's relative keys
	// (ActivateWorkspace); the App persists later changes. Wired into the
	// envConfigProvider override hook via overrideForRoot.
	overrideMu           sync.RWMutex
	interpreterOverrides map[string]string
}

// serverKey identifies a unique server instance by language family and workspace.
type serverKey struct {
	family    string
	workspace string
}

// docState tracks an open document's reference count and latest version.
type docState struct {
	refCount int
	version  int
}

// queuedDoc is a document's entry in queuedDocs.
//
// The frontend re-sends didOpen only when lsp:reconnect names a document, and
// opens each path at most once, so a DidOpen of a document it already has
// registered is always such a replay. It reopens a path only after closing it,
// which gives back the path's queued reference, so a DidOpen that finds
// references owed is a replay too. And it sends the opens of one path one at a
// time, after the changes already sent (reopenLSPDocument waits for both), so
// a replay never overtakes the open it would be told apart from, and no older
// change lands after the content it carries. Between the reconnect
// and its replay the document is on no server; this entry is the backend's
// record of it.
type queuedDoc struct {
	key serverKey
	// refs counts the references the caller holds that no server has: its
	// DidOpen returned without registering it (a managed install was in
	// flight, or every start it tried failed or was removed), or it was open on
	// a server a restart (restartRunningFamily) or crash (monitorServer)
	// removed. A DidClose takes one back; a DidOpen that registers the document
	// takes them all.
	refs int
	// replays counts the lsp:reconnect events that named the document and whose
	// replay has not arrived. While it is above zero, a DidOpen of the document
	// is taken for a replay if it finds the document registered (the caller
	// closed and reopened it before handling the event) or owed references to
	// restore; it then adds no reference of its own, and when it cannot
	// register, it leaves the document queued and returns nil. Caveat: a
	// replay the frontend never sends (its file was closed before the event
	// reached it) is never counted off, and its entry stays until ShutdownAll.
	// Meanwhile a second DidOpen of the registered document by a direct caller
	// is taken for that replay (the frontend never opens a path twice), and a
	// fresh open whose start fails is queued rather than refused. A per-event
	// sequence in lsp:reconnect and didOpen would close this.
	replays int
	// askedOf is the server whose start last named the document in
	// lsp:reconnect, while references are owed. A start that drains the queue
	// names the documents with owed references it did not ask for itself, so a
	// server removed while its replays are in flight leaves them to be asked
	// for again by the next.
	askedOf *serverEntry
}

// serverEntry tracks a running server and its open documents.
type serverEntry struct {
	client     *Client
	config     *ServerConfig
	openDocs   map[string]*docState // URI -> state
	crashCount int
	lastCrash  time.Time
	stopping   bool
}

// NewManager creates a new LSP manager with the given event emitter.
func NewManager(emitter EventEmitter) *Manager {
	ctx, cancel := context.WithCancel(context.Background())
	m := &Manager{
		registry:             NewRegistry(),
		emitter:              emitter,
		configProvider:       newEnvConfigProvider(),
		servers:              make(map[serverKey]*serverEntry),
		docKeys:              make(map[string]serverKey),
		provisioning:         make(map[string]map[string]bool),
		ctx:                  ctx,
		cancel:               cancel,
		interpreterOverrides: make(map[string]string),
	}
	// Wire the manual interpreter override into env resolution. The
	// configProvider field is the interface type; the override hook lives only
	// on the concrete provider, so assert before wiring.
	if ep, ok := m.configProvider.(*envConfigProvider); ok {
		ep.SetInterpreterOverrideFunc(m.overrideForRoot)
	}
	return m
}

// SetProvisioners injects managed provisioners and forwards them to the registry
// so a resolver miss can be classified as provisionable.
func (m *Manager) SetProvisioners(p map[string]provision.Provisioner) {
	m.provisioners = p
	m.registry.SetProvisioners(p)
}

// SetWorkspaceRoot updates the active workspace root path.
// This does NOT shut down existing servers — call ShutdownAll first if switching workspaces.
// Folder switches go through ActivateWorkspace: calling SetWorkspaceRoot alone
// leaves the previous folder's interpreter overrides in place.
//
// The stored root is cleaned and made absolute. This invariant lets later
// boundary comparisons (e.g. pathContains for crash-recovery guards) treat
// the workspace prefix consistently regardless of whether the caller passed
// a trailing separator or a relative path.
func (m *Manager) SetWorkspaceRoot(root string) {
	cleaned := cleanWorkspaceRoot(root)
	m.mu.Lock()
	defer m.mu.Unlock()
	m.workspaceRoot = cleaned
	m.stopped = false
	clear(m.provisioning)
	clear(m.resolving)
	clear(m.failedOpens)
	// Refresh the lifetime context: a workspace switch cancels installs scoped
	// to the previous root and gives the new root a live context to provision
	// under (also revives the manager after a ShutdownAll teardown).
	if m.cancel != nil {
		m.cancel()
	}
	m.ctx, m.cancel = context.WithCancel(context.Background())
}

// cleanWorkspaceRoot is the cleaning SetWorkspaceRoot stores: absolute and
// lexically cleaned, "" stays "".
func cleanWorkspaceRoot(root string) string {
	if root != "" {
		if abs, err := filepath.Abs(root); err == nil {
			return filepath.Clean(abs)
		}
	}
	return root
}

// ActivateWorkspace installs the folder's saved interpreter choices, then
// publishes the folder as the workspace root. saved is the state file's map
// (relative slash keys, "." for the folder); it is decoded against the same
// cleaned root SetWorkspaceRoot stores, and replaces the whole override map.
// The overrides land first so nothing can resolve an interpreter against the
// new root before its choices exist. No restart: ShutdownAll ran first.
// An empty root clears every override and ignores saved.
func (m *Manager) ActivateWorkspace(root string, saved map[string]string) {
	cleaned := cleanWorkspaceRoot(root)
	var abs map[string]string
	if cleaned != "" {
		abs = resolveSavedOverrides(cleaned, saved)
		for project, interp := range abs {
			if err := CheckInterpreterPath(interp); err != nil {
				log.Printf("lsp: ignoring persisted interpreter override for %q: %v", project, err)
				delete(abs, project)
			}
		}
	}
	m.replaceInterpreterOverrides(abs)
	// The root the overrides were decoded against: resolving root again could
	// see a different working directory.
	m.SetWorkspaceRoot(cleaned)
}

// WorkspaceRoot returns the current workspace root path.
func (m *Manager) WorkspaceRoot() string {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.workspaceRoot
}

// DidOpen handles a document being opened. Starts a server if needed,
// then sends textDocument/didOpen to the appropriate server.
func (m *Manager) DidOpen(ctx context.Context, path, languageID string, version int, content string) error {
	ext := filepath.Ext(path)
	family := m.registry.FamilyForExtension(ext)
	if family == "" {
		return nil // unsupported file type — no-op
	}

	if languageID == "" {
		languageID = m.registry.LanguageIDForExtension(ext)
	}

	uri, err := FileToURI(path)
	if err != nil {
		return fmt.Errorf("invalid path %q: %w", path, err)
	}

	// Bind the open to this workspace before resolving the project root.
	// Server lookup can wait several seconds for the login shell (#562).
	lifetime := m.workspaceContext()
	workspace, err := m.projectRootForPath(family, path)
	if err != nil {
		if errors.Is(err, errNoWorkspaceRoot) {
			return fmt.Errorf("no workspace root set")
		}
		// Path outside the active workspace or otherwise unresolvable: skip
		// silently so files opened transiently outside the LSP scope (e.g.,
		// preview of a sibling repo) do not surface noisy errors.
		return nil
	}

	key := serverKey{family: family, workspace: workspace}
	for attempt := 1; ; attempt++ {
		m.mu.Lock()
		if lifetime.Err() != nil {
			m.mu.Unlock()
			return nil // the workspace this open belongs to is gone
		}
		if m.resolving == nil {
			m.resolving = make(map[serverKey]int)
		}
		m.resolving[key]++
		m.mu.Unlock()
		// ensureServer returns a nil entry with its error, and a nil entry
		// with no error while a managed install is in flight.
		entry, err := m.ensureServer(ctx, lifetime, family, workspace)

		m.mu.Lock()
		if lifetime.Err() != nil {
			// Never queue an old document in the new workspace.
			m.mu.Unlock()
			return nil
		}
		m.resolving[key]--
		delete(m.failedOpens, uri)
		if q := m.queuedDocs[uri]; q != nil && q.refs > 0 && q.key != key {
			// A project file created or removed since the document was queued
			// gives it a new root. Its old root's server may have been up for
			// it alone.
			old := q.key
			q.key = key
			if entry := m.servers[old]; entry != nil {
				defer m.shutdownServerIfEmpty(old, entry)
			}
		}
		current := m.servers[key]
		if current == nil {
			if err != nil && attempt == 1 && !m.replayPendingLocked(uri) {
				// A failed start with no server registered meanwhile: the
				// error reaches the frontend as before. While a replay of the
				// document is pending, the document is queued instead: an
				// error makes the frontend stop tracking it, and nothing would
				// ask for it again.
				if m.failedOpens == nil {
					m.failedOpens = make(map[string]serverKey)
				}
				m.failedOpens[uri] = key
				m.mu.Unlock()
				return err
			}
			if m.stopped {
				// Teardown removed the server or stopped the manager; do not
				// spawn a replacement or queue a document from the old session.
				m.mu.Unlock()
				return nil
			}
			if ctx.Err() != nil {
				if m.takeReplayLocked(uri, false) {
					log.Printf("lsp: queued %s: starting its %s server canceled: %v", uri, family, ctx.Err())
					m.mu.Unlock()
					return nil
				}
				if m.failedOpens == nil {
					m.failedOpens = make(map[string]serverKey)
				}
				m.failedOpens[uri] = key
				m.mu.Unlock()
				return ctx.Err()
			}
			if entry != nil && attempt < maxOpenAttempts {
				// A restart, crash or last close removed the server this open
				// resolved before the open could register on it, and
				// registering on a removed server would keep the document
				// from its replacement. Start the replacement instead.
				m.mu.Unlock()
				continue
			}
			// No server for the key: a managed install is in flight, a retry
			// after the server was removed failed or ran out of attempts, or a
			// replay's start failed. Queue the document, as the restart or
			// crash that removed the server queued the documents already open
			// on it; the first start of the key's server replays it, and the
			// frontend re-sends current content. A replay leaves the references
			// it would have restored queued and adds none. A failed start sent
			// its error status, unless another server was registered at that
			// moment (the status gate drops it).
			switch {
			case err != nil:
				log.Printf("lsp: queued %s: starting its %s server failed: %v", uri, family, err)
			case entry != nil:
				log.Printf("lsp: queued %s: its %s server was removed %d times while it opened", uri, family, attempt)
			}
			if !m.takeReplayLocked(uri, false) {
				m.queueDocLocked(key, uri, 1)
			}
			m.mu.Unlock()
			return nil
		}
		// Register on the key's current server, checked under this lock: the
		// entry ensureServer returned may have been removed since, and a
		// server may have come up after a provisioning miss or alongside a
		// start that failed.
		entry = current

		// Registering the document takes its queued references, which a
		// replay restores in place of a reference of its own; a replay of a
		// document already registered adds none. The documents still queued
		// for the key (after a failed restart, say) replay on this server.
		ds, exists := entry.openDocs[uri]
		replay := m.takeReplayLocked(uri, exists)
		refs := m.takeQueuedRefsLocked(uri)
		if !replay {
			refs++
		}
		documents := m.drainCurrentLocked(key, entry)
		// A replay of a registered document carries the frontend's current
		// content, which may hold an edit the frontend dropped from its queue
		// when it replayed; the server gets it as a full-text change.
		forward := false
		if exists {
			forward = replay && version > ds.version
			ds.refCount += refs
			ds.version = max(ds.version, version)
		} else {
			entry.openDocs[uri] = &docState{refCount: refs, version: version}
		}
		// Cache the resolved key so that DidChange / DidSave / Hover /
		// Definition / Complete / ResolveCompletionItem can route this URI
		// without re-walking the filesystem on every keystroke.
		m.docKeys[uri] = key
		m.mu.Unlock()
		m.emitReconnect(key, documents)

		// Send didOpen only when the document was not registered; a later
		// open adds a reference, and a replay sends its content as a change.
		var sendErr error
		switch {
		case !exists:
			sendErr = entry.client.DidOpen(uri, languageID, version, content)
		case forward:
			sendErr = entry.client.DidChange(uri, version, []TextDocumentContentChangeEvent{{Text: content}})
		}
		if sendErr != nil {
			// The document is registered and the caller holds its reference.
			// A write fails when the server is going away, and the restart or
			// crash that removes it queues the document for the next start to
			// ask for. An error would make the frontend stop tracking a file
			// the manager still counts, so its edits would never come.
			log.Printf("lsp: sending %s to its %s server failed: %v", uri, family, sendErr)
		}
		return nil
	}
}

// DidChange forwards content changes to the appropriate server.
// Returns early if the document has not been opened via DidOpen (e.g., during
// the gap between crash recovery and frontend reconnect).
func (m *Manager) DidChange(path string, version int, changes []TextDocumentContentChangeEvent) error {
	entry, uri, _ := m.serverForPath(path)
	if entry == nil {
		return nil
	}

	m.mu.Lock()
	ds, ok := entry.openDocs[uri]
	if !ok {
		m.mu.Unlock()
		return nil // document not tracked — skip to avoid LSP sequencing violation
	}
	ds.version = version
	m.mu.Unlock()

	return entry.client.DidChange(uri, version, changes)
}

// DidSave forwards save notification to the appropriate server.
// Returns early if the document has not been opened via DidOpen.
func (m *Manager) DidSave(path string) error {
	entry, uri, _ := m.serverForPath(path)
	if entry == nil {
		return nil
	}

	m.mu.Lock()
	_, ok := entry.openDocs[uri]
	m.mu.Unlock()
	if !ok {
		return nil // document not tracked — skip
	}

	return entry.client.DidSave(uri)
}

// DidClose forwards close notification and decrements the document reference count.
// Shuts down the server when no documents remain open.
func (m *Manager) DidClose(ctx context.Context, path string) error {
	ext := filepath.Ext(path)
	family := m.registry.FamilyForExtension(ext)
	if family == "" {
		return nil
	}

	uri, err := FileToURI(path)
	if err != nil {
		return fmt.Errorf("invalid path %q: %w", path, err)
	}
	m.mu.Lock()
	if key, failed := m.failedOpens[uri]; failed {
		// No server has the document, but one may be up for it.
		delete(m.failedOpens, uri)
		entry := m.servers[key]
		m.mu.Unlock()
		if entry != nil {
			m.shutdownServerIfEmpty(key, entry)
		}
		return nil
	}
	if q := m.queuedDocs[uri]; q != nil && q.refs > 0 {
		// No server has the document: give back one queued reference. One
		// queued by a restart or crash still has the route its first DidOpen
		// cached; drop it with the last reference under the same lock, so a
		// concurrent DidOpen cannot write a fresh route in between. The entry
		// stays while a replay is pending, so a replay that follows a reopen
		// is recognized.
		q.refs--
		key := q.key
		var entry *serverEntry
		if q.refs == 0 {
			delete(m.docKeys, uri)
			q.askedOf = nil
			if q.replays == 0 {
				delete(m.queuedDocs, uri)
			}
			// The key's server, if it is up already, may have been waiting for
			// this document alone.
			entry = m.servers[key]
		}
		m.mu.Unlock()
		if entry != nil {
			m.shutdownServerIfEmpty(key, entry)
		}
		return nil
	}
	// Use the cached key from DidOpen rather than re-resolving the project
	// root — the document's owning server is fixed at open time.
	key, cached := m.docKeys[uri]
	if !cached {
		// Document was never opened (or already fully closed). Silent no-op.
		m.mu.Unlock()
		return nil
	}
	entry, ok := m.servers[key]
	if !ok {
		// Server already torn down (workspace switch, crash, etc.). Clean up
		// the stale cache entry and bail.
		delete(m.docKeys, uri)
		m.mu.Unlock()
		return nil
	}

	ds, docExists := entry.openDocs[uri]
	if !docExists {
		delete(m.docKeys, uri)
		m.mu.Unlock()
		return nil
	}

	ds.refCount--
	lastRef := ds.refCount <= 0
	if lastRef {
		delete(entry.openDocs, uri)
		delete(m.docKeys, uri)
	}
	shouldShutdown := len(entry.openDocs) == 0
	if shouldShutdown {
		for failed, failedKey := range m.failedOpens {
			if failedKey == key {
				delete(m.failedOpens, failed)
			}
		}
	}
	m.mu.Unlock()

	// Only send didClose to the server when the last reference is removed.
	// lastRef was decided under the lock: a concurrent close of the same
	// document changes ds.refCount after this unlock.
	if lastRef {
		if err := entry.client.DidClose(uri); err != nil {
			log.Printf("lsp: didClose failed for %s: %v", uri, err)
		}
	}

	// Shut down server if no more documents are open.
	// shutdownServerIfEmpty re-checks under lock in case a concurrent DidOpen added a document.
	if shouldShutdown {
		m.shutdownServerIfEmpty(key, entry)
	}

	return nil
}

// Hover sends a hover request for the given file position.
func (m *Manager) Hover(ctx context.Context, path string, line, character int) (*Hover, error) {
	entry, uri, key := m.serverForPath(path)
	if entry == nil {
		return nil, nil
	}
	result, err := entry.client.Hover(ctx, uri, line, character)
	if err != nil {
		m.logRequestFailure(key, "textDocument/hover", err)
	}
	return result, err
}

// Definition sends a go-to-definition request for the given file position.
func (m *Manager) Definition(ctx context.Context, path string, line, character int) ([]Location, error) {
	entry, uri, key := m.serverForPath(path)
	if entry == nil {
		return nil, nil
	}
	result, err := entry.client.Definition(ctx, uri, line, character)
	if err != nil {
		m.logRequestFailure(key, "textDocument/definition", err)
	}
	return result, err
}

// DocumentSymbol sends a documentSymbol request for the given file and returns
// its normalized symbol tree. Returns nil when no server covers the file.
func (m *Manager) DocumentSymbol(ctx context.Context, path string) ([]DocumentSymbol, error) {
	entry, uri, key := m.serverForPath(path)
	if entry == nil {
		return nil, nil
	}
	// Skip servers that don't advertise documentSymbol support. The Structure
	// view fetches on every file switch and (debounced) edit, so blindly
	// sending the request to a server that will reject it would spam
	// request-failure logs and surface a misleading error state to the user.
	if !documentSymbolSupported(entry.client.ServerCapabilities().DocumentSymbolProvider) {
		return nil, nil
	}
	result, err := entry.client.DocumentSymbol(ctx, uri)
	if err != nil {
		m.logRequestFailure(key, "textDocument/documentSymbol", err)
	}
	return result, err
}

// Complete sends a completion request for the given file position.
func (m *Manager) Complete(ctx context.Context, path string, line, character int, triggerChar string) (*CompletionList, error) {
	entry, uri, key := m.serverForPath(path)
	if entry == nil {
		return nil, nil
	}
	result, err := entry.client.Complete(ctx, uri, line, character, triggerChar)
	if err != nil {
		m.logRequestFailure(key, "textDocument/completion", err)
	}
	return result, err
}

// ResolveCompletionItem resolves additional metadata for a completion item.
func (m *Manager) ResolveCompletionItem(ctx context.Context, path string, item CompletionItem) (*CompletionItem, error) {
	entry, _, key := m.serverForPath(path)
	if entry == nil {
		return nil, nil
	}
	result, err := entry.client.ResolveCompletionItem(ctx, item)
	if err != nil {
		m.logRequestFailure(key, "completionItem/resolve", err)
	}
	return result, err
}

// GetStatus returns the status of all running language servers.
func (m *Manager) GetStatus() []ServerStatus {
	m.mu.Lock()

	statuses := make([]ServerStatus, 0, len(m.servers))
	for key, entry := range m.servers {
		state := "ready"
		switch entry.client.State() {
		case ClientStateInitializing:
			state = "starting"
		case ClientStateShuttingDown:
			state = "stopping"
		case ClientStateStopped:
			state = "stopped"
		}
		if entry.stopping {
			state = "stopping"
		}

		status := ServerStatus{
			Family:    key.family,
			Workspace: key.workspace,
			Command:   entry.config.Command,
			State:     state,
		}
		if state == "ready" {
			status.CompletionTriggerCharacters = completionTriggerChars(entry)
		}
		statuses = append(statuses, status)
	}
	m.mu.Unlock()

	for i := range statuses {
		m.enrichPythonSetup(&statuses[i])
	}

	return statuses
}

// ShutdownAll gracefully shuts down all running language servers.
// Used during workspace switches and app close.
func (m *Manager) ShutdownAll(timeout time.Duration) {
	m.mu.Lock()
	m.stopped = true
	cancel := m.cancel
	m.queuedDocs = nil
	keys := make([]serverKey, 0, len(m.servers))
	for key := range m.servers {
		keys = append(keys, key)
	}
	m.mu.Unlock()

	// Cancel the lifetime context so any in-flight managed install stops.
	if cancel != nil {
		cancel()
	}

	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()

	var wg sync.WaitGroup
	for _, key := range keys {
		wg.Add(1)
		go func(k serverKey) {
			defer wg.Done()
			m.shutdownServer(ctx, k)
		}(key)
	}
	wg.Wait()
}

// --- internal ---

// ensureServer starts a missing server for the caller (ctx). A managed
// install outlives that call but belongs to the same workspace (lifetime).
func (m *Manager) ensureServer(ctx, lifetime context.Context, family, workspace string) (*serverEntry, error) {
	key := serverKey{family: family, workspace: workspace}

	m.mu.Lock()
	if entry, ok := m.servers[key]; ok {
		m.mu.Unlock()
		return entry, nil
	}
	m.mu.Unlock()

	config, err := m.registry.ServerConfigFor(family, workspace)
	if canceled := lifetime.Err(); canceled != nil {
		return nil, canceled
	}
	if err != nil {
		// A managed provisioner can serve this family: kick off an async install
		// rather than hard-failing the file open. The server starts once the
		// cache is populated (see restartFamily).
		var miss *ServerMissError
		if errors.As(err, &miss) && miss.Provisionable && m.provisioners[family] != nil {
			m.beginProvision(lifetime, family, workspace)
			return nil, nil
		}
		gen := m.nextStatusGen(key)
		m.emitStatusGen(gen, family, workspace, "error", err.Error(), defaultServerCommand(family))
		return nil, err
	}

	return m.startServer(ctx, lifetime, key, config)
}

// workspaceContext is canceled on shutdown or a workspace switch. Managers
// built by test literals may not have a lifetime context.
func (m *Manager) workspaceContext() context.Context {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.workspaceContextLocked()
}

func (m *Manager) workspaceContextLocked() context.Context {
	if m.ctx != nil {
		return m.ctx
	}
	return context.Background()
}

// beginProvision installs a family's managed server in the background, emitting
// status transitions. Single-flight per family: while an install is in flight,
// a second open of the same family joins it, and its project root gets the
// result too.
func (m *Manager) beginProvision(ctx context.Context, family, projectRoot string) {
	prov := m.provisioners[family]
	if prov == nil {
		return
	}

	m.mu.Lock()
	if ctx.Err() != nil || m.stopped {
		m.mu.Unlock()
		return
	}
	if waiting := m.provisioning[family]; waiting != nil {
		waiting[projectRoot] = true
		m.mu.Unlock()
		return
	}
	if m.provisioning == nil {
		m.provisioning = make(map[string]map[string]bool)
	}
	waiting := map[string]bool{projectRoot: true}
	m.provisioning[family] = waiting
	gen := m.nextStatusGenLocked(serverKey{family: family, workspace: projectRoot})
	m.mu.Unlock()

	m.emitProvisionStatus(family, projectRoot, gen, "provisioning", "", "", 0)

	go func() {
		res := prov.Install(ctx, func(p provision.Progress) {
			if ctx.Err() == nil {
				m.emitProvisionStatus(family, projectRoot, gen, "provisioning", "", "", p.Pct)
			}
		})

		m.mu.Lock()
		if ctx.Err() != nil {
			// A replacement workspace may already own this family's install.
			m.mu.Unlock()
			return
		}
		delete(m.provisioning, family) // no root can join from here on
		if res.State == provision.StateAvailable {
			// A root left waiting by an earlier failure can start now too.
			for _, q := range m.queuedDocs {
				if q.key.family == family && q.refs > 0 {
					waiting[q.key.workspace] = true
				}
			}
			m.mu.Unlock()
			// Cache is populated — re-run the normal start path. Each root gets
			// its own goroutine, so a server slow to start holds up no other.
			for root := range waiting {
				go m.restartFamily(ctx, family, root)
			}
			return
		}
		// Claimed before anything can begin the family's next install, so this
		// result cannot override that one's status.
		gens := map[string]uint64{projectRoot: gen}
		for root := range waiting {
			if root != projectRoot {
				gens[root] = m.nextStatusGenLocked(serverKey{family: family, workspace: root})
			}
		}
		m.mu.Unlock()
		setupState, action, detailCode := "provision_failed", "retry", "provision_error"
		switch res.State {
		case provision.StateOffline:
			setupState, detailCode = "offline", "download_offline"
		case provision.StateChecksumFailed:
			detailCode = "checksum_mismatch"
		case provision.StateUnsupported:
			// No retry: an unsupported platform fails identically every time.
			action, detailCode = "", "unsupported_platform"
		}
		for root, gen := range gens {
			m.emitProvisionStatus(family, root, gen, setupState, action, detailCode, 0)
		}
	}()
}

// RetryProvision re-attempts a managed install (frontend Retry action) keyed
// to the same project root the failed auto-provision used, so a nested
// monorepo sub-project retries the right scope. An empty projectRoot falls
// back to the workspace root (older callers and root-level workspaces).
func (m *Manager) RetryProvision(family, projectRoot string) error {
	if _, ok := m.provisioners[family]; !ok {
		return fmt.Errorf("no managed provisioner for %q", family)
	}
	lifetime := m.workspaceContext()
	if projectRoot == "" {
		projectRoot = m.WorkspaceRoot()
	}
	m.beginProvision(lifetime, family, projectRoot)
	return nil
}

// restartFamily re-runs the normal start path for a family after a successful
// provision. It reuses ensureServer so the server is launched and a ready
// status emitted exactly as a first open would. Errors are logged; the start
// path already emits an error status on failure.
func (m *Manager) restartFamily(ctx context.Context, family, projectRoot string) {
	entry, err := m.ensureServer(ctx, ctx, family, projectRoot)
	if err != nil {
		log.Printf("lsp: post-provision start failed family=%s root=%q: %v", family, projectRoot, err)
		return
	}
	if entry != nil {
		m.finishStart(serverKey{family: family, workspace: projectRoot}, entry)
	}
}

// finishStart is the last step of every start that no DidOpen is about to
// register a document on: it asks for the documents queued for key, then stops
// entry if nothing needs it. Its documents may all have been closed while it
// started, when there was no server for those closes to stop. The check comes
// after the start, not before it, because only then does an open that raced
// the start find either a server to register on or none, and start its own.
func (m *Manager) finishStart(key serverKey, entry *serverEntry) {
	m.mu.Lock()
	documents := m.drainCurrentLocked(key, entry)
	m.mu.Unlock()
	m.emitReconnect(key, documents)
	m.shutdownServerIfEmpty(key, entry)
}

// restartRunningFamily restarts a server only if one is currently running for
// the given family/root. Used after an interpreter-override change so the new
// interpreter takes effect. When no server is running it is a safe no-op — a
// future DidOpen starts the server with the override already applied.
//
// The replacement server starts with no documents, and the frontend re-sends
// didOpen only when told to. So the documents open on the old server go into
// queuedDocs in the same critical section that removes it, and lsp:reconnect
// replays them once a server for the key is up: from restartFamily, a DidOpen
// that started it first, or, if the replacement fails to start, the Retry or
// the next DidOpen that brings it back.
func (m *Manager) restartRunningFamily(family, projectRoot string) {
	key := serverKey{family: family, workspace: projectRoot}
	m.mu.Lock()
	entry, running := m.servers[key]
	if !running || entry.stopping || m.stopped {
		m.mu.Unlock()
		return
	}
	for uri, ds := range entry.openDocs {
		m.queueDocLocked(key, uri, ds.refCount)
	}
	entry.stopping = true
	delete(m.servers, key)
	gen := m.nextStatusGenLocked(key)
	lifetime := m.workspaceContextLocked()
	m.mu.Unlock()

	shutCtx, cancel := context.WithTimeout(context.Background(), serverShutdownTimeout)
	m.doShutdown(shutCtx, key, entry, gen)
	cancel()
	// Always start the replacement, even with nothing queued: an open that
	// resolved the old server can queue its file at any point during this
	// restart, and unless another open brings a server up first, this start
	// is what replays it, or reports its start error after the old server's
	// stopped status. finishStart stops it again if nothing needed it.
	m.restartFamily(lifetime, family, projectRoot)
}

// overrideForRoot is the lookup wired into envConfigProvider.SetInterpreterOverrideFunc.
func (m *Manager) overrideForRoot(projectRoot string) string {
	m.overrideMu.RLock()
	defer m.overrideMu.RUnlock()
	return m.interpreterOverrides[projectRoot]
}

// replaceInterpreterOverrides swaps in the whole override map (absolute
// project root -> interpreter) under overrideMu.
func (m *Manager) replaceInterpreterOverrides(abs map[string]string) {
	next := make(map[string]string, len(abs))
	for k, v := range abs {
		next[k] = v
	}
	m.overrideMu.Lock()
	m.interpreterOverrides = next
	m.overrideMu.Unlock()
}

// SetInterpreterOverride validates the path, stores the override, and restarts
// the python server for that root so the new interpreter takes effect.
// Returns an error if interpreterPath does not exist / is a directory.
// Note: kept for the existing interpreter-change tests; the App calls
// CheckInterpreterPath and PublishInterpreterOverride around its save.
func (m *Manager) SetInterpreterOverride(projectRoot, interpreterPath string) error {
	if err := CheckInterpreterPath(interpreterPath); err != nil {
		return err
	}
	m.PublishInterpreterOverride(projectRoot, interpreterPath)
	return nil
}

// PublishInterpreterOverride stores the override WITHOUT validating it (the
// caller already did, before saving) and restarts python for that root.
func (m *Manager) PublishInterpreterOverride(projectRoot, interpreterPath string) {
	m.overrideMu.Lock()
	m.interpreterOverrides[projectRoot] = interpreterPath
	m.overrideMu.Unlock()

	m.restartRunningFamily("python", projectRoot)
}

// CheckInterpreterPath reports whether path is absolute and names an existing,
// non-directory file. Override paths bypass the discovery layer's stat
// validation, so the env layer trusts whatever the override map returns: check
// before storing. A relative path is refused even when it exists: it is
// resolved against this process's working directory, which a later launch
// (from Finder, cwd "/") does not share.
func CheckInterpreterPath(path string) error {
	if path != "" && !filepath.IsAbs(path) {
		return fmt.Errorf("interpreter path must be absolute: %q", path)
	}
	if path != "" {
		if info, err := os.Stat(path); err == nil && !info.IsDir() {
			return nil
		}
	}
	return fmt.Errorf("interpreter not found: %q", path)
}

// ClearInterpreterOverride removes the override and restarts python for that root.
func (m *Manager) ClearInterpreterOverride(projectRoot string) error {
	m.overrideMu.Lock()
	delete(m.interpreterOverrides, projectRoot)
	m.overrideMu.Unlock()

	m.restartRunningFamily("python", projectRoot)
	return nil
}

// DoctorReport summarizes python LSP setup for a workspace so the UI can render
// actionable choices from one call.
type DoctorReport struct {
	Family            string   `json:"family"`
	InterpreterPath   string   `json:"interpreterPath,omitempty"`
	InterpreterSource string   `json:"interpreterSource,omitempty"`
	Override          string   `json:"override,omitempty"`
	Candidates        []string `json:"candidates"`
}

// Doctor returns the resolved interpreter + override + candidate interpreters
// for the given workspace root (python family).
func (m *Manager) Doctor(projectRoot string) DoctorReport {
	loginenv.Wait() // candidates come from the user's login PATH (#562)
	env := pythonEnvFromProvider(m.configProvider, projectRoot)
	override := m.overrideForRoot(projectRoot)

	rep := DoctorReport{
		Family:            "python",
		InterpreterPath:   env.InterpreterPath,
		InterpreterSource: env.Source,
		Override:          override,
	}

	// Build a deduped candidate list that offers only what Set accepts: empty
	// and relative paths are dropped (a saved override or pyenv with a relative
	// PYENV_ROOT can yield one). Best-effort: discovery and LookPath errors are
	// ignored.
	seen := map[string]bool{}
	add := func(p string) {
		if p == "" || !filepath.IsAbs(p) || seen[p] {
			return
		}
		seen[p] = true
		rep.Candidates = append(rep.Candidates, p)
	}

	add(env.InterpreterPath)
	add(override)

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	if interp, _, ok := pythonenv.DiscoverInterpreter(ctx, projectRoot, osRunner); ok {
		add(interp)
	}
	cancel()

	if p, err := exec.LookPath("python3"); err == nil {
		add(p)
	}
	if p, err := exec.LookPath("python"); err == nil {
		add(p)
	}

	return rep
}

// emitProvisionStatus emits an lsp:status event describing a managed-install
// transition. It mirrors emitStatus's contract (called without m.mu held) but
// carries the typed setup fields the provisioning cards need. The LSP State is
// "starting" while provisioning and "error" once an install fails so existing
// frontend state machines treat it sensibly.
func (m *Manager) emitProvisionStatus(family, projectRoot string, gen uint64, setupState, action, detailCode string, pct int) {
	if m.emitter == nil {
		return
	}
	state := "starting"
	if setupState == "offline" || setupState == "provision_failed" {
		state = "error"
	}
	// An install is about no registered server: once one is registered (an
	// installer can publish its server before its last progress report, and a
	// concurrent open can start it), its status would override that server's
	// ready, and the install's restart reuses the server without a new one.
	m.emitCurrentStatus(serverKey{family: family, workspace: projectRoot}, nil, gen, ServerStatus{
		Family:       family,
		Workspace:    projectRoot,
		State:        state,
		ProjectRoot:  projectRoot,
		SetupState:   setupState,
		Action:       action,
		DetailCode:   detailCode,
		ProvisionPct: pct,
	})
}

// queueDocLocked adds refs references to uri's queue entry under key. It does
// nothing once ShutdownAll has stopped the manager: the teardown cleared the
// queue, and a late write (a crash or provisioning miss racing it) would replay
// a file from the old session after SetWorkspaceRoot revives the manager.
// Callers hold m.mu.
func (m *Manager) queueDocLocked(key serverKey, uri string, refs int) {
	if m.stopped {
		return
	}
	if m.queuedDocs == nil {
		m.queuedDocs = make(map[string]*queuedDoc)
	}
	q := m.queuedDocs[uri]
	if q == nil {
		q = &queuedDoc{}
		m.queuedDocs[uri] = q
	}
	q.key = key
	q.refs += refs
}

// awaitedLocked reports whether key's server is needed for a document it does
// not have: one queued for it (its replay may be in flight), one in a DidOpen
// still resolving its server, or one whose DidOpen failed and that may still be
// on screen. Callers hold m.mu.
func (m *Manager) awaitedLocked(key serverKey) bool {
	if m.resolving[key] > 0 {
		return true
	}
	for _, q := range m.queuedDocs {
		if q.key == key && q.refs > 0 {
			return true
		}
	}
	for _, failedKey := range m.failedOpens {
		if failedKey == key {
			return true
		}
	}
	return false
}

// replayPendingLocked reports whether lsp:reconnect has asked for a replay of
// uri that has not arrived. Callers hold m.mu.
func (m *Manager) replayPendingLocked(uri string) bool {
	q := m.queuedDocs[uri]
	return q != nil && q.replays > 0
}

// takeReplayLocked reports whether a DidOpen of uri is a replay lsp:reconnect
// asked for, and counts it off if so: one is pending, and the DidOpen finds the
// document registered or owed references to restore (see queuedDoc.replays).
// Callers hold m.mu.
func (m *Manager) takeReplayLocked(uri string, registered bool) bool {
	q := m.queuedDocs[uri]
	if q == nil || q.replays == 0 || (!registered && q.refs == 0) {
		return false
	}
	q.replays--
	return true
}

// takeQueuedRefsLocked removes and returns the references queued for uri, for
// a DidOpen that registers it, and drops its entry unless replays are still
// pending. Callers hold m.mu.
func (m *Manager) takeQueuedRefsLocked(uri string) int {
	q := m.queuedDocs[uri]
	if q == nil {
		return 0
	}
	refs := q.refs
	q.refs = 0
	q.askedOf = nil
	if q.replays == 0 {
		delete(m.queuedDocs, uri)
	}
	return refs
}

// drainCurrentLocked returns the documents queued for key that entry's start
// has not yet named in lsp:reconnect, and records them as asked of entry, but
// only while entry is still the key's server and an emitter is wired to deliver
// lsp:reconnect. A restart, crash or close that removed it since leaves them to
// the start of the server that replaces it. The documents stay queued until
// their replays register them. Callers hold m.mu.
func (m *Manager) drainCurrentLocked(key serverKey, entry *serverEntry) []string {
	if m.emitter == nil || m.servers[key] != entry {
		return nil
	}
	var documents []string
	for uri, q := range m.queuedDocs {
		if q.key == key && q.refs > 0 && q.askedOf != entry {
			q.askedOf = entry
			q.replays++
			documents = append(documents, uri)
		}
	}
	return documents
}

// emitReconnect emits lsp:reconnect so the frontend re-sends didOpen for
// documents; it is a no-op when there are none. Called without m.mu held.
func (m *Manager) emitReconnect(key serverKey, documents []string) {
	if len(documents) == 0 || m.emitter == nil {
		return
	}
	m.emitter("lsp:reconnect", map[string]any{
		"family":    key.family,
		"workspace": key.workspace,
		"documents": documents,
	})
}

// serverStart is a server start in flight.
type serverStart struct {
	config   *ServerConfig
	lifetime context.Context // of the workspace it is for
	gen      uint64          // generation of its statuses; guarded by Manager.mu
	done     chan struct{}   // closed once the key has a server or the start failed
	err      error           // why it failed, set before done closes
}

// startServer returns key's server, starting it if it is not up. While another
// start of the key is in flight it waits for that one instead. lifetime is the
// context of the workspace the server is for; the start ends with it.
func (m *Manager) startServer(ctx, lifetime context.Context, key serverKey, config *ServerConfig) (*serverEntry, error) {
	m.mu.Lock()
	for {
		if err := lifetime.Err(); err != nil {
			m.mu.Unlock()
			return nil, err
		}
		if entry, ok := m.servers[key]; ok {
			m.mu.Unlock()
			return entry, nil
		}
		other := m.starting[key]
		if other == nil || other.lifetime.Err() != nil {
			break // none, or one for a workspace that is gone
		}
		if other.gen != m.statusGen[key] {
			// A Retry, say, has reported itself since other did. Whoever waits
			// here reports nothing more, so other's outcome has to replace it.
			other.gen = m.nextStatusGenLocked(key)
		}
		m.mu.Unlock()
		select {
		case <-other.done:
			// The same start would fail again, and a server that hangs takes
			// its whole timeout to fail: each waiting file in turn would add
			// another.
			if other.err != nil && reflect.DeepEqual(other.config, config) {
				return nil, other.err
			}
		case <-other.lifetime.Done():
		case <-ctx.Done():
			return nil, ctx.Err()
		}
		// Look again rather than take the other start's server: that one may
		// have crashed or been stopped since.
		m.mu.Lock()
	}
	if m.starting == nil {
		m.starting = make(map[serverKey]*serverStart)
	}
	start := &serverStart{config: config, lifetime: lifetime, gen: m.nextStatusGenLocked(key), done: make(chan struct{})}
	m.starting[key] = start
	gen := start.gen
	m.mu.Unlock()

	m.emitStatusGen(gen, key.family, key.workspace, "starting", "", config.Command)
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	defer context.AfterFunc(lifetime, cancel)()
	return m.launchServer(ctx, key, start)
}

// failStart ends start with err and reports message as key's status, or that
// the server is stopped if its workspace is gone.
func (m *Manager) failStart(key serverKey, start *serverStart, err error, message string) {
	state := "error"
	if start.lifetime.Err() != nil {
		state, message = "stopped", ""
	}
	m.mu.Lock()
	start.err = err
	gen := start.gen
	m.endStartLocked(key, start)
	m.mu.Unlock()
	m.emitStatusGen(gen, key.family, key.workspace, state, message, start.config.Command)
}

// endStartLocked lets the starts waiting for start go on. Callers hold m.mu.
func (m *Manager) endStartLocked(key serverKey, start *serverStart) {
	if m.starting[key] == start { // not one for the workspace opened since
		delete(m.starting, key)
	}
	close(start.done)
}

// launchServer launches a new language server process and initializes it. It
// ends start before it returns; if it registers the server, under the same lock.
func (m *Manager) launchServer(ctx context.Context, key serverKey, start *serverStart) (*serverEntry, error) {
	config := start.config
	transport, err := NewStdioTransport(config.Command, config.Dir, config.Args...)
	if err != nil {
		failure := fmt.Errorf("start server %s: %w", config.Command, err)
		m.failStart(key, start, failure, err.Error())
		return nil, failure
	}

	entry := &serverEntry{
		config:   config,
		openDocs: make(map[string]*docState),
	}

	client := NewClient(transport, func(method string, params json.RawMessage) {
		m.handleNotification(key, method, params)
	})
	entry.client = client
	client.SetServerRequestHandler(m.serverRequestHandler(key))

	rootURI, err := FileToURI(key.workspace)
	if err != nil {
		_ = transport.Close()
		failure := fmt.Errorf("invalid workspace path %q: %w", key.workspace, err)
		m.failStart(key, start, failure, err.Error())
		return nil, failure
	}
	if err := client.Initialize(ctx, rootURI, config.InitOptions); err != nil {
		// Close waits for the child process and stderr copier so diagnostics are complete.
		_ = transport.Close()
		errMsg := err.Error()
		if stderr := transport.Stderr(); stderr != "" {
			errMsg = fmt.Sprintf("%s (server stderr: %s)", errMsg, strings.TrimSpace(stderr))
		}
		failure := fmt.Errorf("initialize %s: %s", config.Command, errMsg)
		m.failStart(key, start, failure, errMsg)
		return nil, failure
	}

	m.mu.Lock()
	if m.stopped || start.lifetime.Err() != nil {
		gen := start.gen
		start.err = fmt.Errorf("server start abandoned for %s/%s: workspace changed or manager stopped", key.family, key.workspace)
		m.endStartLocked(key, start)
		m.mu.Unlock()
		shutCtx, cancel := context.WithTimeout(context.Background(), serverShutdownTimeout)
		defer cancel()
		m.doShutdown(shutCtx, key, entry, gen)
		return nil, start.err
	}
	m.endStartLocked(key, start)
	m.servers[key] = entry
	m.nextStatusGenLocked(key)
	m.mu.Unlock()

	m.emitStatusFor(entry, 0, key.family, key.workspace, "ready", "", config.Command)

	// Monitor for unexpected server exit
	go m.monitorServer(key, entry, start.lifetime)

	return entry, nil
}

// shutdownServerIfEmpty shuts down entry only if it is still the key's server,
// has no open documents, and no other document needs it (see awaitedLocked).
// It runs wherever a server can turn out unused: after a last close, after a
// start (see finishStart), and when a queued document moves to another root.
// The checks guard against a concurrent DidOpen that reopened a document
// between the caller's unlock and this call, and against a restart or crash
// that replaced entry meanwhile: the replacement starts empty while its
// replays are in flight, and stopping it would leave them unanswered.
func (m *Manager) shutdownServerIfEmpty(key serverKey, entry *serverEntry) {
	m.mu.Lock()
	if m.servers[key] != entry || entry.stopping || len(entry.openDocs) > 0 || m.awaitedLocked(key) {
		m.mu.Unlock()
		return
	}
	entry.stopping = true
	delete(m.servers, key)
	gen := m.nextStatusGenLocked(key)
	m.mu.Unlock()

	ctx, cancel := context.WithTimeout(context.Background(), serverShutdownTimeout)
	defer cancel()
	m.doShutdown(ctx, key, entry, gen)
}

// shutdownServer unconditionally shuts down a server.
// Used by ShutdownAll and workspace switching.
func (m *Manager) shutdownServer(ctx context.Context, key serverKey) {
	m.mu.Lock()
	entry, ok := m.servers[key]
	if !ok {
		m.mu.Unlock()
		return
	}
	if entry.stopping {
		m.mu.Unlock()
		return
	}
	entry.stopping = true
	delete(m.servers, key)
	gen := m.nextStatusGenLocked(key)
	m.mu.Unlock()

	m.doShutdown(ctx, key, entry, gen)
}

// doShutdown performs the actual client shutdown and emits status events.
func (m *Manager) doShutdown(ctx context.Context, key serverKey, entry *serverEntry, gen uint64) {

	m.emitStatusGen(gen, key.family, key.workspace, "stopping", "", entry.config.Command)

	if err := entry.client.Shutdown(ctx); err != nil {
		log.Printf("lsp: shutdown %s/%s failed: %v", key.family, key.workspace, err)
	}

	m.emitStatusGen(gen, key.family, key.workspace, "stopped", "", entry.config.Command)
}

// monitorServer watches for unexpected server process exit and attempts restart.
func (m *Manager) monitorServer(key serverKey, entry *serverEntry, lifetime context.Context) {
	if lifetime == nil {
		lifetime = context.Background()
	}
	<-entry.client.Done()

	m.mu.Lock()
	current, ok := m.servers[key]
	if !ok || current != entry || entry.stopping {
		m.mu.Unlock()
		return
	}

	// Server crashed — check backoff
	entry.crashCount++
	entry.lastCrash = time.Now()
	config := entry.config
	crashCount := entry.crashCount
	lastCrash := entry.lastCrash

	// Queue the open documents rather than replaying a list taken now: a
	// document closed during the backoff leaves the queue, and one reopened
	// during it is registered by its own DidOpen, which drains the queue.
	// After giving up, they wait for a Retry or the next open.
	for uri, ds := range entry.openDocs {
		m.queueDocLocked(key, uri, ds.refCount)
	}

	if crashCount > maxCrashRetries {
		delete(m.servers, key)
		gen := m.nextStatusGenLocked(key)
		m.mu.Unlock()
		m.emitStatusGen(gen, key.family, key.workspace, "error",
			fmt.Sprintf("server crashed %d times, giving up", crashCount), config.Command)
		m.emitError(key.family, key.workspace,
			fmt.Sprintf("Language server for %s crashed repeatedly. Check that %s is installed correctly.",
				key.family, config.Command))
		return
	}

	// Calculate backoff: 1s, 2s, 4s, 8s, 16s, capped at 30s
	backoff := time.Second * time.Duration(1<<(crashCount-1))
	if backoff > maxCrashBackoff {
		backoff = maxCrashBackoff
	}

	delete(m.servers, key)
	gen := m.nextStatusGenLocked(key)
	m.mu.Unlock()

	log.Printf("lsp: %s server crashed (attempt %d), restarting in %v", key.family, crashCount, backoff)
	m.emitStatusGen(gen, key.family, key.workspace, "error",
		fmt.Sprintf("server crashed, restarting in %v (attempt %d/%d)", backoff, crashCount, maxCrashRetries), config.Command)

	timer := time.NewTimer(backoff)
	select {
	case <-timer.C:
	case <-lifetime.Done():
		timer.Stop()
		log.Printf("lsp: skipping %s restart — manager stopped or workspace changed", key.family)
		return
	}

	// After backoff, verify this server's workspace session is still active.
	// Checking lifetime (not just workspaceRoot containment) ensures a switch
	// to a nested folder or away-and-back during backoff cannot resurrect a
	// server with the previous session's config or crashCount.
	m.mu.Lock()
	if m.stopped || lifetime.Err() != nil || !pathContains(m.workspaceRoot, key.workspace) {
		m.mu.Unlock()
		log.Printf("lsp: skipping %s restart — manager stopped or workspace changed", key.family)
		return
	}
	m.mu.Unlock()

	// Restart
	ctx, cancel := context.WithTimeout(context.Background(), crashRestartTimeout)
	defer cancel()

	newEntry, err := m.startServer(ctx, lifetime, key, config)
	if err != nil {
		// The documents stay queued for the next start of the key's server.
		log.Printf("lsp: restart %s failed: %v", key.family, err)
		return
	}

	// Carry over crash count (never downgrade a newer entry's count)
	m.mu.Lock()
	if crashCount > newEntry.crashCount {
		newEntry.crashCount = crashCount
		newEntry.lastCrash = lastCrash
	}
	m.mu.Unlock()

	// lsp:reconnect makes the frontend re-send document content.
	// Do NOT re-open documents with empty content — let the frontend handle it.
	m.finishStart(key, newEntry)
}

// serverForPath finds the server entry responsible for the given file path.
// For TypeScript-family files the lookup is keyed by the detected project
// root, so nested packages route to their own server instance.
//
// Hot-path callers (DidChange/DidSave/Hover/Definition/Complete) call this
// per keystroke or per request; it MUST avoid filesystem I/O. The cache
// populated by DidOpen makes the common case a single map lookup. The
// fallback resolution path runs only for unopened documents, which the
// existing API contract treats as no-ops anyway.
func (m *Manager) serverForPath(path string) (*serverEntry, string, serverKey) {
	ext := filepath.Ext(path)
	family := m.registry.FamilyForExtension(ext)
	if family == "" {
		return nil, "", serverKey{}
	}

	uri, err := FileToURI(path)
	if err != nil {
		return nil, "", serverKey{}
	}

	m.mu.Lock()
	if key, cached := m.docKeys[uri]; cached {
		entry, ok := m.servers[key]
		if !ok {
			// Server was torn down out from under the cache — clean up.
			delete(m.docKeys, uri)
			m.mu.Unlock()
			return nil, "", key
		}
		m.mu.Unlock()
		return entry, uri, key
	}
	m.mu.Unlock()

	// Fallback for documents that were never DidOpen'd through this manager.
	// Existing callers (DidChange/DidSave/Hover/etc.) already treat a nil
	// entry as a silent no-op, so this branch effectively just preserves
	// "unknown document → no server" semantics rather than crashing.
	workspace, rerr := m.projectRootForPath(family, path)
	if rerr != nil {
		return nil, "", serverKey{}
	}

	m.mu.Lock()
	defer m.mu.Unlock()
	key := serverKey{family: family, workspace: workspace}
	entry, ok := m.servers[key]
	if !ok {
		return nil, "", key
	}
	return entry, uri, key
}

// projectRootForPath returns the workspace key for the given file path.
// For language families with project markers this is the nearest project root
// found by upward walk, bounded by the active workspace. Families without
// marker detection return the active workspace root unchanged.
//
// Must be called WITHOUT the manager lock held — it performs filesystem
// stat calls during marker probing.
//
// Returns errNoWorkspaceRoot if SetWorkspaceRoot has not been called, or
// ErrPathOutsideWorkspace (wrapped via ResolveProjectRoot) if the file is
// outside the active workspace.
func (m *Manager) projectRootForPath(family, path string) (string, error) {
	m.mu.Lock()
	workspace := m.workspaceRoot
	m.mu.Unlock()

	if workspace == "" {
		return "", errNoWorkspaceRoot
	}

	markers := projectRootMarkers(family)
	if len(markers) == 0 {
		return workspace, nil
	}
	return ResolveProjectRoot(path, workspace, markers, projectRootSkipDirs(family))
}

// projectRootMarkers returns the marker filenames used to detect a project
// root for the given language family. Returning an empty slice means root
// detection is disabled for the family and callers should use the active
// workspace root directly.
func projectRootMarkers(family string) []string {
	switch family {
	case "typescript":
		return []string{"tsconfig.json", "jsconfig.json", "package.json"}
	case "go":
		return []string{"go.mod"}
	case "python":
		return []string{"pyproject.toml", "requirements.txt", "setup.py"}
	case "rust":
		return []string{"Cargo.toml"}
	}
	return nil
}

// projectRootSkipDirs returns directory segments whose marker matches must
// be ignored during project-root resolution for the given family.
//
// For TypeScript this returns ["node_modules"] so that navigating into a
// dependency (e.g. via go-to-definition) does NOT spawn a per-dependency
// LSP server rooted at node_modules/<dep>/package.json. Instead the walk
// continues through node_modules until it finds the consuming package's
// project root above.
func projectRootSkipDirs(family string) []string {
	switch family {
	case "typescript":
		return []string{"node_modules"}
	}
	return nil
}

func (m *Manager) logRequestFailure(key serverKey, method string, err error) {
	log.Printf("lsp: request failed method=%s family=%s workspace=%q error=%v", method, key.family, key.workspace, err)
}

func defaultServerCommand(family string) string {
	switch family {
	case "typescript":
		return "typescript-language-server"
	case "go":
		return "gopls"
	case "python":
		return "pyright-langserver"
	case "rust":
		return "rust-analyzer"
	default:
		return ""
	}
}

// handleNotification processes server notifications and emits events.
func (m *Manager) handleNotification(key serverKey, method string, params json.RawMessage) {
	switch method {
	case "textDocument/publishDiagnostics":
		if m.emitter == nil {
			return
		}
		// Drop stale diagnostics: if the server sends diagnostics with a version
		// older than what we've tracked, the frontend has already moved past them.
		var diagParams PublishDiagnosticsParams
		if err := json.Unmarshal(params, &diagParams); err != nil {
			log.Printf("lsp: failed to parse diagnostics: %v", err)
			return
		}

		m.mu.Lock()
		if m.stopped || !pathContains(m.workspaceRoot, key.workspace) {
			m.mu.Unlock()
			return
		}
		m.mu.Unlock()

		if diagParams.Version > 0 {
			m.mu.Lock()
			entry, ok := m.servers[key]
			if ok {
				if ds, docOk := entry.openDocs[diagParams.URI]; docOk && diagParams.Version < ds.version {
					m.mu.Unlock()
					return // stale diagnostics — drop
				}
			}
			m.mu.Unlock()
		}
		// Wrap diagnostics with workspace context so the frontend can
		// filter stale events after workspace switches.
		m.emitter("lsp:diagnostics", map[string]any{
			"workspace":   key.workspace,
			"uri":         diagParams.URI,
			"version":     diagParams.Version,
			"diagnostics": diagParams.Diagnostics,
		})
	}
}

// serverRequestHandler returns a ServerRequestHandler bound to a server key.
// It answers workspace/configuration via the configProvider and declines all
// other server-to-client methods (the client then replies -32601).
func (m *Manager) serverRequestHandler(key serverKey) ServerRequestHandler {
	return func(method string, params json.RawMessage) (any, bool, *JSONRPCError) {
		if method != "workspace/configuration" {
			return nil, false, nil
		}
		var cfgParams ConfigurationParams
		if err := json.Unmarshal(params, &cfgParams); err != nil {
			return nil, true, &JSONRPCError{Code: -32602, Message: "invalid workspace/configuration params: " + err.Error()}
		}
		return m.configProvider.Configuration(key.family, key.workspace, cfgParams.Items), true, nil
	}
}

// nextStatusGenLocked advances and returns key's unregistered-status
// generation. Callers hold m.mu.
func (m *Manager) nextStatusGenLocked(key serverKey) uint64 {
	if m.statusGen == nil {
		m.statusGen = make(map[serverKey]uint64)
	}
	m.statusGen[key]++
	return m.statusGen[key]
}

// nextStatusGen advances and returns key's unregistered-status generation.
func (m *Manager) nextStatusGen(key serverKey) uint64 {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.nextStatusGenLocked(key)
}

// emitStatus emits an lsp:status event about a server that is not registered
// for the key, claiming a fresh status generation for it. See emitStatusFor.
func (m *Manager) emitStatus(family, workspace, state, errMsg string, command ...string) {
	gen := m.nextStatusGen(serverKey{family: family, workspace: workspace})
	m.emitStatusGen(gen, family, workspace, state, errMsg, command...)
}

// emitStatusGen emits an lsp:status event about a server that is not registered
// for the key, gated on gen still being the key's latest unregistered-status
// generation. See emitStatusFor.
func (m *Manager) emitStatusGen(gen uint64, family, workspace, state, errMsg string, command ...string) {
	m.emitStatusFor(nil, gen, family, workspace, state, errMsg, command...)
}

// emitStatusFor emits an lsp:status event about entry, the key's registered
// server, or, with entry nil, about one that is not registered at generation
// gen. It drops the event unless entry is the server registered for the key,
// or, for entry nil, no server is registered and gen is still the key's latest
// status generation: a restart, crash, slow shutdown, or concurrent start can
// leave a removed or losing server's status in flight, and one landing after a
// newer server's ready or a newer start's error leaves the editor on the wrong
// state, as a removed server's late ready would announce a server that no
// longer runs. statusMu makes the check and the emit one step, so a server
// registered after the check emits its ready after this event.
//
// Must NOT be called while m.mu is held (enrichPythonSetup performs filesystem
// detection for the Python family).
func (m *Manager) emitStatusFor(entry *serverEntry, gen uint64, family, workspace, state, errMsg string, command ...string) {
	if m.emitter == nil {
		return
	}
	status := ServerStatus{
		Family:    family,
		Workspace: workspace,
		State:     state,
		Error:     errMsg,
	}
	if len(command) > 0 {
		status.Command = command[0]
	}
	if state == "ready" && entry != nil {
		status.CompletionTriggerCharacters = completionTriggerChars(entry)
	}
	m.enrichPythonSetup(&status)
	m.emitCurrentStatus(serverKey{family: family, workspace: workspace}, entry, gen, status)
}

// emitCurrentStatus sends status unless entry is not the server registered for
// key, or, for entry nil, a server is registered or gen has been superseded by
// a newer lifecycle transition. See emitStatusFor. The emitter runs under
// statusMu, so it must not call back into the manager synchronously; the Wails
// emitter queues delivery and returns.
func (m *Manager) emitCurrentStatus(key serverKey, entry *serverEntry, gen uint64, status ServerStatus) {
	if m.emitter == nil {
		return
	}
	m.statusMu.Lock()
	defer m.statusMu.Unlock()
	m.mu.Lock()
	current := m.servers[key]
	currentGen := m.statusGen[key]
	m.mu.Unlock()
	if current != entry {
		return
	}
	if entry == nil && gen != currentGen {
		return
	}
	m.emitter("lsp:status", status)
}

// enrichPythonSetup populates typed setup-status fields for the Python family
// so the frontend can render an actionable card instead of a raw error string.
// Other families are left untouched.
func (m *Manager) enrichPythonSetup(status *ServerStatus) {
	if status.Family != "python" {
		return
	}

	switch status.State {
	case "error":
		status.ProjectRoot = status.Workspace
		errLower := strings.ToLower(status.Error)
		cmdBase := strings.ToLower(filepath.Base(status.Command))
		if cmdBase != "" && strings.Contains(errLower, cmdBase) && strings.Contains(errLower, "not found") {
			status.SetupState = "missing_server"
			status.DetailCode = "server_not_found"
		} else {
			status.SetupState = "retryable"
			status.DetailCode = "server_start_failed"
			status.Action = "retry"
		}
	case "ready":
		status.ProjectRoot = status.Workspace
		env := pythonEnvFromProvider(m.configProvider, status.Workspace)
		status.InterpreterPath = env.InterpreterPath
		status.ExtraPaths = env.ExtraPaths
		status.PythonVersion = env.PythonVersion
		switch {
		case env.InterpreterPath == "":
			status.ConfigSource = "none"
		case env.Source == "override":
			status.ConfigSource = "override"
		default:
			status.ConfigSource = "detected"
		}
		switch {
		case len(env.Diagnostics) > 0:
			status.SetupState = "misconfigured_env"
			status.DetailCode = "venv_without_interpreter"
			status.Action = "select_interpreter"
		case env.Source == "none" || env.InterpreterPath == "":
			status.SetupState = "missing_interpreter"
			status.DetailCode = "no_interpreter"
			status.Action = "create_venv"
		case env.Confidence == "low":
			status.SetupState = "config_degraded"
			status.DetailCode = "system_fallback"
			status.Action = "select_interpreter"
		default:
			status.SetupState = "ready"
		}
	}
}

// emitError emits an lsp:error event with a user-facing message.
func (m *Manager) emitError(family, workspace, message string) {
	if m.emitter == nil {
		return
	}
	m.emitter("lsp:error", map[string]string{
		"family":    family,
		"workspace": workspace,
		"message":   message,
	})
}

// completionTriggerChars extracts trigger characters from a server's completion capabilities.
func completionTriggerChars(entry *serverEntry) []string {
	raw := entry.client.ServerCapabilities().CompletionProvider
	if len(raw) == 0 {
		return nil
	}
	var opts CompletionProviderOptions
	if err := json.Unmarshal(raw, &opts); err != nil {
		return nil
	}
	return opts.TriggerCharacters
}

func documentSymbolSupported(raw json.RawMessage) bool {
	if len(raw) == 0 {
		return false
	}
	var enabled bool
	if err := json.Unmarshal(raw, &enabled); err == nil {
		return enabled
	}
	return true
}
