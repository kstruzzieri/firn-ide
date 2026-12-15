package runprofile

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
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
func ParseEnvFile(ctx context.Context, path string) (map[string]string, error) {
	flags := os.O_RDONLY
	info, err := os.Stat(path)
	isPipe := err == nil && info.Mode()&fs.ModeNamedPipe != 0
	if isPipe {
		flags |= syscall.O_NONBLOCK
	}
	f, err := os.OpenFile(path, flags, 0)
	if err != nil {
		return nil, fmt.Errorf("reading env file: %w", err)
	}
	defer func() { _ = f.Close() }()

	env := make(map[string]string)
	var source io.Reader = f
	if isPipe {
		// Ends a read that is waiting on Linux; macOS does not wait there.
		defer context.AfterFunc(ctx, func() { _ = f.SetReadDeadline(time.Now()) })()
		source = &pipeReader{ctx: ctx, f: f}
	}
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
// ponytail: it looks again every 20 ms, and only while a run waits for its env
// file. A writer that connects and leaves without sending anything may go
// unnoticed, so the wait goes on.
type pipeReader struct {
	ctx     context.Context
	f       *os.File
	started bool // a writer has connected, so an end of file is the end
}

func (p *pipeReader) Read(b []byte) (int, error) {
	for {
		n, err := p.f.Read(b)
		switch {
		case errors.Is(err, syscall.EAGAIN): // connected, nothing sent yet
			p.started = true
		case err == io.EOF && !p.started: // nobody has connected
		default:
			p.started = true
			return n, err
		}
		select {
		case <-p.ctx.Done():
			return 0, p.ctx.Err()
		case <-time.After(20 * time.Millisecond):
		}
	}
}
