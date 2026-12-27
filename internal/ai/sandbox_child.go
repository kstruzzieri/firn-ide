//go:build (darwin && cgo) || linux

package ai

import (
	"context"
	"io"
	"log"
	"os"
	"path/filepath"
)

// The disposable workspace is the helper's root, its temporary folder and the
// one place it can leave a diagnostic. A workspace that cannot be made or
// released is a temporary-folder problem the user can fix, so it gets its own
// code. Every other failure is logged here with the helper's cause.
func probeSandboxChild(ctx context.Context, run func(context.Context, string, string) int) string {
	root, err := os.MkdirTemp("", sandboxWorkspacePrefix+"*")
	if err != nil {
		log.Printf("ai: golem sandbox probe: temp-unavailable: %v", err)
		return "temp-unavailable"
	}
	code := run(ctx, SandboxProbeArg, root)
	result := sandboxResultFromExit(code)
	cause := takeSandboxDiagnostic(root)
	if err := os.Remove(root); err != nil {
		log.Printf("ai: golem sandbox probe: temp-unavailable: %v", err)
		return "temp-unavailable"
	}
	if result != "seatbelt" && result != "bwrap" {
		log.Printf("ai: golem sandbox probe: %s (helper exit %d): %q", result, code, cause)
	}
	return result
}

func takeSandboxDiagnostic(root string) string {
	path := filepath.Join(root, sandboxDiagnosticFile)
	f, err := os.Open(path)
	if err != nil {
		return ""
	}
	cause, _ := io.ReadAll(io.LimitReader(f, sandboxDiagnosticLimit))
	_ = f.Close()
	_ = os.Remove(path)
	return string(cause)
}

func sandboxResultFromExit(code int) string {
	idx := code - sandboxProbeExitBase
	if idx < 0 || idx >= len(sandboxProbeCodes) {
		return "unknown"
	}
	return sandboxProbeCodes[idx]
}
