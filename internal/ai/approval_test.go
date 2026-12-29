package ai

import (
	"context"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"firn/internal/filesystem"
	"github.com/google/uuid"
	"github.com/kstruzzieri/go-llm/agent"
	"github.com/kstruzzieri/go-llm/agent/tools"
)

func reviewFixture(t *testing.T) (*ApprovalBroker, *ApprovalRun) {
	t.Helper()
	root := canonicalTempDir(t)
	scope := ApprovalScope{
		Chat:       ConversationIdentity{RepoEpoch: 1, WorkspaceID: "test", ConversationID: "test"},
		Generation: 1, Runtime: 1, Policy: 1, Mode: "isolated", Root: root,
	}
	b, err := NewApprovalBroker(scope, LoadScopePolicy(filesystem.NewOS(), root).Guard(""))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(b.Close)
	r, err := b.Begin(t.Context(), scope, uuid.NewString())
	if err != nil {
		t.Fatal(err)
	}
	b.Present("main", 1)
	return b, r
}

func waitApproval(t *testing.T, b *ApprovalBroker) ApprovalReply {
	t.Helper()
	limit := time.NewTimer(5 * time.Second)
	defer limit.Stop()
	for {
		select {
		case <-b.Changes():
			s := b.Snapshot()
			if p := s.Pending; p != nil {
				return ApprovalReply{Revision: s.Revision, ID: p.ID, Identity: p.Identity, Choice: "once"}
			}
		case <-limit.C:
			t.Fatal("no approval request")
		}
	}
}

func TestApprovalSingleWinner(t *testing.T) {
	b, r := reviewFixture(t)
	done := make(chan agent.ApprovalDecision, 1)
	go func() { done <- requestWrite(t, r, tools.WriteClassApprovalKey) }()
	reply := waitApproval(t, b)
	if !b.Snapshot().Pending.CanGrant {
		t.Fatal("eligible write must offer an explicit grant")
	}
	var won atomic.Int32
	var wg sync.WaitGroup
	for _, choice := range []string{"once", "deny", "grant", "grant", "once"} {
		wg.Go(func() {
			answer := reply
			answer.Choice = choice
			if b.Decide("main", answer) {
				won.Add(1)
			}
		})
	}
	wg.Wait()
	decision := <-done
	s := b.Snapshot()
	if won.Load() != 1 || s.Pending != nil || len(s.Outcomes) != 1 || decision.ViaGrant ||
		decision.Approved != (s.Outcomes[0].Outcome != "denied") || s.Granted != (s.Outcomes[0].Outcome == "granted") {
		t.Fatalf("won %d, decision %+v, receipt %+v", won.Load(), decision, s)
	}
	if b.Decide("main", reply) {
		t.Fatal("replayed a lost acknowledgement")
	}
}

// Control the planner key independently of path and contents.
func requestWrite(t *testing.T, r *ApprovalRun, key string) agent.ApprovalDecision {
	t.Helper()
	call := scriptedToolCall("same", "write_file", `{"path":"file","content":"text"}`).ToolCalls[0]
	fp := &filePlan{
		plan:     agent.ToolPlan{ApprovalKey: key, Effect: agent.Effect{Class: agent.Write}},
		evidence: ApprovalEvidence{Operation: "create", Path: `"file"`, Diff: `+ "text"`, Detail: "No final newline."},
		valid:    func() bool { return true },
	}
	if !r.stage(call.Function.Name, call.Function.Arguments, fp) {
		t.Error("plan refused")
		return agent.ApprovalDecision{}
	}
	d, err := r.ApproveKeyed(context.Background(), call, "", key)
	if err != nil {
		t.Error(err)
	}
	return d
}

func TestApprovalTransferAndExpiry(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		b, r := reviewFixture(t)
		done := make(chan agent.ApprovalDecision, 1)
		go func() { done <- requestWrite(t, r, "") }()
		a := waitApproval(t, b)
		p := b.Snapshot().Pending
		if p.CanGrant {
			t.Fatal("empty key")
		}
		b.Present("", 2)
		if b.Decide("main", a) {
			t.Fatal("hidden approval")
		}
		time.Sleep(4 * time.Minute)
		b.Present("satellite", 3)
		if b.Decide("satellite", a) || *b.Snapshot().Pending != *p {
			t.Fatal("handoff lost request or accepted old gesture")
		}
		a.Revision = b.Snapshot().Revision
		a.Choice = "grant"
		if b.Decide("satellite", a) {
			t.Fatal("forged grant")
		}
		time.Sleep(time.Minute)
		if (<-done).Approved || b.Snapshot().Outcomes[0].Outcome != "expired" {
			t.Fatal("extended deadline")
		}
	})
}

func TestApprovalGrantWhileHidden(t *testing.T) {
	for _, scenario := range []string{"reopen", "transfer", "protected", "expired", "cancel"} {
		t.Run(scenario, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				b, r := reviewFixture(t)
				b.grant = &r.id
				b.Present("", 2)
				key := tools.WriteClassApprovalKey
				if scenario == "protected" {
					key = ""
				}
				done := make(chan agent.ApprovalDecision, 1)
				go func() { done <- requestWrite(t, r, key) }()
				synctest.Wait()
				if b.Snapshot().Pending == nil || len(done) != 0 {
					t.Fatal("grant ran without a visible host")
				}
				host := "main"
				switch scenario {
				case "transfer":
					host = "satellite"
				case "expired":
					time.Sleep(reviewLimit)
				case "cancel":
					r.Finish(false)
				}
				b.Present(host, 3)
				synctest.Wait()
				if scenario == "protected" {
					s := b.Snapshot()
					if !s.Granted || s.Pending == nil || s.Pending.CanGrant {
						t.Fatal("protected request did not remain one-shot")
					}
					r.Finish(false)
					synctest.Wait()
				}
				want := scenario == "transfer" || scenario == "reopen"
				select {
				case decision := <-done:
					if decision.Approved != want || decision.ViaGrant != want {
						t.Fatalf("wrong grant decision: %+v", decision)
					}
				default:
					r.Finish(false)
					t.Fatal("prompted again despite an active grant")
				}
			})
		})
	}
}
