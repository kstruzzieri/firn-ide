package ai

import (
	"context"
	"errors"
	"slices"
	"time"

	"github.com/kstruzzieri/go-llm/config"
	"github.com/kstruzzieri/go-llm/configview"
	"github.com/kstruzzieri/go-llm/fingerprint"
	"github.com/kstruzzieri/go-llm/provider"
)

var errChoiceGeneration = errors.New("evidence changed while explaining model choices")

// listingRead remembers the generation ExplainListing observed. A page's
// member names, access and capabilities must come from that same generation.
type listingRead struct {
	fingerprint.EvidenceReader
	generation int64
}

func (r *listingRead) ReadSnapshot(ctx context.Context, endpoint, adapter string, key *string, legacy string, models []string, now time.Time) (fingerprint.EvidenceSnapshot, error) {
	snap, err := r.EvidenceReader.ReadSnapshot(ctx, endpoint, adapter, key, legacy, models, now)
	r.generation = snap.Generation
	return snap, err
}

// explainChoices batches the evidence reads for the bounded slice. The
// library's per-model reader otherwise reloads the complete listing for
// every selector. Only the capability digest follows the anonymous runtime
// on Ollama. The access map continues to describe the real account.
func (r *listingRead) explainChoices(ctx context.Context, cfg config.Config, name string, pages ...*ProviderListing) error {
	var names []string
	for _, page := range pages {
		if page != nil {
			names = append(names, page.Models...)
		}
	}
	if len(names) == 0 {
		return nil
	}
	pc := cfg.Providers[name]
	binding, err := provider.EvidenceBindingFor(pc.BaseURL, pc.APIFormat)
	if err != nil {
		return err
	}
	var spellings []string
	for _, model := range names {
		spellings = append(spellings, provider.EvidenceModelNames(binding.Adapter, model)...)
	}
	slices.Sort(spellings)
	spellings = slices.Compact(spellings)
	now := time.Now()
	reader := r.EvidenceReader
	if binding.Adapter == fingerprint.AdapterOllama {
		reader = &ollamaDigestReader{EvidenceReader: reader}
	}
	snap, err := reader.ReadSnapshot(ctx, binding.Endpoint, binding.Adapter, &pc.APIKey, name, spellings, now)
	if err != nil {
		return provider.ErrEvidenceUnreadable
	}
	if snap.Generation != r.generation {
		return errChoiceGeneration
	}
	if binding.Adapter == fingerprint.AdapterOllama && pc.APIKey != "" {
		anonymous := ""
		runtime, err := reader.ReadSnapshot(ctx, binding.Endpoint, binding.Adapter, &anonymous, "", spellings, now)
		if err != nil {
			return provider.ErrEvidenceUnreadable
		}
		if runtime.Generation != r.generation {
			return errChoiceGeneration
		}
		snap.Listing = runtime.Listing
	}
	batch := newChoiceReader(reader, snap)
	for _, page := range pages {
		if page == nil {
			continue
		}
		for _, model := range page.Models {
			key := provider.ModelKey{Provider: name, Model: model}
			exp, err := configview.ExplainCapabilities(ctx, cfg, batch, loadCatalog(), key)
			if err != nil {
				return err
			}
			yes, no := countedMasks(exp.Capabilities)
			facts, access := projectEvidence(modelEvidence{facts: exp.Capabilities, access: exp.Access, yes: yes, no: no})
			page.Choices = append(page.Choices, ModelChoice{Model: model, CapabilityFacts: facts, Access: access})
		}
	}
	return nil
}

// choiceReader is scoped to one provider and one immutable snapshot.
// Give ExplainCapabilities the same model spellings it would get in a
// direct lookup, without scanning every member or row for each model.
type choiceReader struct {
	fingerprint.EvidenceReader
	snapshot fingerprint.EvidenceSnapshot
	rows     map[string][]fingerprint.EvidenceRow
	members  map[string]fingerprint.ListingMember
}

func newChoiceReader(reader fingerprint.EvidenceReader, snap fingerprint.EvidenceSnapshot) *choiceReader {
	r := &choiceReader{EvidenceReader: reader, snapshot: snap, rows: make(map[string][]fingerprint.EvidenceRow), members: make(map[string]fingerprint.ListingMember)}
	for _, row := range snap.Rows {
		r.rows[row.Model] = append(r.rows[row.Model], row)
	}
	if snap.Listing != nil {
		for _, member := range snap.Listing.Members {
			r.members[member.Model] = member
		}
	}
	return r
}

func (r *choiceReader) ReadSnapshot(_ context.Context, _, _ string, _ *string, _ string, models []string, _ time.Time) (fingerprint.EvidenceSnapshot, error) {
	snap := r.snapshot
	snap.Rows = nil
	if snap.Listing != nil {
		l := *snap.Listing
		l.Members = nil
		snap.Listing = &l
	}
	for _, model := range models {
		snap.Rows = append(snap.Rows, r.rows[model]...)
		if m, ok := r.members[model]; ok {
			snap.Listing.Members = append(snap.Listing.Members, m)
		}
	}
	return snap, nil
}
