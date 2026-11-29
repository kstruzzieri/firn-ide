package ai

import "strings"

const (
	credentialService = "io.github.kstruzzieri.go-llm.provider-api-key.v1"
	maxStoreKeyBytes  = 2560
)

// credentialSlug produces a readable 1-24 ASCII byte label from providerName
// following the #435 / go-llm#690 naming scheme (defined over UTF-8 bytes, not runes).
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
	if len(slug) > 24 {
		slug = strings.TrimRight(slug[:24], "-")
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
// store account identifier, or ("", false) when the URL cannot be normalized.
func credentialAccountForURL(providerName, rawBaseURL string) (string, bool) {
	canonical, _, err := NormalizeEndpoint(rawBaseURL)
	if err != nil {
		return "", false
	}
	return credentialAccount(providerName, canonical), true
}
