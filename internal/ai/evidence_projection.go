package ai

import (
	"crypto/sha256"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/kstruzzieri/go-llm/configview"
	"github.com/kstruzzieri/go-llm/fingerprint"
	"github.com/kstruzzieri/go-llm/provider"
)

// CapabilityEvidence is go-llm's explanation of one capability of one model
// (provider.CapabilityFact, go-llm#736) as it crosses the Wails boundary
// (#459). Every string is a closed vocabulary Firn mirrors from go-llm
// (pinned by TestEvidenceVocabulariesMatchGoLLM) or a bounded, scrubbed name;
// times are RFC 3339 in UTC, absent when unknown. It never carries a key, an
// account, a path or a provider's own text.
type CapabilityEvidence struct {
	Capability      string                `json:"capability"`
	State           string                `json:"state"`  // yes | no | inconclusive | unknown
	Source          string                `json:"source"` // explicit | probe | observed | provider | catalog | type | history | none
	Method          string                `json:"method,omitempty"`
	Detail          string                `json:"detail,omitempty"`
	Identity        string                `json:"identity,omitempty"` // content-digest | name-only
	CheckedAt       string                `json:"checkedAt,omitempty"`
	FreshUntil      string                `json:"freshUntil,omitempty"`
	ExpiresAt       string                `json:"expiresAt,omitempty"`
	Stale           bool                  `json:"stale,omitempty"`
	Unsaved         bool                  `json:"unsaved,omitempty"`
	LastCheck       *EvidenceAnswer       `json:"lastCheck,omitempty"`
	LastAttempt     *EvidenceAnswer       `json:"lastAttempt,omitempty"`
	Flag            *EvidenceFlag         `json:"flag,omitempty"`
	OtherAdapter    *EvidenceOtherAdapter `json:"otherAdapter,omitempty"`
	History         *EvidenceHistory      `json:"history,omitempty"`
	RequestedTokens int                   `json:"requestedTokens,omitempty"`
}

// EvidenceAnswer is a stored answer or attempt shown beside a fact's winner.
type EvidenceAnswer struct {
	State           string `json:"state"` // yes | no | inconclusive
	Method          string `json:"method,omitempty"`
	Detail          string `json:"detail,omitempty"`
	At              string `json:"at,omitempty"`
	Unsaved         bool   `json:"unsaved,omitempty"`
	RequestedTokens int    `json:"requestedTokens,omitempty"`
}

// EvidenceFlag is a problem seen with the capability in use. It never changes
// the fact's state.
type EvidenceFlag struct {
	Cause   string `json:"cause"`
	At      string `json:"at,omitempty"`
	Status  int    `json:"status,omitempty"` // 400 | 422
	Unsaved bool   `json:"unsaved,omitempty"`
}

// EvidenceOtherAdapter is an answer stored through the other API at the same
// endpoint. It never counts.
type EvidenceOtherAdapter struct {
	Adapter string `json:"adapter"` // ollama | openai-compat
	State   string `json:"state"`
	Method  string `json:"method,omitempty"`
	At      string `json:"at,omitempty"`
	Unsaved bool   `json:"unsaved,omitempty"`
}

// EvidenceHistory is the legacy tool_call verdict, filed under a provider
// name. It never counts.
type EvidenceHistory struct {
	Provider string `json:"provider"`
	State    string `json:"state"`
	At       string `json:"at,omitempty"`
}

// ModelAccess is the newest access answer for a model under the key Firn
// explained it with: the current key's only.
type ModelAccess struct {
	State  string `json:"state"` // answered | refused
	At     string `json:"at,omitempty"`
	Status int    `json:"status,omitempty"` // 400-499
}

// ProviderListing is one bounded slice of a credential's listing or the
// endpoint's named models. Names and explanations share the same order.
// Only a provider listing has a listing date. Neither includes an owner.
type ProviderListing struct {
	Choices   []ModelChoice `json:"choices,omitempty"`
	ListedAt  string        `json:"listedAt,omitempty"`
	Models    []string      `json:"models"`
	Total     int           `json:"total"`
	Truncated int           `json:"truncated"` // withheld by validation, not paging
	Next      string        `json:"next,omitempty"`
}

// maxListingModels bounds a projected listing.
const maxListingModels = 500

var (
	factStates   = []string{"yes", "no", "inconclusive", "unknown"}
	answerStates = []string{string(fingerprint.CapProbeYes), string(fingerprint.CapProbeNo), string(fingerprint.CapProbeInconclusive)}
	factSources  = []string{"explicit", string(fingerprint.EvidenceSourceProbe), string(fingerprint.EvidenceSourceObserved),
		string(fingerprint.EvidenceSourceProvider), "catalog", "type", "history", "none"}
	identities    = []string{"content-digest", "name-only"}
	adapters      = []string{fingerprint.AdapterOllama, fingerprint.AdapterOpenAICompat}
	probeMethods  = []string{fingerprint.MethodChatStreamTools, fingerprint.MethodChatStream, fingerprint.MethodOllamaShow}
	evidenceCodes = []string{fingerprint.DetailToolCalled, fingerprint.DetailToolIgnored, fingerprint.DetailToolNotCalled,
		fingerprint.DetailRequestRejected, fingerprint.DetailCutOff, fingerprint.DetailToolCallInvalid,
		fingerprint.DetailCheckFailed, fingerprint.DetailRunRefused, detailOther}
	accessStates = []string{string(fingerprint.AccessAnswered), string(fingerprint.AccessRefused)}
)

// detailOther is go-llm's code for a stored detail outside its bounded set,
// and Firn's for one outside Firn's mirror of it.
const detailOther = "other"

func closed(value string, vocabulary []string, fallback string) string {
	if slices.Contains(vocabulary, value) {
		return value
	}
	return fallback
}

// closedOptional is closed for a field go-llm may leave empty.
func closedOptional(value string, vocabulary []string, fallback string) string {
	if value == "" {
		return ""
	}
	return closed(value, vocabulary, fallback)
}

// projectMethod keeps a probe method as is, and a catalog or type method with
// its family or type names scrubbed and bounded. Anything else is "other".
func projectMethod(method string) string {
	if method == "" || slices.Contains(probeMethods, method) || method == "type" {
		return method
	}
	for _, prefix := range []string{"catalog:", "type:"} {
		if rest, ok := strings.CutPrefix(method, prefix); ok && rest != "" {
			return prefix + trimToBytes(sanitizeIdentifier(rest), maxProjectionIdentifierLen)
		}
	}
	return detailOther
}

// projectTime is t as RFC 3339 in UTC, or absent: a zero time, or one outside
// years 1-9999 (a sentinel a row might carry), which RFC 3339 cannot write in
// four digits and the reader would refuse with the whole projection.
func projectTime(t time.Time) string {
	if u := t.UTC(); !t.IsZero() && u.Year() >= 1 && u.Year() <= 9999 {
		return u.Format(time.RFC3339)
	}
	return ""
}

// A cut-off is a finish reason. Report the recipe's requested limit, never
// a measured response length. go-llm retires rows when a recipe changes.
func requestedTokens(method, detail string) int {
	if detail != fingerprint.DetailCutOff {
		return 0
	}
	projected := projectMethod(method)
	if projected == "" {
		return 0
	}
	recipe, ok := fingerprint.RecipeFor(projected)
	if !ok {
		return 0
	}
	return recipe.MaxOutputTokensPerRequest
}

func projectAnswer(a *provider.CheckedAnswer) *EvidenceAnswer {
	if a == nil {
		return nil
	}
	return &EvidenceAnswer{
		RequestedTokens: requestedTokens(a.Method, a.Detail),
		State:           closed(a.State, answerStates, "inconclusive"), Method: projectMethod(a.Method),
		Detail: closedOptional(a.Detail, evidenceCodes, detailOther), At: projectTime(a.At), Unsaved: a.Unsaved,
	}
}

// projectFact maps one go-llm fact onto the boundary. An out-of-vocabulary
// state reads unknown and an out-of-vocabulary source none, so a value a
// later go-llm adds can never read as an answer Firn did not review.
func projectFact(f provider.CapabilityFact) CapabilityEvidence {
	out := CapabilityEvidence{
		RequestedTokens: requestedTokens(f.Method, f.Detail),
		Capability:      f.Capability,
		State:           closed(f.State, factStates, "unknown"),
		Source:          closed(f.Source, factSources, "none"),
		Method:          projectMethod(f.Method),
		Detail:          closedOptional(f.Detail, evidenceCodes, detailOther),
		Identity:        closedOptional(f.Identity, identities, ""),
		CheckedAt:       projectTime(f.CheckedAt),
		FreshUntil:      projectTime(f.FreshUntil),
		ExpiresAt:       projectTime(f.ExpiresAt),
		Stale:           f.Stale,
		Unsaved:         f.Unsaved,
		LastCheck:       projectAnswer(f.LastCheck),
		LastAttempt:     projectAnswer(f.LastAttempt),
	}
	if f.Flag != nil {
		status := 0
		if f.Flag.Status == 400 || f.Flag.Status == 422 {
			status = f.Flag.Status
		}
		out.Flag = &EvidenceFlag{Cause: closed(f.Flag.Cause, evidenceCodes, detailOther),
			At: projectTime(f.Flag.At), Status: status, Unsaved: f.Flag.Unsaved}
	}
	if o := f.OtherAdapter; o != nil && slices.Contains(adapters, o.Adapter) {
		out.OtherAdapter = &EvidenceOtherAdapter{Adapter: o.Adapter, State: closed(o.State, answerStates, "inconclusive"),
			Method: projectMethod(o.Method), At: projectTime(o.At), Unsaved: o.Unsaved}
	}
	if h := f.History; h != nil {
		out.History = &EvidenceHistory{Provider: trimToBytes(sanitizeIdentifier(h.Provider), maxProjectionIdentifierLen),
			State: closed(h.State, answerStates, "inconclusive"), At: projectTime(h.At)}
	}
	return out
}

// projectEvidence is one model's capabilityFacts and access. A model go-llm
// could not explain, or one the read did not cover, reads unknown from no
// source for every capability.
func projectEvidence(m modelEvidence) (ModelCapabilityFacts, *ModelAccess) {
	byName := map[string]provider.CapabilityFact{}
	for _, f := range m.facts {
		byName[f.Capability] = f
	}
	facts := ModelCapabilityFacts{Caps: capabilityList(m.yes), KnownCaps: capabilityList(m.yes | m.no),
		Evidence: make([]CapabilityEvidence, 0, len(provider.CanonicalCapabilityNames))}
	for _, name := range provider.CanonicalCapabilityNames {
		f, ok := byName[name]
		if !ok {
			f = provider.CapabilityFact{Capability: name, State: "unknown", Source: "none"}
		}
		facts.Evidence = append(facts.Evidence, projectFact(f))
	}
	var access *ModelAccess
	if a := m.access; a != nil && slices.Contains(accessStates, a.State) {
		access = &ModelAccess{State: a.State, At: projectTime(a.At)}
		if a.Status >= 400 && a.Status <= 499 {
			access.Status = a.Status
		}
	}
	return facts, access
}

// capabilityList is mask's canonical names, in canonical order, never nil.
func capabilityList(mask provider.Capability) []string {
	out := make([]string, 0, len(provider.CanonicalCapabilityNames))
	for _, name := range provider.CanonicalCapabilityNames {
		bit, err := provider.ParseCapsStrict([]string{name})
		if err == nil && mask.Has(bit) {
			out = append(out, name)
		}
	}
	return out
}

// projectListing filters the whole committed snapshot before slicing it.
// The continuation digest covers every safe spelling in order, even beyond
// the current page. A name containing NUL is never a valid identifier.
func projectListing(l configview.ListingExplanation, key string, secret func(string) bool, start int) (*ProviderListing, [32]byte) {
	if !l.HasListing {
		return nil, [32]byte{}
	}
	return projectNames(len(l.Models), func(i int) string { return l.Models[i].Model }, projectTime(l.ListedAt), key, secret, start)
}

func projectNamed(l configview.ListingExplanation, key string, secret func(string) bool, start int) (*ProviderListing, [32]byte) {
	if len(l.Named) == 0 {
		return nil, [32]byte{}
	}
	page, digest := projectNames(len(l.Named), func(i int) string { return l.Named[i] }, "", key, secret, start)
	if len(page.Models) == 0 {
		return nil, digest
	}
	return page, digest
}

func projectNames(total int, at func(int) string, date, key string, secret func(string) bool, start int) (*ProviderListing, [32]byte) {
	out := &ProviderListing{ListedAt: date, Models: []string{}, Total: total}
	var digest = sha256.New()
	safe := 0
	for i := range total {
		model := at(i)
		if !listedModelName(model, key) || secret(model) {
			out.Truncated++
			continue
		}
		if safe >= start && len(out.Models) < maxListingModels {
			out.Models = append(out.Models, model)
		}
		_, _ = digest.Write([]byte(model))
		_, _ = digest.Write([]byte{0})
		safe++
	}
	return out, [32]byte(digest.Sum(nil))
}

// Listing names are untrusted. Reject key-shaped segments even when they
// do not match a credential loaded by this process, along with URI escapes
// capable of disguising a path, its separators or a traversal component.
var unsafeListingID = regexp.MustCompile(`(?i)(?:^|[^a-z0-9])(?:sk-|gh[pousr]_|github_pat_|AIza[0-9a-z_-]{20}|xox[baprs]-|AKIA[A-Z0-9]{16}|Bearer[:=]|(?:api[_-]?key|token|secret|password)=)|%(?:25|2e|2f|5c|00)|://`)

// listedModelName reports whether a listed name reads as a model identifier
// rather than a file path (no leading "/" or "~", no backslash, no drive
// letter, no "." or ".." segment) and does not echo the key it was listed
// under, whatever the key's length: a provider that echoes a key must never
// carry it to the page. The listing's total still counts a dropped name.
func listedModelName(name, key string) bool {
	switch {
	case !utf8.ValidString(name), !validRequestIdentifier(name), unsafeListingID.MatchString(name),
		strings.ContainsFunc(name, unicode.IsSpace),
		strings.HasPrefix(name, "/"), strings.HasPrefix(name, "~"),
		strings.Contains(name, `\`),
		len(name) >= 2 && name[1] == ':' && unicode.IsLetter(rune(name[0])),
		key != "" && strings.Contains(name, key):
		return false
	}
	for _, seg := range strings.Split(name, "/") {
		if seg == "." || seg == ".." || seg == "" {
			return false
		}
	}
	return true
}

// clone deep-copies the pointers one entry owns.
func (e CapabilityEvidence) clone() CapabilityEvidence {
	for _, p := range []**EvidenceAnswer{&e.LastCheck, &e.LastAttempt} {
		if *p != nil {
			c := **p
			*p = &c
		}
	}
	if e.Flag != nil {
		c := *e.Flag
		e.Flag = &c
	}
	if e.OtherAdapter != nil {
		c := *e.OtherAdapter
		e.OtherAdapter = &c
	}
	if e.History != nil {
		c := *e.History
		e.History = &c
	}
	return e
}
