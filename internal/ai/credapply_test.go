package ai

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func credApplyConfigJSON(endpoint string) string {
	return fmt.Sprintf(`{
  "providers": {
    "b": {"base_url": %q, "api_format": "openai-compat", "api_key": "old-file-key"}
  },
  "models": {
    "m": {"name": "test-model", "provider": "b", "type": "dense", "capabilities": ["chat","stream","tool_call"]}
  },
  "defaults": {"agent": "m"}
}`, endpoint)
}

func TestApplyStoresKeyAndSavesEmptyFileKey(t *testing.T) {
	authCh := make(chan string, 1)
	srv := openAICompatTestServer(t, authCh)

	h := newApplyHarness(t, credApplyConfigJSON(srv.URL))
	repo := newRepo(t)
	id, _, err := h.svc.BindRepository(repo)
	if err != nil {
		t.Fatalf("BindRepository: %v", err)
	}

	req := h.request(t, Change{Kind: changeKindProviderKeySet, Name: "b"})
	req.Keys = map[string]string{"b": "sk-stored-via-apply"}
	req.KeyDestination = keyDestinationStore

	res, err := h.svc.ApplySettings(req)
	if err != nil {
		t.Fatalf("ApplySettings: %v", err)
	}
	if err := validateSettingsApplyResult(res); err != nil {
		t.Fatalf("invalid result: %v (%+v)", err, res)
	}
	if res.Status != "applied" || res.CredentialOutcome != credentialOutcomeApplied {
		t.Fatalf("result = %+v, want applied / credentialOutcome=applied", res)
	}

	// File has no api_key for b.
	raw, err := os.ReadFile(h.path)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(raw), "api_key") || strings.Contains(string(raw), "sk-stored-via-apply") {
		t.Fatalf("file still contains api_key or secret:\n%s", raw)
	}

	// Fake holds b's key.
	acct, _ := credentialAccountForURL("b", srv.URL)
	if got, ok := h.credStore.getItem(acct); !ok || got != "sk-stored-via-apply" {
		t.Fatalf("fake store item = (%q, %v), want sk-stored-via-apply", got, ok)
	}

	// Projection shows b {store, available}.
	if res.Projection == nil || len(res.Projection.Providers) != 1 {
		t.Fatalf("unexpected projection: %+v", res.Projection)
	}
	prov := res.Projection.Providers[0]
	if prov.CredentialSource != "store" || prov.CredentialState != "available" {
		t.Fatalf("provider b = %+v, want store/available", prov)
	}

	// StartTurn authenticates using the cached key with fake.getCalls == 1 (read-back Get only).
	turnReq := TurnRequest{Identity: runIdentityFor(id, "project"), Message: "hi"}
	adm, err := h.svc.StartTurn(context.Background(), turnReq)
	if err != nil {
		t.Fatalf("StartTurn: %v", err)
	}
	if adm.State != "accepted" {
		t.Fatalf("StartTurn state = %q, want accepted", adm.State)
	}
	select {
	case auth := <-authCh:
		if auth != "Bearer sk-stored-via-apply" {
			t.Fatalf("Authorization = %q, want Bearer sk-stored-via-apply", auth)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for HTTP request")
	}
	waitTurnIdle(t, h.svc, turnReq.Identity.ConversationID)

	_, getCalls, _, _ := h.credStore.counts()
	if getCalls != 1 {
		t.Fatalf("fake.getCalls = %d, want 1 (read-back Get only)", getCalls)
	}
}

func TestApplyHungStoreDoesNotBlockReaders(t *testing.T) {
	h := newApplyHarness(t, credApplyConfigJSON("http://127.0.0.1:11434"))
	repo := newRepo(t)
	id, _, err := h.svc.BindRepository(repo)
	if err != nil {
		t.Fatalf("BindRepository: %v", err)
	}

	inSet := make(chan struct{}, 1)
	releaseSet := make(chan struct{})
	h.credStore.setFn = func(ctx context.Context, account, secret string) error {
		select {
		case inSet <- struct{}{}:
		default:
		}
		select {
		case <-releaseSet:
			h.credStore.mu.Lock()
			h.credStore.items[account] = secret
			h.credStore.mu.Unlock()
			return nil
		case <-ctx.Done():
			return ErrCredentialStoreTimeout
		}
	}

	req := h.request(t, Change{Kind: changeKindProviderKeySet, Name: "b"})
	req.Keys = map[string]string{"b": "sk-hang"}
	req.KeyDestination = keyDestinationStore

	applyDone := make(chan SettingsApplyResult, 1)
	go func() {
		res, _ := h.svc.ApplySettings(req)
		applyDone <- res
	}()

	select {
	case <-inSet:
	case <-time.After(2 * time.Second):
		t.Fatal("Apply did not reach Set")
	}

	// Status, Settings, BindRepository, CancelSettingsApply must return promptly (<1s).
	checkPrompt := func(name string, fn func()) {
		t.Helper()
		done := make(chan struct{})
		go func() {
			fn()
			close(done)
		}()
		select {
		case <-done:
		case <-time.After(time.Second):
			t.Fatalf("%s blocked while Apply was in store window", name)
		}
	}

	checkPrompt("Status", func() {
		_, _ = h.svc.Status(StatusRequest{RepoEpoch: id.RepoEpoch, WorkspaceID: "project"})
	})
	checkPrompt("Settings", func() {
		_, _ = h.svc.Settings()
	})
	checkPrompt("CancelSettingsApply", func() {
		_ = h.svc.CancelSettingsApply("no-such-token")
	})

	// StartTurn returns settings_applying immediately.
	_, turnErr := h.svc.StartTurn(context.Background(), TurnRequest{
		Identity: runIdentityFor(id, "project"),
		Message:  "hi",
	})
	var pe PublicError
	if !errors.As(turnErr, &pe) || pe.Code != "settings_applying" {
		t.Fatalf("StartTurn during Apply = %#v, want PublicError{Code: settings_applying}", turnErr)
	}

	// Second ApplySettings returns busy.
	res2, err := h.svc.ApplySettings(req)
	if err != nil {
		t.Fatalf("second ApplySettings error: %v", err)
	}
	if res2.Status != "busy" {
		t.Fatalf("second ApplySettings status = %q, want busy", res2.Status)
	}

	// BindRepository also returns promptly.
	checkPrompt("BindRepository", func() {
		_, _, _ = h.svc.BindRepository(newRepo(t))
	})

	close(releaseSet)
	select {
	case res := <-applyDone:
		if res.Status != "applied" {
			t.Fatalf("first ApplySettings status = %q, want applied (%+v)", res.Status, res)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("first ApplySettings did not finish after releasing Set")
	}
}

func TestApplyStoreSetLockedLeavesFileAndOutcomeUnchanged(t *testing.T) {
	h := newApplyHarness(t, credApplyConfigJSON("http://127.0.0.1:11434"))
	before, err := os.ReadFile(h.path)
	if err != nil {
		t.Fatal(err)
	}
	h.credStore.defaultSetErr = ErrCredentialStoreLocked

	req := h.request(t, Change{Kind: changeKindProviderKeySet, Name: "b"})
	req.Keys = map[string]string{"b": "sk-locked"}
	req.KeyDestination = keyDestinationStore

	res, err := h.svc.ApplySettings(req)
	if err != nil {
		t.Fatalf("ApplySettings: %v", err)
	}
	if err := validateSettingsApplyResult(res); err != nil {
		t.Fatalf("invalid result: %v (%+v)", err, res)
	}
	if res.Status != "diagnostics" || res.CredentialOutcome != credentialOutcomeUnchanged {
		t.Fatalf("result = %+v, want diagnostics / unchanged", res)
	}
	if len(res.Diagnostics) != 1 || res.Diagnostics[0].Code != codeCredentialStoreFailed || res.Diagnostics[0].SubjectName != "b" {
		t.Fatalf("diagnostics = %+v, want credential_store_failed for b", res.Diagnostics)
	}
	after, err := os.ReadFile(h.path)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(before, after) {
		t.Fatal("file bytes changed despite failed store Set")
	}
}

func TestApplyStoreSetTimeoutIsUncertain(t *testing.T) {
	h := newApplyHarness(t, credApplyConfigJSON("http://127.0.0.1:11434"))
	before, err := os.ReadFile(h.path)
	if err != nil {
		t.Fatal(err)
	}
	h.credStore.defaultSetErr = ErrCredentialStoreTimeout

	req := h.request(t, Change{Kind: changeKindProviderKeySet, Name: "b"})
	req.Keys = map[string]string{"b": "sk-timeout"}
	req.KeyDestination = keyDestinationStore

	res, err := h.svc.ApplySettings(req)
	if err != nil {
		t.Fatalf("ApplySettings: %v", err)
	}
	if res.Status != "diagnostics" || res.CredentialOutcome != credentialOutcomeUncertain {
		t.Fatalf("result = %+v, want diagnostics / uncertain", res)
	}
	after, _ := os.ReadFile(h.path)
	if !bytes.Equal(before, after) {
		t.Fatal("file bytes changed despite store timeout")
	}
}

func TestApplyPartialWhenSecondOpFails(t *testing.T) {
	h := newApplyHarness(t, `{
  "providers": {
    "a": {"base_url": "http://127.0.0.1:11434", "api_format": "openai-compat"},
    "b": {"base_url": "http://127.0.0.1:11435", "api_format": "openai-compat"}
  },
  "models": {"m": {"name": "m", "provider": "a", "type": "dense", "capabilities": ["chat","stream","tool_call"]}},
  "defaults": {"agent": "m"}
}`)
	before, _ := os.ReadFile(h.path)
	acctA, _ := credentialAccountForURL("a", "http://127.0.0.1:11434")
	acctB, _ := credentialAccountForURL("b", "http://127.0.0.1:11435")
	h.credStore.setErr = map[string]error{acctB: ErrCredentialStoreLocked}

	req := h.request(t,
		Change{Kind: changeKindProviderKeySet, Name: "a"},
		Change{Kind: changeKindProviderKeySet, Name: "b"},
	)
	req.Keys = map[string]string{"a": "sk-a", "b": "sk-b"}
	req.KeyDestination = keyDestinationStore

	res, err := h.svc.ApplySettings(req)
	if err != nil {
		t.Fatalf("ApplySettings: %v", err)
	}
	if res.Status != "diagnostics" || res.CredentialOutcome != credentialOutcomePartial {
		t.Fatalf("result = %+v, want diagnostics / partial", res)
	}
	after, _ := os.ReadFile(h.path)
	if !bytes.Equal(before, after) {
		t.Fatal("file bytes changed on partial store failure")
	}
	if got, ok := h.credStore.getItem(acctA); !ok || got != "sk-a" {
		t.Fatalf("first item not kept: (%q, %v)", got, ok)
	}
}

func TestApplyReadBackMismatchAbortsSave(t *testing.T) {
	h := newApplyHarness(t, credApplyConfigJSON("http://127.0.0.1:11434"))
	before, _ := os.ReadFile(h.path)
	h.credStore.getFn = func(ctx context.Context, account string) (string, error) {
		return "sk-wrong-readback", nil
	}

	req := h.request(t, Change{Kind: changeKindProviderKeySet, Name: "b"})
	req.Keys = map[string]string{"b": "sk-expected"}
	req.KeyDestination = keyDestinationStore

	res, err := h.svc.ApplySettings(req)
	if err != nil {
		t.Fatalf("ApplySettings: %v", err)
	}
	if res.Status != "diagnostics" || res.CredentialOutcome != credentialOutcomeUncertain {
		t.Fatalf("result = %+v, want diagnostics / uncertain", res)
	}
	after, _ := os.ReadFile(h.path)
	if !bytes.Equal(before, after) {
		t.Fatal("file bytes changed despite read-back mismatch")
	}
}

func TestApplyRefreshesNewProviderAccounts(t *testing.T) {
	h := newApplyHarness(t, credApplyConfigJSON("http://127.0.0.1:11434"))
	epC := "http://127.0.0.1:11436"
	fmtOAI := "openai-compat"
	acctC, _ := credentialAccountForURL("c", epC)
	h.credStore.items[acctC] = "sk-preexisting-c"

	req := h.request(t, Change{Kind: changeKindProviderAdd, Name: "c", Endpoint: &epC, APIFormat: &fmtOAI})
	res, err := h.svc.ApplySettings(req)
	if err != nil {
		t.Fatalf("ApplySettings: %v", err)
	}
	if res.Status != "applied" || res.CredentialOutcome != "" {
		t.Fatalf("result = %+v, want applied with empty CredentialOutcome", res)
	}
	var foundC *ProviderProjection
	for i := range res.Projection.Providers {
		if res.Projection.Providers[i].Name == "c" {
			foundC = &res.Projection.Providers[i]
		}
	}
	if foundC == nil || foundC.CredentialSource != "store" || foundC.CredentialState != "available" {
		t.Fatalf("provider c = %+v, want store/available", foundC)
	}
}

func TestConflictProjectionShowsCachedSources(t *testing.T) {
	h := newApplyHarness(t, `{
  "providers": {"b": {"base_url": "http://127.0.0.1:11434", "api_format": "openai-compat"}},
  "models": {"m": {"name": "m", "provider": "b", "type": "dense", "capabilities": ["chat","stream","tool_call"]}},
  "defaults": {"agent": "m"}
}`)
	acctB, _ := credentialAccountForURL("b", "http://127.0.0.1:11434")
	h.credStore.items[acctB] = "sk-cached-b"

	// Prime cache via Settings().
	if _, err := h.svc.Settings(); err != nil {
		t.Fatalf("Settings: %v", err)
	}
	h.credStore.resetCounts()

	staleRev := strings.Repeat("a", 64)
	epC := "http://127.0.0.1:11436"
	req := SettingsApplyRequest{
		TargetRevision: &staleRev,
		Source:         ApplySource{Kind: applySourceApplied},
		Changes:        []Change{{Kind: changeKindProviderAdd, Name: "c", Endpoint: &epC}},
		Keys:           map[string]string{},
	}
	res, err := h.svc.ApplySettings(req)
	if err != nil {
		t.Fatalf("ApplySettings: %v", err)
	}
	if res.Status != "conflict" || res.Projection == nil {
		t.Fatalf("result = %+v, want conflict with projection", res)
	}
	if res.Projection.Providers[0].CredentialSource != "store" || res.Projection.Providers[0].CredentialState != "available" {
		t.Fatalf("conflict projection provider b = %+v, want store/available", res.Projection.Providers[0])
	}
	p, g, s, d := h.credStore.counts()
	if p != 0 || g != 0 || s != 0 || d != 0 {
		t.Fatalf("conflict made store calls (%d,%d,%d,%d), want all 0", p, g, s, d)
	}
}

func TestApplySaveConflictAfterStoreWriteReportsApplied(t *testing.T) {
	h := newApplyHarness(t, credApplyConfigJSON("http://127.0.0.1:11434"))
	acctB, _ := credentialAccountForURL("b", "http://127.0.0.1:11434")

	// Externally edit the file during Set so SaveReplace hits a revision conflict.
	var once sync.Once
	h.credStore.setFn = func(ctx context.Context, account, secret string) error {
		h.credStore.mu.Lock()
		h.credStore.items[account] = secret
		h.credStore.mu.Unlock()
		once.Do(func() {
			// Change the file bytes so its revision changes.
			_ = os.WriteFile(h.path, []byte(`{
  "providers": {
    "b": {"base_url": "http://127.0.0.1:11434", "api_format": "openai-compat", "api_key": "external-edit"}
  },
  "models": {
    "m": {"name": "test-model", "provider": "b", "type": "dense", "capabilities": ["chat","stream","tool_call"]}
  },
  "defaults": {"agent": "m"}
}`), 0o600)
		})
		return nil
	}

	req := h.request(t, Change{Kind: changeKindProviderKeySet, Name: "b"})
	req.Keys = map[string]string{"b": "sk-kept"}
	req.KeyDestination = keyDestinationStore

	res, err := h.svc.ApplySettings(req)
	if err != nil {
		t.Fatalf("ApplySettings: %v", err)
	}
	if err := validateSettingsApplyResult(res); err != nil {
		t.Fatalf("invalid result: %v (%+v)", err, res)
	}
	if res.Status != "conflict" || res.CredentialOutcome != credentialOutcomeApplied {
		t.Fatalf("result = %+v, want conflict / credentialOutcome=applied", res)
	}
	if got, ok := h.credStore.getItem(acctB); !ok || got != "sk-kept" {
		t.Fatalf("stored item not kept after save conflict: (%q, %v)", got, ok)
	}
}

func TestApplyRevisionConflictMakesNoStoreCall(t *testing.T) {
	h := newApplyHarness(t, credApplyConfigJSON("http://127.0.0.1:11434"))
	staleRev := strings.Repeat("b", 64)
	req := SettingsApplyRequest{
		TargetRevision: &staleRev,
		Source:         ApplySource{Kind: applySourceApplied},
		Changes:        []Change{{Kind: changeKindProviderKeySet, Name: "b"}},
		Keys:           map[string]string{"b": "sk-nope"},
		KeyDestination: keyDestinationStore,
	}
	res, err := h.svc.ApplySettings(req)
	if err != nil {
		t.Fatalf("ApplySettings: %v", err)
	}
	if res.Status != "conflict" {
		t.Fatalf("status = %q, want conflict", res.Status)
	}
	_, _, setCalls, delCalls := h.credStore.counts()
	if setCalls != 0 || delCalls != 0 {
		t.Fatalf("store mutation calls = (set=%d, del=%d), want 0", setCalls, delCalls)
	}
}

func TestApplyRotateStoredKeyLeavesFileBytes(t *testing.T) {
	h := newApplyHarness(t, `{
  "providers": {"b": {"base_url": "http://127.0.0.1:11434", "api_format": "openai-compat"}},
  "models": {"m": {"name": "m", "provider": "b", "type": "dense", "capabilities": ["chat","stream","tool_call"]}},
  "defaults": {"agent": "m"}
}`)
	acctB, _ := credentialAccountForURL("b", "http://127.0.0.1:11434")

	// First Apply establishes canonical file bytes and stores sk-v1.
	req1 := h.request(t, Change{Kind: changeKindProviderKeySet, Name: "b"})
	req1.Keys = map[string]string{"b": "sk-v1"}
	req1.KeyDestination = keyDestinationStore
	if res, err := h.svc.ApplySettings(req1); err != nil || res.Status != "applied" {
		t.Fatalf("initial ApplySettings = (%+v, %v), want applied", res, err)
	}
	before, _ := os.ReadFile(h.path)

	// Rotate sk-v1 -> sk-v2: canonical bytes are unchanged, revision still checked.
	req2 := h.request(t, Change{Kind: changeKindProviderKeySet, Name: "b"})
	req2.Keys = map[string]string{"b": "sk-v2"}
	req2.KeyDestination = keyDestinationStore

	res, err := h.svc.ApplySettings(req2)
	if err != nil {
		t.Fatalf("ApplySettings: %v", err)
	}
	if res.Status != "applied" || res.CredentialOutcome != credentialOutcomeApplied {
		t.Fatalf("result = %+v, want applied / applied", res)
	}
	after, _ := os.ReadFile(h.path)
	if !bytes.Equal(before, after) {
		t.Fatal("rotating an already-stored key modified models.json bytes")
	}
	if got, _ := h.credStore.getItem(acctB); got != "sk-v2" {
		t.Fatalf("stored key = %q, want sk-v2", got)
	}
}

func TestApplyDryRunMakesNoStoreOps(t *testing.T) {
	h := newApplyHarness(t, applyTargetConfigJSON)
	req := h.request(t, remoteAgentRoute(), Change{Kind: changeKindProviderKeySet, Name: "remote"})
	req.Keys = map[string]string{"remote": "sk-remote-secret"}
	req.KeyDestination = keyDestinationStore

	res, err := h.svc.ApplySettings(req)
	if err != nil {
		t.Fatalf("ApplySettings: %v", err)
	}
	if res.Status != "consent_required" {
		t.Fatalf("status = %q, want consent_required (%+v)", res.Status, res)
	}
	_, getCalls, setCalls, delCalls := h.credStore.counts()
	if getCalls != 0 || setCalls != 0 || delCalls != 0 {
		t.Fatalf("Call 1 made store ops (get=%d, set=%d, del=%d), want all 0", getCalls, setCalls, delCalls)
	}
}

func TestCloseDuringApplyStoreWindow(t *testing.T) {
	h := newApplyHarness(t, credApplyConfigJSON("http://127.0.0.1:11434"))
	inSet := make(chan struct{}, 1)
	h.credStore.setFn = func(ctx context.Context, account, secret string) error {
		select {
		case inSet <- struct{}{}:
		default:
		}
		<-ctx.Done()
		return ErrCredentialStoreTimeout
	}

	req := h.request(t, Change{Kind: changeKindProviderKeySet, Name: "b"})
	req.Keys = map[string]string{"b": "sk-close"}
	req.KeyDestination = keyDestinationStore

	applyDone := make(chan error, 1)
	go func() {
		_, err := h.svc.ApplySettings(req)
		applyDone <- err
	}()

	select {
	case <-inSet:
	case <-time.After(2 * time.Second):
		t.Fatal("Apply did not enter Set")
	}

	closeCtx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	if err := h.svc.Close(closeCtx); err != nil {
		t.Fatalf("Close returned %v, want nil", err)
	}

	select {
	case <-applyDone:
	case <-time.After(2 * time.Second):
		t.Fatal("Apply did not return after Close")
	}
	if h.svc.applying.Load() {
		t.Fatal("applying flag still true after Close")
	}
}

func TestApplyingRefusalIsUnderReadLock(t *testing.T) {
	h := newApplyHarness(t, credApplyConfigJSON("http://127.0.0.1:11434"))
	repo := newRepo(t)
	id, _, err := h.svc.BindRepository(repo)
	if err != nil {
		t.Fatalf("BindRepository: %v", err)
	}

	h.svc.applying.Store(true)
	defer h.svc.applying.Store(false)

	turnID := runIdentityFor(id, "project")
	_, turnErr := h.svc.StartTurn(context.Background(), TurnRequest{
		Identity: turnID,
		Message:  "hi",
	})
	var pe PublicError
	if !errors.As(turnErr, &pe) || pe.Code != "settings_applying" {
		t.Fatalf("StartTurn = %#v, want settings_applying", turnErr)
	}

	_, scopeErr := h.svc.StagedScope(repo)
	if scopeErr == nil || SanitizeError(scopeErr).Code != "settings_applying" {
		t.Fatalf("StagedScope = %v (sanitized=%+v), want settings_applying", scopeErr, SanitizeError(scopeErr))
	}

	conv := h.svc.conversationFor(turnID.ConversationID)
	conv.mu.Lock()
	st := conv.state
	conv.mu.Unlock()
	if st != stateIdle {
		t.Fatalf("conversation state = %q, want idle", st)
	}
	if got := h.svc.generations.Load(); got != 0 {
		t.Fatalf("generations = %d, want 0", got)
	}
}

func TestRemoveDeleteStoredKeyQueuesPriorAccountDelete(t *testing.T) {
	stageApplyTarget(t, `{
  "providers": {
    "a": {"base_url": "http://127.0.0.1:11434", "api_format": "ollama"},
    "unused": {"base_url": "https://api.example.com/v1", "api_format": "openai-compat"}
  },
  "models": {"m": {"name": "m", "provider": "a", "type": "dense", "capabilities": ["chat","stream","tool_call"]}},
  "defaults": {"agent": "m"}
}`)
	rev := stagedTargetRevision(t)

	// Without deleteStoredKey -> no store ops.
	prepPlain, res := prepareSettingsApply(context.Background(), SettingsApplyRequest{
		TargetRevision: &rev,
		Source:         ApplySource{Kind: applySourceApplied},
		Changes:        []Change{{Kind: changeKindProviderRemove, Name: "unused"}},
		Keys:           map[string]string{},
	}, applyModeExisting, storeAvailable)
	if res != nil || len(prepPlain.storeOps) != 0 {
		t.Fatalf("plain remove = (%+v, %+v), want ok and 0 ops", prepPlain, res)
	}

	// With DeleteStoredKey: true -> delete op for prior account.
	prepDel, res := prepareSettingsApply(context.Background(), SettingsApplyRequest{
		TargetRevision: &rev,
		Source:         ApplySource{Kind: applySourceApplied},
		Changes:        []Change{{Kind: changeKindProviderRemove, Name: "unused", DeleteStoredKey: true}},
		Keys:           map[string]string{},
	}, applyModeExisting, storeAvailable)
	if res != nil {
		t.Fatalf("remove with deleteStoredKey failed: %+v", res)
	}
	wantAcct, _ := credentialAccountForURL("unused", "https://api.example.com/v1")
	if len(prepDel.storeOps) != 1 || prepDel.storeOps[0] != (storeOp{Kind: "delete", Provider: "unused", Account: wantAcct}) {
		t.Fatalf("storeOps = %+v, want delete %s", prepDel.storeOps, wantAcct)
	}
}

func TestDeleteStoredKeyStrictWireRules(t *testing.T) {
	rev := testSettingsRevision
	// On provider-update -> errApplyInvalidField.
	ep := "http://127.0.0.1:11434"
	if err := validateChange(Change{Kind: changeKindProviderUpdate, Name: "a", Endpoint: &ep, DeleteStoredKey: true}); !errors.Is(err, errApplyInvalidField) {
		t.Fatalf("deleteStoredKey on provider-update = %v, want errApplyInvalidField", err)
	}

	// Explicit false or null on provider-remove -> rejected on wire.
	for _, rawVal := range []string{"false", "null"} {
		raw := fmt.Sprintf(`{"kind":"provider-remove","name":"unused","deleteStoredKey":%s}`, rawVal)
		var c Change
		if err := json.Unmarshal([]byte(raw), &c); err == nil {
			t.Fatalf("unmarshal provider-remove with deleteStoredKey=%s succeeded, want error", rawVal)
		}
	}

	// Working directory -> codeKeyWorkingDirectoryRefused.
	sandboxAgentConfigEnv(t)
	work := t.TempDir()
	t.Chdir(work)
	if err := os.WriteFile(filepath.Join(work, "models.json"), []byte(`{
  "providers": {
    "a": {"base_url": "http://127.0.0.1:11434", "api_format": "ollama"},
    "unused": {"base_url": "https://api.example.com/v1", "api_format": "openai-compat"}
  },
  "models": {"m": {"name": "m", "provider": "a", "type": "dense", "capabilities": ["chat","stream","tool_call"]}},
  "defaults": {"agent": "m"}
}`), 0o600); err != nil {
		t.Fatal(err)
	}
	wdRev := stagedTargetRevision(t)
	if _, res := prepareSettingsApply(context.Background(), SettingsApplyRequest{
		TargetRevision: &wdRev,
		Source:         ApplySource{Kind: applySourceApplied},
		Changes:        []Change{{Kind: changeKindProviderRemove, Name: "unused", DeleteStoredKey: true}},
		Keys:           map[string]string{},
	}, applyModeExisting, storeAvailable); res == nil || len(res.Diagnostics) != 1 || res.Diagnostics[0].Code != codeKeyWorkingDirectoryRefused {
		t.Fatalf("deleteStoredKey in workdir = %+v, want %q", res, codeKeyWorkingDirectoryRefused)
	}

	// Store unavailable -> codeKeyDestinationChanged.
	stageApplyTarget(t, `{
  "providers": {
    "a": {"base_url": "http://127.0.0.1:11434", "api_format": "ollama"},
    "unused": {"base_url": "https://api.example.com/v1", "api_format": "openai-compat"}
  },
  "models": {"m": {"name": "m", "provider": "a", "type": "dense", "capabilities": ["chat","stream","tool_call"]}},
  "defaults": {"agent": "m"}
}`)
	envRev := stagedTargetRevision(t)
	if _, res := prepareSettingsApply(context.Background(), SettingsApplyRequest{
		TargetRevision: &envRev,
		Source:         ApplySource{Kind: applySourceApplied},
		Changes:        []Change{{Kind: changeKindProviderRemove, Name: "unused", DeleteStoredKey: true}},
		Keys:           map[string]string{},
	}, applyModeExisting, storeUnavailable); res == nil || len(res.Diagnostics) != 1 || res.Diagnostics[0].Code != codeKeyDestinationChanged {
		t.Fatalf("deleteStoredKey with store unavailable = %+v, want %q", res, codeKeyDestinationChanged)
	}

	// Unnormalizable prior endpoint -> codeProviderEndpointInvalid.
	stageApplyTarget(t, `{
  "providers": {
    "a": {"base_url": "http://127.0.0.1:11434", "api_format": "ollama"},
    "unused": {"base_url": "https://user@api.example.com/v1", "api_format": "openai-compat"}
  },
  "models": {"m": {"name": "m", "provider": "a", "type": "dense", "capabilities": ["chat","stream","tool_call"]}},
  "defaults": {"agent": "m"}
}`)
	badRev := stagedTargetRevision(t)
	if _, res := prepareSettingsApply(context.Background(), SettingsApplyRequest{
		TargetRevision: &badRev,
		Source:         ApplySource{Kind: applySourceApplied},
		Changes:        []Change{{Kind: changeKindProviderRemove, Name: "unused", DeleteStoredKey: true}},
		Keys:           map[string]string{},
	}, applyModeExisting, storeAvailable); res == nil || len(res.Diagnostics) != 1 || res.Diagnostics[0].Code != codeProviderEndpointInvalid {
		t.Fatalf("deleteStoredKey with unnormalizable endpoint = %+v, want %q", res, codeProviderEndpointInvalid)
	}
	_ = rev
}

func TestChallengeForPlainRemoveCannotConfirmDeleteStoredKey(t *testing.T) {
	h := newApplyHarness(t, applyTargetConfigJSON)
	req1 := h.request(t, remoteAgentRoute(), Change{Kind: changeKindProviderRemove, Name: "unused"})
	res1, err := h.svc.ApplySettings(req1)
	if err != nil {
		t.Fatalf("Call 1: %v", err)
	}
	if res1.Status != "consent_required" || res1.Challenge == nil {
		t.Fatalf("Call 1 = %+v, want consent_required", res1)
	}

	req2 := req1
	req2.Changes = []Change{remoteAgentRoute(), {Kind: changeKindProviderRemove, Name: "unused", DeleteStoredKey: true}}
	res2, err := h.svc.ConfirmSettingsApply(ConfirmSettingsApplyRequest{
		ChallengeToken: res1.Challenge.Token,
		Request:        req2,
	})
	if err != nil {
		t.Fatalf("Confirm: %v", err)
	}
	if res2.Status != "conflict" || res2.Conflict != "challenge" {
		t.Fatalf("Confirm = %+v, want conflict/challenge", res2)
	}
	_, _, _, delCalls := h.credStore.counts()
	if delCalls != 0 {
		t.Fatalf("delCalls = %d, want 0", delCalls)
	}
}

func TestRenameLeavesStoredKeyAndNewNameHasNone(t *testing.T) {
	h := newApplyHarness(t, `{
  "providers": {
    "a": {"base_url": "http://127.0.0.1:11434", "api_format": "ollama"},
    "old-name": {"base_url": "https://api.example.com/v1", "api_format": "openai-compat"}
  },
  "models": {"m": {"name": "m", "provider": "a", "type": "dense", "capabilities": ["chat","stream","tool_call"]}},
  "defaults": {"agent": "m"}
}`)
	oldAcct, _ := credentialAccountForURL("old-name", "https://api.example.com/v1")
	h.credStore.items[oldAcct] = "sk-old-kept"

	ep := "https://api.example.com/v1"
	fmtOAI := "openai-compat"
	req := h.request(t,
		Change{Kind: changeKindProviderRemove, Name: "old-name"},
		Change{Kind: changeKindProviderAdd, Name: "new-name", Endpoint: &ep, APIFormat: &fmtOAI},
	)
	res, err := h.svc.ApplySettings(req)
	if err != nil {
		t.Fatalf("ApplySettings: %v", err)
	}
	if res.Status != "applied" {
		t.Fatalf("status = %q, want applied (%+v)", res.Status, res)
	}
	// Old stored key remains intact.
	if got, ok := h.credStore.getItem(oldAcct); !ok || got != "sk-old-kept" {
		t.Fatalf("old stored key = (%q, %v), want sk-old-kept", got, ok)
	}
	// New provider has no key.
	for _, p := range res.Projection.Providers {
		if p.Name == "new-name" && (p.CredentialSource != "none" || p.CredentialState != "none") {
			t.Fatalf("new-name provider = %+v, want none/none", p)
		}
	}
}

func TestMigrateMovesFileLiteral(t *testing.T) {
	h := newApplyHarness(t, `{
  "providers": {
    "b": {"base_url": "http://127.0.0.1:11434", "api_format": "openai-compat", "api_key": "sk-1"}
  },
  "models": {"m": {"name": "m", "provider": "b", "type": "dense", "capabilities": ["chat","stream","tool_call"]}},
  "defaults": {"agent": "m"}
}`)
	req := h.request(t, Change{Kind: changeKindProviderKeyMigrate, Name: "b"})
	res, err := h.svc.ApplySettings(req)
	if err != nil {
		t.Fatalf("ApplySettings: %v", err)
	}
	if err := validateSettingsApplyResult(res); err != nil {
		t.Fatalf("invalid result: %v (%+v)", err, res)
	}
	if res.Status != "applied" || res.CredentialOutcome != credentialOutcomeApplied {
		t.Fatalf("result = %+v, want applied / applied", res)
	}
	raw, _ := os.ReadFile(h.path)
	if strings.Contains(string(raw), "api_key") || strings.Contains(string(raw), "sk-1") {
		t.Fatalf("file still contains api_key after migrate:\n%s", raw)
	}
	acctB, _ := credentialAccountForURL("b", "http://127.0.0.1:11434")
	if got, ok := h.credStore.getItem(acctB); !ok || got != "sk-1" {
		t.Fatalf("fake store = (%q, %v), want sk-1", got, ok)
	}
	if res.Projection.Providers[0].CredentialSource != "store" || res.Projection.Providers[0].CredentialState != "available" || res.Projection.Providers[0].KeyMigratable {
		t.Fatalf("provider b = %+v, want store/available/!migratable", res.Projection.Providers[0])
	}
}

func TestMigrateRefusals(t *testing.T) {
	t.Setenv("FIRN_TEST_MIGRATE_ENV", "sk-env")
	oversize := strings.Repeat("k", maxStoreKeyBytes+1)

	// 1. Over 2560 bytes -> codeKeyStoreLimit.
	stageApplyTarget(t, fmt.Sprintf(`{
  "providers": {"b": {"base_url": "https://api.example.com/v1", "api_format": "openai-compat", "api_key": %q}},
  "models": {"m": {"name": "m", "provider": "b", "type": "dense", "capabilities": ["chat","stream","tool_call"]}},
  "defaults": {"agent": "m"}
}`, oversize))
	rev := stagedTargetRevision(t)
	if _, res := prepareSettingsApply(context.Background(), SettingsApplyRequest{
		TargetRevision: &rev, Source: ApplySource{Kind: applySourceApplied},
		Changes: []Change{{Kind: changeKindProviderKeyMigrate, Name: "b"}}, Keys: map[string]string{},
	}, applyModeExisting, storeAvailable); res == nil || len(res.Diagnostics) != 1 || res.Diagnostics[0].Code != codeKeyStoreLimit {
		t.Fatalf("oversize migrate = %+v, want %q", res, codeKeyStoreLimit)
	}

	// 2. ${K} or keyless -> codeInvalidArgument.
	stageApplyTarget(t, `{
  "providers": {
    "envp": {"base_url": "https://env.example.com/v1", "api_format": "openai-compat", "api_key": "${FIRN_TEST_MIGRATE_ENV}"},
    "nonep": {"base_url": "https://none.example.com/v1", "api_format": "openai-compat"}
  },
  "models": {"m": {"name": "m", "provider": "envp", "type": "dense", "capabilities": ["chat","stream","tool_call"]}},
  "defaults": {"agent": "m"}
}`)
	rev = stagedTargetRevision(t)
	for _, name := range []string{"envp", "nonep"} {
		if _, res := prepareSettingsApply(context.Background(), SettingsApplyRequest{
			TargetRevision: &rev, Source: ApplySource{Kind: applySourceApplied},
			Changes: []Change{{Kind: changeKindProviderKeyMigrate, Name: name}}, Keys: map[string]string{},
		}, applyModeExisting, storeAvailable); res == nil || len(res.Diagnostics) != 1 || res.Diagnostics[0].Code != codeInvalidArgument {
			t.Fatalf("migrate %s = %+v, want %q", name, res, codeInvalidArgument)
		}
	}

	// 3. Working directory -> codeKeyWorkingDirectoryRefused.
	sandboxAgentConfigEnv(t)
	work := t.TempDir()
	t.Chdir(work)
	if err := os.WriteFile(filepath.Join(work, "models.json"), []byte(`{
  "providers": {"b": {"base_url": "https://api.example.com/v1", "api_format": "openai-compat", "api_key": "sk-1"}},
  "models": {"m": {"name": "m", "provider": "b", "type": "dense", "capabilities": ["chat","stream","tool_call"]}},
  "defaults": {"agent": "m"}
}`), 0o600); err != nil {
		t.Fatal(err)
	}
	wdRev := stagedTargetRevision(t)
	if _, res := prepareSettingsApply(context.Background(), SettingsApplyRequest{
		TargetRevision: &wdRev, Source: ApplySource{Kind: applySourceApplied},
		Changes: []Change{{Kind: changeKindProviderKeyMigrate, Name: "b"}}, Keys: map[string]string{},
	}, applyModeExisting, storeAvailable); res == nil || len(res.Diagnostics) != 1 || res.Diagnostics[0].Code != codeKeyWorkingDirectoryRefused {
		t.Fatalf("workdir migrate = %+v, want %q", res, codeKeyWorkingDirectoryRefused)
	}

	// 4. Unnormalizable endpoint -> codeProviderEndpointInvalid.
	stageApplyTarget(t, `{
  "providers": {"b": {"base_url": "https://user@api.example.com/v1", "api_format": "openai-compat", "api_key": "sk-1"}},
  "models": {"m": {"name": "m", "provider": "b", "type": "dense", "capabilities": ["chat","stream","tool_call"]}},
  "defaults": {"agent": "m"}
}`)
	rev = stagedTargetRevision(t)
	if _, res := prepareSettingsApply(context.Background(), SettingsApplyRequest{
		TargetRevision: &rev, Source: ApplySource{Kind: applySourceApplied},
		Changes: []Change{{Kind: changeKindProviderKeyMigrate, Name: "b"}}, Keys: map[string]string{},
	}, applyModeExisting, storeAvailable); res == nil || len(res.Diagnostics) != 1 || res.Diagnostics[0].Code != codeProviderEndpointInvalid {
		t.Fatalf("unnormalizable migrate = %+v, want %q", res, codeProviderEndpointInvalid)
	}

	// 5. Mutual exclusions at validation:
	// with provider-update endpoint for b -> errApplyInvalidField
	newEP := "https://other.example.com/v1"
	if err := validateSettingsApplyRequest(SettingsApplyRequest{
		TargetRevision: &rev, Source: ApplySource{Kind: applySourceApplied},
		Changes: []Change{
			{Kind: changeKindProviderUpdate, Name: "b", Endpoint: &newEP},
			{Kind: changeKindProviderKeyMigrate, Name: "b"},
		},
		Keys: map[string]string{},
	}, applyModeExisting); !errors.Is(err, errApplyInvalidField) {
		t.Fatalf("migrate + endpoint update = %v, want errApplyInvalidField", err)
	}
	// with provider-remove for b -> errApplyDuplicateChange
	if err := validateSettingsApplyRequest(SettingsApplyRequest{
		TargetRevision: &rev, Source: ApplySource{Kind: applySourceApplied},
		Changes: []Change{
			{Kind: changeKindProviderRemove, Name: "b"},
			{Kind: changeKindProviderKeyMigrate, Name: "b"},
		},
		Keys: map[string]string{},
	}, applyModeExisting); !errors.Is(err, errApplyDuplicateChange) {
		t.Fatalf("migrate + remove = %v, want errApplyDuplicateChange", err)
	}
	// migrate + key-set for b -> errApplyDuplicateChange
	if err := validateSettingsApplyRequest(SettingsApplyRequest{
		TargetRevision: &rev, Source: ApplySource{Kind: applySourceApplied},
		Changes: []Change{
			{Kind: changeKindProviderKeySet, Name: "b"},
			{Kind: changeKindProviderKeyMigrate, Name: "b"},
		},
		Keys:           map[string]string{"b": "sk-new"},
		KeyDestination: keyDestinationStore,
	}, applyModeExisting); !errors.Is(err, errApplyDuplicateChange) {
		t.Fatalf("migrate + key-set = %v, want errApplyDuplicateChange", err)
	}

	// 6. Store unavailable -> codeKeyDestinationChanged; store locked stays allowed.
	stageApplyTarget(t, `{
  "providers": {"b": {"base_url": "https://api.example.com/v1", "api_format": "openai-compat", "api_key": "sk-1"}},
  "models": {"m": {"name": "m", "provider": "b", "type": "dense", "capabilities": ["chat","stream","tool_call"]}},
  "defaults": {"agent": "m"}
}`)
	rev = stagedTargetRevision(t)
	if _, res := prepareSettingsApply(context.Background(), SettingsApplyRequest{
		TargetRevision: &rev, Source: ApplySource{Kind: applySourceApplied},
		Changes: []Change{{Kind: changeKindProviderKeyMigrate, Name: "b"}}, Keys: map[string]string{},
	}, applyModeExisting, storeUnavailable); res == nil || len(res.Diagnostics) != 1 || res.Diagnostics[0].Code != codeKeyDestinationChanged {
		t.Fatalf("migrate store unavailable = %+v, want %q", res, codeKeyDestinationChanged)
	}
	if prep, res := prepareSettingsApply(context.Background(), SettingsApplyRequest{
		TargetRevision: &rev, Source: ApplySource{Kind: applySourceApplied},
		Changes: []Change{{Kind: changeKindProviderKeyMigrate, Name: "b"}}, Keys: map[string]string{},
	}, applyModeExisting, storeLocked); res != nil || prep == nil || len(prep.storeOps) != 1 {
		t.Fatalf("migrate store locked = (%+v, %+v), want prepared with 1 storeOp", prep, res)
	}
}

func TestMigrateSaveConflictReportsApplied(t *testing.T) {
	h := newApplyHarness(t, `{
  "providers": {
    "b": {"base_url": "http://127.0.0.1:11434", "api_format": "openai-compat", "api_key": "sk-migrate-conflict"}
  },
  "models": {"m": {"name": "m", "provider": "b", "type": "dense", "capabilities": ["chat","stream","tool_call"]}},
  "defaults": {"agent": "m"}
}`)
	acctB, _ := credentialAccountForURL("b", "http://127.0.0.1:11434")

	var once sync.Once
	h.credStore.setFn = func(ctx context.Context, account, secret string) error {
		h.credStore.mu.Lock()
		h.credStore.items[account] = secret
		h.credStore.mu.Unlock()
		once.Do(func() {
			_ = os.WriteFile(h.path, []byte(`{
  "providers": {
    "b": {"base_url": "http://127.0.0.1:11434", "api_format": "openai-compat", "api_key": "sk-migrate-conflict", "timeout": "45s"}
  },
  "models": {"m": {"name": "m", "provider": "b", "type": "dense", "capabilities": ["chat","stream","tool_call"]}},
  "defaults": {"agent": "m"}
}`), 0o600)
		})
		return nil
	}

	req := h.request(t, Change{Kind: changeKindProviderKeyMigrate, Name: "b"})
	res, err := h.svc.ApplySettings(req)
	if err != nil {
		t.Fatalf("ApplySettings: %v", err)
	}
	if res.Status != "conflict" || res.CredentialOutcome != credentialOutcomeApplied {
		t.Fatalf("result = %+v, want conflict / applied", res)
	}
	if got, ok := h.credStore.getItem(acctB); !ok || got != "sk-migrate-conflict" {
		t.Fatalf("stored item not kept: (%q, %v)", got, ok)
	}
	raw, _ := os.ReadFile(h.path)
	if !strings.Contains(string(raw), "sk-migrate-conflict") {
		t.Fatalf("literal disappeared from file on save conflict:\n%s", raw)
	}
}
