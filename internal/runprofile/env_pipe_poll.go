//go:build !windows && !darwin

package runprofile

import "golang.org/x/sys/unix"

func waitForEnvPipe(fd, wake int) error {
	fds := []unix.PollFd{{Fd: int32(fd), Events: unix.POLLIN}, {Fd: int32(wake), Events: unix.POLLIN}}
	_, err := unix.Poll(fds, -1)
	return err
}
