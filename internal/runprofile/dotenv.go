package runprofile

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"strings"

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
// A pipe ends when its writer closes, even if the writer sent no variables.
// Ending ctx interrupts the wait for a pipe on macOS and Linux.
// Windows named pipes are read as any file, and wait whatever ctx says.
func ParseEnvFile(ctx context.Context, path string) (map[string]string, error) {
	f, err := openEnvFile(ctx, path)
	if err != nil {
		return nil, fmt.Errorf("reading env file: %w", err)
	}
	defer func() { _ = f.Close() }()

	env := make(map[string]string)
	limited := &io.LimitedReader{R: f, N: filesystem.RepoFileLimit + 1}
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
