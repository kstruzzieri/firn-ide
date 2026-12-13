package ai

import (
	"context"
	"errors"
	"log"
	"maps"
	"strings"
	"sync"
	"time"

	"github.com/kstruzzieri/go-llm/config"
	"github.com/kstruzzieri/go-llm/configview"
	"github.com/kstruzzieri/go-llm/fingerprint"
	"github.com/kstruzzieri/go-llm/provider"
)

// Capability store statuses (#459). The first three are go-llm's
// fingerprint.StoreStatus values; unreadable is Firn's: the store opened but a
// read failed, so the explanation fell back to the configuration, the catalog
// and the model type.
const (
	capabilityStoreFile       = string(fingerprint.StoreFile)
	capabilityStoreMemoryOnly = string(fingerprint.StoreMemoryOnly)
	capabilityStoreDisabled   = string(fingerprint.StoreDisabled)
	capabilityStoreUnreadable = "unreadable"
)

// keyNotHeld is the credential Firn explains under for a provider whose key it
// does not hold (a keychain key that is not the agent's). go-llm reads a key
// holding "${" as unresolved: capability rows still explain, and no listing,
// no access row and no listing-derived digest are read for it. It lives only in
// the private copy explainEvidence builds, never in a config the runtime sends
// with.
const keyNotHeld = "${FIRN_KEY_NOT_HELD}"

// evidenceStore is the Service's handle on go-llm's shared capability store
// (fingerprint.OpenSharedStore). Reads and explicit listing publications borrow
// one handle under mu. Opening validates the current root. A retry or rebind
// may recover the file, but an equivalent fallback keeps the existing memory
// store, which holds this session's only copy of its listings and evidence.
type evidenceStore struct {
	mu       sync.Mutex
	getenv   func(string) string
	now      func() time.Time
	root     string
	binding  uint64 // reject a publisher captured before a rebind, even back to the same root
	store    *fingerprint.SharedStore
	openedAt time.Time
	warned   string // the last state logged, so a retry that falls back the same way stays quiet
	closed   bool
	listings listingSession // bounded and protected by mu
}

// storeRetryInterval is how long a memory-only or disabled store is kept
// before the file is tried again.
const storeRetryInterval = 30 * time.Second

func newEvidenceStore(getenv func(string) string) *evidenceStore {
	return &evidenceStore{getenv: getenv, now: time.Now}
}

// rebind records the repository root the next open validates against.
func (e *evidenceStore) rebind(root string) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if root == e.root {
		return
	}
	e.root = root
	e.binding++
	e.warned = "" // a new root's fallback is news even when it is the same
	if e.store != nil && e.store.Status() == fingerprint.StoreMemoryOnly {
		e.openedAt = time.Time{} // try the new root on the next read
		return
	}
	if err := e.closeLocked(); err != nil {
		log.Printf("ai: capability store close on rebind failed") // no cause: it can name a path (§5.4)
	}
}

// read runs fn with the store's reader and status, holding the handle for
// fn's duration so Close never closes it under a reader. A nil reader means
// the store is disabled or closed.
func (e *evidenceStore) read(ctx context.Context, fn func(fingerprint.EvidenceReader, string)) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.closed {
		fn(nil, capabilityStoreDisabled)
		return
	}
	if e.store == nil || (e.store.Status() != fingerprint.StoreFile && e.now().Sub(e.openedAt) >= storeRetryInterval) {
		s, err := fingerprint.OpenSharedStore(ctx, e.getenv, e.root)
		if err != nil {
			// Misuse only (a nil ctx or getenv); never the normal fallback.
			log.Printf("ai: capability store not opened") // no cause (§5.4)
			fn(nil, capabilityStoreDisabled)
			return
		}
		// The status, and whether go-llm warned, only: its warning names
		// paths, which stay out of the host log (§5.4). A file store opens
		// with one when pruning found damage. Logged once per state, not per
		// retry.
		st := string(s.Status())
		if s.Warning() != "" {
			st += " with a warning"
		}
		if st != capabilityStoreFile && st != e.warned {
			log.Printf("ai: capability store is %s", st)
		}
		e.warned = st
		e.openedAt = e.now()
		if e.store != nil && e.store.Status() == fingerprint.StoreMemoryOnly && s.Status() != fingerprint.StoreFile {
			// A disabled candidate (e.g. a cancelled open) is no improvement either.
			if err := s.Close(); err != nil {
				log.Printf("ai: closing candidate capability store failed")
			}
		} else {
			if err := e.closeLocked(); err != nil {
				log.Printf("ai: closing replaced capability store failed")
			}
			e.store = s
		}
	}
	status := string(e.store.Status())
	if r := e.store.Log(); r != nil {
		fn(r, status)
		return
	}
	fn(nil, status)
}

func (e *evidenceStore) close() error {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.closed = true
	return e.closeLocked()
}

func (e *evidenceStore) closeLocked() error {
	if e.store == nil {
		return nil
	}
	err := e.store.Close()
	e.store = nil
	e.listings = listingSession{}
	return err
}

// modelEvidence is go-llm's explanation of one (provider, model), and the
// masks Firn's gates read from it.
type modelEvidence struct {
	facts  []provider.CapabilityFact
	access *configview.AccessFact
	// yes and no are the counted answers (countedMasks). Every other
	// capability is unknown.
	yes, no provider.Capability
	// unavailable: go-llm could not explain this model at all (its provider
	// has no evidence binding, for example an endpoint it cannot
	// canonicalize). Every capability is unknown.
	unavailable bool
	// unlisted: when the selector holds an explicit list, the counted answers
	// go-llm gives once no role on it holds one (withoutLists): what a draft
	// that takes the list away leaves the model answering.
	unlisted                bool
	unlistedYes, unlistedNo provider.Capability
}

// capabilityEvidence is one read of the capability store over one config.
// The zero value has read nothing: every capability of every model is
// unknown.
type capabilityEvidence struct {
	status string
	models map[modelSelector]modelEvidence
	// listings carries only filtered identifiers and closed-vocabulary states.
	listings map[string]listingView
}

// masks returns the counted yes mask and the known (yes or no) mask for a
// selector. A selector the read did not cover is wholly unknown.
func (ev capabilityEvidence) masks(sel modelSelector) (yes, known provider.Capability) {
	m := ev.models[sel]
	return m.yes, m.yes | m.no
}

// verdict evaluates floor against the selector's counted evidence: eligible
// only when every required capability is a counted yes, ineligible when any is
// a counted no, unknown otherwise.
func (ev capabilityEvidence) verdict(sel modelSelector, floor provider.Capability) provider.CapVerdict {
	yes, known := ev.masks(sel)
	verdict, _ := provider.EvaluateCaps(floor, yes, known)
	return verdict
}

// countedMasks is Firn's one counting rule over go-llm's facts: a capability
// counts as yes or no only when the fact says yes or no and its winning answer
// was saved. go-llm's CapabilityMasks does not drop an Unsaved fact, and an
// answer whose save failed must not open a gate (#459, design 3.6).
func countedMasks(facts []provider.CapabilityFact) (yes, no provider.Capability) {
	kept := make([]provider.CapabilityFact, 0, len(facts))
	for _, f := range facts {
		if !f.Unsaved {
			kept = append(kept, f)
		}
	}
	yes, no, _ = provider.CapabilityMasks(kept)
	return yes, no
}

// loadCatalog parses go-llm's embedded catalog once. It does no I/O, and a
// nil catalog (a parse failure) only removes the catalog tier.
var loadCatalog = sync.OnceValue(func() *provider.Catalog {
	c, err := provider.LoadCatalog()
	if err != nil {
		log.Printf("ai: model catalog unavailable: %v", err)
		return nil
	}
	return c
})

// explainPurpose says what an explain covers beyond each model's counted
// answers, which is all a gate reads.
type explainPurpose uint8

const (
	// forGate: each model's counted answers, for a verdict.
	forGate explainPurpose = iota
	// forProfile: a page projection with no keys held (a saved profile): adds
	// each listed selector's unlisted answers.
	forProfile
	// forPage: a page projection: adds the unlisted answers and each
	// provider's current-key listing.
	forPage
)

// explainEvidence explains every model in cfg through go-llm's offline readers
// (go-llm#736), and what purpose adds: for a page, each listed selector's
// answers with its lists removed, and each provider's listing. It sends
// nothing. Native capability reads also consult the private digest partition.
//
// keyFor selects the account whose listing and access may be shown. The
// capability digest follows the credential the transport actually sends.
// Both use private copies, so a keyNotHeld marker never reaches a config
// anything sends with. A failed read re-explains with no store (the
// explicit list, the catalog, the type) and reports the store unreadable. A
// done ctx is the only error.
//
// only, when non-nil, limits the read to that one selector (a gate that needs
// one model's answer reads one model).
func explainEvidence(ctx context.Context, cfg *config.Config, keyFor func(name string) string,
	reader fingerprint.EvidenceReader, status string, purpose explainPurpose, only *modelSelector,
) (capabilityEvidence, error) {
	return (*evidenceStore)(nil).explainEvidence(ctx, cfg, keyFor, reader, status, purpose, only)
}

// explainEvidence runs inside read. Standalone callers pass a nil receiver
// and have no session state.
func (e *evidenceStore) explainEvidence(ctx context.Context, cfg *config.Config, keyFor func(name string) string,
	reader fingerprint.EvidenceReader, status string, purpose explainPurpose, only *modelSelector,
) (capabilityEvidence, error) {
	ev := capabilityEvidence{status: status, models: map[modelSelector]modelEvidence{}}
	if cfg == nil {
		return ev, ctx.Err()
	}
	// Limited projections omit every model and listing. Read just the agent
	// for its diagnostic, keeping all roles in cfg for selector-wide policy.
	// Apply's gates still need the complete set of affected models.
	if purpose != forGate && only == nil && exceedsProjectionBounds(cfg) {
		role, ok := cfg.RoleForUseCase(useCaseAgent)
		m := cfg.RoleConfig(role)
		if !ok || m == nil {
			return ev, ctx.Err()
		}
		only = &modelSelector{provider: m.Provider, model: m.Name}
		purpose = forGate
	}
	private, caller := *cfg, *cfg
	private.Providers = make(map[string]config.ProviderConfig)
	caller.Providers = make(map[string]config.ProviderConfig)
	for name, pc := range cfg.Providers {
		if purpose == forGate && only != nil && name != only.provider {
			continue
		}
		pc.APIKey = keyFor(name)
		private.Providers[name] = pc
		// buildProviderOn sends native Ollama requests anonymously, even
		// on the LAN or with a key in Settings. Its model digest therefore
		// follows the latest anonymous observation, even after a key lookup.
		if pc.APIFormat == "" || pc.APIFormat == fingerprint.AdapterOllama {
			pc.APIKey = ""
		}
		caller.Providers[name] = pc
	}
	catalog := loadCatalog()
	capabilityReader := reader
	if reader != nil {
		capabilityReader = &ollamaDigestReader{EvidenceReader: reader}
	}
	var listed map[modelSelector][]string
	if purpose != forGate {
		listed = selectorCapabilityOverrides(cfg)
	}
	for _, m := range cfg.Models {
		sel := modelSelector{provider: m.Provider, model: m.Name}
		if _, done := ev.models[sel]; done || m.Provider == "" || m.Name == "" || (only != nil && sel != *only) {
			continue
		}
		key := provider.ModelKey{Provider: m.Provider, Model: m.Name}
		// read is this model's reader: nil once the store has failed it, so
		// the second read below does not try a store the first could not read.
		read := capabilityReader
		explain := func(c config.Config) (configview.CapabilityExplanation, error) {
			exp, err := configview.ExplainCapabilities(ctx, c, read, catalog, key)
			if errors.Is(err, provider.ErrEvidenceUnreadable) {
				ev.status = capabilityStoreUnreadable
				read = nil
				exp, err = configview.ExplainCapabilities(ctx, c, nil, catalog, key)
			}
			return exp, err
		}
		exp, err := explain(caller)
		if cerr := ctx.Err(); cerr != nil {
			return capabilityEvidence{}, cerr
		}
		if err != nil {
			ev.models[sel] = modelEvidence{unavailable: true}
			continue
		}
		yes, no := countedMasks(exp.Capabilities)
		me := modelEvidence{facts: exp.Capabilities, access: exp.Access, yes: yes, no: no}
		if _, ok := listed[sel]; ok {
			open, oerr := explain(*withoutLists(&caller, sel))
			if cerr := ctx.Err(); cerr != nil {
				return capabilityEvidence{}, cerr
			}
			if oerr != nil {
				// No cause: it can name an endpoint (§5.4). The page reads the
				// missing answers as not verified, which never lets a draft
				// through that Apply refuses.
				log.Printf("ai: capability evidence for %s/%s without its list could not be explained", sel.provider, sel.model)
			} else {
				me.unlisted = true
				me.unlistedYes, me.unlistedNo = countedMasks(open.Capabilities)
			}
		}
		if accountKey := private.Providers[m.Provider].APIKey; accountKey != caller.Providers[m.Provider].APIKey {
			// Never show the anonymous account's access for another key.
			// Only a page holding that key needs the separate access read.
			me.access = nil
			if purpose == forPage && accountKey != keyNotHeld && read != nil {
				read = reader // account-specific access uses the unmodified reader
				account, err := explain(private)
				if cerr := ctx.Err(); cerr != nil {
					return capabilityEvidence{}, cerr
				}
				if err == nil {
					me.access = account.Access
				}
			}
		}
		ev.models[sel] = me
	}
	if purpose != forPage {
		return ev, nil
	}
	ev.listings = make(map[string]listingView, len(private.Providers))
	if e != nil {
		e.listings.prune(private.Providers, e.now())
	}
	secret := private.SecretMatcher()
	for name := range private.Providers {
		listing, err := e.readListing(ctx, private, name, reader, secret)
		if cerr := ctx.Err(); cerr != nil {
			return capabilityEvidence{}, cerr
		}
		if errors.Is(err, provider.ErrEvidenceUnreadable) {
			ev.status = capabilityStoreUnreadable
		}
		ev.listings[name] = listing
	}
	return ev, nil
}

// configOnlyEvidence explains cfg with no store: the explicit list, the
// catalog and the type. It is what Firn's gates read where no store is in
// reach (a package-level caller with no Service, a test).
// It covers a profile page's projection too (forProfile); with no store that
// costs no I/O.
func configOnlyEvidence(cfg *config.Config) capabilityEvidence {
	ev, _ := explainEvidence(context.Background(), cfg, keyAsLoaded(cfg), nil, capabilityStoreDisabled, forProfile, nil)
	return ev
}

// evidenceExplainer reads the capability evidence for a config: the
// Service's store read (Service.explainer), or nil for configOnlyEvidence.
// only limits the read to one selector; purpose says what it covers.
type evidenceExplainer func(cfg *config.Config, only *modelSelector, purpose explainPurpose) capabilityEvidence

func (e evidenceExplainer) explain(cfg *config.Config, only *modelSelector, purpose explainPurpose) capabilityEvidence {
	if e == nil {
		// No store: the listing needs one, so a page reads as a profile does.
		if purpose == forPage {
			purpose = forProfile
		}
		ev, _ := explainEvidence(context.Background(), cfg, keyAsLoaded(cfg), nil, capabilityStoreDisabled, purpose, only)
		return ev
	}
	return e(cfg, only, purpose)
}

// prospectiveRole names the stand-in role withSelector adds. It is not a
// valid go-llm role name, so it can never collide with an authored one.
const prospectiveRole = "\x00firn-prospective"

// withSelector returns a shallow copy of cfg with a stand-in role on sel of
// modelType, holding no list: what go-llm will explain for sel once the role
// an Apply routes there has joined it. The stand-in's type joins the
// selector's type union exactly as the routed role's will (a dense role
// joining an embedding model's selector adds chat, generate and stream), and
// an explicit list on the selector still answers for every capability. The
// copy is only ever explained, never saved or sent with.
//
// role, when non-empty, is the role a retarget moves: it is the one that
// joins, so it leaves its old model and type behind rather than adding its
// new type beside its old one.
func withSelector(cfg *config.Config, sel modelSelector, modelType, role string) *config.Config {
	out := *cfg
	out.Models = maps.Clone(cfg.Models)
	if out.Models == nil {
		out.Models = map[string]config.ModelConfig{}
	}
	if role != "" {
		delete(out.Models, role)
	}
	out.Models[prospectiveRole] = config.ModelConfig{Name: sel.model, Provider: sel.provider, Type: modelType}
	return &out
}

// keyAsLoaded explains each provider under the key its config holds, or the
// keyNotHeld marker for an unexpanded reference (go-llm treats both "${"
// spellings the same).
func keyAsLoaded(cfg *config.Config) func(string) string {
	return func(name string) string {
		if cfg == nil {
			return ""
		}
		key := cfg.Providers[name].APIKey
		if strings.Contains(key, "${") {
			return keyNotHeld
		}
		return key
	}
}

// withoutLists returns a shallow copy of cfg in which no role on sel holds an
// explicit list: what go-llm will answer for sel once its list is removed.
func withoutLists(cfg *config.Config, sel modelSelector) *config.Config {
	out := *cfg
	out.Models = maps.Clone(cfg.Models)
	for role, m := range out.Models {
		if m.Provider == sel.provider && m.Name == sel.model && len(m.Capabilities) > 0 {
			m.Capabilities = nil
			out.Models[role] = m
		}
	}
	return &out
}
