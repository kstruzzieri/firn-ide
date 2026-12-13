package ai

import (
	"context"
	"errors"
	"slices"
	"strings"
	"time"

	"github.com/kstruzzieri/go-llm/fingerprint"
)

// This partition is outside all adapters provider.EvidenceBindingFor allows.
// Firn writes it only alongside a native Ollama listing saved to a keyed
// account. The request was anonymous, so a *known* model's digest can count
// even on an alias, but no catalog or owner may cross account boundaries.
const ollamaDigestPartition = "firn-ollama-digests-v1"

// listingWriter borrows no lock or connection during the provider request.
// WithPublish calls only PublishListings. Validate the handle once more
// under the store lock when go-llm actually has something to publish.
func (e *evidenceStore) listingWriter(ctx context.Context) fingerprint.EvidenceWriter {
	var w fingerprint.EvidenceWriter
	e.read(ctx, func(r fingerprint.EvidenceReader, _ string) {
		if r != nil && ctx.Err() == nil {
			w = &listingPublisher{EvidenceWriter: e.store.Log(), owner: e, binding: e.binding}
		}
	})
	return w
}

type listingPublisher struct {
	fingerprint.EvidenceWriter
	owner   *evidenceStore
	binding uint64
}

// current is called under e.mu, both before committing a listing and when
// deciding whether the final reply belongs to this store.
func (w *listingPublisher) current(e *evidenceStore) bool {
	return w.owner == e && !e.closed && e.binding == w.binding && e.store != nil && e.store.Log() == w.EvidenceWriter
}

func (w *listingPublisher) PublishListings(ctx context.Context, pubs []fingerprint.ListingPublish) error {
	// Keep the actual provider facts on their original listing. Both
	// replacements share one transaction and the original observation time.
	batch := make([]fingerprint.ListingPublish, 0, len(pubs))
	for _, pub := range pubs {
		batch = append(batch, pub)
		if pub.Adapter != fingerprint.AdapterOllama || pub.APIKey == "" {
			continue
		}
		index := fingerprint.ListingPublish{
			Endpoint: pub.Endpoint, Adapter: ollamaDigestPartition, StartedAt: pub.StartedAt,
			Members: make([]fingerprint.ListingMember, len(pub.Members)),
		}
		for i, m := range pub.Members {
			index.Members[i] = fingerprint.ListingMember{Model: sha256Hex([]byte(m.Model)), Digest: m.Digest}
		}
		batch = append(batch, index)
	}
	e := w.owner
	e.mu.Lock()
	defer e.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return err
	}
	if !w.current(e) {
		return errors.New("listing store changed")
	}
	return w.EvidenceWriter.PublishListings(ctx, batch)
}

// ollamaDigestReader is confined to one capability explanation pass. It
// never handles ExplainListing, account access, or provider traffic.
type ollamaDigestReader struct {
	fingerprint.EvidenceReader
	// Reuse an index only until a snapshot reports a different generation.
	indexes map[string]fingerprint.EvidenceSnapshot
}

func (r *ollamaDigestReader) ReadSnapshot(ctx context.Context, endpoint, adapter string, key *string, legacy string, models []string, now time.Time) (fingerprint.EvidenceSnapshot, error) {
	if adapter != fingerprint.AdapterOllama || key == nil || *key != "" || len(models) == 0 {
		return r.EvidenceReader.ReadSnapshot(ctx, endpoint, adapter, key, legacy, models, now)
	}
	// Compare two committed observations, never merging an omitted model
	// back from the older one. Retry only the local reads if a writer raced.
	for range 3 {
		snap, err := r.EvidenceReader.ReadSnapshot(ctx, endpoint, adapter, key, legacy, models, now)
		if err != nil {
			return fingerprint.EvidenceSnapshot{}, err
		}
		idx, ok := r.indexes[endpoint]
		if !ok || idx.Generation != snap.Generation {
			idx, err = r.EvidenceReader.ReadSnapshot(ctx, endpoint, ollamaDigestPartition, key, "", nil, now)
			if err != nil {
				return fingerprint.EvidenceSnapshot{}, err
			}
			if r.indexes == nil {
				r.indexes = make(map[string]fingerprint.EvidenceSnapshot)
			}
			r.indexes[endpoint] = idx
		}
		if idx.Generation != snap.Generation {
			continue
		}
		if idx.Listing != nil && (snap.Listing == nil || idx.Listing.StartedAt.After(snap.Listing.StartedAt)) {
			snap.Listing = digestsForModels(idx.Listing, models)
		}
		return snap, nil
	}
	return fingerprint.EvidenceSnapshot{}, errors.New("capability store changed during digest read")
}

// ReadSnapshot returns members ordered by model. Return only the requested
// spellings and let go-llm apply its normal exact-name and :latest selection.
func digestsForModels(idx *fingerprint.ListingSnapshot, models []string) *fingerprint.ListingSnapshot {
	out := *idx
	out.Members = nil
	for _, model := range models {
		hashed := sha256Hex([]byte(model))
		i, found := slices.BinarySearchFunc(idx.Members, hashed, func(m fingerprint.ListingMember, id string) int { return strings.Compare(m.Model, id) })
		if found {
			out.Members = append(out.Members, fingerprint.ListingMember{Model: model, Digest: idx.Members[i].Digest})
		}
	}
	return &out
}
