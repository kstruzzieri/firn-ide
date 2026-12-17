import { useTerminalStore } from '../stores/terminalStore';

/**
 * Gives focus to the terminals that just came to this window, and says where
 * they are. Go brings the window forward at the same time, and a screen reader
 * passes over what changes in a window without focus.
 */
export function welcomeTerminals(text: string) {
  useTerminalStore.setState({ focusWanted: true });
  const announce = () => useTerminalStore.getState().announce(text);
  if (document.hasFocus()) announce();
  else window.addEventListener('focus', announce, { once: true });
}
