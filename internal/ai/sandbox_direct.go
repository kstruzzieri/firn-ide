//go:build !darwin || !cgo

package ai

import (
	"context"
	"runtime"
)

func checkNativeSandbox(ctx context.Context) string {
	if runtime.GOOS == "darwin" {
		// Only the cgo build can isolate the Seatbelt probe from the GUI.
		return "unknown"
	}
	return probeSandbox(ctx, runtime.GOOS, constructSandbox)
}
