package terminal

import (
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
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
	if want := runtime.GOOS == "darwin"; loginShells != want {
		t.Errorf("loginShells = %v on %s, want %v", loginShells, runtime.GOOS, want)
	}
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
	var mu sync.Mutex
	var seen strings.Builder
	done := make(chan struct{})
	go func() {
		defer close(done)
		buf := make([]byte, 4096)
		for {
			n, err := ptmx.Read(buf)
			mu.Lock()
			seen.Write(buf[:n])
			all := true
			for _, w := range want {
				all = all && strings.Contains(seen.String(), w)
			}
			mu.Unlock()
			if err != nil || all {
				return
			}
		}
	}()
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		// A master that could not be made pollable ignores Close while a
		// Read is pending, so end the shell too, and do not wait for ever.
		_ = cmd.Process.Kill()
		_ = ptmx.Close()
		select {
		case <-done:
		case <-time.After(2 * time.Second):
		}
	}
	mu.Lock()
	defer mu.Unlock()
	return seen.String()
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

// marksTrueThenFalse reports whether out holds the marks of `true` and then
// `false` run at successive prompts: each started, ended with its status, and
// followed by a prompt.
func marksTrueThenFalse(out string) bool {
	want := []string{"C", "D;0", "A", "C", "D;1", "A"}
	got := markers(out)
	for i := 0; i+len(want) <= len(got); i++ {
		if slices.Equal(got[i:i+len(want)], want) {
			return true
		}
	}
	return false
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

// A guarded test can leave the profile's status nonzero without triggering
// errexit. An unguarded failure inside the profile must still stop execution.
func TestIntegratedBashLoginProfileErrexit(t *testing.T) {
	bash, err := exec.LookPath("bash")
	if err != nil {
		t.Skip("bash not installed")
	}
	requirePTY(t)
	withLoginShells(t, true)
	for _, tc := range []struct {
		name, last    string
		reachesPrompt bool
	}{
		{"missing optional file", `[[ -f "$HOME/.optional" ]] && source "$HOME/.optional"`, true},
		{"failed command", "false\necho ran-after-failure", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			home := t.TempDir()
			t.Setenv("HOME", home)
			writeRC(t, home, ".bash_profile", "set -e\necho profile-started\n"+tc.last+"\n")
			cmd := integratedCommand(bash, t.TempDir())
			login, _ := envValue(cmd.Env, "FIRN_BASH_LOGIN")
			cmd.Env = zshEnv(home, "TERM=xterm-256color", "FIRN_BASH_LOGIN="+login)
			got := ptyOutput(t, cmd, "echo prompt-$((1+1))\nexit\n", "prompt-2")
			if !strings.Contains(got, "profile-started") || strings.Contains(got, "ran-after-failure") ||
				strings.Contains(got, "prompt-2") != tc.reachesPrompt {
				t.Errorf("unexpected profile execution: %q", got)
			}
		})
	}
}

// firnZshMarks starts Firn's zsh for a home with these startup files, runs
// `true` and `false`, and returns what the terminal showed.
func firnZshMarks(t *testing.T, zshenv, zshrc string) string {
	t.Helper()
	home := t.TempDir()
	writeRC(t, home, ".zshenv", "skip_global_compinit=1\n"+zshenv+"\n")
	writeRC(t, home, ".zshrc", zshrc+"\n")
	cmd := firnZsh(t, home)
	// done-2 is printed only by the last command, never echoed as typed.
	return ptyOutput(t, cmd, "true\nfalse\necho done-$((1+1))\nexit\n", "done-2")
}

// TestIntegratedZshMarksCommandsWhenTheLineEditorHooksAreTaken: Debian's
// and Ubuntu's /etc/zsh/zshrc, and many prompt setups, define zle-line-init
// or zle-line-pre-redraw themselves. With precmd_functions also replaced,
// Firn must still mark commands, and the user's widget must still run.
func TestIntegratedZshMarksCommandsWhenTheLineEditorHooksAreTaken(t *testing.T) {
	for _, widget := range []string{"zle-line-init", "zle-line-pre-redraw"} {
		t.Run(widget, func(t *testing.T) {
			got := firnZshMarks(t, "", `function `+widget+`() { builtin printf '[user-widget]' }
zle -N `+widget+`
precmd_functions=()
preexec_functions=()`)

			if !marksTrueThenFalse(got) {
				t.Errorf("marks %q; the terminal showed %q", markers(got), got)
			}
			if !strings.Contains(got, "[user-widget]") {
				t.Errorf("the user's %s did not run; the terminal showed %q", widget, got)
			}
		})
	}
}

// TestIntegratedZshMarksCommandsWithTheUsersOptions: Firn's setup runs after
// the user's .zshenv, under whatever options it set.
func TestIntegratedZshMarksCommandsWithTheUsersOptions(t *testing.T) {
	cases := []struct{ name, zshenv, zshrc string }{
		{"KSH_ARRAYS and ERR_RETURN", "setopt KSH_ARRAYS ERR_RETURN", "precmd_functions=()\npreexec_functions=()"},
		{"NO_UNSET", "setopt NO_UNSET", ""},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got := firnZshMarks(t, c.zshenv, c.zshrc)
			if !marksTrueThenFalse(got) {
				t.Errorf("marks %q; the terminal showed %q", markers(got), got)
			}
		})
	}
}

// TestIntegratedZshKeepsAnErrExitShellOpen: an interactive shell with
// ERR_EXIT ends at a failing command, not at Firn's own steps.
func TestIntegratedZshKeepsAnErrExitShellOpen(t *testing.T) {
	home := t.TempDir()
	writeRC(t, home, ".zshenv", "skip_global_compinit=1\n")
	writeRC(t, home, ".zshrc", "setopt ERR_EXIT\n")
	cmd := firnZsh(t, home)

	got := ptyOutput(t, cmd, "true\necho done-$((1+1))\nexit\n", "done-2")

	if !strings.Contains(got, "done-2") || !marksACommand(got) {
		t.Errorf("the shell did not reach its second command; the terminal showed %q", got)
	}
}

// TestIntegratedZshDoesNotExportItsGuard: with ALLEXPORT, Firn's guard would
// reach every program the shell starts, and a Firn started from it would set
// up no integration in its own terminals.
func TestIntegratedZshDoesNotExportItsGuard(t *testing.T) {
	home := t.TempDir()
	writeRC(t, home, ".zshenv", "skip_global_compinit=1\nsetopt ALLEXPORT\n")
	writeRC(t, home, ".zshrc", "\n")
	cmd := firnZsh(t, home)

	// 42- is computed, so only the output, not the echoed command, holds it.
	got := ptyOutput(t, cmd, "echo $((40+2))-exported-$(env | grep -c '^FIRN_')\nexit\n", "42-exported-")

	if !strings.Contains(got, "42-exported-0") {
		t.Errorf("Firn's variables reached the shell's children; the terminal showed %q", got)
	}
}

// TestIntegratedCommandDropsInheritedFirnState: a Firn started from a Firn
// terminal inherits that shell's state. It must not decide anything here.
func TestIntegratedCommandDropsInheritedFirnState(t *testing.T) {
	withLoginShells(t, false)
	t.Setenv("FIRN_SHELL_INTEGRATION", "1")
	t.Setenv("FIRN_BASH_LOGIN", "1")
	for _, sh := range []string{"/bin/zsh", "/usr/bin/bash", "/bin/sh"} {
		cmd := integratedCommand(sh, t.TempDir())
		for _, key := range []string{"FIRN_SHELL_INTEGRATION", "FIRN_BASH_LOGIN"} {
			if v, ok := envValue(cmd.Env, key); ok {
				t.Errorf("%s: inherited %s=%q passed on", sh, key, v)
			}
		}
	}
}

// TestIntegratedZshKeepsTheFirstPromptsStatus: at the first prompt, $? is the
// status of the last startup command, as in a plain zsh; a prompt that shows
// %? shows it. Firn's installer must not leave its own status there.
func TestIntegratedZshKeepsTheFirstPromptsStatus(t *testing.T) {
	home := t.TempDir()
	writeRC(t, home, ".zshenv", "skip_global_compinit=1\n")
	writeRC(t, home, ".zshrc", "(exit 42)\n")
	cmd := firnZsh(t, home)

	got := ptyOutput(t, cmd, "echo first-$?\nexit\n", "first-4", "first-0")

	if !strings.Contains(got, "first-42") {
		t.Errorf("the first command did not see the startup status 42; the terminal showed %q", got)
	}
}

// TestIntegratedZshMarksCommandsWithoutSched: a user may disable sched, or
// define a function of that name. Firn's install then falls back to a precmd
// function.
func TestIntegratedZshMarksCommandsWithoutSched(t *testing.T) {
	cases := map[string]string{
		"sched disabled":   "zmodload zsh/sched\ndisable sched",
		"a sched function": "sched() { : }",
	}
	for name, zshenv := range cases {
		t.Run(name, func(t *testing.T) {
			got := firnZshMarks(t, zshenv, "")
			if !marksTrueThenFalse(got) {
				t.Errorf("marks %q; the terminal showed %q", markers(got), got)
			}
		})
	}
}

func TestIntegratedZshMarksWithoutSchedAfterPromptReset(t *testing.T) {
	const noSched = "zmodload zsh/sched\ndisable sched\n"
	got := firnZshMarks(t, noSched, `precmd() { print user-prompt }
precmd_functions=()
preexec_functions=()`)
	if !marksTrueThenFalse(got) || !strings.Contains(got, "user-prompt") {
		t.Errorf("missing command marks or user hook: %q", got)
	}

	// If the user's widget already owns the redraw, leave it in place.
	got = firnZshMarks(t, noSched+`user_widget() { print user-redraw }
zle -N zle-line-pre-redraw user_widget`, "")
	if !marksTrueThenFalse(got) || !strings.Contains(got, "user-redraw") {
		t.Errorf("missing command marks or user widget: %q", got)
	}
}

// TestIntegratedZshStaysOpenWithErrExitAndAFailedStartup: startup files that
// turn ERR_EXIT on and end on a guarded test (`[[ -f x ]] && ...`) leave $?
// at 1 without ending a plain zsh. Firn's installer must not end it either.
func TestIntegratedZshStaysOpenWithErrExitAndAFailedStartup(t *testing.T) {
	home := t.TempDir()
	writeRC(t, home, ".zshenv", "skip_global_compinit=1\n")
	writeRC(t, home, ".zshrc", "setopt ERR_EXIT\n[[ -f /nonexistent ]] && :\n")
	cmd := firnZsh(t, home)

	got := ptyOutput(t, cmd, "echo still-$((1+1))\nexit\n", "still-2")

	if !strings.Contains(got, "still-2") {
		t.Errorf("the shell closed at its first prompt; the terminal showed %q", got)
	}
}
