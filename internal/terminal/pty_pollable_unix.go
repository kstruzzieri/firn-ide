//go:build !windows

package terminal

import (
	"fmt"
	"os"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

// pollableMaster duplicates the PTY master as a file that Go's poller manages.
// The caller closes the original even if setup fails.
//
// Close cannot interrupt a Read on a blocking file: Go puts the real close(2)
// off until that read returns. Stream sits in such a read whenever the shell
// is quiet, so the master stayed open, the kernel never hung the shell up, and
// Session.Close ran out its grace period and killed the shell (#558).
// creack/pty returns a blocking master on both platforms Firn runs a terminal
// on: on macOS by design (golang/go#22099), on Linux because its ioctl helper
// calls Fd().
//
// A descriptor that is already non-blocking when os.NewFile receives it is
// offered to the poller and, once accepted, stays there. Unlike a file Go made
// non-blocking itself, Fd() leaves it alone.
func pollableMaster(ptmx *os.File) (*os.File, error) {
	// ForkLock stops a concurrent fork from inheriting the duplicate before it
	// is close-on-exec; a copy in another process would hold the PTY open.
	syscall.ForkLock.RLock()
	fd, err := syscall.Dup(int(ptmx.Fd()))
	if err == nil {
		syscall.CloseOnExec(fd)
	}
	syscall.ForkLock.RUnlock()
	if err != nil {
		return nil, fmt.Errorf("duplicating terminal descriptor: %w", err)
	}
	// O_NONBLOCK belongs to the open file description the two descriptors
	// share. The shell's end of the terminal is a separate one and stays
	// blocking.
	if err := syscall.SetNonblock(fd, true); err != nil {
		_ = syscall.Close(fd)
		return nil, fmt.Errorf("setting non-blocking terminal mode: %w", err)
	}
	pollable := os.NewFile(uintptr(fd), ptmx.Name())
	// Only a file the poller manages accepts a deadline. One it turned down
	// must not be used: non-blocking and unmanaged, its reads fail with EAGAIN
	// instead of waiting, which would end Stream's reading at once.
	if err := pollable.SetDeadline(time.Time{}); err != nil {
		_ = pollable.Close()
		return nil, fmt.Errorf("enabling terminal deadlines: %w", err)
	}
	return pollable, nil
}

// setSize sets the terminal's size. pty.Setsize takes the descriptor's number
// and then uses it, and a close in between frees that number for the next file
// opened, which could be another terminal (#562 D3). Control keeps the
// descriptor open until the call is done, and fails once it is closed.
func setSize(master *os.File, rows, cols uint16) error {
	conn, err := master.SyscallConn()
	if err != nil {
		return err
	}
	var ioctlErr error
	if err := conn.Control(func(fd uintptr) {
		ioctlErr = unix.IoctlSetWinsize(int(fd), unix.TIOCSWINSZ, &unix.Winsize{Row: rows, Col: cols})
	}); err != nil {
		return err
	}
	return ioctlErr
}
