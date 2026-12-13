package ai

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"path/filepath"
	"slices"
	"sync/atomic"
	"testing"

	agenttools "github.com/kstruzzieri/go-llm/agent/tools"
	"github.com/kstruzzieri/go-llm/config"
	"github.com/kstruzzieri/go-llm/fingerprint"

	"firn/internal/filesystem"
)

const journeyTextOnly = "acme/text-only"

// Start each pick from the design's pre-Command Code mockup. The fixture
// omits the mockup's source note and nulls, keeping its seven local roles.
func TestCommandCodeDiscoverCheckApplyRestartToolChat(t *testing.T) {
	models := []string{journeyTextOnly, "moonshotai/Kimi-K2.7-Code", "zai-org/GLM-5.2"}
	for i, model := range models {
		t.Run(model, func(t *testing.T) {
			grants := filepath.Join(t.TempDir(), "grants.json")
			h := newApplyHarnessWithConsent(t, string(readGolemModelRowFixture(t, "before-command-code.models.json")), grants)
			before, err := h.svc.Settings()
			if err != nil || len(before.Providers) != 1 || before.Providers[0].Name != "llamacpp" || len(before.Models) != 7 {
				t.Fatalf("initial settings: %s, %v", before.State, err)
			}

			calls := stubCommandCodeJourney(t, h, models, model)

			add := h.request(t, addListedProvider("commandcode", listingEndpoint, "openai-compat"), Change{Kind: changeKindProviderKeySet, Name: "commandcode"})
			add.KeyDestination = keyDestinationStore
			add.Keys["commandcode"] = ccKeyA
			token := h.challenge(t, add)
			if calls.Load() != 0 {
				t.Fatal("provider contacted before destination approval")
			}
			added := h.confirm(t, token, add)
			list := listingRow(t, added.Projection, "commandcode").Listing
			if added.Status != "applied" || list == nil || !slices.Equal(list.Models, models) || len(list.Choices) != len(models) || len(added.Projection.Models) != len(before.Models) {
				t.Fatalf("adding provider: status=%s, listing=%+v", added.Status, list)
			}
			saved := h.targetBytes(t)
			pick := list.Choices[i]
			if pick.Model != model || slices.Contains(pick.CapabilityFacts.Caps, "tool_call") {
				t.Fatal("expected an unverified discovery")
			}
			req := ModelCheckRequest{Provider: "commandcode", Revision: added.Projection.Revision, Model: pick.Model, UseCase: useCaseAgent}
			plan := expectPlan(t, h.svc, req, "ready").Plan
			if calls.Load() != 1 || plan.BillingPlan != "Command Code" {
				t.Fatal("expected one listing and an offline Command Code plan")
			}
			checked := expectRun(t, h.svc, plan.Token, "completed")
			if calls.Load() != 2 || !bytes.Equal(saved, h.targetBytes(t)) {
				t.Fatal("Check must only probe the selected model and leave the document alone")
			}
			updated := listingRow(t, checked.Projection, "commandcode").Listing
			if updated == nil || len(updated.Choices) != len(models) {
				t.Fatal("Check lost other listed choices")
			}
			for j, choice := range updated.Choices {
				if choice.Model != models[j] || slices.Contains(choice.CapabilityFacts.Caps, "tool_call") != (i == j && model != journeyTextOnly) {
					t.Fatalf("unexpected tool evidence for %q", choice.Model)
				}
			}
			facts := updated.Choices[i].CapabilityFacts
			change := Change{
				Kind: changeKindRoute, UseCase: useCaseAgent,
				ModelFacts:      &ModelFacts{Provider: req.Provider, Model: req.Model, Type: "dense"},
				CapabilityFacts: &CapabilityFacts{Caps: facts.Caps, KnownCaps: facts.KnownCaps},
				ExposedCaps:     canonicalizeCapabilities(config.ModelConfig{Type: "dense"}.ResolvedCapabilities()),
			}
			if checked.Eligible != (model != journeyTextOnly) {
				t.Fatalf("unexpected eligibility %t with detail %q", checked.Eligible, checked.Detail)
			}
			applied, err := h.svc.ApplySettings(h.request(t, change))
			if model == journeyTextOnly {
				if err != nil || checked.Detail != fingerprint.DetailToolIgnored || applied.Status != "diagnostics" ||
					len(applied.Diagnostics) != 1 || applied.Diagnostics[0].Code != codeEligibilityUnknown {
					t.Fatalf("ignored tool should block Apply: %q, %s, %v, %v", checked.Detail, applied.Status, applied.Diagnostics, err)
				}
				if !bytes.Equal(saved, h.targetBytes(t)) || calls.Load() != 2 {
					t.Fatal("blocked Apply changed the document or contacted the provider")
				}
				return
			}
			if err != nil || applied.Status != "applied" {
				t.Fatalf("Apply: %s, %v, diagnostics=%v", applied.Status, err, applied.Diagnostics)
			}
			restartCommandCodeChat(t, h, grants, model, calls)
		})
	}
}

// A single dialer sends listing, Check and both chat requests
// to the local TLS stub while retaining the preset and key.
func stubCommandCodeJourney(t *testing.T, h *applyHarness, models []string, model string) *atomic.Int32 {
	t.Helper()
	var calls atomic.Int32
	stubListingHost(t, h, func(w http.ResponseWriter, r *http.Request) {
		n := calls.Add(1)
		if r.Host != "api.commandcode.ai" || r.Header.Get("Authorization") != "Bearer "+ccKeyA {
			t.Error("unexpected destination or credential")
		}
		if n == 1 {
			if r.Method != http.MethodGet || r.URL.Path != "/provider/v1/models" {
				t.Error("expected listing first")
			}
			var data []map[string]string
			for _, name := range models {
				data = append(data, map[string]string{"id": name})
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"data": data})
			return
		}
		var req struct {
			Model    string
			Tools    []struct{ Function struct{ Name string } }
			Messages []struct {
				Role    string
				Content json.RawMessage
			}
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil || req.Model != model || r.Method != http.MethodPost || r.URL.Path != "/provider/v1/chat/completions" {
			t.Errorf("unexpected request %d for %q: %v", n, req.Model, err)
		}
		check, result := false, false
		for _, tool := range req.Tools {
			check = check || tool.Function.Name == "get_time"
		}
		for _, message := range req.Messages {
			result = result || (message.Role == "tool" && bytes.Contains(message.Content, []byte("module x")))
		}
		w.Header().Set("Content-Type", "text/event-stream")
		switch {
		case n == 2 && check && model == journeyTextOnly:
			streamOpenAIChat(w)
		case n == 2 && check:
			streamToolCall(w, "get_time", "{}")
		case n == 3 && !check && !result:
			streamToolCall(w, "read_file", `{"path":"go.mod"}`)
		case n == 4 && !check && result:
			streamOpenAIChat(w)
		default:
			t.Errorf("unexpected request %d, check=%t, tool result=%t", n, check, result)
			w.WriteHeader(http.StatusBadRequest)
		}
	})
	return &calls
}

func restartCommandCodeChat(t *testing.T, h *applyHarness, grants, model string, calls *atomic.Int32) {
	t.Helper()
	if err := h.svc.Close(t.Context()); err != nil {
		t.Fatal(err)
	}
	rec := &emitRecorder{}
	svc := NewService(context.Background(), filesystem.NewOS(), grants, rec.emit, "")
	svc.credStore = h.credStore
	svc.listingTransport = h.svc.listingTransport
	svc.newRunner = func(ctx context.Context, root string, target providerTarget, guard agenttools.ScopeGuard, sessions sessionStore) (Runner, error) {
		backend, transport, err := buildProviderOn(svc.listingTransport(), target, "")
		if err != nil {
			return nil, err
		}
		return newGolemRunner(ctx, root, target, guard, sessions, backend, transport, golemTuning{})
	}
	defer func() {
		if err := svc.Close(t.Context()); err != nil {
			t.Error(err)
		}
	}()
	repo, _, err := svc.BindRepository(newRepo(t))
	if err != nil {
		t.Fatal(err)
	}
	p, err := svc.Settings()
	if err != nil {
		t.Fatal(err)
	}
	route := slices.IndexFunc(p.Routes, func(r RouteProjection) bool { return r.UseCase == useCaseAgent })
	if route < 0 {
		t.Fatal("agent route missing after restart")
	}
	m := modelByRole(t, p, p.Routes[route].Role)
	if m.Provider != "commandcode" || m.ModelName != model || evidenceOf(m, "tool_call").Source != "probe" {
		t.Fatalf("wrong route or missing saved probe after restart: %s/%s", m.Provider, m.ModelName)
	}
	if _, exists := writtenModels(t, h)[m.Role]["capabilities"]; exists || calls.Load() != 2 {
		t.Fatal("Apply or restart wrote a capability assertion or contacted the provider")
	}
	id := runIdentityFor(repo, "project")
	admission, err := svc.StartTurn(t.Context(), turnFor(id))
	if err != nil || admission.State != "accepted" || admission.Destination.Model != model {
		t.Fatalf("unexpected admission %s, %v", admission.State, err)
	}
	if terminal := waitRelayedTerminal(t, rec, id.RunID); terminal != "run.finished" || calls.Load() != 4 {
		t.Fatalf("chat: %s, calls=%d", terminal, calls.Load())
	}
}
