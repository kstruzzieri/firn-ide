//go:build !windows

package runprofile

import (
	"time"

	"golang.org/x/sys/unix"
)

// Separate opens contend even in the same process. Closing the descriptor
// releases the lock, including after a crash. Bound contention so an outside
// process holding the directory indefinitely cannot hang a workspace open.
func lockRecencyDir(dir string) (func(), error) {
	fd, err := unix.Open(dir, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_CLOEXEC|unix.O_NOFOLLOW, 0)
	if err != nil {
		return nil, err
	}
	closeDir := func() { _ = unix.Close(fd) }
	deadline := time.Now().Add(2 * time.Second)
	for {
		err = unix.Flock(fd, unix.LOCK_EX|unix.LOCK_NB)
		if err == nil {
			return closeDir, nil
		}
		if (err != unix.EWOULDBLOCK && err != unix.EINTR) || time.Now().After(deadline) {
			closeDir()
			return nil, err
		}
		time.Sleep(5 * time.Millisecond)
	}
}
