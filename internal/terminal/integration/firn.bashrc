# Firn IDE shell integration (OSC 133)
[[ -f "$HOME/.bashrc" ]] && source "$HOME/.bashrc"

# ${VAR-}, not $VAR: an rc file may have turned on nounset (set -u) before this
# file runs, and an unset variable would abort the first check and leave the
# integration off.
if [[ -z "${FIRN_SHELL_INTEGRATION-}" ]]; then
  # PROMPT_COMMAND may be a string or, since bash 5.1, an indexed array (Arch's
  # /etc/bash.bashrc appends to it whenever TERM is xterm*); both are kept.
  # An associative or readonly PROMPT_COMMAND cannot be replaced: bail. So
  # does an indexed array that changes what is assigned to it (integer or
  # uppercase), which is kept and would change Firn's steps. declare -p lists
  # the a of an array first.
  __firn_prompt_decl="$(declare -p PROMPT_COMMAND 2>/dev/null || true)"
  __firn_prompt_refuse='^declare -([[:alpha:]-]*[Ar]|a[[:alpha:]]*[iu])'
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
  __firn_use_ps0=0
  if (( BASH_VERSINFO[0] > 4 || (BASH_VERSINFO[0] == 4 && BASH_VERSINFO[1] >= 4) )) && ! __firn_ps0_fixed; then
    __firn_use_ps0=1
  fi
  __firn_trap_ok=0
  if [[ $__firn_use_ps0 -eq 1 || $__firn_user_debug_trap -eq 0 ]]; then
    __firn_trap_ok=1
  fi
  if [[ $__firn_nocasematch -eq 1 ]]; then
    shopt -s nocasematch
  fi
  if [[ $__firn_trap_ok -eq 1 && $__firn_prompt_ok -eq 1 ]]; then
    FIRN_SHELL_INTEGRATION=1
    __firn_osc() { printf '\033]133;%s\007' "$1"; }
    __firn_restore_status() { return "$1"; }
    # Firn's steps, which go first in PROMPT_COMMAND. The user's prompt
    # commands follow them in the live value and run as in plain bash: at the
    # top level, each seeing the status the hand-off below leaves. The space
    # before ; keeps the first name whole when the value is split into words.
    __firn_handoff='__firn_return_status && __firn_return_status'
    __firn_head="__firn_precmd ; $__firn_handoff"
    __firn_preexec_done=1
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
      [[ -z ${BASH_COMMAND#__firn_prompt_end} ]] && return
      # With functrace the DEBUG trap also runs inside every function, our own
      # included; ignore the hits that come from inside __firn_*.
      [[ "${FUNCNAME[1]-}" == __firn_* ]] && return
      [[ $__firn_preexec_done -eq 1 ]] && return
      __firn_preexec_done=1
      __firn_osc C
    }
    # On the DEBUG-trap path, the last step of PROMPT_COMMAND: the user's
    # prompt commands have run, so the next command the trap sees is the one
    # typed. It hands on the status it finds, as __firn_return_status does.
    __firn_prompt_end() {
      local __firn_s=$?
      __firn_preexec_done=0
      return "$__firn_s"
    }
    # Bash 5.1+ runs each element of an array PROMPT_COMMAND in turn, so there
    # the step is an element of its own, last. Otherwise it ends the string.
    # Check the version first: older bash, macOS's 3.2 included, then starts
    # no subshell.
    __firn_add_prompt_end() {
      local __firn_decl=
      if (( BASH_VERSINFO[0] > 5 || (BASH_VERSINFO[0] == 5 && BASH_VERSINFO[1] >= 1) )); then
        __firn_decl=$(declare -p PROMPT_COMMAND 2>/dev/null) || __firn_decl=
      fi
      if [[ ${__firn_decl#declare -a} != "$__firn_decl" ]]; then
        PROMPT_COMMAND+=('__firn_prompt_end && __firn_prompt_end')
      else
        PROMPT_COMMAND+=$'\n__firn_prompt_end && __firn_prompt_end'
      fi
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
            # Never replace the user's own DEBUG trap from startup, and leave
            # a readonly PROMPT_COMMAND, which cannot take the trap's last
            # step: commands then go unmarked instead. This prompt's own
            # prompt commands still run after this step, so the trap is armed
            # from the next prompt.
            if [[ $__firn_user_debug_trap -eq 0 && ${PROMPT_COMMAND@a} != *r* ]]; then
              trap '__firn_preexec' DEBUG
              __firn_add_prompt_end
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
      local __firn_s=$? __firn_arg __firn_unquoted=0
      # Run unquoted ($saved), PROMPT_COMMAND passes the words after this one
      # here as arguments instead of running them. Look for Firn's operators
      # among them: they have no letters for nocasematch or an IFS to change,
      # and only an IFS with both ";" and "&" removes both.
      for __firn_arg; do
        if [[ $__firn_arg == ';' || $__firn_arg == '&&' ]]; then
          __firn_unquoted=1
        fi
      done
      __firn_osc "D;$__firn_s"
      __firn_osc A
      # The user's prompt commands run next: none of them is a command to mark.
      __firn_preexec_done=1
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
      if [[ $__firn_unquoted -eq 0 ]]; then
        # Leave the status to __firn_return_status: bash runs PROMPT_COMMAND
        # as ordinary commands, so a non-zero return here would fire the
        # user's ERR trap a second time.
        __firn_pending_status=$__firn_s
        return 0
      fi
      # Unquoted, nothing hands the status on: leave none for a later prompt.
      # The user's prompt commands are the words after Firn's steps, split as
      # the run split them, up to Firn's last step on the DEBUG-trap path. Run
      # them as that run would have, seeing the status, then arm the trap. (An
      # IFS without both a space and a newline keeps Firn's steps, or the
      # newlines around the user's, inside words: a known limit.)
      __firn_pending_status=
      local __firn_n
      # Set, not just declared: bash 4.3 and newer count a declared array as
      # unset under nounset (set -u).
      local -a __firn_words __firn_user=()
      __firn_words=($__firn_head)
      __firn_n=${#__firn_words[@]}
      for __firn_arg in "${@:__firn_n}"; do
        [[ -z ${__firn_arg#__firn_prompt_end} ]] && break
        __firn_user+=("$__firn_arg")
      done
      if (( ${#__firn_user[@]} )); then
        if [[ $__firn_s -eq 0 ]]; then
          "${__firn_user[@]}"
        else
          # A non-zero restore would trip errexit (set -e) and take the shell
          # down; on the left of || errexit does not apply.
          __firn_restore_status "$__firn_s" || "${__firn_user[@]}"
        fi
      fi
      # Their status passes on; the && keeps a failure from firing the ERR
      # trap (set -E) a second time here.
      __firn_prompt_end && __firn_prompt_end
    }
    # PROMPT_COMMAND calls this as "__firn_return_status && __firn_return_status",
    # right after __firn_precmd, so that the user's prompt commands see the
    # status of the command that finished: a failure before the last && trips
    # neither errexit nor the ERR trap, and on success the second call returns
    # 0 again. A ":" there would instead be a command the DEBUG trap marks as
    # started. Only a __firn_precmd that just ran leaves a status to hand on;
    # when it did not run, because the user put a condition before it or took
    # it out, the status passes through.
    __firn_return_status() {
      local __firn_s=$?
      if [[ -n ${__firn_pending_status-} ]]; then
        __firn_s=$__firn_pending_status
        __firn_pending_status=
        # Run from a copy, as a prompt command that runs the saved value with
        # eval does, this may be the last step of that eval, and under set -e
        # its failure would close the shell: return 0 then. Only the live
        # PROMPT_COMMAND puts prompt commands of the user's after it. Test the
        # option itself: with nocasematch on, [[ $- == *e* ]] also matches
        # the E that set -E adds to $-.
        if [[ -o errexit && ${PROMPT_COMMAND-} != *"$__firn_handoff"* ]]; then
          return 0
        fi
      fi
      return "$__firn_s"
    }
    __firn_pending_status=
    if [[ $__firn_use_ps0 -eq 1 ]]; then
      # The DEBUG trap runs before simple commands in this shell, so it never
      # sees a command line that starts with a ( ... ) subshell; PS0 does.
      printf -v __firn_ps0_mark '\033]133;%s\007' C
    else
      trap '__firn_preexec' DEBUG
    fi
    # Put Firn's steps first, at the start of the string or of an array's
    # first element, so that __firn_precmd stays the first word: an assignment
    # the user puts in front applies to it, and the value run unquoted
    # ($saved) still runs it. No braces around the steps: with them, the first
    # edit is a syntax error at every prompt and the second runs "{" as a
    # command. A string is unset first: exported, it would hand Firn's steps
    # on to a child shell, which has no such commands.
    __firn_pc=${PROMPT_COMMAND-}
    if [[ ${__firn_prompt_decl#declare -a} == "$__firn_prompt_decl" ]]; then
      unset PROMPT_COMMAND
    fi
    PROMPT_COMMAND=$__firn_head
    if [[ -n $__firn_pc ]]; then
      PROMPT_COMMAND+=$'\n'$__firn_pc
    fi
    if [[ $__firn_use_ps0 -eq 0 ]]; then
      __firn_add_prompt_end
    fi
  else
    unset -f __firn_ps0_fixed
    unset __firn_user_debug_trap __firn_use_ps0
  fi
  unset __firn_prompt_decl __firn_prompt_refuse __firn_nocasematch __firn_prompt_ok __firn_trap_ok __firn_debug_trap __firn_pc
fi
