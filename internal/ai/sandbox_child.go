//go:build (darwin && cgo) || linux

package ai

import (
	"context"
	"os"
)

func probeSandboxChild(ctx context.Context, run func(context.Context, string, string) int) (result string) {
	root, err := os.MkdirTemp("", "firn-sandbox-*")
	if err != nil {
		return "unknown"
	}
	defer func() {
		if os.Remove(root) != nil {
			result = "unknown"
		}
	}()
	return sandboxResultFromExit(run(ctx, SandboxProbeArg, root))
}

func sandboxResultFromExit(code int) string {
	idx := code - sandboxProbeExitBase
	if idx < 0 || idx >= len(sandboxProbeCodes) {
		return "unknown"
	}
	return sandboxProbeCodes[idx]
}
