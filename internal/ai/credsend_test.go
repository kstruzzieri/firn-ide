package ai

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"firn/internal/filesystem"
	agenttools "github.com/kstruzzieri/go-llm/agent/tools"
)

func openAICompatTestServer(t *testing.T, authCh chan<- string) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if authCh != nil {
			authCh <- r.Header.Get("Authorization")
		}
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = fmt.Fprint(w, `data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}

data: {"choices":[],"usage":{"prompt_tokens":4,"completion_tokens":1,"total_tokens":5}}

data: [DONE]

`)
	}))
	t.Cleanup(srv.Close)
	return srv
}

func openAICompatConfigJSON(providerName, baseURL, apiKey string) string {
	keyPart := ""
	if apiKey != "" {
		keyPart = fmt.Sprintf(`, "api_key": %q`, apiKey)
	}
	return fmt.Sprintf(`{
  "providers": {
    %q: {"base_url": %q, "api_format": "openai-compat"%s}
  },
  "models": {
    "agent-m": {"name": "test-model", "provider": %q, "type": "dense", "capabilities": ["chat","stream","tool_call"]}
  },
  "defaults": {"agent": "agent-m"}
}`, providerName, baseURL, keyPart, providerName)
}

func newRealRunnerHarness(t *testing.T, cfgBody string) (*Service, *fakeCredentialStore, RepositoryIdentity, *emitRecorder) {
	t.Helper()
	sandboxAgentConfigEnv(t)
	t.Chdir(t.TempDir())
	cfgPath := writeAgentConfigBody(t, cfgBody)
	t.Setenv("GO_LLM_CONFIG", cfgPath)

	rec := &emitRecorder{}
	cpath := filepath.Join(t.TempDir(), "consent", "grants.json")
	svc := NewService(context.Background(), filesystem.NewOS(), cpath, rec.emit, "")
	fake := newFakeCredentialStore()
	svc.credStore = fake
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		if err := svc.Close(ctx); err != nil {
			t.Errorf("Close: %v", err)
		}
	})
	repo := newRepo(t)
	id, _, err := svc.BindRepository(repo)
	if err != nil {
		t.Fatalf("BindRepository: %v", err)
	}
	return svc, fake, id, rec
}

func waitTurnIdle(t *testing.T, svc *Service, convID string) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		conv := svc.conversationFor(convID)
		conv.mu.Lock()
		st := conv.state
		conv.mu.Unlock()
		if st == stateIdle {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("conversation %q did not return to idle", convID)
}

func assertChatReply(t *testing.T, rec *emitRecorder, runID string) {
	t.Helper()
	if terminal := waitRelayedTerminal(t, rec, runID); terminal != "run.finished" {
		t.Fatalf("turn ended with %s, want run.finished", terminal)
	}
	var reply strings.Builder
	for _, event := range rec.relayed() {
		if event.RunID == runID && event.Type == "message.delta" {
			var delta struct{ Text string }
			if err := json.Unmarshal(event.Payload, &delta); err != nil {
				t.Fatal(err)
			}
			reply.WriteString(delta.Text)
		}
	}
	if reply.String() != "ok" {
		t.Fatalf("assistant reply = %q, want ok", reply.String())
	}
}

func TestStartTurnSendsStoredKey(t *testing.T) {
	authCh := make(chan string, 1)
	srv := openAICompatTestServer(t, authCh)

	svc, fake, id, rec := newRealRunnerHarness(t, openAICompatConfigJSON("local-oai", srv.URL, ""))
	acct, ok := credentialAccountForURL("local-oai", srv.URL)
	if !ok {
		t.Fatal("expected valid account")
	}
	fake.getFn = func(ctx context.Context, account string) (string, error) {
		if account != acct || !localCredentialRead(ctx) || !quietRead(ctx) {
			t.Errorf("local Get for %q (local %v, quiet %v), want a quiet local read for %q",
				account, localCredentialRead(ctx), quietRead(ctx), acct)
		}
		return "sk-stored-secret", nil
	}

	req := TurnRequest{
		Identity: runIdentityFor(id, "project"),
		Message:  "hello",
	}
	adm, err := svc.StartTurn(context.Background(), req)
	if err != nil {
		t.Fatalf("StartTurn: %v", err)
	}
	if adm.State != "accepted" {
		t.Fatalf("State = %q, want accepted", adm.State)
	}

	select {
	case auth := <-authCh:
		if auth != "Bearer sk-stored-secret" {
			t.Fatalf("Authorization = %q, want %q", auth, "Bearer sk-stored-secret")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for HTTP request")
	}
	assertChatReply(t, rec, req.Identity.RunID)
}

func TestCredentialLookupUsesCanonicalEndpoint(t *testing.T) {
	svc, fake, _, _ := newRealRunnerHarness(t, openAICompatConfigJSON("openai", "https://API.openai.com:443/", ""))
	acct := credentialAccount("openai", "https://api.openai.com")
	fake.items[acct] = "sk-canonical"

	svc.ensureAgentCredential()

	svc.bindingGate.RLock()
	b := svc.currentBinding()
	target, _, err := svc.resolveSendTargetLocked(b.policy)
	svc.bindingGate.RUnlock()
	if err != nil {
		t.Fatalf("resolveSendTargetLocked: %v", err)
	}
	if target.apiKey != "sk-canonical" {
		t.Fatalf("target.apiKey = %q, want %q", target.apiKey, "sk-canonical")
	}
}

func TestWhitespaceFileKeySkipsStore(t *testing.T) {
	svc, fake, _, _ := newRealRunnerHarness(t, openAICompatConfigJSON("openai", "https://api.openai.com", "  "))
	acct := credentialAccount("openai", "https://api.openai.com")
	fake.items[acct] = "sk-should-not-use"

	svc.ensureAgentCredential()

	svc.bindingGate.RLock()
	b := svc.currentBinding()
	target, _, err := svc.resolveSendTargetLocked(b.policy)
	svc.bindingGate.RUnlock()
	if err != nil {
		t.Fatalf("resolveSendTargetLocked: %v", err)
	}
	if target.apiKey != "  " {
		t.Fatalf("target.apiKey = %q, want %q", target.apiKey, "  ")
	}
	_, getCalls, _, _ := fake.counts()
	if getCalls != 0 {
		t.Fatalf("getCalls = %d, want 0 for whitespace file key", getCalls)
	}
}

func TestKeylessOpenAICompatWithUnavailableStoreSendsNoAuth(t *testing.T) {
	authCh := make(chan string, 1)
	srv := openAICompatTestServer(t, authCh)

	svc, fake, id, rec := newRealRunnerHarness(t, openAICompatConfigJSON("local-oai", srv.URL, ""))
	fake.probe = storeUnavailable
	fake.defaultGetErr = ErrCredentialStoreUnavailable

	req := TurnRequest{
		Identity: runIdentityFor(id, "project"),
		Message:  "hello",
	}
	adm, err := svc.StartTurn(context.Background(), req)
	if err != nil {
		t.Fatalf("StartTurn: %v", err)
	}
	if adm.State != "accepted" {
		t.Fatalf("State = %q, want accepted", adm.State)
	}

	select {
	case auth := <-authCh:
		if auth != "" {
			t.Fatalf("Authorization = %q, want empty", auth)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for HTTP request")
	}
	assertChatReply(t, rec, req.Identity.RunID)
}

func TestLockedRemoteAgentPromptsOnceThenRefuses(t *testing.T) {
	svc, fake, id, _ := newRealRunnerHarness(t, openAICompatConfigJSON("remote-oai", "https://api.example.com/v1", ""))

	var mu sync.Mutex
	var sawPromptDeadline bool
	var capturedKey string
	locked := true
	fake.getFn = func(ctx context.Context, account string) (string, error) {
		if dl, ok := ctx.Deadline(); ok && time.Until(dl) > storeQuietTimeout {
			mu.Lock()
			sawPromptDeadline = true
			mu.Unlock()
		}
		mu.Lock()
		isLocked := locked
		mu.Unlock()
		if isLocked {
			return "", ErrCredentialStoreLocked
		}
		return "sk-unlocked", nil
	}
	svc.newRunner = func(ctx context.Context, root string, target providerTarget, guard agenttools.ScopeGuard, sessions sessionStore) (Runner, error) {
		mu.Lock()
		capturedKey = target.apiKey
		mu.Unlock()
		return (&fakeFactory{}).factory()(ctx, root, target, guard, sessions)
	}

	// Pre-grant consent for the remote destination so StartTurn reaches key check.
	svc.bindingGate.RLock()
	sn := svc.snapshotOrBuild()
	dest := sn.target.destination
	svc.bindingGate.RUnlock()
	if err := svc.consent.Grant(dest); err != nil {
		t.Fatalf("Grant: %v", err)
	}

	req1 := TurnRequest{Identity: runIdentityFor(id, "project"), Message: "hello"}
	_, err := svc.StartTurn(context.Background(), req1)
	if err == nil {
		t.Fatal("expected StartTurn to fail when remote store is locked")
	}
	var pe PublicError
	if !errors.As(err, &pe) || pe.Code != "credential_store_locked" {
		t.Fatalf("error = %#v, want PublicError{Code: credential_store_locked}", err)
	}
	if got := SanitizeError(ErrAgentCredentialLocked).Code; got != "credential_store_locked" {
		t.Fatalf("SanitizeError(ErrAgentCredentialLocked).Code = %q, want credential_store_locked", got)
	}
	mu.Lock()
	prompted := sawPromptDeadline
	mu.Unlock()
	if !prompted {
		t.Fatal("expected prompting timeout (>5s) on Get")
	}
	_, getCalls, _, _ := fake.counts()
	if getCalls != 1 {
		t.Fatalf("getCalls = %d, want 1", getCalls)
	}

	// Status() must still report Available == true while store is locked.
	st, err := svc.Status(StatusRequest{RepoEpoch: id.RepoEpoch, WorkspaceID: "project"})
	if err != nil {
		t.Fatalf("Status: %v", err)
	}
	if !st.Available {
		t.Fatalf("Status.Available = false, want true (InitError=%q)", st.InitError)
	}

	// Unlock store and retry StartTurn -> succeeds with stored key.
	mu.Lock()
	locked = false
	mu.Unlock()

	req2 := TurnRequest{Identity: runIdentityFor(id, "project"), Message: "hello again"}
	adm, err := svc.StartTurn(context.Background(), req2)
	if err != nil {
		t.Fatalf("second StartTurn after unlock: %v", err)
	}
	if adm.State != "accepted" {
		t.Fatalf("second StartTurn state = %q, want accepted", adm.State)
	}
	waitTurnIdle(t, svc, req2.Identity.ConversationID)
	mu.Lock()
	gotKey := capturedKey
	mu.Unlock()
	if gotKey != "sk-unlocked" {
		t.Fatalf("capturedKey = %q, want sk-unlocked", gotKey)
	}
}

// A local agent can chat while the store is locked. Only an explicit Retry
// asks to unlock it, after which the same route sends its stored key.
func TestLockedLocalAgentSendsKeylessWithoutPromptUntilRetry(t *testing.T) {
	authCh := make(chan string, 1)
	srv := openAICompatTestServer(t, authCh)

	svc, fake, id, rec := newRealRunnerHarness(t, openAICompatConfigJSON("local-oai", srv.URL, ""))
	acct, _ := credentialAccountForURL("local-oai", srv.URL)
	fake.probe = storeLocked

	turn := func(n int, wantAuth string) {
		t.Helper()
		req := TurnRequest{Identity: runIdentityFor(id, "project"), Message: fmt.Sprintf("turn %d", n)}
		adm, err := svc.StartTurn(context.Background(), req)
		if err != nil {
			t.Fatalf("turn %d StartTurn: %v", n, err)
		}
		if adm.State != "accepted" {
			t.Fatalf("turn %d state = %q, want accepted", n, adm.State)
		}
		select {
		case auth := <-authCh:
			if auth != wantAuth {
				t.Fatalf("turn %d Authorization = %q, want %q", n, auth, wantAuth)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("timed out waiting for turn %d HTTP request", n)
		}
		assertChatReply(t, rec, req.Identity.RunID)
	}

	turn(1, "")
	turn(2, "")
	if probes, gets, _, _ := fake.counts(); probes != 1 || gets != 0 {
		t.Fatalf("two locked turns used %d probes and %d Gets, want one quiet probe and no Gets", probes, gets)
	}

	fake.mu.Lock()
	fake.getFn = func(ctx context.Context, account string) (string, error) {
		if account != acct || localCredentialRead(ctx) || quietRead(ctx) {
			t.Errorf("Retry Get for %q (local %v, quiet %v), want prompting read for %q",
				account, localCredentialRead(ctx), quietRead(ctx), acct)
		}
		return "sk-local-unlocked", nil
	}
	fake.mu.Unlock()
	if _, err := svc.RetryCredentials(""); err != nil {
		t.Fatalf("RetryCredentials: %v", err)
	}
	turn(3, "Bearer sk-local-unlocked")
}

// A store-eligible agent with no usable cached key sends keyless only to a
// local destination, or when the store holds none (not found) or there is no
// store (unavailable). A remote agent with no entry yet (or one without key
// bytes) is not ready, which admission answers by looking the key up again; a
// locked one is refused.
func TestSendTargetWithoutCachedKey(t *testing.T) {
	for _, tc := range []struct {
		name     string
		endpoint string
		entry    *credEntry
		wantErr  error
	}{
		{"remote, no entry", "https://api.example.com/v1", nil, errCredentialNotReady},
		{"remote, found without key", "https://api.example.com/v1", &credEntry{State: credFound}, errCredentialNotReady},
		{"remote, locked", "https://api.example.com/v1", &credEntry{State: credLocked}, ErrAgentCredentialLocked},
		{"remote, not found", "https://api.example.com/v1", &credEntry{State: credNotFound}, nil},
		{"remote, unavailable", "https://api.example.com/v1", &credEntry{State: credUnavailable}, nil},
		{"local, no entry", "http://127.0.0.1:1", nil, nil},
		{"local, found without key", "http://127.0.0.1:1", &credEntry{State: credFound}, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			svc, _, _, _ := newRealRunnerHarness(t, openAICompatConfigJSON("oai", tc.endpoint, ""))
			acct, _ := credentialAccountForURL("oai", tc.endpoint)

			svc.bindingGate.RLock()
			defer svc.bindingGate.RUnlock()
			svc.snapshotOrBuild()
			if tc.entry != nil {
				svc.creds.put(acct, *tc.entry)
			}
			target, _, err := svc.resolveSendTargetLocked(svc.currentBinding().policy)
			if tc.wantErr != nil {
				if err != tc.wantErr {
					t.Fatalf("resolveSendTargetLocked = (%v, %v), want %v", target, err, tc.wantErr)
				}
				return
			}
			if err != nil || target.apiKey != "" {
				t.Fatalf("resolveSendTargetLocked = (%v, %v), want a keyless target", target, err)
			}
		})
	}
}

// A cached "unavailable" (no store) is settled for every agent: a send makes
// no store call and goes keyless. A store that appears later is picked up by
// opening Golem settings or Refresh (TestSettingsReloadPicksUpAStoreThatAppeared).
func TestCachedUnavailableMakesNoStoreCall(t *testing.T) {
	for _, tc := range []struct{ name, endpoint string }{
		{"remote", "https://api.example.com/v1"},
		{"local", "http://127.0.0.1:1"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			svc, fake, _, _ := newRealRunnerHarness(t, openAICompatConfigJSON("oai", tc.endpoint, ""))
			acct, ok := credentialAccountForURL("oai", tc.endpoint)
			if !ok {
				t.Fatal("no account for oai")
			}
			svc.creds.put(acct, credEntry{State: credUnavailable})
			fake.mu.Lock()
			fake.probeCalls, fake.getCalls = 0, 0
			fake.mu.Unlock()

			svc.ensureAgentCredentialCtx(context.Background())

			fake.mu.Lock()
			probes, gets := fake.probeCalls, fake.getCalls
			fake.mu.Unlock()
			if e, _ := svc.creds.get(acct); e.State != credUnavailable || probes != 0 || gets != 0 {
				t.Fatalf("entry = %+v after %d probes and %d Gets, want unavailable and no store call", e, probes, gets)
			}
		})
	}
}

// Opening Golem settings or pressing Refresh (both ReloadSettings) looks at a
// store that has appeared since Firn found none: an available one gives the
// next remote send its key, and a locked one is recorded locked, so the next
// turn makes its prompting lookup.
func TestSettingsReloadPicksUpAStoreThatAppeared(t *testing.T) {
	const endpoint = "https://api.example.com/v1"
	for _, state := range []string{storeAvailable, storeLocked} {
		t.Run(state, func(t *testing.T) {
			svc, fake, _, _ := newRealRunnerHarness(t, openAICompatConfigJSON("oai", endpoint, ""))
			acct, ok := credentialAccountForURL("oai", endpoint)
			if !ok {
				t.Fatal("no account for oai")
			}
			svc.creds.put(acct, credEntry{State: credUnavailable})
			fake.mu.Lock()
			fake.items[acct] = "sk-late"
			fake.probe = state
			fake.mu.Unlock()

			if _, err := svc.ReloadSettings(); err != nil {
				t.Fatalf("ReloadSettings: %v", err)
			}

			e, _ := svc.creds.get(acct)
			svc.bindingGate.RLock()
			target, _, err := svc.resolveSendTargetLocked(svc.currentBinding().policy)
			svc.bindingGate.RUnlock()
			switch state {
			case storeAvailable:
				if e.State != credFound || err != nil || target.apiKey != "sk-late" {
					t.Fatalf("entry = %+v, send err = %v; want found and a keyed send", e, err)
				}
			case storeLocked:
				if e.State != credLocked || err != ErrAgentCredentialLocked {
					t.Fatalf("entry = %+v, send err = %v; want locked and the send refused", e, err)
				}
			}
		})
	}
}

func TestRouteSwitchToPreviouslyNonAgentStoredProviderFetchesKey(t *testing.T) {
	sandboxAgentConfigEnv(t)
	t.Chdir(t.TempDir())
	cfgPath := writeAgentConfigBody(t, `{
  "providers": {
    "a": {"base_url": "https://a.example.com/v1", "api_format": "openai-compat"},
    "b": {"base_url": "https://b.example.com/v1", "api_format": "openai-compat"}
  },
  "models": {
    "ma": {"name": "ma", "provider": "a", "type": "dense", "capabilities": ["chat","stream","tool_call"]},
    "mb": {"name": "mb", "provider": "b", "type": "dense", "capabilities": ["chat","stream","tool_call"]}
  },
  "defaults": {"agent": "ma"}
}`)
	t.Setenv("GO_LLM_CONFIG", cfgPath)

	svc := NewService(context.Background(), filesystem.NewOS(), filepath.Join(t.TempDir(), "consent", "grants.json"), nil, "")
	defer func() { _ = svc.Close(context.Background()) }()
	repo := newRepo(t)
	if _, _, err := svc.BindRepository(repo); err != nil {
		t.Fatalf("BindRepository: %v", err)
	}

	acctA, _ := credentialAccountForURL("a", "https://a.example.com/v1")
	acctB, _ := credentialAccountForURL("b", "https://b.example.com/v1")
	fake := newFakeCredentialStore()
	fake.items[acctA] = "sk-a"
	fake.items[acctB] = "sk-b"
	svc.credStore = fake

	// Settings() caches b as {credFound, Key: ""} while a is agent.
	if _, err := svc.Settings(); err != nil {
		t.Fatalf("Settings: %v", err)
	}
	if e, ok := svc.creds.get(acctB); !ok || e.State != credFound || e.Key != "" {
		t.Fatalf("initial cache for b = (%+v, %v), want found with empty key", e, ok)
	}

	// Switch agent route in models.json to mb and swap snapshot (without calling Settings).
	if err := os.WriteFile(cfgPath, []byte(`{
  "providers": {
    "a": {"base_url": "https://a.example.com/v1", "api_format": "openai-compat"},
    "b": {"base_url": "https://b.example.com/v1", "api_format": "openai-compat"}
  },
  "models": {
    "ma": {"name": "ma", "provider": "a", "type": "dense", "capabilities": ["chat","stream","tool_call"]},
    "mb": {"name": "mb", "provider": "b", "type": "dense", "capabilities": ["chat","stream","tool_call"]}
  },
  "defaults": {"agent": "mb"}
}`), 0o600); err != nil {
		t.Fatal(err)
	}
	svc.bindingGate.Lock()
	svc.snapshotMu.Lock()
	svc.snapshot = svc.buildSnapshotLocked()
	svc.snapshotMu.Unlock()
	svc.bindingGate.Unlock()

	// ensureAgentCredential must see Key == "" and fetch b's key.
	svc.ensureAgentCredential()

	svc.bindingGate.RLock()
	target, _, err := svc.resolveSendTargetLocked(svc.currentBinding().policy)
	svc.bindingGate.RUnlock()
	if err != nil {
		t.Fatalf("resolveSendTargetLocked: %v", err)
	}
	if target.apiKey != "sk-b" {
		t.Fatalf("target.apiKey = %q, want sk-b", target.apiKey)
	}
}

func TestOllamaAgentNeverTouchesStore(t *testing.T) {
	h := newServiceHarness(t, "http://127.0.0.1:11434")
	// Keyless and store-eligible by origin, so only its format keeps it off the store.
	h.svc.loadConfig = fixtureConfigLoader(t, `{
  "providers": {"local": {"base_url": "http://127.0.0.1:11434", "api_format": "ollama"}},
  "models": {"agent-m": {"name": "m", "provider": "local", "type": "dense", "capabilities": ["chat","stream","tool_call"]}},
  "defaults": {"agent": "agent-m"}
}`)
	h.credStore.probe = storeLocked
	h.credStore.defaultGetErr = ErrCredentialStoreLocked
	id, _ := h.bind(t)

	for i := range 2 {
		req := TurnRequest{Identity: runIdentityFor(id, "project"), Message: fmt.Sprintf("turn %d", i)}
		adm, err := h.svc.StartTurn(context.Background(), req)
		if err != nil {
			t.Fatalf("turn %d StartTurn: %v", i, err)
		}
		if adm.State != "accepted" {
			t.Fatalf("turn %d state = %q, want accepted", i, adm.State)
		}
		waitTurnIdle(t, h.svc, req.Identity.ConversationID)
	}
	p, g, s, d := h.credStore.counts()
	if p != 0 || g != 0 || s != 0 || d != 0 {
		t.Fatalf("ollama agent touched store: (%d,%d,%d,%d), want all 0", p, g, s, d)
	}
}

func TestStagedScopeUsesStoredKey(t *testing.T) {
	authCh := make(chan string, 1)
	srv := openAICompatTestServer(t, authCh)

	sandboxAgentConfigEnv(t)
	t.Chdir(t.TempDir())
	cfgPath := writeAgentConfigBody(t, openAICompatConfigJSON("local-oai", srv.URL, ""))
	t.Setenv("GO_LLM_CONFIG", cfgPath)

	svc := NewService(context.Background(), filesystem.NewOS(), filepath.Join(t.TempDir(), "consent", "grants.json"), nil, "")
	defer func() { _ = svc.Close(context.Background()) }()
	fake := newFakeCredentialStore()
	acct, _ := credentialAccountForURL("local-oai", srv.URL)
	fake.items[acct] = "sk-commit-msg"
	svc.credStore = fake

	repo := newRepo(t)
	if _, _, err := svc.BindRepository(repo); err != nil {
		t.Fatalf("BindRepository: %v", err)
	}

	scope, err := svc.StagedScope(repo)
	if err != nil {
		t.Fatalf("StagedScope: %v", err)
	}
	defer scope.Release()

	if model, err := scope.Model(context.Background()); err != nil || model.target.apiKey != "sk-commit-msg" {
		t.Fatalf("StagedScope model = (%v, %v), want target apiKey sk-commit-msg", model, err)
	}
}

// The stored-key lookup Model makes ends with the generation that asked for
// it, or with the service: an unlock prompt left open must not hold the idle
// barrier past the generation's deadline. The lookup it cut short publishes
// nothing, and Release gives the barrier back as before.
func TestStagedScopeModelLookupEndsWithGeneration(t *testing.T) {
	for _, tc := range []struct {
		name string
		end  func(svc *Service, cancel context.CancelFunc)
	}{
		{"generation ends", func(_ *Service, cancel context.CancelFunc) { cancel() }},
		{"service closes", func(svc *Service, _ context.CancelFunc) { go func() { _ = svc.Close(context.Background()) }() }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			const endpoint = "https://api.example.com/v1"
			sandboxAgentConfigEnv(t)
			t.Chdir(t.TempDir())
			t.Setenv("GO_LLM_CONFIG", writeAgentConfigBody(t, openAICompatConfigJSON("remote", endpoint, "")))
			svc := NewService(context.Background(), filesystem.NewOS(), filepath.Join(t.TempDir(), "consent", "grants.json"), nil, "")
			defer func() { _ = svc.Close(context.Background()) }()
			fake := newFakeCredentialStore()
			inGet := make(chan struct{})
			fake.getFn = func(ctx context.Context, _ string) (string, error) {
				close(inGet)
				<-ctx.Done() // an unanswered unlock prompt
				return "", ErrCredentialStoreTimeout
			}
			svc.credStore = fake
			repo := newRepo(t)
			if _, _, err := svc.BindRepository(repo); err != nil {
				t.Fatalf("BindRepository: %v", err)
			}
			scope, err := svc.StagedScope(repo)
			if err != nil {
				t.Fatalf("StagedScope: %v", err)
			}
			genCtx, cancel := context.WithCancel(context.Background())
			defer cancel()
			done := make(chan error, 1)
			go func() {
				_, err := scope.Model(genCtx)
				done <- err
			}()
			<-inGet

			tc.end(svc, cancel)

			select {
			case err := <-done:
				if err == nil {
					t.Fatal("Model succeeded with its lookup cut short")
				}
			case <-time.After(storeQuietTimeout):
				t.Fatal("Model still waits on the lookup after the generation ended")
			}
			acct, _ := credentialAccountForURL("remote", endpoint)
			if e, ok := svc.creds.get(acct); ok {
				t.Errorf("cut-short lookup cached %+v, want no entry", e)
			}
			scope.Release()
			if g := svc.generations.Load(); g != 0 {
				t.Fatalf("generations after Release = %d, want 0", g)
			}
		})
	}
}

func TestSendTargetDoesNotMutateSnapshot(t *testing.T) {
	authCh := make(chan string, 1)
	srv := openAICompatTestServer(t, authCh)

	svc, fake, id, rec := newRealRunnerHarness(t, openAICompatConfigJSON("local-oai", srv.URL, ""))
	acct, _ := credentialAccountForURL("local-oai", srv.URL)
	fake.items[acct] = "sk-no-mutate"

	req := TurnRequest{Identity: runIdentityFor(id, "project"), Message: "hello"}
	adm, err := svc.StartTurn(context.Background(), req)
	if err != nil {
		t.Fatalf("StartTurn: %v", err)
	}
	if adm.State != "accepted" {
		t.Fatalf("State = %q, want accepted", adm.State)
	}
	select {
	case auth := <-authCh:
		if auth != "Bearer sk-no-mutate" {
			t.Fatalf("Authorization = %q, want Bearer sk-no-mutate", auth)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for HTTP request")
	}
	assertChatReply(t, rec, req.Identity.RunID)

	if got := svc.snapshotOrBuild().target.apiKey; got != "" {
		t.Fatalf("snapshot target.apiKey mutated to %q, want empty", got)
	}
	st, err := svc.Status(StatusRequest{RepoEpoch: id.RepoEpoch, WorkspaceID: "project"})
	if err != nil || !st.Available {
		t.Fatalf("Status = (%+v, %v), want Available=true", st, err)
	}
}

// twoRemoteAgentsJSON routes the agent to provider a or b; both are remote and
// read their keys from the store.
func twoRemoteAgentsJSON(agent string) string {
	return fmt.Sprintf(`{
  "providers": {
    "a": {"base_url": "https://a.example.com/v1", "api_format": "openai-compat"},
    "b": {"base_url": "https://b.example.com/v1", "api_format": "openai-compat"}
  },
  "models": {
    "ma": {"name": "ma", "provider": "a", "type": "dense", "capabilities": ["chat","stream","tool_call"]},
    "mb": {"name": "mb", "provider": "b", "type": "dense", "capabilities": ["chat","stream","tool_call"]}
  },
  "defaults": {"agent": "m%s"}
}`, agent)
}

// A turn or commit generation whose credential lookup raced a reload that
// moved the agent finds no usable entry for the new agent. That is not a
// locked store, so admission looks the key up again with no lock held and
// tries once more; only a second miss is refused as locked.
func TestAdmissionRetriesLookupAfterAgentMoved(t *testing.T) {
	for _, entry := range []string{"StartTurn", "StagedScope"} {
		for _, tc := range []struct {
			name      string
			moveEvery bool // move the agent on every lookup, not just the first
			wantKey   string
		}{
			{"moved once", false, "sk-b"},
			{"moved on every lookup", true, ""},
		} {
			t.Run(entry+"/"+tc.name, func(t *testing.T) {
				sandboxAgentConfigEnv(t)
				t.Chdir(t.TempDir())
				cfgPath := writeAgentConfigBody(t, twoRemoteAgentsJSON("a"))
				t.Setenv("GO_LLM_CONFIG", cfgPath)
				svc := NewService(context.Background(), filesystem.NewOS(), filepath.Join(t.TempDir(), "consent", "grants.json"), nil, "")
				t.Cleanup(func() { _ = svc.Close(context.Background()) })
				fake := newFakeCredentialStore()
				acctA, _ := credentialAccountForURL("a", "https://a.example.com/v1")
				acctB, _ := credentialAccountForURL("b", "https://b.example.com/v1")
				fake.items[acctA] = "sk-a"
				fake.items[acctB] = "sk-b"
				svc.credStore = fake
				repo := newRepo(t)
				id, _, err := svc.BindRepository(repo)
				if err != nil {
					t.Fatalf("BindRepository: %v", err)
				}

				var mu sync.Mutex
				agent, moves := "a", 0
				var capturedKey string
				// publish reloads the config the way ReloadSettings does and
				// approves the new agent's destination, so only the key decides.
				publish := func() {
					svc.bindingGate.Lock()
					svc.snapshotMu.Lock()
					svc.snapshot = svc.buildSnapshotLocked()
					dest := svc.snapshot.target.destination
					svc.snapshotMu.Unlock()
					svc.bindingGate.Unlock()
					if err := svc.consent.Grant(dest); err != nil {
						t.Errorf("Grant: %v", err)
					}
				}
				publish()
				fake.getFn = func(_ context.Context, account string) (string, error) {
					mu.Lock()
					move := moves == 0 || tc.moveEvery // a reload lands mid-lookup
					if move {
						moves++
						agent = map[string]string{"a": "b", "b": "a"}[agent]
					}
					next := agent
					mu.Unlock()
					if move {
						if err := os.WriteFile(cfgPath, []byte(twoRemoteAgentsJSON(next)), 0o600); err != nil {
							t.Errorf("rewrite config: %v", err)
						}
						publish()
					}
					fake.mu.Lock()
					defer fake.mu.Unlock()
					return fake.items[account], nil
				}
				svc.newRunner = func(ctx context.Context, root string, target providerTarget, guard agenttools.ScopeGuard, sessions sessionStore) (Runner, error) {
					mu.Lock()
					capturedKey = target.apiKey
					mu.Unlock()
					return (&fakeFactory{}).factory()(ctx, root, target, guard, sessions)
				}

				var gotKey string
				switch entry {
				case "StartTurn":
					req := TurnRequest{Identity: runIdentityFor(id, "project"), Message: "hello"}
					adm, err := svc.StartTurn(context.Background(), req)
					if tc.wantKey == "" {
						var pe PublicError
						if !errors.As(err, &pe) || pe.Code != "credential_store_locked" {
							t.Fatalf("StartTurn = (%+v, %v), want credential_store_locked", adm, err)
						}
						return
					}
					if err != nil || adm.State != "accepted" {
						t.Fatalf("StartTurn = (%+v, %v), want accepted", adm, err)
					}
					waitTurnIdle(t, svc, req.Identity.ConversationID)
					mu.Lock()
					gotKey = capturedKey
					mu.Unlock()
				case "StagedScope":
					scope, err := svc.StagedScope(repo)
					if err != nil {
						t.Fatalf("StagedScope: %v", err)
					}
					model, err := scope.Model(context.Background())
					scope.Release()
					if g := svc.generations.Load(); g != 0 {
						t.Fatalf("generations after Release = %d, want 0", g)
					}
					if tc.wantKey == "" {
						if !errors.Is(err, ErrAgentCredentialLocked) {
							t.Fatalf("Model error = %v, want ErrAgentCredentialLocked", err)
						}
						return
					}
					if err != nil {
						t.Fatalf("Model: %v", err)
					}
					gotKey = model.target.apiKey
				}
				if gotKey != tc.wantKey {
					t.Fatalf("sent key = %q, want %q", gotKey, tc.wantKey)
				}
			})
		}
	}
}

// The other race: the lookup sees Apply's store window and returns at once,
// then Apply ends before admission takes the read side. The entry is still
// missing, which is not a locked store: admission looks again and sends with
// the key.
func TestAdmissionRetriesLookupAfterApplyEnded(t *testing.T) {
	for _, entry := range []string{"StartTurn", "StagedScope"} {
		t.Run(entry, func(t *testing.T) {
			sandboxAgentConfigEnv(t)
			t.Chdir(t.TempDir())
			cfgPath := writeAgentConfigBody(t, twoRemoteAgentsJSON("b"))
			t.Setenv("GO_LLM_CONFIG", cfgPath)
			svc := NewService(context.Background(), filesystem.NewOS(), filepath.Join(t.TempDir(), "consent", "grants.json"), nil, "")
			t.Cleanup(func() { _ = svc.Close(context.Background()) })
			fake := newFakeCredentialStore()
			acctB, _ := credentialAccountForURL("b", "https://b.example.com/v1")
			fake.items[acctB] = "sk-b"
			svc.credStore = fake
			repo := newRepo(t)
			id, _, err := svc.BindRepository(repo)
			if err != nil {
				t.Fatalf("BindRepository: %v", err)
			}
			svc.bindingGate.RLock()
			dest := svc.snapshotOrBuild().target.destination
			svc.bindingGate.RUnlock()
			if err := svc.consent.Grant(dest); err != nil {
				t.Fatalf("Grant: %v", err)
			}
			var mu sync.Mutex
			var capturedKey string
			svc.newRunner = func(ctx context.Context, root string, target providerTarget, guard agenttools.ScopeGuard, sessions sessionStore) (Runner, error) {
				mu.Lock()
				capturedKey = target.apiKey
				mu.Unlock()
				return (&fakeFactory{}).factory()(ctx, root, target, guard, sessions)
			}

			// A generation takes its scope first; it looks the key up only in
			// Model, once it has something to send.
			var scope StagedScope
			if entry == "StagedScope" {
				if scope, err = svc.StagedScope(repo); err != nil {
					t.Fatalf("StagedScope: %v", err)
				}
				defer scope.Release()
			}
			// Apply is in its store window: the lookup returns without a Get,
			// and the call queues behind Apply's writer.
			skipped := make(chan struct{})
			var skipOnce sync.Once
			svc.lookupSkippedForApply = func() { skipOnce.Do(func() { close(skipped) }) }
			svc.bindingGate.Lock()
			svc.applying.Store(true)
			type result struct {
				key string
				err error
			}
			got := make(chan result, 1)
			go func() {
				switch entry {
				case "StartTurn":
					req := TurnRequest{Identity: runIdentityFor(id, "project"), Message: "hello"}
					adm, err := svc.StartTurn(context.Background(), req)
					if err == nil && adm.State != "accepted" {
						err = fmt.Errorf("state %q", adm.State)
					}
					if err == nil {
						waitTurnIdle(t, svc, req.Identity.ConversationID)
					}
					mu.Lock()
					defer mu.Unlock()
					got <- result{capturedKey, err}
				case "StagedScope":
					model, err := scope.Model(context.Background())
					if err != nil {
						got <- result{"", err}
						return
					}
					got <- result{model.target.apiKey, nil}
				}
			}()
			select {
			case <-skipped:
			case <-time.After(5 * time.Second):
				svc.applying.Store(false)
				svc.bindingGate.Unlock()
				t.Fatal("the lookup never saw Apply's store window")
			}
			if _, g, _, _ := fake.counts(); g != 0 {
				t.Fatalf("lookup ran %d Gets during Apply's store window, want 0", g)
			}
			svc.applying.Store(false) // Apply ends with the agent's entry unsettled
			svc.bindingGate.Unlock()

			select {
			case r := <-got:
				if r.err != nil || r.key != "sk-b" {
					t.Fatalf("%s = (key %q, %v), want sent with sk-b", entry, r.key, r.err)
				}
			case <-time.After(5 * time.Second):
				t.Fatalf("%s did not return", entry)
			}
		})
	}
}

// With a as the agent, Settings found b's key and kept only its presence: only
// the agent's entry keeps key bytes. Once b is the agent and its lookup fails,
// that presence is not a key, so the locked result must land: the row offers
// Retry, a remote turn prompts once and is refused, and a local one sends
// keyless without prompting on every turn.
func TestSwitchedAgentFailedLookupLandsLocked(t *testing.T) {
	for _, tc := range []struct {
		name      string
		endpointB string
		local     bool
	}{
		{"remote", "https://b.example.com/v1", false},
		{"local", "http://127.0.0.1:1", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			body := func(agent string) string {
				return strings.Replace(twoRemoteAgentsJSON(agent), "https://b.example.com/v1", tc.endpointB, 1)
			}
			svc, fake, id, _ := newRealRunnerHarness(t, body("a"))
			svc.newRunner = (&fakeFactory{}).factory()
			acctA, _ := credentialAccountForURL("a", "https://a.example.com/v1")
			acctB, _ := credentialAccountForURL("b", tc.endpointB)
			fake.items[acctA], fake.items[acctB] = "sk-a", "sk-b"
			if _, err := svc.Settings(); err != nil {
				t.Fatalf("Settings: %v", err)
			}
			if e, _ := svc.creds.get(acctB); e.State != credFound || e.Key != "" {
				t.Fatalf("precondition: b = %+v, want found without key bytes", e)
			}

			// The store locks, every prompt is declined, and the agent moves to b.
			fake.mu.Lock()
			fake.probe = storeLocked
			fake.defaultGetErr = ErrCredentialStoreLocked
			fake.mu.Unlock()
			if err := os.WriteFile(os.Getenv("GO_LLM_CONFIG"), []byte(body("b")), 0o600); err != nil {
				t.Fatal(err)
			}
			svc.bindingGate.Lock()
			svc.snapshotMu.Lock()
			svc.snapshot = svc.buildSnapshotLocked()
			svc.snapshotMu.Unlock()
			svc.bindingGate.Unlock()
			fake.resetCounts()

			for turn := 1; turn <= 2; turn++ {
				req := TurnRequest{Identity: runIdentityFor(id, "project"), Message: fmt.Sprintf("turn %d", turn)}
				adm, err := svc.StartTurn(context.Background(), req)
				wantGets := turn // a remote agent prompts once per turn
				if tc.local {
					if err != nil || adm.State != "accepted" {
						t.Fatalf("turn %d StartTurn = (%+v, %v), want accepted keyless", turn, adm, err)
					}
					waitTurnIdle(t, svc, req.Identity.ConversationID)
					wantGets = 0 // a quiet probe records the locked store
				} else {
					var pe PublicError
					if !errors.As(err, &pe) || pe.Code != "credential_store_locked" {
						t.Fatalf("turn %d StartTurn = (%+v, %v), want credential_store_locked", turn, adm, err)
					}
				}
				if _, g, _, _ := fake.counts(); g != wantGets {
					t.Fatalf("after turn %d: getCalls = %d, want %d", turn, g, wantGets)
				}
			}

			proj, err := svc.Settings()
			if err != nil {
				t.Fatalf("Settings: %v", err)
			}
			for _, p := range proj.Providers {
				if p.Name == "b" && p.CredentialState != "store_locked" {
					t.Fatalf("b = %s/%s, want store_locked with its Retry", p.CredentialSource, p.CredentialState)
				}
			}
		})
	}
}

// A quiet refresh whose probe reached the store makes the agent's older
// "unavailable" obsolete at once, not when its batch ends: a send resolved
// while an earlier row's Get is still open must look the agent up again, not
// go out keyless while the store holds its key.
func TestRefreshInFlightAfterProbeDoesNotSendKeyless(t *testing.T) {
	svc, fake, _, _ := newRealRunnerHarness(t, twoRemoteAgentsJSON("b"))
	acctA, _ := credentialAccountForURL("a", "https://a.example.com/v1")
	acctB, _ := credentialAccountForURL("b", "https://b.example.com/v1")
	fake.items[acctB] = "sk-b"
	fake.probe = storeUnavailable
	if _, err := svc.Settings(); err != nil {
		t.Fatalf("Settings: %v", err)
	}
	if e, _ := svc.creds.get(acctB); e.State != credUnavailable {
		t.Fatalf("precondition: agent entry = %+v, want unavailable", e)
	}

	inGetA, releaseA := make(chan struct{}), make(chan struct{})
	var releaseOnce sync.Once
	release := func() { releaseOnce.Do(func() { close(releaseA) }) }
	t.Cleanup(release) // runs before the harness's Close
	fake.mu.Lock()
	fake.probe = storeAvailable
	fake.getFn = func(_ context.Context, account string) (string, error) {
		if account == acctA { // a sorts before the agent's row
			close(inGetA)
			<-releaseA
			return "", ErrCredentialNotFound
		}
		fake.mu.Lock()
		defer fake.mu.Unlock()
		return fake.items[account], nil
	}
	fake.mu.Unlock()
	done := make(chan struct{})
	go func() {
		defer close(done)
		_, _ = svc.Settings()
	}()
	<-inGetA

	resolve := func() (string, error) {
		svc.bindingGate.RLock()
		defer svc.bindingGate.RUnlock()
		target, _, err := svc.resolveSendTargetLocked(svc.currentBinding().policy)
		if err != nil {
			return "", err
		}
		return target.apiKey, nil
	}
	if key, err := resolve(); err != errCredentialNotReady {
		t.Fatalf("send resolved to (key %q, %v), want errCredentialNotReady: the probe saw the store", key, err)
	}
	svc.ensureAgentCredential() // admission looks the agent up again
	if key, err := resolve(); err != nil || key != "sk-b" {
		t.Fatalf("send resolved to (key %q, %v), want sk-b", key, err)
	}
	release()
	<-done
}

// A refresh records that it reached the store before it publishes any row:
// a send resolved after the first row lands, while the agent's row has not,
// must not accept the agent's older "unavailable" and go out keyless. Rows a
// probe or a failed Get marks locked one by one are the long case.
func TestRefreshReachesStoreBeforePublishingRows(t *testing.T) {
	for _, tc := range []struct {
		name    string
		refresh func(svc *Service, fake *fakeCredentialStore)
	}{
		{"probe locked", func(svc *Service, fake *fakeCredentialStore) {
			fake.probe = storeLocked
			_, _ = svc.Settings()
		}},
		{"Get locked", func(svc *Service, fake *fakeCredentialStore) {
			fake.defaultGetErr = ErrCredentialStoreLocked
			_, _ = svc.RetryCredentials("")
		}},
		{"Get found", func(svc *Service, _ *fakeCredentialStore) {
			_, _ = svc.RetryCredentials("")
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			svc, fake, _, _ := newRealRunnerHarness(t, twoRemoteAgentsJSON("b"))
			acctA, _ := credentialAccountForURL("a", "https://a.example.com/v1")
			acctB, _ := credentialAccountForURL("b", "https://b.example.com/v1")
			fake.items[acctA], fake.items[acctB] = "sk-a", "sk-b"
			fake.probe = storeUnavailable
			if _, err := svc.Settings(); err != nil {
				t.Fatalf("Settings: %v", err)
			}
			if e, _ := svc.creds.get(acctB); e.State != credUnavailable {
				t.Fatalf("precondition: agent entry = %+v, want unavailable", e)
			}
			fake.probe = storeAvailable

			var resolved bool
			var key string
			var err error
			svc.creds.published = func(account string) {
				if account != acctA || resolved { // a sorts before the agent's row
					return
				}
				resolved = true
				svc.bindingGate.RLock()
				defer svc.bindingGate.RUnlock()
				var target *providerTarget
				if target, _, err = svc.resolveSendTargetLocked(svc.currentBinding().policy); err == nil {
					key = target.apiKey
				}
			}
			tc.refresh(svc, fake)

			if !resolved {
				t.Fatal("the refresh never published row a")
			}
			if err != errCredentialNotReady {
				t.Fatalf("send resolved to (key %q, %v), want errCredentialNotReady: the refresh reached the store", key, err)
			}
		})
	}
}

// A turn's prompting lookup is open when Settings runs, finds the store
// locked and marks the agent locked under a newer ticket; then the user
// answers the prompt. The key the turn read must land, so the turn sends
// with it instead of failing as locked right after the user unlocked.
func TestPromptAnsweredAfterNewerLockedRefreshSendsKey(t *testing.T) {
	svc, fake, id, _ := newRealRunnerHarness(t, openAICompatConfigJSON("remote-oai", "https://api.example.com/v1", ""))
	acct, _ := credentialAccountForURL("remote-oai", "https://api.example.com/v1")
	inPrompt, answer := make(chan struct{}), make(chan struct{})
	fake.probeFn = func(context.Context) string { return storeLocked }
	fake.getFn = func(context.Context, string) (string, error) {
		close(inPrompt) // a second lookup would panic here
		<-answer
		return "sk-unlocked", nil
	}
	keys := make(chan string, 1)
	svc.newRunner = func(ctx context.Context, root string, target providerTarget, guard agenttools.ScopeGuard, sessions sessionStore) (Runner, error) {
		keys <- target.apiKey
		return (&fakeFactory{}).factory()(ctx, root, target, guard, sessions)
	}
	svc.bindingGate.RLock()
	dest := svc.snapshotOrBuild().target.destination
	svc.bindingGate.RUnlock()
	if err := svc.consent.Grant(dest); err != nil {
		t.Fatalf("Grant: %v", err)
	}

	req := TurnRequest{Identity: runIdentityFor(id, "project"), Message: "hello"}
	type admission struct {
		adm TurnAdmission
		err error
	}
	admitted := make(chan admission, 1)
	go func() {
		adm, err := svc.StartTurn(context.Background(), req)
		admitted <- admission{adm, err}
	}()
	<-inPrompt

	if _, err := svc.Settings(); err != nil {
		t.Fatalf("Settings: %v", err)
	}
	if e, _ := svc.creds.get(acct); e.State != credLocked {
		t.Fatalf("precondition: Settings left %+v, want locked", e)
	}
	close(answer)

	got := <-admitted
	if got.err != nil || got.adm.State != "accepted" {
		t.Fatalf("StartTurn = (%+v, %v), want accepted", got.adm, got.err)
	}
	waitTurnIdle(t, svc, req.Identity.ConversationID)
	if key := <-keys; key != "sk-unlocked" {
		t.Fatalf("sent key = %q, want sk-unlocked", key)
	}
	if st := svc.creds.storeState(); st != storeAvailable {
		t.Fatalf("store state = %q, want available: the prompt read the store", st)
	}
}

// Callers outside chat (commit generation) show a credential-store or Apply
// refusal in chat's words, not the sentinel's text; any other error is
// returned as it is.
func TestPublicRefusalUsesChatWording(t *testing.T) {
	for _, sentinel := range []error{ErrAgentCredentialLocked, errSettingsApplying} {
		wrapped := fmt.Errorf("looking up the agent's stored key: %w", sentinel)
		if got, want := PublicRefusal(wrapped).Error(), SanitizeError(sentinel).Message; got != want {
			t.Fatalf("PublicRefusal(%v) = %q, want %q", sentinel, got, want)
		}
	}
	other := errors.New("nothing staged")
	if got := PublicRefusal(other); got != other {
		t.Fatalf("PublicRefusal(other) = %v, want it unchanged", got)
	}
	if PublicRefusal(nil) != nil {
		t.Fatal("PublicRefusal(nil) != nil")
	}
}
