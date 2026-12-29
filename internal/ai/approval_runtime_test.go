package ai

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"firn/internal/filesystem"
	"github.com/google/uuid"
	"github.com/kstruzzieri/go-llm/agent"
	"github.com/kstruzzieri/go-llm/agent/tools"
	"github.com/kstruzzieri/go-llm/golem"
	"github.com/kstruzzieri/go-llm/provider"
)

// A stateless, offline turn. No verifier, native command, session storage,
// provider discovery, or access to an actual checkout.
func runReviewScript(t *testing.T, r *ApprovalRun, steps ...provider.ChatResponse) <-chan agent.Result {
	t.Helper()
	return runReviewTools(t, r, r.FileTools(nil), steps...)
}

func runReviewTools(t *testing.T, r *ApprovalRun, mounted []agent.Tool, steps ...provider.ChatResponse) <-chan agent.Result {
	t.Helper()
	root := r.broker.scope.Root
	names := make([]string, len(mounted))
	for i, tool := range mounted {
		names[i] = tool.Spec().Name
	}
	backend := &scriptedProvider{name: "fixture", steps: append(steps, provider.ChatResponse{Content: "done"})}
	orch, err := newFixedOrchestrator(backend, testTarget("fixture", "script"), nil)
	if err != nil {
		t.Fatal(err)
	}
	runtime, err := golem.New(r.ctx, golem.Options{
		Root: root, Profile: golem.ProfileTrusted, Orchestrator: orch, DisableCompression: true,
		ScopeGuard: LoadScopePolicy(filesystem.NewOS(), root).Guard(""),
		Tools:      mounted, ToolAllowlist: names,
	})
	if err != nil {
		t.Fatal(err)
	}
	done := make(chan agent.Result, 1)
	t.Cleanup(func() {
		r.Finish(false)
		for range done {
		}
	})
	go func() {
		defer close(done)
		ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
		defer cancel()
		terminal := false
		result, err := runtime.Run(ctx, golem.Turn{RunID: r.id.RunID, Message: "fixture", Approver: r}, func(e golem.Event) error {
			terminal = terminal || e.Type == "run.finished"
			if strings.HasPrefix(e.Type, "tool.") && !strings.Contains(string(e.Payload), `"preview":""`) {
				t.Error("private evidence in tool event")
			}
			return nil
		})
		r.FinishTurn(terminal, result, err)
		if err != nil {
			t.Errorf("run: %v", err)
		}
		if err := runtime.Close(); err != nil {
			t.Error(err)
		}
		done <- result
	}()
	return done
}

func TestApprovalPinnedDispatch(t *testing.T) {
	b, r := reviewFixture(t)
	root := b.scope.Root
	if err := os.Mkdir(filepath.Join(root, ".claude"), 0700); err != nil {
		t.Fatal(err)
	}
	config := filepath.Join(root, ".claude", "settings.json")
	if err := os.WriteFile(config, []byte("{}"), 0600); err != nil {
		t.Fatal(err)
	}
	done := runReviewScript(t, r,
		scriptedToolCall("1", "write_file", `{"path":"first","content":"one"}`),
		scriptedToolCall("2", "write_file", `{"path":"other","content":"two"}`),
		scriptedToolCall("3", "write_file", `{"path":"CLAUDE.md","content":"three"}`),
		scriptedToolCall("4", "edit_file", `{"path":".claude/settings.json","old_string":"{}","new_string":"[]"}`),
		scriptedToolCall("5", "edit_file", `{"path":"other","old_string":"two","new_string":"four\n"}`))
	for i, path := range []string{`"first"`, `"CLAUDE.md"`, `".claude/settings.json"`} {
		a := waitApproval(t, b)
		s := b.Snapshot()
		p := s.Pending
		if p.Evidence.Path != path || p.CanGrant != (i == 0) || s.Granted != (i != 0) {
			t.Fatalf("unexpected request %+v", s)
		}
		a.Choice = "grant"
		if i > 0 {
			if p.Evidence.Warning == "" || b.Decide("main", a) {
				t.Fatal("protected grant")
			}
			a.Choice = []string{"", "deny", "once"}[i]
		}
		if !b.Decide("main", a) {
			t.Fatal("decision refused")
		}
	}
	result := <-done
	if len(result.ToolCalls) != 5 {
		t.Fatalf("calls: %+v", result.ToolCalls)
	}
	s := b.Snapshot()
	if !s.Granted || len(s.Outcomes) != 5 {
		t.Fatalf("missing results %+v", s)
	}
	for i, outcome := range []string{"granted", "reused", "denied", "allowed", "reused"} {
		c := result.ToolCalls[i]
		receipt := s.Outcomes[i]
		if c.AutoApproved != (outcome == "reused") || c.Denied != (i == 2) || c.Invoked != (i != 2) ||
			c.IsError != (i == 2) || receipt.Outcome != outcome || (receipt.Execution == "completed") != c.Invoked {
			t.Fatalf("step %d: %+v %+v", i, c, receipt)
		}
	}
	for file, want := range map[string]string{"first": "one", "other": "four\n", ".claude/settings.json": "[]"} {
		if data, err := os.ReadFile(filepath.Join(root, file)); err != nil || string(data) != want {
			t.Fatalf("%s: %q %v", file, data, err)
		}
	}
	if _, err := os.Stat(filepath.Join(root, "CLAUDE.md")); !os.IsNotExist(err) {
		t.Fatal("declined file created")
	}
	next, err := b.Begin(t.Context(), b.scope, uuid.NewString())
	if err != nil {
		t.Fatal(err)
	}
	result = <-runReviewScript(t, next, scriptedToolCall("1", "write_file", `{"path":"third","content":"x"}`))
	if len(result.ToolCalls) != 1 || !result.ToolCalls[0].AutoApproved || !result.ToolCalls[0].Invoked {
		t.Fatal("grant did not carry across successful same-chat turn")
	}
	if !b.Revoke("main", b.Snapshot().Revision) || b.Snapshot().Granted {
		t.Fatal("revoke")
	}
}

func TestApprovalInvalidation(t *testing.T) {
	for _, change := range []string{"before reply", "after reply", "authority", "arguments", "expired context", "replacement root", "repeated invocation"} {
		t.Run(change, func(t *testing.T) {
			b, r := reviewFixture(t)
			tool := r.FileTools(nil)[0]
			c := scriptedToolCall("x", "write_file", `{"path":"x","content":"hello"}`).ToolCalls[0]
			args := c.Function.Arguments
			p, err := tool.(agent.PlanningTool).Plan(r.Context(), args)
			if err != nil {
				t.Fatal(err)
			}
			done := make(chan bool, 1)
			go func() { d, _ := r.ApproveKeyed(r.Context(), c, "", p.ApprovalKey); done <- d.Approved }()
			reply := waitApproval(t, b)
			path := filepath.Join(b.scope.Root, "x")
			alter := func() {
				if err := os.WriteFile(path, []byte("changed"), 0600); err != nil {
					t.Fatal(err)
				}
			}
			if change == "before reply" {
				alter()
			}
			accepted := b.Decide("main", reply)
			if approved := <-done; approved != accepted || accepted == (change == "before reply") {
				t.Fatal("wrong decision")
			}
			ctx := t.Context()
			switch change {
			case "after reply":
				alter()
			case "authority":
				b.Close()
			case "arguments":
				args = json.RawMessage(`{"path":"other","content":"hi"}`)
			case "expired context":
				var cancel context.CancelFunc
				ctx, cancel = context.WithCancel(ctx)
				cancel()
			case "replacement root":
				if err := os.Rename(b.scope.Root, b.scope.Root+"-retired"); err != nil {
					t.Fatal(err)
				}
				if err := os.Mkdir(b.scope.Root, 0700); err != nil {
					t.Fatal(err)
				}
			case "repeated invocation":
				if res, err := tool.Invoke(ctx, args); err != nil || res.IsError {
					t.Fatal("first invocation")
				}
			}
			if _, err := tool.Invoke(ctx, args); err == nil {
				t.Fatal("stale invocation")
			}
			if data, _ := os.ReadFile(path); change != "repeated invocation" && string(data) == "hello" {
				t.Fatal("unexpected mutation")
			}
		})
	}
}

func TestApprovalNoFallback(t *testing.T) {
	b, r := reviewFixture(t)
	for _, name := range []string{"run_command", "start_command", "verify", "promote_artifact", "write_file", "edit_file", "unknown"} {
		c := scriptedToolCall("id", name, `{"path":"file","content":"x"}`).ToolCalls[0]
		const preview = "NAME=sentinel"
		if ok, _ := r.Approve(r.ctx, c, preview); ok {
			t.Fatal(name)
		}
		if d, _ := r.ApproveKeyed(r.ctx, c, preview, tools.WriteClassApprovalKey); d.Approved {
			t.Fatal(name)
		}
		if d, _ := r.ApproveWithRisk(r.ctx, c, preview, "", agent.RiskReport{}); d.Approved {
			t.Fatal(name)
		}
		if ok, _ := r.ApproveFresh(r.ctx, c, preview, true, agent.RiskReport{}, agent.Exposure{}); ok {
			t.Fatal(name)
		}
	}
	if s := b.Snapshot(); s.Pending != nil || len(s.Outcomes) != 0 {
		t.Fatal("untrusted request escaped")
	}
}

func TestApprovalPromotionIndividual(t *testing.T) {
	b, r := reviewFixture(t)
	b.grant = &r.id
	for _, path := range []string{"one", "two"} {
		// Check the decision policy even in builds without the scratch tool.
		fp := &filePlan{
			plan:     agent.ToolPlan{Effect: agent.Effect{Class: agent.Write, Approval: agent.ApprovalAlways}},
			evidence: fileEvidence("promote", path, nil, []byte("single\n")),
			valid:    func() bool { return true },
		}
		fp.evidence.Promotion = PromotionEvidence{
			ID: "scr-0123456789abcdef0123456789abcdef", Parent: `"."`, CreateOnly: true, Mode: "0600",
			Size: 7, Hash: tools.ContentHash([]byte("single\n")), DiffBytes: len(fp.evidence.Diff),
		}
		c := scriptedToolCall("same", "promote_artifact", `{"id":"`+fp.evidence.Promotion.ID+`","path":"`+path+`"}`).ToolCalls[0]
		if !r.stage("promote_artifact", c.Function.Arguments, fp) {
			t.Fatal("stage")
		}
		done := make(chan agent.ApprovalDecision, 1)
		go func() { d, _ := r.ApproveWithRisk(r.ctx, c, "", "", agent.RiskReport{}); done <- d }()
		a := waitApproval(t, b)
		p := b.Snapshot().Pending
		if p.CanGrant || p.Evidence.Operation != "promote" || p.Evidence.Path != `"`+path+`"` {
			t.Fatal("wrong promotion")
		}
		a.Choice = "deny"
		if !b.Decide("main", a) || (<-done).Approved || !b.Snapshot().Granted {
			t.Fatal("promotion reused or changed write grant")
		}
	}
}

// Repeat the same call against an absent path. Vary only the planner key,
// including after a one-time answer, then reopen the very same workspace.
func TestApprovalGrantSequence(t *testing.T) {
	b, r := reviewFixture(t)
	c := scriptedToolCall("same", "write_file", `{"path":"file","content":"text"}`).ToolCalls[0]
	raw := c.Function.Arguments
	path := filepath.Join(b.scope.Root, "file")
	for _, step := range []struct{ key, choice, outcome string }{
		{tools.WriteClassApprovalKey, "grant", "granted"},
		{tools.WriteClassApprovalKey, "", "reused"},
		{"", "deny", "denied"},
		{"", "once", "allowed"},
		{"", "deny", "denied"},
		{"changed", "deny", "denied"},
	} {
		p, err := planFile(r.ctx, b.ws, b.scope.Root, nil, c.Function.Name, raw)
		if err != nil || p.plan.ApprovalKey != tools.WriteClassApprovalKey {
			t.Fatal("expected an eligible file")
		}
		p.plan.ApprovalKey = step.key
		if !r.stage(c.Function.Name, raw, p) {
			t.Fatal("missing plan")
		}
		done := make(chan agent.ApprovalDecision, 1)
		go func() {
			d, _ := r.ApproveKeyed(r.ctx, c, "", step.key)
			done <- d
		}()
		if step.choice != "" {
			a := waitApproval(t, b)
			a.Choice = step.choice
			if b.Snapshot().Pending.CanGrant != (step.choice == "grant") || !b.Decide("main", a) {
				t.Fatalf("wrong choices for %q", step.key)
			}
		}
		select {
		case d := <-done:
			if d.Approved != (step.choice != "deny") || d.ViaGrant != (step.outcome == "reused") {
				t.Fatalf("wrong decision for %q", step.key)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("decision stalled")
		}
		result, err := r.FileTools(nil)[0].Invoke(r.ctx, raw)
		got, readErr := os.ReadFile(path)
		if step.choice == "deny" {
			if err == nil || !os.IsNotExist(readErr) {
				t.Fatal("declined file ran")
			}
		} else {
			if err != nil || result.IsError || readErr != nil || string(got) != "text" {
				t.Fatal("wrong result for approved change")
			}
			if err := os.Remove(path); err != nil {
				t.Fatal(err)
			}
		}
		s := b.Snapshot()
		if !s.Granted || len(s.Outcomes) == 0 || s.Outcomes[len(s.Outcomes)-1].Outcome != step.outcome {
			t.Fatal("wrong grant or receipt")
		}
	}
	r.Finish(true)
	b.Close()
	fresh, err := NewApprovalBroker(b.scope, LoadScopePolicy(filesystem.NewOS(), b.scope.Root).Guard(""))
	if err != nil {
		t.Fatal(err)
	}
	defer fresh.Close()
	if s := fresh.Snapshot(); s.Granted || s.Pending != nil || len(s.Outcomes) != 0 {
		t.Fatal("reopened workspace inherited review state")
	}
}

func TestApprovalGrantMatrix(t *testing.T) {
	for _, key := range []string{"", "changed", tools.WriteClassApprovalKey} {
		t.Run("key="+key, func(t *testing.T) {
			b, r := reviewFixture(t)
			b.grant = &r.id
			done := make(chan agent.ApprovalDecision, 1)
			go func() { done <- requestWrite(t, r, key) }()
			if key == tools.WriteClassApprovalKey {
				select {
				case d := <-done:
					if !d.Approved || !d.ViaGrant {
						t.Fatal("missing grant")
					}
				case <-time.After(time.Second):
					t.Fatal("unnecessary prompt")
				}
				return
			}
			reply := waitApproval(t, b)
			if b.Snapshot().Pending.CanGrant || !b.Decide("main", reply) {
				t.Fatal("one-shot only")
			}
			if d := <-done; !d.Approved || d.ViaGrant {
				t.Fatal("reused grant")
			}
		})
	}
}

func TestApprovalEarlyStopClearsGrant(t *testing.T) {
	b, r := reviewFixture(t)
	steps := []provider.ChatResponse{scriptedToolCall("first", "write_file", `{"path":"one","content":"one"}`)}
	for range 10 {
		steps = append(steps, scriptedToolCall("again", "unsupported", "{}"))
	}
	done := runReviewScript(t, r, steps...)
	reply := waitApproval(t, b)
	reply.Choice = "grant"
	if !b.Decide("main", reply) {
		t.Fatal("grant refused")
	}
	result := <-done
	if result.StopReason == agent.Completed || b.Snapshot().Granted {
		t.Fatalf("stop %v, grant retained %v", result.StopReason, b.Snapshot().Granted)
	}
	next, err := b.Begin(t.Context(), b.scope, uuid.NewString())
	if err != nil {
		t.Fatal(err)
	}
	later := runReviewScript(t, next, scriptedToolCall("second", "write_file", `{"path":"two","content":"two"}`))
	deny := waitApproval(t, b)
	deny.Choice = "deny"
	if !b.Decide("main", deny) || (<-later).ToolCalls[0].Invoked {
		t.Fatal("grant survived early stop")
	}
}

type failingCommitJournal struct{ evidenceJournal }

func (j *failingCommitJournal) Prepare(tools.MutationRecord) (tools.PreparedMutation, error) {
	j.prepared = true
	return j, nil
}
func (j *failingCommitJournal) Commit() error { j.committed = true; return errFileEvidence }

type slowApprovalJournal struct {
	evidenceJournal
	broker *ApprovalBroker
	during []ApprovalOutcome
}

func (j *slowApprovalJournal) Prepare(tools.MutationRecord) (tools.PreparedMutation, error) {
	return j, nil
}

func (j *slowApprovalJournal) Commit() error {
	time.Sleep(receiptLifetime + time.Second)
	j.during = j.broker.Snapshot().Outcomes
	return errFileEvidence
}

func TestApprovalSlowCommitPreservesWarning(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		b, r := reviewFixture(t)
		j := &slowApprovalJournal{broker: b}
		tool := r.FileTools(j)[0]
		call := scriptedToolCall("id", "write_file", `{"path":"note","content":"after"}`).ToolCalls[0]
		args := call.Function.Arguments
		p, err := tool.(agent.PlanningTool).Plan(r.ctx, args)
		if err != nil {
			t.Fatal(err)
		}
		done := make(chan bool, 1)
		go func() {
			d, _ := r.ApproveKeyed(r.ctx, call, "", p.ApprovalKey)
			done <- d.Approved
		}()
		a := waitApproval(t, b)
		if !b.Decide("main", a) || !<-done {
			t.Fatal("decision refused")
		}
		result, err := tool.Invoke(r.ctx, args)
		got, readErr := os.ReadFile(filepath.Join(b.scope.Root, "note"))
		if readErr != nil || string(got) != "after" || err == nil && !result.IsError {
			t.Fatalf("expected a failed commit after installation: %q %v %v", got, readErr, err)
		}
		if len(j.during) != 1 || j.during[0].Execution != "running" {
			t.Fatal("running receipt expired")
		}
		time.Sleep(receiptLifetime - time.Second)
		if s := b.Snapshot(); len(s.Outcomes) != 1 || s.Outcomes[0].Execution != "indeterminate" {
			t.Fatalf("lost the warning after installation: %+v", s)
		}
		time.Sleep(time.Second)
		if s := b.Snapshot(); len(s.Outcomes) != 0 || len(s.History) != 1 || s.History[0].Execution != "indeterminate" {
			t.Fatalf("warning missing from chat history: %+v", s)
		}
	})
}

func TestApprovalOrdinaryCommitFailure(t *testing.T) {
	for _, name := range []string{"write_file", "edit_file"} {
		t.Run(name, func(t *testing.T) {
			b, r := reviewFixture(t)
			path := filepath.Join(b.scope.Root, "note")
			args := map[string]string{"path": "note", "content": "after"}
			if name == "edit_file" {
				if err := os.WriteFile(path, []byte("before"), 0600); err != nil {
					t.Fatal(err)
				}
				args = map[string]string{"path": "note", "old_string": "before", "new_string": "after"}
			}
			raw, err := json.Marshal(args)
			if err != nil {
				t.Fatal(err)
			}
			j := new(failingCommitJournal)
			done := runReviewTools(t, r, r.FileTools(j), scriptedToolCall("id", name, string(raw)))
			a := waitApproval(t, b)
			a.Choice = "grant"
			if !b.Decide("main", a) {
				t.Fatal("grant refused")
			}
			result := <-done
			got, err := os.ReadFile(path)
			s := b.Snapshot()
			if err != nil || string(got) != "after" || !j.committed || j.aborted || !result.ToolCalls[0].IsError || s.Granted || len(s.Outcomes) != 1 || s.Outcomes[0].Execution != "indeterminate" {
				t.Fatalf("incorrect receipt for landed %s: %+v", name, s)
			}
		})
	}
}
