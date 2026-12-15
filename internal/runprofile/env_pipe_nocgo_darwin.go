//go:build !cgo

package runprofile

import (
	"fmt"

	"golang.org/x/sys/unix"
)

// Package tests can run without cgo. Only the packaged app has Darwin's
// unlimited select. Check the size before indexing Go's fixed-size fd_set.
func waitForEnvPipe(fd, wake int) error {
	n := max(fd, wake) + 1
	if n > unix.FD_SETSIZE {
		return fmt.Errorf("waiting for env pipe: descriptor %d exceeds the non-cgo select limit", n-1)
	}
	var read unix.FdSet
	read.Set(fd)
	read.Set(wake)
	_, err := unix.Select(n, &read, nil, nil, nil)
	return err
}
