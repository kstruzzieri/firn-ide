package ai

import (
	"context"
	"errors"
	"slices"
	"sort"
	"sync"
)

type credentialRow struct {
	Provider          string
	Account           string // "" when the endpoint fails normalization
	Kind              authoredKeyKind
	ExceedsStoreLimit bool
	StoreEligible     bool // origin != working_directory && Kind == authoredKeyNone && Account != ""
	Local             bool // NormalizeEndpoint's local result
}

type credState string

const (
	credFound       credState = "found"
	credNotFound    credState = "not_found"
	credUnavailable credState = "unavailable"
	credLocked      credState = "locked"
)

type credEntry struct {
	State credState
	Key   string
}

// credentialCache holds store results by account. Only the active agent's
// account keeps key bytes; every other entry keeps presence only.
//
// Writes are ordered by start tickets from one monotonic clock. A refresh
// takes its ticket with begin before its first store call, and publishes only
// if no newer write has landed for the account and no Apply store window has
// opened since: an answer that stalled is never newer than one read after it.
// Apply's own writes take a ticket when they happen. The store summary follows
// the same order. The one exception: a found key, or an "available" summary,
// lands over "locked" whatever its ticket (locked says nothing about the key,
// and Apply never writes it), so a prompt the user answered after a newer
// lookup gave up still counts. The Apply window check applies to it too.
type credentialCache struct {
	mu      sync.Mutex // leaf mutex: never acquire another lock while held
	entries map[string]credEntry
	clock   uint64
	written map[string]uint64 // per account, the ticket of the last write that landed
	window  uint64            // the ticket of the most recent Apply store-window opening
	state   string
	stateAt uint64 // the ticket of the write that set state
	agent   string // the active agent's account, set only by a snapshot build
}

func newCredentialCache() *credentialCache {
	return &credentialCache{
		entries: make(map[string]credEntry),
		written: make(map[string]uint64),
	}
}

func (c *credentialCache) get(account string) (credEntry, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	e, ok := c.entries[account]
	return e, ok
}

// begin returns a refresh's start ticket. Take it before the refresh's first
// store call, under bindingGate's read side where the caller saw Apply out of
// its store window, so a window opened later is always newer.
func (c *credentialCache) begin() uint64 {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.clock++
	return c.clock
}

// tick is begin for a caller that holds mu.
func (c *credentialCache) tick() uint64 {
	c.clock++
	return c.clock
}

// openWindow records that Apply opened its store window: every refresh that
// began before it publishes nothing, since its store calls may have queued
// behind Apply's and read nothing. Called under bindingGate's writer as Apply
// sets applying.
func (c *credentialCache) openWindow() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.window = c.tick()
}

// put records an entry Apply settled, keeping its key only when account is
// the agent's, ahead of every refresh still in flight.
func (c *credentialCache) put(account string, e credEntry) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.written[account] = c.tick()
	c.store(account, e)
}

// publish records a refresh result that began at ticket, unless a newer write
// landed on account or an Apply window opened since; a found result lands
// over a locked entry whatever its ticket. keepFound keeps an entry that
// already found the key (after a failed lookup the key read earlier is still
// the stored one) but still records ticket, so an older answer cannot land
// over the kept key.
func (c *credentialCache) publish(account string, ticket uint64, e credEntry, keepFound bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	cur := c.entries[account]
	unlocks := e.State == credFound && cur.State == credLocked
	if ticket <= c.window || (ticket <= c.written[account] && !unlocks) {
		return
	}
	c.written[account] = max(c.written[account], ticket)
	if keepFound && cur.State == credFound {
		return
	}
	c.store(account, e)
}

// store writes an entry, keeping its key only when account is the agent's.
// Caller holds mu.
func (c *credentialCache) store(account string, e credEntry) {
	if account == "" || account != c.agent {
		e.Key = ""
	}
	c.entries[account] = e
}

// forget drops an account's entry so the next lookup reads the store again,
// and drops any refresh answer still in flight for it.
func (c *credentialCache) forget(account string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.written[account] = c.tick()
	delete(c.entries, account)
}

// setAgent makes account the one entry that may keep key bytes and scrubs
// the key from every other entry.
func (c *credentialCache) setAgent(account string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.agent = account
	for k, existing := range c.entries {
		if k != account && existing.Key != "" {
			existing.Key = ""
			c.entries[k] = existing
		}
	}
}

// setStoreState records Apply's own store write.
func (c *credentialCache) setStoreState(state string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.state, c.stateAt = state, c.tick()
}

// publishStoreState records a probe's or refresh's store state under
// publish's order; "available" lands over "locked" whatever its ticket.
func (c *credentialCache) publishStoreState(ticket uint64, state string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	unlocks := state == storeAvailable && c.state == storeLocked
	if ticket <= c.window || (ticket <= c.stateAt && !unlocks) {
		return
	}
	c.state, c.stateAt = state, max(c.stateAt, ticket)
}

func (c *credentialCache) storeState() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.state
}

func buildCredentialRows(loaded loadedAgentConfig) []credentialRow {
	if loaded.Config == nil || len(loaded.Config.Providers) == 0 {
		return nil
	}
	names := make([]string, 0, len(loaded.Config.Providers))
	for name := range loaded.Config.Providers {
		names = append(names, name)
	}
	sort.Strings(names)

	rows := make([]credentialRow, 0, len(names))
	for _, name := range names {
		pc := loaded.Config.Providers[name]
		ak, ok := loaded.AuthoredKeys[name]
		if !ok {
			if pc.APIKey != "" {
				ak = authoredKey{Kind: authoredKeyFile, ExceedsStoreLimit: len(pc.APIKey) > maxStoreKeyBytes}
			} else {
				ak = authoredKey{Kind: authoredKeyNone}
			}
		}
		_, local, _ := NormalizeEndpoint(pc.BaseURL)
		account, _ := credentialAccountForURL(name, pc.BaseURL)
		eligible := loaded.Origin != originWorkingDirectory && ak.Kind == authoredKeyNone && account != ""
		rows = append(rows, credentialRow{
			Provider:          name,
			Account:           account,
			Kind:              ak.Kind,
			ExceedsStoreLimit: ak.ExceedsStoreLimit,
			StoreEligible:     eligible,
			Local:             local,
		})
	}
	return rows
}

func mergeCredentialProjection(p SettingsProjection, rows []credentialRow, c *credentialCache, backend string) SettingsProjection {
	rowByName := make(map[string]credentialRow, len(rows))
	for _, r := range rows {
		rowByName[r.Provider] = r
	}
	st := ""
	if c != nil {
		st = c.storeState()
	}

	for i := range p.Providers {
		prov := &p.Providers[i]
		row, ok := rowByName[prov.Name]
		if !ok {
			continue
		}
		switch row.Kind {
		case authoredKeyFile:
			prov.CredentialSource = "file"
			prov.CredentialState = "available"
			prov.KeyMigratable = !row.ExceedsStoreLimit &&
				row.Account != "" &&
				p.SourceOrigin != "working_directory" &&
				st == storeAvailable
		case authoredKeyEnv:
			prov.CredentialSource = "env"
			prov.CredentialState = "available"
			prov.KeyMigratable = false
		default:
			prov.KeyMigratable = false
			if p.SourceOrigin == "working_directory" {
				prov.CredentialSource = "none"
				prov.CredentialState = "store_skipped"
				continue
			}
			if row.Account != "" && c != nil {
				if entry, found := c.get(row.Account); found {
					switch entry.State {
					case credFound:
						prov.CredentialSource = "store"
						prov.CredentialState = "available"
					case credUnavailable:
						prov.CredentialSource = "none"
						prov.CredentialState = "store_unavailable"
					case credLocked:
						prov.CredentialSource = "none"
						prov.CredentialState = "store_locked"
					default:
						prov.CredentialSource = "none"
						prov.CredentialState = "none"
					}
					continue
				}
			}
			prov.CredentialSource = "none"
			prov.CredentialState = "none"
		}
	}

	if p.SourceOrigin != "working_directory" && st != "" {
		p.CredentialStore = &CredentialStoreProjection{
			Backend: backend,
			State:   st,
		}
	} else {
		p.CredentialStore = nil
	}
	return p
}

// credentialRowsLocked returns a copy of the active snapshot's credential rows
// and whether the active config's origin skips the credential store. Caller
// holds bindingGate (R or W).
func (s *Service) credentialRowsLocked() ([]credentialRow, bool) {
	sn := s.snapshotOrBuild()
	return slices.Clone(sn.credRows), sn.projection.SourceOrigin == "working_directory"
}

// refreshCredentials queries the OS credential store for the eligible rows and
// updates the credential cache. A quiet refresh probes first and makes no Get
// when the probe reports the store unavailable or locked. The first Get that
// fails for any other reason than not found or unavailable ends the refresh:
// every later Get would wait on the same busy store. ticket is the refresh's
// start ticket from creds.begin, so an answer a newer refresh or Apply has
// since superseded is dropped. The store summary is published once, after the
// rows, from everything the refresh saw: locked if any lookup failed, else
// available if the probe or a lookup reached the store, else unavailable if
// the store said it has none (on Linux a Get's unavailable is the seam's own
// probe). Must be called with NO Service lock held.
func (s *Service) refreshCredentials(rows []credentialRow, prompt bool, ticket uint64) {
	summary := ""
	defer func() {
		if summary != "" {
			s.creds.publishStoreState(ticket, summary)
		}
	}()
	if !prompt {
		probeCtx, cancel := context.WithTimeout(s.storeCtx, storeProbeTimeout)
		summary = s.credStore.Probe(probeCtx)
		cancel()
		switch summary {
		case storeUnavailable:
			for _, row := range rows {
				if row.StoreEligible {
					s.creds.publish(row.Account, ticket, credEntry{State: credUnavailable}, false)
				}
			}
			return
		case storeLocked:
			markLocked(s.creds, rows, ticket)
			return
		}
	}

	timeout := storeQuietTimeout
	if prompt {
		timeout = storePromptTimeout
	}
	for i, row := range rows {
		if !row.StoreEligible {
			continue
		}
		getCtx, cancel := context.WithTimeout(s.storeCtx, timeout)
		val, err := s.credStore.Get(getCtx, row.Account)
		cancel()
		switch {
		case err == nil:
			s.creds.publish(row.Account, ticket, credEntry{State: credFound, Key: val}, false)
			summary = storeAvailable
		case errors.Is(err, ErrCredentialNotFound):
			s.creds.publish(row.Account, ticket, credEntry{State: credNotFound}, false)
			summary = storeAvailable
		case errors.Is(err, ErrCredentialStoreUnavailable):
			s.creds.publish(row.Account, ticket, credEntry{State: credUnavailable}, false)
			if summary == "" {
				summary = storeUnavailable
			}
		default:
			// Locked, or a timeout whose result is unknown: never not found.
			markLocked(s.creds, rows[i:], ticket)
			summary = storeLocked
			return
		}
	}
}

// markLocked records every eligible row as locked, keeping entries that
// already found their key and anything written after ticket.
func markLocked(c *credentialCache, rows []credentialRow, ticket uint64) {
	for _, row := range rows {
		if row.StoreEligible {
			c.publish(row.Account, ticket, credEntry{State: credLocked}, true)
		}
	}
}
