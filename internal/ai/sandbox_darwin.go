package ai

/*
#include <spawn.h>
#include <stdlib.h>

// Start only the current executable. No inherited GUI descriptors, login
// environment, console or model configuration crosses into the helper.
static pid_t spawnProbe(char *exe, char *arg, char *home, char *tmp) {
	posix_spawnattr_t attrs;
	pid_t pid = -1;
	char *argv[] = {exe, arg, NULL};
	char *env[] = {home, tmp, NULL};
	if (posix_spawnattr_init(&attrs) != 0) return -1;
	int err = posix_spawnattr_setflags(&attrs, POSIX_SPAWN_CLOEXEC_DEFAULT);
	if (!err) err = posix_spawn(&pid, exe, NULL, &attrs, argv, env);
	posix_spawnattr_destroy(&attrs);
	return err ? -1 : pid;
}
*/
import "C"

import (
	"context"
	"errors"
	"os"
	"unsafe"

	agenttools "github.com/kstruzzieri/go-llm/agent/tools"
	"github.com/kstruzzieri/go-llm/golem"
)

// go-llm refuses inheritable descriptors and clears registered Mach ports
// during its Seatbelt self-test. Isolate it from WebKit without inspecting
// descriptors or changing the editor's process state.
func checkNativeSandbox(ctx context.Context) string {
	return probeSandbox(ctx, "darwin", func(ctx context.Context, opts golem.Options) error {
		switch runSandboxChild(ctx, SeatbeltProbeArg, opts.Root) {
		case seatbeltAvailable:
			return nil
		case seatbeltUnavailable:
			return agenttools.ErrSandboxPolicy
		default:
			return errors.New("sandbox helper did not report a result")
		}
	})
}

func runSandboxChild(ctx context.Context, arg, root string) int {
	exe, err := os.Executable()
	if err != nil || ctx.Err() != nil {
		return -1
	}
	path, flag := C.CString(exe), C.CString(arg)
	home, tmp := C.CString("HOME="+os.Getenv("HOME")), C.CString("TMPDIR="+root)
	defer C.free(unsafe.Pointer(path))
	defer C.free(unsafe.Pointer(flag))
	defer C.free(unsafe.Pointer(home))
	defer C.free(unsafe.Pointer(tmp))
	pid := C.spawnProbe(path, flag, home, tmp)
	if pid <= 0 {
		return -1
	}
	child, err := os.FindProcess(int(pid))
	if err != nil {
		return -1
	}
	stop := context.AfterFunc(ctx, func() { _ = child.Kill() })
	defer stop()
	state, err := child.Wait()
	if err != nil {
		return -1
	}
	return state.ExitCode()
}
