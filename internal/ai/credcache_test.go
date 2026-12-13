package ai

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"firn/internal/filesystem"
)

func TestRefreshPassiveProbeLockedMakesNoGet(t *testing.T) {
	sandboxAgentConfigEnv(t)
	t.Chdir(t.TempDir())
	path := writeAgentConfigBody(t, `{
  "providers": {"a": {"base_url": "https://api.example.com/v1", "api_format": "openai-compat"}},
  "models": {"m": {"name": "m", "provider": "a", "type": "dense", "capabilities": ["chat","stream","tool_call"]}},
  "defaults": {"agent": "m"}
}`)
	t.Setenv("GO_LLM_CONFIG", path)

	svc := NewService(context.Background(), filesystem.NewOS(), filepath.Join(t.TempDir(), "consent", "grants.json"), nil, "")
	defer func() { _ = svc.Close(context.Background()) }()
	fake := newFakeCredentialStore()
	fake.probe = storeLocked
	svc.credStore = fake

	svc.bindingGate.RLock()
	rows, skip := svc.credentialRowsLocked()
	svc.bindingGate.RUnlock()
	if skip {
		t.Fatal("expected skip == false for GO_LLM_CONFIG origin")
	}

	svc.refreshCredentials(svc.storeCtx, rows, false, svc.creds.begin())

	acct, ok := credentialAccountForURL("a", "https://api.example.com/v1")
	if !ok {
		t.Fatal("expected valid account")
	}
	entry, found := svc.creds.get(acct)
	if !found || entry.State != credLocked {
		t.Fatalf("cache entry = (%+v, %v), want state=%q", entry, found, credLocked)
	}
	_, getCalls, _, _ := fake.counts()
	if getCalls != 0 {
		t.Fatalf("getCalls = %d, want 0 when probe is locked", getCalls)
	}
}

func TestRefreshPassiveAvailableGetsEachEligibleRow(t *testing.T) {
	sandboxAgentConfigEnv(t)
	t.Chdir(t.TempDir())
	path := writeAgentConfigBody(t, `{
  "providers": {
    "a": {"base_url": "https://a.example.com/v1", "api_format": "openai-compat"},
    "b": {"base_url": "https://b.example.com/v1", "api_format": "openai-compat"},
    "c": {"base_url": "https://c.example.com/v1", "api_format": "openai-compat", "api_key": "sk-file"}
  },
  "models": {
    "ma": {"name": "ma", "provider": "a", "type": "dense", "capabilities": ["chat","stream","tool_call"]},
    "mb": {"name": "mb", "provider": "b", "type": "dense", "capabilities": ["chat","stream","tool_call"]}
  },
  "defaults": {"agent": "ma"}
}`)
	t.Setenv("GO_LLM_CONFIG", path)

	svc := NewService(context.Background(), filesystem.NewOS(), filepath.Join(t.TempDir(), "consent", "grants.json"), nil, "")
	defer func() { _ = svc.Close(context.Background()) }()

	acctA, _ := credentialAccountForURL("a", "https://a.example.com/v1")
	acctB, _ := credentialAccountForURL("b", "https://b.example.com/v1")
	acctC, _ := credentialAccountForURL("c", "https://c.example.com/v1")

	fake := newFakeCredentialStore()
	fake.items[acctA] = "sk-stored-a"
	fake.items[acctC] = "sk-stored-c"
	svc.credStore = fake

	svc.bindingGate.RLock()
	rows, _ := svc.credentialRowsLocked()
	agentAccount := svc.snapshotOrBuild().agentAccount
	svc.bindingGate.RUnlock()
	if agentAccount != acctA {
		t.Fatalf("agentAccount = %q, want %q", agentAccount, acctA)
	}

	svc.refreshCredentials(svc.storeCtx, rows, false, svc.creds.begin())

	entryA, okA := svc.creds.get(acctA)
	if !okA || entryA.State != credFound || entryA.Key != "sk-stored-a" {
		t.Fatalf("entryA = (%+v, %v), want found with key", entryA, okA)
	}
	entryB, okB := svc.creds.get(acctB)
	if !okB || entryB.State != credNotFound || entryB.Key != "" {
		t.Fatalf("entryB = (%+v, %v), want not_found without key", entryB, okB)
	}
	if _, okC := svc.creds.get(acctC); okC {
		t.Fatal("file-key provider c must not be looked up in store")
	}

	// Moving the agent to b scrubs a's key; b's next lookup keeps its own.
	fake.items[acctB] = "sk-stored-b"
	svc.creds.setAgent(acctB)
	svc.refreshCredentials(svc.storeCtx, rows, false, svc.creds.begin())

	entryA, _ = svc.creds.get(acctA)
	if entryA.State != credFound || entryA.Key != "" {
		t.Fatalf("after switching agent, entryA = %+v, want found with scrubbed key", entryA)
	}
	entryB, _ = svc.creds.get(acctB)
	if entryB.State != credFound || entryB.Key != "sk-stored-b" {
		t.Fatalf("after switching agent, entryB = %+v, want found with key", entryB)
	}
}

func TestSettingsProjectsCredentialSources(t *testing.T) {
	sandboxAgentConfigEnv(t)
	t.Chdir(t.TempDir())
	t.Setenv("FIRN_TEST_CRED_ENV", "sk-env")

	path := writeAgentConfigBody(t, `{
  "providers": {
    "a": {"base_url": "https://a.example.com/v1", "api_format": "openai-compat"},
    "b": {"base_url": "https://b.example.com/v1", "api_format": "openai-compat", "api_key": "sk-file"},
    "c": {"base_url": "https://c.example.com/v1", "api_format": "openai-compat", "api_key": "${FIRN_TEST_CRED_ENV}"},
    "d": {"base_url": "https://user@d.example.com/v1", "api_format": "openai-compat", "api_key": "sk-bad-url"}
  },
  "models": {"m": {"name": "m", "provider": "a", "type": "dense", "capabilities": ["chat","stream","tool_call"]}},
  "defaults": {"agent": "m"}
}`)
	t.Setenv("GO_LLM_CONFIG", path)

	svc := NewService(context.Background(), filesystem.NewOS(), filepath.Join(t.TempDir(), "consent", "grants.json"), nil, "")
	defer func() { _ = svc.Close(context.Background()) }()

	acctA, _ := credentialAccountForURL("a", "https://a.example.com/v1")
	fake := newFakeCredentialStore()
	fake.backend = storeBackendSecretService
	fake.items[acctA] = "sk-stored-a"
	svc.credStore = fake

	proj, err := svc.Settings()
	if err != nil {
		t.Fatalf("Settings: %v", err)
	}
	if proj.CredentialStore == nil || proj.CredentialStore.Backend != storeBackendSecretService || proj.CredentialStore.State != storeAvailable {
		t.Fatalf("CredentialStore = %+v, want {secret_service available}", proj.CredentialStore)
	}

	byName := make(map[string]ProviderProjection, len(proj.Providers))
	for _, p := range proj.Providers {
		byName[p.Name] = p
	}

	if got := byName["a"]; got.CredentialSource != "store" || got.CredentialState != "available" || got.KeyMigratable {
		t.Errorf("provider a = %+v, want source=store state=available migratable=false", got)
	}
	if got := byName["b"]; got.CredentialSource != "file" || got.CredentialState != "available" || !got.KeyMigratable {
		t.Errorf("provider b = %+v, want source=file state=available migratable=true", got)
	}
	if got := byName["c"]; got.CredentialSource != "env" || got.CredentialState != "available" || got.KeyMigratable {
		t.Errorf("provider c = %+v, want source=env state=available migratable=false", got)
	}
	if got := byName["d"]; got.CredentialSource != "file" || got.CredentialState != "available" || got.KeyMigratable {
		t.Errorf("provider d = %+v, want source=file state=available migratable=false", got)
	}
}

func TestSettingsWorkingDirectoryOriginSkipsStore(t *testing.T) {
	sandboxAgentConfigEnv(t)
	work := t.TempDir()
	t.Chdir(work)
	body := `{
  "providers": {"a": {"base_url": "https://a.example.com/v1", "api_format": "openai-compat"}},
  "models": {"m": {"name": "m", "provider": "a", "type": "dense", "capabilities": ["chat","stream","tool_call"]}},
  "defaults": {"agent": "m"}
}`
	if err := os.WriteFile(filepath.Join(work, "models.json"), []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}

	svc := NewService(context.Background(), filesystem.NewOS(), filepath.Join(t.TempDir(), "consent", "grants.json"), nil, "")
	defer func() { _ = svc.Close(context.Background()) }()
	fake := newFakeCredentialStore()
	svc.credStore = fake

	proj, err := svc.Settings()
	if err != nil {
		t.Fatalf("Settings: %v", err)
	}
	if proj.SourceOrigin != "working_directory" {
		t.Fatalf("SourceOrigin = %q, want working_directory", proj.SourceOrigin)
	}
	if proj.CredentialStore != nil {
		t.Fatalf("CredentialStore = %+v, want nil for working_directory", proj.CredentialStore)
	}
	if len(proj.Providers) != 1 || proj.Providers[0].CredentialSource != "none" || proj.Providers[0].CredentialState != "store_skipped" {
		t.Fatalf("providers = %+v, want a {none, store_skipped}", proj.Providers)
	}
	probeCalls, getCalls, setCalls, delCalls := fake.counts()
	if probeCalls != 0 || getCalls != 0 || setCalls != 0 || delCalls != 0 {
		t.Fatalf("store calls = (%d,%d,%d,%d), want all 0", probeCalls, getCalls, setCalls, delCalls)
	}
}

func TestSettingsWorkingDirectoryIgnoresEarlierProbe(t *testing.T) {
	sandboxAgentConfigEnv(t)
	envPath := writeAgentConfigBody(t, `{
  "providers": {"a": {"base_url": "https://a.example.com/v1", "api_format": "openai-compat"}},
  "models": {"m": {"name": "m", "provider": "a", "type": "dense", "capabilities": ["chat","stream","tool_call"]}},
  "defaults": {"agent": "m"}
}`)
	t.Setenv("GO_LLM_CONFIG", envPath)

	svc := NewService(context.Background(), filesystem.NewOS(), filepath.Join(t.TempDir(), "consent", "grants.json"), nil, "")
	defer func() { _ = svc.Close(context.Background()) }()
	fake := newFakeCredentialStore()
	svc.credStore = fake

	proj1, err := svc.Settings()
	if err != nil {
		t.Fatalf("first Settings: %v", err)
	}
	if proj1.CredentialStore == nil || proj1.CredentialStore.State != storeAvailable {
		t.Fatalf("first Settings CredentialStore = %+v, want available", proj1.CredentialStore)
	}

	// Switch to a working-directory models.json and reload.
	unsetenv(t, "GO_LLM_CONFIG")
	work := t.TempDir()
	t.Chdir(work)
	if err := os.WriteFile(filepath.Join(work, "models.json"), []byte(`{
  "providers": {"a": {"base_url": "https://a.example.com/v1", "api_format": "openai-compat"}},
  "models": {"m": {"name": "m", "provider": "a", "type": "dense", "capabilities": ["chat","stream","tool_call"]}},
  "defaults": {"agent": "m"}
}`), 0o600); err != nil {
		t.Fatal(err)
	}

	res, err := svc.ReloadSettings()
	if err != nil {
		t.Fatalf("ReloadSettings: %v", err)
	}
	if res.Busy {
		t.Fatal("ReloadSettings unexpectedly busy")
	}
	if res.Projection.SourceOrigin != "working_directory" {
		t.Fatalf("SourceOrigin = %q, want working_directory", res.Projection.SourceOrigin)
	}
	if res.Projection.CredentialStore != nil {
		t.Fatalf("CredentialStore = %+v, want nil (earlier probe must not leak)", res.Projection.CredentialStore)
	}
}

// Settings opened while a chat runs gets ReloadSettings' busy answer. It looks
// the providers up quietly, as a reload does, or a provider whose key the
// store holds shows "No key" with no Retry. While Apply is in its store window
// it makes no store call, as Settings does, and shows what it never checked as
// unchecked rather than as no key.
func TestBusyReloadRefreshesCredentials(t *testing.T) {
	for _, applying := range []bool{false, true} {
		t.Run(fmt.Sprintf("applying=%v", applying), func(t *testing.T) {
			svc, fake := newStoreService(t, threeKeylessProvidersJSON)
			acctA, _ := credentialAccountForURL("a", "https://a.example.com/v1")
			fake.items[acctA] = "sk-a"
			conv := svc.conversationFor("chat")
			conv.mu.Lock()
			conv.state = stateRunning
			conv.mu.Unlock()
			if applying {
				setApplying(svc, true)
				defer setApplying(svc, false)
			}

			res, err := svc.ReloadSettings()
			if err != nil || !res.Busy {
				t.Fatalf("ReloadSettings = (%+v, %v), want busy", res, err)
			}
			if err := validateSettingsProjection(res.Projection); err != nil {
				t.Fatalf("projection breaks the contract: %v", err)
			}
			want := map[string]string{"a": "store/available", "b": "none/none", "c": "none/none"}
			wantStore := storeAvailable
			if applying {
				want = map[string]string{"a": "none/store_unchecked", "b": "none/store_unchecked", "c": "none/store_unchecked"}
				wantStore = "unchecked"
				if p, g, _, _ := fake.counts(); p+g != 0 {
					t.Fatalf("store calls = %d probes, %d Gets, want none during Apply's store window", p, g)
				}
			}
			for _, p := range res.Projection.Providers {
				if got := p.CredentialSource + "/" + p.CredentialState; got != want[p.Name] {
					t.Errorf("provider %s = %s, want %s", p.Name, got, want[p.Name])
				}
			}
			if cs := res.Projection.CredentialStore; cs == nil || cs.Backend != storeBackendKeychain || cs.State != wantStore {
				t.Fatalf("CredentialStore = %+v, want {keychain %s}", cs, wantStore)
			}
		})
	}
}

// A store-eligible row the cache has no answer for was never checked: it is
// not "no key". The store summary before any observation is unchecked too,
// with its backend, so the editor promises nothing about storing a key. A row
// with no store account still has no key.
func TestProjectionMarksUncheckedStore(t *testing.T) {
	p := SettingsProjection{
		SourceOrigin: "user_config",
		Providers:    []ProviderProjection{{Name: "a"}, {Name: "b"}},
	}
	rows := []credentialRow{
		{Provider: "a", Account: "acct-a", StoreEligible: true},
		{Provider: "b"}, // the endpoint has no store account
	}
	got := mergeCredentialProjection(p, rows, newCredentialCache(), storeBackendSecretService)
	if a := got.Providers[0]; a.CredentialSource != "none" || a.CredentialState != "store_unchecked" {
		t.Errorf("a = %s/%s, want none/store_unchecked", a.CredentialSource, a.CredentialState)
	}
	if b := got.Providers[1]; b.CredentialSource != "none" || b.CredentialState != "none" {
		t.Errorf("b = %s/%s, want none/none", b.CredentialSource, b.CredentialState)
	}
	if cs := got.CredentialStore; cs == nil || cs.Backend != storeBackendSecretService || cs.State != "unchecked" {
		t.Fatalf("CredentialStore = %+v, want {secret_service unchecked}", cs)
	}
}

func TestSettingsStoreUnavailableIsInformational(t *testing.T) {
	sandboxAgentConfigEnv(t)
	t.Chdir(t.TempDir())
	path := writeAgentConfigBody(t, `{
  "providers": {"a": {"base_url": "https://a.example.com/v1", "api_format": "openai-compat"}},
  "models": {"m": {"name": "m", "provider": "a", "type": "dense", "capabilities": ["chat","stream","tool_call"]}},
  "defaults": {"agent": "m"}
}`)
	t.Setenv("GO_LLM_CONFIG", path)

	svc := NewService(context.Background(), filesystem.NewOS(), filepath.Join(t.TempDir(), "consent", "grants.json"), nil, "")
	defer func() { _ = svc.Close(context.Background()) }()
	fake := newFakeCredentialStore()
	fake.probe = storeUnavailable
	svc.credStore = fake

	proj, err := svc.Settings()
	if err != nil {
		t.Fatalf("Settings: %v", err)
	}
	if proj.CredentialStore == nil || proj.CredentialStore.State != storeUnavailable {
		t.Fatalf("CredentialStore = %+v, want unavailable", proj.CredentialStore)
	}
	if len(proj.Providers) != 1 || proj.Providers[0].CredentialSource != "none" || proj.Providers[0].CredentialState != "store_unavailable" {
		t.Fatalf("providers = %+v, want a {none, store_unavailable}", proj.Providers)
	}
}

func TestRefreshNeverReloadsConfigOrSwapsSnapshot(t *testing.T) {
	sandboxAgentConfigEnv(t)
	t.Chdir(t.TempDir())
	path := writeAgentConfigBody(t, `{
  "providers": {"a": {"base_url": "https://a.example.com/v1", "api_format": "openai-compat"}},
  "models": {"m": {"name": "m", "provider": "a", "type": "dense", "capabilities": ["chat","stream","tool_call"]}},
  "defaults": {"agent": "m"}
}`)
	t.Setenv("GO_LLM_CONFIG", path)

	var loads atomic.Int32
	svc := NewService(context.Background(), filesystem.NewOS(), filepath.Join(t.TempDir(), "consent", "grants.json"), nil, "")
	defer func() { _ = svc.Close(context.Background()) }()
	svc.credStore = newFakeCredentialStore()
	svc.loadConfig = func() (loadedAgentConfig, error) {
		loads.Add(1)
		return loadDefaultAgentConfig()
	}

	if _, err := svc.Settings(); err != nil {
		t.Fatalf("first Settings: %v", err)
	}
	svc.snapshotMu.Lock()
	snap1 := svc.snapshot
	svc.snapshotMu.Unlock()

	if _, err := svc.Settings(); err != nil {
		t.Fatalf("second Settings: %v", err)
	}
	svc.snapshotMu.Lock()
	snap2 := svc.snapshot
	svc.snapshotMu.Unlock()

	if loads.Load() != 1 {
		t.Fatalf("loadConfig calls = %d, want 1", loads.Load())
	}
	if snap1 != snap2 {
		t.Fatal("snapshot pointer changed across Settings() refreshes")
	}
}

func TestStatusMakesNoStoreCall(t *testing.T) {
	// A keyless remote agent is store-eligible, so a store call would be
	// plausible; a hung store would block any that happened.
	svc, fake, id, _ := newRealRunnerHarness(t, openAICompatConfigJSON("remote-oai", "https://api.example.com/v1", ""))
	fake.hang = make(chan struct{})

	for range 2 {
		st, err := svc.Status(StatusRequest{RepoEpoch: id.RepoEpoch, WorkspaceID: "project"})
		if err != nil {
			t.Fatalf("Status: %v", err)
		}
		if !st.Available {
			t.Fatalf("Status.Available = false (InitError=%q), want the real path walked", st.InitError)
		}
	}
	p, g, s, d := fake.counts()
	if p != 0 || g != 0 || s != 0 || d != 0 {
		t.Fatalf("Status() made store calls (%d,%d,%d,%d), want all 0", p, g, s, d)
	}
}

func TestCloseCancelsHungRefresh(t *testing.T) {
	sandboxAgentConfigEnv(t)
	t.Chdir(t.TempDir())
	path := writeAgentConfigBody(t, `{
  "providers": {"a": {"base_url": "https://a.example.com/v1", "api_format": "openai-compat"}},
  "models": {"m": {"name": "m", "provider": "a", "type": "dense", "capabilities": ["chat","stream","tool_call"]}},
  "defaults": {"agent": "m"}
}`)
	t.Setenv("GO_LLM_CONFIG", path)

	svc := NewService(context.Background(), filesystem.NewOS(), filepath.Join(t.TempDir(), "consent", "grants.json"), nil, "")
	started := make(chan struct{}, 1)
	fake := newFakeCredentialStore()
	fake.getFn = func(ctx context.Context, account string) (string, error) {
		select {
		case started <- struct{}{}:
		default:
		}
		<-ctx.Done()
		return "", ErrCredentialStoreTimeout
	}
	svc.credStore = fake

	done := make(chan error, 1)
	go func() {
		_, err := svc.Settings()
		done <- err
	}()

	select {
	case <-started:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for Settings() to enter Get")
	}

	closeCtx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	if err := svc.Close(closeCtx); err != nil {
		t.Fatalf("Close returned %v, want nil", err)
	}

	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("Settings() did not return promptly after Close")
	}
}

func TestRetryCredentialsPromptsForLockedRows(t *testing.T) {
	sandboxAgentConfigEnv(t)
	t.Chdir(t.TempDir())
	path := writeAgentConfigBody(t, `{
  "providers": {
    "a": {"base_url": "https://a.example.com/v1", "api_format": "openai-compat"},
    "b": {"base_url": "https://b.example.com/v1", "api_format": "openai-compat"},
    "c": {"base_url": "https://c.example.com/v1", "api_format": "openai-compat"}
  },
  "models": {"m": {"name": "m", "provider": "a", "type": "dense", "capabilities": ["chat","stream","tool_call"]}},
  "defaults": {"agent": "m"}
}`)
	t.Setenv("GO_LLM_CONFIG", path)

	svc := NewService(context.Background(), filesystem.NewOS(), filepath.Join(t.TempDir(), "consent", "grants.json"), nil, "")
	defer func() { _ = svc.Close(context.Background()) }()

	acctA, _ := credentialAccountForURL("a", "https://a.example.com/v1")
	acctB, _ := credentialAccountForURL("b", "https://b.example.com/v1")
	acctC, _ := credentialAccountForURL("c", "https://c.example.com/v1")

	var gotAccounts []string
	var sawPromptTimeout int
	fake := newFakeCredentialStore()
	fake.getFn = func(ctx context.Context, account string) (string, error) {
		gotAccounts = append(gotAccounts, account)
		if dl, ok := ctx.Deadline(); ok && time.Until(dl) > storeQuietTimeout {
			sawPromptTimeout++
		}
		if account == acctC {
			if !quietRead(ctx) {
				t.Error("already resolved row prompted on retry")
			}
			return "sk-c", nil
		}
		if account == acctA {
			return "sk-a", nil
		}
		return "", ErrCredentialNotFound
	}
	svc.credStore = fake

	// Prime snapshot and cache: a & b locked, c already found.
	svc.bindingGate.RLock()
	_ = svc.snapshotOrBuild()
	svc.bindingGate.RUnlock()
	svc.creds.setStoreState(storeLocked)
	svc.creds.put(acctA, credEntry{State: credLocked})
	svc.creds.put(acctB, credEntry{State: credLocked})
	svc.creds.put(acctC, credEntry{State: credFound})

	proj, err := svc.RetryCredentials("")
	if err != nil {
		t.Fatalf("RetryCredentials: %v", err)
	}
	if len(gotAccounts) != 3 || gotAccounts[0] != acctA || gotAccounts[1] != acctB || gotAccounts[2] != acctC {
		t.Fatal("expected both locked rows first, then a quiet refresh of the remaining row")
	}
	if sawPromptTimeout != 2 {
		t.Fatalf("sawPromptTimeout = %d, want 2", sawPromptTimeout)
	}
	byName := make(map[string]ProviderProjection, len(proj.Providers))
	for _, p := range proj.Providers {
		byName[p.Name] = p
	}
	if byName["a"].CredentialSource != "store" || byName["a"].CredentialState != "available" {
		t.Errorf("provider a = %+v, want store/available", byName["a"])
	}
	if byName["b"].CredentialSource != "none" || byName["b"].CredentialState != "none" {
		t.Errorf("provider b = %+v, want none/none", byName["b"])
	}
	if byName["c"].CredentialSource != "store" || byName["c"].CredentialState != "available" {
		t.Errorf("provider c = %+v, want store/available", byName["c"])
	}
}

// newStoreService builds a Service on the real discovery path for body, with
// the fake credential store injected.
func newStoreService(t *testing.T, body string) (*Service, *fakeCredentialStore) {
	t.Helper()
	sandboxAgentConfigEnv(t)
	t.Chdir(t.TempDir())
	t.Setenv("GO_LLM_CONFIG", writeAgentConfigBody(t, body))
	svc := NewService(context.Background(), filesystem.NewOS(), filepath.Join(t.TempDir(), "consent", "grants.json"), nil, "")
	fake := newFakeCredentialStore()
	svc.credStore = fake
	t.Cleanup(func() { _ = svc.Close(context.Background()) })
	return svc, fake
}

// snapshotCredentialRows builds the snapshot if needed and returns its rows.
func snapshotCredentialRows(svc *Service) []credentialRow {
	svc.bindingGate.RLock()
	defer svc.bindingGate.RUnlock()
	rows, _ := svc.credentialRowsLocked()
	return rows
}

const threeKeylessProvidersJSON = `{
  "providers": {
    "a": {"base_url": "https://a.example.com/v1", "api_format": "openai-compat"},
    "b": {"base_url": "https://b.example.com/v1", "api_format": "openai-compat"},
    "c": {"base_url": "https://c.example.com/v1", "api_format": "openai-compat"}
  },
  "models": {
    "ma": {"name": "ma", "provider": "a", "type": "dense", "capabilities": ["chat","stream","tool_call"]},
    "mb": {"name": "mb", "provider": "b", "type": "dense", "capabilities": ["chat","stream","tool_call"]}
  },
  "defaults": {"agent": "ma"}
}`

func TestQuietRefreshStopsAtFirstFailedGet(t *testing.T) {
	svc, fake := newStoreService(t, threeKeylessProvidersJSON)
	fake.defaultGetErr = ErrCredentialStoreTimeout

	svc.refreshCredentials(svc.storeCtx, snapshotCredentialRows(svc), false, svc.creds.begin())

	if _, g, _, _ := fake.counts(); g != 1 {
		t.Fatalf("getCalls = %d, want 1: later Gets would wait on the same busy store", g)
	}
	for _, name := range []string{"a", "b", "c"} {
		acct, _ := credentialAccountForURL(name, "https://"+name+".example.com/v1")
		if e, ok := svc.creds.get(acct); !ok || e.State != credLocked {
			t.Errorf("%s = (%+v, %v), want locked", name, e, ok)
		}
	}
	if st := svc.creds.storeState(); st != storeLocked {
		t.Errorf("store state = %q, want locked: a Get failed after the probe", st)
	}
}

func TestPromptingRefreshFailureMarksStoreLocked(t *testing.T) {
	svc, fake := newStoreService(t, threeKeylessProvidersJSON)
	fake.defaultGetErr = ErrCredentialStoreLocked

	svc.refreshCredentials(svc.storeCtx, snapshotCredentialRows(svc), true, svc.creds.begin())

	if _, g, _, _ := fake.counts(); g != 1 {
		t.Fatalf("getCalls = %d, want 1", g)
	}
	if st := svc.creds.storeState(); st != storeLocked {
		t.Fatalf("store state = %q, want locked", st)
	}
}

// A failed quiet refresh must not overwrite a key the cache already found:
// the key read earlier is still the stored one.
func TestFailedRefreshKeepsFoundEntry(t *testing.T) {
	for _, tc := range []struct {
		name string
		fail func(*fakeCredentialStore)
	}{
		{"get locked", func(f *fakeCredentialStore) { f.defaultGetErr = ErrCredentialStoreLocked }},
		{"get timed out", func(f *fakeCredentialStore) { f.defaultGetErr = ErrCredentialStoreTimeout }},
		{"probe failed", func(f *fakeCredentialStore) { f.probe = storeProbeFailed }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			svc, fake := newStoreService(t, threeKeylessProvidersJSON)
			acctA, _ := credentialAccountForURL("a", "https://a.example.com/v1")
			fake.items[acctA] = "sk-a"
			rows := snapshotCredentialRows(svc)
			svc.refreshCredentials(svc.storeCtx, rows, false, svc.creds.begin())

			fake.mu.Lock()
			tc.fail(fake)
			fake.mu.Unlock()
			svc.refreshCredentials(svc.storeCtx, rows, false, svc.creds.begin())

			if e, _ := svc.creds.get(acctA); e.State != credFound || e.Key != "sk-a" {
				t.Fatalf("agent entry = %+v, want found with its key", e)
			}
			acctB, _ := credentialAccountForURL("b", "https://b.example.com/v1")
			if e, _ := svc.creds.get(acctB); e.State != credLocked {
				t.Fatalf("b = %+v, want locked (its not_found was not a found key)", e)
			}
		})
	}
}

func TestReloadAfterCollectionLocksRevokesCachedCredential(t *testing.T) {
	const endpoint = "https://example.invalid/v1"
	svc, fake, id, _ := newRealRunnerHarness(t, openAICompatConfigJSON("remote", endpoint, ""))
	account, _ := credentialAccountForURL("remote", endpoint)
	fake.items[account] = "sample-key"
	warm, err := svc.Settings()
	if err != nil || len(warm.Providers) != 1 || warm.Providers[0].CredentialSource != "store" {
		t.Fatalf("initial Settings = %+v, %v", warm, err)
	}

	fake.probe = storeLocked
	fake.defaultGetErr = ErrCredentialStoreLocked // the user cancels the next prompt
	refresh, err := svc.ReloadSettings()
	if err != nil || len(refresh.Projection.Providers) != 1 {
		t.Fatalf("ReloadSettings = %+v, %v", refresh, err)
	}
	if row := refresh.Projection.Providers[0]; row.CredentialState != "store_locked" || row.CredentialSource != "none" {
		t.Fatalf("after locking the collection, row = %+v, want locked with Retry", row)
	}
	if entry, _ := svc.creds.get(account); entry.Key != "" {
		t.Fatal("refresh retained the locked account's key bytes")
	}

	_, before, _, _ := fake.counts()
	_, err = svc.StartTurn(context.Background(), TurnRequest{Identity: runIdentityFor(id, "project"), Message: "hello"})
	var public PublicError
	if !errors.As(err, &public) || public.Code != "credential_store_locked" {
		t.Fatalf("remote turn after cancelling unlock: got %v, want credential_store_locked", err)
	}
	if _, after, _, _ := fake.counts(); after != before+1 {
		t.Fatalf("remote turn made %d store reads, want one unlock attempt", after-before)
	}

	fake.defaultGetErr = nil
	afterRetry, err := svc.RetryCredentials("remote")
	if err != nil || len(afterRetry.Providers) != 1 || afterRetry.Providers[0].CredentialSource != "store" {
		t.Fatalf("after unlocking with Retry: %+v, %v", afterRetry, err)
	}
}

func TestLockedItemRevokesOnlyItsOwnCachedCredential(t *testing.T) {
	svc, fake := newStoreService(t, threeKeylessProvidersJSON)
	a, _ := credentialAccountForURL("a", "https://a.example.com/v1")
	b, _ := credentialAccountForURL("b", "https://b.example.com/v1")
	fake.items[a], fake.items[b] = "sample-a", "sample-b"
	if _, err := svc.Settings(); err != nil {
		t.Fatal(err)
	}
	fake.getFn = func(_ context.Context, account string) (string, error) {
		switch account {
		case a:
			return "", errCredentialItemLocked
		case b:
			return "", ErrCredentialNotFound // deleted since the earlier lookup
		default:
			return "sample-c", nil
		}
	}
	state, err := svc.Settings()
	if err != nil {
		t.Fatal(err)
	}
	if state.Providers[0].CredentialState != "store_locked" || state.Providers[1].CredentialState != "none" ||
		state.Providers[2].CredentialSource != "store" || state.CredentialStore.State != storeLocked {
		t.Fatalf("an individually locked item should leave other accounts readable: %+v", state)
	}

	fake.getFn = func(_ context.Context, account string) (string, error) {
		if account == b {
			return "", errCredentialCollectionLocked
		}
		return "sample", nil
	}
	state, err = svc.Settings()
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range state.Providers {
		if row.CredentialState != "store_locked" {
			t.Fatalf("collection locked during the second read: %s still reports %s", row.Name, row.CredentialState)
		}
	}
}

func TestOlderQuietReadCannotRestoreKeyAfterConfirmedLock(t *testing.T) {
	c := newCredentialCache()
	c.setAgent("a")
	c.put("a", credEntry{State: credFound, Key: "sample"})
	read := c.begin()
	rows := []credentialRow{{Account: "a", StoreEligible: true}}
	lock := c.begin()
	markLocked(c, rows, lock, lock, true)
	c.publishStoreStateAt(lock, storeLocked)
	// A later failed Get added no evidence about the lock.
	timeout := c.begin()
	markLocked(c, rows, timeout, timeout, false)
	c.publishStoreStateAt(timeout, storeProbeFailed)
	c.publishStoreStateAt(read, storeAvailable)
	if state := c.storeState(); state != storeLocked {
		t.Fatalf("earlier quiet read changed the store summary to %s", state)
	}
	c.publishAt("a", read, credEntry{State: credFound, Key: "sample"}, false)
	if e, _ := c.get("a"); e.State != credLocked || e.Key != "" {
		t.Fatal("an earlier quiet read restored a key after a confirmed lock")
	}
}

func TestProbeUnavailableOverwritesFoundEntry(t *testing.T) {
	svc, fake := newStoreService(t, threeKeylessProvidersJSON)
	acctA, _ := credentialAccountForURL("a", "https://a.example.com/v1")
	fake.items[acctA] = "sk-a"
	rows := snapshotCredentialRows(svc)
	svc.refreshCredentials(svc.storeCtx, rows, false, svc.creds.begin())

	fake.mu.Lock()
	fake.probe = storeUnavailable
	fake.mu.Unlock()
	svc.refreshCredentials(svc.storeCtx, rows, false, svc.creds.begin())

	if e, _ := svc.creds.get(acctA); e.State != credUnavailable || e.Key != "" {
		t.Fatalf("agent entry = %+v, want unavailable without a key", e)
	}
}

// A refresh that captured agent a and finishes after the snapshot moved to b
// must neither keep a's key nor scrub b's.
func TestLateRefreshKeepsKeyOnlyForCurrentAgent(t *testing.T) {
	svc, fake := newStoreService(t, threeKeylessProvidersJSON)
	acctA, _ := credentialAccountForURL("a", "https://a.example.com/v1")
	acctB, _ := credentialAccountForURL("b", "https://b.example.com/v1")
	inGetA := make(chan struct{})
	releaseA := make(chan struct{})
	fake.getFn = func(ctx context.Context, account string) (string, error) {
		switch account {
		case acctA:
			close(inGetA)
			<-releaseA
			return "sk-a", nil
		case acctB:
			return "sk-b", nil
		}
		return "", ErrCredentialNotFound
	}

	rowsA := snapshotCredentialRows(svc)
	var rowA, rowB credentialRow
	for _, r := range rowsA {
		switch r.Account {
		case acctA:
			rowA = r
		case acctB:
			rowB = r
		}
	}
	done := make(chan struct{})
	go func() {
		svc.refreshCredentials(svc.storeCtx, []credentialRow{rowA}, false, svc.creds.begin())
		close(done)
	}()
	<-inGetA

	// The route moves to b and the snapshot is rebuilt mid-refresh.
	t.Setenv("GO_LLM_CONFIG", writeAgentConfigBody(t, strings.Replace(threeKeylessProvidersJSON, `"agent": "ma"`, `"agent": "mb"`, 1)))
	svc.bindingGate.Lock()
	svc.snapshotMu.Lock()
	svc.snapshot = svc.buildSnapshotLocked()
	svc.snapshotMu.Unlock()
	svc.bindingGate.Unlock()
	svc.refreshCredentials(svc.storeCtx, []credentialRow{rowB}, true, svc.creds.begin())

	close(releaseA)
	<-done

	if e, _ := svc.creds.get(acctB); e.State != credFound || e.Key != "sk-b" {
		t.Fatalf("new agent b = %+v, want found with its key", e)
	}
	if e, _ := svc.creds.get(acctA); e.State != credFound || e.Key != "" {
		t.Fatalf("old agent a = %+v, want found without key bytes", e)
	}
}

// A refresh records what it read only if nothing newer landed on that account
// and no Apply store window opened after it began, so a lookup that stalls
// after its answer can never overwrite the newer entry Apply published.
func TestRefreshWriteLosesToLaterApplyWrite(t *testing.T) {
	const acct = "acct"
	c := newCredentialCache()
	c.setAgent(acct)

	ticket := c.begin()
	c.put(acct, credEntry{State: credFound, Key: "sk-applied"}) // Apply publishes
	c.publishAt(acct, ticket, credEntry{State: credNotFound}, false)
	if e, _ := c.get(acct); e.State != credFound || e.Key != "sk-applied" {
		t.Fatalf("after a stale not_found: %+v, want Apply's found entry", e)
	}

	ticket = c.begin()
	c.forget(acct) // Apply's failed op
	c.publishAt(acct, ticket, credEntry{State: credFound, Key: "sk-old"}, false)
	if e, ok := c.get(acct); ok {
		t.Fatalf("after a stale found: %+v, want no entry", e)
	}

	ticket = c.begin()
	c.openWindow(nil) // Apply's store window, touching nothing of acct's
	c.publishAt(acct, ticket, credEntry{State: credLocked}, true)
	c.publishStoreStateAt(ticket, storeLocked)
	if e, ok := c.get(acct); ok {
		t.Fatalf("a refresh from before the window = %+v, want no entry", e)
	}
	if st := c.storeState(); st != "" {
		t.Fatalf("a refresh from before the window set the store state to %q", st)
	}

	ticket = c.begin()
	c.publishAt(acct, ticket, credEntry{State: credNotFound}, false)
	if e, _ := c.get(acct); e.State != credNotFound {
		t.Fatalf("a current refresh = %+v, want not_found recorded", e)
	}
}

// The same race through the Service: Settings' quiet Get answers, then stalls
// before recording it while Apply stores the key; the stale not_found must not
// land, or a remote send would go out keyless.
func TestStalledRefreshDoesNotOverwriteApply(t *testing.T) {
	h := newApplyHarness(t, keylessAgentBJSON)
	acctB, _ := credentialAccountForURL("b", "http://127.0.0.1:11434")
	var calls atomic.Int32
	inGet := make(chan struct{})
	release := make(chan struct{})
	h.credStore.getFn = func(_ context.Context, account string) (string, error) {
		h.credStore.mu.Lock()
		v, ok := h.credStore.items[account]
		h.credStore.mu.Unlock()
		if calls.Add(1) == 1 {
			close(inGet)
			<-release // answered, not yet recorded
		}
		if !ok {
			return "", ErrCredentialNotFound
		}
		return v, nil
	}

	settingsDone := make(chan SettingsProjection, 1)
	go func() {
		p, _ := h.svc.Settings()
		settingsDone <- p
	}()
	<-inGet

	req := h.request(t, Change{Kind: changeKindProviderKeySet, Name: "b"})
	req.Keys = map[string]string{"b": "sk-applied"}
	req.KeyDestination = keyDestinationStore
	res, err := h.svc.ApplySettings(req)
	if err != nil || res.Status != "applied" {
		t.Fatalf("ApplySettings = (%+v, %v), want applied", res, err)
	}
	close(release)
	proj := <-settingsDone

	if e, _ := h.svc.creds.get(acctB); e.State != credFound || e.Key != "sk-applied" {
		t.Fatalf("cache = %+v, want Apply's found entry with its key", e)
	}
	if len(proj.Providers) != 1 || proj.Providers[0].CredentialSource != "store" {
		t.Fatalf("Settings projection = %+v, want b from the store", proj.Providers)
	}
}

// A refresh that began earlier must never overwrite what a later one read,
// whichever publishes last: refresh A sees no store and stalls, refresh B then
// reads the remote agent's key. If A's "unavailable" landed over B's key, the
// send path would go out keyless while the store holds the key.
func TestOlderRefreshNeverOverwritesNewerRead(t *testing.T) {
	for _, olderPublishesLast := range []bool{true, false} {
		t.Run(fmt.Sprintf("older publishes last=%v", olderPublishesLast), func(t *testing.T) {
			svc, fake := newStoreService(t, threeKeylessProvidersJSON)
			acctA, _ := credentialAccountForURL("a", "https://a.example.com/v1")
			fake.items[acctA] = "sk-a"
			inProbeA, releaseA := make(chan struct{}), make(chan struct{})
			inGetB, releaseB := make(chan struct{}), make(chan struct{})
			var probes, gets atomic.Int32
			fake.probeFn = func(context.Context) string {
				if probes.Add(1) == 1 {
					close(inProbeA)
					<-releaseA
					return storeUnavailable
				}
				return storeAvailable
			}
			fake.getFn = func(_ context.Context, account string) (string, error) {
				if gets.Add(1) == 1 && !olderPublishesLast {
					close(inGetB)
					<-releaseB
				}
				fake.mu.Lock()
				defer fake.mu.Unlock()
				if v, ok := fake.items[account]; ok {
					return v, nil
				}
				return "", ErrCredentialNotFound
			}

			doneA := make(chan struct{})
			go func() {
				defer close(doneA)
				_, _ = svc.Settings()
			}()
			<-inProbeA
			doneB := make(chan struct{})
			go func() {
				defer close(doneB)
				_, _ = svc.Settings()
			}()
			if olderPublishesLast {
				<-doneB
				close(releaseA)
				<-doneA
			} else {
				<-inGetB
				close(releaseA)
				<-doneA
				close(releaseB)
				<-doneB
			}

			if e, _ := svc.creds.get(acctA); e.State != credFound || e.Key != "sk-a" {
				t.Fatalf("agent entry = %+v, want the newer refresh's found key", e)
			}
			if st := svc.creds.storeState(); st != storeAvailable {
				t.Fatalf("store state = %q, want the newer refresh's available", st)
			}
		})
	}
}

// A refresh that began before Apply opened its store window, then waited
// behind Apply's store call and gave up, read nothing: it must not mark
// locked an account Apply never touched. Settings returns the cache as it
// stood.
func TestRefreshBeganBeforeApplyWindowPublishesNothing(t *testing.T) {
	const body = `{
  "providers": {
    "a": {"base_url": "https://a.example.com/v1", "api_format": "openai-compat"},
    "b": {"base_url": "https://b.example.com/v1", "api_format": "openai-compat"}
  },
  "models": {"m": {"name": "m", "provider": "a", "type": "dense", "capabilities": ["chat","stream","tool_call"]}},
  "defaults": {"agent": "m"}
}`
	h := newApplyHarness(t, body)
	acctA, _ := credentialAccountForURL("a", "https://a.example.com/v1")
	if _, err := h.svc.Settings(); err != nil { // a and b: not_found
		t.Fatalf("Settings: %v", err)
	}

	var armed, setInFlight atomic.Bool
	inProbe, releaseProbe := make(chan struct{}), make(chan struct{})
	inSet, releaseSet := make(chan struct{}), make(chan struct{})
	h.credStore.probeFn = func(context.Context) string {
		if armed.CompareAndSwap(true, false) {
			close(inProbe)
			<-releaseProbe
		}
		return storeAvailable
	}
	h.credStore.setFn = func(_ context.Context, account, secret string) error {
		setInFlight.Store(true)
		close(inSet)
		<-releaseSet
		h.credStore.mu.Lock()
		h.credStore.items[account] = secret
		h.credStore.mu.Unlock()
		setInFlight.Store(false)
		return nil
	}
	h.credStore.getFn = func(_ context.Context, account string) (string, error) {
		if setInFlight.Load() {
			return "", ErrCredentialStoreLocked // waited for Apply's slot and gave up
		}
		h.credStore.mu.Lock()
		defer h.credStore.mu.Unlock()
		if v, ok := h.credStore.items[account]; ok {
			return v, nil
		}
		return "", ErrCredentialNotFound
	}

	armed.Store(true)
	settingsDone := make(chan SettingsProjection, 1)
	go func() {
		p, _ := h.svc.Settings()
		settingsDone <- p
	}()
	<-inProbe // Settings began its refresh

	req := h.request(t, Change{Kind: changeKindProviderKeySet, Name: "b"})
	req.Keys = map[string]string{"b": "sk-b"}
	req.KeyDestination = keyDestinationStore
	applyDone := make(chan SettingsApplyResult, 1)
	go func() {
		res, _ := h.svc.ApplySettings(req)
		applyDone <- res
	}()
	<-inSet // Apply's store window is open and its Set holds the store
	close(releaseProbe)
	proj := <-settingsDone

	for _, p := range proj.Providers {
		if p.CredentialState != "none" {
			t.Errorf("Settings projected %s as %q, want the cached none", p.Name, p.CredentialState)
		}
	}
	if e, _ := h.svc.creds.get(acctA); e.State != credNotFound {
		t.Errorf("untouched account a = %+v, want its cached not_found", e)
	}
	close(releaseSet)
	if res := <-applyDone; res.Status != "applied" || res.CredentialOutcome != credentialOutcomeApplied {
		t.Fatalf("ApplySettings = %+v, want applied", res)
	}
}

// Settings looks up only the providers its projection shows, plus the agent's:
// a config over the projection's bounds shows none, so it costs one Get, not
// one per provider.
func TestSettingsRefreshBoundedByProjection(t *testing.T) {
	var providers []string
	for i := 0; i <= maxProjectionEntries; i++ {
		providers = append(providers, fmt.Sprintf(`"p%03d": {"base_url": "https://p%03d.example.com/v1", "api_format": "openai-compat"}`, i, i))
	}
	body := fmt.Sprintf(`{
  "providers": {%s},
  "models": {"m": {"name": "m", "provider": "p007", "type": "dense", "capabilities": ["chat","stream","tool_call"]}},
  "defaults": {"agent": "m"}
}`, strings.Join(providers, ",\n"))
	svc, fake := newStoreService(t, body)
	acct, _ := credentialAccountForURL("p007", "https://p007.example.com/v1")
	fake.items[acct] = "sk-agent"

	proj, err := svc.Settings()
	if err != nil {
		t.Fatalf("Settings: %v", err)
	}
	if proj.State != "limited" || len(proj.Providers) != 0 {
		t.Fatalf("projection = %s with %d providers, want limited with none", proj.State, len(proj.Providers))
	}
	if _, g, _, _ := fake.counts(); g != 1 {
		t.Fatalf("getCalls = %d, want 1: only the agent's key", g)
	}
	if e, _ := svc.creds.get(acct); e.State != credFound || e.Key != "sk-agent" {
		t.Fatalf("agent entry = %+v, want found with its key", e)
	}
}

// A provider name the projection sanitizes is shown under the sanitized name.
// Its credential row must still be looked up and land on that projected row,
// while its store account keeps coming from the raw name, the one the agent
// reads its key by.
func TestCredentialRowsMatchSanitizedProviderNames(t *testing.T) {
	const agent, other = "team\u00adwest", "team\u00adeast" // soft hyphens: Cf runes
	body := fmt.Sprintf(`{
  "providers": {
    %q: {"base_url": "https://west.example.com/v1", "api_format": "openai-compat"},
    %q: {"base_url": "https://east.example.com/v1", "api_format": "openai-compat"}
  },
  "models": {"m": {"name": "m", "provider": %q, "type": "dense", "capabilities": ["chat","stream","tool_call"]}},
  "defaults": {"agent": "m"}
}`, agent, other, agent)
	svc, fake := newStoreService(t, body)
	for name, endpoint := range map[string]string{agent: "https://west.example.com/v1", other: "https://east.example.com/v1"} {
		acct, ok := credentialAccountForURL(name, endpoint)
		if !ok {
			t.Fatalf("%q has no store account", name)
		}
		fake.items[acct] = "sk-" + endpoint
	}

	proj, err := svc.Settings()
	if err != nil {
		t.Fatalf("Settings: %v", err)
	}
	if len(proj.Providers) != 2 {
		t.Fatalf("providers = %+v, want both", proj.Providers)
	}
	for _, p := range proj.Providers {
		if p.Name != sanitizeIdentifier(agent) && p.Name != sanitizeIdentifier(other) {
			t.Fatalf("provider %q, want a sanitized name", p.Name)
		}
		if p.CredentialSource != "store" || p.CredentialState != "available" {
			t.Errorf("provider %q = %s/%s, want store/available", p.Name, p.CredentialSource, p.CredentialState)
		}
	}
}

// A locked entry says nothing about the key, so a found answer lands over it
// whatever its ticket: a turn's prompt answered after a newer quiet refresh
// marked the store locked must not fail the turn as locked. The newer ticket
// is kept, so an answer that began in between stays stale, and an Apply
// window still drops a found answer that began before it.
func TestFoundSupersedesLockedWhateverItsTicket(t *testing.T) {
	const acct = "acct"
	c := newCredentialCache()
	c.setAgent(acct)

	prompt := c.begin() // a turn's prompting Get, answered late
	between := c.begin()
	quiet := c.begin() // Settings' quiet refresh, which saw the store locked
	markLockedAt(c, []credentialRow{{Account: acct, StoreEligible: true}}, quiet)
	c.publishAt(acct, prompt, credEntry{State: credFound, Key: "sk-unlocked"}, false)
	if e, _ := c.get(acct); e.State != credFound || e.Key != "sk-unlocked" {
		t.Fatalf("after the prompt answered: %+v, want found with its key", e)
	}
	c.publishAt(acct, between, credEntry{State: credUnavailable}, false)
	if e, _ := c.get(acct); e.State != credFound || e.Key != "sk-unlocked" {
		t.Fatalf("an answer older than the locked one landed: %+v, want found", e)
	}

	before := c.begin()
	c.openWindow([]string{"other"})
	markLockedAt(c, []credentialRow{{Account: "other", StoreEligible: true}}, c.begin())
	c.publishAt("other", before, credEntry{State: credFound}, false)
	if e, _ := c.get("other"); e.State != credLocked {
		t.Fatalf("a found answer from before the window = %+v, want the locked entry kept", e)
	}
}

// A found answer lands over locked only if no definitive answer (found,
// not_found, unavailable, or Apply's own write) began after it. A lookup reads
// the key and stalls; another instance deletes it, a newer refresh reads
// not_found, a newer one still sees the store locked: the stalled read must not
// put the deleted key back into requests, whichever order the two refreshes
// land in.
func TestOlderFoundDoesNotResurrectDeletedKey(t *testing.T) {
	const acct = "acct"
	row := []credentialRow{{Account: acct, StoreEligible: true}}
	for _, tc := range []struct {
		name string
		then func(c *credentialCache) // runs after the stalled read began
	}{
		{"not_found, then locked", func(c *credentialCache) {
			deleted, locked := c.begin(), c.begin()
			c.publishAt(acct, deleted, credEntry{State: credNotFound}, false)
			markLockedAt(c, row, locked)
		}},
		{"locked, then a stalled not_found", func(c *credentialCache) {
			deleted, locked := c.begin(), c.begin()
			markLockedAt(c, row, locked)
			c.publishAt(acct, deleted, credEntry{State: credNotFound}, false)
		}},
		{"Apply deleted it, then locked", func(c *credentialCache) {
			c.put(acct, credEntry{State: credNotFound})
			markLockedAt(c, row, c.begin())
		}},
		{"Apply's delete uncertain, then locked", func(c *credentialCache) {
			c.forget(acct)
			markLockedAt(c, row, c.begin())
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c := newCredentialCache()
			c.setAgent(acct)
			read := c.begin()
			tc.then(c)
			c.publishAt(acct, read, credEntry{State: credFound, Key: "sk-deleted"}, false)
			if e, _ := c.get(acct); e.State != credLocked || e.Key != "" {
				t.Fatalf("agent entry = %+v, want locked: the key was deleted after it was read", e)
			}
		})
	}
}

// A locked refresh that kept a found key advances the account's ticket, but
// says nothing about the key. A not_found that began after the read that
// found the key proves it deleted and must land, or sends keep using a key
// the store no longer holds. A found or Apply's write after that not_found
// began still wins.
func TestNotFoundNewerThanFoundLandsOverKeptKey(t *testing.T) {
	const acct = "acct"
	row := []credentialRow{{Account: acct, StoreEligible: true}}
	for _, tc := range []struct {
		name    string
		between func(c *credentialCache) // after R1 began, before R2 saw locked
		want    credEntry
	}{
		{"deleted", func(*credentialCache) {}, credEntry{State: credNotFound}},
		{"Apply set a key", func(c *credentialCache) {
			c.put(acct, credEntry{State: credFound, Key: "sk-applied"})
		}, credEntry{State: credFound, Key: "sk-applied"}},
		{"a newer read found it", func(c *credentialCache) {
			c.publishAt(acct, c.begin(), credEntry{State: credFound, Key: "sk-newer"}, false)
		}, credEntry{State: credFound, Key: "sk-newer"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c := newCredentialCache()
			c.setAgent(acct)
			c.publishAt(acct, c.begin(), credEntry{State: credFound, Key: "sk-k"}, false)
			r1 := c.begin() // reads earlier rows, then the agent's
			tc.between(c)
			markLockedAt(c, row, c.begin()) // R2 keeps the found key
			c.publishAt(acct, r1, credEntry{State: credNotFound}, false)
			if e, _ := c.get(acct); e != tc.want {
				t.Fatalf("agent entry = %+v, want %+v", e, tc.want)
			}
		})
	}
}

// The same for a rotated key: a found read that began after the read the
// cached key came from lands over it, even when a locked refresh that kept the
// old key has advanced the account's ticket since, or sends keep the old key.
// A found or Apply's write after that read began still wins, and an Apply
// window opened after it began still drops it.
func TestFoundNewerThanFoundLandsOverKeptKey(t *testing.T) {
	const acct = "acct"
	row := []credentialRow{{Account: acct, StoreEligible: true}}
	for _, tc := range []struct {
		name    string
		between func(c *credentialCache) // after R1 began, before R2 saw locked
		want    credEntry
	}{
		{"rotated", func(*credentialCache) {}, credEntry{State: credFound, Key: "sk-k2"}},
		{"Apply set a key", func(c *credentialCache) {
			c.put(acct, credEntry{State: credFound, Key: "sk-applied"})
		}, credEntry{State: credFound, Key: "sk-applied"}},
		{"a newer read found it", func(c *credentialCache) {
			c.publishAt(acct, c.begin(), credEntry{State: credFound, Key: "sk-newer"}, false)
		}, credEntry{State: credFound, Key: "sk-newer"}},
		{"Apply opened its window", func(c *credentialCache) { c.openWindow([]string{acct}) },
			credEntry{State: credFound, Key: "sk-k"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c := newCredentialCache()
			c.setAgent(acct)
			c.publishAt(acct, c.begin(), credEntry{State: credFound, Key: "sk-k"}, false)
			r1 := c.begin() // reads earlier rows, then the agent's rotated key
			tc.between(c)
			markLockedAt(c, row, c.begin()) // R2 keeps the old key
			c.publishAt(acct, r1, credEntry{State: credFound, Key: "sk-k2"}, false)
			if e, _ := c.get(acct); e != tc.want {
				t.Fatalf("agent entry = %+v, want %+v", e, tc.want)
			}
		})
	}
}

// A refresh that kept a found entry over its own failed lookup still records
// its ticket, so an older refresh that saw no store cannot then overwrite the
// key and send a remote request keyless.
func TestKeptFoundEntryRecordsItsTicket(t *testing.T) {
	const acct = "acct"
	c := newCredentialCache()
	c.setAgent(acct)
	c.publishAt(acct, c.begin(), credEntry{State: credFound, Key: "sk"}, false)

	older := c.begin() // sees no store, stalls before publishing
	newer := c.begin() // its Get fails; keepFound keeps the key
	markLockedAt(c, []credentialRow{{Account: acct, StoreEligible: true}}, newer)
	c.publishAt(acct, older, credEntry{State: credUnavailable}, false)

	if e, _ := c.get(acct); e.State != credFound || e.Key != "sk" {
		t.Fatalf("agent entry = %+v, want found with its key", e)
	}
}

// An "available" summary lands over a "locked" one whatever its ticket, keeps
// the newer ticket, and still loses to an Apply window that opened after it
// began.
func TestAvailableSummarySupersedesLocked(t *testing.T) {
	c := newCredentialCache()
	older, between, newer := c.begin(), c.begin(), c.begin()
	c.publishStoreStateAt(newer, storeProbeFailed)
	c.publishStoreStateAt(older, storeAvailable)
	if st := c.storeState(); st != storeAvailable {
		t.Fatalf("store state = %q, want available over locked", st)
	}
	c.publishStoreStateAt(between, storeUnavailable)
	if st := c.storeState(); st != storeAvailable {
		t.Fatalf("store state = %q, want available: unavailable began before the locked summary", st)
	}

	before := c.begin()
	c.openWindow(nil)
	c.publishStoreStateAt(c.begin(), storeLocked)
	c.publishStoreStateAt(before, storeAvailable)
	if st := c.storeState(); st != storeLocked {
		t.Fatalf("store state = %q, want locked: available began before the window", st)
	}
}

// The store summary is published once per refresh, from every row it saw: a
// later row that found the store locked is not lost to an earlier row's read
// under the same ticket.
func TestRefreshPublishesStoreSummaryOncePerBatch(t *testing.T) {
	svc, fake := newStoreService(t, threeKeylessProvidersJSON)
	acctB, _ := credentialAccountForURL("b", "https://b.example.com/v1")
	fake.getFn = func(_ context.Context, account string) (string, error) {
		if account == acctB {
			return "", ErrCredentialStoreLocked
		}
		return "", ErrCredentialNotFound
	}

	proj, err := svc.RetryCredentials("")
	if err != nil {
		t.Fatalf("RetryCredentials: %v", err)
	}
	if proj.CredentialStore == nil || proj.CredentialStore.State != storeLocked {
		t.Fatalf("CredentialStore = %+v, want locked: row b found the store locked", proj.CredentialStore)
	}
}

// Rows in one refresh share its ticket. When a Get reaches the store, an
// earlier row's "unavailable" (Secret Service restarting) is obsolete and is
// dropped, so the agent is looked up again rather than sent keyless after a
// Retry that reported the store available. A later row's unavailable stands.
func TestRefreshBatchDropsEarlierUnavailableRows(t *testing.T) {
	for _, tc := range []struct {
		name         string
		a, b         error // a is the agent, looked up first
		wantA, wantB *credEntry
	}{
		{"unavailable, then found", ErrCredentialStoreUnavailable, nil, nil, &credEntry{State: credFound}},
		{"unavailable, then not found", ErrCredentialStoreUnavailable, ErrCredentialNotFound, nil, &credEntry{State: credNotFound}},
		{"unavailable, then locked", ErrCredentialStoreUnavailable, ErrCredentialStoreLocked, nil, &credEntry{State: credLocked}},
		{"found, then unavailable", nil, ErrCredentialStoreUnavailable,
			&credEntry{State: credFound, Key: "sk-a"}, &credEntry{State: credUnavailable}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			svc, fake := newStoreService(t, twoRemoteAgentsJSON("a"))
			acctA, _ := credentialAccountForURL("a", "https://a.example.com/v1")
			acctB, _ := credentialAccountForURL("b", "https://b.example.com/v1")
			fake.getFn = func(_ context.Context, account string) (string, error) {
				if account == acctA {
					return "sk-a", tc.a
				}
				return "sk-b", tc.b
			}

			if _, err := svc.RetryCredentials(""); err != nil {
				t.Fatalf("RetryCredentials: %v", err)
			}
			for _, want := range []struct {
				name, acct string
				entry      *credEntry
			}{{"a", acctA, tc.wantA}, {"b", acctB, tc.wantB}} {
				e, ok := svc.creds.get(want.acct)
				if want.entry == nil && ok || want.entry != nil && (!ok || e != *want.entry) {
					t.Errorf("%s = (%+v, %v), want %+v", want.name, e, ok, want.entry)
				}
			}
		})
	}
}

// Apply's probe takes its ticket before it runs, so a probe that stalls
// cannot overwrite the newer summary a Settings call published meanwhile.
// Apply still decides by its own probe's answer.
func TestStalledApplyProbeDoesNotOverwriteNewerSummary(t *testing.T) {
	h := newApplyHarness(t, keylessAgentBJSON)
	var armed atomic.Bool
	inProbe, releaseProbe := make(chan struct{}), make(chan struct{})
	h.credStore.probeFn = func(context.Context) string {
		if armed.CompareAndSwap(true, false) {
			close(inProbe)
			<-releaseProbe
			return storeUnavailable
		}
		return storeAvailable
	}

	req := h.request(t, Change{Kind: changeKindProviderKeySet, Name: "b"})
	req.Keys = map[string]string{"b": "sk-b"}
	req.KeyDestination = keyDestinationStore
	armed.Store(true)
	applyDone := make(chan SettingsApplyResult, 1)
	go func() {
		res, _ := h.svc.ApplySettings(req)
		applyDone <- res
	}()
	<-inProbe

	if proj, err := h.svc.Settings(); err != nil || proj.CredentialStore == nil || proj.CredentialStore.State != storeAvailable {
		t.Fatalf("Settings = (%+v, %v), want the store available", proj.CredentialStore, err)
	}
	close(releaseProbe)
	res := <-applyDone

	if len(res.Diagnostics) != 1 || res.Diagnostics[0].Code != codeKeyDestinationChanged {
		t.Fatalf("ApplySettings = %+v, want key_destination_changed from its own probe", res)
	}
	if st := h.svc.creds.storeState(); st != storeAvailable {
		t.Fatalf("store state = %q, want the newer available", st)
	}
}

// Settings reads its rows one at a time. A turn's lookup of the remote agent
// that runs after Settings began, but before Settings reaches the agent's row,
// must not hide what Settings then reads: the key added in between is the
// store's newer answer, and without it every send goes out keyless.
func TestRefreshReadAfterTurnLookupLands(t *testing.T) {
	const body = `{
  "providers": {
    "a": {"base_url": "https://a.example.com/v1", "api_format": "openai-compat"},
    "z": {"base_url": "https://z.example.com/v1", "api_format": "openai-compat"}
  },
  "models": {"m": {"name": "m", "provider": "z", "type": "dense", "capabilities": ["chat","stream","tool_call"]}},
  "defaults": {"agent": "m"}
}`
	svc, fake := newStoreService(t, body)
	acctA, _ := credentialAccountForURL("a", "https://a.example.com/v1")
	acctZ, _ := credentialAccountForURL("z", "https://z.example.com/v1")
	inGetA, releaseA := make(chan struct{}), make(chan struct{})
	fake.getFn = func(_ context.Context, account string) (string, error) {
		if account == acctA {
			close(inGetA)
			<-releaseA
		}
		if v, ok := fake.getItem(account); ok {
			return v, nil
		}
		return "", ErrCredentialNotFound
	}

	done := make(chan struct{})
	go func() {
		defer close(done)
		_, _ = svc.Settings()
	}()
	<-inGetA
	svc.ensureAgentCredential() // a turn's lookup reads the agent's row first
	if e, _ := svc.creds.get(acctZ); e.State != credNotFound {
		t.Fatalf("after the turn's lookup: %+v, want not_found", e)
	}
	fake.mu.Lock()
	fake.items[acctZ] = "sk-z" // added in another app
	fake.mu.Unlock()
	close(releaseA)
	<-done

	if e, _ := svc.creds.get(acctZ); e.State != credFound || e.Key != "sk-z" {
		t.Fatalf("agent entry = %+v, want the key Settings read after the turn", e)
	}
}

// remoteAgentAJSON's agent is remote provider a, whose key is store-eligible.
const remoteAgentAJSON = `{
  "providers": {"a": {"base_url": "https://api.example.com/v1", "api_format": "openai-compat"}},
  "models": {"m": {"name": "m", "provider": "a", "type": "dense", "capabilities": ["chat","stream","tool_call"]}},
  "defaults": {"agent": "m"}
}`

// pausingStore runs before ahead of each Get, after the caller took the read's
// ticket and before the Get reaches the store's slot.
type pausingStore struct {
	CredentialStore
	before func()
}

func (p pausingStore) Get(ctx context.Context, account string) (string, error) {
	p.before()
	return p.CredentialStore.Get(ctx, account)
}

// A Settings read that waits for the store's one-call slot while a turn's
// read of the same key runs first is ordered by when it ran, not by when it
// queued: the key added between the two reads lands, so the agent does not
// send keyless with its key in the store.
func TestRefreshReadQueuedBehindTurnLookupLands(t *testing.T) {
	svc, fake := newStoreService(t, remoteAgentAJSON)
	acct, _ := credentialAccountForURL("a", "https://api.example.com/v1")
	queued, resume := make(chan struct{}), make(chan struct{})
	var paused atomic.Bool
	svc.credStore = pausingStore{CredentialStore: fake.slotted(), before: func() {
		if paused.CompareAndSwap(false, true) { // Settings' read only
			close(queued)
			<-resume
		}
	}}

	done := make(chan struct{})
	go func() {
		defer close(done)
		_, _ = svc.Settings()
	}()
	<-queued
	svc.ensureAgentCredential() // the turn's read reaches the slot first
	if e, _ := svc.creds.get(acct); e.State != credNotFound {
		t.Fatalf("after the turn's read: %+v, want not_found", e)
	}
	fake.mu.Lock()
	fake.items[acct] = "sk-a" // added in another app
	fake.mu.Unlock()
	close(resume)
	<-done

	if e, _ := svc.creds.get(acct); e.State != credFound || e.Key != "sk-a" {
		t.Fatalf("agent entry = %+v, want the key Settings read after the turn", e)
	}
}

// A refresh's store summary carries the ticket of the answer it reflects. A
// later read that leaves the summary alone does not restamp it, so it cannot
// outrank a newer refresh that saw the store go away.
func TestRefreshSummaryKeepsTheTicketOfItsObservation(t *testing.T) {
	svc, fake := newStoreService(t, remoteAgentAJSON)
	fake.probeFn = func(context.Context) string {
		// While this probe answers available, another refresh's probe sees
		// the store go away and publishes it; this refresh's Get then runs
		// after that and finds no store either.
		at := svc.creds.begin()
		svc.creds.publishStoreState(at, at, storeUnavailable, false)
		return storeAvailable
	}
	fake.getFn = func(context.Context, string) (string, error) {
		return "", ErrCredentialStoreUnavailable
	}
	if _, err := svc.Settings(); err != nil {
		t.Fatalf("Settings: %v", err)
	}
	if got := svc.creds.storeState(); got != storeUnavailable {
		t.Fatalf("store state = %q, want unavailable: the probe's older available outranked it", got)
	}
}

// A refresh does not undo its own later rows: a found key for a, then no
// store for b and c, publishes "available" under a's read, which is older
// than b's and c's, so their unavailable entries stand.
func TestRefreshSummaryKeepsItsOwnLaterUnavailableRows(t *testing.T) {
	svc, fake := newStoreService(t, threeKeylessProvidersJSON)
	acctA, _ := credentialAccountForURL("a", "https://a.example.com/v1")
	fake.getFn = func(_ context.Context, account string) (string, error) {
		if account == acctA {
			return "sk-a", nil
		}
		return "", ErrCredentialStoreUnavailable // the store stopped after a
	}
	if _, err := svc.Settings(); err != nil {
		t.Fatalf("Settings: %v", err)
	}
	for _, name := range []string{"b", "c"} {
		acct, _ := credentialAccountForURL(name, "https://"+name+".example.com/v1")
		if e, ok := svc.creds.get(acct); !ok || e.State != credUnavailable {
			t.Errorf("%s = (%+v, %v), want the unavailable this refresh read", name, e, ok)
		}
	}
}

// A Settings probe that finds the store there (locked) after a turn's read
// overlapping it saw no store invalidates that unavailable: otherwise the
// probe's older ticket loses to it, and remote turns would keep sending
// keyless with a store present.
func TestProbeFindingTheStoreDropsAnOverlappingUnavailable(t *testing.T) {
	svc, fake := newStoreService(t, remoteAgentAJSON)
	acct, _ := credentialAccountForURL("a", "https://api.example.com/v1")
	fake.getFn = func(context.Context, string) (string, error) {
		return "", ErrCredentialStoreUnavailable
	}
	fake.probeFn = func(context.Context) string {
		svc.ensureAgentCredential() // a turn's read while the probe connects
		if e, _ := svc.creds.get(acct); e.State != credUnavailable {
			t.Errorf("precondition: the turn's read = %+v, want unavailable", e)
		}
		return storeLocked // the service came up, its collection locked
	}
	if _, err := svc.Settings(); err != nil {
		t.Fatalf("Settings: %v", err)
	}
	if e, ok := svc.creds.get(acct); ok && e.State == credUnavailable {
		t.Fatalf("agent entry = %+v, want the unavailable dropped so the next send looks again", e)
	}
}

// An Apply for a whose write is refused leaves a unchanged, so a refresh
// read of a that its window dropped is not lost: the next lookup reads the
// store again instead of trusting the not_found from before, whether the read
// came back during the refused write or after it.
func TestRefusedApplyRereadsTheAccountItLeftUnchanged(t *testing.T) {
	for _, readDuringWrite := range []bool{true, false} {
		t.Run(fmt.Sprintf("read during write %v", readDuringWrite), func(t *testing.T) {
			h := newApplyHarness(t, remoteAgentAJSON)
			acct, _ := credentialAccountForURL("a", "https://api.example.com/v1")
			if _, err := h.svc.Settings(); err != nil {
				t.Fatalf("Settings: %v", err)
			}
			if e, _ := h.svc.creds.get(acct); e.State != credNotFound {
				t.Fatalf("precondition: a = %+v, want not_found", e)
			}
			h.credStore.mu.Lock()
			h.credStore.items[acct] = "sk-other" // added in another app
			h.credStore.mu.Unlock()

			inGet, releaseGet := make(chan struct{}), make(chan struct{})
			settingsDone := make(chan struct{})
			var once sync.Once
			h.credStore.mu.Lock()
			h.credStore.getFn = func(_ context.Context, account string) (string, error) {
				once.Do(func() {
					close(inGet)
					<-releaseGet
				})
				if v, ok := h.credStore.getItem(account); ok {
					return v, nil
				}
				return "", ErrCredentialNotFound
			}
			h.credStore.setFn = func(context.Context, string, string) error {
				if readDuringWrite {
					close(releaseGet)
					<-settingsDone
				}
				return ErrCredentialStoreLocked // the user denies the write
			}
			h.credStore.mu.Unlock()

			go func() {
				defer close(settingsDone)
				_, _ = h.svc.Settings()
			}()
			<-inGet
			req := h.request(t, Change{Kind: changeKindProviderKeySet, Name: "a"})
			req.Keys = map[string]string{"a": "sk-a"}
			req.KeyDestination = keyDestinationStore
			res, err := h.svc.ApplySettings(req)
			if err != nil || res.CredentialOutcome != credentialOutcomeUnchanged {
				t.Fatalf("ApplySettings = (%+v, %v), want the write refused, nothing changed", res, err)
			}
			if !readDuringWrite {
				close(releaseGet)
			}
			<-settingsDone

			h.svc.ensureAgentCredential() // the next turn's lookup
			if e, _ := h.svc.creds.get(acct); e.State != credFound || e.Key != "sk-other" {
				t.Fatalf("agent entry = %+v, want the key the store holds", e)
			}
		})
	}
}

// A locked answer says nothing about the key, so it never displaces a
// definitive answer the window holds: a refused Apply replays the found key.
func TestHeldAnswerKeepsDefinitiveOverLaterLocked(t *testing.T) {
	c := newCredentialCache()
	c.setAgent("a")
	c.put("a", credEntry{State: credNotFound})
	first, second := c.begin(), c.begin() // two refreshes begun before the window
	c.openWindow([]string{"a"})
	c.publish("a", first, c.begin(), credEntry{State: credFound, Key: "sk-a"}, false)
	c.publish("a", second, c.begin(), credEntry{State: credLocked}, true)
	c.settleWindow([]string{"a"}, []string{"a"}) // the write was refused

	if e, _ := c.get("a"); e.State != credFound || e.Key != "sk-a" {
		t.Fatalf("a = %+v, want the found key the window held", e)
	}
}

// A replayed found is the answer it was when the window held it: the ticket
// it recorded as definitive then must not stop it unlocking a newer locked
// entry (a quiet Get that timed out behind the turn's prompting read).
func TestReplayedFoundUnlocksANewerLockedEntry(t *testing.T) {
	c := newCredentialCache()
	c.setAgent("a")
	turn := c.begin()
	read := c.begin() // the turn's read, holding the store slot
	quiet := c.begin()
	c.publish("a", quiet, c.begin(), credEntry{State: credLocked}, true)
	c.openWindow([]string{"a"})
	c.publish("a", turn, read, credEntry{State: credFound, Key: "sk-a"}, false) // the user allowed it
	c.settleWindow([]string{"a"}, []string{"a"})                                // the write was refused

	if e, _ := c.get("a"); e.State != credFound || e.Key != "sk-a" {
		t.Fatalf("a = %+v, want the key the user just unlocked", e)
	}
}

// A held locked lands on replay as it would have without the window: the
// Apply that held it changed nothing, and a stale not_found would otherwise
// outlive a key added elsewhere, so a remote turn sends keyless without asking.
func TestReplayedLockedReplacesAStaleNotFound(t *testing.T) {
	c := newCredentialCache()
	c.setAgent("a")
	c.put("a", credEntry{State: credNotFound})
	refresh := c.begin()
	c.openWindow([]string{"a"})
	c.publish("a", refresh, c.begin(), credEntry{State: credLocked}, true)
	c.settleWindow([]string{"a"}, []string{"a"}) // the write was refused

	if e, _ := c.get("a"); e.State != credLocked {
		t.Fatalf("a = %+v, want locked so the next turn asks the store", e)
	}
}

// An Apply that changed nothing undoes its window for every answer, not only
// the ones it held: a locked a refresh begun before it reports just after the
// write was refused lands too, so a stale not_found does not let the remote
// agent send keyless without asking.
func TestLateLockedAfterARefusedApplyReplacesAStaleNotFound(t *testing.T) {
	c := newCredentialCache()
	c.setAgent("a")
	c.put("a", credEntry{State: credNotFound})
	refresh := c.begin()
	c.openWindow([]string{"a"})
	c.settleWindow([]string{"a"}, []string{"a"}) // the write was refused
	c.publish("a", refresh, c.begin(), credEntry{State: credLocked}, true)

	if e, _ := c.get("a"); e.State != credLocked {
		t.Fatalf("a = %+v, want locked so the next turn asks the store", e)
	}
}

// A read that ran after Apply settled its write reads the store as it is
// now: a key rotated or deleted elsewhere since lands even when the refresh
// that read it began before the Apply. A read that ran before the write was
// recorded still does not.
func TestReadAfterASettledWriteLands(t *testing.T) {
	c := newCredentialCache()
	c.setAgent("a")
	refresh := c.begin()
	c.openWindow([]string{"a"})
	early := c.begin() // read while the write was pending
	c.settleWindow([]string{"a"}, nil)
	c.put("a", credEntry{State: credFound, Key: "sk-new"}) // written and read back
	c.publish("a", refresh, early, credEntry{State: credNotFound}, false)
	if e, _ := c.get("a"); e.State != credFound || e.Key != "sk-new" {
		t.Fatalf("a = %+v, want the written key over a read from before it", e)
	}
	c.publish("a", refresh, c.begin(), credEntry{State: credNotFound}, false) // deleted elsewhere since
	if e, _ := c.get("a"); e.State != credNotFound {
		t.Fatalf("a = %+v, want the deletion read after the write", e)
	}
}

// The window holds no key bytes for an account other than the agent's (the
// cache keeps those for no one), holds nothing once the Apply settled, and
// keeps nothing for accounts the Apply changed.
func TestHeldAnswersKeepNoKeysAndEndWithTheWindow(t *testing.T) {
	c := newCredentialCache()
	c.setAgent("agent")
	batch := c.begin()
	c.openWindow([]string{"other", "agent"})
	c.publish("other", batch, c.begin(), credEntry{State: credFound, Key: "sk-other"}, false)
	c.mu.Lock()
	held := c.held["other"].e.Key
	c.mu.Unlock()
	if held != "" {
		t.Fatalf("held key bytes for a non-agent account: %q", held)
	}

	c.publish("agent", batch, c.begin(), credEntry{State: credFound, Key: "sk-agent"}, false)
	c.settleWindow([]string{"other", "agent"}, nil) // both writes landed
	c.publish("agent", batch, c.begin(), credEntry{State: credFound, Key: "sk-late"}, false)
	c.mu.Lock()
	left := len(c.held)
	c.mu.Unlock()
	if left != 0 {
		t.Fatalf("held answers after the window settled: %d, want none", left)
	}
}

// An Apply that can change only provider b must not throw away what a
// refresh read for provider a while b's write was pending: if b's write is
// refused, nothing else reads a again, and the remote agent would send
// keyless with its key in the store.
func TestApplyWindowKeepsReadOfAccountItCannotChange(t *testing.T) {
	const body = `{
  "providers": {
    "a": {"base_url": "https://a.example.com/v1", "api_format": "openai-compat"},
    "b": {"base_url": "https://b.example.com/v1", "api_format": "openai-compat"}
  },
  "models": {"m": {"name": "m", "provider": "a", "type": "dense", "capabilities": ["chat","stream","tool_call"]}},
  "defaults": {"agent": "m"}
}`
	h := newApplyHarness(t, body)
	acctA, _ := credentialAccountForURL("a", "https://a.example.com/v1")
	if _, err := h.svc.Settings(); err != nil {
		t.Fatalf("Settings: %v", err)
	}
	if e, _ := h.svc.creds.get(acctA); e.State != credNotFound {
		t.Fatalf("precondition: a = %+v, want not_found", e)
	}
	h.credStore.mu.Lock()
	h.credStore.items[acctA] = "sk-a" // added in another app
	h.credStore.mu.Unlock()

	inGetA, releaseA := make(chan struct{}), make(chan struct{})
	var once sync.Once
	h.credStore.mu.Lock()
	h.credStore.getFn = func(_ context.Context, account string) (string, error) {
		if account == acctA {
			once.Do(func() { close(inGetA) })
			<-releaseA
		}
		if v, ok := h.credStore.getItem(account); ok {
			return v, nil
		}
		return "", ErrCredentialNotFound
	}
	h.credStore.setFn = func(context.Context, string, string) error {
		return ErrCredentialStoreLocked // the user denies b's write
	}
	h.credStore.mu.Unlock()

	settingsDone := make(chan struct{})
	go func() {
		defer close(settingsDone)
		_, _ = h.svc.Settings()
	}()
	<-inGetA

	req := h.request(t, Change{Kind: changeKindProviderKeySet, Name: "b"})
	req.Keys = map[string]string{"b": "sk-b"}
	req.KeyDestination = keyDestinationStore
	res, err := h.svc.ApplySettings(req)
	if err != nil || res.CredentialOutcome != credentialOutcomeUnchanged {
		t.Fatalf("ApplySettings = (%+v, %v), want b's write refused, nothing changed", res, err)
	}
	close(releaseA)
	<-settingsDone

	if e, _ := h.svc.creds.get(acctA); e.State != credFound || e.Key != "sk-a" {
		t.Fatalf("agent entry = %+v, want the key Settings read while b's write was pending", e)
	}
}

// publishAt, markLockedAt and publishStoreStateAt publish an answer read when
// its refresh began, the order these unit tests describe.
func (c *credentialCache) publishAt(account string, ticket uint64, e credEntry, keepFound bool) {
	c.publish(account, ticket, ticket, e, keepFound)
}

func markLockedAt(c *credentialCache, rows []credentialRow, ticket uint64) {
	markLocked(c, rows, ticket, ticket, false)
}

func (c *credentialCache) publishStoreStateAt(ticket uint64, state string) {
	c.publishStoreState(ticket, ticket, state, false)
}

// An Apply store window drops a refresh's answers only for the accounts the
// Apply can change; a locked answer or summary from before it is dropped for
// every account, since the refresh may only have waited behind Apply.
func TestApplyWindowDropsOnlyWhatApplyCanChange(t *testing.T) {
	c := newCredentialCache()
	before := c.begin()
	c.openWindow([]string{"touched"})

	c.publish("touched", before, c.begin(), credEntry{State: credFound}, false)
	if e, ok := c.get("touched"); ok {
		t.Fatalf("an account Apply can change = %+v, want no entry", e)
	}
	c.publish("other", before, c.begin(), credEntry{State: credNotFound}, false)
	if e, _ := c.get("other"); e.State != credNotFound {
		t.Fatalf("an account Apply cannot change = %+v, want the read's not_found", e)
	}
	markLocked(c, []credentialRow{{Account: "third", StoreEligible: true}}, before, c.begin(), false)
	if e, ok := c.get("third"); ok {
		t.Fatalf("a locked answer from before the window = %+v, want no entry", e)
	}
	c.publishStoreState(before, c.begin(), storeLocked, false)
	if st := c.storeState(); st != "" {
		t.Fatalf("a summary from before the window set the store state to %q", st)
	}
}

// A quiet refresh (Settings) never asks the store to prompt; a prompting one
// (Retry) does.
func TestQuietRefreshMarksItsGetsQuiet(t *testing.T) {
	svc, fake := newStoreService(t, threeKeylessProvidersJSON)
	var mu sync.Mutex
	var quiet []bool
	fake.getFn = func(ctx context.Context, _ string) (string, error) {
		mu.Lock()
		quiet = append(quiet, quietRead(ctx))
		mu.Unlock()
		return "", ErrCredentialNotFound
	}
	if _, err := svc.Settings(); err != nil {
		t.Fatalf("Settings: %v", err)
	}
	svc.creds.forget(snapshotCredentialRows(svc)[0].Account) // leave one row to retry
	if _, err := svc.RetryCredentials(""); err != nil {
		t.Fatalf("RetryCredentials: %v", err)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(quiet) != 6 || !quiet[0] || !quiet[1] || !quiet[2] || quiet[3] || !quiet[4] || !quiet[5] {
		t.Fatalf("quiet per Get = %v, want three quiet Settings reads, then one prompting retry and two quiet reads", quiet)
	}
}

// Retry reads the provider whose Retry was used first. The first failed
// lookup ends a retry, so a prompt denied for a provider earlier in name order
// would otherwise keep the clicked one unread every time.
func TestRetryReadsTheClickedProviderFirst(t *testing.T) {
	svc, fake := newStoreService(t, threeKeylessProvidersJSON)
	acctA, _ := credentialAccountForURL("a", "https://a.example.com/v1")
	acctB, _ := credentialAccountForURL("b", "https://b.example.com/v1")
	fake.items[acctB] = "sk-b"
	fake.getFn = func(_ context.Context, account string) (string, error) {
		if account == acctA {
			return "", ErrCredentialStoreLocked // the user denies a's prompt
		}
		if v, ok := fake.getItem(account); ok {
			return v, nil
		}
		return "", ErrCredentialNotFound
	}
	proj, err := svc.RetryCredentials("b")
	if err != nil {
		t.Fatalf("RetryCredentials: %v", err)
	}
	if e, _ := svc.creds.get(acctB); e.State != credFound {
		t.Fatalf("b = %+v, want found: its Retry was used", e)
	}
	if e, _ := svc.creds.get(acctA); e.State != credLocked {
		t.Fatalf("a = %+v, want locked", e)
	}
	for _, p := range proj.Providers {
		if p.Name == "b" && p.CredentialSource != "store" {
			t.Fatalf("b projected as %+v, want its stored key", p)
		}
	}
}

func TestStillFoundHoldsAKeyToItsOwnWrite(t *testing.T) {
	// A transient key stands for its account only while the cache still holds
	// the very read or write it came from (#459): ticket 0 matches nothing,
	// and a newer found answer (a rotated key) ends it.
	c := newCredentialCache()
	ticket := c.put("acct", credEntry{State: credFound, Key: "sk-a"})
	if !c.stillFound("acct", ticket) {
		t.Fatal("a key does not hold to its own write")
	}
	if c.stillFound("acct", 0) {
		t.Fatal("ticket 0 matched a found entry")
	}
	read := c.begin()
	c.publish("acct", read, read, credEntry{State: credFound, Key: "sk-b"}, false)
	if c.stillFound("acct", ticket) {
		t.Fatal("the stored key still stands after a newer found answer")
	}
	if !c.stillFound("acct", read) {
		t.Fatal("the newer answer does not hold to its own read")
	}
}

func TestTransientKeysKeepOnlyThoseStillStanding(t *testing.T) {
	c := newCredentialCache()
	a := c.put("acct-a", credEntry{State: credFound, Key: "sk-a"})
	b := c.put("acct-b", credEntry{State: credFound, Key: "sk-b"})
	keys := transientKeys{"acct-a": {key: "sk-a", read: a}, "acct-b": {key: "sk-b", read: b}}
	if held := keys.stillFound(c); len(held) != 2 {
		t.Fatalf("held = %v, want both", held)
	}
	read := c.begin()
	c.publish("acct-b", read, read, credEntry{State: credFound, Key: "sk-b2"}, false)
	held := keys.stillFound(c)
	if _, ok := held["acct-b"]; ok || len(held) != 1 {
		t.Fatalf("held = %v, want only acct-a after acct-b rotated", held)
	}
}
