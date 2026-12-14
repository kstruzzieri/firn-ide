package ai

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kstruzzieri/go-llm/configio"
	"github.com/kstruzzieri/go-llm/fingerprint"
)

func expectPlan(t *testing.T, s *Service, req ModelCheckRequest, status string) ModelCheckPlanResult {
	t.Helper()
	result, err := s.PlanModelCheck(req)
	if err != nil || result.Status != status || (result.Plan != nil) != (status == "ready") {
		t.Fatalf("plan: %s, %v, want %s", result.Status, err, status)
	}
	return result
}

func expectRun(t *testing.T, s *Service, token, status string) ModelCheckRunResult {
	t.Helper()
	res, err := s.RunModelCheck(token)
	if err != nil || res.Status != status {
		t.Fatalf("check: %s (%s), %v, want %s", res.Status, res.Code, err, status)
	}
	return res
}

func namedCheck(t *testing.T, handler http.HandlerFunc) (*applyHarness, ModelCheckRequest, string) {
	t.Helper()
	h, r, account := localListingService(t, handler)
	h.credStore.items[account] = ccKeyA
	req := ModelCheckRequest{Provider: r.Provider, Revision: r.Revision, Model: "acme/new-model", UseCase: useCaseAgent}
	result, err := h.svc.AddNamedModel(NamedModelRequest{Provider: req.Provider, Revision: req.Revision, Model: req.Model})
	if err != nil || result.Status != "completed" {
		t.Fatal("could not add named selector", err)
	}
	return h, req, account
}

func TestModelCheckConsentAndAuthoredWithoutListing(t *testing.T) {
	h := newApplyHarness(t, strings.Replace(hostedDenseNoList, "https://api.example.test/v1", listingEndpoint, 1))
	var calls atomic.Int32
	stubListingHost(t, h, func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.Method != "POST" || r.URL.Path != "/provider/v1/chat/completions" {
			t.Error("unexpected call")
		}
		w.Header().Set("Content-Type", "text/event-stream")
		streamToolCall(w, "get_time", "{}")
	})
	req := ModelCheckRequest{Provider: "hosted", Revision: stagedTargetRevision(t), Model: hostedSel.model, UseCase: useCaseAgent, Force: true}
	challenge := expectPlan(t, h.svc, req, "consent_required")
	if challenge.Endpoint != listingEndpoint || challenge.Token == "" {
		t.Fatal("missing destination scope")
	}
	expectRun(t, h.svc, challenge.Token, "plan_stale")
	req.ChallengeToken = expectPlan(t, h.svc, req, "consent_required").Token
	plan := expectPlan(t, h.svc, req, "ready").Plan
	if plan.BillingPlan != "Command Code" || plan.Host != "api.commandcode.ai" || plan.Method != "chat-stream-tools" || plan.MaxRequests != 2 || plan.MaxOutputTokensPerRequest != 2048 || calls.Load() != 0 {
		t.Fatal("billing, plan budget or premature dispatch")
	}
	raw, _ := json.Marshal(plan)
	if strings.Contains(string(raw), "sk-test-key-a") || strings.Contains(string(raw), "identity") {
		t.Fatal("plan leaked a credential or library identity")
	}
	expectPlan(t, h.svc, req, "plan_stale")
	if !expectRun(t, h.svc, plan.Token, "completed").Eligible {
		t.Fatal("verified model not eligible")
	}
	expectRun(t, h.svc, plan.Token, "plan_stale")
	if calls.Load() != 1 {
		t.Fatal("plan not single-use")
	}
	req.ChallengeToken = ""
	req.Force = false
	expectPlan(t, h.svc, req, "fresh")
	req.Force = true
	expectPlan(t, h.svc, req, "ready")
	req.UseCase = "embedding"
	expectPlan(t, h.svc, req, "unsupported")
	req.UseCase = useCaseAgent
	req.Model = "not-listed"
	expectPlan(t, h.svc, req, "listing_required")
}

func TestModelCheckBindingAndPolicy(t *testing.T) {
	h, req, account := namedCheck(t, func(http.ResponseWriter, *http.Request) { t.Error("invalid plan sent a request") })
	explicit := req
	explicit.Model = "shared-model"
	explicit.Provider = "remote"
	explicit.Force = true
	expectPlan(t, h.svc, explicit, "explicit")
	token := expectPlan(t, h.svc, req, "ready").Plan.Token
	h.credStore.items[account] = ccKeyB
	expectRun(t, h.svc, token, "plan_stale")
	token = expectPlan(t, h.svc, req, "ready").Plan.Token
	h.svc.CancelModelCheck(token)
	expectRun(t, h.svc, token, "plan_stale")
	token = expectPlan(t, h.svc, req, "ready").Plan.Token
	now := time.Now()
	h.svc.now = func() time.Time { return now.Add(consentChallengeTTL + time.Second) }
	expectRun(t, h.svc, token, "plan_stale")
	token = expectPlan(t, h.svc, req, "ready").Plan.Token
	if _, _, err := h.svc.BindRepository(newRepo(t)); err != nil {
		t.Fatal(err)
	}
	expectRun(t, h.svc, token, "plan_stale")
}

func TestSingleModelRefusal(t *testing.T) {
	for status, code := range map[int]string{403: "refused", 404: "refused", 401: "auth_failed", 429: "rate_limited", 503: "server_error"} {
		t.Run(fmt.Sprint(status), func(t *testing.T) {
			h, req, _ := namedCheck(t, func(w http.ResponseWriter, _ *http.Request) { http.Error(w, "sensitive provider diagnostic", status) })
			p := expectPlan(t, h.svc, req, "ready")
			out := expectRun(t, h.svc, p.Plan.Token, "failed")
			if out.Code != code || out.Eligible {
				t.Fatalf("code=%s eligible=%t", out.Code, out.Eligible)
			}
			ep := listingRow(t, out.Projection, req.Provider).Endpoint
			key := ccKeyA
			snap, err := sharedStoreOf(t).Log().ReadSnapshot(t.Context(), ep, fingerprint.AdapterOpenAICompat, &key, "", []string{req.Model}, time.Now())
			raw, _ := json.Marshal(out)
			if err != nil || len(snap.Rows) > 0 || len(snap.Access) > 0 || strings.Contains(string(raw), "sensitive provider") {
				t.Fatal("failure leaked or changed evidence")
			}
		})
	}
}

func TestModelCheckFreshSkip(t *testing.T) {
	h, req, _ := namedCheck(t, func(http.ResponseWriter, *http.Request) { t.Error("fresh answers must skip dispatch") })
	plan := expectPlan(t, h.svc, req, "ready").Plan
	ep := h.svc.snapshotOrBuild().loaded.Config.Providers[req.Provider].BaseURL
	rows := probeRows(t, ep, fingerprint.AdapterOpenAICompat, req.Model, fingerprint.CapProbeYes, time.Now())
	for _, capability := range []string{"chat", "stream"} {
		row := rows[0]
		row.Capability = capability
		rows = append(rows, row)
	}
	if err := sharedStoreOf(t).Log().AppendEvidence(t.Context(), rows...); err != nil {
		t.Fatal(err)
	}
	if !expectRun(t, h.svc, plan.Token, "completed").Eligible {
		t.Fatal("fresh answer ignored")
	}
}

func TestModelCheckStop(t *testing.T) {
	started := make(chan struct{})
	release := make(chan struct{})
	h, req, _ := namedCheck(t, func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		close(started)
		select {
		case <-r.Context().Done():
		case <-release:
		}
	})
	defer close(release)
	token := expectPlan(t, h.svc, req, "ready").Plan.Token
	done := make(chan ModelCheckRunResult, 1)
	go func() { result, _ := h.svc.RunModelCheck(token); done <- result }()
	select {
	case <-started:
	case <-time.After(3 * time.Second):
		t.Fatal("check never started")
	}
	if _, err := h.svc.Settings(); err != nil {
		t.Fatal(err)
	}
	h.svc.CancelModelCheck(token)
	select {
	case out := <-done:
		if out.Status != "cancelled" || out.Eligible {
			t.Fatal("cancellation failed")
		}
	case <-time.After(3 * time.Second):
		t.Fatal("Stop did not cancel provider I/O")
	}
}

func TestModelCheckMemoryOnly(t *testing.T) {
	h, req, _ := namedCheck(t, func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		streamToolCall(w, "get_time", "{}")
	})
	repo := newRepo(t)
	t.Setenv("XDG_DATA_HOME", filepath.Join(repo, ".data"))
	if _, _, err := h.svc.BindRepository(repo); err != nil {
		t.Fatal(err)
	}
	if res, err := h.svc.AddNamedModel(NamedModelRequest{Provider: req.Provider, Revision: req.Revision, Model: req.Model}); err != nil || res.Status != "completed" {
		t.Fatal("cannot name in memory")
	}
	plan := expectPlan(t, h.svc, req, "ready").Plan
	result := expectRun(t, h.svc, plan.Token, "completed")
	if !result.MemoryOnly || !result.Eligible || plan.Store != capabilityStoreMemoryOnly {
		t.Fatal("session-only answer not counted")
	}
}

func TestModelCheckNativeUsesRuntimeDigest(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "" || r.URL.Path != "/api/show" {
			t.Error("expected anonymous show")
		}
		_, _ = io.WriteString(w, `{"capabilities":["completion","tools"]}`)
	}))
	t.Cleanup(srv.Close)
	h := newApplyHarness(t, strings.Replace(applyTargetConfigJSON, "http://localhost:11600", srv.URL, 1))
	account, _ := credentialAccountForURL("unused", srv.URL)
	h.credStore.items[account] = ccKeyA
	req := ModelCheckRequest{Provider: "unused", Model: "test:latest", UseCase: useCaseAgent, Revision: stagedTargetRevision(t), Force: true}
	writer := h.svc.evidence.listingWriter(context.Background())
	now := time.Now().Add(-time.Minute)
	if err := writer.PublishListings(t.Context(), []fingerprint.ListingPublish{
		{Endpoint: srv.URL, Adapter: fingerprint.AdapterOllama, APIKey: ccKeyA, StartedAt: now, Members: []fingerprint.ListingMember{{Model: "test:latest", Digest: "aaa"}}},
		{Endpoint: srv.URL, Adapter: fingerprint.AdapterOllama, APIKey: ccKeyB, StartedAt: now.Add(time.Second), Members: []fingerprint.ListingMember{{Model: "test", Digest: "bbb"}, {Model: "test:latest", Digest: "ccc"}}},
	}); err != nil {
		t.Fatal(err)
	}
	plan := expectPlan(t, h.svc, req, "ready").Plan
	if plan.Method != "ollama-show" || plan.MaxOutputTokensPerRequest != 0 || plan.MaxRequests != 1 {
		t.Fatal("incorrect native check budget")
	}
	result := expectRun(t, h.svc, plan.Token, "completed")
	if !result.Eligible || !slices.Contains(listingRow(t, result.Projection, "unused").Listing.Choices[0].CapabilityFacts.Caps, "tool_call") {
		t.Fatal("runtime digest did not prefer exact spelling")
	}
}

func TestSingleModelInconclusive(t *testing.T) {
	for _, detail := range []string{fingerprint.DetailToolIgnored, fingerprint.DetailCutOff, fingerprint.DetailToolCallInvalid, fingerprint.DetailRequestRejected} {
		t.Run(detail, func(t *testing.T) {
			var calls atomic.Int32
			h, req, _ := namedCheck(t, func(w http.ResponseWriter, _ *http.Request) {
				calls.Add(1)
				w.Header().Set("Content-Type", "text/event-stream")
				switch detail {
				case fingerprint.DetailToolIgnored:
					streamOpenAIChat(w)
				case fingerprint.DetailCutOff:
					rec := httptest.NewRecorder()
					streamOpenAIChat(rec)
					_, _ = io.WriteString(w, strings.Replace(rec.Body.String(), `"stop"`, `"length"`, 1))
				case fingerprint.DetailToolCallInvalid:
					streamToolCall(w, "wrong", "{}")
				case fingerprint.DetailRequestRejected:
					http.Error(w, "bad request", http.StatusUnprocessableEntity)
				}
			})
			req.Force = true
			plan := expectPlan(t, h.svc, req, "ready").Plan
			out := expectRun(t, h.svc, plan.Token, "completed")
			if out.Eligible || out.Detail != detail || int(calls.Load()) > plan.MaxRequests {
				t.Fatalf("detail=%s eligible=%t calls=%d", out.Detail, out.Eligible, calls.Load())
			}
		})
	}
}

func TestModelCheckRequestAndFailedPublication(t *testing.T) {
	req := ModelCheckRequest{Provider: "local", Revision: stagedTargetRevisionOf([]byte(applyTargetConfigJSON)), Model: "acme/new-model", UseCase: useCaseAgent}
	raw, err := json.Marshal(req)
	var got ModelCheckRequest
	if err != nil || json.Unmarshal(raw, &got) != nil || got != req {
		t.Fatal("valid request rejected")
	}
	for _, field := range []string{`"force":null`, `"force":true,"endpoint":"elsewhere"`, `"force":true,"challengeToken":null`, `"force":true,"force":false`, `"token":"other"`} {
		if json.Unmarshal([]byte(strings.Replace(string(raw), `"force":false`, field, 1)), &got) == nil {
			t.Fatalf("accepted %s", field)
		}
	}
	if out := classifyModelCheck(&configio.CheckResult{Persisted: false}); out.Status != "save_failed" || out.Eligible {
		t.Fatal("unsaved evidence accepted")
	}
}

func TestModelCheckDisappearedFromListing(t *testing.T) {
	h, r, account := localListingService(t, func(http.ResponseWriter, *http.Request) { t.Error("disappeared model was checked") })
	h.credStore.items[account] = ccKeyA
	req := ModelCheckRequest{Provider: r.Provider, Revision: r.Revision, Model: "acme/listed", UseCase: useCaseAgent}
	ep := h.svc.snapshotOrBuild().loaded.Config.Providers[r.Provider].BaseURL
	store := sharedStoreOf(t)
	publish := func(name string, age time.Duration) {
		t.Helper()
		if err := store.Log().PublishListings(t.Context(), []fingerprint.ListingPublish{{Endpoint: ep, Adapter: fingerprint.AdapterOpenAICompat, APIKey: ccKeyA, StartedAt: time.Now().Add(-age), Members: []fingerprint.ListingMember{{Model: name}}}}); err != nil {
			t.Fatal(err)
		}
	}
	publish(req.Model, time.Minute)
	plan := expectPlan(t, h.svc, req, "ready").Plan
	publish("different", time.Second)
	expectRun(t, h.svc, plan.Token, "plan_stale")
}

// A check must dial the approved destination itself, as chat and listing do.
// The proxy sits on the base transport because net/http reads the proxy
// environment only once per process.
func TestModelCheckIgnoresProxy(t *testing.T) {
	var proxied, direct atomic.Int32
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		proxied.Add(1)
		w.Header().Set("Content-Type", "text/event-stream")
		streamToolCall(w, "get_time", "{}")
	}))
	defer proxy.Close()
	proxyURL, err := url.Parse(proxy.URL)
	if err != nil {
		t.Fatal(err)
	}
	h := newApplyHarness(t, strings.Replace(hostedDenseNoList, "https://api.example.test/v1", "http://firn-proxy-canary.invalid:9/v1", 1))
	h.svc.listingTransport = func() *http.Transport {
		tr := baseTransport()
		tr.Proxy = http.ProxyURL(proxyURL)
		tr.DialContext = func(ctx context.Context, network, addr string) (net.Conn, error) {
			if addr == proxy.Listener.Addr().String() {
				return (&net.Dialer{}).DialContext(ctx, network, addr)
			}
			direct.Add(1)
			return nil, errors.New("the test refuses the direct dial")
		}
		return tr
	}
	req := ModelCheckRequest{Provider: "hosted", Revision: stagedTargetRevision(t), Model: hostedSel.model, UseCase: useCaseAgent, Force: true}
	req.ChallengeToken = expectPlan(t, h.svc, req, "consent_required").Token
	result := expectRun(t, h.svc, expectPlan(t, h.svc, req, "ready").Plan.Token, "failed")
	if proxied.Load() != 0 || direct.Load() == 0 || result.Code != string(configio.CodeUnreachable) {
		t.Fatalf("proxy requests %d, direct dials %d, code %s", proxied.Load(), direct.Load(), result.Code)
	}
}
