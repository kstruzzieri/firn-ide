package loginenv

import "os/exec"

// detach does nothing: Start never resolves on Windows.
func detach(*exec.Cmd) {}
