package ai

import (
	"errors"
	"fmt"
	"net"
	"regexp"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

// maxRunFailureRunes keeps a run.failed message whole under the frontend's
// 200-character error cap (MAX_ERROR_CHARS in frontend/src/types/golem.ts), so
// the reason is never the part that gets cut.
const maxRunFailureRunes = 200

// minRedactedKeyBytes is the shortest configured key replaced verbatim in
// provider text. A shorter one would shred ordinary words.
const minRedactedKeyBytes = 8

// httpStatusError is what both go-llm backends return for a non-2xx answer:
// openaicompat's statusError and ollama.APIError.
type httpStatusError interface {
	error
	HTTPStatusCode() int
}

var (
	bearerToken = regexp.MustCompile(`(?i)\bbearer\s+\S+`)
	keyValue    = regexp.MustCompile(`(?i)\b(api[_-]?key|key|token|secret|password)(\s*[:=]\s*)[^\s",;&]+`)
	skKey       = regexp.MustCompile(`\bsk-[A-Za-z0-9_\-]{8,}`)
	// ponytail: any 32+ run of token characters is treated as a credential.
	// It can blank a long URL path too; over-redaction is the safe side.
	opaqueToken = regexp.MustCompile(`[A-Za-z0-9_\-+/=]{32,}`)
	// A provider naming the model as missing, unknown, or not offered.
	modelUnavailable = regexp.MustCompile(`(?i)\bmodel\b.*\b(not|isn't|isn’t|doesn't|unknown|invalid|unsupported)\b|\b(unknown|invalid|unsupported)\s+model\b`)
)

// runFailureMessage is the presentation boundary for run.failed events
// (golem.Options.FailureMessage). A provider's HTTP refusal and a failed
// connection are named, with the provider and model; the provider's own
// message is passed through redactProviderDetail and the whole is capped at
// maxRunFailureRunes. Every other failure keeps its fixed sentence. Run still
// returns the raw error, which the host logs.
func runFailureMessage(target providerTarget, code string, err error) string {
	providerName := target.destination.Provider
	var statusErr httpStatusError
	if errors.As(err, &statusErr) && statusErr.HTTPStatusCode() >= 400 {
		status := statusErr.HTTPStatusCode()
		detail := redactProviderDetail(statusDetail(statusErr), target.apiKey)
		var head string
		switch {
		case status == 401 || status == 403:
			if target.apiKey == "" {
				head = fmt.Sprintf("%s needs an API key (HTTP %d).", providerName, status)
			} else {
				head = fmt.Sprintf("%s rejected the API key (HTTP %d).", providerName, status)
			}
		case status == 404 || (status == 400 && modelUnavailable.MatchString(detail)):
			head = fmt.Sprintf("Model %s isn't available on %s (HTTP %d).", target.model.Name, providerName, status)
		case status == 429:
			head = fmt.Sprintf("%s is rate limiting requests (HTTP 429).", providerName)
		case status >= 500:
			head = fmt.Sprintf("%s had a server error (HTTP %d).", providerName, status)
		default:
			head = fmt.Sprintf("%s refused the request (HTTP %d).", providerName, status)
		}
		if detail != "" {
			head += " Provider says: " + detail
		}
		return capRunes(head, maxRunFailureRunes)
	}
	// The dial error's own text names the address; only the provider is said.
	var netErr net.Error
	if errors.As(err, &netErr) {
		if netErr.Timeout() {
			return capRunes(fmt.Sprintf("%s didn't answer in time.", providerName), maxRunFailureRunes)
		}
		return capRunes(fmt.Sprintf("Firn couldn't connect to %s.", providerName), maxRunFailureRunes)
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
	if len(apiKey) >= minRedactedKeyBytes {
		text = strings.ReplaceAll(text, apiKey, "[redacted]")
	}
	text = bearerToken.ReplaceAllString(text, "Bearer [redacted]")
	text = keyValue.ReplaceAllString(text, "${1}${2}[redacted]")
	text = skKey.ReplaceAllString(text, "[redacted]")
	text = opaqueToken.ReplaceAllString(text, "[redacted]")
	return strings.Join(strings.Fields(text), " ")
}

func capRunes(text string, limit int) string {
	if utf8.RuneCountInString(text) <= limit {
		return text
	}
	return string([]rune(text)[:limit-1]) + "…"
}

// providerTimeoutError replaces a provider call's client timeout so it no
// longer matches context.DeadlineExceeded. It keeps the original text for the
// host log and is a net.Error with Timeout() true, which runFailureMessage
// names.
type providerTimeoutError struct{ text string }

func (e providerTimeoutError) Error() string   { return e.text }
func (e providerTimeoutError) Timeout() bool   { return true }
func (e providerTimeoutError) Temporary() bool { return false }
