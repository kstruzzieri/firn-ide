package runprofile

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"runtime"
	"strings"
	"syscall"
	"time"

	"firn/internal/filesystem"
)

// ParseEnvFile reads a .env file and returns key-value pairs.
// Supports: KEY=VALUE, # comments, blank lines, single/double quoted values,
// export prefix (stripped). Lines without '=' are skipped.
// Returns error if the file cannot be read or is over filesystem.RepoFileLimit.
//
// The profile names the file, so it may be a link, lie outside the project, or be
// a named pipe, which is how 1Password mounts a local .env file. That rules out
// the bounded reader the other repository files use; only the size is capped.
//
// A pipe is read once its writer sends something; ending ctx ends that wait.
// Windows named pipes are read as any file, and wait whatever ctx says.
func ParseEnvFile(ctx context.Context, path string) (map[string]string, error) {
	flags := os.O_RDONLY
	if runtime.GOOS != "windows" {
		flags |= syscall.O_NONBLOCK // only matters to a pipe, which would wait here
	}
	f, err := os.OpenFile(path, flags, 0)
	if err != nil {
		return nil, fmt.Errorf("reading env file: %w", err)
	}
	defer func() { _ = f.Close() }()
	info, err := f.Stat()
	if err != nil {
		return nil, fmt.Errorf("reading env file: %w", err)
	}
	var source io.Reader = f
	if runtime.GOOS != "windows" && info.Mode()&fs.ModeNamedPipe != 0 {
		source = &pipeReader{ctx: ctx, f: f}
	}

	env := make(map[string]string)
	limited := &io.LimitedReader{R: source, N: filesystem.RepoFileLimit + 1}
	scanner := bufio.NewScanner(limited)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())

		// Skip blank lines and comments
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}

		// Strip optional "export " prefix
		line = strings.TrimPrefix(line, "export ")

		// Find first '=' — skip lines without one
		idx := strings.IndexByte(line, '=')
		if idx < 0 {
			continue
		}

		key := strings.TrimSpace(line[:idx])
		value := strings.TrimSpace(line[idx+1:])

		// Strip matching outer quotes
		if len(value) >= 2 {
			first, last := value[0], value[len(value)-1]
			if (first == '"' && last == '"') || (first == '\'' && last == '\'') {
				value = value[1 : len(value)-1]
			}
		}

		if key != "" {
			env[key] = value
		}
	}

	if err := scanner.Err(); err != nil {
		return nil, fmt.Errorf("reading env file: %w", err)
	}
	if limited.N == 0 {
		return nil, fmt.Errorf("reading env file: %s is larger than %d MiB", path, filesystem.RepoFileLimit>>20)
	}

	return env, nil
}

// pipeReader waits for the writer of a pipe opened without blocking, until ctx
// ends. A blocking open and read would wait too, but nothing can end them: macOS
// keeps a blocked read blocked when its file is closed, and waking it by writing
// to the pipe would wake every other run reading the same one, with no variables.
//
// ponytail: it looks again every few milliseconds, and only while a run waits for
// its env file. The first looks come quickly, because a writer that was already
// waiting sends at once and may be back with a second copy. A writer that connects
// and leaves without sending anything may go unnoticed, so the wait goes on.
type pipeReader struct {
	ctx     context.Context
	f       *os.File
	started bool // a writer has connected, so an end of file is the end
}

func (p *pipeReader) Read(b []byte) (int, error) {
	for wait := time.Millisecond; p.ctx.Err() == nil; wait = min(2*wait, 10*time.Millisecond) {
		// Linux waits in Read for a connected writer, so it needs a limit. macOS
		// has no deadline for pipes and returns EAGAIN instead.
		_ = p.f.SetReadDeadline(time.Now().Add(50 * time.Millisecond))
		n, err := p.f.Read(b)
		switch {
		case errors.Is(err, syscall.EAGAIN), errors.Is(err, os.ErrDeadlineExceeded):
			p.started = true // connected, nothing sent yet
		case err == io.EOF && !p.started: // nobody has connected
		case p.ctx.Err() == nil:
			p.started = true
			return n, err
		}
		select {
		case <-p.ctx.Done():
		case <-time.After(wait):
		}
	}
	return 0, p.ctx.Err()
}
