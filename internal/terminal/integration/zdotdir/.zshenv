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
    # at the first prompt, as a precmd function. A .zshrc that assigns
    # precmd_functions outright drops that, so it is also Firn's own
    # zle-line-pre-redraw widget, which then marks the first prompt just
    # after it is drawn. Not zle-line-init: Debian's zshrc and many prompt
    # setups define that one themselves, and not through add-zle-hook-widget,
    # whose dispatcher fails under ERR_EXIT once its list is empty.
    __firn_install() {
      local s=$?
      emulate -L zsh
      (( ${+__firn_installed} )) && return 0
      typeset -g __firn_installed=1
      precmd_functions=(${precmd_functions:#__firn_install})
      typeset -ga precmd_functions preexec_functions
      precmd_functions=(__firn_precmd $precmd_functions)
      preexec_functions=(__firn_preexec $preexec_functions)
      # Outside the line editor the widget can go; inside, it is running.
      if [[ -z ${WIDGET-} && ${widgets[zle-line-pre-redraw]-} == user:__firn_install ]]; then
        zle -D zle-line-pre-redraw
      fi
      __firn_osc "D;$s"
      __firn_osc A
    }
    typeset -ga precmd_functions
    precmd_functions+=(__firn_install)
    if zmodload zsh/zle zsh/zleparameter 2>/dev/null && (( ! ${+widgets[zle-line-pre-redraw]} )); then
      zle -N zle-line-pre-redraw __firn_install
    fi
  }
fi
