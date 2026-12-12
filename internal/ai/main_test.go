package ai

import (
	"fmt"
	"os"
	"testing"
)

// TestMain points go-llm's shared capability store at a throwaway data
// directory (#459): a Service opens the store on its first evidence read, and
// no test may read or create the real ~/.local/share/golem/fingerprints.db.
func TestMain(m *testing.M) {
	dir, err := os.MkdirTemp("", "firn-ai-xdg-data-")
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
