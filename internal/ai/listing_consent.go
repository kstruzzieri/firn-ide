package ai

import (
	_ "embed"
	"encoding/json"
	"slices"
	"strings"
	"sync"

	"github.com/kstruzzieri/go-llm/config"
	"github.com/kstruzzieri/go-llm/provider"
)

// The add form and the backend classify a preset by the same destination,
// even after a rename. The form's preset ID is deliberately never trusted.
//
//go:embed provider_presets.json
var providerPresetData []byte

type listingPreset struct {
	ID       string `json:"id"`
	Label    string `json:"label"`
	Endpoint string `json:"endpoint"`
	Format   string `json:"apiFormat"`
	Listing  string `json:"listing"`
}

var listingPresets = sync.OnceValue(func() []listingPreset {
	var presets []listingPreset
	if err := json.Unmarshal(providerPresetData, &presets); err != nil {
		return nil
	}
	return presets
})

func listingKind(endpoint, format string) string {
	if format == "" {
		format = "ollama"
	}
	canonical, _, err := NormalizeEndpoint(endpoint)
	if err == nil {
		for _, p := range listingPresets() {
			if p.Endpoint == canonical && p.Format == format {
				return p.Listing
			}
		}
	}
	return "unknown"
}

// listingTarget contains only the grant identity and API format. A credential
// is resolved at dispatch and never retained in the challenge.
type listingTarget struct {
	Destination ProviderDestination
	Format      string
}

func modelTargetFor(cfg *config.Config, name string) (listingTarget, bool) {
	if cfg == nil {
		return listingTarget{}, false
	}
	pc := cfg.Provider(name)
	if pc == nil {
		return listingTarget{}, false
	}
	return newModelTarget(name, pc.BaseURL, pc.APIFormat)
}

// A destination can support an exact-name choice and a capability check
// even when its preset explicitly rules out listing.
func newListingTarget(name, base, format string) (listingTarget, bool) {
	t, ok := newModelTarget(name, base, format)
	return t, ok && t.canList()
}

func (t listingTarget) canList() bool {
	return listingKind(t.Destination.Endpoint, t.Format) != "none"
}

func newModelTarget(name, base, format string) (listingTarget, bool) {
	if !validRequestIdentifier(name) || !golemAddressable(name) {
		return listingTarget{}, false
	}
	endpoint, local, err := NormalizeEndpoint(base)
	if err != nil || !validRequestEndpoint(endpoint) {
		return listingTarget{}, false
	}
	dst, err := provider.NewDestination(name, base)
	if err != nil || dst.BaseURL() != endpoint || dst.IsLocal() != local {
		return listingTarget{}, false
	}
	binding, err := provider.EvidenceBindingFor(base, format)
	if err != nil || binding.Endpoint != endpoint {
		return listingTarget{}, false
	}
	class := "remote"
	if local {
		class = "local"
	}
	return listingTarget{Destination: ProviderDestination{Provider: name, Endpoint: endpoint, Classification: class, Digest: destinationDigest(name, endpoint)}, Format: binding.Adapter}, true
}

// Use the original changes for intent (blank creation has already consumed
// its first add), and the fully gated document for the destination.
func plannedListings(req SettingsApplyRequest, cfg *config.Config) ([]listingTarget, bool) {
	var targets []listingTarget
	for _, change := range req.Changes {
		if !change.ListAfterApply {
			continue
		}
		target, ok := modelTargetFor(cfg, change.Name)
		if !ok || !target.canList() || change.Kind != changeKindProviderAdd || change.APIFormat == nil || target.Format != *change.APIFormat {
			return nil, false
		}
		targets = append(targets, target)
	}
	slices.SortFunc(targets, func(a, b listingTarget) int { return strings.Compare(a.Destination.Provider, b.Destination.Provider) })
	return targets, true
}

func (target listingTarget) grant() ReachableDestination {
	return ReachableDestination{Destination: target.Destination, Hops: []ReachableHop{{UseCase: "listing/" + target.Format}}}
}

// The normal route delta alone would miss an unrouted provider or one
// already reachable but never granted. Ask once, with both reasons.
func missingApplyGrants(pre, post []ReachableDestination, targets []listingTarget, consent *ConsentStore) []ReachableDestination {
	missing := newRemoteDestinations(pre, post, consent)
	for _, target := range targets {
		entry := target.grant()
		if len(newRemoteDestinations(nil, []ReachableDestination{entry}, consent)) == 0 {
			continue
		}
		i := slices.IndexFunc(missing, func(d ReachableDestination) bool { return d.Destination.Digest == entry.Destination.Digest })
		if i < 0 {
			missing = append(missing, entry)
			continue
		}
		missing[i].Hops = append(slices.Clone(missing[i].Hops), entry.Hops...)
	}
	slices.SortFunc(missing, func(a, b ReachableDestination) int {
		return strings.Compare(a.Destination.Digest, b.Destination.Digest)
	})
	return missing
}
