//go:build !windows

package runprofile

import (
	"context"
	"io"
	"os"

	"golang.org/x/sys/unix"
)

func openEnvFile(ctx context.Context, path string) (io.ReadCloser, error) {
	if ctx.Done() == nil {
		// Ordinary runs have no Stop before launch. Let open wait for a writer.
		return os.Open(path)
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	f, err := os.OpenFile(path, os.O_RDONLY|unix.O_NONBLOCK, 0)
	if err != nil {
		return nil, err
	}
	info, err := f.Stat()
	if err != nil {
		_ = f.Close()
		return nil, err
	}
	if info.Mode()&os.ModeNamedPipe == 0 {
		return f, nil
	}

	// Closing a private pipe wakes only this step. Opening the env pipe for
	// writing to wake a reader would also let other runs start with no env.
	wake, signal, err := os.Pipe()
	if err != nil {
		_ = f.Close()
		return nil, err
	}
	stop := context.AfterFunc(ctx, func() { _ = signal.Close() })
	return &pipeReader{ctx: ctx, f: f, wake: wake, signal: signal, stop: stop}, nil
}

type pipeReader struct {
	ctx             context.Context
	f, wake, signal *os.File
	stop            func() bool
}

func (p *pipeReader) Close() error {
	if p.stop() {
		_ = p.signal.Close()
	}
	_ = p.wake.Close()
	return p.f.Close()
}

func (p *pipeReader) Read(b []byte) (int, error) {
	for p.ctx.Err() == nil {
		// An initial read with no writer would give EOF. Wait for data or the
		// last writer to close, including a writer that sent nothing.
		fd := int(p.f.Fd())
		err := waitForEnvPipe(fd, int(p.wake.Fd()))
		if err == unix.EINTR {
			continue
		}
		if err != nil {
			return 0, err
		}
		if p.ctx.Err() != nil {
			break
		}
		// Another reader may have taken the data. Keep this read nonblocking
		// even on Linux, where os.File.Read waits on EAGAIN.
		n, err := unix.Read(fd, b)
		if p.ctx.Err() != nil {
			break
		}
		switch err {
		case unix.EINTR, unix.EAGAIN:
			continue
		case nil:
			if n == 0 {
				return 0, io.EOF
			}
			return n, nil
		default:
			return 0, err
		}
	}
	return 0, p.ctx.Err()
}
