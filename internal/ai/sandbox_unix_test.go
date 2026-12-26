//go:build (darwin && cgo) || linux

package ai

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"runtime"
	"slices"
	"testing"

	agenttools "github.com/kstruzzieri/go-llm/agent/tools"
	"github.com/kstruzzieri/go-llm/golem"
	"golang.org/x/sys/unix"
)

func verifyCleanProbeChild() {
	if os.Getenv("FIRN_PROBE_PARENT") != "" || os.Getenv("GO_LLM_CONFIG") != "" {
		os.Exit(2)
	}
	prepareSandboxProbeProcess()
	if _, err := unix.FcntlInt(128, unix.F_GETFD, 0); !errors.Is(err, unix.EBADF) {
		os.Exit(3)
	}
}

// Give the parent a descriptor like the ones WebKit/GTK can hold. The helper
// must construct real golem.New cleanly without mutating the editor or
// inheriting its environment or descriptors.
func TestSandboxProbeCleanChild(t *testing.T) {
	t.Setenv("FIRN_PROBE_PARENT", "editor")
	t.Setenv("GO_LLM_CONFIG", "private")
	fd, err := unix.FcntlInt(os.Stderr.Fd(), unix.F_DUPFD, 128)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = unix.Close(fd) }()
	if fd != 128 {
		t.Skip("descriptor 128 already in use")
	}

	got := checkNativeSandbox(t.Context())
	var allowed []string
	switch runtime.GOOS {
	case "darwin":
		allowed = []string{"seatbelt", "seatbelt-failed"}
	case "linux":
		allowed = []string{"bwrap", "missing-bwrap", "namespace-check-failed", "bwrap-failed"}
	}
	if !slices.Contains(allowed, got) {
		t.Errorf("checkNativeSandbox() = %q, want one of %v", got, allowed)
	}
	if flags, err := unix.FcntlInt(uintptr(fd), unix.F_GETFD, 0); err != nil || flags != 0 {
		t.Errorf("parent descriptor after probe = %d, %v, want unchanged", flags, err)
	}
}

func TestSandboxProbeSignalKilledExitErrorIsNotNamespaceFailure(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	cmd := exec.CommandContext(ctx, "/bin/sleep", "10")
	if err := cmd.Start(); err != nil {
		t.Skipf("sleep unavailable: %v", err)
	}
	cancel()
	waitErr := cmd.Wait()
	var exit *exec.ExitError
	if !errors.As(waitErr, &exit) || exit.Exited() {
		t.Fatalf("killed process error = %v, want non-exited *exec.ExitError", waitErr)
	}
	got := probeSandbox(t.Context(), "linux", func(context.Context, golem.Options) error {
		return fmt.Errorf("probe killed: %w: %w", agenttools.ErrSandboxPolicy, waitErr)
	})
	if got != "bwrap-failed" {
		t.Errorf("probeSandbox(killed bwrap) = %q, want bwrap-failed", got)
	}
	for _, code := range sandboxProbeCodes {
		if roundTrip := sandboxResultFromExit(sandboxExitCode(code)); roundTrip != code {
			t.Errorf("sandboxResultFromExit(sandboxExitCode(%q)) = %q", code, roundTrip)
		}
	}
	if got := sandboxResultFromExit(0); got != "unknown" {
		t.Errorf("sandboxResultFromExit(0) = %q, want unknown", got)
	}
}
