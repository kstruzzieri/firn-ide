//go:build linux

package ai

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"strconv"

	"golang.org/x/sys/unix"
)

// go-llm's Bubblewrap constructor refuses any descriptor above stdio lacking
// FD_CLOEXEC. Run the constructor in a clean helper instance of the current
// executable so GTK/WebKit and desktop-launcher descriptors do not misreport
// host Bubblewrap availability.
func checkNativeSandbox(ctx context.Context) string {
	return probeSandboxChild(ctx, runSandboxChild)
}

func runSandboxChild(ctx context.Context, arg, root string) int {
	exe, err := os.Executable()
	if err != nil || ctx.Err() != nil {
		return -1
	}
	cmd := exec.CommandContext(ctx, exe, arg)
	cmd.Env = []string{"HOME=" + os.Getenv("HOME"), "TMPDIR=" + root}
	if err := cmd.Run(); err != nil {
		var exit *exec.ExitError
		if errors.As(err, &exit) && exit.Exited() {
			return exit.ExitCode()
		}
		return -1
	}
	return 0
}

// prepareSandboxProbeProcess runs only in the short-lived --firn-check-sandbox
// helper before golem.New audits /proc/self/fd. Go marks its own runtime
// descriptors FD_CLOEXEC; any descriptor above stdio without FD_CLOEXEC was
// inherited across exec from the parent GUI or launcher.
func prepareSandboxProbeProcess() {
	f, err := os.Open("/proc/self/fd")
	if err != nil {
		return
	}
	dirFD := int(f.Fd())
	names, err := f.Readdirnames(-1)
	_ = f.Close()
	if err != nil {
		return
	}
	for _, name := range names {
		fd, err := strconv.Atoi(name)
		if err != nil || fd <= 2 || fd == dirFD {
			continue
		}
		flags, err := unix.FcntlInt(uintptr(fd), unix.F_GETFD, 0)
		if err == nil && flags&unix.FD_CLOEXEC == 0 {
			_ = unix.Close(fd)
		}
	}
}
