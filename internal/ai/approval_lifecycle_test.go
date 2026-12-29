package ai

import (
	"bytes"
	"context"
	"encoding/json"
	"log"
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
)

func TestApprovalLifecycle(t *testing.T) {
	for _, exit := range []string{"cancel", "shutdown", "unbind", "replace", "reset", "failure", "unfinished", "context", "stop"} {
		t.Run(exit, func(t *testing.T) {
			h := newServiceHarness(t, "http://127.0.0.1:1")
			repo, root := h.bind(t)
			id := runIdentityFor(repo, "project")
			scope := ApprovalScope{Chat: ConversationIdentity{RepoEpoch: id.RepoEpoch, WorkspaceID: id.WorkspaceID, ConversationID: id.ConversationID}, Root: root, Runtime: 1, Mode: "isolated", Policy: 1, Generation: 1}
			b, err := NewApprovalBroker(scope, LoadScopePolicy(filesystem.NewOS(), root).Guard(""))
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(b.Close)
			b.ObserveLifecycle(h.svc)
			b.Present("main", 1)
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			r, err := b.Begin(ctx, scope, id.RunID)
			if err != nil {
				t.Fatal(err)
			}
			b.grant = &r.id
			done := make(chan agent.ApprovalDecision, 1)
			go func() { done <- requestWrite(t, r, "") }()
			a := waitApproval(t, b)
			stale := a
			stale.Identity.RunID = uuid.NewString()
			if b.Decide("main", stale) {
				t.Fatal("wrong run")
			}
			if _, err := b.Begin(t.Context(), scope, uuid.NewString()); err == nil {
				t.Fatal("overlap replaced waiter")
			}
			switch exit {
			case "cancel":
				if ok, err := h.svc.Cancel(id); err != nil || !ok {
					t.Fatal("cancel did not reach broker")
				}
			case "shutdown":
				err = h.svc.Close(t.Context())
			case "unbind":
				h.svc.UnbindRepository()
			case "replace":
				_, _, err = h.svc.BindRepository(newRepo(t))
			case "reset":
				err = h.svc.ResetConversation(scope.Chat)
			case "failure":
				r.Finish(false)
			case "unfinished":
				r.Finish(true)
			case "context":
				cancel()
			case "stop":
				a.Choice = "cancel"
				if !b.Decide("main", a) {
					t.Fatal("cancel decision rejected")
				}
			}
			if err != nil {
				t.Fatal(err)
			}
			select {
			case d := <-done:
				if d.Approved || b.Decide("main", a) {
					t.Fatal("decision survived exit")
				}
			case <-time.After(2 * time.Second):
				t.Fatal("blocked waiter")
			}
			s := b.Snapshot()
			if s.Pending != nil || s.Granted || len(s.Outcomes) != 1 || s.Outcomes[0].Outcome != "canceled" {
				t.Fatalf("bad cleanup %+v", s)
			}
		})
	}
}

func TestApprovalRunDeadlineAndReceiptExpiry(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		b, r := reviewFixture(t)
		r.Finish(true)
		start := time.Now()
		ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
		defer cancel()
		r, err := b.Begin(ctx, b.scope, uuid.NewString())
		if err != nil {
			t.Fatal(err)
		}
		done := make(chan agent.ApprovalDecision, 1)
		go func() { done <- requestWrite(t, r, "") }()
		waitApproval(t, b)
		if b.Snapshot().Pending.Deadline != start.Add(30*time.Second).UnixMilli() {
			t.Fatal("run deadline ignored")
		}
		time.Sleep(30 * time.Second)
		synctest.Wait()
		if (<-done).Approved || b.Snapshot().Outcomes[0].Outcome != "expired" {
			t.Fatal("run did not expire")
		}
		rev := b.Snapshot().Revision
		time.Sleep(receiptLifetime)
		if s := b.Snapshot(); len(s.Outcomes) != 0 || s.Revision <= rev {
			t.Fatal("stale receipt")
		} else if len(s.History) != 1 || s.History[0].Outcome != "expired" {
			t.Fatal("expired decision missing when reopening the chat")
		}
	})
}

func TestApprovalStrictAndRisk(t *testing.T) {
	for _, strict := range []bool{true, false} {
		b, r := reviewFixture(t)
		b.grant = &r.id
		c := scriptedToolCall("id", "write_file", `{"path":"note","content":"hello"}`).ToolCalls[0]
		fp, err := r.FileTools(nil)[0].(agent.PlanningTool).Plan(r.ctx, c.Function.Arguments)
		if err != nil || fp.ApprovalKey != tools.WriteClassApprovalKey {
			t.Fatal("expected eligible plan")
		}
		done := make(chan bool, 1)
		go func() {
			if strict {
				ok, _ := r.ApproveFresh(r.ctx, c, "", true, agent.RiskReport{}, agent.Exposure{})
				done <- ok
				return
			}
			d, _ := r.ApproveWithRisk(r.ctx, c, "", fp.ApprovalKey, agent.RiskReport{Score: 1, Findings: []agent.Finding{{Detail: "NAME=sentinel"}}})
			done <- d.Approved && !d.ViaGrant
		}()
		a := waitApproval(t, b)
		s := b.Snapshot()
		if s.Pending.CanGrant || strings.Contains(s.Pending.Evidence.Warning, "sentinel") || (!strict && s.Pending.Evidence.Warning == "") {
			t.Fatal("unsafe fresh-only request")
		}
		if !b.Decide("main", a) || !<-done || !b.Snapshot().Granted {
			t.Fatal("fresh decision or grant lost")
		}
	}
}

func TestApprovalSendConsentDoesNotArmEffects(t *testing.T) {
	endpoint, _ := startCountingServer(t)
	h := newServiceHarness(t, endpoint)
	repo, _ := h.bind(t)
	req := turnFor(runIdentityFor(repo, "project"))
	adm, err := h.svc.StartTurn(t.Context(), req)
	if err != nil || adm.State != "needs_consent" || adm.ConsentChallenge == nil {
		t.Fatal("expected a destination challenge")
	}
	ran := make(chan struct{}, 2)
	h.factory.setRun(func(_ context.Context, turn golem.Turn, sink golem.EventSink) (agent.Result, error) {
		if turn.Approver != nil || h.svc.approvals != nil {
			t.Error("send consent armed an effect")
		}
		ran <- struct{}{}
		return agent.Result{}, sink(stampEvent(turn, "run.finished", 1, `{}`))
	})
	req.ConsentChallengeID = adm.ConsentChallenge.ID
	for _, turn := range []TurnRequest{req, turnFor(runIdentityFor(repo, "project"))} {
		adm, err := h.svc.StartTurn(t.Context(), turn)
		if err != nil || adm.State != "accepted" {
			t.Fatal("send did not start")
		}
		drainRuns(t, h.svc)
	}
	if len(ran) != 2 {
		t.Fatal("expected both consented sends")
	}
}

func TestApprovalInspectRefusesUnexpectedPreviews(t *testing.T) {
	for _, typ := range []string{"tool.started", "tool.finished"} {
		h := newServiceHarness(t, "http://127.0.0.1:1")
		repo, _ := h.bind(t)
		var logs bytes.Buffer
		old := log.Writer()
		log.SetOutput(&logs)
		h.factory.setRun(func(_ context.Context, turn golem.Turn, sink golem.EventSink) (agent.Result, error) {
			if turn.Approver != nil {
				t.Error("Inspect installed an approver")
			}
			err := sink(stampEvent(turn, typ, 1, `{"name":"run_command","preview":"NAME=sentinel"}`))
			if err == nil {
				t.Error("unexpected effect crossed relay")
			}
			return agent.Result{}, err
		})
		_, err := h.svc.StartTurn(t.Context(), turnFor(runIdentityFor(repo, "project")))
		drainRuns(t, h.svc)
		log.SetOutput(old)
		payload, _ := json.Marshal(h.rec.relayed())
		if err != nil || bytes.Contains(payload, []byte("sentinel")) || strings.Contains(logs.String(), "sentinel") {
			t.Fatal("effect payload escaped or turn failed to start")
		}
	}
}

func TestApprovalNoHarnessList(t *testing.T) {
	for _, pattern := range []string{
		"*.go", "../../*.go", "../../frontend/src/golem/*.ts*",
		"../../frontend/src/components/Golem/*.tsx", "../../frontend/src/components/GolemWindow/*.tsx",
	} {
		files, err := filepath.Glob(filepath.FromSlash(pattern))
		if err != nil || len(files) == 0 {
			t.Fatalf("cannot check policy sources for %s: %v", pattern, err)
		}
		for _, file := range files {
			if strings.HasSuffix(file, "_test.go") || strings.Contains(file, ".test.") {
				continue
			}
			raw, err := os.ReadFile(file)
			if err != nil {
				t.Fatal(err)
			}
			for _, example := range []string{"CLAUDE.md", "AGENTS.md", ".claude/settings.json", ".mcp.json", ".github/hooks/", ".vscode/settings.json"} {
				if bytes.Contains(raw, []byte(example)) {
					t.Errorf("%s duplicates runtime classification for %s", file, example)
				}
			}
		}
	}
}

func TestApprovalOldReceiptDoesNotInvalidateDecision(t *testing.T) {
	for _, choice := range []string{"cancel", "deny", "once"} {
		t.Run(choice, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				b, r := reviewFixture(t)
				done := make(chan agent.ApprovalDecision, 1)
				ask := func() ApprovalReply {
					go func() { done <- requestWrite(t, r, "") }()
					return waitApproval(t, b)
				}
				first := ask()
				first.Choice = "deny"
				if !b.Decide("main", first) || (<-done).Approved {
					t.Fatal("initial refusal")
				}
				second := ask()
				time.Sleep(receiptLifetime + time.Second)
				second.Choice = choice
				if !b.Decide("main", second) {
					t.Fatal("expired history invalidated a live decision")
				}
				if (<-done).Approved != (choice == "once") {
					t.Fatal("wrong decision")
				}
				if s := b.Snapshot(); s.Pending != nil || len(s.Outcomes) != 1 || s.Outcomes[0].ID != second.ID {
					t.Fatal("stale history or pending request")
				}
			})
		})
	}
}

func TestApprovalHistoryBoundedAcrossTurns(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		b, r := reviewFixture(t)
		for range receiptLimit + 2 {
			done := make(chan agent.ApprovalDecision, 1)
			go func() { done <- requestWrite(t, r, "") }()
			reply := waitApproval(t, b)
			reply.Choice = "deny"
			if !b.Decide("main", reply) || (<-done).Approved {
				t.Fatal("expected denial")
			}
		}
		r.Finish(true)
		time.Sleep(receiptLifetime)
		if _, err := b.Begin(t.Context(), b.scope, uuid.NewString()); err != nil {
			t.Fatal(err)
		}
		s := b.Snapshot()
		if len(s.History) != receiptLimit || len(s.Outcomes) != 0 {
			t.Fatalf("wrong history length: %d archived, %d live", len(s.History), len(s.Outcomes))
		}
		for i, item := range s.History {
			if item.Number != uint64(i+3) || item.Outcome != "denied" || b.Claim("main", item.ID, "outcome", s.Revision) {
				t.Fatalf("incorrect or replayable decision: %+v", item)
			}
		}
	})
}
