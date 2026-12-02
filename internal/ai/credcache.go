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
	state   string
	agent   string // the active agent's account, set only by a snapshot build
}

func newCredentialCache() *credentialCache {
	return &credentialCache{
		entries: make(map[string]credEntry),
	}
}

func (c *credentialCache) get(account string) (credEntry, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	e, ok := c.entries[account]
	return e, ok
}

// put records an entry, keeping its key only when account is the agent's.
func (c *credentialCache) put(account string, e credEntry) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if account == "" || account != c.agent {
		e.Key = ""
	}
	c.entries[account] = e
}

// putUnlessFound records a failed lookup without overwriting an entry that
// already found the key: the key read earlier is still the stored one.
func (c *credentialCache) putUnlessFound(account string, state credState) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.entries[account].State == credFound {
		return
	}
	c.entries[account] = credEntry{State: state}
}

// forget drops an account's entry so the next lookup reads the store again.
func (c *credentialCache) forget(account string) {
	c.mu.Lock()
	defer c.mu.Unlock()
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
		canonical, local, err := NormalizeEndpoint(pc.BaseURL)
		account := ""
		if err == nil {
			account = credentialAccount(name, canonical)
		}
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
// every later Get would wait on the same busy store. Must be called with NO
// Service lock held.
func (s *Service) refreshCredentials(rows []credentialRow, prompt bool) {
	if !prompt {
		probeCtx, cancel := context.WithTimeout(s.storeCtx, storeProbeTimeout)
		state := s.credStore.Probe(probeCtx)
		cancel()
		s.creds.setStoreState(state)
		switch state {
		case storeUnavailable:
			for _, row := range rows {
				if row.StoreEligible {
					s.creds.put(row.Account, credEntry{State: credUnavailable})
				}
			}
			return
		case storeLocked:
			markLocked(s.creds, rows)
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
			s.creds.put(row.Account, credEntry{State: credFound, Key: val})
		case errors.Is(err, ErrCredentialNotFound):
			s.creds.put(row.Account, credEntry{State: credNotFound})
		case errors.Is(err, ErrCredentialStoreUnavailable):
			s.creds.put(row.Account, credEntry{State: credUnavailable})
			state = storeUnavailable
		default:
			if prompt {
				s.creds.setStoreState(storeLocked)
			}
			markLocked(s.creds, rows[i:])
			return
		}
		if prompt {
			s.creds.setStoreState(state)
		}
	}
}

// markLocked records every eligible row as locked, keeping entries that
// already found their key.
func markLocked(c *credentialCache, rows []credentialRow) {
	for _, row := range rows {
		if row.StoreEligible {
			c.putUnlessFound(row.Account, credLocked)
		}
	}
}
