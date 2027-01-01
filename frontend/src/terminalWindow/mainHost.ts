import type { TerminalHost } from '../components/Terminal/terminalRegistry';
import { useGitStore } from '../stores/gitStore';
import { useIDEStore } from '../stores/ideStore';

// What the main window does for the terminals, in either window (#606).
export const mainTerminalHost: TerminalHost = {
  say: (message, sticky) => useIDEStore.getState().showToast(message, 'error', sticky),
  // A finished command may have changed only the index or HEAD (git rm
  // --cached, commit, checkout), which no watched file reports (#602).
  commandFinished: () => useGitStore.getState().scheduleRefresh(),
  // Leaving the terminal is the only signal that an embedded `git add`
  // happened: it touches no watched file, and .git is not watched. Only while a
  // merge session is open.
  left: () => {
    const git = useGitStore.getState();
    if (git.mergeSession) git.scheduleRefresh();
  },
  workspacePath: () => useIDEStore.getState().workspace?.path ?? '',
};
