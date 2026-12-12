//go:build !windows

package loginenv

import "syscall"

// processAlive reports whether pid still exists. The startup file's child is
// not ours to reap: once its shell is gone, init reaps it.
func processAlive(pid int) bool {
	return syscall.Kill(pid, 0) == nil
}

func syscallKill(pid int) error { return syscall.Kill(pid, syscall.SIGKILL) }
