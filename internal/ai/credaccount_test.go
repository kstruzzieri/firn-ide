package ai

import (
	"context"
	"regexp"
	"slices"
	"strings"
	"testing"

	"github.com/kstruzzieri/go-llm/config"
)

func TestCredentialAccountVectors(t *testing.T) {
	cases := []struct {
		provider  string
		raw       string
		canonical string
		account   string
	}{
		{
			provider:  "Team:West",
			raw:       "https://API.Example.COM:443/v1/",
			canonical: "https://api.example.com/v1",
			account:   "team-west-9aa8162a6bec783fad081717996b1eac4ce28b6b40f8d20e3c193d460a5930d5",
		},
		{
			provider:  "openai",
			raw:       "https://api.openai.com/",
			canonical: "https://api.openai.com",
			account:   "openai-92c76abe3c5ac941f59821e716064e996cb926047ee1582956b61a99d361527e",
		},
		{
			provider:  "OpenAI",
			raw:       "https://api.openai.com/",
			canonical: "https://api.openai.com",
			account:   "openai-7ffb5cd6105796bbe18d76488342006e0eef439818a313f44edf3634b78b2836",
		},
		{
			provider:  "local-ollama",
			raw:       "http://127.0.0.1:11434/",
			canonical: "http://127.0.0.1:11434",
			account:   "local-ollama-71d270aa35c1479306e46e3835bd91ec9829457c8fd449a33af4d9394e5efcde",
		},
		{
			provider:  "ipv6-edge",
			raw:       "https://[2001:0db8::1]:443/v1/",
			canonical: "https://[2001:db8::1]/v1",
			account:   "ipv6-edge-31ba3f647cdfe765f9b5916b81b924cbf438cd2f692635c2af29e02fef183e9f",
		},
		{
			provider:  ":::",
			raw:       "https://api.example.com/v1",
			canonical: "https://api.example.com/v1",
			account:   "provider-e04bf264cb547451581b3cbe7babc3c4ee0afca0ffd0fd3e0ae7835f0d25eba7",
		},
		{
			provider:  "Azure-OpenAI-Production-EastUS-2",
			raw:       "https://eastus.example.com/openai/",
			canonical: "https://eastus.example.com/openai",
			account:   "azure-openai-production-b0d3cdfb8dd0b27868cd6f9086fd54fe4a21692fbbf4fd6d572e35b5f0885f2c",
		},
		{
			provider:  "Zürich-LLM",
			raw:       "https://llm.example.ch/v1",
			canonical: "https://llm.example.ch/v1",
			account:   "z-rich-llm-275c9c32a31d51129cac1673a5aec0fe7263042dd7fd2003ea5d1e0a5c953495",
		},
	}

	for _, tc := range cases {
		t.Run(tc.provider, func(t *testing.T) {
			canonical, _, err := NormalizeEndpoint(tc.raw)
			if err != nil {
				t.Fatalf("NormalizeEndpoint(%q) unexpected error: %v", tc.raw, err)
			}
			if canonical != tc.canonical {
				t.Fatalf("NormalizeEndpoint(%q) = %q, want %q", tc.raw, canonical, tc.canonical)
			}
			if got := credentialAccount(tc.provider, canonical); got != tc.account {
				t.Fatalf("credentialAccount(%q, %q) = %q, want %q", tc.provider, canonical, got, tc.account)
			}
			got, ok := credentialAccountForURL(tc.provider, tc.raw)
			if !ok {
				t.Fatalf("credentialAccountForURL(%q, %q) ok = false, want true", tc.provider, tc.raw)
			}
			if got != tc.account {
				t.Fatalf("credentialAccountForURL(%q, %q) = %q, want %q", tc.provider, tc.raw, got, tc.account)
			}
		})
	}
}

func TestCredentialSlugRules(t *testing.T) {
	validSlug := regexp.MustCompile(`^[a-z0-9-]{1,24}$`)
	cases := []struct {
		in   string
		want string
	}{
		{"", "provider"},
		{"---", "provider"},
		{"A__B", "a-b"},
		{"-x-", "x"},
		{strings.Repeat("a", 30), strings.Repeat("a", 24)},
		{"12345678901234567890123-rest", "12345678901234567890123"},
		{"Zürich-LLM", "z-rich-llm"},
	}

	for _, tc := range cases {
		got := credentialSlug(tc.in)
		if got != tc.want {
			t.Errorf("credentialSlug(%q) = %q, want %q", tc.in, got, tc.want)
		}
		if !validSlug.MatchString(got) {
			t.Errorf("credentialSlug(%q) = %q does not match %s", tc.in, got, validSlug.String())
		}
	}
}

func TestCredentialAccountForURLRejectsUnnormalizable(t *testing.T) {
	got, ok := credentialAccountForURL("p", "https://user@host/")
	if ok || got != "" {
		t.Fatalf("credentialAccountForURL(p, https://user@host/) = (%q, %v), want (\"\", false)", got, ok)
	}
}

// A provider name go-llm's provider.NewDestination refuses (a line or
// paragraph separator, a control rune, a slash) names an item the golem CLI
// could never address, so it has no store account and is not store-eligible.
func TestCredentialAccountRefusesNamesGolemCannotAddress(t *testing.T) {
	const endpoint = "https://api.example.com/v1"
	for _, name := range []string{"a\u2028b", "a\u2029b", "a\x01b", "a/b"} {
		if got, ok := credentialAccountForURL(name, endpoint); ok || got != "" {
			t.Errorf("credentialAccountForURL(%q) = (%q, %v), want (\"\", false)", name, got, ok)
		}
		rows := buildCredentialRows(loadedAgentConfig{
			Config:       &config.Config{Providers: map[string]config.ProviderConfig{name: {BaseURL: endpoint}}},
			AuthoredKeys: map[string]authoredKey{name: {Kind: authoredKeyNone}},
		})
		if len(rows) != 1 || rows[0].Account != "" || rows[0].StoreEligible {
			t.Errorf("buildCredentialRows(%q) = %+v, want one row with no account", name, rows)
		}
	}
	if _, ok := credentialAccountForURL("a\u200bb", endpoint); !ok {
		t.Error("a name NewDestination accepts lost its account")
	}
}

// A key set for such a provider is refused as an invalid name, not as an
// invalid endpoint: the endpoint is fine.
func TestKeySetRefusesProviderNameGolemCannotAddress(t *testing.T) {
	body := `{
  "providers": {
    "a": {"base_url": "http://127.0.0.1:11434", "api_format": "ollama"},
    "b\u2028x": {"base_url": "https://api.example.com/v1", "api_format": "openai-compat"}
  },
  "models": {"m": {"name": "m", "provider": "a", "type": "dense", "capabilities": ["chat","stream","tool_call"]}},
  "defaults": {"agent": "m"}
}`
	stageApplyTarget(t, body)
	rev := stagedTargetRevision(t)
	_, res, _ := prepareSettingsApply(context.Background(), SettingsApplyRequest{
		TargetRevision: &rev, Source: ApplySource{Kind: applySourceApplied},
		Changes: []Change{{Kind: changeKindProviderKeySet, Name: "b\u2028x"}},
		Keys:    map[string]string{"b\u2028x": "sk-b"}, KeyDestination: keyDestinationStore,
	}, applyModeExisting, storeAvailable)
	want := Diagnostic{Code: codeProviderNameInvalid, SubjectKind: "provider", SubjectName: "b\u2028x", Blocking: true}
	if res == nil || len(res.Diagnostics) != 1 || res.Diagnostics[0] != want {
		t.Fatalf("prepare = %+v, want one %+v", res, want)
	}
}

// The projection names every provider golem cannot address with a
// non-blocking provider_name_invalid notice: such a provider has no store
// account, so its key can never be stored or read from the store.
func TestProjectionNoticesProviderNameGolemCannotAddress(t *testing.T) {
	cfg := projectionConfig()
	cfg.Providers["b x"] = config.ProviderConfig{BaseURL: "https://b.example.com/v1", APIFormat: "openai-compat"}
	cfg.Providers["c\x01y"] = config.ProviderConfig{BaseURL: "https://c.example.com/v1", APIFormat: "openai-compat"}
	p := buildSettingsProjection(loadedAgentConfig{Config: cfg, Origin: originUserConfig, Revision: testSettingsRevision}, nil)

	var got []Diagnostic
	for _, d := range p.Diagnostics {
		if d.Code == codeProviderNameInvalid {
			got = append(got, d)
		}
	}
	want := []Diagnostic{
		{Code: codeProviderNameInvalid, SubjectKind: "provider", SubjectName: "b x"},
		{Code: codeProviderNameInvalid, SubjectKind: "provider", SubjectName: "c�y"}, // sanitized like its row
	}
	if !slices.Equal(got, want) {
		t.Fatalf("provider_name_invalid notices = %+v, want %+v", got, want)
	}
	if len(p.Providers) != 3 {
		t.Fatalf("providers = %+v, want all three still projected", p.Providers)
	}
}
