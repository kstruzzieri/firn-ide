package loginenv

// processAlive is never reached on Windows: fakeShell skips first.
func processAlive(int) bool { return false }

func syscallKill(int) error { return nil }
