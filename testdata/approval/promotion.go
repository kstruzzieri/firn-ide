//go:build go_llm_scratch_test && (darwin || linux)

package main

import (
	"log"

	"firn/internal/ai"
	"github.com/kstruzzieri/go-llm/agent"
	"github.com/kstruzzieri/go-llm/agent/tools"
)

// The first write offers a chat grant. Each subsequent call must still
// pause for its own review. Both files belong to the same capture.
func reviewScript(r *ai.ApprovalRun) (*fixtureScript, []agent.Tool, error) {
	files := []tools.ScratchFixtureFile{
		{Path: "alpha.txt", Mode: 0640, Data: []byte("Alpha\r\nFinal line")},
		{Path: "beta.txt", Mode: 0600, Data: []byte("Beta\nLast line\n")},
	}
	tool, id, err := r.NewPromotionFixture(fixtureJournal{}, files...)
	if err != nil {
		return nil, nil, err
	}
	script := new(fixtureScript)
	script.add("write_file", map[string]string{"path": "draft.txt", "content": "Ordinary write\n"})
	for _, file := range files {
		script.add("promote_artifact", map[string]string{"id": id, "path": file.Path})
	}
	return script, append(r.FileTools(nil), tool), nil
}

// Record only test metadata. The isolated workspace and this intent log
// are disposable. The library owns installation and verification.
type fixtureJournal struct{}
type fixtureIntent struct{ path string }

func (fixtureJournal) Record(tools.MutationRecord) { panic("missing preparation") }
func (fixtureJournal) Prepare(rec tools.MutationRecord) (tools.PreparedMutation, error) {
	log.Printf("prepare create %q mode=%04o hash=%s", rec.Path, rec.AfterMode, rec.AfterHash)
	return fixtureIntent{rec.Path}, nil
}
func (p fixtureIntent) Commit() error { log.Printf("commit %q", p.path); return nil }
func (p fixtureIntent) Abort() error  { log.Printf("abort %q", p.path); return nil }
