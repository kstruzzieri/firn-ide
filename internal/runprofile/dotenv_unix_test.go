//go:build darwin || linux

package runprofile

import (
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

// pipeEnv feeds an env file through a named pipe, as 1Password does for the
// local .env files it mounts, and returns what ParseEnvFile made of it.
func pipeEnv(t *testing.T, write func(*os.File)) (map[string]string, error) {
	t.Helper()
	path := filepath.Join(t.TempDir(), ".env")
	if err := syscall.Mkfifo(path, 0o600); err != nil {
		t.Fatal(err)
	}
	go func() {
		w, err := os.OpenFile(path, os.O_WRONLY, 0)
		if err != nil {
			return
		}
		defer func() { _ = w.Close() }()
		write(w)
	}()
	type result struct {
		env map[string]string
		err error
	}
	done := make(chan result, 1)
	go func() {
		env, err := ParseEnvFile(t.Context(), path)
		done <- result{env, err}
	}()
	select {
	case r := <-done:
		return r.env, r.err
	case <-time.After(10 * time.Second):
		t.Fatal("reading the env file never ended")
		return nil, nil
	}
}

func TestParseEnvFile_ReadsNamedPipes(t *testing.T) {
	env, err := pipeEnv(t, func(w *os.File) { _, _ = w.WriteString("TOKEN=abc\n") })
	if err != nil || env["TOKEN"] != "abc" {
		t.Fatalf("ParseEnvFile = %v, %v; want TOKEN=abc", env, err)
	}
}

func TestParseEnvFile_StopsAtTheLimit(t *testing.T) {
	_, err := pipeEnv(t, func(w *os.File) {
		for line := strings.Repeat("A=1\n", 1<<10); ; {
			if _, err := w.WriteString(line); err != nil {
				return
			}
		}
	})
	if err == nil || !strings.Contains(err.Error(), "larger than 8 MiB") {
		t.Fatalf("endless env file: %v, want an error naming the 8 MiB limit", err)
	}
}
