//go:build go_llm_scratch_test && (darwin || linux)

package ai

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io/fs"
	"path"
	"strconv"
	"unicode/utf8"

	"github.com/kstruzzieri/go-llm/agent"
	"github.com/kstruzzieri/go-llm/agent/tools"
)

// Only the isolated fixture knows how to obtain the pinned tool's pending
// selection. Keep the tool private so even the fixture must use the broker.
type promotionTool struct {
	*reviewTool
	capture *tools.ScratchPromotionFixture
	intent  *promotionJournal
	targets map[string]promotionTarget
}

type promotionTarget struct {
	dest approvalTarget
	hash string
	mode fs.FileMode
}

// NewPromotionFixture captures creates in a disposable workspace without a
// command. Remember the destination parent before capture, including for
// files the model selects later. The library independently pins its identity.
func (r *ApprovalRun) NewPromotionFixture(j tools.PreparingJournal, files ...tools.ScratchFixtureFile) (agent.Tool, string, error) {
	b := r.broker
	if j == nil || r.ctx.Err() != nil {
		return nil, "", errFileEvidence
	}
	targets := make(map[string]promotionTarget, len(files))
	for _, file := range files {
		dest, ok := inspectApprovalTarget(b.ws, b.scope.Root, file.Path)
		_, duplicate := targets[file.Path]
		if !ok || dest.file != nil || duplicate || len(file.Data) > approvalMaxBytes {
			return nil, "", errFileEvidence
		}
		targets[file.Path] = promotionTarget{dest, tools.ContentHash(file.Data), file.Mode}
	}
	journal := &promotionJournal{PreparingJournal: j}
	capture, err := tools.NewScratchPromotionFixture(r.ctx, b.scope.Root, journal, files...)
	if err != nil {
		return nil, "", errFileEvidence
	}
	return &promotionTool{
		reviewTool: &reviewTool{Tool: capture.Tool, run: r},
		capture:    capture, intent: journal, targets: targets,
	}, capture.ID, nil
}

func (t *promotionTool) Plan(ctx context.Context, raw json.RawMessage) (agent.ToolPlan, error) {
	fp, err := t.planPromotion(ctx, bytes.Clone(raw))
	return t.submit(ctx, raw, fp, err)
}

func (t *promotionTool) planPromotion(ctx context.Context, raw json.RawMessage) (*filePlan, error) {
	args, ok := decodeFileArguments(raw)
	if !ok || len(args) != 2 || args["id"] != t.capture.ID || agent.ToolCallScope(ctx) == "" || ctx.Err() != nil || t.run.ctx.Err() != nil {
		return nil, errFileEvidence
	}
	name := args["path"]
	target, ok := t.targets[name]
	if !ok {
		return nil, errFileEvidence
	}
	plan, err := t.capture.Tool.Plan(ctx, raw)
	if err != nil || plan.ApprovalKey != "" || plan.Effect.Class != agent.Write || plan.Effect.Approval != agent.ApprovalAlways {
		return nil, errFileEvidence
	}
	plan.Preview = ""
	p, ok := t.capture.Pending(ctx, raw)
	if !ok || !p.CreateOnly || p.ID != args["id"] || p.Path != name || p.Parent != path.Dir(name) ||
		p.Size != int64(len(p.Data)) || p.Mode != target.mode || p.Hash != target.hash || tools.ContentHash(p.Data) != p.Hash ||
		!utf8.Valid(p.Data) || bytes.IndexByte(p.Data, 0) >= 0 {
		return nil, errFileEvidence
	}
	b := t.run.broker
	e := fileEvidence("promote", p.Path, nil, p.Data)
	e.Promotion = PromotionEvidence{
		ID: p.ID, Parent: strconv.QuoteToASCII(p.Parent), CreateOnly: p.CreateOnly,
		Size: p.Size, Mode: fmt.Sprintf("%04o", p.Mode), Hash: p.Hash, DiffBytes: len(e.Diff),
	}
	protected := b.ws.CheckHarnessPromotion(ctx, []string{name}) != nil
	if protected {
		e.Warning = protectedFileWarning
	}
	// Check the same non-consuming selection through decision and invocation.
	// Only the original tool consumes it, checks the whole capture digest and
	// performs a journaled no-replace create.
	valid := func() bool {
		if ctx.Err() != nil || t.run.ctx.Err() != nil {
			return false
		}
		dest, ok := inspectApprovalTarget(b.ws, b.scope.Root, name)
		if !ok || !target.dest.matches(dest) || !protected && b.ws.CheckHarnessPromotion(ctx, []string{name}) != nil {
			return false
		}
		now, ok := t.capture.Pending(ctx, raw)
		return ok && now.CreateOnly && now.ID == p.ID && now.Path == p.Path && now.Parent == p.Parent && now.Mode == p.Mode &&
			now.Size == p.Size && now.Hash == p.Hash && bytes.Equal(now.Data, p.Data)
	}
	if !e.valid() || !valid() {
		return nil, errFileEvidence
	}
	install := &promotionInstall{Tool: t.capture.Tool, journal: t.intent, selected: p}
	return &filePlan{tool: install, plan: plan, evidence: e, valid: valid, landed: &install.landed}, nil
}

// Only the run's serial invocation slot can arm the journal. The library
// calls Prepare synchronously inside Invoke. Other files in this capture
// have no intent, even if the same chat has approved them previously.
type promotionInstall struct {
	agent.Tool
	journal  *promotionJournal
	selected tools.ScratchPromotionEvidence
	landed   bool
}

func (p *promotionInstall) Invoke(ctx context.Context, raw json.RawMessage) (agent.ToolResult, error) {
	p.journal.expected = p
	defer func() { p.journal.expected = nil }()
	return p.Tool.Invoke(ctx, raw)
}

// Promotion requires a prepared, mode-tracked create. Never fall back to
// the post-write Record path if an intent is missing.
type promotionJournal struct {
	tools.PreparingJournal
	expected *promotionInstall
}

func (j *promotionJournal) Prepare(rec tools.MutationRecord) (tools.PreparedMutation, error) {
	install := j.expected
	j.expected = nil
	if install == nil {
		return nil, errFileEvidence
	}
	p := install.selected
	if rec.Path != p.Path || rec.Existed || !rec.TrackedMode || rec.AfterMode != p.Mode || rec.AfterHash != p.Hash {
		return nil, errFileEvidence
	}
	intent, err := j.PreparingJournal.Prepare(rec)
	if err != nil || intent == nil {
		return nil, errFileEvidence
	}
	return &reviewIntent{intent, &install.landed}, nil
}
