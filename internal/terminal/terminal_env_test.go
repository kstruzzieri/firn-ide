package terminal

import (
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"firn/internal/loginenv"
	"firn/internal/loginenv/loginenvtest"
)

// The tests set the environment a terminal starts from with t.Setenv.
// loginenv.LaunchEnviron would keep the one loginenvtest.Start began from for
// every test after it.
func init() { launchEnviron = os.Environ }

// shippedLaunchEnviron is what terminals start from outside the tests: package
// variables are set before init runs.
var shippedLaunchEnviron = launchEnviron

func TestTerminalsStartFromTheLaunchEnvironment(t *testing.T) {
	t.Setenv("PATH", "/usr/bin:/bin:/usr/sbin:/sbin")
	loginenvtest.Start(t, 0, "PATH=/login/bin:/usr/bin:/bin:/usr/sbin:/sbin")
	loginenv.Wait()

	if got := os.Getenv("PATH"); !strings.HasPrefix(got, "/login/bin:") {
		t.Fatalf("Firn's own PATH = %q, want the login one", got)
	}
	if got := lookupEnv(shippedLaunchEnviron(), "PATH"); got != "/usr/bin:/bin:/usr/sbin:/sbin" {
		t.Errorf("a terminal starts from PATH = %q, want the one Firn was opened with", got)
	}
}

// sessionOutput types line into a new session's shell and returns what the
// terminal shows once it contains want, or everything it showed by timeout.
func sessionOutput(t *testing.T, line, want string) string {
	t.Helper()
	session, err := NewSession("", 0, 0)
	if err != nil {
		t.Fatalf("NewSession: %v", err)
	}
	t.Cleanup(func() { _ = session.Close() })
	if err := session.Write([]byte(line + "\n")); err != nil {
		t.Fatalf("Write: %v", err)
	}
	out := make(chan string, 1)
	go func() {
		var seen strings.Builder
		buf := make([]byte, 4096)
		for {
			n, err := session.Read(buf)
			seen.Write(buf[:n])
			if err != nil || strings.Contains(seen.String(), want) {
				out <- seen.String()
				return
			}
		}
	}()
	select {
	case got := <-out:
		return got
	case <-time.After(5 * time.Second):
		_ = session.Close() // ends the reader
		return <-out
	}
}

// TestTerminalPathOrderMatchesATerminalApp: many startup files add a folder to
// PATH only when it is missing. Started from the resolved login environment,
// the folder is there already, macOS's path_helper has moved it behind
// /usr/bin, and nothing moves it back: the system's python3 ran instead of the
// user's. A terminal's shell reads the startup files itself, so it starts from
// what Firn was opened with, as one in Terminal.app does.
func TestTerminalPathOrderMatchesATerminalApp(t *testing.T) {
	requirePTY(t)
	if _, err := os.Stat("/usr/libexec/path_helper"); err != nil {
		t.Skip("no path_helper")
	}
	for shell, rc := range map[string]string{"/bin/zsh": ".zshrc", "/bin/bash": ".bash_profile"} {
		t.Run(filepath.Base(shell), func(t *testing.T) {
			home := t.TempDir()
			bin := filepath.Join(home, "tool", "bin")
			writeRC(t, home, rc, `case ":$PATH:" in *":$HOME/tool/bin:"*) ;; *) export PATH="$HOME/tool/bin:$PATH" ;; esac`+"\n")
			const launchPath = "/usr/bin:/bin:/usr/sbin:/sbin"
			launch := []string{"HOME=" + home, "SHELL=" + shell, "PATH=" + launchPath}
			prev := launchEnviron
			launchEnviron = func() []string { return slices.Clone(launch) }
			t.Cleanup(func() { launchEnviron = prev })
			// Firn's own environment, once the login environment is applied.
			t.Setenv("HOME", home)
			t.Setenv("SHELL", shell)
			t.Setenv("PATH", bin+":"+launchPath)

			got := sessionOutput(t, `echo "first=${PATH%%:*}=end"`, "=end\r\n")

			if want := "first=" + bin + "=end"; !strings.Contains(got, want) {
				t.Errorf("PATH does not start with the user's folder, want %q; the terminal showed %q", want, got)
			}
		})
	}
}

// TestNewSessionDoesNotWaitForTheLoginEnvironment: the shell reads the startup
// files itself, so it has no use for Firn's own reading of them.
func TestNewSessionDoesNotWaitForTheLoginEnvironment(t *testing.T) {
	requirePTY(t)
	launch := append(os.Environ(), "SHELL=/bin/sh")
	prev := launchEnviron
	launchEnviron = func() []string { return slices.Clone(launch) }
	t.Cleanup(func() { launchEnviron = prev })
	loginenvtest.Start(t, 3*time.Second)

	began := time.Now()
	session, err := NewSession("", 0, 0)
	took := time.Since(began)
	if err != nil {
		t.Fatalf("NewSession: %v", err)
	}
	t.Cleanup(func() { _ = session.Close() })
	if took > 2*time.Second {
		t.Errorf("NewSession took %s, waiting for the login environment", took)
	}
}

// TestTerminalGetsAUTF8LocaleWhenNoneIsSet: opened from Finder, Firn has no
// LANG, and a shell without one draws typed non-ASCII as escapes (#562 A4).
// The locale a terminal gets must exist on the system, or the shell falls
// back to ASCII all the same.
func TestTerminalGetsAUTF8LocaleWhenNoneIsSet(t *testing.T) {
	requirePTY(t)
	unsetenv(t, "LANG", "LC_ALL", "LC_CTYPE")
	t.Setenv("SHELL", "/bin/sh")

	got := sessionOutput(t, `echo "charmap:$(locale charmap):end"`, ":end\r\n")

	if !strings.Contains(got, "charmap:UTF-8:end") {
		t.Errorf("the terminal's character set is not UTF-8; it showed %q", got)
	}
}

func TestTerminalKeepsTheUsersLocale(t *testing.T) {
	t.Setenv("LANG", "de_DE.UTF-8")
	for _, shell := range []string{"/bin/zsh", "/bin/sh"} {
		cmd := integratedCommand(shell, t.TempDir())
		if got, _ := envValue(cmd.Env, "LANG"); got != "de_DE.UTF-8" {
			t.Errorf("%s: LANG = %q, want the user's de_DE.UTF-8", shell, got)
		}
	}
}

// TestTerminalNamesFirnNotTheTerminalFirnWasStartedFrom: started from another
// terminal, Firn inherits what that terminal tells its own shells. A Firn
// shell runs in xterm.js, so it is told it runs in Firn (#562 A5).
func TestTerminalNamesFirnNotTheTerminalFirnWasStartedFrom(t *testing.T) {
	parent := map[string]string{
		"TERM_PROGRAM":         "Apple_Terminal",
		"TERM_PROGRAM_VERSION": "455",
		"TERM_SESSION_ID":      "w0t0p0:ABC",
		"LC_TERMINAL":          "iTerm2",
		"LC_TERMINAL_VERSION":  "3.5.0",
		"ITERM_SESSION_ID":     "w0t0p0:DEF",
		"ITERM_PROFILE":        "Default",
		"TMUX":                 "/tmp/tmux-501/default,123,0",
		"TMUX_PANE":            "%1",
		"STY":                  "123.ttys001.host",
	}
	for k, v := range parent {
		t.Setenv(k, v)
	}
	for _, shell := range []string{"/bin/zsh", "/usr/bin/bash", "/bin/sh"} {
		cmd := integratedCommand(shell, t.TempDir())
		if got, _ := envValue(cmd.Env, "TERM_PROGRAM"); got != "Firn" {
			t.Errorf("%s: TERM_PROGRAM = %q, want Firn", shell, got)
		}
		for k := range parent {
			if k == "TERM_PROGRAM" {
				continue
			}
			if v, ok := envValue(cmd.Env, k); ok {
				t.Errorf("%s: %s=%q passed on from the parent terminal", shell, k, v)
			}
		}
	}
}
