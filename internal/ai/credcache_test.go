package ai

import (
	"context"
	"os"
	"path/filepath"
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
	rows, agentAccount, skip := svc.credentialRowsLocked()
	svc.bindingGate.RUnlock()
	if skip {
		t.Fatal("expected skip == false for GO_LLM_CONFIG origin")
	}

	svc.refreshCredentials(rows, agentAccount, false)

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
	rows, agentAccount, _ := svc.credentialRowsLocked()
	svc.bindingGate.RUnlock()
	if agentAccount != acctA {
		t.Fatalf("agentAccount = %q, want %q", agentAccount, acctA)
	}

	svc.refreshCredentials(rows, agentAccount, false)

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

	// Switching agentAccount in a later refresh scrubs the prior agent's Key bytes.
	fake.items[acctB] = "sk-stored-b"
	svc.refreshCredentials(rows, acctB, false)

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
	h := newServiceHarness(t, "http://127.0.0.1:11434")
	fake := newFakeCredentialStore()
	fake.hang = make(chan struct{})
	h.svc.credStore = fake

	if _, err := h.svc.Status(StatusRequest{}); err != nil {
		t.Fatalf("Status: %v", err)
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
	svc.creds.put(acctA, credEntry{State: credLocked}, acctA)
	svc.creds.put(acctB, credEntry{State: credLocked}, acctA)
	svc.creds.put(acctC, credEntry{State: credFound}, acctA)

	proj, err := svc.RetryCredentials()
	if err != nil {
		t.Fatalf("RetryCredentials: %v", err)
	}
	if len(gotAccounts) != 2 || gotAccounts[0] != acctA || gotAccounts[1] != acctB {
		t.Fatalf("prompted accounts = %v, want [%s %s]", gotAccounts, acctA, acctB)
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
