package ai

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"github.com/kstruzzieri/go-llm/config"
	"github.com/kstruzzieri/go-llm/configview"
	"github.com/kstruzzieri/go-llm/fingerprint"
	"github.com/kstruzzieri/go-llm/provider"
)

func TestMemoryOnlyListingSurvivesRetryAndRebind(t *testing.T) {
	root := canonicalTempDir(t)
	data := filepath.Join(root, "inner", "data")
	es := newEvidenceStore(evidenceEnv(data))
	now := time.Now()
	es.now = func() time.Time { return now }
	t.Cleanup(func() { _ = es.close() })
	es.rebind(root)
	const ep = "https://provider.example"
	es.read(t.Context(), func(r fingerprint.EvidenceReader, status string) {
		if status != capabilityStoreMemoryOnly {
			t.Fatalf("status = %q", status)
		}
		err := es.store.Log().PublishListings(t.Context(), []fingerprint.ListingPublish{{
			Endpoint: ep, Adapter: fingerprint.AdapterOpenAICompat, StartedAt: now, Members: []fingerprint.ListingMember{{Model: "namespace/name"}},
		}})
		if err != nil {
			t.Fatal(err)
		}
	})
	var listedAt time.Time
	check := func(wantStatus string) {
		t.Helper()
		es.read(t.Context(), func(r fingerprint.EvidenceReader, status string) {
			if status != wantStatus {
				t.Fatalf("status=%q, want %q", status, wantStatus)
			}
			l, err := r.CurrentListing(t.Context(), ep, fingerprint.AdapterOpenAICompat, "")
			if err != nil {
				t.Fatal(err)
			}
			if status == capabilityStoreFile {
				if l != nil {
					t.Error("session-only data appeared on disk")
				}
				return
			}
			if l == nil || len(l.Members) != 1 || l.Members[0].Model != "namespace/name" {
				t.Error("lost the session listing")
				return
			}
			if !listedAt.IsZero() && !l.CommittedAt.Equal(listedAt) {
				t.Error("retry changed listing time")
			}
			listedAt = l.CommittedAt
		})
	}
	check(capabilityStoreMemoryOnly)
	now = now.Add(storeRetryInterval)
	check(capabilityStoreMemoryOnly)
	es.rebind(filepath.Join(root, "inner"))
	check(capabilityStoreMemoryOnly)
	stale := es.listingWriter(t.Context())
	pc := config.ProviderConfig{BaseURL: ep, APIFormat: fingerprint.AdapterOpenAICompat}
	es.recordListing("hosted", pc, configview.ListingExplanation{HasListing: true, ListedAt: listedAt}, configview.ListingTimeout, stale)
	es.rebind(canonicalTempDir(t))
	check(capabilityStoreFile)
	if len(es.listings.failures) != 0 {
		t.Fatal("failure survived a change of backing store")
	}
	es.recordListing("hosted", pc, configview.ListingExplanation{}, configview.ListingTimeout, stale)
	if len(es.listings.failures) != 0 {
		t.Fatal("late failure attached to a different store")
	}
}

func TestKeyedOllamaPublishesDigestsWithoutChangingAnonymousCatalog(t *testing.T) {
	const endpoint = "http://192.168.1.12:11434"
	const model = "org/m:latest"
	cfg := loadFixtureConfig(t, `{
 "providers":{"lan":{"base_url":"http://192.168.1.12:11434"}},
 "models":{"server":{"provider":"lan","name":"org/m:latest","type":"dense"}},
 "defaults":{"agent":"server"}
 }`)
	ep := evidenceEndpoint(t, endpoint, "")
	dir := t.TempDir()
	e := newEvidenceStore(evidenceEnv(dir))
	cli := openTestEvidenceStore(t, dir).Log()
	start := time.Now().Add(-time.Minute)
	const ol = fingerprint.AdapterOllama
	baseline := fingerprint.ListingPublish{
		Endpoint: ep, Adapter: ol, StartedAt: start,
		Members: []fingerprint.ListingMember{{Model: model, Digest: "old"}, {Model: "anonymous-only"}},
	}
	if err := cli.PublishListings(t.Context(), []fingerprint.ListingPublish{baseline}); err != nil {
		t.Fatal(err)
	}
	keyed := fingerprint.ListingPublish{
		Endpoint: ep, Adapter: ol, StartedAt: start.Add(time.Second), APIKey: ccKeyA,
		Members: []fingerprint.ListingMember{{Model: "org/m", Digest: "different"}, {Model: model, Digest: "actual", OwnedBy: "hidden"}, {Model: "only-in-A"}},
		Facts: []fingerprint.EvidenceRow{{
			KeyVersion: fingerprint.EvidenceKeyVersion, Endpoint: ep, Adapter: ol, Model: model, Digest: "actual", Capability: "chat",
			Source: fingerprint.EvidenceSourceProvider, Kind: fingerprint.EvidenceKindAnswer, State: fingerprint.CapProbeYes,
			Method: fingerprint.MethodOllamaShow, MethodVersion: 1, ObservedAt: start.Add(time.Second),
		}},
	}
	publish := func(p fingerprint.ListingPublish) {
		t.Helper()
		if err := e.listingWriter(t.Context()).PublishListings(t.Context(), []fingerprint.ListingPublish{p}); err != nil {
			t.Fatal(err)
		}
	}
	publish(keyed)
	if err := e.close(); err != nil {
		t.Fatal(err)
	}
	e = newEvidenceStore(evidenceEnv(dir))
	t.Cleanup(func() { _ = e.close() })
	check := func(want bool) {
		t.Helper()
		e.read(t.Context(), func(r fingerprint.EvidenceReader, status string) {
			for _, purpose := range []explainPurpose{forPage, forGate} {
				ev, err := e.explainEvidence(t.Context(), cfg, func(string) string {
					if purpose == forGate {
						return keyNotHeld
					}
					return ccKeyA
				}, r, status, purpose, nil)
				if err != nil {
					t.Fatal(err)
				}
				if got := ev.models[modelSelector{provider: "lan", model: model}].yes.Has(provider.CapChat); got != want {
					t.Errorf("anonymous chat capability for purpose %d=%v,want %v", purpose, got, want)
				}
			}
		})
	}
	check(true)
	for _, test := range []struct {
		key   string
		names []string
	}{
		{"", []string{"anonymous-only", model}},
		{ccKeyA, []string{"only-in-A", "org/m", model}},
		{ccKeyB, nil},
	} {
		pc := cfg.Providers["lan"]
		pc.APIKey = test.key
		cfg.Providers["lan"] = pc
		got, err := configview.ExplainListing(t.Context(), *cfg, cli, "lan")
		if err != nil {
			t.Fatal(err)
		}
		var names []string
		for _, m := range got.Models {
			names = append(names, m.Model)
		}
		if !slices.Equal(names, test.names) {
			t.Fatalf("catalog changed scopes: %q want %q", names, test.names)
		}
	}
	idx, err := cli.CurrentListing(t.Context(), ep, ollamaDigestPartition, "")
	if err != nil || idx == nil || len(idx.Members) != 3 {
		t.Fatal("private digest snapshot missing")
	}
	for _, m := range idx.Members {
		if len(m.Model) != 64 || m.OwnedBy != "" {
			t.Fatal("unhashed name or owner in digest index")
		}
	}
	if _, err := provider.EvidenceBindingFor(ep, ollamaDigestPartition); err == nil {
		t.Error("private index can be reached through a configured provider")
	}
	// Equal start times prefer the real anonymous observation. A later keyed
	// refresh can win again, including through an alternate spelling.
	baseline.StartedAt = keyed.StartedAt
	if err := cli.PublishListings(t.Context(), []fingerprint.ListingPublish{baseline}); err != nil {
		t.Fatal(err)
	}
	check(false)
	keyed.StartedAt = keyed.StartedAt.Add(time.Second)
	keyed.Members = []fingerprint.ListingMember{{Model: "org/m", Digest: "actual"}}
	publish(keyed)
	check(true)
	keyed.StartedAt = keyed.StartedAt.Add(time.Second)
	keyed.Members = nil
	keyed.Facts = nil
	publish(keyed)
	check(false)
}

func TestListingWriterInvalidatedByRebindCancellationOrClose(t *testing.T) {
	e := newEvidenceStore(evidenceEnv(t.TempDir()))
	pub := []fingerprint.ListingPublish{{Endpoint: "http://localhost:11434", Adapter: fingerprint.AdapterOllama, StartedAt: time.Now()}}
	stale := e.listingWriter(t.Context())
	e.rebind(canonicalTempDir(t))
	if err := stale.PublishListings(t.Context(), pub); err == nil {
		t.Fatal("accepted a response for an old binding")
	}
	ctx, cancel := context.WithCancel(t.Context())
	writer := e.listingWriter(ctx)
	cancel()
	if err := writer.PublishListings(ctx, pub); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled publish: %v", err)
	}
	if err := e.close(); err != nil {
		t.Fatal(err)
	}
	if err := writer.PublishListings(t.Context(), pub); err == nil {
		t.Fatal("accepted a response after close")
	}
	if e.listingWriter(t.Context()) != nil {
		t.Fatal("got a writer for a closed store")
	}
}

func TestListingPagesAreBoundedFilteredAndCredentialScoped(t *testing.T) {
	const ep = "https://example.test"
	const otherSecret = "app-secret-123456"
	cfg := config.Config{Providers: map[string]config.ProviderConfig{
		"hosted": {BaseURL: ep, APIFormat: fingerprint.AdapterOpenAICompat, APIKey: ccKeyA},
		"other":  {BaseURL: "https://second.example.test", APIFormat: fingerprint.AdapterOpenAICompat, APIKey: otherSecret},
	}}
	e := newEvidenceStore(evidenceEnv(t.TempDir()))
	t.Cleanup(func() { _ = e.close() })
	now := time.Now()
	e.now = func() time.Time { return now }
	invalid := []string{"a/%2F/secret", "%5cfile", "https://url.example/path", "sk-unknown-1234567", "echo-" + ccKeyA, "echo-" + otherSecret, "/private/path", "x%2ey%2f", "x/../y", "x//y", "../x", "echo\u202e", "org/%2e%2e/x", "name\\model"}
	var members []fingerprint.ListingMember
	for _, name := range invalid {
		members = append(members, fingerprint.ListingMember{Model: name})
	}
	for i := range maxListingModels*2 + 1 {
		members = append(members, fingerprint.ListingMember{Model: fmt.Sprintf("org/model-%04d", i), OwnedBy: "hidden"})
	}
	publish := func(ms []fingerprint.ListingMember, delay time.Duration) {
		t.Helper()
		if err := e.listingWriter(t.Context()).PublishListings(t.Context(), []fingerprint.ListingPublish{{
			Endpoint: ep, Adapter: fingerprint.AdapterOpenAICompat, APIKey: ccKeyA, StartedAt: time.Now().Add(-time.Minute).Add(delay),
			Members: ms,
		}}); err != nil {
			t.Fatal(err)
		}
	}
	page := func() ProviderProjection {
		t.Helper()
		var p ProviderProjection
		e.read(t.Context(), func(r fingerprint.EvidenceReader, status string) {
			ev, err := e.explainEvidence(t.Context(), &cfg, keyAsLoaded(&cfg), r, status, forPage, nil)
			if err != nil {
				t.Fatal(err)
			}
			p = buildSettingsProjection(loadedAgentConfig{Config: &cfg}, nil, ev).Providers[0]
		})
		return p
	}
	readPage := func(cursor string, want string) ListingPageResult {
		t.Helper()
		got, err := e.listingPage(t.Context(), cfg, "hosted", cursor)
		if err != nil || got.Status != want {
			t.Fatalf("listingPage status=%q, err=%v, want %q", got.Status, err, want)
		}
		if got.Status != "ok" && (got.Next != "" || len(got.Models) != 0) {
			t.Fatal("rejected cursor disclosed listing data")
		}
		return got
	}
	if p := page(); p.Listing != nil || p.ListingState != "ready" {
		t.Fatalf("unlisted state=%q", p.ListingState)
	}
	// The shared store canonicalizes duplicate IDs before counting or paging.
	publish(append(slices.Clone(members), members[len(members)-1]), 0)
	first := page().Listing
	if first == nil || first.Total != len(members) || len(first.Models) != maxListingModels || first.Truncated != len(invalid) || first.Next == "" || first.Models[0] != "org/model-0000" {
		t.Fatal("first slice did not count or filter members correctly")
	}
	second := readPage(first.Next, "ok")
	if len(second.Models) != maxListingModels || second.Models[0] != "org/model-0500" || second.Next == "" || second.Next == first.Next {
		t.Fatal("wrong continuation")
	}
	readPage(first.Next, "conflict")
	last := readPage(second.Next, "ok")
	if !slices.Equal(last.Models, []string{"org/model-1000"}) || last.Next != "" {
		t.Fatal("wrong last slice")
	}
	cursor := page().Listing.Next
	pc := cfg.Providers["hosted"]
	pc.APIKey = ccKeyB
	cfg.Providers["hosted"] = pc
	readPage(cursor, "conflict")
	if p := page(); p.Listing != nil || p.ListingState != "ready" {
		t.Fatal("key rotation exposed another list")
	}
	pc.APIKey = ccKeyA
	cfg.Providers["hosted"] = pc
	cursor = page().Listing.Next
	now = now.Add(time.Hour)
	readPage(cursor, "conflict")
	cursor = page().Listing.Next
	publish(members[:len(invalid)+maxListingModels], time.Second)
	readPage(cursor, "conflict")
	if got := page().Listing; got.Next != "" || got.Truncated != len(invalid) {
		t.Fatal("filter-only omissions created a cursor")
	}
	publish(nil, 2*time.Second)
	if p := page(); p.Listing == nil || p.Listing.Total != 0 || p.Listing.Models == nil || p.Listing.Next != "" {
		t.Fatal("empty snapshot read as missing")
	}
}

func TestListingFailureFollowsCurrentBindingAndStoreWinner(t *testing.T) {
	h := newApplyHarness(t, hostedDenseNoList)
	store := sharedStoreOf(t).Log()
	cfg := loadFixtureConfig(t, hostedDenseNoList)
	pc := cfg.Providers["hosted"]
	ep := evidenceEndpoint(t, pc.BaseURL, pc.APIFormat)
	read := func(reason string, hasSnapshot bool) {
		t.Helper()
		p, err := h.svc.Settings()
		if err != nil {
			t.Fatal(err)
		}
		row := p.Providers[0]
		if row.ListingState != "ready" || row.ListingFailure != reason || (row.Listing != nil) != hasSnapshot {
			t.Fatalf("state=%q failure=%q snapshot=%v, want ready, %q, %v", row.ListingState, row.ListingFailure, row.Listing != nil, reason, hasSnapshot)
		}
	}
	read("", false)
	writer := h.svc.evidence.listingWriter(t.Context())
	h.svc.evidence.recordListing("hosted", pc, configview.ListingExplanation{}, configview.ListingRateLimited, writer)
	read(configview.ListingRateLimited, false)
	read(configview.ListingRateLimited, false)
	// A CLI writer supersedes the failed attempt even without a config change.
	if err := store.PublishListings(t.Context(), []fingerprint.ListingPublish{{
		Endpoint: ep, Adapter: pc.APIFormat, APIKey: pc.APIKey, StartedAt: time.Now().Add(-time.Minute),
		Members: []fingerprint.ListingMember{{Model: "safe"}},
	}}); err != nil {
		t.Fatal(err)
	}
	read("", true)
	before, err := configview.ExplainListing(t.Context(), *cfg, store, "hosted")
	if err != nil {
		t.Fatal(err)
	}
	h.svc.evidence.recordListing("hosted", pc, before, configview.ListingTimeout, writer)
	read(configview.ListingTimeout, true)
	// A read with a newly rotated key must consume the old transient failure.
	other := pc
	other.APIKey = ccKeyB
	h.svc.evidence.recordListing("hosted", other, before, configview.ListingUnsupported, writer)
	read("", true)
	h.svc.evidence.recordListing("hosted", pc, before, "RAW PROVIDER TEXT", writer)
	read("no_result", true)
	h.svc.evidence.recordListing("hosted", pc, before, "", writer)
	read("", true)
	// A fresh service cannot inherit a session-only failure.
	h.svc.evidence.recordListing("hosted", pc, before, configview.ListingUnsupported, writer)
	read(configview.ListingUnsupported, true)
	if err := h.svc.evidence.close(); err != nil {
		t.Fatal(err)
	}
	h.svc.evidence = newEvidenceStore(h.svc.evidence.getenv)
	read("", true)
}

// The fixture commits through a second, independent handle just before a
// read. There is no goroutine timing dependency in these races.
type interleavedListingReader struct {
	fingerprint.EvidenceReader
	beforeRead func(string) error
}

func (r interleavedListingReader) ReadSnapshot(ctx context.Context, endpoint, adapter string, key *string, legacy string, models []string, now time.Time) (fingerprint.EvidenceSnapshot, error) {
	if err := r.beforeRead(adapter); err != nil {
		return fingerprint.EvidenceSnapshot{}, err
	}
	return r.EvidenceReader.ReadSnapshot(ctx, endpoint, adapter, key, legacy, models, now)
}

func TestOllamaDigestReadRequiresConsistentGenerations(t *testing.T) {
	dir := t.TempDir()
	e := newEvidenceStore(evidenceEnv(dir))
	t.Cleanup(func() { _ = e.close() })
	cli := openTestEvidenceStore(t, dir).Log()
	ep := "http://localhost:11434"
	pub := fingerprint.ListingPublish{
		Endpoint: ep, Adapter: fingerprint.AdapterOllama, APIKey: ccKeyA, StartedAt: time.Now().Add(-time.Minute),
		Members: []fingerprint.ListingMember{{Model: "known", Digest: "first"}},
	}
	writer := e.listingWriter(t.Context())
	if err := writer.PublishListings(t.Context(), []fingerprint.ListingPublish{pub}); err != nil {
		t.Fatal(err)
	}
	// A malformed new listing must replace neither the catalog nor the index.
	bad := pub
	bad.StartedAt = pub.StartedAt.Add(time.Second)
	bad.Members = []fingerprint.ListingMember{{Model: "", Digest: "unpublished"}}
	if err := writer.PublishListings(t.Context(), []fingerprint.ListingPublish{bad}); err == nil {
		t.Fatal("malformed publication succeeded")
	}
	for _, scope := range []struct{ adapter, key string }{{pub.Adapter, ccKeyA}, {ollamaDigestPartition, ""}} {
		got, err := cli.CurrentListing(t.Context(), ep, scope.adapter, scope.key)
		if err != nil || got == nil || len(got.Members) != 1 || got.Members[0].Digest != "first" {
			t.Fatal("failed publication changed a committed snapshot")
		}
	}

	// Publish a newer anonymous listing between the reader's two reads.
	// It must be re-read before its generation can agree with the index.
	calls := 0
	observe := func(beforeRead func(string) error) (snapshot fingerprint.EvidenceSnapshot, err error) {
		e.read(t.Context(), func(reader fingerprint.EvidenceReader, _ string) {
			r := ollamaDigestReader{EvidenceReader: interleavedListingReader{reader, beforeRead}}
			key := ""
			snapshot, err = r.ReadSnapshot(t.Context(), ep, pub.Adapter, &key, "", []string{"known"}, time.Now())
		})
		return
	}
	snap, err := observe(func(adapter string) error {
		calls++
		if calls == 2 && adapter == ollamaDigestPartition {
			newer := pub
			newer.APIKey = ""
			newer.StartedAt = pub.StartedAt.Add(time.Second * 2)
			newer.Members = []fingerprint.ListingMember{{Model: "known", Digest: "second"}}
			return cli.PublishListings(t.Context(), []fingerprint.ListingPublish{newer})
		}
		return nil
	})
	if err != nil || calls < 3 || snap.Listing == nil || len(snap.Listing.Members) != 1 || snap.Listing.Members[0].Digest != "second" {
		t.Fatalf("did not retry to the newer CLI snapshot: %d reads, %v", calls, err)
	}

	// An older keyed response wins its own account but loses the index.
	late := pub
	late.APIKey = ccKeyB
	late.StartedAt = pub.StartedAt.Add(-time.Second)
	late.Members = []fingerprint.ListingMember{{Model: "different"}}
	if err := writer.PublishListings(t.Context(), []fingerprint.ListingPublish{late}); err != nil {
		t.Fatal(err)
	}
	got, err := cli.CurrentListing(t.Context(), ep, pub.Adapter, ccKeyB)
	if err != nil || got == nil || len(got.Members) != 1 || got.Members[0].Model != "different" {
		t.Fatal("late result did not commit to its own partition")
	}
	idx, err := cli.CurrentListing(t.Context(), ep, ollamaDigestPartition, "")
	if err != nil || idx == nil || len(idx.Members) != 1 || idx.Members[0].Digest != "first" {
		t.Fatal("late result replaced the newer digest index")
	}

	// A continuously changing store must not yield a mixed observation
	// or trigger an unbounded retry loop.
	calls = 0
	_, err = observe(func(string) error {
		calls++
		if calls > 6 {
			t.Fatal("exceeded retry budget")
		}
		return cli.AddNamedModel(t.Context(), ep, fmt.Sprintf("named-%d", calls))
	})
	if err == nil || calls != 6 {
		t.Fatalf("unstable store: reads=%d err=%v", calls, err)
	}
}

func TestListingErrorsStayOnTheirProvider(t *testing.T) {
	cfg := config.Config{Providers: map[string]config.ProviderConfig{
		"available":  {BaseURL: "https://answer.example", APIFormat: fingerprint.AdapterOpenAICompat},
		"busy":       {BaseURL: "https://locked.example", APIFormat: fingerprint.AdapterOpenAICompat},
		"invalid":    {BaseURL: "https://invalid.example?bad=1"},
		"unresolved": {BaseURL: "http://localhost:11434", APIKey: keyNotHeld},
	}}
	reader := &secondReadReader{EvidenceReader: openTestEvidenceStore(t, t.TempDir()).Log(), onSecond: func(context.Context) error { return errors.New("locked") }}
	ev, err := explainEvidence(t.Context(), &cfg, keyAsLoaded(&cfg), reader, capabilityStoreFile, forPage, nil)
	if err != nil || ev.status != capabilityStoreUnreadable || reader.reads != 2 {
		t.Fatalf("evidence status=%q reads=%d err=%v", ev.status, reader.reads, err)
	}
	states := []string{ev.listings["available"].state, ev.listings["busy"].state}
	slices.Sort(states)
	if !slices.Equal(states, []string{"ready", "store_unavailable"}) || ev.listings["unresolved"].state != "key_unavailable" || ev.listings["invalid"].state != "invalid_target" {
		t.Fatalf("wrong isolated states: %v", ev.listings)
	}
	ev, err = explainEvidence(t.Context(), &cfg, keyAsLoaded(&cfg), nil, capabilityStoreDisabled, forPage, nil)
	if err != nil || ev.listings["available"].state != "store_unavailable" {
		t.Fatal("disabled store was actionable")
	}
}
