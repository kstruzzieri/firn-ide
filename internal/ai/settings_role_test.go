package ai

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"

	"github.com/kstruzzieri/go-llm/config"
)

const pickerProfile = `{
 "providers":{"local":{"base_url":"http://localhost:11434","api_key":"fixture","timeout":"1m30s","api_format":"openai-compat","slot_discovery":true}},
 "models":{
 "fast":{"name":"alpha","type":"dense","provider":"local","slots":2,"description":"Original","options":{"temperature":0.4},"capabilities":["chat","stream","tool_call"],"fallbacks":["small"]},
 "small":{"name":"beta","type":"dense","provider":"local"},
 "owner":{"name":"same","type":"dense","provider":"local","capabilities":["chat","stream","tool_call"]},
 "judge":{"name":"same","type":"dense","provider":"local","description":"Judge","fallbacks":["small"]},
 "other":{"name":"gamma","type":"dense","provider":"local","fallbacks":["fast"]}
 },
 "defaults":{"agent":"fast","chat":"fast","analysis":"other"}
}`

func TestRolePickerBind(t *testing.T) {
	h := newApplyHarness(t, pickerProfile)
	bind := Change{Kind: changeKindRoute, UseCase: "agent", Role: "judge"}
	result, err := h.svc.ApplySettings(h.request(t, bind))
	if err != nil || result.Status != "applied" {
		t.Fatalf("ApplySettings(bind) = %+v, %v, want applied", result, err)
	}
	var want, got map[string]any
	if err := json.Unmarshal([]byte(pickerProfile), &want); err != nil {
		t.Fatal(err)
	}
	want["defaults"].(map[string]any)["agent"] = "judge"
	if err := json.Unmarshal(h.targetBytes(t), &got); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(got, want) {
		t.Error("ApplySettings(bind) changed more than defaults.agent")
	}
}

func TestRolePickerWrites(t *testing.T) {
	for _, kind := range []string{"fork", "shared", "create", "automatic"} {
		t.Run(kind, func(t *testing.T) {
			h := newApplyHarness(t, pickerProfile)
			change := routeChange("agent", "local", "new", "chat", "stream", "tool_call")
			switch kind {
			case "fork":
				change.NewRole = "mine"
				change.ForkFrom = "fast"
			case "shared":
				change.ChangeRole = "fast"
			case "create":
				change.NewRole = "fresh"
			}
			if kind != "create" {
				result, err := h.svc.ApplySettings(h.request(t, change))
				if err != nil || result.Status != "drop_confirmation_required" || len(result.Drops) != 1 || !reflect.DeepEqual(result.Drops[0].Fields, []string{"slots"}) {
					t.Fatalf("ApplySettings(%s) = %+v, %v, want slots confirmation", kind, result, err)
				}
				change.ConfirmDrops = []string{"slots"}
			}
			result, err := h.svc.ApplySettings(h.request(t, change))
			if err != nil || result.Status != "applied" {
				t.Fatalf("ApplySettings(%s) = %+v, %v, want applied", kind, result, err)
			}
			var doc struct {
				Defaults map[string]string
				Models   map[string]map[string]any
			}
			if err := json.Unmarshal(h.targetBytes(t), &doc); err != nil {
				t.Fatal(err)
			}
			role := map[string]string{"fork": "mine", "shared": "fast", "create": "fresh", "automatic": "agent-m"}[kind]
			target := doc.Models[role]
			if doc.Defaults["agent"] != role || doc.Defaults["chat"] != "fast" || doc.Defaults["analysis"] != "other" || target["name"] != "new" || target["slots"] != nil {
				t.Fatalf("reopen(%s) routes = %v, target = %v", kind, doc.Defaults, target)
			}
			if kind != "shared" && doc.Models["fast"]["name"] != "alpha" {
				t.Errorf("reopen(%s) changed fast", kind)
			}
			if kind == "create" {
				if target["fallbacks"] != nil || target["description"] != nil {
					t.Error("new role inherited old fields")
				}
			} else if target["description"] != "Original" || !reflect.DeepEqual(target["options"], map[string]any{"temperature": 0.4}) || !reflect.DeepEqual(target["fallbacks"], []any{"small"}) {
				t.Errorf("reopen(%s) lost copied fields: %v", kind, target)
			}
		})
	}
}

func TestRolePickerRefuses(t *testing.T) {
	for _, name := range []string{"missing", "floor", "taken", "cycle", "control", "limit", "bidi", "collision", "wrong-drops"} {
		t.Run(name, func(t *testing.T) {
			body := pickerProfile
			if name == "cycle" {
				body = strings.Replace(body, `"name":"beta"`, `"name":"beta","fallbacks":["fast"]`, 1)
			}
			if name == "cycle" {
				path := stageApplyTarget(t, body)
				if _, err := config.Load(path); err == nil || !strings.Contains(err.Error(), "circular fallback") {
					t.Error("cyclic profile unexpectedly loaded")
				}
				return
			}
			h := newApplyHarness(t, body)
			change := routeChange("agent", "local", "new", "chat", "stream", "tool_call")
			change.NewRole = "copy"
			switch name {
			case "missing":
				change = Change{Kind: changeKindRoute, UseCase: "agent", Role: name}
			case "floor":
				change = Change{Kind: changeKindRoute, UseCase: "agent", Role: "small"}
			case "taken":
				change.NewRole = "fast"
			case "control":
				change.NewRole = "a\nb"
			case "bidi":
				change.NewRole = "a\u2067"
			case "limit":
				change.NewRole = strings.Repeat("é", 129)
			case "wrong-drops":
				change.ForkFrom = "fast"
				change.ConfirmDrops = []string{"think_tags"}
			}
			req := h.request(t, change)
			if name == "collision" {
				change.UseCase = "chat"
				req.Changes = append(req.Changes, change)
			}
			before := string(h.targetBytes(t))
			result, err := h.svc.ApplySettings(req)
			if (err == nil && result.Status == "applied") || string(h.targetBytes(t)) != before {
				t.Fatalf("ApplySettings(%s) = %+v, %v, want refusal and unchanged profile", name, result, err)
			}
		})
	}
}

func TestRolePickerRefusesCompetingRetarget(t *testing.T) {
	h := newApplyHarness(t, pickerProfile)
	first := routeChange("chat", "local", "new", "chat", "stream", "tool_call")
	first.ChangeRole = "fast"
	first.ConfirmDrops = []string{"slots"}
	second := Change{Kind: changeKindRoute, UseCase: "analysis", Role: "fast"}
	result, err := h.svc.ApplySettings(h.request(t, first, second))
	if err != nil || result.Status != "diagnostics" || string(h.targetBytes(t)) != pickerProfile {
		t.Fatalf("ApplySettings(bind and replace) = %+v, %v, want refusal without write", result, err)
	}
}

func TestRolePickerBindRequiresExactUnknownAcknowledgement(t *testing.T) {
	h := newApplyHarness(t, pickerProfile)
	bind := Change{Kind: changeKindRoute, UseCase: "custom", Role: "judge"}
	result, err := h.svc.ApplySettings(h.request(t, bind))
	if err != nil || result.Status != "diagnostics" {
		t.Fatalf("ApplySettings(unconfirmed bind) = %+v, %v, want diagnostics", result, err)
	}
	result, err = h.svc.ApplySettings(h.request(t, confirmUnknown(bind, "custom")))
	if err != nil || result.Status != "applied" {
		t.Fatalf("ApplySettings(confirmed bind) = %+v, %v, want applied", result, err)
	}
}

func TestRolePickerRebindWithOverrideRequiresExactAcknowledgement(t *testing.T) {
	body := strings.Replace(pickerProfile, `"defaults":{`, `"defaults":{"custom":"fast",`, 1)
	h := newApplyHarness(t, body)
	change := routeChange("custom", "local", "same", "chat", "stream")
	change.ChangeRole = "owner"
	change.CapabilityFacts.Caps = canonicalCaps("chat", "stream", "tool_call")
	change.AssertCapabilities = change.ExposedCaps
	for _, unconfirmed := range []Change{change, confirmUnknown(change, "different")} {
		result, err := h.svc.ApplySettings(h.request(t, unconfirmed))
		if err != nil || result.Status != "diagnostics" || string(h.targetBytes(t)) != body {
			t.Fatalf("ApplySettings(%v) = %+v, %v, want refusal without write", unconfirmed.ConfirmUnknownUseCases, result, err)
		}
	}
	result, err := h.svc.ApplySettings(h.request(t, confirmUnknown(change, "custom")))
	if err != nil || result.Status != "applied" {
		t.Fatalf("confirmed rebind with override = %+v, %v, want applied", result, err)
	}
	cfg, err := config.Load(h.path)
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Defaults["custom"] != "owner" || cfg.Defaults["agent"] != "fast" || cfg.Defaults["chat"] != "fast" {
		t.Fatalf("unexpected defaults after rebind: %v", cfg.Defaults)
	}
	if caps, ok := writtenCapabilities(t, writtenModels(t, h)["owner"]); !ok || !reflect.DeepEqual(caps, change.ExposedCaps) {
		t.Errorf("owner capabilities = %v, want %v", caps, change.ExposedCaps)
	}
}
