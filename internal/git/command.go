package git

import (
	"context"
	"errors"
	"fmt"
	"os/exec"
	"strconv"
	"strings"
	"sync"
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
// a planted config cannot turn it back off.
//
// Git older than 2.38 does not know the key and ignores it, so before a git's
// first use it runs `git version`, and below 2.38 the returned command carries
// an unsupportedGitError in Err, which Start returns without starting
// anything. Status shows that message in the Source Control panel.
//
// Callers set Dir, Env and the streams: the environment stays theirs.
func hostGitCommand(ctx context.Context, args ...string) *exec.Cmd {
	cmd := exec.CommandContext(ctx, "git", append([]string{"-c", "safe.bareRepository=explicit"}, args...)...)
	if cmd.Err != nil {
		return cmd // Not installed: Start reports the lookup error.
	}
	if _, ok := hostGitVersionOK.Load(cmd.Path); !ok {
		// `git version` sets up no repository (trace2 records no def_repo), so
		// even an old git is safe to ask from any folder.
		out, err := exec.CommandContext(ctx, cmd.Path, "-c", "safe.bareRepository=explicit", "version").Output()
		if ctxErr := ctx.Err(); ctxErr != nil {
			cmd.Err = ctxErr // The caller gave up; that says nothing about this git.
			return cmd
		}
		if exitErr := (*exec.ExitError)(nil); errors.As(err, &exitErr) {
			cmd.Err = unsupportedGitError(fmt.Sprintf("Source Control needs git 2.38 or newer and could not check the version of %s: %v", cmd.Path, err))
			return cmd
		}
		if err != nil {
			// It never ran (a full process table, say), so this proves
			// nothing about its version: an error, not a refusal.
			cmd.Err = fmt.Errorf("git version: %w", err)
			return cmd
		}
		if err := checkHostGitVersion(string(out)); err != nil {
			cmd.Err = err
			return cmd
		}
		hostGitVersionOK.Store(cmd.Path, struct{}{})
	}
	return cmd
}

// hostGitVersionOK holds the resolved path of each git that passed
// checkHostGitVersion. A refusal is not kept, so a newer git installed while
// Firn runs is used from its next command on.
// ponytail: a pass lasts for the process, per path. An older git swapped in at
// the same path, or picked per folder by a version-manager shim, is not checked
// again; checking before every launch, in the launch's folder, would close it.
var hostGitVersionOK sync.Map

// unsupportedGitError is why Firn will not start a git; Status shows it as
// the Source Control panel's message.
type unsupportedGitError string

func (e unsupportedGitError) Error() string { return string(e) }

// checkHostGitVersion accepts `git version` output from git 2.38 or newer,
// the first git that knows safe.bareRepository. Older git ignores the key, so
// it would still use a planted bare repository (#605).
func checkHostGitVersion(out string) error {
	rest, ok := strings.CutPrefix(out, "git version ")
	fields := strings.Fields(rest)
	if !ok || len(fields) == 0 {
		return unsupportedGitError("Source Control needs git 2.38 or newer and could not read this git's version.")
	}
	version := fields[0]
	parts := strings.SplitN(version, ".", 3)
	if len(parts) < 2 {
		return unsupportedGitError("Source Control needs git 2.38 or newer and could not read this git's version.")
	}
	major, majorErr := strconv.Atoi(parts[0])
	minor, minorErr := strconv.Atoi(parts[1])
	if majorErr != nil || minorErr != nil {
		return unsupportedGitError("Source Control needs git 2.38 or newer and could not read this git's version.")
	}
	if major < 2 || major == 2 && minor < 38 {
		return unsupportedGitError(fmt.Sprintf("Source Control needs git 2.38 or newer. This git is %s. Install a newer git to use it.", version))
	}
	return nil
}
