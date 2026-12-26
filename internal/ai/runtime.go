package ai

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/kstruzzieri/go-llm/agent"
	"github.com/kstruzzieri/go-llm/agent/interceptor"
	agenttools "github.com/kstruzzieri/go-llm/agent/tools"
	"github.com/kstruzzieri/go-llm/golem"
	"github.com/kstruzzieri/go-llm/ollama"
	"github.com/kstruzzieri/go-llm/provider"
	"github.com/kstruzzieri/go-llm/provider/openaicompat"
)

// Runner is the narrow runtime surface B5's service drives.
type Runner interface {
	Run(context.Context, golem.Turn, golem.EventSink) (agent.Result, error)
	Cancel(string) bool
	Close() error
}

// sessionStore is the golem.SessionStore a runner persists through, plus the
// per-conversation reset generation its opencode session header mixes in
// (sessionHeaderID). MemorySessionStore is the production store.
type sessionStore interface {
	golem.SessionStore
	Generation(threadID string) uint64
}

// golemRunner owns one golem.Runtime and the HTTP transport its single
// concrete provider dials through.
type golemRunner struct {
	runtime   *golem.Runtime
	transport *http.Transport
}

// NewGolemRunner builds the direct one-provider Golem runtime rooted at root.
// userAgent is the HTTP identity an openai-compat provider sends; empty keeps
// go-llm's default.
//
// root and guard must describe the same workspace: the caller passes the
// identity layer's canonical ToolRoot (already EvalSymlinks'd, so golem's own
// root canonicalization is a fixed point) together with
// ScopePolicy.Guard(WorkspaceRel), where WorkspaceRel is the repo-relative
// slash path of that workspace. If a workspace subdir were a symlink whose
// resolution escaped the lexical join repoRoot/WorkspaceRel, B1's Resolve
// already rejected it, so the guard's prefix mapping and the runtime's
// resolved Root cannot diverge here.
func NewGolemRunner(
	ctx context.Context,
	root string,
	target providerTarget,
	guard agenttools.ScopeGuard,
	sessions sessionStore,
	userAgent string,
) (Runner, error) {
	backend, transport, err := buildProvider(target, userAgent)
	if err != nil {
		return nil, err
	}
	// The zero tuning is production: 16 steps from go-llm, and an input budget
	// derived from the model's declared context window. See golemTuning.
	return newGolemRunner(ctx, root, target, guard, sessions, backend, transport, golemTuning{})
}

const (
	// maxAssumedWindow is the largest context window this host acts on, whatever
	// a model declares. Two reasons it is not simply the declared number:
	// filling a 256k window costs a local server minutes of prompt processing
	// per step for no measured benefit (no probed repo question needed more than
	// ~16k of input), and a declared window is unverified config -- it describes
	// the model, not the server actually in front of it. llama-server is
	// commonly started with -c 32768, so treating a declared 256k as 32k keeps
	// the budget inside what such a server really offers.
	maxAssumedWindow = 32768

	// replyHeadroomDivisor reserves one part in N of the declared window for the
	// model's own reply. The window is TOTAL capacity, shared by the prompt and
	// the answer, so budgeting the whole of it for input leaves the model no
	// room to respond.
	replyHeadroomDivisor = 4
)

// deriveInputCeiling turns a model's declared context window into a per-turn
// input budget: clamp the window to maxAssumedWindow, then hold back
// replyHeadroomDivisor's share of what remains for the answer.
//
// The order matters. Reserving first and clamping second would let a large
// declared window come out at exactly maxAssumedWindow, which is the whole
// context of a server started with -c 32768 -- an input budget with no room
// left to reply.
//
// It returns 0 -- deferring to go-llm's own default rather than inventing a
// number -- for an undeclared or negative window, and for a window so small that
// the reserve rounds away to nothing. That last case is the point: rather than
// return a budget whose headroom guarantee it cannot actually honor, it declines
// to answer at all.
func deriveInputCeiling(window int) int {
	if window <= 0 {
		return 0
	}
	if window > maxAssumedWindow {
		window = maxAssumedWindow
	}
	reserve := window / replyHeadroomDivisor
	if reserve == 0 {
		return 0
	}
	return window - reserve
}

// golemTuning carries the loop-restraint knobs the step-budget probe varies.
// The zero value is production: MaxSteps stays 0, so the orchestrator applies
// its own 16-step default, and InputCeiling 0 means "derive it from the model's
// declared context window" rather than "no budget". A probe measuring some
// other value sets these explicitly.
type golemTuning struct {
	MaxSteps     int
	InputCeiling int
}

// golemChatTools is the frozen tool ceiling for Golem chat: the four workspace
// reads Inspect mounts, in the order the model is offered them. Under Inspect
// go-llm refuses every caller-supplied tool at construction whatever the
// allowlist says, so that refusal is the profile's, not this list's. What
// stating the list adds is a frozen ceiling on the runtime-owned tools, rather
// than Inspect's default universe, and the same ceiling bounds any later
// Replace or ReplaceConfiguration on the runtime.
var golemChatTools = []string{"read_file", "search", "glob", "list"}

// newGolemRunner is the backend injection seam shared by NewGolemRunner and
// the tests that script a fake concrete provider (transport nil there).
func newGolemRunner(
	ctx context.Context,
	root string,
	target providerTarget,
	guard agenttools.ScopeGuard,
	sessions sessionStore,
	backend provider.Provider,
	transport *http.Transport,
	tuning golemTuning,
) (Runner, error) {
	orchestrator, err := newFixedOrchestrator(backend, target, sessions.Generation)
	if err != nil {
		return nil, err
	}
	// Without a budget the assembler works against go-llm's 8192-token default,
	// which evicts a turn's own tool results on any real repo question: the run
	// then re-reads what it already read until it hits the step cap. Only the
	// step-budget probe passes an explicit ceiling, to measure other values.
	inputCeiling := tuning.InputCeiling
	if inputCeiling == 0 {
		inputCeiling = deriveInputCeiling(target.model.ContextWindow)
	}
	runtime, err := newInspectRuntime(ctx, root, guard, golem.Options{
		Orchestrator:       orchestrator,
		SessionStore:       sessions,
		DisableCompression: true,
		RetainReasoning:    false,
		MaxSteps:           tuning.MaxSteps,
		// OutputReserve stays zero: go-llm forwards it as NumPredict, capping how
		// long an answer may be, and no measurement here justifies a cap.
		Budget:          agent.Budget{InputCeiling: inputCeiling},
		ModelOptions:    modelOptionsFor(target),
		MaxMessageBytes: MaxTurnMessageBytes,
		FailureMessage: func(code string, err error) string {
			return runFailureMessage(target, code, err)
		},
	})
	if err != nil {
		return nil, err
	}
	return &golemRunner{runtime: runtime, transport: transport}, nil
}

// Keep the pre-turn permission description and every chat on one policy.
func newInspectRuntime(ctx context.Context, root string, guard agenttools.ScopeGuard, opts golem.Options) (*golem.Runtime, error) {
	opts.Root = root
	opts.Profile = golem.ProfileInspect
	opts.ToolAllowlist = golemChatTools
	opts.ScopeGuard = guard
	return golem.New(ctx, opts)
}

// newFixedOrchestrator is the orchestrator Golem chat and commit generation
// both run (#491): the fixed caller, with no router and no fallback. golem.New
// installs no tool guards on an orchestrator the embedder supplies, so install
// the Golem CLI's always-on set here. Of Firn's read-only tools only read_file
// has a default invariant (the credential paths, which also back up
// firnSensitiveFloor); Egress and ChildScopeDenials have no exec or dispatch
// tool to inspect yet.
func newFixedOrchestrator(backend provider.Provider, target providerTarget, generation func(threadID string) uint64) (*agent.Orchestrator, error) {
	invariants, err := interceptor.NewInvariants(interceptor.DefaultInvariants())
	if err != nil {
		return nil, err
	}
	return agent.New(
		&fixedModelCaller{backend: backend, target: target, generation: generation},
		agent.ContextManager{},
		agent.WithInterceptors(invariants, interceptor.Egress{}, interceptor.ChildScopeDenials{}),
	), nil
}

// modelOptionsFor is what a run asks of the target's server. Ollama allocates
// context independently of model metadata, so it is asked for the same total
// window the input budget is derived from, reply room included.
func modelOptionsFor(target providerTarget) provider.ModelOptions {
	if target.apiFormat == "ollama" && target.model.ContextWindow >= replyHeadroomDivisor {
		return provider.ModelOptions{NumCtx: min(target.model.ContextWindow, maxAssumedWindow)}
	}
	return provider.ModelOptions{}
}

// ErrContextWindowTooSmall refuses commit generation for a Golem model whose
// declared context window is too small to hold its prompt.
var ErrContextWindowTooSmall = errors.New("the Golem model's context window is too small")

// GolemModel is the one model commit-message generation sends to (#491): the
// target Golem chat resolved from the configuration it has loaded, behind the
// orchestrator chat runs, with its own hardened transport.
type GolemModel struct {
	target       providerTarget
	orchestrator *agent.Orchestrator
	consent      *ConsentStore
}

// ContextWindow is the model's declared context window; 0 when it has none.
func (m *GolemModel) ContextWindow() int { return m.target.model.ContextWindow }

// Options admits the model's destination as chat admits it and returns the
// golem options that send to it alone: its orchestrator, its model options and
// an input budget derived from its declared window as chat's is. A remote
// destination without a grant is refused with go-llm's typed denial, before
// any byte is sent. The budget is 0 when no window is declared, for the caller
// to choose; a declared window too small to budget is refused, never
// defaulted.
func (m *GolemModel) Options() (golem.Options, error) {
	dest := m.target.destination
	if dest.Classification == "remote" && !m.consent.Has(dest.Digest) {
		denied := &provider.DestinationDeniedError{Provider: dest.Provider, Purpose: useCaseAgent}
		if identity, err := provider.NewDestination(dest.Provider, dest.Endpoint); err == nil {
			denied.Destination = identity
		}
		return golem.Options{}, denied
	}
	ceiling := 0
	if window := m.ContextWindow(); window != 0 {
		if ceiling = deriveInputCeiling(window); ceiling == 0 {
			return golem.Options{}, ErrContextWindowTooSmall
		}
	}
	return golem.Options{
		Orchestrator: m.orchestrator,
		Budget:       agent.Budget{InputCeiling: ceiling},
		ModelOptions: modelOptionsFor(m.target),
	}, nil
}

func (r *golemRunner) Run(ctx context.Context, turn golem.Turn, sink golem.EventSink) (agent.Result, error) {
	return r.runtime.Run(ctx, turn, sink)
}

func (r *golemRunner) Cancel(runID string) bool { return r.runtime.Cancel(runID) }

// Close shuts down the runtime first (canceling and waiting out active runs),
// then drops the owned transport's idle connections.
func (r *golemRunner) Close() error {
	err := r.runtime.Close()
	if r.transport != nil {
		r.transport.CloseIdleConnections()
	}
	return err
}

// buildProvider constructs the single concrete backend for the already-
// validated target using the public constructors only — no router, no health
// probe, no Models call, no network I/O. The returned transport is host-owned
// and hardened so nothing can silently change the consented destination:
// environment proxies are ignored, provider redirects are never followed, and
// a "localhost" host dials loopback without asking the resolver.
func buildProvider(target providerTarget, userAgent string) (provider.Provider, *http.Transport, error) {
	return buildProviderOn(baseTransport(), target, userAgent)
}

// buildProviderOn is buildProvider over a given base transport, which it
// hardens in place and returns as the provider's owned transport. A test hands
// it a transport whose dialer answers names its own way.
func buildProviderOn(transport *http.Transport, target providerTarget, userAgent string) (provider.Provider, *http.Transport, error) {
	hardenTransport(transport)
	client := &http.Client{
		Transport: transport,
		Timeout:   target.timeout,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	switch target.apiFormat {
	case "ollama":
		backend := ollama.NewClient(
			ollama.WithBaseURL(target.destination.Endpoint),
			ollama.WithHTTPClient(client),
		)
		return provider.NewOllamaProvider(backend, provider.WithProviderName(target.destination.Provider)), transport, nil
	case "openai-compat":
		backend := openaicompat.NewClient(
			target.destination.Endpoint,
			openaicompat.WithHTTPClient(client),
			openaicompat.WithAPIKey(target.apiKey),
			openaicompat.WithUserAgent(userAgent),
		)
		return openaicompat.NewProvider(backend, openaicompat.WithProviderName(target.destination.Provider)), transport, nil
	default:
		return nil, nil, fmt.Errorf("%w: unsupported provider api format", ErrAgentConfigInvalid)
	}
}

// localhostIPs are the addresses a "localhost" host dials, in order. RFC 6761
// §6.3 lets an application treat the name as loopback without asking the
// resolver, as browsers and go-llm's destination guard do (go-llm#665), so a
// hosts-file entry cannot redirect a local chat destination. Local backends
// commonly bind 127.0.0.1 only, so it goes first.
var localhostIPs = []string{"127.0.0.1", "::1"}

// loopbackDialContext wraps dial so a "localhost" host dials localhostIPs on
// the requested port, one after another, and never consults the resolver;
// every other host reaches dial unchanged. The endpoint host is the only host
// the transport ever dials, with no proxy and no redirects, so this is the
// whole of a local destination's dial policy.
//
// ponytail: the attempts run in sequence rather than racing as go-llm's
// dialLoopback does, since a loopback connect is normally refused or accepted
// at once. The ceiling: a dropped SYN (a packet filter, a full accept queue)
// holds the ::1 attempt until the base dialer gives up, 30 seconds for
// http.DefaultTransport's. http.Transport detaches a dial from its request,
// so a request whose timeout is shorter fails at that timeout while the dial
// goes on to ::1 and, if ::1 answers, pools the connection for the next
// request. Race the attempts the way dialLoopback does if that ever bites.
func loopbackDialContext(dial func(context.Context, string, string) (net.Conn, error)) func(context.Context, string, string) (net.Conn, error) {
	if dial == nil {
		dial = (&net.Dialer{Timeout: 30 * time.Second, KeepAlive: 30 * time.Second}).DialContext
	}
	return func(ctx context.Context, network, addr string) (net.Conn, error) {
		host, port, err := net.SplitHostPort(addr)
		if err != nil {
			return nil, err
		}
		if !strings.EqualFold(host, "localhost") {
			return dial(ctx, network, addr)
		}
		var errs []error
		for _, ip := range localhostIPs {
			conn, err := dial(ctx, network, net.JoinHostPort(ip, port))
			if err == nil {
				return conn, nil
			}
			errs = append(errs, err)
			// http.Transport dials on a context its request cannot cancel;
			// CloseIdleConnections, which golemRunner.Close calls once its
			// runs have ended, ends it.
			if ctx.Err() != nil {
				break // the dial was abandoned: no later attempt can deliver
			}
		}
		return nil, errors.Join(errs...)
	}
}

// hardenTransport makes a transport dial the consented destination and
// nothing else. Chat, listing and capability checks all send through it:
// environment proxies are ignored and "localhost" dials loopback without
// asking the resolver. It changes the transport in place and returns it.
func hardenTransport(transport *http.Transport) *http.Transport {
	transport.Proxy = nil
	// Either TLS dial hook replaces DialContext for https connections, and
	// with it the loopback dial below.
	transport.DialTLSContext = nil
	transport.DialTLS = nil //nolint:staticcheck // deprecated, and still bypasses DialContext when set
	transport.DialContext = loopbackDialContext(transport.DialContext)
	return transport
}

// baseTransport returns the transport buildProvider hardens: a private copy
// of http.DefaultTransport, so the hardening never touches shared state.
func baseTransport() *http.Transport {
	if transport, ok := http.DefaultTransport.(*http.Transport); ok {
		return transport.Clone()
	}
	// A dependency replaced http.DefaultTransport with something else;
	// start from a fresh transport instead of panicking on the assertion.
	return &http.Transport{}
}

// A recovery call can omit tools even when the preceding call offered them.
// Carry the fact on the failing request, never as state on the shared caller.
var errToolsOffered = errors.New("model request offered tools")

// fixedModelCaller sends every model call straight to the one consented
// destination. There is no router and no fallback chain, so the route outcome
// always names the fixed target.
type fixedModelCaller struct {
	backend    provider.Provider
	target     providerTarget
	generation func(threadID string) uint64 // read per request; see sessionHeaderID
}

func (c *fixedModelCaller) Chat(
	ctx context.Context,
	req provider.ChatRequest,
	onToken func(provider.ChatResponse) error,
) (agent.ModelResult, error) {
	req.Model = c.target.model.Name
	req.Provider = "" // router selection metadata; the backend already is the selected instance
	req.SessionID = c.sessionHeaderID(req.SessionID)
	if o := c.target.model.Options; o != nil {
		if req.Options.Temperature == nil {
			req.Options.Temperature = o.Temperature
		}
		if req.Options.TopP == nil {
			req.Options.TopP = o.TopP
		}
		if req.Options.TopK == nil {
			req.Options.TopK = o.TopK
		}
	}
	if req.ParseThinkMode == nil {
		req.ParseThinkMode = c.target.thinkMode
	}
	if req.ParseThinkTags == nil {
		req.ParseThinkTags = c.target.thinkTags
	}
	key := provider.ModelKey{Provider: c.target.destination.Provider, Model: c.target.model.Name}
	outcome := &provider.RouteOutcome{PlannedModel: key, ActualModel: key}
	wrapped, getFinal := provider.Collect(onToken)
	err := c.backend.ChatStream(ctx, req, wrapped)
	final := getFinal()
	final.RouteOutcome = outcome
	if err != nil && ctx.Err() == nil && errors.Is(err, context.DeadlineExceeded) {
		// http.Client.Timeout errors match context.DeadlineExceeded. Left as
		// they are, golem and the service read the provider's silence as a
		// cancel the user never asked for.
		err = providerTimeoutError{text: err.Error()}
	}
	if err != nil && len(req.Tools) > 0 {
		err = fmt.Errorf("%w: %w", errToolsOffered, err)
	}
	return agent.ModelResult{Response: final, RouteOutcome: outcome}, err
}

// sessionHeaderKey blinds thread ids before one leaves the process. It is
// minted once per process, as the in-memory session store is, so the value a
// conversation sends changes when Firn restarts; the reset generation mixed in
// by sessionHeaderID changes it on New chat.
var sessionHeaderKey = func() []byte {
	key := make([]byte, 32)
	_, _ = rand.Read(key) // crypto/rand.Read never returns an error; it crashes the program instead
	return key
}()

// sessionHeaderID is the SessionID this call hands the provider in place of
// golem's thread id. go-llm's openai-compat client sends any non-empty one in
// the form it infers from the https base URL: prompt_cache_key in the body for
// api.openai.com, x-session-id for openrouter.ai, x-opencode-session for
// opencode.ai, and nothing elsewhere, each host matched with its subdomains,
// a trailing dot and any port. Only opencode itself -- the openai-compat
// format over https to exactly opencode.ai on the default port -- gets one,
// and only blinded, since the thread id is derived from the repository path:
// HMAC-SHA256 under sessionHeaderKey over the thread id, a 0x00 byte, and the
// conversation's reset generation as 8 big-endian bytes. The generation is
// read here, per request, because the cached runner outlives New chat.
// Everything else gets "" and so no key: OpenAI and OpenRouter, a trailing-dot
// host, a subdomain, another port, or a provider merely named "opencode". This
// gate, not go-llm's wider inference, is what keeps those out. Environment
// proxies are ignored and redirects refused (buildProvider), so the canonical
// endpoint is the real peer.
//
// A provider whose cache_affinity is "none" gets "" too, even at opencode.ai.
// The setting is read only here and never handed to the client
// (openaicompat.WithCacheAffinity), so it can only narrow this gate: any other
// value, which in go-llm would turn a key on for another host, changes nothing
// Firn sends.
func (c *fixedModelCaller) sessionHeaderID(threadID string) string {
	if threadID == "" || c.target.apiFormat != "openai-compat" || c.target.cacheAffinity == "none" {
		return ""
	}
	u, err := url.Parse(c.target.destination.Endpoint)
	if err != nil || u.Scheme != "https" || u.Hostname() != "opencode.ai" || (u.Port() != "" && u.Port() != "443") {
		return ""
	}
	mac := hmac.New(sha256.New, sessionHeaderKey)
	mac.Write([]byte(threadID))
	mac.Write([]byte{0})
	mac.Write(binary.BigEndian.AppendUint64(nil, c.generation(threadID)))
	return "firn-" + hex.EncodeToString(mac.Sum(nil))
}
