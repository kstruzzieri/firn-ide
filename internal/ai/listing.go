package ai

import (
	"context"
	"errors"
	"maps"
	"slices"
	"time"

	"github.com/kstruzzieri/go-llm/config"
	"github.com/kstruzzieri/go-llm/configio"
	"github.com/kstruzzieri/go-llm/configview"
	"github.com/kstruzzieri/go-llm/fingerprint"
	"github.com/kstruzzieri/go-llm/provider"
)

const listingTimeout = time.Minute

// ListingOutcome describes the action. The projection alone supplies names,
// counts, dates and fixed failure reasons.
type ListingOutcome struct {
	Provider string `json:"provider"`
	Outcome  string `json:"outcome"`
}

func skippedListings(targets []listingTarget) []ListingOutcome {
	if len(targets) == 0 {
		return nil
	}
	out := make([]ListingOutcome, len(targets))
	for i, t := range targets {
		out[i] = ListingOutcome{Provider: t.Destination.Provider, Outcome: "skipped"}
	}
	return out
}

func (s *Service) releaseListing() {
	s.bindingGate.Lock()
	defer s.bindingGate.Unlock()
	s.listingCancel()
	s.listingCancel = nil
}

func matchesPublishedConfig(sn *loadedSnapshot, prepared *preparedSettingsApply, mode applyMode) bool {
	origin, path := prepared.target.origin, prepared.target.path
	if mode == applyModeCreate {
		// Discovery resolves symlinks in ancestors such as macOS /var. The
		// user-config file did not exist at preparation time.
		origin = originUserConfig
		var err error
		path, err = canonicalizeConfigSource(path)
		if err != nil {
			return false
		}
	}
	return sn.loadErr == nil && sn.loaded.Config != nil && sn.canonicalPath == path &&
		sn.loaded.Origin == origin && sn.loaded.Revision == prepared.doc.Revision()
}

func (s *Service) credentialProjection(sn *loadedSnapshot, keys transientKeys) SettingsProjection {
	return mergeCredentialProjection(s.liveProjection(sn, keys), sn.credRows, s.creds, s.credStore.Backend())
}

// A successful store operation already returned an authoritative observation.
// Do not reopen the keychain for those rows when settling the Apply.
func (s *Service) postApplyKeys(ctx context.Context, sn *loadedSnapshot, stored transientKeys, ticket uint64) transientKeys {
	if sn.loaded.Origin == originWorkingDirectory {
		return nil
	}
	rows := sn.credRows
	if len(stored) > 0 {
		rows = slices.DeleteFunc(slices.Clone(rows), func(r credentialRow) bool {
			_, done := stored[r.Account]
			return !r.StoreEligible || done
		})
		if len(rows) == 0 {
			return stored
		}
	}
	found := s.refreshCredentials(ctx, rows, false, ticket)
	if found == nil {
		return stored
	}
	maps.Copy(found, stored)
	return found
}

// Verify the live file as well as the in-process snapshot. A key in an
// environment reference may change without a revision change.
func currentModelTarget(sn *loadedSnapshot, t listingTarget) bool {
	target, loaded, _, err := activeGrantTarget()
	if err != nil || target.path != sn.canonicalPath || target.origin != sn.loaded.Origin || target.revision != sn.loaded.Revision {
		return false
	}
	name := t.Destination.Provider
	fresh, ok := modelTargetFor(loaded.Config, name)
	return ok && fresh == t && loaded.Config.Providers[name].APIKey == sn.loaded.Config.Providers[name].APIKey
}

// modelConfig resolves the applied row and builds the same whole-config
// secret filter as Settings. Never use the cached agent credential or
// assume a missing observation means a keyless destination.
func (s *Service) modelConfig(sn *loadedSnapshot, t listingTarget, keys transientKeys) (config.Config, bool) {
	name := t.Destination.Provider
	binding, ok := modelTargetFor(sn.loaded.Config, name)
	if !ok || binding != t {
		return config.Config{}, false
	}
	if keys == nil {
		keys = transientKeys{}
	}
	cfg := *sn.loaded.Config
	keyFor := s.evidenceKeyFor(sn.loaded.Config, sn.loaded.Origin == originWorkingDirectory, keys)
	cfg.Providers = maps.Clone(cfg.Providers)
	for providerName, pc := range cfg.Providers {
		pc.APIKey = keyFor(providerName)
		cfg.Providers[providerName] = pc
	}
	if cfg.Providers[name].APIKey == keyNotHeld {
		return config.Config{}, false
	}
	return cfg, true
}

type singleProvider struct {
	name    string
	backend provider.Provider
}

func (p singleProvider) Names() []string                           { return []string{p.name} }
func (p singleProvider) Get(name string) (provider.Provider, bool) { return p.backend, name == p.name }

var listingReasons = []string{
	configview.ListingUnsupported, configview.ListingAuthFailed, configview.ListingRateLimited, configview.ListingRejected,
	configview.ListingTimeout, configview.ListingUnreachable, configview.ListingServerError, configview.ListingMalformedResponse,
}

type listingAttempt struct {
	writer  fingerprint.EvidenceWriter
	before  configview.ListingExplanation
	reason  string
	outcome string
}

func listingResult(name string, inv configview.Inventory, err error) (string, string) {
	switch {
	case errors.Is(err, context.DeadlineExceeded):
		return "failed", configview.ListingTimeout
	case errors.Is(err, context.Canceled):
		return "cancelled", ""
	case err != nil:
		return "failed", "save_failed"
	case len(inv.Providers) != 1 || inv.Providers[0].Name != name:
		return "failed", "no_result"
	}
	p := inv.Providers[0]
	switch {
	case p.Reachable && p.Reason == "":
		return "listed", ""
	case p.Reachable || !slices.Contains(listingReasons, p.Reason):
		return "failed", "no_result"
	case p.Reason == configview.ListingUnsupported:
		return "unsupported", p.Reason
	default:
		return "failed", p.Reason
	}
}

// listOne is the only path to a provider's model listing. The store
// preflight, hardened client and publisher use the very same resolved config.
func (s *Service) listOne(ctx context.Context, sn *loadedSnapshot, t listingTarget, keys transientKeys) (attempt listingAttempt) {
	attempt.outcome = "skipped"
	name := t.Destination.Provider
	cfg, ok := s.modelConfig(sn, t, keys)
	if !ok || ctx.Err() != nil {
		return
	}
	writer := s.evidence.listingWriter(ctx)
	attempt.writer = writer
	if writer == nil {
		return
	}
	var err error
	s.evidence.read(ctx, func(reader fingerprint.EvidenceReader, _ string) {
		if reader == nil {
			err = errors.New("listing store unavailable")
			return
		}
		attempt.before, err = configview.ExplainListing(ctx, cfg, reader, name)
	})
	if err != nil || attempt.before.Unavailable != "" {
		return
	}
	pc := cfg.Providers[name]
	backend, tr, err := buildProviderOn(s.listingTransport(), providerTarget{destination: t.Destination, apiFormat: t.Format, apiKey: pc.APIKey, timeout: pc.Timeout.Duration}, s.userAgent)
	if err != nil {
		return
	}
	defer tr.CloseIdleConnections()
	if !currentModelTarget(sn, t) || ctx.Err() != nil {
		return
	}
	if _, ok := s.modelConfig(sn, t, keys); !ok {
		return
	}
	if t.Destination.Classification != "local" && !s.consent.Has(t.Destination.Digest) {
		return
	}
	inv, err := configio.RefreshInventory(ctx, singleProvider{name, backend}, nil, configio.WithPublish(writer, &cfg))
	attempt.outcome, attempt.reason = listingResult(name, inv, err)
	return
}

// An independent writer can win while a provider request is in flight.
// Only announce a result that still describes the visible observation.
func reconcileListingOutcomes(results []ListingOutcome, p SettingsProjection) {
	for i, r := range results {
		if r.Outcome == "cancelled" || r.Outcome == "skipped" {
			continue
		}
		j := slices.IndexFunc(p.Providers, func(row ProviderProjection) bool { return row.Name == r.Provider })
		if j < 0 {
			results[i].Outcome = "cancelled"
			continue
		}
		row := p.Providers[j]
		if (r.Outcome == "listed" && row.Listing == nil) || (r.Outcome != "listed" && row.ListingFailure == "") {
			results[i].Outcome = "cancelled"
		}
	}
}

func prioritizedCredentialRows(rows []credentialRow, targets []listingTarget) []credentialRow {
	if len(rows) <= 1 || len(targets) == 0 {
		return rows
	}
	targetNames := make(map[string]struct{}, len(targets))
	for _, t := range targets {
		targetNames[t.Destination.Provider] = struct{}{}
	}
	ordered := make([]credentialRow, 0, len(rows))
	for _, row := range rows {
		if _, ok := targetNames[row.Provider]; ok {
			ordered = append(ordered, row)
		}
	}
	for _, row := range rows {
		if _, ok := targetNames[row.Provider]; !ok {
			ordered = append(ordered, row)
		}
	}
	return ordered
}

// runListings has a single deadline covering all rows and any final key
// lookup. A superseded reply must not describe a different credential.
func (s *Service) runListings(ctx context.Context, sn *loadedSnapshot, targets []listingTarget, stored transientKeys) ([]ListingOutcome, transientKeys) {
	// A slow tags/show loop must leave time to revalidate the observed
	// credential. Give the OS probe and a quiet read part of the same minute.
	network := ctx
	if deadline, ok := ctx.Deadline(); ok {
		reserve := min(storeProbeTimeout+storeQuietTimeout, time.Until(deadline)/8)
		var cancel context.CancelFunc
		network, cancel = context.WithDeadline(ctx, deadline.Add(-reserve))
		defer cancel()
	}
	out := skippedListings(targets)
	attempts := make([]listingAttempt, len(targets))
	keys := make(transientKeys)
	for i, t := range targets {
		if network.Err() != nil {
			break
		}
		// Resolve just in time. A previous provider may have occupied the
		// network for seconds, during which an OS item could have changed.
		name := t.Destination.Provider
		account := credentialAccount(name, t.Destination.Endpoint)
		current := s.selectedListingKeys(network, sn, name, s.creds.begin())
		if saved, ok := stored[account]; ok && saved.key != current[account].key {
			continue // the key that was approved and saved has already changed
		}
		maps.Copy(keys, current)
		attempts[i] = s.listOne(network, sn, t, current)
		out[i].Outcome = attempts[i].outcome
	}
	// Compare private resolved bytes after a fresh read. Prioritize listed
	// targets so slow unrelated store rows cannot starve target revalidation.
	var fresh transientKeys
	if ctx.Err() == nil && sn.loaded.Origin != originWorkingDirectory {
		fresh = s.refreshCredentials(ctx, prioritizedCredentialRows(sn.credRows, targets), false, s.creds.begin())
	}
	s.bindingGate.RLock()
	defer s.bindingGate.RUnlock()
	for i, t := range targets {
		a := attempts[i]
		if a.outcome == "" || a.outcome == "skipped" || a.outcome == "cancelled" {
			continue
		}
		name := t.Destination.Provider
		cfg, ok := s.modelConfig(sn, t, fresh)
		if !ok || ctx.Err() == context.Canceled || sn != s.snapshotOrBuild() || !currentModelTarget(sn, t) {
			out[i].Outcome = "cancelled"
			continue
		}
		pc := cfg.Providers[name]
		if k, found := keys[credentialAccount(name, t.Destination.Endpoint)]; found && k.key != pc.APIKey {
			out[i].Outcome = "cancelled"
			continue
		}
		s.evidence.recordListing(name, pc, a.before, a.reason, a.writer)
	}
	return out, fresh
}
