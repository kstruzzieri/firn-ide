package ai

import (
	"context"
	"fmt"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	agenttools "github.com/kstruzzieri/go-llm/agent/tools"
	"github.com/kstruzzieri/go-llm/golem"
)

func TestSandboxProbeMissingBwrap(t *testing.T) {
	root := t.TempDir()
	got, err := probeSandboxAt(t.Context(), "linux", root, func(_ context.Context, opts golem.Options) error {
		if opts.Root != root || opts.Profile != golem.ProfileTrusted || opts.Sandbox.Runtime != agenttools.SandboxRuntimeBwrap ||
			opts.Sandbox.AllowNetwork || opts.ToolAllowlist == nil || len(opts.ToolAllowlist) != 0 ||
			opts.Orchestrator == nil || len(opts.Tools) != 0 || opts.SessionStore != nil {
			t.Fatal("probe must request native bwrap at its workspace with no tools, model bootstrap or session")
		}
		// v0.9.0 checks a fixed absolute path. Changing PATH cannot make
		// it missing on a CI image with bubblewrap already installed.
		return fmt.Errorf("private diagnostic: %w: %w", agenttools.ErrSandboxPolicy,
			&os.PathError{Op: "lstat", Path: "/usr/bin/bwrap", Err: os.ErrNotExist})
	})
	// The cause comes back beside the fixed code so the host can log it.
	if got != "missing-bwrap" || err == nil || !strings.Contains(err.Error(), "private diagnostic") {
		t.Errorf("probeSandboxAt(missing bwrap) = %q, %v, want missing-bwrap with its cause", got, err)
	}
}

func TestSandboxProbeSession(t *testing.T) {
	h := newServiceHarness(t, "http://127.0.0.1:1")
	var calls atomic.Int32
	started, release := make(chan struct{}), make(chan struct{})
	h.svc.checkSandbox = func(ctx context.Context) string {
		if calls.Add(1) == 1 {
			close(started)
			select {
			case <-release:
			case <-ctx.Done():
			}
			return "seatbelt-failed"
		}
		return "seatbelt"
	}
	h.bind(t)
	if calls.Load() != 0 {
		t.Fatal("binding a repository probed the host")
	}
	first := make(chan string, 1)
	go func() { first <- h.svc.ProbeSandbox(false) }()
	<-started
	second := make(chan string, 1)
	go func() { second <- h.svc.ProbeSandbox(false) }()
	close(release)
	for _, result := range []string{<-first, <-second, h.svc.ProbeSandbox(false)} {
		if result != "seatbelt-failed" || calls.Load() != 1 {
			t.Fatalf("ProbeSandbox = %q after %d calls, want one shared failure", result, calls.Load())
		}
	}
	h.bind(t)
	if got := h.svc.ProbeSandbox(false); got != "seatbelt-failed" {
		t.Fatalf("ProbeSandbox after rebind = %q, want cached failure", got)
	}
	for range 2 {
		if got := h.svc.ProbeSandbox(true); got != "seatbelt" || calls.Load() != 2 {
			t.Fatalf("ProbeSandbox(retry) = %q after %d calls, want one retry and cached success", got, calls.Load())
		}
	}
}

func TestSandboxProbeConcurrentRetriesShareOneCheck(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		release := make(chan struct{})
		var calls atomic.Int32
		s := &Service{storeCtx: t.Context(), checkSandbox: func(context.Context) string {
			if calls.Add(1) == 1 {
				return "missing-bwrap"
			}
			<-release
			return "namespace-check-failed"
		}}
		if got := s.ProbeSandbox(false); got != "missing-bwrap" {
			t.Fatalf("ProbeSandbox(initial) = %q, want missing-bwrap", got)
		}
		results := make(chan string, 3)
		go func() { results <- s.ProbeSandbox(true) }()
		synctest.Wait()
		go func() { results <- s.ProbeSandbox(false) }()
		go func() { results <- s.ProbeSandbox(true) }()
		synctest.Wait()
		close(release)
		for range 3 {
			if got := <-results; got != "namespace-check-failed" || calls.Load() != 2 {
				t.Errorf("ProbeSandbox(concurrent retry) = %q after %d calls, want one shared retry", got, calls.Load())
			}
		}
	})
}

func TestSandboxProbePolicies(t *testing.T) {
	for _, tc := range []struct {
		platform string
		err      error
		want     string
	}{
		{"windows", nil, "windows"},
		{"freebsd", nil, "unsupported"},
		{"darwin", nil, "seatbelt"},
		{"linux", nil, "bwrap"},
		{"darwin", fmt.Errorf("private error: %w", agenttools.ErrSandboxPolicy), "seatbelt-failed"},
		{"linux", agenttools.ErrSandboxPolicy, "bwrap-failed"},
		{"darwin", os.ErrPermission, "unknown"},
	} {
		t.Run(tc.want, func(t *testing.T) {
			got, _ := probeSandboxAt(t.Context(), tc.platform, t.TempDir(), func(_ context.Context, opts golem.Options) error {
				if tc.platform == "windows" || tc.platform == "freebsd" {
					t.Fatal("unsupported host attempted construction")
				}
				if string(opts.Sandbox.Runtime) != map[string]string{"darwin": "seatbelt", "linux": "bwrap"}[tc.platform] {
					t.Fatalf("requested unexpected policy %q on %s", opts.Sandbox.Runtime, tc.platform)
				}
				return tc.err
			})
			if got != tc.want {
				t.Errorf("probeSandboxAt(%s) = %q, want %q", tc.platform, got, tc.want)
			}
		})
	}
}

func TestSandboxProbeTimeoutCannotOverwriteRetry(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		release := make(chan struct{})
		var calls atomic.Int32
		s := &Service{storeCtx: t.Context(), checkSandbox: func(context.Context) string {
			if calls.Add(1) == 1 {
				<-release
				return "bwrap-failed"
			}
			return "bwrap"
		}}
		start := time.Now()
		if got := s.ProbeSandbox(false); got != "timed-out" || time.Since(start) > 10*time.Second {
			t.Fatalf("ProbeSandbox(timeout) = %q in %v, want a bounded timed-out", got, time.Since(start))
		}
		if got := s.ProbeSandbox(true); got != "bwrap" {
			t.Fatalf("ProbeSandbox(retry) = %q, want bwrap", got)
		}
		close(release)
		s.wg.Wait()
		if got := s.ProbeSandbox(false); got != "bwrap" || calls.Load() != 2 {
			t.Errorf("ProbeSandbox(late completion) = %q after %d calls, want cached retry", got, calls.Load())
		}
	})
}

func TestSandboxProbeDirectPlatformsAndExitCodes(t *testing.T) {
	for platform, want := range map[string]string{"windows": "windows", "freebsd": "unsupported"} {
		if got, err := probeSandboxAt(t.Context(), platform, "", constructSandbox); got != want || err != nil {
			t.Errorf("probeSandboxAt(%s, constructSandbox) = %q, %v, want %s without constructing", platform, got, err, want)
		}
	}
	for _, code := range sandboxProbeCodes {
		exit := sandboxExitCode(code)
		if exit < sandboxProbeExitBase {
			t.Errorf("sandboxExitCode(%q) = %d, want >= %d", code, exit, sandboxProbeExitBase)
		}
	}
}

// Shutdown cancels the same context a slow check runs under. Only an expired
// deadline is a timeout the user can retry past.
func TestSandboxProbeShutdownIsNotATimeout(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	started := make(chan struct{})
	s := &Service{storeCtx: ctx, checkSandbox: func(ctx context.Context) string {
		close(started)
		<-ctx.Done()
		return "bwrap"
	}}
	result := make(chan string, 1)
	go func() { result <- s.ProbeSandbox(false) }()
	<-started
	cancel()
	if got := <-result; got != "unknown" {
		t.Errorf("ProbeSandbox(shutdown) = %q, want unknown", got)
	}
	s.wg.Wait()
}
