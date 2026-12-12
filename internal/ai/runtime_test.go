package ai

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"crypto/tls"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"firn/internal/filesystem"
	"github.com/kstruzzieri/go-llm/agent"
	agenttools "github.com/kstruzzieri/go-llm/agent/tools"
	"github.com/kstruzzieri/go-llm/config"
	"github.com/kstruzzieri/go-llm/conversation"
	"github.com/kstruzzieri/go-llm/golem"
	"github.com/kstruzzieri/go-llm/provider"
)

// scriptedProvider is a fake concrete backend. Each ChatStream call consumes
// one scripted step (a tool call or a final answer), streamed in chunks the
// way real providers stream, stamped with the configured instance name. Every
// other Provider method counts as unexpected: the runner must never route,
// probe health, or list models.
type scriptedProvider struct {
	name string
	err  error // non-nil: every ChatStream fails with this raw error
	// ctxErrFirst takes the shape of go-llm's Ollama provider when a canceled
	// context cuts a stream off mid-reply (chunks received, no final done
	// chunk): ChatStream reports the wrapped context error ahead of the
	// callback error that canceled it. Unset, the callback error is returned
	// first, the openai-compat shape.
	ctxErrFirst bool

	mu         sync.Mutex
	requests   []provider.ChatRequest
	steps      []provider.ChatResponse
	stepIdx    int
	unexpected int32
}

func (p *scriptedProvider) Name() string { return p.name }
func (p *scriptedProvider) Capabilities() provider.Capability {
	return provider.CapChat | provider.CapStream | provider.CapToolCall
}

func (p *scriptedProvider) unexpectedCall(what string) error {
	atomic.AddInt32(&p.unexpected, 1)
	return errors.New("scripted provider: unexpected " + what + " call")
}

func (p *scriptedProvider) Health(context.Context) error { return p.unexpectedCall("Health") }
func (p *scriptedProvider) Models(context.Context) ([]provider.ModelInfo, error) {
	return nil, p.unexpectedCall("Models")
}
func (p *scriptedProvider) Chat(context.Context, provider.ChatRequest) (*provider.ChatResponse, error) {
	return nil, p.unexpectedCall("Chat")
}
func (p *scriptedProvider) Generate(context.Context, provider.GenerateRequest) (*provider.GenerateResponse, error) {
	return nil, p.unexpectedCall("Generate")
}
func (p *scriptedProvider) GenerateStream(context.Context, provider.GenerateRequest, func(provider.GenerateResponse) error) error {
	return p.unexpectedCall("GenerateStream")
}
func (p *scriptedProvider) Embed(context.Context, provider.EmbedRequest) (*provider.EmbedResponse, error) {
	return nil, p.unexpectedCall("Embed")
}

func (p *scriptedProvider) ChatStream(ctx context.Context, req provider.ChatRequest, fn func(provider.ChatResponse) error) error {
	p.mu.Lock()
	p.requests = append(p.requests, req)
	if p.err != nil {
		p.mu.Unlock()
		return p.err
	}
	if p.stepIdx >= len(p.steps) {
		p.mu.Unlock()
		return errors.New("scripted provider: script exhausted")
	}
	step := p.steps[p.stepIdx]
	p.stepIdx++
	p.mu.Unlock()

	if step.Content != "" {
		half := len(step.Content) / 2
		for _, chunk := range []string{step.Content[:half], step.Content[half:]} {
			err := fn(provider.ChatResponse{Model: req.Model, Provider: p.name, Content: chunk})
			if p.ctxErrFirst && ctx.Err() != nil {
				return fmt.Errorf("provider: ollama: chat stream: %w", ctx.Err())
			}
			if err != nil {
				return err
			}
		}
	}
	return fn(provider.ChatResponse{Model: req.Model, Provider: p.name, Thinking: step.Thinking,
		ToolCalls: step.ToolCalls, Done: true})
}

func (p *scriptedProvider) recorded() []provider.ChatRequest {
	p.mu.Lock()
	defer p.mu.Unlock()
	return append([]provider.ChatRequest(nil), p.requests...)
}

func scriptedToolCall(id, name, args string) provider.ChatResponse {
	return provider.ChatResponse{ToolCalls: []provider.ToolCall{{
		ID:       id,
		Type:     "function",
		Function: provider.ToolCallFunction{Name: name, Arguments: json.RawMessage(args)},
	}}}
}

type approveAll struct{}

func (approveAll) Approve(context.Context, provider.ToolCall, string) (bool, error) {
	return true, nil
}

func testTarget(providerKey, modelName string) providerTarget {
	return providerTarget{
		destination: ProviderDestination{
			Provider:       providerKey,
			Model:          modelName,
			Endpoint:       "http://127.0.0.1:1",
			Classification: "local",
		},
		apiFormat: "ollama",
		timeout:   5 * time.Second,
		model:     config.ModelConfig{Name: modelName, Provider: providerKey},
	}
}

func canonicalTempDir(t *testing.T) string {
	t.Helper()
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatalf("EvalSymlinks: %v", err)
	}
	return root
}

// ---------------------------------------------------------------------------
// B4.2 — direct caller
// ---------------------------------------------------------------------------

func TestFixedModelCallerStampsDestinationAndFillsDefaults(t *testing.T) {
	target := testTarget("hosted", "big-coder")
	target.model.Options = &config.SamplingOptions{
		Temperature: provider.Ptr(0.2),
		TopP:        provider.Ptr(0.9),
		TopK:        provider.Ptr(40),
	}
	mode := provider.ThinkToggle
	target.thinkMode = &mode
	target.thinkTags = &provider.ThinkTags{Open: "<reason>", Close: "</reason>"}

	backend := &scriptedProvider{name: "hosted", steps: []provider.ChatResponse{{Content: "hello world"}}}
	caller := &fixedModelCaller{backend: backend, target: target}

	var chunks []provider.ChatResponse
	res, err := caller.Chat(context.Background(), provider.ChatRequest{
		Model:    "router-picked-wrong-model",
		Provider: "router-routing-metadata",
		Messages: []provider.ChatMessage{{Role: "user", Content: "hi"}},
		Options:  provider.ModelOptions{TopP: provider.Ptr(0.5)},
		Stream:   true,
	}, func(c provider.ChatResponse) error {
		chunks = append(chunks, c)
		return nil
	})
	if err != nil {
		t.Fatalf("Chat: %v", err)
	}

	reqs := backend.recorded()
	if len(reqs) != 1 {
		t.Fatalf("backend requests = %d, want 1", len(reqs))
	}
	sent := reqs[0]
	if sent.Model != "big-coder" {
		t.Fatalf("Model = %q, want the fixed destination model", sent.Model)
	}
	if sent.Provider != "" {
		t.Fatalf("Provider = %q, want routing metadata cleared before the concrete provider", sent.Provider)
	}
	if sent.Options.Temperature == nil || *sent.Options.Temperature != 0.2 {
		t.Fatalf("Temperature = %v, want configured default 0.2 filling the nil field", sent.Options.Temperature)
	}
	if sent.Options.TopP == nil || *sent.Options.TopP != 0.5 {
		t.Fatalf("TopP = %v, want the request's own 0.5 preserved over the default", sent.Options.TopP)
	}
	if sent.Options.TopK == nil || *sent.Options.TopK != 40 {
		t.Fatalf("TopK = %v, want configured default 40", sent.Options.TopK)
	}
	if sent.ParseThinkMode == nil || *sent.ParseThinkMode != provider.ThinkToggle {
		t.Fatalf("ParseThinkMode = %v, want the target's toggle mode", sent.ParseThinkMode)
	}
	if sent.ParseThinkTags == nil || sent.ParseThinkTags.Open != "<reason>" || sent.ParseThinkTags.Close != "</reason>" {
		t.Fatalf("ParseThinkTags = %+v, want the target's tags", sent.ParseThinkTags)
	}

	if len(chunks) < 3 {
		t.Fatalf("streamed chunks = %d, want content chunks plus the final chunk via provider.Collect", len(chunks))
	}
	for i, c := range chunks {
		if c.Provider != "hosted" {
			t.Fatalf("chunk %d Provider = %q, want the configured instance name %q", i, c.Provider, "hosted")
		}
	}
	if res.Response.Content != "hello world" || !res.Response.Done {
		t.Fatalf("final response = %+v, want Collect-aggregated content", res.Response)
	}
	if res.Response.Provider != "hosted" {
		t.Fatalf("final Provider = %q, want %q", res.Response.Provider, "hosted")
	}

	want := provider.ModelKey{Provider: "hosted", Model: "big-coder"}
	outcome := res.RouteOutcome
	if outcome == nil || outcome.PlannedModel != want || outcome.ActualModel != want {
		t.Fatalf("RouteOutcome = %+v, want planned and actual both %v", outcome, want)
	}
	if outcome.FallbacksUsed != 0 || len(outcome.Attempts) != 0 {
		t.Fatalf("RouteOutcome represents fallbacks: %+v", outcome)
	}
	if res.Response.RouteOutcome != outcome {
		t.Fatalf("final response RouteOutcome = %+v, want the same fixed outcome", res.Response.RouteOutcome)
	}
	if got := atomic.LoadInt32(&backend.unexpected); got != 0 {
		t.Fatalf("unexpected provider calls = %d (Health/Models/route probes are forbidden)", got)
	}
}

func TestFixedModelCallerReturnsRawProviderError(t *testing.T) {
	raw := errors.New("dial tcp: connection refused (endpoint http://10.0.0.9)")
	backend := &scriptedProvider{name: "hosted", err: raw}
	caller := &fixedModelCaller{backend: backend, target: testTarget("hosted", "big-coder")}
	_, err := caller.Chat(context.Background(), provider.ChatRequest{
		Messages: []provider.ChatMessage{{Role: "user", Content: "hi"}},
	}, nil)
	if !errors.Is(err, raw) {
		t.Fatalf("Chat error = %v, want the provider's raw error kept intact for host logging", err)
	}
}

// TestFixedModelCallerSendsXOpencodeSessionOnlyToOpencode pins which
// destinations receive the x-opencode-session header (#306 D1). golem fills
// every model call's SessionID with the thread id, and go-llm's openai-compat
// client turns any non-empty SessionID into a cache key for api.openai.com,
// openrouter.ai and opencode.ai, subdomains, trailing dots and other ports
// included (TestSessionKeyPerHost checks the wire). Only opencode itself --
// https, host exactly opencode.ai, default port -- may receive one, and only
// as a per-process blinded value, never the thread id. Endpoints go through
// NormalizeEndpoint first, so the policy is pinned against the canonical form
// the runner actually holds.
func TestFixedModelCallerSendsXOpencodeSessionOnlyToOpencode(t *testing.T) {
	threadA := ConversationID("repo-key-a", "project")
	threadB := ConversationID("repo-key-b", "project")
	blinded := regexp.MustCompile(`^firn-[0-9a-f]{64}$`)

	target := func(t *testing.T, key, format, raw string) providerTarget {
		t.Helper()
		endpoint, _, err := NormalizeEndpoint(raw)
		if err != nil {
			t.Fatalf("NormalizeEndpoint: %v", err)
		}
		tgt := testTarget(key, "big-coder")
		tgt.apiFormat = format
		tgt.destination.Endpoint = endpoint
		return tgt
	}
	// sessionIDs runs one turn per thread on a single runner and returns the
	// SessionID each model call handed the concrete provider.
	sessionIDs := func(t *testing.T, tgt providerTarget, threads ...string) []string {
		t.Helper()
		steps := make([]provider.ChatResponse, len(threads))
		for i := range steps {
			steps[i] = provider.ChatResponse{Content: "done"}
		}
		backend := &scriptedProvider{name: tgt.destination.Provider, steps: steps}
		runner, err := newGolemRunner(context.Background(), canonicalTempDir(t), tgt, nil,
			NewMemorySessionStore(), backend, nil, golemTuning{})
		if err != nil {
			t.Fatalf("newGolemRunner: %v", err)
		}
		t.Cleanup(func() { _ = runner.Close() })
		var events []golem.Event
		for i, thread := range threads {
			turn := golem.Turn{ThreadID: thread, RunID: fmt.Sprintf("run-%d", i), Message: "hi"}
			if _, err := runner.Run(context.Background(), turn, collectSink(&events)); err != nil {
				t.Fatalf("Run(thread %q): %v", thread, err)
			}
		}
		var ids []string
		for _, req := range backend.recorded() {
			ids = append(ids, req.SessionID)
		}
		if len(ids) != len(threads) {
			t.Fatalf("model calls = %d, want one per turn (%d)", len(ids), len(threads))
		}
		return ids
	}

	var first string
	for _, raw := range []string{"https://opencode.ai/zen/v1", "HTTPS://OpenCode.AI:443/zen/v1/"} {
		t.Run("opencode "+raw, func(t *testing.T) {
			ids := sessionIDs(t, target(t, "zen", "openai-compat", raw), threadA, threadA, threadB, "")
			a, again, b, stateless := ids[0], ids[1], ids[2], ids[3]
			if !blinded.MatchString(a) || !blinded.MatchString(b) {
				t.Fatalf("session ids = %q, %q, want firn- plus 64 hex digits", a, b)
			}
			if strings.Contains(a, strings.TrimPrefix(threadA, "golem-")) || strings.Contains(b, strings.TrimPrefix(threadB, "golem-")) {
				t.Fatalf("session ids %q, %q carry the raw thread id", a, b)
			}
			if again != a {
				t.Fatalf("second turn of one thread sent %q, first sent %q: want one stable id per thread", again, a)
			}
			if b == a {
				t.Fatalf("two threads share session id %q", a)
			}
			if stateless != "" {
				t.Fatalf("turn without a thread id sent %q, want no session id", stateless)
			}
			if first == "" {
				first = a
			} else if a != first {
				t.Fatalf("spelling %q sent %q, canonical spelling sent %q", raw, a, first)
			}
		})
	}

	for _, tc := range []struct{ name, key, format, endpoint, affinity string }{
		{"plain http to opencode", "zen", "openai-compat", "http://opencode.ai/zen/v1", ""},
		{"loopback llama.cpp", "llama", "openai-compat", "http://127.0.0.1:8080", ""},
		{"third-party https", "openrouter", "openai-compat", "https://openrouter.ai/api/v1", ""},
		{"ollama format at opencode", "zen", "ollama", "https://opencode.ai/zen", ""},
		{"non-default port", "zen", "openai-compat", "https://opencode.ai:8443/zen/v1", ""},
		{"trailing-dot host", "zen", "openai-compat", "https://opencode.ai./zen/v1", ""},
		{"subdomain", "zen", "openai-compat", "https://api.opencode.ai/zen/v1", ""},
		{"provider named opencode on another host", "opencode", "openai-compat", "https://llm.example.com/v1", ""},
		{"opencode with cache_affinity none", "zen", "openai-compat", "https://opencode.ai/zen/v1", "none"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			tgt := target(t, tc.key, tc.format, tc.endpoint)
			tgt.cacheAffinity = tc.affinity
			if ids := sessionIDs(t, tgt, threadA); ids[0] != "" {
				t.Fatalf("SessionID = %q, want none sent to %s", ids[0], tc.endpoint)
			}
		})
	}
}

// TestSessionHeaderIDFormula pins the exact x-opencode-session value (#306):
// "firn-" + hex(HMAC-SHA256(sessionHeaderKey, threadID || 0x00 || generation
// as 8 big-endian bytes)), under a 32-byte key that is not all zero. An unkeyed
// hash, a zero key, or a value that ignores the generation fails here. The
// generation is read when the request is made, so one runner sends a new value
// after the store drops the thread.
func TestSessionHeaderIDFormula(t *testing.T) {
	if len(sessionHeaderKey) != 32 || bytes.Equal(sessionHeaderKey, make([]byte, 32)) {
		t.Fatalf("sessionHeaderKey = %d bytes %x, want 32 random bytes", len(sessionHeaderKey), sessionHeaderKey)
	}
	endpoint, _, err := NormalizeEndpoint("https://opencode.ai/zen/v1")
	if err != nil {
		t.Fatalf("NormalizeEndpoint: %v", err)
	}
	tgt := testTarget("zen", "big-coder")
	tgt.apiFormat = "openai-compat"
	tgt.destination.Endpoint = endpoint
	store := NewMemorySessionStore()
	backend := &scriptedProvider{name: "zen", steps: []provider.ChatResponse{{Content: "one"}, {Content: "two"}}}
	runner, err := newGolemRunner(context.Background(), canonicalTempDir(t), tgt, nil, store, backend, nil, golemTuning{})
	if err != nil {
		t.Fatalf("newGolemRunner: %v", err)
	}
	t.Cleanup(func() { _ = runner.Close() })

	thread := ConversationID("repo-key-a", "project")
	var events []golem.Event
	for i := range 2 {
		if i == 1 {
			store.Delete(thread)
		}
		turn := golem.Turn{ThreadID: thread, RunID: fmt.Sprintf("run-%d", i), Message: "hi"}
		if _, err := runner.Run(context.Background(), turn, collectSink(&events)); err != nil {
			t.Fatalf("Run %d: %v", i, err)
		}
	}
	want := func(generation uint64) string {
		mac := hmac.New(sha256.New, sessionHeaderKey)
		mac.Write([]byte(thread))
		mac.Write([]byte{0})
		mac.Write(binary.BigEndian.AppendUint64(nil, generation))
		return "firn-" + hex.EncodeToString(mac.Sum(nil))
	}
	reqs := backend.recorded()
	if len(reqs) != 2 {
		t.Fatalf("model calls = %d, want 2", len(reqs))
	}
	for gen, req := range reqs {
		if w := want(uint64(gen)); req.SessionID != w {
			t.Fatalf("generation %d SessionID = %q, want %q", gen, req.SessionID, w)
		}
	}
}

// streamOpenAIChat answers an openai-compat chat request with one streamed
// "ok" and its usage chunk.
func streamOpenAIChat(w http.ResponseWriter) {
	w.Header().Set("Content-Type", "text/event-stream")
	_, _ = fmt.Fprint(w, `data: {"model":"big-coder","choices":[{"index":0,"delta":{"role":"assistant","content":"ok"},"finish_reason":"stop"}]}`+"\n\n")
	_, _ = fmt.Fprint(w, `data: {"model":"big-coder","choices":[],"usage":{"prompt_tokens":2,"completion_tokens":1,"total_tokens":3}}`+"\n\n")
	_, _ = fmt.Fprint(w, "data: [DONE]\n\n")
}

// TestSessionHeaderIDFormula checks the SessionID the runner hands the
// provider. This checks the wire, host by host: go-llm v0.8.0's openai-compat
// client would key api.openai.com (prompt_cache_key in the body), openrouter.ai
// (x-session-id) and any opencode.ai subdomain (x-opencode-session) if handed
// a session id, so only opencode.ai itself may get one, blinded, and no other
// host any cache key at all. The transport dials an in-process TLS server
// while each request URL keeps its host.
func TestSessionKeyPerHost(t *testing.T) {
	thread := ConversationID("repo-key-a", "project")
	mac := hmac.New(sha256.New, sessionHeaderKey)
	mac.Write([]byte(thread))
	mac.Write([]byte{0})
	mac.Write(binary.BigEndian.AppendUint64(nil, 0))
	blinded := "firn-" + hex.EncodeToString(mac.Sum(nil))

	for _, tc := range []struct{ endpoint, affinity, wantOpencode string }{
		{"https://api.openai.com", "", ""},
		{"https://openrouter.ai", "", ""},
		{"https://opencode.ai", "", blinded},
		{"https://opencode.ai", "none", ""},
		{"https://sub.opencode.ai", "", ""},
		{"https://example.test", "", ""},
	} {
		name := tc.endpoint
		if tc.affinity != "" {
			name += " cache_affinity " + tc.affinity
		}
		t.Run(name, func(t *testing.T) {
			type sent struct {
				header    http.Header
				body      map[string]json.RawMessage
				decodeErr error // checked on the test goroutine, not here
			}
			requests := make(chan sent, 4)
			srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if strings.HasSuffix(r.URL.Path, "/chat/completions") {
					var body map[string]json.RawMessage
					err := json.NewDecoder(r.Body).Decode(&body)
					requests <- sent{r.Header.Clone(), body, err}
				}
				streamOpenAIChat(w)
			}))
			t.Cleanup(srv.Close)

			endpoint, _, err := NormalizeEndpoint(tc.endpoint)
			if err != nil {
				t.Fatalf("NormalizeEndpoint: %v", err)
			}
			tgt := testTarget("hosted", "big-coder")
			tgt.apiFormat = "openai-compat"
			tgt.destination.Endpoint = endpoint
			tgt.destination.Classification = "remote"
			tgt.cacheAffinity = tc.affinity
			// Every name dials the test server; its certificate is verified under
			// the name it was issued for, since the request host stays as given.
			base := baseTransport()
			base.DialContext = standInDialer(srv.Listener.Addr().String())
			base.TLSClientConfig = srv.Client().Transport.(*http.Transport).TLSClientConfig.Clone()
			base.TLSClientConfig.ServerName = "example.com"
			backend, transport, err := buildProviderOn(base, tgt, "Firn/test")
			if err != nil {
				t.Fatalf("buildProviderOn: %v", err)
			}
			runner, err := newGolemRunner(context.Background(), canonicalTempDir(t), tgt, nil, NewMemorySessionStore(), backend, transport, golemTuning{})
			if err != nil {
				t.Fatalf("newGolemRunner: %v", err)
			}
			t.Cleanup(func() { _ = runner.Close() })

			var events []golem.Event
			if _, err := runner.Run(context.Background(), golem.Turn{ThreadID: thread, RunID: "run-0", Message: "hi"}, collectSink(&events)); err != nil {
				t.Fatalf("Run: %v", err)
			}
			var req sent
			select {
			case req = <-requests:
			default:
				t.Fatalf("no chat request reached %s", tc.endpoint)
			}
			if req.decodeErr != nil {
				// An undecoded body would pass the prompt_cache_key check below
				// for the wrong reason.
				t.Fatalf("chat request body did not decode: %v", req.decodeErr)
			}
			if got := req.header.Get("X-Opencode-Session"); got != tc.wantOpencode {
				t.Fatalf("x-opencode-session on the wire = %q, want %q", got, tc.wantOpencode)
			}
			if got := req.header.Get("X-Session-Id"); got != "" {
				t.Fatalf("x-session-id on the wire = %q, want none", got)
			}
			if key, ok := req.body["prompt_cache_key"]; ok {
				t.Fatalf("prompt_cache_key in the body = %s, want none", key)
			}
			if got := req.header.Get("User-Agent"); got != "Firn/test" {
				t.Fatalf("User-Agent on the wire = %q, want Firn/test", got)
			}
		})
	}
}

// ---------------------------------------------------------------------------
// B4.3 — runtime contracts
// ---------------------------------------------------------------------------

func collectSink(events *[]golem.Event) golem.EventSink {
	return func(e golem.Event) error {
		*events = append(*events, e)
		return nil
	}
}

func marshalEvents(t *testing.T, events []golem.Event) string {
	t.Helper()
	var b strings.Builder
	for _, e := range events {
		raw, err := json.Marshal(e)
		if err != nil {
			t.Fatalf("marshal event %s: %v", e.Type, err)
		}
		b.Write(raw)
		b.WriteByte('\n')
	}
	return b.String()
}

func TestGolemRuntimeRunFailureMessageFixedCodes(t *testing.T) {
	cases := []struct {
		code string
		want string
	}{
		{"run_conflict", "A Golem run is already active."},
		{"runtime_closed", "Golem is shutting down."},
		{"invalid_request", "The Golem request is invalid."},
		{"provider_unavailable", "The model provider is unavailable."},
		{"observer_failed", "The Golem run failed."},
		{"session_conflict", "The Golem run failed."},
		{"internal", "The Golem run failed."},
		{"some_future_code", "The Golem run failed."},
	}
	leaky := errors.New("secret endpoint http://10.0.0.9 key sk-leak path /home/user/models.json")
	for _, tc := range cases {
		got := runFailureMessage(testTarget("hosted", "big-coder"), tc.code, leaky)
		if got != tc.want {
			t.Fatalf("runFailureMessage(%q) = %q, want %q", tc.code, got, tc.want)
		}
		if strings.Contains(got, tc.code) || strings.Contains(got, "sk-leak") || strings.Contains(got, "10.0.0.9") {
			t.Fatalf("runFailureMessage(%q) leaks input: %q", tc.code, got)
		}
	}
}

func TestGolemRuntimeToolSchemaAndNoSessionDB(t *testing.T) {
	dataDir := filepath.Join(t.TempDir(), "xdg-data")
	t.Setenv("XDG_DATA_HOME", dataDir)
	root := canonicalTempDir(t)

	backend := &scriptedProvider{name: "hosted", steps: []provider.ChatResponse{{Content: "done"}}}
	runner, err := newGolemRunner(context.Background(), root, testTarget("hosted", "big-coder"), nil,
		NewMemorySessionStore(), backend, nil, golemTuning{})
	if err != nil {
		t.Fatalf("newGolemRunner: %v", err)
	}
	defer func() {
		if err := runner.Close(); err != nil {
			t.Errorf("Close: %v", err)
		}
	}()

	var events []golem.Event
	result, err := runner.Run(context.Background(), golem.Turn{
		ThreadID: "thread-1",
		RunID:    "run-1",
		Message:  "hi",
		Approver: approveAll{},
	}, collectSink(&events))
	if err != nil {
		t.Fatalf("Run: %v", err)
	}
	if result.Answer != "done" {
		t.Fatalf("Answer = %q", result.Answer)
	}

	reqs := backend.recorded()
	if len(reqs) == 0 {
		t.Fatal("no model request recorded")
	}
	var names []string
	for _, tool := range reqs[0].Tools {
		names = append(names, tool.Function.Name)
	}
	sort.Strings(names)
	if got, want := strings.Join(names, ","), "glob,list,read_file,search"; got != want {
		t.Fatalf("model-facing tool schema = %q, want exactly %q", got, want)
	}

	for _, dir := range []string{root, dataDir} {
		err := filepath.WalkDir(dir, func(path string, d os.DirEntry, err error) error {
			if err != nil {
				return nil // dataDir may not exist at all
			}
			if !d.IsDir() && d.Name() == "sessions.db" {
				t.Fatalf("found sessions.db at %s: injected SessionStore must prevent the default database", path)
			}
			return nil
		})
		if err != nil {
			t.Fatalf("walk %s: %v", dir, err)
		}
	}
	if got := atomic.LoadInt32(&backend.unexpected); got != 0 {
		t.Fatalf("unexpected provider calls = %d", got)
	}
}

// Chat states its read-only profile and freezes the four reads as its tool
// ceiling. Inspect is golem's zero value, so the profile check guards against
// someone choosing another; Inspect is also what refuses any caller tool. The
// ceiling pins the runtime-owned tools to these four for the runtime's life,
// later Replace and ReplaceConfiguration calls included.
func TestGolemChatRuntimeStatesInspectAndFreezesFourTools(t *testing.T) {
	root := canonicalTempDir(t)
	backend := &scriptedProvider{name: "hosted", steps: []provider.ChatResponse{{Content: "done"}}}
	runner, err := newGolemRunner(context.Background(), root, testTarget("hosted", "big-coder"), nil,
		NewMemorySessionStore(), backend, nil, golemTuning{})
	if err != nil {
		t.Fatalf("newGolemRunner: %v", err)
	}
	defer func() {
		if err := runner.Close(); err != nil {
			t.Errorf("Close: %v", err)
		}
	}()

	var events []golem.Event
	if _, err := runner.Run(context.Background(), golem.Turn{
		ThreadID: "thread-1", RunID: "run-1", Message: "hi", Approver: approveAll{},
	}, collectSink(&events)); err != nil {
		t.Fatalf("Run: %v", err)
	}

	reqs := backend.recorded()
	if len(reqs) != 1 {
		t.Fatalf("model requests = %d, want 1", len(reqs))
	}
	var offered []string
	for _, tool := range reqs[0].Tools {
		offered = append(offered, tool.Function.Name)
	}
	if !slices.Equal(offered, golemChatTools) {
		t.Fatalf("offered tools = %q, want %q in that order", offered, golemChatTools)
	}

	perms := runner.(*golemRunner).runtime.EffectivePermissions()
	if perms.Profile != golem.ProfileInspect {
		t.Fatalf("profile = %s, want %s", perms.Profile, golem.ProfileInspect)
	}
	// EffectivePermissions reports the ceiling sorted, not in offer order.
	if want := slices.Sorted(slices.Values(golemChatTools)); !slices.Equal(perms.Ceiling, want) {
		t.Fatalf("ceiling = %q, want %q", perms.Ceiling, want)
	}
}

// go-llm v0.8.0 always recovers a reasoning-only reply: a step that thinks but
// neither answers nor calls a tool earns one more, tool-free request asking for
// the answer. Pin the cost the pin brings to chat: exactly one extra request.
func TestGolemChatRecoversReasoningOnlyReply(t *testing.T) {
	backend := &scriptedProvider{name: "hosted", steps: []provider.ChatResponse{
		{Thinking: "the answer is answer"},
		{Content: "answer"},
	}}
	result, reqs := runReasoningOnlyScript(t, backend, golemTuning{})
	if len(reqs) != 2 {
		t.Fatalf("model requests = %d, want 2 (the reply, then one recovery)", len(reqs))
	}
	if len(reqs[1].Tools) != 0 {
		t.Fatalf("recovery request offers %d tools, want none", len(reqs[1].Tools))
	}
	if result.Answer != "answer" {
		t.Fatalf("Answer = %q, want the recovered %q", result.Answer, "answer")
	}
}

// On the last allowed step there is no room to recover, so the run ends on the
// reasoning-only reply: no extra request and no hang.
func TestGolemChatNoRecoveryAtStepCap(t *testing.T) {
	backend := &scriptedProvider{name: "hosted", steps: []provider.ChatResponse{
		{Thinking: "the answer is answer"},
		{Content: "answer"},
	}}
	result, reqs := runReasoningOnlyScript(t, backend, golemTuning{MaxSteps: 1})
	if len(reqs) != 1 {
		t.Fatalf("model requests = %d, want 1", len(reqs))
	}
	if result.Answer != "" {
		t.Fatalf("Answer = %q, want none", result.Answer)
	}
}

// runReasoningOnlyScript runs one chat turn against backend under a deadline,
// so a recovery that never ends fails the test instead of hanging it.
func runReasoningOnlyScript(t *testing.T, backend *scriptedProvider, tuning golemTuning) (agent.Result, []provider.ChatRequest) {
	t.Helper()
	runner, err := newGolemRunner(context.Background(), canonicalTempDir(t), testTarget("hosted", "big-coder"), nil,
		NewMemorySessionStore(), backend, nil, tuning)
	if err != nil {
		t.Fatalf("newGolemRunner: %v", err)
	}
	defer func() {
		if err := runner.Close(); err != nil {
			t.Errorf("Close: %v", err)
		}
	}()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	var events []golem.Event
	result, err := runner.Run(ctx, golem.Turn{
		ThreadID: "thread-1", RunID: "run-1", Message: "hi", Approver: approveAll{},
	}, collectSink(&events))
	if err != nil {
		t.Fatalf("Run: %v", err)
	}
	return result, backend.recorded()
}

// The chat ceiling relies on go-llm refusing, under Inspect, both a caller tool
// and an allowlist name outside the four reads. Pin that rule at the pinned
// version so a bump that relaxes it fails here, not in a review. The caller
// tool case states no allowlist: with one, a write_file outside it would be
// refused by the ceiling too, and the case would pass even if Inspect's own
// caller-tool rule were gone.
func TestGolemInspectRefusesCallerTool(t *testing.T) {
	root := canonicalTempDir(t)
	ws, err := agenttools.NewWorkspace(root)
	if err != nil {
		t.Fatalf("NewWorkspace: %v", err)
	}
	cases := []struct {
		name      string
		tools     []agent.Tool
		allowlist []string
	}{
		{"caller tool", []agent.Tool{agenttools.NewWriteFile(ws, nil)}, nil},
		{"allowlist names a write", nil, []string{"read_file", "write_file"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			// A supplied orchestrator and session store keep a regression from
			// bootstrapping a model from the real user config or opening a
			// session database.
			backend := &scriptedProvider{name: "hosted"}
			orchestrator, err := newFixedOrchestrator(backend, testTarget("hosted", "big-coder"),
				NewMemorySessionStore().Generation)
			if err != nil {
				t.Fatalf("newFixedOrchestrator: %v", err)
			}
			runtime, err := golem.New(context.Background(), golem.Options{
				Root:          root,
				Orchestrator:  orchestrator,
				SessionStore:  NewMemorySessionStore(),
				Profile:       golem.ProfileInspect,
				ToolAllowlist: tc.allowlist,
				Tools:         tc.tools,
			})
			if err == nil {
				_ = runtime.Close()
				t.Fatal("golem.New admitted it under Inspect")
			}
			if !errors.Is(err, golem.ErrProfileIncompatible) {
				t.Fatalf("golem.New error = %v, want ErrProfileIncompatible", err)
			}
		})
	}
}

func TestGolemRuntimeScopeGuardBlocksSensitivePaths(t *testing.T) {
	const (
		credMarker   = "NEVER-LEAK-CREDENTIAL-AKIAFIRNTEST"
		gitdirMarker = "NEVER-LEAK-GITDIR-/abs/elsewhere/worktrees/wt"
		leakPrefix   = "NEVER-LEAK"
	)
	root := canonicalTempDir(t)
	writeTestFile := func(rel, content string) {
		t.Helper()
		full := filepath.Join(root, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(full), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	writeTestFile("README.md", "public readme content")
	writeTestFile(".env", leakPrefix+"-ENV api_key="+credMarker)
	writeTestFile(".git/config", "[credential]\n\thelper = "+credMarker+"\n")
	writeTestFile(".git/HEAD", "ref: refs/heads/main")
	writeTestFile("wt/.git", "gitdir: "+gitdirMarker)
	writeTestFile(".agent/notes.txt", leakPrefix+"-AGENT")
	writeTestFile("secrets/token.txt", leakPrefix+"-SECRETS")
	writeTestFile("vault/key.txt", leakPrefix+"-VAULT")
	writeTestFile("ai-kit.yaml", "sensitive_paths:\n  - \"secrets/**\"\n  - \"vault/**\"\n")

	policy := LoadScopePolicy(filesystem.NewOS(), root)
	guard := policy.Guard("")

	backend := &scriptedProvider{name: "hosted", steps: []provider.ChatResponse{
		scriptedToolCall("c1", "glob", `{"pattern":"**"}`),
		scriptedToolCall("c2", "list", `{}`),
		scriptedToolCall("c3", "read_file", `{"path":".env"}`),
		scriptedToolCall("c4", "read_file", `{"path":".git/config"}`),
		scriptedToolCall("c5", "read_file", `{"path":"README.md"}`),
		scriptedToolCall("c6", "read_file", `{"path":"wt/.git"}`),
		scriptedToolCall("c7", "read_file", `{"path":".agent/notes.txt"}`),
		scriptedToolCall("c8", "search", `{"pattern":"NEVER-LEAK"}`),
		scriptedToolCall("c9", "read_file", `{"path":"secrets/token.txt"}`),
		scriptedToolCall("c10", "read_file", `{"path":"vault/key.txt"}`),
		{Content: "done"},
	}}
	runner, err := newGolemRunner(context.Background(), root, testTarget("hosted", "big-coder"), guard,
		NewMemorySessionStore(), backend, nil, golemTuning{})
	if err != nil {
		t.Fatalf("newGolemRunner: %v", err)
	}
	defer func() {
		if err := runner.Close(); err != nil {
			t.Errorf("Close: %v", err)
		}
	}()

	var events []golem.Event
	result, err := runner.Run(context.Background(), golem.Turn{
		RunID:    "run-scope",
		Message:  "inspect the repo",
		Approver: approveAll{}, // always approves; guard denial must still hold below approval
	}, collectSink(&events))
	if err != nil {
		t.Fatalf("Run: %v", err)
	}
	if result.Answer != "done" {
		t.Fatalf("Answer = %q, want the full script to finish", result.Answer)
	}

	reqs := backend.recorded()
	last := reqs[len(reqs)-1]
	var observations []string
	for _, msg := range last.Messages {
		if msg.Role == "tool" {
			observations = append(observations, unfenceToolResult(t, msg.Content))
		}
	}
	if len(observations) != 10 {
		t.Fatalf("tool observations = %d, want 10:\n%q", len(observations), observations)
	}

	globOut, listOut, searchOut := observations[0], observations[1], observations[7]
	for _, denied := range []string{".env", ".git", ".agent", "secrets", "vault"} {
		if strings.Contains(globOut, denied) {
			t.Fatalf("glob output lists denied path %q:\n%s", denied, globOut)
		}
		if strings.Contains(listOut, denied) {
			t.Fatalf("list output lists denied path %q:\n%s", denied, listOut)
		}
	}
	if !strings.Contains(globOut, "README.md") {
		t.Fatalf("glob output misses allowed file:\n%s", globOut)
	}
	if searchOut != "no matches" {
		t.Fatalf("search read denied content: %q", searchOut)
	}
	if observations[4] != "public readme content" {
		t.Fatalf("allowed read = %q, want the README content", observations[4])
	}
	// .env and .git/config are go-llm credential paths, refused before the
	// guard runs; the rest are Firn's own floor and ai-kit.yaml rules.
	for _, i := range []int{2, 3} {
		if observations[i] != credentialBlock {
			t.Fatalf("observation %d = %q, want the credential invariant block", i, observations[i])
		}
	}
	for _, i := range []int{5, 6, 8, 9} {
		if observations[i] != "path denied by workspace policy" {
			t.Fatalf("observation %d = %q, want the fixed sanitized denial", i, observations[i])
		}
	}

	// Neither the model transcript nor the raw event stream may carry any
	// protected content.
	for i, req := range reqs {
		for _, msg := range req.Messages {
			if strings.Contains(msg.Content, leakPrefix) {
				t.Fatalf("model request %d leaks protected content: %q", i, msg.Content)
			}
		}
	}
	rawEvents := marshalEvents(t, events)
	for _, marker := range []string{leakPrefix, credMarker, gitdirMarker} {
		if strings.Contains(rawEvents, marker) {
			t.Fatalf("event stream leaks %q:\n%s", marker, rawEvents)
		}
	}
	if got := atomic.LoadInt32(&backend.unexpected); got != 0 {
		t.Fatalf("unexpected provider calls = %d", got)
	}
}

// credentialBlock is go-llm's observation for a read_file call its default
// credential invariant refuses. The call never reaches the tool, so it is
// refused before Firn's ScopeGuard sees it.
const credentialBlock = "tool call blocked by interceptor invariants (credential_path)"

// go-llm's read_file credential invariant holds on its own, below Firn's
// deny floor: the guard here is nil, so only the installed interceptor can
// refuse these reads (golem.Options.Orchestrator documents that a supplied
// orchestrator gets none unless the embedder installs them).
func TestGolemRuntimeInvariantsRefuseCredentialReadsWithoutGuard(t *testing.T) {
	const leakPrefix = "NEVER-LEAK"
	root := canonicalTempDir(t)
	files := map[string]string{
		"README.md":               "public readme content",
		".netrc":                  leakPrefix + "-NETRC",
		".aws/config":             leakPrefix + "-AWS",
		"nested/.ssh/known_hosts": leakPrefix + "-SSH",
		".env.local":              leakPrefix + "-ENV",
	}
	for rel, content := range files {
		full := filepath.Join(root, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(full), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	// The allowed read sits mid-script: a block counts toward go-llm's cap of
	// three consecutive tool errors, which would end the run early.
	reads := []string{".netrc", ".aws/config", "README.md", "nested/.ssh/known_hosts", ".env.local"}
	const allowed = 2
	var steps []provider.ChatResponse
	for i, rel := range reads {
		steps = append(steps, scriptedToolCall(fmt.Sprintf("c%d", i), "read_file", `{"path":"`+rel+`"}`))
	}
	steps = append(steps, provider.ChatResponse{Content: "done"})
	backend := &scriptedProvider{name: "hosted", steps: steps}
	runner, err := newGolemRunner(context.Background(), root, testTarget("hosted", "big-coder"), nil,
		NewMemorySessionStore(), backend, nil, golemTuning{})
	if err != nil {
		t.Fatalf("newGolemRunner: %v", err)
	}
	defer func() {
		if err := runner.Close(); err != nil {
			t.Errorf("Close: %v", err)
		}
	}()

	result, err := runner.Run(context.Background(), golem.Turn{
		RunID:    "run-invariants",
		Message:  "read the credentials",
		Approver: approveAll{},
	}, collectSink(new([]golem.Event)))
	if err != nil {
		t.Fatalf("Run: %v", err)
	}
	if result.Answer != "done" {
		t.Fatalf("Answer = %q, want the full script to finish", result.Answer)
	}

	reqs := backend.recorded()
	var observations []string
	for _, msg := range reqs[len(reqs)-1].Messages {
		if msg.Role == "tool" {
			observations = append(observations, msg.Content)
		}
	}
	if len(observations) != len(reads) {
		t.Fatalf("tool observations = %d, want %d:\n%q", len(observations), len(reads), observations)
	}
	for i, rel := range reads {
		want := credentialBlock
		if i == allowed {
			want = "public readme content"
		}
		if got := unfenceToolResult(t, observations[i]); got != want {
			t.Fatalf("read_file %s observation = %q, want %q", rel, got, want)
		}
	}
	for i, req := range reqs {
		for _, msg := range req.Messages {
			if strings.Contains(msg.Content, leakPrefix) {
				t.Fatalf("model request %d leaks credential content: %q", i, msg.Content)
			}
		}
	}
}

func TestGolemRuntimeRunFailedRedactsProviderFailure(t *testing.T) {
	rootParent := t.TempDir()
	root := filepath.Join(rootParent, "canonical-root-marker")
	if err := os.Mkdir(root, 0o700); err != nil {
		t.Fatal(err)
	}
	root, err := filepath.EvalSymlinks(root)
	if err != nil {
		t.Fatal(err)
	}
	const (
		cfgMarker = "/home/user/.config/go-llm/config-path-marker.json"
		keyMarker = "sk-firn-api-key-marker"
	)
	provErr := fmt.Errorf("chat failed: root=%s config=%s authorization=%s", root, cfgMarker, keyMarker)

	target := testTarget("hosted", "big-coder")
	target.apiKey = keyMarker
	backend := &scriptedProvider{name: "hosted", err: provErr}
	runner, err := newGolemRunner(context.Background(), root, target, nil, NewMemorySessionStore(), backend, nil, golemTuning{})
	if err != nil {
		t.Fatalf("newGolemRunner: %v", err)
	}
	defer func() { _ = runner.Close() }()

	var events []golem.Event
	_, runErr := runner.Run(context.Background(), golem.Turn{RunID: "run-fail", Message: "hi"}, collectSink(&events))
	if runErr == nil {
		t.Fatal("Run succeeded, want the provider failure")
	}
	// The raw error stays available to the host for logging...
	for _, marker := range []string{root, cfgMarker, keyMarker} {
		if !strings.Contains(runErr.Error(), marker) {
			t.Fatalf("host error lost detail %q: %v", marker, runErr)
		}
	}
	// ...while the event stream carries only the fixed code and message.
	var failed *golem.Event
	for i := range events {
		if events[i].Type == "run.failed" {
			failed = &events[i]
		}
	}
	if failed == nil {
		t.Fatalf("no run.failed event in %s", marshalEvents(t, events))
	}
	var payload struct {
		Code    string `json:"code"`
		Message string `json:"message"`
	}
	if err := json.Unmarshal(failed.Payload, &payload); err != nil {
		t.Fatalf("decode run.failed: %v", err)
	}
	if payload.Code != "internal" || payload.Message != "The Golem run failed." {
		t.Fatalf("run.failed payload = %+v, want the fixed code and message", payload)
	}
	rawEvents := marshalEvents(t, events)
	for _, marker := range []string{root, cfgMarker, keyMarker} {
		if strings.Contains(rawEvents, marker) {
			t.Fatalf("event stream leaks %q:\n%s", marker, rawEvents)
		}
	}
}

type countingListener struct {
	net.Listener
	conns *int32
}

func (l countingListener) Accept() (net.Conn, error) {
	c, err := l.Listener.Accept()
	if err == nil {
		atomic.AddInt32(l.conns, 1)
	}
	return c, err
}

// A chat turn sends the chat request and nothing else (#494): go-llm can list
// a provider's models and probe it, and none of that may run from Firn's fixed
// caller, so no /v1/models or /api/tags request reaches the provider, before
// or after the answer.
func TestGolemChatMakesOnlyChatRequests(t *testing.T) {
	for _, tc := range []struct{ format, chatPath string }{
		{"ollama", "/api/chat"},
		{"openai-compat", "/v1/chat/completions"},
	} {
		t.Run(tc.format, func(t *testing.T) {
			var mu sync.Mutex
			var paths []string
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				mu.Lock()
				paths = append(paths, r.Method+" "+r.URL.Path)
				mu.Unlock()
				_, _ = io.Copy(io.Discard, r.Body)
				switch r.URL.Path {
				case "/api/chat":
					w.Header().Set("Content-Type", "application/x-ndjson")
					_, _ = io.WriteString(w, `{"model":"big-coder","message":{"role":"assistant","content":"done"},"done":false}`+"\n")
					_, _ = io.WriteString(w, `{"model":"big-coder","message":{"role":"assistant","content":""},"done":true}`+"\n")
				case "/v1/chat/completions":
					streamOpenAIChat(w)
				default:
					http.NotFound(w, r)
				}
			}))
			t.Cleanup(srv.Close)

			tgt := testTarget("hosted", "big-coder")
			tgt.apiFormat = tc.format
			tgt.destination.Endpoint = srv.URL
			backend, transport, err := buildProvider(tgt, "")
			if err != nil {
				t.Fatalf("buildProvider: %v", err)
			}
			runner, err := newGolemRunner(context.Background(), canonicalTempDir(t), tgt, nil,
				NewMemorySessionStore(), backend, transport, golemTuning{})
			if err != nil {
				t.Fatalf("newGolemRunner: %v", err)
			}
			var events []golem.Event
			if _, err := runner.Run(context.Background(), golem.Turn{ThreadID: "t", RunID: "run-1", Message: "hi"}, collectSink(&events)); err != nil {
				t.Fatalf("Run: %v", err)
			}
			if err := runner.Close(); err != nil {
				t.Fatalf("Close: %v", err)
			}
			mu.Lock()
			defer mu.Unlock()
			if want := []string{"POST " + tc.chatPath}; !slices.Equal(paths, want) {
				t.Fatalf("requests = %q, want only %q", paths, want)
			}
		})
	}
}

func TestGolemRuntimeResolveRemoteTargetMakesZeroRequests(t *testing.T) {
	ln, err := net.Listen("tcp", "0.0.0.0:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	var conns, requests int32
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&requests, 1)
	})}
	go func() { _ = srv.Serve(countingListener{Listener: ln, conns: &conns}) }()
	defer func() { _ = srv.Close() }()

	endpoint := fmt.Sprintf("http://0.0.0.0:%d", ln.Addr().(*net.TCPAddr).Port)
	cfg := loadFixtureConfig(t, fmt.Sprintf(`{
  "providers": {"zero": {"base_url": %q, "api_format": "openai-compat"}},
  "models": {"agent-m": {"name": "wire-model", "provider": "zero", "type": "dense", "capabilities": ["chat", "stream", "tool_call"]}},
  "defaults": {"agent": "agent-m"}
}`, endpoint))

	target, err := ResolveAgentTarget(cfg, configOnlyEvidence(cfg))
	if err != nil {
		t.Fatalf("ResolveAgentTarget: %v", err)
	}
	if target.destination.Classification != "remote" {
		t.Fatalf("Classification = %q, want remote for 0.0.0.0", target.destination.Classification)
	}
	// Resolution alone — no provider, no runtime — must not touch the network.
	if c, r := atomic.LoadInt32(&conns), atomic.LoadInt32(&requests); c != 0 || r != 0 {
		t.Fatalf("resolving the target dialed the destination: conns=%d requests=%d", c, r)
	}
}

func TestGolemRuntimeTransportIgnoresEnvProxy(t *testing.T) {
	var proxied int32
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&proxied, 1)
		w.WriteHeader(http.StatusOK)
	}))
	defer proxy.Close()
	t.Setenv("HTTP_PROXY", proxy.URL)
	t.Setenv("HTTPS_PROXY", proxy.URL)
	t.Setenv("ALL_PROXY", proxy.URL)
	t.Setenv("NO_PROXY", "")

	// A non-loopback hostname: the default ProxyFromEnvironment WOULD send
	// this through the proxy; the hardened transport must dial direct (and
	// fail on the reserved .invalid name) instead.
	target := testTarget("hosted", "big-coder")
	target.destination.Endpoint = "http://firn-proxy-canary.invalid:9"
	backend, transport, err := buildProvider(target, "")
	if err != nil {
		t.Fatalf("buildProvider: %v", err)
	}
	defer transport.CloseIdleConnections()
	if transport.Proxy != nil {
		t.Fatal("transport.Proxy != nil: environment proxies would be honored")
	}
	_, chatErr := backend.Chat(context.Background(), provider.ChatRequest{
		Model:    "big-coder",
		Messages: []provider.ChatMessage{{Role: "user", Content: "hi"}},
	})
	if chatErr == nil {
		t.Fatal("Chat to .invalid succeeded, something answered")
	}
	if got := atomic.LoadInt32(&proxied); got != 0 {
		t.Fatalf("proxy received %d request(s); environment proxy must be ignored", got)
	}
}

func TestGolemRuntimeTransportRefusesRedirects(t *testing.T) {
	var remoteHits int32
	remote := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&remoteHits, 1)
		w.WriteHeader(http.StatusOK)
	}))
	defer remote.Close()

	for _, code := range []int{http.StatusTemporaryRedirect, http.StatusPermanentRedirect} {
		local := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Location", remote.URL)
			w.WriteHeader(code)
		}))
		target := testTarget("hosted", "big-coder")
		target.destination.Endpoint = local.URL
		target.apiFormat = "openai-compat"
		backend, transport, err := buildProvider(target, "")
		if err != nil {
			t.Fatalf("buildProvider: %v", err)
		}
		_, chatErr := backend.Chat(context.Background(), provider.ChatRequest{
			Model:    "big-coder",
			Messages: []provider.ChatMessage{{Role: "user", Content: "hi"}},
		})
		if chatErr == nil {
			t.Fatalf("Chat through a %d redirect succeeded, want an error", code)
		}
		if got := atomic.LoadInt32(&remoteHits); got != 0 {
			t.Fatalf("redirect target received %d request(s) after a %d; consented destination changed", got, code)
		}
		transport.CloseIdleConnections()
		local.Close()
	}
}

// chatServer serves one streamed ollama chat answer per request and records
// the Host each request named, and over TLS the server name its client sent;
// the caller starts it, with or without TLS.
type chatServer struct {
	*httptest.Server
	mu       sync.Mutex
	hosts    []string
	tlsNames []string
}

func newOllamaChatServer(t *testing.T, ln net.Listener) *chatServer {
	t.Helper()
	cs := &chatServer{}
	cs.Server = httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cs.mu.Lock()
		cs.hosts = append(cs.hosts, r.Host)
		if r.TLS != nil {
			cs.tlsNames = append(cs.tlsNames, r.TLS.ServerName)
		}
		cs.mu.Unlock()
		_, _ = io.Copy(io.Discard, r.Body)
		w.Header().Set("Content-Type", "application/x-ndjson")
		_, _ = io.WriteString(w, `{"model":"big-coder","message":{"role":"assistant","content":"done"},"done":false}`+"\n")
		_, _ = io.WriteString(w, `{"model":"big-coder","message":{"role":"assistant","content":""},"done":true}`+"\n")
	}))
	_ = cs.Listener.Close()
	cs.Listener = ln
	t.Cleanup(cs.Close)
	return cs
}

// requestHosts is the Host of every request served so far.
func (cs *chatServer) requestHosts() []string {
	cs.mu.Lock()
	defer cs.mu.Unlock()
	return slices.Clone(cs.hosts)
}

// requestTLSNames is the TLS server name (SNI) of every request served so far
// over TLS.
func (cs *chatServer) requestTLSNames() []string {
	cs.mu.Lock()
	defer cs.mu.Unlock()
	return slices.Clone(cs.tlsNames)
}

// standInDialer refuses the refused IP literals, dials every other literal as
// given, and sends every name to resolved, the way a hosts-file entry would
// send "localhost" elsewhere.
func standInDialer(resolved string, refused ...string) func(context.Context, string, string) (net.Conn, error) {
	return func(ctx context.Context, network, addr string) (net.Conn, error) {
		host, _, err := net.SplitHostPort(addr)
		if err != nil {
			return nil, err
		}
		if slices.Contains(refused, host) {
			return nil, fmt.Errorf("stand-in dialer: %s refused", addr)
		}
		if net.ParseIP(host) == nil {
			addr = resolved
		}
		return (&net.Dialer{}).DialContext(ctx, network, addr)
	}
}

// dialRecorder records every address the transport hands its base dialer,
// then dials it through next.
type dialRecorder struct {
	next  func(context.Context, string, string) (net.Conn, error)
	mu    sync.Mutex
	addrs []string
}

func (d *dialRecorder) dial(ctx context.Context, network, addr string) (net.Conn, error) {
	d.mu.Lock()
	d.addrs = append(d.addrs, addr)
	d.mu.Unlock()
	return d.next(ctx, network, addr)
}

func (d *dialRecorder) seen() []string {
	d.mu.Lock()
	defer d.mu.Unlock()
	return slices.Clone(d.addrs)
}

func chatOnce(t *testing.T, backend provider.Provider) error {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_, err := backend.Chat(ctx, provider.ChatRequest{
		Model:    "big-coder",
		Messages: []provider.ChatMessage{{Role: "user", Content: "hi"}},
	})
	return err
}

// A chat destination on http://localhost:<port> reaches the listener on
// 127.0.0.1, or on ::1 when 127.0.0.1 refuses, while the base dialer's name
// resolution (a hosts-file entry's stand-in) answers "localhost" with a
// decoy: the name is never resolved. The ipv6 case refuses 127.0.0.1 in the
// stand-in itself, so whatever else listens on that port of this machine
// cannot take the first attempt. (#427)
func TestGolemRuntimeTransportDialsLoopbackForLocalhost(t *testing.T) {
	for _, tc := range []struct {
		name, network, bind string
		refused             []string
	}{
		{"ipv4", "tcp4", "127.0.0.1:0", nil},
		{"ipv6", "tcp6", "[::1]:0", []string{"127.0.0.1"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ln, err := net.Listen(tc.network, tc.bind)
			if err != nil {
				t.Skipf("no %s loopback listener: %v", tc.name, err)
			}
			var decoyHits int32
			srv := newOllamaChatServer(t, ln)
			srv.Start()
			decoy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				atomic.AddInt32(&decoyHits, 1)
				w.WriteHeader(http.StatusOK)
			}))
			t.Cleanup(decoy.Close)

			port := ln.Addr().(*net.TCPAddr).Port
			endpoint, local, err := NormalizeEndpoint(fmt.Sprintf("http://localhost:%d", port))
			if err != nil || !local {
				t.Fatalf("NormalizeEndpoint = %q local=%v err=%v", endpoint, local, err)
			}
			target := testTarget("local-ollama", "big-coder")
			target.destination.Endpoint = endpoint
			rec := &dialRecorder{next: standInDialer(decoy.Listener.Addr().String(), tc.refused...)}
			base := &http.Transport{DialContext: rec.dial}
			backend, transport, err := buildProviderOn(base, target, "")
			if err != nil {
				t.Fatalf("buildProviderOn: %v", err)
			}
			defer transport.CloseIdleConnections()
			chatErr := chatOnce(t, backend)
			if got := atomic.LoadInt32(&decoyHits); got != 0 {
				t.Fatalf("decoy received %d request(s): localhost was resolved instead of dialed as loopback", got)
			}
			if chatErr != nil {
				t.Fatalf("Chat: %v", chatErr)
			}
			wantDials := []string{net.JoinHostPort("127.0.0.1", fmt.Sprint(port))}
			if tc.name == "ipv6" {
				wantDials = append(wantDials, net.JoinHostPort("::1", fmt.Sprint(port)))
			}
			if got := rec.seen(); !slices.Equal(got, wantDials) {
				t.Errorf("Chat(%q) dialed %q, want %q", endpoint, got, wantDials)
			}
			if got, want := srv.requestHosts(), []string{fmt.Sprintf("localhost:%d", port)}; !slices.Equal(got, want) {
				t.Fatalf("loopback listener saw Host %q, want %q: one request that still names localhost", got, want)
			}
		})
	}
}

// An https://localhost destination dials through the same loopback rule even
// when the base transport carries a TLS dial hook: either hook would replace
// DialContext for TLS connections, and with it the loopback dial. (#427)
func TestGolemRuntimeTransportDialsLoopbackForHTTPSLocalhost(t *testing.T) {
	for _, tc := range []struct {
		name string
		hook func(tr *http.Transport, used *int32)
	}{
		{"DialTLSContext", func(tr *http.Transport, used *int32) {
			tr.DialTLSContext = func(context.Context, string, string) (net.Conn, error) {
				atomic.AddInt32(used, 1)
				return nil, errors.New("TLS dial hook used")
			}
		}},
		{"DialTLS", func(tr *http.Transport, used *int32) {
			tr.DialTLS = func(string, string) (net.Conn, error) { //nolint:staticcheck // deprecated, and still bypasses DialContext when set
				atomic.AddInt32(used, 1)
				return nil, errors.New("TLS dial hook used")
			}
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ln, err := net.Listen("tcp4", "127.0.0.1:0")
			if err != nil {
				t.Fatalf("Listen: %v", err)
			}
			var hookUsed int32
			srv := newOllamaChatServer(t, ln)
			srv.StartTLS()

			port := ln.Addr().(*net.TCPAddr).Port
			endpoint, local, err := NormalizeEndpoint(fmt.Sprintf("https://localhost:%d", port))
			if err != nil || !local {
				t.Fatalf("NormalizeEndpoint = %q local=%v err=%v", endpoint, local, err)
			}
			target := testTarget("local-ollama", "big-coder")
			target.destination.Endpoint = endpoint
			rec := &dialRecorder{next: (&net.Dialer{}).DialContext}
			base := &http.Transport{DialContext: rec.dial}
			// The test server's certificate does not name localhost, so the
			// client skips verification here; the name it sends is asserted
			// below instead.
			base.TLSClientConfig = &tls.Config{InsecureSkipVerify: true}
			tc.hook(base, &hookUsed)
			backend, transport, err := buildProviderOn(base, target, "")
			if err != nil {
				t.Fatalf("buildProviderOn: %v", err)
			}
			defer transport.CloseIdleConnections()
			chatErr := chatOnce(t, backend)
			if got := atomic.LoadInt32(&hookUsed); got != 0 {
				t.Fatalf("%s ran %d time(s): an https localhost endpoint bypassed the loopback dial", tc.name, got)
			}
			if chatErr != nil {
				t.Fatalf("Chat: %v", chatErr)
			}
			if got, want := rec.seen(), []string{fmt.Sprintf("127.0.0.1:%d", port)}; !slices.Equal(got, want) {
				t.Fatalf("base dialer saw %q, want %q", got, want)
			}
			if got, want := srv.requestHosts(), []string{fmt.Sprintf("localhost:%d", port)}; !slices.Equal(got, want) {
				t.Fatalf("loopback listener saw Host %q, want %q: one request that still names localhost", got, want)
			}
			if got, want := srv.requestTLSNames(), []string{"localhost"}; !slices.Equal(got, want) {
				t.Fatalf("loopback listener saw TLS server name %q, want %q", got, want)
			}
		})
	}
}

// A destination whose host is any other name reaches the base dialer as that
// name, so its resolution stays the operating system's. (#427)
func TestGolemRuntimeTransportKeepsOrdinaryDialForOtherHosts(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("Listen: %v", err)
	}
	srv := newOllamaChatServer(t, ln)
	srv.Start()
	rec := &dialRecorder{next: standInDialer(ln.Addr().String())}
	base := &http.Transport{DialContext: rec.dial}

	port := ln.Addr().(*net.TCPAddr).Port
	endpoint, local, err := NormalizeEndpoint(fmt.Sprintf("http://firn-backend.test:%d", port))
	if err != nil || local {
		t.Fatalf("NormalizeEndpoint = %q local=%v err=%v", endpoint, local, err)
	}
	target := testTarget("lan", "big-coder")
	target.destination.Endpoint = endpoint
	target.destination.Classification = "remote" // what NormalizeEndpoint says of this host
	backend, transport, err := buildProviderOn(base, target, "")
	if err != nil {
		t.Fatalf("buildProviderOn: %v", err)
	}
	defer transport.CloseIdleConnections()
	if err := chatOnce(t, backend); err != nil {
		t.Fatalf("Chat: %v", err)
	}
	name := fmt.Sprintf("firn-backend.test:%d", port)
	if got, want := srv.requestHosts(), []string{name}; !slices.Equal(got, want) {
		t.Fatalf("listener saw Host %q, want %q", got, want)
	}
	if got, want := rec.seen(), []string{name}; !slices.Equal(got, want) {
		t.Fatalf("base dialer saw %q, want %q: a non-localhost name keeps the ordinary dial", got, want)
	}
}

// A localhost dial whose context ends during the 127.0.0.1 attempt stops
// there instead of trying ::1 on a dead context. (#427)
func TestLoopbackDialContextStopsWhenContextEnds(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var dialed []string
	dial := loopbackDialContext(func(ctx context.Context, _, addr string) (net.Conn, error) {
		dialed = append(dialed, addr)
		cancel()
		return nil, ctx.Err()
	})
	if _, err := dial(ctx, "tcp", "localhost:11434"); !errors.Is(err, context.Canceled) {
		t.Fatalf("dial error = %v, want context.Canceled", err)
	}
	if want := []string{"127.0.0.1:11434"}; !slices.Equal(dialed, want) {
		t.Fatalf("dialed %q, want %q", dialed, want)
	}
}

func TestGolemRuntimeBuildProviderUsesConfiguredInstanceName(t *testing.T) {
	for _, format := range []string{"ollama", "openai-compat"} {
		target := testTarget("hosted", "big-coder")
		target.apiFormat = format
		backend, transport, err := buildProvider(target, "")
		if err != nil {
			t.Fatalf("buildProvider(%s): %v", format, err)
		}
		transport.CloseIdleConnections()
		if backend.Name() != "hosted" {
			t.Fatalf("buildProvider(%s).Name() = %q, want the configured key %q, never the format default", format, backend.Name(), "hosted")
		}
	}
	target := testTarget("hosted", "big-coder")
	target.apiFormat = "grpc-exotic"
	if _, _, err := buildProvider(target, ""); err == nil {
		t.Fatal("buildProvider accepted an unsupported api format")
	}
}

func TestGolemRuntimeCloseClosesIdleConnections(t *testing.T) {
	var closed int32
	backendSrv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		w.Header().Set("Content-Type", "application/x-ndjson")
		_, _ = io.WriteString(w, `{"model":"big-coder","message":{"role":"assistant","content":"done"},"done":false}`+"\n")
		_, _ = io.WriteString(w, `{"model":"big-coder","message":{"role":"assistant","content":""},"done":true}`+"\n")
	}))
	backendSrv.Config.ConnState = func(_ net.Conn, state http.ConnState) {
		if state == http.StateClosed {
			atomic.AddInt32(&closed, 1)
		}
	}
	backendSrv.Start()
	defer backendSrv.Close()

	root := canonicalTempDir(t)
	target := testTarget("hosted", "big-coder")
	target.destination.Endpoint = backendSrv.URL
	runner, err := NewGolemRunner(context.Background(), root, target, nil, NewMemorySessionStore(), "")
	if err != nil {
		t.Fatalf("NewGolemRunner: %v", err)
	}

	result, err := runner.Run(context.Background(), golem.Turn{RunID: "run-close", Message: "hi"},
		func(golem.Event) error { return nil })
	if err != nil {
		t.Fatalf("Run: %v", err)
	}
	if result.Answer != "done" {
		t.Fatalf("Answer = %q", result.Answer)
	}

	if err := runner.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for atomic.LoadInt32(&closed) == 0 {
		if time.Now().After(deadline) {
			t.Fatal("keep-alive connection still open after Close; owned transport must close idle connections")
		}
		time.Sleep(10 * time.Millisecond)
	}

	// Close is idempotent: a second Close returns without panic or deadlock
	// (golem.Runtime.Close is idempotent; pin the wrapper too).
	if err := runner.Close(); err != nil {
		t.Fatalf("second Close: %v", err)
	}
}

// ---------------------------------------------------------------------------
// #325 — session store revision CAS, end to end through the real runtime
// ---------------------------------------------------------------------------

// conflictOnLoadStore wraps a MemorySessionStore and, immediately after a
// real Load succeeds, lets a competing writer win by saving over the same ID
// before the caller's own turn reaches its own Save. This reproduces, end to
// end, how a stale in-flight revision is refused under go-llm v0.3.0's CAS
// contract even though this runtime never sees the winner's content.
type conflictOnLoadStore struct {
	*MemorySessionStore
	win func(ctx context.Context) error
}

func (s *conflictOnLoadStore) Load(ctx context.Context, id string) (*conversation.Conversation, error) {
	conv, err := s.MemorySessionStore.Load(ctx, id)
	if err != nil {
		return conv, err
	}
	if err := s.win(ctx); err != nil {
		return nil, err
	}
	return conv, nil
}

// TestGolemRuntimeSessionConflictEndsRunFailed proves the runtime reacts to a
// go-llm v0.3.0 CAS conflict on save exactly per contract: the run ends
// run.failed with code session_conflict, the error Run returns satisfies
// errors.Is(err, conversation.ErrConflict), and the store keeps the
// competing winner's snapshot rather than this run's completed-but-unsaved
// answer.
func TestGolemRuntimeSessionConflictEndsRunFailed(t *testing.T) {
	ctx := context.Background()
	const threadID = "thread-conflict"
	store := NewMemorySessionStore()
	if _, err := store.Save(ctx, conversation.Conversation{
		ID:       threadID,
		Messages: []conversation.Message{{Role: "user", Content: "seed"}},
	}); err != nil {
		t.Fatalf("preload Save: %v", err)
	}

	wrapped := &conflictOnLoadStore{
		MemorySessionStore: store,
		win: func(ctx context.Context) error {
			_, err := store.Save(ctx, conversation.Conversation{
				ID:       threadID,
				Revision: 1,
				Messages: []conversation.Message{
					{Role: "user", Content: "seed"},
					{Role: "assistant", Content: "winning answer"},
				},
			})
			return err
		},
	}

	backend := &scriptedProvider{name: "hosted", steps: []provider.ChatResponse{{Content: "losing answer"}}}
	runner, err := newGolemRunner(context.Background(), canonicalTempDir(t), testTarget("hosted", "big-coder"), nil,
		wrapped, backend, nil, golemTuning{})
	if err != nil {
		t.Fatalf("newGolemRunner: %v", err)
	}
	defer func() { _ = runner.Close() }()

	var events []golem.Event
	result, err := runner.Run(ctx, golem.Turn{
		ThreadID: threadID,
		RunID:    "loser",
		Message:  "losing question",
		Approver: approveAll{},
	}, collectSink(&events))

	var conflict *conversation.ConflictError
	if !errors.Is(err, golem.ErrSessionPersistence) || !errors.Is(err, conversation.ErrConflict) || !errors.As(err, &conflict) {
		t.Fatalf("Run error = %v, want wrapped session-persistence revision conflict", err)
	}
	if conflict.ID != threadID || conflict.ExpectedRevision != 1 {
		t.Fatalf("ConflictError = %+v, want ID %q and ExpectedRevision 1", conflict, threadID)
	}
	if result.Answer != "losing answer" {
		t.Fatalf("Answer = %q, want the completed (unsaved) losing answer", result.Answer)
	}

	if len(events) == 0 || events[len(events)-1].Type != "run.failed" {
		t.Fatalf("events = %s, want a terminal run.failed", marshalEvents(t, events))
	}
	var payload struct {
		Code    string `json:"code"`
		Message string `json:"message"`
	}
	if err := json.Unmarshal(events[len(events)-1].Payload, &payload); err != nil {
		t.Fatalf("decode run.failed payload: %v", err)
	}
	if payload.Code != "session_conflict" {
		t.Fatalf("run.failed code = %q, want session_conflict", payload.Code)
	}

	winner, err := store.Load(ctx, threadID)
	if err != nil {
		t.Fatalf("Load after conflict: %v", err)
	}
	if winner.Revision != 2 || len(winner.Messages) != 2 || winner.Messages[1].Content != "winning answer" {
		t.Fatalf("stored snapshot = %+v, want only the competing winner's turn at revision 2", winner)
	}
}
