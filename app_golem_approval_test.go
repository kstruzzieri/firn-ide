package main

import (
	"context"
	"encoding/json"
	"path/filepath"
	"testing"
	"time"

	"firn/internal/ai"
	"firn/internal/filesystem"
	"github.com/google/uuid"
	"github.com/kstruzzieri/go-llm/agent"
	"github.com/kstruzzieri/go-llm/provider"
)

func (f *fakeNative) IsVisible() bool { return true }

func pendingReview(t *testing.T) (*golemHarness, *ApprovalBridge, ai.ApprovalReply, <-chan bool) {
	t.Helper()
	h := newGolemHarness(t)
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	chat := ai.ConversationIdentity{RepoEpoch: 1, WorkspaceID: "ws", ConversationID: "chat"}
	scope := ai.ApprovalScope{Chat: chat, Generation: 1, Policy: 1, Runtime: 1, Root: root, Mode: "isolated"}
	b, err := ai.NewApprovalBroker(scope, ai.LoadScopePolicy(filesystem.NewOS(), root).Guard(""))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(b.Close)
	r, err := b.Begin(t.Context(), scope, uuid.NewString())
	if err != nil {
		t.Fatal(err)
	}
	bridge := &ApprovalBridge{app: h.app, broker: b, chat: chat, visible: true}
	h.app.golemWin.approvals = bridge
	h.app.golemWin.presentApprovalLocked()
	raw := json.RawMessage(`{"path":"file","content":"review"}`)
	p, err := r.FileTools(nil)[0].(agent.PlanningTool).Plan(r.Context(), raw)
	if err != nil {
		t.Fatal(err)
	}
	done := make(chan bool, 1)
	go func() {
		d, _ := r.ApproveKeyed(r.Context(), provider.ToolCall{Function: provider.ToolCallFunction{Name: "write_file", Arguments: raw}}, "", p.ApprovalKey)
		done <- d.Approved
	}()
	timeout := time.NewTimer(5 * time.Second)
	defer timeout.Stop()
	for {
		select {
		case <-b.Changes():
			s := b.Snapshot()
			if p := s.Pending; p != nil {
				return h, bridge, ai.ApprovalReply{ID: p.ID, Identity: p.Identity, Revision: s.Revision, Choice: "once"}, done
			}
		case <-timeout.C:
			t.Fatal("missing review")
		}
	}
}

func TestApprovalWindowContinuity(t *testing.T) {
	h, b, a, done := pendingReview(t)
	main := h.mainCtx()
	deadline := b.broker.Snapshot().Pending.Deadline
	if b.Decide(ctxForWindow(newFakeNative(h.mainWin.ID(), h.mainWin.Name())), a) {
		t.Fatal("accepted lookalike window")
	}
	if !b.Claim(main, a.ID, "request", a.Revision) {
		t.Fatal("missing request announcement")
	}
	if err := b.Visibility(main, false, &a.Identity); err != nil {
		t.Fatal(err)
	}
	if b.Decide(main, a) {
		t.Fatal("collapsed host answered")
	}
	if err := b.Visibility(main, true, &a.Identity); err != nil {
		t.Fatal(err)
	}
	if b.Decide(main, a) {
		t.Fatal("old docked gesture survived collapse")
	}
	for i := range 8 {
		h.undock()
		sat := h.satCtx()
		if b.Decide(sat, a) {
			t.Fatal("stale decision after transfer")
		}
		s, err := b.Snapshot(sat)
		if err != nil || s.Pending == nil || s.Pending.Deadline != deadline || s.Pending.ID != a.ID {
			t.Fatalf("move %d: %+v %v", i, s, err)
		}
		a.Revision = s.Revision
		if b.Claim(sat, a.ID, "request", a.Revision) || b.Decide(main, a) || b.Decide(context.Background(), a) {
			t.Fatal("duplicate announcement or untrusted caller")
		}
		if err := h.app.CloseGolemWindow(sat); err != nil {
			t.Fatal(err)
		}
		if b.Decide(sat, a) {
			t.Fatal("closing accepted decision")
		}
		h.transferBackToMain(81, true)
		if b.Decide(sat, a) {
			t.Fatal("acknowledgement accepted decision")
		}
		h.retire(h.satellite().ID())
		if err := h.app.ConfirmGolemWindowClose(sat, h.instance(), h.handoff()); err != nil {
			t.Fatal(err)
		}
		waitForGolem(t, func() bool { return h.phase() == golemPhaseClosed })
		if b.Decide(sat, a) || b.Decide(main, a) {
			t.Fatal("retired view")
		}
		s, err = b.Snapshot(main)
		if err != nil || s.Pending == nil || s.Pending.Deadline != deadline || s.Pending.ID != a.ID {
			t.Fatal("redock lost request")
		}
		a.Revision = s.Revision
	}
	if !b.Decide(main, a) || !<-done || b.Decide(main, a) {
		t.Fatal("expected one current gesture")
	}
	s, err := b.Snapshot(main)
	if err != nil || s.Pending != nil || len(s.Outcomes) != 1 || s.Outcomes[0].ID != a.ID {
		t.Fatal("lost receipt")
	}
}

func TestApprovalWindowAuthority(t *testing.T) {
	for _, exit := range []string{"lost chat", "other run", "transfer refused", "view error", "factory failure", "close veto", "host lost", "detached"} {
		t.Run(exit, func(t *testing.T) {
			h, b, a, done := pendingReview(t)
			switch exit {
			case "lost chat":
				if err := b.Visibility(h.mainCtx(), false, nil); err != nil {
					t.Fatal(err)
				}
			case "other run":
				id := a.Identity
				id.RunID = uuid.NewString()
				if err := b.Visibility(h.mainCtx(), true, &id); err != nil {
					t.Fatal(err)
				}
			case "transfer refused":
				h.undock()
				if err := h.app.CloseGolemWindow(h.satCtx()); err != nil {
					t.Fatal(err)
				}
				h.transferBackToMain(7, false)
			case "view error":
				h.undock()
				if err := h.app.acceptGolemViewError(h.instance(), h.viewMessage(2)); err != nil {
					t.Fatal(err)
				}
			case "factory failure":
				h.failFactoryOnce()
				if err := h.app.OpenGolemWindow(h.mainCtx()); err == nil {
					t.Fatal("unexpected success")
				}
			case "close veto":
				if h.app.shouldQuit() {
					t.Fatal("unexpected quit")
				}
				h.app.CancelBeforeClose()
				if !b.Decide(h.mainCtx(), a) || !<-done {
					t.Fatal("veto retired the review")
				}
				return
			case "host lost":
				h.undock()
				b.Lost(h.satCtx())
			case "detached":
				h.undock()
				a.Revision = b.broker.Snapshot().Revision
				if !b.Decide(h.satCtx(), a) || !<-done {
					t.Fatal("current detached gesture refused")
				}
				return
			}
			select {
			case approved := <-done:
				if approved || b.Decide(h.mainCtx(), a) || b.broker.Snapshot().Granted {
					t.Fatal("authorization survived exit")
				}
			case <-time.After(time.Second):
				t.Fatal("stranded waiter")
			}
		})
	}
}

func TestApprovalCheckEvidence(t *testing.T) {
	h, b, a, done := pendingReview(t)
	main := h.mainCtx()
	p := *b.broker.Snapshot().Pending
	if !b.Claim(main, p.ID, "request", a.Revision) {
		t.Fatal("missing claim")
	}
	check := func(copy ai.ApprovalRequest, want string) {
		t.Helper()
		got, err := b.CheckEvidence(main, a.Revision, copy)
		if err != nil || got != want {
			t.Fatalf("check = %s, %v, want %s", got, err, want)
		}
	}
	check(p, "current")
	damaged := p
	damaged.Evidence.Diff = "+ \"revieW\""
	check(damaged, "invalid")
	damaged = p
	damaged.Evidence.Warning = "different"
	check(damaged, "invalid")
	damaged = p
	damaged.CanGrant = !p.CanGrant
	check(damaged, "invalid")
	if !b.Decide(main, a) || !<-done {
		t.Fatal("valid request was lost")
	}
	check(p, "stale")
}
