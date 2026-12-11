//go:build !windows

package loginenv

import (
	"os/exec"
	"syscall"
)

// detach starts the shell in a session of its own: with no controlling
// terminal an interactive shell cannot stop itself trying to take one, and on
// timeout the whole session, the startup files' children with it, is killed.
func detach(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	cmd.Cancel = func() error {
		return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
	}
}
