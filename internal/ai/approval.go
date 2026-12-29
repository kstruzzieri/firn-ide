package ai

import (
	"context"
	"errors"
	"slices"
	"sync"
	"time"

	"github.com/kstruzzieri/go-llm/agent"
	"github.com/kstruzzieri/go-llm/agent/tools"
)

// ObserveLifecycle is installed once at startup by the isolated host. This
// only routes retirement and cancellation. It cannot add tools or approvers
// to the service's Inspect turns. The broker is a leaf in Service lock order.
func (b *ApprovalBroker) ObserveLifecycle(s *Service) {
	s.approvals = b
}

func (s *Service) retireApprovals() {
	if s.approvals != nil {
		s.approvals.Close()
	}
}

// ApprovalScope is a single generation of a chat. Retire its broker before
// committing any change of scope. A veto does not retire the current scope.
// No Inspect service constructs a broker or mounts its tools.
type ApprovalScope struct {
	Chat                        ConversationIdentity
	Generation, Runtime, Policy uint64
	Mode, Root                  string
}

type ApprovalRequest struct {
	ID       string           `json:"id"`
	Identity RunIdentity      `json:"identity"`
	Deadline int64            `json:"deadline"`
	Evidence ApprovalEvidence `json:"evidence"`
	CanGrant bool             `json:"canGrant"`
	Heard    bool             `json:"heard,omitempty"`
}

type ApprovalReply struct {
	Revision uint64      `json:"revision"`
	ID       string      `json:"id"`
	Identity RunIdentity `json:"identity"`
	Choice   string      `json:"choice"`
}

type ApprovalOutcome struct {
	ID        string      `json:"id"`
	Number    uint64      `json:"number"`
	Identity  RunIdentity `json:"identity"`
	Operation string      `json:"operation"`
	Outcome   string      `json:"outcome"`
	Execution string      `json:"execution,omitempty"`
	Heard     []string    `json:"heard,omitempty"`
}

type ApprovalSnapshot struct {
	Revision      uint64            `json:"revision"`
	Pending       *ApprovalRequest  `json:"pending,omitempty"`
	Granted       bool              `json:"granted"`
	GrantIdentity *RunIdentity      `json:"grantIdentity,omitempty"`
	Outcomes      []ApprovalOutcome `json:"outcomes"`
	History       []ApprovalOutcome `json:"history,omitempty"`
}

const (
	reviewLimit     = 5 * time.Minute
	receiptLimit    = 32
	receiptLifetime = 2 * time.Minute
)

type receipt struct {
	ApprovalOutcome
	expires  time.Time // zero until the operation settles
	archived bool      // still in the transcript, no longer announced
}

type review struct {
	ApprovalRequest
	ctx      context.Context
	deadline time.Time
	done     chan struct{}

	valid      func() bool
	generation uint64
	decision   agent.ApprovalDecision
}

// ApprovalBroker serializes the selected chat's admission, host ownership,
// settlement and retirement. A buffered invalidation coalesces changes. No
// caller, I/O, event sink or UI acknowledgement is awaited under mu.
type ApprovalBroker struct {
	mu                              sync.Mutex
	scope                           ApprovalScope
	ws                              *tools.Workspace
	changed                         chan struct{}
	closed                          bool
	run                             *ApprovalRun
	host                            string
	generation, revision, presented uint64
	inputRevision                   uint64 // first snapshot valid for the current decision
	grant                           *RunIdentity
	pending                         *review
	receipts                        []receipt
	decisionCount                   uint64
}

// ApprovalRun is both the run capability and its approver. A successor never
// reuses the pointer, even if the provider repeats a call or run identifier.
type ApprovalRun struct {
	broker *ApprovalBroker
	id     RunIdentity
	ctx    context.Context
	cancel context.CancelFunc
	stop   func() bool
	staged *submittedPlan
	permit *submittedPlan
	busy   bool
}

var errApprovalUnavailable = errors.New("action unavailable: a current, complete file review is required")

func NewApprovalBroker(scope ApprovalScope, guard tools.ScopeGuard) (*ApprovalBroker, error) {
	c := scope.Chat
	if guard == nil || scope.Root == "" || scope.Mode != "isolated" || scope.Runtime == 0 || scope.Generation == 0 || scope.Policy == 0 ||
		c.RepoEpoch == 0 || c.WorkspaceID == "" || c.ConversationID == "" || len(c.WorkspaceID) > 256 || len(c.ConversationID) > 256 {
		return nil, errApprovalUnavailable
	}
	ws, err := tools.NewWorkspace(scope.Root)
	if err != nil {
		return nil, err
	}
	ws.SetScopeGuard(guard)
	return &ApprovalBroker{scope: scope, ws: ws, changed: make(chan struct{}, 1)}, nil
}

// Begin requires the exact scope used to pin the workspace. Use the returned
// Context for the turn and defer Finish on every exit, including sink errors.
func (b *ApprovalBroker) Begin(parent context.Context, scope ApprovalScope, runID string) (*ApprovalRun, error) {
	if b.ws.VerifyRoot() != nil {
		b.Close()
		return nil, errApprovalUnavailable
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.closed || b.run != nil || scope != b.scope || !isCanonicalV4RunID(runID) || parent.Err() != nil {
		return nil, errApprovalUnavailable
	}
	// Cancellation can finish a turn while its installation is still
	// returning. Keep the single mutation slot reserved until it settles.
	if slices.ContainsFunc(b.receipts, func(r receipt) bool { return r.expires.IsZero() }) {
		return nil, errApprovalUnavailable
	}
	c := scope.Chat
	ctx, cancel := context.WithCancel(parent)
	r := &ApprovalRun{broker: b, ctx: ctx, cancel: cancel, id: RunIdentity{
		RepoEpoch: c.RepoEpoch, WorkspaceID: c.WorkspaceID, ConversationID: c.ConversationID, RunID: runID,
	}}
	b.run = r
	r.stop = context.AfterFunc(ctx, func() { r.Finish(false) })
	return r, nil
}

func (r *ApprovalRun) Context() context.Context { return r.ctx }

// Selected checks the owner's run against the Go admission, including
// before the first Plan. Idle chats can still revoke a surviving grant.
func (b *ApprovalBroker) Selected(id RunIdentity) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	return !b.closed && (b.run == nil || b.run.id == id)
}

func (b *ApprovalBroker) Changes() <-chan struct{} { return b.changed }

func (b *ApprovalBroker) changedLocked() {
	b.revision++
	b.inputRevision = b.revision
	b.notifyLocked()
}

func (b *ApprovalBroker) notifyLocked() {
	select {
	case b.changed <- struct{}{}:
	default:
	}
}

// Present retires every gesture from the previous view, without moving a
// deadline. An empty host freezes input during collapse and handoff.
func (b *ApprovalBroker) Present(host string, generation uint64) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.closed || generation <= b.generation {
		return
	}
	if host != "main" && host != "satellite" {
		host = ""
	}
	b.host, b.generation = host, generation
	b.presented = b.revision + 1
	b.expireLocked()
	b.presentPendingLocked()
}

// A matching grant can resume only with a confirmed host. The waiting
// approver rechecks the plan, generation and grant before issuing a permit.
func (b *ApprovalBroker) presentPendingLocked() {
	if b.pending != nil && b.pending.CanGrant && b.grant != nil && b.host != "" {
		b.settleLocked("reused")
		return
	}
	b.changedLocked()
}

func (b *ApprovalBroker) Snapshot() ApprovalSnapshot {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.expireLocked()
	s := ApprovalSnapshot{Revision: b.revision, Granted: b.grant != nil, Outcomes: []ApprovalOutcome{}}
	if b.grant != nil {
		id := *b.grant
		s.GrantIdentity = &id
	}
	if b.pending != nil {
		req := b.pending.ApprovalRequest
		s.Pending = &req
	}
	for _, rec := range b.receipts {
		o := rec.ApprovalOutcome
		if rec.archived {
			s.History = append(s.History, o)
			continue
		}
		o.Heard = slices.Clone(o.Heard)
		s.Outcomes = append(s.Outcomes, o)
	}
	return s
}

func (b *ApprovalBroker) expireLocked() {
	now := time.Now()
	changed := false
	for i := range b.receipts {
		r := &b.receipts[i]
		if !r.archived && !r.expires.IsZero() && !now.Before(r.expires) {
			r.archived = true
			r.Heard = nil
			changed = true
		}
	}
	if changed {
		// Archiving a receipt does not retire a pending gesture.
		b.revision++
		b.notifyLocked()
	}
	if p := b.pending; p != nil {
		switch {
		case !now.Before(p.deadline):
			b.settleLocked("expired")
		case p.ctx.Err() != nil || b.run.ctx.Err() != nil:
			b.grant = nil
			b.settleLocked("canceled")
		}
	}
}

func (b *ApprovalBroker) interactiveLocked(host string, rev uint64) bool {
	return !b.closed && host != "" && b.host == host && rev >= b.inputRevision && rev <= b.revision
}

// Claim suppresses repeated live-region updates on reconnect and transfer.
// It never conveys a decision or changes the presentation revision.
func (b *ApprovalBroker) Claim(host, id, kind string, rev uint64) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.expireLocked()
	if b.closed || host == "" || host != b.host || rev < b.presented || rev > b.revision {
		return false
	}
	if p := b.pending; kind == "request" && p != nil && id == p.ID && !p.Heard {
		p.Heard = true
		return true
	}
	for i := range b.receipts {
		r := &b.receipts[i]
		if !r.archived && r.ID == id && !slices.Contains(r.Heard, kind) && (kind == "outcome" || (kind != "" && kind == r.Execution)) {
			r.Heard = append(r.Heard, kind)
			return true
		}
	}
	return false
}

func (b *ApprovalBroker) Revoke(host string, rev uint64) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	if !b.interactiveLocked(host, rev) || b.grant == nil {
		return false
	}
	b.grant = nil
	b.changedLocked()
	return true
}

func (b *ApprovalBroker) Decide(host string, a ApprovalReply) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.expireLocked()
	p := b.pending
	if p == nil || !b.interactiveLocked(host, a.Revision) || p.ID != a.ID || p.Identity != a.Identity {
		return false
	}
	if a.Choice == "once" || a.Choice == "grant" {
		if a.Choice == "grant" && !p.CanGrant {
			return false
		}
		b.mu.Unlock()
		valid := p.valid() && b.ws.VerifyRoot() == nil
		b.mu.Lock()
		b.expireLocked()
		if b.pending != p || !b.interactiveLocked(host, a.Revision) {
			return false
		}
		if !valid {
			b.grant = nil
			b.settleLocked("unavailable")
			return false
		}
	}
	switch a.Choice {
	case "deny":
		b.settleLocked("denied")
	case "once":
		b.settleLocked("allowed")
	case "grant":
		id := p.Identity
		b.grant = &id
		b.settleLocked("granted")
	case "cancel":
		b.finishLocked(false)
	default:
		return false
	}
	return true
}

func (b *ApprovalBroker) settleLocked(outcome string) {
	p := b.pending
	p.generation = b.generation
	p.decision = agent.ApprovalDecision{Approved: outcome == "allowed" || outcome == "granted" || outcome == "reused", ViaGrant: outcome == "reused"}
	b.recordLocked(ApprovalOutcome{ID: p.ID, Identity: p.Identity, Operation: p.Evidence.Operation, Outcome: outcome})
	b.pending = nil
	close(p.done)
}

func (b *ApprovalBroker) recordLocked(o ApprovalOutcome) {
	if len(b.receipts) == receiptLimit {
		// Never evict a decision that still needs its execution result.
		i := slices.IndexFunc(b.receipts, func(r receipt) bool { return !r.expires.IsZero() })
		if i >= 0 {
			b.receipts = slices.Delete(b.receipts, i, i+1)
		}
	}
	b.decisionCount++
	o.Number = b.decisionCount
	rec := receipt{ApprovalOutcome: o}
	switch o.Outcome {
	case "allowed", "granted", "reused":
		// executionLocked starts the clock after invocation or interruption.
	default:
		rec.expires = time.Now().Add(receiptLifetime)
	}
	b.receipts = append(b.receipts, rec)
	b.changedLocked()
}

func (b *ApprovalBroker) cancelRun(id RunIdentity) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.run == nil || b.run.id != id {
		return false
	}
	b.finishLocked(false)
	return true
}

// FinishTurn keeps a grant only on a clean completed turn. The runtime
// also emits run.finished for limits and truncated responses.
func (r *ApprovalRun) FinishTurn(finished bool, result agent.Result, err error) {
	r.Finish(finished && err == nil && result.StopReason == agent.Completed)
}

func (r *ApprovalRun) Finish(success bool) {
	b := r.broker
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.run == r {
		b.finishLocked(success)
	}
}

func (b *ApprovalBroker) finishLocked(success bool) {
	r := b.run
	if r == nil {
		return
	}
	r.stop()
	if !success || r.ctx.Err() != nil || b.pending != nil || r.permit != nil || r.staged != nil || r.busy {
		b.grant = nil
	}
	if b.pending != nil {
		b.expireLocked()
		if b.pending != nil {
			b.settleLocked("canceled")
		}
	}
	if r.permit != nil {
		b.executionLocked(r.permit.id, "interrupted")
	}
	r.staged, r.permit = nil, nil
	b.run = nil
	r.cancel()
	b.changedLocked()
}

// Close is irreversible. It wins against future answers even if a stale view
// remains mounted while the host drains an interrupted turn.
func (b *ApprovalBroker) Close() {
	b.mu.Lock()
	defer b.mu.Unlock()
	if !b.closed {
		b.closed = true
		b.finishLocked(false)
		b.grant = nil
		b.changedLocked()
	}
}
