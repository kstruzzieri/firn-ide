package main

import (
	"firn/internal/ai"
	"github.com/kstruzzieri/go-llm/agent"
)

func reviewScript(r *ai.ApprovalRun) (*fixtureScript, []agent.Tool, error) {
	script := new(fixtureScript)
	for _, path := range []string{"draft.txt", "notes.txt", "AGENTS.md", "last.txt"} {
		script.add("write_file", map[string]string{"path": path, "content": "First line\nFinal line\n"})
	}
	return script, r.FileTools(nil), nil
}
