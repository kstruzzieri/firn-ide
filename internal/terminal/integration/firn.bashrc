# Firn IDE shell integration (OSC 133)
[[ -f "$HOME/.bashrc" ]] && source "$HOME/.bashrc"

# ${VAR-}, not $VAR: an rc file may have turned on nounset (set -u) before this
# file runs, and an unset variable would abort the first check and leave the
# integration off.
if [[ -z "${FIRN_SHELL_INTEGRATION-}" ]]; then
  # PROMPT_COMMAND may be a string or, since bash 5.1, an indexed array (Arch's
  # /etc/bash.bashrc appends to it whenever TERM is xterm*); both are kept.
  # An associative or readonly PROMPT_COMMAND cannot be replaced: bail.
  __firn_prompt_decl="$(declare -p PROMPT_COMMAND 2>/dev/null || true)"
  __firn_prompt_refuse='^declare -[[:alpha:]-]*[Ar]'
  # Call only on bash 4.4+, with nocasematch off (a vs A). PS0 cannot carry
  # the marker when it is a nameref or has an attribute that rejects or
  # changes it.
  __firn_ps0_fixed() {
    # PS0 can be redeclared between prompts. Bash 4.4+ exposes a set
    # variable's attributes directly. Only a declared-but-unset variable
    # needs declare -p: expanding it under nounset would abort the prompt.
    # A nameref reports its target's attributes, so -R checks it apart.
    local __firn_ps0_attrs
    if [[ -n ${PS0+set} ]]; then
      __firn_ps0_attrs=${PS0@a}
    else
      __firn_ps0_attrs=$(declare -p PS0 2>/dev/null) || __firn_ps0_attrs=
      __firn_ps0_attrs=${__firn_ps0_attrs#declare -}
      __firn_ps0_attrs=${__firn_ps0_attrs%% *}
    fi
    # eval, because bash 3.2 reads this whole file and has no [[ -R ]];
    # [[, not test, for the same reason as in __firn_preexec.
    eval '[[ -R PS0 ]]' || [[ $__firn_ps0_attrs == *[Ailr]* ]]
  }
  # Read the DEBUG trap here, not in a function: bash hides it inside a
  # function that does not inherit it.
  __firn_debug_trap=$(trap -p DEBUG)
  __firn_nocasematch=0
  if shopt -q nocasematch 2>/dev/null; then
    __firn_nocasematch=1
    shopt -u nocasematch
  fi
  __firn_prompt_ok=1
  if [[ "$__firn_prompt_decl" =~ $__firn_prompt_refuse ]]; then
    __firn_prompt_ok=0
  fi
  # In posix mode bash 5.1+ prints "trap -- - DEBUG" when no trap is set.
  __firn_user_debug_trap=1
  if [[ -z $__firn_debug_trap || $__firn_debug_trap == 'trap -- - DEBUG' ]]; then
    __firn_user_debug_trap=0
  fi
  # Bash 4.4+ marks the start of a command from PS0 and sets no DEBUG trap, so
  # a DEBUG trap of the user's own can stay. Older bash, and a PS0 that cannot
  # carry the marker, need Firn's DEBUG trap, which would replace the user's:
  # bail to plain user config then.
  __firn_trap_ok=0
  if { (( BASH_VERSINFO[0] > 4 || (BASH_VERSINFO[0] == 4 && BASH_VERSINFO[1] >= 4) )) && ! __firn_ps0_fixed; } ||
    [[ $__firn_user_debug_trap -eq 0 ]]; then
    __firn_trap_ok=1
  fi
  if [[ $__firn_nocasematch -eq 1 ]]; then
    shopt -s nocasematch
  fi
  if [[ $__firn_trap_ok -eq 1 && $__firn_prompt_ok -eq 1 ]]; then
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
      # Firn's own steps in PROMPT_COMMAND are not commands to mark. Compare
      # by removing the name as a prefix: unlike ==, that ignores nocasematch,
      # which would also skip a user's command whose name differs only in
      # case. And [[ is a keyword: a function or enable -n from ~/.bashrc can
      # replace test but not it (an alias for [[ would break this whole file).
      [[ -z ${BASH_COMMAND#__firn_precmd} ]] && return
      [[ -z ${BASH_COMMAND#__firn_return_status} ]] && return
      # With functrace the DEBUG trap also runs inside every function, our own
      # included; ignore the hits that come from inside __firn_*.
      [[ "${FUNCNAME[1]-}" == __firn_* ]] && return
      [[ $__firn_in_prompt_command -eq 1 ]] && return
      [[ $__firn_preexec_done -eq 1 ]] && return
      __firn_preexec_done=1
      __firn_osc C
    }
    __firn_update_ps0() {
      # Leave a PS0 that cannot carry the marker alone. A readonly PS0 can
      # still contain our marker if the user froze it after the previous
      # prompt.
      if __firn_ps0_fixed; then
        case ${PS0-} in
          *"$__firn_ps0_mark"*) ;;
          *)
            __firn_use_ps0=0
            # Never replace the user's own DEBUG trap from startup: commands
            # then go unmarked instead.
            if [[ $__firn_user_debug_trap -eq 0 ]]; then
              trap '__firn_preexec' DEBUG
            fi
            ;;
        esac
        return 0
      fi

      # Strip a previous marker if the user appended more prompt text.
      # Spelling the new marker as escapes keeps its bytes out of xtrace.
      [[ -n ${PS0+set} ]] || PS0=
      printf -v PS0 '%s\033]133;C\007' "${PS0//"$__firn_ps0_mark"/}"
    }
    __firn_precmd() {
      # A Firn name, not s: the user's prompt commands run below, in this
      # function's scope, and may assign or unset any name of their own.
      # Local, because one of them may run PROMPT_COMMAND again.
      local __firn_s=$? __firn_cmd __firn_unquoted=0
      # Run unquoted ($saved), PROMPT_COMMAND passes the steps after this one
      # here as words, and they will not run. Look for its operators among
      # them: they have no letters for nocasematch or an IFS to change, and
      # only an IFS with both ";" and "&" removes both. Decide now, before the
      # user's prompt commands can set positional parameters of their own, and
      # drop Firn's words so that those commands do not see them as $1 and
      # on. Any other arguments are theirs, as before.
      for __firn_cmd; do
        if [[ $__firn_cmd == ';' || $__firn_cmd == '&&' ]]; then
          __firn_unquoted=1
        fi
      done
      if [[ $__firn_unquoted -eq 1 ]]; then
        set --
      fi
      __firn_in_prompt_command=1
      __firn_osc "D;$__firn_s"
      __firn_osc A
      # Like bash, give each element the status of the command that finished.
      for __firn_cmd in ${__firn_user_prompt_commands[@]+"${__firn_user_prompt_commands[@]}"}; do
        if [[ $__firn_s -eq 0 ]]; then
          eval "$__firn_cmd"
        else
          # A non-zero restore would trip errexit (set -e) and take the shell
          # down; on the left of || errexit does not apply and the user prompt
          # command still sees the status in $?.
          __firn_restore_status "$__firn_s" || eval "$__firn_cmd"
        fi
      done
      if [[ $__firn_use_ps0 -eq 1 ]]; then
        # Match both the marker and declare flags case-sensitively (a vs A).
        if shopt -q nocasematch; then
          shopt -u nocasematch
          __firn_update_ps0
          shopt -s nocasematch
        else
          __firn_update_ps0
        fi
      fi
      __firn_preexec_done=0
      __firn_in_prompt_command=0
      # Leave the status to __firn_return_status: bash runs PROMPT_COMMAND as
      # ordinary commands, so a non-zero return here would fire the user's
      # ERR trap a second time. Set it last, so that a run of PROMPT_COMMAND
      # inside one of the user's prompt commands cannot replace it. After an
      # unquoted run nothing will hand it on: leave no status for a later
      # prompt instead.
      if [[ $__firn_unquoted -eq 1 ]]; then
        __firn_pending_status=
      else
        __firn_pending_status=$__firn_s
      fi
      return 0
    }
    # A prompt command appended to PROMPT_COMMAND after startup runs after
    # __firn_precmd and must see the finished command's status, not 0.
    # PROMPT_COMMAND calls this as "__firn_return_status && __firn_return_status":
    # a failure before the last && fires no ERR trap, and on success the second
    # call returns 0 again. A ":" there would instead be a command the DEBUG
    # trap marks as started. Only a __firn_precmd that just ran leaves a status
    # to hand on; when it did not run, because the user put a condition before
    # it or took it out, the status passes through.
    __firn_return_status() {
      local __firn_s=$?
      if [[ -n ${__firn_pending_status-} ]]; then
        __firn_s=$__firn_pending_status
        __firn_pending_status=
        # Under set -e return 0: a prompt command that runs the saved
        # PROMPT_COMMAND with eval would end on this failure and close the
        # shell. Test the option itself: with nocasematch on, [[ $- == *e* ]]
        # also matches the E that set -E adds to $-.
        [[ -o errexit ]] && return 0
      fi
      return "$__firn_s"
    }
    __firn_pending_status=
    __firn_use_ps0=0
    if (( BASH_VERSINFO[0] > 4 || (BASH_VERSINFO[0] == 4 && BASH_VERSINFO[1] >= 4) )); then
      __firn_use_ps0=1
      # The DEBUG trap runs before simple commands in this shell, so it never
      # sees a command line that starts with a ( ... ) subshell; PS0 does.
      printf -v __firn_ps0_mark '\033]133;%s\007' C
    else
      trap '__firn_preexec' DEBUG
    fi
    # Plain assignment to an array only replaces element 0; unset first.
    # __firn_precmd stays the first word, as when it was the whole value, so
    # an assignment the user puts in front applies to it, and the value run
    # unquoted ($saved) still runs it; the space before ; keeps the name whole
    # when the value is split into words. No braces around the steps: with
    # them, the first edit is a syntax error at every prompt and the second
    # runs "{" as a command.
    unset PROMPT_COMMAND
    # Beside a DEBUG trap of the user's from startup, run __firn_precmd alone.
    # The user's prompt commands run inside it, and a trap that acts once per
    # command, armed by one of them, would spend itself on the next command of
    # Firn's instead of the user's. A prompt command appended later then sees
    # 0 rather than the finished command's status.
    if [[ $__firn_user_debug_trap -eq 1 ]]; then
      PROMPT_COMMAND="__firn_precmd"
    else
      PROMPT_COMMAND="__firn_precmd ; __firn_return_status && __firn_return_status"
    fi
  else
    unset -f __firn_ps0_fixed
    unset __firn_user_debug_trap
  fi
  unset __firn_prompt_decl __firn_prompt_refuse __firn_nocasematch __firn_prompt_ok __firn_trap_ok __firn_debug_trap
fi
