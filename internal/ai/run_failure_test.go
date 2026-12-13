package ai

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf16"
	"unicode/utf8"

	agenttools "github.com/kstruzzieri/go-llm/agent/tools"
	"github.com/kstruzzieri/go-llm/golem"
	"github.com/kstruzzieri/go-llm/ollama"
	"github.com/kstruzzieri/go-llm/provider"
)

// providerError answers one chat request from an openai-compat server that
// replies status with body, and returns the error the real client produced,
// wrapped the way golem's provider layer wraps it. It points tgt at that
// server as an openai-compat provider.
func providerError(t *testing.T, tgt *providerTarget, status int, body string) error {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_, _ = fmt.Fprint(w, body)
	}))
	t.Cleanup(srv.Close)
	tgt.apiFormat = "openai-compat"
	tgt.destination.Endpoint = srv.URL
	backend, transport, err := buildProvider(*tgt, "")
	if err != nil {
		t.Fatalf("buildProvider: %v", err)
	}
	t.Cleanup(transport.CloseIdleConnections)
	chatErr := backend.ChatStream(context.Background(), provider.ChatRequest{
		Model:    tgt.model.Name,
		Messages: []provider.ChatMessage{{Role: "user", Content: "hi"}},
	}, func(provider.ChatResponse) error { return nil })
	if chatErr == nil {
		t.Fatalf("ChatStream answered %d without an error", status)
	}
	return fmt.Errorf("provider: %w", chatErr)
}

func TestRunFailureMessageProviderStatus(t *testing.T) {
	const key = "ocg_live_9f8e7d6c5b4a39281706"
	tgt := testTarget("OpenCode Go", "kimi-k2.7-code")
	tgt.apiKey = key
	const m = "kimi-k2.7-code"

	cases := []struct {
		name   string
		status int
		body   string
		want   string
	}{
		{"401 echoing the key", http.StatusUnauthorized, `{"error":{"message":"Invalid API key ` + key + `, sent as Bearer ` + key + `"}}`,
			"OpenCode Go rejected the API key for model " + m + " (HTTP 401)."},
		{"403", http.StatusForbidden, `{"error":{"message":"forbidden"}}`,
			"OpenCode Go rejected the API key for model " + m + " (HTTP 403)."},
		{"400 model not included", http.StatusBadRequest, `{"error":{"message":"Model kimi-k2.7-code isn't included in OpenCode Go"}}`,
			"Model " + m + " isn't available on OpenCode Go (HTTP 400)."},
		{"404 model not found", http.StatusNotFound, `{"error":{"message":"The model kimi-k2.7-code does not exist"}}`,
			"Model " + m + " isn't available on OpenCode Go (HTTP 404)."},
		{"403 model not available on the plan", http.StatusForbidden, `{"error":{"message":"Model \"kimi-k2.7-code\" is not available on your plan"}}`,
			"Model " + m + " isn't available on OpenCode Go (HTTP 403)."},
		{"400 region", http.StatusBadRequest, `{"error":{"message":"Requests from your region are not allowed"}}`,
			"OpenCode Go doesn't accept requests from your region for model " + m + " (HTTP 400)."},
		{"403 country", http.StatusForbidden, `{"error":{"message":"This service is unavailable in your country"}}`,
			"OpenCode Go doesn't accept requests from your region for model " + m + " (HTTP 403)."},
		{"402 billing", http.StatusPaymentRequired, `{"error":{"message":"Insufficient credits"}}`,
			"OpenCode Go refused the request for model " + m + " because of the account's quota, plan or billing (HTTP 402)."},
		{"402 empty body falls back to billing", http.StatusPaymentRequired, ``,
			"OpenCode Go refused the request for model " + m + " because of the account's quota, plan or billing (HTTP 402)."},
		{"402 low credit balance falls back to billing", http.StatusPaymentRequired, `{"error":{"message":"Your credit balance is too low"}}`,
			"OpenCode Go refused the request for model " + m + " because of the account's quota, plan or billing (HTTP 402)."},
		{"403 user location not supported", http.StatusForbidden, `{"error":{"message":"User location is not supported for the API use."}}`,
			"OpenCode Go doesn't accept requests from your region for model " + m + " (HTTP 403)."},
		{"403 your region is blocked", http.StatusForbidden, `{"error":{"message":"Your region is blocked"}}`,
			"OpenCode Go doesn't accept requests from your region for model " + m + " (HTTP 403)."},
		{"403 this country is restricted", http.StatusForbidden, `{"error":{"message":"This country is restricted"}}`,
			"OpenCode Go doesn't accept requests from your region for model " + m + " (HTTP 403)."},
		{"400 model not a valid model ID", http.StatusBadRequest, `{"error":{"message":"kimi-k2.7-code is not a valid model ID"}}`,
			"Model " + m + " isn't available on OpenCode Go (HTTP 400)."},
		{"403 does not have access to model", http.StatusForbidden, `{"error":{"message":"You do not have access to model kimi-k2.7-code"}}`,
			"Model " + m + " isn't available on OpenCode Go (HTTP 403)."},
		{"404 model not supported on plan", http.StatusNotFound, `{"error":{"message":"Model kimi-k2.7-code is not supported on this plan"}}`,
			"Model " + m + " isn't available on OpenCode Go (HTTP 404)."},
		{"413 empty body falls back to too long", http.StatusRequestEntityTooLarge, ``,
			"The conversation is too long for model " + m + " on OpenCode Go (HTTP 413). Start a new chat or send a shorter message."},
		{"413 payload too large falls back to too long", http.StatusRequestEntityTooLarge, `Payload Too Large`,
			"The conversation is too long for model " + m + " on OpenCode Go (HTTP 413). Start a new chat or send a shorter message."},
		{"400 quota is not too long", http.StatusBadRequest, `{"error":{"message":"Request exceeds your account quota"}}`,
			"OpenCode Go refused the request for model " + m + " because of the account's quota, plan or billing (HTTP 400)."},
		{"429", http.StatusTooManyRequests, `{"error":{"message":"slow down"}}`,
			"OpenCode Go is rate limiting requests for model " + m + " (HTTP 429)."},
		{"503", http.StatusServiceUnavailable, `upstream overloaded`,
			"OpenCode Go had a server error for model " + m + " (HTTP 503)."},
		{"403 region before key", http.StatusForbidden, `{"error":{"message":"Requests from your region are not allowed"}}`,
			"OpenCode Go doesn't accept requests from your region for model " + m + " (HTTP 403)."},
		{"429 naming a region is a rate limit", http.StatusTooManyRequests, `{"error":{"message":"Rate limit exceeded for your region; retry in 30 seconds"}}`,
			"OpenCode Go is rate limiting requests for model " + m + " (HTTP 429)."},
		{"429 quota", http.StatusTooManyRequests, `{"error":{"message":"You exceeded your current quota"}}`,
			"OpenCode Go refused the request for model " + m + " because of the account's quota, plan or billing (HTTP 429)."},
		{"400 property named location", http.StatusBadRequest, `{"error":{"message":"Invalid tool schema: unknown property 'location'"}}`,
			"OpenCode Go refused the request for model " + m + " (HTTP 400)."},
		{"400 input tool name too long", http.StatusBadRequest, `{"error":{"message":"Input validation failed: tool name is too long"}}`,
			"OpenCode Go refused the request for model " + m + " (HTTP 400)."},
		{"401 mentioning billing is still the key", http.StatusUnauthorized, `{"error":{"message":"Invalid key; see billing settings"}}`,
			"OpenCode Go rejected the API key for model " + m + " (HTTP 401)."},
		{"403 key mentioning billing", http.StatusForbidden, `{"error":{"message":"Invalid API key; see billing settings"}}`,
			"OpenCode Go rejected the API key for model " + m + " (HTTP 403)."},
		{"403 model not available in your region", http.StatusForbidden, `{"error":{"message":"Model kimi-k2.7-code is not available in your region"}}`,
			"OpenCode Go doesn't accept requests from your region for model " + m + " (HTTP 403)."},
		{"400 tool descriptions token limit", http.StatusBadRequest, `{"error":{"message":"Tool descriptions may contain at most 256 tokens"}}`,
			"OpenCode Go refused the request for model " + m + " (HTTP 400)."},
		{"400 unsupported property location", http.StatusBadRequest, `{"error":{"message":"Unsupported tool schema property: location"}}`,
			"OpenCode Go refused the request for model " + m + " (HTTP 400)."},
		{"403 country list not supported", http.StatusForbidden, `{"error":{"message":"Country, region, or territory not supported"}}`,
			"OpenCode Go doesn't accept requests from your region for model " + m + " (HTTP 403)."},
		{"403 key with region help line", http.StatusForbidden, `{"error":{"message":"Invalid API key: permission denied. For help in your region, contact support."}}`,
			"OpenCode Go rejected the API key for model " + m + " (HTTP 403)."},
		{"429 per-minute quota is a rate limit", http.StatusTooManyRequests, `{"error":{"message":"Quota exceeded for requests per minute. Retry in 10 seconds."}}`,
			"OpenCode Go is rate limiting requests for model " + m + " (HTTP 429)."},
		{"400 tool call ID length", http.StatusBadRequest, `{"error":{"message":"Invalid messages: tool call ID exceeds the maximum length of 40 characters."}}`,
			"OpenCode Go refused the request for model " + m + " (HTTP 400)."},
		{"429 credits with try again is the account", http.StatusTooManyRequests, `{"error":{"message":"Insufficient credits. Add credits and try again."}}`,
			"OpenCode Go refused the request for model " + m + " because of the account's quota, plan or billing (HTTP 429)."},
		{"400 tool parameter location not supported", http.StatusBadRequest, `{"error":{"message":"Invalid tool definition: parameter location is not supported."}}`,
			"OpenCode Go refused the request for model " + m + " (HTTP 400)."},
		{"400 tool parameter country not supported", http.StatusBadRequest, `{"error":{"message":"Invalid tool definition: parameter country is not supported."}}`,
			"OpenCode Go refused the request for model " + m + " (HTTP 400)."},
		{"400 tool parameter region not supported", http.StatusBadRequest, `{"error":{"message":"Invalid tool definition: parameter region is not supported."}}`,
			"OpenCode Go refused the request for model " + m + " (HTTP 400)."},
		{"400 input exceeds a safety threshold", http.StatusBadRequest, `{"error":{"message":"Input exceeds the content safety threshold."}}`,
			"OpenCode Go refused the request for model " + m + " (HTTP 400)."},
		{"400 input exceeds the context window", http.StatusBadRequest, `{"error":{"message":"Input exceeds the context window of this model."}}`,
			"The conversation is too long for model " + m + " on OpenCode Go (HTTP 400). Start a new chat or send a shorter message."},
		{"other 400", http.StatusBadRequest, `{"error":{"message":"temperature must be below 2"}}`,
			"OpenCode Go refused the request for model " + m + " (HTTP 400)."},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			perr := providerError(t, &tgt, tc.status, tc.body)
			got := runFailureMessage(tgt, "internal", perr)
			if got != tc.want {
				t.Fatalf("message = %q, want %q", got, tc.want)
			}
		})
	}
}

// No provider text reaches the message, whatever shape a credential in it
// takes: each answer is one of the fixed sentences.
func TestRunFailureMessageNeverShowsProviderText(t *testing.T) {
	const key = "my-configured-key-value"
	tgt := testTarget("hosted", "big-coder")
	tgt.apiKey = key
	for _, body := range []string{
		"Invalid credential dev-key",
		"upstream passphrase hunter2",
		"Upstream https://svc:example-pw@proxy.local failed",
		"sent Bearer\u00a0abc.def",
		`{"detail":"{\"access_token\":\"abc\"}"}`,
		`{'access_token': 'abc'}`,
		"AccessKeyId AKIA1234 is invalid",
		"echo " + key + " back",
		"line\nbreak\u202ereversed " + strings.Repeat("word ", 200),
	} {
		for _, status := range []int{400, 401, 403, 404, 422, 429, 500} {
			perr := providerError(t, &tgt, status, body)
			got := runFailureMessage(tgt, "internal", perr)
			for _, secret := range []string{"dev-key", "hunter2", "example-pw", "abc", "AKIA1234", key, "\u202e", "word word"} {
				if strings.Contains(got, secret) {
					t.Fatalf("%d %q: message %q shows %q", status, body, got, secret)
				}
			}
			if n := utf16Len(got); n > maxRunFailureUnits {
				t.Fatalf("message is %d UTF-16 units: %q", n, got)
			}
		}
	}
}

func TestRunFailureMessageMissingUsageChunk(t *testing.T) {
	tgt := testTarget("hosted", "big-coder")
	err := errors.New("provider: openaicompat: chat stream: ended before usage chunk")
	if got := runFailureMessage(tgt, "internal", err); got != "hosted sent an incomplete answer for model big-coder." {
		t.Fatalf("message = %q", got)
	}
}

func TestRunFailureMessageNoKeySet(t *testing.T) {
	tgt := testTarget("OpenCode Go", "kimi-k2.7-code")
	err := providerError(t, &tgt, http.StatusUnauthorized, `{"error":{"message":"OpenCode Go requires an API key"}}`)
	got := runFailureMessage(tgt, "internal", err)
	if !strings.Contains(got, "needs an API key") || !strings.Contains(got, "HTTP 401") {
		t.Fatalf("message %q does not say a key is needed", got)
	}
}

func TestRunFailureMessageOllamaStatus(t *testing.T) {
	tgt := testTarget("local", "qwen3")
	err := fmt.Errorf("provider: %w", &ollama.APIError{StatusCode: 404, Message: `model "qwen3" not found, try pulling it first`})
	got := runFailureMessage(tgt, "internal", err)
	if got != "Model qwen3 isn't available on local (HTTP 404)." {
		t.Fatalf("message = %q", got)
	}
}

func TestRunFailureMessageConnectionFailure(t *testing.T) {
	tgt := testTarget("hosted", "big-coder")
	err := fmt.Errorf("provider: %w", &net.OpError{Op: "dial", Net: "tcp", Err: errors.New("connection refused 10.0.0.9:443")})
	got := runFailureMessage(tgt, "provider_unavailable", err)
	if !strings.Contains(got, "couldn't connect to hosted") {
		t.Fatalf("message = %q", got)
	}
	if strings.Contains(got, "10.0.0.9") {
		t.Fatalf("message %q leaks the dial address", got)
	}
}

// End to end: a provider 401 reaches the run.failed payload through the
// runtime's presenter, named and with the echoed key removed.
func TestGolemRuntimeRunFailedNamesProviderFailure(t *testing.T) {
	const key = "ocg_live_9f8e7d6c5b4a39281706"
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = fmt.Fprint(w, `{"error":{"message":"key `+key+` is invalid"}}`)
	}))
	t.Cleanup(srv.Close)
	tgt := testTarget("OpenCode Go", "kimi-k2.7-code")
	tgt.apiFormat = "openai-compat"
	tgt.apiKey = key
	tgt.destination.Endpoint = srv.URL
	backend, transport, err := buildProvider(tgt, "")
	if err != nil {
		t.Fatalf("buildProvider: %v", err)
	}
	runner, err := newGolemRunner(context.Background(), canonicalTempDir(t), tgt, nil, NewMemorySessionStore(), backend, transport, golemTuning{})
	if err != nil {
		t.Fatalf("newGolemRunner: %v", err)
	}
	t.Cleanup(func() { _ = runner.Close() })

	var events []golem.Event
	_, _ = runner.Run(context.Background(), golem.Turn{ThreadID: "t", RunID: "run-1", Message: "hi"}, collectSink(&events))
	var payload string
	for _, e := range events {
		if e.Type == "run.failed" {
			payload = string(e.Payload)
		}
	}
	if !strings.Contains(payload, "OpenCode Go rejected the API key") {
		t.Fatalf("run.failed payload %q does not name the key rejection", payload)
	}
	if strings.Contains(payload, key) {
		t.Fatalf("run.failed payload %q leaks the key", payload)
	}
}

// A provider that never answers trips http.Client.Timeout, whose error matches
// context.DeadlineExceeded. The run must still end as run.failed naming the
// timeout, not as a cancel the user never asked for.
func TestGolemRuntimeProviderTimeoutFailsRun(t *testing.T) {
	release := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		select {
		case <-release:
		case <-r.Context().Done():
		}
	}))
	t.Cleanup(srv.Close)
	t.Cleanup(func() { close(release) })
	tgt := testTarget("hosted", "big-coder")
	tgt.apiFormat = "openai-compat"
	tgt.destination.Endpoint = srv.URL
	tgt.timeout = 100 * time.Millisecond
	backend, transport, err := buildProvider(tgt, "")
	if err != nil {
		t.Fatalf("buildProvider: %v", err)
	}
	runner, err := newGolemRunner(context.Background(), canonicalTempDir(t), tgt, nil, NewMemorySessionStore(), backend, transport, golemTuning{})
	if err != nil {
		t.Fatalf("newGolemRunner: %v", err)
	}
	t.Cleanup(func() { _ = runner.Close() })

	var events []golem.Event
	_, runErr := runner.Run(context.Background(), golem.Turn{ThreadID: "t", RunID: "run-1", Message: "hi"}, collectSink(&events))
	if isCancellationErr(runErr) {
		t.Fatalf("Run error %v reads as a cancellation", runErr)
	}
	var payload string
	for _, e := range events {
		if e.Type == "run.canceled" {
			t.Fatal("a provider timeout ended the run as run.canceled")
		}
		if e.Type == "run.failed" {
			payload = string(e.Payload)
		}
	}
	if !strings.Contains(payload, "hosted didn't answer in time") {
		t.Fatalf("run.failed payload %q does not name the timeout", payload)
	}
}

// go-llm v0.8.0 reports a provider's 4xx refusal, other than 401, 403 and 429,
// as provider_rejected. Inspect offers tools on this first model call.
func TestGolemRunFailedCarriesProviderRejected(t *testing.T) {
	for _, tc := range []struct {
		status  int
		code    string
		message string
	}{
		{http.StatusBadRequest, "provider_rejected", "hosted refused the request (400). This model may not support tool calls."},
		{http.StatusNotFound, "provider_rejected", "hosted refused the request (404). This model may not be on your plan, or is no longer served."},
		{http.StatusUnprocessableEntity, "provider_rejected", "hosted refused the request (422). This model may not support tool calls."},
		{http.StatusRequestEntityTooLarge, "provider_rejected", "hosted refused the request (413)."},
		{http.StatusUnauthorized, "internal", "hosted needs an API key for model big-coder (HTTP 401)."},
		{http.StatusForbidden, "internal", "hosted needs an API key for model big-coder (HTTP 403)."},
		{http.StatusTooManyRequests, "provider_unavailable", "hosted is rate limiting requests for model big-coder (HTTP 429)."},
	} {
		t.Run(strconv.Itoa(tc.status), func(t *testing.T) {
			tgt := testTarget("hosted", "big-coder")
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				var request struct {
					Tools []json.RawMessage `json:"tools"`
				}
				if err := json.NewDecoder(r.Body).Decode(&request); err != nil || len(request.Tools) == 0 {
					t.Errorf("expected a chat request with tools, decode error = %v", err)
				}
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(tc.status)
				_, _ = io.WriteString(w, `{"error":{"message":"no"}}`)
			}))
			t.Cleanup(srv.Close)
			tgt.apiFormat = "openai-compat"
			tgt.destination.Endpoint = srv.URL
			runner, err := NewGolemRunner(context.Background(), canonicalTempDir(t), tgt, nil,
				NewMemorySessionStore(), "")
			if err != nil {
				t.Fatalf("newGolemRunner: %v", err)
			}
			t.Cleanup(func() { _ = runner.Close() })

			var events []golem.Event
			_, _ = runner.Run(context.Background(), golem.Turn{ThreadID: "t", RunID: "run-1", Message: "hi"}, collectSink(&events))
			var payload struct {
				Code    string `json:"code"`
				Message string `json:"message"`
			}
			for _, e := range events {
				if e.Type == "run.failed" {
					if err := json.Unmarshal(e.Payload, &payload); err != nil {
						t.Fatalf("decode run.failed: %v", err)
					}
				}
			}
			if payload.Code != tc.code {
				t.Fatalf("run.failed code = %q, want %q", payload.Code, tc.code)
			}
			if payload.Message != tc.message {
				t.Fatalf("run.failed message = %q, want %q", payload.Message, tc.message)
			}
		})
	}
}

func TestProviderRefusalWithoutToolsIgnoresSecretPathAndSuggestedReason(t *testing.T) {
	tgt := testTarget("hosted", "big-coder")
	// providerError sends a real chat request without tools. Even a body that
	// used to choose the length diagnosis cannot influence this sentence.
	err := providerError(t, &tgt, http.StatusBadRequest,
		`{"error":{"message":"context length exceeded: passphrase=fixture-secret /private/example"}}`)
	if got, want := runFailureMessage(tgt, "provider_rejected", err), "hosted refused the request (400)."; got != want {
		t.Fatalf("refusal = %q, want %q", got, want)
	}
}

// The picker applies a route, then Retry resubmits the same draft under
// a fresh run ID. Neither service startup nor Apply may contact the pick.
func TestRefusedTurnUsesNewModelOnlyOnExplicitRetry(t *testing.T) {
	var first, second atomic.Int32
	server := func(model string, count *atomic.Int32, refuse bool) string {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			count.Add(1)
			var req struct {
				Model    string `json:"model"`
				Messages []struct {
					Content string `json:"content"`
				} `json:"messages"`
			}
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil || req.Model != model ||
				len(req.Messages) == 0 || req.Messages[len(req.Messages)-1].Content != "hello" {
				t.Errorf("unexpected request to %s: %+v, %v", model, req, err)
			}
			if refuse {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusBadRequest)
				_, _ = io.WriteString(w, `{"error":{"message":"passphrase=fixture-secret /private/example"}}`)
				return
			}
			streamOpenAIChat(w)
		}))
		t.Cleanup(srv.Close)
		return srv.URL
	}
	h := newApplyHarness(t, fmt.Sprintf(`{
		"providers": {"a":{"base_url":%q,"api_format":"openai-compat"},"b":{"base_url":%q,"api_format":"openai-compat"}},
		"models": {
			"first":{"name":"original","provider":"a","type":"dense","capabilities":["chat","stream","tool_call"]},
			"second":{"name":"another","provider":"b","type":"dense","capabilities":["chat","stream","tool_call"]}
		},
		"defaults":{"agent":"first"}
	}`, server("original", &first, true), server("another", &second, false)))
	withRealRunner(h.svc)
	repo, _, err := h.svc.BindRepository(newRepo(t))
	if err != nil {
		t.Fatal(err)
	}
	send := func(want string) {
		t.Helper()
		id := runIdentityFor(repo, "project")
		if _, err := h.svc.StartTurn(context.Background(), turnFor(id)); err != nil {
			t.Fatal(err)
		}
		if got := waitRelayedTerminal(t, h.rec, id.RunID); got != want {
			t.Fatalf("terminal = %s, want %s", got, want)
		}
		drainRuns(t, h.svc)
	}
	send("run.failed")
	events, err := json.Marshal(h.rec.relayed())
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Contains(events, []byte("This model may not support tool calls.")) ||
		bytes.Contains(events, []byte("fixture-secret")) || bytes.Contains(events, []byte("/private/example")) {
		t.Fatalf("expected a fixed refusal with no secret or path: %s", events)
	}
	p, err := h.svc.Settings()
	if err != nil {
		t.Fatal(err)
	}
	cand := modelByRole(t, p, "second")
	change := Change{
		Kind: changeKindRoute, UseCase: useCaseAgent,
		ModelFacts:      &ModelFacts{Provider: "b", Model: "another", Type: "dense"},
		CapabilityFacts: &CapabilityFacts{Caps: cand.CapabilityFacts.Caps, KnownCaps: cand.CapabilityFacts.KnownCaps},
		ExposedCaps:     cand.ExposedCapabilities,
	}
	result, err := h.svc.ApplySettings(h.request(t, change))
	if err != nil || result.Status != "applied" {
		t.Fatalf("Apply = %s, %v", result.Status, err)
	}
	if first.Load() != 1 || second.Load() != 0 {
		t.Fatalf("before Retry: calls = %d, %d", first.Load(), second.Load())
	}
	send("run.finished")
	if first.Load() != 1 || second.Load() != 1 {
		t.Fatalf("after Retry: calls = %d, %d", first.Load(), second.Load())
	}
}

// A provider that echoes the configured key back in a 500 gets the key into
// neither the chat nor the host log (#494). The log line is the raw run
// error, the same error runFailureMessage reads, so this holds only because
// go-llm's openai-compat client redacts the key from the errors it returns.
func TestOpenAICompatErrorDoesNotCarryTheKey(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = fmt.Fprintf(w, `{"error":{"message":"upstream refused key %s (Bearer %s)"}}`, svcKeyMarker, svcKeyMarker)
	}))
	t.Cleanup(srv.Close)
	h := newServiceHarness(t, srv.URL)
	h.svc.newRunner = func(ctx context.Context, root string, target providerTarget,
		guard agenttools.ScopeGuard, sessions sessionStore) (Runner, error) {
		return NewGolemRunner(ctx, root, target, guard, sessions, "")
	}
	repoID, _ := h.bind(t)
	id := runIdentityFor(repoID, "project")

	var logs bytes.Buffer
	previousLog := log.Writer()
	log.SetOutput(&logs)
	t.Cleanup(func() { log.SetOutput(previousLog) })

	if _, err := h.svc.StartTurn(context.Background(), turnFor(id)); err != nil {
		t.Fatalf("StartTurn: %v", err)
	}
	var failed RelayedEvent
	waitUntil(t, "run.failed relay", func() bool {
		for _, e := range h.rec.relayed() {
			if e.RunID == id.RunID && e.Type == "run.failed" {
				failed = e
				return true
			}
		}
		return false
	})
	drainRuns(t, h.svc)

	var payload struct {
		Message string `json:"message"`
	}
	if err := json.Unmarshal(failed.Payload, &payload); err != nil {
		t.Fatalf("decode run.failed: %v", err)
	}
	if want := "hosted had a server error for model wire-model (HTTP 500)."; payload.Message != want {
		t.Fatalf("run.failed message = %q, want %q", payload.Message, want)
	}
	logged := logs.String()
	// The echo reached the error, redacted: the check below is not passing
	// only because the provider's text was dropped.
	if !strings.Contains(logged, fmt.Sprintf("ai: golem run %s failed: ", id.RunID)) ||
		!strings.Contains(logged, "[redacted]") {
		t.Fatalf("host log = %q, want the failure line with the redacted echo", logged)
	}
	relayed, err := json.Marshal(h.rec.relayed())
	if err != nil {
		t.Fatal(err)
	}
	for name, text := range map[string]string{"host log": logged, "relayed events": string(relayed)} {
		if strings.Contains(text, svcKeyMarker) {
			t.Fatalf("%s carries the key: %s", name, text)
		}
	}
}

func utf16Len(text string) int { return len(utf16.Encode([]rune(text))) }

func TestRunFailureMessageNotAModelProblem(t *testing.T) {
	tgt := testTarget("hosted", "big-coder")
	for _, tc := range []struct {
		status int
		body   string
	}{
		{http.StatusNotFound, `404 page not found`},
		{http.StatusBadRequest, `{"error":{"message":"this model does not support tool calls"}}`},
		{http.StatusBadRequest, `{"error":{"message":"This model does not support the temperature parameter"}}`},
		{http.StatusBadRequest, `{"error":{"message":"Tool calling for this model is not available"}}`},
		{http.StatusBadRequest, `{"error":{"message":"Tool calling for model big-coder is not available"}}`},
		{http.StatusBadRequest, `{"error":{"message":"Model big-coder is not supported for tool calls"}}`},
		{http.StatusBadRequest, `{"error":{"message":"Invalid model parameter: temperature"}}`},
		{http.StatusBadRequest, `{"error":{"message":"Invalid model big-coder parameter: temperature"}}`},
		{http.StatusBadRequest, `{"error":{"message":"Unknown model parameter: temperature"}}`},
		{http.StatusBadRequest, `{"error":{"message":"Unknown model parameter: temperature for model big-coder"}}`},
		{http.StatusBadRequest, `{"error":{"message":"other-big-coder not found"}}`},
		{http.StatusBadRequest, `{"error":{"message":"big-coder-v2 not found"}}`},
		{http.StatusBadRequest, `{"error":{"message":"tool name is too long"}}`},
		{http.StatusBadRequest, `{"error":{"message":"the context window setting is unsupported"}}`},
	} {
		perr := providerError(t, &tgt, tc.status, tc.body)
		got := runFailureMessage(tgt, "internal", perr)
		if strings.Contains(got, "isn't available") {
			t.Errorf("%d %q diagnosed as an unavailable model: %q", tc.status, tc.body, got)
		}
		if !strings.Contains(got, "hosted refused the request for model big-coder") {
			t.Errorf("%d %q: message %q", tc.status, tc.body, got)
		}
	}
}

func TestRunFailureMessageNamesModelOnEveryBranch(t *testing.T) {
	tgt := testTarget("hosted", "big-coder")
	perr := providerError(t, &tgt, http.StatusTooManyRequests, ``)
	got := runFailureMessage(tgt, "internal", perr)
	if got != "hosted is rate limiting requests for model big-coder (HTTP 429)." {
		t.Fatalf("message = %q", got)
	}
}

func TestRunFailureMessageBoundsAndSanitizesNames(t *testing.T) {
	tgt := testTarget(strings.Repeat("p", 220), "evil\n\u202emodel")
	tgt.apiKey = "a-long-enough-key"
	perr := providerError(t, &tgt, http.StatusUnauthorized, `{"error":{"message":"nope"}}`)
	got := runFailureMessage(tgt, "internal", perr)
	if !strings.Contains(got, "rejected the API key") || !strings.Contains(got, "HTTP 401") {
		t.Fatalf("long provider name pushed out the diagnosis: %q", got)
	}
	if strings.ContainsAny(got, "\n\u202e") {
		t.Fatalf("configured name control or bidi rune reached the message: %q", got)
	}
}

func TestCapUTF16NeverSplitsAnAstralRune(t *testing.T) {
	text := strings.Repeat("a", 198) + "\U0001F600\U0001F600"
	got := capUTF16(text, 200)
	if n := utf16Len(got); n > 200 {
		t.Fatalf("capped to %d units", n)
	}
	if !utf8.ValidString(got) || !strings.HasSuffix(got, "…") {
		t.Fatalf("bad cut %q", got)
	}
	if got := capUTF16(strings.Repeat("a", 198)+"\U0001F600", 200); got != strings.Repeat("a", 198)+"\U0001F600" {
		t.Fatalf("text at exactly the limit was cut: %q", got)
	}
}

// Firn sends no key to an Ollama backend, so a 401 there is not a rejected key.
func TestRunFailureMessageOllamaAuthIsNeutral(t *testing.T) {
	tgt := testTarget("secured", "qwen3")
	tgt.apiKey = "a-long-enough-key"
	got := runFailureMessage(tgt, "internal", fmt.Errorf("provider: %w", &ollama.APIError{StatusCode: 401, Message: "unauthorized"}))
	if strings.Contains(got, "rejected the API key") || !strings.Contains(got, "secured requires authentication Firn does not send for model qwen3 (HTTP 401).") {
		t.Fatalf("message = %q", got)
	}
}

// *url.Error is a net.Error even for a request refused before any dial; that
// is not a connection failure.
func TestRunFailureMessageLocalRequestErrorIsNotConnection(t *testing.T) {
	tgt := testTarget("hosted", "big-coder")
	err := fmt.Errorf("provider: %w", &url.Error{Op: "Post", URL: "https://example.invalid/v1", Err: errors.New("net/http: invalid header field value for \"Authorization\"")})
	if got := runFailureMessage(tgt, "internal", err); got != "The Golem run failed." {
		t.Fatalf("message = %q", got)
	}
	dns := fmt.Errorf("provider: %w", &url.Error{Op: "Post", URL: "https://x.invalid", Err: &net.DNSError{Err: "no such host", Name: "x.invalid"}})
	if got := runFailureMessage(tgt, "provider_unavailable", dns); got != "Firn couldn't connect to hosted for model big-coder." {
		t.Fatalf("DNS failure message = %q", got)
	}
}

// A long, namespaced model id (with slashes and hyphens) is still matched
// against the configured model name.
func TestRunFailureMessageLongModelIDStillDiagnosed(t *testing.T) {
	tgt := testTarget("hf", "Qwen/Qwen3-Coder-480B-A35B-Instruct-Turbo-Preview")
	perr := providerError(t, &tgt, http.StatusNotFound,
		`{"error":{"message":"The model Qwen/Qwen3-Coder-480B-A35B-Instruct-Turbo-Preview does not exist"}}`)
	got := runFailureMessage(tgt, "internal", perr)
	if !strings.Contains(got, "isn't available on hf (HTTP 404).") {
		t.Fatalf("message = %q", got)
	}
}

// A reset after the exchange began is an interruption, not a failed connect.
func TestRunFailureMessageReadResetIsInterruption(t *testing.T) {
	tgt := testTarget("hosted", "big-coder")
	err := fmt.Errorf("provider: %w", &net.OpError{Op: "read", Net: "tcp", Err: errors.New("connection reset by peer 10.0.0.9:443")})
	if got := runFailureMessage(tgt, "provider_unavailable", err); got != "The connection to hosted was interrupted for model big-coder." {
		t.Fatalf("message = %q", got)
	}
}

// An untrusted certificate is named without its text or the address.
func TestRunFailureMessageTLSVerificationFailure(t *testing.T) {
	srv := httptest.NewTLSServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
	t.Cleanup(srv.Close)
	tgt := testTarget("hosted", "big-coder")
	tgt.apiFormat = "openai-compat"
	tgt.destination.Endpoint = srv.URL
	backend, transport, err := buildProvider(tgt, "")
	if err != nil {
		t.Fatalf("buildProvider: %v", err)
	}
	t.Cleanup(transport.CloseIdleConnections)
	chatErr := backend.ChatStream(context.Background(), provider.ChatRequest{
		Model:    "big-coder",
		Messages: []provider.ChatMessage{{Role: "user", Content: "hi"}},
	}, func(provider.ChatResponse) error { return nil })
	if chatErr == nil {
		t.Fatal("ChatStream trusted the test certificate")
	}
	got := runFailureMessage(tgt, "internal", fmt.Errorf("provider: %w", chatErr))
	if got != "Firn couldn't verify the TLS certificate of hosted for model big-coder." {
		t.Fatalf("message = %q (from %v)", got, chatErr)
	}
}

func TestRunFailureMessageTooLong(t *testing.T) {
	tgt := testTarget("hosted", "big-coder")
	for _, msg := range []string{
		"This model supports at most 8192 tokens",
		"This model supports at most 8,192 tokens",
		"Prompt may contain at most 128,000 tokens",
		"Message exceeds the maximum token limit",
		"This model's maximum context length is 8192 tokens. However, you requested 9000 tokens.",
		"prompt is too long: 9000 tokens > 8192 maximum",
	} {
		perr := providerError(t, &tgt, http.StatusBadRequest, `{"error":{"message":"`+msg+`"}}`)
		got := runFailureMessage(tgt, "internal", perr)
		if !strings.HasPrefix(got, "The conversation is too long for model big-coder on hosted (HTTP 400).") {
			t.Errorf("%q: message = %q", msg, got)
		}
	}
}

func TestRunFailureMessageEOFIsInterruption(t *testing.T) {
	tgt := testTarget("hosted", "big-coder")
	for _, cause := range []error{io.EOF, io.ErrUnexpectedEOF} {
		err := fmt.Errorf("provider: %w", &url.Error{Op: "Post", URL: "https://x.invalid", Err: cause})
		if got := runFailureMessage(tgt, "internal", err); got != "The connection to hosted was interrupted for model big-coder." {
			t.Errorf("%v: message = %q", cause, got)
		}
	}
}

func TestNamesModelMissingWholeID(t *testing.T) {
	for _, tc := range []struct {
		detail string
		want   bool
	}{
		{"unknown model: qwen3:8b", false},
		{"model qwen3.5 not found", false},
		{"unknown model: qwen3.", true},
		{"unknown model qwen3", true},
		{`model "qwen3" not found, try pulling it first`, true},
	} {
		if got := namesModelMissing(tc.detail, "qwen3"); got != tc.want {
			t.Errorf("namesModelMissing(%q) = %v, want %v", tc.detail, got, tc.want)
		}
	}
}

// A huge configured model name falls to the generic refusal instead of
// failing the presenter on the regexp size limit.
func TestNamesModelMissingHugeName(t *testing.T) {
	huge := strings.Repeat("m", 1<<20)
	if namesModelMissing("model "+huge+" not found", huge) {
		t.Fatal("a name past maxModelMatchBytes was matched")
	}
}

// The real openai-compat client reports a stream cut before its final chunk
// as text only, the same as a clean [DONE] with no finish reason; the run says
// the answer was incomplete, not that the connection dropped.
func TestRunFailureMessagePartialStreamIsIncomplete(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = fmt.Fprint(w, `data: {"model":"big-coder","choices":[{"index":0,"delta":{"role":"assistant","content":"par"}}]}`+"\n\n")
	}))
	t.Cleanup(srv.Close)
	tgt := testTarget("hosted", "big-coder")
	tgt.apiFormat = "openai-compat"
	tgt.destination.Endpoint = srv.URL
	backend, transport, err := buildProvider(tgt, "")
	if err != nil {
		t.Fatalf("buildProvider: %v", err)
	}
	t.Cleanup(transport.CloseIdleConnections)
	chatErr := backend.ChatStream(context.Background(), provider.ChatRequest{
		Model:    "big-coder",
		Messages: []provider.ChatMessage{{Role: "user", Content: "hi"}},
	}, func(provider.ChatResponse) error { return nil })
	if chatErr == nil {
		t.Fatal("a stream cut before its final chunk succeeded")
	}
	if got := runFailureMessage(tgt, "internal", chatErr); got != "hosted sent an incomplete answer for model big-coder." {
		t.Fatalf("message = %q (from %v)", got, chatErr)
	}
}

func TestRunFailureMessageKeylessAndOllama403Region(t *testing.T) {
	for _, format := range []string{"openai-compat", "ollama"} {
		tgt := testTarget("hosted", "big-coder")
		tgt.apiFormat = format
		err := fmt.Errorf("provider: %w", &ollama.APIError{StatusCode: 403, Message: "Requests from your region are not allowed"})
		if got := runFailureMessage(tgt, "internal", err); got != "hosted doesn't accept requests from your region for model big-coder (HTTP 403)." {
			t.Errorf("%s: message = %q", format, got)
		}
	}
}

func TestNamesModelMissingResourcePrefix(t *testing.T) {
	if !namesModelMissing("models/gemini-2.0-flash is not found for API version v1beta", "gemini-2.0-flash") {
		t.Fatal("models/<name> not matched")
	}
	if !namesModelMissing("model not found: models/gemini-2.0-flash", "gemini-2.0-flash") {
		t.Fatal("model not found: models/<name> not matched")
	}
	if !namesModelMissing("unknown model: models/gemini-2.0-flash", "gemini-2.0-flash") {
		t.Fatal("unknown model: models/<name> not matched")
	}
	if namesModelMissing("org/qwen3 not found", "qwen3") {
		t.Fatal("another owner's model matched")
	}
}

// runtime.go rejects HTTP redirects (http.ErrUseLastResponse); a 3xx response
// names the redirect without leaking Location or body text.
func TestRunFailureMessageBlockedRedirect(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Location", "https://secret.internal/auth?token=leak123")
		w.WriteHeader(http.StatusFound)
		_, _ = fmt.Fprint(w, "Moved to https://secret.internal/auth?token=leak123")
	}))
	t.Cleanup(srv.Close)
	tgt := testTarget("hosted", "big-coder")
	tgt.apiFormat = "openai-compat"
	tgt.destination.Endpoint = srv.URL
	backend, transport, err := buildProvider(tgt, "")
	if err != nil {
		t.Fatalf("buildProvider: %v", err)
	}
	t.Cleanup(transport.CloseIdleConnections)
	chatErr := backend.ChatStream(context.Background(), provider.ChatRequest{
		Model:    "big-coder",
		Messages: []provider.ChatMessage{{Role: "user", Content: "hi"}},
	}, func(provider.ChatResponse) error { return nil })
	if chatErr == nil {
		t.Fatal("ChatStream followed or accepted a 302 redirect")
	}
	got := runFailureMessage(tgt, "internal", fmt.Errorf("provider: %w", chatErr))
	want := "hosted redirected the request for model big-coder (HTTP 302), which Firn doesn't follow."
	if got != want {
		t.Fatalf("message = %q, want %q (from %v)", got, want, chatErr)
	}
	if strings.Contains(got, "secret.internal") || strings.Contains(got, "leak123") {
		t.Fatalf("message leaked redirect target: %q", got)
	}
}

// Non-certificate TLS errors (such as https:// aimed at a plain HTTP endpoint
// or a TLS alert) report a connection failure without leaking details.
func TestRunFailureMessageNonCertTLSFailure(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(srv.Close)
	tgt := testTarget("hosted", "big-coder")
	tgt.apiFormat = "openai-compat"
	tgt.destination.Endpoint = strings.Replace(srv.URL, "http://", "https://", 1)
	backend, transport, err := buildProvider(tgt, "")
	if err != nil {
		t.Fatalf("buildProvider: %v", err)
	}
	t.Cleanup(transport.CloseIdleConnections)
	chatErr := backend.ChatStream(context.Background(), provider.ChatRequest{
		Model:    "big-coder",
		Messages: []provider.ChatMessage{{Role: "user", Content: "hi"}},
	}, func(provider.ChatResponse) error { return nil })
	if chatErr == nil {
		t.Fatal("ChatStream succeeded over https:// against a plain HTTP server")
	}
	want := "Firn couldn't connect to hosted for model big-coder."
	if got := runFailureMessage(tgt, "internal", fmt.Errorf("provider: %w", chatErr)); got != want {
		t.Fatalf("http-on-https message = %q, want %q (from %v)", got, want, chatErr)
	}
	recordErr := fmt.Errorf("provider: %w", tls.RecordHeaderError{Msg: "first record does not look like a TLS handshake"})
	if got := runFailureMessage(tgt, "internal", recordErr); got != want {
		t.Fatalf("record header message = %q, want %q", got, want)
	}
	alertErr := fmt.Errorf("provider: %w", tls.AlertError(40))
	if got := runFailureMessage(tgt, "internal", alertErr); got != want {
		t.Fatalf("alert message = %q, want %q", got, want)
	}
}

// Non-provider runtime/lifecycle codes take precedence over low-level errors
// like io.EOF so an observer failure is never misreported as a provider drop.
func TestRunFailureMessageLifecycleCodesBeatEOF(t *testing.T) {
	tgt := testTarget("hosted", "big-coder")
	for _, tc := range []struct {
		code string
		want string
	}{
		{"observer_failed", "The Golem run failed."},
		{"run_conflict", "A Golem run is already active."},
		{"runtime_closed", "Golem is shutting down."},
		{"invalid_request", "The Golem request is invalid."},
	} {
		if got := runFailureMessage(tgt, tc.code, io.EOF); got != tc.want {
			t.Errorf("code=%q with io.EOF: got %q, want %q", tc.code, got, tc.want)
		}
	}
}

func TestCapUTF16NonPositiveLimit(t *testing.T) {
	if got := capUTF16("hello", 0); got != "" {
		t.Fatalf("limit 0 = %q, want empty", got)
	}
	if got := capUTF16("hello", -3); got != "" {
		t.Fatalf("limit -3 = %q, want empty", got)
	}
}
