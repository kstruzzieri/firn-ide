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
type credentialCache struct {
	mu      sync.Mutex // leaf mutex: never acquire another lock while held
	entries map[string]credEntry
	// gens counts, per account, the writes Apply settled (put and forget).
	// A counter is never reset, so a refresh that read it before its Get can
	// tell whether its answer is still the newest.
	gens  map[string]uint64
	state string
	agent string // the active agent's account, set only by a snapshot build
}

func newCredentialCache() *credentialCache {
	return &credentialCache{
		entries: make(map[string]credEntry),
		gens:    make(map[string]uint64),
	}
}

func (c *credentialCache) get(account string) (credEntry, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	e, ok := c.entries[account]
	return e, ok
}

// gen returns account's write generation. A refresh reads it before its store
// call and records the answer only if it has not moved: a lookup can answer,
// then stall while Apply publishes a newer entry.
func (c *credentialCache) gen(account string) uint64 {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.gens[account]
}

// put records an entry Apply settled, keeping its key only when account is
// the agent's, and moves the account's generation past every refresh still
// in flight.
func (c *credentialCache) put(account string, e credEntry) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.gens[account]++
	c.store(account, e)
}

// putIfGen records a refresh result unless account's generation moved since
// gen was read. keepFound keeps an entry that already found the key: after a
// failed lookup the key read earlier is still the stored one.
func (c *credentialCache) putIfGen(account string, gen uint64, e credEntry, keepFound bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.gens[account] != gen || (keepFound && c.entries[account].State == credFound) {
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
	c.gens[account]++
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

// heldAccounts returns the accounts last seen holding a key, or locked so
// they may.
func (c *credentialCache) heldAccounts() map[string]bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	held := make(map[string]bool)
	for account, e := range c.entries {
		if e.State == credFound || e.State == credLocked {
			held[account] = true
		}
	}
	return held
}

func (c *credentialCache) setStoreState(state string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.state = state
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
// every later Get would wait on the same busy store. Each row's generation is
// read before any store call, so an answer Apply has since superseded is
// dropped. Must be called with NO Service lock held.
func (s *Service) refreshCredentials(rows []credentialRow, prompt bool) {
	gens := make([]uint64, len(rows))
	for i, row := range rows {
		gens[i] = s.creds.gen(row.Account)
	}
	if !prompt {
		probeCtx, cancel := context.WithTimeout(s.storeCtx, storeProbeTimeout)
		state := s.credStore.Probe(probeCtx)
		cancel()
		s.creds.setStoreState(state)
		switch state {
		case storeUnavailable:
			for i, row := range rows {
				if row.StoreEligible {
					s.creds.putIfGen(row.Account, gens[i], credEntry{State: credUnavailable}, false)
				}
			}
			return
		case storeLocked:
			markLocked(s.creds, rows, gens)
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
		state := storeAvailable
		switch {
		case err == nil:
			s.creds.putIfGen(row.Account, gens[i], credEntry{State: credFound, Key: val}, false)
		case errors.Is(err, ErrCredentialNotFound):
			s.creds.putIfGen(row.Account, gens[i], credEntry{State: credNotFound}, false)
		case errors.Is(err, ErrCredentialStoreUnavailable):
			s.creds.putIfGen(row.Account, gens[i], credEntry{State: credUnavailable}, false)
			state = storeUnavailable
		default:
			if prompt {
				s.creds.setStoreState(storeLocked)
			}
			markLocked(s.creds, rows[i:], gens[i:])
			return
		}
		if prompt {
			s.creds.setStoreState(state)
		}
	}
}

// markLocked records every eligible row as locked, keeping entries that
// already found their key and any Apply settled after gens were read.
func markLocked(c *credentialCache, rows []credentialRow, gens []uint64) {
	for i, row := range rows {
		if row.StoreEligible {
			c.putIfGen(row.Account, gens[i], credEntry{State: credLocked}, true)
		}
	}
}
