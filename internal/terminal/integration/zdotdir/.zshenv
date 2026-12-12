# Firn IDE shell integration (OSC 133) for zsh.
#
# Firn starts zsh with ZDOTDIR on this directory, so this file runs first. It
# hands ZDOTDIR straight back to the user and reads their .zshenv. Every later
# startup file (the system's and the user's .zprofile, .zshrc and .zlogin) is
# then read from the user's directory, exactly as in a plain zsh, and sees the
# user's ZDOTDIR (#562). Only /etc/zshenv, which zsh reads before this file,
# still sees Firn's directory. Firn's hooks are installed at the first prompt,
# once all of them have run.
#
# Firn exports USER_ZDOTDIR as the user's ZDOTDIR or, when they had none,
# HOME; zsh reads its files from HOME when ZDOTDIR is unset, so HOME means
# unset here, as in a plain zsh.
if [[ -z "${USER_ZDOTDIR-}" || "${USER_ZDOTDIR-}" == "${HOME-}" ]]; then
  unset ZDOTDIR
else
  ZDOTDIR=$USER_ZDOTDIR
fi
unset USER_ZDOTDIR
[[ -f "${ZDOTDIR:-$HOME}/.zshenv" ]] && builtin source "${ZDOTDIR:-$HOME}/.zshenv"

# Firn's own setup runs with zsh's default options, whatever the user's
# .zshenv set: KSH_ARRAYS, ERR_RETURN or ALLEXPORT would break it or export
# its guard. ${name-}, not $name, because NO_UNSET may be on here.
if [[ -o interactive && -z "${FIRN_SHELL_INTEGRATION-}" ]]; then
  () {
    emulate -L zsh
    typeset -g FIRN_SHELL_INTEGRATION=1
    __firn_osc() { builtin printf '\033]133;%s\007' "$1"; }
    __firn_preexec() { __firn_osc C; }
    __firn_precmd() { local s=$?; __firn_osc "D;$s"; __firn_osc A; }
    # Puts Firn's hooks first, so __firn_precmd reads $? before prompt tools
    # (p10k, starship) change it, and marks the first prompt. It runs once,
    # just before the first prompt, from zsh's own schedule, which nothing in
    # the startup files is likely to touch: a .zshrc may assign
    # precmd_functions outright, and Debian's zshrc and many prompt setups
    # define zle-line-init or zle-line-pre-redraw themselves. Without
    # sched (no module, disabled, or a failed entry) it is a precmd function
    # instead. It returns the status it found, so the first prompt's $? (and
    # a prompt's %?) is the last startup command's, as in a plain zsh: zsh
    # keeps $? across precmd functions but not across a scheduled job. Under
    # ERR_EXIT a non-zero return would end the shell, so there it returns 0.
    __firn_install() {
      local s=$? errexit=0
      [[ -o errexit ]] && errexit=1
      emulate -L zsh
      (( ${+__firn_installed} )) && return 0
      typeset -g __firn_installed=1
      precmd_functions=(${precmd_functions:#__firn_install})
      typeset -ga precmd_functions preexec_functions
      precmd_functions=(__firn_precmd $precmd_functions)
      preexec_functions=(__firn_preexec $preexec_functions)
      __firn_osc "D;$s"
      __firn_osc A
      (( errexit )) && return 0
      return $s
    }
    # builtin: a user function named sched would swallow the entry.
    if ! { zmodload zsh/sched && builtin sched +0 __firn_install } 2>/dev/null; then
      typeset -ga precmd_functions
      precmd_functions+=(__firn_install)
      # If .zshrc replaces the array, the first redraw can still install
      # the hooks before the first command. Leave existing widgets alone,
      # including any that take over this name during startup.
      if zmodload zsh/zleparameter 2>/dev/null && (( ! $+widgets[zle-line-pre-redraw] )); then
        __firn_first_redraw() {
          emulate -L zsh
          if [[ ${widgets[zle-line-pre-redraw]-} == user:__firn_first_redraw ]]; then
            builtin zle -D zle-line-pre-redraw
          fi
          __firn_install || :
        }
        builtin zle -N zle-line-pre-redraw __firn_first_redraw 2>/dev/null || :
      fi
    fi
  }
fi
