package loginenv

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

// fakeShell writes an executable /bin/sh script standing in for $SHELL. The
// script sets cmd to its last argument, the command resolve asks the shell to
// run, so body decides what happens around `eval "$cmd"`.
func fakeShell(t *testing.T, body string) string {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("login environments are not resolved on Windows")
	}
	path := filepath.Join(t.TempDir(), "fakesh")
	script := "#!/bin/sh\nfor a; do cmd=$a; done\n" + body + "\n"
	if err := os.WriteFile(path, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	return path
}

func lookupIn(env []string, key string) (string, bool) {
	for i := len(env) - 1; i >= 0; i-- {
		if k, v, ok := strings.Cut(env[i], "="); ok && k == key {
			return v, true
		}
	}
	return "", false
}

func baseEnviron(t *testing.T) []string {
	t.Helper()
	return []string{"PATH=/usr/bin:/bin:/usr/sbin:/sbin", "HOME=" + t.TempDir()}
}

func resolveWithin(t *testing.T, d time.Duration, shell string, environ []string) ([]string, error) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), d)
	defer cancel()
	return resolve(ctx, shell, environ)
}

// timeoutOnDemand is a context a test ends the way start's timeout would:
// once it has ended, Err and context.Cause (including on derived contexts)
// report context.DeadlineExceeded.
type timeoutOnDemand struct {
	done <-chan struct{}
}

func (c timeoutOnDemand) Deadline() (time.Time, bool) { return time.Time{}, false }
func (c timeoutOnDemand) Done() <-chan struct{}       { return c.done }
func (c timeoutOnDemand) Value(any) any               { return nil }

func (c timeoutOnDemand) Err() error {
	select {
	case <-c.done:
		return context.DeadlineExceeded
	default:
		return nil
	}
}

// resolveUntilReached runs resolve, times it out once the shell has written a
// line to the file reached, and returns what resolve returned. A real timeout
// would start before the shell does: on a loaded machine starting the shell
// can use all of it, ending the shell before it gets where the test needs it.
// The shell gets as long to get there as Firn gives a real one.
func resolveUntilReached(t *testing.T, reached, shell string, environ []string) ([]string, error) {
	t.Helper()
	parent, cancel := context.WithCancel(context.Background())
	ctx := timeoutOnDemand{done: parent.Done()}
	type result struct {
		env []string
		err error
	}
	done := make(chan result, 1)
	go func() {
		env, err := resolve(ctx, shell, environ)
		done <- result{env, err}
	}()
	stopped := false
	defer func() {
		cancel()
		if !stopped {
			select {
			case <-done:
			case <-time.After(3 * time.Second):
			}
		}
	}()
	for deadline := time.Now().Add(resolveTimeout); ; time.Sleep(20 * time.Millisecond) {
		// The redirection creates the file before anything is written to it.
		if raw, _ := os.ReadFile(reached); strings.HasSuffix(string(raw), "\n") {
			break
		}
		select {
		case r := <-done:
			stopped = true
			t.Fatalf("resolve returned before the shell wrote %s: %q, %v", filepath.Base(reached), r.env, r.err)
		default:
		}
		if time.Now().After(deadline) {
			t.Fatalf("the shell never wrote %s", filepath.Base(reached))
		}
	}
	cancel()
	stopped = true
	select {
	case r := <-done:
		return r.env, r.err
	case <-time.After(3 * time.Second):
		t.Fatal("resolve still running 3s after its timeout")
		return nil, nil
	}
}

func TestResolveReadsWhatTheShellExportsAndIgnoresWhatItPrints(t *testing.T) {
	// Startup files print greetings, and a login shell's logout files can
	// print on the way out; neither may be read as the environment.
	shell := fakeShell(t, `printf 'Welcome back!\nKEY=junk\n'
export FROM_RC=yes
eval "$cmd"
printf 'logged out\nOTHER=junk'`)

	env, err := resolveWithin(t, 5*time.Second, shell, baseEnviron(t))
	if err != nil {
		t.Fatalf("resolve: %v", err)
	}
	if v, _ := lookupIn(env, "FROM_RC"); v != "yes" {
		t.Errorf("FROM_RC = %q, want yes; env: %q", v, env)
	}
	for _, junk := range []string{"KEY", "OTHER"} {
		if _, ok := lookupIn(env, junk); ok {
			t.Errorf("%s came from printed text, not the environment", junk)
		}
	}
	if v, _ := lookupIn(env, "PATH"); v != "/usr/bin:/bin:/usr/sbin:/sbin" {
		t.Errorf("PATH = %q, want the inherited value", v)
	}
}

func TestResolveKeepsValuesHoldingNewlinesAndEquals(t *testing.T) {
	shell := fakeShell(t, `MULTI='line one
line two=2'
export MULTI
eval "$cmd"`)

	env, err := resolveWithin(t, 5*time.Second, shell, baseEnviron(t))
	if err != nil {
		t.Fatalf("resolve: %v", err)
	}
	if v, _ := lookupIn(env, "MULTI"); v != "line one\nline two=2" {
		t.Errorf("MULTI = %q", v)
	}
}

func TestResolveGivesUpOnAShellThatHangsAndEndsWhatItStarted(t *testing.T) {
	// A startup file that waits forever must not hold everything Firn starts,
	// nor leave the process it waits on behind.
	pidFile := filepath.Join(t.TempDir(), "child.pid")
	shell := fakeShell(t, `sleep 30 &
echo $! > '`+pidFile+`'
wait`)

	if _, err := resolveUntilReached(t, pidFile, shell, baseEnviron(t)); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("resolve of a hanging shell = %v, want deadline exceeded", err)
	}
	raw, err := os.ReadFile(pidFile)
	if err != nil {
		t.Fatal(err)
	}
	pid, err := strconv.Atoi(strings.TrimSpace(string(raw)))
	if err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(2 * time.Second)
	for processAlive(pid) {
		if time.Now().After(deadline) {
			t.Fatalf("the startup file's child %d outlived resolution", pid)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func TestResolveDiscardsCaptureWhenLogoutTimesOut(t *testing.T) {
	// A login shell can finish env -0 and then hang in a logout hook.
	shell := fakeShell(t, `eval "$cmd" || exit 1
echo > "$HOME/captured"
sleep 30`)
	environ := baseEnviron(t)
	home, _ := lookupIn(environ, "HOME")

	env, err := resolveUntilReached(t, filepath.Join(home, "captured"), shell, environ)
	if !errors.Is(err, context.DeadlineExceeded) || env != nil {
		t.Fatalf("resolve after logout timeout = %q, %v, want no environment and deadline exceeded", env, err)
	}
}

func TestResolveFailsWhenTheShellPrintsWithoutEnd(t *testing.T) {
	// Five megabytes of greeting stands in for a startup file that never
	// stops printing; Firn must not hold all of it.
	shell := fakeShell(t, `head -c 5000000 /dev/zero | tr '\0' x
eval "$cmd"`)

	began := time.Now()
	if _, err := resolveWithin(t, 10*time.Second, shell, baseEnviron(t)); err == nil {
		t.Fatal("resolve kept an environment printed after 5 MB of text")
	}
	if took := time.Since(began); took > 5*time.Second {
		t.Errorf("resolve took %s; output past the cap should be dropped, not left to block the shell", took)
	}
}

func TestResolveDoesNotWaitForABackgroundJobHoldingItsOutput(t *testing.T) {
	// A startup file that leaves a job running keeps the output pipe open
	// after the shell itself has exited.
	shell := fakeShell(t, `sleep 5 &
eval "$cmd"`)

	began := time.Now()
	env, err := resolveWithin(t, 10*time.Second, shell, baseEnviron(t))
	if err != nil {
		t.Fatalf("resolve: %v", err)
	}
	if _, ok := lookupIn(env, "PATH"); !ok {
		t.Errorf("no PATH in %q", env)
	}
	if took := time.Since(began); took > 3*time.Second {
		t.Errorf("resolve waited %s for a background job", took)
	}
}

func TestResolveFailsForAShellThatDoesNotExist(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("login environments are not resolved on Windows")
	}
	if _, err := resolveWithin(t, 5*time.Second, filepath.Join(t.TempDir(), "no-such-shell"), baseEnviron(t)); err == nil {
		t.Fatal("resolve with a missing shell succeeded")
	}
}

func TestResolveFailsForAShellThatPrintsNoEnvironment(t *testing.T) {
	// A shell that does not understand -l -i -c (csh, tcsh, nushell) exits
	// without running the command, printing at most an error.
	shell := fakeShell(t, `echo "Unknown option: -l" >&2; echo usage; exit 1`)

	if _, err := resolveWithin(t, 5*time.Second, shell, baseEnviron(t)); err == nil {
		t.Fatal("resolve of a shell that printed no environment succeeded")
	}
}

func realShell(t *testing.T, name string) string {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("login environments are not resolved on Windows")
	}
	path, err := exec.LookPath(name)
	if err != nil {
		t.Skipf("%s not installed", name)
	}
	return path
}

func writeFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestResolveWithZshReadsItsLoginAndInteractiveFiles(t *testing.T) {
	zsh := realShell(t, "zsh")
	environ := baseEnviron(t)
	home, _ := lookupIn(environ, "HOME")
	// Homebrew's installer writes its PATH line to .zprofile; nvm and most
	// prompt frameworks write to .zshrc. A normal terminal loads both.
	writeFile(t, filepath.Join(home, ".zprofile"), "export FROM_ZPROFILE=yes\n")
	writeFile(t, filepath.Join(home, ".zshrc"), "echo 'Good morning'\nexport FROM_ZSHRC=yes\n")

	env, err := resolveWithin(t, 10*time.Second, zsh, environ)
	if err != nil {
		t.Fatalf("resolve: %v", err)
	}
	for _, key := range []string{"FROM_ZPROFILE", "FROM_ZSHRC"} {
		if v, _ := lookupIn(env, key); v != "yes" {
			t.Errorf("%s = %q, want yes", key, v)
		}
	}
}

func TestResolveIgnoresAssignmentPrintedByDebugHook(t *testing.T) {
	for _, tt := range []struct{ shell, file, hook string }{
		{"zsh", ".zshrc", `TRAPDEBUG() { print "SHELL=$SHELL"; }`},
		{"bash", ".bash_profile", `set -T
trap 'echo "SHELL=$SHELL"' DEBUG`},
	} {
		t.Run(tt.shell, func(t *testing.T) {
			shell := realShell(t, tt.shell)
			environ := baseEnviron(t)
			home, _ := lookupIn(environ, "HOME")
			writeFile(t, filepath.Join(home, tt.file), "export FROM_RC=yes\n"+tt.hook+"\n")
			// A debug line between the opening marker and the first variable
			// looks like a valid multiline SHELL value and swallows that variable.
			environ = append([]string{"TMPDIR=" + home}, environ...)
			environ = append(environ, "SHELL="+shell)
			env, err := resolveWithin(t, 5*time.Second, shell, environ)
			if err != nil {
				t.Fatal(err)
			}
			for key, want := range map[string]string{"SHELL": shell, "TMPDIR": home, "FROM_RC": "yes"} {
				if got, _ := lookupIn(env, key); got != want {
					t.Errorf("%s = %q, want %q", key, got, want)
				}
			}
		})
	}
}

func TestResolveWithZshAndNoStartupFiles(t *testing.T) {
	// A new account has none. Some systems' zsh then offers to write them,
	// which must not hold resolution.
	zsh := realShell(t, "zsh")

	began := time.Now()
	env, err := resolveWithin(t, 10*time.Second, zsh, baseEnviron(t))
	if err != nil {
		t.Fatalf("resolve: %v", err)
	}
	if _, ok := lookupIn(env, "PATH"); !ok {
		t.Errorf("no PATH in %q", env)
	}
	if took := time.Since(began); took > 3*time.Second {
		t.Errorf("resolve took %s", took)
	}
}

func TestResolveWithBashReadsItsLoginFile(t *testing.T) {
	bash := realShell(t, "bash")
	environ := baseEnviron(t)
	home, _ := lookupIn(environ, "HOME")
	writeFile(t, filepath.Join(home, ".bash_profile"), "echo 'Good morning'\nexport FROM_BASH_PROFILE=yes\n")

	env, err := resolveWithin(t, 10*time.Second, bash, environ)
	if err != nil {
		t.Fatalf("resolve: %v", err)
	}
	if v, _ := lookupIn(env, "FROM_BASH_PROFILE"); v != "yes" {
		t.Errorf("FROM_BASH_PROFILE = %q, want yes", v)
	}
}

// recorder is a setenv that remembers what start applied.
type recorder struct {
	mu  sync.Mutex
	set map[string]string
}

func (r *recorder) setenv(key, value string) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.set == nil {
		r.set = map[string]string{}
	}
	r.set[key] = value
	return nil
}

func (r *recorder) applied() map[string]string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.set
}

func waitDone(t *testing.T, done <-chan struct{}) {
	t.Helper()
	select {
	case <-done:
	case <-time.After(15 * time.Second):
		t.Fatal("start never finished")
	}
}

func TestStartAppliesTheLoginEnvironmentOnMacOSAndLinux(t *testing.T) {
	for _, goos := range []string{"darwin", "linux"} {
		t.Run(goos, func(t *testing.T) {
			shell := fakeShell(t, `export FROM_RC=yes SAW_RESOLVING="$FIRN_RESOLVING_ENVIRONMENT"
export PATH="/opt/homebrew/bin:$PATH"
export ZDOTDIR="$HOME/.config/zsh"
cd /
OLDPWD=/tmp SHLVL=7
export OLDPWD SHLVL
eval "$cmd"`)
			environ := append(baseEnviron(t), "SHELL="+shell, "PWD=/somewhere", "SHLVL=1", "KEEP=same")
			var rec recorder

			waitDone(t, start(context.Background(), goos, environ, rec.setenv))

			got := rec.applied()
			if got["FROM_RC"] != "yes" {
				t.Errorf("FROM_RC not applied: %v", got)
			}
			if got["PATH"] != "/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin" {
				t.Errorf("PATH = %q", got["PATH"])
			}
			// The shell is told it is resolving, so a startup file can skip
			// slow work; the marker itself is not passed on.
			if got["SAW_RESOLVING"] != "1" {
				t.Errorf("shell saw FIRN_RESOLVING_ENVIRONMENT=%q, want 1", got["SAW_RESOLVING"])
			}
			// ZDOTDIR is where zsh looked for this shell's startup files. A
			// terminal's first zsh starts without it and finds ~/.zshenv; given
			// it, Firn's zsh would skip ~/.zshenv.
			for _, key := range []string{"FIRN_RESOLVING_ENVIRONMENT", "PWD", "OLDPWD", "SHLVL", "_", "ZDOTDIR", "KEEP"} {
				if v, ok := got[key]; ok {
					t.Errorf("%s=%q applied; it describes the resolving shell or is unchanged", key, v)
				}
			}
		})
	}
}

func TestStartLeavesWindowsAlone(t *testing.T) {
	shell := fakeShell(t, `export FROM_RC=yes; eval "$cmd"`)
	var rec recorder
	environ := append(baseEnviron(t), "SHELL="+shell)

	waitDone(t, start(context.Background(), "windows", environ, rec.setenv))

	if got := rec.applied(); len(got) != 0 {
		t.Errorf("applied %v on Windows", got)
	}
}

func TestStartLeavesAnEnvironmentFromATerminalAlone(t *testing.T) {
	// Started from a terminal, Firn already has that terminal's environment,
	// including anything the user changed in it since it opened.
	shell := fakeShell(t, `export FROM_RC=yes; eval "$cmd"`)
	var rec recorder
	environ := append(baseEnviron(t), "SHELL="+shell, "TERM=xterm-256color")

	waitDone(t, start(context.Background(), "darwin", environ, rec.setenv))

	if got := rec.applied(); len(got) != 0 {
		t.Errorf("applied %v with TERM set", got)
	}
}

func TestStartUsesBinShWhenSHELLIsUnset(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("login environments are not resolved on Windows")
	}
	environ := baseEnviron(t)
	home, _ := lookupIn(environ, "HOME")
	// sh, dash and bash all read ~/.profile as a login shell.
	writeFile(t, filepath.Join(home, ".profile"), "FROM_PROFILE=yes; export FROM_PROFILE\n")
	var rec recorder

	waitDone(t, start(context.Background(), runtime.GOOS, environ, rec.setenv))

	if got := rec.applied(); got["FROM_PROFILE"] != "yes" {
		t.Errorf("FROM_PROFILE not applied: %v", got)
	}
}

func TestStartKeepsTheEnvironmentWhenResolutionFails(t *testing.T) {
	var rec recorder
	environ := append(baseEnviron(t), "SHELL="+filepath.Join(t.TempDir(), "no-such-shell"))

	waitDone(t, start(context.Background(), "darwin", environ, rec.setenv))

	if got := rec.applied(); len(got) != 0 {
		t.Errorf("applied %v after a failed resolution", got)
	}
}

func TestWaitReturnsWhenStartWasNeverCalled(t *testing.T) {
	done := make(chan struct{})
	go func() { Wait(); close(done) }()
	waitDone(t, done)
}

func TestResolveFailsWhenEnvCannotRun(t *testing.T) {
	// A startup file that leaves a PATH with no env on it: the markers alone
	// must not pass for an empty environment.
	shell := fakeShell(t, `PATH=/nonexistent; export PATH
eval "$cmd"`)

	if env, err := resolveWithin(t, 5*time.Second, shell, baseEnviron(t)); err == nil {
		t.Fatalf("resolve succeeded with %q", env)
	}
}

func TestResolveRejectsOutputTracedIntoTheEnvironment(t *testing.T) {
	// `set -x` with its trace sent to stdout lands between the markers.
	shell := fakeShell(t, `exec 2>&1
set -x
eval "$cmd"`)

	if env, err := resolveWithin(t, 5*time.Second, shell, baseEnviron(t)); err == nil {
		t.Fatalf("resolve succeeded with %q", env)
	}
}

func TestLaunchEnvironLeavesOutWhatWasApplied(t *testing.T) {
	mu.Lock()
	prevLaunch := launch
	mu.Unlock()
	t.Cleanup(func() {
		Wait()
		mu.Lock()
		launch = prevLaunch
		mu.Unlock()
	})
	shell := fakeShell(t, `PATH='/login/bin':$PATH; export PATH
eval "$cmd"`)
	t.Setenv("SHELL", shell)
	t.Setenv("TERM", "")
	t.Setenv("PATH", "/usr/bin:/bin:/usr/sbin:/sbin")
	Start()
	Wait()

	if got := os.Getenv("PATH"); !strings.HasPrefix(got, "/login/bin:") {
		t.Fatalf("Firn's own PATH = %q, want the login one", got)
	}
	if got, _ := lookupIn(LaunchEnviron(), "PATH"); got != "/usr/bin:/bin:/usr/sbin:/sbin" {
		t.Errorf("LaunchEnviron has PATH = %q, want the one Firn was opened with", got)
	}
}

func TestStopEndsAResolutionInProgress(t *testing.T) {
	mu.Lock()
	prevLaunch := launch
	mu.Unlock()
	t.Cleanup(func() {
		Wait()
		mu.Lock()
		launch = prevLaunch
		mu.Unlock()
	})
	// Firn quitting while a startup file hangs must not leave the shell, or
	// what it started, running.
	pidFile := filepath.Join(t.TempDir(), "child.pid")
	shell := fakeShell(t, `sleep 30 &
echo $! > '`+pidFile+`'
wait`)
	t.Setenv("SHELL", shell)
	t.Setenv("TERM", "")
	Start()
	var pid int
	for deadline := time.Now().Add(5 * time.Second); pid == 0; time.Sleep(20 * time.Millisecond) {
		// The redirection creates the file before echo writes to it.
		raw, _ := os.ReadFile(pidFile)
		pid, _ = strconv.Atoi(strings.TrimSpace(string(raw)))
		if pid == 0 && time.Now().After(deadline) {
			t.Fatal("the shell never started its child")
		}
	}

	began := time.Now()
	Stop()
	waited := make(chan struct{})
	go func() { Wait(); close(waited) }()
	select {
	case <-waited:
	case <-time.After(3 * time.Second):
		t.Fatal("Wait still blocked after Stop")
	}
	if took := time.Since(began); took > 2*time.Second {
		t.Errorf("Stop took %s", took)
	}
	for end := time.Now().Add(2 * time.Second); processAlive(pid); time.Sleep(20 * time.Millisecond) {
		if time.Now().After(end) {
			t.Fatalf("the startup file's child %d outlived Stop", pid)
		}
	}
}

func TestResolveRejectsANameNoShellExports(t *testing.T) {
	// An env on PATH that prints a line of its own before the environment:
	// the environment is whole, but the payload is not only an environment.
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "env"), []byte("#!/bin/sh\nprintf '+ trace\\nX=1\\0'\nexec /usr/bin/env \"$@\"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	shell := fakeShell(t, `PATH='`+dir+`':$PATH; export PATH
eval "$cmd"`)

	if env, err := resolveWithin(t, 5*time.Second, shell, baseEnviron(t)); err == nil {
		t.Fatalf("resolve succeeded with %q", env)
	}
}

func TestResolveFailsWhenTheEnvironmentHasNoPATH(t *testing.T) {
	// Without a PATH nothing Firn starts would be found; keeping the launch
	// environment is better than applying this one.
	shell := fakeShell(t, `eval "$(printf '%s' "$cmd" | sed 's|command env -0|/usr/bin/env -0 -u PATH|')"`)

	if env, err := resolveWithin(t, 5*time.Second, shell, baseEnviron(t)); err == nil {
		t.Fatalf("resolve succeeded with %q", env)
	}
}

func TestResolveKeepsAVariableWhoseNameHasASpace(t *testing.T) {
	// Unusual but real: bash and env pass such a name through (dash drops
	// it, so an env stand-in prints it here), and it must not cost the user
	// the rest of their environment.
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "env"), []byte("#!/bin/sh\nprintf 'A B=preserved\\0'\nexec /usr/bin/env \"$@\"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	shell := fakeShell(t, `PATH='`+dir+`':$PATH; export PATH
eval "$cmd"`)

	env, err := resolveWithin(t, 5*time.Second, shell, baseEnviron(t))
	if err != nil {
		t.Fatalf("resolve: %v", err)
	}
	if v, _ := lookupIn(env, "A B"); v != "preserved" {
		t.Errorf("A B = %q, want preserved", v)
	}
}

func TestStopReturnsWithoutWaitingForTheShell(t *testing.T) {
	// Quitting calls Stop inside a fixed budget. A job a startup file put in
	// a process group of its own keeps the output open after the kill, which
	// resolution waits out; Stop must not.
	pidFile := filepath.Join(t.TempDir(), "child.pid")
	shell := fakeShell(t, `set -m
sleep 30 &
echo $! > '`+pidFile+`'
wait`)
	t.Setenv("SHELL", shell)
	t.Setenv("TERM", "")
	Start()
	var pid int
	for deadline := time.Now().Add(5 * time.Second); pid == 0; time.Sleep(20 * time.Millisecond) {
		raw, _ := os.ReadFile(pidFile)
		pid, _ = strconv.Atoi(strings.TrimSpace(string(raw)))
		if pid == 0 && time.Now().After(deadline) {
			t.Fatal("the shell never started its child")
		}
	}
	t.Cleanup(func() { _ = syscallKill(pid) })

	began := time.Now()
	Stop()
	if took := time.Since(began); took > 200*time.Millisecond {
		t.Errorf("Stop took %s", took)
	}
	Wait()
}

func TestWaitContextReportsACanceledCallerEvenWhenReady(t *testing.T) {
	// select picks at random among ready cases, so one call proves little.
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	for i := 0; i < 200; i++ {
		if err := WaitContext(ctx); err == nil {
			t.Fatalf("WaitContext returned nil for a canceled context (call %d)", i+1)
		}
	}
}
