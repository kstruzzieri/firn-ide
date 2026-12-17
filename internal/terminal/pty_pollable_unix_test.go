//go:build !windows

package terminal

import (
	"bytes"
	"errors"
	"io"
	"os"
	"os/exec"
	"testing"
	"time"

	"github.com/creack/pty"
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

// When the terminals move to another window, that window sends what the old one
// still had to send, and does not wait for a write that is stuck in a program
// that is not reading (#606). That stays in order only because a PTY takes one
// write at a time.
func TestAWriteWaitsForTheOneBeforeIt(t *testing.T) {
	requirePTY(t)
	master, slave, err := pty.Open()
	if err != nil {
		t.Fatalf("pty.Open() returned error: %v", err)
	}
	defer func() { _ = slave.Close() }()
	raw, err := pollableMaster(master)
	_ = master.Close()
	if err != nil {
		t.Fatalf("pollableMaster() returned error: %v", err)
	}
	s := &Session{pty: raw, exited: make(chan struct{})}
	defer func() { _ = raw.Close() }()
	stty := exec.Command("stty", "raw", "-echo")
	stty.Stdin = slave
	if out, err := stty.CombinedOutput(); err != nil {
		t.Fatalf("stty failed: %v: %s", err, out)
	}

	paste := bytes.Repeat([]byte("a"), 1<<20)
	first, second := make(chan error, 1), make(chan error, 1)
	go func() { first <- s.Write(paste) }()
	time.Sleep(50 * time.Millisecond) // the paste fills the PTY and waits
	go func() { second <- s.Write([]byte("then this")) }()
	select {
	case err := <-second:
		t.Fatalf("the second write returned %v while the first was waiting", err)
	case <-time.After(50 * time.Millisecond):
	}

	got := make([]byte, len(paste)+len("then this"))
	if _, err := io.ReadFull(slave, got); err != nil {
		t.Fatalf("reading what was written: %v", err)
	}
	if !bytes.Equal(got[:len(paste)], paste) || string(got[len(paste):]) != "then this" {
		t.Fatalf("the writes are mixed: the end is %q", got[len(got)-20:])
	}
	if err := errors.Join(<-first, <-second); err != nil {
		t.Fatalf("Write() returned error: %v", err)
	}
}
