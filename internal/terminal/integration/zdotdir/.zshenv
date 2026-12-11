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

# ${name-}, not $name: the user's .zshenv may have turned on NO_UNSET.
if [[ -o interactive && -z "${FIRN_SHELL_INTEGRATION-}" ]]; then
  FIRN_SHELL_INTEGRATION=1
  __firn_osc() { builtin printf '\033]133;%s\007' "$1"; }
  __firn_preexec() { __firn_osc C; }
  __firn_precmd() { local s=$?; __firn_osc "D;$s"; __firn_osc A; }
  # Puts Firn's hooks first, so __firn_precmd reads $? before prompt tools
  # (p10k, starship) change it, and marks the first prompt. It runs once, at
  # the first prompt: as a precmd function normally, or, when a .zshrc
  # assigned precmd_functions outright and dropped it, when the line editor
  # starts, which marks the first prompt after it is drawn.
  __firn_install() {
    local s=$?
    emulate -L zsh
    precmd_functions=(${precmd_functions:#__firn_install})
    (( ${+functions[add-zle-hook-widget]} )) && add-zle-hook-widget -d line-init __firn_install
    (( ${+__firn_installed} )) && return
    typeset -g __firn_installed=1
    typeset -ga precmd_functions preexec_functions
    precmd_functions=(__firn_precmd $precmd_functions)
    preexec_functions=(__firn_preexec $preexec_functions)
    __firn_osc "D;$s"
    __firn_osc A
  }
  typeset -ga precmd_functions
  precmd_functions+=(__firn_install)
  # add-zle-hook-widget gives up unless zle is loaded, which in .zshenv it is
  # not yet.
  # || : because ERR_EXIT from the user's .zshenv would end the shell here.
  zmodload zsh/zle 2>/dev/null && builtin autoload -Uz add-zle-hook-widget &&
    add-zle-hook-widget line-init __firn_install || :
fi
