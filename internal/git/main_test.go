package git

import (
	"fmt"
	"os"
	"testing"
)

// TestMain points go-llm's shared capability store at a throwaway data
// directory: a Golem service opens it whenever it resolves the agent model
// (#459), and no test may read or create the developer's real one. A test
// that inspects the directory still sets its own with t.Setenv.
func TestMain(m *testing.M) {
	dir, err := os.MkdirTemp("", "firn-git-xdg-data-")
	if err != nil {
		fmt.Fprintln(os.Stderr, "TestMain:", err)
		os.Exit(1)
	}
	if err := os.Setenv("XDG_DATA_HOME", dir); err != nil {
		fmt.Fprintln(os.Stderr, "TestMain:", err)
		os.Exit(1)
	}
	code := m.Run()
	_ = os.RemoveAll(dir)
	os.Exit(code)
}
