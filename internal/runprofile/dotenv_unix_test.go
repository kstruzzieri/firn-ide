//go:build darwin || linux

package runprofile

import (
	"context"
	"errors"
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

// A writer can connect and close without sending any variables. Its close ends
// this run's file even if the reader never saw the writer connected. The next
// writer's data belongs to a new run.
func TestParseEnvFile_EmptyPipeThenNextDelivery(t *testing.T) {
	for _, tc := range []struct {
		name string
		ctx  context.Context
	}{
		{"ordinary", context.Background()},
		{"pipeline", t.Context()},
	} {
		t.Run(tc.name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), ".env")
			if err := syscall.Mkfifo(path, 0o600); err != nil {
				t.Fatal(err)
			}
			for _, value := range []string{"", "second"} {
				done := make(chan error, 1)
				var env map[string]string
				go func() {
					var err error
					env, err = ParseEnvFile(tc.ctx, path)
					done <- err
				}()
				w := openPipeWriter(t, path)
				if value != "" {
					sendToPipe(t, w, "TOKEN="+value+"\n")
				}
				if err := w.Close(); err != nil {
					t.Fatal(err)
				}
				select {
				case err := <-done:
					if err != nil || env["TOKEN"] != value || (value == "" && len(env) != 0) {
						t.Fatalf("ParseEnvFile = %v, %v; want TOKEN=%q", env, err, value)
					}
				case <-time.After(3 * time.Second):
					t.Fatal("still waiting after the writer closed")
				}
			}
		})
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

// A writer may pause between lines; only its leaving ends the file.
func TestParseEnvFile_WaitsForASlowPipeWriter(t *testing.T) {
	env, err := pipeEnv(t, func(w *os.File) {
		for _, text := range []string{"FIRST=1\nSEC", "OND=2\n", "THIRD=3\n"} {
			_, _ = w.WriteString(text)
			time.Sleep(120 * time.Millisecond)
		}
	})
	if err != nil || env["FIRST"] != "1" || env["SECOND"] != "2" || env["THIRD"] != "3" || len(env) != 3 {
		t.Fatalf("ParseEnvFile = %v, %v; want all three values", env, err)
	}
}

// What a writer sends after the run was stopped belongs to the next run.
func TestPipeReaderTakesNothingOnceStopped(t *testing.T) {
	path := filepath.Join(t.TempDir(), ".env")
	if err := syscall.Mkfifo(path, 0o600); err != nil {
		t.Fatal(err)
	}
	f, err := os.OpenFile(path, os.O_RDWR|syscall.O_NONBLOCK, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = f.Close() }()
	if _, err := f.WriteString("A=1\n"); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	b := make([]byte, 16)
	if n, err := (&pipeReader{ctx: ctx, f: f}).Read(b); n != 0 || !errors.Is(err, context.Canceled) {
		t.Errorf("Read = %d, %v; want nothing and context.Canceled", n, err)
	}
	if n, err := f.Read(b); err != nil || string(b[:n]) != "A=1\n" {
		t.Errorf("left in the pipe: %q, %v; want A=1", b[:n], err)
	}
}
