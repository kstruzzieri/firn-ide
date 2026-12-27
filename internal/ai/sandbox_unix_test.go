//go:build (darwin && cgo) || linux

package ai

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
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
	got, _ := probeSandboxAt(t.Context(), "linux", t.TempDir(), func(context.Context, golem.Options) error {
		return fmt.Errorf("probe killed: %w: %w", agenttools.ErrSandboxPolicy, waitErr)
	})
	if got != "bwrap-failed" {
		t.Errorf("probeSandboxAt(killed bwrap) = %q, want bwrap-failed", got)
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

// exitedBwrap is the error a bwrap that ran and refused leaves behind.
func exitedBwrap(t *testing.T) error {
	t.Helper()
	err := exec.Command("/bin/sh", "-c", "exit 3").Run()
	var exit *exec.ExitError
	if !errors.As(err, &exit) || !exit.Exited() {
		t.Skipf("sh unavailable: %v", err)
	}
	return err
}

func captureHostLog(t *testing.T) *bytes.Buffer {
	t.Helper()
	var logs bytes.Buffer
	previous := log.Writer()
	log.SetOutput(&logs)
	t.Cleanup(func() { log.SetOutput(previous) })
	return &logs
}

func TestSandboxProbeExitedBwrapIsANamespaceFailure(t *testing.T) {
	refused := exitedBwrap(t)
	got, _ := probeSandboxAt(t.Context(), "linux", t.TempDir(), func(context.Context, golem.Options) error {
		return fmt.Errorf("probe refused: %w: %w", agenttools.ErrSandboxPolicy, refused)
	})
	if got != "namespace-check-failed" {
		t.Errorf("probeSandboxAt(exited bwrap) = %q, want namespace-check-failed", got)
	}
}

// The helper has no stdio, so its exit code alone would leave the host log
// empty. The cause crosses in the disposable workspace and is logged once,
// bounded, on one line whatever bwrap printed.
func TestSandboxProbeChildLogsTheHelperCauseOnOneBoundedLine(t *testing.T) {
	logs := captureHostLog(t)
	refused := exitedBwrap(t)
	var root string
	got := probeSandboxChild(t.Context(), func(_ context.Context, arg, dir string) int {
		root = dir
		if fi, err := os.Stat(dir); arg != SandboxProbeArg || err != nil || !fi.IsDir() {
			t.Errorf("helper started with %q in %q (%v), want the probe flag and a workspace", arg, dir, err)
		}
		// The helper's own entry point, run here against the parent's workspace.
		return sandboxProbeExit("linux", dir, func(context.Context, golem.Options) error {
			return fmt.Errorf("bwrap said no\nto namespaces %s: %w: %w", strings.Repeat("x", 10000), agenttools.ErrSandboxPolicy, refused)
		})
	})
	if got != "namespace-check-failed" {
		t.Errorf("probeSandboxChild(refusing bwrap) = %q, want namespace-check-failed", got)
	}
	if _, err := os.Stat(root); !os.IsNotExist(err) {
		t.Errorf("probe workspace after the check: %v, want it removed", err)
	}
	out := logs.String()
	if !strings.Contains(out, "namespace-check-failed") || !strings.Contains(out, "bwrap said no") ||
		strings.Count(out, "\n") != 1 || len(out) > 4096 {
		t.Errorf("host log = %d bytes %.200q, want one bounded line naming the result and the helper's cause", len(out), out)
	}
}

func TestSandboxProbeChildStaysQuietOnSuccess(t *testing.T) {
	logs := captureHostLog(t)
	got := probeSandboxChild(t.Context(), func(_ context.Context, _, dir string) int {
		return sandboxProbeExit("linux", dir, func(context.Context, golem.Options) error { return nil })
	})
	if got != "bwrap" || logs.Len() != 0 {
		t.Errorf("probeSandboxChild(working bwrap) = %q with log %q, want bwrap and no log line", got, logs.String())
	}
}

// Run by hand, the private flag gets the shared temporary folder as its
// workspace. A failure there must not leave a file behind.
func TestSandboxProbeHelperWritesOnlyIntoADisposableWorkspace(t *testing.T) {
	dir := t.TempDir()
	code := sandboxProbeExit("linux", dir, func(context.Context, golem.Options) error {
		return agenttools.ErrSandboxPolicy
	})
	entries, err := os.ReadDir(dir)
	if code != sandboxExitCode("bwrap-failed") || err != nil || len(entries) != 0 {
		t.Errorf("sandboxProbeExit(foreign folder) = %d leaving %v (%v), want bwrap-failed and nothing written", code, entries, err)
	}
}

func TestSandboxProbeChildNamesAWorkspaceItCannotRelease(t *testing.T) {
	captureHostLog(t)
	var root string
	got := probeSandboxChild(t.Context(), func(_ context.Context, _, dir string) int {
		root = dir
		if err := os.WriteFile(filepath.Join(dir, "leftover"), nil, 0o600); err != nil {
			t.Fatal(err)
		}
		return sandboxExitCode("bwrap")
	})
	t.Cleanup(func() { _ = os.RemoveAll(root) })
	if got != "temp-unavailable" {
		t.Errorf("probeSandboxChild(leftover in workspace) = %q, want temp-unavailable", got)
	}
}

func TestSandboxProbeChildNamesAnUnusableTemporaryFolder(t *testing.T) {
	logs := captureHostLog(t)
	t.Setenv("TMPDIR", filepath.Join(t.TempDir(), "missing"))
	got := probeSandboxChild(t.Context(), func(context.Context, string, string) int {
		t.Error("the helper ran without a workspace")
		return sandboxExitCode("bwrap")
	})
	if got != "temp-unavailable" || !strings.Contains(logs.String(), "temp-unavailable") {
		t.Errorf("probeSandboxChild(no temporary folder) = %q with log %q, want temp-unavailable and its cause logged", got, logs.String())
	}
}
