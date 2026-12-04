package ai

import (
	"strings"

	"github.com/kstruzzieri/go-llm/provider"
)

const (
	credentialService = "io.github.kstruzzieri.go-llm.provider-api-key.v1"
	maxStoreKeyBytes  = 2560
	// maxCredentialSlugBytes caps the readable prefix of an account name.
	maxCredentialSlugBytes = 24
)

// credentialSlug produces a readable 1-24 ASCII byte label from the provider
// name, following the #435 / go-llm#690 naming scheme (defined over UTF-8
// bytes, not runes).
func credentialSlug(name string) string {
	var b strings.Builder
	b.Grow(len(name))
	inSep := false
	for i := 0; i < len(name); i++ {
		c := name[i]
		switch {
		case c >= 'A' && c <= 'Z':
			b.WriteByte(c + ('a' - 'A'))
			inSep = false
		case (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9'):
			b.WriteByte(c)
			inSep = false
		default:
			if !inSep {
				b.WriteByte('-')
				inSep = true
			}
		}
	}
	slug := strings.Trim(b.String(), "-")
	if len(slug) > maxCredentialSlugBytes {
		slug = strings.TrimRight(slug[:maxCredentialSlugBytes], "-")
	}
	if slug == "" {
		return "provider"
	}
	return slug
}

// credentialAccount returns the OS credential store account identifier for
// providerName and its already-canonicalized endpoint.
func credentialAccount(providerName, canonicalEndpoint string) string {
	return credentialSlug(providerName) + "-" + destinationDigest(providerName, canonicalEndpoint)
}

// credentialAccountForURL normalizes rawBaseURL and returns the OS credential
// store account identifier, or ("", false) when the URL cannot be normalized
// or the name is one the golem CLI cannot address.
func credentialAccountForURL(providerName, rawBaseURL string) (string, bool) {
	canonical, _, err := NormalizeEndpoint(rawBaseURL)
	if err != nil || !golemAddressable(providerName) {
		return "", false
	}
	return credentialAccount(providerName, canonical), true
}

// golemAddressable reports whether go-llm's provider.NewDestination accepts
// providerName, the rule the golem CLI resolves stored keys by: no "/" and no
// control or line-breaking rune. The fixed endpoint is always valid, so only
// the name can fail.
func golemAddressable(providerName string) bool {
	_, err := provider.NewDestination(providerName, "http://localhost")
	return err == nil
}
