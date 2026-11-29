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
	APIFormat         string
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

type credentialCache struct {
	mu      sync.Mutex // leaf mutex: never acquire another lock while held
	entries map[string]credEntry
	state   string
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

func (c *credentialCache) put(account string, e credEntry, agentAccount string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if account == "" || account != agentAccount {
		e.Key = ""
	}
	c.entries[account] = e
	for k, existing := range c.entries {
		if k != agentAccount && existing.Key != "" {
			existing.Key = ""
			c.entries[k] = existing
		}
	}
}

func (c *credentialCache) scrubOtherKeys(agentAccount string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for k, existing := range c.entries {
		if k != agentAccount && existing.Key != "" {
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
			APIFormat:         pc.APIFormat,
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

// mergeConflictProjection overlays cached credential state onto a projection
// built from a freshly reloaded conflict target without touching the OS store.
func mergeConflictProjection(p SettingsProjection, snapshotRows []credentialRow, c *credentialCache, backend string) SettingsProjection {
	exceedsByName := make(map[string]bool, len(snapshotRows))
	for _, r := range snapshotRows {
		exceedsByName[r.Provider] = r.ExceedsStoreLimit
	}
	st := ""
	if c != nil {
		st = c.storeState()
	}
	for i := range p.Providers {
		prov := &p.Providers[i]
		switch prov.CredentialSource {
		case "file":
			prov.KeyMigratable = !exceedsByName[prov.Name] &&
				prov.Endpoint != "" &&
				p.SourceOrigin != "working_directory" &&
				st == storeAvailable
		case "env":
			prov.KeyMigratable = false
		default:
			prov.KeyMigratable = false
			if p.SourceOrigin == "working_directory" {
				prov.CredentialSource = "none"
				prov.CredentialState = "store_skipped"
				continue
			}
			if prov.Endpoint != "" && c != nil {
				acct := credentialAccount(prov.Name, prov.Endpoint)
				if entry, found := c.get(acct); found {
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
				}
			}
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

// credentialRowsLocked returns a copy of the active snapshot's credential rows,
// the active agent's store account (if any), and whether the active config's
// origin skips the credential store. Caller holds bindingGate (R or W).
func (s *Service) credentialRowsLocked() ([]credentialRow, string, bool) {
	sn := s.snapshotOrBuild()
	return slices.Clone(sn.credRows), sn.agentAccount, sn.projection.SourceOrigin == "working_directory"
}

// refreshCredentials queries the OS credential store for eligible rows and
// updates the service's credential cache. Must be called with NO Service lock held.
func (s *Service) refreshCredentials(rows []credentialRow, agentAccount string, prompt bool) {
	s.creds.scrubOtherKeys(agentAccount)
	if !prompt {
		probeCtx, cancel := context.WithTimeout(s.storeCtx, storeProbeTimeout)
		state := s.credStore.Probe(probeCtx)
		cancel()
		s.creds.setStoreState(state)
		if state == storeUnavailable || state == storeLocked {
			cs := credUnavailable
			if state == storeLocked {
				cs = credLocked
			}
			for _, row := range rows {
				if row.StoreEligible {
					s.creds.put(row.Account, credEntry{State: cs}, agentAccount)
				}
			}
			return
		}
	}

	timeout := storeQuietTimeout
	if prompt {
		timeout = storePromptTimeout
	}
	for _, row := range rows {
		if !row.StoreEligible {
			continue
		}
		getCtx, cancel := context.WithTimeout(s.storeCtx, timeout)
		val, err := s.credStore.Get(getCtx, row.Account)
		cancel()
		switch {
		case err == nil:
			s.creds.put(row.Account, credEntry{State: credFound, Key: val}, agentAccount)
			if prompt {
				s.creds.setStoreState(storeAvailable)
			}
		case errors.Is(err, ErrCredentialNotFound):
			s.creds.put(row.Account, credEntry{State: credNotFound}, agentAccount)
			if prompt {
				s.creds.setStoreState(storeAvailable)
			}
		case errors.Is(err, ErrCredentialStoreUnavailable):
			s.creds.put(row.Account, credEntry{State: credUnavailable}, agentAccount)
			if prompt {
				s.creds.setStoreState(storeUnavailable)
			}
		default:
			s.creds.put(row.Account, credEntry{State: credLocked}, agentAccount)
			if prompt {
				s.creds.setStoreState(storeLocked)
			}
		}
	}
}
