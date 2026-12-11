package ai

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"sync"

	"github.com/kstruzzieri/go-llm/conversation"
)

const (
	// MaxTurnMessageBytes mirrors and pins the current Golem default (64 KiB)
	// at both admission layers.
	MaxTurnMessageBytes = 64 << 10
	// SessionSnapshotLimit bounds one serialized conversation snapshot.
	SessionSnapshotLimit = 2 << 20
	// SessionStoreLimit bounds the sum of all retained snapshots.
	SessionStoreLimit = 16 << 20
)

// ErrSessionLimit reports a Save refused by the per-snapshot or whole-store
// memory bound. A refused replacement leaves the prior snapshot and the byte
// accounting untouched; nothing is ever evicted silently.
var ErrSessionLimit = errors.New("golem session memory limit exceeded")

// MemorySessionStore is Firn's bounded in-memory golem.SessionStore. Each
// conversation is held as its JSON encoding, so every Load and Save crosses a
// serialization boundary: no caller mutation can alias store state, and no
// on-disk sessions.db is ever opened.
//
// There is no eviction, and the only reclamation is Delete
// (Service.ResetConversation), which no UI calls since #684: New chat keeps
// the chat it leaves, and conversations must survive unbind/rebind for the
// life of the process, so in practice nothing drops a snapshot until Firn
// quits. Known ceilings: SessionStoreLimit (16 MiB) across all conversations
// and SessionSnapshotLimit (2 MiB) per snapshot. A Save whose snapshot exceeds
// the per-snapshot bound is refused and the stored snapshot stays as it was, so
// that turn fails and is not kept — the run surfaces the raw
// ErrSessionLimit-wrapped cause to the host while the public run.failed event
// stays generic. A later turn whose snapshot fits still saves, but near the
// cap most do not. ponytail: the upgrade path is #264's Delete chat, which
// calls Delete; until then only quitting reclaims the store. B5 inherits these
// ceilings as stated instead of rediscovering them.
type MemorySessionStore struct {
	mu    sync.Mutex
	snaps map[string][]byte // conversation ID -> JSON snapshot, never mutated in place
	revs  map[string]int64  // conversation ID -> highest committed revision; survives Delete as the recreate floor (#418)
	gens  map[string]uint64 // conversation ID -> Delete count; never shrinks (see Generation)
	total int               // sum of len over snaps
}

// NewMemorySessionStore returns an empty bounded store.
func NewMemorySessionStore() *MemorySessionStore {
	return &MemorySessionStore{
		snaps: make(map[string][]byte),
		revs:  make(map[string]int64),
		gens:  make(map[string]uint64),
	}
}

// Load implements golem.SessionStore. A missing ID returns
// conversation.ErrNotFound as the interface contract requires.
func (s *MemorySessionStore) Load(ctx context.Context, id string) (*conversation.Conversation, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	s.mu.Lock()
	raw, ok := s.snaps[id]
	s.mu.Unlock()
	if !ok {
		return nil, conversation.ErrNotFound
	}
	conv := &conversation.Conversation{}
	if err := json.Unmarshal(raw, conv); err != nil {
		return nil, fmt.Errorf("decode session snapshot: %w", err)
	}
	return conv, nil
}

// Save implements golem.SessionStore's compare-and-swap contract: revision 0
// creates only when the ID is absent, committing one above the highest
// revision the ID ever held (1 for a never-stored ID); a positive revision
// replaces only that exact stored revision, committing revision+1. It returns
// the committed revision, which the caller adopts; revision 0 means create and
// does not predict it (go-llm v0.8.0, #418). A failed CAS returns a
// *conversation.ConflictError carrying the submitted revision; negative and
// math.MaxInt64 revisions are refused as a plain (non-conflict) error. conv is
// taken by value, so setting its local revision here never mutates the
// caller's copy. Every refusal — cancellation, invalid revision, conflict, or
// either size cap — returns revision 0 and leaves the prior snapshot,
// revision, and byte total untouched.
func (s *MemorySessionStore) Save(ctx context.Context, conv conversation.Conversation) (int64, error) {
	if err := ctx.Err(); err != nil {
		return 0, err
	}
	if conv.ID == "" {
		return 0, errors.New("session snapshot has no conversation ID")
	}
	if conv.Revision < 0 || conv.Revision == math.MaxInt64 {
		return 0, fmt.Errorf("session snapshot %q: invalid revision %d", conv.ID, conv.Revision)
	}
	expected := conv.Revision
	s.mu.Lock()
	defer s.mu.Unlock()
	// floor is the highest revision ever committed for this ID; it survives
	// Delete so a recreated conversation starts above every revision a writer
	// could still hold from before the deletion (#418). On an update the
	// conflict check below makes floor == expected, so floor+1 is the next
	// revision on both paths.
	floor := s.revs[conv.ID]
	conv.Revision = floor + 1
	raw, err := json.Marshal(conv)
	if err != nil {
		return 0, fmt.Errorf("encode session snapshot: %w", err)
	}
	if len(raw) > SessionSnapshotLimit {
		return 0, fmt.Errorf("%w: snapshot exceeds %d bytes", ErrSessionLimit, SessionSnapshotLimit)
	}
	_, exists := s.snaps[conv.ID]
	if (expected == 0 && exists) || (expected > 0 && (!exists || floor != expected)) {
		return 0, &conversation.ConflictError{ID: conv.ID, ExpectedRevision: expected}
	}
	if floor == math.MaxInt64 {
		return 0, fmt.Errorf("session snapshot %q: revision exhausted", conv.ID)
	}
	next := s.total - len(s.snaps[conv.ID]) + len(raw)
	if next > SessionStoreLimit {
		return 0, fmt.Errorf("%w: store would exceed %d bytes", ErrSessionLimit, SessionStoreLimit)
	}
	s.snaps[conv.ID] = raw
	s.revs[conv.ID] = conv.Revision
	s.total = next
	return conv.Revision, nil
}

// Delete drops id's snapshot, returns its bytes to the store budget, and
// advances id's Generation, even when nothing was stored: New chat starts a
// new opencode session whether or not a turn ever saved. It keeps id's highest
// committed revision as the floor a later revision-0 Save recreates above, so a
// writer still holding a pre-deletion revision conflicts instead of overwriting
// the recreated conversation (#418). Callers still serialise Delete against
// their own writers (Service.ResetConversation refuses unless the conversation
// is idle) so an in-flight turn's save lands before, not after, the reset.
func (s *MemorySessionStore) Delete(id string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.total -= len(s.snaps[id])
	delete(s.snaps, id)
	s.gens[id]++
}

// Generation reports how many times Delete has dropped id, 0 for a
// conversation never reset. The runner mixes it into the x-opencode-session
// value (sessionHeaderID) when each request is made, so New chat starts a new
// opencode session on the runner the conversation already has. It never goes
// back: forgetting a count would repeat an earlier session value.
func (s *MemorySessionStore) Generation(id string) uint64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.gens[id]
}
