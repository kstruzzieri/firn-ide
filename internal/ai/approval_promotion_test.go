//go:build go_llm_scratch_test && (darwin || linux)

package ai

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/kstruzzieri/go-llm/agent"
	"github.com/kstruzzieri/go-llm/agent/tools"
)

// The pinned dispatcher runs one write at a time. Inspect this journal only
// after the scripted turn has returned.
type promotionLog struct {
	prepared        []tools.MutationRecord
	commits, aborts int
	commitErr       error
}

func (*promotionLog) Record(tools.MutationRecord) { panic("expected a prepared create") }
func (j *promotionLog) Prepare(rec tools.MutationRecord) (tools.PreparedMutation, error) {
	j.prepared = append(j.prepared, rec)
	return j, nil
}
func (j *promotionLog) Commit() error { j.commits++; return j.commitErr }
func (j *promotionLog) Abort() error  { j.aborts++; return nil }

func TestApprovalRealPromotion(t *testing.T) {
	b, r := reviewFixture(t)
	root := b.scope.Root
	if err := os.Mkdir(filepath.Join(root, "out"), 0700); err != nil {
		t.Fatal(err)
	}
	first := tools.ScratchFixtureFile{Path: "out/a.txt", Data: []byte("alpha-marker\r\nlast"), Mode: 0640}
	second := tools.ScratchFixtureFile{Path: "b.txt", Data: []byte("beta-marker\n"), Mode: 0600}
	j := new(promotionLog)
	tool, id, err := r.NewPromotionFixture(j, first, second)
	if err != nil {
		t.Fatal(err)
	}
	done := runReviewTools(t, r, append(r.FileTools(nil), tool),
		scriptedToolCall("1", "write_file", `{"path":"draft.txt","content":"test"}`),
		scriptedToolCall("2", "promote_artifact", fmt.Sprintf(`{"id":%q,"path":"out/a.txt"}`, id)),
		scriptedToolCall("3", "promote_artifact", fmt.Sprintf(`{"id":%q,"path":"b.txt"}`, id)))
	grant := waitApproval(t, b)
	grant.Choice = "grant"
	if !b.Decide("main", grant) {
		t.Fatal("cannot grant the ordinary write")
	}
	for i, file := range []tools.ScratchFixtureFile{first, second} {
		a := waitApproval(t, b)
		s := b.Snapshot()
		p := s.Pending
		if !s.Granted || p.CanGrant || p.Evidence.Operation != "promote" || p.Evidence.Path != fmt.Sprintf("%q", file.Path) || p.Evidence.Diff != []string{`+ "alpha-marker\r\n"` + "\n" + `+ "last"`, `+ "beta-marker\n"`}[i] {
			t.Fatalf("wrong review %+v", s)
		}
		want := PromotionEvidence{
			ID: id, Parent: fmt.Sprintf("%q", filepath.Dir(file.Path)), CreateOnly: true,
			Size: int64(len(file.Data)), Mode: fmt.Sprintf("%04o", file.Mode), Hash: tools.ContentHash(file.Data), DiffBytes: len(p.Evidence.Diff),
		}
		if p.Evidence.Promotion != want || !strings.Contains(p.Evidence.Detail, fmt.Sprintf("%d bytes", len(file.Data))) {
			t.Fatalf("wrong capture evidence %+v", p.Evidence)
		}
		a.Choice = "grant"
		if b.Decide("main", a) {
			t.Fatal("granted promotion")
		}
		if i == 0 {
			b.Present("", 2)
			b.Present("satellite", 3)
			a.Choice = "once"
			sat := b.Snapshot()
			if b.Decide("main", a) || sat.Pending.ID != p.ID || sat.Pending.Deadline != p.Deadline || sat.Pending.Evidence != p.Evidence {
				t.Fatal("changed or answered on transfer")
			}
			a.Revision = sat.Revision
			if !b.Decide("satellite", a) {
				t.Fatal("detached allow failed")
			}
		} else {
			a.Choice = "deny"
			if !b.Decide("satellite", a) {
				t.Fatal("denial failed")
			}
		}
	}
	got := <-done
	if len(got.ToolCalls) != 3 || got.ToolCalls[1].AutoApproved || !got.ToolCalls[1].Invoked || got.ToolCalls[1].IsError || !got.ToolCalls[2].Denied || got.ToolCalls[2].Invoked {
		t.Fatalf("unexpected calls %+v", got.ToolCalls)
	}
	if trace, err := json.Marshal(got); err != nil || bytes.Contains(trace, []byte("-marker")) {
		t.Fatal("capture content in history")
	}
	if len(j.prepared) != 1 || j.commits != 1 || j.aborts != 0 {
		t.Fatalf("wrong journal %+v", j)
	}
	rec := j.prepared[0]
	if rec.Path != first.Path || rec.Existed || !rec.TrackedMode || rec.AfterMode != first.Mode || rec.AfterHash != tools.ContentHash(first.Data) {
		t.Fatal("journal differs from review")
	}
	path := filepath.Join(root, first.Path)
	if data, err := os.ReadFile(path); err != nil || !bytes.Equal(data, first.Data) {
		t.Fatal("bytes differ from review")
	}
	if stat, err := os.Stat(path); err != nil || stat.Mode() != first.Mode {
		t.Fatal("mode differs from review")
	}
	if _, err := os.Lstat(filepath.Join(root, second.Path)); !os.IsNotExist(err) {
		t.Fatal("denied file present")
	}
}

func TestApprovalRealPromotionCommitFailure(t *testing.T) {
	b, r := reviewFixture(t)
	j := &promotionLog{commitErr: errFileEvidence}
	file := tools.ScratchFixtureFile{Path: "file", Mode: 0600, Data: []byte("installed")}
	tool, id, err := r.NewPromotionFixture(j, file)
	if err != nil {
		t.Fatal(err)
	}
	done := runReviewTools(t, r, []agent.Tool{tool}, scriptedToolCall("1", "promote_artifact", fmt.Sprintf(`{"id":%q,"path":"file"}`, id)))
	if !b.Decide("main", waitApproval(t, b)) {
		t.Fatal("approval failed")
	}
	result := <-done
	if data, err := os.ReadFile(filepath.Join(b.scope.Root, file.Path)); err != nil || !bytes.Equal(data, file.Data) || j.commits != 1 || j.aborts != 0 {
		t.Fatal("expected a landed create")
	}
	s := b.Snapshot()
	if len(result.ToolCalls) != 1 || !result.ToolCalls[0].IsError || len(s.Outcomes) != 1 || s.Outcomes[0].Execution != "indeterminate" {
		t.Fatalf("unconfirmed installation reported as %+v", s.Outcomes)
	}
}

func TestApprovalRealPromotionDestination(t *testing.T) {
	for _, tc := range []string{"replaced parent", "destination appeared", "became protected", "journal failure", "late collision"} {
		t.Run(tc, func(t *testing.T) {
			b, r := reviewFixture(t)
			root := b.scope.Root
			dir := filepath.Join(root, "out")
			if err := os.Mkdir(dir, 0700); err != nil {
				t.Fatal(err)
			}
			dest := filepath.Join(dir, "file")
			create := func() error { return os.WriteFile(dest, []byte("independent"), 0600) }
			j := &evidenceJournal{beforeWrite: func() error {
				if tc == "late collision" {
					return create()
				}
				return errFileEvidence
			}}
			tool, id, err := r.NewPromotionFixture(j, tools.ScratchFixtureFile{Path: "out/file", Mode: 0640, Data: []byte("reviewed")})
			if err != nil {
				t.Fatal(err)
			}
			done := runReviewTools(t, r, []agent.Tool{tool}, scriptedToolCall("1", "promote_artifact", fmt.Sprintf(`{"id":%q,"path":"out/file"}`, id)))
			a := waitApproval(t, b)
			switch tc {
			case "replaced parent":
				if err = os.Rename(dir, dir+"-moved"); err == nil {
					err = os.Mkdir(dir, 0700)
				}
			case "destination appeared":
				err = create()
			case "became protected":
				err = os.WriteFile(filepath.Join(root, "CLAUDE.md"), []byte("@out/file\n"), 0600)
			}
			if err != nil {
				t.Fatal(err)
			}
			late := tc == "journal failure" || tc == "late collision"
			if b.Decide("main", a) != late {
				t.Fatal("wrong decision after change")
			}
			result := <-done
			if len(result.ToolCalls) != 1 || result.ToolCalls[0].Invoked != late || !result.ToolCalls[0].IsError ||
				j.prepared != late || j.committed || j.recorded || j.aborted != (tc == "late collision") {
				t.Fatalf("unexpected result %+v, journal %+v", result.ToolCalls, j)
			}
			receipts := b.Snapshot().Outcomes
			if len(receipts) != 1 || late && (receipts[0].Outcome != "allowed" || receipts[0].Execution != "failed") || !late && receipts[0].Outcome != "unavailable" {
				t.Fatalf("wrong outcome %+v", receipts)
			}
			got, err := os.ReadFile(dest)
			if tc == "late collision" || tc == "destination appeared" {
				if err != nil || string(got) != "independent" {
					t.Fatal("replaced an existing file")
				}
			} else if !os.IsNotExist(err) {
				t.Fatal("unexpected installation")
			}
		})
	}
}

func TestApprovalRealPromotionRefusals(t *testing.T) {
	for name, raw := range map[string]string{
		"unknown id":       `{"id":"other","path":"a"}`,
		"missing":          `{"id":"ID","path":"missing"}`,
		"duplicate":        `{"id":"ID","path":"missing","path":"a"}`,
		"asserted preview": `{"id":"ID","path":"a","preview":"forged"}`,
		"binary":           `{"id":"ID","path":"binary"}`,
		"too many lines":   `{"id":"ID","path":"long"}`,
	} {
		t.Run(name, func(t *testing.T) {
			b, r := reviewFixture(t)
			j := new(promotionLog)
			tool, id, err := r.NewPromotionFixture(j,
				tools.ScratchFixtureFile{Path: "a", Mode: 0600, Data: []byte("abc")},
				tools.ScratchFixtureFile{Path: "binary", Mode: 0600, Data: []byte{0}},
				tools.ScratchFixtureFile{Path: "long", Mode: 0600, Data: bytes.Repeat([]byte("a\n"), approvalMaxLines)})
			if err != nil {
				t.Fatal(err)
			}
			done := runReviewTools(t, r, []agent.Tool{tool}, scriptedToolCall("1", "promote_artifact", strings.Replace(raw, "ID", id, 1)))
			limit := time.NewTimer(5 * time.Second)
			defer limit.Stop()
			for {
				select {
				case <-b.Changes():
					if b.Snapshot().Pending != nil {
						t.Fatal("prompt for unavailable selection")
					}
				case result := <-done:
					if len(result.ToolCalls) != 1 || result.ToolCalls[0].Invoked || !result.ToolCalls[0].IsError || len(j.prepared) != 0 {
						t.Fatal("invalid selection ran")
					}
					return
				case <-limit.C:
					t.Fatal("invalid selection blocked")
				}
			}
		})
	}
}
