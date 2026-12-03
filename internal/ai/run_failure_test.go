package ai

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"
	"unicode/utf16"
	"unicode/utf8"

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

	cases := []struct {
		name   string
		status int
		body   string
		want   []string
	}{
		{
			name:   "401 echoing the key",
			status: http.StatusUnauthorized,
			body:   `{"error":{"message":"Invalid API key ` + key + `, sent as Bearer ` + key + `"}}`,
			want:   []string{"OpenCode Go", "rejected the API key", "HTTP 401", "Invalid API key"},
		},
		{
			name:   "403",
			status: http.StatusForbidden,
			body:   `{"error":{"message":"forbidden"}}`,
			want:   []string{"OpenCode Go", "rejected the API key", "HTTP 403"},
		},
		{
			name:   "400 model not included",
			status: http.StatusBadRequest,
			body:   `{"error":{"message":"Model kimi-k2.7-code isn't included in OpenCode Go"}}`,
			want:   []string{"kimi-k2.7-code", "isn't available on OpenCode Go", "HTTP 400", "isn't included"},
		},
		{
			name:   "404 model not found",
			status: http.StatusNotFound,
			body:   `{"error":{"message":"The model kimi-k2.7-code does not exist"}}`,
			want:   []string{"kimi-k2.7-code", "isn't available on OpenCode Go", "HTTP 404"},
		},
		{
			name:   "other 400 passes the provider message",
			status: http.StatusBadRequest,
			body:   `{"error":{"message":"Requests from your region are not allowed"}}`,
			want:   []string{"OpenCode Go refused the request", "HTTP 400", "Requests from your region are not allowed"},
		},
		{
			name:   "429",
			status: http.StatusTooManyRequests,
			body:   `{"error":{"message":"slow down"}}`,
			want:   []string{"OpenCode Go is rate limiting", "HTTP 429"},
		},
		{
			name:   "503",
			status: http.StatusServiceUnavailable,
			body:   `upstream overloaded`,
			want:   []string{"OpenCode Go had a server error", "HTTP 503", "upstream overloaded"},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := providerError(t, &tgt, tc.status, tc.body)
			got := runFailureMessage(tgt, "internal", err)
			for _, want := range tc.want {
				if !strings.Contains(got, want) {
					t.Errorf("message %q lacks %q", got, want)
				}
			}
			if strings.Contains(got, key) || strings.Contains(got, "9f8e7d6c5b4a") {
				t.Fatalf("message %q leaks the API key", got)
			}
			if n := utf16Len(got); n > maxRunFailureUnits {
				t.Fatalf("message is %d UTF-16 units, over the %d cap: %q", n, maxRunFailureUnits, got)
			}
		})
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
	if !strings.Contains(got, "qwen3 isn't available on local") || !strings.Contains(got, "not found") {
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

func TestRedactProviderDetail(t *testing.T) {
	const key = "my-configured-key-value"
	cases := []struct {
		in       string
		mustNot  []string
		mustHave []string
	}{
		{"sent Bearer abc.def-ghi_123", []string{"abc.def-ghi_123"}, []string{"Bearer [redacted]"}},
		{"sent Bearer\u00a0abc.def", []string{"abc.def"}, []string{"Bearer [redacted]"}},
		{"bad key sk-proj-AbCdEf0123456789xyz", []string{"AbCdEf0123456789"}, []string{"[redacted]"}},
		{"echo " + key + " back", []string{key}, []string{"echo [redacted] back"}},
		{"opaque " + strings.Repeat("Q", 40), []string{strings.Repeat("Q", 40)}, []string{"opaque [redacted]"}},
		{"line\nbreak\x00\u202ereversed\ttab", []string{"\n", "\x00", "\u202e", "\t"}, []string{"line break reversed tab"}},
	}
	for _, tc := range cases {
		got := redactProviderDetail(tc.in, key)
		for _, bad := range tc.mustNot {
			if strings.Contains(got, bad) {
				t.Errorf("redactProviderDetail(%q) = %q, still has %q", tc.in, got, bad)
			}
		}
		for _, want := range tc.mustHave {
			if !strings.Contains(got, want) {
				t.Errorf("redactProviderDetail(%q) = %q, lacks %q", tc.in, got, want)
			}
		}
	}
	// A credential-named field is dropped whole: a quoted value can hold
	// spaces and escapes, so no partial redaction is trusted.
	for _, in := range []string{
		"use api_key=hunter2hunter2 next time",
		`bad token="abc 123" here`,
		`{"detail":"denied","password":"two words, \"quoted\""}`,
		`{"x-api-key":"zz99"}`,
		"access_token=abc123&x=1",
		"token: zzzzzzzz and more",
		"Authorization: Basic dXNlcjpwYXNz",
		`{'access_token': 'abc'}`,
	} {
		if got := redactProviderDetail(in, key); got != "" {
			t.Errorf("redactProviderDetail(%q) = %q, want it dropped", in, got)
		}
	}
	// The key as sent: a configured key with trailing spaces is trimmed in
	// the header, and a provider quotes the trimmed form.
	if got := redactProviderDetail("bad key short7k", "short7k  "); got != "" {
		t.Fatalf("trimmed short key kept: %q", got)
	}
	if got := redactProviderDetail("bad key a-long-enough-key", "a-long-enough-key \t"); strings.Contains(got, "a-long-enough-key") {
		t.Fatalf("trimmed key kept: %q", got)
	}
	// Text echoing a key too short to replace word by word is dropped whole:
	// replacing would shred ordinary words, keeping it would disclose the key.
	if got := redactProviderDetail("Invalid credential 'dev-key'", "dev-key"); got != "" {
		t.Fatalf("short echoed key kept: %q", got)
	}
	if got := redactProviderDetail("a bad request", "zz"); got != "a bad request" {
		t.Fatalf("short key absent from the text still changed it: %q", got)
	}
}

func TestRunFailureMessageCapsLongDetail(t *testing.T) {
	tgt := testTarget("hosted", "big-coder")
	err := providerError(t, &tgt, http.StatusBadRequest, `{"error":{"message":"`+strings.Repeat("word ", 200)+`"}}`)
	got := runFailureMessage(tgt, "internal", err)
	if n := utf16Len(got); n > maxRunFailureUnits {
		t.Fatalf("message is %d UTF-16 units, over %d", n, maxRunFailureUnits)
	}
	if !strings.HasSuffix(got, "…") {
		t.Fatalf("truncated message %q has no ellipsis", got)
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

func utf16Len(text string) int { return len(utf16.Encode([]rune(text))) }

// A body that is not an OpenAI error envelope reaches the message raw; a
// credential field in it must still be redacted.
func TestRunFailureMessageRawBodyFallbackRedacts(t *testing.T) {
	tgt := testTarget("gateway", "big-coder")
	err := providerError(t, &tgt, http.StatusUnauthorized, `{"detail":"denied","access_token":"tok-abc123"}`)
	got := runFailureMessage(tgt, "internal", err)
	if strings.Contains(got, "tok-abc123") {
		t.Fatalf("message %q leaks the token", got)
	}
	if !strings.Contains(got, "gateway needs an API key for model big-coder (HTTP 401).") {
		t.Fatalf("message %q lost the diagnosis", got)
	}
}

func TestRunFailureMessageNotAModelProblem(t *testing.T) {
	tgt := testTarget("hosted", "big-coder")
	for _, tc := range []struct {
		status int
		body   string
	}{
		{http.StatusNotFound, `404 page not found`},
		{http.StatusBadRequest, `{"error":{"message":"this model does not support tool calls"}}`},
		{http.StatusBadRequest, `{"error":{"message":"Tool calling for this model is not available"}}`},
		{http.StatusBadRequest, `{"error":{"message":"Invalid model parameter: temperature"}}`},
		{http.StatusBadRequest, `{"error":{"message":"Unknown model parameter: temperature"}}`},
	} {
		got := runFailureMessage(tgt, "internal", providerError(t, &tgt, tc.status, tc.body))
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
	got := runFailureMessage(tgt, "internal", providerError(t, &tgt, http.StatusTooManyRequests, ``))
	if got != "hosted is rate limiting requests for model big-coder (HTTP 429)." {
		t.Fatalf("message = %q", got)
	}
}

func TestRunFailureMessageBoundsAndSanitizesNames(t *testing.T) {
	tgt := testTarget(strings.Repeat("p", 220), "evil\n\u202emodel")
	tgt.apiKey = "a-long-enough-key"
	got := runFailureMessage(tgt, "internal", providerError(t, &tgt, http.StatusUnauthorized, `{"error":{"message":"nope"}}`))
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
