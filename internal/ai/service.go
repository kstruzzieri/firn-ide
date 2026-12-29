package ai

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"firn/internal/filesystem"
	"firn/internal/workspace"
	agenttools "github.com/kstruzzieri/go-llm/agent/tools"
	"github.com/kstruzzieri/go-llm/config"
	"github.com/kstruzzieri/go-llm/fingerprint"
	"github.com/kstruzzieri/go-llm/golem"

	"github.com/google/uuid"
)

// consentChallengeTTL bounds how long an issued consent challenge stays
// retryable.
const consentChallengeTTL = 10 * time.Minute

// maxAssistantOutputBytes caps the cumulative decoded message.delta text for
// one run (about 32k output tokens) so the frontend's terminal Markdown parse
// stays bounded. This is a per-run text ceiling; Golem's own 128 KiB limit is
// per-event over the whole event JSON, a different (coincidentally equal) unit.
const maxAssistantOutputBytes = 128 << 10

// EventGolemStatusChanged is the payload-free event telling the frontend to
// re-read Golem status. The Wails binding layer emits it as well — on a policy
// manifest reload — so it is exported to keep the two emitters from drifting
// apart silently, which would just stop the UI refreshing without failing.
const EventGolemStatusChanged = "golem:status-changed"

// Host event names emitted through the Wails emit callback.
const (
	eventGolemEvent     = "golem:event"
	eventGolemRunStatus = "golem:run-status"
)

// errServiceClosing marks operations rejected because shutdown began. It is
// deliberately not a public sentinel: SanitizeError collapses it to the
// generic catch-all.
var errServiceClosing = errors.New("golem service is closing")

// runnerFactory is the injection seam for runner construction.
type runnerFactory func(
	context.Context,
	string,
	providerTarget,
	agenttools.ScopeGuard,
	sessionStore,
) (Runner, error)

// convState is the explicit conversation admission state.
type convState string

const (
	stateIdle           convState = "idle"
	statePendingConsent convState = "pending-consent"
	stateStarting       convState = "starting"
	stateRunning        convState = "running"
	stateCanceling      convState = "canceling"
)

// runnerRecord wraps one live Runner with an idempotent close so retirement,
// terminal cleanup, admission rollback, and Close share a single ownership
// path.
type runnerRecord struct {
	runner       Runner
	toolRoot     string
	rootIdentity fs.FileInfo
	keyDigest    [32]byte
	closeOnce    sync.Once
	closeErr     error
}

func (r *runnerRecord) close() error {
	r.closeOnce.Do(func() { r.closeErr = r.runner.Close() })
	return r.closeErr
}

// activeRun is one registered live run. identity/workspaceLabel/cancel/runner/
// conv are immutable after registration; state is guarded by lifecycleMu.
type activeRun struct {
	identity       RunIdentity
	workspaceLabel string
	state          string // running | canceling; guarded by Service.lifecycleMu
	cancel         context.CancelFunc
	runner         *runnerRecord
	conv           *conversationRecord
}

// conversationRecord tracks one deterministic conversation for process life.
//
// Invariant (1:1 conversation -> runner): at most one live runner exists per
// conversation ID. Retirement closes an idle runner immediately and only
// stale-marks a busy one; terminal cleanup then closes the stale-marked
// runner under mu BEFORE the conversation returns to idle, so a re-create for
// the same ID can only follow full quiescence of its predecessor.
type conversationRecord struct {
	id string

	mu                sync.Mutex // admission mutex; guards everything below
	state             convState
	challenge         *ConsentChallenge
	runner            *runnerRecord
	runnerEpoch       uint64
	runnerConfigEpoch uint64 // configEpoch the cached runner was built from
	runnerStale       bool   // retired incarnation's runner; close at terminal cleanup
	active            *activeRun
}

// serviceBinding is one repository incarnation as the Service tracks it.
type serviceBinding struct {
	identity RepositoryIdentity
	repoRoot string
	policy   *ScopePolicy
}

// loadedSnapshot is the process-wide effective configuration: one load
// outcome shared by settings, Status, and StartTurn. Backend-only, never
// serialized. Pointer and configEpoch are guarded by Service.snapshotMu.
type loadedSnapshot struct {
	// loaded is the load outcome itself, kept so capability evidence is
	// explained on every read without reloading the file (#459, decision
	// Q6). Its config holds only env and file keys (a keychain key is never
	// in it); it never leaves the backend.
	loaded loadedAgentConfig
	// projection is the config-only projection: its origin and provider
	// names. What Settings returns is liveProjection, with evidence.
	projection    SettingsProjection
	target        *providerTarget // selected agent destination; nil when unresolvable. The capability floor is checked per send (resolveTargetLocked)
	targetErr     error           // config loaded but agent destination unresolvable
	loadErr       error           // discovery/load failed (sentinel-wrapped)
	lexicalPath   string          // backend-only; Phase 3 apply verification
	canonicalPath string          // backend-only; per-binding protection input
	epoch         uint64          // configEpoch; monotonic per process
	credRows      []credentialRow // store metadata for the projected providers and the agent's; no key bytes
	agentAccount  string          // store account for the active openai-compat agent, if store-eligible
}

// Service is the consent-gated asynchronous run lifecycle for Golem chat.
//
// Lock order: bindingGate -> conversation admission mutex -> snapshotMu;
// lifecycleMu as before (taken alone or last, never held while acquiring the
// others); snapshotMu wraps only the credential cache's mutex, which is a leaf
// (taken under any of these, never wrapping another lock). No credential-store
// call (Probe/Get/Set/Delete) runs while bindingGate, a conversation's mutex,
// snapshotMu, challengeMu or lifecycleMu is held.
type Service struct {
	fs        filesystem.FileSystem
	emit      func(string, any)
	bindings  *Bindings
	consent   *ConsentStore
	sessions  *MemorySessionStore
	approvals *ApprovalBroker // lifecycle only, always nil in Inspect

	baseCtx     context.Context
	baseCancel  context.CancelFunc
	storeCtx    context.Context
	storeCancel context.CancelFunc
	credStore   CredentialStore
	creds       *credentialCache
	// Only explicit listing, naming and check actions write evidence.
	evidence         *evidenceStore
	listingTransport func() *http.Transport
	listingCancel    context.CancelFunc // held under bindingGate during an explicit listing or check
	checks           map[string]pendingCheck
	checkToken       string

	lifecycleMu   sync.Mutex
	sandbox       *sandboxAttempt // host-only, protected by lifecycleMu
	checkSandbox  func(context.Context) string
	closing       bool
	active        map[string]*activeRun          // run ID -> registered run
	conversations map[string]*conversationRecord // conversation ID -> record
	binding       *serviceBinding                // current incarnation; swapped under bindingGate write
	degraded      error                          // consent degradation cause

	bindingGate sync.RWMutex
	// generations counts commit generations holding a StagedScope (#610). It
	// rises under bindingGate's read side, so a writer that reads zero knows
	// none can start until it releases; it falls in the scope's Release.
	generations atomic.Int64
	// applying is true while writeSettings is executing its unlocked OS
	// credential-store window. Set and cleared only while holding bindingGate's
	// write side; read under bindingGate's read side in admit and stagedPolicy
	// so no turn or generation can race with Apply's relock and retirement.
	applying atomic.Bool
	// lookupSkippedForApply, nil outside tests, runs when ensureAgentCredential
	// returns early because applying is set.
	lookupSkippedForApply func()
	// applyStoreCtx bounds the store calls of every Apply that starts now, its
	// probe and post-save refresh included. CancelApplyStoreWait cancels it
	// with applyStoreCancel and leaves it cancelled, so an Apply that starts
	// while a close is pending waits on nothing; ResumeApplyStoreWait installs
	// a fresh pair once the close is cancelled. Both are guarded by
	// lifecycleMu.
	applyStoreCtx    context.Context
	applyStoreCancel context.CancelFunc
	// challengeMu guards pendingApplies exclusively. It is a LEAF: Call 1
	// installs while holding bindingGate, so the only nesting is
	// bindingGate -> challengeMu, and CancelSettingsApply takes it ALONE
	// (Amendment 9) so a cancel can never queue behind a running turn.
	challengeMu    sync.Mutex
	pendingApplies map[string]*settingsChallengeRecord
	// snapshotMu guards snapshot and configEpoch exclusively. Lock order:
	// bindingGate -> conv.mu -> snapshotMu; snapshotMu is also taken alone and
	// never held while acquiring any other Service lock but the credential
	// cache's leaf mutex.
	snapshotMu  sync.Mutex
	snapshot    *loadedSnapshot
	configEpoch uint64
	wg          sync.WaitGroup
	closeOnce   sync.Once
	closeDone   chan struct{}
	closeErr    error // published before closeDone closes
	// runClaims is process-lifetime global UUID ownership/tombstones. One
	// entry per admitted turn, never reclaimed (a deleted claim would let a
	// tombstoned run UUID be replayed): ~100 bytes/turn, so a multi-day
	// session with 10k turns costs ~1 MB.
	runClaims map[string]RunIdentity

	loadConfig func() (loadedAgentConfig, error)
	newRunner  runnerFactory
	now        func() time.Time
	newID      func() string
	// userAgent is the HTTP identity commit generation's provider sends, as
	// newRunner's does.
	userAgent string
}

// NewService constructs the Service with its production collaborators.
// Package-local tests replace only the four function fields. userAgent is the
// HTTP identity an openai-compat chat runner's provider sends; empty keeps
// go-llm's. An ollama runner sends none of its own: go-llm's Ollama client has
// no User-Agent option.
//
// ctx must outlive the Service: its cancellation is NOT observed as shutdown.
// Only Close sets `closing` and cancels the derived baseCtx, so a caller ctx
// cancelled without Close leaves every subsequent run context born cancelled
// while Status still reports Available.
func NewService(ctx context.Context, fs filesystem.FileSystem, consentPath string, emit func(string, any), userAgent string) *Service {
	if emit == nil {
		emit = func(string, any) {}
	}
	baseCtx, baseCancel := context.WithCancel(ctx)
	storeCtx, storeCancel := context.WithCancel(ctx)
	newRunner := func(ctx context.Context, root string, target providerTarget,
		guard agenttools.ScopeGuard, sessions sessionStore) (Runner, error) {
		return NewGolemRunner(ctx, root, target, guard, sessions, userAgent)
	}
	s := &Service{
		fs:               fs,
		emit:             emit,
		bindings:         NewBindings(fs),
		sessions:         NewMemorySessionStore(), // the one store every runner shares
		baseCtx:          baseCtx,
		checkSandbox:     checkNativeSandbox,
		baseCancel:       baseCancel,
		storeCtx:         storeCtx,
		storeCancel:      storeCancel,
		credStore:        newPlatformCredentialStore(),
		creds:            newCredentialCache(),
		evidence:         newEvidenceStore(os.Getenv),
		listingTransport: baseTransport,
		active:           make(map[string]*activeRun),
		conversations:    make(map[string]*conversationRecord),
		closeDone:        make(chan struct{}),
		runClaims:        make(map[string]RunIdentity),
		pendingApplies:   make(map[string]*settingsChallengeRecord),
		loadConfig:       loadDefaultAgentConfig,
		newRunner:        newRunner,
		now:              time.Now,
		newID:            uuid.NewString,
		userAgent:        userAgent,
	}
	s.applyStoreCtx, s.applyStoreCancel = context.WithCancel(storeCtx)
	consent, err := OpenConsentStore(fs, consentPath)
	s.consent = consent
	s.degraded = err // nil when the store opened cleanly; Remote stays blocked otherwise
	return s
}

// SetCredentialStore is a test hook that keeps cross-package tests off the
// host OS credential store. It replaces the credential cache too, so it must be
// called before the first Settings, StartTurn or StagedScope.
func (s *Service) SetCredentialStore(store CredentialStore) {
	if store == nil {
		return
	}
	s.bindingGate.Lock()
	defer s.bindingGate.Unlock()
	s.credStore = store
	s.creds = newCredentialCache()
}

// publicErr host-logs the raw cause under the calling operation's label and
// returns only its fixed public projection; no raw error text ever crosses the
// Wails boundary. op distinguishes otherwise identically shaped log lines
// ("bind", "turn", "cancel", "shutdown").
func (s *Service) publicErr(op string, err error) error {
	pe := SanitizeError(err)
	log.Printf("ai: golem %s %s: %v", op, pe.Code, err)
	return pe
}

// isClosing is the lifecycle-only fast check shared by the entry points that
// reject or no-op once shutdown began.
func (s *Service) isClosing() bool {
	s.lifecycleMu.Lock()
	defer s.lifecycleMu.Unlock()
	return s.closing
}

func (s *Service) currentBinding() *serviceBinding {
	s.lifecycleMu.Lock()
	defer s.lifecycleMu.Unlock()
	return s.binding
}

func (s *Service) setBinding(b *serviceBinding) {
	s.lifecycleMu.Lock()
	s.binding = b
	s.lifecycleMu.Unlock()
}

// snapshotOrBuild returns the effective snapshot, building one when absent.
// Building performs config file I/O under snapshotMu only.
func (s *Service) snapshotOrBuild() *loadedSnapshot {
	s.snapshotMu.Lock()
	defer s.snapshotMu.Unlock()
	if s.snapshot == nil {
		s.snapshot = s.buildSnapshotLocked()
	}
	return s.snapshot
}

// buildSnapshotLocked loads the config once and derives projection + run
// target from that single outcome. The loaded config is retained, backend
// only, so capability evidence is explained on each read (#459): it holds env
// and file keys only, never a keychain key. Caller holds snapshotMu.
func (s *Service) buildSnapshotLocked() *loadedSnapshot {
	loaded, err := s.loadConfig()
	s.configEpoch++
	sn := &loadedSnapshot{
		loaded:        loaded,
		projection:    buildSettingsProjection(loaded, err, capabilityEvidence{}),
		loadErr:       err,
		lexicalPath:   loaded.LexicalPath,
		canonicalPath: loaded.SourcePath,
		epoch:         s.configEpoch,
	}
	if err == nil {
		sn.credRows = buildCredentialRows(loaded)
		target, terr := resolveAgentDestination(loaded.Config)
		if terr != nil {
			sn.targetErr = terr
		} else {
			sn.target = &target
			if target.apiFormat == "openai-compat" {
				for _, row := range sn.credRows {
					if row.Provider == target.destination.Provider && row.StoreEligible {
						sn.agentAccount = row.Account
						break
					}
				}
			}
		}
		// Every refresh looks up each row, so keep only the providers the
		// projection shows and the agent's: one over the projection's bounds
		// shows none and must not cost a store call per provider. The
		// projection shows sanitized names.
		shown := make(map[string]bool, len(sn.projection.Providers))
		for _, p := range sn.projection.Providers {
			shown[p.Name] = true
		}
		sn.credRows = slices.DeleteFunc(sn.credRows, func(r credentialRow) bool {
			return !shown[sanitizeIdentifier(r.Provider)] && (sn.agentAccount == "" || r.Account != sn.agentAccount)
		})
	}
	s.creds.setAgent(sn.agentAccount)
	return sn
}

func (s *Service) conversationFor(id string) *conversationRecord {
	s.lifecycleMu.Lock()
	defer s.lifecycleMu.Unlock()
	conv, ok := s.conversations[id]
	if !ok {
		conv = &conversationRecord{id: id, state: stateIdle}
		s.conversations[id] = conv
	}
	return conv
}

func (s *Service) conversationsSnapshot() []*conversationRecord {
	s.lifecycleMu.Lock()
	defer s.lifecycleMu.Unlock()
	out := make([]*conversationRecord, 0, len(s.conversations))
	for _, conv := range s.conversations {
		out = append(out, conv)
	}
	return out
}

// setConsentDegraded records the consent degradation cause; the return
// reports the healthy->degraded transition (emit exactly then).
func (s *Service) setConsentDegraded(cause error) bool {
	s.lifecycleMu.Lock()
	defer s.lifecycleMu.Unlock()
	was := s.degraded
	s.degraded = cause
	return was == nil
}

// clearConsentDegraded reports the degraded->healthy transition.
func (s *Service) clearConsentDegraded() bool {
	s.lifecycleMu.Lock()
	defer s.lifecycleMu.Unlock()
	was := s.degraded
	s.degraded = nil
	return was != nil
}

// ErrOutsideProject is StagedScope's Guard denying a path only because it lies
// outside the open folder, which Golem chat cannot see either (#513).
var ErrOutsideProject = errors.New("outside the open folder")

// StagedScope is what commit-message generation applies to the staged paths
// of one git working tree, relative to its top level. It mirrors git.StagedScope
// field for field, so the app converts one to the other.
type StagedScope struct {
	// Guard denies a path that may not reach the model.
	Guard agenttools.ScopeGuard
	// Protected reports a path whose content the policy protects: inside the
	// open project the full policy, outside it the floor and the config
	// source, as discovered and as loaded, hard links included.
	Protected func(path string) bool
	// Model resolves the Golem model generation sends to (#491). It looks the
	// agent's stored key up first, which may open an unlock prompt, so call it
	// once, and only when there is content to send. It protects the config
	// source discovery finds after that lookup too, in Guard and Protected
	// alike, so check the staged paths again after it. ctx is the
	// generation's: the lookup ends with it.
	Model func(ctx context.Context) (*GolemModel, error)
	// Release drops the model's idle connections once generation is done and
	// gives back the idle barrier the generation holds until then (#610).
	// Calling it again does nothing.
	Release func()
}

// StagedScope returns the scope commit-message generation applies to the git
// working tree at gitRoot (#384): the bound repository's own chat policy, over
// paths relative to gitRoot, and the Golem model, the target chat resolves
// from the configuration it has loaded (#491). One policy instance serves both
// features, so they cannot drift: the floor, the manifests (reloaded here, so
// an edit applies without a watcher event), and the config source, both as
// discovery finds it now and as the loaded configuration recorded it. The
// guard reads live policy state, so it denies everything once the repository
// is unbound or replaced, and it denies a staged path outside the bound root,
// which chat cannot see either. No bound repository, a closing service, a
// config source that cannot be resolved or protected, or a configuration chat
// cannot run is an error, and generation sends nothing. The agent's stored key
// is not looked up here: Model does, so staging only protected files never
// prompts for it.
func (s *Service) StagedScope(gitRoot string) (StagedScope, error) {
	top, err := filepath.EvalSymlinks(gitRoot)
	if err != nil {
		return StagedScope{}, fmt.Errorf("%w: canonicalizing the repository: %w", ErrWorkspaceUnavailable, err)
	}
	configPath, err := currentConfigSource()
	if err != nil {
		return StagedScope{}, err
	}
	policy, boundRoot, loadedSource, warningsChanged, err := s.stagedPolicy(configPath)
	// A successful stagedPolicy counted this generation. Every exit before the
	// scope is issued, a panic in the status emit included, gives the count
	// back, so nothing can leave Refresh and Apply refused as busy (#610).
	var released sync.Once
	leave := func() { released.Do(func() { s.generations.Add(-1) }) }
	issued := false
	if err == nil {
		defer func() {
			if !issued {
				leave()
			}
		}()
	}
	if warningsChanged {
		s.emit(EventGolemStatusChanged, nil)
	}
	if err != nil {
		return StagedScope{}, err
	}
	guard := policy.Guard("")
	// isConfigSource reports a config source: one discovery found, here or
	// after Model's credential lookup (a restored working-directory
	// models.json can become one while a prompt is open), or the one chat
	// loaded, which a repointed GO_LLM_CONFIG or symlink can make differ, or a
	// hard link to either. mu guards the sources and the model's transport.
	var mu sync.Mutex
	sources := []string{configPath, loadedSource}
	matcher := configSourceMatcher(s.fs, sources...)
	var closeIdle func()
	isConfigSource := func(abs string) bool {
		mu.Lock()
		m := matcher
		mu.Unlock()
		return m(abs)
	}
	// toBound maps a top-relative path onto the bound root; ok is false
	// outside it. A bound root at or below the git top level is located by
	// identity and spelled as git reports it: on a case-insensitive
	// filesystem the bound root keeps the case the project was opened with
	// while git reports the case on disk.
	var toBound func(rel string) (string, bool)
	switch below, ok := boundBelow(s.fs, top, boundRoot); {
	case ok && below == "":
		toBound = func(rel string) (string, bool) { return rel, true }
	case ok:
		prefix := below + "/"
		toBound = func(rel string) (string, bool) {
			if !strings.HasPrefix(rel, prefix) {
				return "", false
			}
			return rel[len(prefix):], true
		}
	default:
		toBound = func(rel string) (string, bool) {
			bound, err := filepath.Rel(boundRoot, filepath.Join(top, filepath.FromSlash(rel)))
			if err != nil || !filepath.IsLocal(bound) {
				return "", false
			}
			return filepath.ToSlash(bound), true
		}
	}
	// Outside the bound root the floor applies, and so does the config source
	// by path or identity, as inside; manifest rules describe the project
	// alone.
	protectedOutside := func(rel string) bool {
		return floorDenies(rel) || isConfigSource(filepath.Join(top, filepath.FromSlash(rel)))
	}
	model := func(ctx context.Context) (*GolemModel, error) {
		target, found, err := s.stagedTarget(ctx, policy)
		mu.Lock()
		sources = append(sources, found...)
		matcher = configSourceMatcher(s.fs, sources...)
		mu.Unlock()
		if err != nil {
			return nil, err
		}
		backend, transport, err := buildProvider(*target, s.userAgent)
		if err != nil {
			return nil, err
		}
		// Each generation is a thread of its own that is never reset, so the
		// opencode session header has no reset generation to mix in.
		orchestrator, err := newFixedOrchestrator(backend, *target, func(string) uint64 { return 0 })
		if err != nil {
			transport.CloseIdleConnections()
			return nil, err
		}
		mu.Lock()
		closeIdle = transport.CloseIdleConnections
		mu.Unlock()
		return &GolemModel{target: *target, orchestrator: orchestrator, consent: s.consent}, nil
	}
	issued = true // the scope's Release gives the count back from here
	return StagedScope{
		// Outside the bound root every path is denied; one the rules protect
		// there is denied as theirs, the rest only for lying outside.
		Guard: func(rel string, write bool) error {
			bound, ok := toBound(rel)
			if !ok {
				if protectedOutside(rel) {
					return errPolicyDenied
				}
				return ErrOutsideProject
			}
			return guard(bound, write)
		},
		Protected: func(rel string) bool {
			if bound, ok := toBound(rel); ok {
				return guard(bound, false) != nil
			}
			return protectedOutside(rel)
		},
		Model: model,
		Release: func() {
			mu.Lock()
			closeIdleConns := closeIdle
			mu.Unlock()
			if closeIdleConns != nil {
				closeIdleConns()
			}
			leave()
		},
	}, nil
}

// boundBelow returns the bound root's path below top, slash-separated, with
// each level named as its parent directory lists it, when the bound root is
// top or lies below it by identity; "" is top itself. A level whose listed
// name differs by more than case is not found, and ok is false.
func boundBelow(fsys filesystem.FileSystem, top, bound string) (string, bool) {
	topInfo, err := filesystem.Lstat(fsys, top)
	if err != nil {
		return "", false
	}
	var names []string
	for dir := bound; ; dir = filepath.Dir(dir) {
		info, err := filesystem.Lstat(fsys, dir)
		if err != nil {
			return "", false
		}
		if os.SameFile(info, topInfo) {
			slices.Reverse(names)
			return strings.Join(names, "/"), true
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			return "", false
		}
		name, ok := listedName(fsys, parent, info)
		if !ok {
			return "", false
		}
		names = append(names, name)
	}
}

// listedName returns the name parent lists for the directory info.
func listedName(fsys filesystem.FileSystem, parent string, info fs.FileInfo) (string, bool) {
	entries, err := fsys.ReadDir(parent)
	if err != nil {
		return "", false
	}
	for _, entry := range entries {
		if !strings.EqualFold(entry.Name(), info.Name()) {
			continue
		}
		listed, err := filesystem.Lstat(fsys, filepath.Join(parent, entry.Name()))
		if err == nil && os.SameFile(listed, info) {
			return entry.Name(), true
		}
	}
	return "", false
}

// stagedPolicy takes the current binding's policy and the generation's idle
// barrier under the binding gate's read side, the way chat admission does:
// reload the manifests, protect the config source discovery finds now, resolve
// the target through resolveTargetLocked (which protects the loaded
// configuration's source too), then count the generation. It looks no
// credential up: StagedScope's Model does, once there is something to send.
// loadedSource is the loaded configuration's source. warningsChanged tells the
// caller to announce a status change once the gate is released.
func (s *Service) stagedPolicy(configPath string) (policy *ScopePolicy, boundRoot, loadedSource string, warningsChanged bool, err error) {
	s.bindingGate.RLock()
	defer s.bindingGate.RUnlock()
	if s.isClosing() {
		return nil, "", "", false, fmt.Errorf("%w: commit message generation rejected", errServiceClosing)
	}
	if s.applying.Load() {
		return nil, "", "", false, errSettingsApplying
	}
	b := s.currentBinding()
	if b == nil {
		return nil, "", "", false, fmt.Errorf("commit message generation needs the repository open in Firn: %w", errPolicyDetached)
	}
	warnings := b.policy.Warnings()
	b.policy.Reload()
	warningsChanged = !slices.Equal(warnings, b.policy.Warnings())
	if configPath != "" {
		if err := b.policy.ProtectConfigSource(configPath); err != nil {
			return nil, "", "", warningsChanged, fmt.Errorf("%w: config source could not be protected: %w", ErrAgentConfigInvalid, err)
		}
	}
	// Every snapshot swap holds the binding gate's write side, so the snapshot
	// read here is the one resolveTargetLocked resolves.
	loadedSource = s.snapshotOrBuild().canonicalPath
	if _, _, err = s.resolveTargetLocked(b.policy); err != nil {
		return nil, "", "", warningsChanged, err
	}
	// The generation holds the idle barrier from here; StagedScope's Release,
	// or its own failure, gives it back (#610).
	s.generations.Add(1)
	return b.policy, b.repoRoot, loadedSource, warningsChanged, nil
}

// stagedTarget resolves the target a generation sends to, once it has
// something to send. It looks the agent's stored key up with no lock held,
// which may prompt for a long time, then discovers the config source again
// and, under the binding gate's read side, protects it in policy and resolves
// the send target. A lookup that lost a race with a reload ending is made once
// more. sources is every config source it found. The lookup ends with ctx,
// the generation's, and so does stagedTarget.
func (s *Service) stagedTarget(ctx context.Context, policy *ScopePolicy) (target *providerTarget, sources []string, err error) {
	for range 2 {
		s.ensureAgentCredentialCtx(ctx)
		if err := ctx.Err(); err != nil {
			return nil, sources, fmt.Errorf("looking up the agent's stored key: %w", err)
		}
		configPath, err := currentConfigSource()
		if err != nil {
			return nil, sources, err
		}
		sources = append(sources, configPath)
		if target, err = s.stagedSendTarget(policy, configPath); !errors.Is(err, errCredentialNotReady) {
			return target, sources, err
		}
	}
	return nil, sources, ErrAgentCredentialLocked
}

// stagedSendTarget protects configPath in policy and resolves the send target
// under the binding gate's read side.
func (s *Service) stagedSendTarget(policy *ScopePolicy, configPath string) (*providerTarget, error) {
	s.bindingGate.RLock()
	defer s.bindingGate.RUnlock()
	if s.isClosing() {
		return nil, fmt.Errorf("%w: commit message generation rejected", errServiceClosing)
	}
	if configPath != "" {
		if err := policy.ProtectConfigSource(configPath); err != nil {
			return nil, fmt.Errorf("%w: config source could not be protected: %w", ErrAgentConfigInvalid, err)
		}
	}
	target, _, err := s.resolveSendTargetLocked(policy)
	return target, err
}

// configSourceMatcher reports a path that is one of sources, by name or, when
// the path exists, as a hard link to one. "" sources are skipped. Each source
// is sampled now: Windows loads a file ID lazily, by path, so SameFile on
// itself loads it before anything can replace the file.
func configSourceMatcher(fsys filesystem.FileSystem, sources ...string) func(abs string) bool {
	type source struct {
		path string
		info fs.FileInfo // nil when the source's identity is unavailable
	}
	var known []source
	for _, path := range sources {
		if path == "" || slices.ContainsFunc(known, func(k source) bool { return k.path == path }) {
			continue
		}
		info, err := filesystem.Lstat(fsys, path)
		if err != nil || !os.SameFile(info, info) {
			info = nil
		}
		known = append(known, source{path: path, info: info})
	}
	return func(abs string) bool {
		var info fs.FileInfo
		looked := false
		for _, k := range known {
			if abs == k.path {
				return true
			}
			if k.info == nil {
				continue
			}
			if !looked {
				info, _ = filesystem.Lstat(fsys, abs)
				looked = true
			}
			if info != nil && os.SameFile(info, k.info) {
				return true
			}
		}
		return false
	}
}

// BindRepository makes repoPath the current repository incarnation and returns
// the canonical root it authorized alongside the identity, so no caller has to
// recompute it. A failed bind leaves the previous binding and its attached
// policy fully current; a successful different-root bind retires the previous
// incarnation without canceling its active runs.
func (s *Service) BindRepository(repoPath string) (RepositoryIdentity, string, error) {
	// Resolve the candidate root before locking; Bindings.Bind re-derives the
	// same canonicalization idempotently.
	abs, err := filepath.Abs(repoPath)
	if err != nil {
		return RepositoryIdentity{}, "", s.publicErr("bind", fmt.Errorf("%w: resolving %q: %w", ErrWorkspaceUnavailable, repoPath, err))
	}
	root, err := filepath.EvalSymlinks(abs)
	if err != nil {
		return RepositoryIdentity{}, "", s.publicErr("bind", fmt.Errorf("%w: canonicalizing %q: %w", ErrWorkspaceUnavailable, repoPath, err))
	}
	s.bindingGate.Lock()
	defer s.bindingGate.Unlock()
	// Linearize against shutdown: a commit that checked closing here is
	// ordered before the shutdown writer even if it returns later; a closing
	// service rejects the bind.
	if s.isClosing() {
		return RepositoryIdentity{}, "", s.publicErr("bind", fmt.Errorf("%w: bind rejected", errServiceClosing))
	}
	identity, err := s.bindings.Bind(root)
	if err != nil {
		return RepositoryIdentity{}, "", s.publicErr("bind", err)
	}
	old := s.currentBinding()
	if old != nil && old.identity == identity {
		old.policy.Attach() // same-incarnation refresh: bounded reload before exposure
		return identity, old.repoRoot, nil
	}
	var idle []*runnerRecord
	if old != nil {
		idle = s.retireBinding(old) // retire only after the new root resolved
	}
	next := &serviceBinding{identity: identity, repoRoot: root, policy: LoadScopePolicy(s.fs, root)}
	next.policy.Attach() // bounded manifest reload before exposure
	s.setBinding(next)
	// A capability store under the new root is refused to memory, as Golem
	// refuses it, so Golem chat's file tools never reach it (#459).
	if s.listingCancel != nil {
		s.listingCancel()
	}
	s.evidence.rebind(root)
	for _, rec := range idle {
		// Retirement closes idle runners immediately. A runtime that fails to
		// quiesce on a repository switch is host-visible only here.
		if err := rec.close(); err != nil {
			log.Printf("ai: golem retirement-on-bind runner close: %v", err)
		}
	}
	return identity, next.repoRoot, nil
}

// RefreshWorkspaces replaces the workspaces the current binding accepts with
// defs, detected again in the open folder, and reports whether they differ. It
// keeps the binding, its epoch and its policy, and does nothing when repoPath is
// not the bound repository.
func (s *Service) RefreshWorkspaces(repoPath string, defs []workspace.WorkspaceDef) bool {
	changed, err := s.bindings.Refresh(repoPath, defs)
	if changed {
		s.retireApprovals()
	}
	if err != nil {
		log.Printf("ai: golem workspace refresh: %v", err)
	}
	return changed
}

// UnbindRepository marks the current binding retired without canceling its
// active runs, detaches its policy, and drops its unconsumed challenges
// before releasing the binding writer.
func (s *Service) UnbindRepository() {
	// Lifecycle-only fast check: post-close calls no-op idempotently without
	// waiting on a stuck binding writer.
	if s.isClosing() {
		return
	}
	s.bindingGate.Lock()
	defer s.bindingGate.Unlock()
	if s.isClosing() {
		return // the shutdown writer owns the final retirement
	}
	s.bindings.Unbind()
	old := s.currentBinding()
	if old == nil {
		return
	}
	idle := s.retireBinding(old)
	if s.listingCancel != nil {
		s.listingCancel()
	}
	s.setBinding(nil)
	for _, rec := range idle {
		if err := rec.close(); err != nil {
			log.Printf("ai: golem retirement-on-unbind runner close: %v", err)
		}
	}
}

// retireBinding retires one incarnation while the caller holds bindingGate
// write: detaches its policy (every already-issued guard then denies), drops
// its unconsumed challenges, removes-and-returns its idle runners for
// immediate close, and stale-marks busy runners so terminal cleanup closes
// them. No admission can be mid-flight: admissions hold the read side from
// re-resolution through goroutine launch, so no conversation is `starting`
// here — a run is either registered active or was never admitted.
func (s *Service) retireBinding(b *serviceBinding) []*runnerRecord {
	s.retireApprovals()
	b.policy.Detach()
	var idle []*runnerRecord
	for _, conv := range s.conversationsSnapshot() {
		conv.mu.Lock()
		if conv.challenge != nil && conv.challenge.Identity.RepoEpoch == b.identity.RepoEpoch {
			conv.challenge = nil
			if conv.state == statePendingConsent {
				conv.state = stateIdle
			}
		}
		if conv.runner != nil && conv.runnerEpoch == b.identity.RepoEpoch {
			if conv.active == nil {
				idle = append(idle, conv.runner)
				conv.runner = nil
				conv.runnerStale = false
			} else {
				conv.runnerStale = true
			}
		}
		conv.mu.Unlock()
	}
	return idle
}

// resolveTurnIdentity validates a request identity against the current
// binding and checks that the conversation is one of that workspace's chats.
func (s *Service) resolveTurnIdentity(id RunIdentity) (ResolvedWorkspace, error) {
	resolved, err := s.bindings.Resolve(id.RepoEpoch, id.WorkspaceID)
	if err != nil {
		return ResolvedWorkspace{}, err
	}
	if !ConversationInWorkspace(id.ConversationID, resolved.RepoKey, resolved.WorkspaceID) {
		return ResolvedWorkspace{}, fmt.Errorf("%w: conversation ID does not match its workspace", ErrRequestRejected)
	}
	return resolved, nil
}

// resolveTargetLocked is the one target-resolution path Status, StartTurn and
// commit generation share. Loading a snapshot never authorizes its source for a workspace: the
// CURRENT binding's policy protects the canonical source on EVERY call,
// cache hit or not, because policy is per binding incarnation while the
// snapshot lives until reload. Returns the snapshot's configEpoch so
// admission can stamp runner reuse. Caller holds bindingGate (admission
// holds conv.mu too).
func (s *Service) resolveTargetLocked(policy *ScopePolicy) (*providerTarget, uint64, error) {
	sn := s.snapshotOrBuild()
	if sn.loadErr != nil {
		return nil, 0, sn.loadErr
	}
	if err := policy.ProtectConfigSource(sn.canonicalPath); err != nil {
		return nil, 0, fmt.Errorf("%w: config source could not be protected: %w", ErrAgentConfigInvalid, err)
	}
	if sn.targetErr != nil {
		return nil, 0, sn.targetErr
	}
	// The floor reads the store now, not when the snapshot was built: an
	// answer golem saved, or one that expired, counts from this send (#459).
	sel := modelSelector{provider: sn.target.destination.Provider, model: sn.target.destination.Model}
	if err := agentFloorError(s.snapshotExplainer(sn).explain(sn.loaded.Config, &sel, forGate), *sn.target); err != nil {
		return nil, 0, err
	}
	return sn.target, sn.epoch, nil
}

// explainer reads the capability store for a config whose source origin is
// workingDirectory or not (a working-directory config never reads the
// keychain, so its keyless providers are keyless). It only reads: nothing is
// listed or probed (#459).
func (s *Service) explainer(workingDirectory bool) evidenceExplainer {
	return s.explainerWith(workingDirectory, nil)
}

// explainerWith is explainer with the key bytes the calling Settings, Reload
// or Apply read or wrote (transientKeys), for that call's projection only.
func (s *Service) explainerWith(workingDirectory bool, keys transientKeys) evidenceExplainer {
	return s.explainerKeyed(func(cfg *config.Config, purpose explainPurpose) func(string) string {
		// An Apply conflict can build a page without an OS read. Only runtime
		// gates may fall back to the agent cache or a keyless local send.
		observed := keys
		if purpose == forPage && observed == nil {
			observed = transientKeys{}
		}
		return s.evidenceKeyFor(cfg, workingDirectory, observed)
	})
}

// profileExplainer reads capabilities for a credential-free profile. Native
// Ollama can still use its anonymous digest. No account's access or listing
// crosses into the preview.
func (s *Service) profileExplainer() evidenceExplainer {
	return s.explainerKeyed(func(*config.Config, explainPurpose) func(string) string {
		return func(string) string { return keyNotHeld }
	})
}

func (s *Service) explainerKeyed(keys func(*config.Config, explainPurpose) func(string) string) evidenceExplainer {
	return func(cfg *config.Config, only *modelSelector, purpose explainPurpose) capabilityEvidence {
		var ev capabilityEvidence
		s.evidence.read(s.baseCtx, func(r fingerprint.EvidenceReader, status string) {
			var err error
			if ev, err = s.evidence.explainEvidence(s.baseCtx, cfg, keys(cfg, purpose), r, status, purpose, only); err != nil {
				ev = capabilityEvidence{} // the Service is closing
			}
		})
		return ev
	}
}

// LoadGolemProfile is the package LoadGolemProfile with the store's evidence
// for the profile's models (#459).
func (s *Service) LoadGolemProfile(ctx context.Context, id string) GolemProfileLoadResult {
	return LoadGolemProfile(ctx, id, s.profileExplainer())
}

func (s *Service) snapshotExplainer(sn *loadedSnapshot) evidenceExplainer {
	return s.explainer(sn.loaded.Origin == originWorkingDirectory)
}

// evidenceKeyFor selects the account for each provider's access and listing
// (#459). An env or file key takes precedence. A keychain key must be held
// by the cache for the agent or by this call with a current ticket. Before
// the first lookup or while the store is locked, a local send is keyless
// and a remote account is unknown. explainEvidence separately uses the
// native Ollama transport's anonymous identity for capability digests.
func (s *Service) evidenceKeyFor(cfg *config.Config, workingDirectory bool, keys transientKeys) func(string) string {
	return func(name string) string {
		pc := cfg.Providers[name]
		if pc.APIKey != "" {
			if strings.Contains(pc.APIKey, "${") {
				return keyNotHeld
			}
			return pc.APIKey
		}
		account, ok := credentialAccountForURL(name, pc.BaseURL)
		if workingDirectory || !ok {
			return ""
		}
		if keys != nil {
			if v, ok := keys[account]; ok && v.current(s.creds, account) {
				return v.key
			}
			return keyNotHeld
		}
		if e, found := s.creds.get(account); found {
			switch {
			case e.State == credFound && e.Key != "":
				return e.Key
			case e.State == credFound:
				return keyNotHeld // a key exists; Firn holds no bytes of it
			case e.State == credNotFound || e.State == credUnavailable:
				return ""
			}
		}
		if _, local, err := NormalizeEndpoint(pc.BaseURL); err == nil && local {
			return ""
		}
		return keyNotHeld
	}
}

// liveProjection is the snapshot's projection with the capability evidence
// read now (#459).
//
// keys are the key bytes the calling Settings, Reload or Apply read or wrote,
// for this projection only. A missing observation withholds account data.
func (s *Service) liveProjection(sn *loadedSnapshot, keys transientKeys) SettingsProjection {
	if sn.loadErr != nil || sn.loaded.Config == nil {
		return sn.projection.clone()
	}
	for {
		if keys == nil {
			keys = transientKeys{}
		}
		ev := s.explainerWith(sn.loaded.Origin == originWorkingDirectory, keys).explain(sn.loaded.Config, nil, forPage)
		// A key that stopped standing during the read (a newer read or write,
		// a lock) may have shaped a listing or access answer: read again
		// without it. Each pass drops at least one key, so this ends.
		held := keys.stillFound(s.creds)
		if len(held) == len(keys) {
			return buildSettingsProjection(sn.loaded, nil, ev)
		}
		keys = held
	}
}

// ensureAgentCredential looks up the active openai-compat agent's stored key
// when the cache has no usable entry. A local agent reads quietly and sends
// keyless if the store is locked. Retry can then unlock it. A remote agent
// can prompt once per turn. Must be called with NO Service lock held.
func (s *Service) ensureAgentCredential() { s.ensureAgentCredentialCtx(s.storeCtx) }

// ensureAgentCredentialCtx is ensureAgentCredential bounded by ctx as well as
// by the service: the lookup ends with whichever ends first, and one cut short
// publishes nothing (refreshCredentials).
func (s *Service) ensureAgentCredentialCtx(ctx context.Context) {
	if s.isClosing() {
		return
	}
	if s.applying.Load() {
		if s.lookupSkippedForApply != nil {
			s.lookupSkippedForApply()
		}
		return
	}
	s.bindingGate.RLock()
	if s.isClosing() || s.applying.Load() {
		s.bindingGate.RUnlock()
		return
	}
	ticket := s.creds.begin()
	sn := s.snapshotOrBuild()
	account := sn.agentAccount
	var row credentialRow
	foundRow := false
	if account != "" {
		for _, r := range sn.credRows {
			if r.Account == account && r.StoreEligible {
				row = r
				foundRow = true
				break
			}
		}
	}
	s.bindingGate.RUnlock()

	if !foundRow {
		return
	}
	if entry, ok := s.creds.get(account); ok {
		switch entry.State {
		case credFound:
			if entry.Key != "" {
				return
			}
		case credNotFound, credUnavailable:
			return
		case credLocked:
			if row.Local {
				return
			}
		}
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	defer context.AfterFunc(s.storeCtx, cancel)()
	if row.Local {
		ctx = withLocalCredentialRead(ctx)
	}
	s.refreshCredentials(ctx, []credentialRow{row}, !row.Local, ticket)
}

// errCredentialNotReady is resolveSendTargetLocked's answer for a remote agent
// whose cache entry is missing or holds no key bytes: the lookup lost a race
// with an Apply or a reload ending, not a locked store. StartTurn and
// StagedScope look again with no lock held and retry admission once; it never
// leaves the package.
var errCredentialNotReady = errors.New("agent credential not looked up yet")

// resolveSendTargetLocked resolves the agent target for an actual send (chat
// or commit generation) and overlays a cached stored key onto a shallow copy
// of the target, never mutating the shared snapshot target. A store-eligible
// agent without a cached key sends keyless only when the store holds none
// (not found, or no store) or the destination is local. A remote one is
// refused: with ErrAgentCredentialLocked when the store is locked, else with
// errCredentialNotReady. Caller holds bindingGate (R or W).
func (s *Service) resolveSendTargetLocked(policy *ScopePolicy) (*providerTarget, uint64, error) {
	target, epoch, err := s.resolveTargetLocked(policy)
	if err != nil {
		return nil, 0, err
	}
	sn := s.snapshotOrBuild()
	if sn.agentAccount == "" {
		return target, epoch, nil
	}
	i := slices.IndexFunc(sn.credRows, func(r credentialRow) bool {
		return r.Account == sn.agentAccount && r.StoreEligible
	})
	if i < 0 {
		return target, epoch, nil
	}
	entry, ok := s.creds.get(sn.agentAccount)
	switch {
	case ok && entry.State == credFound && entry.Key != "":
		copyTarget := *target
		copyTarget.apiKey = entry.Key
		return &copyTarget, epoch, nil
	case ok && (entry.State == credNotFound || entry.State == credUnavailable):
		return target, epoch, nil
	case sn.credRows[i].Local:
		return target, epoch, nil
	case ok && entry.State == credLocked:
		return nil, 0, ErrAgentCredentialLocked
	default:
		return nil, 0, errCredentialNotReady
	}
}

// dropExpiredChallengeLocked invalidates a past-deadline challenge. The
// challenge's run UUID stays tombstoned in runClaims. Caller holds conv.mu.
func (s *Service) dropExpiredChallengeLocked(conv *conversationRecord) {
	if conv.challenge != nil && s.now().UnixMilli() > conv.challenge.ExpiresAt {
		conv.challenge = nil
		if conv.state == statePendingConsent {
			conv.state = stateIdle
		}
	}
}

// Status reports the Golem status for one workspace. It never fails: every
// problem is encoded as Available=false plus a fixed InitError message.
func (s *Service) Status(req StatusRequest) (Status, error) {
	s.bindingGate.RLock()
	defer s.bindingGate.RUnlock()
	st := Status{ActiveRuns: []ActiveRunStatus{}}
	s.lifecycleMu.Lock()
	closing := s.closing
	binding := s.binding
	degraded := s.degraded
	for _, ar := range s.active {
		st.ActiveRuns = append(st.ActiveRuns, ActiveRunStatus{
			Identity:       ar.identity,
			WorkspaceLabel: ar.workspaceLabel,
			State:          ar.state,
		})
	}
	s.lifecycleMu.Unlock()
	sort.Slice(st.ActiveRuns, func(i, j int) bool {
		a, b := st.ActiveRuns[i].Identity, st.ActiveRuns[j].Identity
		if a.ConversationID != b.ConversationID {
			return a.ConversationID < b.ConversationID
		}
		return a.RunID < b.RunID
	})
	if closing {
		st.InitError = SanitizeError(errServiceClosing).Message
		return st, nil
	}
	resolved, err := s.bindings.Resolve(req.RepoEpoch, req.WorkspaceID)
	if err != nil {
		st.InitError = SanitizeError(err).Message
		return st, nil
	}
	st.WorkspaceLabel = resolved.WorkspaceName
	convID := ConversationID(resolved.RepoKey, resolved.WorkspaceID)
	st.Identity = ConversationIdentity{RepoEpoch: resolved.RepoEpoch, WorkspaceID: resolved.WorkspaceID, ConversationID: convID}
	if binding == nil || binding.identity.RepoEpoch != resolved.RepoEpoch {
		st.InitError = SanitizeError(fmt.Errorf("%w: binding changed", ErrRequestRejected)).Message
		return st, nil
	}
	for _, w := range binding.policy.Warnings() {
		st.Warnings = append(st.Warnings, w.Path+": "+w.Message)
	}
	if degraded != nil {
		st.Warnings = append(st.Warnings, SanitizeError(degraded).Message)
	}
	conv := s.conversationFor(convID)
	conv.mu.Lock()
	s.dropExpiredChallengeLocked(conv)
	target, _, terr := s.resolveTargetLocked(binding.policy)
	var challenge *ConsentChallenge
	if ch := conv.challenge; ch != nil &&
		ch.Identity.RepoEpoch == resolved.RepoEpoch &&
		ch.Identity.WorkspaceID == resolved.WorkspaceID &&
		ch.Identity.ConversationID == convID {
		copied := *ch
		challenge = &copied
	}
	conv.mu.Unlock()
	if terr != nil {
		log.Printf("ai: golem status target resolution: %v", terr)
		st.InitError = SanitizeError(terr).Message
		return st, nil
	}
	st.Available = true
	dest := target.destination
	st.Destination = &dest
	if dest.Classification == "remote" {
		st.NeedsConsent = !s.consent.Has(dest.Digest)
	}
	st.ConsentChallenge = challenge
	return st, nil
}

func validateTurnBasics(req TurnRequest) error {
	if !isCanonicalV4RunID(req.Identity.RunID) {
		return fmt.Errorf("%w: run ID is not a canonical v4 UUID", ErrRequestRejected)
	}
	if req.Message == "" {
		return fmt.Errorf("%w: message is empty", ErrRequestRejected)
	}
	if len(req.Message) > MaxTurnMessageBytes {
		return fmt.Errorf("%w: message exceeds %d bytes", ErrRequestRejected, MaxTurnMessageBytes)
	}
	return nil
}

// isCanonicalV4RunID accepts exactly the crypto.randomUUID shape: canonical
// lowercase hyphenated text, version 4, RFC 4122 variant. Uppercase, braced,
// URN, and unhyphenated forms fail the fixed-point check.
func isCanonicalV4RunID(id string) bool {
	parsed, err := uuid.Parse(id)
	if err != nil {
		return false
	}
	return parsed.String() == id && parsed.Version() == 4 && parsed.Variant() == uuid.RFC4122
}

// StartTurn admits one turn. Admission order is fixed:
//  1. register one lifecycle waitgroup unit or reject the closing service;
//  2. resolve epoch/workspace and recompute the conversation ID;
//  3. validate canonical v4 run ID/message and the global RunID claim;
//  4. resolve context refs;
//  5. take bindingGate read, re-resolve, lock the conversation, load or
//     reuse the fixed target without network (protecting the config source);
//  6. under lifecycleMu, recheck closing and claim/reuse the RunID, creating
//     one pending challenge or transitioning a valid retry to `starting`
//     before durably granting/consuming;
//  7. construct or reuse the guarded runner;
//  8. under lifecycleMu, recheck closing, reserve active state, and derive
//     the run context from the service lifetime;
//  9. launch Runner.Run, transferring the registered waitgroup unit;
//  10. return `accepted` immediately.
func (s *Service) StartTurn(ctx context.Context, req TurnRequest) (TurnAdmission, error) {
	// Step 1.
	s.lifecycleMu.Lock()
	if s.closing {
		s.lifecycleMu.Unlock()
		return TurnAdmission{}, s.publicErr("turn", fmt.Errorf("%w: turn rejected", errServiceClosing))
	}
	// This Add must stay inside lifecycleMu: Close sets closing under the same
	// mutex, so no positive Add can land after Close may begin Wait. The
	// placement itself is an ownership invariant, not a tested one --
	// TestServiceCloseVersusConcurrentAdmissions proves the units balance, and
	// the step-8 closing recheck rolls back an admission that slips through, so
	// moving this Add out of the critical section is not observable from a test.
	s.wg.Add(1)
	s.lifecycleMu.Unlock()

	launched := false
	var after []func()
	adm, err := s.admit(ctx, req, &launched, &after)
	if errors.Is(err, errCredentialNotReady) {
		// The agent's lookup lost a race with an Apply or a reload ending.
		// admit has released every lock, and its first step looks again.
		adm, err = s.admit(ctx, req, &launched, &after)
		if errors.Is(err, errCredentialNotReady) {
			err = ErrAgentCredentialLocked
		}
	}
	if !launched {
		s.wg.Done() // every pre-launch return balances the unit
	}
	for _, fn := range after {
		fn() // status-changed emissions, outside every lock
	}
	if err != nil {
		return TurnAdmission{}, s.publicErr("turn", err)
	}
	return adm, nil
}

// runnerRootInfo keeps reconstruction at the authorized canonical path. A
// parent directory swapped for a symlink leaves a real directory at root, so
// only the canonical check stops golem.New from resolving it to a directory
// outside the bound repository; a root that is itself a symlink also fails
// the directory check.
func (s *Service) runnerRootInfo(root string) (fs.FileInfo, error) {
	// A root that is gone, moved, or no longer a directory is the user's
	// workspace being unavailable; retrying the same request cannot fix it.
	canonical, err := filepath.EvalSymlinks(root)
	if err != nil {
		return nil, fmt.Errorf("%w: resolving workspace root: %w", ErrWorkspaceUnavailable, err)
	}
	if canonical != root {
		return nil, fmt.Errorf("%w: workspace root is no longer canonical", ErrWorkspaceUnavailable)
	}
	info, err := filesystem.Lstat(s.fs, root)
	if err != nil {
		return nil, fmt.Errorf("%w: stat workspace root: %w", ErrWorkspaceUnavailable, err)
	}
	if !info.IsDir() {
		return nil, fmt.Errorf("%w: workspace root is not a directory", ErrWorkspaceUnavailable)
	}
	// Windows loads a file ID lazily, by path, on the first SameFile; load it
	// now so this identity names the directory sampled here. A load that fails
	// would leave it to name whatever is at the path later, so refuse it.
	if !os.SameFile(info, info) {
		return nil, fmt.Errorf("%w: workspace root identity is unavailable", ErrWorkspaceUnavailable)
	}
	return info, nil
}

// pinnedRootGuard admits a path the policy's rules allow only if, checked
// afterwards, root is still the directory pinned names and the rules still
// describe the repository at its path. go-llm v0.3.0 pins a runner to its root
// directory, so after a replacement a run in flight can keep reading the old
// directory through its descriptor while the rules describe another; a
// replacement in place when these checks run denies the read, and the next
// admission rebuilds the runner or rereads the rules.
//
// The checks see the filesystem only at the instant each runs. A rename or
// replacement that lands after one of them, including after the guard returns
// and before go-llm opens the file through its descriptor, is not seen, and
// neither is one undone within the window (A-B-A). Closing that needs go-llm
// to check the file it actually opened (kstruzzieri/go-llm#613) and rules tied
// to the directory they were read from (#386).
// ponytail: three Lstats per guard check (policy, runner root, repository);
// cache per walk if a profile ever shows it.
func pinnedRootGuard(fsys filesystem.FileSystem, root string, pinned fs.FileInfo, guard agenttools.ScopeGuard, rulesCurrent func() bool) agenttools.ScopeGuard {
	return func(rel string, write bool) error {
		if err := guard(rel, write); err != nil {
			return err
		}
		current, err := filesystem.Lstat(fsys, root)
		if err != nil || !os.SameFile(current, pinned) || !rulesCurrent() {
			return errPolicyDenied
		}
		return nil
	}
}

func (s *Service) admit(ctx context.Context, req TurnRequest, launched *bool, after *[]func()) (TurnAdmission, error) {
	// Steps 2-4: unlocked preparation; recommitted under the locks below.
	// Step 3's conversation-state check is deliberately deferred to step 6:
	// conv.state is shared state guarded by conv.mu, so reading it here — before
	// bindingGate read + conv.mu are held — would be a genuine data race, and the
	// authoritative check under both locks is the one the spec requires anyway.
	if _, err := s.resolveTurnIdentity(req.Identity); err != nil {
		return TurnAdmission{}, err
	}
	if err := validateTurnBasics(req); err != nil {
		return TurnAdmission{}, err
	}
	s.lifecycleMu.Lock()
	claim, claimed := s.runClaims[req.Identity.RunID]
	s.lifecycleMu.Unlock()
	if claimed && (claim != req.Identity || req.ConsentChallengeID == "") {
		return TurnAdmission{}, fmt.Errorf("%w: run ID was already used", ErrRequestRejected)
	}
	items, err := ResolveContextRefs(ctx, req.ContextRefs)
	if err != nil {
		return TurnAdmission{}, fmt.Errorf("%w: %w", ErrRequestRejected, err)
	}
	receipt := ContextReceipt{Included: len(items)}

	// Populate the agent's stored key (if store-eligible) outside every lock.
	s.ensureAgentCredential()

	// Step 5: bindingGate read is held from re-resolution through launch, so
	// a later retirement sees `starting` as in flight and an earlier one
	// makes this re-resolution fail.
	s.bindingGate.RLock()
	defer s.bindingGate.RUnlock()
	resolved, err := s.resolveTurnIdentity(req.Identity)
	if err != nil {
		return TurnAdmission{}, err
	}
	binding := s.currentBinding()
	if binding == nil || binding.identity.RepoEpoch != resolved.RepoEpoch {
		return TurnAdmission{}, fmt.Errorf("%w: binding changed during admission", ErrRequestRejected)
	}
	if s.applying.Load() {
		return TurnAdmission{}, errSettingsApplying
	}
	conv := s.conversationFor(req.Identity.ConversationID)
	conv.mu.Lock()
	defer conv.mu.Unlock()
	s.dropExpiredChallengeLocked(conv)
	target, cfgEpoch, err := s.resolveSendTargetLocked(binding.policy)
	if err != nil {
		return TurnAdmission{}, err
	}
	dest := target.destination
	// Sampled before step 6, so an unavailable root neither consumes a
	// pending consent challenge nor writes a grant for a turn that cannot run.
	rootInfo, err := s.runnerRootInfo(resolved.ToolRoot)
	if err != nil {
		return TurnAdmission{}, err
	}

	// Step 6.
	switch conv.state {
	case stateRunning, stateCanceling, stateStarting:
		return TurnAdmission{}, fmt.Errorf("%w: conversation already has an active run", ErrRequestRejected)
	case statePendingConsent:
		if err := s.commitConsentRetry(conv, req, dest); err != nil {
			return TurnAdmission{}, err
		}
		// Durable grant strictly before consumption and construction.
		if err := s.consent.Grant(dest); err != nil {
			// Retain the unconsumed challenge. This sticks ONLY because the
			// steps 7-9 rollback defer below is deliberately not registered
			// yet: registering it earlier (the conventional "clean up early"
			// refactor) would overwrite this with stateIdle while
			// conv.challenge stays live, so the retry falls into `case
			// stateIdle` and is rejected as having no pending challenge --
			// permanently wedging a challenge whose run UUID is tombstoned.
			conv.state = statePendingConsent
			if s.setConsentDegraded(err) {
				*after = append(*after, func() { s.emit(EventGolemStatusChanged, nil) })
			}
			return TurnAdmission{}, err
		}
		if s.clearConsentDegraded() {
			*after = append(*after, func() { s.emit(EventGolemStatusChanged, nil) })
		}
		conv.challenge = nil // consume exactly once
	case stateIdle:
		if req.ConsentChallengeID != "" {
			return TurnAdmission{}, fmt.Errorf("%w: no pending consent challenge", ErrRequestRejected)
		}
		if dest.Classification == "remote" && !s.consent.Has(dest.Digest) {
			ch, err := s.commitChallenge(conv, req.Identity, dest)
			if err != nil {
				return TurnAdmission{}, err
			}
			return TurnAdmission{
				State:            "needs_consent",
				Identity:         req.Identity,
				Destination:      dest,
				Context:          receipt,
				ConsentChallenge: ch,
			}, nil
		}
		if err := s.commitStarting(conv, req.Identity); err != nil {
			return TurnAdmission{}, err
		}
	default:
		return TurnAdmission{}, fmt.Errorf("%w: conversation state %q", ErrRequestRejected, conv.state)
	}

	// Steps 7-9 are one transaction with a single deferred rollback: every
	// post-`starting`, pre-launch exit restores a non-wedged idle state (the
	// grant, if any, is durable, so future admission can use it), removes any
	// provisional active entry, and closes a newly constructed runner exactly
	// once — never a previously cached one. The claim stays tombstoned.
	var newRec *runnerRecord
	var registered *activeRun
	committed := false
	// Registered AFTER `defer s.bindingGate.RUnlock()` and `defer
	// conv.mu.Unlock()` above so LIFO runs this rollback while BOTH are still
	// held -- it mutates conv.state, conv.active, and s.active. Hoisting the
	// conv.mu Lock/Unlock pair below this line would make the rollback mutate
	// conversation state unlocked: a rare-interleaving data race no test here
	// would catch. Registered AFTER the step-6 switch for the reason spelled
	// out at the Grant-failure branch above.
	defer func() {
		if committed {
			return
		}
		conv.state = stateIdle
		if registered != nil {
			s.lifecycleMu.Lock()
			if s.active[req.Identity.RunID] == registered {
				delete(s.active, req.Identity.RunID)
			}
			s.lifecycleMu.Unlock()
			conv.active = nil
			registered.cancel()
		}
		if newRec != nil {
			if err := newRec.close(); err != nil {
				log.Printf("ai: golem admission rollback runner close: %v", err)
			}
		}
	}()

	// Step 7.
	rec := conv.runner
	targetKeyDigest := sha256.Sum256([]byte(target.apiKey))
	rootChanged := rec != nil && (rec.toolRoot != resolved.ToolRoot || !os.SameFile(rec.rootIdentity, rootInfo))
	keyChanged := rec != nil && rec.keyDigest != targetKeyDigest
	if rec != nil && (rootChanged || keyChanged || conv.runnerEpoch != resolved.RepoEpoch || conv.runnerConfigEpoch != cfgEpoch || conv.runnerStale) {
		if !rootChanged && !keyChanged {
			// Retirement normally drops idle runners before admission.
			log.Printf("ai: golem invariant violated: cached runner repo epoch %d != %d or config epoch %d != %d (stale=%v)",
				conv.runnerEpoch, resolved.RepoEpoch, conv.runnerConfigEpoch, cfgEpoch, conv.runnerStale)
		}
		if err := rec.close(); err != nil {
			log.Printf("ai: golem stale-cached runner close: %v", err)
		}
		conv.runner = nil
		conv.runnerStale = false
		rec = nil
	}
	if rec == nil || binding.policy.ReloadPending() {
		// Directory replacement may also replace the manifests without a
		// watcher notification, including during a failed construction. Every
		// new runner must enforce the current rules, even on that retry, and
		// a reload skipped while the directory was away runs now that it is
		// back. The panel learns of new warnings only from a status change.
		warnings := binding.policy.Warnings()
		binding.policy.Reload()
		if !slices.Equal(warnings, binding.policy.Warnings()) {
			*after = append(*after, func() { s.emit(EventGolemStatusChanged, nil) })
		}
	}
	if rec == nil {
		r, err := s.newRunner(s.baseCtx, resolved.ToolRoot, *target,
			pinnedRootGuard(s.fs, resolved.ToolRoot, rootInfo,
				binding.policy.Guard(resolved.WorkspaceRel, resolved.workspaceLexicalRel),
				binding.policy.RulesCurrent), s.sessions)
		if err != nil {
			return TurnAdmission{}, fmt.Errorf("%w: runner construction: %w", ErrRunFailed, err)
		}
		// Capture before construction: sampling only afterward can label tools
		// that pinned the old directory with the replacement's identity.
		newRec = &runnerRecord{runner: r, toolRoot: resolved.ToolRoot, rootIdentity: rootInfo, keyDigest: targetKeyDigest}
		currentInfo, err := s.runnerRootInfo(resolved.ToolRoot)
		if err != nil {
			return TurnAdmission{}, err
		}
		if !os.SameFile(rootInfo, currentInfo) {
			return TurnAdmission{}, fmt.Errorf("%w: workspace root changed during runner construction", ErrRequestRejected)
		}
		rec = newRec
	}

	// Step 8.
	s.lifecycleMu.Lock()
	if s.closing {
		s.lifecycleMu.Unlock()
		return TurnAdmission{}, fmt.Errorf("%w: shutdown during admission", errServiceClosing)
	}
	runCtx, cancel := context.WithCancel(s.baseCtx) // service lifetime, not the Wails call
	ar := &activeRun{
		identity:       req.Identity,
		workspaceLabel: resolved.WorkspaceName,
		state:          "running",
		cancel:         cancel,
		runner:         rec,
		conv:           conv,
	}
	s.active[req.Identity.RunID] = ar
	s.lifecycleMu.Unlock()
	registered = ar
	conv.state = stateRunning
	conv.active = ar
	conv.runner = rec
	conv.runnerEpoch = resolved.RepoEpoch
	conv.runnerConfigEpoch = cfgEpoch

	// Steps 9-10.
	turn := golem.Turn{
		ThreadID: conv.id,
		RunID:    req.Identity.RunID,
		Message:  req.Message,
		Context:  items,
	}
	committed = true
	*launched = true // the goroutine inherits the registered waitgroup unit
	go s.runTurn(runCtx, cancel, conv, ar, rec, turn)
	return TurnAdmission{State: "accepted", Identity: req.Identity, Destination: dest, Context: receipt}, nil
}

// commitConsentRetry validates the exact pending-consent retry and, under
// lifecycleMu, rechecks closing and transitions the conversation to
// `starting` BEFORE the durable grant/consume. Caller holds conv.mu.
func (s *Service) commitConsentRetry(conv *conversationRecord, req TurnRequest, dest ProviderDestination) error {
	ch := conv.challenge
	if ch == nil || req.ConsentChallengeID == "" || req.ConsentChallengeID != ch.ID || ch.Identity != req.Identity {
		return fmt.Errorf("%w: consent challenge mismatch", ErrRequestRejected)
	}
	if ch.DestinationDigest != dest.Digest || ch.Destination != dest {
		return fmt.Errorf("%w: consent destination changed", ErrRequestRejected)
	}
	s.lifecycleMu.Lock()
	defer s.lifecycleMu.Unlock()
	if s.closing {
		return fmt.Errorf("%w: shutdown during admission", errServiceClosing)
	}
	claim, claimed := s.runClaims[req.Identity.RunID]
	if !claimed || claim != req.Identity {
		return fmt.Errorf("%w: run ID claim mismatch", ErrRequestRejected)
	}
	conv.state = stateStarting
	return nil
}

// commitChallenge atomically claims the run UUID and publishes exactly one
// pending challenge bound to the full identity. Caller holds conv.mu.
func (s *Service) commitChallenge(conv *conversationRecord, id RunIdentity, dest ProviderDestination) (*ConsentChallenge, error) {
	s.lifecycleMu.Lock()
	defer s.lifecycleMu.Unlock()
	if s.closing {
		return nil, fmt.Errorf("%w: shutdown during admission", errServiceClosing)
	}
	if _, claimed := s.runClaims[id.RunID]; claimed {
		return nil, fmt.Errorf("%w: run ID was already used", ErrRequestRejected)
	}
	s.runClaims[id.RunID] = id
	ch := &ConsentChallenge{
		ID:                s.newID(),
		Identity:          id,
		Destination:       dest,
		DestinationDigest: dest.Digest,
		ExpiresAt:         s.now().Add(consentChallengeTTL).UnixMilli(),
	}
	conv.state = statePendingConsent
	conv.challenge = ch
	copied := *ch
	return &copied, nil
}

// commitStarting atomically claims the run UUID for a directly admissible
// run and reserves the `starting` transition. Caller holds conv.mu.
func (s *Service) commitStarting(conv *conversationRecord, id RunIdentity) error {
	s.lifecycleMu.Lock()
	defer s.lifecycleMu.Unlock()
	if s.closing {
		return fmt.Errorf("%w: shutdown during admission", errServiceClosing)
	}
	if _, claimed := s.runClaims[id.RunID]; claimed {
		return fmt.Errorf("%w: run ID was already used", ErrRequestRejected)
	}
	s.runClaims[id.RunID] = id
	conv.state = stateStarting
	return nil
}

// runTurn owns one admitted run: relay nonterminal events immediately,
// buffer the single terminal, and after Run returns release the active
// reservation and finish runner-retirement cleanup BEFORE emitting that
// terminal — the backend handoff that makes listener-driven queue dispatch
// safe.
func (s *Service) runTurn(ctx context.Context, cancel context.CancelFunc, conv *conversationRecord, ar *activeRun, rec *runnerRecord, turn golem.Turn) {
	defer s.wg.Done()
	defer cancel()
	var terminal *RelayedEvent
	assistantOutputBytes := 0
	sink := func(e golem.Event) error {
		if e.RunID != turn.RunID || e.ThreadID != turn.ThreadID {
			// Cross-run/thread event: stop the run; never emit it.
			return fmt.Errorf("golem event identity mismatch: run %q thread %q", e.RunID, e.ThreadID)
		}
		// Only Inspect reads can reach this relay. Refuse an unexpected
		// effect before constructing either Payload or its serialized Raw
		// copy. Never include the rejected preview in diagnostics.
		if e.Type == "tool.started" || e.Type == "tool.finished" {
			var call struct {
				Name string `json:"name"`
			}
			if json.Unmarshal(e.Payload, &call) != nil || !slices.Contains(golemChatTools, call.Name) {
				cancel()
				return errors.New("unexpected tool event in Inspect")
			}
		}
		if e.Type == "message.delta" {
			var delta struct {
				Text string `json:"text"`
			}
			if err := json.Unmarshal(e.Payload, &delta); err != nil {
				cancel()
				return errors.New("golem message.delta payload is invalid")
			}
			if len(delta.Text) > maxAssistantOutputBytes-assistantOutputBytes {
				cancel()
				// Recorded as sinkRefused below, so this cause — not the
				// context.Canceled it provokes — is what the terminal-less
				// fallback sanitizes into its public message.
				return fmt.Errorf("%w: %d bytes", ErrAssistantOutputLimit, maxAssistantOutputBytes)
			}
			assistantOutputBytes += len(delta.Text)
		}
		raw, err := json.Marshal(e)
		if err != nil {
			return fmt.Errorf("marshal golem event: %w", err)
		}
		rel := RelayedEvent{
			Protocol: e.Protocol,
			ThreadID: e.ThreadID,
			RunID:    e.RunID,
			Seq:      e.Seq,
			Type:     e.Type,
			Payload:  e.Payload,
			Raw:      string(raw),
		}
		switch e.Type {
		case "run.finished", "run.failed", "run.canceled":
			terminal = &rel
			return nil
		}
		s.emit(eventGolemEvent, rel)
		return nil
	}

	var sinkRefused error
	_, err := rec.runner.Run(ctx, turn, func(e golem.Event) error {
		refusal := sink(e)
		if refusal != nil && sinkRefused == nil {
			sinkRefused = refusal // first wins, as golem latches it
		}
		return refusal
	})
	logged := err
	if sinkRefused != nil {
		// Golem cancels the run on a sink refusal and joins the refusal with
		// the orchestrator's error, which a provider may report as that
		// cancellation (Ollama does). The refusal is the cause: without this a
		// refused run would classify as a user cancel, unlogged. The joined
		// error is still what gets logged, so a real provider failure behind
		// the refusal stays visible.
		err = sinkRefused
		if logged == nil {
			logged = sinkRefused
		}
	}
	if err != nil && !isCancellationErr(err) {
		// Host-only diagnostics. A Save refused by the session caps is logged
		// distinctly; its public presentation stays the fixed failure message.
		if errors.Is(err, ErrSessionLimit) {
			log.Printf("ai: golem run %s failed: session memory limit: %v", turn.RunID, logged)
		} else {
			log.Printf("ai: golem run %s failed: %v", turn.RunID, logged)
		}
	}

	conv.mu.Lock()
	if conv.runnerStale && conv.runner == rec {
		// Retirement handed this runner to terminal cleanup: quiesce it under
		// the conversation mutex so no re-create can precede full retirement.
		if err := rec.close(); err != nil {
			log.Printf("ai: golem terminal-cleanup retirement runner close: %v", err)
		}
		conv.runner = nil
		conv.runnerStale = false
	}
	if conv.active == ar {
		conv.active = nil
		conv.state = stateIdle
	}
	s.lifecycleMu.Lock()
	if s.active[turn.RunID] == ar {
		delete(s.active, turn.RunID)
	}
	s.lifecycleMu.Unlock()
	conv.mu.Unlock()

	if terminal != nil {
		s.emit(eventGolemEvent, *terminal)
		return
	}
	// No Golem terminal was buffered: emit the separate fixed fallback, never a
	// fabricated golem:event. The gate is the missing terminal, not err — a
	// Runner that returns (result, nil) without emitting a terminal would
	// otherwise leave the frontend queue with a run that never completes.
	ev := RunStatusEvent{Identity: ar.identity, State: "failed"}
	if isCancellationErr(err) {
		ev.State = "canceled"
	} else {
		cause := error(ErrRunFailed)
		if err != nil {
			cause = fmt.Errorf("%w: %w", ErrRunFailed, err)
		}
		ev.Message = SanitizeError(cause).Message
	}
	s.emit(eventGolemRunStatus, ev)
}

func isCancellationErr(err error) bool {
	return errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded)
}

// Cancel cancels by full identity. A registered active run needs only the
// index, so the exact old identity works after the binding changed; a
// pending-consent conversation gets its decline path here instead of a
// fourth Wails API.
func (s *Service) Cancel(id RunIdentity) (bool, error) {
	if s.approvals != nil && s.approvals.cancelRun(id) {
		return true, nil
	}
	s.lifecycleMu.Lock()
	ar := s.active[id.RunID]
	s.lifecycleMu.Unlock()
	if ar != nil {
		if ar.identity != id {
			return false, s.publicErr("cancel", fmt.Errorf("%w: cancel identity mismatch", ErrRequestRejected))
		}
		ar.conv.mu.Lock()
		if ar.conv.active == ar && ar.conv.state == stateRunning {
			ar.conv.state = stateCanceling
		}
		s.lifecycleMu.Lock()
		if s.active[id.RunID] == ar {
			ar.state = "canceling"
		}
		s.lifecycleMu.Unlock()
		ar.conv.mu.Unlock()
		ar.cancel()                       // host context cancellation
		ar.runner.runner.Cancel(id.RunID) // runtime cancellation
		return true, nil
	}
	// Pending-consent decline: consume only the exactly matching challenge.
	s.lifecycleMu.Lock()
	conv := s.conversations[id.ConversationID]
	s.lifecycleMu.Unlock()
	if conv != nil {
		conv.mu.Lock()
		if conv.state == statePendingConsent && conv.challenge != nil && conv.challenge.Identity == id {
			conv.challenge = nil
			conv.state = stateIdle
			conv.mu.Unlock()
			// Emit only after unlocking.
			s.emit(eventGolemRunStatus, RunStatusEvent{Identity: id, State: "canceled"})
			return true, nil
		}
		conv.mu.Unlock()
	}
	return false, s.publicErr("cancel", fmt.Errorf("%w: no matching run or pending challenge", ErrRequestRejected))
}

// ResetConversation deletes the stored conversation behind id so its next turn
// starts a fresh thread. New chat used it until #684 (#361); New chat now
// starts another chat and keeps the one it leaves, so no UI calls this. It
// stays as the deletion #264's Delete chat needs. Unbind and rebind never
// delete, so this explicit reset is the only way a conversation's history is
// dropped.
//
// It takes StartTurn's admission locks in StartTurn's order (the bindingGate
// read lock, then, after the same identity resolution, the conversation mutex)
// and acts only on an idle conversation: pending consent, starting, running
// and canceling all refuse with ErrConversationBusy (conversation_busy). That
// refusal is what keeps cleared history from coming back: runTurn restores
// idle only after Runner.Run returns, so a finishing run's Save has already
// landed, and golem reloads the store at the start of every run, so the next
// turn sees the deletion. The store's revision compare-and-swap refuses stale
// positive revisions but is no deletion barrier: a revision-0 Save recreates
// the thread.
func (s *Service) ResetConversation(id ConversationIdentity) error {
	if err := s.resetConversation(id); err != nil {
		return s.publicErr("reset", err)
	}
	return nil
}

func (s *Service) resetConversation(id ConversationIdentity) error {
	s.bindingGate.RLock()
	defer s.bindingGate.RUnlock()
	if s.isClosing() {
		return fmt.Errorf("%w: reset rejected", errServiceClosing)
	}
	if _, err := s.resolveTurnIdentity(RunIdentity{
		RepoEpoch: id.RepoEpoch, WorkspaceID: id.WorkspaceID, ConversationID: id.ConversationID,
	}); err != nil {
		return err
	}
	conv := s.conversationFor(id.ConversationID)
	conv.mu.Lock()
	defer conv.mu.Unlock()
	s.dropExpiredChallengeLocked(conv)
	if conv.state != stateIdle {
		return fmt.Errorf("%w: conversation is %s", ErrConversationBusy, conv.state)
	}
	// Delete also advances the conversation's generation, so the next opencode
	// request carries a new x-opencode-session value (sessionHeaderID).
	if s.approvals != nil && s.approvals.scope.Chat == id {
		s.retireApprovals()
	}
	s.sessions.Delete(id.ConversationID)
	return nil
}

// ReloadPolicy re-reads the manifest rules when absChangedPath is one of the
// current binding's watched manifests.
func (s *Service) ReloadPolicy(absChangedPath string) bool {
	s.bindingGate.Lock()
	defer s.bindingGate.Unlock()
	b := s.currentBinding()
	if b == nil || !b.policy.Watches(absChangedPath) {
		return false
	}
	s.retireApprovals()
	b.policy.Reload()
	return true
}

// Settings returns the settings projection of the current effective snapshot,
// loading one if none exists. It takes the bindingGate read side FIRST and
// rechecks closing under it. No per-binding source protection runs here: no
// target is published and the projection carries no path or key material. It
// may briefly block behind a reload or bind writer; Status polls share the
// same gate, so this adds no new stall class. While Apply is in its store
// window the cache is projected as it stands: a lookup would queue behind
// Apply's prompt, and Apply refreshes the cache itself when it ends.
func (s *Service) Settings() (SettingsProjection, error) {
	s.bindingGate.RLock()
	if s.isClosing() {
		s.bindingGate.RUnlock()
		return SettingsProjection{}, s.publicErr("settings", fmt.Errorf("%w: settings rejected", errServiceClosing))
	}
	rows, skipStore := s.credentialRowsLocked()
	skipStore = skipStore || s.applying.Load()
	ticket := s.creds.begin()
	s.bindingGate.RUnlock()

	var found transientKeys
	if !skipStore {
		found = s.refreshCredentials(s.storeCtx, rows, false, ticket)
	}

	s.bindingGate.RLock()
	defer s.bindingGate.RUnlock()
	if s.isClosing() {
		return SettingsProjection{}, s.publicErr("settings", fmt.Errorf("%w: settings rejected", errServiceClosing))
	}
	sn := s.snapshotOrBuild()
	return mergeCredentialProjection(s.liveProjection(sn, found), sn.credRows, s.creds, s.credStore.Backend()), nil
}

// RetryCredentials prompts the OS credential store for any store-eligible
// provider rows currently locked (or not yet queried), without reloading
// models.json or swapping the snapshot, and returns the merged projection.
// provider, the projected name whose Retry was used, is read first: the first
// failed lookup ends the retry, so a prompt the user denies for another
// provider cannot keep it unread. Like Settings, it leaves the store alone
// while Apply is in its store window.
func (s *Service) RetryCredentials(provider string) (SettingsProjection, error) {
	s.bindingGate.RLock()
	if s.isClosing() {
		s.bindingGate.RUnlock()
		return SettingsProjection{}, s.publicErr("settings", fmt.Errorf("%w: credential retry rejected", errServiceClosing))
	}
	rows, skipStore := s.credentialRowsLocked()
	skipStore = skipStore || s.applying.Load()
	ticket := s.creds.begin()
	s.bindingGate.RUnlock()

	var found transientKeys
	if !skipStore {
		var retryRows, quietRows []credentialRow
		for _, r := range rows {
			if !r.StoreEligible {
				continue
			}
			entry, ok := s.creds.get(r.Account)
			if !ok || entry.State == credLocked || entry.State == credUnavailable {
				retryRows = append(retryRows, r)
			} else {
				quietRows = append(quietRows, r)
			}
		}
		if i := slices.IndexFunc(retryRows, func(r credentialRow) bool {
			return sanitizeIdentifier(r.Provider) == provider
		}); i > 0 {
			first := retryRows[i]
			copy(retryRows[1:i+1], retryRows[:i])
			retryRows[0] = first
		}
		found = s.refreshCredentialBatch(s.storeCtx, append(retryRows, quietRows...), len(retryRows), ticket)
	}

	s.bindingGate.RLock()
	defer s.bindingGate.RUnlock()
	if s.isClosing() {
		return SettingsProjection{}, s.publicErr("settings", fmt.Errorf("%w: credential retry rejected", errServiceClosing))
	}
	sn := s.snapshotOrBuild()
	// The keys this retry just read stand for their accounts in its own
	// projection while the cache holds those reads, as Settings' do (#459).
	return mergeCredentialProjection(s.liveProjection(sn, found), sn.credRows, s.creds, s.credStore.Backend()), nil
}

// ReloadSettings rebuilds the effective snapshot under the idle barrier:
// after expiring stale challenges every conversation must be exactly idle —
// running AND canceling both count as busy. The rebuild is unconditional (a
// latched load failure is recoverable only here). It registers a lifecycle
// waitgroup unit (Close waits for a mid-flight reload), holds the binding
// writer across busy check, load, swap, AND idle-runner close (matching
// BindRepository's retirement ownership), and emits golem:status-changed
// exactly once after release on success.
func (s *Service) ReloadSettings() (SettingsReloadResult, error) {
	s.lifecycleMu.Lock()
	if s.closing {
		s.lifecycleMu.Unlock()
		return SettingsReloadResult{}, s.publicErr("settings-reload", fmt.Errorf("%w: reload rejected", errServiceClosing))
	}
	s.wg.Add(1)
	s.lifecycleMu.Unlock()
	defer s.wg.Done()

	s.bindingGate.Lock()
	if s.isClosing() {
		s.bindingGate.Unlock()
		return SettingsReloadResult{}, s.publicErr("settings-reload", fmt.Errorf("%w: reload rejected", errServiceClosing))
	}
	if s.conversationsBusy() {
		// The snapshot stays, but its credentials are looked up as a reload's
		// are, unless Apply is in its store window (as in Settings).
		rows, skipStore := s.credentialRowsLocked()
		skipStore = skipStore || s.applying.Load()
		ticket := s.creds.begin()
		s.bindingGate.Unlock()
		var found transientKeys
		if !skipStore {
			found = s.refreshCredentials(s.storeCtx, rows, false, ticket)
		}
		s.bindingGate.RLock()
		defer s.bindingGate.RUnlock()
		cur := s.credentialProjection(s.snapshotOrBuild(), found)
		return SettingsReloadResult{Busy: true, Projection: cur}, nil
	}

	s.snapshotMu.Lock()
	s.snapshot = s.buildSnapshotLocked()
	sn := s.snapshot
	s.snapshotMu.Unlock()

	rows := slices.Clone(sn.credRows)
	skipStore := sn.projection.SourceOrigin == "working_directory"
	ticket := s.creds.begin()

	s.retireCachedRunners("settings-reload")
	s.bindingGate.Unlock()

	var found transientKeys
	if !skipStore {
		found = s.refreshCredentials(s.storeCtx, rows, false, ticket)
	}

	s.emit(EventGolemStatusChanged, nil)
	s.bindingGate.RLock()
	defer s.bindingGate.RUnlock()
	proj := s.credentialProjection(s.snapshotOrBuild(), found)
	return SettingsReloadResult{Busy: false, Projection: proj}, nil
}

// conversationsBusy reports whether the idle barrier must refuse: after
// expiring stale challenges, every conversation has to be exactly idle —
// running AND canceling both count as busy, and so does an unexpired pending
// consent challenge. So does a commit generation still holding its
// StagedScope (#610). Caller holds the bindingGate WRITER, which is what makes
// the answer stable for the operation that acts on it.
func (s *Service) conversationsBusy() bool {
	if s.generations.Load() > 0 || s.applying.Load() || s.listingCancel != nil {
		return true
	}
	for _, conv := range s.conversationsSnapshot() {
		conv.mu.Lock()
		s.dropExpiredChallengeLocked(conv)
		busy := conv.state != stateIdle
		conv.mu.Unlock()
		if busy {
			return true
		}
	}
	return false
}

// retireCachedRunners closes every cached runner and drops it from its
// conversation. Caller holds the bindingGate WRITER and has established that
// every conversation is idle, so the close happens while no admission can
// construct a replacement before its predecessor fully quiesced — the
// ownership rule BindRepository's retirement follows. A close failure is
// host-only: it never resurrects the cache entry and never turns an already
// published configuration into a false failure.
func (s *Service) retireCachedRunners(op string) {
	s.retireApprovals()
	for _, conv := range s.conversationsSnapshot() {
		conv.mu.Lock()
		rec := conv.runner
		conv.runner = nil
		conv.runnerStale = false
		conv.mu.Unlock()
		if rec != nil {
			if err := rec.close(); err != nil {
				log.Printf("ai: golem %s runner close: %v", op, err)
			}
		}
	}
}

// ---------------------------------------------------------------------------
// Settings writes (spec §5.2). Two calls, one pipeline: Apply/Create prepare
// and either publish or ask for consent, and Confirm re-runs the SAME
// preparation from fresh reads before recording the grant and publishing.
// Nothing is retained between them but the challenge record below.
// ---------------------------------------------------------------------------

// settingsChallengeRecord is the short-lived consent record behind one issued
// token. It holds NO document, request, draft, path, or key value: only the
// expiry, the operation kind, the canonical target and request digests, and
// the destinations the user was actually shown and would be granting.
// Everything else Call 2 needs it recomputes.
type settingsChallengeRecord struct {
	expiresAt     int64
	mode          applyMode
	targetDigest  string
	requestDigest string
	grants        []ReachableDestination
	// revision is set by grant-only and explicit listing records. The write path stages its own
	// revision inside requestDigest; the approve path stages nothing at all, so
	// the revision it read is the only thing that can prove the listing the
	// user approved still describes the active configuration (R3/I17).
	revision string
}

// matches reports whether a fresh preparation still describes the write the
// user approved. Both digests are compared in constant time: they are the
// values an attacker could otherwise probe for. The request digest binds the
// complete pre and post destination SETS, so a fresh preparation that reaches
// anywhere else can never reproduce it.
func (r *settingsChallengeRecord) matches(targetDigest, requestDigest string) bool {
	return constantTimeEqual(r.targetDigest, targetDigest) &&
		constantTimeEqual(r.requestDigest, requestDigest)
}

// ApplySettings is Call 1 against an existing target.
func (s *Service) ApplySettings(req SettingsApplyRequest) (SettingsApplyResult, error) {
	return s.writeSettings("", req, applyModeExisting)
}

// CreateSettings is Call 1 for a missing target.
func (s *Service) CreateSettings(req SettingsApplyRequest) (SettingsApplyResult, error) {
	return s.writeSettings("", req, applyModeCreate)
}

// ConfirmSettingsApply is Call 2. The frontend resends the complete request
// because Call 1 retained none of it; the operation kind comes from the
// challenge record, so one binding serves both entry points.
func (s *Service) ConfirmSettingsApply(req ConfirmSettingsApplyRequest) (SettingsApplyResult, error) {
	if !validChallengeTokenShape(req.ChallengeToken) {
		// A token this shape can never have been issued, so there is nothing to
		// look up and nothing to consume.
		return *conflictChallenge(consentUnchanged), nil
	}
	// The mode is a placeholder: the consumed record's operation replaces it.
	return s.writeSettings(req.ChallengeToken, req.Request, applyModeExisting)
}

// CancelSettingsApply invalidates one issued challenge. Amendment 9: it takes
// the settings-challenge mutex and NOTHING else — not the idle barrier, not
// the snapshot mutex — so it returns immediately even while a turn holds the
// barrier. It is an atomic map removal and therefore idempotent: an absent,
// expired, or already consumed token is already cancelled.
func (s *Service) CancelSettingsApply(token string) CancelSettingsApplyResult {
	s.takeSettingsChallenge(token)
	return CancelSettingsApplyResult{Status: "cancelled"}
}

// CancelApplyStoreWait ends the store wait of every Apply running now and of
// every one that starts before ResumeApplyStoreWait, so a quit is not held up
// by an unanswered unlock prompt: a call still waiting for the store starts
// nothing, and one already open is abandoned. An Apply that needs the store
// and has not reached its store window is busy (writeSettings) and writes
// nothing; one already past that check opens the window cancelled, its first
// operation fails, and Apply returns the outcome runStoreOps reports. A
// post-save credential refresh stops where it is, and Apply returns its saved
// result. Turns and Settings are untouched. Takes lifecycleMu alone.
func (s *Service) CancelApplyStoreWait() {
	s.lifecycleMu.Lock()
	cancel := s.applyStoreCancel
	s.lifecycleMu.Unlock()
	cancel()
}

// ResumeApplyStoreWait lets Applies that start from now wait on the store
// again, once the close that called CancelApplyStoreWait is cancelled. Takes
// lifecycleMu alone.
func (s *Service) ResumeApplyStoreWait() {
	s.lifecycleMu.Lock()
	defer s.lifecycleMu.Unlock()
	if s.applyStoreCtx.Err() != nil {
		s.applyStoreCtx, s.applyStoreCancel = context.WithCancel(s.storeCtx)
	}
}

// takeSettingsChallenge atomically removes and returns the record for token,
// or nil when there is no live one. The scan is linear and compares every key
// in constant time: a map lookup keyed by the secret would leak it through
// hashing and probe timing, and the map only ever holds the handful of
// challenges one user can have outstanding inside the TTL.
func (s *Service) takeSettingsChallenge(token string) *settingsChallengeRecord {
	s.challengeMu.Lock()
	defer s.challengeMu.Unlock()
	var key string
	var record *settingsChallengeRecord
	for candidate, rec := range s.pendingApplies {
		if constantTimeEqual(candidate, token) {
			key, record = candidate, rec
		}
	}
	if record == nil {
		return nil
	}
	delete(s.pendingApplies, key)
	if s.now().UnixMilli() > record.expiresAt {
		return nil // expired: invalid, and correctly removed on the way out
	}
	return record
}

// installSettingsChallenge publishes one pending record and returns its token.
// Expired records are pruned here, which is what keeps the map bounded by the
// TTL rather than by the number of calls.
func (s *Service) installSettingsChallenge(record *settingsChallengeRecord) string {
	token := newChallengeToken()
	s.challengeMu.Lock()
	defer s.challengeMu.Unlock()
	now := s.now().UnixMilli()
	for key, rec := range s.pendingApplies {
		if now > rec.expiresAt {
			delete(s.pendingApplies, key)
		}
	}
	s.pendingApplies[token] = record
	return token
}

// needsStoreProbe reports whether the request can write the store or carries
// a key destination, so Apply probes the store before deciding. A key-clear
// counts: whether it also deletes a stored key depends on the store's state.
func needsStoreProbe(req SettingsApplyRequest) bool {
	if req.KeyDestination != "" {
		return true
	}
	for _, c := range req.Changes {
		if c.Kind == changeKindProviderKeySet ||
			c.Kind == changeKindProviderKeyClear ||
			c.Kind == changeKindProviderKeyMigrate ||
			(c.Kind == changeKindProviderRemove && c.DeleteStoredKey) {
			return true
		}
	}
	return false
}

// storeOpAccounts lists the accounts ops can change: Apply's store window
// drops older refresh answers for these alone.
func storeOpAccounts(ops []storeOp) []string {
	accounts := make([]string, len(ops))
	for i, op := range ops {
		accounts[i] = op.Account
	}
	return accounts
}

// applyDoneStoreOpsToCache records the store operations that succeeded, with
// no extra store read. It returns each stored key with its write's ticket.
func (s *Service) applyDoneStoreOpsToCache(done []storeOp) transientKeys {
	var stored transientKeys
	for _, op := range done {
		switch op.Kind {
		case storeOpSet, storeOpMigrate:
			ticket := s.creds.put(op.Account, credEntry{State: credFound, Key: op.Secret})
			if stored == nil {
				stored = transientKeys{}
			}
			stored[op.Account] = foundRead{key: op.Secret, read: ticket}
		case storeOpDelete:
			ticket := s.creds.put(op.Account, credEntry{State: credNotFound})
			if stored == nil {
				stored = transientKeys{}
			}
			stored[op.Account] = foundRead{read: ticket}
		}
	}
	if len(done) > 0 {
		s.creds.setStoreState(storeAvailable)
	}
	return stored
}

// errUnknownStoreOp refuses a storeOp built without a kind: it fails like a
// refused store call instead of reaching the store.
var errUnknownStoreOp = errors.New("ai: store operation has no known kind")

type storeOpFailure struct {
	storeOp
	code string
}

// runStoreOps runs the pending store operations one at a time and stops at
// the first failure. Only a call the store reported doing is read back, with a
// quiet Get, and its outcome is what that read shows: go-keyring's Linux Delete
// reports success when the unlock prompt is dismissed, and a delete whose item
// is still there cannot be told from a duplicate item, so a read that does not
// show the wanted state is uncertain. A failed call is never read back:
// locked means the store did nothing, a timeout's result is unknown, and on
// Linux an interactive Get can unlock first. done is
// every operation that reached its wanted state, for the cache; a delete that
// found nothing or a migration that found the same key is done with no
// effect, so it never makes a later failure partial. storeCtx ends every call
// (CancelApplyStoreWait). Must be called with NO Service lock held.
func (s *Service) runStoreOps(storeCtx context.Context, ops []storeOp) (outcome string, done []storeOp, failed *storeOpFailure) {
	refusedOutcome := credentialOutcomeUnchanged
	for i := range ops {
		op := ops[i]
		ctx, cancel := context.WithTimeout(storeCtx, storePromptTimeout)
		if op.Kind == storeOpMigrate {
			// A file key shadows the shared item, so the projection cannot tell
			// whether this move would overwrite another configuration's key.
			// The store interface has no atomic create-if-absent operation.
			// Another process can populate the account between Get and Set.
			stored, err := s.credStore.Get(ctx, op.Account)
			switch {
			case err == nil:
				cancel()
				if stored != op.Secret {
					return refusedOutcome, done, &storeOpFailure{op, codeKeyMigrationConflict}
				}
				done = append(done, op)
				continue
			case !errors.Is(err, ErrCredentialNotFound):
				// Even a timed-out read could not have changed the item.
				cancel()
				return refusedOutcome, done, &storeOpFailure{op, codeCredentialStoreFailed}
			}
		}
		var err error
		switch op.Kind {
		case storeOpSet, storeOpMigrate:
			err = s.credStore.Set(ctx, op.Account, op.Secret)
		case storeOpDelete:
			err = s.credStore.Delete(ctx, op.Account)
		default:
			log.Printf("ai: store operation has no known kind (%d)", op.Kind)
			err = errUnknownStoreOp
		}
		cancel()
		switch {
		case errors.Is(err, ErrCredentialStoreTimeout):
			return credentialOutcomeUncertain, done, &storeOpFailure{op, codeCredentialStoreFailed}
		case op.Kind == storeOpDelete && errors.Is(err, ErrCredentialNotFound):
			done = append(done, op)
			continue
		case err != nil:
			return refusedOutcome, done, &storeOpFailure{op, codeCredentialStoreFailed}
		}

		getCtx, gcancel := context.WithTimeout(withQuietRead(storeCtx), storeQuietTimeout)
		got, gerr := s.credStore.Get(getCtx, op.Account)
		gcancel()
		wanted := gerr == nil && got == op.Secret
		if op.Kind == storeOpDelete {
			wanted = errors.Is(gerr, ErrCredentialNotFound)
		}
		if !wanted {
			return credentialOutcomeUncertain, done, &storeOpFailure{op, codeCredentialStoreFailed}
		}
		refusedOutcome = credentialOutcomePartial
		done = append(done, op)
	}
	return credentialOutcomeApplied, done, nil
}

// writeSettings is the whole write path. token is empty for Call 1 and the
// challenge token for Call 2; mode is the caller's for Call 1 and the
// record's for Call 2.
//
// The idle barrier is held from the busy check through save, snapshot
// publication, and runner retirement, so no turn can be admitted against a
// configuration that is mid-publication. Only a closing service fails the
// call: every other outcome is a closed §5.6 domain result.
func (s *Service) writeSettings(token string, req SettingsApplyRequest, mode applyMode) (SettingsApplyResult, error) {
	const op = "settings-write"
	s.lifecycleMu.Lock()
	if s.closing {
		s.lifecycleMu.Unlock()
		return SettingsApplyResult{}, s.publicErr(op, fmt.Errorf("%w: settings write rejected", errServiceClosing))
	}
	s.wg.Add(1)
	// Every store call of this Apply, the post-save refresh's too, ends when a
	// quit cancels this context (CancelApplyStoreWait).
	storeCtx := s.applyStoreCtx
	s.lifecycleMu.Unlock()
	defer s.wg.Done()

	// Registered FIRST so LIFO runs it LAST: every emit happens after the
	// barrier below is released.
	var after []string
	defer func() {
		for _, name := range after {
			s.emit(name, nil)
		}
	}()

	// Probe the store outside bindingGate when the request needs a fresh
	// destination/availability check, skipping working-directory configs.
	// Apply decides by this answer whatever else lands meanwhile; the cache
	// records it under a ticket taken before the probe, so a probe that
	// stalled cannot overwrite a newer summary. No ticket is taken while
	// another Apply is in its store window: this one will be refused busy. A
	// pending close (storeCtx cancelled) starts no probe, and one it cuts short
	// is no answer: Apply is busy below.
	storeState := s.creds.storeState()
	storeBound := false
	var probeOrigin *sourceOrigin
	if needsStoreProbe(req) {
		_, origin, _ := discoverAgentConfigSource()
		probeOrigin = &origin
		storeBound = origin != originWorkingDirectory
	}
	if storeBound && storeCtx.Err() == nil {
		var ticket uint64
		s.bindingGate.RLock()
		if !s.applying.Load() {
			ticket = s.creds.begin()
		}
		s.bindingGate.RUnlock()
		probeCtx, cancel := context.WithTimeout(storeCtx, storeProbeTimeout)
		probeResult := s.credStore.Probe(probeCtx)
		probed := probeStoreState(probeResult)
		cancel()
		if storeCtx.Err() == nil {
			storeState = probed
			if probed == storeAvailable || probed == storeLocked {
				// Seen there by the time the probe returned: an unavailable
				// read meanwhile is dropped too, as a refresh's probe does.
				s.creds.reached(s.creds.begin(), probed)
			}
			if ticket != 0 {
				s.creds.publishStoreState(ticket, ticket, probeResult, false)
			}
		}
	}

	s.bindingGate.Lock()
	gateHeld := true
	defer func() {
		if gateHeld {
			s.bindingGate.Unlock()
		}
	}()
	if s.isClosing() {
		return SettingsApplyResult{}, s.publicErr(op, fmt.Errorf("%w: settings write rejected", errServiceClosing))
	}
	// Busy is the one nonterminal result: nothing is consumed, nothing is
	// written, and the same token retries. A pending close is busy too for an
	// Apply that needs the store: it has no fresh answer (the cached state may
	// be older than the store, so a key could go where a probe would refuse)
	// and its store calls would fail at once.
	if s.conversationsBusy() || (storeBound && storeCtx.Err() != nil) {
		return SettingsApplyResult{Status: "busy"}, nil
	}

	var record *settingsChallengeRecord
	if token != "" {
		if record = s.takeSettingsChallenge(token); record == nil {
			return *conflictChallenge(consentUnchanged), nil
		}
		// From here every result is terminal for this token.
		mode = record.mode
		// A grant-only challenge approves destinations and authorizes no
		// document write. Refusing it HERE — before its mode can reach request
		// validation, which has no rules for it — is what makes the refusal the
		// §5.2 conflict rather than an argument diagnostic.
		if mode != applyModeExisting && mode != applyModeCreate {
			return *conflictChallenge(consentUnchanged), nil
		}
		if err := validateConfirmSettingsApplyRequest(
			ConfirmSettingsApplyRequest{ChallengeToken: token, Request: req}, mode); err != nil {
			return *blockingDiagnostics(Diagnostic{Code: codeInvalidArgument}), nil
		}
	}

	prepared, result, conflictRows := prepareSettingsApplyFor(s.baseCtx, req, mode, storeState, probeOrigin, s.explainer)
	if result != nil {
		if result.Projection != nil {
			// The conflict projection reads the cache for the target it reloaded
			// and makes no store call.
			merged := mergeCredentialProjection(*result.Projection, conflictRows, s.creds, s.credStore.Backend())
			result.Projection = &merged
		}
		return *result, nil
	}
	// Both destination sets come from the freshly prepared documents, never
	// from a draft or a cached snapshot.
	explain := s.explainer(prepared.target.origin == originWorkingDirectory)
	preSet := reachableDestinations(prepared.prior, explain.explain(prepared.prior, nil, forGate))
	postSet := reachableDestinations(prepared.doc.Config(), explain.explain(prepared.doc.Config(), nil, forGate))
	listings, valid := plannedListings(req, prepared.doc.Config())
	if !valid {
		return *blockingDiagnostics(Diagnostic{Code: codeInvalidArgument}), nil
	}
	targetDigest := prepared.target.identityDigest()
	requestDigest := canonicalApplyDigest(req, mode, targetDigest, destinationsOf(preSet), destinationsOf(postSet), listings...)

	outcome := consentUnchanged
	if record == nil {
		missing := missingApplyGrants(preSet, postSet, listings, s.consent)
		if len(missing) > 0 {
			// Nothing is written and the Document is discarded with this frame.
			expiresAt := s.now().Add(consentChallengeTTL).UnixMilli()
			challengeToken := s.installSettingsChallenge(&settingsChallengeRecord{
				expiresAt: expiresAt, mode: mode, targetDigest: targetDigest,
				requestDigest: requestDigest, grants: missing,
			})
			return SettingsApplyResult{Status: "consent_required", Challenge: &ApplyChallenge{
				Token: challengeToken, ExpiresAt: expiresAt,
				Destinations: applyDestinations(missing),
			}}, nil
		}
	} else {
		if !record.matches(targetDigest, requestDigest) {
			return *conflictChallenge(consentUnchanged), nil
		}
		// Consent persistence and config publication are two honest commits:
		// the grants must succeed before a remote config can become live.
		// An empty batch is unreachable today — Call 1 only issues a challenge
		// when it found at least one missing destination — and the guard
		// deliberately skips the degraded-flag reset rather than clearing a
		// degradation nothing in this call proved gone.
		if len(record.grants) > 0 {
			if err := s.grantSettingsDestinations(record.grants, &after); err != nil {
				return *withConsentOutcome(
					blockingDiagnostics(Diagnostic{Code: codeConsentStoreFailed}), consentUncertain), nil
			}
			outcome = consentRecorded
		}
	}

	// Both write paths hand off only after publication. A listing cannot make
	// its own Apply pass or turn a committed save into a retryable failure.
	finish := func(res SettingsApplyResult, done []storeOp) SettingsApplyResult {
		stored := s.applyDoneStoreOpsToCache(done)
		if res.Status != "applied" {
			return res
		}
		sn := s.snapshotOrBuild()
		ticket := s.creds.begin()
		var cancel context.CancelFunc
		if len(listings) > 0 {
			storeCtx, cancel = context.WithTimeout(storeCtx, listingTimeout)
			s.listingCancel = cancel
			defer s.releaseListing()
		}
		s.bindingGate.Unlock()
		gateHeld = false
		var keys transientKeys
		if len(listings) > 0 && matchesPublishedConfig(sn, prepared, mode) {
			res.ListingOutcomes, keys = s.runListings(storeCtx, sn, listings, stored)
		} else {
			res.ListingOutcomes = skippedListings(listings)
			keys = s.postApplyKeys(storeCtx, sn, stored, ticket)
		}
		s.bindingGate.RLock()
		defer s.bindingGate.RUnlock()
		projection := s.credentialProjection(s.snapshotOrBuild(), keys)
		reconcileListingOutcomes(res.ListingOutcomes, projection)
		res.Projection = &projection
		return res
	}
	if len(prepared.storeOps) == 0 {
		return finish(s.publishSettingsWrite(prepared, mode, outcome, &after), nil), nil
	}

	// Pending store operations exist: run prepareCreateTarget before the
	// unlocked store window so Create races never touch the store.
	if mode == applyModeCreate {
		if refusal := s.prepareCreateTarget(prepared.target.path); refusal != nil {
			res := withConsentOutcome(refusal, outcome)
			// No store operation ran, so no typed key reached the store. The
			// form keeps the typed keys for the diagnostics result
			// (config_save_failed) and drops them for the conflict (something
			// is already at the target).
			res.CredentialOutcome = credentialOutcomeUnchanged
			return *res, nil
		}
	}

	s.applying.Store(true)
	s.creds.openWindow(storeOpAccounts(prepared.storeOps))
	s.bindingGate.Unlock()
	gateHeld = false

	credOutcome, doneOps, failedOp := s.runStoreOps(storeCtx, prepared.storeOps)

	s.bindingGate.Lock()
	gateHeld = true
	s.applying.Store(false)

	var unchanged []string
	if failedOp != nil {
		s.applyDoneStoreOpsToCache(doneOps)
		// An operation whose result is unknown may still have changed the
		// store (an uncertain Set can land later), so the next lookup reads
		// its account again. One refused or never reached left the store as
		// it was: its window is undone, so the refresh answer it dropped
		// lands after all instead of the entry outliving the store.
		settled := make(map[string]bool, len(doneOps))
		for _, op := range doneOps {
			settled[op.Account] = true
		}
		for _, op := range prepared.storeOps {
			switch {
			case settled[op.Account]:
			case credOutcome == credentialOutcomeUncertain && op.Account == failedOp.Account:
				s.creds.forget(op.Account)
			default:
				unchanged = append(unchanged, op.Account)
			}
		}
	}
	s.creds.settleWindow(storeOpAccounts(prepared.storeOps), unchanged)

	if s.isClosing() {
		// The app is shutting down: no UI is left to act on the store outcome.
		return SettingsApplyResult{}, s.publicErr(op, fmt.Errorf("%w: settings write rejected", errServiceClosing))
	}

	if failedOp != nil {
		res := withConsentOutcome(
			blockingDiagnostics(Diagnostic{
				Code:        failedOp.code,
				SubjectKind: "provider",
				SubjectName: failedOp.Provider,
			}),
			outcome,
		)
		res.CredentialOutcome = credOutcome
		return *res, nil
	}

	res := s.publishSettingsWrite(prepared, mode, outcome, &after)
	res.CredentialOutcome = credOutcome
	return finish(res, doneOps), nil
}

// grantSettingsDestinations commits the challenge's whole batch with one
// atomic write. On error nothing is published by the caller and the outcome
// is uncertain: memory keeps the prior authority, while the complete batch
// may already be durable on disk (never a subset) — spec D2.
func (s *Service) grantSettingsDestinations(grants []ReachableDestination, after *[]string) error {
	if err := s.consent.GrantMany(destinationsOf(grants)); err != nil {
		log.Printf("ai: golem consent batch grant failed: %v", err)
		if s.setConsentDegraded(err) {
			*after = append(*after, EventGolemStatusChanged)
		}
		return err
	}
	if s.clearConsentDegraded() {
		*after = append(*after, EventGolemStatusChanged)
	}
	return nil
}

// publishSettingsWrite is Step S: save, publish the new snapshot, and retire
// the old cached runners — all under the idle barrier the caller still holds.
// Replacement runners are created lazily on the next run.
func (s *Service) publishSettingsWrite(prepared *preparedSettingsApply, mode applyMode, outcome string, after *[]string) SettingsApplyResult {
	var err error
	if !targetStillActive(mode, prepared.target) {
		// A store write can hold the save off for as long as an unlock prompt
		// stays open: never write a file discovery no longer reads.
		err = config.ErrRevisionConflict
	} else if mode == applyModeCreate {
		if refusal := s.prepareCreateTarget(prepared.target.path); refusal != nil {
			return *withConsentOutcome(refusal, outcome)
		}
		err = prepared.doc.SaveNew(prepared.target.path)
	} else if prepared.unchanged {
		// Only the store changed: keep the user's bytes, but refuse as a save
		// would if the file moved while the store call ran.
		err = verifyTargetRevision(prepared.target)
	} else {
		err = replaceTarget(prepared.doc, prepared.target)
	}
	warning, refusal := saveOutcome(err)
	if refusal != nil {
		logSettingsSaveFailure("save", err)
		return *withConsentOutcome(refusal, outcome)
	}
	// The bytes are live (durability uncertainty included). Publish before the
	// barrier is released so the next admission sees the new configuration.
	s.snapshotMu.Lock()
	s.snapshot = s.buildSnapshotLocked()
	sn := s.snapshot
	s.snapshotMu.Unlock()
	s.retireCachedRunners("settings-write")
	*after = append(*after, EventGolemStatusChanged)
	// Both callers replace this with the live projection once the write lock
	// is released; reading the store here would hold the writer for it.
	projection := sn.projection.clone()
	return SettingsApplyResult{Status: "applied", Projection: &projection, Warning: warning}
}

// prepareCreateTarget establishes the Create destination: a real, non-symlink,
// owner-only parent directory and a target that does not exist in ANY form —
// including one discovery could not see, such as a dangling symlink. SaveNew
// owns the create-only 0600 publication itself.
func (s *Service) prepareCreateTarget(path string) *SettingsApplyResult {
	dir := filepath.Dir(path)
	if err := filesystem.EnsureDirPerm(s.fs, dir, 0o700); err != nil {
		logSettingsSaveFailure("create parent", err)
		return blockingDiagnostics(Diagnostic{Code: codeConfigSaveFailed})
	}
	info, err := filesystem.Lstat(s.fs, dir)
	if err != nil {
		logSettingsSaveFailure("create parent probe", err)
		return blockingDiagnostics(Diagnostic{Code: codeConfigSaveFailed})
	}
	if err := verifyPrivateMode(info, true); err != nil {
		logSettingsSaveFailure("create parent mode", err)
		return blockingDiagnostics(Diagnostic{Code: codeConfigSaveFailed})
	}
	switch _, err := filesystem.Lstat(s.fs, path); {
	case err == nil:
		return conflictTarget(nil) // something is there that discovery could not see
	case errors.Is(err, fs.ErrNotExist):
		return nil
	default:
		logSettingsSaveFailure("create target probe", err)
		return blockingDiagnostics(Diagnostic{Code: codeConfigSaveFailed})
	}
}

// logSettingsSaveFailure host-logs a save-side failure WITHOUT its cause: a
// save error carries the target path, and §5.4 keeps paths out of the log the
// same way it keeps them off the Wails boundary. The upstream diagnostic code
// is bounded and is the only detail worth keeping.
func logSettingsSaveFailure(stage string, err error) {
	if d, ok := config.DiagnosticOf(err); ok {
		log.Printf("ai: golem settings %s failed: code=%s", stage, d.Code)
		return
	}
	log.Printf("ai: golem settings %s failed", stage)
}

// ---------------------------------------------------------------------------
// Grant-only approval of missing destinations (spec D13). Two calls that share
// the settings write's prologue and its consent commit, and NOTHING else: no
// document is prepared, saved, or published, and no projection is rebuilt.
// Cancel is the settings flow's own CancelSettingsApply, which is mode-blind.
// ---------------------------------------------------------------------------

// PrepareDestinationGrants is Call 1: it reads the ACTIVE configuration and
// asks about every remote destination the agent route reaches that is not
// already granted. A nil prior set is what makes this the whole ungranted
// batch rather than a delta (D13) — with no staged edit there is no
// destination the user has already been living with.
//
// Nothing is written and nothing is retained but the challenge record, which
// binds both halves of the target identity: the file (digest) and its contents
// (revision).
func (s *Service) PrepareDestinationGrants() (DestinationGrantsResult, error) {
	const op = "destination-grants-prepare"
	s.lifecycleMu.Lock()
	if s.closing {
		s.lifecycleMu.Unlock()
		return DestinationGrantsResult{}, s.publicErr(op, fmt.Errorf("%w: approval rejected", errServiceClosing))
	}
	s.wg.Add(1)
	s.lifecycleMu.Unlock()
	defer s.wg.Done()

	s.bindingGate.Lock()
	defer s.bindingGate.Unlock()
	if s.isClosing() {
		return DestinationGrantsResult{}, s.publicErr(op, fmt.Errorf("%w: approval rejected", errServiceClosing))
	}
	if s.conversationsBusy() {
		return DestinationGrantsResult{Status: "busy"}, nil
	}

	// An unavailable store cannot answer "already granted", so every listing it
	// produced would be a guess and every confirmation would fail.
	if !s.consent.Available() {
		return DestinationGrantsResult{Status: "unavailable"}, nil
	}
	target, loaded, missing, err := activeGrantTarget()
	if missing {
		return DestinationGrantsResult{Status: "none"}, nil
	}
	if err != nil || exceedsProjectionBounds(loaded.Config) {
		// No detail: the settings projection's own diagnostics already name
		// what is wrong with the configuration (§5.4).
		return DestinationGrantsResult{Status: "config_invalid"}, nil
	}
	explain := s.explainer(loaded.Origin == originWorkingDirectory)
	grants := newRemoteDestinations(nil, reachableDestinations(loaded.Config, explain.explain(loaded.Config, nil, forGate)), s.consent)
	if len(grants) == 0 {
		return DestinationGrantsResult{Status: "none"}, nil
	}
	expiresAt := s.now().Add(consentChallengeTTL).UnixMilli()
	token := s.installSettingsChallenge(&settingsChallengeRecord{
		expiresAt: expiresAt, mode: applyModeGrantOnly,
		targetDigest: target.identityDigest(), revision: loaded.Revision, grants: grants,
	})
	return DestinationGrantsResult{Status: "consent_required", Challenge: &ApplyChallenge{
		Token: token, ExpiresAt: expiresAt, Destinations: applyDestinations(grants),
	}}, nil
}

// ConfirmDestinationGrants is Call 2: it consumes the token and records the
// approved batch. The token carries everything the call needs, so nothing is
// resent — there is no request to resend.
//
// Freshness (R3/I17): the configuration is reloaded and BOTH halves of the
// binding are compared. A file that moved, or contents that changed, means the
// listing the user approved no longer describes what is active, so the answer
// is conflict — the token is already consumed and the user re-prepares against
// what is there now. The settings-write path refuses a grant-only record
// symmetrically (writeSettings), so neither flow can spend the other's token.
func (s *Service) ConfirmDestinationGrants(token string) (DestinationGrantsResult, error) {
	const op = "destination-grants-confirm"
	s.lifecycleMu.Lock()
	if s.closing {
		s.lifecycleMu.Unlock()
		return DestinationGrantsResult{}, s.publicErr(op, fmt.Errorf("%w: approval rejected", errServiceClosing))
	}
	s.wg.Add(1)
	s.lifecycleMu.Unlock()
	defer s.wg.Done()

	// Registered FIRST so LIFO runs it LAST: every emit happens after the
	// barrier below is released.
	var after []string
	defer func() {
		for _, name := range after {
			s.emit(name, nil)
		}
	}()

	s.bindingGate.Lock()
	defer s.bindingGate.Unlock()
	if s.isClosing() {
		return DestinationGrantsResult{}, s.publicErr(op, fmt.Errorf("%w: approval rejected", errServiceClosing))
	}
	if s.conversationsBusy() {
		// Busy is the one nonterminal result: nothing is consumed, nothing is
		// recorded, and the same token retries.
		return DestinationGrantsResult{Status: "busy"}, nil
	}

	if !validChallengeTokenShape(token) {
		// A token this shape can never have been issued, so there is nothing to
		// look up and nothing to consume.
		return DestinationGrantsResult{Status: "conflict"}, nil
	}
	record := s.takeSettingsChallenge(token)
	// From here every result is terminal for this token.
	if record == nil || record.mode != applyModeGrantOnly {
		return DestinationGrantsResult{Status: "conflict"}, nil
	}
	target, loaded, _, err := activeGrantTarget()
	if err != nil || !constantTimeEqual(target.identityDigest(), record.targetDigest) ||
		!constantTimeEqual(loaded.Revision, record.revision) {
		return DestinationGrantsResult{Status: "conflict"}, nil
	}
	// Reachability reads the evidence as it is now (#459, design §2.2): an
	// answer golem saved since the challenge can change which destinations
	// Golem would send to, with models.json untouched.
	explain := s.explainer(loaded.Origin == originWorkingDirectory)
	fresh := newRemoteDestinations(nil, reachableDestinations(loaded.Config, explain.explain(loaded.Config, nil, forGate)), s.consent)
	if staleGrants(record.grants, fresh, s.consent) {
		return DestinationGrantsResult{Status: "conflict"}, nil
	}
	if err := s.grantSettingsDestinations(record.grants, &after); err != nil {
		return DestinationGrantsResult{Status: "uncertain"}, nil
	}
	// The recorded grants moved the destination policy, so the status changes
	// whether or not the degraded flag also cleared — one announcement, never
	// two.
	if !slices.Contains(after, EventGolemStatusChanged) {
		after = append(after, EventGolemStatusChanged)
	}
	return DestinationGrantsResult{Status: "granted"}, nil
}

// staleGrants reports whether a challenge's grants no longer match what the
// evidence gives now: a destination it never asked about needs consent, or
// one it asked about is neither needed nor already granted.
func staleGrants(asked, fresh []ReachableDestination, consent *ConsentStore) bool {
	want := make(map[string]bool, len(asked))
	for _, d := range asked {
		want[d.Destination.Digest] = true
	}
	for _, d := range fresh {
		if !want[d.Destination.Digest] {
			return true
		}
		delete(want, d.Destination.Digest)
	}
	for digest := range want {
		if !consent.Has(digest) {
			return true
		}
	}
	return false
}

// Close shuts the service down. The first call marks `closing` under
// lifecycleMu alone — active registration uses the same mutex, so a run is
// either in the cancellation snapshot or rolls back, and no positive wg.Add
// can occur after the mark — then starts exactly one background shutdown.
// Every call, including the first, selects the finished shutdown against its
// own context: a deadline returns ctx.Err() while the shutdown continues,
// and a later Close observes the same final result.
func (s *Service) Close(ctx context.Context) error {
	s.closeOnce.Do(func() {
		s.lifecycleMu.Lock()
		s.closing = true
		s.retireApprovals()
		cancels := make([]context.CancelFunc, 0, len(s.active))
		for _, ar := range s.active {
			cancels = append(cancels, ar.cancel)
		}
		s.lifecycleMu.Unlock()
		s.storeCancel()
		go s.shutdown(cancels)
	})
	select {
	case <-s.closeDone:
		return s.closeErr
	case <-ctx.Done():
		return ctx.Err()
	}
}

// shutdown is the single background finisher: retire the final binding under
// the binding writer (waiting out any in-flight admission), cancel the
// snapshotted active runs, wait for every pre-mark admission/run unit, then
// close all collected/cached runner records through their sync.Once.
func (s *Service) shutdown(cancels []context.CancelFunc) {
	s.bindingGate.Lock()
	var idle []*runnerRecord
	if old := s.currentBinding(); old != nil {
		s.bindings.Unbind()
		idle = s.retireBinding(old) // detaches the current policy
		s.setBinding(nil)
	}
	s.bindingGate.Unlock()
	for _, cancel := range cancels {
		cancel()
	}
	s.wg.Wait()
	var errs []error
	for _, rec := range idle {
		if err := rec.close(); err != nil {
			errs = append(errs, err)
		}
	}
	for _, conv := range s.conversationsSnapshot() {
		conv.mu.Lock()
		rec := conv.runner
		conv.runner = nil
		conv.runnerStale = false
		conv.mu.Unlock()
		if rec != nil {
			if err := rec.close(); err != nil {
				errs = append(errs, err)
			}
		}
	}
	s.baseCancel()
	if err := s.evidence.close(); err != nil {
		log.Printf("ai: capability store close failed") // no cause: it can name a path (§5.4)
	}
	// Runner close errors carry runtime/transport text that can embed paths;
	// host-log the raw joined cause and publish only its fixed projection.
	if raw := errors.Join(errs...); raw != nil {
		s.closeErr = s.publicErr("shutdown", raw)
	}
	close(s.closeDone) // closeErr is published before this
}
