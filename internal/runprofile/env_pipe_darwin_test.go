//go:build cgo

package runprofile

import (
	"os"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

func TestWaitForEnvPipeAboveFDSetSize(t *testing.T) {
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = r.Close() }()
	defer func() { _ = w.Close() }()
	high, err := unix.FcntlInt(r.Fd(), unix.F_DUPFD_CLOEXEC, unix.FD_SETSIZE)
	if err == unix.EMFILE || err == unix.EINVAL {
		t.Skipf("descriptor limit too low to exercise unlimited select: %v", err)
	}
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = unix.Close(high) }()
	wake, signal, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = wake.Close() }()
	defer func() { _ = signal.Close() }()

	done := make(chan error, 1)
	go func() { done <- waitForEnvPipe(high, int(wake.Fd())) }()
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("did not see the writer close on a high descriptor")
	}
}
