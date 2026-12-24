package terminal

import (
	"bytes"
	"embed"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"

	"firn/internal/loginenv"
)

// integrationVersion names the directory the scripts are written to. v2 has
// no wrapper .zshrc (#562): a v1 directory another Firn still uses keeps its
// own files.
const integrationVersion = "v2"

//go:embed integration/zdotdir/.zshenv
//go:embed integration/firn.bashrc
var integrationFS embed.FS

// wrapperFiles maps the on-disk name to its embedded source path.
var wrapperFiles = map[string]string{
	".zshenv":     "integration/zdotdir/.zshenv",
	"firn.bashrc": "integration/firn.bashrc",
}

// ensureWrapperFiles writes the shell-integration scripts under
// <root>/firn-ide/shell-integration/<version>/ and returns that directory.
// It rewrites any file whose content differs from the embedded source and
// re-asserts perms even when content is current. Dirs are 0700 and scripts
// 0600 — they are code-execution inputs.
func ensureWrapperFiles(root string) (string, error) {
	dir := filepath.Join(root, "firn-ide", "shell-integration", integrationVersion)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", err
	}
	if err := os.Chmod(dir, 0o700); err != nil {
		return "", err
	}
	for name, src := range wrapperFiles {
		want, err := integrationFS.ReadFile(src)
		if err != nil {
			return "", err
		}
		dst := filepath.Join(dir, name)
		if got, err := os.ReadFile(dst); err == nil && bytes.Equal(got, want) {
			// Content current; re-assert perms in case they drifted.
			if err := os.Chmod(dst, 0o600); err != nil {
				return "", err
			}
			continue
		}
		// Write atomically (temp + rename) so a shell sourcing the file never
		// observes a partial write when terminals are created concurrently.
		if err := writeFileAtomic(dir, dst, want, 0o600); err != nil {
			return "", err
		}
	}
	return dir, nil
}

// writeFileAtomic writes data to a temp file in dir, then renames it over dst.
// Rename is atomic within a filesystem, so a concurrent reader (a shell sourcing
// the script) sees either the complete old file or the complete new one.
func writeFileAtomic(dir, dst string, data []byte, perm os.FileMode) error {
	tmp, err := os.CreateTemp(dir, ".firn-*.tmp")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
		return err
	}
	if err := tmp.Chmod(perm); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
		return err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	if err := os.Rename(tmpName, dst); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	return nil
}

// launchEnviron is what a terminal's shell starts from: the environment Firn was
// opened with, not the login environment Firn applied to itself since. The shell
// reads the startup files that made it. Reading them a second time on top of
// their own result reorders PATH: macOS's path_helper moves the user's folders
// behind the system's, and a line that adds a folder only when it is missing
// leaves it there. A variable for the tests.
var launchEnviron = loginenv.LaunchEnviron

// integratedCommand builds the command for a terminal's shell: shellCommand's
// integration choice, in terminalEnv's environment.
func integratedCommand(shellPath, cacheRoot string) *exec.Cmd {
	cmd := shellCommand(shellPath, cacheRoot)
	if cmd.Env == nil {
		cmd.Env = launchEnviron()
	}
	cmd.Env = terminalEnv(cmd.Env)
	if loginShells && slices.Contains(cmd.Args, "--rcfile") {
		cmd.Env = append(cmd.Env, "FIRN_BASH_LOGIN=1")
	}
	return cmd
}

// parentTerminal lists what another terminal tells the shells it starts. Firn
// started from one inherits them, but a Firn shell runs in xterm.js (#562 A5):
// with Apple's TERM_SESSION_ID zsh saves Terminal's per-tab session, with
// TMUX a shell thinks it is inside tmux, and LC_TERMINAL travels over ssh.
//
// ponytail: the macOS terminals the audit measured, plus tmux and screen. Add
// another emulator's variables when one is seen to do harm.
var parentTerminal = []string{
	"ITERM_PROFILE", "ITERM_SESSION_ID", "LC_TERMINAL", "LC_TERMINAL_VERSION",
	"STY", "TERM_PROGRAM_VERSION", "TERM_SESSION_ID", "TMUX", "TMUX_PANE",
	// A Firn started from a Firn terminal inherits that shell's state; it
	// must decide nothing here. integratedCommand sets FIRN_BASH_LOGIN anew.
	"FIRN_BASH_LOGIN", "FIRN_SHELL_INTEGRATION",
}

// terminalEnv is env as a terminal's shell gets it. TERM and COLORTERM
// describe xterm.js, the emulator that actually renders the output, and
// TERM_PROGRAM names Firn, whatever Firn inherited: started by launchd
// (Finder, the Dock, `open`) Firn has no TERM, and zsh then treats the PTY as
// dumb and draws Backspace as a space (#556); started from another terminal it
// has that terminal's. Without a LANG a shell's character set is ASCII and
// typed non-ASCII is drawn as escapes (#562 A4), so a shell gets a UTF-8 one
// unless the user set their own. os/exec keeps the last value of a duplicate
// key, so appending overrides.
func terminalEnv(env []string) []string {
	env = slices.DeleteFunc(env, func(kv string) bool {
		key, _, _ := strings.Cut(kv, "=")
		return slices.Contains(parentTerminal, key)
	})
	env = append(env, "TERM=xterm-256color", "COLORTERM=truecolor", "TERM_PROGRAM=Firn")
	if lookupEnv(env, "LANG") == "" {
		env = append(env, "LANG="+defaultLang())
	}
	return env
}

// defaultLang is a UTF-8 locale for a shell that has none. Every Mac has
// en_US.UTF-8. Debian, Ubuntu and Fedora install C.UTF-8;
// TestTerminalGetsAUTF8LocaleWhenNoneIsSet checks it on the Linux CI runner.
//
// ponytail: English, not the user's region from System Settings, which is
// what a shell had before anyway. A Linux system without C.UTF-8 and without
// a LANG of its own would see locale warnings; check `locale -a` if that is
// ever reported. Read the region when someone asks for it.
func defaultLang() string {
	if runtime.GOOS == "darwin" {
		return "en_US.UTF-8"
	}
	return "C.UTF-8"
}

// lookupEnv returns key's value in env; the last entry wins, as in os/exec.
func lookupEnv(env []string, key string) string {
	for i := len(env) - 1; i >= 0; i-- {
		if k, v, ok := strings.Cut(env[i], "="); ok && k == key {
			return v
		}
	}
	return ""
}

// loginShells says whether a terminal's shell is a login shell. A macOS
// terminal starts one, and so it reads ~/.zprofile, where Homebrew's
// installer writes its PATH line, and /etc/zprofile; a Linux terminal does
// not (#562 B).
var loginShells = runtime.GOOS == "darwin"

// shellCommand builds the shell command with OSC 133 integration when the
// shell is supported and wrapper setup succeeds. It is FAIL-OPEN: any failure
// yields a plain shell command so terminal creation never breaks on integration.
//
// A shell is told it is a login shell the way login(1) tells it, by a "-"
// before its name. A login bash ignores --rcfile, so bash is told by
// FIRN_BASH_LOGIN instead and firn.bashrc reads the login files itself.
func shellCommand(shellPath, cacheRoot string) *exec.Cmd {
	plain := loginCommand(shellPath)

	kind := shellKind(shellPath)
	if kind == "" || cacheRoot == "" {
		return plain
	}
	dir, err := ensureWrapperFiles(cacheRoot)
	if err != nil {
		return plain
	}

	switch kind {
	case "zsh":
		cmd := loginCommand(shellPath)
		env := launchEnviron()
		userZdotdir := lookupEnv(env, "ZDOTDIR")
		if userZdotdir == "" {
			userZdotdir = lookupEnv(env, "HOME")
		}
		cmd.Env = append(env,
			"ZDOTDIR="+dir,
			"USER_ZDOTDIR="+userZdotdir,
		)
		return cmd
	case "bash":
		return exec.Command(shellPath, "--rcfile", filepath.Join(dir, "firn.bashrc"), "-i")
	default:
		return plain
	}
}

// loginCommand runs shellPath, as a login shell where terminals start one.
func loginCommand(shellPath string) *exec.Cmd {
	cmd := exec.Command(shellPath)
	if loginShells {
		cmd.Args[0] = "-" + filepath.Base(shellPath)
	}
	return cmd
}

// shellKind returns "zsh", "bash", or "" (unsupported) for a shell path.
func shellKind(shellPath string) string {
	// Normalize Windows separators so filepath.Base works regardless of host OS.
	normalized := strings.ReplaceAll(shellPath, "\\", "/")
	base := strings.ToLower(filepath.Base(normalized))
	base = strings.TrimSuffix(base, ".exe")
	switch base {
	case "zsh":
		return "zsh"
	case "bash":
		return "bash"
	default:
		return ""
	}
}
