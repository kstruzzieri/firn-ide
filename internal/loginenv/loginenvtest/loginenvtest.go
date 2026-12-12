// Package loginenvtest starts a slow login environment, so a test can show
// that a launcher waits for it.
package loginenvtest

import (
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"firn/internal/loginenv"
)

// Start runs loginenv.Start as main does, with a stand-in login shell that
// takes delay to export exports ("KEY=value"). A process launched before
// delay has passed has them only if its launcher calls loginenv.Wait. Until
// then SHELL names the stand-in; resolution sets it back to the test's shell,
// or to a SHELL in exports. Every variable is restored when the test ends.
func Start(t testing.TB, delay time.Duration, exports ...string) {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("login environments are not resolved on Windows")
	}
	if !slices.ContainsFunc(exports, func(kv string) bool { return strings.HasPrefix(kv, "SHELL=") }) {
		shell := os.Getenv("SHELL")
		if shell == "" {
			shell = "/bin/sh"
		}
		exports = append(exports, "SHELL="+shell)
	}
	var script strings.Builder
	script.WriteString("#!/bin/sh\nfor a; do cmd=$a; done\n")
	fmt.Fprintf(&script, "sleep %.3f\n", delay.Seconds())
	for _, kv := range exports {
		key, value, _ := strings.Cut(kv, "=")
		quoted := "'" + strings.ReplaceAll(value, "'", `'\''`) + "'"
		fmt.Fprintf(&script, "%s=%s; export %s\n", key, quoted, key)
		// Restored after the test; unset stays unset until resolution.
		old, had := os.LookupEnv(key)
		t.Setenv(key, old)
		if !had {
			_ = os.Unsetenv(key)
		}
	}
	script.WriteString("eval \"$cmd\"\n")
	shell := filepath.Join(t.TempDir(), "loginsh")
	if err := os.WriteFile(shell, []byte(script.String()), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("SHELL", shell)
	t.Setenv("TERM", "") // as from Finder
	loginenv.Start()
	// Cleanups run last-in first-out: resolution ends before Setenv restores.
	t.Cleanup(loginenv.Wait)
}
