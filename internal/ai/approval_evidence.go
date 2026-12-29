package ai

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/kstruzzieri/go-llm/agent"
	"github.com/kstruzzieri/go-llm/agent/tools"
)

const (
	approvalMaxBytes     = 64 << 10
	approvalMaxLines     = 400
	protectedFileWarning = "This file may control an agent or a tool, or its use could not be verified. Approval applies once."
)

var errFileEvidence = errors.New("complete file review unavailable")

// ApprovalEvidence is a display copy. Only the original tool and its private
// pending plan can apply a change. Never put this copy in the activity stream.
type ApprovalEvidence struct {
	Operation string            `json:"operation"`
	Path      string            `json:"path"`
	Diff      string            `json:"diff"`
	Warning   string            `json:"warning"`
	Detail    string            `json:"detail"`
	Promotion PromotionEvidence `json:"promotion,omitzero"`
}

// PromotionEvidence keeps each required fact separate across the bridge.
// All strings are ASCII. Parent is quoted like the destination path.
type PromotionEvidence struct {
	ID         string `json:"id"`
	Parent     string `json:"parent"`
	CreateOnly bool   `json:"createOnly"`
	Size       int64  `json:"size"`
	Mode       string `json:"mode"`
	Hash       string `json:"hash"`
	DiffBytes  int    `json:"diffBytes"`
}

func (p PromotionEvidence) valid(dest, diff string) bool {
	if len(p.ID) != 36 || !strings.HasPrefix(p.ID, "scr-") || len(p.Hash) != 64 || len(p.Mode) != 4 || p.Mode[0] != '0' {
		return false
	}
	_, idErr := hex.DecodeString(p.ID[4:])
	_, hashErr := hex.DecodeString(p.Hash)
	_, modeErr := strconv.ParseUint(p.Mode, 8, 9)
	return idErr == nil && hashErr == nil && modeErr == nil && p.CreateOnly && p.Parent == strconv.QuoteToASCII(path.Dir(dest)) &&
		p.Size >= 0 && p.Size <= approvalMaxBytes && p.DiffBytes == len(diff)
}

// valid runs again after the broker adds any risk warning. Count every
// nonempty field and the complete JSON encoding, including HTML escaping.
func (e ApprovalEvidence) valid() bool {
	switch e.Operation {
	case "create", "overwrite", "edit", "promote":
	default:
		return false
	}
	if e.Detail == "" || e.Diff == "" || len(e.Path) > approvalMaxBytes {
		return false
	}
	path, err := strconv.Unquote(e.Path)
	if err != nil || !approvalPath(path) || strconv.QuoteToASCII(path) != e.Path {
		return false
	}
	if e.Operation == "promote" {
		if !e.Promotion.valid(path, e.Diff) {
			return false
		}
	} else if e.Promotion != (PromotionEvidence{}) {
		return false
	}
	lines := 0
	for _, s := range []string{e.Operation, e.Path, e.Detail, e.Diff, e.Warning} {
		if s == "" {
			continue
		}
		if len(s) > approvalMaxBytes {
			return false
		}
		lines++
		for i := range len(s) {
			if s[i] == '\n' {
				lines++
			} else if s[i] < ' ' || s[i] > '~' {
				return false
			}
		}
	}
	if lines > approvalMaxLines || strings.Contains(e.Detail, "\n") || !e.validDiff() {
		return false
	}
	wire, err := json.Marshal(e)
	return err == nil && len(wire) <= approvalMaxBytes
}

// Check display framing only. The bytes authorized for mutation come from
// the pinned plan and are checked independently by reviewJournal.Prepare.
func (e ApprovalEvidence) validDiff() bool {
	hunks := e.Operation == "edit" || e.Operation == "overwrite"
	var oldLeft, newLeft, oldEnd, newEnd int
	var header, changed, oldDone, newDone bool
	for row := range strings.SplitSeq(e.Diff, "\n") {
		if hunks && strings.HasPrefix(row, "@@") {
			if oldLeft != 0 || newLeft != 0 || header && !changed || oldDone || newDone {
				return false
			}
			var a, b int
			if _, err := fmt.Sscanf(row, "@@ -%d,%d +%d,%d @@", &a, &oldLeft, &b, &newLeft); err != nil ||
				row != fmt.Sprintf("@@ -%d,%d +%d,%d @@", a, oldLeft, b, newLeft) ||
				a < 0 || b < 0 || a > approvalMaxBytes || b > approvalMaxBytes ||
				oldLeft < 0 || newLeft < 0 || oldLeft > approvalMaxLines || newLeft > approvalMaxLines {
				return false
			}
			if oldLeft > 0 {
				a--
			}
			if newLeft > 0 {
				b--
			}
			if a < oldEnd || a-oldEnd != b-newEnd {
				return false
			}
			oldEnd, newEnd = a+oldLeft, b+newLeft
			header, changed = true, false
			continue
		}
		if len(row) < 4 || row[1] != ' ' || (row[0] != ' ' && row[0] != '-' && row[0] != '+') ||
			hunks && !header || !hunks && row[0] != '+' {
			return false
		}
		line, err := strconv.Unquote(row[2:])
		if err != nil || !utf8.ValidString(line) || strings.ContainsRune(line, 0) || strconv.QuoteToASCII(line) != row[2:] ||
			strings.Contains(strings.TrimSuffix(line, "\n"), "\n") || line == "" && (hunks || row != e.Diff) {
			return false
		}
		last := !strings.HasSuffix(line, "\n")
		if row[0] != '+' {
			if oldDone || oldLeft == 0 {
				return false
			}
			oldLeft--
			oldDone = last
		}
		if row[0] != '-' {
			if newDone {
				return false
			}
			if hunks {
				if newLeft == 0 {
					return false
				}
				newLeft--
			}
			newDone = last
		}
		changed = changed || row[0] != ' '
	}
	return changed && oldLeft == 0 && newLeft == 0
}

type filePlan struct {
	tool     agent.Tool
	scope    string // go-llm's opaque per-dispatch token
	landed   *bool  // set synchronously when installation reaches journal commit
	plan     agent.ToolPlan
	evidence ApprovalEvidence
	valid    func() bool
}

func approvalPath(path string) bool {
	return path != "." && fs.ValidPath(path) && filepath.IsLocal(path) &&
		filepath.ToSlash(path) == path && !strings.ContainsRune(path, 0)
}

// The pin decodes into structs. Reject duplicate, unknown, case-folded,
// missing and non-string fields before that decoder can conflate them.
func decodeFileArguments(raw json.RawMessage) (map[string]string, bool) {
	if len(raw) > 6*approvalMaxBytes || !utf8.Valid(raw) || !json.Valid(raw) {
		return nil, false
	}
	d := json.NewDecoder(bytes.NewReader(raw))
	if token, err := d.Token(); err != nil || token != json.Delim('{') {
		return nil, false
	}
	args := make(map[string]string, 3)
	for d.More() {
		k, err := d.Token()
		key, ok := k.(string)
		if _, seen := args[key]; err != nil || !ok || seen || len(args) == 3 {
			return nil, false
		}
		v, err := d.Token()
		value, ok := v.(string)
		// json replaces unpaired UTF-16 surrogates with the replacement rune.
		if err != nil || !ok || len(value) > approvalMaxBytes || strings.ContainsRune(value, utf8.RuneError) {
			return nil, false
		}
		args[key] = value
	}
	return args, approvalPath(args["path"])
}

func fileArguments(name string, raw json.RawMessage) (map[string]string, bool) {
	args, ok := decodeFileArguments(raw)
	if !ok {
		return nil, false
	}
	switch name {
	case "write_file":
		_, ok := args["content"]
		return args, len(args) == 2 && ok
	case "edit_file":
		_, ok := args["new_string"]
		return args, len(args) == 3 && args["old_string"] != "" && ok
	default:
		// Only the tagged test fixture exposes a pending promotion.
		// Model arguments and previews cannot attest to a capture.
		return nil, false
	}
}

type approvalTarget struct {
	parent fs.FileInfo
	file   fs.FileInfo // nil means a create
	hash   string
}

// Check the write guard even for edits. The library rechecks the guard and
// content precondition at installation. Pin the parent and leaf for review
// too, so replacing an object with identical bytes invalidates the decision.
func inspectApprovalTarget(ws *tools.Workspace, root, path string) (approvalTarget, bool) {
	var target approvalTarget
	if ws == nil || !approvalPath(path) || ws.VerifyRoot() != nil {
		return target, false
	}
	canonical, err := ws.CanonicalPathForUndo(path)
	if err != nil || canonical != path {
		return target, false
	}
	dir, err := os.OpenRoot(root)
	if err != nil {
		return target, false
	}
	defer func() { _ = dir.Close() }()
	target.parent, err = dir.Lstat(filepath.Dir(path))
	if err != nil || !target.parent.IsDir() {
		return target, false
	}
	target.file, err = dir.Lstat(path)
	if errors.Is(err, fs.ErrNotExist) {
		return target, true
	}
	if err != nil || !target.file.Mode().IsRegular() || target.file.Size() > approvalMaxBytes {
		return target, false
	}
	// Use the pin's read guard and no-follow traversal before opening a
	// limited reader. HashFileWithMode streams without retaining the file.
	hash, mode, err := ws.HashFileWithMode(path)
	target.hash = hash
	return target, err == nil && mode == target.file.Mode()
}

func (t approvalTarget) matches(other approvalTarget) bool {
	if !os.SameFile(t.parent, other.parent) || t.parent.Mode() != other.parent.Mode() {
		return false
	}
	if t.file == nil || other.file == nil {
		return t.file == nil && other.file == nil
	}
	return os.SameFile(t.file, other.file) && t.file.Mode() == other.file.Mode() &&
		t.file.ModTime().Equal(other.file.ModTime()) && t.hash == other.hash
}

func (t approvalTarget) read(root, path string) ([]byte, bool) {
	if t.file == nil {
		return nil, true
	}
	f, err := os.OpenInRoot(root, path)
	if err != nil {
		return nil, false
	}
	defer func() { _ = f.Close() }()
	info, err := f.Stat()
	if err != nil || !os.SameFile(t.file, info) {
		return nil, false
	}
	data, err := io.ReadAll(io.LimitReader(f, approvalMaxBytes+1))
	return data, err == nil && int64(len(data)) == t.file.Size() && tools.ContentHash(data) == t.hash &&
		utf8.Valid(data) && !bytes.Contains(data, []byte{0})
}

func planFile(ctx context.Context, ws *tools.Workspace, root string, journal tools.Journal, name string, raw json.RawMessage) (*filePlan, error) {
	args, ok := fileArguments(name, raw)
	if !ok || ctx.Err() != nil {
		return nil, errFileEvidence
	}
	path := args["path"]
	target, ok := inspectApprovalTarget(ws, root, path)
	if !ok {
		return nil, errFileEvidence
	}
	before, ok := target.read(root, path)
	if !ok {
		return nil, errFileEvidence
	}
	var tool interface {
		agent.Tool
		agent.PlanningTool
	}
	guard := &reviewJournal{next: journal, path: path, target: target}
	operation := "create"
	after := []byte(args["content"])
	if name == "edit_file" {
		old := []byte(args["old_string"])
		first := bytes.Index(before, old)
		if first < 0 || bytes.Contains(before[first+1:], old) {
			return nil, errFileEvidence
		}
		operation = "edit"
		after = bytes.Replace(before, old, []byte(args["new_string"]), 1)
		tool = tools.NewEditFile(ws, guard)
	} else {
		if target.file != nil {
			operation = "overwrite"
		}
		tool = tools.NewWriteFile(ws, guard)
	}
	if len(after) > approvalMaxBytes || bytes.Contains(after, []byte{0}) {
		return nil, errFileEvidence
	}
	guard.afterHash = tools.ContentHash(after)
	plan, err := tool.Plan(ctx, raw)
	if err != nil {
		return nil, errFileEvidence
	}
	// The display preview omits final-newline changes and can contain
	// unescaped text. Only pass the structured effect and key to dispatch.
	plan.Preview = ""
	evidence := fileEvidence(operation, path, before, after)
	if plan.ApprovalKey == "" {
		evidence.Warning = protectedFileWarning
	}
	valid := func() bool {
		if ctx.Err() != nil {
			return false
		}
		current, ok := inspectApprovalTarget(ws, root, path)
		if !ok || !target.matches(current) {
			return false
		}
		if plan.ApprovalKey != "" && ws.CheckHarnessPromotion(ctx, []string{path}) != nil {
			return false
		}
		return ctx.Err() == nil
	}
	if !evidence.valid() || !valid() {
		return nil, errFileEvidence
	}
	return &filePlan{tool: tool, plan: plan, evidence: evidence, valid: valid, landed: &guard.landed}, nil
}

// Each quoted line includes its original terminator. A literal backslash-n
// and a newline are distinct, as are an empty file and one blank line.
func fileEvidence(operation, path string, before, after []byte) ApprovalEvidence {
	var diff string
	if operation == "edit" || operation == "overwrite" {
		diff = approvalDiff(before, after)
	} else {
		var rows []string
		for line := range strings.SplitAfterSeq(string(after), "\n") {
			if line == "" && len(after) > 0 {
				break
			}
			rows = append(rows, "+ "+strconv.QuoteToASCII(line))
		}
		diff = strings.Join(rows, "\n")
	}
	consequence := "no final newline"
	switch {
	case len(after) == 0:
		consequence = "empty file"
	case bytes.HasSuffix(after, []byte("\r\n")):
		consequence = "ends with CRLF"
	case bytes.HasSuffix(after, []byte("\n")):
		consequence = "ends with LF"
	}
	unit := "bytes"
	if len(after) == 1 {
		unit = "byte"
	}
	return ApprovalEvidence{
		Operation: operation, Path: strconv.QuoteToASCII(path), Diff: diff,
		Detail: fmt.Sprintf("Result is %d %s (%s).", len(after), unit, consequence),
	}
}

// Prepare is the last point at which the pin exposes the exact structured
// mutation before installing it. Compare it even if no journal was supplied.
// This closes a change-and-restore race between our snapshot and tool.Plan.
type reviewJournal struct {
	next      tools.Journal
	path      string
	target    approvalTarget
	afterHash string
	landed    bool
}

func (j *reviewJournal) Prepare(r tools.MutationRecord) (tools.PreparedMutation, error) {
	if r.Path != j.path || r.Existed != (j.target.file != nil) || r.AfterHash != j.afterHash ||
		r.TrackedMode || r.Existed && tools.ContentHash(r.PriorContent) != j.target.hash {
		return nil, errFileEvidence
	}
	if next, ok := j.next.(tools.PreparingJournal); ok {
		intent, err := next.Prepare(r)
		if err != nil || intent == nil {
			return intent, err
		}
		return &reviewIntent{intent, &j.landed}, nil
	}
	return nil, nil
}

func (j *reviewJournal) Record(r tools.MutationRecord) {
	if j.next != nil {
		j.next.Record(r)
	}
}

// The library calls Commit only after installation. Preserve that fact
// when a journal commit or subsequent verification reports an error.
type reviewIntent struct {
	tools.PreparedMutation
	landed *bool
}

func (p *reviewIntent) Commit() error {
	*p.landed = true
	return p.PreparedMutation.Commit()
}
