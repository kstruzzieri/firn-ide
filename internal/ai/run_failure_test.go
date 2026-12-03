package ai

import (
	"context"
	"errors"
	"fmt"
	"io"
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
			want:   []string{"OpenCode Go rejected the API key for model kimi-k2.7-code (HTTP 401)."},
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

func TestPublicProviderDetail(t *testing.T) {
	const key = "my-configured-key-value"
	// Plain prose passes, with spaces normalized and long tokens redacted.
	for in, want := range map[string]string{
		"Model kimi-k2.7-code isn't included in OpenCode Go": "Model kimi-k2.7-code isn't included in OpenCode Go",
		"Requests from your region are not allowed":          "Requests from your region are not allowed",
		"line\nbreak\x00\u202ereversed\ttab\u00a0nbsp":       "line break reversed tab nbsp",
		"request id " + strings.Repeat("Q", 40) + " failed":  "request id [redacted] failed",
		"Requests from Turkey are not allowed":               "Requests from Turkey are not allowed",
		"The monkey sessionless keyboard turkeys":            "The monkey sessionless keyboard turkeys",
		"upstream overloaded, try later":                     "upstream overloaded, try later",
	} {
		if got := publicProviderDetail(in, key); got != want {
			t.Errorf("publicProviderDetail(%q) = %q, want %q", in, got, want)
		}
	}
	// Anything structured, mentioning a credential, or echoing the key in any
	// form is dropped whole: no partial redaction is trusted.
	for _, tc := range []struct{ in, key string }{
		{"Invalid API key " + key, key},
		{"echo " + key + " back", key},
		{"Invalid credential dev-key", "dev-key"},
		{"bad value short7k", "short7k  "},        // as sent: the header is trimmed
		{"bad value two words", "two\twords"},     // the text's spaces were normalized
		{"bad value two\u00a0words", "two words"}, // a Unicode space in the echo
		{"sent Bearer abc.def-ghi_123", key},
		{"sent Bearer\u00a0abc.def", key},
		{"bad key sk-proj-AbCdEf0123456789xyz", key},
		{"use api_key=hunter2hunter2 next time", key},
		{`bad token="abc 123" here`, key},
		{`{"detail":"denied","password":"two words, \"quoted\""}`, key},
		{`{"detail":"{\"access_token\":\"abc\"}"}`, key},
		{`{'access_token': 'abc'}`, key},
		{"Authorization: Basic dXNlcjpwYXNz", key},
		{"access_token=abc123&x=1", key},
		{"<html><body>401</body></html>", key},
		{"session expired for x", key},
		{"Upstream https://svc:example-pw@proxy.local failed", key},
		{"bad apikey abc", key},
		{"x-api-key missing", key},
		{"refresh_token expired", key},
		{"upstream rejected Basic dXNlcjpw", key},
		{"AccessKeyId AKIA1234 is invalid", key},
		{"privateKey abc", key},
		{"sessionToken abc", key},
		{"API_KEY2 abc", key},
		{"upstream passphrase: hunter2", key},
		{`upstream said "denied"`, key},
	} {
		if got := publicProviderDetail(tc.in, tc.key); got != "" {
			t.Errorf("publicProviderDetail(%q, key %q) = %q, want it dropped", tc.in, tc.key, got)
		}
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
		{http.StatusBadRequest, `{"error":{"message":"Unknown model parameter: temperature for model big-coder"}}`},
		{http.StatusBadRequest, `{"error":{"message":"big-coder-v2 not found"}}`},
		{http.StatusBadRequest, `{"error":{"message":"tool name is too long"}}`},
		{http.StatusBadRequest, `{"error":{"message":"the context window setting is unsupported"}}`},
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

// The diagnosis reads the provider's text before redaction: a long model id
// that the opaque-token rule would blank is still matched.
func TestRunFailureMessageLongModelIDStillDiagnosed(t *testing.T) {
	tgt := testTarget("hf", "Qwen/Qwen3-Coder-480B-A35B-Instruct-Turbo-Preview")
	got := runFailureMessage(tgt, "internal", providerError(t, &tgt, http.StatusNotFound,
		`{"error":{"message":"The model Qwen/Qwen3-Coder-480B-A35B-Instruct-Turbo-Preview does not exist"}}`))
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
		"This model's maximum context length is 8192 tokens. However, you requested 9000 tokens.",
		"prompt is too long: 9000 tokens > 8192 maximum",
	} {
		got := runFailureMessage(tgt, "internal", providerError(t, &tgt, http.StatusBadRequest, `{"error":{"message":"`+msg+`"}}`))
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
// as text only; the run says the connection was interrupted.
func TestRunFailureMessagePartialStreamIsInterruption(t *testing.T) {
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
	if got := runFailureMessage(tgt, "internal", chatErr); got != "The connection to hosted was interrupted for model big-coder." {
		t.Fatalf("message = %q (from %v)", got, chatErr)
	}
}
