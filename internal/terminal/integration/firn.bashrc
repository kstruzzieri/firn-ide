# Firn IDE shell integration (OSC 133)
[[ -f "$HOME/.bashrc" ]] && source "$HOME/.bashrc"

if [[ -z "$FIRN_SHELL_INTEGRATION" ]]; then
  # Do not clobber an existing DEBUG trap — bail to plain user config if present.
  __firn_prompt_decl="$(declare -p PROMPT_COMMAND 2>/dev/null || true)"
  if [[ -z "$(trap -p DEBUG)" && "$__firn_prompt_decl" != declare\ -a* && "$__firn_prompt_decl" != declare\ -A* ]]; then
    FIRN_SHELL_INTEGRATION=1
    __firn_osc() { printf '\033]133;%s\007' "$1"; }
    __firn_restore_status() { return "$1"; }
    __firn_user_prompt_command="$PROMPT_COMMAND"
    __firn_preexec_done=1
    __firn_in_prompt_command=0
    __firn_preexec() {
      [[ -n "${COMP_LINE-}" ]] && return
      [[ "$BASH_COMMAND" == __firn_precmd ]] && return
      # With functrace (set -T) the DEBUG trap is inherited by every function,
      # including our own, so ignore the hits that come from inside __firn_*.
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
      if [[ -n "$__firn_user_prompt_command" ]]; then
        if [[ $s -eq 0 ]]; then
          __firn_restore_status "$s"
          eval "$__firn_user_prompt_command"
        else
          # A non-zero restore would trip errexit (set -e) and take the shell
          # down; on the left of || errexit does not apply and the user prompt
          # command still sees the status in $?.
          __firn_restore_status "$s" || eval "$__firn_user_prompt_command"
        fi
      fi
      __firn_preexec_done=0
      __firn_in_prompt_command=0
      # Returning $s here trips errexit in the caller for any command that left
      # a non-zero status without failing (e.g. `! true`); bash ignores a
      # prompt command's exit status, and the status already reached the user
      # prompt command and the D marker above.
      return 0
    }
    trap '__firn_preexec' DEBUG
    PROMPT_COMMAND="__firn_precmd"
  fi
  unset __firn_prompt_decl
fi
