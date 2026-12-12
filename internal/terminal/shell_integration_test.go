package terminal

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/creack/pty"
)

func TestShellKind(t *testing.T) {
	cases := []struct {
		path string
		want string
	}{
		{"/bin/zsh", "zsh"},
		{"/usr/local/bin/bash", "bash"},
		{"/bin/sh", ""},
		{"/usr/bin/fish", ""},
		{"C:\\Program Files\\Git\\bin\\bash.EXE", "bash"},
		{"/opt/homebrew/bin/ZSH", "zsh"},
		{"", ""},
	}
	for _, c := range cases {
		if got := shellKind(c.path); got != c.want {
			t.Errorf("shellKind(%q) = %q, want %q", c.path, got, c.want)
		}
	}
}

func TestEnsureWrapperFiles(t *testing.T) {
	root := t.TempDir()

	dir, err := ensureWrapperFiles(root)
	if err != nil {
		t.Fatalf("ensureWrapperFiles() error: %v", err)
	}

	if info, err := os.Stat(dir); err != nil {
		t.Fatalf("missing wrapper dir: %v", err)
	} else if info.Mode().Perm() != 0o700 {
		t.Errorf("wrapper dir perm = %o, want 700", info.Mode().Perm())
	}

	for _, name := range []string{".zshenv", ".zshrc", "firn.bashrc"} {
		p := filepath.Join(dir, name)
		info, err := os.Stat(p)
		if err != nil {
			t.Fatalf("missing %s: %v", name, err)
		}
		if info.Mode().Perm() != 0o600 {
			t.Errorf("%s perm = %o, want 600", name, info.Mode().Perm())
		}
	}

	// Content matches the embedded source.
	got, _ := os.ReadFile(filepath.Join(dir, ".zshrc"))
	if !strings.Contains(string(got), "__firn_precmd") {
		t.Error(".zshrc missing hook content")
	}

	// Idempotent: second call succeeds and dir is stable.
	dir2, err := ensureWrapperFiles(root)
	if err != nil || dir2 != dir {
		t.Fatalf("second call: dir=%q dir2=%q err=%v", dir, dir2, err)
	}

	// Content drift is repaired.
	if err := os.WriteFile(filepath.Join(dir, ".zshrc"), []byte("stale"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := ensureWrapperFiles(root); err != nil {
		t.Fatal(err)
	}
	repaired, _ := os.ReadFile(filepath.Join(dir, ".zshrc"))
	if string(repaired) == "stale" {
		t.Error("ensureWrapperFiles did not repair drifted content")
	}

	// Permission drift is repaired even when content is already current.
	bashrc := filepath.Join(dir, "firn.bashrc")
	if err := os.Chmod(bashrc, 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := ensureWrapperFiles(root); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(bashrc)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Errorf("repaired firn.bashrc perm = %o, want 600", info.Mode().Perm())
	}
}

func TestEnsureWrapperFilesConcurrent(t *testing.T) {
	root := t.TempDir()

	// Concurrent terminal creation calls ensureWrapperFiles in parallel. With
	// atomic writes none should error and every file must end up complete.
	const n = 16
	errs := make(chan error, n)
	for i := 0; i < n; i++ {
		go func() {
			_, err := ensureWrapperFiles(root)
			errs <- err
		}()
	}
	for i := 0; i < n; i++ {
		if err := <-errs; err != nil {
			t.Fatalf("concurrent ensureWrapperFiles error: %v", err)
		}
	}

	dir := filepath.Join(root, "firn-ide", "shell-integration", integrationVersion)
	for name, src := range wrapperFiles {
		want, err := integrationFS.ReadFile(src)
		if err != nil {
			t.Fatal(err)
		}
		got, err := os.ReadFile(filepath.Join(dir, name))
		if err != nil {
			t.Fatalf("read %s: %v", name, err)
		}
		if !bytes.Equal(got, want) {
			t.Errorf("%s content not complete after concurrent writes", name)
		}
	}
}

func hasArg(args []string, want string) bool {
	for _, a := range args {
		if a == want {
			return true
		}
	}
	return false
}

// unsetenv removes keys from the process env for the test's duration and
// restores them afterwards (t.Setenv records the original for cleanup).
func unsetenv(t *testing.T, keys ...string) {
	t.Helper()
	for _, k := range keys {
		t.Setenv(k, "")
		if err := os.Unsetenv(k); err != nil {
			t.Fatal(err)
		}
	}
}

// hermeticHome returns an empty HOME for a test shell whose .zshenv turns
// off the system-wide startup files zsh reads after zshenv (/etc/zshrc,
// /etc/zsh/zshrc, and the zprofile/zlogin pair for login shells). Those
// differ by host: Ubuntu's zshrc runs compinit, which on a CI runner finds an
// insecure fpath directory and stops at a y/n prompt instead of drawing the
// shell's prompt. The wrapper .zshenv sources this file before zsh reaches
// them. The global zshenv still runs first and cannot be skipped. bash never
// reads this file.
func hermeticHome(t *testing.T) string {
	t.Helper()
	home := t.TempDir()
	if err := os.WriteFile(filepath.Join(home, ".zshenv"), []byte("unsetopt GLOBAL_RCS\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	return home
}

func envValue(env []string, key string) (string, bool) {
	for i := len(env) - 1; i >= 0; i-- {
		e := env[i]
		if strings.HasPrefix(e, key+"=") {
			return strings.TrimPrefix(e, key+"="), true
		}
	}
	return "", false
}

func TestIntegratedCommandZsh(t *testing.T) {
	root := t.TempDir()
	cmd := integratedCommand("/bin/zsh", root)

	if cmd.Path != "/bin/zsh" {
		t.Errorf("Path = %q", cmd.Path)
	}
	zdot, ok := envValue(cmd.Env, "ZDOTDIR")
	if !ok || !strings.Contains(zdot, "shell-integration") {
		t.Errorf("ZDOTDIR = %q ok=%v", zdot, ok)
	}
	if _, ok := envValue(cmd.Env, "USER_ZDOTDIR"); !ok {
		t.Error("USER_ZDOTDIR not set")
	}
}

func TestIntegratedCommandBash(t *testing.T) {
	root := t.TempDir()
	cmd := integratedCommand("/usr/bin/bash", root)

	if !hasArg(cmd.Args, "--rcfile") || !hasArg(cmd.Args, "-i") {
		t.Errorf("bash args missing --rcfile/-i: %v", cmd.Args)
	}
}

func TestIntegratedCommandUnsupportedIsPlain(t *testing.T) {
	unsetenv(t, "ZDOTDIR", "USER_ZDOTDIR") // tests may run inside a Firn terminal
	root := t.TempDir()
	for _, sh := range []string{"/bin/sh", "/usr/bin/fish"} {
		cmd := integratedCommand(sh, root)
		if len(cmd.Args) != 1 {
			t.Errorf("%s: expected plain command, got args %v", sh, cmd.Args)
		}
		if _, ok := envValue(cmd.Env, "ZDOTDIR"); ok {
			t.Errorf("%s: plain command should not set ZDOTDIR, got %v", sh, cmd.Env)
		}
	}
}

// TestIntegratedCommandSetsTerminalEnv: every shell Firn starts must describe
// xterm.js, the real emulator, whatever terminal (or none, under launchd) Firn
// itself was started from. Without TERM, zsh treats the PTY as dumb and draws
// Backspace as a space (#556). Covers every exit of integratedCommand,
// including the fail-open ones.
func TestIntegratedCommandSetsTerminalEnv(t *testing.T) {
	notADir := filepath.Join(t.TempDir(), "not-a-dir")
	if err := os.WriteFile(notADir, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	shells := []struct{ name, shell, root string }{
		{"zsh", "/bin/zsh", t.TempDir()},
		{"bash", "/usr/bin/bash", t.TempDir()},
		{"unsupported", "/bin/sh", t.TempDir()},
		{"no cache root", "/bin/zsh", ""},
		{"setup failure", "/bin/zsh", notADir},
	}
	parents := []struct{ name, term, colorterm string }{
		{"parent unset", "", ""},
		{"parent differs", "screen", "24bit"},
	}
	for _, p := range parents {
		for _, s := range shells {
			t.Run(s.name+"/"+p.name, func(t *testing.T) {
				t.Setenv("FIRN_TEST_SENTINEL", "kept")
				if p.term == "" {
					unsetenv(t, "TERM", "COLORTERM")
				} else {
					t.Setenv("TERM", p.term)
					t.Setenv("COLORTERM", p.colorterm)
				}

				cmd := integratedCommand(s.shell, s.root)

				if got, ok := envValue(cmd.Env, "TERM"); got != "xterm-256color" {
					t.Errorf("TERM = %q (set=%v), want xterm-256color", got, ok)
				}
				if got, ok := envValue(cmd.Env, "COLORTERM"); got != "truecolor" {
					t.Errorf("COLORTERM = %q (set=%v), want truecolor", got, ok)
				}
				// The rest of the parent environment (PATH, HOME, ...) must survive.
				if got, _ := envValue(cmd.Env, "FIRN_TEST_SENTINEL"); got != "kept" {
					t.Errorf("FIRN_TEST_SENTINEL = %q, want parent env inherited", got)
				}
			})
		}
	}
}

func TestIntegratedCommandFailsOpen(t *testing.T) {
	// A root that cannot be created (a file, not a dir) forces ensureWrapperFiles
	// to fail; integratedCommand must still return a usable plain zsh command.
	unsetenv(t, "ZDOTDIR", "USER_ZDOTDIR") // tests may run inside a Firn terminal
	f := filepath.Join(t.TempDir(), "not-a-dir")
	if err := os.WriteFile(f, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	cmd := integratedCommand("/bin/zsh", f)
	if cmd == nil || cmd.Path == "" {
		t.Fatal("expected plain command on setup failure")
	}
	if _, ok := envValue(cmd.Env, "ZDOTDIR"); ok {
		t.Fatalf("fail-open should return a plain command without ZDOTDIR, got %v", cmd.Env)
	}
}

// The status of the command that just finished must reach the user's own
// PROMPT_COMMAND through the interactive prompt path the app really uses, not
// by calling __firn_precmd from `bash -c`.
func TestBashPromptCommandSeesOriginalStatus(t *testing.T) {
	bash, rcfile := integratedBashFiles(t)
	r := runIntegratedBash(t, bash, rcfile,
		`PROMPT_COMMAND='printf "%s\n" "$?" > "$HOME/status"'`,
		"false\nexit 0\n")
	if r.code != 0 {
		t.Fatalf("interactive shell exited %d\nstdout:\n%q\nstderr:\n%q", r.code, r.stdout, r.stderr)
	}
	gotBytes, err := os.ReadFile(filepath.Join(r.home, "status"))
	if err != nil {
		t.Fatalf("user PROMPT_COMMAND did not run: %v\nstderr:\n%q", err, r.stderr)
	}
	if got := strings.TrimSpace(string(gotBytes)); got != "1" {
		t.Fatalf("PROMPT_COMMAND saw status %q, want 1", got)
	}
}

// Bash 5.1+ lets PROMPT_COMMAND be an array, and Arch's /etc/bash.bashrc
// appends a window-title command to it whenever TERM is xterm*, which Firn
// always sets. Bash reads that file even with --rcfile, so integration must
// still turn on and every element must still run as in plain bash, each seeing
// the status of the command that just finished. Bash before 5.1 runs only the
// first element, in plain bash too. With nocasematch on, the regex [Ar] that
// refuses an associative array would also match the -a of an indexed one,
// unless nocasematch is off for that check; it must be on again afterwards.
func TestBashIntegrationKeepsArrayPromptCommand(t *testing.T) {
	bash, rcfile := integratedBashFiles(t)
	const array = `PROMPT_COMMAND+=('printf "first=%s\n" "$?" >> "$HOME/log"; true' 'printf "second=%s\n" "$?" >> "$HOME/log"')` + "\n"
	// The blank line catches a C marker printed at the prompt by an element
	// that runs after Firn's last step: anywhere else that only moves the
	// next command's C earlier, and the sequence looks the same.
	const commands = "false\n\necho \"on=${FIRN_SHELL_INTEGRATION-}\"\nshopt -q nocasematch && echo nocasematch-on\nexit 0\n"
	for name, optsRC := range map[string]string{"default": "", "nocasematch": "shopt -s nocasematch\n"} {
		plain := runIntegratedBash(t, bash, "", optsRC+array, commands)
		wantLog := readHomeFile(plain.home, "log")
		if !strings.Contains(wantLog, "first=1\n") {
			t.Fatalf("%s: plain bash log = %q; the test premise is wrong", name, wantLog)
		}
		// On the DEBUG-trap path, Firn's last step must run after every
		// element, or an element after it gets the next command's C marker.
		shoptStatus := "D;1"
		if name == "nocasematch" {
			shoptStatus = "D;0"
		}
		wantMarkers := []string{"D;0", "A", "C", "D;1", "A", "D;1", "A", "C", "D;0", "A", "C", shoptStatus, "A", "C"}
		for path, pathRC := range markerPaths {
			t.Run(name+"/"+path, func(t *testing.T) {
				r := runIntegratedBashMerged(t, bash, rcfile, pathRC+optsRC+array, commands)
				if r.code != 0 || !strings.Contains(r.stdout, "on=1\n") {
					t.Fatalf("exit %d, want 0 with the integration on:\n%q", r.code, r.stdout)
				}
				// A whole line: the merged output also has bash's echo of the command.
				on := regexp.MustCompile(`(?m)^nocasematch-on$`).MatchString(oscMarker.ReplaceAllString(r.stdout, ""))
				if on != (name == "nocasematch") {
					t.Fatalf("nocasematch on = %v after startup, want %v:\n%q", on, name == "nocasematch", r.stdout)
				}
				if got := readHomeFile(r.home, "log"); got != wantLog {
					t.Fatalf("log = %q, want %q (plain bash)", got, wantLog)
				}
				if got := markers(r.stdout); !slices.Equal(got, wantMarkers) {
					t.Fatalf("markers = %q, want %q\noutput:\n%q", got, wantMarkers, r.stdout)
				}
			})
		}
	}
}

// A PROMPT_COMMAND that cannot be replaced safely (readonly, associative array,
// or nameref) must leave integration off without errors, so a `set -e` rc file
// survives. So must an indexed array that changes what is assigned to it
// (integer or uppercase): Firn's steps go into its first element, and would not
// run.
func TestBashIntegrationSkipsUnreplaceablePromptCommand(t *testing.T) {
	bash, err := exec.LookPath("bash")
	if err != nil {
		t.Skip("bash not installed")
	}

	dir, err := ensureWrapperFiles(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}

	for name, rc := range map[string]string{
		"readonly string": `declare -r PROMPT_COMMAND='true'; set -e`,
		"readonly array":  `declare -ar PROMPT_COMMAND=('true'); set -e`,
		"associative":     `declare -A PROMPT_COMMAND=([x]='true'); set -e`,
		"nameref":         `declare -r target='true'; declare -n PROMPT_COMMAND=target; set -e`,
		"integer array":   `declare -ai PROMPT_COMMAND=(1); set -e`,
		"uppercase array": `declare -au PROMPT_COMMAND=('true'); set -e`,
	} {
		t.Run(name, func(t *testing.T) {
			if name == "associative" && exec.Command(bash, "-c", "declare -A x").Run() != nil {
				t.Skip("bash has no associative arrays (bash 3.2)")
			}
			if name == "nameref" && exec.Command(bash, "-c", "declare -n x").Run() != nil {
				t.Skip("bash has no namerefs (bash before 4.3)")
			}
			if name == "uppercase array" && exec.Command(bash, "-c", "declare -u x").Run() != nil {
				t.Skip("bash has no uppercase attribute (bash 3.2)")
			}
			home := t.TempDir()
			if err := os.WriteFile(filepath.Join(home, ".bashrc"), []byte(rc), 0o600); err != nil {
				t.Fatal(err)
			}
			cmd := exec.Command(
				bash,
				"--noprofile",
				"--norc",
				"-c",
				`source "$1"; [[ -z $FIRN_SHELL_INTEGRATION ]] || exit 3; echo survived`,
				"bash",
				filepath.Join(dir, "firn.bashrc"),
			)
			cmd.Env = append(cleanShellEnv(), "HOME="+home)
			out, err := cmd.CombinedOutput()
			if err != nil || string(out) != "survived\n" {
				t.Fatalf("want clean skip, got err=%v output=%q", err, out)
			}
		})
	}
}

// TestIntegratedShellEmitsOSC133 spawns the integrated shell in a real PTY and
// asserts the embedded scripts emit the OSC 133 "command finished" marker with a
// non-zero exit code. PTY-gated (skipped on headless CI) and shell-gated via
// LookPath. Reads until the marker appears or a timeout fires — no fixed sleeps.
func TestIntegratedShellEmitsOSC133(t *testing.T) {
	requirePTY(t)

	for _, shell := range []string{"bash", "zsh"} {
		t.Run(shell, func(t *testing.T) {
			path, err := exec.LookPath(shell)
			if err != nil {
				t.Skipf("%s not installed", shell)
			}

			cmd := integratedCommand(path, t.TempDir())

			// Make the spawned shell hermetic: point HOME / USER_ZDOTDIR at an
			// empty dir so it does not source the developer's real rc files
			// (p10k, nvm, input-blocking prompts) or the host's global zshrc,
			// either of which would make this flaky.
			hermetic := hermeticHome(t)
			// Keep what integratedCommand set (ZDOTDIR for zsh, TERM, COLORTERM)
			// and only drop the variables that would change the wrapper's
			// behaviour; an exported SHELLOPTS or BASHOPTS turns those options
			// on before the shell reads any rc file.
			cmd.Env = append(withoutShellVars(cmd.Env), "HOME="+hermetic, "USER_ZDOTDIR="+hermetic)

			ptmx, err := pty.Start(cmd)
			if err != nil {
				t.Fatalf("pty.Start(%s) error: %v", shell, err)
			}
			defer func() {
				_ = ptmx.Close()
				_ = cmd.Process.Kill()
				_ = cmd.Wait()
			}()

			// `( false )` exits 1; precmd emits "\e]133;D;1\a" on the next prompt.
			// It must be marked as started first, though bash only can from PS0,
			// which arrived in bash 4.4.
			wantStart := shell == "zsh" || bashHasPS0(t, path)
			if _, err := ptmx.Write([]byte("( false )\nexit\n")); err != nil {
				t.Fatalf("write: %v", err)
			}

			want := []byte(oscDone1)
			result := make(chan []byte, 1)
			go func() {
				var seen []byte
				buf := make([]byte, 4096)
				for {
					n, err := ptmx.Read(buf)
					if n > 0 {
						seen = append(seen, buf[:n]...)
						if bytes.Contains(seen, want) {
							result <- seen
							return
						}
					}
					if err != nil {
						result <- nil
						return
					}
				}
			}()

			select {
			case seen := <-result:
				if seen == nil {
					t.Fatalf("%s: shell exited before emitting OSC 133 D;1 marker", shell)
				}
				if c := bytes.Index(seen, []byte(oscC)); wantStart && (c < 0 || c > bytes.Index(seen, want)) {
					t.Fatalf("%s: no OSC 133 C marker before D;1:\n%q", shell, seen)
				}
			case <-time.After(5 * time.Second):
				t.Fatalf("%s: timed out waiting for OSC 133 D;1 marker", shell)
			}
		})
	}
}

// --- interactive bash harness ---
//
// The cases below run the integration the way the app does: an interactive
// bash started with the wrapper rcfile and the commands fed on stdin. No PTY is
// needed, so this runs on headless CI. Bash echoes the commands and the prompt
// on stderr; the OSC 133 markers are printed on stdout.

const (
	oscC     = "\033]133;C\007"
	oscDone1 = "\033]133;D;1\007"
)

type bashRun struct {
	stdout string
	stderr string
	code   int
	home   string
}

// runIntegratedBash starts an interactive bash and feeds it commands on stdin.
// userBashrc, when set, is written to the shell's $HOME/.bashrc, which is how a
// user's own options and prompt commands reach the integration: the wrapper
// rcfile sources it first. A non-empty rcfile is the wrapper file the app
// installs; an empty one runs plain bash from the same .bashrc instead, which
// gives each test a plain-bash baseline to compare against.
func runIntegratedBash(t *testing.T, bash, rcfile, userBashrc, commands string) bashRun {
	t.Helper()
	return runBash(t, bash, rcfile, userBashrc, commands, false)
}

// runIntegratedBashMerged is runIntegratedBash with stdout and stderr on one
// pipe, as they are on a terminal. Bash prints PS0 and the prompt on stderr and
// the prompt command's markers on stdout, so only one stream keeps the markers
// in the order the terminal sees them. Everything is in stdout.
func runIntegratedBashMerged(t *testing.T, bash, rcfile, userBashrc, commands string) bashRun {
	t.Helper()
	return runBash(t, bash, rcfile, userBashrc, commands, true)
}

func runBash(t *testing.T, bash, rcfile, userBashrc, commands string, merged bool) bashRun {
	t.Helper()
	home := t.TempDir()
	userRC := filepath.Join(home, ".bashrc")
	if userBashrc != "" {
		if err := os.WriteFile(userRC, []byte(userBashrc), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if rcfile == "" {
		if _, err := os.Stat(userRC); err != nil {
			if err := os.WriteFile(userRC, nil, 0o600); err != nil {
				t.Fatal(err)
			}
		}
		rcfile = userRC
	}
	cmd := exec.Command(bash, "--noprofile", "--rcfile", rcfile, "-i")
	cmd.Env = append(cleanShellEnv(), "HOME="+home, "TERM=dumb")
	cmd.Stdin = strings.NewReader(commands)
	var outBuf, errBuf bytes.Buffer
	cmd.Stdout = &outBuf
	cmd.Stderr = &errBuf
	if merged {
		cmd.Stderr = &outBuf
	}
	code := 0
	if err := cmd.Run(); err != nil {
		var exitErr *exec.ExitError
		if !errors.As(err, &exitErr) {
			t.Fatalf("interactive bash failed to run: %v", err)
		}
		code = exitErr.ExitCode()
	}
	return bashRun{stdout: outBuf.String(), stderr: errBuf.String(), code: code, home: home}
}

// withoutShellVars drops the variables a Firn terminal, or the developer's own
// shell, may already have set; any of them would change what the wrapper file
// does in the test shell.
func withoutShellVars(env []string) []string {
	drop := map[string]bool{
		"FIRN_SHELL_INTEGRATION": true,
		"BASH_ENV":               true,
		"ENV":                    true,
		"PROMPT_COMMAND":         true,
		"PS0":                    true,
		"PS1":                    true,
		"SHELLOPTS":              true,
		"BASHOPTS":               true,
	}
	out := make([]string, 0, len(env))
	for _, kv := range env {
		if k, _, ok := strings.Cut(kv, "="); ok && drop[k] {
			continue
		}
		out = append(out, kv)
	}
	return out
}

// cleanShellEnv is the process environment with those variables dropped.
func cleanShellEnv() []string {
	return withoutShellVars(os.Environ())
}

// integratedBashFiles returns the bash binary and the wrapper rcfile the app
// installs, skipping the test when bash is not available.
func integratedBashFiles(t *testing.T) (bash, rcfile string) {
	t.Helper()
	bash, err := exec.LookPath("bash")
	if err != nil {
		t.Skip("bash not installed")
	}
	dir, err := ensureWrapperFiles(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	return bash, filepath.Join(dir, "firn.bashrc")
}

// bashVersion reads BASH_VERSINFO from the bash itself rather than probing for
// features: bash 3.2 and 4.2 accept a PROMPT_COMMAND+=() assignment and keep
// the array, but run only its first element as the prompt command, so a probe
// cannot tell them apart from 5.1.
func bashVersion(t *testing.T, bash string) (major, minor int) {
	t.Helper()
	cmd := exec.Command(bash, "-c", `echo "${BASH_VERSINFO[0]} ${BASH_VERSINFO[1]}"`)
	cmd.Env = cleanShellEnv()
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("bash version probe failed for %s: %v", bash, err)
	}
	if _, err := fmt.Sscanf(strings.TrimSpace(string(out)), "%d %d", &major, &minor); err != nil {
		t.Fatalf("bash version probe for %s printed %q, want two numbers", bash, strings.TrimSpace(string(out)))
	}
	return major, minor
}

// promptCommandArrays reports whether this bash runs every element of an array
// PROMPT_COMMAND, which arrived in bash 5.1.
func promptCommandArrays(t *testing.T, bash string) bool {
	t.Helper()
	major, minor := bashVersion(t, bash)
	return major > 5 || (major == 5 && minor >= 1)
}

// bashHasPS0 reports whether this bash prints PS0 after it reads a command and
// before it runs it, which arrived in bash 4.4.
func bashHasPS0(t *testing.T, bash string) bool {
	t.Helper()
	major, minor := bashVersion(t, bash)
	return major > 4 || (major == 4 && minor >= 4)
}

var oscMarker = regexp.MustCompile("\033\\]133;([^\007]*)\007")

// markers lists the OSC 133 markers in s in order, as "A", "C" or "D;1".
func markers(s string) []string {
	var out []string
	for _, m := range oscMarker.FindAllStringSubmatch(s, -1) {
		out = append(out, m[1])
	}
	return out
}

// markerPaths are the two ways the wrapper marks a command as started, as user
// rc prefixes: PS0 on bash 4.4+, and the DEBUG trap on older bash. A readonly
// PS0 forces the DEBUG trap on any bash, so CI, whose bash is new, runs both.
var markerPaths = map[string]string{
	"default":    "",
	"DEBUG trap": "declare -r PS0=''\n",
}

// TestBashIntegrationOptionsTypedAtPrompt: set -u, set -e and set -T typed at
// the prompt must leave the shell working and the markers correct. Before the
// fix, an empty prompt-command array made every prompt print "unbound
// variable" under set -u on bash 4.3 and older.
func TestBashIntegrationOptionsTypedAtPrompt(t *testing.T) {
	bash, rcfile := integratedBashFiles(t)
	r := runIntegratedBash(t, bash, rcfile, "", strings.Join([]string{
		"set -u",
		"false",
		"echo typed-nounset-ok",
		"set -e",
		"! true",
		"echo typed-errexit-ok",
		"set -T",
		"echo typed-functrace-ok",
		"exit 0",
	}, "\n")+"\n")
	if r.code != 0 {
		t.Fatalf("interactive shell exited %d\nstdout:\n%q\nstderr:\n%q", r.code, r.stdout, r.stderr)
	}
	if strings.Contains(r.stderr, "unbound variable") {
		t.Fatalf("nounset reported an unbound variable:\n%q", r.stderr)
	}
	for _, want := range []string{"typed-nounset-ok", "typed-errexit-ok", "typed-functrace-ok", oscDone1} {
		if !strings.Contains(r.stdout, want) {
			t.Fatalf("stdout lacks %q:\n%q", want, r.stdout)
		}
	}
}

// TestBashIntegrationOptionsInBashrc: the wrapper rcfile sources ~/.bashrc
// first, so options set there must not stop the integration from installing.
func TestBashIntegrationOptionsInBashrc(t *testing.T) {
	bash, rcfile := integratedBashFiles(t)
	r := runIntegratedBash(t, bash, rcfile, "set -u\nset -e\nset -T\n",
		`echo "installed=${FIRN_SHELL_INTEGRATION-}"`+"\nexit 0\n")
	if r.code != 0 {
		t.Fatalf("interactive shell exited %d\nstdout:\n%q\nstderr:\n%q", r.code, r.stdout, r.stderr)
	}
	if strings.Contains(r.stderr, "unbound variable") {
		t.Fatalf("nounset reported an unbound variable:\n%q", r.stderr)
	}
	if !strings.Contains(r.stdout, "installed=1") {
		t.Fatalf("integration did not install with options set in .bashrc:\n%q", r.stdout)
	}
}

// TestBashIntegrationPromptSubstitutionUnderFunctrace: with set -T a command
// substitution in PS1 runs in a subshell that inherits the DEBUG trap, so it
// must not print a C marker into the prompt. One marker per command, no more.
func TestBashIntegrationPromptSubstitutionUnderFunctrace(t *testing.T) {
	bash, rcfile := integratedBashFiles(t)
	for name, userRC := range markerPaths {
		t.Run(name, func(t *testing.T) {
			r := runIntegratedBash(t, bash, rcfile, userRC+"set -T\nPS1='($(printf sub))$ '\n", "true\nexit 0\n")
			if r.code != 0 {
				t.Fatalf("interactive shell exited %d\nstdout:\n%q\nstderr:\n%q", r.code, r.stdout, r.stderr)
			}
			// The prompt is written on stderr. A marker before "sub" means the
			// DEBUG trap ran inside the PS1 command substitution and its output
			// was captured into the prompt text.
			if strings.Contains(r.stderr, oscC+"sub") {
				t.Fatalf("C marker inside the prompt text:\n%q", r.stderr)
			}
			// C comes from the DEBUG trap on stdout, or from PS0 on stderr.
			if got, want := strings.Count(r.stdout+r.stderr, oscC), 2; got != want {
				t.Fatalf("C markers = %d, want %d (one per command):\nstdout:\n%q\nstderr:\n%q", got, want, r.stdout, r.stderr)
			}
		})
	}
}

// TestBashIntegrationFunctraceBlankPromptHasNoMarker: with set -T the DEBUG
// trap also runs inside __firn_precmd, so a blank Enter must not produce a C
// marker. Only the final `exit 0` is a command here.
func TestBashIntegrationFunctraceBlankPromptHasNoMarker(t *testing.T) {
	bash, rcfile := integratedBashFiles(t)
	r := runIntegratedBash(t, bash, rcfile, "set -T\n", "\n\nexit 0\n")
	if r.code != 0 {
		t.Fatalf("interactive shell exited %d\nstdout:\n%q\nstderr:\n%q", r.code, r.stdout, r.stderr)
	}
	if got := strings.Count(r.stdout+r.stderr, oscC); got != 1 {
		t.Fatalf("C markers = %d, want 1 (blank prompts are not commands):\nstdout:\n%q\nstderr:\n%q", got, r.stdout, r.stderr)
	}
}

// TestBashIntegrationMarksEachCommandOnce: every command gets exactly one C
// before its D, and a blank or comment-only line gets none, on both marker
// paths, also when the user's own prompt commands run after Firn's step at a
// blank line. Under set -x bash prints each line of the prompt command, which
// must not put a marker's raw bytes on the terminal.
func TestBashIntegrationMarksEachCommandOnce(t *testing.T) {
	bash, rcfile := integratedBashFiles(t)
	for path, pathRC := range markerPaths {
		for opts, optsRC := range map[string]string{
			"no options": "", "functrace": "set -T\n", "xtrace": "set -x\n", "prompt command": "PROMPT_COMMAND=:\n",
		} {
			t.Run(path+"/"+opts, func(t *testing.T) {
				userRC := pathRC + optsRC
				r := runIntegratedBashMerged(t, bash, rcfile, userRC, "false\n\n# note\necho ran\nexit 0\n")
				if r.code != 0 {
					t.Fatalf("interactive shell exited %d:\n%q", r.code, r.stdout)
				}
				want := []string{
					"D;0", "A", // first prompt
					"C", "D;1", "A", // false
					"D;1", "A", // blank line
					"D;1", "A", // comment
					"C", "D;0", "A", // echo ran
					"C", // exit 0
				}
				if got := markers(r.stdout); !slices.Equal(got, want) {
					t.Fatalf("markers = %q, want %q\noutput:\n%q", got, want, r.stdout)
				}
			})
		}
	}
}

// TestBashIntegrationMarksSubshellCommands: a command line that starts with a
// subshell runs no simple command in the shell itself, so the DEBUG trap never
// marks it; on bash 4.4+ PS0 must. Without the C the terminal shows no exit bar
// and does not refresh Git after (cd repo && git commit).
func TestBashIntegrationMarksSubshellCommands(t *testing.T) {
	bash, rcfile := integratedBashFiles(t)
	if !bashHasPS0(t, bash) {
		t.Skip("bash before 4.4 has no PS0; subshell-first commands stay unmarked there")
	}
	for name, userRC := range map[string]string{"no options": "", "functrace": "set -T\n", "xtrace": "set -x\n"} {
		t.Run(name, func(t *testing.T) {
			r := runIntegratedBashMerged(t, bash, rcfile, userRC, "( false )\n(cd / && false)\nexit 0\n")
			if r.code != 0 {
				t.Fatalf("interactive shell exited %d:\n%q", r.code, r.stdout)
			}
			want := []string{
				"D;0", "A",
				"C", "D;1", "A", // ( false )
				"C", "D;1", "A", // (cd / && false)
				"C", // exit 0
			}
			if got := markers(r.stdout); !slices.Equal(got, want) {
				t.Fatalf("markers = %q, want %q\noutput:\n%q", got, want, r.stdout)
			}
		})
	}
}

// TestBashIntegrationKeepsUserPS0: the user's own PS0 still prints, and the C
// marker follows it exactly once, including after PS0 is replaced, appended to
// or unset at the prompt. set -u checks that an unset PS0 is not an error.
func TestBashIntegrationKeepsUserPS0(t *testing.T) {
	bash, rcfile := integratedBashFiles(t)
	if !bashHasPS0(t, bash) {
		t.Skip("bash before 4.4 has no PS0")
	}
	r := runIntegratedBashMerged(t, bash, rcfile, "set -u\nPS0='[ps0-a]'\n", strings.Join([]string{
		"true",
		"PS0='[ps0-b]'",
		"true",
		"PS0+='[more]'",
		"true",
		"unset PS0",
		"true",
		"exit 0",
	}, "\n")+"\n")
	if r.code != 0 {
		t.Fatalf("interactive shell exited %d:\n%q", r.code, r.stdout)
	}
	if strings.Contains(r.stdout, "unbound variable") {
		t.Fatalf("nounset reported an unbound variable:\n%q", r.stdout)
	}
	want := []string{"D;0", "A"}
	for range 7 {
		want = append(want, "C", "D;0", "A")
	}
	want = append(want, "C")
	if got := markers(r.stdout); !slices.Equal(got, want) {
		t.Fatalf("markers = %q, want %q\noutput:\n%q", got, want, r.stdout)
	}
	for _, text := range []string{"[ps0-a]" + oscC, "[ps0-b]" + oscC, "[ps0-b][more]" + oscC} {
		if !strings.Contains(r.stdout, text) {
			t.Fatalf("output lacks %q:\n%q", text, r.stdout)
		}
	}
}

// TestBashIntegrationPromptCommandSetsPS0: a prompt command from ~/.bashrc
// that rewrites PS0 at every prompt runs after Firn's step, as in plain bash,
// so PS0 prints as it set it. That drops the C marker Firn added just before
// (a known limit), but every prompt must still report the finished status.
func TestBashIntegrationPromptCommandSetsPS0(t *testing.T) {
	bash, rcfile := integratedBashFiles(t)
	if !bashHasPS0(t, bash) {
		t.Skip("bash before 4.4 has no PS0")
	}
	r := runIntegratedBashMerged(t, bash, rcfile, `PROMPT_COMMAND='PS0="[pc]"'`+"\n", "( false )\nexit 0\n")
	if r.code != 0 || !strings.Contains(r.stdout, "[pc]") {
		t.Fatalf("interactive shell exited %d, want 0 with the prompt command's PS0 printed:\n%q", r.code, r.stdout)
	}
	// PS0 is rewritten before every command, so no command gets a C.
	if got, want := markers(r.stdout), []string{"D;0", "A", "D;1", "A"}; !slices.Equal(got, want) {
		t.Fatalf("markers = %q, want %q\noutput:\n%q", got, want, r.stdout)
	}
}

// TestBashIntegrationReadonlyPS0: a readonly PS0 cannot carry the marker, and
// assigning it at every prompt would end a set -e shell at its first prompt.
// Commands must still be marked, by the DEBUG trap instead.
func TestBashIntegrationReadonlyPS0(t *testing.T) {
	bash, rcfile := integratedBashFiles(t)
	r := runIntegratedBashMerged(t, bash, rcfile, "declare -r PS0=''\nset -e\n", "true\nexit 0\n")
	if r.code != 0 {
		t.Fatalf("interactive shell exited %d:\n%q", r.code, r.stdout)
	}
	want := []string{"D;0", "A", "C", "D;0", "A", "C"}
	if got := markers(r.stdout); !slices.Equal(got, want) {
		t.Fatalf("markers = %q, want %q\noutput:\n%q", got, want, r.stdout)
	}
}

// TestBashIntegrationLeavesNamerefPS0Alone: a PS0 declared as a nameref points
// at a variable of the user's own. The wrapper must not write its marker
// through it into that variable; the DEBUG trap marks commands instead.
func TestBashIntegrationLeavesNamerefPS0Alone(t *testing.T) {
	bash, rcfile := integratedBashFiles(t)
	if !bashHasPS0(t, bash) {
		t.Skip("bash before 4.4 has no PS0")
	}
	r := runIntegratedBashMerged(t, bash, rcfile, "ps0_target='[t]'\ndeclare -n PS0=ps0_target\n",
		"printf 'target=%s\\n' \"$ps0_target\"\nexit 0\n")
	if r.code != 0 || !strings.Contains(r.stdout, "target=[t]\n") {
		t.Fatalf("shell exited %d, want 0 and the nameref's target unchanged:\n%q", r.code, r.stdout)
	}
	want := []string{"D;0", "A", "C", "D;0", "A", "C"}
	if got := markers(r.stdout); !slices.Equal(got, want) {
		t.Fatalf("markers = %q, want %q\noutput:\n%q", got, want, r.stdout)
	}
}

func TestBashIntegrationPS0Attributes(t *testing.T) {
	bash, rcfile := integratedBashFiles(t)
	if !bashHasPS0(t, bash) {
		t.Skip("bash before 4.4 has no PS0")
	}
	// An arithmetic assignment error can send interactive bash straight back
	// to PROMPT_COMMAND without reading input. Bound that loop in the fixture.
	const userRC = "set -eu\nvisits=0\nPROMPT_COMMAND='(( ++visits <= 6 )) || exit 90'\n"
	// A PS0 that cannot carry the marker from startup puts Firn on its DEBUG
	// trap, which marks commands. One that stops taking the marker later, after
	// a first command that PS0 still marked, leaves commands unmarked: Firn
	// does not switch to its trap partway through a session.
	for _, tc := range []struct {
		name, declaration, firstCommand, printedPS0 string
		marked                                      bool
	}{
		{"readonly keeps marker", "PS0='[before]'", "readonly PS0", "[before]", true},
		{"readonly replaces marker", "", "readonly PS0='[frozen]'", "[frozen]", false},
		{"integer", "declare -i PS0=17", "true", "17", true},
		{"lowercase", "declare -l PS0=BEFORE", "true", "before", true},
		{"unset integer", "declare -i PS0", "true", "", true},
		{"late integer", "", "declare -i PS0=17", "17", false},
		{"late lowercase", "", "declare -l PS0=BEFORE", "before", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			commands := tc.firstCommand + "\n\nprintf 'ran-%s\\n' command\nexit 0\n"
			r := runIntegratedBashMerged(t, bash, rcfile, userRC+tc.declaration+"\n", commands)
			wantText := tc.printedPS0 + "ran-command\n"
			want := []string{"D;0", "A", "C", "D;0", "A", "D;0", "A", "D;0", "A"}
			if tc.marked {
				wantText = tc.printedPS0 + oscC + "ran-command\n"
				want = []string{"D;0", "A", "C", "D;0", "A", "D;0", "A", "C", "D;0", "A", "C"}
			}
			if r.code != 0 || !strings.Contains(r.stdout, wantText) {
				t.Fatalf("shell exited %d, want 0 and %q:\n%q", r.code, wantText, r.stdout)
			}
			for _, diagnostic := range []string{"readonly variable", "invalid arithmetic operator", "unbound variable"} {
				if strings.Contains(r.stdout, diagnostic) {
					t.Fatalf("shell reported %q:\n%q", diagnostic, r.stdout)
				}
			}
			if got := markers(r.stdout); !slices.Equal(got, want) {
				t.Fatalf("markers = %q, want %q\noutput:\n%q", got, want, r.stdout)
			}
		})
	}
}

// TestBashIntegrationLatePS0LeavesTrapAndPromptCommand: when PS0 stops taking
// the marker partway through a session, Firn sets no DEBUG trap and adds no
// step to PROMPT_COMMAND, so a PROMPT_COMMAND made readonly by then is no
// problem either, also under set -e.
func TestBashIntegrationLatePS0LeavesTrapAndPromptCommand(t *testing.T) {
	bash, rcfile := integratedBashFiles(t)
	if !bashHasPS0(t, bash) {
		t.Skip("bash before 4.4 has no PS0")
	}
	for name, freeze := range map[string]string{"writable": "", "readonly": "readonly PROMPT_COMMAND\n"} {
		t.Run(name, func(t *testing.T) {
			r := runIntegratedBash(t, bash, rcfile, "set -e\n",
				"before=$PROMPT_COMMAND\n"+freeze+"readonly PS0=''\n"+
					"echo \"trap=[$(trap -p DEBUG)]\"\n[[ $PROMPT_COMMAND == \"$before\" ]] && echo same-prompt-command\nexit 0\n")
			if r.code != 0 || !strings.Contains(r.stdout, "trap=[]\n") || !strings.Contains(r.stdout, "same-prompt-command\n") ||
				strings.Contains(r.stderr, "readonly variable") {
				t.Fatalf("exit %d, want 0, no DEBUG trap, PROMPT_COMMAND unchanged and no error\nstdout:\n%q\nstderr:\n%q", r.code, r.stdout, r.stderr)
			}
		})
	}
}

// userDebugTrap stands in for a DEBUG trap set while ~/.bashrc runs: it logs
// every command it sees to $HOME/debug-trap.
const userDebugTrap = `trap 'printf "%s\n" "$BASH_COMMAND" >> "$HOME/debug-trap"' DEBUG` + "\n"

// requireDebugTrapRan fails unless the user's DEBUG trap ran for each command.
func requireDebugTrapRan(t *testing.T, home string, commands ...string) {
	t.Helper()
	log, err := os.ReadFile(filepath.Join(home, "debug-trap"))
	if err != nil {
		t.Fatalf("the user's DEBUG trap never ran: %v", err)
	}
	lines := strings.Split(string(log), "\n")
	for _, c := range commands {
		if !slices.Contains(lines, c) {
			t.Fatalf("the user's DEBUG trap did not run for %q:\n%s", c, log)
		}
	}
}

// TestBashIntegrationKeepsUserDebugTrap: a DEBUG trap of the user's own must
// keep running for every command. Bash 4.4+ marks commands from PS0 and needs
// no trap, so the integration turns on beside it. Where the wrapper needs its
// own DEBUG trap (bash before 4.4, or a PS0 that cannot carry the marker),
// that trap would replace the user's, so the integration stays off and leaves
// none of its functions or variables behind.
func TestBashIntegrationKeepsUserDebugTrap(t *testing.T) {
	bash, rcfile := integratedBashFiles(t)
	for path, pathRC := range markerPaths {
		for opts, optsRC := range map[string]string{"no options": "", "functrace": "set -T\n", "xtrace": "set -x\n"} {
			t.Run(path+"/"+opts, func(t *testing.T) {
				r := runIntegratedBashMerged(t, bash, rcfile, pathRC+optsRC+userDebugTrap,
					"false\necho ran\necho \"leftover=[$(compgen -A function -A variable __firn)]\"\nexit 0\n")
				if r.code != 0 {
					t.Fatalf("interactive shell exited %d:\n%q", r.code, r.stdout)
				}
				var want []string
				if path == "default" && bashHasPS0(t, bash) {
					want = []string{"D;0", "A", "C", "D;1", "A", "C", "D;0", "A", "C", "D;0", "A", "C"}
				} else if !strings.Contains(r.stdout, "leftover=[]\n") {
					t.Fatalf("integration stayed off but left functions or variables behind:\n%q", r.stdout)
				}
				if got := markers(r.stdout); !slices.Equal(got, want) {
					t.Fatalf("markers = %q, want %q\noutput:\n%q", got, want, r.stdout)
				}
				requireDebugTrapRan(t, r.home, "false", "echo ran")
			})
		}
	}
}

// TestBashIntegrationKeepsUserDebugTrapWithNocasematch: the startup check reads
// PS0's attributes case-sensitively. With nocasematch on, the "a" of an indexed
// array PS0 would match the "A" of an associative one, which cannot carry the
// marker, and turn the integration off beside the user's trap.
func TestBashIntegrationKeepsUserDebugTrapWithNocasematch(t *testing.T) {
	bash, rcfile := integratedBashFiles(t)
	if !bashHasPS0(t, bash) {
		t.Skip("bash before 4.4 has no PS0")
	}
	r := runIntegratedBashMerged(t, bash, rcfile, "shopt -s nocasematch\nPS0=('[arr]')\n"+userDebugTrap, "false\nexit 0\n")
	if r.code != 0 {
		t.Fatalf("interactive shell exited %d:\n%q", r.code, r.stdout)
	}
	want := []string{"D;0", "A", "C", "D;1", "A", "C"}
	if got := markers(r.stdout); !slices.Equal(got, want) {
		t.Fatalf("markers = %q, want %q\noutput:\n%q", got, want, r.stdout)
	}
	if !strings.Contains(r.stdout, "[arr]"+oscC) {
		t.Fatalf("output lacks %q:\n%q", "[arr]"+oscC, r.stdout)
	}
	requireDebugTrapRan(t, r.home, "false")
}

// TestBashIntegrationPosixMode: in posix mode bash 5.1+ prints "trap -- - DEBUG"
// for a DEBUG trap that is not set. That is no trap of the user's, so the
// integration must turn on, on both marker paths.
func TestBashIntegrationPosixMode(t *testing.T) {
	bash, rcfile := integratedBashFiles(t)
	for path, pathRC := range markerPaths {
		for opts, optsRC := range map[string]string{"no options": "", "functrace": "set -T\n", "xtrace": "set -x\n"} {
			t.Run(path+"/"+opts, func(t *testing.T) {
				r := runIntegratedBashMerged(t, bash, rcfile, pathRC+"set -o posix\n"+optsRC, "false\necho ran\nexit 0\n")
				if r.code != 0 {
					t.Fatalf("interactive shell exited %d:\n%q", r.code, r.stdout)
				}
				want := []string{"D;0", "A", "C", "D;1", "A", "C", "D;0", "A", "C"}
				if got := markers(r.stdout); !slices.Equal(got, want) {
					t.Fatalf("markers = %q, want %q\noutput:\n%q", got, want, r.stdout)
				}
			})
		}
	}
}

// TestBashIntegrationLatePS0KeepsUserDebugTrap: when PS0 stops taking the
// marker after startup, commands go unmarked and a DEBUG trap of the user's
// keeps running for each of them.
func TestBashIntegrationLatePS0KeepsUserDebugTrap(t *testing.T) {
	bash, rcfile := integratedBashFiles(t)
	if !bashHasPS0(t, bash) {
		t.Skip("bash before 4.4 has no PS0")
	}
	// Posix mode too: there bash 5.1+ prints "trap -- - DEBUG" for no trap,
	// and a real trap must still count as one.
	for mode, modeRC := range map[string]string{"default": "", "posix": "set -o posix\n"} {
		t.Run(mode, func(t *testing.T) {
			r := runIntegratedBashMerged(t, bash, rcfile, modeRC+userDebugTrap, "readonly PS0=''\nfalse\necho ran\nexit 0\n")
			if r.code != 0 {
				t.Fatalf("interactive shell exited %d:\n%q", r.code, r.stdout)
			}
			want := []string{
				"D;0", "A",
				"C", "D;0", "A", // readonly PS0='': PS0 still had the marker
				"D;1", "A", // false
				"D;0", "A", // echo ran
			}
			if got := markers(r.stdout); !slices.Equal(got, want) {
				t.Fatalf("markers = %q, want %q\noutput:\n%q", got, want, r.stdout)
			}
			requireDebugTrapRan(t, r.home, "false", "echo ran")
		})
	}
}

// userPreexec is the hand-rolled preexec that many ~/.bashrc files carry: a
// prompt command arms a flag, and the DEBUG trap acts on the next command and
// clears it, so the hook runs once for each command typed.
const userPreexec = `__u_armed=
__u_arm() { __u_armed=1; }
__u_preexec() {
  [[ -n $__u_armed ]] || return 0
  __u_armed=
  printf '%s\n' "$BASH_COMMAND" >> "$HOME/preexec"
}
PROMPT_COMMAND=__u_arm
trap '__u_preexec' DEBUG
`

// TestBashIntegrationUserPreexecSeesEachCommand: a DEBUG trap that acts once
// per command, armed by a prompt command, must see the same commands as in
// plain bash. Any step of Firn's that PROMPT_COMMAND runs after that prompt
// command reaches the trap first and uses up the flag.
func TestBashIntegrationUserPreexecSeesEachCommand(t *testing.T) {
	bash, rcfile := integratedBashFiles(t)
	const commands = "echo one\nfalse\necho two\nexit 0\n"
	readLog := func(home string) string {
		b, _ := os.ReadFile(filepath.Join(home, "preexec"))
		return string(b)
	}
	plain := runIntegratedBash(t, bash, "", userPreexec, commands)
	wantLog := readLog(plain.home)
	if wantLog != "echo one\nfalse\necho two\nexit 0\n" {
		t.Fatalf("plain bash preexec log = %q, want each command once; the test premise is wrong", wantLog)
	}
	for path, pathRC := range markerPaths {
		t.Run(path, func(t *testing.T) {
			r := runIntegratedBashMerged(t, bash, rcfile, pathRC+userPreexec, commands)
			if r.code != 0 {
				t.Fatalf("interactive shell exited %d:\n%q", r.code, r.stdout)
			}
			var want []string
			if path == "default" && bashHasPS0(t, bash) {
				want = []string{"D;0", "A", "C", "D;0", "A", "C", "D;1", "A", "C", "D;0", "A", "C"}
			}
			if got := markers(r.stdout); !slices.Equal(got, want) {
				t.Fatalf("markers = %q, want %q\noutput:\n%q", got, want, r.stdout)
			}
			if got := readLog(r.home); got != wantLog {
				t.Fatalf("preexec log = %q, want %q (plain bash)\noutput:\n%q", got, wantLog, r.stdout)
			}
		})
	}
}

// TestBashIntegrationErrTrapFiresOnceBesideUserDebugTrap: beside a DEBUG trap
// of the user's, Firn's steps must still not hand on the failed status in a
// way that runs the user's ERR trap again.
func TestBashIntegrationErrTrapFiresOnceBesideUserDebugTrap(t *testing.T) {
	bash, rcfile := integratedBashFiles(t)
	if !bashHasPS0(t, bash) {
		t.Skip("bash before 4.4 has no PS0; the integration stays off beside a DEBUG trap")
	}
	const userRC = "trap 'echo \"ERR at $BASH_COMMAND\" >> \"$HOME/log\"' ERR\n" + userDebugTrap
	const commands = "false\necho ran\nexit 0\n"
	r := runIntegratedBashMerged(t, bash, rcfile, userRC, commands)
	if r.code != 0 {
		t.Fatalf("interactive shell exited %d:\n%q", r.code, r.stdout)
	}
	if got, want := markers(r.stdout), []string{"D;0", "A", "C", "D;1", "A", "C", "D;0", "A", "C"}; !slices.Equal(got, want) {
		t.Fatalf("markers = %q, want %q\noutput:\n%q", got, want, r.stdout)
	}
	if b, _ := os.ReadFile(filepath.Join(r.home, "log")); string(b) != "ERR at false\n" {
		t.Fatalf("ERR log = %q, want one line for false\noutput:\n%q", b, r.stdout)
	}
	requireDebugTrapRan(t, r.home, "false", "echo ran")
}

// TestBashIntegrationArrayPromptCommandUnderNounsetAndErrexit: an array
// PROMPT_COMMAND (Arch's /etc/bash.bashrc appends one) must survive set -u and
// set -e, and every element must still run and see the finished status.
func TestBashIntegrationArrayPromptCommandUnderNounsetAndErrexit(t *testing.T) {
	bash, rcfile := integratedBashFiles(t)
	if !promptCommandArrays(t, bash) {
		t.Skip("bash without PROMPT_COMMAND arrays")
	}
	rc := "set -u\nset -e\n" +
		"PROMPT_COMMAND+=('printf \"arr1=%s\\n\" \"$?\"' 'printf \"arr2=%s\\n\" \"$?\"')\n"
	r := runIntegratedBash(t, bash, rcfile, rc, "echo array-ok\nexit 0\n")
	if r.code != 0 {
		t.Fatalf("interactive shell exited %d\nstdout:\n%q\nstderr:\n%q", r.code, r.stdout, r.stderr)
	}
	if strings.Contains(r.stderr, "unbound variable") {
		t.Fatalf("nounset reported an unbound variable:\n%q", r.stderr)
	}
	for _, want := range []string{"arr1=0", "arr2=0"} {
		if !strings.Contains(r.stdout, want) {
			t.Fatalf("stdout lacks %q:\n%q", want, r.stdout)
		}
	}
}

// TestBashIntegrationAppendedPromptCommandSeesStatus: a prompt command appended
// to PROMPT_COMMAND after startup runs after __firn_precmd, so it must see the
// status of the command that finished, not 0.
func TestBashIntegrationAppendedPromptCommandSeesStatus(t *testing.T) {
	bash, rcfile := integratedBashFiles(t)
	r := runIntegratedBash(t, bash, rcfile,
		"report() { printf 'appended-status=%s\\n' \"$?\"; }\n",
		"PROMPT_COMMAND=\"$PROMPT_COMMAND; report\"\nfalse\necho appended-ok\nexit 0\n")
	if r.code != 0 {
		t.Fatalf("interactive shell exited %d\nstdout:\n%q\nstderr:\n%q", r.code, r.stdout, r.stderr)
	}
	if !strings.Contains(r.stdout, "appended-status=1\n") {
		t.Fatalf("appended prompt command did not see status 1:\n%q", r.stdout)
	}
}

// TestBashIntegrationWrappedPromptCommandUnderErrexit: a prompt command that
// runs the saved PROMPT_COMMAND with eval ends with Firn's status hand-off, so
// under set -e that hand-off must not leave a non-zero status that closes the
// shell.
func TestBashIntegrationWrappedPromptCommandUnderErrexit(t *testing.T) {
	bash, rcfile := integratedBashFiles(t)
	r := runIntegratedBash(t, bash, rcfile, "",
		"saved=$PROMPT_COMMAND\nPROMPT_COMMAND='eval \"$saved\"'\nset -e\n! true\necho alive\nexit 0\n")
	if r.code != 0 || !strings.Contains(r.stdout, "alive") {
		t.Fatalf("interactive shell exited %d under errexit\nstdout:\n%q\nstderr:\n%q", r.code, r.stdout, r.stderr)
	}
}

// TestBashIntegrationUserPromptCommandAssignsS: the user's prompt commands may
// assign any variable, a common name like s included. One that does must leave
// the status for the prompt command after it as plain bash does, and one that
// unsets it must not abort the prompt under set -eu.
func TestBashIntegrationUserPromptCommandAssignsS(t *testing.T) {
	bash, rcfile := integratedBashFiles(t)
	t.Run("assigns s", func(t *testing.T) {
		const userRC = "report() { printf 'appended-status=%s\\n' \"$?\"; }\nPROMPT_COMMAND='s=7'\n"
		const commands = "PROMPT_COMMAND=\"$PROMPT_COMMAND; report\"\n(exit 42)\nexit 0\n"
		lines := regexp.MustCompile(`(?m)^appended-status=\d+$`)
		plain := runIntegratedBash(t, bash, "", userRC, commands)
		want := lines.FindAllString(plain.stdout, -1)
		if len(want) != 2 {
			t.Fatalf("plain bash printed %q; the test premise is wrong", want)
		}
		r := runIntegratedBash(t, bash, rcfile, userRC, commands)
		if got := lines.FindAllString(oscMarker.ReplaceAllString(r.stdout, ""), -1); r.code != 0 || !slices.Equal(got, want) {
			t.Fatalf("exit %d, appended prompt command saw %q, want %q (plain bash)\nstdout:\n%q\nstderr:\n%q", r.code, got, want, r.stdout, r.stderr)
		}
	})
	t.Run("unsets s under set -eu", func(t *testing.T) {
		r := runIntegratedBash(t, bash, rcfile, "set -eu\nPROMPT_COMMAND='s=$?; unset s'\n", "echo alive\nexit 0\n")
		if r.code != 0 || !strings.Contains(r.stdout, "alive") || strings.Contains(r.stderr, "unbound variable") {
			t.Fatalf("interactive shell exited %d\nstdout:\n%q\nstderr:\n%q", r.code, r.stdout, r.stderr)
		}
	})
}

// TestBashIntegrationEditedPromptCommandMatchesPlainBash: Firn's steps go
// first in PROMPT_COMMAND, so they must survive the edits users make to the
// whole value. An assignment prefixed to it applies to the first step. Each
// case compares the shell's exit code and the lines the commands print with
// plain bash from the same ~/.bashrc. (A condition put in front of the whole
// value applies to Firn's step alone, and the user's prompt commands after it
// still run: a known limit.)
func TestBashIntegrationEditedPromptCommandMatchesPlainBash(t *testing.T) {
	bash, rcfile := integratedBashFiles(t)
	results := regexp.MustCompile(`(?m)^(alive|got=\d+)$`)
	// keep returns the status it was called with, so in plain bash an appended
	// prompt command sees the status of the command that finished, as it does
	// in Firn.
	const keepRC = "keep() { return; }\nPROMPT_COMMAND=keep\nreport() { echo \"got=$?\"; }\n"
	for _, tc := range []struct{ name, userRC, commands string }{
		{
			"assignment prefixed",
			keepRC,
			"PROMPT_COMMAND=\"LC_ALL=C $PROMPT_COMMAND; report\"\nfalse\necho alive\nexit 0\n",
		},
	} {
		plain := runIntegratedBash(t, bash, "", tc.userRC, tc.commands)
		want := results.FindAllString(oscMarker.ReplaceAllString(plain.stdout, ""), -1)
		if len(want) == 0 {
			t.Fatalf("%s: plain bash printed none of the expected lines; the test premise is wrong\nstdout:\n%q\nstderr:\n%q", tc.name, plain.stdout, plain.stderr)
		}
		for path, pathRC := range markerPaths {
			t.Run(tc.name+"/"+path, func(t *testing.T) {
				r := runIntegratedBash(t, bash, rcfile, pathRC+tc.userRC, tc.commands)
				got := results.FindAllString(oscMarker.ReplaceAllString(r.stdout, ""), -1)
				if r.code != plain.code || !slices.Equal(got, want) {
					t.Fatalf("exit %d, lines %q; plain bash: exit %d, lines %q\nstdout:\n%q\nstderr:\n%q",
						r.code, got, plain.code, want, r.stdout, r.stderr)
				}
			})
		}
	}
}

// TestBashIntegrationSkippedPrecmdPassesStatusThrough: with no prompt command
// of the user's, Firn's steps are the whole value. A condition put in front of
// it skips __firn_precmd: the hand-off must then pass the condition's status
// through, not one saved at an earlier prompt, and under set -e it must not
// close the shell.
func TestBashIntegrationSkippedPrecmdPassesStatusThrough(t *testing.T) {
	bash, rcfile := integratedBashFiles(t)
	results := regexp.MustCompile(`(?m)^(fallback|got=\d+)$`)
	for _, tc := range []struct {
		name, userRC, commands string
		want                   []string
	}{
		{
			"condition under set -e",
			"",
			"set -e\nPROMPT_COMMAND=\"false && $PROMPT_COMMAND || echo fallback\"\ntrue\nexit 0\n",
			[]string{"fallback", "fallback"},
		},
		{
			"condition passes its status on",
			"report() { echo \"got=$?\"; }\n",
			"PROMPT_COMMAND=\"(exit 42) && $PROMPT_COMMAND; report\"\ntrue\nexit 0\n",
			[]string{"got=42", "got=42"},
		},
	} {
		for path, pathRC := range markerPaths {
			t.Run(tc.name+"/"+path, func(t *testing.T) {
				r := runIntegratedBash(t, bash, rcfile, pathRC+tc.userRC, tc.commands)
				got := results.FindAllString(oscMarker.ReplaceAllString(r.stdout, ""), -1)
				// An error in Firn's step names it on stderr; the commands do not.
				if r.code != 0 || !slices.Equal(got, tc.want) || strings.Contains(r.stderr, "__firn") {
					t.Fatalf("exit %d, lines %q; want exit 0 and %q, no error from Firn's step\nstdout:\n%q\nstderr:\n%q", r.code, got, tc.want, r.stdout, r.stderr)
				}
			})
		}
	}
}

// TestBashIntegrationUnquotedRunKeepsShellWorking: running the saved value
// unquoted ($saved) is not supported, as the user's prompt commands become
// arguments to Firn's first step. With the default IFS it must still not close
// a set -eu shell or print an error from Firn's step, and every prompt still
// reports the status of the command before it.
func TestBashIntegrationUnquotedRunKeepsShellWorking(t *testing.T) {
	bash, rcfile := integratedBashFiles(t)
	const commands = "saved=$PROMPT_COMMAND\nPROMPT_COMMAND='$saved'\n! true\necho alive\nexit 0\n"
	for path, pathRC := range markerPaths {
		t.Run(path, func(t *testing.T) {
			r := runIntegratedBash(t, bash, rcfile, pathRC+"set -eu\nPROMPT_COMMAND=:\n", commands)
			var exits []string
			for _, m := range markers(r.stdout) {
				if strings.HasPrefix(m, "D;") {
					exits = append(exits, m)
				}
			}
			want := []string{"D;0", "D;0", "D;0", "D;1", "D;0"}
			if r.code != 0 || !strings.Contains(r.stdout, "alive\n") || strings.Contains(r.stderr, "__firn") || !slices.Equal(exits, want) {
				t.Fatalf("exit %d, statuses %q; want exit 0, alive, %q and no error from Firn's step\nstdout:\n%q\nstderr:\n%q", r.code, exits, want, r.stdout, r.stderr)
			}
		})
	}
}

// TestBashIntegrationKeepsLastArgument: $_ holds the last argument of the
// previous command, in typed commands and in prompt commands, as in plain
// bash. Firn's DEBUG trap and prompt steps are commands too, and must hand
// $_ back unchanged. The first prompt is left out: there plain bash still has
// the last argument from ~/.bashrc, and Firn has a word from its own setup,
// which runs after that file.
func TestBashIntegrationKeepsLastArgument(t *testing.T) {
	bash, rcfile := integratedBashFiles(t)
	// The first command appends a prompt command at the prompt, as tools do:
	// on the DEBUG-trap path it runs after Firn's closing step.
	const commands = "PROMPT_COMMAND+=$'\\n''echo \"late=$_\"'\necho foo bar\necho \"u=$_\"\nfalse baz\necho \"u=$_\"\necho one two; echo \"u=$_\"\necho end here\n\necho \"u=$_\"\nexit 0\n"
	lines := regexp.MustCompile(`(?m)^(?:u|pc|pc2|late)=.*$`)
	// late is the line plain bash prints from the appended prompt command
	// after echo foo bar.
	type tc struct{ userRC, late string }
	cases := map[string]tc{
		"string": {"PROMPT_COMMAND='echo \"pc=$_\"'\n", "late=pc=bar"},
	}
	if promptCommandArrays(t, bash) {
		// Plain bash restores $_ before each element: pc2 sees bar, not x.
		// The appended command joins the first element, after true x.
		cases["array"] = tc{"PROMPT_COMMAND=('echo \"pc=$_\"; true x' 'echo \"pc2=$_\"')\n", "late=x"}
	}
	for name, c := range cases {
		userRC := c.userRC
		plain := runIntegratedBash(t, bash, "", userRC, commands)
		want := lines.FindAllString(plain.stdout, -1)
		if !slices.Contains(want, "u=bar") || !slices.Contains(want, "pc=bar") || !slices.Contains(want, c.late) {
			t.Fatalf("%s: plain bash printed %q; the test premise is wrong", name, want)
		}
		for path, pathRC := range markerPaths {
			t.Run(name+"/"+path, func(t *testing.T) {
				r := runIntegratedBash(t, bash, rcfile, pathRC+userRC, commands)
				got := lines.FindAllString(oscMarker.ReplaceAllString(r.stdout, ""), -1)
				// Drop the first prompt's lines, before the first typed
				// command's output, from both.
				skip := func(l []string) []string {
					for i, s := range l {
						if strings.HasPrefix(s, "u=") || s == "pc=bar" {
							return l[i:]
						}
					}
					return l
				}
				if r.code != 0 || !slices.Equal(skip(got), skip(want)) {
					t.Fatalf("exit %d, saw %q, want %q (plain bash)\nstdout:\n%q\nstderr:\n%q", r.code, got, want, r.stdout, r.stderr)
				}
			})
		}
	}
}

// TestBashIntegrationIgnoresUserTestCommand: Firn's functions are defined
// after ~/.bashrc runs, so an alias from it is expanded inside them, and the
// user may also replace test with a function or turn the builtin off with
// enable -n. None of these may stand in for Firn's checks: that would print at
// every prompt and drop the C markers.
func TestBashIntegrationIgnoresUserTestCommand(t *testing.T) {
	bash, rcfile := integratedBashFiles(t)
	for name, testRC := range map[string]string{
		"alias":     "alias test='echo project-tests'\n",
		"function":  "test() { echo project-tests; }\n",
		"enable -n": "enable -n test\n",
	} {
		for path, pathRC := range markerPaths {
			t.Run(name+"/"+path, func(t *testing.T) {
				r := runIntegratedBashMerged(t, bash, rcfile, pathRC+testRC, "echo hello\nexit 0\n")
				if r.code != 0 || strings.Contains(r.stdout, "project-tests") || strings.Contains(r.stdout, "builtin") {
					t.Fatalf("shell exited %d, want 0 and no output from test or errors about it:\n%q", r.code, r.stdout)
				}
				want := []string{"D;0", "A", "C", "D;0", "A", "C"}
				if got := markers(r.stdout); !slices.Equal(got, want) {
					t.Fatalf("markers = %q, want %q\noutput:\n%q", got, want, r.stdout)
				}
			})
		}
	}
}

// TestBashIntegrationPrecmdArguments: __firn_precmd ignores arguments, such as
// one added to it by hand, and the user's prompt commands must see the
// positional parameters plain bash gives them: none of Firn's words.
func TestBashIntegrationPrecmdArguments(t *testing.T) {
	bash, rcfile := integratedBashFiles(t)
	gotLines := regexp.MustCompile(`(?m)^got=\d+$`)
	for _, tc := range []struct{ name, userRC, commands string }{
		{
			"prompt command sets positional parameters",
			"PROMPT_COMMAND='set -- \"$?\"; (exit \"$1\")'\n",
			"PROMPT_COMMAND=\"$PROMPT_COMMAND; echo got=\\$?\"\n(exit 42)\nexit 0\n",
		},
		{
			"argument added by hand",
			"",
			"PROMPT_COMMAND=\"${PROMPT_COMMAND/__firn_precmd/__firn_precmd arg}; echo got=\\$?\"\n(exit 42)\nexit 0\n",
		},
		{
			"argument added by hand that names Firn's step",
			"",
			"PROMPT_COMMAND=\"${PROMPT_COMMAND/__firn_precmd/__firn_precmd __firn_return_status}; echo got=\\$?\"\n(exit 42)\nexit 0\n",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := runIntegratedBash(t, bash, rcfile, tc.userRC, tc.commands)
			got := gotLines.FindAllString(oscMarker.ReplaceAllString(r.stdout, ""), -1)
			if want := []string{"got=0", "got=42"}; r.code != 0 || !slices.Equal(got, want) {
				t.Fatalf("exit %d, appended prompt command saw %q, want %q\nstdout:\n%q\nstderr:\n%q",
					r.code, got, want, r.stdout, r.stderr)
			}
		})
	}
	argLines := regexp.MustCompile(`(?m)^args=.*$`)
	const oscA = "\033]133;A\007"
	promptThenArgs := regexp.MustCompile(regexp.QuoteMeta(oscA) + `args=`)
	const showArgs = "PROMPT_COMMAND='echo \"args=$# ${1-none}\"'\n"
	for _, tc := range []struct{ name, userRC, commands string }{
		{
			"argument added by hand",
			showArgs,
			"PROMPT_COMMAND=\"${PROMPT_COMMAND/__firn_precmd/__firn_precmd arg}\"\ntrue\nexit 0\n",
		},
		{
			"argument added by hand that names Firn's step",
			showArgs,
			"PROMPT_COMMAND=\"${PROMPT_COMMAND/__firn_precmd/__firn_precmd __firn_return_status}\"\ntrue\nexit 0\n",
		},
	} {
		plain := runIntegratedBash(t, bash, "", tc.userRC, tc.commands)
		want := argLines.FindAllString(plain.stdout, -1)
		if len(want) < 3 {
			t.Fatalf("%s: plain bash printed %q; the test premise is wrong", tc.name, want)
		}
		for path, pathRC := range markerPaths {
			t.Run(tc.name+"/"+path, func(t *testing.T) {
				r := runIntegratedBash(t, bash, rcfile, pathRC+tc.userRC, tc.commands)
				got := argLines.FindAllString(oscMarker.ReplaceAllString(r.stdout, ""), -1)
				if r.code != 0 || !slices.Equal(got, want) {
					t.Fatalf("exit %d, prompt command saw %q, want %q (plain bash)\nstdout:\n%q\nstderr:\n%q", r.code, got, want, r.stdout, r.stderr)
				}
				// The DEBUG trap prints C on stdout. Firn's closing step arms
				// the trap after the user's prompt commands: every prompt's A is
				// followed by their output, not by a C marked while they ran.
				if path == "DEBUG trap" {
					if got, want := strings.Count(r.stdout, oscC), strings.Count(tc.commands, "\n"); got != want {
						t.Fatalf("C markers = %d, want %d (one per command):\n%q", got, want, r.stdout)
					}
					if got, want := len(promptThenArgs.FindAllString(r.stdout, -1)), strings.Count(r.stdout, oscA); got != want {
						t.Fatalf("%d of %d prompts go straight to the prompt command's output:\n%q", got, want, r.stdout)
					}
				}
			})
		}
	}
	// The set builtin turned off in ~/.bashrc must not close a set -e shell:
	// an ordinary prompt has no positional parameters to clear.
	t.Run("set builtin turned off", func(t *testing.T) {
		r := runIntegratedBash(t, bash, rcfile, "set -e\nenable -n set\n", "echo alive\nexit 0\n")
		if r.code != 0 || !strings.Contains(r.stdout, "alive\n") || strings.Contains(r.stderr, "not found") {
			t.Fatalf("exit %d, want 0 with alive printed\nstdout:\n%q\nstderr:\n%q", r.code, r.stdout, r.stderr)
		}
	})
}

// TestBashIntegrationNestedPromptRunMatchesPlainBash: a user prompt command
// may run PROMPT_COMMAND again itself, as a redraw hook with a recursion guard
// does. Firn's steps then run again inside it, and every prompt command must
// still see the status it sees in plain bash.
func TestBashIntegrationNestedPromptRunMatchesPlainBash(t *testing.T) {
	bash, rcfile := integratedBashFiles(t)
	const userRC = "redraw() { [[ -n ${redrawing-} ]] && return; redrawing=1; eval \"$PROMPT_COMMAND\"; redrawing=; }\n" +
		"PROMPT_COMMAND=redraw\nreport() { echo \"status=$?\"; }\n"
	const commands = "PROMPT_COMMAND=\"$PROMPT_COMMAND; report\"\nfalse\nexit 0\n"
	lines := regexp.MustCompile(`(?m)^status=\d+$`)
	plain := runIntegratedBash(t, bash, "", userRC, commands)
	want := lines.FindAllString(plain.stdout, -1)
	if len(want) == 0 {
		t.Fatalf("plain bash printed no status lines; the test premise is wrong\nstderr:\n%q", plain.stderr)
	}
	for path, pathRC := range markerPaths {
		t.Run(path, func(t *testing.T) {
			r := runIntegratedBash(t, bash, rcfile, pathRC+userRC, commands)
			if got := lines.FindAllString(oscMarker.ReplaceAllString(r.stdout, ""), -1); r.code != 0 || !slices.Equal(got, want) {
				t.Fatalf("exit %d, lines %q; want %q (plain bash)\nstdout:\n%q\nstderr:\n%q", r.code, got, want, r.stdout, r.stderr)
			}
		})
	}
}

// TestBashIntegrationRemovedPrecmdHandsOnNoStaleStatus: a user who takes
// __firn_precmd out of PROMPT_COMMAND and keeps the rest must not be handed a
// status saved at an earlier prompt. The hand-off belongs to the prompt whose
// __firn_precmd just ran; otherwise the status passes through unchanged.
func TestBashIntegrationRemovedPrecmdHandsOnNoStaleStatus(t *testing.T) {
	bash, rcfile := integratedBashFiles(t)
	r := runIntegratedBash(t, bash, rcfile, "report() { echo \"got=$?\"; }\n",
		"false\nPROMPT_COMMAND=\"${PROMPT_COMMAND/__firn_precmd/:}; report\"\ntrue\nexit 0\n")
	if r.code != 0 {
		t.Fatalf("interactive shell exited %d\nstdout:\n%q\nstderr:\n%q", r.code, r.stdout, r.stderr)
	}
	got := regexp.MustCompile(`(?m)^got=\d+$`).FindAllString(oscMarker.ReplaceAllString(r.stdout, ""), -1)
	if want := []string{"got=0", "got=0"}; !slices.Equal(got, want) {
		t.Fatalf("appended prompt command saw %q, want %q\nstdout:\n%q", got, want, r.stdout)
	}
}

// TestBashIntegrationNocasematchMarksSimilarNames: on the DEBUG-trap path, the
// check that skips Firn's own steps in PROMPT_COMMAND must compare names
// exactly. With nocasematch on, [[ == ]] would also skip a user's command that
// differs only in case, leaving it without a C marker.
func TestBashIntegrationNocasematchMarksSimilarNames(t *testing.T) {
	bash, rcfile := integratedBashFiles(t)
	userRC := markerPaths["DEBUG trap"] + "shopt -s nocasematch\n" +
		"__FIRN_PRECMD() { echo ran; }\n__FIRN_RETURN_STATUS() { echo ran; }\n"
	r := runIntegratedBashMerged(t, bash, rcfile, userRC, "__FIRN_PRECMD\n__FIRN_RETURN_STATUS\nexit 0\n")
	if r.code != 0 {
		t.Fatalf("interactive shell exited %d:\n%q", r.code, r.stdout)
	}
	want := []string{"D;0", "A", "C", "D;0", "A", "C", "D;0", "A", "C"}
	if got := markers(r.stdout); !slices.Equal(got, want) {
		t.Fatalf("markers = %q, want %q\noutput:\n%q", got, want, r.stdout)
	}
}

// TestBashIntegrationAppendedPromptCommandSeesStatusWithNocasematch: the status
// hand-off to an appended prompt command must not depend on pattern matching.
// With nocasematch on, *e* also matches the E that set -E (errtrace) puts in
// $-, so an errexit check written that way would hand on 0 instead of the
// status of the command that finished.
func TestBashIntegrationAppendedPromptCommandSeesStatusWithNocasematch(t *testing.T) {
	bash, rcfile := integratedBashFiles(t)
	r := runIntegratedBash(t, bash, rcfile,
		"shopt -s nocasematch\nset -E\nreport() { printf 'appended-status=%s\\n' \"$?\"; }\n",
		"PROMPT_COMMAND=\"$PROMPT_COMMAND; report\"\nfalse\nexit 0\n")
	if r.code != 0 {
		t.Fatalf("interactive shell exited %d\nstdout:\n%q\nstderr:\n%q", r.code, r.stdout, r.stderr)
	}
	if !strings.Contains(r.stdout, "appended-status=1\n") {
		t.Fatalf("appended prompt command did not see status 1 with nocasematch and set -E:\n%q", r.stdout)
	}
}

// TestBashIntegrationErrTrapFiresOnce: the user's ERR trap fires once for a
// failed command, as in plain bash. Before the fix, __firn_precmd returned the
// failed status from the call in PROMPT_COMMAND, so bash counted a second
// failed command. With set -E (errtrace) the trap also runs inside Firn's own
// functions, so any of their commands that fails outside a test shows up too.
func TestBashIntegrationErrTrapFiresOnce(t *testing.T) {
	bash, rcfile := integratedBashFiles(t)
	const errRC = "trap 'echo \"ERR at $BASH_COMMAND\" >> \"$HOME/log\"' ERR\n"
	// The blank line after a command that succeeded catches a C marker printed
	// by the prompt command itself: anywhere else it only moves the next
	// command's C earlier, and the sequence looks the same.
	const commands = "false\necho ran\n\nexit 0\n"
	readLog := func(home string) string {
		b, _ := os.ReadFile(filepath.Join(home, "log"))
		return string(b)
	}
	for path, pathRC := range markerPaths {
		for opts, optsRC := range map[string]string{
			"no options": "", "errtrace": "set -E\n", "functrace": "set -T\n", "xtrace": "set -x\n",
		} {
			t.Run(path+"/"+opts, func(t *testing.T) {
				userRC := pathRC + optsRC + errRC
				plain := runIntegratedBash(t, bash, "", userRC, commands)
				wantLog := readLog(plain.home)
				if wantLog != "ERR at false\n" {
					t.Fatalf("plain bash ERR log = %q, want one line for false; the test premise is wrong", wantLog)
				}

				r := runIntegratedBashMerged(t, bash, rcfile, userRC, commands)
				if r.code != 0 {
					t.Fatalf("interactive shell exited %d:\n%q", r.code, r.stdout)
				}
				if got := readLog(r.home); got != wantLog {
					t.Fatalf("ERR log = %q, want %q (plain bash)\noutput:\n%q", got, wantLog, r.stdout)
				}
				want := []string{
					"D;0", "A",
					"C", "D;1", "A", // false
					"C", "D;0", "A", // echo ran
					"D;0", "A", // blank line
					"C", // exit 0
				}
				if got := markers(r.stdout); !slices.Equal(got, want) {
					t.Fatalf("markers = %q, want %q\noutput:\n%q", got, want, r.stdout)
				}
			})
		}
	}
}

// TestBashIntegrationUserPromptCommandFailureExits: a user prompt command that
// fails on a non-zero status must still end the shell under errexit, with
// bash's own exit code 1, so the integration may not mask a real failure while
// keeping its own status handoff from tripping errexit.
func TestBashIntegrationUserPromptCommandFailureExits(t *testing.T) {
	bash, rcfile := integratedBashFiles(t)
	// Fails only when the command that finished failed, so the shell survives a
	// successful command and exits after a failing one.
	userRC := `PROMPT_COMMAND='s=$?; echo "pc-saw=$s"; [ "$s" -eq 0 ]'` + "\n"
	commands := "set -e\n! true\necho not-reached\nexit 0\n"

	plain := runIntegratedBash(t, bash, "", userRC, commands)
	if plain.code != 1 {
		t.Fatalf("plain bash exit code = %d, want 1; the test premise is wrong\nstderr:\n%q", plain.code, plain.stderr)
	}

	r := runIntegratedBash(t, bash, rcfile, userRC, commands)
	if r.code != 1 {
		t.Fatalf("exit code = %d, want 1\nstdout:\n%q\nstderr:\n%q", r.code, r.stdout, r.stderr)
	}
	if !strings.Contains(r.stdout, "pc-saw=1\n") {
		t.Fatalf("prompt command did not see status 1:\n%q", r.stdout)
	}
	if strings.Contains(r.stdout, "not-reached") {
		t.Fatalf("shell continued past the failing prompt command:\n%q", r.stdout)
	}
}

// TestBashIntegrationErrexitWithUserPromptCommand: with the user's own prompt
// command installed, set -e must not close the shell for a command that leaves
// a non-zero status without failing, and the prompt command must still see that
// status. Before the fix the status handoff ran on its own line, so restoring a
// non-zero status tripped errexit before the prompt command ran at all.
func TestBashIntegrationErrexitWithUserPromptCommand(t *testing.T) {
	bash, rcfile := integratedBashFiles(t)
	r := runIntegratedBash(t, bash, rcfile,
		`PROMPT_COMMAND='printf "pc-saw=%s\n" "$?"'`,
		"set -e\n! true\necho alive\nexit 0\n")
	if r.code != 0 {
		t.Fatalf("interactive shell exited %d under errexit\nstdout:\n%q\nstderr:\n%q", r.code, r.stdout, r.stderr)
	}
	if !strings.Contains(r.stdout, "alive") {
		t.Fatalf("shell did not survive errexit:\n%q", r.stdout)
	}
	if !strings.Contains(r.stdout, "pc-saw=1\n") {
		t.Fatalf("prompt command did not see status 1:\n%q", r.stdout)
	}
}

// --- prompt commands run live, at the top level (#667) ---
//
// The user's prompt commands must run as plain bash runs them: at the top
// level, from the live PROMPT_COMMAND, not from a copy taken at startup and
// run inside a Firn function. Each case below compares Firn with plain bash
// from the same ~/.bashrc.

// readHomeFile returns the contents of a file the shell wrote in its $HOME,
// or "" when it wrote none.
func readHomeFile(home, name string) string {
	b, _ := os.ReadFile(filepath.Join(home, name))
	return string(b)
}

// venvPromptCommand is a common prompt command whose && list ends false when
// no virtualenv is active. The test may run inside one: leave it first.
const venvPromptCommand = "unset VIRTUAL_ENV\n" + `PROMPT_COMMAND='[[ -n ${VIRTUAL_ENV-} ]] && printf "(venv)"'` + "\n"

// TestBashIntegrationFalsePromptCommandUnderErrexit: errexit does not apply
// to the left side of &&, so in plain bash a prompt command whose && list ends
// false leaves a set -e shell running. Run from a copy with eval inside a
// function, the false status came back from eval and closed the shell at its
// first prompt.
func TestBashIntegrationFalsePromptCommandUnderErrexit(t *testing.T) {
	bash, rcfile := integratedBashFiles(t)
	const userRC = "set -e\n" + venvPromptCommand
	const commands = "echo alive\nexit 0\n"
	plain := runIntegratedBash(t, bash, "", userRC, commands)
	if plain.code != 0 || !strings.Contains(plain.stdout, "alive\n") {
		t.Fatalf("plain bash exited %d without alive; the test premise is wrong\nstderr:\n%q", plain.code, plain.stderr)
	}
	for path, pathRC := range markerPaths {
		t.Run(path, func(t *testing.T) {
			r := runIntegratedBash(t, bash, rcfile, pathRC+userRC, commands)
			if r.code != 0 || !strings.Contains(r.stdout, "alive\n") {
				t.Fatalf("shell exited %d, want 0 with alive printed\nstdout:\n%q\nstderr:\n%q", r.code, r.stdout, r.stderr)
			}
		})
	}
}

// TestBashIntegrationErrTrapSkipsPromptCommandLikePlainBash: with set -E, the
// user's ERR trap must fire only for the command that failed. A prompt command
// that ends false on the left of && is no failure in plain bash; run with eval
// it was, and the trap logged `eval "$__firn_cmd"` at every prompt.
func TestBashIntegrationErrTrapSkipsPromptCommandLikePlainBash(t *testing.T) {
	bash, rcfile := integratedBashFiles(t)
	const userRC = "set -E\ntrap 'echo \"ERR[$BASH_COMMAND]\" >> \"$HOME/log\"' ERR\n" + venvPromptCommand
	const commands = "false\ntrue\nexit 0\n"
	plain := runIntegratedBash(t, bash, "", userRC, commands)
	wantLog := readHomeFile(plain.home, "log")
	if wantLog != "ERR[false]\n" {
		t.Fatalf("plain bash ERR log = %q, want one line for false; the test premise is wrong", wantLog)
	}
	for path, pathRC := range markerPaths {
		t.Run(path, func(t *testing.T) {
			r := runIntegratedBash(t, bash, rcfile, pathRC+userRC, commands)
			if got := readHomeFile(r.home, "log"); r.code != 0 || got != wantLog {
				t.Fatalf("exit %d, ERR log %q; want exit 0 and %q (plain bash)\nstdout:\n%q\nstderr:\n%q", r.code, got, wantLog, r.stdout, r.stderr)
			}
		})
	}
}

// TestBashIntegrationArrayPromptCommandSeesPipestatus: bash 5.1+ runs each
// element of an array PROMPT_COMMAND with $? and PIPESTATUS put back to those
// of the command that finished. Run from a copy inside a function, an element
// saw only Firn's own status. (The first element, or a string PROMPT_COMMAND,
// follows Firn's step, so there PIPESTATUS holds only $?.)
func TestBashIntegrationArrayPromptCommandSeesPipestatus(t *testing.T) {
	bash, rcfile := integratedBashFiles(t)
	if !promptCommandArrays(t, bash) {
		t.Skip("bash without PROMPT_COMMAND arrays")
	}
	const userRC = `PROMPT_COMMAND=(':' 'printf "PS:%s\n" "${PIPESTATUS[*]}" >> "$HOME/log"')` + "\n"
	const commands = "false | true\ntrue | false\nexit 0\n"
	plain := runIntegratedBash(t, bash, "", userRC, commands)
	wantLog := readHomeFile(plain.home, "log")
	if wantLog != "PS:0\nPS:1 0\nPS:0 1\n" {
		t.Fatalf("plain bash log = %q; the test premise is wrong", wantLog)
	}
	for path, pathRC := range markerPaths {
		t.Run(path, func(t *testing.T) {
			r := runIntegratedBash(t, bash, rcfile, pathRC+userRC, commands)
			if got := readHomeFile(r.home, "log"); r.code != 0 || got != wantLog {
				t.Fatalf("exit %d, log %q; want exit 0 and %q (plain bash)\nstdout:\n%q\nstderr:\n%q", r.code, got, wantLog, r.stdout, r.stderr)
			}
		})
	}
}

// TestBashIntegrationPrependedArrayElementUnderErrexit: when the user prepends
// an element to an array PROMPT_COMMAND under set -e, Firn's hand-off moves
// out of element 0. __firn_return_status must still see it across all array
// elements and pass the finished command's status on to the user command that
// follows it in that element.
func TestBashIntegrationPrependedArrayElementUnderErrexit(t *testing.T) {
	bash, rcfile := integratedBashFiles(t)
	if !promptCommandArrays(t, bash) {
		t.Skip("bash without PROMPT_COMMAND arrays")
	}
	const userRC = "set -e\n" + `PROMPT_COMMAND=('printf "ST:%s\n" "$?" >> "$HOME/log"')` + "\n"
	const commands = "PROMPT_COMMAND=(':' \"${PROMPT_COMMAND[@]}\")\n! true\ntrue\nexit 0\n"
	plain := runIntegratedBash(t, bash, "", userRC, commands)
	wantLog := readHomeFile(plain.home, "log")
	if wantLog != "ST:0\nST:0\nST:1\nST:0\n" {
		t.Fatalf("plain bash log = %q; the test premise is wrong", wantLog)
	}
	for path, pathRC := range markerPaths {
		t.Run(path, func(t *testing.T) {
			r := runIntegratedBash(t, bash, rcfile, pathRC+userRC, commands)
			if got := readHomeFile(r.home, "log"); r.code != 0 || got != wantLog {
				t.Fatalf("exit %d, log %q; want exit 0 and %q (plain bash)\nstdout:\n%q\nstderr:\n%q", r.code, got, wantLog, r.stdout, r.stderr)
			}
		})
	}
}

// TestBashIntegrationPromptCommandRemovesDebugTrap: `trap - DEBUG` in a prompt
// command removes the user's startup DEBUG trap in plain bash. Inside a Firn
// function, bash put the trap back when the function returned, and it kept
// firing for every command typed.
func TestBashIntegrationPromptCommandRemovesDebugTrap(t *testing.T) {
	bash, rcfile := integratedBashFiles(t)
	const userRC = userDebugTrap + "PROMPT_COMMAND='trap - DEBUG'\n"
	const commands = "echo one\necho two\nexit 0\n"
	// The trap runs for the prompt command that removes it, so the log shows
	// it was set until then.
	const removal = "trap - DEBUG\n"
	plain := runIntegratedBash(t, bash, "", userRC, commands)
	if log := readHomeFile(plain.home, "debug-trap"); strings.Contains(log, "echo one") || !strings.Contains(log, removal) {
		t.Fatalf("plain bash trap log = %q; the test premise is wrong", log)
	}
	r := runIntegratedBashMerged(t, bash, rcfile, userRC, commands)
	if r.code != 0 {
		t.Fatalf("interactive shell exited %d:\n%q", r.code, r.stdout)
	}
	log := readHomeFile(r.home, "debug-trap")
	if !strings.Contains(log, removal) {
		t.Fatalf("the DEBUG trap did not run until the prompt command removed it:\n%s", log)
	}
	if strings.Contains(log, "echo one") || strings.Contains(log, "echo two") {
		t.Fatalf("the DEBUG trap still ran for typed commands after the prompt command removed it:\n%s", log)
	}
	if bashHasPS0(t, bash) {
		want := []string{"D;0", "A", "C", "D;0", "A", "C", "D;0", "A", "C"}
		if got := markers(r.stdout); !slices.Equal(got, want) {
			t.Fatalf("markers = %q, want %q\noutput:\n%q", got, want, r.stdout)
		}
	}
}

// chainingInstaller stands in for bash-preexec or atuin on bash 4.4 to 5.2:
// at the first prompt it reads `trap -p DEBUG` so it can chain the trap that
// is already set, installs its own trap, and takes itself out of
// PROMPT_COMMAND. Its hook logs each command and then runs the chained trap.
// Like bash-preexec it clears the trap at the top level first: bash 3.2 puts
// back a DEBUG trap that was set when a function started, so one replaced
// inside __t_install alone would not stay.
const chainingInstaller = `__t_hook() {
  printf 'tool:%s\n' "$BASH_COMMAND" >> "$HOME/log"
  if [[ -n ${__t_prev-} ]]; then eval "$__t_prev"; fi
}
__t_install() {
  local -a w
  eval "w=($__t_trap)"
  __t_prev=${w[2]-}
  trap '__t_hook' DEBUG
  PROMPT_COMMAND=${PROMPT_COMMAND/"$__t_install_cmd"/:}
}
__t_install_cmd='__t_trap=$(trap -p DEBUG); trap - DEBUG; __t_install'
PROMPT_COMMAND=$__t_install_cmd
`

// TestBashIntegrationInstallerChainsStartupDebugTrap: a tool that installs
// its DEBUG trap at the first prompt must see the trap the user set at
// startup, so that both run, as in plain bash. Inside a Firn function bash
// hid that trap, and the tool replaced it.
func TestBashIntegrationInstallerChainsStartupDebugTrap(t *testing.T) {
	bash, rcfile := integratedBashFiles(t)
	const userRC = `trap 'printf "user:%s\n" "$BASH_COMMAND" >> "$HOME/log"' DEBUG` + "\n" + chainingInstaller
	const commands = "echo one\nexit 0\n"
	plain := runIntegratedBash(t, bash, "", userRC, commands)
	for _, line := range []string{"tool:echo one\n", "user:echo one\n"} {
		if !strings.Contains(readHomeFile(plain.home, "log"), line) {
			t.Fatalf("plain bash log lacks %q; the test premise is wrong:\n%s", line, readHomeFile(plain.home, "log"))
		}
	}
	r := runIntegratedBash(t, bash, rcfile, userRC, commands)
	log := readHomeFile(r.home, "log")
	for _, line := range []string{"tool:echo one\n", "user:echo one\n"} {
		if r.code != 0 || !strings.Contains(log, line) {
			t.Fatalf("exit %d, log lacks %q (plain bash has it):\n%s\nstderr:\n%q", r.code, line, log, r.stderr)
		}
	}
}

// TestBashIntegrationAppendedPromptCommandSeesStatusBesideDebugTrap: a prompt
// command added to the end of the PROMPT_COMMAND string after startup sees
// the status of the command that finished, as in plain bash, also when the
// user set a DEBUG trap at startup.
func TestBashIntegrationAppendedPromptCommandSeesStatusBesideDebugTrap(t *testing.T) {
	bash, rcfile := integratedBashFiles(t)
	const commands = `PROMPT_COMMAND+=$'\nprintf "ST:%s\n" "$?" >> "$HOME/st"'` + "\nfalse\ntrue\nexit 0\n"
	plain := runIntegratedBash(t, bash, "", userDebugTrap, commands)
	wantLog := readHomeFile(plain.home, "st")
	if wantLog != "ST:0\nST:1\nST:0\n" {
		t.Fatalf("plain bash log = %q; the test premise is wrong", wantLog)
	}
	r := runIntegratedBash(t, bash, rcfile, userDebugTrap, commands)
	if got := readHomeFile(r.home, "st"); r.code != 0 || got != wantLog {
		t.Fatalf("exit %d, log %q; want exit 0 and %q (plain bash)\nstdout:\n%q\nstderr:\n%q", r.code, got, wantLog, r.stdout, r.stderr)
	}
	requireDebugTrapRan(t, r.home, "false", "true")
}

// TestBashIntegrationPromptCommandDeclaresGlobal: `declare` in a prompt
// command sets a global in plain bash. Inside a Firn function it made a local
// that was gone when the function returned.
func TestBashIntegrationPromptCommandDeclaresGlobal(t *testing.T) {
	bash, rcfile := integratedBashFiles(t)
	const userRC = "PROMPT_COMMAND='declare pcvar=set-at-prompt'\n"
	const commands = "echo \"pcvar=${pcvar-unset}\"\nexit 0\n"
	plain := runIntegratedBash(t, bash, "", userRC, commands)
	if !strings.Contains(plain.stdout, "pcvar=set-at-prompt\n") {
		t.Fatalf("plain bash did not set the global; the test premise is wrong\nstdout:\n%q", plain.stdout)
	}
	for path, pathRC := range markerPaths {
		t.Run(path, func(t *testing.T) {
			r := runIntegratedBash(t, bash, rcfile, pathRC+userRC, commands)
			if r.code != 0 || !strings.Contains(r.stdout, "pcvar=set-at-prompt\n") {
				t.Fatalf("exit %d, want the prompt command's global set\nstdout:\n%q\nstderr:\n%q", r.code, r.stdout, r.stderr)
			}
		})
	}
}

// reinstallingInstaller stands in for bash-preexec's __bp_install: it rewrites
// the live PROMPT_COMMAND to take itself out, and returns 1 when called again.
const reinstallingInstaller = `__i_install() {
  if [[ -n ${__i_done-} ]]; then return 1; fi
  __i_done=1
  printf 'installed\n' >> "$HOME/log"
  PROMPT_COMMAND=${PROMPT_COMMAND/__i_install/:}
}
PROMPT_COMMAND=__i_install
`

// TestBashIntegrationInstallerRunsOnce: a prompt command that takes itself
// out of PROMPT_COMMAND must not run again, as in plain bash. Run from the
// startup copy, it ran at every prompt, and under set -e its failure there
// closed the shell.
func TestBashIntegrationInstallerRunsOnce(t *testing.T) {
	bash, rcfile := integratedBashFiles(t)
	const commands = "set -e\necho alive\nexit 0\n"
	plain := runIntegratedBash(t, bash, "", reinstallingInstaller, commands)
	if plain.code != 0 || readHomeFile(plain.home, "log") != "installed\n" {
		t.Fatalf("plain bash exit %d, log %q; the test premise is wrong", plain.code, readHomeFile(plain.home, "log"))
	}
	for path, pathRC := range markerPaths {
		t.Run(path, func(t *testing.T) {
			r := runIntegratedBash(t, bash, rcfile, pathRC+reinstallingInstaller, commands)
			if log := readHomeFile(r.home, "log"); r.code != 0 || !strings.Contains(r.stdout, "alive\n") || log != "installed\n" {
				t.Fatalf("exit %d, log %q; want exit 0, alive and one install\nstdout:\n%q\nstderr:\n%q", r.code, log, r.stdout, r.stderr)
			}
		})
	}
}

// armingInstaller stands in for bash-preexec more closely: at the first
// prompt it installs a DEBUG trap that acts once per command, adds the step
// that arms it to the end of PROMPT_COMMAND, and arms it at once, so the
// first command typed is seen too.
const armingInstaller = `__p_hook() {
  [[ -n ${__p_armed-} ]] || return 0
  __p_armed=
  printf '%s\n' "$BASH_COMMAND" >> "$HOME/preexec"
}
__p_arm() { __p_armed=1; }
__p_install() {
  trap '__p_hook' DEBUG
  PROMPT_COMMAND=${PROMPT_COMMAND/__p_install/:}$'\n__p_arm'
  __p_arm
}
PROMPT_COMMAND=__p_install
`

// TestBashIntegrationInstallerSeesFirstCommand: nothing of Firn's may run
// after the user's prompt commands, or it spends a trap they armed. On the
// PS0 path (bash 4.4+) every command, the first one included, must reach the
// installed hook as in plain bash. On the DEBUG-trap path Firn has to arm its
// own trap after the prompt commands, so there the first command is missed.
func TestBashIntegrationInstallerSeesFirstCommand(t *testing.T) {
	bash, rcfile := integratedBashFiles(t)
	if !bashHasPS0(t, bash) {
		t.Skip("bash before 4.4 marks commands from Firn's DEBUG trap, armed after the prompt commands")
	}
	const commands = "echo one\nfalse\necho two\nexit 0\n"
	plain := runIntegratedBash(t, bash, "", armingInstaller, commands)
	wantLog := readHomeFile(plain.home, "preexec")
	if wantLog != "echo one\nfalse\necho two\nexit 0\n" {
		t.Fatalf("plain bash preexec log = %q; the test premise is wrong", wantLog)
	}
	r := runIntegratedBashMerged(t, bash, rcfile, armingInstaller, commands)
	if got := readHomeFile(r.home, "preexec"); r.code != 0 || got != wantLog {
		t.Fatalf("exit %d, preexec log %q; want %q (plain bash)\noutput:\n%q", r.code, got, wantLog, r.stdout)
	}
	want := []string{"D;0", "A", "C", "D;0", "A", "C", "D;1", "A", "C", "D;0", "A", "C"}
	if got := markers(r.stdout); !slices.Equal(got, want) {
		t.Fatalf("markers = %q, want %q\noutput:\n%q", got, want, r.stdout)
	}
}
