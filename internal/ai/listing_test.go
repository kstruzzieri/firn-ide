package ai

import (
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
)

func TestListingIntentOnlyOnExplicitProviderAdd(t *testing.T) {
	for _, tc := range []struct {
		kind, flag, format string
		allow              bool
	}{
		{"provider-add", "true", "openai-compat", true},
		{"provider-add", "true", "ollama", true},
		{"provider-add", "false", "ollama", false},
		{"provider-add", "null", "ollama", false},
		{"provider-add", "true", "", false},
		{"provider-update", "true", "ollama", false},
	} {
		raw := `{"kind":"` + tc.kind + `","name":"p","endpoint":"https://example.org","listAfterApply":` + tc.flag
		if tc.format != "" {
			raw += `,"apiFormat":"` + tc.format + `"`
		}
		var c Change
		ok := json.Unmarshal([]byte(raw+"}"), &c) == nil && validateChange(c) == nil
		if ok != tc.allow {
			t.Errorf("kind %s flag %s format %q accepted=%t", tc.kind, tc.flag, tc.format, ok)
		}
	}
}

const listingEndpoint = "https://api.commandcode.ai/provider"

func addListedProvider(name, endpoint, format string) Change {
	return Change{Kind: changeKindProviderAdd, Name: name, Endpoint: &endpoint, APIFormat: &format, ListAfterApply: true}
}

func TestUnroutedListingChallengeBindsIntent(t *testing.T) {
	h := newApplyHarness(t, applyTargetConfigJSON)
	stubListingHost(t, h, func(http.ResponseWriter, *http.Request) { t.Error("unconfirmed or unchecked add sent a request") })
	change := addListedProvider("commandcode", listingEndpoint, "openai-compat")
	req := h.request(t, change)
	pre := string(h.targetBytes(t))
	res, err := h.svc.ApplySettings(req)
	if err != nil || res.Status != "consent_required" || res.Challenge == nil || len(res.Challenge.Destinations) != 1 {
		t.Fatalf("got %s, %v, want a single listing consent", res.Status, err)
	}
	d := res.Challenge.Destinations[0]
	if d.Endpoint != listingEndpoint || d.Provider != "commandcode" || d.Model != "" || !slices.Equal(d.Provenance, []string{"listing/openai-compat"}) {
		t.Fatalf("wrong prompt: %+v", d)
	}
	req.Changes[0].ListAfterApply = false
	if r := h.confirm(t, res.Challenge.Token, req); r.Status != "conflict" {
		t.Fatalf("mismatched opt-in: %s", r.Status)
	}
	if string(h.targetBytes(t)) != pre || h.svc.consent.Has(destinationDigest("commandcode", listingEndpoint)) {
		t.Fatal("changed intent wrote the document or grant")
	}
	if result, err := h.svc.ApplySettings(req); err != nil || result.Status != "applied" {
		t.Fatalf("unchecked add: %s, %v", result.Status, err)
	}
}

// Retain the actual host, base path, HTTP client and consent classification.
// Only the dialer and TLS trust point to the test server.
func stubListingHost(t *testing.T, h *applyHarness, handler http.HandlerFunc) {
	t.Helper()
	srv := httptest.NewTLSServer(handler)
	t.Cleanup(srv.Close)
	h.svc.listingTransport = func() *http.Transport {
		tr := srv.Client().Transport.(*http.Transport).Clone()
		tr.TLSClientConfig.ServerName = "example.com"
		tr.DialContext = func(ctx context.Context, network, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, network, srv.Listener.Addr().String())
		}
		return tr
	}
}

func listingRow(t *testing.T, p *SettingsProjection, name string) ProviderProjection {
	t.Helper()
	if p != nil {
		for _, r := range p.Providers {
			if r.Name == name {
				return r
			}
		}
	}
	t.Fatalf("missing provider %s", name)
	return ProviderProjection{}
}

func TestCommandCodeListedOnceAfterApprovedApply(t *testing.T) {
	h := newApplyHarness(t, applyTargetConfigJSON)
	before := writtenModels(t, h)
	var calls atomic.Int32
	stubListingHost(t, h, func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.Method != "GET" || r.URL.RequestURI() != "/provider/v1/models" || r.Host != "api.commandcode.ai" || r.Header.Get("Authorization") != "Bearer "+ccKeyA {
			t.Error("unexpected listing request")
		}
		raw, err := os.ReadFile(h.path)
		if err != nil || !strings.Contains(string(raw), "commandcode") || !h.svc.consent.Has(destinationDigest("commandcode", listingEndpoint)) {
			t.Error("listing preceded config or approval")
		}
		_, _ = io.WriteString(w, `{"data":[{"id":"zai-org/GLM-5.2"},{"id":"another"}]}`)
	})
	req := h.request(t, addListedProvider("commandcode", listingEndpoint, "openai-compat"), Change{Kind: changeKindProviderKeySet, Name: "commandcode"})
	req.KeyDestination = keyDestinationStore
	req.Keys["commandcode"] = ccKeyA
	token := h.challenge(t, req)
	if calls.Load() != 0 {
		t.Fatal("premature listing")
	}
	res := h.confirm(t, token, req)
	if res.Status != "applied" || calls.Load() != 1 {
		t.Fatalf("status=%s, requests=%d", res.Status, calls.Load())
	}
	row := listingRow(t, res.Projection, "commandcode")
	if row.Listing == nil || !slices.Equal(row.Listing.Models, []string{"another", "zai-org/GLM-5.2"}) || len(before) != len(writtenModels(t, h)) || strings.Contains(string(h.targetBytes(t)), "listAfterApply") {
		t.Fatal("missing list or changed model document")
	}
}

func refreshRow(t *testing.T, h *applyHarness, req RefreshProviderModelsRequest, status string) RefreshProviderModelsResult {
	t.Helper()
	r, err := h.svc.RefreshProviderModels(req)
	if err != nil || r.Status != status {
		t.Fatalf("Refresh got %s, %v, want %s", r.Status, err, status)
	}
	return r
}

func TestRefreshListsOnlyTheConfirmedRow(t *testing.T) {
	h := newApplyHarness(t, applyTargetConfigJSON)
	before := string(h.targetBytes(t))
	var calls atomic.Int32
	stubListingHost(t, h, func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.Host != "api.example.com" || r.Method != "GET" || r.URL.RequestURI() != "/v1/v1/models" {
			t.Errorf("unexpected listing request %s %s", r.Method, r.URL.RequestURI())
		}
		_, _ = io.WriteString(w, `{"data":[{"id":"test-model"}]}`)
	})
	req := RefreshProviderModelsRequest{Provider: "remote", Revision: stagedTargetRevision(t)}
	ask := func() string {
		c := refreshRow(t, h, req, "consent_required").Challenge
		if c == nil || len(c.Destinations) != 1 || c.Destinations[0].Provider != "remote" {
			t.Fatal("wrong approval scope")
		}
		return c.Token
	}
	bad := req
	bad.ChallengeToken = ask()
	h.svc.CancelSettingsApply(bad.ChallengeToken)
	refreshRow(t, h, bad, "conflict")
	bad.ChallengeToken = ask()
	bad.Provider = "ollama"
	refreshRow(t, h, bad, "conflict")
	if r, err := h.svc.ConfirmDestinationGrants(ask()); err != nil || r.Status != "conflict" {
		t.Fatal("grant-only consumed listing token")
	}
	if r := h.confirm(t, ask(), h.request(t)); r.Status != "conflict" {
		t.Fatal("write consumed listing token")
	}
	confirmed := req
	confirmed.ChallengeToken = ask()
	h.svc.applying.Store(true)
	refreshRow(t, h, confirmed, "busy")
	h.svc.applying.Store(false)
	if calls.Load() != 0 {
		t.Fatal("unapproved traffic")
	}
	res := refreshRow(t, h, confirmed, "completed")
	if res.Projection.Revision != req.Revision || len(res.ListingOutcomes) != 1 || res.ListingOutcomes[0] != (ListingOutcome{"remote", "listed"}) || listingRow(t, res.Projection, "remote").Listing == nil {
		t.Fatal("missing refresh result")
	}
	refreshRow(t, h, confirmed, "conflict")
	if calls.Load() != 1 {
		t.Fatal("confirmation replay")
	}
	refreshRow(t, h, req, "completed")
	if calls.Load() != 2 || string(h.targetBytes(t)) != before {
		t.Fatal("refresh wrote config or made extra requests")
	}
}
