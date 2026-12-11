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
)

const integrationVersion = "v1"

//go:embed integration/zdotdir/.zshenv
//go:embed integration/zdotdir/.zshrc
//go:embed integration/firn.bashrc
var integrationFS embed.FS

// wrapperFiles maps the on-disk name to its embedded source path.
var wrapperFiles = map[string]string{
	".zshenv":     "integration/zdotdir/.zshenv",
	".zshrc":      "integration/zdotdir/.zshrc",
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

// integratedCommand builds the command for a terminal's shell: shellCommand's
// integration choice, in terminalEnv's environment.
func integratedCommand(shellPath, cacheRoot string) *exec.Cmd {
	cmd := shellCommand(shellPath, cacheRoot)
	if cmd.Env == nil {
		cmd.Env = os.Environ()
	}
	cmd.Env = terminalEnv(cmd.Env)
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

// shellCommand builds the shell command with OSC 133 integration when the
// shell is supported and wrapper setup succeeds. It is FAIL-OPEN: any failure
// yields a plain shell command so terminal creation never breaks on integration.
func shellCommand(shellPath, cacheRoot string) *exec.Cmd {
	plain := exec.Command(shellPath)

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
		cmd := exec.Command(shellPath)
		userZdotdir := os.Getenv("ZDOTDIR")
		if userZdotdir == "" {
			userZdotdir = os.Getenv("HOME")
		}
		cmd.Env = append(os.Environ(),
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
