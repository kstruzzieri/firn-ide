package ai

import (
	"context"
	"errors"
	"io/fs"
	"os"
	"os/exec"
	"runtime"
	"slices"
	"time"

	"github.com/kstruzzieri/go-llm/agent"
	agenttools "github.com/kstruzzieri/go-llm/agent/tools"
	"github.com/kstruzzieri/go-llm/golem"
)

// Each caller waits on its own attempt, including across a retry. An expired
// constructor can only close its runtime and release its temporary directory.
type sandboxAttempt struct {
	done   chan struct{}
	result string
}

// SandboxProbeArg selects the private, construction-only entry point. The
// launcher gives the helper a private temporary directory as its workspace.
const SandboxProbeArg = "--firn-check-sandbox"

const sandboxProbeExitBase = 41

var sandboxProbeCodes = []string{
	"seatbelt",
	"seatbelt-failed",
	"bwrap",
	"missing-bwrap",
	"namespace-check-failed",
	"bwrap-failed",
	"unknown",
}

// SandboxProbeExitCode runs before the GUI or login environment starts.
// Only explicit probe outcomes count. A normal exit cannot indicate success.
func SandboxProbeExitCode() int {
	prepareSandboxProbeProcess()
	return sandboxExitCode(probeSandboxAt(context.Background(), runtime.GOOS, os.TempDir(), constructSandbox))
}

func sandboxExitCode(result string) int {
	if idx := slices.Index(sandboxProbeCodes, result); idx >= 0 {
		return sandboxProbeExitBase + idx
	}
	return sandboxProbeExitBase + len(sandboxProbeCodes) - 1
}

// ProbeSandbox is lazy and shared between windows. Never hold a service lock
// over construction. go-llm bounds its native subprocess separately (5s).
func (s *Service) ProbeSandbox(retry bool) string {
	s.lifecycleMu.Lock()
	if s.closing {
		s.lifecycleMu.Unlock()
		return "unknown"
	}
	a := s.sandbox
	if a != nil && retry {
		select {
		case <-a.done:
			if a.result != "seatbelt" && a.result != "bwrap" {
				a = nil
			}
		default: // join the check already running
		}
	}
	if a == nil {
		a = &sandboxAttempt{done: make(chan struct{})}
		s.sandbox = a
		s.wg.Add(1)
		go s.runSandboxCheck(a)
	}
	s.lifecycleMu.Unlock()
	<-a.done
	return a.result
}

func (s *Service) runSandboxCheck(a *sandboxAttempt) {
	defer close(a.done)
	ctx, cancel := context.WithTimeout(s.storeCtx, 8*time.Second)
	defer cancel()
	result := make(chan string, 1)
	go func() {
		defer s.wg.Done()
		result <- s.checkSandbox(ctx)
	}()
	select {
	case a.result = <-result:
	case <-ctx.Done():
	}
	if ctx.Err() != nil {
		a.result = "unknown"
	}
}

// The platform only selects the policy to request. golem.New alone decides
// whether it works. Native policies require Trusted, so use a disposable
// directory, an explicitly empty ceiling and no provider or chat session.
func probeSandbox(ctx context.Context, platform string, construct func(context.Context, golem.Options) error) (result string) {
	switch platform {
	case "windows":
		return "windows"
	case "darwin", "linux":
	default:
		return "unsupported"
	}

	root, err := os.MkdirTemp("", "firn-sandbox-*")
	if err != nil {
		return "unknown"
	}
	defer func() {
		if os.Remove(root) != nil {
			result = "unknown"
		}
	}()
	return probeSandboxAt(ctx, platform, root, construct)
}

func probeSandboxAt(ctx context.Context, platform, root string, construct func(context.Context, golem.Options) error) string {
	var native agenttools.SandboxRuntime
	switch platform {
	case "darwin":
		native = agenttools.SandboxRuntimeSeatbelt
	case "linux":
		native = agenttools.SandboxRuntimeBwrap
	case "windows":
		return "windows"
	default:
		return "unsupported"
	}

	err := construct(ctx, sandboxOptions(root, native))
	if err == nil {
		return string(native)
	}
	if !errors.Is(err, agenttools.ErrSandboxPolicy) {
		return "unknown"
	}
	if native == agenttools.SandboxRuntimeSeatbelt {
		return "seatbelt-failed"
	}
	// go-llm wraps the fixed binary's Lstat failure and the namespace
	// probe's exit, but exposes no specific sentinel for disabled namespaces.
	var path *os.PathError
	if errors.As(err, &path) && path.Path == "/usr/bin/bwrap" && errors.Is(path, fs.ErrNotExist) {
		return "missing-bwrap"
	}
	var exit *exec.ExitError
	if errors.As(err, &exit) && (exit.ProcessState == nil || exit.Exited()) {
		return "namespace-check-failed"
	}
	return "bwrap-failed"
}

func sandboxOptions(root string, native agenttools.SandboxRuntime) golem.Options {
	return golem.Options{
		Root:               root,
		Profile:            golem.ProfileTrusted,
		Sandbox:            agenttools.SandboxConfig{Runtime: native},
		ToolAllowlist:      []string{},
		Orchestrator:       agent.New(nil, agent.ContextManager{}),
		DisableCompression: true,
	}
}

func constructSandbox(ctx context.Context, opts golem.Options) error {
	r, err := golem.New(ctx, opts)
	if err != nil {
		return err
	}
	return r.Close()
}
