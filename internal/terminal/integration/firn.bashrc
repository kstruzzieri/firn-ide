# Firn IDE shell integration (OSC 133)
[[ -f "$HOME/.bashrc" ]] && source "$HOME/.bashrc"

if [[ -z "$FIRN_SHELL_INTEGRATION" ]]; then
  # Do not clobber an existing DEBUG trap — bail to plain user config if present.
  # PROMPT_COMMAND may be a string or, since bash 5.1, an indexed array (Arch's
  # /etc/bash.bashrc appends to it whenever TERM is xterm*); both are kept.
  # An associative or readonly PROMPT_COMMAND cannot be replaced: bail too.
  __firn_prompt_decl="$(declare -p PROMPT_COMMAND 2>/dev/null || true)"
  __firn_prompt_refuse='^declare -[[:alpha:]-]*[Ar]'
  if [[ -z "$(trap -p DEBUG)" && ! "$__firn_prompt_decl" =~ $__firn_prompt_refuse ]]; then
    FIRN_SHELL_INTEGRATION=1
    __firn_osc() { printf '\033]133;%s\007' "$1"; }
    __firn_restore_status() { return "$1"; }
    __firn_user_prompt_commands=("${PROMPT_COMMAND[@]}")
    __firn_preexec_done=1
    __firn_in_prompt_command=0
    __firn_preexec() {
      [[ -n "$COMP_LINE" ]] && return
      [[ "$BASH_COMMAND" == __firn_precmd ]] && return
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
      for __firn_cmd in "${__firn_user_prompt_commands[@]}"; do
        __firn_restore_status "$s"
        eval "$__firn_cmd"
      done
      __firn_preexec_done=0
      __firn_in_prompt_command=0
      return $s
    }
    trap '__firn_preexec' DEBUG
    # Plain assignment to an array only replaces element 0; unset first.
    unset PROMPT_COMMAND
    PROMPT_COMMAND="__firn_precmd"
  fi
  unset __firn_prompt_decl __firn_prompt_refuse
fi
