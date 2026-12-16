package terminal

import (
	"os"

	"github.com/creack/pty"
)

// creack/pty cannot start a terminal on Windows.
func pollableMaster(*os.File) (*os.File, error) { return nil, pty.ErrUnsupported }

// setSize has no terminal to resize on Windows either.
func setSize(*os.File, uint16, uint16) error { return pty.ErrUnsupported }
