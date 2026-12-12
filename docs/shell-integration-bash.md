# Bash shell integration: what Firn supports

Firn's terminal marks each bash command so it can draw a success or failure
bar beside it. To do that, Firn starts bash with its own rc file,
`internal/terminal/integration/firn.bashrc`. That file reads what a terminal's
bash reads, then puts Firn's step at the front of `PROMPT_COMMAND`. On Linux
that is your `~/.bashrc`. On macOS, where a terminal starts bash as a login
shell, it is `/etc/profile` and then the first of `~/.bash_profile`,
`~/.bash_login` and `~/.profile`. Your own prompt commands stay after Firn's
step, and bash runs them as usual.

bash ignores `--rcfile` in a login shell, so on macOS Firn's bash is not one:
it reads those files itself. `shopt login_shell` reports off, `logout` does
not end it (use `exit`), and `~/.bash_logout` is not read.

Firn finds where a command starts in one of two ways:

- **bash 4.4 and newer** (Linux, Homebrew bash on macOS): a marker in `PS0`.
  Firn sets no DEBUG trap.
- **bash before 4.4** (macOS's `/bin/bash` 3.2), or a `PS0` that cannot carry
  the marker: Firn's own DEBUG trap, plus a closing step after your prompt
  commands.

bash lets users change `PROMPT_COMMAND`, `PS0`, traps and shell options in
endless ways, so this page splits setups into three groups. A report about a
setup in the first group is a bug. One in the second group is fixed when the
fix is small and safe; otherwise it is added to the list. One in the third
group is closed as unsupported.

## 1. Works as in plain bash

On bash 4.4 or newer:

- `PROMPT_COMMAND` as a string, or as an indexed array on bash 5.1 and newer,
  set in `~/.bashrc`.
- Prompt commands appended later, at the prompt or by a tool. A prompt command
  that removes itself from `PROMPT_COMMAND` stops running, as bash-preexec's
  installer does.
- Prompt commands see `$?` from the command that finished. On bash 5.1 and
  newer, the second and later elements of an array also see the whole
  `PIPESTATUS`.
- Prompt commands run at the top level, outside any Firn function. So
  `declare` sets a global, and `trap - DEBUG` removes a DEBUG trap.
- `set -e`, `set -u`, `set -T`, `set -E` and `shopt -s nocasematch`, set in
  `~/.bashrc` or at the prompt. A prompt command that ends on a false check,
  such as `[[ -n ${VIRTUAL_ENV-} ]] && printf "(venv)"`, does not close a
  `set -e` shell.
- Your own DEBUG and ERR traps, and tools that install a DEBUG trap from a
  prompt command, such as bash-preexec. They fire for your commands as in
  plain bash, including for the first command.
- Firn's prompt and DEBUG hooks preserve `$_` (the previous command's last
  argument) for both typed commands and prompt commands. This also works on
  macOS's `/bin/bash` 3.2. The startup exception is described below.

## 2. Works, with known differences

- **The first prompt command.** The one first in a string value, or in an
  array's first element, sees `$?` but not the whole `PIPESTATUS`.
- **`$_` at startup.** Firn runs its own setup after reading your shell
  startup files, including the login profile on macOS. The value of `$_`
  comes from that setup until a command updates it in the current shell.
  Pressing Enter on a blank line or running a subshell such as `( true )`
  leaves it unchanged. After `echo foo bar`, `$_` is `bar`, as in plain bash.
- **`set -x`.** The trace also shows Firn's own steps at every prompt.
- **Your own traps at the prompt.** A DEBUG trap also runs for Firn's steps
  (`__firn_precmd`, `__firn_return_status`) at every prompt. An ERR trap can
  run once more for a prompt command that runs Firn's steps with `eval`.
- **A prompt command put in front of Firn's step**, as in
  `PROMPT_COMMAND="mine;$PROMPT_COMMAND"`. The bar shows that prompt
  command's status, not the typed command's.
- **A condition or variable assignment in front of the whole value.** It
  applies to Firn's step rather than to your first prompt command.
- **A saved copy run with `eval "$saved"`.** Under `set -e`, its prompt
  commands see `$?` as 0.
- **`PS0` changed partway through a session.** A prompt command that rewrites
  `PS0` drops Firn's marker, so commands lose their bars. If `PS0` can no
  longer hold the marker, because it was made readonly without it or given
  an integer or lowercase attribute, commands get no bars until it can hold
  the marker again, for example after `unset PS0`. Firn does not switch to
  its DEBUG trap partway through a session.
- **Where Firn uses its DEBUG trap:** bash before 4.4, including macOS's
  `/bin/bash` 3.2, and a `PS0` that cannot hold the marker when the shell
  starts.
  - A DEBUG trap of your own set in `~/.bashrc` turns the integration off,
    because Firn needs that trap.
  - A command that starts with a subshell, such as `( make test )`, gets no
    bar.
  - After a prompt command is appended to `PROMPT_COMMAND`, an empty Enter is
    marked as a command.
  - bash-preexec misses the first command after it installs.

## 3. Not supported

Firn turns its integration off, and the terminal works without bars, when
`PROMPT_COMMAND` is:

- associative, readonly, or a nameref (`declare -n`);
- an integer (`declare -ai`) or uppercase (`declare -au`) array.

Firn does not support the following setups, and they can break the terminal:

- **Replacing the whole value at the prompt**, as in `PROMPT_COMMAND=mine`.
  This drops Firn's step, so commands lose their bars for the rest of that
  shell.
- **Wrapping the whole value in `eval` when it is assigned**, as in
  `PROMPT_COMMAND="eval \"$PROMPT_COMMAND\""`. When no prompt command of
  yours follows Firn's steps, a `set -e` shell closes after a command that
  ends non-zero without tripping errexit, such as `false && true`.
- **Running a saved copy of the value unquoted**, as in
  `PROMPT_COMMAND='$saved'`. The prompt commands in the same string, or in an
  array's first element, become arguments to Firn's step and do not run.
  Where Firn uses its DEBUG trap, commands can also lose their bars. With an
  `IFS` that has no space, bash prints an error at every prompt, and a
  `set -e` shell closes. Quote it instead: `PROMPT_COMMAND="$saved"`, or `eval "$saved"` from
  a prompt command.

## Reporting a problem

Include:

- the output of `echo "$BASH_VERSION"`;
- the lines of `~/.bashrc` (on macOS, of `~/.bash_profile` and what it reads)
  that touch `PROMPT_COMMAND`, `PS0`, `trap`, `set` or `shopt`;
- what plain bash does with the same file. Run `bash --rcfile ~/.bashrc -i`
  in another terminal app, or `bash -l` on macOS.
