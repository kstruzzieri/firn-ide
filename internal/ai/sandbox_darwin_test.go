//go:build cgo

package ai

import (
	"os"
	"testing"

	"golang.org/x/sys/unix"
)

// Give the parent a descriptor like the ones WebKit can hold. The self-test
// must start clean without mutating the editor or inheriting its environment.
func TestSandboxProbeCleanChild(t *testing.T) {
	const arg = "-test.run=^TestSandboxProbeCleanChild$"
	if len(os.Args) == 2 && os.Args[1] == arg {
		if os.Getenv("FIRN_PROBE_PARENT") != "" || os.Getenv("GO_LLM_CONFIG") != "" {
			t.Error("probe inherited parent configuration")
		}
		if _, err := os.Stat("/dev/fd/128"); err == nil {
			t.Error("probe inherited parent descriptor")
		}
		return
	}
	t.Setenv("FIRN_PROBE_PARENT", "editor")
	t.Setenv("GO_LLM_CONFIG", "private")
	fd, err := unix.FcntlInt(os.Stderr.Fd(), unix.F_DUPFD, 128)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = unix.Close(fd) }()
	if fd != 128 {
		t.Skip("descriptor 128 already in use")
	}
	if got := runSandboxChild(t.Context(), arg, t.TempDir()); got != 0 {
		t.Errorf("sandbox child status = %d, want clean exit", got)
	}
	if flags, err := unix.FcntlInt(uintptr(fd), unix.F_GETFD, 0); err != nil || flags != 0 {
		t.Errorf("parent descriptor after probe = %d, %v, want unchanged", flags, err)
	}
}
