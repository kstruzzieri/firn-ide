package ai

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"testing"
	"time"

	"github.com/kstruzzieri/go-llm/config"
)

// #490's contract fixtures. The Golem model row and its picker are frontend
// surfaces, so the backend's part of the contract is two files the frontend
// tests read: the projection Firn emits for the design's hybrid-cc profile,
// and the document the existing planner writes for the one change the picker
// stages there. Set FIRN_UPDATE_GOLDEN=1 to rewrite the projection after an
// intended change; the written document is compared, never rewritten.

// golemModelRowDir is absolute: the apply harness changes directory.
var golemModelRowDir = func() string {
	dir, err := filepath.Abs(filepath.Join("testdata", "golem_model_row"))
	if err != nil {
		panic(err)
	}
	return dir
}()

func readGolemModelRowFixture(t *testing.T, name string) []byte {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(golemModelRowDir, name))
	if err != nil {
		t.Fatalf("read %s: %v", name, err)
	}
	return raw
}

// indentJSON re-encodes raw with sorted keys and two-space indent, so two
// documents compare by value and a golden file diffs line by line.
func indentJSON(t *testing.T, raw []byte) []byte {
	t.Helper()
	var value any
	if err := json.Unmarshal(raw, &value); err != nil {
		t.Fatalf("decode: %v\n%s", err, raw)
	}
	out, err := json.MarshalIndent(value, "", "  ")
	if err != nil {
		t.Fatalf("encode: %v", err)
	}
	return append(out, '\n')
}

func TestGolemModelRowHybridCCProjection(t *testing.T) {
	h := newApplyHarness(t, string(readGolemModelRowFixture(t, "hybrid-cc.models.json")))
	result, err := h.svc.ReloadSettings()
	if err != nil {
		t.Fatalf("ReloadSettings: %v", err)
	}
	if result.Busy || result.Projection.State != "ready" {
		t.Fatalf("reload = busy %v, state %q; want a Ready projection", result.Busy, result.Projection.State)
	}
	raw, err := json.Marshal(result)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	got := indentJSON(t, raw)
	golden := filepath.Join(golemModelRowDir, "hybrid-cc.reload.json")
	if os.Getenv("FIRN_UPDATE_GOLDEN") == "1" {
		if err := os.WriteFile(golden, got, 0o644); err != nil {
			t.Fatalf("write golden: %v", err)
		}
	}
	if want := readGolemModelRowFixture(t, "hybrid-cc.reload.json"); !bytes.Equal(got, want) {
		t.Errorf("hybrid-cc projection drifted from %s; rerun with FIRN_UPDATE_GOLDEN=1 if intended:\n%s", golden, got)
	}
}

func hybridPick(t *testing.T) Change {
	t.Helper()
	var pinned struct {
		Changes []Change `json:"changes"`
	}
	if err := json.Unmarshal(readGolemModelRowFixture(t, "hybrid-cc.use-glm.request.json"), &pinned); err != nil {
		t.Fatalf("request fixture: %v", err)
	}
	if len(pinned.Changes) != 1 || pinned.Changes[0].UseCase != "agent" {
		t.Fatalf("request fixture carries %+v; want the picker's one agent route change", pinned.Changes)
	}
	return pinned.Changes[0]
}

// The picker's Use model sends the request the frontend test pins in
// hybrid-cc.use-glm.request.json — the route editor also names the fork.
// After revision and destination approval checks, it writes exactly
// hybrid-cc.use-glm.written.json.
func TestGolemModelRowUseModelWritesTheRouteEditorDocument(t *testing.T) {
	h := newApplyHarness(t, string(readGolemModelRowFixture(t, "hybrid-cc.models.json")))
	change := hybridPick(t)
	// #491: only the primary destination counts; a remote fallback grants nothing.
	request := h.request(t, change)
	before := h.targetBytes(t)
	res, err := h.svc.ApplySettings(request)
	if err != nil {
		t.Fatalf("ApplySettings: %v", err)
	}
	if res.Status != "consent_required" || res.Challenge == nil || len(res.Challenge.Destinations) != 1 {
		t.Fatalf("ApplySettings = %+v, want approval for the one new primary destination", res)
	}
	destination := res.Challenge.Destinations[0]
	if destination.Provider != change.ModelFacts.Provider || destination.Model != change.ModelFacts.Model {
		t.Fatalf("ApplySettings destination = %+v, want the picked model %+v", destination, change.ModelFacts)
	}
	if !bytes.Equal(h.targetBytes(t), before) {
		t.Fatal("ApplySettings wrote the configuration before destination approval")
	}
	res = h.confirm(t, res.Challenge.Token, request)
	if res.Status != "applied" {
		t.Fatalf("ConfirmSettingsApply status = %q (%+v), want applied", res.Status, res)
	}
	for _, provider := range []string{"commandcode", "llamacpp"} {
		if got := writtenProviderTimeout(t, h, provider); got != nil {
			t.Errorf("ApplySettings(agent route) wrote providers.%s.timeout = %s, want absent", provider, got)
		}
	}
	got := indentJSON(t, h.targetBytes(t))
	want := indentJSON(t, readGolemModelRowFixture(t, "hybrid-cc.use-glm.written.json"))
	if !bytes.Equal(got, want) {
		t.Errorf("written document differs from hybrid-cc.use-glm.written.json:\n%s", got)
	}
}

func TestGolemModelRowHybridForkDefaults(t *testing.T) {
	temperature, zero, topP := 0.4, 0.0, 0.9
	tuned := &config.SamplingOptions{Temperature: &zero, TopP: &topP}
	for _, tc := range []struct {
		name    string
		shared  bool
		options *config.SamplingOptions
		note    string
	}{
		{"picker", false, nil, ""},
		{"shared", true, nil, ""},
		{"picker tuned", false, tuned, ""},
		{"shared tuned", true, tuned, "Tool routing"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var seed config.Config
			if err := json.Unmarshal(readGolemModelRowFixture(t, "hybrid-cc.models.json"), &seed); err != nil {
				t.Fatal(err)
			}
			fast := seed.Models["fast"]
			fast.Options = &config.SamplingOptions{Temperature: &temperature}
			seed.Models["fast"] = fast
			// One selector can have several cards. A card with no options
			// must not mask another's explicit zero or supply a role note.
			glm := seed.Models["cc-agent"]
			glm.Options = tc.options
			seed.Models["tuned"] = glm
			// The same model id under a different provider is a separate selector.
			seed.Models["other-glm"] = config.ModelConfig{
				Provider: fast.Provider, Name: glm.Name, Type: glm.Type, Options: fast.Options,
			}
			body, err := json.Marshal(seed)
			if err != nil {
				t.Fatal(err)
			}
			h := newApplyHarness(t, string(body))
			change := hybridPick(t)
			if tc.shared {
				change.ForkFrom, change.NewRole, change.Note = "fast", "agent-m", tc.note
			}
			req := h.request(t, change)
			res := h.confirm(t, h.challenge(t, req), req)
			if res.Status != "applied" {
				t.Fatalf("ConfirmSettingsApply(%s) = %+v, want applied", tc.name, res)
			}
			got, err := config.Load(h.path)
			if err != nil {
				t.Fatal(err)
			}
			fork := got.Models["agent-m"]
			if fork.Provider != glm.Provider || fork.Name != glm.Name || fork.Description != tc.note ||
				!reflect.DeepEqual(fork.Options, tc.options) || !reflect.DeepEqual(fork.Fallbacks, fast.Fallbacks) {
				t.Errorf("reopen(%s) = %+v, want GLM with note %q, sampling %+v and fallbacks %v", tc.name, fork, tc.note, tc.options, fast.Fallbacks)
			}
			delete(got.Models, "agent-m")
			seed.Defaults["agent"] = "agent-m"
			if !reflect.DeepEqual(got.Defaults, seed.Defaults) || !reflect.DeepEqual(got.Models, seed.Models) {
				t.Errorf("reopen(%s) changed another role or binding", tc.name)
			}
			reload, err := h.svc.ReloadSettings()
			if err != nil || reload.Projection.State != "ready" || reload.Projection.Revision != res.Projection.Revision {
				t.Fatalf("ReloadSettings(%s) = %+v, %v, want applied revision", tc.name, reload, err)
			}
			if projected := projectedModel(t, reload.Projection, "agent-m"); projected.Description != tc.note || !reflect.DeepEqual(projected.Fallbacks, fast.Fallbacks) {
				t.Errorf("ReloadSettings(%s) = %+v, want note %q and fallbacks %v", tc.name, projected, tc.note, fast.Fallbacks)
			}
		})
	}
}

// The note is part of what the user approves: confirming with another note is
// a different request.
func TestGolemModelRowForkNoteIsPartOfTheApproval(t *testing.T) {
	h := newApplyHarness(t, string(readGolemModelRowFixture(t, "hybrid-cc.models.json")))
	change := hybridPick(t)
	change.ForkFrom, change.NewRole, change.Note = "fast", "agent-m", "Approved note"
	token := h.challenge(t, h.request(t, change))
	before := h.targetBytes(t)
	change.Note = "Another note"
	res := h.confirm(t, token, h.request(t, change))
	if res.Status != "conflict" || res.Conflict != "challenge" {
		t.Fatalf("ConfirmSettingsApply(another note) = %+v, want conflict:challenge", res)
	}
	if !bytes.Equal(before, h.targetBytes(t)) {
		t.Fatal("a confirm with another note wrote to the target")
	}
}

func TestGolemModelRowRoutePreservesExplicitProviderTimeout(t *testing.T) {
	h := newApplyHarness(t, applyTargetConfigJSON)
	change := routeChange("agent", "ollama", "tool-model", "chat", "stream", "tool_call")
	res, err := h.svc.ApplySettings(h.request(t, change))
	if err != nil || res.Status != "applied" {
		t.Fatalf("ApplySettings(agent route) = %q, %v, want applied", res.Status, err)
	}
	raw := writtenProviderTimeout(t, h, "remote")
	var got config.Duration
	if err := json.Unmarshal(raw, &got); err != nil || got.Duration != 90*time.Second {
		t.Errorf("ApplySettings(agent route) wrote providers.remote.timeout = %s (%v), want 90s", raw, err)
	}
}

func writtenProviderTimeout(t *testing.T, h *applyHarness, provider string) json.RawMessage {
	t.Helper()
	var doc struct {
		Providers map[string]map[string]json.RawMessage `json:"providers"`
	}
	if err := json.Unmarshal(h.targetBytes(t), &doc); err != nil {
		t.Fatalf("decode written providers: %v", err)
	}
	if doc.Providers[provider] == nil {
		t.Fatalf("ApplySettings removed provider %q", provider)
	}
	return doc.Providers[provider]["timeout"]
}
