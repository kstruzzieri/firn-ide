package ai

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"maps"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/kstruzzieri/go-llm/config"
	"github.com/kstruzzieri/go-llm/configview"
	"github.com/kstruzzieri/go-llm/fingerprint"
	"github.com/kstruzzieri/go-llm/provider"
)

type listingView struct {
	state, failure  string
	snapshot, named *ProviderListing
}

// ListingPageResult is an offline continuation. Only ok carries any names,
// and only an incomplete page carries another single-use cursor.
type ListingPageResult struct {
	Status  string        `json:"status"`
	Models  []string      `json:"models,omitempty"`
	Next    string        `json:"next,omitempty"`
	Choices []ModelChoice `json:"choices,omitempty"`
}

// A binding is an equality check for session-only state. It is never sent
// to the page, persisted, or used to address an account in go-llm.
type listingBinding [sha256.Size]byte

var listingSessionKey = sync.OnceValue(func() [32]byte {
	var key [32]byte
	_, _ = rand.Read(key[:])
	return key
})

func bindingForListing(name string, pc config.ProviderConfig) listingBinding {
	key := listingSessionKey()
	mac := hmac.New(sha256.New, key[:])
	endpoint, _, _ := NormalizeEndpoint(pc.BaseURL)
	format := pc.APIFormat
	if format == "" {
		format = fingerprint.AdapterOllama
	}
	for _, part := range []string{name, endpoint, format, pc.APIKey} {
		_, _ = mac.Write(binary.BigEndian.AppendUint64(nil, uint64(len(part))))
		_, _ = mac.Write([]byte(part))
	}
	return listingBinding(mac.Sum(nil))
}

type listingCursor struct {
	generation int64 // names alone cannot detect changes in capability evidence or access
	named      bool
	provider   string
	binding    listingBinding
	listedAt   time.Time
	digest     [sha256.Size]byte
	offset     int
	expires    time.Time
}

type listingFailure struct {
	binding    listingBinding
	hasListing bool
	listedAt   time.Time
	code       string
}

// The session stores neither credentials nor model lists. e.mu guards
// access, including the read that validates a continuation.
type listingSession struct {
	cursors  map[string]listingCursor
	failures map[string]listingFailure
}

// A failed attempt applies only to the previously observed store winner.
// A success or an intervening publication (including by a CLI) supersedes it.
func (e *evidenceStore) recordListing(name string, pc config.ProviderConfig, before configview.ListingExplanation, failure string, source fingerprint.EvidenceWriter) {
	e.mu.Lock()
	defer e.mu.Unlock()
	w, ok := source.(*listingPublisher)
	if !ok || !w.current(e) {
		return
	}
	if failure == "" {
		delete(e.listings.failures, name)
		return
	}
	if failure != "save_failed" && !slices.Contains(listingReasons, failure) {
		failure = "no_result"
	}
	if e.listings.failures == nil {
		e.listings.failures = make(map[string]listingFailure)
	}
	e.listings.failures[name] = listingFailure{
		binding: bindingForListing(name, pc), listedAt: before.ListedAt,
		hasListing: before.HasListing, code: failure,
	}
}

func (s *listingSession) prune(providers map[string]config.ProviderConfig, now time.Time) {
	maps.DeleteFunc(s.failures, func(name string, f listingFailure) bool {
		pc, ok := providers[name]
		return !ok || (!strings.Contains(pc.APIKey, "${") && bindingForListing(name, pc) != f.binding)
	})
	maps.DeleteFunc(s.cursors, func(_ string, c listingCursor) bool {
		pc, ok := providers[c.provider]
		return !ok || !now.Before(c.expires) || (!strings.Contains(pc.APIKey, "${") && bindingForListing(c.provider, pc) != c.binding)
	})
}

func (e *evidenceStore) readListing(ctx context.Context, cfg config.Config, name string, reader fingerprint.EvidenceReader, secret func(string) bool) (listingView, error) {
	pc := cfg.Providers[name]
	target, ok := modelTargetFor(&cfg, name)
	if !ok {
		return listingView{state: "invalid_target"}, nil
	}
	if strings.Contains(pc.APIKey, "${") {
		return listingView{state: "key_unavailable"}, nil
	}
	if reader == nil {
		return listingView{state: "store_unavailable"}, nil
	}
	// A concurrent writer can publish between reading names and reading
	// their evidence. Retry that local race only, never a provider request.
	for range 3 {
		view, err := e.readListingSnapshot(ctx, cfg, name, reader, secret, target)
		if !errors.Is(err, errChoiceGeneration) {
			return view, err
		}
	}
	return listingView{state: "store_unavailable"}, provider.ErrEvidenceUnreadable
}

func (e *evidenceStore) readListingSnapshot(ctx context.Context, cfg config.Config, name string, reader fingerprint.EvidenceReader, secret func(string) bool, target listingTarget) (listingView, error) {
	pc := cfg.Providers[name]
	read := &listingRead{EvidenceReader: reader}
	exp, err := configview.ExplainListing(ctx, cfg, read, name)
	if err != nil {
		return listingView{state: "store_unavailable"}, err
	}
	if exp.Unavailable != "" {
		return listingView{state: "key_unavailable"}, nil
	}
	named, namedDigest := projectNamed(exp, pc.APIKey, secret, 0)
	view := listingView{state: "ready", named: named}
	var digest [sha256.Size]byte
	if target.canList() {
		view.snapshot, digest = projectListing(exp, pc.APIKey, secret, 0)
	} else {
		view.state = "no_list"
	}
	if err := read.explainChoices(ctx, cfg, name, view.snapshot, named); err != nil {
		return listingView{state: "store_unavailable"}, err
	}
	if e != nil {
		if named != nil {
			e.nextPage(named, listingCursor{provider: name, generation: read.generation, binding: bindingForListing(name, pc), named: true, digest: namedDigest})
		}
		if view.state == "no_list" {
			return view, nil
		}
		c := listingCursor{provider: name, generation: read.generation, binding: bindingForListing(name, pc), listedAt: exp.ListedAt, digest: digest}
		if f, ok := e.listings.failures[name]; ok {
			if f.binding == c.binding && f.hasListing == exp.HasListing && f.listedAt.Equal(exp.ListedAt) {
				view.failure = f.code
			} else {
				delete(e.listings.failures, name)
			}
		}
		if view.snapshot != nil {
			e.nextPage(view.snapshot, c)
		}
	}
	return view, nil
}

const maxListingCursors = 4 * maxProjectionEntries // listed and named pages for two projections

func (e *evidenceStore) nextPage(l *ProviderListing, c listingCursor) {
	c.offset += len(l.Models)
	if c.offset >= l.Total-l.Truncated {
		return
	}
	cursors := e.listings.cursors
	if cursors == nil {
		cursors = make(map[string]listingCursor)
		e.listings.cursors = cursors
	}
	if len(cursors) >= maxListingCursors {
		var oldest string
		for id, other := range cursors {
			if oldest == "" || other.expires.Before(cursors[oldest].expires) {
				oldest = id
			}
		}
		delete(cursors, oldest)
	}
	c.expires = e.now().Add(10 * time.Minute)
	l.Next = newChallengeToken()
	cursors[l.Next] = c
}

func (e *evidenceStore) listingPage(ctx context.Context, cfg config.Config, name, cursor string) (ListingPageResult, error) {
	result := ListingPageResult{Status: "conflict"}
	e.read(ctx, func(reader fingerprint.EvidenceReader, _ string) {
		if reader == nil {
			result.Status = "unavailable"
			return
		}
		c, ok := e.listings.cursors[cursor]
		if !ok || c.provider != name {
			return
		}
		delete(e.listings.cursors, cursor)
		pc, exists := cfg.Providers[name]
		if !exists || !e.now().Before(c.expires) || c.binding != bindingForListing(name, pc) {
			return
		}
		read := &listingRead{EvidenceReader: reader}
		exp, err := configview.ExplainListing(ctx, cfg, read, name)
		if err != nil {
			result.Status = "unavailable"
			return
		}
		if c.generation != read.generation {
			return
		}
		var l *ProviderListing
		var digest [sha256.Size]byte
		if c.named {
			l, digest = projectNamed(exp, pc.APIKey, cfg.SecretMatcher(), c.offset)
		} else {
			if !exp.HasListing || !exp.ListedAt.Equal(c.listedAt) {
				return
			}
			l, digest = projectListing(exp, pc.APIKey, cfg.SecretMatcher(), c.offset)
		}
		if l == nil || len(l.Models) == 0 || digest != c.digest {
			return
		}
		if err := read.explainChoices(ctx, cfg, name, l); err != nil {
			if errors.Is(err, errChoiceGeneration) {
				return
			}
			result.Status = "unavailable"
			return
		}
		e.nextPage(l, c)
		result = ListingPageResult{Status: "ok", Models: l.Models, Choices: l.Choices, Next: l.Next}
	})
	if err := ctx.Err(); err != nil {
		return ListingPageResult{}, err
	}
	return result, nil
}
