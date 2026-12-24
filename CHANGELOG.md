# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.17.0] - Pending

Golem keeps a list of chats for each workspace and follows the folder you have
open. Golem Configuration can list the models a provider offers for your key,
check one before Golem uses it, and say where each capability answer came
from. When a provider refuses a run, the chat names it. API keys you add go to
the system credential store; on Linux without one, Firn warns before it saves a
key in `models.json`. The Run Profiles panel is redesigned, with a detail view
for each profile and a way to build pipelines. On macOS and Linux the terminal
can move to its own window and be left with the keyboard, and on macOS
terminals, run profiles, language servers and search pick up your login
environment. The editor's word wrap can be turned off, each file keeps its
place, selection and undo history when you switch tabs, and its place comes
back after a restart. On Linux, Firn now supports glibc 2.39 or newer with
WebKit2GTK 4.1, so Ubuntu 22.04 and Debian 12 are no longer supported.

### Golem

- Golem keeps more than one chat per workspace. A chat bar under the panel's
  header names the open chat and when it was last active, and its Chats button
  opens the workspace's chats, newest first, each named by its first question.
  New chat starts another chat and keeps the one you leave, so you can go back
  to it. The panel follows the open folder and workspace, and a workspace
  reopens on the chat you last had open there. A chat from a folder or
  workspace that is no longer open shows read-only, says why, and offers one
  way back; a reply still running there can still be canceled. Each disabled
  New chat says why it is off, and screen readers hear when a chat opens, a new
  one starts or the workspace changes, without hearing an older chat's last
  answer again. Chats last until Firn quits. (#684)

- When a provider refuses a Golem request, the chat shows its name and the
  status code. It suggests a possible cause for a missing model or a request
  that offered tools. Open model settings shows the failed model's details. On
  the turn you can retry, Try another model opens the picker. Choosing a model
  leaves the message unsent until you press Retry. Neither button appears when
  the provider answers 401, 403 or 429, as it does for a rejected key or when it
  is too busy. (#497)

- Golem's chat explains more failed runs. For common causes it names the
  provider and model and says what went wrong: a missing or rejected key, a
  region or plan that is not allowed, a provider that is busy, failing or did
  not answer in time, or one Firn could not reach. Many of these used to read
  only "The Golem run failed." The provider's own reply is never shown, because
  it can contain a key. A provider that never answers now counts as a failure,
  not as a run you canceled. (#640)

- The status bar's theme menu is now Appearance. Beside the editor theme it
  offers a Golem chat choice: Quiet, the default, or Ink, a darker ground with
  softer text. The choice changes colours only, applies at once to the docked
  panel and the undocked window, and is kept for the whole app. The command
  palette has "Golem: Use darker chat" and "Golem: Use default chat". (#684)

- Golem runs on go-llm v0.8.0. Chat now states its read-only limit to the
  runtime, which refuses any tool other than its four file reads. When a
  model's reply holds only its reasoning and no answer, Golem asks once more
  for the answer if the run has a step left, which is one extra request to the
  same model. Commit message generation no longer offers the model any file
  tools: it could never use them there, and a model that tried one made
  generation fail. (#480)

- Golem's header names the folder and workspace the open chat belongs to, and
  says "Read-only" when you can't continue that chat here. The row of labels
  under the header is gone: the chat bar takes its place, and a model button
  beside Send shows the model and where it runs, as a screen and "Local" or a
  cloud and "Remote". It opens the model, provider, where it runs, the
  endpoint and what context is sent. The undocked window works the same way,
  and when the window is narrow it hides the word GOLEM so the workspace name
  fits. (#684)

- Golem's chat is easier to read for long stretches. It sits on a darker
  ground with softer text, replies and questions are a size larger, headings
  and bold text stand out a step, and times, model lines and link addresses
  sit a step quieter than tool rows and notices. A tool call is one flat row
  with a wrench, its name and its state in words, and the tool's name is no
  longer purple. Narrow table columns wrap between words rather than inside
  them, and a wide undocked window keeps replies in a column of about 76
  characters. (#381, #291)

- Golem no longer pulses or glows while it works: the icon stays still, and
  the blinking dots beside its name and in the working line are gone. The
  working line's words and timer show that a run is live, and the cursor at
  the end of a reply still marks where new text is arriving. (#684)

- Screen readers no longer hear Golem repeat what they already read. Opening
  an older chat says that it opened, and reads an answer only if it came while
  another chat was open. Moving Golem to its own window or docking it back does
  not read the last reply again. Neither Retry nor a refused Cancel brings an
  earlier failure back. "Golem is working." is now read only when a run lasts
  half a second, so a quick answer or refusal is read on its own. A line can
  still repeat when an answer arrives just as that half second ends, or while
  Golem moves between windows. (#732)

- In the Golem chat, keyboard focus moves to the message box when the button
  that has it goes away: Cancel, Not now, Allow & send, Retry, or Remove on a
  queued message. That includes a Cancel that goes away because the answer
  finished. Focus used to drop to the page as a whole. Focus you have already
  moved elsewhere stays where it is. In a read-only chat, focus moves to the
  transcript instead. (#747)

- A provider whose `cache_affinity` names a mode that does not exist, or that
  is set on an Ollama provider, is now named when the configuration is
  rejected. Setting `"cache_affinity": "none"` on an opencode.ai provider now
  stops Golem chat from sending that provider a session key. (#480)

- On macOS, the undocked Golem window keeps its saved size across restarts.
  Before, it came back a point narrower and shorter every time Firn started.
  (#526)

- The undocked Golem window now draws the same colors as the docked panel.
  (#694)

### Golem Configuration

- The Golem model picker and Shared configuration now let you filter listed
  models or add an exact name. **Check and use** shows the destination and
  request limits before you confirm. A successful check can apply the model
  right away or stage it with other edits. **Details** shows the evidence,
  and incompatible routes explain which capability is missing and where
  that answer came from. (#496, #323)

- Golem settings can list models for the current provider key. Choose **List
  models after Apply** when adding a provider, or **Refresh models** on its
  saved row. Firn asks for approval before contacting a new remote destination.
  If a request fails, the row shows the reason and keeps the last list for
  that key. Listing a model does not verify access or change your routes. (#495)

- Golem settings accept `${NAME}` environment references for API keys, show
  where each key comes from, and can move a file key into the credential store.
  On macOS, open Golem settings to load a stored key for the active local model.
  Keyless local chat starts without an unlock dialog. Configurations that use
  the same provider name and endpoint share one stored key, so deleting it in
  one removes it from the others. Clearing a key in `models.json` makes Golem
  use the stored key, if there is one, unless Firn found that file in the folder
  it was started from. When you enter a key and the store already holds a
  different one your configuration was not using, Firn keeps the stored key and
  says how to replace it. The golem command-line tool cannot read stored keys
  yet, so a configuration you share with it loses a key you move. Firn no longer
  adds keys to a `models.json` it found in the folder it was started from; point
  `GO_LLM_CONFIG` at that file to store keys for it. (#435)

- Golem settings now say where each model's capability answers come from: your
  `capabilities` list, a check the golem CLI saved, a run, what the provider
  reports, go-llm's model catalog or the model type. Firn reads the same
  capability store the golem CLI writes, so an answer golem saved counts in Firn
  without a restart. Reading settings contacts no provider. An answer
  nobody has given reads "not verified", never "no", and Apply refuses a route
  whose model is not verified for what that route needs, as it refuses one that
  lacks it. A hosted model with no `capabilities` list now reads "Tool support
  not verified" instead of lacking tool calls. Choosing a model in the picker no
  longer writes a `capabilities` list to `models.json`; only a list you set by
  hand in the exposure checklist does, or ticks beyond its type on a model you
  declare by hand. Apply also protects existing routes that rely on a list
  when you move the only role that supplied it. For native Ollama, Firn uses
  the same anonymous connection for capability evidence and chat. Without a
  list or saved evidence, chat and streaming can remain "not verified" until
  the model is refreshed or checked. (#459)

- In Golem Configuration, the model row shows whether the model can run
  Golem separately from the last success or refusal for the current key.
  Review access opens that provider's key field. Details and card popups
  show when each saved answer was recorded, which answers count only for
  this session, and when Firn could not read its capability store. (#459)

- In Golem settings, changing a route's model says when a price or a quality
  context ceiling written into `models.json` by hand for the current model will
  not be copied to the one you pick. Nothing is asked: the notice is there so it
  is not a surprise. An edit that keeps the same provider and model keeps both.
  A configuration now fails to load when a price lacks its input or output part,
  or when two roles give the same provider's model different prices or ceilings;
  the message names one of the roles. (#480)

- In Golem's Providers settings, Done on a provider you are editing now closes
  the editor as well as staging the change, and keyboard focus returns to that
  provider's Edit button. (#650)

- In a window too narrow to show Golem and Files side by side, screen readers
  now hear the outcome of **Check and use** from Try another model, and that
  the configuration was applied, after Firn returns to Retry. Showing the
  Golem panel again no longer repeats the last failure or chat message already
  read out. (#724)

- In Golem Configuration, an open provider form no longer covers the
  **Refresh models** button of its own row, and the rows around it get their
  new height when you open a form or change a route. Right after you resize the
  window with a form open, a row can still be a little too tall or too short
  until the next resize (#763). (#748)

### Editor

- The editor's word wrap can be turned off, so long lines scroll sideways and
  each line number matches one row on screen. Use **Editor: Toggle Word Wrap**
  in the command palette, Alt+Z (Command+Option+Z on macOS, where Option+Z
  types a character), or the Word Wrap button in the status bar. The choice
  applies to every open file and is kept after a restart; it starts on, as
  before. The cursor, selection, undo history and scroll position stay put,
  and screen readers hear "Word wrap off" or "Word wrap on". Diff and merge
  views still never wrap. (#619)

- ArcGIS Python toolboxes (`.pyt` files) open as Python: they get Python
  syntax highlighting, the Python language server's diagnostics, hover and
  navigation, a "Python" label in the status bar, and their own toolbox icon in
  the file tree. References such as `Buffers.pyt:3:10` in a run's output,
  as linters and type checkers print them, are links that open the file at
  that spot. (#617)

- Error and warning tooltips in the editor color the code a message quotes,
  the way the hover tooltip colors code: the types in a Python message such as
  `Type "Literal['not an int']" is not assignable to declared type "int"`, the
  types and names in a TypeScript message, and the backticked types and names
  in a Rust message. The server name and error code at the end stay plain,
  and the rest of the sentence usually does too: text from your code that a
  message repeats, such as a name, path or string, can throw the coloring off
  when it holds a quote. The text itself never changes. Go messages stay
  plain. (#623)

- On macOS, Undo and Redo in the Edit menu now act where you are typing, as
  Cmd+Z and Shift+Cmd+Z do. In a file, a diff or a merge they step through
  that editor's own changes and leave every other file alone. In a text box,
  such as the commit message or the Golem message box, they undo and redo your
  typing there. If your last typing was in a file, the first Undo in a text
  box can do nothing; choose it again. With no text focused, or in a terminal,
  they do nothing. The two items are no longer dimmed when there is nothing to
  undo or redo. (#784, #786)

- In the editor's Find and Replace boxes, Undo and Redo now update the matches
  at once, also from the macOS Edit menu, and pressing Enter uses the text you
  see. Before, Find could still jump to the old match, and Replace could
  insert text you had just undone. (#786)

- After a restart, and when you reopen a tab you closed, each file comes back
  with the same line at the top and the same sideways scroll. Before, Firn
  restored a pixel offset, which in a file with wrapped lines could land
  several lines away. A workspace saved by an earlier Firn reopens from its
  pixel offset once, and an earlier Firn can still open a workspace saved by
  this one. (#772, #766)

- Switching file tabs keeps your exact place, selection, undo history, Find
  panel and folded code. If text is inserted above the lines you were reading
  while a tab was hidden, returning usually brings those lines back into view.
  Hidden files no longer receive your keystrokes or leave popups on screen.
  (#772, #766)

- When a file changes above and below your selection, typing after a reload
  now replaces the selected text. Undo keeps earlier edits between the changes
  in the editor and the editable diff pane. For large rewrites, Firn may still
  lose the selection or earlier undo steps, but you can keep typing. (#775)

- A file saved with Windows (CRLF) or old Mac (CR) line endings no longer has
  its whole text replaced when it changes on disk. Only the changed lines are
  updated, so your cursor and undo stay put. (#772)

- In a file opened without a saved cursor, a selection made before the cursor
  had moved, such as Shift+Right or Cmd+A right after opening the file, used to
  shrink to just the cursor. It now stays selected. (#769)

- Right after you switch between file tabs, or open a file after closing every
  tab, the status bar shows that file's line and column. It used to keep the
  previous file's `Ln` and `Col` until you moved the cursor. (#771)

- A file whose name has no dot, such as one named `go`, is no longer labeled
  as that language in its editor tab's tooltip, and the editor and Structure
  panel no longer treat it as having language-server support. (#617)

### Workspace

- Only your newest action now changes what is in front. This covers opening a
  file from the file tree, a search result, run output, Problems, Back or
  Forward or a hover link, clicking a tab, opening a diff or merge from Source
  Control, and Go to Definition with F12, or Cmd+click (Ctrl+click on Linux
  and Windows). A slower earlier open or jump that finishes after you did
  something else still opens its file, but as a tab in the background, and no
  longer switches the tab, scrolls, reveals Files or takes keyboard focus. A
  slower diff that finishes while another diff is in front no longer replaces
  it, and a diff you closed stays closed when an update to it finishes later.
  A late Go to Definition that is still your newest action switches and
  scrolls, but leaves keyboard focus where you moved it, for example in the
  terminal. Bringing the Files column back for an open no longer moves
  keyboard focus out of the control you are in, such as the search box or
  the Golem message box. A late merge no longer replaces the configuration
  tab or welcome screen when you close the last file. Finishing the last
  conflict leaves focus in the tab or input you moved to during staging.
  If you switch to another tab right after
  finishing a merge file, a screen reader no longer announces the next one. A
  file read that was still pending when you opened another folder, or
  reopened this one, no longer opens a tab afterwards. (#772)

- Reopening a workspace brings its tabs back in the background while their
  files are read. A tab you pick meanwhile stays picked, and a diff, merge or
  configuration tab you choose stays in front. Each tab comes back with its
  saved cursor and place. If the saved active file cannot be read, the last
  restored tab that is still open becomes active. A file you opened yourself
  during the restore is not added a second time, also when its path is spelled
  differently, for example in another letter case on Windows. If you close
  that tab, the restore leaves it closed. Opening something from search or
  Source Control during restore shows Files even if you saved it collapsed.
  If you collapse Files afterwards, it stays collapsed regardless of the
  saved layout. (#772)

- Clicking a tab while no tab is active, as happens during a restore, now puts
  keyboard focus in that file's editor. Before, the first click opened the
  editor without focusing it. While tabs are open and none is active, the
  first tab can be reached with Tab. (#772)

- Switching from one folder to another in the same Firn window no longer stops
  file watching for the new folder. External changes keep reloading open files,
  updating the file tree, refreshing Source Control and re-detecting run
  profiles after a workspace switch. (#778)

- On Windows, many files changing at once, such as when git switches branches,
  no longer makes Firn stop watching that folder, and any you open after it,
  until you restart it.

- Workspace search now works in a folder whose `.gitignore` or other ignore file
  links to an endless device, is very large or is a named pipe. ripgrep used to
  take gigabytes of memory or run until the search timed out. Firn now reads
  ignore files itself, leaves out one it cannot use and searches the rest of the
  folder as usual. One search takes at most 512 KiB or 20,000 lines of ignore
  rules; a file that would pass that is left out too, so results can then
  include files it ignores. A `.gitignore` that links outside the opened folder
  no longer hides files in search, as in the file tree, and neither does a
  `.gitignore` above the repository, as in Git. (#741)

- Jumps inside the editor, such as opening a search result or going to a
  definition, now land at once instead of gliding there. Switching back to a
  file's tab returns closer to where you left it. (#619)

- Picking a Python interpreter in the setup card, or clicking Reset to auto,
  no longer leaves the files that were already open without hover, Go to
  Definition or a Structure outline, and their error underlines update again
  as you type. The change restarts the Python language server, and the new
  server was never sent those files, so it answered requests about them with
  nothing and ignored their edits. (#622)

- Fixed timing cases in which a file opened or reopened while a language
  server was starting, restarting after a crash or an interpreter change, or
  stopping after its last file closed could miss the new server, leaving it
  without hover, Go to Definition, completion or a Structure outline, or be
  counted twice and stay registered after its tab closed, keeping the server
  running. Closing and reopening a file while its server restarts now counts it
  once and sends its latest text. The
  editor also no longer takes a running server for a stopped or
  still-starting one after a restart or a managed install, which kept hover,
  completion and the Structure outline off until the server's next status
  change. (#626, #630)

- A Python interpreter picked on the setup card for a project inside the
  opened folder is now remembered after a restart, and that sub-folder no
  longer adds a blank entry to recent workspaces. A choice no longer carries
  into another opened folder, and an older choice for the opened folder is
  kept. If a change cannot be saved, the previous interpreter stays in use
  and Firn says why. For a pick, Firn skips the message if you have since
  picked again or moved to another project or folder. (#627)

### Terminal

- The terminal can move to its own window, with all its tabs, and back into the
  bottom panel. Use the button at the end of the panel's bar, `Terminal: Undock
  into a Window` and `Terminal: Dock into the Main Window` in the command
  palette, or Cmd+Shift+T (Ctrl+Shift+T on Linux and Windows) in either window.
  Shells keep running through both moves, and their history, command marks and
  full-screen programs come along. Closing the window docks the terminal. Output
  and Problems stay in the bottom panel, which closes if it was showing the
  terminal. The window comes back where it was when Firn starts again, without
  terminals, since shells end when Firn quits. If the window stops answering,
  the panel offers to dock the terminal without it: the shells keep running, but
  their earlier output is lost. (#606)

- You can leave a terminal with the keyboard. Control+Tab moves focus on from it
  and Control+Shift+Tab moves back, to the panel's buttons. Tab and Shift+Tab
  still go to the shell. While a terminal has focus, the status bar shows the
  two keys, and a screen reader reads them after the terminal's name, which is
  now the name on its tab instead of "Terminal input" for every terminal. One
  habit changes: pressing Tab with Control still held, as after Control+E, now
  leaves the terminal instead of completing. (#429)

- On macOS, opened from Finder or the Dock, Firn now finds the tools a
  terminal app finds. Run profiles, language servers and search start with the
  `PATH` and other variables your shell's startup files set, and a terminal's
  shell reads those files itself, so a `brew`, `node`, `go` or `rg` that
  Homebrew, nvm or a similar installer put on your path is found. Git uses the
  same environment once it is ready, and so do Golem settings loaded after
  that. Firn reads it once at startup by running your shell (zsh, bash or sh)
  as a login shell. The window opens without waiting, and so do terminals, but
  the first run, search or language server waits for it, for about 10 seconds
  at most. A slow startup file can skip its slow parts when
  `FIRN_RESOLVING_ENVIRONMENT` is set. Started from a terminal, Firn keeps
  that terminal's environment, as before, and on Linux Firn keeps the desktop
  session's. (#562)

- On macOS the integrated terminal starts zsh, and other shells, as a login
  shell, as Terminal.app does, so `/etc/zprofile` and `~/.zprofile`, where
  Homebrew's installer writes its line, are read. bash itself is not a login
  shell there, but reads what one reads, `/etc/profile` and `~/.bash_profile`.
  zsh now reads every startup file from your own directory, as a plain zsh does:
  a `ZDOTDIR` set in `~/.zshenv` is honoured, `.zprofile` and `.zlogin` load,
  and a `setopt NO_UNSET` no longer turns off the command bars. On Linux the
  terminal's shell is not a login shell, as before. (#562)

- Integrated terminals get a UTF-8 `LANG` when you have not set one
  (`en_US.UTF-8` on macOS, `C.UTF-8` on Linux), so non-ASCII text such as
  `café` or `日本` shows as you type it instead of as escape codes. Shells are
  also told they run in Firn, with `TERM_PROGRAM=Firn`, instead of being handed
  the terminal Firn was started from: Apple Terminal's session, iTerm's
  profile, or tmux's and screen's session variables. (#562)

- Long output with box-drawing characters, accented letters, CJK text or
  emoji no longer shows stray `�` marks in the integrated terminal or in a run
  profile's output. Full-screen programs such as Claude Code no longer leave
  rules drawn through the terminal's text or repeated lines when they redraw.
  Firn split a character in two when it fell across two reads of the output,
  and the two halves were drawn as `�`, which took up the wrong number of
  columns. (#562)

- A terminal whose shell ends by itself now says so. After `exit`, Ctrl+D or a
  crash, the terminal prints how the shell ended, such as `[The shell exited
  with code 1]`, and its tab shows `exited`, `exit 1` or the signal. While the
  bottom panel is open, a screen reader announces it once. The tab stays open,
  with its output, until you close it, and Tab moves focus out of it. Before,
  the tab looked alive but ignored everything you typed, and the ended process
  stayed behind until you closed the tab. (#562)

- A new terminal's shell starts at the size of its panel, so a right-aligned
  prompt or a banner from your startup files is laid out correctly from the
  first line. Before, the shell started with no size and learned it a moment
  later. (#562)

- Input always reaches a terminal's program in the order it was sent. A
  program that asks the terminal several questions at once, as full-screen
  programs do when they start, could get the answers back in a different order.
  Mouse clicks and scrolling also reach programs that use the original mouse
  reporting, which received nothing before. (#562)

- Tab and Shift+Tab in a terminal tab's menu now move on from that tab. They
  could skip the next control, land in the shell or lose keyboard focus. A
  panel's collapse button, drawn only under the pointer, now also shows when it
  has keyboard focus. (#429)

- If the terminal cannot pass on what you type, or cannot be resized, Firn now
  says so once instead of ignoring the failure. (#562)

- The bash shell integration now works where the system's bash settings keep
  `PROMPT_COMMAND` as a list, as Arch Linux's do. Before, terminals there got
  no command bars. (#647)

- The bash shell integration keeps working when your own shell options are on.
  With `set -u`, `set -e` or `set -T` set in `~/.bashrc` or typed at the prompt,
  the integration still installs, and a blank Enter is not marked as a command.
  Before, these options could turn the integration off, print an error at every
  prompt, or close the terminal. A prompt command you append to
  `PROMPT_COMMAND` later still sees the status of the command that finished.
  (#649)

- In bash 4.4 or newer, a command that starts with a subshell, such as
  `( make test )` or `(cd repo && git commit)`, now gets its success or failure
  bar in the terminal, and the Git panel refreshes after it. A `PS0` of your
  own still prints, including one you change at the prompt later. When your
  `PS0` cannot carry the marker as the shell starts, Firn uses the same
  fallback as macOS's built-in bash 3.2: plain commands get bars and
  subshell-first commands remain unmarked. (#659)

- In bash, an ERR trap of your own, such as `trap '...' ERR` in `~/.bashrc`,
  no longer runs an extra time after a command fails. Before, Firn's prompt
  hook passed the failed status on in a way bash counted as a second failure,
  so the trap ran again as the next prompt appeared, reporting `return $s`.
  A prompt command of your own that runs Firn's with `eval` can still see the
  trap run again for that `eval`. (#665)

- In bash 4.4 or newer, the terminal's success and failure bars and the Git
  panel's refresh after a command now work when your `~/.bashrc` sets a DEBUG
  trap of its own, and your trap keeps running. In bash 5.1 or newer they
  also work with `set -o posix` in `~/.bashrc`. Before, either one turned the
  bash integration off. With a DEBUG trap of your own, older bash, including
  macOS's built-in bash 3.2, still leaves the integration off, as does a
  `PS0` that cannot carry Firn's marker, because Firn would have to replace
  your trap there. If your `PS0` can no longer take the marker later in the
  session, for example after `readonly PS0=''`, commands from then on get no
  bars, and your trap stays. (#663)

- In bash, your own prompt commands in `PROMPT_COMMAND` now run as plain bash
  runs them: from the current value, outside Firn's hook, starting from the
  status of the command that finished. Before, Firn ran a copy taken when the
  shell started, from inside its own hook. That could close a `set -e` shell at
  its first prompt when a prompt command ended on a false `&&` check, run an ERR
  trap under `set -E` at every prompt, keep running a prompt command that had
  taken itself out (such as bash-preexec's installer), make `declare` in a
  prompt command local, stop `trap - DEBUG` from removing a DEBUG trap, hide
  your DEBUG trap from a tool that chains it at the first prompt (such as
  bash-preexec or atuin), and leave `PIPESTATUS` out of array elements in bash
  5.1 or newer. In bash 4.4 or newer, where Firn marks commands through `PS0`,
  nothing of Firn's runs after your prompt commands, so a DEBUG trap they arm,
  as bash-preexec's does, sees the first command too. Some limits remain. The
  first prompt command in the string, or in an array's first element, sees `$?`
  but not the whole `PIPESTATUS`. A condition or variable assignment put in
  front of the whole value applies to Firn's step rather than to your first
  prompt command. A prompt command that rewrites `PS0` drops the marker that
  gives commands their bars. Under `set -e`, prompt commands run from a saved
  copy of the value with `eval` see `$?` as 0. If `PS0` stops taking the marker
  partway through a session, commands get no bars until it can take it again.
  Where Firn marks commands with a DEBUG trap instead (bash before 4.4,
  including macOS's bash 3.2, or a `PS0` that cannot take the marker when the
  shell starts), bash-preexec misses the first command after it installs.
  Running a saved copy of the value unquoted (`$saved`) is not supported: your
  prompt commands do not run then, and with the DEBUG trap commands can lose
  their bars. `docs/shell-integration-bash.md` lists which bash setups Firn
  supports and the known differences. (#667)

- Firn's bash hooks now preserve `$_` (the previous command's last argument)
  for prompt commands and for typed commands on macOS's bash 3.2. Previously,
  those commands saw the name of a Firn function. At startup, `$_` still
  holds a value from Firn's setup until a command updates it in the current
  shell. (#693)

### Git

- Committing, pushing or pulling from the Source Control panel with the keyboard
  keeps your place. The button you pressed keeps keyboard focus when there is
  nothing left to commit, push or pull. Focus used to drop to the page as a
  whole, so the next Tab started again from the top of the window. A screen
  reader is now told when a commit has worked, and the button that publishes a
  branch is named Publish, where it used to add that there was nothing to
  push. (#746)

### Run Profiles

- The Run Profiles panel is redesigned. Each profile is a compact two-line row.
  In Project view, the heading of a workspace with profiles in the list can add
  another, and can stop everything running there, also runs the filter hides.
  While a single profile runs, its row links to the local address and port that
  its recent output names, if any; after a failure the row links to a file and
  line found there. Pipeline rows have no such links. Press `/` to filter the
  list. On a row, Up and Down move through the list, Right opens the details,
  and Enter runs, restarts or stops the profile. A screen reader hears whether
  it is running, passed, failed or stopped with its name. A single profile no
  longer shows its estimated time left, though running profiles are still sorted
  by it. (#714, #716)

- Each run profile has a detail view, opened from the arrow at the end of its
  row or with the Right arrow key. It shows the profile's configuration,
  pipeline stages, environment variants, recent output and run history. For a
  single profile it opens a comparison of the last two runs while both are still
  open in the Output panel. It can also set the profile that Cmd+R runs (Ctrl+R
  on Linux and Windows). After a failed run, Ask Golem to diagnose adds a
  question about the failure to the message box of the Golem chat open for this
  workspace, without sending it. The question can hold the profile's command,
  its working directory and its last lines of output, so check it for secrets
  before you send it. When Golem is in its own window, the whole question is
  copied to the clipboard for you to paste there. (#714, #716)

- Pipelines can be built in the run profile form. Set **Profile type** to
  Pipeline, then add, order and remove the steps; Firn runs them one after
  another. (#714, #716)

- Unpin profile removes the saved copy only when a matching detected profile can
  take its place. Changes you made to the saved copy go with it. (#716)

- Jump to failure in a run group now opens the failing file when it is not
  already open. Before, nothing happened. (#772)

- Reload in the Run Profiles panel now updates the workspace list too. When a
  project's `package.json` gained or lost a frontend framework while the folder
  was open, Reload moved its run profiles to a workspace the list did not have,
  and Workspace view showed none of them until you reopened the folder. A
  workspace added or removed on disk now also shows up in, or leaves, the list
  and Golem. Reopening the folder after its type changed keeps that workspace
  selected and the profiles you saved in it listed. (#739)

- On macOS and Linux, stopping a pipeline now works while one of its steps waits
  for an env file that is a named pipe. Stop used to wait until something wrote to
  the pipe. (#735)

### Appearance and Platform

- Panel headers share one height and a tint, with a colour for each panel. The
  Run Profiles header no longer wraps, and its Project/Workspace switch and the
  Explorer's Show hidden folders button each sit in a row under their own
  panel's header. (#652)

- The curved coloured bars down the left edge of notices and selected rows are
  gone, and so are the coloured status dots, except the one for unsaved changes
  on file tabs. Warnings, errors and run states use still icons and words, and
  selected rows use a fill. Run tabs put the state first in
  their accessible name. (#697)

- Firn carries its own typefaces, Geist and JetBrains Mono, so text looks the
  same on every platform. On Linux, button and tab labels are centred and the
  editor and terminal no longer use a Courier look-alike. (#656)

- On Linux, Firn asks for a dark title bar and no longer shows a Navigate and
  Workspace menu bar under it. Alt+Left and Alt+Right still go back and forward,
  as do Navigate Back and Navigate Forward in the command palette, and
  Ctrl+Shift+. now opens the workspace selector in the header. (#645)

- On macOS, the system no longer capitalizes or corrects provider, model, Golem
  profile and branch names, commands, paths and environment variables as you type
  them. A run profile's name and free text such as commit messages are
  unchanged. (#642)

- The Linux download now supports Ubuntu 24.04, Debian 13 and Fedora 40, or
  newer: glibc 2.39 or later, with WebKit2GTK 4.1. Ubuntu 22.04 and Debian 12
  are no longer supported. Firn's builds moved off the Ubuntu 22.04 image
  GitHub is retiring, and each Linux build now checks that it was built on
  that glibc and that the binary needs no newer one. (#527)

- Firn runs on Wails v3.1.0, a stable release of the desktop framework it is
  built on, instead of the v3.0.0-beta.16 preview. Linux keeps GTK 3 and
  WebKitGTK 4.1, so the same libraries run Firn as before. On Windows, the file
  properties of `firn.exe` show its version and product details. (#526)

### Security

- API keys added in Golem settings are stored in the system credential store
  (Keychain, Credential Manager, Secret Service) instead of `models.json`. On
  Linux without a Secret Service, Settings warns that a key will be saved in
  `models.json` before it is. A key that contains a `${NAME}` reference always
  stays in `models.json`, with any text around the reference in plain text;
  Settings warns about that too. (#435)

- Firn keeps a workspace's saved run profiles and last-run times inside the
  workspace. It refuses a `.firn` folder, a detected workspace folder, or a
  run-profile file that is a link or not a regular folder or file, and shows
  that refusal in the Run Profiles panel with Reload. A file kept in OneDrive
  counts as a regular one. It also reads and writes
  those files only up to 1 MiB. (#691)

- The git commands Firn runs for you, such as the Source Control panel's
  background status, no longer use a bare repository that git finds by
  searching up from the folder. A command run in Golem's sandbox could leave
  such a folder with settings that start a program, and Firn's git could have
  started it on your machine. Opening a bare repository as a folder now shows
  that Source Control does not use it, in place of advice to run
  `git config core.bare false`; with git 2.44 or newer, a folder named `.git`
  still gets that advice. Hooks that git runs for Firn, such as on commit or
  push, get the same setting. Git older than 2.38 does not know the setting, so
  with it Source Control turns off and names the version it found; installing
  a newer git turns it back on without restarting Firn. (#605)

- Opening a folder no longer stalls on a `package.json` or `Makefile` that is a
  named pipe or links to an endless device, and Firn no longer lists run
  profiles from one that links outside the opened folder. Links within the
  folder still work. Firn skips a manifest that leads outside, is not a regular
  file, is larger than 8 MiB or cannot be opened, and names it in the Run
  Profiles panel, where an unreadable manifest used to go unmentioned. (#735)

- The file tree and Python setup no longer wait forever on a `.gitignore` or
  Python config file that is a named pipe or links to an endless device. Firn now
  reads at most 8 MiB of those files and of env files. The file tree ignores a
  `.gitignore` that links outside the opened folder; Git does not follow such
  links either. Env files can still be links or named pipes, such as the ones
  1Password mounts. (#735)

- Every build, test, lint and release job now runs on Go 1.27.5, the `toolchain`
  line in `go.mod`, fixing six Go standard-library advisories flagged by
  `govulncheck` in Go 1.27.4 (GO-2026-7037, GO-2026-7038, GO-2026-7039,
  GO-2026-7049, GO-2026-7051, and GO-2026-7052 in `net/http`, `mime/multipart`,
  and `encoding/json`).

### Known limitations

- If a file changes outside Firn while its tab has unsaved edits, Firn does not
  say so, and its next save writes your text over the outside change (#675).
- Saving from the editor or the merge view empties the file before writing it, so
  a save that fails partway can leave the file empty or cut short. The text stays
  in the tab while it is open, but if the save made by closing the tab fails, the
  edits are lost. The editor also saves a Latin-1 file as UTF-8 (#676).
- In the merge view, choices you have made but not yet written are lost without a
  warning if you open another folder or quit Firn; the conflicted file itself is
  not changed. If writing the file fails, Firn shows the error but drops the
  choices too (#807).
- A tab that reloads after its file changed on disk keeps the old file's encoding
  and line endings for the next save, and shows a file replaced by binary data
  as editable text (#674).
- In Source Control, Unstage, Track and Untrack read a file name such as `*.txt`
  or `[a].md` as a pattern and act on every file that matches (#680).
- In the side-by-side diff of a short file, the popup for a change in the
  working-tree pane is cut off at the file's last line, so its Revert buttons
  can be out of reach (#713).
- After a run profile's Save is refused because the file changed on disk, Reload
  does not update the open form, so saving again writes the older values back
  (#678).
- Moving a run profile to another workspace can lose it if the save fails and
  putting it back fails too, and only the first error is shown (#679).
- Two copies of Firn open on one folder erase each other's last-run times (#681).
- A failed pipeline reads "exit 0" in its details, and Ask Golem to diagnose
  repeats that and leaves out the output. After you edit a profile, Ask Golem
  shows the new command with the old failure until you run it again.
- After a restart, a run profile's row does not show how its last run ended. The
  run history in its details does.
- When the type of the folder you open changes, such as when React is added to a
  Node project, reopening it takes the run profiles detected at its root out of
  the Working Set, lists the ones you pinned twice, and stops pipelines that use
  the detected ones from starting (#752).
- When restoring a workspace stalls, such as on a saved tab whose file sits on
  a stalled network or cloud mount, Firn stops saving the session's open
  tabs, cursor positions and layout, without saying so; saving a file still
  works (#393).
- When a file you edited changes on disk twice while its tab is hidden, as with
  `git stash` and then `git stash pop`, Undo in that tab can garble the line
  that changed.
- Closing a tab right after you scroll it can bring the file back at its place
  before that last scroll (#782).
- On macOS, a new file can be missing from the file tree when a program creates it
  and writes to it a moment later, until something else changes in that folder.
- When one of the file tree's root reads fails after a newer one has succeeded,
  the tree can report "Failed to refresh file tree" although it is up to date, and
  a restore can stop refreshing deeper expanded folders, which can keep stale
  contents until a file changes or the folder is collapsed and expanded again
  (#443).
- Search looks in a file that git tracks and a `.gitignore` pattern matches
  even when a `.ignore` or `.rgignore` file also excludes it (#670).
- Golem's deny floor matches paths by name, so on Windows a trailing dot or
  space, an alternate data stream suffix or a short (8.3) name, and on any
  platform a hard link, can reach a denied file (#431).
- On Linux, when Firn has found no keyring and one starts later, Golem keeps
  sending to a remote model without its stored key until you open Golem settings
  or choose Refresh there (#639).
- When another program changes the credential store, or a `models.json` appears in
  the folder Firn was started from, while Golem settings are being applied, Firn
  can use an outdated key, miss a new one or report a key cleared that is still
  stored (#633, #634, #635).
- In Golem Configuration, a staged provider addition or update marked Needs
  review cannot be re-staged as it is: reopening it leaves Done disabled, so
  Apply stays refused until the change is staged again through a temporary edit
  and a second Done, unstaged, or the draft is discarded. A staged route
  unassignment marked Needs review after its route was removed outside Firn has
  neither Done nor Unassign; to leave the route unassigned, discard the draft
  and re-stage any other changes you still want to apply (#398).
- In Golem Configuration, while one route editor is open, a second editor on a
  route sharing its model can stage a change that undoes a Think mode or
  exposure the first just staged, without the first editor's Pending line
  naming it (#342).
- In Golem Configuration, when a reload that keeps your staged changes brings in
  a provider with the same name as one you have staged, the two rows open and
  close together. Cancel or Done on either also drops what you had typed but not
  staged in the other (#653).
- Golem keeps every chat in memory until Firn quits, up to 16 MiB in all and 2
  MiB for one chat. Past either limit a turn ends with "The Golem run failed."
  and Golem does not remember it, even when its reply stays on screen. New chat
  gets past the limit for one chat, but only restarting Firn, which ends every
  chat, frees the rest.
- When a Golem reply fails after you have moved to another chat in the same
  workspace, nothing says so until you go back to that chat.
- A message queued in a Golem chat cannot be removed while its folder is closed,
  and Golem sends it when you return to that folder and workspace.
- In Golem Configuration, an embedding model that go-llm's catalog does not list
  can be added by name to a saved OpenAI-compatible provider but not chosen,
  because Firn cannot check it. Set it up in `models.json` instead.
- When Golem is collapsed, its strip shows no mark after a failed run, while the
  status bar says Attention (#749).
- Some run states look too alike: the Run button after a failed and a stopped run
  differs only by colour, a stopping run tab differs only by colour from a stopped
  one, and stopped and idle run tabs look the same (#700).
- Keyboard focus drops to the page when a Source Control row, a status bar count
  or some Golem chat controls disappear as you use them (#762), and nothing
  tells you how to leave the code editor with the keyboard: press Escape, then
  Tab (#755).
- While you edit, VoiceOver is told that every open file tab is selected.
- Applying Golem settings can add `"timeout": "0s"` to every provider in
  `models.json`. Firn still uses the default of five minutes (#641).
- Canceling a search can leave the git listing it started running for up to 15
  seconds, and in a folder where git cannot list files, each folder read and
  each search after that tries the listing again (#677, #683).
- If something replaces the folder you opened with a link, most of Firn follows
  the link without saying so (#733).
- The language server setup card's buttons and interpreter list sit inside its
  status message, so a screen reader can read them out with it (#682).
- When you open a folder inside the one already open, or the other way round, a
  click on the Python setup card during the switch can change the interpreter
  saved for the folder now open instead of the one the card shows (#638).
- Closing the last file a language server serves while Firn installs that server,
  starts the one it just installed, or restarts it after a crash or a Python
  interpreter change can leave it running with no files open. It keeps using
  memory until you open and close another file it serves, or open another folder
  (#794).
- When several projects in the folder you opened wait for the same language server
  to be installed, Firn starts it for only one of them. The others get no hover,
  completion or error checking from it until you open another file there that
  uses the same server (#794).
- After a language server crashes so often that Firn stops restarting it, the
  server does not see your edits to the files that were open, even if it starts
  again, until you close each of those tabs and open it again (#794).
- When you switch folders, a tab that Firn restores before language support is
  ready for the new folder may not be sent to its language server. If that
  happens, hover, Go to Definition, completion and the Structure outline can be
  missing or out of date in that tab, and the server does not see your edits to
  it, until you close the tab and open it again (#795).
- When several tabs that use the same language server open together, as after a
  folder switch, Firn can start a server for each of them and then stop all but
  one. In a large project, hover, completion and error checking can take several
  seconds longer to reach the other tabs (#795).
- When run profiles fail to load, Retry in the Run Profiles panel also stops the
  language servers of the files you have open. To bring hover, completion and
  error checking back, close each tab and open it again (#795).
- On Windows, the integrated terminal cannot start a shell.
- With many terminals open, the active terminal's tab can sit out of view at the
  end of the tab strip, with its close and new-terminal buttons.

## [0.16.0] - 2026-12-07

Golem Configuration opens on a Golem model card that changes the model running
Golem chat and commit messages in one step, and the Add provider form can fill
in a provider from a preset. Commit messages now go only to that model, and
chat answers and commit messages name the model Firn sent the request to. Apply checks only
Golem's model and the routes a change touches, asks Apply anyway less often,
and the Declare form can set a model's context window. The file tree and search
show dot-folders such as `.github`, with a button to hide them, and files git
tracks even when a `.gitignore` pattern matches them. Firn refuses to save over
a run-profiles file it finds changed on disk, a `models.json` Firn finds in the folder it
was started from can no longer read environment variables, and on macOS and
Linux a backslash in a file name is no longer read as a folder separator.
Terminal shells get `TERM=xterm-256color` and are hung up when closed, so they
can save their history,
open files without unsaved edits reload when git replaces them, and VoiceOver speaks messages it used
to skip and keeps focus on buttons while they work.

### Golem

- Golem chat and generated commit messages now say which model they came from.
  A chat answer ends with one quiet line naming the model and provider, such
  as "qwen3-coder via ollama", on the conversation's first finished answer and
  whenever the model, provider or endpoint differs from the previous finished
  answer's; earlier lines keep naming their own model after a settings change,
  and read the same in the undocked window. The line names the model Firn sent
  the request to. A generated commit message shows a line such as "Written by
  qwen3-coder via ollama" under it. Neither line shows the endpoint, and
  screen readers read them in place without announcing them. (#492)
- Commit messages come only from the Golem model, the model Golem chat
  answers with, read from the configuration Golem chat has loaded. When that
  model fails, generation fails with its error instead of trying the model's
  fallbacks, and Check destinations… and Apply ask about that one
  destination, never one only a fallback reaches. An edit made to the
  configuration file outside Firn reaches commit messages when it reaches
  chat: on Refresh, or when Golem Configuration opens while Golem is idle.
  Opening Golem Configuration while Golem is busy now shows the busy notice,
  and a commit message that is generating counts as busy, as a chat run does:
  until it finishes, Refresh shows the notice and Apply and Check
  destinations… are refused, so the model it sends to cannot change under it.
  A configuration with no agent model, or none at all, refuses generation with
  chat's reason. A model with no context window now generates a message
  instead of being refused (#506). Firn limits the staged diff to 48 KiB as
  encoded for the prompt, and a declared window too small for that prompt
  sends nothing and says so. Generation identifies as Firn and sends a session
  header only to opencode, as chat does. The golem command-line tool keeps its
  fallbacks. (#491, #610)

### Golem Configuration

- The Add provider form in Golem Configuration starts with a Preset field.
  Picking Command Code, OpenCode Go, OpenAI, Anthropic, llama.cpp, llama-swap,
  Ollama or LM Studio fills the provider name, API format and endpoint, marks
  each filled field "from preset" until you edit it, and says whether the
  provider needs a key, where it issues one, and what its model list shows.
  Picking a preset sends no request, and the name and key stay yours to edit.
  The Anthropic preset uses Anthropic's OpenAI compatibility layer: it needs a
  key scoped to a workspace, and has no prompt caching or thinking output.
  Gemini is listed but cannot be picked until Golem accepts its endpoint, and
  OpenRouter is listed but cannot be picked until it passes a live check with
  Golem; each says why in the list. (#322)
- Golem Configuration opens on a Golem model card, which names the model that
  runs Golem chat and commit messages and where it runs. Its Change button
  lists the models already in the configuration file, says which can run Golem
  and why the others cannot, and applies a pick in one step. Every other route
  moves into a folded Shared configuration section that keeps the routing table
  and route editor. A typed model name the list does not offer points to
  Shared configuration, whose button opens the agent route editor with that
  name in its filter. (#490)
- The Declare form in Golem Configuration has an optional Context window field;
  left blank, the model has no window. Wherever a model has none, the page says
  "Context window not set. Golem chat on this model uses an 8,192-token input
  budget." A window that differs from one the same model already has is refused
  in the form, which names the setting that holds the other size. A model
  already in the configuration file still needs a hand edit to set its window,
  and the page says so. (#506)
- The API key field in Golem Configuration says a key is saved as plain text in
  the configuration file. When that file is a `models.json` in the working
  directory, it also warns that a commit can include the key. (#322)
- Apply in Golem Configuration checks Golem's own model and only the routes a
  change alters. A route the change leaves alone no longer blocks it, even when
  that route already falls short of its use case's requirements; the route says
  so on its own row instead. The Golem model list lets you pick only models
  with the capabilities Golem needs; Apply still refuses one whose provider
  endpoint Firn cannot use. The `analysis` use case now has the same
  requirements as `chat`, so Firn checks a model for it instead of asking you
  to accept it. (#493)
- Golem Configuration asks you to mark Apply anyway only when a change can
  narrow a use case Firn has no requirements on record for: by binding it to a
  model, moving it to another model, or taking a capability or Think setting
  from it. A change that can only add, such as an extra capability, no longer
  asks. The notice says what the change takes from each route before it says
  why it asks. (#350, #337)
- In the Golem configuration view, closing the Save as profile popover while a
  save is in flight no longer drops the result. A save that fails, finds the
  name already taken, or cannot be confirmed brings the popover back with its
  message, without moving keyboard focus, and posts it to screen readers. A
  save that plainly succeeds stays closed. The overwrite step's Back is
  unavailable while its save is in flight; Escape still closes it. (#396)
- A remote destination approval now says what it covers. Approving a
  destination, in Golem Configuration or with Allow & send in the chat,
  approves every model at that provider endpoint, but the row named one model
  as if it approved only that one. Each row now says it covers every model at
  the endpoint, not just the one it names; in Golem Configuration that line
  replaces "Reached by agent", and the prompt says only the Golem model's
  destination is checked, so a destination that only other use cases use is
  not part of the approval. (#355)
- Golem Configuration's EDITING tag no longer splits across two lines in a
  narrow column; it moves to the next line whole. (#545)
- In Golem Configuration, moving a route onto a model another route already
  uses, with the capabilities that model's type gives it, no longer marks the
  other route Incompatible. Apply leaves that route's capabilities as they are,
  and now its row, its route editor and the editor's model list show them too.
  A route whose capabilities Apply does change, such as one left without the
  capability list it ran on when another route moves away, is marked
  Incompatible before Apply instead of only being refused by it. (#512)

### Workspace

- The file tree and search show folders whose names start with a dot, such as
  `.github`, except `.git`, `.hg` and `.svn`, and search also looks in files
  whose names start with a dot, such as `.env`. The Show hidden folders button
  at the top of the file explorer, drawn as a folder with a dot, or the
  Explorer: Toggle Hidden Folders command hides those folders again, search
  follows it, and Firn remembers the choice. A folder that changed while it
  was out of view, under a collapsed folder or in a Workspace View, no longer
  shows its old contents when it comes back into view. (#450)
- The file tree and search show files git tracks even when a `.gitignore`
  pattern matches them, as git does: a committed file stays visible, and an
  ignored folder that holds committed files shows just those files. The tree
  catches up when a file is committed or removed from git, including by a
  command run in Firn's terminal. A folder outside a git repository, or one
  git cannot list, such as a repository owned by another user, is unchanged.
  (#536, #602, #669)
- The file tree and the Git panel now catch up when a command run in Firn's
  terminal changes only what git tracks, such as `git rm --cached`, a commit or
  a branch switch, in zsh and bash. Before, they waited until a file changed
  or the Firn window lost and regained focus. (#602)
- A folder that disappeared from the file tree while expanded, and then came
  back, showed as expanded but empty until it was collapsed and expanded again.
  It now shows its contents. (#602)
- On macOS and Linux, Firn keeps a backslash in a file or folder name as part
  of the name. It used to read it as a folder separator, so `a\b/x.ts` and
  `a/b/x.ts` were one file to open tabs, saving, merge sessions and language
  servers, and Resolve on a conflict in one could save the other's unsaved
  edits over it and mark them saved, so closing the tab lost them. A backslash
  still separates folders on Windows and in a Windows-style path on any system.
  (#510)
- An open file with no unsaved edits reloads when git (restore, checkout,
  stash, a branch switch) or an editor's atomic save replaces it on disk. It
  used to keep showing the old contents. A tab with unsaved edits is still
  never overwritten. (#563)
- Firn watches a workspace whose root is a symlink to a directory, and reports
  changes under the path it was opened with. It used to watch nothing there, so
  the file tree and open tabs missed changes made outside Firn. Symlinks to
  folders inside the workspace are still not followed. Windows junctions have
  not been tested. (#564)
- Open Folder's folder picker, and the run-profile form's Browse button, open
  attached to the Firn window, as a sheet on macOS, so the picker stays with
  the window when you switch to another app and back. It used to open on its
  own, apart from any window. (#608)

### Terminal

- In a Firn opened from Finder, the Dock or `open`, Backspace in the integrated
  terminal erases a character instead of printing a space. Firn now starts
  every shell with `TERM=xterm-256color`, so `clear`, colors and arrow-key
  history also work however Firn was opened. Earlier releases passed on only
  the `TERM` Firn itself was started with, and an app opened from Finder has
  none. (#556)
- Closing an integrated terminal hangs up its shell at once, so the shell runs
  its exit steps and saves its history. Firn used to wait 3 seconds and
  force-kill it. A shell that does not exit, or a terminal Firn could not set
  up to hang up this way, is still force-killed after 3 seconds. (#558)
- When zsh's startup files put its history file in zsh's settings folder, as
  stock macOS does, a Firn terminal now keeps history where other terminals do,
  `~/.zsh_history` or the same name under your own `ZDOTDIR`, instead of in
  Firn's cache folder. A `HISTFILE` set in your `.zshrc` still wins. History
  already in the cache folder stays there. (#560)
- The integrated terminal's command markers sit in the margin left of the text
  instead of covering a line's first character. The selection highlight no
  longer sits a character left of the selected text, and the bottom row is no
  longer cut off, so some panel heights show one row fewer. In the normal
  screen, the mouse wheel no longer scrolls the terminal over the empty part of
  that margin or the strip above the first line; over the text or a marker it
  scrolls as before, and full-screen programs still receive it. (#572)

### Git

- When a commit message cannot be generated because the Golem model's remote
  destination is not approved, the Git panel now says to choose Check
  destinations… in Golem: Configuration, which opens from the command palette.
  It named an Approve missing destinations control, which v0.13.0 renamed.
  When a staged diff is too large for the model's context window, the message
  now says to set a larger context_window in the configuration file, as Golem
  Configuration does, and then choose Refresh there, instead of sending you to
  that page to change it, which it cannot do. Neither message ends with
  internal error text such as "provider: destination denied" any more. (#598)
- On macOS and Linux, commit message generation and the Git panel work in a
  repository whose folder name ends in a space, such as `project `. Firn used
  to drop the space from the repository's path and look in a folder that does
  not exist, so Generate failed, and so did staging, unstaging and tracking
  files, staging a hunk, diffs and the merge view. Generation broke in 0.15.0;
  the rest was broken before. (#511)
- With a subfolder of a repository open, the Git panel lists a staged file
  outside that folder under "Outside the open folder" when Generate withholds
  it from the AI, apart from the files under "Denied by Golem's file access
  rules". It used to say Golem's file access rules withheld it, as though an
  ordinary source file were protected. Such a file is still withheld, and when
  it is the only one staged no request is sent. A `.env`, key or credentials
  file outside the folder stays under the rules. (#513)

### Run Profiles

- Firn no longer overwrites `.firn/run-profiles.json` when it changed on disk
  since Firn read it, such as after a branch checkout, or
  `.firn/run-recency.json` when it could not be read. It refuses the change,
  leaves the file alone and shows a notice in the Run Profiles panel, which
  VoiceOver reads, with a Reload button. The comparison is exact, so a rewrite
  that only changes line endings also asks for a Reload. Save keeps keyboard
  focus while it saves. (#397, #442)

### Accessibility

- The Golem chat's spoken summary reads only the latest run's error. It used to
  read an earlier run's error again after a later run answered, and stayed
  silent when a second run failed with the same words. (#395)
- The destination approval prompt in Golem Configuration is announced once
  when it opens. Its ticking "expires in" countdown sat inside the prompt's
  alert region, so the app reported the whole prompt as changed every second
  and VoiceOver could read it again and again while it stood. The countdown
  still ticks in the same corner, and the prompt still says once when it
  expires. (#591)
- Keyboard focus stays in the run-profile form's delete row: Delete profile
  moves it to Confirm delete, and Cancel or a refused delete moves it back to
  Delete profile. It used to drop to the page body. (#547)
- When the run-profile form closes, by Save, a delete, Cancel or Back, keyboard
  focus that would have dropped to the page body moves to the Run Profiles
  panel's New profile button. (#552)
- VoiceOver speaks status and error messages it used to skip because they
  appeared with their text already in place, among them a failed push, the Git
  panel's error strip and conflict banner, the merge view's notices and its
  line naming the next file to resolve, the command palette's "No commands
  found", search's progress, a bad pattern and a missing ripgrep, a missing
  workspace folder, language server setup, the run-profile form's workspace
  warnings, run output's partial-log and load errors, the undocked Golem
  window's connection errors, and Golem Configuration's approval prompt and its
  conflict, profile and provider errors. (#550)
- Buttons that stay busy while they work keep keyboard focus, or move it to the
  next place to work, instead of dropping it to the page, among them Push,
  Pull, Commit and Generate, also once the commit message arrives (#515); the
  Git panel's Refresh and a row's Track or Untrack; the merge view's Reload,
  and Write & stage, which moves on to the next file's merge result; Golem
  Configuration's Refresh, Check destinations… and an approval prompt's Cancel
  and Approve; Send in the Golem panel and the undocked Golem window; and Retry
  on a saved run whose output could not be loaded. (#550)
- When the file at the file tree's active row is deleted or renamed outside the
  tree while the tree has keyboard focus, the tree keeps its scroll position
  and focus moves to the nearest row: the one that took the removed row's
  place, or the one above it at the end of the list. The next arrow key scrolls
  the focused row into view. The tree used to jump to its top with focus on the
  root row. (#521)
- When a failed folder read replaced the file tree with its error, a refresh
  that brings the tree back unchanged returns keyboard focus to the tree's
  active row. Focus used to stay on the page, so arrow keys did nothing until a
  click or Tab, and a later refresh that added a file above that row could pull
  focus back into the tree. (#522)

### Security

- A `models.json` in the folder Firn was started from can no longer read
  environment variables. Firn checks that folder before your own
  configuration, so a Firn started from a terminal inside a cloned repository
  used the repository's `models.json`, and a `${NAME}` API key there could send
  any variable in Firn's environment, such as another service's token, to the
  endpoint the file names; a loopback endpoint needs no approval. Golem chat,
  Golem Configuration and commit message generation now refuse such a file,
  say that it cannot use `${NAME}` keys, and send nothing, and it cannot be
  saved as a profile. Literal keys in that file keep working, as do `${NAME}` keys in your user
  configuration. To use the file as it is, set `GO_LLM_CONFIG` to its path. A
  Firn opened from Finder or the Dock starts in `/` and was not exposed. (#524)
- Firn now saves `.firn/run-profiles.json` and `.firn/run-recency.json` through
  a temporary file with a random name before moving it into place, instead of a
  fixed name that a repository could already have in its `.firn` folder.
  Releases since v0.9.0 used the fixed name.

### Known limitations

- In a terminal session, Tab and Shift+Tab go to the shell, so only shortcuts
  such as Cmd+Shift+P on macOS or Ctrl+Shift+P on Linux move focus out; the terminal input does not
  name its session, and tabbing out of the session menu can drop focus to the
  page (#429).
- Golem's deny floor matches paths by name, so on Windows a trailing dot or
  space, an alternate data stream suffix or a short (8.3) name, and on any
  platform a hard link, can reach a denied file (#431).
- When one of the file tree's root reads fails after a newer one has
  succeeded, the tree reports "Failed to refresh file tree" and a restore
  stops refreshing deeper expanded folders, which can keep stale contents
  until a file changes or the folder is collapsed and expanded again (#443).
- A run ended by quitting Firn or switching workspaces can leave its profile
  showing the "just ran" chip while the expanded panel says "Never run", when
  the profile has no saved run history and was the last one started within
  five minutes (#283).
- In Golem Configuration, while one route editor is open, a second editor on a
  route sharing its model can stage a change that undoes a Think mode or
  exposure the first just staged, without the first editor's Pending line
  naming it (#342).
- Opened from Finder or the Dock, Firn and everything it starts get the
  system's minimal `PATH` and no locale, so a run profile that calls a tool found
  only through your login shell's `PATH`, such as `npm` or `go`, fails, and the terminal
  garbles non-ASCII typing; starting Firn from a terminal avoids both. Long
  non-ASCII terminal output can also show replacement characters where a read
  splits a character (#562).
- When restoring a workspace stalls, such as on a saved tab whose file sits on
  a stalled network or cloud mount, Firn stops saving the session's open
  tabs, cursor positions and layout, without saying so; saving a file still
  works (#393).
- In Golem Configuration, a staged provider addition or update marked Needs review
  cannot be re-staged as it is: reopening it leaves Done disabled, so Apply stays refused
  until the change is staged again through a temporary edit and a second Done,
  unstaged, or the draft is discarded. A staged route unassignment marked
  Needs review after its route was removed outside Firn has neither Done nor
  Unassign; to leave the route unassigned, discard the draft and re-stage any
  other changes you still want to apply (#398).
- Firn's own git commands let git discover a bare repository on its own, so git
  run in a folder that is, or sits inside, a crafted bare repository can start a
  program that repository's configuration names (#605).
- Search looks in a file that git tracks and a `.gitignore` pattern matches
  even when a `.ignore` or `.rgignore` file also excludes it (#670).
- After you open another folder or switch workspaces, Golem chat can stay on an
  earlier workspace's conversation, which shows "This workspace is no longer
  open." and cannot send. The buttons above the chat name only the workspace,
  so every whole-folder conversation reads "Project"; select them in turn until
  the notice clears (#684).

## [0.15.0] - 2026-11-14

In Golem Configuration, the route editor no longer refuses the model a route
already uses, a refusal names the use case that fails instead of a role, and
narrowing a model's capabilities for one route while another route moves off it
applies in one step. Commit message generation follows Golem's file access
rules, so a staged `.env` or credentials file stays out of the request, works
with OpenCode Go, and shows its progress in the Git panel. Golem runs on go-llm
v0.5.0 and dials loopback for a `localhost` chat endpoint. VoiceOver speaks a
successful Apply and reads each file tree row's name, level and state. The file
tree reads paths in the project folder's own syntax and no longer selects a
row's text on double-click, clicking a file tab focuses the editor, the diff
view keeps its horizontal scrollbars in sight, and the welcome screen's shortcut
hints match the keys. Building Firn needs Go 1.27 or later, and release
binaries are built with Go 1.27.4.

### Golem

- Golem runs on go-llm v0.5.0, and building Firn needs Go 1.27 or later: the
  module's `go` line moves from 1.25.0 to 1.27.0, which go-llm v0.5.0 requires.
  Through go-llm, Golem's `search` tool skips credential files such as `.env`,
  `.netrc` and anything under `.ssh` or `.aws`, and Golem chat installs
  go-llm's default tool guards, so `read_file` refuses those files before
  Firn's own deny rules run and the refused read shows no tool row in the
  chat. A run that stops at a cap now says why without a count of its tool
  calls ("Golem stopped: too many tool calls failed."), since a refused call
  has no row to count. Commit message generation dials 127.0.0.1, then ::1,
  for a `localhost` endpoint, so a hosts-file entry can no longer redirect it;
  and on macOS and Linux a workspace read fails with `path
  changed during access` when the path it was allowed no longer reaches the
  same file.
  The `go` line also gives Firn Go 1.27's default runtime settings in place of
  the 1.25 compatibility ones. One users may notice: when Firn is started with
  `SSL_CERT_FILE` or `SSL_CERT_DIR` set, for example from a terminal, those
  files now replace the system certificate store on macOS and Windows for
  Firn's own HTTPS requests. (#418)
- Golem chat dials 127.0.0.1, then ::1, for a `localhost` provider endpoint
  instead of asking the operating system to resolve the name, so a hosts-file
  entry can no longer redirect a local chat destination, nor, for an
  openai-compat provider, the API key sent with it. Commit message generation
  has dialed this way since #418 through go-llm's destination guard; chat
  builds its own transport, which now applies the same rule. Any other host
  keeps the ordinary dial. (#427)

### Golem Configuration

- The route editor in Golem Configuration no longer refuses the model a route
  already uses. Opening a route showed a red "does not declare tool_call"
  notice and disabled the assigned model's card whenever another use case
  reached that model through a fallback chain (the v0.14.0 release-candidate
  smoke: editing `analysis` on `opencode/deepseek-v4-pro`, which `agent`
  reaches through `cloud-coder`'s fallback to `cloud-pro`), because keeping
  the model was checked as a change to every route on it. Keeping the model
  with the capabilities and Think mode it has now changes nothing and is
  checked as nothing: the editor opens clean, the assigned model can be picked
  again and leaves nothing to apply, and an explicit capability list the
  configuration already holds is kept. Unticking a capability the model
  declares is still refused when a route reaching the model through a chain
  needs it, and the notice now names that route and the chain ("agent (via
  cloud-coder → cloud-pro) needs tool_call"). Moving a route onto another
  model with the capabilities that model's type already implies no longer
  sends a redundant capability override, which was what widened Golem's
  eligibility check to the model's other routes; a route already on that
  model carrying the same implied set as an explicit list (what every earlier
  Firn wrote on every move) does not bring that check back either, and such a
  route can still be removed later. A different exposure, or a route there
  holding a different list, is still an explicit override and is checked as
  one. (#311)
- A refusal from Golem's eligibility check now names the use case whose
  requirement fails ("use case embedding"), on that use case's row, instead
  of a role name no row carries (`embed-m`, or a generated `analysis-m`).
  Firn checks the same roles and capabilities Golem does before each change
  is applied, so the refusal arrives with the use case as its subject. (#338)
- The route editor in Golem Configuration now refuses, before Apply, a route
  joining a model whose capabilities another route already fixes explicitly
  when the exposure ticked here differs from that set. Golem rejected such a
  change at Apply as "Models sharing a provider/model selector disagree."
  with nothing in the editor to say why. The editor now shows the same kind of
  blocking notice it shows for a conflicting Think mode, naming the routes
  that hold the set, and Done is refused until the exposure matches or
  another model is picked. A model whose capabilities are only derived from
  its type locks nothing, and keeping a route's own model is never held to
  its own set. A route whose explicit set leaves the model, or is rewritten
  by a retarget that keeps the same provider/model but changes its model
  facts, stops locking it only when that change runs before every other
  change to the model in the same Apply; otherwise the notice still names
  the route or role that holds the lock. The settings projection names each
  role's explicit override for this (`capabilityOverride`). (#335)
- Golem Configuration accepts narrowing a model's capabilities for one route
  while another route on the same role moves to a different model, in one
  Apply. Keeping `chat` on a shared model without tool_call while `agent`
  moves off it was refused twice over: the route editor would not stage it,
  saying agent needs tool_call, and Apply refused it for agent as well, though
  agent's new model has tool_call and every requirement holds once the change
  is applied. Apply now binds a moved route to the role it creates for
  it before any capability override runs, and the editor checks the override
  against the routes that stay on the model, which are still checked and
  named. Apply runs route changes in use-case name order, and the editor now
  follows that order for a route joining a model too: a route leaving the
  model before the join runs no longer counts against it, and one leaving
  only after still does, as Apply already held it to. (#474)
- The route editor's notice in Golem Configuration about the chosen model
  names only the routes the edit changes, and says how each reaches the model
  ("agent also uses gpt-5, and planning falls back to it"). It listed every
  route Golem checks the edit against, so picking a model with the
  capabilities its routes already had said its abilities change for them too,
  and a route that keeps its own model and only falls back to the chosen one
  read as both keeping and changing the model. That sentence now appears only
  once the edit changes something for another route or role, measured from
  what the draft already shows, so a route already staged onto the model with
  the same values is not named again. Moving a route onto a model with the
  capabilities its type implies, which writes no capability list there, also
  no longer marks that model's other routes and defined roles Modified when
  they derive a different set from their own type. (#307)
- The route editor in Golem Configuration names the defined models an edit
  rewrites. Changing the capabilities or Think mode of the model a route
  already uses reaches every role defined on that model, including roles no
  use case routes to, and those roles showed as Modified in the Defined models
  list only after Done. The editor's notice now names them beforehand
  ("gemma4:31b is also defined as critic and judge"), the same roles the list
  marks. (#349)

### Workspace

- Double-clicking a file tree row opens the file or toggles the folder without
  highlighting the row's name, and dragging across rows no longer selects
  their text. The rows never turned text selection off, so a double-click also
  selected the word under the pointer, which read as an editable name Firn
  does not have. (#462)
- Clicking a file tab focuses the editor so typing reaches the selected file,
  including when clicking the current tab or returning from another editor
  surface. Keyboard tab navigation keeps focus in the tab strip. (#505)
- The file tree and Workspace Views now place a path under the project folder
  in that folder's own path syntax: a backslash separates folders only in a
  Windows project, and a drive root keeps its slash. With a Windows drive root
  (`C:\`) open as the project, every file under it counted as outside the
  project, so the tree never revealed the active file, showed its expanded
  folders, applied its saved snapshot or loaded a Workspace View under it, no
  file mapped to a Workspace View, and reselecting the project as `c:/`
  reopened it in full instead of refreshing the tree. On macOS and Linux, where
  a backslash is an ordinary filename character, a folder named `a\b` was read
  as `a/b`: revealing `a\b/readme.txt` in the tree showed "Failed to load a",
  a folder `a/b` elsewhere in the tree could take `a\b`'s listing or keep `a\b`
  from being read, a project in `a\b` accepted the saved tree snapshot of the
  folder `a/b`, and a project whose own folder name held a backslash could not
  reveal the active file or show its expanded folders. (#447)
- The welcome screen's shortcut hints now match what the keys do. It listed
  Cmd+K for a Quick Search that Firn does not have, so pressing it did
  nothing, and called Cmd+O Open File, though Cmd+O opens a folder. It now
  lists Open Folder (Cmd+O), Command Palette (Cmd+Shift+P) and Search in
  Workspace (Cmd+Shift+F), each Ctrl on Windows and Linux. (#454)

### Git

- Commit message generation works with OpenCode Go, which refuses a request
  without a session header. Each generation sends a new random session ID that
  is kept in memory, is never reused and carries no repository or user
  identity. Unlike chat, which sends a session header only to opencode,
  generation sends it to every OpenAI-compatible endpoint it contacts. When
  every configured model is refused for context, the error now says the context
  is unknown or too small and names `context_window`. A model with no known
  context is still refused (#506). (#505)
- The Git panel shows that a message is being generated. The Generate button
  reads "Generating…", screen readers hear "Generating commit message…", and
  the message box is read-only until generation ends. The commit controls wrap
  in a narrow sidebar, where the Commit button used to clip. (#505)
- A side of the side-by-side diff whose lines are wider than it now shows its
  horizontal scrollbar at the bottom of the diff view. The scrollbar used to
  sit below the file's last line, out of sight on any file taller than the
  view, so a long line could only be scrolled into view with a sideways
  trackpad swipe or Shift+wheel. Each side's scrollbar follows the column
  divider and appears only while that side overflows. Long lines still do not
  wrap, which keeps the two sides aligned. (#448)

### Accessibility

- Golem route refusals keep keyboard focus on Done and are announced on every
  press, so a keyboard or VoiceOver user can press Done again and hear the
  error again. An identical refusal is spoken again after about 400ms, while
  the visible refusal stays in place. (#311, #338, #505)
- VoiceOver speaks the result of a successful Apply in Golem Configuration,
  including a second Apply with the same result. Success removes the Apply bar,
  which used to drop keyboard focus and the announcement with it. Focus now
  moves to the Source picker, or to the heading while that picker is disabled,
  unless you have already moved elsewhere, and the result is announced after
  that. (#505)
- The file tree moves keyboard focus to each row, with one Tab stop for the
  whole tree, and VoiceOver reads each row's name, level and expanded or
  collapsed state. (#505)

### Security

- Commit message generation follows Golem's file access rules. A staged file
  those rules deny, such as a `.env`, a key or credentials file, or a path an
  `ai-kit.yaml` protects, is withheld from the request by name and content, and
  the message is written from the rest of the staged changes. A rename or copy
  of a protected file counts as protected. The Git panel lists the withheld
  files under the message box, on this machine only, so you know the message
  may not mention them. When every staged file is withheld, no request is sent
  and the draft in the message box is kept. With a subfolder of a repository
  open, staged files outside that folder are withheld too. When too many files
  changed for Git to pair renames and copies, no request is sent and the error
  asks you to write the message by hand, because those pairs could not be
  checked against the rules. (#384)
- Release binaries are built with Go 1.27.4, the `toolchain` line in
  `go.mod`. It fixes GO-2026-6859 in `net/http`: an HTTP/1 server using
  `MaxBytesReader` or `MaxBytesHandler` can crash when a request body passes
  the limit while its handler, reading that body, writes response headers on
  another goroutine. Under Go 1.27.3, `govulncheck` finds the affected
  `net/http` code in Firn's release build and traces calls into it from
  Firn's source. (#565)

### Known limitations

- The run-profile store writes its profiles without checking whether
  `.firn/run-profiles.json` changed on disk, so a branch checkout or merge that
  rewrites the file is overwritten by the next Save, Pin, Adopt or Delete. The
  lost version can be recovered from Git (#397).
- In the Golem configuration view, closing the Save as profile popover while a
  save is in flight drops its result, failures included, so a failed save can
  look like it succeeded (#396).
- The Golem chat's live region reads the newest error in the whole transcript,
  so it can re-announce an earlier run's error after a later run answers, and
  it skips a repeated one (#395).
- In a terminal session, Tab and Shift+Tab go to the shell, so only Cmd
  shortcuts such as Cmd+Shift+P move focus out; the terminal input does not
  name its session, and tabbing out of the session menu can drop focus to the
  page (#429).
- The destination approval row names one model, but an approval covers every
  model on that endpoint, and it reads `Reached by agent` without saying when
  the endpoint is reached only through the agent's fallbacks (#355).
- Golem's deny floor matches paths by name, so on Windows a trailing dot or
  space, an alternate data stream suffix or a short (8.3) name, and on any
  platform a hard link, can reach a denied file (#431).
- When `.firn/run-recency.json` cannot be read, the next run rewrites it from
  memory, so every other profile's last-run time is lost, and Reload only
  clears the warning (#442).
- When one of the file tree's root reads fails after a newer one has
  succeeded, the tree reports "Failed to refresh file tree" and a restore
  stops refreshing deeper expanded folders, which can keep stale contents
  until a file changes or the folder is collapsed and expanded again (#443).
- A run ended by quitting Firn or switching workspaces leaves its profile
  showing the "just ran" chip while the expanded panel says "Never run"
  (#283).
- In Golem Configuration, while one route editor is open, a second editor on a
  route sharing its model can stage a change that undoes a Think mode or
  exposure the first just staged, without the first editor's Pending line
  naming it (#342).
- Commit message generation refuses a model whose context window is unknown,
  though Golem chat accepts the same model. The error names the cause; set
  `context_window` for the agent model and its fallbacks, using a value verified
  with the provider (#506).
- On macOS and Linux, a folder named `a\b` and a folder `a/b` holding a file of
  the same name count as one open file when Resolve saves first: pressing
  Resolve on a conflicted `a\b/x.ts` while `a/b/x.ts` has unsaved edits writes
  those edits over the conflicted file and marks `a/b/x.ts` saved, so closing
  its tab loses them (#510).
- Commit message generation fails in a repository whose folder name ends in a
  space, because Firn trims the space from the path (#511).
- In Golem Configuration, a route that joins a shared model and declares a
  different type for it can make an unchanged route on that model read
  Incompatible, and that route's editor say its model does not declare a
  capability the route needs, though the staged change does not remove it
  (#512).
- With a subfolder of a repository open, the Git panel says Golem's file access
  rules withheld a staged file that is only outside that folder (#513).
- Generating a commit message drops keyboard focus to the page, so a keyboard
  or VoiceOver user loses their place in Source Control (#515).
- When the file at the file tree's active row is deleted or renamed from outside
  the tree while the tree holds keyboard focus, the tree jumps to its top and
  focus moves to its root row (#521).
- After a failed directory read replaces the file tree with its error, a refresh
  that restores the same contents leaves keyboard focus on the page until a
  click or Tab (#522).

## [0.14.0] - 2026-10-25

Defect release. Golem moves to go-llm v0.3.0, which marks tool results as
untrusted data, and New chat now also clears the conversation the model sees.
It fixes a terminal that lost its scrollback when the bottom panel collapsed,
Cmd+[ and Cmd+] in the editor, an editor tab strip that hid tabs without saying
so, a file tree that missed changes made while a project was closed, workspace
session saves that could land out of order or erase the Python interpreter
override, and a Run Profiles panel that said nothing when its file could not be
loaded. Golem configuration notices now reach screen readers, Golem refuses a
wider set of credential files, Firn declares macOS 14 as its floor, and release
binaries are built with Go 1.27.3.

### Golem

- Golem runs on go-llm v0.3.0. Tool results now reach the model inside a fenced
  block marked as untrusted data, and every run appends a short tool trust
  contract to the system prompt, so text a tool returns from a file is marked as
  data rather than instructions. (#306)
- Golem chat's requests to OpenAI-compatible endpoints identify themselves as
  `Firn/<version>`; commit-message generation keeps go-llm's default. opencode
  (`https://opencode.ai`) now receives the `x-opencode-session` header it uses
  for routing and prompt caching, carrying an opaque value per conversation
  that changes on New chat and when Firn restarts and cannot be traced back to
  the repository path. Every other OpenAI-compatible endpoint, local or remote,
  receives no session header. (#306)
- New chat in the Golem panel now also clears the conversation Firn keeps for
  the model, docked or undocked. Before, it cleared only the view: the next turn
  still sent the cleared prompts and answers to the model, and a long session
  eventually passed the conversation size limit, after which most turns failed
  until Firn restarted. New chat now recovers from that state. It is unavailable
  while a reply is running, and if the reset is refused the conversation and the
  draft stay as they were. Queue editing is disabled while the reset is pending,
  so newly entered text cannot be erased by its completion. New chat on a
  conversation from a workspace that is no longer open is refused until the
  workspace is open again. (#361)
- A Golem conversation cleared by New chat can no longer be overwritten by a
  save that began before the reset. The session store now keeps each
  conversation's highest revision across the reset and recreates the
  conversation above it, so the stale save is refused as a conflict instead of
  replacing the new conversation, as go-llm v0.5.0's session store contract
  requires; Firn still runs go-llm v0.3.0. (#418)

### Editor

- Cmd+[ and Cmd+] in the editor now go back and forward through
  go-to-definition history on macOS, as Alt+Left and Alt+Right now do on
  Windows and Linux. The editor's own bindings for the same keys ran first, so
  in an editable file the keys dedented and indented, or moved the cursor over
  the previous or next syntax element, instead of navigating. With no history
  in that direction they still do. (#279)
- When the editor's tabs no longer fit the panel, a scroll button now appears
  at each edge that hides tabs and disappears once that side is fully
  scrolled, so every open tab can be reached with a mouse alone. Before, the
  strip scrolled only by a sideways trackpad swipe or Shift+wheel, with nothing
  on screen to say tabs were hidden. Activating any tab, from a click, the
  explorer, a search result, the command palette, the keyboard or the Git panel,
  now scrolls it fully into view, not just the Golem Configuration tab. A tab
  cut off at the edge no longer shows half of its close button, which read as
  a `>` scroll arrow but closed the tab. (#406)

### Terminal

- Collapsing the bottom panel no longer clears the terminal. Each session's
  scrollback, scroll position and shell-integration markers are kept while the
  panel is collapsed, output printed meanwhile appears on expand, and the
  terminal is released only when its session is closed. A session hidden behind
  another tab or panel is no longer resized to a few columns, which had made the
  shell reflow and redraw its prompt. (#275)
- A terminal session opened with + or from the empty terminal panel now takes
  keyboard focus, so typing reaches its shell without clicking into it first.
  Switching session tabs, re-expanding the bottom panel, and moving focus,
  switching apps, or collapsing the panel while the shell starts leave focus
  where it was. (#276)

### Workspace

- The file tree now matches the disk when a project is opened. A directory
  created while the project was closed was missing until a later filesystem
  event; the saved explorer snapshot could be painted over the fresh root
  read, and subtrees it carried counted as already loaded. Opening re-reads
  the root and every expanded directory, treats the rest of the snapshot as
  stale until expanded, and reselecting the already-open project does the same
  tree-only refresh, including retrying a failed Workspace View root. Tree
  reconciliation preserves literal backslashes in macOS/Linux directory names.
  (#256)
- Workspace session saves that queued behind one still in progress were sent
  together and could land in any order, so an older snapshot of the session
  (open tabs, cursors, layout) could overwrite a newer one, most likely after
  switching quickly between workspaces. Saves now go out one at a time, in the
  order they were made, and changing the Python interpreter updates the saved
  session in one step instead of writing back the copy it read a moment
  earlier. (#401)
- The Python interpreter chosen for a workspace now survives a restart. Every
  workspace session save (after an edit, on blur, hide or quit) rewrote the
  saved state without it, so the next start fell back to the detected
  interpreter. This affected every release since the interpreter picker shipped
  in v0.9.0. (#392)

### Git

- On Windows, Firn's Git commands now drop the Git variables that redirect a
  command to another repository (`GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`
  and the rest of Git's repository-local set) whatever their letter case.
  Windows treats environment names case-insensitively, so a `git_dir`
  inherited from the environment Firn was started in reached Git as
  `GIT_DIR`. On macOS and Linux a lowercase `git_dir` is a different variable
  and still passes through. (#369)

### Run Profiles

- The Run Profiles panel now shows a notice when `.firn/run-profiles.json` could
  not be loaded, naming the file, the reason and the remedy, with a Reload
  action. The same notice reports a migrated profiles file that could not be
  written back and a run-recency sidecar (`.firn/run-recency.json`) that could
  not be read or migrated. Reload re-reads the saved profiles in place, leaving
  running profiles and language servers untouched, and once the file loads it
  lifts the refusal of run profile changes from #359 without a restart or
  reopening the folder. The refusal's remedy now names that Reload instead of a
  restart. The Retry button shown when the panel cannot load run profiles is now
  sized to its label instead of clipped. (#366, #367)

### Accessibility

- Screen readers now announce the Golem configuration notices: the result of
  Apply, Confirm and Cancel, the answer to Check destinations, and the busy
  notice after Refresh. Each notice appeared together with its own status
  region, which assistive technology does not reliably announce. Each is now
  announced as its result lands, through one region that is always present, so
  a result that repeats the one before it, such as Busy after Retry or after a
  second Refresh, is announced again, and a notice that only stays on screen is
  not. The model filter's match count is announced just after the route editor
  opens and whenever it changes. (#314)

### Platform

- Firn declares macOS 14 (Sonoma) as its floor. Both Info.plists, the darwin
  deployment target and C compiler minimum, and the README's install section now
  say 14, and tests keep them in lockstep, including after build-asset
  regeneration. The 12.0 that v0.13.0 declared was below what the frontend
  needs: `<dialog>` arrived in Safari 15.4, container queries and subgrid in 16,
  `color-mix()` in 16.2 and regex lookbehind in 16.4, while Sonoma's system
  WebKit is Safari 17. The frontend build keeps Vite's default Safari 16 target,
  which stays below the floor. Ventura left Apple's security-update window in
  September 2025. (#316)

### Security

- Golem's file tools now refuse more credential files by path: `.netrc`,
  `_netrc`, `.npmrc` and `.pypirc` at any depth, anything under a `.ssh`,
  `.gnupg`, `.aws` or `.kube` directory (the set go-llm v0.5.0 refuses, which
  Firn, still on go-llm v0.3.0, now carries in its own floor),
  `.docker/config.json`, and Terraform state (`*.tfstate`, `*.tfstate.backup`).
  Firn's deny floor already covered `.env` files, private key file names and
  names containing `credential` or `secret`, but not these, so a chat run could
  open a project's `.npmrc` auth token or an `.aws/config` session token with
  `read_file` and send it to the configured model. `read_file` now refuses them,
  listings and globs leave them out, and search skips them, as for the rest of
  the floor; a repository's `ai-kit.yaml` cannot re-allow them. Floor checks
  also cover equivalent Unicode filenames on macOS filesystems, without changing
  manifest glob matching. (#430)

### Build and CI

- Every build, test, lint and release job now runs on Go 1.27.3, the
  `toolchain` line in `go.mod`. Go 1.25 left security support when Go 1.27
  shipped, and `govulncheck` reports ten standard-library vulnerabilities in
  the go1.25.14 release binaries (net/http, net/textproto, crypto/tls) that are
  fixed only from go1.26.9 on. The module's `go 1.25.0` language version is
  unchanged. golangci-lint moves from v2.11.4 to v2.14.0 in CI, the first
  release that reads the export data Go 1.27.2 emits, and the build Taskfiles'
  hint for obfuscated builds names garble v0.18.0, the release built for Go
  1.27. The generated TypeScript bindings now type `json.RawMessage` through
  the `encoding/json/jsontext` package Go 1.27 introduces; the shape is still
  `any`. (#373) Go 1.27.3 also fixes GO-2026-6809 in `crypto/x509`,
  distrusting compromised intermediate certificates.
- CI runs `govulncheck` on a Linux build of the app made with the release build
  tags: daily, on pushes to `develop`, and on pull requests that change Go
  code, `go.mod` or `go.sum`. It reports known
  vulnerabilities in the Go standard library or a dependency whose code is
  linked into the app. It scans the build rather than the source because Wails
  calls bound methods through reflection, which a source scan cannot follow, so
  code reached only through a binding, such as the LSP server download, would
  go unscanned. Nothing ran it before, which is why it went unnoticed that
  v0.12.0 was built with go1.25.0 rather than a patched 1.25 release (#372). It
  is not a required check. (#376)
- Every `wails3 task` call that needed the frontend's dependencies ran
  `npm ci` again, because the install step never recognised an install that
  had already happened. `wails3 dev` runs the dev server and the build as
  separate processes, so both reinstalled at once, each deleting
  `node_modules` under the other, and the run could fail with a corrupted
  install. The step now skips while its last successful `npm ci` is newer than
  both `package.json` and `package-lock.json` and ran on the same OS and CPU
  architecture, so `wails3 dev` installs once and local builds stop
  reinstalling on every run. (#414)

### Known limitations

- Commit message generation sends the staged diff (up to 48 KiB) to the model
  without the deny rules Golem chat applies, so the content of a staged `.env`,
  key or credentials file can reach the prompt, and can leave the machine when
  the request goes to an approved remote destination on the agent route
  (#384).
- The run-profile store writes its profiles without checking whether
  `.firn/run-profiles.json` changed on disk, so a branch checkout or merge that
  rewrites the file is overwritten by the next Save, Pin, Adopt or Delete. The
  lost version can be recovered from Git (#397).
- In the Golem configuration view, closing the Save as profile popover while a
  save is in flight drops its result, failures included, so a failed save can
  look like it succeeded (#396).
- The Golem chat's live region reads the newest error in the whole transcript,
  so it can re-announce an earlier run's error after a later run answers, and
  it skips a repeated one (#395).
- In a terminal session, Tab and Shift+Tab go to the shell, so only Cmd
  shortcuts such as Cmd+Shift+P move focus out; the terminal input does not
  name its session, and tabbing out of the session menu can drop focus to the
  page (#429).
- The destination approval row names one model, but an approval covers every
  model on that endpoint, and it reads `Reached by agent` without saying when
  the endpoint is reached only through the agent's fallbacks (#355).
- Golem's deny floor matches paths by name, so on Windows a trailing dot or
  space, an alternate data stream suffix or a short (8.3) name, and on any
  platform a hard link, can reach a denied file (#431).

## [0.13.0] - 2026-10-02

Feature release covering the narrow-pane redesign of the Golem configuration
workspace with named configuration profiles, a visible outcome for every Golem
chat run, a context budget sized from the model's declared window, fixes for
three ways saved data could be lost (an unreadable workspace state file or
run-profiles file being overwritten, and a workspace session being overwritten
while it restores), and repairs to the merge confirmation dialogs and to
stylesheet design-token references. Release binaries are now built with Go
1.25.14, which fixes the standard-library vulnerabilities `govulncheck` finds
in the Go 1.25.0 builds.

### Golem

- A Golem chat run always ends with a visible outcome. A run stopped by its
  step, token-budget, tool-error or repeat limit names the limit and how far it
  got, and a run that finished without reply text says so. When no answer
  arrived, Retry is offered with the prompt intact and the status bar reports
  the failure instead of returning to Idle (#303).
- Golem now sizes its per-turn context budget from the configured model's
  declared context window instead of leaving go-llm's conservative 8192-token
  default in place. Under the old default a single repo question could evict its
  own file reads between steps, so the run re-read the same files until it hit
  the step cap and returned no answer at all. A declared window is treated as at
  most 32768 tokens, and a quarter of that is then reserved for the reply, so a
  model declaring a 256k window gets a 24576-token input budget and still has
  room to answer on a server started with `-c 32768`. A model that declares no
  window, or one too small to reserve reply room from, keeps go-llm's default
  (#304).
- Ollama requests now allocate the same context window used for Golem's
  input budget (#304).

### Golem Configuration

- The configuration workspace can save the applied configuration as a named
  profile. Provider API keys are scrubbed from the saved copy, and a
  configuration whose endpoint URL embeds a credential is refused. A Source
  picker that lists the applied configuration first, then the Curated, Yours
  and Start from groups, switches between the applied configuration, the
  curated lineups and saved profiles, and holds the Start blank and Start from
  curated choices. Choosing a source writes nothing until Apply, and
  `Save as profile…` is the one action that writes a profile (#263, #312).
- The workspace lays out by the width of its own pane rather than the window.
  In a narrow pane the Providers and Model Routing tables become stacked
  records, long identifiers wrap instead of squeezing the endpoint and model
  columns, and an open row and its editor read as one outlined group. The table
  form needs Safari 16, WebKitGTK 2.38 or WebView2 117; older runtimes keep the
  stacked form at every width (#308).
- Staged edits can be traced before Apply. A staged value prints in amber
  italic beside its `was` value, each routing row says whether it was edited,
  shares the edited model or only falls back to it, and the route editor names
  every pending change above Done and Cancel. The staged-changes bar groups
  changes by the model they land on, prints capability and Think deltas the way
  the rows do, and each of its badges jumps to its row (#263, #345).
- Model cards in the route editor show two or three lines, and hovering or
  focusing a card opens a popup with every fact in full. A model's
  `description` in `models.json` now reaches the panel and renders on its card
  and in the editor strip (#263).
- The route editor's capability checklist is a row of chips grouped Required
  and Optional. A required capability locks on once the model's card lists it
  and it is selected, and a selected capability the card does not list carries
  an asterisk and a footnote, since Golem does not verify it (#263).
- A routing row names the role it runs through, so a use case and a role
  that share a name no longer read as one another; the role is not shown
  while a staged change moves the row to another model or unassigns it. A
  Defined models row's model can be routed to a use case from an inline
  `Assign…` list (#263, #344).
- The Defined models heading and its description sit in a bordered band of
  their own, so the defined but unrouted rows no longer read as more of the
  routing table, and in the editor strip each role's name leads its note line
  in primary text instead of the note's grey (#348).
- `Approve missing destinations` is now `Check destinations…`. Its prompt
  explains when to use it and lists each destination by provider, model,
  endpoint and whether it is remote before anything is approved (#310).
- An exposure with every capability unticked is refused instead of clearing
  the model's capability override, which had silently exposed its type
  defaults. The model picker checks each card against the capability
  requirements of every use case the model would serve and names what is
  missing (for example `agent needs tool_call`); Apply still makes the final
  check. Rows that share a model show its incoming values while a change is
  staged, rows whose own values do not change are no longer marked Modified,
  and the route editor closes after a successful Done (#284, #315).
- The Golem Configuration tab scrolls into view whenever it is activated, so
  it no longer sits out of reach past the edge of a narrow tab strip (#309).

### Git

- The merge-resolution discard and overwrite confirmations open centred below
  the header instead of at the window's top-left under the macOS window
  controls. Escape inside either one now cancels it, and closing it returns
  focus to the control that opened it (#313, #327).
- Borders in the diff viewer, the Git panel and the branch switcher, and the
  background of the diff viewer's hunk stage button, now render. They
  referenced design tokens that were never declared, so the browser dropped
  them (#326).

### Run Profiles

- A `.firn/run-profiles.json` that cannot be loaded (a parse error such as
  leftover git conflict markers, a version written by a newer Firn, or a read
  error) is no longer rewritten without its saved profiles by the next Save,
  Pin or Adopt. Changes to saved run profiles are refused while the file cannot
  be read, and the refusal names the file, the reason and the remedy; run
  recency keeps working. An empty file reads as absent (#359).

### Workspace

- A workspace state file that fails to decode (a hand-edited type mismatch, a
  truncated file, or one written by a newer Firn) is no longer overwritten by
  a default session on the next save. Saving for that workspace is paused for
  the session and the file is left as it is; the first refused save shows a
  toast that stays until dismissed and names the workspace, the file, the
  reason and the remedy: fix or remove the file, then restart Firn, or open
  the workspace with the newer Firn that wrote it. An empty state file reads
  as absent (#290).
- A workspace session is no longer overwritten while the workspace restores. A
  window blur, a hide or a quit during the restore saved the reset or
  half-restored session over the good state file, and switching workspace
  before the restore finished made the loss permanent. A close during a
  restore now also waits for outstanding workspace writes before allowing the
  app to quit normally (#360).

### Accessibility

- On macOS, Tab in the main window now moves through buttons, links and every
  other control, not only text fields, without Full Keyboard Access turned on
  (#333).
- Controls filled with the workspace accent draw their text and icons in a
  per-accent `--text-on-accent` token that meets WCAG AA on every accent: the
  Git panel's sync count and commit button, the run profile form's save
  button, the configuration workspace's primary button, the error screen's
  reload button and the panel collapse control on hover (#328, #331).
- Text and outlines that fell below readable contrast were raised: the
  workspace menu's labels and directory hints, the run profiles empty-state
  hint (previously about 1.4:1) and the capability pills on edited routing
  rows (#328, #330, #343).
- Screen readers no longer run a label into its value in the configuration
  workspace: `was` values, staged-change badges, the staged-changes bar's
  group headers and the curated profile note now put a real space between the
  two (#356).

### Security

- Release binaries are now built with Go 1.25.14. v0.12.0 was built with Go
  1.25.0, under which `govulncheck` reports 26 standard-library vulnerabilities
  reachable from the app on macOS and Windows, in TLS, certificate
  verification, HTTP and URL handling among others. Under Go 1.25.14 it reports
  none. The module's `go 1.25.0` language version is unchanged (#372).

### Build and CI

- A test now fails on any stylesheet `var()` reference to a design token that
  is not declared, including one kept alive only by its fallback value; the
  header selectors, run output and structure view now reference declared
  tokens instead of those fallbacks (#326, #328).

### Known limitations

- When `.firn/run-profiles.json` cannot be loaded, the Run Profiles panel gives
  no notice until a change is refused, and picking up the fixed file needs a
  restart of Firn or reopening the folder after opening another (#366, #367).
- New chat clears only the Golem chat view, so the model still receives the
  cleared turns. A long session in one workspace can fail repeatedly at the
  2 MiB session limit, and only a restart clears it (#361).
- Screen readers may not announce the configuration workspace's grant notice,
  its Refresh busy notice, the result of an Apply, or the route editor's model
  match count (#314).
- The declared macOS 12.0 floor is too low: the frontend needs Safari 15.4
  (macOS 12.3), because the command palette, the merge confirmations and the
  configuration workspace's confirmation dialogs use `<dialog>`, and run output
  and Golem settings use `Array.prototype.at` and `Object.hasOwn`. The frontend
  build targets Safari 16 (#316).
- The destination approval row names one model, but an approval covers every
  model on that endpoint, and it reads `Reached by agent` without saying when
  the endpoint is reached only through the agent's fallbacks (#355).

## [0.12.0] - 2026-09-06

Feature release covering the Wails v3 host migration, the Golem configuration
and center-panel workspace, the completed 3-way merge resolution editor, run
execution identity Phase 2, and the Go 1.25 toolchain.

### Platform

- Raised the macOS support floor from 11 (Big Sur) to 12 (Monterey), matching
  the Wails v3 beta.16 deployment target (#273).
- The app now runs on the Wails v3 host (v3.0.0-beta.16), with the same
  features and window behavior as before (#273).
- Linux continues to target WebKit2GTK 4.1 (GTK3), with the build pinned to
  that ABI (#273).
- Host access is confined to an adapter module, and runtime events carry a
  single payload, so the framework seam is isolated from feature code (#273).
- The module and every CI job moved from Go 1.23 to Go 1.25, with each workflow
  reading `go-version-file: 'go.mod'` so the module is the single source of
  truth for future upgrades (#225).

### Golem

- A consent-gated workspace chat panel is available, running on the embedded
  `go-llm` runtime; no request leaves the machine before consent is granted
  (#226).
- Commit-message generation now uses that embedded runtime instead of shelling
  out to the Golem CLI (#165).
- A configuration workspace surfaces models, roles, profiles, and provider
  destinations as a complete projection with typed diagnostics, and applies
  edits through transactional writes that never leave settings half-written
  (#263).
- The Golem interface is a first-class center panel with a drag-arrangeable
  split, collapse rails, reordering, per-pane command bars, and layout that
  persists across restarts (#271).
- The panel can be undocked into a second native window. Exactly one window
  owns execution at a time, relayed events are acknowledged, and the mode and
  window bounds persist in an app-level `~/.firn/app.json` (#271).
- Phase routing and destination admission are consumed from `go-llm`:
  consent-derived destination policy, planning floors, and fallback-aware
  consent, so a fallback destination cannot silently widen the granted scope
  (#285).

### Git

- The 3-way merge resolution editor is complete: backend conflict data,
  a merge session store, the resolution MVP, a confidence layer that ranks
  regions, and a multi-file flow hardened against external changes (#164).
- Merge sessions preserve each side's trailing-newline state, so resolving a
  conflict no longer adds or drops a newline at end of file.
- Refusals during merge resolution now explain why the write was rejected
  instead of failing silently.
- Conflicted files collapse to a single Problems entry rather than flooding the
  panel with per-region diagnostics (#242).
- The status bar diagnostics summary is projected from the same conflict-aware
  source as the Problems panel, so the two can no longer disagree.
- Repository-local Git environment variables inherited from hooks are scrubbed
  before Firn runs Git, so operations in a linked worktree cannot corrupt the
  parent repository (#194).

### Run Profiles

- Run output is retained per execution instance, so a completed run keeps its
  own tab instead of being overwritten by the next one (#146 Phase 2A).
- A profile can run several instances concurrently, each with its own
  lifecycle and output (#146 Phase 2B).
- Run history persists across restarts with a bounded retention policy
  (#146 Phase 2C).
- Compound execution plans are owned and deep-copied at admission, so a plan
  cannot be mutated underneath a run in flight (#146 Phase 2D).
- A run ended by an administrative stop (quit or workspace switch) is now
  classified as stopped rather than failed.
- Run output listeners survive a collapsed bottom panel instead of detaching
  and losing subsequent output.
- The run profile card action row wraps, so the adopt button is no longer
  clipped at narrow widths.

### Search and Editor

- Search results are match-anchored, with a header hierarchy that stays
  readable in a narrow panel (#207).
- Match context uses dimmed syntax-token highlighting so the match itself
  remains the most prominent element (#215).
- Navigating to a result scrolls to the target line both when the file is
  freshly opened and when it is already open in a background tab.
- CodeMirror language support loads on demand instead of being pulled into the
  initial static JavaScript graph, which a manifest regression gate holds in
  place (#39).
- A broken `rust-analyzer` proxy is detected and bypassed rather than leaving
  language features silently dead.

### Workspace and File Tree

- A command palette opens the command registry with keyboard-first search
  (#44).
- Hybrid tree rails show active scope and per-file workspace ownership (#202).
- Editor tabs are colored by their owning workspace, with accent tokens
  validated through a shared helper (#142).
- Nested `.gitignore` rules are applied when walking the tree (#149).
- Directories that cannot be read are surfaced in the tree instead of appearing
  empty (#195).
- The loading skeleton shows during an uncached workspace fetch rather than
  being suppressed (#204).
- Docker, Terraform, and Compose-Spec files carry infra accents (#143), and
  `package.json` workspaces are classified as Frontend or Node (#253).
- The workspace accent palette was rebuilt to be brand-true (#257 phase 1).

### Accessibility

- WCAG AA conformance work landed across the interface with automated
  evidence; a human screen-reader pass remains prudent release validation
  (#43).
- Every button carries an explicit `type`, guarded by a test that also fails on
  a vacuous scan (#34).

### Security

- On Windows, the no-follow open behind Firn's bounded reads now refuses
  symlinks and junctions, matching the link refusal Unix already had. The check
  rejects name-surrogate reparse points specifically rather than every reparse
  point. This covers the bounded read paths, including run-history loading;
  ordinary editor reads and writes are unchanged.

### Build and CI

- Required checks report on stacked pull requests, and PR path filters were
  dropped so a required check can never be skipped into a permanently pending
  state (#267).
- Scoped Go tests are Windows-portable, and the compound run-profile tests were
  deflaked by gating on the final snapshot.

### Known limitations

- Undocking the Golem panel was smoke-tested on macOS only; the Windows and
  Linux rows of the #271 verification checklist are untested.
- On Linux, focus after restoring an undocked window follows the window
  manager rather than Firn.
- Golem conversations are held in a bounded in-memory store: 2 MiB per
  conversation snapshot and 16 MiB across all of them. A conversation that
  outgrows the per-snapshot bound stops persisting rather than being evicted,
  and nothing survives process exit. Durable, user-managed multi-conversation
  storage is tracked in #264.

## [0.11.0] - 2026-07-12

Stabilization release for the managed language-server, Structure view, Git,
terminal, and installation work completed since v0.10.0.

### Language Intelligence

- Managed provisioning now covers pinned, checksum-verified Python, Go,
  TypeScript/JavaScript, and Rust language servers without modifying the
  user's project or global PATH (#112, #151).
- Python analysis now wires detected project environments and rooted import
  paths correctly, preserves project metadata across interpreter overrides,
  rejects stale overrides, and restores automatic detection on reset (#112).
- Provisioning retry, nested-project roots, Alpine/musl Node fallbacks, Rust
  document sync, and actionable offline recovery were hardened and verified in
  the packaged native closure pass for #112.
- A Structure view exposes document symbols for the active file with refresh,
  filtering, keyboard navigation, and click-to-reveal (#168).

### Git

- Stage or unstage individual hunks from the editor gutter and diff views, with
  zero-context patches so nearby edits remain independent (#163).
- Intent-to-add support makes untracked files diffable and hunk-stageable
  without staging their contents (#167).
- The working-tree side of unstaged diffs is editable in place, with save
  ordering and hunk anchors hardened against stale refreshes and accidental
  cross-hunk edits (#169).

### Terminal

- Terminal sessions now start only on explicit request, open in the loaded
  workspace root, and recover the prompt reliably after command completion
  instead of leaving xterm input wedged.

### Installation

- Added a macOS/Linux install script with latest-release resolution, explicit
  version pinning, dry-run output, SHA-256 verification, and platform-aware
  installation targets.

## [0.10.0] - 2026-07-08

Milestone 7: Git integration. Firn now surfaces working-tree status, diffs,
staging, commit, and branch operations directly in the workspace, and the LSP
hover was reworked to highlight and link like a full editor.

### Git
- Working-tree status in the file tree (modified / added / deleted / untracked
  colors via `--git-*` tokens) and the current branch in the status bar (#26).
- Branch switcher shared between an always-visible header pill and the status
  bar, portaled to `document.body` so it is never clipped by panel stacking.
- Diff viewer: read-only side-by-side view with next/previous change navigation
  (`F7` / `Shift+F7`), resizable columns, Open File, and a live diff against the
  open editor buffer that refreshes as you type.
- Commit panel: per-file and section include checkboxes, collapse chevrons,
  filename colors by git state, stage/commit, pull/push with Publish when there
  is no upstream, a commit receipt, and workspace-scoped ownership.
- Gutter change bars with a peek popup showing a unified word-level inline diff
  (unchanged text plain, removals struck red, additions green) and one-click
  revert-to-HEAD; the popup dismisses on an editor click, an edit, or a revert.
- A `core.bare=true` repository now shows an actionable message instead of
  "not a git repository" (#27).

### Editor
- LSP hover signatures are highlighted with the file's real language parser, so
  Go and every other supported language colorize instead of falling back to a
  flat single color; documentation references render as clickable links that
  open externally.
- The hover tooltip shrink-wraps to its content and collapses padded blank
  lines, removing the empty space around short hovers.

## [0.9.0] - 2026-07-01

First public preview. Firn is a lightweight, workspace-focused IDE for macOS,
Linux, and Windows built with Wails (Go + React/Vite), using the system webview
for a small (~15MB) binary. This release consolidates the editor, workspace,
run-profile, terminal, language-server, and search work completed to date.

Requires macOS 11 (Big Sur) or later, a Linux distribution with WebKit2GTK 4.1,
or Windows 10/11 (WebView2).

### Editor
- CodeMirror 6 editor with multi-tab editing and per-tab state.
- Per-file undo history and view state (cursor, scroll) preserved across tab
  switches; external file reloads reconcile without clobbering history (#153).
- Syntax theme system: multiple palettes with live switching, a Python syntax
  overlay, and a status-bar theme picker (#113, #114, #117, #119).
- In-file find and replace (#25).

### Workspaces
- One repository can host multiple focused workspaces (e.g. `frontend/`,
  `backend/go/`), each with independent layout, run profiles, and language
  services scope.
- Workspace identity and accent colors; Workspace and Project file-tree views
  with per-region tinting (#53, #54).
- Session persistence of layout, open files, expanded paths, and active
  workspace across restarts and project switches.

### File Explorer
- Virtualized file tree for large repositories (#37, #111).
- Lazy directory loading: directory contents are read on expand, decoupling I/O
  cost from tree size, with surgical watcher reconciliation (#37, #147).

### Run Profiles
- First-class run configurations with auto-detection from `package.json`,
  `go.mod`, `pyproject.toml`, `Makefile`, and `docker-compose`.
- Workspace-owned detection and identity; per-workspace `.firn` persistence.
- Process execution with full lifecycle management (start, stop, restart,
  SIGTERM grace period) and compound (multi-step) execution (#63).
- Formalized run execution identity for parallel and compound runs (#103).
- Working-set panel with adoption, pinning, and run-recency; header run-target
  selector with `Cmd/Ctrl+R`; create/edit form with workspace assignment
  (#18, #71, #132).
- Run output views: merged, per-stream lanes (independent scroll), diff, and
  timeline; predicted-completion ETA and status badges (#107, #137).

### Terminal
- xterm.js terminal backed by a PTY, with OSC 133 shell integration for command
  markers and exit-status separators (zsh and bash) (#47).

### Language Servers
- Language server integration with per-project root resolution
  (#20, #75, #76).
- Python environment auto-wiring (interpreter, venv, extra paths) with zero
  per-project config (#112).
- Managed language-server provisioning with pinned, checksum-verified downloads
  and an interpreter picker (#112).

### Search
- Project-wide search powered by ripgrep with grouped results (#23).

### Fixed
- File tree no longer shows the wrong project's contents after switching
  projects (cross-workspace `treeSnapshot` contamination) (#156).
- Active workspace tab underline no longer strikes through the tab name on the
  first render after toggling to Workspace view (#157).
- Run-profile cards expand on click even before their first run, exposing Edit /
  Pin / Hide; a user profile's workspace can be reassigned from the edit form;
  command and output text wraps instead of truncating (#158).

### Infrastructure
- Wails v2 (Go 1.23+ backend, React 19 + TypeScript + Vite frontend).
- CI for tests, linting, and cross-platform builds; Husky pre-commit and
  pre-push hooks; golangci-lint v2.11.4; frontend and backend coverage.
- macOS dev-build fix for the UniformTypeIdentifiers framework (#145).

[Unreleased]: https://github.com/kstruzzieri/firn-ide/compare/v0.17.0...HEAD
[0.17.0]: https://github.com/kstruzzieri/firn-ide/compare/v0.16.0...v0.17.0
[0.16.0]: https://github.com/kstruzzieri/firn-ide/compare/v0.15.0...v0.16.0
[0.15.0]: https://github.com/kstruzzieri/firn-ide/compare/v0.14.0...v0.15.0
[0.14.0]: https://github.com/kstruzzieri/firn-ide/compare/v0.13.0...v0.14.0
[0.13.0]: https://github.com/kstruzzieri/firn-ide/compare/v0.12.0...v0.13.0
[0.12.0]: https://github.com/kstruzzieri/firn-ide/compare/v0.11.0...v0.12.0
[0.11.0]: https://github.com/kstruzzieri/firn-ide/compare/v0.10.0...v0.11.0
[0.10.0]: https://github.com/kstruzzieri/firn-ide/compare/v0.9.0...v0.10.0
[0.9.0]: https://github.com/kstruzzieri/firn-ide/releases/tag/v0.9.0
