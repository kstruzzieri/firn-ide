package ai

import (
	"context"
	"errors"
	"maps"
	"time"

	"github.com/kstruzzieri/go-llm/config"
	"github.com/kstruzzieri/go-llm/configio"
	"github.com/kstruzzieri/go-llm/configview"
	"github.com/kstruzzieri/go-llm/fingerprint"
	"github.com/kstruzzieri/go-llm/provider"
)

// ModelCheckRequest names one applied selector. The page cannot supply a
// provider URL, credential, recipe, request budget or capability assertion.
type ModelCheckRequest struct {
	Provider       string `json:"provider"`
	Revision       string `json:"revision"`
	Model          string `json:"model"`
	UseCase        string `json:"useCase"`
	Force          bool   `json:"force"`
	ChallengeToken string `json:"challengeToken,omitempty"`
}

func (r *ModelCheckRequest) UnmarshalJSON(data []byte) error {
	var w struct {
		Provider       string         `json:"provider"`
		Revision       string         `json:"revision"`
		Model          string         `json:"model"`
		UseCase        string         `json:"useCase"`
		Force          *bool          `json:"force"`
		ChallengeToken optionalString `json:"challengeToken"`
	}
	if err := decodeModelAction(data, &w, "provider", "revision", "model", "useCase", "force", "challengeToken"); err != nil {
		return err
	}
	if w.Force == nil || (w.ChallengeToken.Set && !validChallengeTokenShape(w.ChallengeToken.Value)) {
		return errApplyInvalidField
	}
	*r = ModelCheckRequest{Provider: w.Provider, Revision: w.Revision, Model: w.Model, UseCase: w.UseCase, Force: *w.Force, ChallengeToken: w.ChallengeToken.Value}
	if !r.valid() {
		return errApplyInvalidField
	}
	return nil
}

func (r ModelCheckRequest) valid() bool {
	return validRequestIdentifier(r.Provider) && validRevision(r.Revision) && listedModelName(r.Model, "") && validRequestIdentifier(r.UseCase) && (r.ChallengeToken == "" || validChallengeTokenShape(r.ChallengeToken))
}

// ModelCheckPlan is a display receipt. Only the process that planned a
// check has the original sealed inputs required to run it.
type ModelCheckPlan struct {
	Token                     string `json:"token"`
	Host                      string `json:"host"`
	Method                    string `json:"method"`
	UsualRequests             int    `json:"usualRequests"`
	MaxRequests               int    `json:"maxRequests"`
	MaxOutputTokensPerRequest int    `json:"maxOutputTokensPerRequest"`
	ModelLoads                int    `json:"modelLoads"`
	BillingPlan               string `json:"billingPlan,omitempty"`
	Store                     string `json:"store"`
}

type ModelCheckPlanResult struct {
	Status   string          `json:"status"`
	Plan     *ModelCheckPlan `json:"plan,omitempty"`
	Token    string          `json:"token,omitempty"`
	Endpoint string          `json:"endpoint,omitempty"`
}

type ModelCheckRunResult struct {
	Status     string              `json:"status"`
	Projection *SettingsProjection `json:"projection,omitempty"`
	Eligible   bool                `json:"eligible,omitempty"`
	Code       string              `json:"code,omitempty"`
	Detail     string              `json:"detail,omitempty"`
	MemoryOnly bool                `json:"memoryOnly,omitempty"`
}

// pendingCheck holds no config or key. Approval and execution are separate
// single-use actions. A destination challenge can never dispatch a request.
type pendingCheck struct {
	request  ModelCheckRequest
	target   listingTarget
	epoch    uint64
	binding  listingBinding
	digest   string
	store    *checkStore
	plan     configio.CheckPlan
	expires  time.Time
	approval bool
}

func (s *Service) keepCheck(p pendingCheck) string {
	if s.checks == nil {
		s.checks = make(map[string]pendingCheck)
	}
	now := s.now()
	maps.DeleteFunc(s.checks, func(_ string, v pendingCheck) bool { return !v.expires.After(now) })
	if len(s.checks) >= maxProjectionEntries {
		var oldest string
		for k, v := range s.checks {
			if oldest == "" || v.expires.Before(s.checks[oldest].expires) {
				oldest = k
			}
		}
		delete(s.checks, oldest)
	}
	p.expires = now.Add(consentChallengeTTL)
	token := newChallengeToken()
	s.checks[token] = p
	return token
}

func (s *Service) takeCheck(token string) (pendingCheck, bool) {
	p, ok := s.checks[token]
	delete(s.checks, token)
	return p, ok && p.expires.After(s.now())
}

// checkStore guards precisely the two log calls made by RunCheck in
// go-llm v0.8.0. Neither the database nor a Firn lock spans the request.
type checkStore struct {
	fingerprint.EvidenceStore
	owner   *evidenceStore
	binding uint64
	status  string
}

func (w *checkStore) current() bool {
	e := w.owner
	return !e.closed && e.binding == w.binding && e.store != nil && e.store.Log() == w.EvidenceStore
}

var errCheckStoreChanged = errors.New("model check store changed")

func (w *checkStore) ReadSnapshot(ctx context.Context, endpoint, adapter string, key *string, legacy string, models []string, now time.Time) (fingerprint.EvidenceSnapshot, error) {
	w.owner.mu.Lock()
	defer w.owner.mu.Unlock()
	if !w.current() {
		return fingerprint.EvidenceSnapshot{}, errCheckStoreChanged
	}
	return checkReader{w.EvidenceStore}.ReadSnapshot(ctx, endpoint, adapter, key, legacy, models, now)
}

func (w *checkStore) AppendCheckResult(ctx context.Context, endpoint, key, model string, rows []fingerprint.EvidenceRow, access *fingerprint.ModelAccess) error {
	w.owner.mu.Lock()
	defer w.owner.mu.Unlock()
	if !w.current() {
		return errCheckStoreChanged
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	return w.EvidenceStore.AppendCheckResult(ctx, endpoint, key, model, rows, access)
}

// CheckOptions.RuntimeDigests cannot express a missing digest. Preserve
// membership for the real key but prevent go-llm from falling back to an
// obsolete keyed digest when a newer runtime snapshot omitted the model.
type checkReader struct{ fingerprint.EvidenceReader }

func (r checkReader) ReadSnapshot(ctx context.Context, endpoint, adapter string, key *string, legacy string, models []string, now time.Time) (fingerprint.EvidenceSnapshot, error) {
	snap, err := r.EvidenceReader.ReadSnapshot(ctx, endpoint, adapter, key, legacy, models, now)
	if err == nil && adapter == fingerprint.AdapterOllama && snap.Listing != nil {
		for i := range snap.Listing.Members {
			snap.Listing.Members[i].Digest = ""
		}
	}
	return snap, err
}

// The current key admits a listed name. Only the anonymous runtime can
// decide which version of a native Ollama model that name refers to.
func checkDigest(ctx context.Context, r fingerprint.EvidenceReader, t listingTarget, model string) (string, error) {
	if t.Format != fingerprint.AdapterOllama {
		return "", nil
	}
	anon := ""
	names := provider.EvidenceModelNames(t.Format, model)
	reader := ollamaDigestReader{EvidenceReader: r}
	snap, err := reader.ReadSnapshot(ctx, t.Destination.Endpoint, t.Format, &anon, "", names, time.Now())
	if err != nil || snap.Listing == nil {
		return "", err
	}
	for _, n := range append([]string{model}, names...) {
		for _, member := range snap.Listing.Members {
			if n == member.Model {
				return member.Digest, nil
			}
		}
	}
	return "", nil
}

func (p *pendingCheck) prepare(ctx context.Context, e *evidenceStore, cfg config.Config) string {
	req := p.request
	floor := firnUseCaseFloors[req.UseCase]
	if floor == 0 || (p.target.Format == fingerprint.AdapterOpenAICompat && floor.Has(provider.CapEmbed)) {
		return "unsupported"
	}
	status := "unavailable"
	e.read(ctx, func(reader fingerprint.EvidenceReader, kind string) {
		if reader == nil {
			return
		}
		p.store = &checkStore{EvidenceStore: e.store.Log(), owner: e, binding: e.binding, status: kind}
		digest, err := checkDigest(ctx, reader, p.target, req.Model)
		if err != nil {
			return
		}
		p.digest = digest
		opts := configio.CheckOptions{Config: &cfg, Store: checkReader{reader}, Force: req.Force}
		if digest != "" {
			opts.RuntimeDigests = map[string]string{req.Model: digest}
		}
		plan, err := configio.PlanCheck(ctx, req.Provider, []string{req.Model}, floor, opts)
		if err != nil {
			if code, _ := configio.CodeOf(err); code == configio.CodeListingRequired {
				status = "listing_required"
			}
			return
		}
		if len(plan.Items) == 0 {
			status = "fresh"
			if policy, err := cfg.CapabilityPolicy(req.Provider, req.Model); err == nil && policy.Explicit != nil {
				status = "explicit"
			}
			return
		}
		if len(plan.Items) != 1 || len(plan.Items[0].Methods) != 1 || plan.Items[0].Model != req.Model {
			return
		}
		p.plan = plan
		status = "ready"
	})
	return status
}

func (p pendingCheck) display(token string) *ModelCheckPlan {
	item := p.plan.Items[0]
	out := &ModelCheckPlan{Token: token, Host: p.plan.EndpointHost, Method: item.Methods[0], UsualRequests: item.UsualRequests, MaxRequests: item.MaxRequests, MaxOutputTokensPerRequest: item.MaxOutputTokensPerRequest, ModelLoads: item.ModelLoads, Store: p.store.status}
	for _, preset := range listingPresets() {
		if preset.ID == "commandcode" && preset.Endpoint == p.target.Destination.Endpoint && preset.Format == p.target.Format {
			out.BillingPlan = preset.Label
		}
	}
	return out
}

func (s *Service) PlanModelCheck(req ModelCheckRequest) (ModelCheckPlanResult, error) {
	stale := ModelCheckPlanResult{Status: "plan_stale"}
	busy := ModelCheckPlanResult{Status: "busy"}
	if !req.valid() {
		return ModelCheckPlanResult{Status: "invalid"}, nil
	}
	s.bindingGate.Lock()
	if s.isClosing() || s.conversationsBusy() {
		s.bindingGate.Unlock()
		return busy, nil
	}
	sn := s.snapshotOrBuild()
	t, ok := appliedModelTarget(sn, req.Provider, req.Revision)
	ticket := s.creds.begin()
	s.bindingGate.Unlock()
	if !ok {
		return stale, nil
	}
	keys := s.postApplyKeys(s.storeCtx, sn, nil, ticket)
	var events []string
	defer func() {
		for _, name := range events {
			s.emit(name, nil)
		}
	}()
	s.bindingGate.Lock()
	defer s.bindingGate.Unlock()
	if s.isClosing() || s.conversationsBusy() {
		return busy, nil
	}
	if sn != s.snapshotOrBuild() || !currentModelTarget(sn, t) {
		return stale, nil
	}
	cfg, ok := s.modelConfig(sn, t, keys)
	if !ok {
		return ModelCheckPlanResult{Status: "unavailable"}, nil
	}
	pc := cfg.Providers[req.Provider]
	if !listedModelName(req.Model, pc.APIKey) || cfg.SecretMatcher()(req.Model) {
		return ModelCheckPlanResult{Status: "invalid"}, nil
	}
	token := req.ChallengeToken
	req.ChallengeToken = ""
	p := pendingCheck{request: req, target: t, epoch: sn.epoch, binding: bindingForListing(req.Provider, pc)}
	if status := p.prepare(s.storeCtx, s.evidence, cfg); status != "ready" {
		return ModelCheckPlanResult{Status: status}, nil
	}
	dest := t.Destination
	if token != "" {
		old, found := s.takeCheck(token)
		if !found || !old.approval || old.request != req || old.target != t || old.epoch != sn.epoch || old.binding != p.binding || old.store.EvidenceStore != p.store.EvidenceStore || old.store.binding != p.store.binding {
			return stale, nil
		}
		if err := s.grantSettingsDestinations([]ReachableDestination{{Destination: dest}}, &events); err != nil {
			return ModelCheckPlanResult{Status: "save_failed"}, nil
		}
		events = append(events, EventGolemStatusChanged)
	} else if dest.Classification != "local" && !s.consent.Has(dest.Digest) {
		if !s.consent.Available() {
			return ModelCheckPlanResult{Status: "unavailable"}, nil
		}
		p.approval = true
		return ModelCheckPlanResult{Status: "consent_required", Endpoint: dest.Endpoint, Token: s.keepCheck(p)}, nil
	}
	return ModelCheckPlanResult{Status: "ready", Plan: p.display(s.keepCheck(p))}, nil
}

// CancelModelCheck covers both a dismissed prompt and an explicit Stop.
func (s *Service) CancelModelCheck(token string) CancelSettingsApplyResult {
	s.bindingGate.Lock()
	defer s.bindingGate.Unlock()
	delete(s.checks, token)
	if token != "" && s.checkToken == token && s.listingCancel != nil {
		s.listingCancel()
	}
	return CancelSettingsApplyResult{Status: "cancelled"}
}

func (s *Service) RunModelCheck(token string) (ModelCheckRunResult, error) {
	stale := ModelCheckRunResult{Status: "plan_stale"}
	s.lifecycleMu.Lock()
	if s.closing {
		s.lifecycleMu.Unlock()
		return stale, nil
	}
	s.wg.Add(1)
	parent := s.applyStoreCtx
	s.lifecycleMu.Unlock()
	defer s.wg.Done()
	s.bindingGate.Lock()
	if s.isClosing() || parent.Err() != nil || s.conversationsBusy() {
		s.bindingGate.Unlock()
		return ModelCheckRunResult{Status: "busy"}, nil
	}
	p, ok := s.takeCheck(token)
	sn := s.snapshotOrBuild()
	if !ok || p.approval || sn.epoch != p.epoch || !currentModelTarget(sn, p.target) {
		s.bindingGate.Unlock()
		return stale, nil
	}
	ctx, cancel := context.WithCancel(parent)
	s.checkToken, s.listingCancel = token, cancel
	s.bindingGate.Unlock()
	defer func() {
		cancel()
		s.bindingGate.Lock()
		s.checkToken, s.listingCancel = "", nil
		s.bindingGate.Unlock()
	}()
	result := s.runModelCheck(ctx, sn, p)
	if result.Status == "completed" {
		s.emit(EventGolemStatusChanged, nil)
	}
	return result, nil
}

func (s *Service) runModelCheck(ctx context.Context, sn *loadedSnapshot, p pendingCheck) ModelCheckRunResult {
	stale := ModelCheckRunResult{Status: "plan_stale"}
	stopped := ModelCheckRunResult{Status: "cancelled"}
	req, t := p.request, p.target
	keys := s.selectedListingKeys(ctx, sn, req.Provider, s.creds.begin())
	cfg, ok := s.modelConfig(sn, t, keys)
	if ctx.Err() != nil {
		return stopped
	}
	if !ok || p.binding != bindingForListing(req.Provider, cfg.Providers[req.Provider]) || !currentModelTarget(sn, t) {
		return stale
	}
	// A second client can replace the listing without changing the file or
	// the key. Revalidate admission offline. Always run the original sealed
	// plan, whose preflight still skips an answer that just became fresh.
	verify := pendingCheck{request: req, target: t}
	verify.request.Force = true
	dest := t.Destination
	if verify.prepare(ctx, s.evidence, cfg) != "ready" || verify.digest != p.digest ||
		verify.store.EvidenceStore != p.store.EvidenceStore || verify.store.binding != p.store.binding ||
		(dest.Classification != "local" && !s.consent.Has(dest.Digest)) {
		return stale
	}
	d, err := provider.NewDestination(req.Provider, dest.Endpoint)
	if err != nil {
		return stale
	}
	// go-llm sends a remote check through this transport as it is, proxy
	// included, so it gets the hardening chat and listing get.
	transport := hardenTransport(s.listingTransport())
	defer transport.CloseIdleConnections()
	var answer *configio.CheckResult
	err = configio.RunCheck(ctx, p.plan, configio.RunOptions{Config: &cfg, Store: p.store, Policy: provider.NewDestinationPolicy(d), Transport: transport, OnResult: func(r configio.CheckResult) { answer = &r }})
	if ctx.Err() != nil {
		return stopped
	}
	if err != nil {
		code, _ := configio.CodeOf(err)
		if code == configio.CodePlanStale || code == configio.CodeDestinationNotGranted {
			return stale
		}
		return ModelCheckRunResult{Status: "unavailable"}
	}
	fresh := s.postApplyKeys(ctx, sn, nil, s.creds.begin())
	s.bindingGate.RLock()
	defer s.bindingGate.RUnlock()
	if ctx.Err() != nil {
		return stopped
	}
	cfg, ok = s.modelConfig(sn, t, fresh)
	if !ok || sn != s.snapshotOrBuild() || !currentModelTarget(sn, t) || p.binding != bindingForListing(req.Provider, cfg.Providers[req.Provider]) {
		return stale
	}
	out := classifyModelCheck(answer)
	projection := s.credentialProjection(sn, fresh)
	out.Projection = &projection
	if out.Status != "completed" {
		return out
	}
	// No callback is the library's fresh skip. In both paths, only committed
	// evidence can make the selection eligible for the ordinary Apply planner.
	s.evidence.read(ctx, func(r fingerprint.EvidenceReader, kind string) {
		if r == nil || !p.store.current() {
			out = stale
			return
		}
		out.MemoryOnly = kind == capabilityStoreMemoryOnly
		pc := cfg.Providers[req.Provider]
		if t.Format == fingerprint.AdapterOllama {
			pc.APIKey = ""
			cfg.Providers[req.Provider] = pc
			r = &ollamaDigestReader{EvidenceReader: r}
		}
		exp, err := configview.ExplainCapabilities(ctx, cfg, r, loadCatalog(), provider.ModelKey{Provider: req.Provider, Model: req.Model})
		if err != nil {
			out = ModelCheckRunResult{Status: "unavailable"}
			return
		}
		yes, _ := countedMasks(exp.Capabilities)
		out.Eligible = out.Detail == "" && yes.Has(firnUseCaseFloors[req.UseCase])
	})
	return out
}

func classifyModelCheck(answer *configio.CheckResult) ModelCheckRunResult {
	out := ModelCheckRunResult{Status: "completed"}
	if answer == nil {
		return out
	}
	if answer.Code != "" {
		return ModelCheckRunResult{Status: "failed", Code: string(answer.Code)}
	}
	if !answer.Persisted {
		return ModelCheckRunResult{Status: "save_failed"}
	}
	for _, a := range answer.Answers {
		if a.State == string(fingerprint.CapProbeInconclusive) {
			out.Detail = closed(a.Detail, evidenceCodes, detailOther)
			break
		}
	}
	return out
}
