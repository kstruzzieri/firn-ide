//go:build (!darwin || !cgo) && !linux

package ai

import (
	"context"
	"runtime"
)

func checkNativeSandbox(context.Context) string {
	// Only the cgo build can isolate the Seatbelt probe from the GUI, and no
	// other host here has a native policy to construct.
	if _, code := nativeSandbox(runtime.GOOS); code != "" {
		return code
	}
	return "unknown"
}

func prepareSandboxProbeProcess() {}
