package terminal

import (
	"os"
	"testing"
)

// Linux epoll refuses a regular file, so this exercises the deadline check
// after the descriptor has been successfully duplicated. kqueue accepts it.
func TestPrepareMasterRejectsPollerRefusal(t *testing.T) {
	regular, err := os.CreateTemp(t.TempDir(), "not-pollable")
	if err != nil {
		t.Fatalf("CreateTemp() returned error: %v", err)
	}
	defer func() { _ = regular.Close() }()

	checkMasterSetupFailure(t, regular, os.ErrNoDeadline)
}
