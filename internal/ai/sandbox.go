package ai

import (
	"context"
	"errors"
	"io/fs"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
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

// sandboxProbeTimeout covers the helper's start and go-llm's own 5s bound on
// its native subprocess.
const sandboxProbeTimeout = 8 * time.Second

// The helper has no stdio and reports only an exit code. It leaves the cause
// in its disposable workspace for the editor to log.
const (
	sandboxWorkspacePrefix = "firn-sandbox-"
	sandboxDiagnosticFile  = "probe-error"
	sandboxDiagnosticLimit = 2048
)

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
	return sandboxProbeExit(runtime.GOOS, os.TempDir(), constructSandbox)
}

// sandboxProbeExit writes only into a workspace the editor made. Run by hand,
// the flag gets the shared temporary folder and must leave nothing there.
func sandboxProbeExit(platform, root string, construct func(context.Context, golem.Options) error) int {
	result, err := probeSandboxAt(context.Background(), platform, root, construct)
	if err != nil && strings.HasPrefix(filepath.Base(root), sandboxWorkspacePrefix) {
		_ = os.WriteFile(filepath.Join(root, sandboxDiagnosticFile),
			[]byte(trimToBytes(err.Error(), sandboxDiagnosticLimit)), 0o600)
	}
	return sandboxExitCode(result)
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
	ctx, cancel := context.WithTimeout(s.storeCtx, sandboxProbeTimeout)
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
	// Shutdown cancels the same context. Only an expired deadline is a
	// timeout the user can retry past.
	switch {
	case errors.Is(ctx.Err(), context.DeadlineExceeded):
		a.result = "timed-out"
		log.Printf("ai: golem sandbox probe: timed-out after %s", sandboxProbeTimeout)
	case ctx.Err() != nil:
		a.result = "unknown"
	}
}

// The platform only selects the policy to request. golem.New alone decides
// whether it works. A host with no native policy gets its fixed code instead.
func nativeSandbox(platform string) (agenttools.SandboxRuntime, string) {
	switch platform {
	case "darwin":
		return agenttools.SandboxRuntimeSeatbelt, ""
	case "linux":
		return agenttools.SandboxRuntimeBwrap, ""
	case "windows":
		return "", "windows"
	}
	return "", "unsupported"
}

// Native policies require Trusted, so use a disposable directory, an
// explicitly empty ceiling and no provider or chat session. The cause comes
// back beside the fixed code for the host log only.
func probeSandboxAt(ctx context.Context, platform, root string, construct func(context.Context, golem.Options) error) (string, error) {
	native, code := nativeSandbox(platform)
	if code != "" {
		return code, nil
	}
	err := construct(ctx, sandboxOptions(root, native))
	if err == nil {
		return string(native), nil
	}
	if !errors.Is(err, agenttools.ErrSandboxPolicy) {
		return "unknown", err
	}
	if native == agenttools.SandboxRuntimeSeatbelt {
		return "seatbelt-failed", err
	}
	// go-llm wraps the fixed binary's Lstat failure and the namespace
	// probe's exit, but exposes no specific sentinel for disabled namespaces.
	var path *os.PathError
	if errors.As(err, &path) && path.Path == "/usr/bin/bwrap" && errors.Is(path, fs.ErrNotExist) {
		return "missing-bwrap", err
	}
	var exit *exec.ExitError
	if errors.As(err, &exit) && exit.Exited() {
		return "namespace-check-failed", err
	}
	return "bwrap-failed", err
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
