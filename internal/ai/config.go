package ai

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"
	"unicode"

	"github.com/kstruzzieri/go-llm/agent"
	"github.com/kstruzzieri/go-llm/config"
	"github.com/kstruzzieri/go-llm/provider"
)

// ErrAgentConfigMissing reports that no go-llm configuration source exists at
// any discovery location. Returned error strings never contain the selected
// source path or config bytes; loadDefaultAgentConfig logs at most a fixed
// string or a diagnostic code host-side, never the raw cause.
var ErrAgentConfigMissing = errors.New("agent configuration missing")

// ErrAgentConfigInvalid reports that a discovered configuration source could
// not be read, parsed, validated, or resolved to a usable agent target.
// Returned error strings never contain the selected source path or config
// bytes; loadDefaultAgentConfig logs at most a fixed string or a diagnostic
// code host-side, never the raw cause.
var ErrAgentConfigInvalid = errors.New("agent configuration invalid")

// errConfigJSONSyntax marks a load failure whose root cause is malformed JSON
// (errors.As *json.SyntaxError on config.LoadDocument's return). Backend-only: it is
// chained ALONGSIDE ErrAgentConfigInvalid so SanitizeError is unchanged and
// the settings projection can classify json_invalid without string matching.
var errConfigJSONSyntax = errors.New("agent configuration is not valid JSON")

// errWorkingDirectoryKeyReference refuses a models.json found in Firn's
// working directory whose api_key names an environment variable: a repository
// Firn was started inside could otherwise send any secret in Firn's
// environment to the endpoint it names (#524). Chained alongside
// ErrAgentConfigInvalid like errConfigJSONSyntax; its text is the remedy and
// never names the variable.
var errWorkingDirectoryKeyReference = errors.New("a models.json in Firn's working directory cannot use ${NAME} API-key references; set GO_LLM_CONFIG to its path to allow them")

// sourceOrigin classifies which discovery branch produced the config source.
// Values are the Wails-facing sourceOrigin vocabulary. The zero value is not
// part of the contract: any consumer projecting an origin across the boundary
// must map every value explicitly and never pass the raw string through.
type sourceOrigin string

const (
	originNone             sourceOrigin = "none"
	originEnv              sourceOrigin = "env"
	originWorkingDirectory sourceOrigin = "working_directory"
	originUserConfig       sourceOrigin = "user_config"
	originLegacy           sourceOrigin = "legacy"
)

type authoredKeyKind string

const (
	authoredKeyNone authoredKeyKind = "none"
	authoredKeyFile authoredKeyKind = "file"
	authoredKeyEnv  authoredKeyKind = "env"
)

type authoredKey struct {
	Kind              authoredKeyKind
	ExceedsStoreLimit bool
}

// loadedAgentConfig couples a validated go-llm config with the file it came
// from and the document-level facts LoadDocument exposes. SourcePath
// (canonical) and LexicalPath (as discovered, pre-symlink resolution) are
// backend-only and must never cross the Wails boundary. On a load failure the
// Config is nil but Origin and the paths are still populated as far as
// discovery got, so the settings projection can name the source class
// without re-running discovery. ConfigDiagnostic/ReadOnlyDiagnostic are
// boundary-safe (config.DiagnosticOf): never a path, raw JSON, key value, or
// go-llm error text.
type loadedAgentConfig struct {
	Config              *config.Config
	SourcePath          string
	LexicalPath         string
	Origin              sourceOrigin
	Revision            string
	ReadOnly            bool
	ReadOnlyDiagnostic  config.Diagnostic
	ConfigDiagnostic    config.Diagnostic
	HasConfigDiagnostic bool
	AuthoredKeys        map[string]authoredKey
}

// loadDefaultAgentConfig discovers the go-llm provider config in the order the
// pinned go-llm config.Default uses — $GO_LLM_CONFIG, ./models.json, the
// platform user config dir, then the legacy ~/.config path — except that a
// ./models.json is always the working-directory source, even when it is the
// same file as the user config (see discoverAgentConfigSource for why). It
// does not invoke config.Default itself, because Firn needs the selected
// source path back.
// The selected file is canonicalized and loaded exactly once, by
// loadConfigDocument. No discovery step performs network I/O.
func loadDefaultAgentConfig() (loadedAgentConfig, error) {
	_, loaded, err := loadAgentConfigDocument()
	return loaded, err
}

// loadAgentConfigDocument is loadDefaultAgentConfig plus the Document itself.
// A write needs the mutable document AND the canonical identity of the file it
// came from, and both must come from ONE discovery + canonicalize + load: the
// document is read from the RESOLVED path, so a symlink repointed after
// discovery cannot slip a different file between the identity check and the
// read, and a later save targets exactly the file this call read.
func loadAgentConfigDocument() (*config.Document, loadedAgentConfig, error) {
	source, origin, err := discoverAgentConfigSource()
	if err != nil {
		return nil, loadedAgentConfig{Origin: origin}, err
	}
	loaded := loadedAgentConfig{LexicalPath: source, Origin: origin}
	resolved, err := canonicalizeConfigSource(source)
	if err != nil {
		log.Print("ai: agent config source rejected")
		return nil, loaded, fmt.Errorf("%w: source is not a readable regular file", ErrAgentConfigInvalid)
	}
	loaded.SourcePath = resolved
	doc, authoredKeys, err := loadConfigDocument(resolved, origin)
	if err != nil {
		d, ok := config.DiagnosticOf(err)
		if !ok && errors.Is(err, errConfigUnreadable) {
			d, ok = config.Diagnostic{Code: config.CodeIO}, true // go-llm's own read diagnostic
		}
		if ok {
			loaded.ConfigDiagnostic = d
			loaded.HasConfigDiagnostic = true
			log.Printf("ai: agent config load failed: code=%s", d.Code)
		} else {
			log.Print("ai: agent config load failed")
		}
		if errors.Is(err, errWorkingDirectoryKeyReference) {
			return nil, loaded, fmt.Errorf("%w: %w", ErrAgentConfigInvalid, errWorkingDirectoryKeyReference)
		}
		var syntaxErr *json.SyntaxError
		if errors.As(err, &syntaxErr) {
			return nil, loaded, fmt.Errorf("%w: %w", ErrAgentConfigInvalid, errConfigJSONSyntax)
		}
		return nil, loaded, fmt.Errorf("%w: configuration failed to load", ErrAgentConfigInvalid)
	}
	loaded.Config = doc.Config()
	loaded.Revision = doc.Revision()
	loaded.AuthoredKeys = authoredKeys
	if d, ok := doc.ReadOnly(); ok {
		loaded.ReadOnly = true
		loaded.ReadOnlyDiagnostic = d
	}
	return doc, loaded, nil
}

// classifyAuthoredKeys inspects the raw models.json bytes and classifies each
// provider's authored api_key without retaining key bytes or env var names.
func classifyAuthoredKeys(data []byte) map[string]authoredKey {
	var raw struct {
		Providers map[string]struct {
			APIKey string `json:"api_key"`
		} `json:"providers"`
	}
	if err := json.Unmarshal(data, &raw); err != nil {
		return nil
	}
	if len(raw.Providers) == 0 {
		return nil
	}
	out := make(map[string]authoredKey, len(raw.Providers))
	for name, prov := range raw.Providers {
		switch {
		case prov.APIKey == "":
			out[name] = authoredKey{Kind: authoredKeyNone}
		case strings.Contains(prov.APIKey, "${"):
			out[name] = authoredKey{Kind: authoredKeyEnv}
		default:
			out[name] = authoredKey{
				Kind:              authoredKeyFile,
				ExceedsStoreLimit: len(prov.APIKey) > maxStoreKeyBytes,
			}
		}
	}
	return out
}

// readConfigSource reads a canonical config source; a test seam.
var readConfigSource = os.ReadFile

// errConfigUnreadable is a failed read of the config source, which
// loadAgentConfigDocument reports with go-llm's io diagnostic.
var errConfigUnreadable = errors.New("config source unreadable")

// loadConfigDocument loads a canonical config source once and classifies each
// provider's authored api_key from the same bytes. A working-directory source
// is parsed with an environment lookup that finds nothing, for the load and
// every later mutation of the document, so each ${NAME} api_key reference
// fails as unavailable and the load is refused with
// errWorkingDirectoryKeyReference. Any other source loads with default options.
// Both keep LoadDocument's origin, so identity and revision do not change.
func loadConfigDocument(path string, origin sourceOrigin) (*config.Document, map[string]authoredKey, error) {
	data, err := readConfigSource(path)
	if err != nil {
		// Not config.LoadDocument for its coded error: it reads again, and a
		// file that became readable meanwhile would be parsed with Firn's
		// environment, which a working-directory source must never see.
		return nil, nil, fmt.Errorf("%w: %w", errConfigUnreadable, err)
	}
	var doc *config.Document
	if origin == originWorkingDirectory {
		doc, err = parseWorkingDirectoryConfig(path, data)
	} else {
		doc, err = config.ParseDocument(data, config.Origin{Source: config.OriginExplicit, Path: path}, config.DocumentOptions{})
	}
	if err != nil {
		return nil, nil, err
	}
	authored := classifyAuthoredKeys(data)
	return doc, authored, nil
}

// parseWorkingDirectoryConfig parses a working-directory source's bytes with
// no environment: under that lookup every well-formed ${NAME} reference is
// unavailable, which is the refusal.
func parseWorkingDirectoryConfig(path string, data []byte) (*config.Document, error) {
	doc, err := config.ParseDocument(data, config.Origin{Source: config.OriginExplicit, Path: path},
		config.DocumentOptions{LookupEnv: func(string) (string, bool) { return "", false }})
	if d, ok := config.DiagnosticOf(err); ok && d.Code == config.CodeKeyReferenceUnavailable {
		return nil, fmt.Errorf("%w: %w", errWorkingDirectoryKeyReference, err)
	}
	return doc, err
}

// discoverAgentConfigSource follows the pinned go-llm discovery order and
// reports which branch matched. A set $GO_LLM_CONFIG always decides —
// set-but-empty is an error, never a fallthrough, matching go-llm. It does
// not apply go-llm v0.8.0's same-file rule, on purpose: go-llm treats a
// ./models.json that is the same file as the user-config or legacy candidate
// as that candidate. For a hard link to the user config, a regular file in the
// repository whose staged bytes are the config, that would make the source
// path the user config, outside the repository, and drop ./models.json's
// repository-relative name from the workspace policy's protected set. That
// name is what keeps a staged config out of commit-message generation when no
// live file carries its identity, for example a hard link staged and then
// deleted. A symlink to an external user config is not what the name covers:
// canonicalizeConfigSource resolves it to the external path before the policy
// sees it, so it has no protected name with or without go-llm's rule. The
// working-directory key-reference refusal applies to both link types. So
// ./models.json is always the working-directory origin. The cost is one
// corner: Firn started inside the user's config folder still refuses ${NAME}
// references there, where go-llm allows them.
func discoverAgentConfigSource() (string, sourceOrigin, error) {
	if envPath, ok := os.LookupEnv("GO_LLM_CONFIG"); ok {
		if envPath == "" {
			return "", originEnv, fmt.Errorf("%w: config override variable is set but empty", ErrAgentConfigInvalid)
		}
		return envPath, originEnv, nil
	}
	if _, err := os.Stat("models.json"); err == nil {
		return "models.json", originWorkingDirectory, nil
	}
	if configDir, err := os.UserConfigDir(); err == nil {
		path := filepath.Join(configDir, "go-llm", "models.json")
		if _, err := os.Stat(path); err == nil {
			return path, originUserConfig, nil
		}
	}
	if home, err := os.UserHomeDir(); err == nil {
		path := filepath.Join(home, ".config", "go-llm", "models.json")
		if _, err := os.Stat(path); err == nil {
			return path, originLegacy, nil
		}
	}
	return "", originNone, fmt.Errorf("%w: no configuration found at any discovery location", ErrAgentConfigMissing)
}

// currentConfigSource is the canonical config source discovery finds now; ""
// when there is none. Commit generation protects it beside the loaded
// configuration's source, which it may no longer be; it never loads it.
func currentConfigSource() (string, error) {
	source, _, err := discoverAgentConfigSource()
	if errors.Is(err, ErrAgentConfigMissing) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	resolved, err := canonicalizeConfigSource(source)
	if err != nil {
		log.Print("ai: agent config source rejected")
		return "", fmt.Errorf("%w: source is not a readable regular file", ErrAgentConfigInvalid)
	}
	return resolved, nil
}

// canonicalizeConfigSource resolves a discovered source to an absolute,
// symlink-free regular file.
func canonicalizeConfigSource(path string) (string, error) {
	abs, err := filepath.Abs(path)
	if err != nil {
		return "", err
	}
	resolved, err := filepath.EvalSymlinks(abs)
	if err != nil {
		return "", err
	}
	info, err := os.Lstat(resolved)
	if err != nil {
		return "", err
	}
	if !info.Mode().IsRegular() {
		return "", fmt.Errorf("config source %q is not a regular file", resolved)
	}
	return resolved, nil
}

// ProviderDestination identifies where agent traffic would go. It is safe to
// cross the Wails boundary: no API key, no filesystem paths.
type ProviderDestination struct {
	Provider       string `json:"provider"`
	Model          string `json:"model"`
	Endpoint       string `json:"endpoint"`
	Classification string `json:"classification"` // local | remote
	Digest         string `json:"digest"`
}

// providerTarget is the backend-only resolved agent target. The API key never
// crosses the Wails boundary, so the type and every field stay unexported.
type providerTarget struct {
	destination ProviderDestination
	apiFormat   string
	apiKey      string
	timeout     time.Duration
	model       config.ModelConfig
	thinkMode   *provider.ThinkMode
	thinkTags   *provider.ThinkTags
	// cacheAffinity is the provider's cache_affinity as written. Only "none"
	// is read, by sessionHeaderID; it is not part of the destination, so it
	// never changes the consent digest.
	cacheAffinity string
}

// requiredAgentCaps is the capability set the agent role's primary model must
// have, expressed via upstream's shared call-shape calculation so a go-llm
// change propagates here instead of stranding a stale copy. tool_call is
// never type-derived: an explicit list or a saved answer (a check, or a run
// golem observed) has to say yes (#459).
var requiredAgentCaps = agent.ModelCallCapabilities(true)

// ResolveAgentTarget resolves the single agent destination from cfg: the
// "agent" use-case's primary model and provider only. Golem chat and commit
// generation both send through fixedModelCaller, which is physically
// single-target, so this one destination is every Firn consumer's complete
// reachable set (#491): reachableDestinations, the Apply challenge and the
// grant-only approval all name it alone. Fallback chains and recommendation
// routing are the golem CLI's. No network or DNS call is made.
//
// The agent model must have chat, stream and tool_call by ev, the capability
// evidence for cfg (#459): a counted yes from go-llm's explanation, never the
// config alone, and an answer that is unknown fails as surely as a no.
func ResolveAgentTarget(cfg *config.Config, ev capabilityEvidence) (providerTarget, error) {
	target, err := resolveAgentDestination(cfg)
	if err != nil {
		return providerTarget{}, err
	}
	if err := agentFloorError(ev, target); err != nil {
		return providerTarget{}, err
	}
	return target, nil
}

// resolveAgentDestination is ResolveAgentTarget without the capability floor:
// everything about the agent's destination that the config alone decides.
// The Service resolves it once per snapshot and checks the floor against the
// evidence each time it sends, so an answer golem saves, or one that expires,
// counts from the next send without a reload.
func resolveAgentDestination(cfg *config.Config) (providerTarget, error) {
	role, ok := cfg.RoleForUseCase(useCaseAgent)
	if !ok {
		return providerTarget{}, fmt.Errorf("%w: no agent use-case configured", ErrAgentConfigInvalid)
	}
	return resolveModelTarget(cfg, cfg.RoleConfig(role))
}

// errAgentCapsInsufficient is the agent floor's refusal for a definite no.
var errAgentCapsInsufficient = fmt.Errorf("%w: agent model must support chat, stream, and tool_call", ErrAgentConfigInvalid)

// errAgentCapsUnverified is the agent floor's refusal when an answer is
// missing (#459): not a no, and the user is told so (SanitizeError).
var errAgentCapsUnverified = fmt.Errorf("%w: agent model's chat, stream, or tool_call is not verified", ErrAgentConfigInvalid)

// agentFloorError checks the agent floor against ev for target's model.
func agentFloorError(ev capabilityEvidence, target providerTarget) error {
	sel := modelSelector{provider: target.destination.Provider, model: target.destination.Model}
	switch ev.verdict(sel, requiredAgentCaps) {
	case provider.CapEligible:
		return nil
	case provider.CapIneligible:
		return errAgentCapsInsufficient
	default:
		return errAgentCapsUnverified
	}
}

// resolveModelTarget validates and resolves all metadata for one fixed model.
func resolveModelTarget(cfg *config.Config, model *config.ModelConfig) (providerTarget, error) {
	if model == nil {
		return providerTarget{}, fmt.Errorf("%w: agent role has no model", ErrAgentConfigInvalid)
	}
	if model.Provider == "" {
		return providerTarget{}, fmt.Errorf("%w: agent model has no provider", ErrAgentConfigInvalid)
	}
	prov := cfg.Provider(model.Provider)
	if prov == nil {
		return providerTarget{}, fmt.Errorf("%w: agent model's provider is not configured", ErrAgentConfigInvalid)
	}
	if _, err := provider.ParseCapsStrict(model.ResolvedCapabilities()); err != nil {
		log.Printf("ai: agent model capabilities rejected: %v", err)
		return providerTarget{}, fmt.Errorf("%w: agent model capabilities are not canonical", ErrAgentConfigInvalid)
	}
	endpoint, local, err := NormalizeEndpoint(prov.BaseURL)
	if err != nil {
		log.Printf("ai: agent provider endpoint rejected: %v", err)
		return providerTarget{}, fmt.Errorf("%w: agent provider endpoint is not a usable URL", ErrAgentConfigInvalid)
	}
	var thinkMode *provider.ThinkMode
	if model.ThinkMode != "" {
		mode, err := provider.ParseThinkModeStrict(model.ThinkMode)
		if err != nil {
			return providerTarget{}, fmt.Errorf("%w: agent model think_mode is invalid", ErrAgentConfigInvalid)
		}
		thinkMode = &mode
	}
	var thinkTags *provider.ThinkTags
	if model.ThinkTags != nil {
		thinkTags = &provider.ThinkTags{Open: model.ThinkTags.Open, Close: model.ThinkTags.Close}
	}
	classification := "remote"
	if local {
		classification = "local"
	}
	return providerTarget{
		destination: ProviderDestination{
			Provider:       model.Provider,
			Model:          model.Name,
			Endpoint:       endpoint,
			Classification: classification,
			Digest:         destinationDigest(model.Provider, endpoint),
		},
		apiFormat:     prov.APIFormat,
		apiKey:        prov.APIKey,
		timeout:       prov.Timeout.Duration,
		model:         *model,
		thinkMode:     thinkMode,
		thinkTags:     thinkTags,
		cacheAffinity: prov.CacheAffinity,
	}, nil
}

// destinationDigest is the fixed consent identity of a destination: SHA-256
// over the canonical provider name, NUL, and the canonical endpoint. The API
// key is never an input.
func destinationDigest(providerName, canonicalEndpoint string) string {
	sum := sha256.Sum256([]byte(providerName + "\x00" + canonicalEndpoint))
	return hex.EncodeToString(sum[:])
}

// NormalizeEndpoint canonicalizes an HTTP(S) endpoint URL and classifies it as
// Local or Remote without any DNS resolution. Local means the host is exactly
// "localhost", a 127.0.0.0/8 literal, or ::1; everything else — 0.0.0.0, LAN
// addresses, ordinary hostnames, public IPs — is Remote. Userinfo, non-HTTP
// schemes, missing hosts, queries, and fragments are rejected. Error strings
// never include the raw input.
func NormalizeEndpoint(raw string) (canonical string, local bool, err error) {
	if raw == "" {
		return "", false, errors.New("endpoint is empty")
	}
	if strings.Contains(raw, "#") {
		return "", false, errors.New("endpoint must not carry a fragment")
	}
	u, err := url.ParseRequestURI(raw)
	if err != nil {
		return "", false, errors.New("endpoint is not an absolute URL")
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return "", false, errors.New("endpoint scheme must be http or https")
	}
	if u.Opaque != "" {
		return "", false, errors.New("endpoint must not be opaque")
	}
	if u.User != nil {
		return "", false, errors.New("endpoint must not carry userinfo")
	}
	if u.RawQuery != "" || u.ForceQuery {
		return "", false, errors.New("endpoint must not carry a query")
	}
	host := strings.ToLower(u.Hostname())
	if strings.ContainsFunc(host, func(r rune) bool { return unicode.In(r, unicode.Cc, unicode.Cf) }) {
		return "", false, errors.New("endpoint host must not carry control or format characters")
	}
	// A non-ASCII host (Cyrillic/fullwidth/ideographic-dot homoglyphs, etc.)
	// is never resolvable as-is and a confusable one could visually spoof a
	// trusted domain in the consent prompt or config view. Reject it outright
	// rather than rendering it — an internationalized host must be supplied
	// as its ASCII punycode form (xn--...), which passes through unchanged.
	if strings.ContainsFunc(host, func(r rune) bool { return r > unicode.MaxASCII }) {
		return "", false, errors.New("endpoint host must be ASCII; use punycode for internationalized hosts")
	}
	if host == "" {
		return "", false, errors.New("endpoint must include a host")
	}
	// An IPv6 zone ID is meaningless as a consent identity, and its escaped
	// form ("%25en0" -> "%en0") would make the canonical output fail its own
	// re-normalization — canonical must be a fixed point.
	if strings.Contains(host, "%") {
		return "", false, errors.New("endpoint host must not carry a zone ID")
	}
	// Equivalent IP spellings are the same endpoint, so collapsing them is a
	// safe merge — and destination/v1 does the same, so the consent digest
	// stays spelling-independent and matches the policy identity it feeds.
	ip := net.ParseIP(host)
	if ip != nil {
		host = ip.String()
	}
	hostPart := host
	if strings.Contains(host, ":") { // IPv6 literal: rebracket
		hostPart = "[" + host + "]"
	}
	port := u.Port()
	var defaultPort string
	switch scheme {
	case "http":
		defaultPort = "80"
	case "https":
		defaultPort = "443"
	}
	if port != "" && port != defaultPort {
		hostPart += ":" + port
	}
	path := strings.TrimRight(u.EscapedPath(), "/")
	// A base path carrying "." or ".." segments misdescribes its own scope
	// and is rejected by go-llm's destination/v1 canonicalization; accepting
	// it here would store a consent grant upstream can never admit. Both
	// spellings are checked, matching upstream: a server may resolve "%2e%2e"
	// as a dot segment even though the escaped form does not look like one.
	if hasDotSegment(path) || hasDotSegment(strings.TrimRight(u.Path, "/")) {
		return "", false, errors.New("endpoint path must not contain \".\" or \"..\" segments")
	}
	local = host == "localhost" || (ip != nil && ip.IsLoopback())
	return scheme + "://" + hostPart + path, local, nil
}

func hasDotSegment(path string) bool {
	for _, seg := range strings.Split(path, "/") {
		if seg == "." || seg == ".." {
			return true
		}
	}
	return false
}
