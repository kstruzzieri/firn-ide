package ai

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"github.com/kstruzzieri/go-llm/agent/tools"
)

func evidenceWorkspace(t *testing.T) (*tools.Workspace, string) {
	t.Helper()
	root := canonicalTempDir(t)
	ws, err := tools.NewWorkspace(root)
	if err != nil {
		t.Fatal(err)
	}
	ws.SetScopeGuard(func(path string, write bool) error {
		if path == "private" || write && path == "read-only" {
			return errors.New("out of scope")
		}
		return nil
	})
	return ws, root
}

func TestApprovalEvidenceRejectsAmbiguousPlans(t *testing.T) {
	ws, root := evidenceWorkspace(t)
	for name, body := range map[string][]byte{
		"file": []byte("aaa"), "read-only": []byte("a"), "invalid": {0xff},
		"binary": {0}, "large": []byte(strings.Repeat("a", approvalMaxBytes+1)),
	} {
		if err := os.WriteFile(filepath.Join(root, name), body, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	for _, raw := range []string{
		`{"path":"a","path":"b","content":"x"}`,
		`{"path":"a","\u0070ath":"b","content":"x"}`,
		`{"path":"a","content":"x","Content":"y"}`,
		`{"path":"a","content":null}`,
		`{"path":"a","content":"x","extra":true}`,
		`{"path":"a"}`,
		`{"path":"a","content":"x"}{}`,
		`{"path":"a","content":"\ud800"}`,
		`{"path":"a","content":"\u0000"}`,
		`{"path":"../a","content":"x"}`,
		`{"path":"dir/../a","content":"x"}`,
		`{"path":"./a","content":"x"}`,
		`{"path":"missing/file","content":"x"}`,
		`{"path":"private","content":"x"}`,
		`{"path":"read-only","content":"x"}`,
		`{"path":"invalid","content":"x"}`,
		`{"path":"binary","content":"x"}`,
		`{"path":"large","content":"x"}`,
		`{"path":"a","content":"` + strings.Repeat("<", 12000) + `"}`,
		`{"path":"a","content":"` + strings.Repeat(`\n`, 401) + `"}`,
		`{"path":"file","old_string":"aa","new_string":"x"}`,
		`{"path":"file","old_string":"aaa"}`,
		`{"path":"file","old_string":"aaa","new_string":"x","new_string":"y"}`,
		`{"path":"read-only","old_string":"a","new_string":"x"}`,
	} {
		name := "write_file"
		if strings.Contains(raw, "old_string") {
			name = "edit_file"
		}
		p, err := planFile(t.Context(), ws, root, nil, name, []byte(raw))
		if p != nil || !errors.Is(err, errFileEvidence) {
			t.Errorf("admitted %.80s", raw)
		}
	}
}

func TestApprovalEvidenceExactLimits(t *testing.T) {
	e := fileEvidence("create", "f", nil, []byte(strings.Repeat("a\n", approvalMaxLines-3)))
	if !e.valid() {
		t.Fatal("400 lines must fit")
	}
	e.Warning = "Additional warning"
	if e.valid() {
		t.Fatal("warning exceeded total line budget")
	}
	e = fileEvidence("create", "f", nil, []byte("<&>"))
	wire, err := json.Marshal(e)
	if err != nil {
		t.Fatal(err)
	}
	e.Warning = strings.Repeat("x", approvalMaxBytes-len(wire))
	if !e.valid() {
		t.Fatal("exact encoded byte limit must fit")
	}
	e.Warning += "x"
	if e.valid() {
		t.Fatal("accepted an oversized encoded review")
	}
}

func TestApprovalEvidenceQuotedUntrustedText(t *testing.T) {
	const path = "name\n\u202E.go"
	const content = "\x1b]8;;https://example.invalid\a\u200D\u2066\n+ forged\n\\n\n<img src=x>\r"
	e := fileEvidence("create", path, nil, []byte(content))
	if !e.valid() || e.Path != `"name\n\u202e.go"` {
		t.Fatalf("path %q", e.Path)
	}
	var text strings.Builder
	for line := range strings.SplitSeq(e.Diff, "\n") {
		s, err := strconv.Unquote(strings.TrimPrefix(line, "+ "))
		if err != nil || !strings.HasPrefix(line, "+ ") {
			t.Fatalf("invalid literal line %q", line)
		}
		text.WriteString(s)
	}
	if text.String() != content {
		t.Fatalf("lost content in %q", e.Diff)
	}
	for _, unsafe := range []string{"\r", "\t", "\x1b", "\u200D", "\u202e"} {
		e.Warning = unsafe
		if e.valid() {
			t.Errorf("accepted raw %q", unsafe)
		}
	}
	e.Warning = ""
	for _, malformed := range []string{
		"+ bare", `+ "missing`, `- "unexpected"`, `+ "\x00"`, `+ "one\ntwo"`,
		"+ \"one\"\n+ \"two\"", "+ \"new\"\n- \"old\"", "+ \"new\"\n",
	} {
		e.Diff = malformed
		if e.valid() {
			t.Errorf("accepted malformed diff %q", malformed)
		}
	}
}

func TestApprovalEvidenceStaleOrCanceled(t *testing.T) {
	ws, root := evidenceWorkspace(t)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	raw := []byte(`{"path":"file","content":"next"}`)
	plan := func() *filePlan {
		t.Helper()
		p, err := planFile(ctx, ws, root, nil, "write_file", raw)
		if err != nil || !p.valid() {
			t.Fatalf("missing current plan, err %v", err)
		}
		return p
	}
	p := plan()
	file := filepath.Join(root, "file")
	if err := os.WriteFile(file, []byte("prior"), 0o600); err != nil {
		t.Fatal(err)
	}
	if p.valid() {
		t.Fatal("new destination appeared")
	}
	p = plan()
	if err := os.Rename(file, file+"-old"); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(file, []byte("prior"), 0o600); err != nil {
		t.Fatal(err)
	}
	if p.valid() {
		t.Fatal("replacement has same bytes but new identity")
	}
	p = plan()
	cancel()
	if p.valid() {
		t.Fatal("canceled plan remained current")
	}
	result, err := p.tool.Invoke(ctx, raw)
	if err == nil && !result.IsError {
		t.Fatal("pin applied a canceled plan")
	}
	if got, err := os.ReadFile(file); err != nil || string(got) != "prior" {
		t.Fatalf("unexpected change %q, error %v", got, err)
	}
}

func TestApprovalEvidenceHarnessEligibility(t *testing.T) {
	ws, root := evidenceWorkspace(t)
	if err := os.WriteFile(filepath.Join(root, "ordinary.txt"), []byte("prior"), 0o600); err != nil {
		t.Fatal(err)
	}
	raw := []byte(`{"path":"ordinary.txt","content":"next"}`)
	p, err := planFile(t.Context(), ws, root, nil, "write_file", raw)
	if err != nil || p.plan.ApprovalKey != tools.WriteClassApprovalKey || p.evidence.Warning != "" {
		t.Fatalf("expected an eligible plan, err %v", err)
	}
	if err := os.WriteFile(filepath.Join(root, "CLAUDE.md"), []byte("@ordinary.txt\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if p.valid() {
		t.Fatal("new harness reference must invalidate existing eligibility")
	}
	p, err = planFile(t.Context(), ws, root, nil, "write_file", raw)
	if err != nil || p.plan.ApprovalKey != "" || p.evidence.Warning == "" || !p.valid() {
		t.Fatalf("expected a fresh one-time warning, err %v", err)
	}
}

type evidenceJournal struct {
	prepared, committed, aborted, recorded bool
	beforeWrite                            func() error
}

func (j *evidenceJournal) Record(tools.MutationRecord) { j.recorded = true }
func (j *evidenceJournal) Prepare(tools.MutationRecord) (tools.PreparedMutation, error) {
	j.prepared = true
	return j, j.beforeWrite()
}
func (j *evidenceJournal) Commit() error { j.committed = true; return nil }
func (j *evidenceJournal) Abort() error  { j.aborted = true; return nil }

func TestApprovalEvidenceMutationBoundary(t *testing.T) {
	ws, root := evidenceWorkspace(t)
	ctx := t.Context()
	path := filepath.Join(root, "file")
	raw := []byte(`{"path":"file","content":"next"}`)
	if err := os.WriteFile(path, []byte("prior"), 0o600); err != nil {
		t.Fatal(err)
	}
	target, ok := inspectApprovalTarget(ws, root, "file")
	if !ok {
		t.Fatal("missing initial file")
	}
	// If a race during Plan captured a different record than the one
	// reviewed, it must not reach the durable journal or filesystem.
	j := &evidenceJournal{beforeWrite: func() error {
		return os.WriteFile(path, []byte("external"), 0o600)
	}}
	mismatch := &reviewJournal{next: j, target: target, path: "file", afterHash: tools.ContentHash([]byte("other"))}
	tool := tools.NewWriteFile(ws, mismatch)
	if _, err := tool.Plan(ctx, raw); err != nil {
		t.Fatal(err)
	}
	if result, err := tool.Invoke(ctx, raw); err != nil || !result.IsError || j.prepared {
		t.Fatalf("wrong mutation passed review, result %+v, err %v", result, err)
	}
	if got, err := os.ReadFile(path); err != nil || string(got) != "prior" {
		t.Fatalf("unexpected write %q, error %v", got, err)
	}
	// The real journal and the pin's conditional install still run. An
	// external write during Prepare wins and aborts the intent.
	p, err := planFile(ctx, ws, root, j, "write_file", raw)
	if err != nil {
		t.Fatal(err)
	}
	result, err := p.tool.Invoke(ctx, raw)
	if err != nil || !result.IsError || !j.prepared || j.committed || j.recorded || !j.aborted {
		t.Fatalf("journal %+v, result %+v, err %v", j, result, err)
	}
	if got, err := os.ReadFile(path); err != nil || string(got) != "external" {
		t.Fatalf("external write lost %q, error %v", got, err)
	}
}

func TestApprovalEvidenceFileChanges(t *testing.T) {
	for _, tc := range []struct {
		name, tool, args, prior, output, diff, detail string
	}{
		{"create", "write_file", `{"path":"file","content":"one\ntwo"}`, "", "one\ntwo", "+ \"one\\n\"\n+ \"two\"", "no final newline"},
		{"create", "write_file", `{"path":"file","content":""}`, "", "", `+ ""`, "empty file"},
		{"overwrite", "write_file", `{"path":"file","content":""}`, "a", "", "- \"a\"\n+ \"\"", "empty file"},
		{"overwrite", "write_file", `{"path":"file","content":"a\n"}`, "a", "a\n", "- \"a\"\n+ \"a\\n\"", "ends with LF"},
		{"edit", "edit_file", `{"path":"file","old_string":"\n","new_string":""}`, "a\n", "a", "- \"a\\n\"\n+ \"a\"", "no final newline"},
		{"edit", "edit_file", `{"path":"file","old_string":"a","new_string":"b"}`, "a\r\n", "b\r\n", "- \"a\\r\\n\"\n+ \"b\\r\\n\"", "ends with CRLF"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ws, root := evidenceWorkspace(t)
			path := filepath.Join(root, "file")
			if tc.name != "create" {
				if err := os.WriteFile(path, []byte(tc.prior), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			p, err := planFile(t.Context(), ws, root, nil, tc.tool, json.RawMessage(tc.args))
			if err != nil {
				t.Fatal(err)
			}
			if !p.valid() || !p.evidence.valid() || p.evidence.Operation != tc.name ||
				p.evidence.Path != `"file"` || p.evidence.Diff != tc.diff || !strings.Contains(p.evidence.Detail, tc.detail) {
				t.Fatalf("wrong review %+v", p.evidence)
			}
			result, err := p.tool.Invoke(t.Context(), json.RawMessage(tc.args))
			if err != nil || result.IsError {
				t.Fatalf("invoke returned %+v, %v", result, err)
			}
			if got, err := os.ReadFile(path); err != nil || string(got) != tc.output {
				t.Fatalf("file %q, error %v", got, err)
			}
		})
	}
}
