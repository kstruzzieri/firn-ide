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

// The provider's own text never reaches the chat: it is untrusted, can quote
// any credential the request or an upstream carried, and no filter over it
// has held up. These patterns only choose which fixed sentence to show; the
// raw text stays in the host log.
var (
	// The prompt, conversation or context itself too long, or its token count
	// past a limit. "Input validation failed: tool name is too long" or
	// "request exceeds your quota" is not this.
	tooLong = regexp.MustCompile(`(?i)\b(prompt|conversation|messages?|context|input)( length| tokens?)? (is |are )?(too long|longer than)\b|\b(prompt|input|conversation|context|messages?)( length| tokens?)? exceed(s|ed)?\b[^.:;]{0,30}\b(length|tokens?|context (window|length)|size|characters)\b|\b(prompt|input|conversation|context|messages?)\b[^.:;]{0,30}\b(at most|maximum of|limit of)\s+\d[\d,]*\s+tokens\b|\b(maximum context length|context_length_exceeded|too many (input )?tokens)\b|\bmodel\b[^.:;]{0,20}\bsupports at most \d[\d,]* tokens\b`)
	// A restriction on where the request comes from, said in one phrase: "not
	// available in your region", "Country, region, or territory not
	// supported", "User location is not supported", "Your region is blocked".
	// "Unsupported tool schema property: location", "parameter country is not
	// supported" or "for help in your region, contact support" is not this.
	regionRefusal = regexp.MustCompile(`(?i)\b(not (available|supported|allowed|permitted|served)|unavailable|unsupported|blocked|restricted)\b (in|from|for) (your|this|the) (region|country|location|territory)\b|(?:\b(your|this|user) (region|country|location|territory)|(?:^|[.:;!?,\-]\s+|[(\[]\s*)(region|country|countries)(,? (or )?(region|country|territory))*),? (is |are )?(not (supported|allowed|available|permitted|served)|blocked|restricted|unavailable|unsupported)\b`)
	// A rate limit stated over a time window ("per minute", "retry in 10s"),
	// which a 429 naming a quota can also be. A bare "try again" is not one:
	// "Insufficient credits. Add credits and try again." is the account.
	rateWindow = regexp.MustCompile(`(?i)\b(per (second|minute|hour|day)|requests per|(retry|try again) (in|after) \d|rate limit)`)
	// The account's quota, plan or billing stated as the cause. A passing
	// mention ("Invalid API key; see billing settings") is not this.
	accountRefusal = regexp.MustCompile(`(?i)\b(exceed(s|ed)? (your |the )?(account('s)? |current )?quota|quota (exceeded|reached|exhausted)|insufficient (quota|funds|balance|credits?)|out of credits|payment required|billing (required|issue|problem|(hard )?limit)|subscription (required|expired|inactive)|upgrade your plan)\b`)
)

// runFailureMessage is the presentation boundary for run.failed events
// (golem.Options.FailureMessage). Model request refusals name the provider
// and status, with a possible cause based only on that status and whether
// the request offered tools. Other HTTP and connection failures retain
// their diagnoses. No provider, network or certificate text is included. Every
// other failure keeps its fixed sentence. Run still returns the raw error,
// which the host logs.
func runFailureMessage(target providerTarget, code string, err error) string {
	// Non-provider runtime/lifecycle failures always keep their fixed sentence
	// so an observer or local error (such as an io.EOF from a sink) cannot be
	// misread as a provider network drop.
	switch code {
	case "run_conflict":
		return "A Golem run is already active."
	case "runtime_closed":
		return "Golem is shutting down."
	case "invalid_request":
		return "The Golem request is invalid."
	case "observer_failed":
		return "The Golem run failed."
	}
	providerName := displayName(target.destination.Provider)
	model := displayName(target.model.Name)
	var statusErr httpStatusError
	if errors.As(err, &statusErr) && statusErr.HTTPStatusCode() >= 300 {
		// A model refusal uses only the status and our own request. Keep it
		// ahead of statusFailure, which reads the body for other diagnoses.
		if code == "provider_rejected" {
			status := statusErr.HTTPStatusCode()
			message := fmt.Sprintf("%s refused the request (%d).", providerName, status)
			switch {
			case (status == 400 || status == 422) && errors.Is(err, errToolsOffered):
				return message + " This model may not support tool calls."
			case status == 404:
				return message + " This model may not be on your plan, or is no longer served."
			}
			return message
		}
		return capUTF16(statusFailure(target, providerName, model, statusErr), maxRunFailureUnits)
	}
	var netErr net.Error
	if errors.As(err, &netErr) && netErr.Timeout() {
		return capUTF16(fmt.Sprintf("%s didn't answer in time for model %s.", providerName, model), maxRunFailureUnits)
	}
	var certErr *tls.CertificateVerificationError
	if errors.As(err, &certErr) {
		return capUTF16(fmt.Sprintf("Firn couldn't verify the TLS certificate of %s for model %s.", providerName, model), maxRunFailureUnits)
	}
	var tlsRecordErr tls.RecordHeaderError
	var tlsAlertErr tls.AlertError
	if errors.As(err, &tlsRecordErr) || errors.As(err, &tlsAlertErr) {
		return capUTF16(fmt.Sprintf("Firn couldn't connect to %s for model %s.", providerName, model), maxRunFailureUnits)
	}
	// Only a dial or lookup failure means Firn never reached the provider. A
	// read or write failure cut an exchange already under way. *url.Error is
	// a net.Error too, also for a request refused locally before any dial, so
	// net.Error alone proves nothing.
	var opErr *net.OpError
	var dnsErr *net.DNSError
	errors.As(err, &opErr)
	errors.As(err, &dnsErr)
	// ponytail: go-llm's openai-compat stream reports a stream cut short only
	// as fixed text, with no sentinel to match. Swap these for errors.Is once
	// go-llm exports them.
	text := ""
	if err != nil {
		text = err.Error()
	}
	switch {
	case dnsErr != nil, opErr != nil && opErr.Op == "dial", strings.Contains(text, "server gave HTTP response to HTTPS client"):
		return capUTF16(fmt.Sprintf("Firn couldn't connect to %s for model %s.", providerName, model), maxRunFailureUnits)
	case opErr != nil, errors.Is(err, io.EOF), errors.Is(err, io.ErrUnexpectedEOF):
		return capUTF16(fmt.Sprintf("The connection to %s was interrupted for model %s.", providerName, model), maxRunFailureUnits)
	case strings.Contains(text, "ended before final chunk"), strings.Contains(text, "ended before usage chunk"):
		// The stream closed cleanly but short: a missing finish reason or usage
		// report. Nothing says the connection dropped.
		return capUTF16(fmt.Sprintf("%s sent an incomplete answer for model %s.", providerName, model), maxRunFailureUnits)
	}
	if code == "provider_unavailable" {
		return "The model provider is unavailable."
	}
	return "The Golem run failed."
}

// statusFailure is the sentence for a provider's non-2xx HTTP response.
func statusFailure(target providerTarget, providerName, model string, statusErr httpStatusError) string {
	status := statusErr.HTTPStatusCode()
	reason := normalizeSpace(statusDetail(statusErr))
	switch {
	case status >= 300 && status < 400:
		// runtime.go rejects redirects (http.ErrUseLastResponse), so any 3xx
		// ends the call without following Location.
		return fmt.Sprintf("%s redirected the request for model %s (HTTP %d), which Firn doesn't follow.", providerName, model, status)
	// An explicit reason comes before any inference from 401/403 alone; a
	// region restriction before the model, which it may name.
	case status >= 400 && status < 500 && status != 401 && status != 429 && regionRefusal.MatchString(reason):
		return fmt.Sprintf("%s doesn't accept requests from your region for model %s (HTTP %d).", providerName, model, status)
	case (status == 400 || status == 403 || status == 404) && namesModelMissing(reason, target.model.Name):
		return fmt.Sprintf("Model %s isn't available on %s (HTTP %d).", model, providerName, status)
	case status == 429 && rateWindow.MatchString(reason):
		return fmt.Sprintf("%s is rate limiting requests for model %s (HTTP 429).", providerName, model)
	case status == 402 || (status >= 400 && status < 500 && status != 401 && accountRefusal.MatchString(reason)):
		return fmt.Sprintf("%s refused the request for model %s because of the account's quota, plan or billing (HTTP %d).", providerName, model, status)
	case status == 429:
		return fmt.Sprintf("%s is rate limiting requests for model %s (HTTP 429).", providerName, model)
	case (status == 401 || status == 403) && target.apiFormat != "openai-compat":
		// Only the openai-compat backend sends a configured key; an Ollama
		// endpoint behind authentication never received one.
		return fmt.Sprintf("%s requires authentication Firn does not send for model %s (HTTP %d).", providerName, model, status)
	case (status == 401 || status == 403) && target.apiKey == "":
		return fmt.Sprintf("%s needs an API key for model %s (HTTP %d).", providerName, model, status)
	case status == 401 || status == 403:
		return fmt.Sprintf("%s rejected the API key for model %s (HTTP %d).", providerName, model, status)
	case status == 413 || ((status == 400 || status == 422) && tooLong.MatchString(reason)):
		return fmt.Sprintf("The conversation is too long for model %s on %s (HTTP %d). Start a new chat or send a shorter message.", model, providerName, status)
	case status >= 500:
		return fmt.Sprintf("%s had a server error for model %s (HTTP %d).", providerName, model, status)
	default:
		return fmt.Sprintf("%s refused the request for model %s (HTTP %d).", providerName, model, status)
	}
}

// statusDetail is the provider's message from a status error, without the
// backend's "openaicompat: 401 Unauthorized: " or "ollama: HTTP 404: " lead.
// It only picks a sentence; it is never shown.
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

// namesModelMissing reports whether a provider's text says that this model,
// by its configured name, is missing or not offered: "<name> not found",
// "model <name> does not exist", "Model <name> isn't included in <plan>",
// "Model <name> is not available on your plan", "unknown model <name>",
// optionally quoted. The name must be the subject or object of the phrase, so
// "Unknown model parameter: temperature for model big-coder" or "tool calling
// for this model is not available" do not count.
func namesModelMissing(detail, model string) bool {
	// models.json names are not length-checked; a huge one must not reach the
	// regexp compiler, whose size limit would otherwise fail the presenter.
	if model == "" || detail == "" || len(model) > maxModelMatchBytes {
		return false
	}
	name := "['\"`‘“]?(?:models/)?" + regexp.QuoteMeta(model) + "['\"`’”]?"
	// Where the name stops: a dot or colon ends it only before a space or the
	// end, so "qwen3" does not match inside "qwen3:8b" or "qwen3.5", and a
	// following option noun ("Invalid model big-coder parameter: ...") does not
	// read as an invalid model.
	end := `(?:$|[,;!?)\]]|[.:](?:\s|$)|\s+\(|\s+(?:for|on|in|at|from|was|is|cannot|can't|can’t|does|doesn't|doesn’t|try|please|check|see|or|and)\b)`
	// Subject form requires the model to open its clause (optionally with
	// "the"/"this"/"requested" and "model "), so feature phrases like "Tool
	// calling for model big-coder is not available" or another owner's
	// "org/<name>" do not match.
	pattern := `(?i)(?:^|[.:;!?,\-]\s+|[(\[]\s*)(?:(?:the|this|requested)\s+)?(?:model\s+)?` + name + `\s+(?:(?:is|was)\s+)?(?:(?:not found|not included|(?:isn't|isn’t) included|(?:does not|doesn't|doesn’t) exist|not available|(?:isn't|isn’t) available|unavailable|not a valid model(?:\s+id)?)\b|(?:not|isn't|isn’t) supported(?:\s+(?:by|on|in)\b|[,;!?.)\]]|$))` +
		`|\b(?:unknown|no such|invalid) model:?\s+` + name + end +
		`|\bmodel not found:?\s+` + name + end +
		`|\b(?:do not|don't|don’t|does not|doesn't|doesn’t) have access to (?:the )?model:?\s+` + name + end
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
	if limit <= 0 {
		return ""
	}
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
