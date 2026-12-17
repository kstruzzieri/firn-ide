import { useTerminalStore } from '../stores/terminalStore';

// For a desktop that does not let a window take focus by itself.
const FOCUS_WAIT = 1000;

/**
 * Gives focus to the terminals that just came to this window, and says where
 * they are. Go brings the window forward at the same time, and a screen reader
 * passes over what changes in a window without focus, so it is said once the
 * window has that.
 */
export function welcomeTerminals(text: string) {
  useTerminalStore.setState({ focusWanted: true });
  const { announce } = useTerminalStore.getState();
  if (document.hasFocus()) {
    announce(text);
    return;
  }
  const say = () => {
    window.removeEventListener('focus', say);
    clearTimeout(timer);
    announce(text);
  };
  const timer = setTimeout(say, FOCUS_WAIT);
  window.addEventListener('focus', say);
}
