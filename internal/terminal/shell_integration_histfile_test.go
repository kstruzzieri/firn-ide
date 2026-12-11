package terminal

import (
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/creack/pty"
)

// printHistfile is the zsh command the tests below end on.
const printHistfile = `print -r -- "HISTFILE=${HISTFILE-<unset>}"`

// zshEnv is the whole environment of a shell under test. Nothing from the
// developer's own session (ZDOTDIR, an exported HISTFILE, TERM_PROGRAM, which
// makes macOS load /etc/zshrc_Apple_Terminal) leaks in.
func zshEnv(home string, extra ...string) []string {
	return append([]string{"PATH=" + os.Getenv("PATH"), "HOME=" + home}, extra...)
}

// reportedHistfile runs cmd and returns the value printHistfile printed.
func reportedHistfile(t *testing.T, cmd *exec.Cmd) string {
	t.Helper()
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("%v: %v\n%s", cmd.Args, err, out)
	}
	for line := range strings.SplitSeq(string(out), "\n") {
		if v, ok := strings.CutPrefix(line, "HISTFILE="); ok {
			return v
		}
	}
	t.Fatalf("%v printed no HISTFILE line:\n%s", cmd.Args, out)
	return ""
}

func writeRC(t *testing.T, dir, name, content string) {
	t.Helper()
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, name), []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
}

// TestIntegratedZshUsesSameHistfileAsPlainZsh: Firn starts zsh with ZDOTDIR on
// its wrapper directory, and the system-wide zshrc runs before the wrapper
// .zshrc can point ZDOTDIR back at the user's. Stock macOS and the grml config
// set HISTFILE from ZDOTDIR there, which put the history of every Firn terminal
// in Firn's cache directory (#560). Whatever this host's system-wide zshrc
// does, a Firn shell must end up with the HISTFILE a plain zsh gets.
func TestIntegratedZshUsesSameHistfileAsPlainZsh(t *testing.T) {
	zsh, err := exec.LookPath("zsh")
	if err != nil {
		t.Skip("zsh not installed")
	}

	cases := []struct {
		name       string
		envZdotdir bool   // the user exports ZDOTDIR before starting Firn
		zshenv     string // the user's .zshenv
		zshrc      string // the user's .zshrc
	}{
		{name: "user sets nothing"},
		{name: "ZDOTDIR in the environment", envZdotdir: true},
		// Whether a .zshenv value survives is the system zshrc's call, not
		// Firn's: stock macOS replaces it in a plain zsh too, Ubuntu and
		// Alpine keep it. Either way Firn must agree with the plain shell.
		// TestZshWrapperMovesHistfileOutOfWrapperDir pins the "kept" half.
		{name: "HISTFILE in the user's .zshenv", zshenv: `HISTFILE="$HOME/from_zshenv"`},
		{name: "HISTFILE in the user's .zshrc", zshrc: `HISTFILE="$HOME/from_zshrc"`},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			home := t.TempDir()
			userDir, userEnv := home, []string(nil)
			t.Setenv("HOME", home)
			t.Setenv("ZDOTDIR", "") // integratedCommand reads both
			if c.envZdotdir {
				userDir = filepath.Join(home, "zdot")
				userEnv = []string{"ZDOTDIR=" + userDir}
				t.Setenv("ZDOTDIR", userDir)
			}
			// Always a .zshrc: zsh runs its new-user setup function for a
			// directory with no startup files, which only the plain shell
			// would see (the wrapper directory always has some).
			writeRC(t, userDir, ".zshrc", c.zshrc+"\n")
			if c.zshenv != "" {
				writeRC(t, userDir, ".zshenv", c.zshenv+"\n")
			}

			plain := exec.Command(zsh, "-ic", printHistfile)
			if loginShells {
				plain.Args[0] = "-zsh" // as Firn's, a login shell on macOS
			}
			plain.Env = zshEnv(home, userEnv...)
			want := reportedHistfile(t, plain)

			firn := integratedCommand(zsh, t.TempDir())
			wrapper, _ := envValue(firn.Env, "ZDOTDIR")
			userZdotdir, _ := envValue(firn.Env, "USER_ZDOTDIR")
			if wrapper == "" || wrapper == userDir {
				t.Fatalf("integratedCommand did not point ZDOTDIR at a wrapper directory: %q", wrapper)
			}
			firn.Args = append(firn.Args, "-ic", printHistfile)
			firn.Env = zshEnv(home, "ZDOTDIR="+wrapper, "USER_ZDOTDIR="+userZdotdir)

			if got := reportedHistfile(t, firn); got != want {
				t.Errorf("HISTFILE in a Firn zsh = %q, want %q as in a plain zsh", got, want)
			}
		})
	}
}

// TestZshWrapperHandsZdotdirBackBeforeTheSystemFiles: the system-wide
// .zprofile and .zshrc run right after the user's .zshenv. They must find the
// ZDOTDIR a plain zsh gives them, not Firn's directory: stock macOS and the
// grml config set HISTFILE from it there, which put the history of every Firn
// terminal in Firn's cache (#560). The test above cannot fail on hosts whose
// own zshrc leaves HISTFILE alone (Ubuntu, Alpine), so this one looks at what
// the end of the user's .zshenv sees, which is what the system files see.
func TestZshWrapperHandsZdotdirBackBeforeTheSystemFiles(t *testing.T) {
	zsh, err := exec.LookPath("zsh")
	if err != nil {
		t.Skip("zsh not installed")
	}
	const seen = `print -r -- "ZDOTDIR=${ZDOTDIR-<unset>}" > "$HOME/seen"`
	cases := []struct {
		name       string
		envZdotdir bool   // the user exports ZDOTDIR before starting Firn
		zshenv     string // the user's .zshenv, before it records ZDOTDIR
	}{
		{name: "user sets nothing"},
		{name: "ZDOTDIR in the environment", envZdotdir: true},
		{name: "ZDOTDIR set in .zshenv", zshenv: `ZDOTDIR="$HOME/.config/zsh"`},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			run := func(cmd *exec.Cmd, home string, env ...string) string {
				t.Helper()
				// Each run must write its own record: a Firn zsh that never
				// read .zshenv would otherwise find the plain one's.
				_ = os.Remove(filepath.Join(home, "seen"))
				cmd.Args = append(cmd.Args, "-ic", "true")
				cmd.Env = zshEnv(home, env...)
				if out, err := cmd.CombinedOutput(); err != nil {
					t.Fatalf("%v: %v\n%s", cmd.Args, err, out)
				}
				got, err := os.ReadFile(filepath.Join(home, "seen"))
				if err != nil {
					t.Fatalf("the user's .zshenv did not run: %v", err)
				}
				return strings.TrimSpace(string(got))
			}
			home := t.TempDir()
			userDir, userEnv := home, []string(nil)
			t.Setenv("HOME", home)
			t.Setenv("ZDOTDIR", "")
			if c.envZdotdir {
				userDir = filepath.Join(home, "zdot")
				userEnv = []string{"ZDOTDIR=" + userDir}
				t.Setenv("ZDOTDIR", userDir)
			}
			writeRC(t, userDir, ".zshenv", "skip_global_compinit=1\n"+c.zshenv+"\n"+seen+"\n")
			writeRC(t, userDir, ".zshrc", "\n")

			plain := exec.Command(zsh)
			if loginShells {
				plain.Args[0] = "-zsh" // as Firn's, a login shell on macOS
			}
			want := run(plain, home, userEnv...)

			firn := integratedCommand(zsh, t.TempDir())
			wrapper, _ := envValue(firn.Env, "ZDOTDIR")
			userZdotdir, _ := envValue(firn.Env, "USER_ZDOTDIR")
			got := run(firn, home, "ZDOTDIR="+wrapper, "USER_ZDOTDIR="+userZdotdir)

			if got != want {
				t.Errorf("after the user's .zshenv, a Firn zsh has %s, a plain zsh %s", got, want)
			}
		})
	}
}

// TestIntegratedZshLeavesAppleTerminalSessionsOff: a Firn started from a shell
// inside Apple's Terminal inherits TERM_PROGRAM and TERM_SESSION_ID. Passed on,
// they make /etc/zshrc load Terminal's per-tab session support, which switches
// HISTFILE to a per-tab file at the first prompt, so every Firn terminal
// shared one tab's history (#560). Firn's shells are told they run in Firn
// instead (#562 A5). The shell has to reach a prompt for that to show, so this
// one needs a terminal. On other systems the two variables mean nothing and
// the test passes on the default alone.
func TestIntegratedZshLeavesAppleTerminalSessionsOff(t *testing.T) {
	requirePTY(t)
	zsh, err := exec.LookPath("zsh")
	if err != nil {
		t.Skip("zsh not installed")
	}
	home := t.TempDir()
	// Ubuntu compinit can prompt about CI completion directories and consume the probe.
	writeRC(t, home, ".zshenv", "skip_global_compinit=1\n")
	writeRC(t, home, ".zshrc", "\n")
	t.Setenv("HOME", home)
	t.Setenv("ZDOTDIR", "")

	// What a terminal that is not Apple's gives a plain zsh.
	plain := exec.Command(zsh, "-ic", printHistfile)
	if loginShells {
		plain.Args[0] = "-zsh" // as Firn's, a login shell on macOS
	}
	plain.Env = zshEnv(home)
	want := reportedHistfile(t, plain)

	// Firn itself started from a shell in Apple's Terminal.
	t.Setenv("TERM_PROGRAM", "Apple_Terminal")
	t.Setenv("TERM_SESSION_ID", "firn-560-test")
	cmd := integratedCommand(zsh, t.TempDir())
	wrapper, _ := envValue(cmd.Env, "ZDOTDIR")
	if wrapper == "" || wrapper == home {
		t.Fatalf("integratedCommand did not point ZDOTDIR at a wrapper directory: %q", wrapper)
	}
	// Only what integratedCommand passes on of those two (#562 A5).
	firnEnv := []string{"ZDOTDIR=" + wrapper, "USER_ZDOTDIR=" + home, "TERM=xterm-256color"}
	for _, key := range []string{"TERM_PROGRAM", "TERM_SESSION_ID"} {
		if v, ok := envValue(cmd.Env, key); ok {
			firnEnv = append(firnEnv, key+"="+v)
		}
	}
	cmd.Env = zshEnv(home, firnEnv...)

	ptmx, err := pty.Start(cmd)
	if err != nil {
		t.Fatalf("pty.Start: %v", err)
	}
	// One waiter, and a cleanup registered before anything can fail, so every
	// way out of the test ends the shell and reaps it.
	exited := make(chan struct{})
	go func() { _ = cmd.Wait(); close(exited) }()
	t.Cleanup(func() {
		_ = cmd.Process.Kill() // already gone on the normal path
		<-exited
		_ = ptmx.Close()
	})
	go func() { _, _ = io.Copy(io.Discard, ptmx) }() // or the shell blocks on a full terminal

	// Typed at the first prompt, so every first-prompt hook has run by then.
	if _, err := ptmx.Write([]byte(printHistfile + ` > "$HOME/seen"` + "\nexit\n")); err != nil {
		t.Fatalf("write: %v", err)
	}
	select {
	case <-exited:
	case <-time.After(10 * time.Second):
		t.Fatal("zsh did not exit")
	}

	seen, err := os.ReadFile(filepath.Join(home, "seen"))
	if err != nil {
		t.Fatalf("the shell never ran the typed command: %v", err)
	}
	if got := strings.TrimSpace(strings.TrimPrefix(string(seen), "HISTFILE=")); got != want {
		t.Errorf("HISTFILE after the first prompt = %q, want %q", got, want)
	}
	// Nothing of the session may be left behind in Firn's cache either.
	for _, name := range []string{".zsh_history", ".zsh_sessions"} {
		if _, err := os.Lstat(filepath.Join(wrapper, name)); err == nil {
			t.Errorf("%s was written to the wrapper directory", name)
		}
	}
}
