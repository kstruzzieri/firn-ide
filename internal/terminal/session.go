package terminal

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"runtime"
	"syscall"
	"time"

	"firn/internal/loginenv"
	"firn/internal/textstream"
	"github.com/creack/pty"
)

const (
	// closeGrace is how long a hung-up shell has to run its exit hooks and
	// save its history before Close kills it.
	closeGrace = 3 * time.Second
	// exitGrace is how long after the shell is gone its terminal is still
	// read, and how long a failed write or resize waits to see whether the
	// shell was leaving.
	exitGrace = 500 * time.Millisecond

	defaultRows = 24
	defaultCols = 80
)

type Session struct {
	cmd *exec.Cmd
	pty *os.File
	// exited closes once the shell is reaped; cmd.ProcessState is set by then.
	exited chan struct{}
}

// Exit says how a terminal's shell ended. A signal leaves Code at -1 and is
// named as the system names it ("killed", "hangup"). Without a signal, -1
// means the exit status was unavailable.
type Exit struct {
	Code   int
	Signal string
}

func defaultShell() string {
	if runtime.GOOS == "windows" {
		if ps, err := exec.LookPath("powershell.exe"); err == nil {
			return ps
		}
		return "cmd.exe"
	}
	return "/bin/sh"
}

// NewSession starts a shell in dir (the loaded workspace root). An empty,
// missing, or non-directory dir falls back to inheriting the app process's
// working directory rather than failing terminal creation — the workspace may
// have been deleted since it was recorded.
//
// The terminal has rows and cols before the shell runs, so the first prompt and
// whatever the startup files print are laid out for it (#562 C2). If either is
// zero it starts at 24 by 80, not at the 0 by 0 of a new PTY.
func NewSession(dir string, rows, cols uint16) (*Session, error) {
	loginenv.Wait() // the shell starts with the user's login environment (#562)
	shell := os.Getenv("SHELL")
	if shell == "" {
		shell = defaultShell()
	}
	cacheRoot, _ := os.UserCacheDir() // empty on error → integratedCommand falls open to plain
	cmd := integratedCommand(shell, cacheRoot)
	if dir != "" {
		if st, err := os.Stat(dir); err == nil && st.IsDir() {
			cmd.Dir = dir
		}
	}
	if rows == 0 || cols == 0 {
		rows, cols = defaultRows, defaultCols
	}
	ptmx, err := pty.StartWithSize(cmd, &pty.Winsize{Rows: rows, Cols: cols})
	if err != nil {
		// ENXIO ("device not configured") from /dev/ptmx means the system PTY
		// pool is exhausted (macOS caps it at kern.tty.ptmx_max). Surface an
		// actionable message instead of the raw errno.
		if errors.Is(err, syscall.ENXIO) {
			return nil, fmt.Errorf(
				"no pseudo-terminals available: the system PTY limit (kern.tty.ptmx_max) is exhausted — close terminal-heavy apps or raise the limit: %w",
				err,
			)
		}
		return nil, fmt.Errorf("starting shell %q: %w", shell, err)
	}
	master, err := prepareMaster(cmd, ptmx)
	if err != nil {
		return nil, fmt.Errorf("starting shell %q: %w", shell, err)
	}
	s := &Session{cmd: cmd, pty: master, exited: make(chan struct{})}
	go s.reap()
	return s, nil
}

// prepareMaster takes ownership of the original master after pty.StartWithSize.
// A blocking master could leave Stream waiting forever on a background job
// after the shell exits. Fail creation before publishing such a session.
func prepareMaster(cmd *exec.Cmd, ptmx *os.File) (*os.File, error) {
	master, err := pollableMaster(ptmx)
	_ = ptmx.Close()
	if err != nil {
		// The shell has already started, but no reaper owns it yet. Close
		// the master before waiting so unread output cannot hold up exit.
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		return nil, err
	}
	return master, nil
}

// reap waits for the shell, however it ends, and is the only wait for it: left
// alone, a shell that exits by itself stays a zombie (#562 D2).
//
// The end of a terminal is the end of its shell, not of its output. On Linux a
// background job that outlives the shell keeps the other end open, and reads
// would go on waiting for it, so they get a deadline here. A write that is
// waiting for room ends at once: what is left of it was meant for the shell, not
// for that job. prepareMaster checks deadline support before the session starts.
func (s *Session) reap() {
	_ = s.cmd.Wait() // the status is in cmd.ProcessState
	_ = s.pty.SetWriteDeadline(time.Now())
	_ = s.pty.SetReadDeadline(time.Now().Add(exitGrace))
	close(s.exited)
}

// untilExit does what the user asked of the shell, unless the shell is gone:
// that is not an error, since Stream reports the exit. On Linux the terminal
// can outlast the shell, held open by a background job, which must not be sent
// what was meant for the shell. macOS refuses input the moment the shell
// leaves, shortly before the wait for it returns, so after a failure the exit
// gets a moment to show.
func (s *Session) untilExit(do func() error) error {
	select {
	case <-s.exited:
		return nil
	default:
	}
	err := do()
	if err == nil {
		return nil
	}
	select {
	case <-s.exited:
		return nil
	case <-time.After(exitGrace):
		return err
	}
}

// Read reads output from the shell.
func (s *Session) Read(buf []byte) (int, error) {

	return s.pty.Read(buf)
}

// Write sends input to the shell. Once the shell has left, input goes nowhere.
func (s *Session) Write(data []byte) error {
	return s.untilExit(func() error {
		_, err := s.pty.Write(data)
		return err
	})
}

// Close terminates the PTY session gracefully. Closing the PTY master fd
// makes the kernel hang up the terminal and send the shell SIGHUP. The
// pollable master lets that close reach the kernel even with Stream in a
// read (#558). We wait briefly for the process to exit, then force-kill
// it if needed. Report a failed PTY close but still kill and wait, since
// the manager has already dropped its handle to the session.
func (s *Session) Close() error {
	var closeErr error
	if err := s.pty.Close(); err != nil && !errors.Is(err, os.ErrClosed) {
		closeErr = fmt.Errorf("closing pty: %w", err)
	}

	select {
	case <-s.exited:
	case <-time.After(closeGrace):
		_ = s.cmd.Process.Kill()
		select {
		case <-s.exited:
		case <-time.After(1 * time.Second):
		}
	}

	return closeErr
}

// Resize updates the PTY dimensions so the shell reflows text properly. Once
// the shell has left it does nothing.
func (s *Session) Resize(rows uint16, cols uint16) error {
	return s.untilExit(func() error { return setSize(s.pty, rows, cols) })
}

// shellOutput is the PTY as Stream reads it.
type shellOutput struct {
	pty  *os.File
	late bool
}

// Read gives the last output a second chance. Past its deadline a read fails
// without looking, so on a machine too busy to read within exitGrace, output
// that is already waiting would be lost. Once the deadline has passed it is set
// again, once and briefly, for what is there.
func (o *shellOutput) Read(p []byte) (int, error) {
	n, err := o.pty.Read(p)
	if errors.Is(err, os.ErrDeadlineExceeded) && !o.late {
		o.late = true
		_ = o.pty.SetReadDeadline(time.Now().Add(exitGrace / 10))
		n, err = o.pty.Read(p)
	}
	return n, err
}

// On macOS the PTY can discard unread bytes as the shell exits. A retry
// after Wait is then too late. Keep reading while the caller delivers an
// earlier chunk. A full queue slows the reader instead of growing in memory.
func (o *shellOutput) stream(onOutput func(string)) {
	if runtime.GOOS != "darwin" {
		textstream.ReadLoop(o, onOutput)
		return
	}

	const pendingChunks = 16 // Up to 64 KiB at ReadLoop's 4 KiB per read.
	chunks := make(chan string, pendingChunks)
	go func() {
		defer close(chunks)
		textstream.ReadLoop(o, func(data string) { chunks <- data })
	}()
	for data := range chunks {
		onOutput(data)
	}
}

// Stream passes the shell's output to onOutput until the shell ends, by itself
// or through Close, then closes the PTY and says how it ended. All output is
// delivered before it returns. Call it once.
func (s *Session) Stream(onOutput func(data string)) Exit {
	output := shellOutput{pty: s.pty}
	output.stream(onOutput)
	// The output can also end first, if the shell gives up its terminal and
	// runs on. Closing the PTY would hang that shell up, so wait for it.
	<-s.exited
	_ = s.pty.Close()

	state := s.cmd.ProcessState
	if state == nil { // the wait itself failed, so the status is unknown
		return Exit{Code: -1}
	}
	exit := Exit{Code: state.ExitCode()}
	if status, ok := state.Sys().(syscall.WaitStatus); ok && status.Signaled() {
		exit.Signal = status.Signal().String()
	}
	return exit
}
