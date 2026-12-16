//go:build !windows

package terminal

import (
	"errors"
	"os"
	"os/exec"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// A closed file makes Dup fail without changing the process-wide file limit.
func TestPrepareMasterRejectsFailedDup(t *testing.T) {
	file, err := os.Open(os.DevNull)
	if err != nil {
		t.Fatal(err)
	}
	if err := file.Close(); err != nil {
		t.Fatal(err)
	}
	checkMasterSetupFailure(t, file, unix.EBADF)
}

// A failed setup must leave neither a blocking master nor an unreaped child.
func checkMasterSetupFailure(t *testing.T, file *os.File, want error) {
	t.Helper()
	cmd := exec.Command("sleep", "30")
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if cmd.ProcessState == nil {
			_ = cmd.Process.Kill()
			_ = cmd.Wait()
		}
	})

	master, err := prepareMaster(cmd, file)
	if master != nil {
		_ = master.Close()
		t.Error("prepareMaster returned a master without deadline support")
	}
	if !errors.Is(err, want) {
		t.Errorf("prepareMaster error = %v, want %v", err, want)
	}
	if cmd.ProcessState == nil {
		t.Error("shell was not reaped after terminal setup failed")
	}
	if _, err := file.Stat(); !errors.Is(err, os.ErrClosed) {
		t.Errorf("original descriptor still open after setup failed: %v", err)
	}
}

// TestNewSessionMasterStaysPollableAfterResize is the check for #558 that does
// not depend on timing. Session.Close can only interrupt Stream when the PTY
// master is non-blocking and in Go's poller, and it has to stay that way
// through Resize.
func TestNewSessionMasterStaysPollableAfterResize(t *testing.T) {
	requirePTY(t)
	session, err := NewSession("", 0, 0)
	if err != nil {
		t.Fatalf("NewSession() returned error: %v", err)
	}
	defer func() { _ = session.Close() }()

	if err := session.Resize(30, 100); err != nil {
		t.Fatalf("Resize() returned error: %v", err)
	}

	flags, err := unix.FcntlInt(session.pty.Fd(), unix.F_GETFL, 0)
	if err != nil {
		t.Fatalf("fcntl(F_GETFL) on the PTY master failed: %v", err)
	}
	if flags&unix.O_NONBLOCK == 0 {
		t.Error("the PTY master is in blocking mode")
	}
	if err := session.pty.SetDeadline(time.Time{}); err != nil {
		t.Errorf("Go's poller does not manage the PTY master: %v", err)
	}
}
