package ai

import (
	"context"
	"encoding/json"
	"fmt"
	"github.com/kstruzzieri/go-llm/configview"
	"github.com/kstruzzieri/go-llm/fingerprint"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func localListingService(t *testing.T, handler http.HandlerFunc) (*applyHarness, RefreshProviderModelsRequest, string) {
	t.Helper()
	server := httptest.NewServer(handler)
	t.Cleanup(server.Close)
	body := strings.Replace(applyTargetConfigJSON, `"http://localhost:11600"`, fmt.Sprintf(`%q,"api_format":"openai-compat"`, server.URL), 1)
	h := newApplyHarness(t, body)
	account, _ := credentialAccountForURL("unused", server.URL)
	return h, RefreshProviderModelsRequest{Provider: "unused", Revision: stagedTargetRevision(t)}, account
}

func TestListingSessionFailuresKeepLastSnapshot(t *testing.T) {
	const (
		malformedJSON = 0
		emptyList     = -1 // HTTP 200 with an empty model array
	)
	var code, calls atomic.Int32
	h, req, _ := localListingService(t, func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		n := int(code.Load())
		switch n {
		case 200:
			_, _ = io.WriteString(w, `{"data":[{"id":"previous"}]}`)
		case emptyList:
			_, _ = io.WriteString(w, `{"data":[]}`)
		case 302:
			http.Redirect(w, r, "/forbidden", http.StatusFound)
		case malformedJSON:
			_, _ = io.WriteString(w, `{"error":"private reply"}`)
		default:
			http.Error(w, "private reply", n)
		}
	})
	for i, tc := range []struct {
		code   int
		reason string
	}{
		{404, "listing_unsupported"}, {200, ""}, {405, "listing_unsupported"}, {429, "rate_limited"}, {401, "auth_failed"}, {403, "auth_failed"}, {400, "rejected"}, {500, "server_error"}, {malformedJSON, "malformed_response"}, {emptyList, ""}, {302, ""},
	} {
		code.Store(int32(tc.code))
		res := refreshRow(t, h, req, "completed")
		row := listingRow(t, res.Projection, "unused")
		raw, _ := json.Marshal(res)
		if strings.Contains(string(raw), "private reply") || calls.Load() != int32(i+1) {
			t.Fatal("exposed provider reply or retried request")
		}
		if tc.code == 302 {
			if row.ListingFailure == "" {
				t.Fatal("redirect treated as listing")
			}
			continue
		}
		if row.ListingFailure != tc.reason {
			t.Fatalf("status %d: %q want %q", tc.code, row.ListingFailure, tc.reason)
		}
		if i == 0 && row.Listing != nil {
			t.Fatal("invented snapshot")
		}
		if i > 0 && tc.code != emptyList && (row.Listing == nil || row.Listing.ListedAt == "" || !slices.Equal(row.Listing.Models, []string{"previous"})) {
			t.Fatal("lost previous listing")
		}
		if tc.code == emptyList && (row.Listing == nil || row.Listing.Total != 0) {
			t.Fatal("zero models must replace the list")
		}
		p, err := h.svc.Settings()
		if err != nil || listingRow(t, &p, "unused").ListingFailure != tc.reason {
			t.Fatal("reopen lost the session failure")
		}
	}
}

func TestListingAccountRotationPagingAndNoImplicitTraffic(t *testing.T) {
	var calls atomic.Int32
	h, req, account := localListingService(t, func(w http.ResponseWriter, r *http.Request) {
		n := calls.Add(1)
		if n == 2 {
			_, _ = io.WriteString(w, `{"data":[{"id":"only-b"}]}`)
			return
		}
		models := make([]map[string]string, 501)
		for i := range models {
			models[i] = map[string]string{"id": fmt.Sprintf("org/a-%03d", i)}
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"data": models})
	})
	h.credStore.items[account] = ccKeyA
	_, _ = h.svc.Settings()
	_, _ = h.svc.ReloadSettings()
	_, _ = h.svc.RetryCredentials("unused")
	_, _ = h.svc.PrepareDestinationGrants()
	if calls.Load() != 0 {
		t.Fatal("passive settings or grant check contacted provider")
	}
	row := listingRow(t, refreshRow(t, h, req, "completed").Projection, "unused")
	if row.Listing == nil || len(row.Listing.Models) != 500 || row.Listing.Next == "" {
		t.Fatal("missing continuation")
	}
	pageReq := ListingPageRequest{Provider: "unused", Revision: req.Revision, Cursor: row.Listing.Next}
	// Preparing, then cancelling an unrelated edit has not changed any
	// catalog. Its readiness gate must leave the continuation usable.
	other := h.request(t, addListedProvider("another", listingEndpoint, "openai-compat"))
	h.svc.CancelSettingsApply(h.challenge(t, other))
	page, err := h.svc.ReadListingPage(pageReq)
	if err != nil || page.Status != "ok" || !slices.Equal(page.Models, []string{"org/a-500"}) {
		t.Fatal("could not reach 501st model offline")
	}
	p, _ := h.svc.Settings()
	pageReq.Cursor = listingRow(t, &p, "unused").Listing.Next
	change := h.request(t, Change{Kind: changeKindProviderKeySet, Name: "unused"})
	change.KeyDestination = keyDestinationStore
	change.Keys["unused"] = ccKeyB
	res, err := h.svc.ApplySettings(change)
	if err != nil || res.Status != "applied" || res.Projection.Revision != req.Revision || listingRow(t, res.Projection, "unused").Listing != nil || calls.Load() != 1 {
		t.Fatalf("key-only Apply status=%s, calls=%d", res.Status, calls.Load())
	}
	page, err = h.svc.ReadListingPage(pageReq)
	if err != nil || page.Status != "conflict" {
		t.Fatal("served former credential's page")
	}
	row = listingRow(t, refreshRow(t, h, req, "completed").Projection, "unused")
	if row.Listing == nil || !slices.Equal(row.Listing.Models, []string{"only-b"}) {
		t.Fatal("did not replace key scope")
	}
	h.credStore.items[account] = ccKeyA
	p, _ = h.svc.Settings()
	if row = listingRow(t, &p, "unused"); row.Listing == nil || row.Listing.Total != 501 || calls.Load() != 2 {
		t.Fatal("external rotation did not restore the original catalog offline")
	}
}

func TestListingLateResponseCannotDescribeRotatedKey(t *testing.T) {
	started, release := make(chan struct{}), make(chan struct{})
	h, req, account := localListingService(t, func(w http.ResponseWriter, r *http.Request) {
		close(started)
		<-release
		_, _ = io.WriteString(w, `{"data":[{"id":"only-a"}]}`)
	})
	h.credStore.items[account] = ccKeyA
	result := make(chan RefreshProviderModelsResult, 1)
	go func() { r, _ := h.svc.RefreshProviderModels(req); result <- r }()
	select {
	case <-started:
	case <-time.After(5 * time.Second):
		close(release)
		t.Fatal("listing not started")
	}
	_, err := h.svc.Settings()
	busy, _ := h.svc.RefreshProviderModels(req)
	write, _ := h.svc.ApplySettings(h.request(t))
	_ = h.credStore.Set(t.Context(), account, ccKeyB)
	close(release)
	r := <-result
	if err != nil || busy.Status != "busy" || write.Status != "busy" || r.Status != "completed" || r.ListingOutcomes[0].Outcome != "cancelled" || listingRow(t, r.Projection, "unused").Listing != nil {
		t.Fatal("late result exposed or reservation not held")
	}
}

func TestListingExpiredOperationWithholdsOldObservation(t *testing.T) {
	h, req, account := localListingService(t, func(http.ResponseWriter, *http.Request) { t.Error("sent after cancellation") })
	h.credStore.items[account] = ccKeyA
	sn := h.svc.snapshotOrBuild()
	target, _ := appliedListing(sn, req.Provider, req.Revision)
	keys := h.svc.selectedListingKeys(t.Context(), sn, req.Provider, h.svc.creds.begin())
	if keys[account].key == "" {
		t.Fatal("missing observation")
	}
	ctx, cancel := context.WithDeadline(t.Context(), time.Now().Add(-time.Second))
	defer cancel()
	_, fresh := h.svc.runListings(ctx, sn, []listingTarget{target}, keys)
	if len(fresh) != 0 {
		t.Fatal("expired action reused old credential")
	}
	if outcome, reason := listingResult(req.Provider, configview.Inventory{}, ctx.Err()); outcome != "failed" || reason != "timeout" {
		t.Fatal("deadline did not report timeout")
	}
}

func TestListingLateUnsupportedSuppressedByNewerPublication(t *testing.T) {
	storeChan := make(chan fingerprint.EvidenceStore, 1)
	h, req, _ := localListingService(t, func(w http.ResponseWriter, r *http.Request) {
		err := (<-storeChan).PublishListings(t.Context(), []fingerprint.ListingPublish{{Endpoint: "http://" + r.Host, Adapter: "openai-compat", StartedAt: time.Now(), Members: []fingerprint.ListingMember{{Model: "new-winner"}}}})
		if err != nil {
			t.Error(err)
		}
		w.WriteHeader(http.StatusNotFound)
	})
	storeChan <- sharedStoreOf(t).Log()
	res := refreshRow(t, h, req, "completed")
	row := listingRow(t, res.Projection, "unused")
	if row.Listing == nil || row.ListingFailure != "" || res.ListingOutcomes[0].Outcome != "cancelled" {
		t.Fatal("stale 404 announcement after newer successful list")
	}
}

func TestListingConflictCannotUseCachedAgentCredential(t *testing.T) {
	h := newApplyHarness(t, applyTargetConfigJSON)
	// Confirmed miss cached by Settings must not authorize keyless data.
	_, _ = h.svc.Settings()
	sn := h.svc.snapshotOrBuild()
	ev := h.svc.explainer(false).explain(sn.loaded.Config, nil, forPage)
	if ev.listings["ollama"].state != "key_unavailable" {
		t.Fatal("projected a cached agent credential without a new read")
	}
}

func TestListingBlankSeedAndMixedApproval(t *testing.T) {
	h := newApplyHarness(t, "")
	var calls atomic.Int32
	stubListingHost(t, h, func(w http.ResponseWriter, r *http.Request) {
		if r.Host != "api.commandcode.ai" || r.URL.Path != "/provider/v1/models" {
			t.Error("unexpected host or path")
		}
		calls.Add(1)
		_, _ = io.WriteString(w, `{"data":[]}`)
	})
	req := bootstrapRequest()
	req.Changes[0] = addListedProvider("ollama", listingEndpoint, "openai-compat")
	res, err := h.svc.CreateSettings(req)
	if err != nil || res.Status != "consent_required" || res.Challenge == nil || len(res.Challenge.Destinations) != 1 {
		t.Fatalf("create: %s %v", res.Status, err)
	}
	d := res.Challenge.Destinations[0]
	if d.Model != "bootstrap-model" || len(d.Provenance) < 2 || !slices.Contains(d.Provenance, "listing/openai-compat") || calls.Load() != 0 {
		t.Error("missing agent/listing provenance or early dispatch")
	}
	r := h.confirm(t, res.Challenge.Token, req)
	if r.Status != "applied" || calls.Load() != 1 || len(r.ListingOutcomes) != 1 || r.ListingOutcomes[0].Outcome != "listed" {
		t.Fatalf("seed listing status %s, calls=%d, outcomes=%v", r.Status, calls.Load(), r.ListingOutcomes)
	}
}

func TestListingLocalOllamaTagsShowsAndEmpty(t *testing.T) {
	var calls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		i := calls.Add(1)
		if r.Header.Get("Authorization") != "" {
			t.Error("native Ollama received key")
		}
		switch i {
		case 1, 5:
			if r.Method != "GET" || r.URL.Path != "/api/tags" {
				t.Error("expected tags")
			}
			if i == 1 {
				_, _ = io.WriteString(w, `{"models":[{"name":"one"},{"name":""},{"name":"two"},{"name":"one"}]}`)
			} else {
				_, _ = io.WriteString(w, `{"models":[]}`)
			}
		case 2, 3, 4:
			var body struct{ Name string }
			if r.Method != "POST" || r.URL.Path != "/api/show" || json.NewDecoder(r.Body).Decode(&body) != nil || body.Name != []string{"one", "two", "one"}[i-2] {
				t.Error("unexpected show")
			}
			if i == 3 {
				w.WriteHeader(404)
			} else {
				_, _ = io.WriteString(w, `{"capabilities":["completion"]}`)
			}
		default:
			t.Error("unexpected request")
		}
	}))
	t.Cleanup(srv.Close)
	h := newApplyHarness(t, strings.Replace(applyTargetConfigJSON, "http://localhost:11600", srv.URL, 1))
	req := RefreshProviderModelsRequest{Provider: "unused", Revision: stagedTargetRevision(t)}
	row := listingRow(t, refreshRow(t, h, req, "completed").Projection, "unused")
	if calls.Load() != 4 || row.ListingFailure != "" || row.Listing == nil || !slices.Equal(row.Listing.Models, []string{"one", "two"}) {
		t.Fatalf("tags and shows: calls=%d failure=%s", calls.Load(), row.ListingFailure)
	}
	row = listingRow(t, refreshRow(t, h, req, "completed").Projection, "unused")
	if calls.Load() != 5 || row.Listing == nil || row.Listing.Total != 0 {
		t.Fatal("empty tags did not replace previous list")
	}
}

func TestListingRemoteKeyedOllamaAgreesWithApply(t *testing.T) {
	const endpoint = "https://native.example.org"
	h := newApplyHarness(t, `{"providers":{"agent":{"base_url":"http://localhost:11434"},"native":{"base_url":"https://native.example.org"},"alias":{"base_url":"https://native.example.org"}},"models":{"agent-m":{"name":"agent-model","provider":"agent","type":"dense","capabilities":["chat","stream","tool_call"]},"native-m":{"name":"acme-local:8b","provider":"native","type":"dense"}},"defaults":{"agent":"agent-m"}}`)
	account, _ := credentialAccountForURL("native", endpoint)
	h.credStore.items[account] = ccKeyA
	var calls atomic.Int32
	stubListingHost(t, h, func(w http.ResponseWriter, r *http.Request) {
		if r.Host != "native.example.org" || r.Header.Get("Authorization") != "" {
			t.Error("unexpected native host or authentication")
		}
		switch calls.Add(1) {
		case 1:
			if r.Method != "GET" || r.URL.Path != "/api/tags" {
				t.Error("missing tags")
			}
			_, _ = io.WriteString(w, `{"models":[{"name":"acme-local:8b","digest":"sha256:0123456789abcdef"}]}`)
		case 2:
			if r.Method != "POST" || r.URL.Path != "/api/show" {
				t.Error("missing show")
			}
			_, _ = io.WriteString(w, `{"capabilities":["completion","tools"]}`)
		default:
			t.Error("extra request")
		}
	})
	req := RefreshProviderModelsRequest{Provider: "native", Revision: stagedTargetRevision(t)}
	req.ChallengeToken = refreshRow(t, h, req, "consent_required").Challenge.Token
	check := func(p *SettingsProjection) ModelProjection {
		t.Helper()
		m := modelByRole(t, *p, "native-m")
		if e := evidenceOf(m, "chat"); e.State != "yes" {
			t.Fatalf("chat answer=%s", e.State)
		}
		if listingRow(t, p, "native").Listing == nil || listingRow(t, p, "alias").Listing != nil {
			t.Fatal("native catalog missing or shared")
		}
		return m
	}
	m := check(refreshRow(t, h, req, "completed").Projection)
	reload, err := h.svc.ReloadSettings()
	if err != nil {
		t.Fatal(err)
	}
	check(&reload.Projection)
	route := routeChange("chat", m.Provider, m.ModelName, m.ExposedCapabilities...)
	result, err := h.svc.ApplySettings(h.request(t, route))
	if err != nil || result.Status != "applied" {
		t.Fatalf("chat routing with keyed evidence: %s %v", result.Status, err)
	}
	check(result.Projection)
	if calls.Load() != 2 {
		t.Fatal("unexpected implicit requests")
	}
}

func TestListingTimeoutAndStop(t *testing.T) {
	for _, action := range []string{"http-timeout", "rebind", "close"} {
		t.Run(action, func(t *testing.T) {
			started := make(chan struct{})
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				close(started)
				select {
				case <-r.Context().Done():
				case <-time.After(5 * time.Second):
					t.Error("listing did not cancel")
				}
			}))
			t.Cleanup(srv.Close)
			timeout := "60s"
			if action == "http-timeout" {
				timeout = "300ms"
			}
			h := newApplyHarness(t, strings.Replace(applyTargetConfigJSON, `"http://localhost:11600"`, fmt.Sprintf(`%q,"api_format":"openai-compat","timeout":%q`, srv.URL, timeout), 1))
			req := RefreshProviderModelsRequest{Provider: "unused", Revision: stagedTargetRevision(t)}
			done := make(chan RefreshProviderModelsResult, 1)
			go func() { r, _ := h.svc.RefreshProviderModels(req); done <- r }()
			select {
			case <-started:
			case <-time.After(3 * time.Second):
				t.Fatal("request never started")
			}
			switch action {
			case "rebind":
				if _, _, err := h.svc.BindRepository(newRepo(t)); err != nil {
					t.Fatal(err)
				}
			case "close":
				if err := h.svc.Close(t.Context()); err != nil {
					t.Fatal(err)
				}
			}
			res := <-done
			if res.Status != "completed" || len(res.ListingOutcomes) != 1 {
				t.Fatal("missing action result")
			}
			if action == "http-timeout" {
				if row := listingRow(t, res.Projection, "unused"); row.ListingFailure != "timeout" {
					t.Fatalf("failure=%q", row.ListingFailure)
				}
			} else if res.ListingOutcomes[0].Outcome != "cancelled" {
				t.Fatal("superseded listing not cancelled")
			}
		})
	}
}

func TestListingDeadlineLeavesRoomForCredentialRevalidation(t *testing.T) {
	h, req, account := localListingService(t, func(_ http.ResponseWriter, r *http.Request) { <-r.Context().Done() })
	h.credStore.items[account] = ccKeyA
	sn := h.svc.snapshotOrBuild()
	target, _ := appliedListing(sn, req.Provider, req.Revision)
	keys := h.svc.selectedListingKeys(t.Context(), sn, req.Provider, h.svc.creds.begin())
	ctx, cancel := context.WithTimeout(t.Context(), time.Second)
	defer cancel()
	results, fresh := h.svc.runListings(ctx, sn, []listingTarget{target}, keys)
	p := h.svc.credentialProjection(sn, fresh)
	if results[0].Outcome != "failed" || listingRow(t, &p, "unused").ListingFailure != "timeout" || fresh[account].read == keys[account].read {
		t.Fatal("stalled provider consumed the postflight budget")
	}
}

func TestListingBatchRevalidatesEachStoreKeyAtDispatch(t *testing.T) {
	h := newApplyHarness(t, applyTargetConfigJSON)
	var second atomic.Int32
	late, _ := credentialAccountForURL("zulu", listingEndpoint)
	stubListingHost(t, h, func(w http.ResponseWriter, r *http.Request) {
		if r.Host == "first.example.org" {
			if err := h.credStore.Set(t.Context(), late, ccKeyB); err != nil {
				t.Error(err)
			}
		} else {
			second.Add(1)
		}
		_, _ = io.WriteString(w, `{"data":[]}`)
	})
	req := h.request(t, addListedProvider("zulu", listingEndpoint, "openai-compat"), Change{Kind: changeKindProviderKeySet, Name: "zulu"}, addListedProvider("alpha", "https://first.example.org", "openai-compat"))
	req.Keys["zulu"] = ccKeyA
	req.KeyDestination = keyDestinationStore
	r := h.confirm(t, h.challenge(t, req), req)
	if r.Status != "applied" || len(r.ListingOutcomes) != 2 || r.ListingOutcomes[0] != (ListingOutcome{"alpha", "listed"}) || r.ListingOutcomes[1] != (ListingOutcome{"zulu", "skipped"}) || second.Load() != 0 {
		t.Fatalf("a replaced key must never be sent: %v, calls=%d", r.ListingOutcomes, second.Load())
	}
}

func TestListingCursorCrossProviderAndTransientKeyPreservation(t *testing.T) {
	h, req, account := localListingService(t, func(w http.ResponseWriter, _ *http.Request) {
		models := make([]map[string]string, 501)
		for i := range models {
			models[i] = map[string]string{"id": fmt.Sprintf("org/m-%03d", i)}
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"data": models})
	})
	h.credStore.items[account] = ccKeyA
	res := refreshRow(t, h, req, "completed")
	cursor := listingRow(t, res.Projection, "unused").Listing.Next
	if cursor == "" {
		t.Fatal("expected continuation cursor")
	}
	// A mismatched provider request must return conflict without destroying unused's cursor.
	wrong, err := h.svc.ReadListingPage(ListingPageRequest{Provider: "remote", Revision: req.Revision, Cursor: cursor})
	if err != nil || wrong.Status != "conflict" {
		t.Fatalf("wrong provider status = %q err = %v", wrong.Status, err)
	}
	// A transient unresolved key (such as keyNotHeld during a locked store read) must not prune cursors.
	h.credStore.mu.Lock()
	h.credStore.defaultGetErr = ErrCredentialStoreLocked
	h.credStore.mu.Unlock()
	if _, err := h.svc.Settings(); err != nil {
		t.Fatal(err)
	}
	h.credStore.mu.Lock()
	h.credStore.defaultGetErr = nil
	h.credStore.mu.Unlock()
	page, err := h.svc.ReadListingPage(ListingPageRequest{Provider: "unused", Revision: req.Revision, Cursor: cursor})
	if err != nil || page.Status != "ok" || !slices.Equal(page.Models, []string{"org/m-500"}) {
		t.Fatalf("cursor lost after cross-provider check or transient locked read: %+v err=%v", page, err)
	}
}

func TestPrioritizedCredentialRowsPlacesTargetsFirst(t *testing.T) {
	rows := []credentialRow{
		{Provider: "alpha", Account: "a", StoreEligible: true},
		{Provider: "bravo", Account: "b", StoreEligible: true},
		{Provider: "zulu", Account: "z", StoreEligible: true},
	}
	targets := []listingTarget{{Destination: ProviderDestination{Provider: "zulu"}}}
	ordered := prioritizedCredentialRows(rows, targets)
	got := []string{ordered[0].Provider, ordered[1].Provider, ordered[2].Provider}
	want := []string{"zulu", "alpha", "bravo"}
	if !slices.Equal(got, want) {
		t.Fatalf("ordered = %v, want %v", got, want)
	}
}

func TestWriteSettingsClosingStillEnrichesProjectionAndReconcilesOutcomes(t *testing.T) {
	h := newApplyHarness(t, applyTargetConfigJSON)
	started := make(chan struct{})
	release := make(chan struct{})
	stubListingHost(t, h, func(w http.ResponseWriter, r *http.Request) {
		close(started)
		<-release
		_, _ = io.WriteString(w, `{"data":[{"id":"closing-model"}]}`)
	})
	req := h.request(t, addListedProvider("fresh", listingEndpoint, "openai-compat"))
	ch := h.challenge(t, req)
	done := make(chan SettingsApplyResult, 1)
	go func() {
		done <- h.confirm(t, ch, req)
	}()
	<-started
	closeDone := make(chan error, 1)
	go func() {
		closeDone <- h.svc.Close(t.Context())
	}()
	close(release)
	res := <-done
	if err := <-closeDone; err != nil {
		t.Fatal(err)
	}
	if res.Status != "applied" || res.Projection == nil {
		t.Fatalf("status=%q projection=%v", res.Status, res.Projection)
	}
	row := listingRow(t, res.Projection, "fresh")
	if row.ListingState == "" {
		t.Fatal("closing writeSettings returned un-enriched projection")
	}
	if len(res.ListingOutcomes) != 1 || res.ListingOutcomes[0].Outcome != "cancelled" {
		t.Fatalf("outcomes = %v, want cancelled after Close", res.ListingOutcomes)
	}
}
