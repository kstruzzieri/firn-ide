//go:build !windows

package loginenv

import (
	"os/exec"
	"syscall"
)

// detach starts the shell in a session of its own: with no controlling
// terminal an interactive shell cannot stop itself trying to take one. On
// timeout its process group is killed, and with it what the startup files
// started, except a job they moved to a group of its own (`set -m`).
func detach(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	cmd.Cancel = func() error {
		return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
	}
}
