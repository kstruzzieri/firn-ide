package ai

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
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
		_, _ = fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"ok\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n")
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

func TestStartTurnSendsStoredKey(t *testing.T) {
	authCh := make(chan string, 1)
	srv := openAICompatTestServer(t, authCh)

	svc, fake, id, _ := newRealRunnerHarness(t, openAICompatConfigJSON("local-oai", srv.URL, ""))
	acct, ok := credentialAccountForURL("local-oai", srv.URL)
	if !ok {
		t.Fatal("expected valid account")
	}
	fake.items[acct] = "sk-stored-secret"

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
	waitTurnIdle(t, svc, req.Identity.ConversationID)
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

	svc, fake, id, _ := newRealRunnerHarness(t, openAICompatConfigJSON("local-oai", srv.URL, ""))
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
	waitTurnIdle(t, svc, req.Identity.ConversationID)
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

// A locked store is settled for a local agent: the first turn makes the one
// prompting lookup and every turn sends keyless, with no lookup on later turns,
// until the user's Retry reads the key.
func TestLockedLocalAgentSendsKeylessWithoutRepromptingUntilRetry(t *testing.T) {
	authCh := make(chan string, 1)
	srv := openAICompatTestServer(t, authCh)

	svc, fake, id, _ := newRealRunnerHarness(t, openAICompatConfigJSON("local-oai", srv.URL, ""))
	acct, _ := credentialAccountForURL("local-oai", srv.URL)
	fake.defaultGetErr = ErrCredentialStoreLocked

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
		waitTurnIdle(t, svc, req.Identity.ConversationID)
	}

	turn(1, "")
	turn(2, "")
	if _, g, _, _ := fake.counts(); g != 1 {
		t.Fatalf("getCalls after two locked turns = %d, want 1", g)
	}

	fake.mu.Lock()
	fake.defaultGetErr = nil
	fake.items[acct] = "sk-local-unlocked"
	fake.mu.Unlock()
	if _, err := svc.RetryCredentials(); err != nil {
		t.Fatalf("RetryCredentials: %v", err)
	}
	turn(3, "Bearer sk-local-unlocked")
}

// A store-eligible agent with no usable cached key sends keyless only to a
// local destination; a remote send is refused rather than sent without its key.
func TestSendWithoutCachedKeyFailsClosedForRemote(t *testing.T) {
	for _, tc := range []struct {
		name     string
		endpoint string
		entry    *credEntry
		wantErr  bool
	}{
		{"remote, no entry", "https://api.example.com/v1", nil, true},
		{"remote, found without key", "https://api.example.com/v1", &credEntry{State: credFound}, true},
		{"local, no entry", "http://127.0.0.1:1", nil, false},
		{"local, found without key", "http://127.0.0.1:1", &credEntry{State: credFound}, false},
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
			if tc.wantErr {
				if !errors.Is(err, ErrAgentCredentialLocked) {
					t.Fatalf("resolveSendTargetLocked = (%v, %v), want ErrAgentCredentialLocked", target, err)
				}
				return
			}
			if err != nil || target.apiKey != "" {
				t.Fatalf("resolveSendTargetLocked = (%v, %v), want a keyless target", target, err)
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

	if scope.Model == nil || scope.Model.target.apiKey != "sk-commit-msg" {
		t.Fatalf("StagedScope model target apiKey = %q, want sk-commit-msg", scope.Model.target.apiKey)
	}
}

func TestSendTargetDoesNotMutateSnapshot(t *testing.T) {
	authCh := make(chan string, 1)
	srv := openAICompatTestServer(t, authCh)

	svc, fake, id, _ := newRealRunnerHarness(t, openAICompatConfigJSON("local-oai", srv.URL, ""))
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
	waitTurnIdle(t, svc, req.Identity.ConversationID)

	if got := svc.snapshotOrBuild().target.apiKey; got != "" {
		t.Fatalf("snapshot target.apiKey mutated to %q, want empty", got)
	}
	st, err := svc.Status(StatusRequest{RepoEpoch: id.RepoEpoch, WorkspaceID: "project"})
	if err != nil || !st.Available {
		t.Fatalf("Status = (%+v, %v), want Available=true", st, err)
	}
}
