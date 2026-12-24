// Package loginenv gives everything Firn starts the user's login environment
// (#562, findings A2 and A3).
//
// Opened from Finder or the Dock, Firn inherits what launchd gives it: PATH is
// /usr/bin:/bin:/usr/sbin:/sbin, so a tool Homebrew or nvm installed is found
// by nothing Firn starts. Start runs the user's shell once, as a login and
// interactive shell the way a terminal would, and copies the environment it
// ends with into Firn's own. Everything that reads Firn's environment then
// agrees: os.Environ, exec.LookPath, a child started with no Env, and go-llm's
// command tool, which reads PATH, HOME, LANG, USER and TMPDIR from it. main
// starts it on macOS only; its comment says why.
//
// Resolution runs in the background so it never holds the window. Run profiles,
// language servers and search wait for it before they start a process, and a
// new place that starts a process waits too; one that can be canceled, or that
// a stop must be able to end, uses WaitContext. Nothing may wait while holding
// a lock that quitting or a workspace switch needs.
//
// Terminals do not use it. Their shell reads the startup files itself, so they
// start from LaunchEnviron, at once.
//
// Two readers do not wait. Git: the file tree's first read waits on a git
// listing, which would then wait on the user's slowest startup file, and the
// system git is found without the user's PATH. Git picks the login
// environment up once it is applied, so a commit made before then runs its
// hooks (husky, signing) with the launch environment. Golem: it reads
// GO_LLM_CONFIG and the ${NAME} references a key may hold while holding locks
// that quitting needs, so settings it loads before resolution ends keep the
// launch environment's values until it reloads them.
package loginenv

import (
	"bytes"
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"log"
	"os"
	"os/exec"
	"runtime"
	"slices"
	"strings"
	"sync"
	"time"
)

// resolveTimeout bounds the shell's startup files, VS Code's default. Real
// ones take seconds: nvm alone adds one to two.
const resolveTimeout = 10 * time.Second

// resolvingVar is set while the shell resolves, so a startup file can skip
// slow or interactive work: `[[ -n $FIRN_RESOLVING_ENVIRONMENT ]] && return`.
const resolvingVar = "FIRN_RESOLVING_ENVIRONMENT"

// maxOutput bounds what the shell may print. An environment is a few
// kilobytes; a startup file that prints without end fails resolution rather
// than filling Firn's memory until the timeout.
const maxOutput = 4 << 20

// sessionOnly lists variables that describe the resolving shell itself, not
// the user's environment. ZDOTDIR is where zsh found that shell's startup
// files, so keeping it out avoids redirecting any child zsh that Firn starts
// later (run profiles, hooks, tools) away from its normal ~/.zshenv lookup.
var sessionOnly = map[string]bool{
	"OLDPWD":     true,
	"PWD":        true,
	"SHLVL":      true,
	"ZDOTDIR":    true,
	"_":          true,
	resolvingVar: true,
}

var (
	mu     sync.Mutex
	ready  = closedChan()
	cancel = context.CancelFunc(func() {})
	launch []string // the environment Start began from; nil before Start
)

func closedChan() <-chan struct{} {
	c := make(chan struct{})
	close(c)
	return c
}

// Start resolves the login environment in the background and applies it to
// Firn's own environment. main calls it once, on macOS, before anything starts
// a process.
func Start() {
	ctx, stop := context.WithCancel(context.Background())
	environ := os.Environ()
	done := start(ctx, runtime.GOOS, environ, os.Setenv)
	mu.Lock()
	ready, cancel, launch = done, stop, environ
	mu.Unlock()
}

// LaunchEnviron is the environment Firn was opened with, without what Start
// has applied since. A terminal starts from it: its shell reads the startup
// files itself, and reading them on top of their own result reorders PATH.
func LaunchEnviron() []string {
	mu.Lock()
	defer mu.Unlock()
	if launch == nil {
		return os.Environ()
	}
	return slices.Clone(launch)
}

// Stop ends a resolution still running: the shell's process group is killed
// and anything waiting is released once the shell has ended. Quitting calls
// it, inside its own time budget, so Stop returns at once: a shell blocked in
// a startup file would otherwise outlive Firn.
func Stop() {
	mu.Lock()
	stop := cancel
	mu.Unlock()
	stop()
}

// Wait blocks until Start's resolution has been applied or given up: at most
// resolveTimeout after Start, plus the moment it takes to end the shell.
// Without Start it returns at once.
func Wait() { _ = WaitContext(context.Background()) }

// WaitContext is Wait for a caller that can be canceled, such as a search or
// a run that is stopped while it waits. It returns ctx's error if ctx ends
// first.
func WaitContext(ctx context.Context) error {
	mu.Lock()
	done := ready
	mu.Unlock()
	select {
	case <-done:
		return ctx.Err() // a caller canceled meanwhile still hears so
	case <-ctx.Done():
		return ctx.Err()
	}
}

func start(parent context.Context, goos string, environ []string, setenv func(key, value string) error) <-chan struct{} {
	done := make(chan struct{})
	// Windows apps get the user's environment from the registry already.
	// Started from a terminal, Firn has that terminal's environment, including
	// anything the user changed in it since it opened.
	if goos == "windows" || lookup(environ, "TERM") != "" {
		close(done)
		return done
	}
	shell := lookup(environ, "SHELL")
	if shell == "" {
		shell = "/bin/sh"
	}
	go func() {
		defer close(done)
		began := time.Now()
		ctx, cancel := context.WithTimeout(parent, resolveTimeout)
		defer cancel()
		env, err := resolve(ctx, shell, append(slices.Clone(environ), resolvingVar+"=1"))
		if err != nil {
			log.Printf("firn: login environment from %s: %v; keeping the environment Firn was opened with", shell, err)
			return
		}
		// os.Setenv also sets the C environment, which the webview's own
		// threads read. glibc before 2.40 does not guard getenv against a
		// concurrent setenv that grows the environment, so this loop, once
		// per launch, carries that small race on Linux. Avoiding it would
		// mean handing every launch site an explicit environment instead.
		changed := 0
		for _, kv := range env {
			key, value, _ := strings.Cut(kv, "=")
			if sessionOnly[key] || hasValue(environ, key, value) {
				continue
			}
			if setenv(key, value) == nil {
				changed++
			}
		}
		log.Printf("firn: login environment from %s in %s: %d variables changed", shell, time.Since(began).Round(time.Millisecond), changed)
	}()
	return done
}

// resolve runs shell as a login, interactive shell with environ and returns
// the environment it ends up with. The environment is printed NUL-separated
// between two random markers, so values may hold newlines and nothing a
// startup or logout file prints is read as a variable. The closing marker is
// printed only if env succeeded, and anything between the markers that is not
// a well-formed environment with a PATH fails resolution.
//
// sh, dash, bash and zsh take `-l -i -c`. csh and tcsh refuse -l beside other
// options, so for them resolution fails and Firn keeps the environment it was
// opened with; other shells are untested.
func resolve(ctx context.Context, shell string, environ []string) ([]string, error) {
	marker := "FIRNENV" + rand.Text()
	// Debug hooks run before each command, including env. A hook that
	// prints KEY=value would swallow the first variable as a continuation
	// of that value. Clear the hook in this disposable shell only.
	cmd := exec.CommandContext(ctx, shell, "-l", "-i", "-c",
		`if [ -n "${ZSH_VERSION-}${BASH_VERSION-}" ]; then builtin trap - DEBUG; fi; `+
			"command printf "+marker+"; command env -0 && command printf "+marker)
	cmd.Env = environ
	out := &cappedBuffer{max: maxOutput}
	cmd.Stdout = out
	// A job a startup file leaves running holds the output open after the
	// shell exits; stop waiting for it.
	cmd.WaitDelay = 500 * time.Millisecond
	detach(cmd)
	runErr := cmd.Run()
	// A logout hook can hang after both markers. Discard the capture on
	// timeout or Stop, but still accept a complete one on exec.ErrWaitDelay
	// when a background job merely kept the pipe open.
	if err := ctx.Err(); err != nil {
		return nil, fmt.Errorf("resolving: %w", err)
	}

	body, ok := between(out.buf.Bytes(), []byte(marker))
	if !ok {
		if runErr == nil {
			runErr = errors.New("it printed no environment")
		}
		if out.dropped {
			runErr = fmt.Errorf("%w; it printed more than %d bytes", runErr, maxOutput)
		}
		return nil, fmt.Errorf("resolving: %w", runErr)
	}
	var env []string
	hasPath := false
	for _, entry := range bytes.Split(body, []byte{0}) {
		if len(entry) == 0 {
			continue // after the last variable
		}
		key, _, ok := strings.Cut(string(entry), "=")
		// Text printed into the environment, such as a trace sent to standard
		// output, is a line: it runs into the next variable's name. A space
		// alone is not proof; env passes such a name through.
		if !ok || key == "" || strings.ContainsAny(key, "\r\n") {
			return nil, errors.New("resolving: it printed something other than its environment")
		}
		hasPath = hasPath || key == "PATH"
		env = append(env, string(entry))
	}
	if !hasPath {
		return nil, errors.New("resolving: its environment has no PATH")
	}
	return env, nil
}

func between(out, marker []byte) ([]byte, bool) {
	first := bytes.Index(out, marker)
	last := bytes.LastIndex(out, marker)
	if first < 0 || last == first {
		return nil, false
	}
	return out[first+len(marker) : last], true
}

// cappedBuffer keeps the first max bytes written to it and drops the rest, so
// the shell runs to its end instead of blocking on a pipe nobody reads. The
// buffer is a field, not embedded: an embedded bytes.Buffer's ReadFrom would
// let io.Copy go around Write.
type cappedBuffer struct {
	buf     bytes.Buffer
	max     int
	dropped bool
}

func (b *cappedBuffer) Write(p []byte) (int, error) {
	keep := min(len(p), max(b.max-b.buf.Len(), 0))
	b.buf.Write(p[:keep])
	b.dropped = b.dropped || keep < len(p)
	return len(p), nil
}

// lookup returns key's value in environ; the last entry wins, as in os/exec.
func lookup(environ []string, key string) string {
	for i := len(environ) - 1; i >= 0; i-- {
		if k, v, ok := strings.Cut(environ[i], "="); ok && k == key {
			return v
		}
	}
	return ""
}

func hasValue(environ []string, key, value string) bool {
	for i := len(environ) - 1; i >= 0; i-- {
		if k, v, ok := strings.Cut(environ[i], "="); ok && k == key {
			return v == value
		}
	}
	return false
}
