package terminal

import (
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/creack/pty"
)

// withLoginShells sets whether terminals start login shells, as on macOS, for
// one test.
func withLoginShells(t *testing.T, on bool) {
	t.Helper()
	prev := loginShells
	loginShells = on
	t.Cleanup(func() { loginShells = prev })
}

// TestShellCommandStartsLoginShellsOnlyWhereTerminalsDo: a macOS terminal
// starts a login shell, a Linux one does not (#562 B). A shell is told it is a
// login shell the way login(1) tells it, by a "-" before its name. bash is the
// exception: a login bash ignores --rcfile, so it is told by a variable and
// firn.bashrc reads the login files itself.
func TestShellCommandStartsLoginShellsOnlyWhereTerminalsDo(t *testing.T) {
	for _, on := range []bool{true, false} {
		withLoginShells(t, on)
		for _, sh := range []string{"/bin/zsh", "/bin/sh", "/usr/bin/fish"} {
			cmd := integratedCommand(sh, t.TempDir())
			want := sh
			if on {
				want = "-" + filepath.Base(sh)
			}
			if cmd.Args[0] != want {
				t.Errorf("login=%v %s: argv[0] = %q, want %q", on, sh, cmd.Args[0], want)
			}
			if cmd.Path != sh {
				t.Errorf("login=%v %s: Path = %q", on, sh, cmd.Path)
			}
		}
		bash := integratedCommand("/usr/bin/bash", t.TempDir())
		if strings.HasPrefix(bash.Args[0], "-") {
			t.Errorf("login=%v: bash argv[0] = %q; a login bash ignores --rcfile", on, bash.Args[0])
		}
		if v, _ := envValue(bash.Env, "FIRN_BASH_LOGIN"); (v == "1") != on {
			t.Errorf("login=%v: FIRN_BASH_LOGIN = %q", on, v)
		}
	}
}

// zshRun runs cmd's zsh with "-i -c script" in home and returns its output.
func zshRun(t *testing.T, cmd *exec.Cmd, script string, env ...string) string {
	t.Helper()
	cmd.Args = append(cmd.Args, "-i", "-c", script)
	cmd.Env = env
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("%v: %v\n%s", cmd.Args, err, out)
	}
	for line := range strings.SplitSeq(string(out), "\n") {
		if strings.HasPrefix(line, "report:") {
			return line
		}
	}
	t.Fatalf("%v printed no report:\n%s", cmd.Args, out)
	return ""
}

// TestIntegratedZshReadsTheStartupFilesAPlainZshReads: whatever a plain zsh
// reads, a Firn zsh reads, from the same directory (#562 B2, B3). Firn's
// wrapper hands ZDOTDIR back before any startup file but the user's .zshenv
// runs, so a ZDOTDIR that .zshenv sets is honoured, a login shell reads
// .zprofile and .zlogin, and the system's files see the user's ZDOTDIR, not
// Firn's directory (which is what put history in Firn's cache, #560).
func TestIntegratedZshReadsTheStartupFilesAPlainZshReads(t *testing.T) {
	zsh, err := exec.LookPath("zsh")
	if err != nil {
		t.Skip("zsh not installed")
	}
	const report = `print -r -- "report: zprofile=${FROM_ZPROFILE-} zshrc=${FROM_ZSHRC-} zlogin=${FROM_ZLOGIN-} zdotdir=${ZDOTDIR-<unset>}"`
	cases := []struct {
		name    string
		zshenv  string // the user's .zshenv, in HOME
		userDir string // where the other files go, under HOME
	}{
		{name: "files in HOME", userDir: "."},
		{name: "ZDOTDIR set in .zshenv", zshenv: `ZDOTDIR="$HOME/.config/zsh"`, userDir: ".config/zsh"},
	}
	for _, c := range cases {
		for _, login := range []bool{true, false} {
			t.Run(c.name+map[bool]string{true: "/login", false: "/not login"}[login], func(t *testing.T) {
				withLoginShells(t, login)
				home := t.TempDir()
				t.Setenv("HOME", home)
				t.Setenv("ZDOTDIR", "")
				// skip_global_compinit: Ubuntu's zshrc can stop to ask about
				// completion directories.
				writeRC(t, home, ".zshenv", "skip_global_compinit=1\n"+c.zshenv+"\n")
				dir := filepath.Join(home, c.userDir)
				writeRC(t, dir, ".zprofile", "export FROM_ZPROFILE=yes\n")
				writeRC(t, dir, ".zshrc", "export FROM_ZSHRC=yes\n")
				writeRC(t, dir, ".zlogin", "export FROM_ZLOGIN=yes\n")

				plain := exec.Command(zsh)
				if login {
					plain.Args[0] = "-zsh"
				}
				want := zshRun(t, plain, report, zshEnv(home, "TERM=xterm-256color")...)

				firn := integratedCommand(zsh, t.TempDir())
				wrapper, _ := envValue(firn.Env, "ZDOTDIR")
				userZdotdir, _ := envValue(firn.Env, "USER_ZDOTDIR")
				got := zshRun(t, firn, report, zshEnv(home, "TERM=xterm-256color",
					"ZDOTDIR="+wrapper, "USER_ZDOTDIR="+userZdotdir)...)

				if got != want {
					t.Errorf("Firn zsh: %q\nplain zsh: %q", got, want)
				}
				if login && !strings.Contains(got, "zprofile=yes zshrc=yes zlogin=yes") {
					t.Errorf("a login zsh did not read every startup file: %q", got)
				}
			})
		}
	}
}

// ptyOutput starts cmd in a terminal, types input, and returns what the
// terminal shows once it contains every one of want, or all it showed by
// the deadline.
func ptyOutput(t *testing.T, cmd *exec.Cmd, input string, want ...string) string {
	t.Helper()
	started, err := pty.Start(cmd)
	if err != nil {
		t.Fatalf("pty.Start: %v", err)
	}
	// Pollable, so Close ends a blocked Read (#558).
	ptmx := pollableMaster(started)
	exited := make(chan struct{})
	go func() { _ = cmd.Wait(); close(exited) }()
	t.Cleanup(func() {
		_ = cmd.Process.Kill()
		// Close before waiting: on macOS a shell killed with unread output
		// waits in the kernel for the terminal to drain.
		_ = ptmx.Close()
		<-exited
	})
	if _, err := ptmx.Write([]byte(input)); err != nil {
		t.Fatalf("write: %v", err)
	}
	out := make(chan string, 1)
	go func() {
		var seen strings.Builder
		buf := make([]byte, 4096)
		for {
			n, err := ptmx.Read(buf)
			seen.Write(buf[:n])
			all := true
			for _, w := range want {
				all = all && strings.Contains(seen.String(), w)
			}
			if err != nil || all {
				out <- seen.String()
				return
			}
		}
	}()
	select {
	case s := <-out:
		return s
	case <-time.After(10 * time.Second):
		_ = ptmx.Close()
		return <-out
	}
}

// firnZsh is integratedCommand's zsh for home, with nothing of the
// developer's own environment.
func firnZsh(t *testing.T, home string) *exec.Cmd {
	t.Helper()
	zsh, err := exec.LookPath("zsh")
	if err != nil {
		t.Skip("zsh not installed")
	}
	requirePTY(t)
	t.Setenv("HOME", home)
	t.Setenv("ZDOTDIR", "")
	cmd := integratedCommand(zsh, t.TempDir())
	wrapper, _ := envValue(cmd.Env, "ZDOTDIR")
	userZdotdir, _ := envValue(cmd.Env, "USER_ZDOTDIR")
	cmd.Env = zshEnv(home, "TERM=xterm-256color", "TERM_PROGRAM=Firn", "ZDOTDIR="+wrapper, "USER_ZDOTDIR="+userZdotdir)
	return cmd
}

const (
	oscCommandStart = "\x1b]133;C\a"
	oscCommandEnd   = "\x1b]133;D;0\a"
)

// marksACommand reports whether out marks a command's start and, after it,
// its end: the first prompt is marked as an end too, before any start.
func marksACommand(out string) bool {
	i := strings.Index(out, oscCommandStart)
	return i >= 0 && strings.Contains(out[i:], oscCommandEnd)
}

// TestIntegratedZshMarksCommandsWithNoUnset: NO_UNSET in the user's .zshenv
// made Firn's own check an error, and the terminal lost its command marks
// (#562 B4).
func TestIntegratedZshMarksCommandsWithNoUnset(t *testing.T) {
	home := t.TempDir()
	writeRC(t, home, ".zshenv", "skip_global_compinit=1\nsetopt NO_UNSET\n")
	writeRC(t, home, ".zshrc", "\n")
	cmd := firnZsh(t, home)

	// done-2 is printed only by the second command, never echoed as typed.
	got := ptyOutput(t, cmd, "true\necho done-$((1+1))\nexit\n", "done-2")

	if !marksACommand(got) {
		t.Errorf("no command marks with NO_UNSET; the terminal showed %q", got)
	}
}

// TestIntegratedZshMarksCommandsWhenZshrcReplacesPrecmdFunctions: Firn's
// hooks are installed at the first prompt. A .zshrc that assigns
// precmd_functions outright, instead of adding to it, must not take the
// command marks away.
func TestIntegratedZshMarksCommandsWhenZshrcReplacesPrecmdFunctions(t *testing.T) {
	home := t.TempDir()
	writeRC(t, home, ".zshenv", "skip_global_compinit=1\n")
	writeRC(t, home, ".zshrc", "precmd_functions=()\npreexec_functions=()\n")
	cmd := firnZsh(t, home)

	// done-2 is printed only by the second command, never echoed as typed.
	got := ptyOutput(t, cmd, "true\necho done-$((1+1))\nexit\n", "done-2")

	if !marksACommand(got) {
		t.Errorf("no command marks after .zshrc reset precmd_functions; the terminal showed %q", got)
	}
}

// TestIntegratedBashReadsTheFilesATerminalsBashReads: a macOS terminal's bash
// is a login shell and reads ~/.bash_profile, not ~/.bashrc; a Linux
// terminal's reads ~/.bashrc (#562 B5). Firn's integration is installed
// either way.
func TestIntegratedBashReadsTheFilesATerminalsBashReads(t *testing.T) {
	bash, err := exec.LookPath("bash")
	if err != nil {
		t.Skip("bash not installed")
	}
	requirePTY(t)
	for _, login := range []bool{true, false} {
		t.Run(map[bool]string{true: "login", false: "not login"}[login], func(t *testing.T) {
			withLoginShells(t, login)
			home := t.TempDir()
			t.Setenv("HOME", home)
			writeRC(t, home, ".bash_profile", "export FROM_BASH_PROFILE=yes\n")
			writeRC(t, home, ".bashrc", "export FROM_BASHRC=yes\n")
			cmd := integratedCommand(bash, t.TempDir())
			extra := []string{"TERM=xterm-256color"}
			if v, ok := envValue(cmd.Env, "FIRN_BASH_LOGIN"); ok {
				extra = append(extra, "FIRN_BASH_LOGIN="+v)
			}
			cmd.Env = zshEnv(home, extra...)
			want := "report: profile=yes bashrc=\r"
			if !login {
				want = "report: profile= bashrc=yes\r"
			}

			got := ptyOutput(t, cmd, `echo "report: profile=${FROM_BASH_PROFILE-} bashrc=${FROM_BASHRC-}"`+"\necho done-$((1+1))\nexit\n", "done-2")

			if !strings.Contains(got, want) {
				t.Errorf("want %q; the terminal showed %q", want, got)
			}
			if !marksACommand(got) {
				t.Errorf("no command marks; the terminal showed %q", got)
			}
		})
	}
}
