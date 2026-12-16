package terminal

import (
	"os"

	"github.com/creack/pty"
)

// pollableMaster does nothing on Windows: creack/pty cannot start a terminal
// there, so no master ever reaches it.
func pollableMaster(ptmx *os.File) *os.File { return ptmx }

// setSize has no terminal to resize on Windows either.
func setSize(*os.File, uint16, uint16) error { return pty.ErrUnsupported }
