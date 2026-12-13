package ai

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/kstruzzieri/go-llm/configview"
	"github.com/kstruzzieri/go-llm/fingerprint"
	"github.com/kstruzzieri/go-llm/provider"
)

// evidenceEnv points go-llm's shared store at a temp data directory.
func evidenceEnv(dataHome string) func(string) string {
	return func(name string) string {
		if name == "XDG_DATA_HOME" {
			return dataHome
		}
		return ""
	}
}

// openTestEvidenceStore opens the shared store under a fresh data directory,
// standing in for golem (or a later Firn check) writing answers.
func openTestEvidenceStore(t *testing.T, dataHome string) *fingerprint.SharedStore {
	t.Helper()
	s, err := fingerprint.OpenSharedStore(context.Background(), evidenceEnv(dataHome), "")
	if err != nil {
		t.Fatalf("OpenSharedStore: %v", err)
	}
	if s.Status() != fingerprint.StoreFile {
		t.Fatalf("store status = %q, want file", s.Status())
	}
	t.Cleanup(func() { _ = s.Close() })
	return s
}

func evidenceEndpoint(t *testing.T, baseURL, format string) string {
	t.Helper()
	b, err := provider.EvidenceBindingFor(baseURL, format)
	if err != nil {
		t.Fatalf("EvidenceBindingFor: %v", err)
	}
	return b.Endpoint
}

// probeYes is a saved tool_call yes from a streamed check, as RunCheck writes.
func probeRows(t *testing.T, endpoint, adapter, model string, state fingerprint.CapProbeState, at time.Time) []fingerprint.EvidenceRow {
	t.Helper()
	recipe, ok := fingerprint.RecipeFor(fingerprint.MethodChatStreamTools)
	if !ok {
		t.Fatal("no chat-stream-tools recipe")
	}
	return fingerprint.AnswerRows(endpoint, adapter, model, "", recipe, []fingerprint.ProbeAnswer{{
		Capability: "tool_call", Source: fingerprint.EvidenceSourceProbe,
		Kind: fingerprint.EvidenceKindAnswer, State: state,
	}}, at)
}

func explainWith(t *testing.T, cfgJSON string, s *fingerprint.SharedStore) capabilityEvidence {
	t.Helper()
	cfg := loadFixtureConfig(t, cfgJSON)
	var reader fingerprint.EvidenceReader
	status := capabilityStoreDisabled
	if s != nil {
		reader, status = s.Log(), string(s.Status())
	}
	ev, err := explainEvidence(context.Background(), cfg, keyAsLoaded(cfg), reader, status, forPage, nil)
	if err != nil {
		t.Fatalf("explainEvidence: %v", err)
	}
	return ev
}

const hostedDenseNoList = `{
  "providers": {"hosted": {"base_url": "https://api.example.test/v1", "api_format": "openai-compat", "api_key": "sk-test-key-a"}},
  "models": {"agent-m": {"name": "acme/uncatalogued-7b", "provider": "hosted", "type": "dense"}},
  "defaults": {"agent": "agent-m"}
}`

var hostedSel = modelSelector{provider: "hosted", model: "acme/uncatalogued-7b"}

func factFor(t *testing.T, ev capabilityEvidence, sel modelSelector, cap string) provider.CapabilityFact {
	t.Helper()
	for _, f := range ev.models[sel].facts {
		if f.Capability == cap {
			return f
		}
	}
	t.Fatalf("no %s fact for %v in %+v", cap, sel, ev.models[sel])
	return provider.CapabilityFact{}
}

func TestEvidenceHostedDenseWithoutListLeavesToolCallUnknown(t *testing.T) {
	ev := explainWith(t, hostedDenseNoList, nil)
	if got := len(ev.models[hostedSel].facts); got != len(provider.CanonicalCapabilityNames) {
		t.Fatalf("facts = %d, want one per canonical capability", got)
	}
	if v := ev.verdict(hostedSel, requiredAgentCaps); v != provider.CapUnknown {
		t.Fatalf("agent verdict = %v, want unknown: a missing list is not a no", v)
	}
	yes, known := ev.masks(hostedSel)
	wantYes := provider.CapChat | provider.CapGenerate | provider.CapStream
	if yes != wantYes || known != wantYes {
		t.Fatalf("masks yes=%v known=%v, want the openai-compat type floor only", yes, known)
	}
	if f := factFor(t, ev, hostedSel, "tool_call"); f.State != "unknown" || f.Source != "none" {
		t.Fatalf("tool_call = %+v, want unknown from no source", f)
	}
}

func TestEvidenceOllamaWithoutListHasNoOfflineTypeFloor(t *testing.T) {
	ev := explainWith(t, `{
  "providers": {"local": {"base_url": "http://127.0.0.1:11434"}},
  "models": {"m": {"name": "acme-local:8b", "provider": "local", "type": "dense"}, "agent-m": {"name": "big", "provider": "local", "type": "dense", "capabilities": ["chat","stream","tool_call"]}},
  "defaults": {"agent": "agent-m", "chat": "m"}
}`, nil)
	if yes, known := ev.masks(modelSelector{provider: "local", model: "acme-local:8b"}); yes != 0 || known != 0 {
		t.Fatalf("ollama card without a list: yes=%v known=%v, want all unknown offline (go-llm types only openai-compat)", yes, known)
	}
	if v := ev.verdict(modelSelector{provider: "local", model: "big"}, requiredAgentCaps); v != provider.CapEligible {
		t.Fatalf("explicit list verdict = %v, want eligible", v)
	}
}

func TestEvidenceSavedCheckYesCountsWithoutAList(t *testing.T) {
	dir := t.TempDir()
	s := openTestEvidenceStore(t, dir)
	ep := evidenceEndpoint(t, "https://api.example.test/v1", "openai-compat")
	if err := s.Log().AppendEvidence(context.Background(),
		probeRows(t, ep, fingerprint.AdapterOpenAICompat, hostedSel.model, fingerprint.CapProbeYes, time.Now().Add(-time.Hour))...); err != nil {
		t.Fatalf("AppendEvidence: %v", err)
	}
	ev := explainWith(t, hostedDenseNoList, s)
	if ev.status != capabilityStoreFile {
		t.Fatalf("status = %q, want file", ev.status)
	}
	if v := ev.verdict(hostedSel, requiredAgentCaps); v != provider.CapEligible {
		t.Fatalf("agent verdict = %v, want eligible from the saved check", v)
	}
	if f := factFor(t, ev, hostedSel, "tool_call"); f.Source != "probe" || f.Identity != "name-only" || f.Stale {
		t.Fatalf("tool_call = %+v, want a fresh name-only probe yes", f)
	}
}

func TestEvidenceUnlistedAnswersAreWhatTheModelSaysWithoutItsList(t *testing.T) {
	// A list of chat and stream answers tool_call no. Beneath it golem saved
	// a tool_call yes: once a draft takes the list away, that yes and the
	// openai-compat type floor answer. Without a list nothing is projected.
	s := openTestEvidenceStore(t, t.TempDir())
	ep := evidenceEndpoint(t, "https://api.example.test/v1", "openai-compat")
	if err := s.Log().AppendEvidence(context.Background(),
		probeRows(t, ep, fingerprint.AdapterOpenAICompat, hostedSel.model, fingerprint.CapProbeYes, time.Now().Add(-time.Hour))...); err != nil {
		t.Fatalf("AppendEvidence: %v", err)
	}
	listed := strings.Replace(hostedDenseNoList, `"type": "dense"}`, `"type": "dense", "capabilities": ["chat", "stream"]}`, 1)
	ev := explainWith(t, listed, s)
	m := ev.models[hostedSel]
	if m.yes.Has(provider.CapToolCall) || !m.no.Has(provider.CapToolCall) {
		t.Fatalf("listed tool_call: yes=%v no=%v, want the list's no", m.yes, m.no)
	}
	if !m.unlisted {
		t.Fatal("no unlisted answers for a selector holding a list")
	}
	if got := capabilityList(m.unlistedYes); !slices.Equal(got, []string{"chat", "generate", "stream", "tool_call"}) {
		t.Fatalf("unlisted yes = %v, want the type floor and the saved tool_call yes", got)
	}
	if m.unlistedNo != 0 {
		t.Fatalf("unlisted no = %v, want none", capabilityList(m.unlistedNo))
	}
	cfg := loadFixtureConfig(t, listed)
	p := buildSettingsProjection(loadedAgentConfig{Config: cfg}, nil, ev)
	var row *ModelProjection
	for i := range p.Models {
		if p.Models[i].Role == "agent-m" {
			row = &p.Models[i]
		}
	}
	if row == nil || row.UnlistedFacts == nil || !slices.Contains(row.UnlistedFacts.Caps, "tool_call") {
		t.Fatalf("projection unlistedFacts = %+v, want tool_call yes", row)
	}
	if unlisted := explainWith(t, hostedDenseNoList, s).models[hostedSel]; unlisted.unlisted {
		t.Fatal("unlisted answers projected for a selector holding no list")
	}
}

// secondReadReader answers its first read from inner and runs onSecond on
// the second (the explain of a listed selector without its list).
type secondReadReader struct {
	fingerprint.EvidenceReader
	reads    int
	onSecond func(context.Context) error
}

func (r *secondReadReader) ReadSnapshot(ctx context.Context, endpoint, adapter string, account *string, digest string, models []string, now time.Time) (fingerprint.EvidenceSnapshot, error) {
	r.reads++
	if r.reads == 2 {
		if err := r.onSecond(ctx); err != nil {
			return fingerprint.EvidenceSnapshot{}, err
		}
	}
	return r.EvidenceReader.ReadSnapshot(ctx, endpoint, adapter, account, digest, models, now)
}

func TestEvidenceUnlistedReadHandlesAFailedOrCancelledStore(t *testing.T) {
	listed := strings.Replace(hostedDenseNoList, `"type": "dense"}`, `"type": "dense", "capabilities": ["chat", "stream"]}`, 1)
	cfg := loadFixtureConfig(t, listed)
	s := openTestEvidenceStore(t, t.TempDir())

	// The store fails only the second read: the page is told it is
	// unreadable, and the unlisted answers come from the config alone.
	locked := &secondReadReader{EvidenceReader: s.Log(), onSecond: func(context.Context) error {
		return errors.New("database is locked")
	}}
	ev, err := explainEvidence(context.Background(), cfg, keyAsLoaded(cfg), locked, capabilityStoreFile, forPage, nil)
	if err != nil {
		t.Fatalf("explainEvidence: %v", err)
	}
	if ev.status != capabilityStoreUnreadable {
		t.Fatalf("status = %q after a failed second read, want unreadable", ev.status)
	}
	if m := ev.models[hostedSel]; !m.unlisted || m.unlistedYes.Has(provider.CapToolCall) {
		t.Fatalf("unlisted = %v yes=%v, want the config-only answers", m.unlisted, capabilityList(m.unlistedYes))
	}

	// A ctx done during the second read is the error, never a silent gap.
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	cancelling := &secondReadReader{EvidenceReader: s.Log(), onSecond: func(context.Context) error {
		cancel()
		return nil
	}}
	if _, err := explainEvidence(ctx, cfg, keyAsLoaded(cfg), cancelling, capabilityStoreFile, forProfile, nil); !errors.Is(err, context.Canceled) {
		t.Fatalf("err = %v, want context.Canceled", err)
	}

	// A gate never pays for the second read.
	counting := &secondReadReader{EvidenceReader: s.Log(), onSecond: func(context.Context) error { return nil }}
	if _, err := explainEvidence(context.Background(), cfg, keyAsLoaded(cfg), counting, capabilityStoreFile, forGate, nil); err != nil {
		t.Fatalf("explainEvidence(forGate): %v", err)
	}
	if counting.reads != 1 {
		t.Fatalf("a gate read the store %d times, want 1", counting.reads)
	}
}

func TestLimitedProjectionOnlyReadsAgentEvidence(t *testing.T) {
	cfg := loadFixtureConfig(t, hostedDenseNoList)
	store := openTestEvidenceStore(t, t.TempDir())
	ep := evidenceEndpoint(t, cfg.Providers[hostedSel.provider].BaseURL, "openai-compat")
	if err := store.Log().AppendEvidence(t.Context(),
		probeRows(t, ep, fingerprint.AdapterOpenAICompat, hostedSel.model, fingerprint.CapProbeYes, time.Now().Add(-time.Hour))...); err != nil {
		t.Fatal(err)
	}
	// The projection withholds all collections above the bound. Only the
	// agent diagnostic needs a live answer, regardless of the number of roles.
	for i := range maxProjectionEntries {
		m := cfg.Models["agent-m"]
		m.Name = fmt.Sprintf("other-%d", i)
		cfg.Models[m.Name] = m
	}
	cfg.Providers["unused"] = cfg.Providers[hostedSel.provider]
	keyFor := func(name string) string {
		if name != hostedSel.provider {
			t.Fatalf("looked up a credential for withheld provider %q", name)
		}
		return cfg.Providers[name].APIKey
	}
	for _, purpose := range []explainPurpose{forPage, forProfile} {
		reader := &secondReadReader{EvidenceReader: store.Log(), onSecond: func(context.Context) error {
			t.Fatal("read evidence for a withheld model or listing")
			return nil
		}}
		ev, err := explainEvidence(t.Context(), cfg, keyFor, reader, capabilityStoreFile, purpose, nil)
		if err != nil || reader.reads != 1 || len(ev.models) != 1 || ev.listings != nil {
			t.Fatalf("purpose %d: reads=%d models=%d listings=%v err=%v", purpose, reader.reads, len(ev.models), ev.listings, err)
		}
		p := buildSettingsProjection(loadedAgentConfig{Config: cfg}, nil, ev)
		if p.State != "limited" || p.CapabilityStore != capabilityStoreFile || len(p.Diagnostics) != 1 || p.Diagnostics[0].Code != codeProjectionLimited {
			t.Fatalf("limited projection lost the agent's saved yes or store status: %+v", p)
		}
	}
	delete(cfg.Defaults, useCaseAgent)
	ev, err := explainEvidence(t.Context(), cfg, keyAsLoaded(cfg), store.Log(), capabilityStoreFile, forPage, nil)
	if err != nil || len(ev.models) != 0 || ev.listings != nil {
		t.Fatalf("limited page with no agent read %d models, listings=%v, err=%v", len(ev.models), ev.listings, err)
	}
	// The limit applies to display only. Gates can still need every model.
	ev, err = explainEvidence(t.Context(), cfg, keyAsLoaded(cfg), nil, capabilityStoreDisabled, forGate, nil)
	if err != nil || len(ev.models) != len(cfg.Models) {
		t.Fatalf("gate covered %d of %d models, err=%v", len(ev.models), len(cfg.Models), err)
	}
	delete(cfg.Models, "other-0")
	ev, err = explainEvidence(t.Context(), cfg, keyAsLoaded(cfg), nil, capabilityStoreDisabled, forPage, nil)
	if err != nil || len(ev.models) != maxProjectionEntries {
		t.Fatalf("page at the limit covered %d models, err=%v", len(ev.models), err)
	}
}

func TestEvidenceCutOffReportsRecipeLimit(t *testing.T) {
	method := fingerprint.MethodChatStreamTools
	recipe, ok := fingerprint.RecipeFor(method)
	if !ok || recipe.MaxOutputTokensPerRequest == 0 {
		t.Fatal("tool check has no output limit")
	}
	attempt := &provider.CheckedAnswer{State: "inconclusive", Method: method, Detail: fingerprint.DetailCutOff}
	fact := projectFact(provider.CapabilityFact{Method: method, Detail: fingerprint.DetailCutOff, LastAttempt: attempt})
	if fact.RequestedTokens != recipe.MaxOutputTokensPerRequest || fact.LastAttempt.RequestedTokens != fact.RequestedTokens {
		t.Fatalf("lost recipe limit: %+v", fact)
	}
	if projectFact(provider.CapabilityFact{Method: method}).RequestedTokens != 0 {
		t.Fatal("limit shown without a cut-off")
	}
	if projectFact(provider.CapabilityFact{Method: "unreviewed-probe", Detail: fingerprint.DetailCutOff}).RequestedTokens != 0 {
		t.Fatal("limit shown for an unreviewed method")
	}
}

func TestEvidenceStaleNameOnlyYesStillCounts(t *testing.T) {
	s := openTestEvidenceStore(t, t.TempDir())
	ep := evidenceEndpoint(t, "https://api.example.test/v1", "openai-compat")
	if err := s.Log().AppendEvidence(context.Background(),
		probeRows(t, ep, fingerprint.AdapterOpenAICompat, hostedSel.model, fingerprint.CapProbeYes, time.Now().Add(-41*24*time.Hour))...); err != nil {
		t.Fatalf("AppendEvidence: %v", err)
	}
	ev := explainWith(t, hostedDenseNoList, s)
	f := factFor(t, ev, hostedSel, "tool_call")
	if !f.Stale || f.CheckedAt.IsZero() || f.State != "yes" {
		t.Fatalf("tool_call = %+v, want a stale yes with its date", f)
	}
	if v := ev.verdict(hostedSel, requiredAgentCaps); v != provider.CapEligible {
		t.Fatalf("verdict = %v, want eligible: a stale yes still counts", v)
	}
}

func TestEvidenceLegacyRowIsHistoryAndDoesNotCount(t *testing.T) {
	s := openTestEvidenceStore(t, t.TempDir())
	if err := s.Probes().SaveCapProbe(context.Background(), fingerprint.CapProbe{
		BackendID: "hosted", ModelName: hostedSel.model, Capability: "tool_call",
		State: fingerprint.CapProbeYes, ModelDigest: hostedSel.model, ProbeVersion: 1,
		TestedAt: time.Now().Add(-48 * time.Hour),
	}); err != nil {
		t.Fatalf("SaveCapProbe: %v", err)
	}
	ev := explainWith(t, hostedDenseNoList, s)
	f := factFor(t, ev, hostedSel, "tool_call")
	if f.Source != "history" || f.History == nil || f.History.Provider != "hosted" {
		t.Fatalf("tool_call = %+v, want legacy history shown", f)
	}
	if v := ev.verdict(hostedSel, requiredAgentCaps); v != provider.CapUnknown {
		t.Fatalf("verdict = %v, want unknown: history never counts", v)
	}
}

func TestEvidenceOtherAdapterAnswerDoesNotCount(t *testing.T) {
	s := openTestEvidenceStore(t, t.TempDir())
	// Ollama's own /api/show said yes at the route's base URL; the route speaks
	// the OpenAI-compatible API there.
	ep := evidenceEndpoint(t, "http://127.0.0.1:11434/v1", "openai-compat")
	if err := s.Log().AppendEvidence(context.Background(), fingerprint.EvidenceRow{
		KeyVersion: fingerprint.EvidenceKeyVersion, Endpoint: ep, Adapter: fingerprint.AdapterOllama,
		Model: "acme-local:8b", Capability: "tool_call", Source: fingerprint.EvidenceSourceProvider,
		Kind: fingerprint.EvidenceKindAnswer, State: fingerprint.CapProbeYes,
		Method: fingerprint.MethodOllamaShow, MethodVersion: 1, ObservedAt: time.Now().Add(-time.Hour),
	}); err != nil {
		t.Fatalf("AppendEvidence: %v", err)
	}
	ev := explainWith(t, `{
  "providers": {"compat": {"base_url": "http://127.0.0.1:11434/v1", "api_format": "openai-compat"}},
  "models": {"agent-m": {"name": "acme-local:8b", "provider": "compat", "type": "dense"}},
  "defaults": {"agent": "agent-m"}
}`, s)
	sel := modelSelector{provider: "compat", model: "acme-local:8b"}
	f := factFor(t, ev, sel, "tool_call")
	if f.OtherAdapter == nil || f.OtherAdapter.Adapter != fingerprint.AdapterOllama || f.State == "yes" {
		t.Fatalf("tool_call = %+v, want the ollama answer beside it, not counted", f)
	}
	if v := ev.verdict(sel, requiredAgentCaps); v != provider.CapUnknown {
		t.Fatalf("verdict = %v, want unknown", v)
	}
}

func TestCountedMasksDropUnsavedAndInconclusive(t *testing.T) {
	facts := []provider.CapabilityFact{
		{Capability: "chat", State: "yes"},
		{Capability: "stream", State: "no"},
		{Capability: "tool_call", State: "yes", Unsaved: true},
		{Capability: "thinking", State: "inconclusive"},
	}
	yes, no := countedMasks(facts)
	if yes != provider.CapChat || no != provider.CapStream {
		t.Fatalf("counted yes=%v no=%v, want chat yes and stream no only", yes, no)
	}
}

// failingReader is a store that opened and then cannot be read.
type failingReader struct{ fingerprint.EvidenceReader }

func (failingReader) ReadSnapshot(context.Context, string, string, *string, string, []string, time.Time) (fingerprint.EvidenceSnapshot, error) {
	return fingerprint.EvidenceSnapshot{}, errors.New("database is locked")
}

func TestEvidenceUnreadableStoreFallsBackToConfigCatalogAndType(t *testing.T) {
	cfg := loadFixtureConfig(t, hostedDenseNoList)
	ev, err := explainEvidence(context.Background(), cfg, keyAsLoaded(cfg), failingReader{}, capabilityStoreFile, forPage, nil)
	if err != nil {
		t.Fatalf("explainEvidence: %v", err)
	}
	if ev.status != capabilityStoreUnreadable {
		t.Fatalf("status = %q, want unreadable", ev.status)
	}
	if yes, _ := ev.masks(hostedSel); !yes.Has(provider.CapChat | provider.CapStream) {
		t.Fatalf("yes = %v, want the type floor kept through an unreadable store", yes)
	}
}

func TestEvidenceBadBindingIsPerModel(t *testing.T) {
	cfg := loadFixtureConfig(t, `{
  "providers": {"good": {"base_url": "https://api.example.test/v1", "api_format": "openai-compat"},
                "bad": {"base_url": "https://api.example.test/v1", "api_format": "openai-compat"}},
  "models": {"a": {"name": "m1", "provider": "good", "type": "dense"}, "b": {"name": "m2", "provider": "bad", "type": "dense"}},
  "defaults": {"agent": "a"}
}`)
	pc := cfg.Providers["bad"]
	pc.BaseURL = "ftp://nowhere"
	cfg.Providers["bad"] = pc
	ev, err := explainEvidence(context.Background(), cfg, keyAsLoaded(cfg), nil, capabilityStoreDisabled, forGate, nil)
	if err != nil {
		t.Fatalf("explainEvidence: %v", err)
	}
	if !ev.models[modelSelector{provider: "bad", model: "m2"}].unavailable {
		t.Fatal("bad binding: want the model marked unavailable")
	}
	if yes, _ := ev.masks(modelSelector{provider: "good", model: "m1"}); !yes.Has(provider.CapChat) {
		t.Fatal("a bad provider must not stop another model's explanation")
	}
}

func TestEvidenceAccessIsTheCurrentKeysOnly(t *testing.T) {
	s := openTestEvidenceStore(t, t.TempDir())
	ep := evidenceEndpoint(t, "https://api.example.test/v1", "openai-compat")
	at := time.Now().Add(-2 * time.Hour)
	if err := s.Log().RecordModelAccess(context.Background(), ep, "sk-test-key-a", hostedSel.model, fingerprint.AccessRefused, 403, at); err != nil {
		t.Fatalf("RecordModelAccess: %v", err)
	}
	cfg := loadFixtureConfig(t, hostedDenseNoList)
	read := func(key string) capabilityEvidence {
		ev, err := explainEvidence(context.Background(), cfg, func(string) string { return key }, s.Log(), string(s.Status()), forGate, nil)
		if err != nil {
			t.Fatalf("explainEvidence: %v", err)
		}
		return ev
	}
	if a := read("sk-test-key-a").models[hostedSel].access; a == nil || a.State != "refused" || a.Status != 403 {
		t.Fatalf("key A access = %+v, want refused 403", a)
	}
	if a := read("sk-test-key-b").models[hostedSel].access; a != nil {
		t.Fatalf("key B access = %+v, want none: another key's row never shows", a)
	}
	if a := read(keyNotHeld).models[hostedSel].access; a != nil {
		t.Fatalf("key not held: access = %+v, want none", a)
	}
}

func TestEvidenceStoreInsideWorkspaceIsMemoryOnly(t *testing.T) {
	root := canonicalTempDir(t)
	es := newEvidenceStore(evidenceEnv(filepath.Join(root, "data")))
	es.rebind(root)
	t.Cleanup(func() { _ = es.close() })
	var got string
	es.read(context.Background(), func(r fingerprint.EvidenceReader, status string) {
		if r == nil {
			t.Fatal("memory-only store: want a reader")
		}
		got = status
	})
	if got != capabilityStoreMemoryOnly {
		t.Fatalf("status = %q, want memory-only for a data dir inside the repository", got)
	}
}

func TestEvidenceStoreClosedReadsAsDisabled(t *testing.T) {
	es := newEvidenceStore(evidenceEnv(t.TempDir()))
	if err := es.close(); err != nil {
		t.Fatalf("close: %v", err)
	}
	es.read(context.Background(), func(r fingerprint.EvidenceReader, status string) {
		if r != nil || status != capabilityStoreDisabled {
			t.Fatalf("closed store: reader=%v status=%q, want nil and disabled", r, status)
		}
	})
}

func TestListedModelNameKeepsNamespacedIDsAndRefusesPaths(t *testing.T) {
	const key = "sk-listing-key-1234"
	for name, want := range map[string]bool{
		"zai-org/GLM-5.2":                true,
		"qwen3:8b":                       true,
		"moonshotai/Kimi-K2.7-Code":      true,
		"deepseek/deepseek-v4-pro":       true,
		"/Users/someone/.ssh/id_ed25519": false,
		"~/secrets":                      false,
		`C:\models\x`:                    false,
		"C:x":                            false,
		"a/../b":                         false,
		"./model":                        false,
		"org//model":                     false,
		"has space":                      false,
		"echo-" + key:                    false,
		"bidi\u202emodel":                false,
	} {
		if got := listedModelName(name, key); got != want {
			t.Errorf("listedModelName(%q) = %v, want %v", name, got, want)
		}
	}
	// A short key is echoed as surely as a long one; no key filters nothing.
	if listedModelName("acme-k3y-9x", "k3y-9x") {
		t.Error("a six-byte key echoed in a listed name reached the page")
	}
	if !listedModelName("llama3:8b", "") {
		t.Error("a listing with no key dropped an ordinary name")
	}
}

func TestProjectListingCountsEveryModelAndBoundsTheList(t *testing.T) {
	exp := configview.ListingExplanation{HasListing: true, ListedAt: time.Now()}
	for i := 0; i < maxListingModels+3; i++ {
		exp.Models = append(exp.Models, configview.ListedModel{Model: fmt.Sprintf("org/model-%03d", i)})
	}
	exp.Models = append(exp.Models, configview.ListedModel{Model: "/etc/passwd"})
	got, _ := projectListing(exp, "", func(string) bool { return false }, 0)
	if got.Total != maxListingModels+4 || len(got.Models) != maxListingModels {
		t.Fatalf("listing total=%d shown=%d, want %d and %d", got.Total, len(got.Models), maxListingModels+4, maxListingModels)
	}
	if l, _ := projectListing(configview.ListingExplanation{}, "", nil, 0); l != nil {
		t.Fatal("no listing must project none")
	}
}

// Every value go-llm's explanation can give lies in Firn's closed mirror, so
// a value a later go-llm adds is caught here, not read as an answer (#459).
func TestEvidenceVocabulariesMatchGoLLM(t *testing.T) {
	recipe, _ := fingerprint.RecipeFor(fingerprint.MethodChatStreamTools)
	now := time.Now()
	rows := fingerprint.AnswerRows("http://x.test", fingerprint.AdapterOpenAICompat, "m", "", recipe,
		[]fingerprint.ProbeAnswer{{Capability: "tool_call", Source: fingerprint.EvidenceSourceProbe,
			Kind: fingerprint.EvidenceKindAnswer, State: fingerprint.CapProbeYes}}, now.Add(-time.Minute))
	catalog := loadCatalog()
	inputs := []provider.EvidenceInputs{
		{Adapter: fingerprint.AdapterOpenAICompat, Now: now, Explicit: []string{"chat"}},
		{Adapter: fingerprint.AdapterOpenAICompat, Now: now, Rows: rows},
		{Adapter: fingerprint.AdapterOpenAICompat, Now: now, Catalog: catalog.ProfileFor("qwen3:8b", "")},
		{Adapter: fingerprint.AdapterOpenAICompat, Now: now, TypeCaps: provider.CapChat, TypeNames: []string{"dense"}},
		{Adapter: fingerprint.AdapterOpenAICompat, Now: now, Legacy: &fingerprint.CapProbe{BackendID: "p", Capability: "tool_call", State: fingerprint.CapProbeYes}},
		{Adapter: fingerprint.AdapterOpenAICompat, Now: now},
	}
	sources := map[string]bool{}
	for _, in := range inputs {
		for _, f := range provider.ExplainEvidence(in) {
			sources[f.Source] = true
			if !slices.Contains(factStates, f.State) || !slices.Contains(factSources, f.Source) ||
				(f.Identity != "" && !slices.Contains(identities, f.Identity)) || projectMethod(f.Method) == detailOther {
				t.Errorf("fact %+v falls outside Firn's mirror", f)
			}
		}
	}
	for _, want := range []string{"explicit", "probe", "catalog", "type", "history", "none"} {
		if !sources[want] {
			t.Errorf("no input produced source %q; the pin no longer exercises it", want)
		}
	}
	if projectFact(provider.CapabilityFact{Capability: "chat", State: "maybe", Source: "oracle"}) !=
		(CapabilityEvidence{Capability: "chat", State: "unknown", Source: "none"}) {
		t.Error("an unreviewed state or source must read unknown from no source")
	}
}

// unsavedReader serves one tool_call yes whose save failed (a negative id, as
// a registry keeps a failed append in memory).
type unsavedReader struct{ fingerprint.EvidenceReader }

func (unsavedReader) ReadSnapshot(_ context.Context, endpoint, adapter string, _ *string, _ string, models []string, now time.Time) (fingerprint.EvidenceSnapshot, error) {
	recipe, _ := fingerprint.RecipeFor(fingerprint.MethodChatStreamTools)
	rows := fingerprint.AnswerRows(endpoint, adapter, models[0], "", recipe, []fingerprint.ProbeAnswer{{
		Capability: "tool_call", Source: fingerprint.EvidenceSourceProbe,
		Kind: fingerprint.EvidenceKindAnswer, State: fingerprint.CapProbeYes,
	}}, now.Add(-time.Minute))
	for i := range rows {
		rows[i].ID = -1
	}
	return fingerprint.EvidenceSnapshot{Rows: rows, Legacy: map[string]*fingerprint.CapProbe{}, Access: map[string]*fingerprint.ModelAccess{}}, nil
}

// An answer whose save failed is shown as not saved and opens no gate: the
// agent target and Apply's floor read the capability as unknown (#459).
func TestEvidenceUnsavedAnswerOpensNoGate(t *testing.T) {
	cfg := loadFixtureConfig(t, hostedDenseNoList)
	ev, err := explainEvidence(context.Background(), cfg, keyAsLoaded(cfg), unsavedReader{}, capabilityStoreFile, forGate, nil)
	if err != nil {
		t.Fatalf("explainEvidence: %v", err)
	}
	f := factFor(t, ev, hostedSel, "tool_call")
	if f.State != "yes" || !f.Unsaved {
		t.Fatalf("tool_call = %+v, want go-llm's unsaved yes", f)
	}
	if v := ev.verdict(hostedSel, requiredAgentCaps); v != provider.CapUnknown {
		t.Fatalf("verdict = %v, want unknown: an unsaved answer opens no gate", v)
	}
	if _, err := ResolveAgentTarget(cfg, ev); err == nil {
		t.Fatal("the agent target resolved on an unsaved answer")
	}
	facts, _ := projectEvidence(ev.models[hostedSel])
	if slices.Contains(facts.Caps, "tool_call") || !facts.Evidence[4].Unsaved {
		t.Fatalf("projected facts = %+v, want tool_call shown as not saved and not counted", facts)
	}
}

func TestProjectTimeDropsWhatRFC3339CannotWrite(t *testing.T) {
	for _, tc := range []struct {
		at   time.Time
		want string
	}{
		{time.Time{}, ""},
		{time.Date(2026, 12, 12, 10, 0, 0, 0, time.FixedZone("x", 3600)), "2026-12-12T09:00:00Z"},
		{time.Date(12026, 1, 1, 0, 0, 0, 0, time.UTC), ""},
		{time.Date(0, 1, 1, 0, 0, 0, 0, time.UTC), ""},
	} {
		if got := projectTime(tc.at); got != tc.want {
			t.Errorf("projectTime(%v) = %q, want %q", tc.at, got, tc.want)
		}
	}
}

// A store that fell back to memory is tried again, so a transient failure
// does not hide saved answers for the rest of the session.
func TestEvidenceStoreRetriesAFallbackStore(t *testing.T) {
	data := t.TempDir()
	blocker := filepath.Join(data, "golem")
	if err := os.WriteFile(blocker, []byte("not a directory"), 0o600); err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	es := newEvidenceStore(evidenceEnv(data))
	es.now = func() time.Time { return now }
	t.Cleanup(func() { _ = es.close() })
	status := func() string {
		var got string
		es.read(context.Background(), func(_ fingerprint.EvidenceReader, s string) { got = s })
		return got
	}
	if got := status(); got == capabilityStoreFile {
		t.Fatalf("status = %q with the data path blocked, want a fallback", got)
	}
	if err := os.Remove(blocker); err != nil {
		t.Fatal(err)
	}
	if got := status(); got == capabilityStoreFile {
		t.Fatal("retried before the interval")
	}
	now = now.Add(storeRetryInterval)
	if got := status(); got != capabilityStoreFile {
		t.Fatalf("status after the interval = %q, want file", got)
	}
}

func TestEvidenceStoreLogsTheSameFallbackOnce(t *testing.T) {
	// A store that falls back by design (blocked data path) is retried every
	// interval; its unchanged warning is logged once, not on every retry.
	data := t.TempDir()
	if err := os.WriteFile(filepath.Join(data, "golem"), []byte("not a directory"), 0o600); err != nil {
		t.Fatal(err)
	}
	var buf bytes.Buffer
	prev := log.Writer()
	log.SetOutput(&buf)
	t.Cleanup(func() { log.SetOutput(prev) })
	now := time.Now()
	es := newEvidenceStore(evidenceEnv(data))
	es.now = func() time.Time { return now }
	t.Cleanup(func() { _ = es.close() })
	for range 3 {
		es.read(context.Background(), func(fingerprint.EvidenceReader, string) {})
		now = now.Add(storeRetryInterval)
	}
	if got := strings.Count(buf.String(), "ai: capability store is"); got != 1 {
		t.Fatalf("fallback logged %d times over three retries, want 1:\n%s", got, buf.String())
	}
	if strings.Contains(buf.String(), data) {
		t.Fatalf("the host log names the data path:\n%s", buf.String())
	}
}
