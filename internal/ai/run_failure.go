package ai

import (
	"errors"
	"fmt"
	"net"
	"regexp"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf16"
	"unicode/utf8"
)

// maxRunFailureUnits keeps a run.failed message whole under the frontend's
// error cap (MAX_ERROR_CHARS in frontend/src/types/golem.ts), which counts
// UTF-16 code units, so the frontend never cuts it again.
const maxRunFailureUnits = 200

// maxTargetNameUnits bounds the provider and model names in a message, so a
// long configured name cannot push out the diagnosis and HTTP status.
const maxTargetNameUnits = 40

// minRedactedKeyBytes is the shortest configured key replaced in place. Text
// echoing a shorter key is dropped whole instead: replacing a two-letter key
// would shred ordinary words, and leaving it would disclose the key.
const minRedactedKeyBytes = 8

// httpStatusError is what both go-llm backends return for a non-2xx answer:
// openaicompat's statusError and ollama.APIError.
type httpStatusError interface {
	error
	HTTPStatusCode() int
}

var (
	bearerToken = regexp.MustCompile(`(?i)\bbearer\s+\S+`)
	// A credential-named field with a value: key: v, key=v, token="v", JSON's
	// "access_token":"v", x-api-key. Where the value ends cannot be told
	// reliably (quoted values hold spaces and escapes), so text matching this
	// is dropped whole rather than partly redacted. No leading word boundary,
	// so access_token and x-api-key match.
	credentialField = regexp.MustCompile(`(?i)(key|token|secret|password|passwd|credential|authorization)s?\b['"]?\s*[:=]`)
	skKey           = regexp.MustCompile(`\bsk-[A-Za-z0-9_\-]{8,}`)
	// ponytail: any 32+ run of token characters is treated as a credential.
	// It can blank a long URL path too; over-redaction is the safe side.
	opaqueToken = regexp.MustCompile(`[A-Za-z0-9_\-+/=]{32,}`)
	// A provider naming the model itself as missing, within one sentence (a
	// dot followed by a non-space, as in "k2.7", does not end one):
	// "model x not found", "the model x does not exist", "Model x isn't
	// included in <plan>", "unknown model", "no such model". A feature the
	// model lacks ("tool calling for this model is not available") or a bad
	// parameter ("invalid model parameter") is not this, nor a bare 404.
	modelUnavailable = regexp.MustCompile(`(?i)\bmodel\b(?:[^.!?]|\.\S){0,80}?\b(not found|(is not|isn't|isn’t|not) included|(does not|doesn't|doesn’t) exist)\b|\b(unknown|no such) model\b`)
)

// runFailureMessage is the presentation boundary for run.failed events
// (golem.Options.FailureMessage). A provider's HTTP refusal and a failed
// connection are named, with the provider and model; the provider's own
// message is passed through redactProviderDetail and the whole is capped at
// maxRunFailureUnits. Every other failure keeps its fixed sentence. Run still
// returns the raw error, which the host logs.
func runFailureMessage(target providerTarget, code string, err error) string {
	providerName := displayName(target.destination.Provider)
	model := displayName(target.model.Name)
	var statusErr httpStatusError
	if errors.As(err, &statusErr) && statusErr.HTTPStatusCode() >= 400 {
		status := statusErr.HTTPStatusCode()
		detail := redactProviderDetail(statusDetail(statusErr), target.apiKey)
		var head string
		switch {
		case (status == 401 || status == 403) && target.apiFormat != "openai-compat":
			// Only the openai-compat backend sends a configured key; an
			// Ollama endpoint behind authentication never received one.
			head = fmt.Sprintf("%s requires authentication Firn does not send for model %s (HTTP %d).", providerName, model, status)
		case status == 401 || status == 403:
			if target.apiKey == "" {
				head = fmt.Sprintf("%s needs an API key for model %s (HTTP %d).", providerName, model, status)
			} else {
				head = fmt.Sprintf("%s rejected the API key for model %s (HTTP %d).", providerName, model, status)
			}
		case (status == 400 || status == 404) && namesModelMissing(detail, target.model.Name):
			head = fmt.Sprintf("Model %s isn't available on %s (HTTP %d).", model, providerName, status)
		case status == 429:
			head = fmt.Sprintf("%s is rate limiting requests for model %s (HTTP 429).", providerName, model)
		case status >= 500:
			head = fmt.Sprintf("%s had a server error for model %s (HTTP %d).", providerName, model, status)
		default:
			head = fmt.Sprintf("%s refused the request for model %s (HTTP %d).", providerName, model, status)
		}
		if detail != "" {
			head += " Provider says: " + detail
		}
		return capUTF16(head, maxRunFailureUnits)
	}
	// The dial error's own text names the address; only the provider is said.
	// Only a dial or lookup failure is a connection failure: *url.Error is a
	// net.Error too, also for a request refused locally before any dial.
	var netErr net.Error
	if errors.As(err, &netErr) && netErr.Timeout() {
		return fmt.Sprintf("%s didn't answer in time for model %s.", providerName, model)
	}
	var opErr *net.OpError
	var dnsErr *net.DNSError
	if errors.As(err, &opErr) || errors.As(err, &dnsErr) {
		return fmt.Sprintf("Firn couldn't connect to %s for model %s.", providerName, model)
	}
	switch code {
	case "run_conflict":
		return "A Golem run is already active."
	case "runtime_closed":
		return "Golem is shutting down."
	case "invalid_request":
		return "The Golem request is invalid."
	case "provider_unavailable":
		return "The model provider is unavailable."
	default: // observer_failed, internal, and anything unknown collapse
		return "The Golem run failed."
	}
}

// statusDetail is the provider's message from a status error, without the
// backend's "openaicompat: 401 Unauthorized: " or "ollama: HTTP 404: " lead.
func statusDetail(err httpStatusError) string {
	text := err.Error()
	at := strings.Index(text, strconv.Itoa(err.HTTPStatusCode()))
	if at < 0 {
		return ""
	}
	_, detail, found := strings.Cut(text[at:], ": ")
	if !found {
		return ""
	}
	return detail
}

// redactProviderDetail makes untrusted provider text safe to show, or returns
// "" when it cannot: control and format characters (bidi overrides included)
// become spaces; text echoing a short configured key or naming a credential
// field is dropped whole; the configured key, bearer tokens, sk- keys and long
// opaque tokens become [redacted]; whitespace collapses to one space.
func redactProviderDetail(text, apiKey string) string {
	// Every space, Unicode ones included, becomes one ASCII space before any
	// match: regexp's \s is ASCII only, so a no-break space after "Bearer"
	// would otherwise slip past the patterns and be shown as a plain space.
	text = strings.Join(strings.Fields(strings.Map(func(r rune) rune {
		if unicode.IsGraphic(r) && !unicode.IsSpace(r) {
			return r
		}
		return ' '
	}, text)), " ")
	if credentialField.MatchString(text) {
		return ""
	}
	// The configured literal and the key as sent: the transport trims the
	// header value, so a provider quoting what it received has no padding.
	for _, key := range []string{apiKey, strings.TrimSpace(apiKey)} {
		if key == "" || !strings.Contains(text, key) {
			continue
		}
		if len(key) < minRedactedKeyBytes {
			return ""
		}
		text = strings.ReplaceAll(text, key, "[redacted]")
	}
	text = bearerToken.ReplaceAllString(text, "Bearer [redacted]")
	text = skKey.ReplaceAllString(text, "[redacted]")
	return opaqueToken.ReplaceAllString(text, "[redacted]")
}

// namesModelMissing reports whether a provider's text says this model is
// missing: it must quote the model's name and match modelUnavailable, so
// "Unknown model parameter: temperature" or "tool calling for this model is
// not available" fall to the generic refusal.
func namesModelMissing(detail, model string) bool {
	return model != "" && strings.Contains(strings.ToLower(detail), strings.ToLower(model)) && modelUnavailable.MatchString(detail)
}

// displayName is a configured provider or model name made safe for the
// message: control and format runes replaced (sanitizeIdentifier), bounded.
func displayName(name string) string {
	return capUTF16(sanitizeIdentifier(name), maxTargetNameUnits)
}

// capUTF16 bounds text to limit UTF-16 code units, the unit JavaScript string
// length counts, ending a cut text with "…" and never splitting a rune.
func capUTF16(text string, limit int) string {
	units := 0
	for i, r := range text {
		units += utf16.RuneLen(r)
		if units > limit {
			// Back off until the ellipsis (one unit) fits.
			cut, used := text[:i], units-utf16.RuneLen(r)
			for used+1 > limit {
				last, size := utf8.DecodeLastRuneInString(cut)
				cut, used = cut[:len(cut)-size], used-utf16.RuneLen(last)
			}
			return cut + "…"
		}
	}
	return text
}

// providerTimeoutError replaces a provider call's client timeout so it no
// longer matches context.DeadlineExceeded. It keeps the original text for the
// host log and is a net.Error with Timeout() true, which runFailureMessage
// names.
type providerTimeoutError struct{ text string }

func (e providerTimeoutError) Error() string   { return e.text }
func (e providerTimeoutError) Timeout() bool   { return true }
func (e providerTimeoutError) Temporary() bool { return false }
