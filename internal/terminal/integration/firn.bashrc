# Firn IDE shell integration (OSC 133)
[[ -f "$HOME/.bashrc" ]] && source "$HOME/.bashrc"

# ${VAR-}, not $VAR: an rc file may have turned on nounset (set -u) before this
# file runs, and an unset variable would abort the first check and leave the
# integration off.
if [[ -z "${FIRN_SHELL_INTEGRATION-}" ]]; then
  # Do not clobber an existing DEBUG trap — bail to plain user config if present.
  # PROMPT_COMMAND may be a string or, since bash 5.1, an indexed array (Arch's
  # /etc/bash.bashrc appends to it whenever TERM is xterm*); both are kept.
  # An associative or readonly PROMPT_COMMAND cannot be replaced: bail too.
  __firn_prompt_decl="$(declare -p PROMPT_COMMAND 2>/dev/null || true)"
  __firn_ps0_decl="$(declare -p PS0 2>/dev/null || true)"
  __firn_prompt_refuse='^declare -[[:alpha:]-]*[Ar]'
  __firn_nocasematch=0
  if shopt -q nocasematch 2>/dev/null; then
    __firn_nocasematch=1
    shopt -u nocasematch
  fi
  __firn_prompt_ok=1
  if [[ "$__firn_prompt_decl" =~ $__firn_prompt_refuse ]]; then
    __firn_prompt_ok=0
  fi
  # Bash 4.4+ prints PS0 once per command line, after reading it and before
  # running it, which is where the C marker goes. A PS0 that cannot be
  # replaced keeps the DEBUG trap instead: assigning a readonly one at every
  # prompt would end a set -e shell.
  __firn_ps0_ok=0
  if (( BASH_VERSINFO[0] > 4 || (BASH_VERSINFO[0] == 4 && BASH_VERSINFO[1] >= 4) )) &&
    ! [[ "$__firn_ps0_decl" =~ $__firn_prompt_refuse ]]; then
    __firn_ps0_ok=1
  fi
  if [[ $__firn_nocasematch -eq 1 ]]; then
    shopt -s nocasematch
  fi
  if [[ -z "$(trap -p DEBUG)" && $__firn_prompt_ok -eq 1 ]]; then
    FIRN_SHELL_INTEGRATION=1
    __firn_osc() { printf '\033]133;%s\007' "$1"; }
    __firn_restore_status() { return "$1"; }
    # The + form keeps an empty PROMPT_COMMAND from tripping nounset: bash 4.3
    # and older (including macOS's /bin/bash 3.2) fail on "${arr[@]}" when the
    # array is empty, which is every prompt once set -u is on.
    __firn_user_prompt_commands=(${PROMPT_COMMAND[@]+"${PROMPT_COMMAND[@]}"})
    __firn_preexec_done=1
    __firn_in_prompt_command=0
    __firn_preexec() {
      # With functrace (set -T) the DEBUG trap is inherited by subshells, so a
      # command substitution in PS1 would print a C marker into the prompt.
      (( BASH_SUBSHELL )) && return
      [[ -n "${COMP_LINE-}" ]] && return
      [[ "$BASH_COMMAND" == __firn_precmd ]] && return
      # With functrace the DEBUG trap also runs inside every function, our own
      # included; ignore the hits that come from inside __firn_*.
      [[ "${FUNCNAME[1]-}" == __firn_* ]] && return
      [[ $__firn_in_prompt_command -eq 1 ]] && return
      [[ $__firn_preexec_done -eq 1 ]] && return
      __firn_preexec_done=1
      __firn_osc C
    }
    __firn_precmd() {
      local s=$?
      __firn_in_prompt_command=1
      __firn_osc "D;$s"
      __firn_osc A
      # Like bash, give each element the status of the command that finished.
      local __firn_cmd
      for __firn_cmd in ${__firn_user_prompt_commands[@]+"${__firn_user_prompt_commands[@]}"}; do
        if [[ $s -eq 0 ]]; then
          eval "$__firn_cmd"
        else
          # A non-zero restore would trip errexit (set -e) and take the shell
          # down; on the left of || errexit does not apply and the user prompt
          # command still sees the status in $?.
          __firn_restore_status "$s" || eval "$__firn_cmd"
        fi
      done
      if [[ $__firn_use_ps0 -eq 1 ]]; then
        # Keep the user's PS0, even one changed since the last prompt, and put
        # the marker at its end exactly once. Under set -x bash prints every
        # word it runs, raw bytes included, which the terminal would read as a
        # command starting: so no word here holds the marker, and the format
        # spells it as escapes. nocasematch can make the pattern also drop a
        # lowercase-c copy, which is no OSC 133 marker.
        # Not [[ -v ]]: bash 3.2 cannot parse it, and parses this file whole.
        [[ -n ${PS0+set} ]] || PS0=
        printf -v PS0 '%s\033]133;C\007' "${PS0//"$__firn_ps0_mark"/}"
      fi
      __firn_preexec_done=0
      __firn_in_prompt_command=0
      # Bash ignores a prompt command's status, but returning a non-zero one
      # still trips errexit in the caller, so under set -e return 0. Otherwise
      # return the real status: a prompt command appended to PROMPT_COMMAND
      # after startup runs after this function and must see it, not 0.
      # Test the option itself: [[ $- == *e* ]] is pattern matching, and with
      # nocasematch on it also matches the E that set -E adds to $-, which would
      # make this return 0 and lose the status the caller needs.
      [[ -o errexit ]] && return 0
      return $s
    }
    __firn_use_ps0=$__firn_ps0_ok
    if [[ $__firn_use_ps0 -eq 1 ]]; then
      # The DEBUG trap runs before simple commands in this shell, so it never
      # sees a command line that starts with a ( ... ) subshell; PS0 does.
      printf -v __firn_ps0_mark '\033]133;%s\007' C
    else
      trap '__firn_preexec' DEBUG
    fi
    # Plain assignment to an array only replaces element 0; unset first.
    unset PROMPT_COMMAND
    PROMPT_COMMAND="__firn_precmd"
  fi
  unset __firn_prompt_decl __firn_ps0_decl __firn_prompt_refuse __firn_nocasematch __firn_prompt_ok __firn_ps0_ok
fi
