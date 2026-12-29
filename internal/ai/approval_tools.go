package ai

import (
	"bytes"
	"context"
	"encoding/json"
	"time"

	"github.com/google/uuid"
	"github.com/kstruzzieri/go-llm/agent"
	"github.com/kstruzzieri/go-llm/agent/tools"
	"github.com/kstruzzieri/go-llm/provider"
)

var (
	_ agent.Approver      = (*ApprovalRun)(nil)
	_ agent.KeyedApprover = (*ApprovalRun)(nil)
	_ agent.RiskApprover  = (*ApprovalRun)(nil)
	_ agent.FreshApprover = (*ApprovalRun)(nil)
)

// The run owns a single serial mutation slot. A permit belongs to the
// original dispatch scope, even for repeated identical arguments.
type submittedPlan struct {
	*filePlan
	name     string
	raw      json.RawMessage
	id       string
	deadline time.Time
	revision uint64
	grant    *RunIdentity
}

type reviewTool struct {
	agent.Tool
	run     *ApprovalRun
	journal tools.Journal
}

// FileTools deliberately has no generic registration path. In particular a
// tool with the same name cannot opt itself into the library write class.
func (r *ApprovalRun) FileTools(j tools.Journal) []agent.Tool {
	ws := r.broker.ws
	return []agent.Tool{
		&reviewTool{tools.NewWriteFile(ws, j), r, j},
		&reviewTool{tools.NewEditFile(ws, j), r, j},
	}
}

func (*reviewTool) Origin() agent.Origin { return agent.OriginWorkspace }

func (t *reviewTool) Plan(ctx context.Context, raw json.RawMessage) (agent.ToolPlan, error) {
	r := t.run
	b := r.broker
	name := t.Spec().Name
	if ctx.Err() != nil || r.ctx.Err() != nil {
		return agent.ToolPlan{}, errApprovalUnavailable
	}
	fp, err := planFile(ctx, b.ws, b.scope.Root, t.journal, name, raw)
	return t.submit(ctx, raw, fp, err)
}

func (t *reviewTool) submit(ctx context.Context, raw json.RawMessage, fp *filePlan, err error) (agent.ToolPlan, error) {
	r := t.run
	b := r.broker
	if fp != nil {
		fp.scope = agent.ToolCallScope(ctx)
	}
	if err != nil || !r.stage(t.Spec().Name, raw, fp) {
		b.mu.Lock()
		if b.run == r {
			// A rejected replacement cannot leave a prior permit usable.
			if r.permit != nil {
				b.executionLocked(r.permit.id, "interrupted")
				r.permit = nil
			}
			r.staged = nil
			b.grant = nil
			b.recordLocked(ApprovalOutcome{ID: uuid.NewString(), Identity: r.id, Outcome: "unavailable"})
		}
		b.mu.Unlock()
		return agent.ToolPlan{}, errApprovalUnavailable
	}
	// Do not place the library display preview (or the private evidence)
	// in tool.started, tool.finished, transcript or relay copies.
	return agent.ToolPlan{Effect: fp.plan.Effect, ApprovalKey: fp.plan.ApprovalKey}, nil
}

func (r *ApprovalRun) stage(name string, raw json.RawMessage, fp *filePlan) bool {
	b := r.broker
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.run != r || r.ctx.Err() != nil || r.busy || r.permit != nil || r.staged != nil ||
		fp == nil || fp.valid == nil || fp.plan.Effect.Class != agent.Write || !fp.evidence.valid() {
		return false
	}
	r.staged = &submittedPlan{filePlan: fp, name: name, raw: bytes.Clone(raw), id: uuid.NewString()}
	return true
}

// Plain Approve loses both structural eligibility and grant provenance.
func (r *ApprovalRun) Approve(context.Context, provider.ToolCall, string) (bool, error) {
	b := r.broker
	b.mu.Lock()
	r.staged = nil
	b.mu.Unlock()
	return false, nil
}

func (r *ApprovalRun) ApproveKeyed(ctx context.Context, c provider.ToolCall, _ string, key string) (agent.ApprovalDecision, error) {
	return r.approve(ctx, c, key, false, agent.RiskReport{})
}

func (r *ApprovalRun) ApproveWithRisk(ctx context.Context, c provider.ToolCall, _ string, key string, risk agent.RiskReport) (agent.ApprovalDecision, error) {
	return r.approve(ctx, c, key, false, risk)
}

func (r *ApprovalRun) ApproveFresh(ctx context.Context, c provider.ToolCall, _ string, _ bool, risk agent.RiskReport, _ agent.Exposure) (bool, error) {
	d, err := r.approve(ctx, c, "", true, risk)
	return d.Approved, err
}

func (r *ApprovalRun) approve(ctx context.Context, c provider.ToolCall, key string, fresh bool, risk agent.RiskReport) (agent.ApprovalDecision, error) {
	b := r.broker
	b.mu.Lock()
	p := r.staged
	r.staged = nil
	if p == nil || b.run != r || agent.ToolCallScope(ctx) != p.scope || c.Function.Name != p.name || !bytes.Equal(c.Function.Arguments, p.raw) ||
		(!fresh && p.plan.ApprovalKey != key) {
		b.mu.Unlock()
		return agent.ApprovalDecision{}, nil
	}
	r.busy = true
	b.mu.Unlock()

	evidence := p.evidence
	eligible := !fresh && key == tools.WriteClassApprovalKey && (p.name == "write_file" || p.name == "edit_file")
	if risk.Score != 0 || len(risk.Findings) > 0 || len(risk.CurrentToolCallFindings) > 0 {
		eligible = false
		evidence.Warning += " Review required because the runtime reported a risk."
	}
	valid := evidence.valid() && p.valid() && b.ws.VerifyRoot() == nil
	b.mu.Lock()
	if !valid || b.run != r || ctx.Err() != nil || r.ctx.Err() != nil {
		r.busy = false
		if b.run == r {
			b.grant = nil
			b.recordLocked(ApprovalOutcome{ID: p.id, Identity: r.id, Operation: evidence.Operation, Outcome: "unavailable"})
		}
		b.mu.Unlock()
		return agent.ApprovalDecision{}, nil
	}
	p.deadline = time.Now().Add(reviewLimit)
	for _, parent := range []context.Context{r.ctx, ctx} {
		if d, ok := parent.Deadline(); ok && d.Before(p.deadline) {
			p.deadline = d
		}
	}
	q := &review{ApprovalRequest: ApprovalRequest{
		ID: p.id, Identity: r.id, Deadline: p.deadline.UnixMilli(), CanGrant: eligible, Evidence: evidence,
	}, valid: p.valid, deadline: p.deadline, ctx: ctx, done: make(chan struct{})}
	b.pending = q
	b.expireLocked()
	if b.pending != nil {
		if eligible && b.grant != nil && b.host != "" {
			b.settleLocked("reused")
		} else {
			b.changedLocked()
		}
	}
	b.mu.Unlock()

	timer := time.NewTimer(time.Until(q.deadline))
	defer timer.Stop()
	select {
	case <-q.done:
	case <-ctx.Done():
	case <-r.ctx.Done():
	case <-timer.C:
	}
	b.mu.Lock()
	if b.pending == q {
		b.expireLocked()
	}
	b.mu.Unlock()
	// The exact plan must still be good before returning an Allow, as well
	// as at invocation. A decision receipt is never execution evidence.
	current := q.decision.Approved && p.valid() && b.ws.VerifyRoot() == nil
	b.mu.Lock()
	defer b.mu.Unlock()
	r.busy = false
	if !q.decision.Approved {
		return agent.ApprovalDecision{}, nil
	}
	if !current || b.run != r || ctx.Err() != nil || r.ctx.Err() != nil || !time.Now().Before(p.deadline) ||
		b.host == "" || b.generation != q.generation || (q.decision.ViaGrant && b.grant == nil) {
		if b.run == r {
			b.grant = nil
		}
		b.executionLocked(p.id, "interrupted")
		return agent.ApprovalDecision{}, nil
	}
	if q.decision.ViaGrant {
		p.grant = b.grant
	}
	p.revision = b.generation
	r.permit = p
	return q.decision, nil
}

func (b *ApprovalBroker) executionLocked(id, state string) {
	for i := range b.receipts {
		rec := &b.receipts[i]
		if rec.ID == id {
			rec.Execution = state
			rec.expires = time.Now().Add(receiptLifetime)
			b.changedLocked()
			return
		}
	}
}

func (t *reviewTool) Invoke(ctx context.Context, raw json.RawMessage) (agent.ToolResult, error) {
	r := t.run
	b := r.broker
	b.mu.Lock()
	p := r.permit
	if p == nil {
		b.mu.Unlock()
		return agent.ToolResult{}, errApprovalUnavailable
	}
	r.permit = nil
	r.busy = true
	b.mu.Unlock()

	valid := p.tool != nil && agent.ToolCallScope(ctx) == p.scope && p.name == t.Spec().Name &&
		bytes.Equal(raw, p.raw) && p.valid() && b.ws.VerifyRoot() == nil
	b.mu.Lock()
	if !valid || b.run != r || r.ctx.Err() != nil || ctx.Err() != nil || !time.Now().Before(p.deadline) ||
		b.host == "" || b.generation != p.revision || (p.grant != nil && b.grant != p.grant) {
		r.busy = false
		if b.run == r {
			b.grant = nil
		}
		b.executionLocked(p.id, "interrupted")
		b.mu.Unlock()
		return agent.ToolResult{}, errApprovalUnavailable
	}
	b.executionLocked(p.id, "running")
	b.mu.Unlock()

	invokeCtx, cancel := context.WithDeadline(ctx, p.deadline)
	defer cancel()
	stop := context.AfterFunc(r.ctx, cancel)
	defer stop()
	if r.ctx.Err() != nil {
		cancel()
	}
	result, err := p.tool.Invoke(invokeCtx, p.raw)
	result.Preview = ""
	b.mu.Lock()
	r.busy = false
	state := "completed"
	if err != nil || result.IsError {
		state = "failed"
		if p.landed != nil && *p.landed {
			state = "indeterminate"
		}
		if b.run == r {
			b.grant = nil
		}
	}
	b.executionLocked(p.id, state)
	b.mu.Unlock()
	return result, err
}
