package ai

import (
	"bytes"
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

	// StartTurn authenticates using the cached key: Apply made the only two Gets,
	// the look for another configuration's key and the read-back.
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
	assertChatReply(t, h.rec, turnReq.Identity.RunID)

	_, getCalls, _, _ := h.credStore.counts()
	if getCalls != 2 {
		t.Fatalf("fake.getCalls = %d, want 2 (before and after the save)", getCalls)
	}
}

// Apply's Set holds the store's one-call slot while its prompt is open. Every
// reader must return promptly meanwhile: Settings and RetryCredentials skip
// the store (Apply's own closing refresh covers it) rather than queue behind
// the prompt and then mark every row locked.
func TestApplyHungStoreDoesNotBlockReaders(t *testing.T) {
	h := newApplyHarness(t, keylessAgentBJSON) // b reads its key from the store
	h.svc.credStore = h.credStore.slotted()
	repo := newRepo(t)
	id, _, err := h.svc.BindRepository(repo)
	if err != nil {
		t.Fatalf("BindRepository: %v", err)
	}
	acctB, _ := credentialAccountForURL("b", "http://127.0.0.1:11434")
	if _, err := h.svc.Settings(); err != nil {
		t.Fatalf("Settings: %v", err)
	}

	inSet := make(chan struct{}, 1)
	releaseSet := make(chan struct{})
	var releaseOnce sync.Once
	release := func() { releaseOnce.Do(func() { close(releaseSet) }) }
	t.Cleanup(release)
	h.credStore.setFn = func(_ context.Context, account, secret string) error {
		select {
		case inSet <- struct{}{}:
		default:
		}
		<-releaseSet // the prompt stays open
		h.credStore.mu.Lock()
		h.credStore.items[account] = secret
		h.credStore.mu.Unlock()
		return nil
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
	checkNotLocked := func(name string, p SettingsProjection) {
		t.Helper()
		for _, prov := range p.Providers {
			if prov.CredentialState == "store_locked" {
				t.Fatalf("%s projected %s as store_locked", name, prov.Name)
			}
		}
	}

	_, getsBefore, _, _ := h.credStore.counts()
	checkPrompt("Status", func() {
		_, _ = h.svc.Status(StatusRequest{RepoEpoch: id.RepoEpoch, WorkspaceID: "project"})
	})
	checkPrompt("Settings", func() {
		p, err := h.svc.Settings()
		if err != nil {
			t.Errorf("Settings: %v", err)
		}
		checkNotLocked("Settings", p)
	})
	checkPrompt("RetryCredentials", func() {
		p, err := h.svc.RetryCredentials("")
		if err != nil {
			t.Errorf("RetryCredentials: %v", err)
		}
		checkNotLocked("RetryCredentials", p)
	})
	checkPrompt("CancelSettingsApply", func() {
		_ = h.svc.CancelSettingsApply("no-such-token")
	})
	if _, gets, _, _ := h.credStore.counts(); gets != getsBefore {
		t.Fatalf("readers made %d Get calls during Apply's store window, want 0", gets-getsBefore)
	}
	if e, ok := h.svc.creds.get(acctB); ok && e.State == credLocked {
		t.Fatalf("cache marked b locked during Apply: %+v", e)
	}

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

	release()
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
	reads := 0
	h.credStore.getFn = func(ctx context.Context, account string) (string, error) {
		if reads++; reads == 1 {
			return "", ErrCredentialNotFound // nothing stored before the save
		}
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

// setApplying sets or clears the flag the way Apply does: under the writer.
func setApplying(s *Service, on bool) {
	s.bindingGate.Lock()
	s.applying.Store(on)
	s.bindingGate.Unlock()
}

// The applying refusal is read under bindingGate's read side: a call queued
// behind Apply's writer sees the flag Apply set before releasing it, and
// starts nothing. The agent's credential lookup holds the call, lock-free, until
// the writer is taken, so the call then blocks on the read side that guards
// the check itself, not on an earlier one.
func TestApplyingRefusalIsUnderReadLock(t *testing.T) {
	publicCode := func(err error) string {
		var pe PublicError
		if errors.As(err, &pe) {
			return pe.Code
		}
		return SanitizeError(err).Code
	}

	for _, tc := range []struct {
		name string
		// lookup: the call looks the agent's key up, lock-free, before the
		// read side. StagedScope looks nothing up (its Model does), so the
		// writer is taken before it starts.
		lookup bool
		call   func(svc *Service, id RepositoryIdentity, repo string) error
	}{
		{"StartTurn", true, func(svc *Service, id RepositoryIdentity, _ string) error {
			_, err := svc.StartTurn(context.Background(), TurnRequest{Identity: runIdentityFor(id, "project"), Message: "hi"})
			return err
		}},
		{"StagedScope", false, func(svc *Service, _ RepositoryIdentity, repo string) error {
			scope, err := svc.StagedScope(repo)
			if err == nil {
				scope.Release()
			}
			return err
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := newApplyHarness(t, keylessAgentBJSON)
			repo := newRepo(t)
			id, _, err := h.svc.BindRepository(repo)
			if err != nil {
				t.Fatalf("BindRepository: %v", err)
			}
			inGet := make(chan struct{})
			releaseGet := make(chan struct{})
			h.credStore.getFn = func(context.Context, string) (string, error) {
				close(inGet)
				<-releaseGet
				return "", ErrCredentialNotFound
			}

			got := make(chan error, 1)
			if tc.lookup {
				go func() { got <- tc.call(h.svc, id, repo) }()
				<-inGet
				h.svc.bindingGate.Lock()
				close(releaseGet)
			} else {
				h.svc.bindingGate.Lock()
				go func() { got <- tc.call(h.svc, id, repo) }()
			}
			time.Sleep(100 * time.Millisecond) // the call queues behind the writer
			h.svc.applying.Store(true)
			h.svc.bindingGate.Unlock()
			defer setApplying(h.svc, false)

			select {
			case err := <-got:
				if code := publicCode(err); code != "settings_applying" {
					t.Fatalf("%s = %v (code %q), want settings_applying", tc.name, err, code)
				}
			case <-time.After(5 * time.Second):
				t.Fatalf("%s did not return", tc.name)
			}
			for _, conv := range h.svc.conversationsSnapshot() {
				conv.mu.Lock()
				st := conv.state
				conv.mu.Unlock()
				if st != stateIdle {
					t.Fatalf("conversation %s state = %q, want idle", conv.id, st)
				}
			}
			if g := h.svc.generations.Load(); g != 0 {
				t.Fatalf("generations = %d, want 0", g)
			}
		})
	}
}

func TestReloadSettingsWhileApplyingIsBusy(t *testing.T) {
	h := newApplyHarness(t, credApplyConfigJSON("http://127.0.0.1:11434"))
	var loads int
	h.svc.loadConfig = func() (loadedAgentConfig, error) {
		loads++
		return loadDefaultAgentConfig()
	}
	if _, err := h.svc.Settings(); err != nil {
		t.Fatalf("Settings: %v", err)
	}
	setApplying(h.svc, true)
	defer setApplying(h.svc, false)

	res, err := h.svc.ReloadSettings()
	if err != nil {
		t.Fatalf("ReloadSettings: %v", err)
	}
	if !res.Busy || res.Projection.State != "ready" {
		t.Fatalf("ReloadSettings = %+v, want busy with the current projection", res)
	}
	if loads != 1 {
		t.Fatalf("config loads = %d, want 1: a busy reload rebuilds nothing", loads)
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
	prepPlain, res, _ := prepareSettingsApply(context.Background(), SettingsApplyRequest{
		TargetRevision: &rev,
		Source:         ApplySource{Kind: applySourceApplied},
		Changes:        []Change{{Kind: changeKindProviderRemove, Name: "unused"}},
		Keys:           map[string]string{},
	}, applyModeExisting, storeAvailable)
	if res != nil || len(prepPlain.storeOps) != 0 {
		t.Fatalf("plain remove = (%+v, %+v), want ok and 0 ops", prepPlain, res)
	}

	// With DeleteStoredKey: true -> delete op for prior account.
	prepDel, res, _ := prepareSettingsApply(context.Background(), SettingsApplyRequest{
		TargetRevision: &rev,
		Source:         ApplySource{Kind: applySourceApplied},
		Changes:        []Change{{Kind: changeKindProviderRemove, Name: "unused", DeleteStoredKey: true}},
		Keys:           map[string]string{},
	}, applyModeExisting, storeAvailable)
	if res != nil {
		t.Fatalf("remove with deleteStoredKey failed: %+v", res)
	}
	wantAcct, _ := credentialAccountForURL("unused", "https://api.example.com/v1")
	if len(prepDel.storeOps) != 1 || prepDel.storeOps[0] != (storeOp{Kind: storeOpDelete, Provider: "unused", Account: wantAcct}) {
		t.Fatalf("storeOps = %+v, want delete %s", prepDel.storeOps, wantAcct)
	}
}

func TestDeleteStoredKeyStrictWireRules(t *testing.T) {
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
	if _, res, _ := prepareSettingsApply(context.Background(), SettingsApplyRequest{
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
	if _, res, _ := prepareSettingsApply(context.Background(), SettingsApplyRequest{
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
	if _, res, _ := prepareSettingsApply(context.Background(), SettingsApplyRequest{
		TargetRevision: &badRev,
		Source:         ApplySource{Kind: applySourceApplied},
		Changes:        []Change{{Kind: changeKindProviderRemove, Name: "unused", DeleteStoredKey: true}},
		Keys:           map[string]string{},
	}, applyModeExisting, storeAvailable); res == nil || len(res.Diagnostics) != 1 || res.Diagnostics[0].Code != codeProviderEndpointInvalid {
		t.Fatalf("deleteStoredKey with unnormalizable endpoint = %+v, want %q", res, codeProviderEndpointInvalid)
	}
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

// A file key takes precedence over the shared account. Migration must inspect
// the item even though Settings correctly projected the source as File.
func TestMigratePreexistingStoreKey(t *testing.T) {
	const endpoint = "http://127.0.0.1:11434"
	account, _ := credentialAccountForURL("b", endpoint)
	for _, tc := range []struct {
		name, stored, code string
		readErr            error
	}{
		{name: "same key", stored: "old-file-key"},
		{name: "different key", stored: "shared-test-key", code: codeKeyMigrationConflict},
		{name: "key locked", stored: "shared-test-key", readErr: ErrCredentialStoreLocked, code: codeCredentialStoreFailed},
		{name: "read times out", stored: "shared-test-key", readErr: ErrCredentialStoreTimeout, code: codeCredentialStoreFailed},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := newApplyHarness(t, credApplyConfigJSON(endpoint))
			h.credStore.items[account] = tc.stored
			h.credStore.defaultGetErr = tc.readErr
			before := h.targetBytes(t)
			req := h.request(t, Change{Kind: changeKindProviderKeyMigrate, Name: "b"})
			res, err := h.svc.ApplySettings(req)
			if err != nil {
				t.Fatal(err)
			}
			if err := validateSettingsApplyResult(res); err != nil {
				t.Fatal(err)
			}
			if _, _, sets, deletes := h.credStore.counts(); sets != 0 || deletes != 0 {
				t.Fatalf("migration issued %d sets and %d deletes for an existing or unreadable item", sets, deletes)
			}
			if stored, ok := h.credStore.getItem(account); !ok || stored != tc.stored {
				t.Fatal("shared credential was changed")
			}
			if tc.code == "" {
				if res.Status != "applied" || res.CredentialOutcome != credentialOutcomeApplied || bytes.Contains(h.targetBytes(t), []byte("old-file-key")) {
					t.Fatal("identical stored key did not complete the migration")
				}
				if len(res.Projection.Providers) != 1 || res.Projection.Providers[0].CredentialSource != "store" {
					t.Fatal("identical stored key was not projected after the file key was removed")
				}
				return
			}
			expected := Diagnostic{Code: tc.code, SubjectKind: "provider", SubjectName: "b", Blocking: true}
			if res.Status != "diagnostics" || res.CredentialOutcome != credentialOutcomeUnchanged || !slices.Equal(res.Diagnostics, []Diagnostic{expected}) {
				t.Fatalf("migration returned %s/%s with diagnostics %v", res.Status, res.CredentialOutcome, res.Diagnostics)
			}
			if !bytes.Equal(before, h.targetBytes(t)) {
				t.Fatal("file changed after the migration was refused")
			}
		})
	}
}

// The store keeps one key per provider name and endpoint, shared by every
// configuration that uses both. A typed key may replace it only when the applied
// configuration already reads it: only then has Settings shown it.
func TestTypedKeyKeepsAKeyThisConfigurationDoesNotRead(t *testing.T) {
	endpoint, moved := "http://127.0.0.1:11434", "http://127.0.0.1:11435"
	keyless := strings.Replace(credApplyConfigJSON(endpoint), `, "api_key": "old-file-key"`, "", 1)
	if keyless == credApplyConfigJSON(endpoint) {
		t.Fatal("the fixture has no file key to remove")
	}
	format := "openai-compat"
	add := Change{Kind: changeKindProviderAdd, Name: "c", Endpoint: &endpoint, APIFormat: &format}
	for _, tc := range []struct {
		name, config, provider, endpoint string
		changes                          []Change
		stored                           string
		readErr                          error
		code                             string
	}{
		{name: "file key hides another key", config: credApplyConfigJSON(endpoint), provider: "b", endpoint: endpoint, stored: "other-key", code: codeKeySetConflict},
		{name: "added provider", config: keyless, provider: "c", endpoint: endpoint, changes: []Change{add}, stored: "other-key", code: codeKeySetConflict},
		{name: "changed endpoint", config: keyless, provider: "b", endpoint: moved, changes: []Change{{Kind: changeKindProviderUpdate, Name: "b", Endpoint: &moved}}, stored: "other-key", code: codeKeySetConflict},
		{name: "store locked", config: credApplyConfigJSON(endpoint), provider: "b", endpoint: endpoint, stored: "other-key", readErr: ErrCredentialStoreLocked, code: codeCredentialStoreFailed},
		{name: "same key", config: credApplyConfigJSON(endpoint), provider: "b", endpoint: endpoint, stored: "typed-key"},
		{name: "nothing stored", config: credApplyConfigJSON(endpoint), provider: "b", endpoint: endpoint},
		{name: "own stored key", config: keyless, provider: "b", endpoint: endpoint, stored: "other-key"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := newApplyHarness(t, tc.config)
			account, _ := credentialAccountForURL(tc.provider, tc.endpoint)
			if tc.stored != "" {
				h.credStore.items[account] = tc.stored
			}
			h.credStore.defaultGetErr = tc.readErr
			before := h.targetBytes(t)
			req := h.request(t, append(tc.changes, Change{Kind: changeKindProviderKeySet, Name: tc.provider})...)
			req.Keys = map[string]string{tc.provider: "typed-key"}
			req.KeyDestination = keyDestinationStore

			res, err := h.svc.ApplySettings(req)
			if err != nil {
				t.Fatal(err)
			}
			if err := validateSettingsApplyResult(res); err != nil {
				t.Fatal(err)
			}
			stored, _ := h.credStore.getItem(account)
			if tc.code == "" {
				if res.Status != "applied" || stored != "typed-key" {
					t.Fatalf("result %s with diagnostics %v; typed key stored: %v", res.Status, res.Diagnostics, stored == "typed-key")
				}
				return
			}
			expected := Diagnostic{Code: tc.code, SubjectKind: "provider", SubjectName: tc.provider, Blocking: true}
			if res.Status != "diagnostics" || res.CredentialOutcome != credentialOutcomeUnchanged || !slices.Equal(res.Diagnostics, []Diagnostic{expected}) {
				t.Fatalf("result %s/%s with diagnostics %v, want %v", res.Status, res.CredentialOutcome, res.Diagnostics, expected)
			}
			if stored != tc.stored {
				t.Error("the other configuration's key was replaced")
			}
			if !bytes.Equal(before, h.targetBytes(t)) {
				t.Error("models.json changed after the refusal")
			}
		})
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
	if _, res, _ := prepareSettingsApply(context.Background(), SettingsApplyRequest{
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
		if _, res, _ := prepareSettingsApply(context.Background(), SettingsApplyRequest{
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
	if _, res, _ := prepareSettingsApply(context.Background(), SettingsApplyRequest{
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
	if _, res, _ := prepareSettingsApply(context.Background(), SettingsApplyRequest{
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
	if _, res, _ := prepareSettingsApply(context.Background(), SettingsApplyRequest{
		TargetRevision: &rev, Source: ApplySource{Kind: applySourceApplied},
		Changes: []Change{{Kind: changeKindProviderKeyMigrate, Name: "b"}}, Keys: map[string]string{},
	}, applyModeExisting, storeUnavailable); res == nil || len(res.Diagnostics) != 1 || res.Diagnostics[0].Code != codeKeyDestinationChanged {
		t.Fatalf("migrate store unavailable = %+v, want %q", res, codeKeyDestinationChanged)
	}
	if prep, res, _ := prepareSettingsApply(context.Background(), SettingsApplyRequest{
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

const keylessAgentBJSON = `{
  "providers": {"b": {"base_url": "http://127.0.0.1:11434", "api_format": "openai-compat"}},
  "models": {"m": {"name": "m", "provider": "b", "type": "dense", "capabilities": ["chat","stream","tool_call"]}},
  "defaults": {"agent": "m"}
}`

// Quitting while Apply waits on the credential store must not wait out the
// prompt's two minutes: the app's first close request cancels the wait, and
// Apply returns at once with what runStoreOps can honestly say. A Set left
// open is uncertain; one still waiting for the store's slot started nothing,
// so it is unchanged. (An Apply still probing when the close comes is busy:
// TestApplyDuringPendingCloseWritesNothing.) A cancel with no Apply in flight
// does nothing, and a later Apply is unaffected.
func TestCancelApplyStoreWaitReturnsApplyPromptly(t *testing.T) {
	waitApplying := func(t *testing.T, h *applyHarness) {
		deadline := time.Now().Add(5 * time.Second)
		for !h.svc.applying.Load() {
			if time.Now().After(deadline) {
				t.Fatal("Apply never opened its store window")
			}
			time.Sleep(time.Millisecond)
		}
	}
	for _, tc := range []struct {
		name string
		// block makes Apply wait; wait returns once it does, release ends
		// whatever the store itself still holds.
		block       func(t *testing.T, h *applyHarness) (wait, release func())
		wantOutcome string
		wantSets    int
	}{
		{"Set open", func(_ *testing.T, h *applyHarness) (func(), func()) {
			inSet := make(chan struct{})
			h.credStore.setFn = func(ctx context.Context, _, _ string) error {
				close(inSet)
				<-ctx.Done() // an unanswered prompt
				return ErrCredentialStoreTimeout
			}
			return func() { <-inSet }, func() {}
		}, credentialOutcomeUncertain, 1},
		{"waiting for the slot", func(t *testing.T, h *applyHarness) (func(), func()) {
			slotted := h.credStore.slotted()
			h.svc.credStore = slotted
			slotted.slot <- struct{}{} // an abandoned call still holds it
			return func() { waitApplying(t, h) }, func() { <-slotted.slot }
		}, credentialOutcomeUnchanged, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := newApplyHarness(t, keylessAgentBJSON)
			h.svc.CancelApplyStoreWait() // a close the user then cancelled
			h.svc.ResumeApplyStoreWait()
			wait, release := tc.block(t, h)

			req := h.request(t, Change{Kind: changeKindProviderKeySet, Name: "b"})
			req.Keys = map[string]string{"b": "sk-b"}
			req.KeyDestination = keyDestinationStore
			done := make(chan SettingsApplyResult, 1)
			go func() {
				res, err := h.svc.ApplySettings(req)
				if err != nil {
					t.Errorf("ApplySettings: %v", err)
				}
				done <- res
			}()
			wait()

			h.svc.CancelApplyStoreWait()
			release()
			select {
			case res := <-done:
				if res.CredentialOutcome != tc.wantOutcome {
					t.Fatalf("ApplySettings = %+v, want credential outcome %s", res, tc.wantOutcome)
				}
			case <-time.After(5 * time.Second):
				t.Fatal("Apply still waits on the store after the cancel")
			}
			if _, _, sets, _ := h.credStore.counts(); sets != tc.wantSets {
				t.Fatalf("Set calls = %d, want %d", sets, tc.wantSets)
			}
		})
	}
}

// The first close request also ends Apply's credential refresh after the save,
// which reads every store-eligible provider in turn: Apply returns its saved
// result at once, and the refresh leaves each entry it never read as it was
// (a cancelled read is no answer, not even "locked").
func TestCancelApplyStoreWaitEndsPostSaveRefresh(t *testing.T) {
	const twoKeyless = `{
  "providers": {
    "a": {"base_url": "http://127.0.0.1:11435", "api_format": "openai-compat"},
    "b": {"base_url": "http://127.0.0.1:11434", "api_format": "openai-compat"}
  },
  "models": {"m": {"name": "m", "provider": "b", "type": "dense", "capabilities": ["chat","stream","tool_call"]}},
  "defaults": {"agent": "m"}
}`
	epC, fmtOAI := "http://127.0.0.1:11436", "openai-compat"
	acctA, _ := credentialAccountForURL("a", "http://127.0.0.1:11435")
	acctB, _ := credentialAccountForURL("b", "http://127.0.0.1:11434")
	acctC, _ := credentialAccountForURL("c", epC)
	for _, tc := range []struct {
		name   string
		change Change
		keys   map[string]string
		wantB  credState // b's entry after Apply: its own Set, or untouched
	}{
		{"no store operation", Change{Kind: changeKindProviderAdd, Name: "c", Endpoint: &epC, APIFormat: &fmtOAI}, nil, credNotFound},
		{"after a store operation", Change{Kind: changeKindProviderKeySet, Name: "b"}, map[string]string{"b": "sk-b"}, credFound},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := newApplyHarness(t, twoKeyless)
			if _, err := h.svc.Settings(); err != nil {
				t.Fatalf("Settings: %v", err)
			}
			for _, acct := range []string{acctA, acctB} {
				if e, _ := h.svc.creds.get(acct); e.State != credNotFound {
					t.Fatalf("precondition: %s = %+v, want not_found", acct, e)
				}
			}
			inGet := make(chan struct{})
			var once sync.Once
			h.credStore.mu.Lock()
			h.credStore.getFn = func(ctx context.Context, account string) (string, error) {
				if account == acctB { // the Set's read-back
					if v, ok := h.credStore.getItem(account); ok {
						return v, nil
					}
					return "", ErrCredentialNotFound
				}
				once.Do(func() { close(inGet) })
				<-ctx.Done() // an unanswered prompt
				return "", ErrCredentialStoreTimeout
			}
			h.credStore.mu.Unlock()

			req := h.request(t, tc.change)
			if tc.keys != nil {
				req.Keys = tc.keys
				req.KeyDestination = keyDestinationStore
			}
			done := make(chan SettingsApplyResult, 1)
			go func() {
				res, err := h.svc.ApplySettings(req)
				if err != nil {
					t.Errorf("ApplySettings: %v", err)
				}
				done <- res
			}()
			<-inGet
			h.svc.CancelApplyStoreWait()
			select {
			case res := <-done:
				if res.Status != "applied" {
					t.Fatalf("ApplySettings = %+v, want the saved result", res)
				}
			case <-time.After(storeQuietTimeout / 2):
				t.Fatal("Apply still waits on its post-save refresh after the cancel")
			}
			if tc.change.Kind == changeKindProviderAdd && !strings.Contains(string(h.targetBytes(t)), epC) {
				t.Fatal("models.json was not saved")
			}
			for acct, want := range map[string]credState{acctA: credNotFound, acctB: tc.wantB} {
				if e, _ := h.svc.creds.get(acct); e.State != want {
					t.Errorf("%s = %+v, want %s", acct, e, want)
				}
			}
			if e, ok := h.svc.creds.get(acctC); ok {
				t.Errorf("never-read c = %+v, want no entry", e)
			}
			if st := h.svc.creds.storeState(); st != storeAvailable {
				t.Errorf("store state = %q, want available: a cancelled read saw nothing", st)
			}
		})
	}
}

// A failed store op whose result is unknown (a timeout, or a read-back that
// does not show the wanted key) may still land, so the cache must not keep
// the old key for that account: the next lookup reads the store again. A
// refusal did nothing, so the cached key is still the stored one and is kept:
// dropping it would make a remote agent's next turn prompt again.
func TestFailedStoreOpForgetsOnlyUnknownResults(t *testing.T) {
	for _, tc := range []struct {
		name        string
		fail        func(*fakeCredentialStore)
		wantOutcome string
		wantKept    bool
	}{
		{"set timed out", func(f *fakeCredentialStore) { f.defaultSetErr = ErrCredentialStoreTimeout }, credentialOutcomeUncertain, false},
		{"read-back mismatch", func(f *fakeCredentialStore) {
			f.getFn = func(context.Context, string) (string, error) { return "sk-other", nil }
		}, credentialOutcomeUncertain, false},
		{"read-back failed", func(f *fakeCredentialStore) {
			f.getFn = func(context.Context, string) (string, error) { return "", ErrCredentialStoreLocked }
		}, credentialOutcomeUncertain, false},
		{"set refused locked", func(f *fakeCredentialStore) { f.defaultSetErr = ErrCredentialStoreLocked }, credentialOutcomeUnchanged, true},
		{"set refused unavailable", func(f *fakeCredentialStore) { f.defaultSetErr = ErrCredentialStoreUnavailable }, credentialOutcomeUnchanged, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := newApplyHarness(t, keylessAgentBJSON)
			acctB, _ := credentialAccountForURL("b", "http://127.0.0.1:11434")
			h.credStore.items[acctB] = "sk-old"
			if _, err := h.svc.Settings(); err != nil {
				t.Fatalf("Settings: %v", err)
			}
			if e, _ := h.svc.creds.get(acctB); e.State != credFound || e.Key != "sk-old" {
				t.Fatalf("precondition: agent entry = %+v, want found with its key", e)
			}
			h.credStore.mu.Lock()
			tc.fail(h.credStore)
			h.credStore.mu.Unlock()

			req := h.request(t, Change{Kind: changeKindProviderKeySet, Name: "b"})
			req.Keys = map[string]string{"b": "sk-new"}
			req.KeyDestination = keyDestinationStore
			res, err := h.svc.ApplySettings(req)
			if err != nil {
				t.Fatalf("ApplySettings: %v", err)
			}
			if res.Status != "diagnostics" || res.CredentialOutcome != tc.wantOutcome {
				t.Fatalf("result = %+v, want diagnostics / %s", res, tc.wantOutcome)
			}
			e, ok := h.svc.creds.get(acctB)
			switch {
			case tc.wantKept && (e.State != credFound || e.Key != "sk-old"):
				t.Fatalf("cache = (%+v, %v) after a refusal, want the cached key kept", e, ok)
			case !tc.wantKept && ok:
				t.Fatalf("cache still holds %+v for the uncertain account, want no entry", e)
			}
		})
	}
}

// An item emptied by hand is no key, through every Get caller: the refresh
// caches not_found, so the agent's turn needs no second read, and a Delete
// whose read-back still finds the empty item reached its wanted state.
func TestEmptyStoredItemIsNoKey(t *testing.T) {
	h := newApplyHarness(t, keylessAgentBJSON)
	h.svc.credStore = h.credStore.slotted()
	acctB, _ := credentialAccountForURL("b", "http://127.0.0.1:11434")
	h.credStore.items[acctB] = ""
	proj, err := h.svc.Settings()
	if err != nil {
		t.Fatalf("Settings: %v", err)
	}
	if len(proj.Providers) != 1 || proj.Providers[0].CredentialState != "none" {
		t.Fatalf("providers = %+v, want b with no key", proj.Providers)
	}
	h.credStore.resetCounts()
	h.svc.ensureAgentCredential()
	if _, g, _, _ := h.credStore.counts(); g != 0 {
		t.Fatalf("lookup made %d Gets, want 0: not_found is settled", g)
	}

	h.credStore.delFn = func(context.Context, string) error { return nil } // the item stays, still empty
	res, err := h.svc.ApplySettings(h.request(t, Change{Kind: changeKindProviderKeyClear, Name: "b"}))
	if err != nil || res.CredentialOutcome != credentialOutcomeApplied {
		t.Fatalf("ApplySettings = (%+v, %v), want applied", res, err)
	}
}

// A refused Clear must not leave a remote agent sending keyless. A refresh
// cached the agent's account as unavailable while the store was gone; the store
// came back locked, Apply's probe saw it, and the Delete was refused, so the
// outcome is unchanged. The unavailable entry is older than the probe that saw
// the store: the next turn must read the store again, not send without the key
// it still holds.
func TestRefusedClearAfterStoreReturnsDoesNotSendKeyless(t *testing.T) {
	const endpoint = "https://api.example.com/v1"
	h := newApplyHarness(t, strings.Replace(keylessAgentBJSON, "http://127.0.0.1:11434", endpoint, 1))
	if _, _, err := h.svc.BindRepository(newRepo(t)); err != nil {
		t.Fatalf("BindRepository: %v", err)
	}
	acctB, _ := credentialAccountForURL("b", endpoint)
	h.credStore.items[acctB] = "sk-b"
	h.credStore.probe = storeUnavailable
	if _, err := h.svc.Settings(); err != nil {
		t.Fatalf("Settings: %v", err)
	}
	if e, _ := h.svc.creds.get(acctB); e.State != credUnavailable {
		t.Fatalf("precondition: agent entry = %+v, want unavailable", e)
	}

	h.credStore.mu.Lock()
	h.credStore.probe = storeLocked
	h.credStore.defaultDelErr = ErrCredentialStoreLocked // the unlock prompt is dismissed
	h.credStore.mu.Unlock()
	res, err := h.svc.ApplySettings(h.request(t, Change{Kind: changeKindProviderKeyClear, Name: "b"}))
	if err != nil || res.Status != "diagnostics" || res.CredentialOutcome != credentialOutcomeUnchanged {
		t.Fatalf("ApplySettings = (%+v, %v), want diagnostics / unchanged", res, err)
	}

	h.svc.ensureAgentCredential() // the next turn's lookup; the user unlocks
	h.svc.bindingGate.RLock()
	target, _, err := h.svc.resolveSendTargetLocked(h.svc.currentBinding().policy)
	h.svc.bindingGate.RUnlock()
	if err != nil {
		t.Fatalf("resolveSendTargetLocked: %v", err)
	}
	if target.apiKey != "sk-b" {
		t.Fatalf("sent key = %q, want sk-b: the store still holds it", target.apiKey)
	}
}

// The conflict projection's credential overlay comes from the target the
// conflict reloaded, not from the snapshot the draft was built on.
func TestConflictProjectionUsesReloadedRows(t *testing.T) {
	h := newApplyHarness(t, credApplyConfigJSON("http://127.0.0.1:11434"))
	if _, err := h.svc.Settings(); err != nil {
		t.Fatalf("Settings: %v", err)
	}
	epC := "http://127.0.0.1:11436"
	req := h.request(t, Change{Kind: changeKindProviderAdd, Name: "c", Endpoint: &epC})
	// The file changes under the draft: b's literal now exceeds the store limit.
	oversize := strings.Repeat("k", maxStoreKeyBytes+1)
	if err := os.WriteFile(h.path, []byte(strings.Replace(credApplyConfigJSON("http://127.0.0.1:11434"), "old-file-key", oversize, 1)), 0o600); err != nil {
		t.Fatal(err)
	}
	h.credStore.resetCounts()

	res, err := h.svc.ApplySettings(req)
	if err != nil {
		t.Fatalf("ApplySettings: %v", err)
	}
	if res.Status != "conflict" || res.Projection == nil || len(res.Projection.Providers) != 1 {
		t.Fatalf("result = %+v, want conflict with a projection", res)
	}
	if b := res.Projection.Providers[0]; b.CredentialSource != "file" || b.KeyMigratable {
		t.Fatalf("conflict projection b = %+v, want a file key that is not migratable", b)
	}
	if p, g, s, d := h.credStore.counts(); p != 0 || g != 0 || s != 0 || d != 0 {
		t.Fatalf("conflict made store calls (%d,%d,%d,%d), want all 0", p, g, s, d)
	}
}

// A Create refused before the store window ran no store operation, so the
// result says unchanged and the form keeps the typed keys.
func TestCreateRefusalBeforeStoreWindowIsUnchanged(t *testing.T) {
	h := newApplyHarness(t, "")
	path := mustCreateTargetPath(t)
	if err := os.MkdirAll(filepath.Dir(filepath.Dir(path)), 0o700); err != nil {
		t.Fatalf("grandparent: %v", err)
	}
	if err := os.Symlink(t.TempDir(), filepath.Dir(path)); err != nil {
		t.Fatalf("symlink: %v", err)
	}
	req := bootstrapRequest()
	req.Changes = append(req.Changes, Change{Kind: changeKindProviderKeySet, Name: "ollama"})
	req.Keys = map[string]string{"ollama": "sk-typed"}
	req.KeyDestination = keyDestinationStore

	res, err := h.svc.CreateSettings(req)
	if err != nil {
		t.Fatalf("CreateSettings: %v", err)
	}
	if err := validateSettingsApplyResult(res); err != nil {
		t.Fatalf("invalid result: %v (%+v)", err, res)
	}
	if res.Status != "diagnostics" || res.CredentialOutcome != credentialOutcomeUnchanged {
		t.Fatalf("result = %+v, want diagnostics / credentialOutcome=unchanged", res)
	}
	if _, _, s, _ := h.credStore.counts(); s != 0 {
		t.Fatalf("setCalls = %d, want 0", s)
	}
}

// A key clear deletes a stored key only for the applied config's store-read
// key; a locked store still queues the delete (Apply prompts). With no store
// the applied clear is refused (TestKeyClearRefusedWhenStoreUnavailable).
func TestKeyClearStoreDeleteRules(t *testing.T) {
	const endpoint = "https://api.example.com/v1"
	body := strings.Replace(keylessAgentBJSON, "http://127.0.0.1:11434", endpoint, 1)
	acctB, _ := credentialAccountForURL("b", endpoint)
	clearB := []Change{{Kind: changeKindProviderKeyClear, Name: "b"}}
	fmtOAI := "openai-compat"
	ep := endpoint

	for _, tc := range []struct {
		name    string
		request func(rev string) SettingsApplyRequest
		state   string
		wantOps []storeOp
	}{
		{"applied, store locked", func(rev string) SettingsApplyRequest {
			return SettingsApplyRequest{TargetRevision: &rev, Source: ApplySource{Kind: applySourceApplied}, Changes: clearB, Keys: map[string]string{}}
		}, storeLocked, []storeOp{{Kind: storeOpDelete, Provider: "b", Account: acctB}}},
		{"profile source", func(rev string) SettingsApplyRequest {
			stageUserProfile(t, "staged", body)
			return profileSourceRequest(rev, profileBodyRevision(body), clearB, nil)
		}, storeAvailable, nil},
		{"blank source", func(rev string) SettingsApplyRequest {
			return SettingsApplyRequest{TargetRevision: &rev, Source: ApplySource{Kind: applySourceBlank}, Changes: []Change{
				{Kind: changeKindProviderAdd, Name: "b", Endpoint: &ep, APIFormat: &fmtOAI},
				routeChange(useCaseAgent, "b", "m", "chat", "stream", "tool_call"),
				clearB[0],
			}, Keys: map[string]string{}}
		}, storeAvailable, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			stageApplyTarget(t, body)
			prepared, res, _ := prepareSettingsApply(context.Background(), tc.request(stagedTargetRevision(t)), applyModeExisting, tc.state)
			if res != nil {
				t.Fatalf("prepareSettingsApply refused: %+v", *res)
			}
			if !slices.Equal(prepared.storeOps, tc.wantOps) {
				t.Fatalf("storeOps = %+v, want %+v", prepared.storeOps, tc.wantOps)
			}
		})
	}
}

// A key-clear decides on a fresh probe, not the state cached when the
// settings were last read: the store going away meanwhile must not turn the
// clear into a delete that fails the whole Apply.
func TestKeyClearProbesBeforeDecidingOnDelete(t *testing.T) {
	h := newApplyHarness(t, keylessAgentBJSON)
	h.credStore.probe = storeAvailable
	if _, err := h.svc.Settings(); err != nil {
		t.Fatalf("Settings: %v", err)
	}
	h.credStore.probe = storeUnavailable
	h.credStore.defaultDelErr = ErrCredentialStoreUnavailable

	res, err := h.svc.ApplySettings(h.request(t, Change{Kind: changeKindProviderKeyClear, Name: "b"}))
	if err != nil {
		t.Fatalf("ApplySettings: %v", err)
	}
	want := Diagnostic{Code: codeKeyDestinationChanged, SubjectKind: "provider", SubjectName: "b", Blocking: true}
	if res.Status != "diagnostics" || res.CredentialOutcome != "" || len(res.Diagnostics) != 1 || res.Diagnostics[0] != want {
		t.Fatalf("result = %+v, want one %+v and no store outcome", res, want)
	}
	if _, _, _, d := h.credStore.counts(); d != 0 {
		t.Fatalf("delCalls = %d, want 0", d)
	}
}

// readBackTargetJSON gives a store-sourced key to clear (a) and a file literal
// to migrate (b), so one request can queue a delete and then a set.
const readBackTargetJSON = `{
  "providers": {
    "a": {"base_url": "http://127.0.0.1:11434", "api_format": "openai-compat"},
    "b": {"base_url": "http://127.0.0.1:11435", "api_format": "openai-compat", "api_key": "sk-b-file"}
  },
  "models": {"m": {"name": "m", "provider": "a", "type": "dense", "capabilities": ["chat","stream","tool_call"]}},
  "defaults": {"agent": "m"}
}`

// Only a Set or Delete the store reported doing is read back, with a quiet
// Get, and the outcome is what that read shows: go-keyring's Linux Delete
// reports success when the unlock prompt is dismissed. A failed call is never
// read back: locked means nothing was done, a timeout's result is unknown,
// and on Linux go-keyring's Get unlocks first, so a read after a refused call
// would prompt again. A delete that found nothing changed nothing, so it never
// makes a later failure partial.
func TestApplyStoreOpsReadBack(t *testing.T) {
	acctA, _ := credentialAccountForURL("a", "http://127.0.0.1:11434")
	acctB, _ := credentialAccountForURL("b", "http://127.0.0.1:11435")
	clearA := Change{Kind: changeKindProviderKeyClear, Name: "a"}
	setA := Change{Kind: changeKindProviderKeySet, Name: "a"}
	migrateB := Change{Kind: changeKindProviderKeyMigrate, Name: "b"}
	errLocked := func(context.Context, string) (string, error) { return "", ErrCredentialStoreLocked }

	for _, tc := range []struct {
		name        string
		changes     []Change
		setup       func(f *fakeCredentialStore)
		wantStatus  string
		wantOutcome string
		wantGets    int
	}{
		{"delete succeeds and the key is gone", []Change{clearA}, func(f *fakeCredentialStore) {
			f.items[acctA] = "sk-a"
		}, "applied", credentialOutcomeApplied, 1},
		// A dismissed Linux prompt and a duplicate item look the same.
		{"delete reports success but the key stays", []Change{clearA}, func(f *fakeCredentialStore) {
			f.items[acctA] = "sk-a"
			f.delFn = func(context.Context, string) error { return nil }
		}, "diagnostics", credentialOutcomeUncertain, 1},
		{"delete succeeds, read-back fails", []Change{clearA}, func(f *fakeCredentialStore) {
			f.items[acctA] = "sk-a"
			f.getFn = errLocked
		}, "diagnostics", credentialOutcomeUncertain, 1},
		{"delete finds nothing", []Change{clearA}, nil, "applied", credentialOutcomeApplied, 0},
		{"delete locked", []Change{clearA}, func(f *fakeCredentialStore) {
			f.items[acctA] = "sk-a"
			f.defaultDelErr = ErrCredentialStoreLocked
		}, "diagnostics", credentialOutcomeUnchanged, 0},
		{"delete times out", []Change{clearA}, func(f *fakeCredentialStore) {
			f.items[acctA] = "sk-a"
			f.defaultDelErr = ErrCredentialStoreTimeout
		}, "diagnostics", credentialOutcomeUncertain, 0},
		{"set succeeds", []Change{setA}, nil, "applied", credentialOutcomeApplied, 1},
		{"set succeeds but another key reads back", []Change{setA}, func(f *fakeCredentialStore) {
			f.setFn = func(context.Context, string, string) error { return nil }
			f.items[acctA] = "sk-other"
		}, "diagnostics", credentialOutcomeUncertain, 1},
		{"set succeeds but no key reads back", []Change{setA}, func(f *fakeCredentialStore) {
			f.setFn = func(context.Context, string, string) error { return nil }
		}, "diagnostics", credentialOutcomeUncertain, 1},
		{"set locked", []Change{setA}, func(f *fakeCredentialStore) {
			f.items[acctA] = "sk-other"
			f.defaultSetErr = ErrCredentialStoreLocked
		}, "diagnostics", credentialOutcomeUnchanged, 0},
		{"set unavailable", []Change{setA}, func(f *fakeCredentialStore) {
			f.defaultSetErr = ErrCredentialStoreUnavailable
		}, "diagnostics", credentialOutcomeUnchanged, 0},
		{"set times out", []Change{setA}, func(f *fakeCredentialStore) {
			f.defaultSetErr = ErrCredentialStoreTimeout
		}, "diagnostics", credentialOutcomeUncertain, 0},
		{"deleting an absent key, then a set with no effect", []Change{clearA, migrateB}, func(f *fakeCredentialStore) {
			f.setErr = map[string]error{acctB: ErrCredentialStoreLocked}
		}, "diagnostics", credentialOutcomeUnchanged, 1},
		{"deleting a key, then a set with no effect", []Change{clearA, migrateB}, func(f *fakeCredentialStore) {
			f.items[acctA] = "sk-a"
			f.setErr = map[string]error{acctB: ErrCredentialStoreLocked}
		}, "diagnostics", credentialOutcomePartial, 2},
		{"deleting a key before a migration encounters a different shared key", []Change{clearA, migrateB}, func(f *fakeCredentialStore) {
			f.items[acctA] = "sk-a"
			f.items[acctB] = "shared-test-key"
		}, "diagnostics", credentialOutcomePartial, 2},
		{"a refused delete stops before the set", []Change{clearA, migrateB}, func(f *fakeCredentialStore) {
			f.items[acctA] = "sk-a"
			f.defaultDelErr = ErrCredentialStoreLocked
		}, "diagnostics", credentialOutcomeUnchanged, 0},
		{"deleting a key, then a set that times out", []Change{clearA, migrateB}, func(f *fakeCredentialStore) {
			f.items[acctA] = "sk-a"
			f.setErr = map[string]error{acctB: ErrCredentialStoreTimeout}
		}, "diagnostics", credentialOutcomeUncertain, 2},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := newApplyHarness(t, readBackTargetJSON)
			if tc.setup != nil {
				tc.setup(h.credStore)
			}
			before := h.targetBytes(t)
			req := h.request(t, tc.changes...)
			if tc.changes[0].Kind == changeKindProviderKeySet {
				req.Keys = map[string]string{"a": "sk-new-a"}
				req.KeyDestination = keyDestinationStore
			}
			h.credStore.resetCounts()
			res, err := h.svc.ApplySettings(req) // Gets are migration checks or mutation read-backs
			if err != nil {
				t.Fatalf("ApplySettings: %v", err)
			}
			if err := validateSettingsApplyResult(res); err != nil {
				t.Fatalf("invalid result: %v (%+v)", err, res)
			}
			if res.Status != tc.wantStatus || res.CredentialOutcome != tc.wantOutcome {
				t.Fatalf("result = %s / %s (%+v), want %s / %s",
					res.Status, res.CredentialOutcome, res, tc.wantStatus, tc.wantOutcome)
			}
			if res.Status == "diagnostics" && !bytes.Equal(before, h.targetBytes(t)) {
				t.Fatal("file bytes changed despite the failed store operation")
			}
			if _, got, _, _ := h.credStore.counts(); got != tc.wantGets {
				t.Fatalf("store Gets = %d, want %d", got, tc.wantGets)
			}
		})
	}
}

// Clearing a store-read key while the store is unavailable is refused, never
// applied to the file alone: the stored key would outlive the clear and come
// back with the store. Whatever the cache last saw does not matter, since a
// Settings refresh that probes unavailable overwrites a found entry.
func TestKeyClearRefusedWhenStoreUnavailable(t *testing.T) {
	acctB, _ := credentialAccountForURL("b", "http://127.0.0.1:11434")
	for _, tc := range []struct {
		name  string
		prime func(h *applyHarness)
	}{
		{"never seen", func(h *applyHarness) {}},
		{"found", func(h *applyHarness) {
			h.credStore.items[acctB] = "sk-b"
			if _, err := h.svc.Settings(); err != nil {
				t.Fatalf("Settings: %v", err)
			}
		}},
		{"locked", func(h *applyHarness) {
			h.credStore.probe = storeLocked
			if _, err := h.svc.Settings(); err != nil {
				t.Fatalf("Settings: %v", err)
			}
		}},
		{"found, then a refresh saw the store gone", func(h *applyHarness) {
			h.credStore.items[acctB] = "sk-b"
			if _, err := h.svc.Settings(); err != nil {
				t.Fatalf("Settings: %v", err)
			}
			h.credStore.mu.Lock()
			h.credStore.probe = storeUnavailable
			h.credStore.mu.Unlock()
			if _, err := h.svc.Settings(); err != nil {
				t.Fatalf("Settings: %v", err)
			}
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := newApplyHarness(t, keylessAgentBJSON)
			tc.prime(h)
			before := h.targetBytes(t)
			h.credStore.mu.Lock()
			h.credStore.probe = storeUnavailable
			h.credStore.defaultDelErr = ErrCredentialStoreUnavailable
			h.credStore.mu.Unlock()

			res, err := h.svc.ApplySettings(h.request(t, Change{Kind: changeKindProviderKeyClear, Name: "b"}))
			if err != nil {
				t.Fatalf("ApplySettings: %v", err)
			}
			if err := validateSettingsApplyResult(res); err != nil {
				t.Fatalf("invalid result: %v (%+v)", err, res)
			}
			want := Diagnostic{Code: codeKeyDestinationChanged, SubjectKind: "provider", SubjectName: "b", Blocking: true}
			if res.Status != "diagnostics" || len(res.Diagnostics) != 1 || res.Diagnostics[0] != want {
				t.Fatalf("result = %+v, want one %+v", res, want)
			}
			if !bytes.Equal(before, h.targetBytes(t)) {
				t.Fatal("file changed despite the refusal")
			}
			if _, _, _, d := h.credStore.counts(); d != 0 {
				t.Fatalf("delCalls = %d, want 0", d)
			}
		})
	}
}

// Deleting a removed provider's stored key has key-clear's and key-migrate's
// guard: only the applied config's own store-read key is deleted. A profile
// draft must not delete the applied config's item, and a provider whose key
// is a file literal or an env reference has none to delete.
func TestRemoveDeleteStoredKeyGuards(t *testing.T) {
	const bodyFmt = `{
  "providers": {
    "a": {"base_url": "http://127.0.0.1:11434", "api_format": "ollama"},
    "unused": {"base_url": "https://api.example.com/v1", "api_format": "openai-compat"%s}
  },
  "models": {"m": {"name": "m", "provider": "a", "type": "dense", "capabilities": ["chat","stream","tool_call"]}},
  "defaults": {"agent": "m"}
}`
	removeUnused := []Change{{Kind: changeKindProviderRemove, Name: "unused", DeleteStoredKey: true}}
	applied := func(rev string) SettingsApplyRequest {
		return SettingsApplyRequest{TargetRevision: &rev, Source: ApplySource{Kind: applySourceApplied}, Changes: removeUnused, Keys: map[string]string{}}
	}
	t.Setenv("FIRN_REMOVE_KEY_REF", "sk-env")
	for _, tc := range []struct {
		name    string
		key     string
		request func(body, rev string) SettingsApplyRequest
	}{
		{"file literal", `, "api_key": "sk-file"`, func(_, rev string) SettingsApplyRequest { return applied(rev) }},
		{"env reference", `, "api_key": "${FIRN_REMOVE_KEY_REF}"`, func(_, rev string) SettingsApplyRequest { return applied(rev) }},
		{"profile source", "", func(body, rev string) SettingsApplyRequest {
			stageUserProfile(t, "staged", body)
			return profileSourceRequest(rev, profileBodyRevision(body), removeUnused, nil)
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			body := fmt.Sprintf(bodyFmt, tc.key)
			stageApplyTarget(t, body)
			prepared, res, _ := prepareSettingsApply(context.Background(), tc.request(body, stagedTargetRevision(t)), applyModeExisting, storeAvailable)
			want := Diagnostic{Code: codeInvalidArgument, SubjectKind: "provider", SubjectName: "unused", Blocking: true}
			if res == nil || len(res.Diagnostics) != 1 || res.Diagnostics[0] != want {
				var ops []storeOp
				if prepared != nil {
					ops = prepared.storeOps
				}
				t.Fatalf("prepare = (ops %+v, %+v), want one %+v", ops, res, want)
			}
		})
	}
}

// A ${NAME} key reference to a variable that is unset (or empty) now would be
// saved and then fail the reloaded config, disabling Golem. Every source
// refuses it the way the applied source's own parse does; the profile loader's
// LookupEnv says every variable exists, so it cannot be the check.
func TestKeySetEnvReferenceMustResolve(t *testing.T) {
	const endpoint = "https://api.example.com/v1"
	body := strings.Replace(keylessAgentBJSON, "http://127.0.0.1:11434", endpoint, 1)
	fmtOAI := "openai-compat"
	ep := endpoint
	setB := Change{Kind: changeKindProviderKeySet, Name: "b"}
	t.Setenv("FIRN_KEY_REF_SET", "sk-env")
	t.Setenv("FIRN_KEY_REF_EMPTY", "")
	want := Diagnostic{Code: codeKeyReferenceUnavailable, SubjectKind: "provider", SubjectName: "b", Blocking: true}

	for _, source := range []string{applySourceApplied, applySourceProfile, applySourceBlank} {
		for _, tc := range []struct {
			value   string
			refused bool
		}{
			{"${FIRN_DEFINITELY_UNSET}", true},
			{"${FIRN_KEY_REF_EMPTY}", true},
			{"sk-${FIRN_KEY_REF_SET}-${FIRN_DEFINITELY_UNSET}", true},
			{"${FIRN_KEY_REF_SET}", false},
		} {
			t.Run(source+"/"+tc.value, func(t *testing.T) {
				stageApplyTarget(t, body)
				rev := stagedTargetRevision(t)
				keys := map[string]string{"b": tc.value}
				var req SettingsApplyRequest
				switch source {
				case applySourceApplied:
					req = SettingsApplyRequest{TargetRevision: &rev, Source: ApplySource{Kind: applySourceApplied}, Changes: []Change{setB}, Keys: keys}
				case applySourceProfile:
					stageUserProfile(t, "staged", body)
					req = profileSourceRequest(rev, profileBodyRevision(body), []Change{setB}, keys)
				case applySourceBlank:
					req = SettingsApplyRequest{TargetRevision: &rev, Source: ApplySource{Kind: applySourceBlank}, Changes: []Change{
						{Kind: changeKindProviderAdd, Name: "b", Endpoint: &ep, APIFormat: &fmtOAI},
						routeChange(useCaseAgent, "b", "m", "chat", "stream", "tool_call"),
						setB,
					}, Keys: keys}
				}
				_, res, _ := prepareSettingsApply(context.Background(), req, applyModeExisting, storeAvailable)
				if !tc.refused {
					if res != nil {
						t.Fatalf("a set reference was refused: %+v", *res)
					}
					return
				}
				if res == nil || len(res.Diagnostics) != 1 || res.Diagnostics[0] != want {
					t.Fatalf("prepare = %+v, want one %+v", res, want)
				}
			})
		}
	}
}

// A close request that comes before Apply reaches the backend ends that
// Apply's store wait too: the frontend's Apply may still be on its way when
// the user quits, and an unlock prompt must not hold the close past the
// backstop. It probes nothing, starts no store call and writes nothing: it is
// busy, so the same request retries. Once the close is cancelled, Apply waits
// on the store again.
func TestApplyAfterCloseRequestWaitsOnNothing(t *testing.T) {
	h := newApplyHarness(t, keylessAgentBJSON)
	h.svc.credStore = h.credStore.slotted()
	acctB, _ := credentialAccountForURL("b", "http://127.0.0.1:11434")
	h.credStore.mu.Lock()
	h.credStore.setFn = func(context.Context, string, string) error {
		t.Error("Set ran while a close was pending")
		return nil
	}
	h.credStore.mu.Unlock()
	before := h.targetBytes(t)

	h.svc.CancelApplyStoreWait()
	req := h.request(t, Change{Kind: changeKindProviderKeySet, Name: "b"})
	req.Keys = map[string]string{"b": "sk-b"}
	req.KeyDestination = keyDestinationStore
	res, err := h.svc.ApplySettings(req)
	if err != nil || res.Status != "busy" {
		t.Fatalf("ApplySettings = (%+v, %v), want busy", res, err)
	}
	if probes, _, _, _ := h.credStore.counts(); probes != 0 {
		t.Fatalf("probes = %d, want none while a close is pending", probes)
	}
	if after := h.targetBytes(t); !bytes.Equal(before, after) {
		t.Fatalf("models.json changed while a close was pending:\n%s", after)
	}

	h.svc.ResumeApplyStoreWait()
	h.credStore.mu.Lock()
	h.credStore.setFn = nil
	h.credStore.mu.Unlock()
	res, err = h.svc.ApplySettings(req)
	if err != nil || res.Status != "applied" || res.CredentialOutcome != credentialOutcomeApplied {
		t.Fatalf("ApplySettings after the close was cancelled = (%+v, %v), want applied", res, err)
	}
	if got, _ := h.credStore.getItem(acctB); got != "sk-b" {
		t.Fatalf("stored key = %q, want sk-b", got)
	}
}

// Apply's own probe that finds the store drops an unavailable a turn read
// while it ran, as a refresh's probe does: a refused Apply runs no refresh
// afterwards, and the agent must not keep sending keyless.
func TestApplyProbeFindingTheStoreDropsAnOverlappingUnavailable(t *testing.T) {
	const body = `{
  "providers": {
    "a": {"base_url": "https://a.example.com/v1", "api_format": "openai-compat"},
    "b": {"base_url": "http://127.0.0.1:11434", "api_format": "openai-compat"}
  },
  "models": {"m": {"name": "m", "provider": "a", "type": "dense", "capabilities": ["chat","stream","tool_call"]}},
  "defaults": {"agent": "m"}
}`
	h := newApplyHarness(t, body)
	acctA, _ := credentialAccountForURL("a", "https://a.example.com/v1")
	h.credStore.mu.Lock()
	h.credStore.getFn = func(context.Context, string) (string, error) {
		return "", ErrCredentialStoreUnavailable
	}
	h.credStore.probeFn = func(context.Context) string {
		h.svc.ensureAgentCredential() // a turn's read while the probe connects
		return storeAvailable
	}
	h.credStore.mu.Unlock()

	req := h.request(t, Change{Kind: changeKindProviderKeySet, Name: "b"})
	req.Keys = map[string]string{"b": "sk-b"}
	req.KeyDestination = keyDestinationFile // the form last saw no store
	res, err := h.svc.ApplySettings(req)
	if err != nil || res.Status != "diagnostics" || len(res.Diagnostics) != 1 || res.Diagnostics[0].Code != codeKeyDestinationChanged {
		t.Fatalf("ApplySettings = (%+v, %v), want key_destination_changed", res, err)
	}
	if e, ok := h.svc.creds.get(acctA); ok && e.State == credUnavailable {
		t.Fatalf("agent entry = %+v, want the unavailable dropped so the next send looks again", e)
	}
}

// Apply decides whether to probe by the discovery branch it sees first. A
// working-directory file it skipped the probe for can be gone by preparation,
// which then finds the user config: that target's key destination was never
// probed, and the cached "no store" could put a key in plaintext a probe would
// refuse. The Apply is a target conflict instead.
func TestApplySkippedProbeForAnotherOriginIsATargetConflict(t *testing.T) {
	const body = `{
  "providers": {"b": {"base_url": "http://127.0.0.1:11434", "api_format": "openai-compat"}},
  "models": {"m": {"name": "m", "provider": "b", "type": "dense", "capabilities": ["chat","stream","tool_call"]}},
  "defaults": {"agent": "m"}
}`
	h := newApplyHarness(t, "")
	userPath := mustCreateTargetPath(t)
	if err := os.MkdirAll(filepath.Dir(userPath), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(userPath, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	tk := h.svc.creds.begin()
	h.svc.creds.publishStoreState(tk, tk, storeUnavailable, false) // Settings last saw no store
	h.credStore.mu.Lock()
	h.credStore.probeFn = func(context.Context) string { return storeAvailable } // it is back
	h.credStore.mu.Unlock()
	req := h.request(t, Change{Kind: changeKindProviderKeySet, Name: "b"})
	req.TargetRevision = stringPtr(stagedTargetRevision(t))
	req.Keys = map[string]string{"b": "sk-b"}
	req.KeyDestination = keyDestinationFile
	if err := os.WriteFile("models.json", []byte(body), 0o600); err != nil { // cwd is the harness's temp dir
		t.Fatal(err)
	}

	h.svc.bindingGate.RLock()
	type result struct {
		res SettingsApplyResult
		err error
	}
	done := make(chan result, 1)
	go func() {
		res, err := h.svc.ApplySettings(req)
		done <- result{res, err}
	}()
	for h.svc.bindingGate.TryRLock() { // until Apply, past its probe decision, waits to write
		h.svc.bindingGate.RUnlock()
		runtime.Gosched()
	}
	if err := os.Remove("models.json"); err != nil {
		t.Fatal(err)
	}
	h.svc.bindingGate.RUnlock()
	r := <-done

	if r.err != nil || r.res.Status != "conflict" || r.res.Conflict != "target" {
		t.Fatalf("ApplySettings = (%+v, %v), want a target conflict", r.res, r.err)
	}
	if raw, _ := os.ReadFile(userPath); strings.Contains(string(raw), "sk-b") {
		t.Fatalf("the key reached the user config in plaintext:\n%s", raw)
	}
}

// The origin check comes before any rule preparation applies to the target:
// a byte-identical working-directory file that appeared during the probe must
// not refuse the key as a working-directory config and leave the rest of the
// draft ready to apply to that file. It is a target conflict to review.
func TestApplyOriginChangeIsAConflictBeforeWorkingDirectoryRules(t *testing.T) {
	const body = `{
  "providers": {"b": {"base_url": "http://127.0.0.1:11434", "api_format": "openai-compat"}},
  "models": {"m": {"name": "m", "provider": "b", "type": "dense", "capabilities": ["chat","stream","tool_call"]}},
  "defaults": {"agent": "m"}
}`
	h := newApplyHarness(t, "")
	userPath := mustCreateTargetPath(t)
	if err := os.MkdirAll(filepath.Dir(userPath), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(userPath, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	h.credStore.mu.Lock()
	h.credStore.probeFn = func(context.Context) string {
		if err := os.WriteFile("models.json", []byte(body), 0o600); err != nil { // cwd is the harness's temp dir
			t.Error(err)
		}
		return storeAvailable
	}
	h.credStore.mu.Unlock()
	req := h.request(t, Change{Kind: changeKindProviderKeySet, Name: "b"})
	req.TargetRevision = stringPtr(stagedTargetRevision(t))
	req.Keys = map[string]string{"b": "sk-b"}
	req.KeyDestination = keyDestinationStore

	res, err := h.svc.ApplySettings(req)
	if err != nil || res.Status != "conflict" || res.Conflict != "target" || res.Projection == nil {
		t.Fatalf("ApplySettings = (%+v, %v), want a target conflict with the reloaded projection", res, err)
	}
}

// The origin check also comes before a load failure that only the new origin
// raises: a working-directory copy of a config with a ${NAME} key reference
// refuses to load there, and that refusal must not stand in for the conflict,
// or the rest of the draft stays ready to apply without review. A target that
// did not load carries no projection.
func TestApplyOriginChangeIsAConflictBeforeTheNewOriginLoadRefusal(t *testing.T) {
	const body = `{
  "providers": {
    "b": {"base_url": "http://127.0.0.1:11434", "api_format": "openai-compat"},
    "e": {"base_url": "https://env.example.com/v1", "api_format": "openai-compat", "api_key": "${FIRN_TEST_ORIGIN_REF}"}
  },
  "models": {"m": {"name": "m", "provider": "b", "type": "dense", "capabilities": ["chat","stream","tool_call"]}},
  "defaults": {"agent": "m"}
}`
	h := newApplyHarness(t, "")
	t.Setenv("FIRN_TEST_ORIGIN_REF", "sk-env") // the user config loads; the working-directory copy refuses it
	userPath := mustCreateTargetPath(t)
	if err := os.MkdirAll(filepath.Dir(userPath), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(userPath, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	h.credStore.mu.Lock()
	h.credStore.probeFn = func(context.Context) string {
		if err := os.WriteFile("models.json", []byte(body), 0o600); err != nil { // cwd is the harness's temp dir
			t.Error(err)
		}
		return storeAvailable
	}
	h.credStore.mu.Unlock()
	req := h.request(t, Change{Kind: changeKindProviderKeySet, Name: "b"})
	req.TargetRevision = stringPtr(stagedTargetRevision(t))
	req.Keys = map[string]string{"b": "sk-b"}
	req.KeyDestination = keyDestinationStore

	res, err := h.svc.ApplySettings(req)
	if err != nil || res.Status != "conflict" || res.Conflict != "target" || res.Projection != nil {
		t.Fatalf("ApplySettings = (%+v, %v), want a target conflict without a projection", res, err)
	}
}

// A store write can hold Apply's save off for as long as an unlock prompt
// stays open. If discovery no longer finds the prepared file meanwhile (the
// GO_LLM_CONFIG link now names another, or the file moved away), the save is
// a target conflict, as an edit outside Firn would be: never a write to a
// file that stopped being active, nor a save failure that asks to Apply again.
func TestApplySaveAfterStoreWriteChecksTheTargetIsStillActive(t *testing.T) {
	const keyed = `{
  "providers": {
    "b": {"base_url": "http://127.0.0.1:11434", "api_format": "openai-compat", "api_key": "sk-1"}
  },
  "models": {"m": {"name": "m", "provider": "b", "type": "dense", "capabilities": ["chat","stream","tool_call"]}},
  "defaults": {"agent": "m"}
}`
	for _, tc := range []struct {
		name    string
		viaLink bool
		change  func(t *testing.T, h *applyHarness, link string)
	}{
		{"link repointed", true, func(t *testing.T, h *applyHarness, link string) {
			other := filepath.Join(filepath.Dir(link), "other.json")
			if err := os.WriteFile(other, []byte(keyed), 0o600); err != nil {
				t.Error(err)
			}
			if err := os.Remove(link); err != nil {
				t.Error(err)
			}
			if err := os.Symlink(other, link); err != nil {
				t.Error(err)
			}
		}},
		{"moved away", false, func(t *testing.T, h *applyHarness, _ string) {
			if err := os.Rename(h.path, h.path+".moved"); err != nil {
				t.Error(err)
			}
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := newApplyHarness(t, keyed)
			link := filepath.Join(t.TempDir(), "models.json")
			if tc.viaLink {
				if err := os.Symlink(h.path, link); err != nil {
					t.Fatal(err)
				}
				t.Setenv("GO_LLM_CONFIG", link)
			}
			before := h.targetBytes(t)
			h.credStore.mu.Lock()
			h.credStore.setFn = func(_ context.Context, account, secret string) error {
				tc.change(t, h, link) // while the unlock prompt is open
				h.credStore.mu.Lock()
				h.credStore.items[account] = secret
				h.credStore.mu.Unlock()
				return nil
			}
			h.credStore.mu.Unlock()

			res, err := h.svc.ApplySettings(h.request(t, Change{Kind: changeKindProviderKeyMigrate, Name: "b"}))
			if err != nil || res.Status != "conflict" || res.Conflict != "target" || res.CredentialOutcome != credentialOutcomeApplied {
				t.Fatalf("ApplySettings = (%+v, %v), want a target conflict with the key stored", res, err)
			}
			if tc.viaLink {
				if after := h.targetBytes(t); !bytes.Equal(before, after) {
					t.Fatalf("the file that stopped being active was written:\n%s", after)
				}
			}
		})
	}
}

// targetStillActive also compares the origin: the same file reached from
// another discovery branch is read under that branch's rules (a working
// directory config refuses key references), so it is not the prepared target.
func TestTargetStillActiveComparesOrigin(t *testing.T) {
	path := stageApplyTarget(t, keylessAgentBJSON)
	resolved, err := canonicalizeConfigSource(path)
	if err != nil {
		t.Fatal(err)
	}
	if !targetStillActive(applyModeExisting, settingsWriteTarget{path: resolved, origin: originEnv}) {
		t.Fatal("the prepared target is not active")
	}
	if targetStillActive(applyModeExisting, settingsWriteTarget{path: resolved, origin: originUserConfig}) {
		t.Fatal("the same file under another origin counts as the prepared target")
	}
}

// A target moved away between the recheck and the save is a conflict, never a
// save failure that asks for Apply again.
func TestReplaceTargetMovedAwayIsAConflict(t *testing.T) {
	stageApplyTarget(t, keylessAgentBJSON)
	doc, loaded, err := loadAgentConfigDocument()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(loaded.SourcePath, loaded.SourcePath+".moved"); err != nil {
		t.Fatal(err)
	}
	err = replaceTarget(doc, settingsWriteTarget{path: loaded.SourcePath, origin: loaded.Origin, revision: loaded.Revision})
	if _, refusal := saveOutcome(err); refusal == nil || refusal.Conflict != "target" {
		t.Fatalf("replaceTarget on a moved target = %v -> %+v, want a target conflict", err, refusal)
	}
}

// The same holds for Create: a file that appears where discovery looks first
// while the unlock prompt is open would leave the new file shadowed, so the
// Create is the target conflict it would have been before the store write.
func TestCreateAfterStoreWriteChecksNothingAppeared(t *testing.T) {
	h := newApplyHarness(t, "")
	path := mustCreateTargetPath(t)
	h.credStore.mu.Lock()
	h.credStore.setFn = func(_ context.Context, account, secret string) error {
		if err := os.WriteFile("models.json", []byte(`{}`), 0o600); err != nil { // cwd is the harness's temp dir
			t.Error(err)
		}
		h.credStore.mu.Lock()
		h.credStore.items[account] = secret
		h.credStore.mu.Unlock()
		return nil
	}
	h.credStore.mu.Unlock()
	req := bootstrapRequest()
	req.Changes = append(req.Changes, Change{Kind: changeKindProviderKeySet, Name: "ollama"})
	req.Keys = map[string]string{"ollama": "sk-typed"}
	req.KeyDestination = keyDestinationStore

	res, err := h.svc.CreateSettings(req)
	if err != nil || res.Status != "conflict" || res.Conflict != "target" || res.CredentialOutcome != credentialOutcomeApplied {
		t.Fatalf("CreateSettings = (%+v, %v), want a target conflict with the key stored", res, err)
	}
	if _, err := os.Lstat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("the shadowed create target was written (Lstat err %v)", err)
	}
}

// An Apply that needs the store while a close is pending is busy whether the
// close came before its probe or during it. Deciding by the cached state
// instead could write a key to models.json in plaintext that a fresh probe
// would refuse: the store came back after the form last saw it unavailable.
func TestApplyDuringPendingCloseWritesNothing(t *testing.T) {
	for _, tc := range []struct {
		name        string
		destination string
		duringProbe bool
	}{
		{"file key over a stale unavailable", keyDestinationFile, false},
		{"store key, close during the probe", keyDestinationStore, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := newApplyHarness(t, keylessAgentBJSON)
			h.credStore.probe = storeUnavailable
			if _, err := h.svc.Settings(); err != nil {
				t.Fatalf("Settings: %v", err)
			}
			h.credStore.mu.Lock()
			h.credStore.probe = storeAvailable // back since the form saw it
			h.credStore.setFn = func(context.Context, string, string) error {
				t.Error("Set ran while a close was pending")
				return nil
			}
			probing := make(chan struct{})
			if tc.duringProbe {
				h.credStore.probeFn = func(ctx context.Context) string {
					close(probing)
					<-ctx.Done()
					return storeAvailable
				}
			}
			h.credStore.mu.Unlock()
			before := h.targetBytes(t)

			req := h.request(t, Change{Kind: changeKindProviderKeySet, Name: "b"})
			req.Keys = map[string]string{"b": "sk-b"}
			req.KeyDestination = tc.destination
			if !tc.duringProbe {
				h.svc.CancelApplyStoreWait()
			} else {
				go func() {
					<-probing
					h.svc.CancelApplyStoreWait()
				}()
			}
			res, err := h.svc.ApplySettings(req)
			if err != nil || res.Status != "busy" {
				t.Fatalf("ApplySettings = (%+v, %v), want busy", res, err)
			}
			if after := h.targetBytes(t); !bytes.Equal(before, after) {
				t.Fatalf("models.json changed while a close was pending:\n%s", after)
			}
		})
	}
}

// A key change that touches only the store leaves models.json as the user
// wrote it, hand formatting included: the document does not change, so there
// is nothing to save. The file is still checked: one edited outside Firn
// while the store call ran is a conflict, as any save would report.
func TestApplyStoreOnlyKeyChangeKeepsFileBytes(t *testing.T) {
	const handFormatted = "{\n\t\"providers\":   {\"b\": {\"base_url\": \"http://127.0.0.1:11434\",\n\t\t\"api_format\": \"openai-compat\"}},\n" +
		"\t\"models\": {\"m\": {\"name\": \"m\", \"provider\": \"b\", \"type\": \"dense\", \"capabilities\": [\"chat\",\"stream\",\"tool_call\"]}},\n" +
		"\t\"defaults\": {\"agent\": \"m\"}\n}\n"
	acctB, _ := credentialAccountForURL("b", "http://127.0.0.1:11434")
	keySet := func(h *applyHarness, key string) SettingsApplyRequest {
		req := h.request(t, Change{Kind: changeKindProviderKeySet, Name: "b"})
		req.Keys = map[string]string{"b": key}
		req.KeyDestination = keyDestinationStore
		return req
	}

	t.Run("set, rotate, clear", func(t *testing.T) {
		h := newApplyHarness(t, handFormatted)
		before := h.targetBytes(t)
		for _, req := range []SettingsApplyRequest{
			keySet(h, "sk-v1"),
			keySet(h, "sk-v2"),
			h.request(t, Change{Kind: changeKindProviderKeyClear, Name: "b"}),
		} {
			res, err := h.svc.ApplySettings(req)
			if err != nil || res.Status != "applied" || res.CredentialOutcome != credentialOutcomeApplied {
				t.Fatalf("ApplySettings = (%+v, %v), want applied", res, err)
			}
			if after := h.targetBytes(t); !bytes.Equal(before, after) {
				t.Fatalf("a store-only key change rewrote models.json:\n%s", after)
			}
		}
		if _, ok := h.credStore.getItem(acctB); ok {
			t.Fatal("the cleared key is still stored")
		}
	})

	// A key models.json holds itself is a document change, and is saved.
	for _, tc := range []struct {
		name, key, destination, probe string
	}{
		{"literal to models.json", "sk-plain", keyDestinationFile, storeUnavailable},
		{"reference", "${FIRN_STORE_ONLY_REF}", "", storeAvailable},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("FIRN_STORE_ONLY_REF", "sk-env")
			h := newApplyHarness(t, handFormatted)
			h.credStore.probe = tc.probe
			before := h.targetBytes(t)
			req := h.request(t, Change{Kind: changeKindProviderKeySet, Name: "b"})
			req.Keys = map[string]string{"b": tc.key}
			req.KeyDestination = tc.destination
			res, err := h.svc.ApplySettings(req)
			if err != nil || res.Status != "applied" {
				t.Fatalf("ApplySettings = (%+v, %v), want applied", res, err)
			}
			if after := h.targetBytes(t); bytes.Equal(before, after) || !bytes.Contains(after, []byte(tc.key)) {
				t.Fatalf("models.json = %s, want it saved with %s", after, tc.key)
			}
		})
	}

	t.Run("moved away meanwhile", func(t *testing.T) {
		h := newApplyHarness(t, handFormatted)
		h.credStore.mu.Lock()
		h.credStore.setFn = func(_ context.Context, account, secret string) error {
			if err := os.Rename(h.path, h.path+".moved"); err != nil {
				t.Error(err)
			}
			h.credStore.mu.Lock()
			h.credStore.items[account] = secret
			h.credStore.mu.Unlock()
			return nil
		}
		h.credStore.mu.Unlock()
		res, err := h.svc.ApplySettings(keySet(h, "sk-v1"))
		if err != nil || res.Status != "conflict" || res.Conflict != "target" {
			t.Fatalf("ApplySettings = (%+v, %v), want a target conflict", res, err)
		}
	})

	t.Run("edited outside Firn meanwhile", func(t *testing.T) {
		h := newApplyHarness(t, handFormatted)
		edited := []byte(strings.Replace(handFormatted, "\"m\"}\n}", "\"m\"}, \"note\": 1\n}", 1))
		h.credStore.mu.Lock()
		h.credStore.setFn = func(_ context.Context, account, secret string) error {
			if err := os.WriteFile(h.path, edited, 0o600); err != nil {
				t.Error(err)
			}
			h.credStore.mu.Lock()
			h.credStore.items[account] = secret
			h.credStore.mu.Unlock()
			return nil
		}
		h.credStore.mu.Unlock()
		res, err := h.svc.ApplySettings(keySet(h, "sk-v1"))
		if err != nil || res.Status != "conflict" || res.Conflict != "target" {
			t.Fatalf("ApplySettings = (%+v, %v), want a target conflict", res, err)
		}
		if after := h.targetBytes(t); !bytes.Equal(after, edited) {
			t.Fatalf("models.json = %s, want the outside edit kept", after)
		}
	})
}

// An operation kind runStoreOps does not know is refused before it reaches the
// store: it never falls through to a Delete, which cannot be undone.
func TestRunStoreOpsRefusesAnUnknownKind(t *testing.T) {
	svc, fake := newStoreService(t, threeKeylessProvidersJSON)
	acct, ok := credentialAccountForURL("a", "https://a.example.com/v1")
	if !ok {
		t.Fatal("no account for a")
	}
	fake.items[acct] = "sk-a"

	outcome, done, failed := svc.runStoreOps(svc.storeCtx, []storeOp{{Provider: "a", Account: acct}})

	if outcome != credentialOutcomeUnchanged || len(done) != 0 || failed == nil || failed.Account != acct {
		t.Fatalf("runStoreOps = (%q, %v, %+v), want unchanged with the op failed", outcome, done, failed)
	}
	fake.mu.Lock()
	defer fake.mu.Unlock()
	if fake.delCalls != 0 || fake.setCalls != 0 || fake.items[acct] != "sk-a" {
		t.Fatalf("store calls: delete=%d set=%d, item=%q; want none and the item kept", fake.delCalls, fake.setCalls, fake.items[acct])
	}
}

// A first configuration created with a typed key stores the key, writes a
// models.json without it, and shows the key as stored.
func TestCreateWithStoredKeyStoresItAndWritesNoKey(t *testing.T) {
	h := newApplyHarness(t, "")
	path := mustCreateTargetPath(t)
	req := bootstrapRequest()
	req.Changes = append(req.Changes, Change{Kind: changeKindProviderKeySet, Name: "ollama"})
	req.Keys = map[string]string{"ollama": "sk-typed"}
	req.KeyDestination = keyDestinationStore

	res, err := h.svc.CreateSettings(req)
	if err != nil || res.Status != "applied" || res.CredentialOutcome != credentialOutcomeApplied {
		t.Fatalf("CreateSettings = (%+v, %v), want applied with the key stored", res, err)
	}
	body, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read the created models.json: %v", err)
	}
	if bytes.Contains(body, []byte("sk-typed")) || bytes.Contains(body, []byte(`"api_key"`)) {
		t.Fatalf("models.json = %s, want no api_key", body)
	}
	acct, ok := credentialAccountForURL("ollama", "http://localhost:11434")
	if !ok {
		t.Fatal("no account for ollama")
	}
	h.credStore.mu.Lock()
	stored := h.credStore.items[acct]
	h.credStore.mu.Unlock()
	if stored != "sk-typed" {
		t.Fatalf("stored key = %q, want sk-typed", stored)
	}
	if res.Projection == nil {
		t.Fatal("applied result has no projection")
	}
	i := slices.IndexFunc(res.Projection.Providers, func(p ProviderProjection) bool { return p.Name == "ollama" })
	if i < 0 {
		t.Fatalf("projection has no ollama provider: %+v", res.Projection.Providers)
	}
	if p := res.Projection.Providers[i]; p.CredentialSource != "store" || p.CredentialState != "available" {
		t.Fatalf("ollama projection = %+v, want source store, state available", p)
	}
}
