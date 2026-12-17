//go:build !windows

package terminal

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/creack/pty"
)

// startScript starts a session whose shell is script, so a test decides what
// the terminal's shell does from its first instruction to its last.
func startScript(t *testing.T, script string, rows, cols uint16) *Session {
	t.Helper()
	requirePTY(t)
	shell := filepath.Join(t.TempDir(), "shell")
	if err := os.WriteFile(shell, []byte("#!/bin/sh\n"+script+"\n"), 0o700); err != nil {
		t.Fatalf("WriteFile() returned error: %v", err)
	}
	t.Setenv("SHELL", shell)
	session, err := NewSession("", rows, cols)
	if err != nil {
		t.Fatalf("NewSession() returned error: %v", err)
	}
	t.Cleanup(func() { _ = session.Close() })
	return session
}

// streamed is everything a terminal showed and how its shell ended.
type streamed struct {
	output string
	exit   Exit
}

// streamAll runs Stream to its end.
func streamAll(t *testing.T, session *Session) streamed {
	t.Helper()
	done := make(chan streamed, 1)
	go func() {
		out := &terminalOutput{}
		exit := session.Stream(out.add)
		done <- streamed{out.String(), exit}
	}()
	select {
	case got := <-done:
		return got
	case <-time.After(10 * time.Second):
		t.Fatal("Stream() did not return after the shell left")
		return streamed{}
	}
}

// TestShellStartsAtTheTerminalsSize: a shell lays out its first prompt, and
// whatever its startup files print, for the size it finds (#562 C2).
func TestShellStartsAtTheTerminalsSize(t *testing.T) {
	for _, tt := range []struct {
		name       string
		rows, cols uint16
		want       string
	}{
		{"the size it was given", 31, 133, "31 133"},
		{"a usable size when none was given", 0, 0, "24 80"},
		{"a usable size when half of one was given", 31, 0, "24 80"},
	} {
		t.Run(tt.name, func(t *testing.T) {
			got := streamAll(t, startScript(t, "stty size", tt.rows, tt.cols))
			if strings.TrimSpace(got.output) != tt.want {
				t.Errorf("stty size at startup = %q, want %q", got.output, tt.want)
			}
		})
	}
}

// TestStreamReportsHowTheShellEnded: a shell that leaves by itself is noticed,
// reaped, and its status known (#562 D2).
func TestStreamReportsHowTheShellEnded(t *testing.T) {
	for _, tt := range []struct {
		name   string
		script string
		want   Exit
	}{
		{"a clean exit", "exit 0", Exit{}},
		{"a failing exit", "exit 7", Exit{Code: 7}},
		{"a signal", "kill -KILL $$", Exit{Code: -1, Signal: "killed"}},
	} {
		t.Run(tt.name, func(t *testing.T) {
			session := startScript(t, tt.script, 0, 0)
			if got := streamAll(t, session).exit; got != tt.want {
				t.Errorf("Stream() = %+v, want %+v", got, tt.want)
			}
			if session.cmd.ProcessState == nil {
				t.Error("the shell was not reaped")
			}
		})
	}
}

// TestStreamDeliversEverythingPrintedBeforeTheExit: the last output of a shell
// that leaves at once still arrives, down to a character it never finished.
func TestStreamDeliversEverythingPrintedBeforeTheExit(t *testing.T) {
	const lines = 3000
	got := streamAll(t, startScript(t,
		fmt.Sprintf(`i=0; while [ $i -lt %d ]; do echo "line $i"; i=$((i+1)); done; printf 'end\342\224'`, lines), 0, 0))

	if n := strings.Count(got.output, "line "); n != lines {
		t.Errorf("got %d lines of output, want %d", n, lines)
	}
	if !strings.HasSuffix(got.output, "end\xe2\x94") {
		t.Errorf("output ends in %q, want the unfinished character after \"end\"", got.output[max(0, len(got.output)-12):])
	}
}

// TestStreamDeliversOutputItWasLateToRead: a busy machine can leave the last
// output unread until after the time allowed for it. It was printed, so it is
// shown. This can only go wrong on Linux: macOS does not let a shell finish
// exiting until its output has been read. Codex's macOS sandbox does, and
// drops the output, but Firn does not run in one.
func TestStreamDeliversOutputItWasLateToRead(t *testing.T) {
	if runtime.GOOS == "darwin" {
		t.Skip("macOS holds the shell until its output is read, so no read is late")
	}
	// The shell prints one byte and waits for the first callback before it
	// prints the rest, so one read can never return both.
	session := startScript(t, `stty -echo; printf '>'; read -r ack; printf last`, 0, 0)
	var out strings.Builder
	exit := session.Stream(func(data string) {
		first := out.Len() == 0
		out.WriteString(data)
		if !first {
			return
		}
		if err := session.Write([]byte("\n")); err != nil {
			t.Fatalf("releasing the shell: %v", err)
		}
		select {
		case <-session.exited:
			time.Sleep(exitGrace + 100*time.Millisecond)
		case <-time.After(5 * time.Second):
			t.Error("shell did not exit while the first callback was busy")
		}
	})
	if got := out.String(); got != ">last" {
		t.Errorf("output = %q, want >last", got)
	}
	if exit != (Exit{}) {
		t.Errorf("Stream() = %+v, want a clean exit", exit)
	}
}

// TestStreamEndsWithTheShellNotItsBackgroundJobs: on Linux a job that outlives
// the shell keeps the terminal's other end open, so the end of the output says
// nothing about the shell. macOS takes the terminal away from the job.
func TestStreamEndsWithTheShellNotItsBackgroundJobs(t *testing.T) {
	keepRunning := filepath.Join(t.TempDir(), "keep-running")
	if err := os.WriteFile(keepRunning, nil, 0o600); err != nil {
		t.Fatalf("WriteFile() returned error: %v", err)
	}
	t.Setenv("FIRN_TEST_KEEP_RUNNING", keepRunning)
	// The job says "job" once it ignores the hangup, and the shell waits for
	// that. It runs while keepRunning exists, for ten seconds at most.
	started := filepath.Join(t.TempDir(), "started")
	t.Setenv("FIRN_TEST_STARTED", started)
	session := startScript(t, `(trap '' HUP; echo job > "$FIRN_TEST_STARTED"; i=0
while [ -e "$FIRN_TEST_KEEP_RUNNING" ] && [ $i -lt 100 ]; do sleep 0.1; i=$((i+1)); done) &
while [ ! -s "$FIRN_TEST_STARTED" ]; do sleep 0.05; done
echo bye; exit 3`, 0, 0)

	start := time.Now()
	got := streamAll(t, session)
	elapsed := time.Since(start)
	if err := os.Remove(keepRunning); err != nil {
		t.Fatalf("Remove() returned error: %v", err)
	}

	if got.exit != (Exit{Code: 3}) {
		t.Errorf("Stream() = %+v, want exit code 3", got.exit)
	}
	if !strings.Contains(got.output, "bye") {
		t.Errorf("output = %q, want the shell's last line", got.output)
	}
	if elapsed > 5*time.Second {
		t.Errorf("Stream() took %v: it waited for the background job", elapsed)
	}
}

// TestStreamReportsAShellEndedByClose: closing a terminal ends its stream too,
// and the sole wait for the process serves both.
func TestStreamReportsAShellEndedByClose(t *testing.T) {
	session := startScript(t, "echo ready; exec sleep 30", 0, 0)
	out := &terminalOutput{}
	exited := make(chan Exit, 1)
	go func() { exited <- session.Stream(out.add) }()
	out.waitFor(t, "ready")

	if err := session.Close(); err != nil {
		t.Fatalf("Close() returned error: %v", err)
	}
	select {
	case got := <-exited:
		if got.Signal != "hangup" {
			t.Errorf("Stream() = %+v, want the hangup", got)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("Stream() did not return after Close()")
	}
}

// TestAnEndedSessionTakesCallsQuietly: the user can still be typing, or the
// panel resizing, as the shell leaves. The exit is what gets reported.
func TestAnEndedSessionTakesCallsQuietly(t *testing.T) {
	session := startScript(t, "exit 0", 0, 0)
	streamAll(t, session)

	// An ended tab can stay open for days, so it must not hold a PTY.
	if _, err := session.pty.Write([]byte("x")); !errors.Is(err, os.ErrClosed) {
		t.Errorf("the PTY is still open after Stream() returned: %v", err)
	}
	if err := session.Write([]byte("late\n")); err != nil {
		t.Errorf("Write() after the exit returned error: %v", err)
	}
	if err := session.Resize(40, 120); err != nil {
		t.Errorf("Resize() after the exit returned error: %v", err)
	}
	start := time.Now()
	if err := session.Close(); err != nil {
		t.Errorf("Close() after the exit returned error: %v", err)
	}
	if elapsed := time.Since(start); elapsed > time.Second {
		t.Errorf("Close() after the exit took %v", elapsed)
	}
}

// TestInputAfterTheExitReachesNobody: on Linux a background job can hold the
// terminal open a little longer than its shell, and would be sent what the
// user typed for the shell.
func TestInputAfterTheExitReachesNobody(t *testing.T) {
	session := startScript(t, "exit 0", 0, 0)
	// Nothing is streaming yet, so the PTY is still open after the exit, as it
	// is while such a job holds it.
	select {
	case <-session.exited:
	case <-time.After(5 * time.Second):
		t.Fatal("the shell did not exit")
	}
	if err := session.Write([]byte("typed late\n")); err != nil {
		t.Errorf("Write() after the exit returned error: %v", err)
	}
	if err := session.Resize(40, 120); err != nil {
		t.Errorf("Resize() after the exit returned error: %v", err)
	}
	if rows, cols, err := pty.Getsize(session.pty); err != nil || rows != 24 || cols != 80 {
		t.Errorf("size after a resize past the exit = %dx%d (err %v), want 24x80 unchanged", rows, cols, err)
	}
	// The line discipline echoes input that gets through.
	if got := streamAll(t, session).output; strings.Contains(got, "typed late") {
		t.Errorf("input typed after the exit reached the terminal: %q", got)
	}
}

// TestABlockedPasteEndsWithTheShell: a paste can wait on a program that is not
// reading. When the shell leaves, the rest of it must not wait for a background
// job to read it, which on Linux can still hold the terminal.
func TestABlockedPasteEndsWithTheShell(t *testing.T) {
	dir := t.TempDir()
	keepRunning, started := filepath.Join(dir, "keep-running"), filepath.Join(dir, "started")
	if err := os.WriteFile(keepRunning, nil, 0o600); err != nil {
		t.Fatalf("WriteFile() returned error: %v", err)
	}
	t.Setenv("FIRN_TEST_KEEP_RUNNING", keepRunning)
	t.Setenv("FIRN_TEST_STARTED", started)
	session := startScript(t, `stty raw -echo
(trap '' HUP; i=0; while [ -e "$FIRN_TEST_KEEP_RUNNING" ] && [ $i -lt 100 ]; do sleep 0.1; i=$((i+1)); done) &
echo ok > "$FIRN_TEST_STARTED"; sleep 0.5; exit 0`, 0, 0)
	for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(10 * time.Millisecond) {
		if _, err := os.Stat(started); err == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the shell did not start")
		}
	}

	// Nothing streams here, so only the exit can end the write.
	written := make(chan error, 1)
	go func() { written <- session.Write(make([]byte, 1<<20)) }()
	select {
	case err := <-written:
		if err != nil {
			t.Errorf("Write() cut short by the exit returned error: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Error("Write() was still waiting after the shell left")
	}
	if err := os.Remove(keepRunning); err != nil {
		t.Fatalf("Remove() returned error: %v", err)
	}
}

// TestWriteWhileTheShellIsLeaving: macOS refuses input the moment the shell is
// gone, a little before its exit has been collected, so a write can fail in
// between. Writing without a pause across the exit must never report that.
func TestWriteWhileTheShellIsLeaving(t *testing.T) {
	session := startScript(t, "stty -echo -icanon; echo ready; sleep 0.2; exit 0", 0, 0)
	out := &terminalOutput{}
	exited := make(chan Exit, 1)
	go func() { exited <- session.Stream(out.add) }()
	out.waitFor(t, "ready")

	for {
		if err := session.Write([]byte("x")); err != nil {
			t.Fatalf("Write() as the shell left returned error: %v", err)
		}
		select {
		case <-exited:
			return
		default:
			time.Sleep(time.Millisecond)
		}
	}
}

// TestWriteCarriesEveryByte: xterm.js reports the mouse in the original
// encoding as raw bytes, up to 0xFF (#562 C3).
func TestWriteCarriesEveryByte(t *testing.T) {
	session := startScript(t, `stty raw -echo; echo ready; dd bs=1 count=128 2>/dev/null | od -An -v -tx1`, 0, 0)
	out := &terminalOutput{}
	done := make(chan struct{})
	go func() { defer close(done); session.Stream(out.add) }()
	out.waitFor(t, "ready")

	var sent []byte
	var want []string
	for b := 0x80; b <= 0xff; b++ {
		sent = append(sent, byte(b))
		want = append(want, fmt.Sprintf("%02x", b))
	}
	if err := session.Write(sent); err != nil {
		t.Fatalf("Write() returned error: %v", err)
	}
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatalf("the program did not receive all 128 bytes; terminal shows %q", out.String())
	}
	_, dump, _ := strings.Cut(out.String(), "ready")
	if got := strings.Join(strings.Fields(dump), " "); got != strings.Join(want, " ") {
		t.Errorf("the program received %q, want %q", got, strings.Join(want, " "))
	}
}

// TestResizeReachesTheShell: the shell is told the new size.
func TestResizeReachesTheShell(t *testing.T) {
	session := startScript(t, `trap 'stty size; exit 0' WINCH; echo ready; while :; do sleep 0.05; done`, 0, 0)
	out := &terminalOutput{}
	done := make(chan struct{})
	go func() { defer close(done); session.Stream(out.add) }()
	out.waitFor(t, "ready")
	if err := session.Resize(31, 133); err != nil {
		t.Fatalf("Resize() returned error: %v", err)
	}
	out.waitFor(t, "31 133")
	<-done
}

// TestResizeRacingCloseLeavesOtherTerminalsAlone: a closed terminal's
// descriptor number goes to the next file opened, so a resize still under way
// must not reach it (#562 D3). The window is a few instructions wide, so run
// this with -race, which reports the unguarded descriptor, to trust a pass.
func TestResizeRacingCloseLeavesOtherTerminalsAlone(t *testing.T) {
	requirePTY(t)
	t.Setenv("SHELL", "/bin/sh")
	for range 20 {
		session, err := NewSession("", 0, 0)
		if err != nil {
			t.Fatalf("NewSession() returned error: %v", err)
		}
		resizing := make(chan struct{})
		stop := make(chan struct{})
		resized := make(chan struct{})
		go func() {
			defer close(resized)
			_ = session.Resize(7, 7)
			close(resizing)
			for {
				select {
				case <-stop:
					return
				default:
					_ = session.Resize(7, 7)
				}
			}
		}()
		<-resizing
		if err := session.Close(); err != nil {
			t.Fatalf("Close() returned error: %v", err)
		}
		master, slave, err := pty.Open()
		if err != nil {
			t.Fatalf("pty.Open() returned error: %v", err)
		}
		if err := setSize(master, 50, 60); err != nil {
			t.Fatalf("setSize() returned error: %v", err)
		}
		close(stop)
		<-resized
		rows, cols, err := pty.Getsize(slave)
		if err != nil {
			t.Fatalf("Getsize() returned error: %v", err)
		}
		_ = slave.Close()
		_ = master.Close()
		if rows != 50 || cols != 60 {
			t.Fatalf("a closed terminal's resize changed another one to %dx%d", rows, cols)
		}
	}
}
