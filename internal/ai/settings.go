package ai

import (
	"errors"
	"slices"
	"sort"
	"strings"
	"unicode"

	"github.com/kstruzzieri/go-llm/agent"
	"github.com/kstruzzieri/go-llm/config"
	"github.com/kstruzzieri/go-llm/provider"
)

// Response bounds for the settings projection (mirrored exactly by the
// frontend validators and the testdata/settings_contract corpus). All string
// limits are UTF-8 BYTE counts — the TypeScript mirror measures
// TextEncoder-encoded byte length, never UTF-16 code units — so the two
// validators agree on every input. Exceeding a bound never redefines go-llm
// validity: the runtime target still resolves, the projection is withheld as
// state "limited" instead.
const (
	maxProjectionEntries       = 256
	maxProjectionIdentifierLen = 256
	maxProjectionEndpointLen   = 1024
	// §5.6 profile description bound — its own constant, so retuning the
	// endpoint bound never silently retunes descriptions.
	maxProfileDescriptionLen = 1024
	// A model entry's authored note (config `description`), byte-bounded like
	// the profile description: a long note is trimmed, never a reason to
	// withhold the projection as "limited" (exceedsProjectionBounds leaves
	// notes out on purpose).
	maxModelDescriptionLen = 1024
	// maxProjectionDiagnostics is the contract cap (fixed by the TS validator
	// and the shared corpus — never raise it without a breaking-change
	// review). appendDiagnostic always emits, in order, at most one
	// agent/document-state diagnostic (agentRouteDiagnostics or
	// selectedAgentBlockingDiagnostic), then the readOnly diagnostic, then
	// the not-editable diagnostic, BEFORE the per-provider
	// provider_endpoint_unsupported and provider_name_invalid notices (up to
	// two for each of maxProjectionEntries providers). The builder can
	// therefore want up to 2*maxProjectionEntries+3 entries; appendDiagnostic
	// silently drops whatever doesn't fit past the cap. That's safe: a
	// blocking agent/readOnly/not-editable diagnostic always lands within
	// the first few appends and is never the one truncated, and a dropped
	// non-blocking provider notice is cosmetic — that provider's row still
	// projects, just without its own diagnostic line.
	maxProjectionDiagnostics = maxProjectionEntries + 1
)

// Slice A diagnostic-code allowlist. The frontend validator mirrors this list
// byte-for-byte; grow both sides in the same change.
const (
	codeConfigMissing         = "config_missing"
	codeJSONInvalid           = "json_invalid"
	codeConfigInvalid         = "config_invalid"
	codeAgentRoleMissing      = "agent_role_missing"
	codeAgentCapsInsufficient = "agent_capabilities_insufficient"
	// codeAgentCapsUnverified: the agent model's chat, stream or tool_call
	// has no answer yet (#459). Never "insufficient": unknown is not a no.
	codeAgentCapsUnverified         = "agent_capabilities_unverified"
	codeProviderEndpointUnsupported = "provider_endpoint_unsupported"
	codeProjectionLimited           = "projection_limited"
	codeDuplicateKeys               = "duplicate_keys"
	codeProviderRequired            = "provider_required"
	codeProviderNameInvalid         = "provider_name_invalid"
	codeProviderEndpointInvalid     = "provider_endpoint_invalid"
	codeProviderFormatInvalid       = "provider_format_invalid"
	codeSlotPolicyInvalid           = "slot_policy_invalid"
	codeModelInvalid                = "model_invalid"
	codeThinkInvalid                = "think_invalid"
	codeProviderNotFound            = "provider_not_found"
	codeDefaultsInvalid             = "defaults_invalid"
	codeKeyReferenceMalformed       = "key_reference_malformed"
	codeKeyReferenceUnavailable     = "key_reference_unavailable"
	codeKeyReferenceRefused         = "key_reference_refused"
	codeSelectorConflict            = "selector_conflict"
	codeIdentifierNotEditable       = "identifier_not_editable"
	// Write/action codes. They never arise from a load: the apply pipeline
	// maps upstream action failures and its own refusals (consent and save
	// failures, credential-store refusals and failures) onto them, and request
	// validation maps its one caller-actionable break — a key value that is
	// empty or over the size limit — onto codeKeyValueInvalid. Since go-llm
	// v0.7.0 a load can raise upstream invalid_argument (a provider's bad
	// cache_affinity), but mapConfigDiagnostic reports that as
	// codeConfigInvalid naming the provider, not as codeInvalidArgument. They
	// share one vocabulary with the projection because they share one
	// SettingsDiagnostic type across the boundary (spec §5.6).
	codeInvalidArgument            = "invalid_argument"
	codeRoleNotFound               = "role_not_found"
	codeProviderExists             = "provider_exists"
	codeProviderInUse              = "provider_in_use"
	codeEligibilityIneligible      = "eligibility_ineligible"
	codeEligibilityUnknown         = "eligibility_unknown"
	codeKeyValueInvalid            = "key_value_invalid"
	codeProfileSourceUnavailable   = "profile_source_unavailable"
	codeConsentStoreFailed         = "consent_store_failed"
	codeConfigSaveFailed           = "config_save_failed"
	codeKeyStoreLimit              = "key_store_limit"
	codeKeyDestinationChanged      = "key_destination_changed"
	codeKeyWorkingDirectoryRefused = "key_working_directory_refused"
	codeCredentialStoreFailed      = "credential_store_failed"
	codeKeyMigrationConflict       = "key_migration_conflict"
)

// settingsDiagnosticCodes enumerates every code the builder can emit, in the
// contract's canonical order.
var settingsDiagnosticCodes = []string{
	codeConfigMissing,
	codeJSONInvalid,
	codeConfigInvalid,
	codeAgentRoleMissing,
	codeAgentCapsInsufficient,
	codeAgentCapsUnverified,
	codeProviderEndpointUnsupported,
	codeProjectionLimited,
	codeDuplicateKeys,
	codeProviderRequired,
	codeProviderNameInvalid,
	codeProviderEndpointInvalid,
	codeProviderFormatInvalid,
	codeSlotPolicyInvalid,
	codeModelInvalid,
	codeThinkInvalid,
	codeProviderNotFound,
	codeDefaultsInvalid,
	codeKeyReferenceMalformed,
	codeKeyReferenceUnavailable,
	codeKeyReferenceRefused,
	codeSelectorConflict,
	codeIdentifierNotEditable,
	codeInvalidArgument,
	codeRoleNotFound,
	codeProviderExists,
	codeProviderInUse,
	codeEligibilityIneligible,
	codeEligibilityUnknown,
	codeKeyValueInvalid,
	codeProfileSourceUnavailable,
	codeConsentStoreFailed,
	codeConfigSaveFailed,
	codeKeyStoreLimit,
	codeKeyDestinationChanged,
	codeKeyWorkingDirectoryRefused,
	codeCredentialStoreFailed,
	codeKeyMigrationConflict,
}

// firnUseCaseFloors is THE Firn capability floor table: the minimum a model
// must support for a use case. It is the one Go source of truth
// (testdata/settings_use_case_floors.json is the same table, shared with the
// TypeScript mirror), and the agent row is the run path's own value so a
// write can never accept a model the runtime would then refuse. It is
// Golem's table for the same models.json except for completion and code-review
// (TestFirnFloorsMatchGolem). Firn defers completion because insert is never
// derived from a model type (#493). Apply checks a floor only for
// agent and the use cases it touches (decision 12). A use case absent from
// this table has no Firn requirement — upstream's eligibility gate evaluates
// it as unknown, and a request that touches it must confirm it explicitly
// (§3.3 confirmUnknownUseCases).
var firnUseCaseFloors = map[string]provider.Capability{
	useCaseAgent:           requiredAgentCaps,
	"analysis":             agent.ModelCallCapabilities(false),
	"chat":                 agent.ModelCallCapabilities(false),
	"embedding":            provider.CapEmbed,
	config.UseCasePlanning: agent.ModelCallCapabilities(true),
}

// useCaseAgent is the one use case Firn's own run path resolves.
const useCaseAgent = "agent"

// CredentialStoreProjection describes the host OS credential store backend and
// its last-probed availability state.
type CredentialStoreProjection struct {
	Backend string `json:"backend"` // keychain | credential_manager | secret_service | none
	State   string `json:"state"`   // available | unavailable | locked | unchecked (never observed)
}

// SettingsProjection is the Wails-facing read-only view of the effective Golem
// configuration. It never carries filesystem paths, raw JSON, API keys,
// environment variable names, or raw go-llm error text. Revision is present
// only for Ready/Limited (a loaded document); ReadOnly is the go-llm document
// fact, Editable is the Firn identity-safety fact — they can diverge (a
// duplicate-only document is ReadOnly but still Editable).
type SettingsProjection struct {
	State           string                     `json:"state"`        // missing | invalid | limited | ready
	SourceOrigin    string                     `json:"sourceOrigin"` // none | env | working_directory | user_config | legacy
	Revision        string                     `json:"revision,omitempty"`
	ReadOnly        bool                       `json:"readOnly"`
	Editable        bool                       `json:"editable"`
	CredentialStore *CredentialStoreProjection `json:"credentialStore,omitempty"`
	// CapabilityStore is what backs go-llm's shared capability store (#459):
	// file | memory-only | disabled | unreadable. Empty when no store was
	// read for this projection (a load that failed, a profile preview).
	CapabilityStore string               `json:"capabilityStore,omitempty"`
	Routes          []RouteProjection    `json:"routes"`
	Models          []ModelProjection    `json:"models"`
	Providers       []ProviderProjection `json:"providers"`
	Diagnostics     []Diagnostic         `json:"diagnostics"`
}

// CapabilityFacts is an Apply request's capability facts for a route's model:
// the capabilities it has and those whose answer is known. The projection
// carries ModelCapabilityFacts instead; the server never trusts these for a
// gate (#459).
type CapabilityFacts struct {
	Caps      []string `json:"caps"`
	KnownCaps []string `json:"knownCaps"`
}

// ModelCapabilityFacts is what go-llm's evidence says about a model (#459):
// Caps the capabilities a source answered yes to, KnownCaps those answered
// yes or no (an answer whose save failed counts as neither), and Evidence
// one entry per canonical capability, in canonical order, saying where each
// answer came from.
type ModelCapabilityFacts struct {
	Caps      []string             `json:"caps"`
	KnownCaps []string             `json:"knownCaps"`
	Evidence  []CapabilityEvidence `json:"evidence"`
}

// SettingsReloadResult is the Wails-facing reload outcome. Busy means the
// idle barrier rejected the reload and Projection is the unchanged current
// snapshot's.
type SettingsReloadResult struct {
	Busy       bool               `json:"busy"`
	Projection SettingsProjection `json:"projection"`
}

// RouteProjection is one defaults.* entry: use case -> model role.
type RouteProjection struct {
	UseCase string `json:"useCase"`
	Role    string `json:"role"`
}

// ModelProjection is one models-map entry. Role is the map key (a role name);
// ModelName is the provider's model ID — different namespaces, both shown.
// EffectiveCapabilities is this model's own canonical ResolvedCapabilities();
// CapabilityFacts is go-llm's evidence for the model (#459);
// ExposedCapabilities is what a selector-sharing mutation would actually
// apply (selectorCapabilityOverrides).
// CapabilityOverride is THIS role's own explicit Capabilities value, canonical,
// absent for a role that derives its set from its type (#335). It is per role,
// like ThinkMode, because ownership is what the editor's pre-check needs: a
// route joining the selector must agree with an explicit override
// (selectorPairConflict compares explicit sets only) for as long as a role
// that OWNS one is still on the selector, and a deriving sibling locks
// nothing — even while ExposedCapabilities shows it the folded override.
// Validation makes every owner on a selector agree, so where present the
// value is also the selector's.
// RoutedUseCases lists every use case reaching this role (directly or through
// a fallback chain); Fallbacks is the role's own authored chain, in order,
// absent when it has none (#311: the editor names HOW a use case reaches a
// model it never routes to directly). FallbackFor lists the roles that name
// this role as a fallback, even if no use case reaches them. Removable is
// true when neither a route nor a fallback references the role.
//
// HasThinkTags/HasSlots are EXISTENCE facts only: a real model retarget drops
// these authored, model-specific members, so the editor has to disclose the
// loss before staging. The values themselves never cross the boundary.
// HasPrice/HasQualityCtxCeiling are existence facts too: go-llm clears both,
// without asking, when the role moves to another provider or model, and keeps
// both on an edit that stays on the same one, so the editor says so rather
// than asks.
//
// Description is the entry's authored note (config `description`): prose,
// not an identifier. ASCII line breaks, tabs, NEL (U+0085), and the Unicode
// LINE/PARAGRAPH SEPARATORS (U+2028/U+2029) collapse to single spaces, every
// other Cc/Cf rune bar the zero width joiner (U+200D) is scrubbed to U+FFFD,
// the result is trimmed to maxModelDescriptionLen bytes without splitting a
// rune, and a note that is blank after that is absent.
type ModelProjection struct {
	Role                  string               `json:"role"`
	ModelName             string               `json:"modelName"`
	Provider              string               `json:"provider"`
	Type                  string               `json:"type"`
	Description           string               `json:"description,omitempty"`
	Parameters            string               `json:"parameters,omitempty"`
	ContextWindow         int                  `json:"contextWindow,omitempty"`
	Dimensions            int                  `json:"dimensions,omitempty"`
	EffectiveCapabilities []string             `json:"effectiveCapabilities"`
	CapabilityFacts       ModelCapabilityFacts `json:"capabilityFacts"`
	// UnlistedFacts is present when the selector holds an explicit list: the
	// saved yes and yes-or-no answers go-llm gives once no role on it holds
	// one, so the page can judge a draft that takes the list away the way
	// Apply will (#459).
	UnlistedFacts *CapabilityFacts `json:"unlistedFacts,omitempty"`
	// Access is the newest access answer for this model under the provider's
	// current key (#459); absent when there is none or Firn does not hold
	// the key.
	Access              *ModelAccess `json:"access,omitempty"`
	ExposedCapabilities []string     `json:"exposedCapabilities"`
	// Omitted, never empty: the frontend reads absence as "none".
	CapabilityOverride   []string `json:"capabilityOverride,omitempty"`
	ThinkMode            string   `json:"thinkMode"`
	RoutedUseCases       []string `json:"routedUseCases"`
	Fallbacks            []string `json:"fallbacks,omitempty"`
	FallbackFor          []string `json:"fallbackFor,omitempty"`
	HasThinkTags         bool     `json:"hasThinkTags"`
	HasSlots             bool     `json:"hasSlots"`
	HasPrice             bool     `json:"hasPrice"`
	HasQualityCtxCeiling bool     `json:"hasQualityCtxCeiling"`
	Removable            bool     `json:"removable"`
}

// clone deep-copies every slice a projection owns. Settings() and
// ReloadSettings() hand their value to the Wails layer, which may keep or edit
// it; without this, one caller's edit would rewrite the cached snapshot that
// the next caller reads.
func (p SettingsProjection) clone() SettingsProjection {
	out := p
	if p.CredentialStore != nil {
		cs := *p.CredentialStore
		out.CredentialStore = &cs
	}
	out.Routes = slices.Clone(p.Routes)
	out.Providers = slices.Clone(p.Providers)
	out.Diagnostics = slices.Clone(p.Diagnostics)
	out.Models = slices.Clone(p.Models)
	for i := range out.Models {
		m := &out.Models[i]
		m.EffectiveCapabilities = slices.Clone(m.EffectiveCapabilities)
		m.ExposedCapabilities = slices.Clone(m.ExposedCapabilities)
		m.CapabilityOverride = slices.Clone(m.CapabilityOverride)
		m.RoutedUseCases = slices.Clone(m.RoutedUseCases)
		m.Fallbacks = slices.Clone(m.Fallbacks)
		m.FallbackFor = slices.Clone(m.FallbackFor)
		m.CapabilityFacts = m.CapabilityFacts.clone()
		m.Access = m.Access.clone()
		if m.UnlistedFacts != nil {
			u := CapabilityFacts{Caps: slices.Clone(m.UnlistedFacts.Caps), KnownCaps: slices.Clone(m.UnlistedFacts.KnownCaps)}
			m.UnlistedFacts = &u
		}
	}
	for i := range out.Providers {
		row := &out.Providers[i]
		row.Listing = row.Listing.clone()
		row.Named = row.Named.clone()
	}
	return out
}

func (f ModelCapabilityFacts) clone() ModelCapabilityFacts {
	f.Caps = slices.Clone(f.Caps)
	f.KnownCaps = slices.Clone(f.KnownCaps)
	f.Evidence = slices.Clone(f.Evidence)
	for i := range f.Evidence {
		f.Evidence[i] = f.Evidence[i].clone()
	}
	return f
}

func (a *ModelAccess) clone() *ModelAccess {
	if a == nil {
		return nil
	}
	c := *a
	return &c
}

func (l *ProviderListing) clone() *ProviderListing {
	if l == nil {
		return nil
	}
	c := *l
	c.Models = slices.Clone(l.Models)
	c.Choices = slices.Clone(l.Choices)
	for i := range c.Choices {
		m := &c.Choices[i]
		m.CapabilityFacts = m.CapabilityFacts.clone()
		m.Access = m.Access.clone()
	}
	return &c
}

// ProviderProjection is one provider. Endpoint is the NormalizeEndpoint
// canonical form, "" when not derivable (Classification then "unknown").
// An unresolved environment reference fails the document load. Settings shows
// the affected provider from the typed, sanitized diagnostic alone; the
// invalid projection contains no provider records.
type ProviderProjection struct {
	Name             string `json:"name"`
	Endpoint         string `json:"endpoint"`
	Classification   string `json:"classification"` // local | remote | unknown
	APIFormat        string `json:"apiFormat"`
	CredentialState  string `json:"credentialState"`  // none | available | reference_unavailable | store_unavailable | store_locked | store_skipped | store_unchecked
	CredentialSource string `json:"credentialSource"` // none | store | file | env
	KeyMigratable    bool   `json:"keyMigratable"`
	// Listing is the provider's model listing for its current key (#459);
	// absent when there is none, or Firn does not hold the key.
	Listing        *ProviderListing `json:"listing,omitempty"`
	Named          *ProviderListing `json:"named,omitempty"`
	ListingState   string           `json:"listingState,omitempty"`
	ListingFailure string           `json:"listingFailure,omitempty"`
}

// Diagnostic is one allowlisted configuration finding. SubjectName is a
// length-bounded role/model/provider/use_case name; never a path or value.
type Diagnostic struct {
	Code        string `json:"code"`
	SubjectKind string `json:"subjectKind"` // "" | role | model | provider | use_case
	SubjectName string `json:"subjectName"`
	Blocking    bool   `json:"blocking"`
}

// mapConfigDiagnostic maps a go-llm config.Diagnostic onto the closed Slice-A
// Firn diagnostic vocabulary. Every upstream ErrorCode this pinned go-llm
// version can emit (config/diagnostic.go) is listed explicitly; an unknown
// code — a future upstream addition not yet reviewed — fails closed onto
// codeConfigInvalid rather than leaking an unreviewed string across the
// boundary. The mapping table lives in
// testdata/settings_diagnostic_mapping.json and is shared with the frontend
// test via the same fixture file.
func mapConfigDiagnostic(d config.Diagnostic) Diagnostic {
	subjectKind, subjectName := "", ""
	switch d.SubjectKind {
	case config.SubjectProvider:
		subjectKind, subjectName = "provider", d.Subject
	case config.SubjectRole:
		subjectKind, subjectName = "role", d.Subject
	case config.SubjectUseCase:
		subjectKind, subjectName = "use_case", d.Subject
	case config.SubjectNone:
	}

	switch d.Code {
	case config.CodeConfigNotFound:
		return Diagnostic{Code: codeConfigMissing, Blocking: true}
	case config.CodeParseError:
		return Diagnostic{Code: codeJSONInvalid, Blocking: true}
	case config.CodeConfigDiscoveryInvalid, config.CodeIO, config.CodeRenderError:
		return Diagnostic{Code: codeConfigInvalid, Blocking: true}
	}

	code, blocking := "", true
	switch d.Code {
	case config.CodeDuplicateKeys:
		code, blocking = codeDuplicateKeys, false
	case config.CodeProviderRequired:
		code = codeProviderRequired
	case config.CodeProviderNameInvalid:
		code = codeProviderNameInvalid
	case config.CodeProviderEndpointInvalid:
		code = codeProviderEndpointInvalid
	case config.CodeProviderFormatInvalid:
		code = codeProviderFormatInvalid
	case config.CodeSlotPolicyInvalid:
		code = codeSlotPolicyInvalid
	case config.CodeModelInvalid:
		code = codeModelInvalid
	case config.CodeThinkInvalid:
		code = codeThinkInvalid
	case config.CodeProviderNotFound:
		code = codeProviderNotFound
	case config.CodeDefaultsInvalid:
		code = codeDefaultsInvalid
	case config.CodeKeyReferenceMalformed:
		code = codeKeyReferenceMalformed
	case config.CodeKeyReferenceUnavailable:
		code = codeKeyReferenceUnavailable
	case config.CodeKeyReferenceRefused:
		code = codeKeyReferenceRefused
	case config.CodeSelectorConflict:
		code = codeSelectorConflict
	case config.CodeInvalidArgument:
		// Since go-llm v0.7.0 a load can refuse a provider's cache_affinity
		// with this code. Firn's invalid_argument sentence speaks of a staged
		// change, which a file that failed to load is not, so this reports a
		// rejected configuration and keeps the provider it names: that name is
		// the only pointer the page can give to the bad field.
		code = codeConfigInvalid
	default:
		return Diagnostic{Code: codeConfigInvalid, Blocking: true}
	}

	return Diagnostic{Code: code, SubjectKind: subjectKind,
		SubjectName: subjectName, Blocking: blocking}
}

// sanitizeIdentifier replaces control and bidirectional-format runes with
// U+FFFD before an identifier crosses the boundary: a config key carrying
// RLO/LRO or C0/C1 controls could otherwise visually spoof diagnostic and
// model names in the UI. Category Cc and Cf cover both.
func sanitizeIdentifier(s string) string {
	return strings.Map(func(r rune) rune {
		if unicode.In(r, unicode.Cc, unicode.Cf) {
			return '\uFFFD'
		}
		return r
	}, s)
}

// noteBreaks collapses seven line-breaking sequences to a single space each:
// CRLF, LF, CR, TAB, NEL (U+0085), LINE SEPARATOR (U+2028), and PARAGRAPH
// SEPARATOR (U+2029). CRLF is listed first so it collapses to ONE space, not
// two (LF and CR would each match separately otherwise). NEL is the one
// sanitizeProse's Cc/Cf scrub would otherwise turn into U+FFFD instead of a
// space; LS and PS are not Cc/Cf at all, so they need this replacer too.
var noteBreaks = strings.NewReplacer(
	"\r\n", " ", "\n", " ", "\r", " ", "\t", " ",
	"\u0085", " ", "\u2028", " ", "\u2029", " ",
)

// forbiddenProseRune is the identifier scrub's Cc/Cf test with one rune kept:
// ZERO WIDTH JOINER (U+200D), which controls emoji composition and script
// shaping and is not a bidi control; a note is display prose, never an
// identifier, so nothing is matched or selected through it. The carve-out is
// deliberately that one rune: the other format runes prose can carry (ZERO
// WIDTH NON-JOINER, the emoji TAG characters of subdivision flags) and the
// bidi overrides are still scrubbed. The one predicate the scrub and the
// contract's note validators share, so the two cannot drift.
func forbiddenProseRune(r rune) bool {
	return r != '\u200d' && unicode.In(r, unicode.Cc, unicode.Cf)
}

// sanitizeProse scrubs every forbiddenProseRune to U+FFFD.
func sanitizeProse(s string) string {
	return strings.Map(func(r rune) rune {
		if forbiddenProseRune(r) {
			return '\uFFFD'
		}
		return r
	}, s)
}

// sanitizeNote is the projection's one policy for prose: breaks become
// spaces, the prose scrub covers the rest, the whitespace trim runs
// BEFORE the byte bound (leading blanks must not spend the budget) and
// again after it (a cut can expose a trailing blank).
func sanitizeNote(s string) string {
	scrubbed := strings.TrimSpace(sanitizeProse(noteBreaks.Replace(s)))
	return strings.TrimSpace(trimToBytes(scrubbed, maxModelDescriptionLen))
}

// sanitizeProjectionIdentifiers scrubs every projected identifier in place —
// the one pass every build path funnels through, so no emit site can forget
// it. Endpoints are excluded: NormalizeEndpoint's URL parse already
// constrains them, and effectiveCapabilities come from the canonical
// vocabulary. Bounds were measured on the sanitized form
// (exceedsProjectionBounds, boundSubject), so the scrub can never push a
// field over a limit.
func sanitizeProjectionIdentifiers(p SettingsProjection) SettingsProjection {
	for i := range p.Routes {
		r := &p.Routes[i]
		r.UseCase, r.Role = sanitizeIdentifier(r.UseCase), sanitizeIdentifier(r.Role)
	}
	for i := range p.Models {
		m := &p.Models[i]
		m.Role = sanitizeIdentifier(m.Role)
		m.ModelName = sanitizeIdentifier(m.ModelName)
		m.Provider = sanitizeIdentifier(m.Provider)
		m.Type = sanitizeIdentifier(m.Type)
		m.ThinkMode = sanitizeIdentifier(m.ThinkMode)
		m.Parameters = sanitizeIdentifier(m.Parameters)
		for j := range m.Fallbacks {
			m.Fallbacks[j] = sanitizeIdentifier(m.Fallbacks[j])
		}
		for j := range m.FallbackFor {
			m.FallbackFor[j] = sanitizeIdentifier(m.FallbackFor[j])
		}
		m.Description = sanitizeNote(m.Description)
		for j := range m.RoutedUseCases {
			m.RoutedUseCases[j] = sanitizeIdentifier(m.RoutedUseCases[j])
		}
	}
	for i := range p.Providers {
		pr := &p.Providers[i]
		pr.Name, pr.APIFormat = sanitizeIdentifier(pr.Name), sanitizeIdentifier(pr.APIFormat)
	}
	for i := range p.Diagnostics {
		p.Diagnostics[i].SubjectName = sanitizeIdentifier(p.Diagnostics[i].SubjectName)
	}
	return p
}

// projectedOrigin maps a backend sourceOrigin onto the boundary vocabulary
// explicitly — the sourceOrigin contract forbids raw pass-through, so an
// unknown or zero value collapses to "none" instead of leaking a new string
// into the frontend enum.
func projectedOrigin(origin sourceOrigin) string {
	switch origin {
	case originEnv, originWorkingDirectory, originUserConfig, originLegacy:
		return string(origin)
	default:
		return string(originNone)
	}
}

// emptyProjection returns a projection with empty (non-nil) collections so
// the boundary never serializes null where the contract says array.
func emptyProjection(state string, origin sourceOrigin) SettingsProjection {
	return SettingsProjection{
		State:        state,
		SourceOrigin: projectedOrigin(origin),
		Routes:       []RouteProjection{},
		Models:       []ModelProjection{},
		Providers:    []ProviderProjection{},
		Diagnostics:  []Diagnostic{},
	}
}

// buildSettingsProjection maps one load outcome onto the safe projection.
// Pure: no I/O, no service state. loadErr non-nil means loaded.Config is nil.
// Every path funnels through sanitizeProjectionIdentifiers so no identifier
// can carry a control or bidi-format rune across the boundary.
//
// ev is the capability evidence for loaded.Config (#459): the counted caps,
// the known caps, each capability's explanation, access and listings all
// come from it, never from the config alone. Callers that only read State
// may pass the zero value.
func buildSettingsProjection(loaded loadedAgentConfig, loadErr error, ev capabilityEvidence) SettingsProjection {
	return finalizeSettingsProjection(assembleSettingsProjection(loaded, loadErr, ev))
}

// assembleSettingsProjection builds the projection from raw config values;
// buildSettingsProjection sanitizes what it returns.
func assembleSettingsProjection(loaded loadedAgentConfig, loadErr error, ev capabilityEvidence) SettingsProjection {
	if loadErr != nil {
		// The origin is the discovery branch that SELECTED a source, not a
		// claim that the source loaded: a target named by $GO_LLM_CONFIG that
		// is not there is still the env target, and the masthead has to name
		// it. A discovery that matched nothing already reports originNone.
		if errors.Is(loadErr, ErrAgentConfigMissing) {
			p := emptyProjection("missing", loaded.Origin)
			p.Diagnostics = append(p.Diagnostics, Diagnostic{Code: codeConfigMissing, Blocking: true})
			return p
		}
		if loaded.HasConfigDiagnostic && loaded.ConfigDiagnostic.Code == config.CodeConfigNotFound {
			// mapConfigDiagnostic maps this code to codeConfigMissing; emitting
			// it under state "invalid" would be a self-contradicting pair.
			p := emptyProjection("missing", loaded.Origin)
			p.Diagnostics = append(p.Diagnostics, Diagnostic{Code: codeConfigMissing, Blocking: true})
			return p
		}
		p := emptyProjection("invalid", loaded.Origin)
		if loaded.HasConfigDiagnostic {
			d := mapConfigDiagnostic(loaded.ConfigDiagnostic)
			if loaded.ConfigDiagnostic.Code == config.CodeParseError &&
				!errors.Is(loadErr, errConfigJSONSyntax) {
				d.Code = codeConfigInvalid
			}
			if errors.Is(loadErr, errWorkingDirectoryKeyReference) {
				d.Code = codeKeyReferenceRefused
			}
			d.Blocking = true
			p.Diagnostics = append(p.Diagnostics, boundSubject(d))
			return p
		}
		code := codeConfigInvalid
		if errors.Is(loadErr, errConfigJSONSyntax) {
			code = codeJSONInvalid
		}
		p.Diagnostics = append(p.Diagnostics, Diagnostic{Code: code, Blocking: true})
		return p
	}

	cfg := loaded.Config
	if cfg == nil {
		// Contract slip (loadErr == nil implies Config != nil): degrade to the
		// invalid projection rather than panicking a Wails call.
		p := emptyProjection("invalid", loaded.Origin)
		p.Diagnostics = append(p.Diagnostics, Diagnostic{Code: codeConfigInvalid, Blocking: true})
		return p
	}
	p := emptyProjection("ready", loaded.Origin)
	p.Revision, p.ReadOnly = loaded.Revision, loaded.ReadOnly
	p.CapabilityStore = ev.status
	editable, withhold, offenseKind, offenseSubject := projectionIdentityStatus(cfg)
	p.Editable = editable

	appendDiagnostic := func(d Diagnostic) {
		if len(p.Diagnostics) < maxProjectionDiagnostics {
			p.Diagnostics = append(p.Diagnostics, boundSubject(d))
		}
	}
	agentDiagnostics := agentRouteDiagnostics(cfg, ev)
	for _, d := range agentDiagnostics {
		appendDiagnostic(d)
	}
	if len(agentDiagnostics) == 0 {
		if d, ok := selectedAgentBlockingDiagnostic(cfg); ok {
			appendDiagnostic(d)
		}
	}
	if loaded.ReadOnly {
		// mapConfigDiagnostic fails an unknown future code closed onto
		// {config_invalid, Blocking:true} — correct for the load-FAILURE path,
		// but this is a successfully loaded, live document; force the mirror
		// image of that deliberate choice so an unreviewed read-only reason
		// never renders as "rejected while loading" over entities that did
		// load and still project.
		d := mapConfigDiagnostic(loaded.ReadOnlyDiagnostic)
		d.Blocking = false
		appendDiagnostic(d)
	}
	if !p.Editable {
		appendDiagnostic(Diagnostic{
			Code: codeIdentifierNotEditable, SubjectKind: offenseKind, SubjectName: offenseSubject,
		})
	}
	if withhold {
		p.State = "limited"
		return p
	}
	if exceedsProjectionBounds(cfg) {
		p.State = "limited"
		appendDiagnostic(Diagnostic{Code: codeProjectionLimited})
		return p
	}

	for useCase, role := range cfg.Defaults {
		p.Routes = append(p.Routes, RouteProjection{UseCase: useCase, Role: role})
	}

	overrides := selectorCapabilityOverrides(cfg)
	routed, parents := roleUsage(cfg)
	for role, m := range cfg.Models {
		effective := canonicalizeCapabilities(m.ResolvedCapabilities())
		var exposed, owned []string
		if override, ok := overrides[modelSelector{provider: m.Provider, model: m.Name}]; ok {
			exposed = append([]string{}, override...)
		} else {
			exposed = append([]string{}, effective...)
		}
		if len(m.Capabilities) > 0 {
			owned = canonicalizeCapabilities(m.Capabilities)
		}
		var fallbacks []string
		if len(m.Fallbacks) > 0 {
			fallbacks = slices.Clone(m.Fallbacks)
		}
		me := ev.models[modelSelector{provider: m.Provider, model: m.Name}]
		facts, access := projectEvidence(me)
		var unlisted *CapabilityFacts
		if me.unlisted && !me.unavailable {
			unlisted = &CapabilityFacts{
				Caps:      capabilityList(me.unlistedYes),
				KnownCaps: capabilityList(me.unlistedYes | me.unlistedNo),
			}
		}
		p.Models = append(p.Models, ModelProjection{
			Role: role, ModelName: m.Name, Provider: m.Provider, Type: m.Type,
			Description: m.Description,
			Parameters:  m.Parameters, ContextWindow: m.ContextWindow, Dimensions: m.Dimensions,
			EffectiveCapabilities: append([]string{}, effective...),
			CapabilityFacts:       facts,
			UnlistedFacts:         unlisted,
			Access:                access,
			ExposedCapabilities:   exposed, CapabilityOverride: owned,
			ThinkMode:            m.ThinkMode,
			RoutedUseCases:       append([]string{}, routed[role]...),
			Fallbacks:            fallbacks,
			FallbackFor:          parents[role],
			HasThinkTags:         m.ThinkTags != nil,
			HasSlots:             m.Slots != 0,
			HasPrice:             m.Price != nil,
			HasQualityCtxCeiling: m.QualityCtxCeiling != 0,
			Removable:            len(routed[role]) == 0 && len(parents[role]) == 0,
		})
	}

	providerNames := make([]string, 0, len(cfg.Providers))
	for name := range cfg.Providers {
		providerNames = append(providerNames, name)
	}
	sort.Strings(providerNames)
	agentProvider := selectedAgentProvider(cfg)
	for _, name := range providerNames {
		pc := cfg.Providers[name]
		row := ProviderProjection{
			Name:             name,
			APIFormat:        pc.APIFormat,
			CredentialState:  "none",
			CredentialSource: "none",
		}
		ak, hasAuthored := loaded.AuthoredKeys[name]
		switch {
		case hasAuthored && ak.Kind == authoredKeyEnv:
			row.CredentialState = "available"
			row.CredentialSource = "env"
		case hasAuthored && ak.Kind == authoredKeyFile:
			row.CredentialState = "available"
			row.CredentialSource = "file"
		case !hasAuthored && pc.APIKey != "":
			row.CredentialState = "available"
			row.CredentialSource = "file"
		}
		endpoint, local, err := NormalizeEndpoint(pc.BaseURL)
		switch {
		case err != nil:
			row.Classification = "unknown"
			appendDiagnostic(Diagnostic{
				Code: codeProviderEndpointUnsupported, SubjectKind: "provider",
				SubjectName: name, Blocking: name == agentProvider,
			})
		case local:
			row.Endpoint, row.Classification = endpoint, "local"
		default:
			row.Endpoint, row.Classification = endpoint, "remote"
		}
		listing := ev.listings[name]
		row.ListingState, row.ListingFailure = listing.state, listing.failure
		row.Listing = listing.snapshot.clone()
		row.Named = listing.named.clone()
		if !golemAddressable(name) {
			// No store account: its key can never be stored or read there.
			appendDiagnostic(Diagnostic{Code: codeProviderNameInvalid, SubjectKind: "provider", SubjectName: name})
		}
		p.Providers = append(p.Providers, row)
	}
	if p.ReadOnly || !p.Editable {
		p.State = "limited"
	}
	return p
}

// modelSelector is the (provider, model name) pair that go-llm treats as one
// mutation target: two roles sharing a selector must agree on any explicit
// Capabilities value (validation guarantees it), but can still expose
// different derived capabilities from their own ResolvedCapabilities().
type modelSelector struct {
	provider string
	model    string
}

// projectionIdentityStatus inspects every identity go-llm treats as a
// mutation target — defaults keys/role values, model role keys/model
// names/provider names and references, fallback role names, provider map
// keys, and only non-empty optional parameters. editable is false when a
// required identity is empty or any inspected value changes under
// sanitizeIdentifier (bidi/control spoofing); bounds stay centralized in
// exceedsProjectionBounds. withhold is true for an empty required identity,
// or when two distinct raw use cases, roles, or providers become equal after
// sanitization, or when two distinct raw (provider, model name) mutation
// selectors become the same sanitized selector — any of these would let a
// future write target the wrong entity. An absent optional parameter is
// valid and never sets either flag.
//
// offenseKind/offenseSubject name the FIRST identity that made editable
// false, so the emitted diagnostic isn't a dead end: offenseKind is one of
// "use_case"/"role"/"model"/"provider" per the namespace being inspected
// ("model" covers both model-name and parameters offenses), and
// offenseSubject is that identity's sanitized, bounded form (safe to emit
// as-is). A collision necessarily involves at least one individually
// malformed raw value (two clean values can never sanitize to the same
// string), so it is always named this way too — no separate instrumentation
// needed. An empty-required-identity offense has nothing to name: both stay
// unset for it.
func projectionIdentityStatus(cfg *config.Config) (editable, withhold bool, offenseKind, offenseSubject string) {
	editable = true
	offenseRecorded := false
	recordOffense := func(kind, subject string) {
		if !offenseRecorded {
			offenseKind, offenseSubject, offenseRecorded = kind, subject, true
		}
	}
	inspect := func(kind, value string, required bool) {
		if required && value == "" {
			editable, withhold = false, true
			recordOffense(kind, "") // nothing to name
			return
		}
		if sanitizeIdentifier(value) != value {
			editable = false
			recordOffense(kind, sanitizeIdentifier(value))
		}
	}
	addTarget := func(kind string, namespace map[string]string, value string) {
		inspect(kind, value, true)
		emitted := sanitizeIdentifier(value)
		if raw, ok := namespace[emitted]; ok && raw != value {
			withhold = true
		}
		namespace[emitted] = value
	}

	useCases := map[string]string{}
	roles := map[string]string{}
	providers := map[string]string{}
	modelSelectors := map[modelSelector]modelSelector{}
	addModelSelector := func(providerName, modelName string) {
		raw := modelSelector{provider: providerName, model: modelName}
		emitted := modelSelector{
			provider: sanitizeIdentifier(providerName),
			model:    sanitizeIdentifier(modelName),
		}
		if previous, ok := modelSelectors[emitted]; ok && previous != raw {
			withhold = true
		}
		modelSelectors[emitted] = raw
	}
	defaultKeys := make([]string, 0, len(cfg.Defaults))
	for useCase := range cfg.Defaults {
		defaultKeys = append(defaultKeys, useCase)
	}
	sort.Strings(defaultKeys)
	for _, useCase := range defaultKeys {
		role := cfg.Defaults[useCase]
		addTarget("use_case", useCases, useCase)
		addTarget("role", roles, role)
	}
	modelRoles := make([]string, 0, len(cfg.Models))
	for role := range cfg.Models {
		modelRoles = append(modelRoles, role)
	}
	sort.Strings(modelRoles)
	for _, role := range modelRoles {
		m := cfg.Models[role]
		addTarget("role", roles, role)
		inspect("model", m.Name, true)
		addTarget("provider", providers, m.Provider)
		addModelSelector(m.Provider, m.Name)
		if m.Parameters != "" {
			inspect("model", m.Parameters, false)
		}
		fallbacks := m.Fallbacks
		if len(fallbacks) > maxProjectionEntries {
			fallbacks = fallbacks[:maxProjectionEntries]
		}
		for _, fallback := range fallbacks {
			addTarget("role", roles, fallback)
		}
	}
	providerNames := make([]string, 0, len(cfg.Providers))
	for name := range cfg.Providers {
		providerNames = append(providerNames, name)
	}
	sort.Strings(providerNames)
	for _, name := range providerNames {
		addTarget("provider", providers, name)
	}
	return editable, withhold, offenseKind, offenseSubject
}

// selectorCapabilityOverrides groups sorted roles by (provider, model name)
// selector and retains only the first non-empty explicit Capabilities value
// (validation guarantees any other explicit value on the same selector
// agrees). A role with no selector override projects its own
// ResolvedCapabilities() as ExposedCapabilities instead. Every returned array
// is canonical, copied, and non-nil.
func selectorCapabilityOverrides(cfg *config.Config) map[modelSelector][]string {
	roles := make([]string, 0, len(cfg.Models))
	for role := range cfg.Models {
		roles = append(roles, role)
	}
	sort.Strings(roles)
	overrides := make(map[modelSelector][]string)
	for _, role := range roles {
		m := cfg.Models[role]
		if len(m.Capabilities) == 0 {
			continue
		}
		selector := modelSelector{provider: m.Provider, model: m.Name}
		if _, exists := overrides[selector]; !exists {
			overrides[selector] = canonicalizeCapabilities(m.Capabilities)
		}
	}
	return overrides
}

// roleUsage walks each sorted explicit default through role fallbacks,
// first-seen per use case. routed[role] is the sorted, unique set of use
// cases reaching role (directly or through a fallback chain). Collect direct
// parents separately: even an unrouted role can prevent fallback removal.
func roleUsage(cfg *config.Config) (routed, parents map[string][]string) {
	routed = make(map[string][]string, len(cfg.Models))
	parents = make(map[string][]string, len(cfg.Models))
	for role, m := range cfg.Models {
		for _, fallback := range m.Fallbacks {
			parents[fallback] = append(parents[fallback], role)
		}
	}
	useCases := make([]string, 0, len(cfg.Defaults))
	for useCase := range cfg.Defaults {
		useCases = append(useCases, useCase)
	}
	sort.Strings(useCases)
	for _, useCase := range useCases {
		seen := map[string]bool{}
		var walk func(string)
		walk = func(role string) {
			if seen[role] {
				return
			}
			seen[role] = true
			m, ok := cfg.Models[role]
			if !ok {
				return
			}
			routed[role] = append(routed[role], useCase)
			for _, fallback := range m.Fallbacks {
				walk(fallback)
			}
		}
		walk(cfg.Defaults[useCase])
	}
	return routed, parents
}

// finalizeSettingsProjection is the single pass every build path funnels
// through: sanitize every identifier, sort every entity/routed-use-case/
// diagnostic array on its emitted value, and drop exact duplicate
// diagnostics. It never deduplicates colliding entities — assembly's
// identity-withhold check (projectionIdentityStatus) already withholds those
// upstream.
func finalizeSettingsProjection(p SettingsProjection) SettingsProjection {
	p = sanitizeProjectionIdentifiers(p)
	sort.Slice(p.Routes, func(i, j int) bool {
		return p.Routes[i].UseCase < p.Routes[j].UseCase
	})
	sort.Slice(p.Models, func(i, j int) bool { return p.Models[i].Role < p.Models[j].Role })
	for i := range p.Models {
		sort.Strings(p.Models[i].RoutedUseCases)
		sort.Strings(p.Models[i].FallbackFor)
		p.Models[i].FallbackFor = slices.Compact(p.Models[i].FallbackFor)
	}
	sort.Slice(p.Providers, func(i, j int) bool { return p.Providers[i].Name < p.Providers[j].Name })
	sortDiagnostics(p.Diagnostics)
	unique := p.Diagnostics[:0]
	for _, d := range p.Diagnostics {
		if len(unique) == 0 || unique[len(unique)-1] != d {
			unique = append(unique, d)
		}
	}
	p.Diagnostics = unique
	return p
}

// exceedsProjectionBounds reports whether any collection, identifier, or
// derived endpoint is over the response bounds. Identifier bounds are
// measured on the SANITIZED form (sanitize-then-bound): sanitizeIdentifier
// maps every scrubbed rune to U+FFFD (3 UTF-8 bytes), which can grow a
// 1-byte control past the limit, and what the ready path emits is the
// sanitized value — so the bound must be checked on exactly that. Endpoints
// are never sanitized and are measured as derived.
func exceedsProjectionBounds(cfg *config.Config) bool {
	if len(cfg.Defaults) > maxProjectionEntries ||
		len(cfg.Models) > maxProjectionEntries ||
		len(cfg.Providers) > maxProjectionEntries {
		return true
	}
	over := func(s string) bool { return len(sanitizeIdentifier(s)) > maxProjectionIdentifierLen }
	for useCase, role := range cfg.Defaults {
		if over(useCase) || over(role) {
			return true
		}
	}
	for role, m := range cfg.Models {
		if over(role) || over(m.Name) || over(m.Provider) || over(m.Type) || over(m.ThinkMode) {
			return true
		}
		if m.Parameters != "" && over(m.Parameters) {
			return true
		}
		if m.ContextWindow < 0 || m.ContextWindow > 2147483647 ||
			m.Dimensions < 0 || m.Dimensions > 2147483647 {
			return true
		}
		if len(m.Fallbacks) > maxProjectionEntries {
			return true
		}
		for _, fallback := range m.Fallbacks {
			if over(fallback) {
				return true
			}
		}
	}
	for name, pc := range cfg.Providers {
		if over(name) || over(pc.APIFormat) {
			return true
		}
		if endpoint, _, err := NormalizeEndpoint(pc.BaseURL); err == nil && len(endpoint) > maxProjectionEndpointLen {
			return true
		}
	}
	return false
}

// selectedAgentProvider names the provider on the agent route, "" when the
// route is incomplete.
func selectedAgentProvider(cfg *config.Config) string {
	role, ok := cfg.RoleForUseCase(useCaseAgent)
	if !ok {
		return ""
	}
	m := cfg.RoleConfig(role)
	if m == nil {
		return ""
	}
	return m.Provider
}

// selectedAgentBlockingDiagnostic returns the agent provider's endpoint
// diagnostic, with its subject bounded (dropped when over the identifier
// limit). The caller only reaches this after agentRouteDiagnostics(cfg) has
// already returned empty, so it never needs to re-check the role/capability
// diagnostics agentRouteDiagnostics itself covers.
func selectedAgentBlockingDiagnostic(cfg *config.Config) (Diagnostic, bool) {
	if name := selectedAgentProvider(cfg); name != "" {
		if pc := cfg.Provider(name); pc != nil {
			if _, _, err := NormalizeEndpoint(pc.BaseURL); err != nil {
				return boundSubject(Diagnostic{
					Code:        codeProviderEndpointUnsupported,
					SubjectKind: "provider",
					SubjectName: name,
					Blocking:    true,
				}), true
			}
		}
	}
	return Diagnostic{}, false
}

// boundSubject drops the subject when its SANITIZED form is over the
// identifier bound — the scrub can grow a raw in-bound name past the limit,
// and the sanitized value is what gets emitted (sanitize-then-bound, same
// order as exceedsProjectionBounds).
func boundSubject(d Diagnostic) Diagnostic {
	if len(sanitizeIdentifier(d.SubjectName)) > maxProjectionIdentifierLen {
		d.SubjectKind = ""
		d.SubjectName = ""
	}
	return d
}

// agentRouteDiagnostics re-states ResolveAgentTarget's role/capability checks
// as diagnostics. Endpoint problems are reported per provider by the caller.
//
// The capability check reads ev (#459): a counted no is insufficient, an
// answer that is missing is unverified.
func agentRouteDiagnostics(cfg *config.Config, ev capabilityEvidence) []Diagnostic {
	role, ok := cfg.RoleForUseCase(useCaseAgent)
	if !ok {
		return []Diagnostic{{Code: codeAgentRoleMissing, Blocking: true}}
	}
	m := cfg.RoleConfig(role)
	if m == nil || m.Provider == "" || cfg.Provider(m.Provider) == nil {
		return []Diagnostic{{Code: codeAgentRoleMissing, SubjectKind: "role", SubjectName: role, Blocking: true}}
	}
	if _, err := provider.ParseCapsStrict(m.ResolvedCapabilities()); err != nil {
		// Unreachable post-Load (validate rejects unknown capabilities); the
		// coarse load-failure path owns that case. Guard anyway.
		return []Diagnostic{{Code: codeAgentCapsInsufficient, SubjectKind: "model", SubjectName: role, Blocking: true}}
	}
	sel := modelSelector{provider: m.Provider, model: m.Name}
	if ev.models[sel].unavailable {
		// go-llm could not bind the provider's endpoint, so nothing about the
		// model could be read: the endpoint diagnostic names the cause.
		return nil
	}
	switch ev.verdict(sel, requiredAgentCaps) {
	case provider.CapEligible:
		return nil
	case provider.CapIneligible:
		return []Diagnostic{{Code: codeAgentCapsInsufficient, SubjectKind: "model", SubjectName: role, Blocking: true}}
	default:
		return []Diagnostic{{Code: codeAgentCapsUnverified, SubjectKind: "model", SubjectName: role, Blocking: true}}
	}
}

// canonicalizeCapabilities lowercases, deduplicates, and orders tokens by the
// canonical vocabulary; ResolvedCapabilities preserves user case/order/dups,
// which must not leak shape into the contract.
func canonicalizeCapabilities(tokens []string) []string {
	caps, err := provider.ParseCapsStrict(tokens)
	if err != nil {
		return []string{} // unreachable post-Load validation; render no chips
	}
	out := make([]string, 0, len(provider.CanonicalCapabilityNames))
	for _, name := range provider.CanonicalCapabilityNames {
		bit, err := provider.ParseCapsStrict([]string{name})
		if err != nil {
			continue
		}
		if caps.Has(bit) {
			out = append(out, name)
		}
	}
	return out
}

// sortDiagnostics: blocking first, then code, then subject kind, then subject
// name — a deterministic tie-break across both subject fields.
func sortDiagnostics(ds []Diagnostic) {
	sort.Slice(ds, func(i, j int) bool {
		if ds[i].Blocking != ds[j].Blocking {
			return ds[i].Blocking
		}
		if ds[i].Code != ds[j].Code {
			return ds[i].Code < ds[j].Code
		}
		if ds[i].SubjectKind != ds[j].SubjectKind {
			return ds[i].SubjectKind < ds[j].SubjectKind
		}
		return ds[i].SubjectName < ds[j].SubjectName
	})
}
