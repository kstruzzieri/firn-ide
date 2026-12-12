package ai

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/kstruzzieri/go-llm/configio"
	"github.com/kstruzzieri/go-llm/fingerprint"
	"github.com/kstruzzieri/go-llm/provider"

	agenttools "github.com/kstruzzieri/go-llm/agent/tools"

	"firn/internal/filesystem"
)

// stubLLM is an openai-compat server that records every request. A request
// offering go-llm's check tool (get_time) gets a streamed get_time call; a
// Golem chat request gets a read_file call, and once the request carries that
// tool's result, a plain answer.
type stubLLM struct {
	srv  *httptest.Server
	mu   sync.Mutex
	reqs []stubRequest
}

type stubRequest struct {
	method, path string
	check        bool // offered go-llm's check tool
	toolResult   bool // carried a tool result
}

func newStubLLM(t *testing.T) *stubLLM {
	t.Helper()
	s := &stubLLM{}
	s.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		body := string(raw)
		req := stubRequest{method: r.Method, path: r.URL.Path,
			check: strings.Contains(body, `"get_time"`), toolResult: strings.Contains(body, `"role":"tool"`)}
		s.mu.Lock()
		s.reqs = append(s.reqs, req)
		s.mu.Unlock()
		if r.URL.Path != "/v1/chat/completions" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		switch {
		case req.check:
			streamToolCall(w, "get_time", `{}`)
		case !req.toolResult:
			streamToolCall(w, "read_file", `{"path":"go.mod"}`)
		default:
			streamOpenAIChat(w)
		}
	}))
	t.Cleanup(s.srv.Close)
	return s
}

func streamToolCall(w http.ResponseWriter, name, args string) {
	call, _ := json.Marshal(map[string]any{
		"model": "stub", "choices": []any{map[string]any{"index": 0, "delta": map[string]any{
			"role": "assistant", "tool_calls": []any{map[string]any{"index": 0, "id": "call_1", "type": "function",
				"function": map[string]any{"name": name, "arguments": args}}},
		}}},
	})
	_, _ = fmt.Fprintf(w, "data: %s\n\n", call)
	_, _ = fmt.Fprint(w, `data: {"model":"stub","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}`+"\n\n")
	_, _ = fmt.Fprint(w, `data: {"model":"stub","choices":[],"usage":{"prompt_tokens":2,"completion_tokens":1,"total_tokens":3}}`+"\n\n")
	_, _ = fmt.Fprint(w, "data: [DONE]\n\n")
}

func (s *stubLLM) requests() []stubRequest {
	s.mu.Lock()
	defer s.mu.Unlock()
	return slices.Clone(s.reqs)
}

// sharedStoreOf opens go-llm's shared store where the sandbox's Service will
// look for it, as golem (or a later Firn check) would.
func sharedStoreOf(t *testing.T) *fingerprint.SharedStore {
	t.Helper()
	s, err := fingerprint.OpenSharedStore(context.Background(), os.Getenv, "")
	if err != nil || s.Status() != fingerprint.StoreFile {
		t.Fatalf("OpenSharedStore = %v, %v; want a file store", s, err)
	}
	t.Cleanup(func() { _ = s.Close() })
	return s
}

func modelByRole(t *testing.T, p SettingsProjection, role string) ModelProjection {
	t.Helper()
	for _, m := range p.Models {
		if m.Role == role {
			return m
		}
	}
	t.Fatalf("no model %q in %+v", role, p.Models)
	return ModelProjection{}
}

func evidenceOf(m ModelProjection, capability string) CapabilityEvidence {
	for _, e := range m.CapabilityFacts.Evidence {
		if e.Capability == capability {
			return e
		}
	}
	return CapabilityEvidence{}
}

func withRealRunner(svc *Service) {
	svc.newRunner = func(ctx context.Context, root string, target providerTarget,
		guard agenttools.ScopeGuard, sessions sessionStore) (Runner, error) {
		return NewGolemRunner(ctx, root, target, guard, sessions, "")
	}
}

// The #459 end to end: a model with no capabilities list is checked (go-llm's
// RunCheck, standing in for golem or #496's Check and use), assigned to Golem
// the way the picker stages it, applied, Firn restarts, and Golem chat runs a
// tool call on it. Firn itself sends nothing but the chat: no listing and no
// probe at startup, view, Apply, restart or routing.
func TestEvidenceCheckAssignApplyRestartChat(t *testing.T) {
	llm := newStubLLM(t)
	body := fmt.Sprintf(`{
  "providers": {"stub": {"base_url": %q, "api_format": "openai-compat"}},
  "models": {
    "agent-m": {"name": "agent-model", "provider": "stub", "type": "dense", "capabilities": ["chat", "stream", "tool_call"]},
    "cand-m": {"name": "acme/stub-coder", "provider": "stub", "type": "dense"}
  },
  "defaults": {"agent": "agent-m"}
}`, llm.srv.URL)
	h := newApplyHarness(t, body)
	withRealRunner(h.svc)

	// Before any check: the candidate's tool support is not verified.
	p, err := h.svc.Settings()
	if err != nil {
		t.Fatalf("Settings: %v", err)
	}
	if e := evidenceOf(modelByRole(t, p, "cand-m"), "tool_call"); e.State != "unknown" {
		t.Fatalf("tool_call before the check = %+v, want unknown", e)
	}

	// The check, as golem or #496 runs it.
	cfg := h.svc.snapshotOrBuild().loaded.Config
	store := sharedStoreOf(t)
	plan, err := configio.PlanCheck(context.Background(), "stub", []string{"acme/stub-coder"},
		provider.CapChat|provider.CapStream|provider.CapToolCall, configio.CheckOptions{Config: cfg, Store: store.Log()})
	if err != nil {
		t.Fatalf("PlanCheck: %v", err)
	}
	if err := configio.RunCheck(context.Background(), plan, configio.RunOptions{Config: cfg, Store: store.Log()}); err != nil {
		t.Fatalf("RunCheck: %v", err)
	}
	checks := len(llm.requests())
	if checks == 0 || !llm.requests()[0].check {
		t.Fatalf("check requests = %+v, want the check's own", llm.requests())
	}

	// Assign, as the picker stages it: the type's exposure, nothing asserted.
	p, err = h.svc.Settings()
	if err != nil {
		t.Fatalf("Settings: %v", err)
	}
	cand := modelByRole(t, p, "cand-m")
	if e := evidenceOf(cand, "tool_call"); e.State != "yes" || e.Source != "probe" {
		t.Fatalf("tool_call after the check = %+v, want a saved probe yes", e)
	}
	change := Change{
		Kind: changeKindRoute, UseCase: useCaseAgent,
		ModelFacts:      &ModelFacts{Provider: "stub", Model: "acme/stub-coder", Type: "dense"},
		CapabilityFacts: &CapabilityFacts{Caps: cand.CapabilityFacts.Caps, KnownCaps: cand.CapabilityFacts.KnownCaps},
		ExposedCaps:     cand.ExposedCapabilities,
	}
	res, err := h.svc.ApplySettings(h.request(t, change))
	if err != nil || res.Status != "applied" {
		t.Fatalf("ApplySettings = %+v, %v; want applied", res, err)
	}
	for role, m := range writtenModels(t, h) {
		if string(m["name"]) == `"acme/stub-coder"` {
			if _, listed := m["capabilities"]; listed {
				t.Fatalf("assigning %s wrote a capabilities list: %s", role, m["capabilities"])
			}
		}
	}

	// Restart Firn: a new Service reads the file and the store afresh.
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	if err := h.svc.Close(ctx); err != nil {
		t.Fatalf("Close: %v", err)
	}
	rec := &emitRecorder{}
	svc := NewService(context.Background(), filesystem.NewOS(), filepath.Join(t.TempDir(), "grants.json"), rec.emit, "")
	svc.credStore = newFakeCredentialStore()
	withRealRunner(svc)
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		_ = svc.Close(ctx)
	})
	repoID, _, err := svc.BindRepository(newRepo(t))
	if err != nil {
		t.Fatalf("BindRepository: %v", err)
	}
	if _, err := svc.Settings(); err != nil {
		t.Fatalf("Settings after restart: %v", err)
	}
	st, err := svc.Status(StatusRequest{RepoEpoch: repoID.RepoEpoch, WorkspaceID: "project"})
	if err != nil || !st.Available || st.Destination == nil || st.Destination.Model != "acme/stub-coder" {
		t.Fatalf("Status after restart = %+v, %v; want Golem available on acme/stub-coder", st, err)
	}
	if got := llm.requests()[checks:]; len(got) != 0 {
		t.Fatalf("startup, view, Apply, restart and routing sent %+v, want nothing", got)
	}

	// Golem chat, with a tool call.
	id := runIdentityFor(repoID, "project")
	if _, err := svc.StartTurn(context.Background(), turnFor(id)); err != nil {
		t.Fatalf("StartTurn: %v", err)
	}
	waitUntil(t, "run.finished", func() bool {
		for _, e := range rec.relayed() {
			if e.RunID == id.RunID && (e.Type == "run.finished" || e.Type == "run.failed") {
				return true
			}
		}
		return false
	})
	drainRuns(t, svc)
	for _, e := range rec.relayed() {
		if e.RunID == id.RunID && e.Type == "run.failed" {
			t.Fatalf("Golem chat failed: %s", e.Payload)
		}
	}
	chat := llm.requests()[checks:]
	if len(chat) != 2 || chat[1].toolResult == false {
		t.Fatalf("chat requests = %+v, want the tool call and its result", chat)
	}
	for _, r := range chat {
		if r.method != http.MethodPost || r.path != "/v1/chat/completions" || r.check {
			t.Fatalf("chat sent %+v: only chat requests, never a listing or a probe", r)
		}
	}
}

// An answer golem saves after Firn built its snapshot counts on the next
// view, without a check and without a reload.
func TestSettingsShowsAnAnswerGolemSavedWithoutACheck(t *testing.T) {
	h := newApplyHarness(t, hostedDenseNoList)
	repoID, _, err := h.svc.BindRepository(newRepo(t))
	if err != nil {
		t.Fatalf("BindRepository: %v", err)
	}
	status := func() Status {
		st, err := h.svc.Status(StatusRequest{RepoEpoch: repoID.RepoEpoch, WorkspaceID: "project"})
		if err != nil {
			t.Fatalf("Status: %v", err)
		}
		return st
	}
	if st := status(); st.Available || !strings.Contains(st.InitError, "not verified") {
		t.Fatalf("Status = %+v, want unavailable, saying the model is not verified (never invalid)", st)
	}
	p, err := h.svc.Settings()
	if err != nil {
		t.Fatalf("Settings: %v", err)
	}
	m := modelByRole(t, p, "agent-m")
	if e := evidenceOf(m, "tool_call"); e.State != "unknown" || e.Source != "none" {
		t.Fatalf("tool_call = %+v, want not verified: a hosted dense model with no list is not missing it", e)
	}
	if slices.Contains(m.CapabilityFacts.KnownCaps, "tool_call") {
		t.Fatal("knownCaps claims tool_call with no source answering")
	}
	store := sharedStoreOf(t)
	ep := evidenceEndpoint(t, "https://api.example.test/v1", "openai-compat")
	if err := store.Log().AppendEvidence(context.Background(),
		probeRows(t, ep, fingerprint.AdapterOpenAICompat, hostedSel.model, fingerprint.CapProbeYes, time.Now().Add(-time.Minute))...); err != nil {
		t.Fatalf("AppendEvidence: %v", err)
	}
	p, err = h.svc.Settings()
	if err != nil {
		t.Fatalf("Settings: %v", err)
	}
	m = modelByRole(t, p, "agent-m")
	if e := evidenceOf(m, "tool_call"); e.State != "yes" || e.Source != "probe" || e.CheckedAt == "" {
		t.Fatalf("tool_call = %+v, want golem's saved yes with its date", e)
	}
	if !slices.Contains(m.CapabilityFacts.Caps, "tool_call") {
		t.Fatalf("caps = %v, want tool_call counted", m.CapabilityFacts.Caps)
	}
	// The agent target reads the store when it routes, not when the snapshot
	// was built: Golem chat is available with no reload.
	if st := status(); !st.Available {
		t.Fatalf("Status = %+v, want available on golem's saved answer", st)
	}
}

const keychainProviderJSON = `{
  "providers": {
    "local": {"base_url": "http://127.0.0.1:11434"},
    "cc": {"base_url": "https://api.cc.example/v1", "api_format": "openai-compat"}
  },
  "models": {
    "agent-m": {"name": "agent-model", "provider": "local", "type": "dense", "capabilities": ["chat", "stream", "tool_call"]},
    "cc-m": {"name": "zai-org/GLM-5.2", "provider": "cc", "type": "moe"}
  },
  "defaults": {"agent": "agent-m"}
}`

const ccKeyA, ccKeyB = "sk-cc-key-aaaaaaaaaaaa", "sk-cc-key-bbbbbbbbbbbb"

// A keychain key that is not the agent's is read quietly by Settings and used
// for that projection's listing and access only (#459, for #495): the cache
// keeps no bytes for it, and another key's listing never shows.
func TestSettingsListingAndAccessForAKeychainKeyIsTransient(t *testing.T) {
	h := newApplyHarness(t, keychainProviderJSON)
	account, ok := credentialAccountForURL("cc", "https://api.cc.example/v1")
	if !ok {
		t.Fatal("no store account for cc")
	}
	h.credStore.items[account] = ccKeyA
	store := sharedStoreOf(t)
	ep := evidenceEndpoint(t, "https://api.cc.example/v1", "openai-compat")
	publish := func(key string, models ...string) {
		members := make([]fingerprint.ListingMember, 0, len(models))
		for _, m := range models {
			members = append(members, fingerprint.ListingMember{Model: m, OwnedBy: "owner-" + key})
		}
		if err := store.Log().PublishListings(context.Background(), []fingerprint.ListingPublish{{
			Endpoint: ep, Adapter: fingerprint.AdapterOpenAICompat, APIKey: key,
			StartedAt: time.Now().Add(-time.Minute), Members: members,
		}}); err != nil {
			t.Fatalf("PublishListings: %v", err)
		}
	}
	publish(ccKeyA, "zai-org/GLM-5.2", "deepseek/deepseek-v4-pro")
	publish(ccKeyB, "secret-model-of-key-b")
	if err := store.Log().RecordModelAccess(context.Background(), ep, ccKeyA, "zai-org/GLM-5.2",
		fingerprint.AccessRefused, 403, time.Now().Add(-time.Hour)); err != nil {
		t.Fatalf("RecordModelAccess: %v", err)
	}

	p, err := h.svc.Settings()
	if err != nil {
		t.Fatalf("Settings: %v", err)
	}
	var listing *ProviderListing
	for _, pr := range p.Providers {
		if pr.Name == "cc" {
			listing = pr.Listing
		}
	}
	if listing == nil || listing.Total != 2 || !slices.Equal(listing.Models, []string{"deepseek/deepseek-v4-pro", "zai-org/GLM-5.2"}) {
		t.Fatalf("cc listing = %+v, want key A's two models, namespaced names kept", listing)
	}
	if a := modelByRole(t, p, "cc-m").Access; a == nil || a.State != "refused" || a.Status != 403 {
		t.Fatalf("cc-m access = %+v, want key A's refusal", a)
	}
	if e, _ := h.svc.creds.get(account); e.Key != "" {
		t.Fatal("the cache kept a non-agent key's bytes")
	}
	raw, err := json.Marshal(p)
	if err != nil {
		t.Fatal(err)
	}
	for _, leak := range []string{ccKeyA, ccKeyB, "secret-model-of-key-b", "owner-"} {
		if strings.Contains(string(raw), leak) {
			t.Fatalf("projection carries %q: %s", leak, raw)
		}
	}

	// The key rotates to B: B's listing, and no access line (A's row is A's).
	h.credStore.items[account] = ccKeyB
	if p, err = h.svc.Settings(); err != nil {
		t.Fatalf("Settings: %v", err)
	}
	if a := modelByRole(t, p, "cc-m").Access; a != nil {
		t.Fatalf("after a key change access = %+v, want none", a)
	}
	for _, pr := range p.Providers {
		if pr.Name == "cc" && (pr.Listing == nil || !slices.Equal(pr.Listing.Models, []string{"secret-model-of-key-b"})) {
			t.Fatalf("after a key change listing = %+v, want key B's", pr.Listing)
		}
	}

	// A locked store leaves the key uncertain: no account-scoped data.
	h.credStore.defaultGetErr = errCredentialCollectionLocked
	h.credStore.probe = storeLocked
	if p, err = h.svc.Settings(); err != nil {
		t.Fatalf("Settings: %v", err)
	}
	for _, pr := range p.Providers {
		if pr.Name == "cc" && pr.Listing != nil {
			t.Fatalf("locked store: listing = %+v, want none", pr.Listing)
		}
	}

	// Retry unlocks it: the retry's own projection uses the key it just read.
	h.credStore.defaultGetErr = nil
	h.credStore.probe = storeAvailable
	if p, err = h.svc.RetryCredentials("cc"); err != nil {
		t.Fatalf("RetryCredentials: %v", err)
	}
	for _, pr := range p.Providers {
		if pr.Name == "cc" && (pr.Listing == nil || !slices.Equal(pr.Listing.Models, []string{"secret-model-of-key-b"})) {
			t.Fatalf("after a retry listing = %+v, want key B's", pr.Listing)
		}
	}
	if e, _ := h.svc.creds.get(account); e.Key != "" {
		t.Fatal("the retry left a non-agent key's bytes in the cache")
	}
}

// The projection's JSON holds no key, no account, no path and no listing of
// another key, even when a listing echoes a key or names a path.
func TestEvidenceProjectionCarriesNoSecretOrPath(t *testing.T) {
	const literal = "sk-literal-secret-0123456789"
	body := strings.Replace(hostedDenseNoList, "sk-test-key-a", literal, 1)
	h := newApplyHarness(t, body)
	store := sharedStoreOf(t)
	ep := evidenceEndpoint(t, "https://api.example.test/v1", "openai-compat")
	if err := store.Log().PublishListings(context.Background(), []fingerprint.ListingPublish{
		{Endpoint: ep, Adapter: fingerprint.AdapterOpenAICompat, APIKey: literal, StartedAt: time.Now().Add(-time.Minute),
			Members: []fingerprint.ListingMember{
				{Model: "acme/uncatalogued-7b", OwnedBy: "acct-owner-xyz"},
				{Model: "/Users/someone/.ssh/id_ed25519"},
				{Model: "~/secrets"},
				{Model: "echo-" + literal},
				{Model: "a/../b"},
			}},
		{Endpoint: ep, Adapter: fingerprint.AdapterOpenAICompat, APIKey: "sk-other-key-99999999",
			StartedAt: time.Now().Add(-time.Minute), Members: []fingerprint.ListingMember{{Model: "other-keys-model"}}},
	}); err != nil {
		t.Fatalf("PublishListings: %v", err)
	}
	if err := store.Log().AddNamedModel(context.Background(), ep, "named-by-someone"); err != nil {
		t.Fatalf("AddNamedModel: %v", err)
	}
	p, err := h.svc.Settings()
	if err != nil {
		t.Fatalf("Settings: %v", err)
	}
	raw, err := json.Marshal(p)
	if err != nil {
		t.Fatal(err)
	}
	home, _ := os.UserHomeDir()
	for _, leak := range []string{literal, "sk-other-key", "other-keys-model", "acct-owner-xyz", "named-by-someone",
		".ssh", "~/secrets", "a/../b", os.Getenv("XDG_DATA_HOME"), home, h.path, "fingerprints.db"} {
		if leak != "" && strings.Contains(string(raw), leak) {
			t.Fatalf("projection carries %q: %s", leak, raw)
		}
	}
	for _, pr := range p.Providers {
		if pr.Name == "hosted" && (pr.Listing == nil || pr.Listing.Total != 5 || !slices.Equal(pr.Listing.Models, []string{"acme/uncatalogued-7b"})) {
			t.Fatalf("hosted listing = %+v, want one model shown of five", pr.Listing)
		}
	}
}

// A memory-only store: no banner field beyond its status, answers count for
// the session, and a restart with the file store available finds none.
func TestMemoryOnlyStoreAnswersCountForTheSessionOnly(t *testing.T) {
	h := newApplyHarness(t, hostedDenseNoList)
	repo := newRepo(t)
	t.Setenv("XDG_DATA_HOME", filepath.Join(repo, ".data")) // inside the repository
	if _, _, err := h.svc.BindRepository(repo); err != nil {
		t.Fatalf("BindRepository: %v", err)
	}
	p, err := h.svc.Settings()
	if err != nil {
		t.Fatalf("Settings: %v", err)
	}
	if p.CapabilityStore != capabilityStoreMemoryOnly {
		t.Fatalf("capabilityStore = %q, want memory-only", p.CapabilityStore)
	}
	// What a session check (#496) would leave in the memory store.
	ep := evidenceEndpoint(t, "https://api.example.test/v1", "openai-compat")
	h.svc.evidence.mu.Lock()
	err = h.svc.evidence.store.Log().AppendEvidence(context.Background(),
		probeRows(t, ep, fingerprint.AdapterOpenAICompat, hostedSel.model, fingerprint.CapProbeYes, time.Now())...)
	h.svc.evidence.mu.Unlock()
	if err != nil {
		t.Fatalf("AppendEvidence: %v", err)
	}
	if p, err = h.svc.Settings(); err != nil {
		t.Fatalf("Settings: %v", err)
	}
	if !slices.Contains(modelByRole(t, p, "agent-m").CapabilityFacts.Caps, "tool_call") {
		t.Fatal("a memory-only answer must count for the session")
	}

	// Restart with the file store available: the session's answer is gone.
	t.Setenv("XDG_DATA_HOME", t.TempDir())
	svc := NewService(context.Background(), filesystem.NewOS(), filepath.Join(t.TempDir(), "grants.json"), nil, "")
	svc.credStore = newFakeCredentialStore()
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		_ = svc.Close(ctx)
	})
	if p, err = svc.Settings(); err != nil {
		t.Fatalf("Settings after restart: %v", err)
	}
	if p.CapabilityStore != capabilityStoreFile {
		t.Fatalf("capabilityStore after restart = %q, want file", p.CapabilityStore)
	}
	if e := evidenceOf(modelByRole(t, p, "agent-m"), "tool_call"); e.State != "unknown" {
		t.Fatalf("tool_call after restart = %+v, want as before the check", e)
	}
}

// An Apply that stores a provider's key in the keychain uses that key for its
// own result's listing and access (#459, for #495), and keeps no bytes of it.
func TestApplyResultUsesTheKeyItStored(t *testing.T) {
	h := newApplyHarness(t, keychainProviderJSON)
	store := sharedStoreOf(t)
	ep := evidenceEndpoint(t, "https://api.cc.example/v1", "openai-compat")
	if err := store.Log().PublishListings(context.Background(), []fingerprint.ListingPublish{{
		Endpoint: ep, Adapter: fingerprint.AdapterOpenAICompat, APIKey: ccKeyA,
		StartedAt: time.Now().Add(-time.Minute), Members: []fingerprint.ListingMember{{Model: "zai-org/GLM-5.2"}},
	}}); err != nil {
		t.Fatalf("PublishListings: %v", err)
	}
	req := h.request(t, Change{Kind: changeKindProviderKeySet, Name: "cc"})
	req.Keys = map[string]string{"cc": ccKeyA}
	req.KeyDestination = keyDestinationStore
	res, err := h.svc.ApplySettings(req)
	if err != nil || res.Status != "applied" || res.Projection == nil {
		t.Fatalf("ApplySettings = %+v, %v; want applied with a projection", res, err)
	}
	var listing *ProviderListing
	for _, pr := range res.Projection.Providers {
		if pr.Name == "cc" {
			listing = pr.Listing
		}
	}
	if listing == nil || !slices.Equal(listing.Models, []string{"zai-org/GLM-5.2"}) {
		t.Fatalf("cc listing in the Apply result = %+v, want the stored key's", listing)
	}
	account, _ := credentialAccountForURL("cc", "https://api.cc.example/v1")
	if e, _ := h.svc.creds.get(account); e.Key != "" {
		t.Fatal("the cache kept the stored key's bytes")
	}
}

func publishOllamaDigest(t *testing.T, store fingerprint.EvidenceStore, ep, key, digest, extraModel string, support fingerprint.CapProbeState) {
	t.Helper()
	now := time.Now().Add(-time.Minute)
	var facts []fingerprint.EvidenceRow
	for _, capability := range []string{"chat", "stream", "tool_call"} {
		facts = append(facts, fingerprint.EvidenceRow{
			KeyVersion: fingerprint.EvidenceKeyVersion, Endpoint: ep, Adapter: fingerprint.AdapterOllama,
			Model: "acme-local:8b", Digest: digest, Capability: capability,
			Source: fingerprint.EvidenceSourceProvider, Kind: fingerprint.EvidenceKindAnswer,
			State: support, Method: fingerprint.MethodOllamaShow, MethodVersion: 1, ObservedAt: now,
		})
	}
	if err := store.PublishListings(context.Background(), []fingerprint.ListingPublish{{
		Endpoint: ep, Adapter: fingerprint.AdapterOllama, APIKey: key, StartedAt: now,
		Members: []fingerprint.ListingMember{{Model: "acme-local:8b", Digest: digest}, {Model: extraModel}}, Facts: facts,
	}}); err != nil {
		t.Fatalf("PublishListings: %v", err)
	}
}

// Native Ollama calls are anonymous on loopback and the LAN. Reading a
// different key for Settings must change only the listing and access row,
// never the digest used for the model's capabilities.
func TestOllamaDigestAnswersCountBeforeAnyKeyLookup(t *testing.T) {
	const local = "http://127.0.0.1:11434"
	const lan = "http://192.168.1.10:11434"
	for _, tc := range []struct {
		name, endpoint string
		storedKey      bool
	}{
		{"loopback", local, false},
		{"LAN", lan, false},
		{"loopback with stored key", local, true},
		{"LAN with stored key", lan, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := newApplyHarness(t, fmt.Sprintf(`{
  "providers": {"local": {"base_url": %q}},
  "models": {"agent-m": {"name": "acme-local:8b", "provider": "local", "type": "dense"}},
  "defaults": {"agent": "agent-m"}
}`, tc.endpoint))
			h.svc.newRunner = (&fakeFactory{}).factory()
			store := sharedStoreOf(t).Log()
			ep := evidenceEndpoint(t, tc.endpoint, "")
			publishOllamaDigest(t, store, ep, "", "sha256:0123456789abcdef", "anonymous-only", fingerprint.CapProbeYes)
			publishOllamaDigest(t, store, ep, ccKeyA, "sha256:fedcba9876543210", "key-only", fingerprint.CapProbeNo)
			if err := store.RecordModelAccess(t.Context(), ep, "", "acme-local:8b", fingerprint.AccessAnswered, 0, time.Now()); err != nil {
				t.Fatal(err)
			}
			if err := store.RecordModelAccess(t.Context(), ep, ccKeyA, "acme-local:8b", fingerprint.AccessRefused, 403, time.Now()); err != nil {
				t.Fatal(err)
			}
			wantMember, wantAccess := "anonymous-only", "answered"
			account, _ := credentialAccountForURL("local", tc.endpoint)
			if tc.storedKey {
				h.credStore.items[account] = ccKeyA
				wantMember, wantAccess = "key-only", "refused"
			}
			repoID, _, err := h.svc.BindRepository(newRepo(t))
			if err != nil {
				t.Fatalf("BindRepository: %v", err)
			}
			checkStatus := func() {
				t.Helper()
				st, err := h.svc.Status(StatusRequest{RepoEpoch: repoID.RepoEpoch, WorkspaceID: "project"})
				if err != nil || !st.Available {
					t.Fatalf("Status = %+v, %v; want available on Ollama's anonymous digest", st, err)
				}
			}
			checkStatus()
			p, err := h.svc.Settings()
			if err != nil {
				t.Fatal(err)
			}
			checkStatus()
			m := modelByRole(t, p, "agent-m")
			if e := evidenceOf(m, "tool_call"); e.State != "yes" || e.Identity != "content-digest" {
				t.Fatalf("Settings tool_call = %+v, want anonymous digest's yes", e)
			}
			if a := m.Access; a == nil || a.State != wantAccess {
				t.Fatalf("access = %+v, want %s", a, wantAccess)
			}
			if l := p.Providers[0].Listing; l == nil || !slices.Equal(l.Models, []string{"acme-local:8b", wantMember}) {
				t.Fatalf("listing = %+v, want only the current key's models", l)
			}
			if tc.storedKey {
				// The keychain read has ended. Neither account's data may
				// appear in a projection without that transient key.
				hidden := h.svc.liveProjection(h.svc.snapshotOrBuild(), nil)
				if hidden.Providers[0].Listing != nil || modelByRole(t, hidden, "agent-m").Access != nil {
					t.Fatal("listing or access projected without the stored key")
				}
			}
			route := routeChange("chat", m.Provider, m.ModelName, m.ExposedCapabilities...)
			if result, err := h.svc.ApplySettings(h.request(t, route)); err != nil || result.Status != "applied" {
				t.Fatalf("ApplySettings = %+v, %v; want chat on the anonymous digest", result, err)
			}
			adm, err := h.svc.StartTurn(t.Context(), turnFor(runIdentityFor(repoID, "project")))
			want := "accepted"
			if tc.endpoint != local {
				want = "needs_consent"
			}
			if err != nil || adm.State != want {
				t.Fatalf("StartTurn = %+v, %v; want %s", adm, err, want)
			}
		})
	}
}

func TestConfirmDestinationGrantsRefusesAChallengeTheEvidenceOutdated(t *testing.T) {
	// The agent's hosted model has no list: a saved tool_call yes makes it
	// Golem's destination, so Prepare asks for consent. golem then saves a
	// newer no, with models.json untouched: the destination is no longer one
	// Golem sends to, and the challenge is stale (#459, design §2.2).
	h := newApplyHarness(t, hostedDenseNoList)
	store := sharedStoreOf(t)
	ep := evidenceEndpoint(t, "https://api.example.test/v1", "openai-compat")
	save := func(state fingerprint.CapProbeState, at time.Time) {
		t.Helper()
		if err := store.Log().AppendEvidence(context.Background(),
			probeRows(t, ep, fingerprint.AdapterOpenAICompat, hostedSel.model, state, at)...); err != nil {
			t.Fatalf("AppendEvidence: %v", err)
		}
	}
	save(fingerprint.CapProbeYes, time.Now().Add(-time.Hour))
	token := h.grantChallengeToken(t)
	save(fingerprint.CapProbeNo, time.Now().Add(-time.Minute))
	if res := h.confirmGrants(t, token); res.Status != "conflict" {
		t.Fatalf("confirm after the evidence changed = %+v, want conflict", res)
	}
	if h.svc.consent.Has(destinationDigest("hosted", "https://api.example.test/v1")) {
		t.Fatal("a stale challenge recorded a grant")
	}
}
