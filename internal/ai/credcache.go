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
	// confirmedLock is the read ticket of an observed collection or item lock.
	// A failed read cannot prove a newer lock, or erase an observed one.
	confirmedLock uint64
	// prompted is set only on a successful prompting Get while publishing.
	prompted bool
}

// credentialCache holds store results by account. Only the active agent's
// account keeps key bytes; every other entry keeps presence only.
//
// Writes are ordered by tickets from one monotonic clock. Each store read
// takes its own ticket once it holds the store slot, so reads are ordered by
// when they ran, not by when the refresh that made them began, and a read
// publishes only if no newer write has landed for the account. A refresh's
// batch ticket, taken with begin before its first store call, orders it only
// against Apply's store windows. Apply's own writes take a ticket when they
// happen. The store summary follows the same order. The one exception: a
// successful read can supersede a newer failed lookup. Only a prompting
// read can supersede a newer confirmed lock. A found key does so only if
// no definitive answer for the account (found, not_found,
// unavailable, or Apply's write) was read after it: the key may have been
// deleted since. Likewise a not_found or found (a deleted or rotated key)
// lands over a found entry read (or written by Apply) before it, even when a
// locked refresh that kept the key has advanced the account's ticket.
//
// An Apply store window drops what a refresh that began before it would
// publish for an account the Apply can change, and every locked answer and
// summary of such a refresh (its calls may have queued behind Apply's and read
// nothing). A definitive answer for any other account still lands: it read
// the store.
//
// An observation that the store exists (available or locked) makes every older
// "unavailable" obsolete: those entries are dropped, so the next lookup reads
// the store again instead of a remote send going out keyless. A refresh
// records it as soon as a probe or Get reaches the store, which also drops the
// unavailable its own earlier rows read.
type credentialCache struct {
	mu         sync.Mutex // leaf mutex: never acquire another lock while held
	entries    map[string]credEntry
	clock      uint64
	written    map[string]uint64     // per account, the ticket of the last write that landed
	definitive map[string]uint64     // per account, the newest ticket of an answer other than locked, landed or not
	foundAt    map[string]uint64     // per account, the ticket of the read or Apply write the found entry came from
	window     uint64                // the ticket of the most recent Apply store-window opening
	windowWas  uint64                // window's value before that opening
	windows    map[string]uint64     // per account, the ticket of the last window of an Apply that could change it
	windowPrev map[string]uint64     // per account, windows' value before that window opened
	held       map[string]heldAnswer // per account, the answer its open window dropped that a release would replay
	inWindow   map[string]bool       // accounts whose Apply window is open
	present    uint64                // the newest ticket of an observation that the store exists
	state      string
	stateAt    uint64 // the ticket of the write that set state
	lockedAt   uint64 // latest confirmed lock accepted for the store summary
	agent      string // the active agent's account, set only by a snapshot build
	// published, nil outside tests, runs after each publish with mu released.
	published func(account string)
}

func newCredentialCache() *credentialCache {
	return &credentialCache{
		entries:    make(map[string]credEntry),
		written:    make(map[string]uint64),
		definitive: make(map[string]uint64),
		foundAt:    make(map[string]uint64),
		windows:    make(map[string]uint64),
		windowPrev: make(map[string]uint64),
		held:       make(map[string]heldAnswer),
		inWindow:   make(map[string]bool),
	}
}

// heldAnswer is a refresh answer an Apply window dropped, kept so an Apply
// that leaves its account unchanged can let it land (settleWindow).
type heldAnswer struct {
	batch, read uint64
	e           credEntry
	keepFound   bool
}

func (c *credentialCache) get(account string) (credEntry, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	e, ok := c.entries[account]
	return e, ok
}

// begin returns a new ticket. A refresh takes its start ticket before its
// first store call, under bindingGate's read side where it saw Apply out of
// its store window, so a window opened later is always newer; each of its
// reads takes another once it holds the store's slot, ordering the read by
// when it ran.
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

// openWindow records that Apply opened its store window for the accounts its
// operations can change: a refresh that began before it publishes nothing for
// those accounts, and no locked answer or summary at all. Called under
// bindingGate's writer as Apply sets applying.
func (c *credentialCache) openWindow(accounts []string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.windowWas, c.window = c.window, c.tick()
	for _, account := range accounts {
		if c.windows[account] != c.window { // once per account
			c.windowPrev[account], c.windows[account] = c.windows[account], c.window
			c.inWindow[account] = true
			delete(c.held, account)
		}
	}
}

// settleWindow ends Apply's window over accounts. For those it left
// unchanged (their operation was refused or never ran) the store holds what
// it held before, so the window is undone: the newest refresh answer it
// dropped for each lands now under publish's usual order, and later ones are
// no longer dropped. Otherwise nothing re-reads them, and an entry the store
// has outgrown (a key added elsewhere) would stay.
func (c *credentialCache) settleWindow(accounts, unchanged []string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	left := make(map[string]bool, len(unchanged))
	for _, account := range unchanged {
		left[account] = true
	}
	changedAny := false
	for _, account := range accounts {
		changedAny = changedAny || !left[account]
	}
	if len(accounts) > 0 && !changedAny {
		// Nothing changed, so nothing was unlocked either: a locked answer
		// from before the window lands again, held or arriving later.
		c.window = c.windowWas
	}
	for _, account := range unchanged {
		c.windows[account] = c.windowPrev[account]
		if h, ok := c.held[account]; ok {
			c.publishLocked(account, h.batch, h.read, h.e, h.keepFound, true)
		}
	}
	for _, account := range accounts {
		delete(c.inWindow, account)
		delete(c.held, account)
	}
}

// put records an entry Apply settled, keeping its key only when account is
// the agent's, ahead of every refresh still in flight. It returns the write's
// ticket: for a found key, what stillFound needs to hold it to this write.
func (c *credentialCache) put(account string, e credEntry) uint64 {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.written[account] = c.tick()
	c.definitive[account] = c.written[account]
	if e.State == credFound {
		c.foundAt[account] = c.written[account]
	}
	c.store(account, e)
	return c.written[account]
}

// publish records the answer a refresh begun at batch read at read, unless a
// newer write landed on account, an open Apply window that could change
// account opened since batch, a locked answer's refresh began before an Apply
// window that was not undone (settleWindow), or it is an unavailable older
// than an observation that the store exists. An answer such a window
// drops is held: if the Apply leaves account unchanged, it lands then
// (settleWindow). A found result lands over
// a locked entry unless a definitive answer for the account was read after
// it. Only a prompting read can unlock after a newer confirmed lock.
// Every answer other than locked counts as definitive even when it does not
// land: a not_found that lost to a newer locked still proves an older found
// stale. A not_found or found lands over a
// found entry read before it: a newer ticket on the account can only be a
// locked refresh that kept the key, which says nothing about it. keepFound
// keeps an entry that already found the key (after a failed lookup the key
// read earlier is still the stored one) but still records read, so an older
// answer cannot land over the kept key; for the agent's account only an entry
// holding the key counts, since a presence without key bytes cannot be sent.
func (c *credentialCache) publish(account string, batch, read uint64, e credEntry, keepFound bool) {
	c.mu.Lock()
	c.publishLocked(account, batch, read, e, keepFound, false)
	c.mu.Unlock()
	if c.published != nil {
		c.published(account)
	}
}

// publishLocked is publish for a caller that holds mu. A replay is an answer
// the account's window held, published once the Apply left the account
// unchanged as if no window had held it: the Apply's window no longer drops a
// locked one (a locked entry only makes the next lookup read the store again),
// and the ticket it recorded as definitive while held does not stop a found
// unlocking a locked entry.
func (c *credentialCache) publishLocked(account string, batch, read uint64, e credEntry, keepFound, replay bool) {
	cur := c.entries[account]
	unlocks := e.State == credFound && cur.State == credLocked && (e.prompted || read > cur.confirmedLock) &&
		(read > c.definitive[account] || (replay && read == c.definitive[account]))
	// A deletion, rotation or confirmed lock supersedes an older cached key,
	// even if a transient failure has since advanced its write ticket.
	supersedes := (e.State == credNotFound || e.State == credFound || e.confirmedLock != 0) && cur.State == credFound && read > c.foundAt[account]
	if e.State != credLocked {
		c.definitive[account] = max(c.definitive[account], read)
	}
	// Held only while the window is open. Once it settled, the usual order
	// decides: the settled write or forget carries a newer ticket than any read
	// from before it, and a read after it sees the store as it is now.
	if c.inWindow[account] && batch <= c.windows[account] {
		// With key bytes only for the agent's account (as store keeps them),
		// the newest observation first. An inconclusive read says nothing
		// about the key or whether the store is actually locked.
		h, ok := c.held[account]
		heldInconclusive := h.e.State == credLocked && h.e.confirmedLock == 0
		inconclusive := e.State == credLocked && e.confirmedLock == 0
		if !ok || (heldInconclusive && !inconclusive) || (heldInconclusive == inconclusive && read > h.read) {
			if account != c.agent {
				e.Key = ""
			}
			c.held[account] = heldAnswer{batch: batch, read: read, e: e, keepFound: keepFound}
		}
		return
	}
	if (e.State == credLocked && batch <= c.window && !replay) || (read <= c.written[account] && !unlocks && !supersedes) ||
		(e.State == credUnavailable && read < c.present) {
		return
	}
	c.written[account] = max(c.written[account], read)
	if keepFound && cur.State == credFound && (cur.Key != "" || account != c.agent) {
		return
	}
	switch e.State {
	case credFound:
		c.foundAt[account] = read
	case credLocked:
		e.confirmedLock = max(e.confirmedLock, cur.confirmedLock)
	}
	c.store(account, e)
}

// store writes an entry, keeping its key only when account is the agent's.
// Caller holds mu.
func (c *credentialCache) store(account string, e credEntry) {
	if account == "" || account != c.agent {
		e.Key = ""
	}
	e.prompted = false
	c.entries[account] = e
}

// forget drops an account's entry so the next lookup reads the store again,
// and drops any refresh answer still in flight for it.
func (c *credentialCache) forget(account string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.written[account] = c.tick()
	c.definitive[account] = c.written[account]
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
	c.sawStore(c.stateAt, state)
}

// publishStoreState records the store state a probe or refresh begun at
// batch observed at at. An earlier successful read supersedes a failed
// lookup, or a confirmed lock if that read could have unlocked the store.
// A store seen to exist drops older unavailable entries even if the summary
// itself is stale: the observation is real either
// way.
func (c *credentialCache) publishStoreState(batch, at uint64, result string, prompted bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	state := probeStoreState(result)
	c.sawStore(at, state)
	unlocks := state == storeAvailable && c.state == storeLocked && (prompted || at > c.lockedAt)
	if batch <= c.window || (at <= c.stateAt && !unlocks) {
		return
	}
	if result == storeLocked {
		c.lockedAt = at
	}
	c.state, c.stateAt = state, max(c.stateAt, at)
}

// sawStore records that an observation begun at ticket found the store there
// (available or locked): every unavailable entry written before it is
// obsolete and is dropped, so the next lookup reads the store again, and an
// older unavailable still in flight will not land. Caller holds mu.
func (c *credentialCache) sawStore(ticket uint64, state string) {
	if state != storeAvailable && state != storeLocked {
		return
	}
	c.present = max(c.present, ticket)
	for account, e := range c.entries {
		if e.State == credUnavailable && c.written[account] < ticket {
			delete(c.entries, account)
		}
	}
}

// reached records that a refresh's probe or Get at ticket reached the store
// (state is available or locked), ahead of the refresh's summary: sawStore
// drops older unavailable entries now, the refresh's own earlier rows
// included, so a send resolved while the batch's later Gets run looks the
// agent up again.
func (c *credentialCache) reached(ticket uint64, state string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.sawStore(ticket, state)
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
	// The projection shows sanitized names; a row's account stays derived from
	// the raw one. Names that collide once sanitized withhold the projection's
	// providers, so the key is unique among the rows it shows.
	rowByName := make(map[string]credentialRow, len(rows))
	for _, r := range rows {
		rowByName[sanitizeIdentifier(r.Provider)] = r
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
			prov.CredentialSource = "none"
			prov.CredentialState = "none"
			if row.Account == "" {
				continue
			}
			// An eligible row the cache holds no answer for was never checked
			// (or its answer went stale): that is not "no key".
			prov.CredentialState = "store_unchecked"
			if c == nil {
				continue
			}
			if entry, found := c.get(row.Account); found {
				switch entry.State {
				case credFound:
					prov.CredentialSource = "store"
					prov.CredentialState = "available"
				case credUnavailable:
					prov.CredentialState = "store_unavailable"
				case credLocked:
					prov.CredentialState = "store_locked"
				default:
					prov.CredentialState = "none"
				}
			}
		}
	}

	if p.SourceOrigin == "working_directory" {
		p.CredentialStore = nil
		return p
	}
	if st == "" {
		st = storeUnchecked // the cache has never observed the store
	}
	p.CredentialStore = &CredentialStoreProjection{Backend: backend, State: st}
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
// when the probe reports the store unavailable or locked, and its Gets ask the
// store not to prompt. An individually locked item leaves the other rows
// readable. Other failures end the refresh: every later Get would
// wait on the same busy store. batch is the refresh's start ticket from
// creds.begin, which orders it against Apply's store windows; each probe and
// Get takes its own ticket when it runs (a Get once it holds the store slot),
// so an answer a newer read or Apply has since superseded is dropped. The
// store summary is published once, after the rows, from everything the refresh
// saw: locked if any lookup failed, else available if the probe or a lookup
// reached the store, else unavailable if the store said it has none (on Linux
// a Get's unavailable is the seam's own probe). That the store was reached is
// recorded at once (creds.reached), before the row that showed it is
// published, so no send relies on an unavailable entry the batch has already
// disproved. ctx ends the whole refresh: a probe or Get it cuts short is no
// answer, so neither that row nor any later one is published, and the summary
// counts only what was answered. Must be called with NO Service lock held.
//
// Return the observations including definitive misses, with their tickets.
// The caller rechecks each ticket before projection or explicit listing.
func (s *Service) refreshCredentials(ctx context.Context, rows []credentialRow, prompt bool, batch uint64) transientKeys {
	prompts := 0
	if prompt {
		prompts = len(rows)
	}
	return s.refreshCredentialBatch(ctx, rows, prompts, batch)
}

// Only the prefix chosen for Retry may prompt. Read the remaining accounts
// quietly in the same batch so a locked item still controls the summary.
func (s *Service) refreshCredentialBatch(ctx context.Context, rows []credentialRow, prompts int, batch uint64) (found transientKeys) {
	if ctx.Err() != nil {
		return nil // ended before it began: no store call, nothing published
	}
	found = make(transientKeys)
	summary := ""
	var at uint64 // the ticket of the latest answer the summary counts
	var itemLockedAt uint64
	defer func() {
		// A successful read of another item does not unlock the first one.
		if itemLockedAt != 0 && summary != storeLocked {
			summary, at = storeLocked, itemLockedAt
		}
		if summary != "" {
			s.creds.publishStoreState(batch, at, summary, prompts > 0)
		}
	}()
	if prompts == 0 {
		at = s.creds.begin()
		probeCtx, cancel := context.WithTimeout(ctx, storeProbeTimeout)
		summary = s.credStore.Probe(probeCtx)
		cancel()
		if ctx.Err() != nil {
			summary = ""
			return
		}
		// The probe saw the store at some point before it returned, perhaps
		// after another caller's read overlapping it saw none: that
		// unavailable is dropped too (one more read, never a keyless send).
		switch summary {
		case storeAvailable:
			s.creds.reached(s.creds.begin(), summary)
		case storeUnavailable:
			for _, row := range rows {
				if row.StoreEligible {
					s.creds.publish(row.Account, batch, at, credEntry{State: credUnavailable}, false)
					found[row.Account] = foundRead{read: at}
				}
			}
			return
		case storeLocked, storeProbeFailed:
			s.creds.reached(s.creds.begin(), storeLocked)
			markLocked(s.creds, rows, batch, at, summary == storeLocked)
			return
		}
	}

	for i, row := range rows {
		prompt := i < prompts
		timeout := storeQuietTimeout
		if prompt {
			timeout = storePromptTimeout
		}
		if !row.StoreEligible {
			continue
		}
		// A store with no slot runs the Get at once; one with a slot re-takes
		// the ticket once the Get holds it.
		read := s.creds.begin()
		getCtx := withSlotEntered(ctx, func() { read = s.creds.begin() })
		if !prompt {
			getCtx = withQuietRead(getCtx)
		}
		getCtx, cancel := context.WithTimeout(getCtx, timeout)
		val, err := s.credStore.Get(getCtx, row.Account)
		cancel()
		if err != nil && ctx.Err() != nil {
			return // cut short: never not_found, unavailable or locked
		}
		// Each answer that reached the store is recorded as such before its row
		// is published, so no send in between relies on an older unavailable.
		// at moves only with an answer that sets the summary: one that leaves
		// it alone must not restamp an older observation as newer.
		switch {
		case errors.Is(err, errCredentialReadDeferred):
			continue
		case err == nil:
			summary, at = storeAvailable, read
			s.creds.reached(read, summary)
			s.creds.publish(row.Account, batch, read, credEntry{State: credFound, Key: val, prompted: prompt}, false)
			found[row.Account] = foundRead{key: val, read: read}
		case errors.Is(err, ErrCredentialNotFound):
			summary, at = storeAvailable, read
			s.creds.reached(read, summary)
			s.creds.publish(row.Account, batch, read, credEntry{State: credNotFound}, false)
			found[row.Account] = foundRead{read: read}
		case errors.Is(err, ErrCredentialStoreUnavailable):
			s.creds.publish(row.Account, batch, read, credEntry{State: credUnavailable}, false)
			found[row.Account] = foundRead{read: read}
			if summary == "" {
				summary, at = storeUnavailable, read
			}
		case errors.Is(err, errCredentialItemLocked):
			itemLockedAt = read
			s.creds.reached(read, storeLocked)
			markLocked(s.creds, rows[i:i+1], batch, read, true)
		case errors.Is(err, errCredentialCollectionLocked):
			summary, at = storeLocked, read
			s.creds.reached(read, storeLocked)
			markLocked(s.creds, rows, batch, read, true)
			return
		default:
			// A failed lookup prevents checking the remaining rows, but
			// cannot invalidate keys that a previous lookup found.
			summary, at = storeProbeFailed, read
			s.creds.reached(read, storeLocked)
			markLocked(s.creds, rows[i:], batch, read, false)
			return
		}
	}
	return found
}

// foundRead is an observation for just this operation. An empty key stands
// only for a confirmed miss or definitively absent credential backend.
type foundRead struct {
	key  string
	read uint64
}

// transientKeys are scoped to one operation and its projection. Non-agent
// bytes are never cached, kept in a snapshot, projected or logged.
type transientKeys map[string]foundRead

// current verifies positive and negative observations against the same
// write windows. Missing, skipped and inconclusive reads have no ticket.
func (r foundRead) current(c *credentialCache, account string) bool {
	if r.key != "" {
		return c.stillFound(account, r.read)
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	state := c.entries[account].State
	return r.read != 0 && !c.inWindow[account] && (state == credNotFound || state == credUnavailable) && c.written[account] == r.read
}

// stillFound retains the observations whose tickets the cache still holds.
func (k transientKeys) stillFound(c *credentialCache) transientKeys {
	var out transientKeys
	for account, key := range k {
		if key.current(c, account) {
			if out == nil {
				out = transientKeys{}
			}
			out[account] = key
		}
	}
	return out
}

// stillFound reports whether account's entry is still the found answer read
// or written at ticket read, outside an Apply window: what a transient key
// needs to stand for the account's current key. Anything else (a newer read
// or write, a lock, a deletion, a window, no ticket) leaves it uncertain.
func (c *credentialCache) stillFound(account string, read uint64) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return read != 0 && c.entries[account].State == credFound && !c.inWindow[account] &&
		c.foundAt[account] == read
}

// A confirmed collection or item lock revokes cached keys. A failed probe,
// timed-out Get or unvisited row says nothing about a previously found key.
func markLocked(c *credentialCache, rows []credentialRow, batch, read uint64, confirmed bool) {
	entry := credEntry{State: credLocked}
	if confirmed {
		entry.confirmedLock = read
	}
	for _, row := range rows {
		if row.StoreEligible {
			c.publish(row.Account, batch, read, entry, !confirmed)
		}
	}
}
