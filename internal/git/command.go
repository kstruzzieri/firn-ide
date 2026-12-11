package git

import (
	"context"
	"os/exec"
)

// hostGitCommand is the one place Firn starts git on the host (#605);
// TestOnlyHostGitCommandNamesTheGitBinary fails on any other. Every launch
// refuses a bare repository that git would find by searching upward from
// cmd.Dir: a sandboxed command can leave one in the workspace whose config
// names a program, and git run there would start it. Repositories reached
// through a .git directory or a gitfile (linked worktrees, submodules) are
// unaffected, as is one named with --git-dir or GIT_DIR, which ScrubGitEnv
// removes. Git reads this key only from the system and global config and the
// command scope (-c, or GIT_CONFIG_COUNT, which ScrubGitEnv also removes), so
// a planted config cannot turn it back off. Git older than 2.38 does not know
// the key and ignores it.
//
// Callers set Dir, Env and the streams: the environment stays theirs.
func hostGitCommand(ctx context.Context, args ...string) *exec.Cmd {
	return exec.CommandContext(ctx, "git", append([]string{"-c", "safe.bareRepository=explicit"}, args...)...)
}
