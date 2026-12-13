package ai

import (
	"encoding/json"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kstruzzieri/go-llm/config"
	"github.com/kstruzzieri/go-llm/fingerprint"
)

func TestNamedModelSurvivesRefresh(t *testing.T) {
	var requests atomic.Int32
	h, req, account := localListingService(t, func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		http.NotFound(w, r)
	})
	h.credStore.items[account] = ccKeyA
	const exact = "acme/coder-large"
	add := NamedModelRequest{Provider: req.Provider, Revision: req.Revision, Model: exact}
	result, err := h.svc.AddNamedModel(add)
	if err != nil || result.Status != "completed" || result.Projection == nil || requests.Load() != 0 {
		t.Fatalf("offline AddNamedModel status=%s err=%v requests=%d", result.Status, err, requests.Load())
	}
	assertNamed := func(p *SettingsProjection) {
		t.Helper()
		row := listingRow(t, p, req.Provider)
		if row.Listing != nil || row.Named == nil || !slices.Equal(row.Named.Models, []string{exact}) || p.Revision != req.Revision {
			t.Fatal("named model must be independent of listing and config")
		}
		if len(row.Named.Choices) != 1 || row.Named.Choices[0].Model != exact || len(row.Named.Choices[0].CapabilityFacts.Caps) != 0 {
			t.Fatal("unauthored model did not get an independent explanation")
		}
	}
	assertNamed(result.Projection)
	h.credStore.items[account] = ccKeyB
	refreshed := refreshRow(t, h, req, "completed")
	assertNamed(refreshed.Projection)
	if requests.Load() != 1 || listingRow(t, refreshed.Projection, req.Provider).ListingFailure != "listing_unsupported" {
		t.Fatal("only the explicit refresh may contact the provider")
	}
}

func TestNamedModelNoListAndCredentialIsolation(t *testing.T) {
	orig := listingPresets
	listingPresets = func() []listingPreset {
		return []listingPreset{{Endpoint: listingEndpoint, Format: fingerprint.AdapterOpenAICompat, Listing: "none"}}
	}
	t.Cleanup(func() { listingPresets = orig })
	h := newApplyHarness(t, strings.ReplaceAll(applyTargetConfigJSON, "https://api.example.com/v1", listingEndpoint))
	cli := sharedStoreOf(t).Log()
	// Independently named records are untrusted, even when every one is withheld.
	for _, m := range []string{"../file", "sk-secret-token", "/Users/sample/private"} {
		if err := cli.AddNamedModel(t.Context(), listingEndpoint, m); err != nil {
			t.Fatal(err)
		}
	}
	p, err := h.svc.Settings()
	if err != nil || listingRow(t, &p, "remote").Named != nil {
		t.Fatal("unsafe names must not create a visible named collection")
	}
	const exact = "vendor/new-model"
	if err := cli.RecordModelAccess(t.Context(), listingEndpoint, ccKeyB, exact, fingerprint.AccessRefused, 403, time.Now()); err != nil {
		t.Fatal(err)
	}
	add := NamedModelRequest{Provider: "remote", Revision: p.Revision, Model: exact}
	for range 2 {
		res, err := h.svc.AddNamedModel(add)
		if err != nil || res.Status != "completed" {
			t.Fatalf("add: %s, %v", res.Status, err)
		}
		row := listingRow(t, res.Projection, "remote")
		if row.Listing != nil || row.ListingState != "no_list" || row.Named == nil || !slices.Equal(row.Named.Models, []string{exact}) || row.Named.Truncated != 3 ||
			len(row.Named.Choices) != 1 || row.Named.Choices[0].Access != nil {
			t.Fatal("no-list named model used the wrong account or leaked names")
		}
		if err := validateSettingsProjection(*res.Projection); err != nil {
			t.Fatal(err)
		}
		raw, err := json.Marshal(res.Projection)
		if err != nil || structuralCheck(raw) != nil {
			t.Fatal("named projection failed structural contract")
		}
	}
	refreshRow(t, h, RefreshProviderModelsRequest{Provider: "remote", Revision: p.Revision}, "conflict")
}

func TestNamedModelValidation(t *testing.T) {
	h, req, account := localListingService(t, func(http.ResponseWriter, *http.Request) { t.Error("unexpected provider traffic") })
	h.credStore.items[account] = "tiny"
	naming := NamedModelRequest{Provider: req.Provider, Revision: req.Revision, Model: "acme/example"}
	for _, bad := range []string{"", " leading", "a//b", "../escape", "path%2fsecret", "api_key=secret", "acme/tiny", "host/file\\file", "abc\u202edef", strings.Repeat("x", maxProjectionIdentifierLen+1)} {
		naming.Model = bad
		if r, err := h.svc.AddNamedModel(naming); err != nil || r.Status != "invalid" || r.Projection != nil {
			t.Fatalf("accepted invalid exact name: %q %v", r.Status, err)
		}
	}
	for _, extra := range []string{`"endpoint":"https://example.org"`, `"key":"x"`, `"choices":[]`} {
		data := fmt.Sprintf(`{"provider":"unused","revision":%q,"model":"acme/example",%s}`, req.Revision, extra)
		if json.Unmarshal([]byte(data), &NamedModelRequest{}) == nil {
			t.Error("accepted unexpected field")
		}
	}
	naming.Model = "ok"
	naming.Revision = strings.Repeat("0", 64)
	if r, _ := h.svc.AddNamedModel(naming); r.Status != "conflict" {
		t.Fatalf("wrong revision: %q", r.Status)
	}
	p, err := h.svc.Settings()
	if err != nil || listingRow(t, &p, req.Provider).Named != nil {
		t.Fatal("invalid name changed store")
	}
}

// 501 exact names behind a provider with no list must use the same
// one-shot continuation path as a normal listing. The key may change
// without a revision change. Named IDs survive, account access does not.
func TestNamedModelPagingAndAccountAccess(t *testing.T) {
	h, req, account := localListingService(t, func(http.ResponseWriter, *http.Request) { t.Error("offline paging contacted provider") })
	h.credStore.items[account] = ccKeyA
	endpoint := h.svc.snapshotOrBuild().loaded.Config.Providers[req.Provider].BaseURL
	orig := listingPresets
	listingPresets = func() []listingPreset {
		return []listingPreset{{Endpoint: endpoint, Format: fingerprint.AdapterOpenAICompat, Listing: "none"}}
	}
	t.Cleanup(func() { listingPresets = orig })
	log := sharedStoreOf(t).Log()
	for i := range maxListingModels + 1 {
		if err := log.AddNamedModel(t.Context(), endpoint, fmt.Sprintf("vendor/model-%03d", i)); err != nil {
			t.Fatal(err)
		}
	}
	const last = "vendor/model-500"
	if err := log.RecordModelAccess(t.Context(), endpoint, ccKeyA, last, fingerprint.AccessRefused, 404, time.Now()); err != nil {
		t.Fatal(err)
	}
	firstPage := func() ListingPageRequest {
		t.Helper()
		p, err := h.svc.Settings()
		if err != nil {
			t.Fatal(err)
		}
		row := listingRow(t, &p, req.Provider)
		if row.Listing != nil || row.ListingState != "no_list" || row.Named == nil || row.Named.Total != 501 || len(row.Named.Choices) != 500 || row.Named.Next == "" {
			t.Fatal("expected a bounded first page and a named continuation")
		}
		return ListingPageRequest{Provider: req.Provider, Revision: p.Revision, Cursor: row.Named.Next}
	}
	page := func(q ListingPageRequest, status string) ListingPageResult {
		t.Helper()
		p, err := h.svc.ReadListingPage(q)
		if err != nil || p.Status != status || p.Next != "" {
			t.Fatalf("continuation: status=%s err=%v", p.Status, err)
		}
		if status == "ok" {
			if !slices.Equal(p.Models, []string{last}) || len(p.Choices) != 1 || p.Choices[0].Model != last {
				t.Fatal("missing named model and explanation")
			}
		} else if len(p.Choices) != 0 || len(p.Models) != 0 {
			t.Fatal("rejected cursor exposed data")
		}
		return p
	}
	q := firstPage()
	if a := page(q, "ok").Choices[0].Access; a == nil || a.Status != 404 {
		t.Fatal("missing access")
	}
	page(q, "conflict")
	q = firstPage()
	h.credStore.items[account] = ccKeyB
	page(q, "conflict")
	if page(firstPage(), "ok").Choices[0].Access != nil {
		t.Fatal("another credential's access visible")
	}
	q = firstPage()
	if err := log.RecordModelAccess(t.Context(), endpoint, ccKeyB, last, fingerprint.AccessAnswered, 0, time.Now()); err != nil {
		t.Fatal(err)
	}
	page(q, "conflict")
}

func TestListingBatchesChoicesAndRetriesGenerationChange(t *testing.T) {
	const ep = "https://models.example.org"
	const adapter = fingerprint.AdapterOpenAICompat
	cfg := config.Config{Providers: map[string]config.ProviderConfig{"hosted": {BaseURL: ep, APIFormat: adapter}}}
	log := openTestEvidenceStore(t, t.TempDir()).Log()
	members := make([]fingerprint.ListingMember, 300)
	for i := range members {
		members[i].Model = fmt.Sprintf("org/item-%03d", i)
	}
	if err := log.PublishListings(t.Context(), []fingerprint.ListingPublish{{Endpoint: ep, Adapter: adapter, StartedAt: time.Now(), Members: members}}); err != nil {
		t.Fatal(err)
	}
	reads := 0
	r := interleavedListingReader{log, func(string) error {
		reads++
		if reads == 2 {
			return log.AddNamedModel(t.Context(), ep, "outside-list")
		}
		return nil
	}}
	ev, err := explainEvidence(t.Context(), &cfg, keyAsLoaded(&cfg), r, capabilityStoreFile, forPage, nil)
	if err != nil {
		t.Fatal(err)
	}
	view := ev.listings["hosted"]
	if view.state != "ready" || view.snapshot == nil || view.named == nil || len(view.snapshot.Choices) != len(members) || len(view.named.Choices) != 1 || reads != 4 {
		t.Fatalf("listing and evidence should be re-read together after a conflicting publication: state=%s reads=%d", view.state, reads)
	}
	for i, choice := range view.snapshot.Choices {
		if choice.Model != members[i].Model || checkContractEvidence(choice.CapabilityFacts) != nil {
			t.Fatalf("choice %d missing canonical facts", i)
		}
	}
}

func TestOllamaChoicesKeepScopedNamesAndAccessWithRuntimeDigest(t *testing.T) {
	const (
		ep      = "http://localhost:11434"
		model   = "vendor/model:latest"
		adapter = fingerprint.AdapterOllama
	)
	cfg := config.Config{Providers: map[string]config.ProviderConfig{"lan": {BaseURL: ep, APIKey: ccKeyA, APIFormat: adapter}}}
	dir := t.TempDir()
	e := newEvidenceStore(evidenceEnv(dir))
	t.Cleanup(func() { _ = e.close() })
	writer := e.listingWriter(t.Context())
	cli := openTestEvidenceStore(t, dir).Log()
	start := time.Now().Add(-time.Minute)
	// Key A can discover the exact spelling only. Another account later
	// observed a different digest and a conflicting untagged alias.
	for i, key := range []string{ccKeyA, ccKeyB} {
		observed := start.Add(time.Duration(i) * time.Second)
		digest := []string{"old", "current"}[i]
		members := []fingerprint.ListingMember{{Model: model, Digest: digest}}
		if i == 1 {
			members = append(members, fingerprint.ListingMember{Model: "vendor/model", Digest: "other"}, fingerprint.ListingMember{Model: "other-account"})
		}
		pub := fingerprint.ListingPublish{Endpoint: ep, Adapter: adapter, APIKey: key, StartedAt: observed, Members: members,
			Facts: []fingerprint.EvidenceRow{{
				KeyVersion: fingerprint.EvidenceKeyVersion, Endpoint: ep, Adapter: adapter, Model: model, Digest: digest, Capability: "chat",
				Source: fingerprint.EvidenceSourceProvider, Kind: fingerprint.EvidenceKindAnswer,
				State:  []fingerprint.CapProbeState{fingerprint.CapProbeNo, fingerprint.CapProbeYes}[i],
				Method: fingerprint.MethodOllamaShow, MethodVersion: 1, ObservedAt: observed,
			}},
		}
		if err := writer.PublishListings(t.Context(), []fingerprint.ListingPublish{pub}); err != nil {
			t.Fatal(err)
		}
	}
	if err := cli.RecordModelAccess(t.Context(), ep, ccKeyA, model, fingerprint.AccessRefused, 403, start); err != nil {
		t.Fatal(err)
	}
	if err := cli.RecordModelAccess(t.Context(), ep, "", model, fingerprint.AccessAnswered, 0, start.Add(time.Second)); err != nil {
		t.Fatal(err)
	}
	if err := cli.AddNamedModel(t.Context(), ep, model); err != nil {
		t.Fatal(err)
	}
	ev, err := explainEvidence(t.Context(), &cfg, keyAsLoaded(&cfg), cli, capabilityStoreFile, forPage, nil)
	if err != nil {
		t.Fatal(err)
	}
	p := buildSettingsProjection(loadedAgentConfig{Config: &cfg}, nil, ev)
	copyOfPage := p.clone()
	for _, l := range []*ProviderListing{copyOfPage.Providers[0].Named, copyOfPage.Providers[0].Listing} {
		if l == nil || !slices.Equal(l.Models, []string{model}) || len(l.Choices) != 1 {
			t.Fatal("wrong account's names")
		}
		c := l.Choices[0]
		if c.Access == nil || c.Access.Status != 403 || !slices.Contains(c.CapabilityFacts.Caps, "chat") {
			t.Fatal("wrong account access or digest")
		}
		l.Models[0] = "changed"
		c.Access.Status = 404
		c.CapabilityFacts.Evidence[0].Source = "none"
	}
	for _, l := range []*ProviderListing{p.Providers[0].Named, p.Providers[0].Listing} {
		if l.Models[0] != model || l.Choices[0].Access.Status != 403 || l.Choices[0].CapabilityFacts.Evidence[0].Source != "provider" {
			t.Fatal("a cloned projection modified the original")
		}
	}
}
