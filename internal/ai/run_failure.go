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
	// Covers key: v, key=v, key="v" and JSON's "key":"v"; the leading name
	// has no word boundary so access_token and x-api-key match too.
	keyValue = regexp.MustCompile(`(?i)(api[_-]?key|key|token|secret|password)\b("?\s*[:=]\s*["']?)[^\s"',;&}]+`)
	skKey    = regexp.MustCompile(`\bsk-[A-Za-z0-9_\-]{8,}`)
	// ponytail: any 32+ run of token characters is treated as a credential.
	// It can blank a long URL path too; over-redaction is the safe side.
	opaqueToken = regexp.MustCompile(`[A-Za-z0-9_\-+/=]{32,}`)
	// A provider naming the model itself as missing or not offered. "model
	// does not support tools" or a bare "page not found" is not this.
	modelUnavailable = regexp.MustCompile(`(?i)\bmodel\b.*\b(not (found|included|available|offered)|(isn't|isn’t) (included|available|offered)|(does not|doesn't|doesn’t) exist)\b|\b(unknown|invalid) model\b|\bno such model\b`)
)

// runFailureMessage is the presentation boundary for run.failed events
// (golem.Options.FailureMessage). A provider's HTTP refusal and a failed
// connection are named, with the provider and model; the provider's own
// message is passed through redactProviderDetail and the whole is capped at
// maxRunFailureRunes. Every other failure keeps its fixed sentence. Run still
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
		case status == 401 || status == 403:
			if target.apiKey == "" {
				head = fmt.Sprintf("%s needs an API key for model %s (HTTP %d).", providerName, model, status)
			} else {
				head = fmt.Sprintf("%s rejected the API key for model %s (HTTP %d).", providerName, model, status)
			}
		case (status == 400 || status == 404) && modelUnavailable.MatchString(detail):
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
	var netErr net.Error
	if errors.As(err, &netErr) {
		if netErr.Timeout() {
			return fmt.Sprintf("%s didn't answer in time for model %s.", providerName, model)
		}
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

// redactProviderDetail makes untrusted provider text safe to show: control and
// format characters (bidi overrides included) become spaces, the configured
// key and anything shaped like a credential become [redacted], and runs of
// whitespace collapse to one space.
func redactProviderDetail(text, apiKey string) string {
	text = strings.Map(func(r rune) rune {
		if unicode.IsGraphic(r) {
			return r
		}
		return ' '
	}, text)
	if apiKey != "" && strings.Contains(text, apiKey) {
		if len(apiKey) < minRedactedKeyBytes {
			return ""
		}
		text = strings.ReplaceAll(text, apiKey, "[redacted]")
	}
	text = bearerToken.ReplaceAllString(text, "Bearer [redacted]")
	text = keyValue.ReplaceAllString(text, "${1}${2}[redacted]")
	text = skKey.ReplaceAllString(text, "[redacted]")
	text = opaqueToken.ReplaceAllString(text, "[redacted]")
	return strings.Join(strings.Fields(text), " ")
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
