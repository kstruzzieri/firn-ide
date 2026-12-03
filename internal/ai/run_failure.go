package ai

import (
	"crypto/tls"
	"errors"
	"fmt"
	"io"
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

// maxModelMatchBytes bounds the configured model name namesModelMissing builds
// a pattern from.
const maxModelMatchBytes = 256

// httpStatusError is what both go-llm backends return for a non-2xx answer:
// openaicompat's statusError and ollama.APIError.
type httpStatusError interface {
	error
	HTTPStatusCode() int
}

var (
	// Provider text is shown only when it reads as plain prose. Anything that
	// looks structured (a JSON or Python body, any field: value or field=value
	// pair, a quoted value, markup, an escape, URL userinfo) or mentions a
	// credential at all is dropped whole:
	// a blocklist of credential shapes misses one more shape every time, while
	// the headline already says what went wrong.
	structuredText = regexp.MustCompile(`[{}\[\]\\=<>@:"]`)
	// Credential words as words or field-name parts, not substrings: "Turkey"
	// must pass, "access_token", "x-api-key" and "apikey" must not.
	credentialWord = regexp.MustCompile(`(?i)(?:^|[^a-z])(?:api|access|auth|refresh|client)?(?:key|keys|token|tokens|secret|secrets|passw[a-z]*|credentials?|authori[sz][a-z]*|bearer|basic|cookies?|sessions?)(?:$|[^a-z])|\bsk-`)
	// Case and digit boundaries inside identifiers, split before the
	// credential match so privateKey, AccessKeyId and sessionToken read as
	// "private Key", "Access Key Id" and "session Token".
	camelBoundary = regexp.MustCompile(`([a-z])([A-Z])|([A-Z])([A-Z][a-z])|([A-Za-z])([0-9])|([0-9])([A-Za-z])`)
	// A refusal for length: the provider's figures are dropped with "tokens"
	// as a credential word, so a fixed sentence keeps the reason.
	// Only the input itself counts: "tool name is too long" or a bare
	// mention of a context window is not this.
	tooLong = regexp.MustCompile(`(?i)\b(prompt|input|context|conversation|messages?|request)\b[^.]{0,40}\b(too long|exceeds?|exceeded)\b|\b(maximum context length|context_length_exceeded|too many (input )?tokens)\b|\b(at most|maximum of|limit of)\s+\d+\s+tokens\b`)
	// ponytail: any 32+ run of token characters is treated as a credential.
	// It can blank a long URL path too; over-redaction is the safe side.
	opaqueToken = regexp.MustCompile(`[A-Za-z0-9_\-+/]{32,}`)
)

// runFailureMessage is the presentation boundary for run.failed events
// (golem.Options.FailureMessage). A provider's HTTP refusal and a failed or
// interrupted connection are named, with the provider and model; the
// provider's own message is added only through publicProviderDetail, and the
// whole is capped at maxRunFailureUnits. Every other failure keeps its fixed
// sentence. Run still returns the raw error, which the host logs.
func runFailureMessage(target providerTarget, code string, err error) string {
	providerName := displayName(target.destination.Provider)
	model := displayName(target.model.Name)
	var statusErr httpStatusError
	if errors.As(err, &statusErr) && statusErr.HTTPStatusCode() >= 400 {
		status := statusErr.HTTPStatusCode()
		raw := normalizeSpace(statusDetail(statusErr))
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
		case (status == 400 || status == 404) && namesModelMissing(raw, target.model.Name):
			head = fmt.Sprintf("Model %s isn't available on %s (HTTP %d).", model, providerName, status)
		case (status == 400 || status == 413 || status == 422) && tooLong.MatchString(raw):
			head = fmt.Sprintf("The conversation is too long for model %s on %s (HTTP %d). Start a new chat or send a shorter message.", model, providerName, status)
		case status == 429:
			head = fmt.Sprintf("%s is rate limiting requests for model %s (HTTP 429).", providerName, model)
		case status >= 500:
			head = fmt.Sprintf("%s had a server error for model %s (HTTP %d).", providerName, model, status)
		default:
			head = fmt.Sprintf("%s refused the request for model %s (HTTP %d).", providerName, model, status)
		}
		if detail := publicProviderDetail(statusDetail(statusErr), target.apiKey); detail != "" {
			head += " Provider says: " + detail
		}
		return capUTF16(head, maxRunFailureUnits)
	}
	// No network error's own text is shown: it names the address.
	var netErr net.Error
	if errors.As(err, &netErr) && netErr.Timeout() {
		return fmt.Sprintf("%s didn't answer in time for model %s.", providerName, model)
	}
	// Only a dial or lookup failure means Firn never reached the provider. A
	// read or write failure cut an exchange already under way. *url.Error is
	// a net.Error too, also for a request refused locally before any dial, so
	// net.Error alone proves nothing.
	var certErr *tls.CertificateVerificationError
	if errors.As(err, &certErr) {
		return fmt.Sprintf("Firn couldn't verify the TLS certificate of %s for model %s.", providerName, model)
	}
	var opErr *net.OpError
	var dnsErr *net.DNSError
	errors.As(err, &opErr)
	errors.As(err, &dnsErr)
	switch {
	case dnsErr != nil, opErr != nil && opErr.Op == "dial":
		return fmt.Sprintf("Firn couldn't connect to %s for model %s.", providerName, model)
	case opErr != nil, errors.Is(err, io.EOF), errors.Is(err, io.ErrUnexpectedEOF),
		// ponytail: go-llm's openai-compat stream reports a stream cut before
		// its final chunk only as this text, with no sentinel to match. Swap
		// for errors.Is once go-llm exports one.
		strings.Contains(err.Error(), "ended before final chunk"):
		// The provider closed the connection before or while answering.
		return fmt.Sprintf("The connection to %s was interrupted for model %s.", providerName, model)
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

// normalizeSpace turns every control, format and space rune (bidi overrides
// and Unicode spaces included) into one ASCII space between words. regexp's
// \s is ASCII only, so this runs before any pattern.
func normalizeSpace(text string) string {
	return strings.Join(strings.Fields(strings.Map(func(r rune) rune {
		if unicode.IsGraphic(r) && !unicode.IsSpace(r) {
			return r
		}
		return ' '
	}, text)), " ")
}

// publicProviderDetail is the provider's message as the chat may show it, or
// "" when it may not. The configured key is checked first against the text as
// received, then as the transport sends it (trimmed) and with its whitespace
// normalized like the text: text echoing it in any form drops the detail, as
// does text that looks structured or mentions a credential. What passes is
// plain prose; a long opaque token in it still becomes [redacted].
func publicProviderDetail(text, apiKey string) string {
	normalized := normalizeSpace(text)
	for _, key := range []string{apiKey, strings.TrimSpace(apiKey), normalizeSpace(apiKey)} {
		if key != "" && (strings.Contains(text, key) || strings.Contains(normalized, key)) {
			return ""
		}
	}
	if structuredText.MatchString(normalized) || credentialWord.MatchString(camelBoundary.ReplaceAllString(normalized, "$1$3$5$7 $2$4$6$8")) {
		return ""
	}
	return opaqueToken.ReplaceAllString(normalized, "[redacted]")
}

// namesModelMissing reports whether a provider's text says that this model,
// by its configured name, is missing: "<name> not found", "model <name> does
// not exist", "Model <name> isn't included in <plan>", "unknown model <name>",
// optionally quoted. The name must be the subject or object of the phrase, so
// "Unknown model parameter: temperature for model big-coder" or "tool calling
// for this model is not available" fall to the generic refusal.
func namesModelMissing(detail, model string) bool {
	// models.json names are not length-checked; a huge one must not reach the
	// regexp compiler, whose size limit would otherwise fail the presenter.
	if model == "" || detail == "" || len(model) > maxModelMatchBytes {
		return false
	}
	name := "['\"`‘“]?" + regexp.QuoteMeta(model) + "['\"`’”]?"
	// Where the name stops: a dot or colon ends it only before a space or the
	// end, so "qwen3" does not match inside "qwen3:8b" or "qwen3.5".
	end := `(?:$|[\s,;!?)]|[.:](?:\s|$))`
	pattern := `(?i)(?:^|[\s:(])` + name + `\s+(?:(?:is|was)\s+)?(?:not found|not included|(?:isn't|isn’t) included|(?:does not|doesn't|doesn’t) exist)\b` +
		`|\b(?:unknown|no such|invalid) model:?\s+` + name + end +
		`|\bmodel not found:?\s+` + name + end
	re, err := regexp.Compile(pattern)
	return err == nil && re.MatchString(detail)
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
