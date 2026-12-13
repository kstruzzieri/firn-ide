package ai

import (
	"context"
	"encoding/json"
	"slices"
)

type RefreshProviderModelsRequest struct {
	Provider       string `json:"provider"`
	Revision       string `json:"revision"`
	ChallengeToken string `json:"challengeToken,omitempty"`
}

func (req *RefreshProviderModelsRequest) UnmarshalJSON(data []byte) error {
	var wire struct {
		Provider       string         `json:"provider"`
		Revision       string         `json:"revision"`
		ChallengeToken optionalString `json:"challengeToken"`
	}
	if err := strictUnmarshal(data, &wire); err != nil {
		return err
	}
	if wire.ChallengeToken.Set && !validChallengeTokenShape(wire.ChallengeToken.Value) {
		return errApplyInvalidField
	}
	*req = RefreshProviderModelsRequest{Provider: wire.Provider, Revision: wire.Revision, ChallengeToken: wire.ChallengeToken.Value}
	return nil
}

type RefreshProviderModelsResult struct {
	Status          string              `json:"status"`
	Challenge       *ApplyChallenge     `json:"challenge,omitempty"`
	Projection      *SettingsProjection `json:"projection,omitempty"`
	ListingOutcomes []ListingOutcome    `json:"listingOutcomes,omitempty"`
}

// Both actions use an applied row. The page cannot supply an address, a key,
// a draft document or a replacement for the saved format.
func appliedListing(sn *loadedSnapshot, name, revision string) (listingTarget, bool) {
	if sn.loadErr != nil || sn.loaded.Config == nil || !validRevision(revision) || sn.loaded.Revision != revision || exceedsProjectionBounds(sn.loaded.Config) {
		return listingTarget{}, false
	}
	t, ok := listingTargetFor(sn.loaded.Config, name)
	return t, ok && currentListingTarget(sn, t)
}

// authorizeListing runs under the binding writer. Busy is checked by the
// caller before consuming a token. A zero status admits exactly one listing.
func (s *Service) authorizeListing(sn *loadedSnapshot, req RefreshProviderModelsRequest, after *[]string) (listingTarget, RefreshProviderModelsResult) {
	conflict := RefreshProviderModelsResult{Status: "conflict"}
	var rec *settingsChallengeRecord
	if req.ChallengeToken != "" {
		rec = s.takeSettingsChallenge(req.ChallengeToken)
		if rec == nil || rec.mode != applyModeListing {
			return listingTarget{}, conflict
		}
	}
	t, ok := appliedListing(sn, req.Provider, req.Revision)
	if !ok {
		return listingTarget{}, conflict
	}
	file := settingsWriteTarget{path: sn.canonicalPath, origin: sn.loaded.Origin}
	encoded, _ := json.Marshal(t) // only closed strings
	digest := sha256Hex(encoded)
	if rec != nil && (rec.revision != req.Revision || !rec.matches(file.identityDigest(), digest)) {
		return listingTarget{}, conflict
	}
	if t.Destination.Classification == "local" {
		return t, RefreshProviderModelsResult{}
	}
	if !s.consent.Available() {
		return listingTarget{}, RefreshProviderModelsResult{Status: "unavailable"}
	}
	if s.consent.Has(t.Destination.Digest) {
		return t, RefreshProviderModelsResult{}
	}
	if rec == nil {
		expires := s.now().Add(consentChallengeTTL).UnixMilli()
		grants := []ReachableDestination{t.grant()}
		token := s.installSettingsChallenge(&settingsChallengeRecord{expiresAt: expires, mode: applyModeListing, targetDigest: file.identityDigest(), revision: req.Revision, requestDigest: digest, grants: grants})
		return listingTarget{}, RefreshProviderModelsResult{Status: "consent_required", Challenge: &ApplyChallenge{Token: token, ExpiresAt: expires, Destinations: applyDestinations(grants)}}
	}
	if err := s.grantSettingsDestinations(rec.grants, after); err != nil {
		return listingTarget{}, RefreshProviderModelsResult{Status: "uncertain"}
	}
	if !slices.Contains(*after, EventGolemStatusChanged) {
		*after = append(*after, EventGolemStatusChanged)
	}
	return t, RefreshProviderModelsResult{}
}

func (s *Service) selectedListingKeys(ctx context.Context, sn *loadedSnapshot, name string, ticket uint64) transientKeys {
	for _, row := range sn.credRows {
		if row.Provider == name && row.StoreEligible {
			return s.refreshCredentials(ctx, []credentialRow{row}, false, ticket)
		}
	}
	return nil
}

// RefreshProviderModels never saves or replaces the configuration. Keep the
// reservation through the final projection, dropping all locks for I/O.
func (s *Service) RefreshProviderModels(req RefreshProviderModelsRequest) (RefreshProviderModelsResult, error) {
	s.lifecycleMu.Lock()
	if s.closing {
		s.lifecycleMu.Unlock()
		return RefreshProviderModelsResult{}, s.publicErr("listing", errServiceClosing)
	}
	s.wg.Add(1)
	parent := s.applyStoreCtx
	s.lifecycleMu.Unlock()
	defer s.wg.Done()
	var after []string
	defer func() {
		for _, name := range after {
			s.emit(name, nil)
		}
	}()
	s.bindingGate.Lock()
	if s.isClosing() || parent.Err() != nil || s.conversationsBusy() {
		s.bindingGate.Unlock()
		return RefreshProviderModelsResult{Status: "busy"}, nil
	}
	sn := s.snapshotOrBuild()
	t, early := s.authorizeListing(sn, req, &after)
	if early.Status != "" {
		s.bindingGate.Unlock()
		return early, nil
	}
	ctx, cancel := context.WithTimeout(parent, listingTimeout)
	s.listingCancel = cancel
	s.bindingGate.Unlock()
	defer s.releaseListing()
	results, fresh := s.runListings(ctx, sn, []listingTarget{t}, nil)
	s.bindingGate.RLock()
	defer s.bindingGate.RUnlock()
	if sn != s.snapshotOrBuild() || !currentListingTarget(sn, t) {
		return RefreshProviderModelsResult{Status: "conflict"}, nil
	}
	projection := s.credentialProjection(sn, fresh)
	reconcileListingOutcomes(results, projection)
	if results[0].Outcome == "listed" && !slices.Contains(after, EventGolemStatusChanged) {
		after = append(after, EventGolemStatusChanged)
	}
	return RefreshProviderModelsResult{Status: "completed", Projection: &projection, ListingOutcomes: results}, nil
}

type ListingPageRequest struct {
	Provider string `json:"provider"`
	Revision string `json:"revision"`
	Cursor   string `json:"cursor"`
}

func (req *ListingPageRequest) UnmarshalJSON(data []byte) error {
	type wire ListingPageRequest
	return strictUnmarshal(data, (*wire)(req))
}

// ReadListingPage is offline. Do not hold a service lock over a keychain
// lookup, or return names under a superseded observation.
func (s *Service) ReadListingPage(req ListingPageRequest) (ListingPageResult, error) {
	conflict := ListingPageResult{Status: "conflict"}
	s.bindingGate.RLock()
	if s.isClosing() || s.applying.Load() || !validChallengeTokenShape(req.Cursor) {
		s.bindingGate.RUnlock()
		return conflict, nil
	}
	sn := s.snapshotOrBuild()
	t, ok := appliedListing(sn, req.Provider, req.Revision)
	ticket := s.creds.begin()
	s.bindingGate.RUnlock()
	if !ok {
		return conflict, nil
	}
	// Match Settings' whole-configuration secret filter on every slice.
	keys := s.postApplyKeys(s.storeCtx, sn, nil, ticket)
	s.bindingGate.RLock()
	defer s.bindingGate.RUnlock()
	if s.isClosing() || s.applying.Load() || sn != s.snapshotOrBuild() || !currentListingTarget(sn, t) {
		return conflict, nil
	}
	cfg, ok := s.listingConfig(sn, t, keys)
	if !ok {
		return ListingPageResult{Status: "unavailable"}, nil
	}
	if keys == nil {
		keys = transientKeys{}
	}
	keyFor := s.evidenceKeyFor(sn.loaded.Config, sn.loaded.Origin == originWorkingDirectory, keys)
	for name, pc := range cfg.Providers {
		pc.APIKey = keyFor(name)
		cfg.Providers[name] = pc
	}
	page, err := s.evidence.listingPage(s.storeCtx, cfg, req.Provider, req.Cursor)
	if err != nil {
		return ListingPageResult{Status: "unavailable"}, nil
	}
	if _, ok := s.listingConfig(sn, t, keys); !ok {
		return conflict, nil
	}
	return page, nil
}
