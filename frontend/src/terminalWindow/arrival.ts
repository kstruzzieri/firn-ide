import { useTerminalStore } from '../stores/terminalStore';

// For a desktop that does not let a window take focus by itself.
const FOCUS_WAIT = 1000;

/**
 * Gives focus to the terminals that just came to this window, and says where
 * they are. Go brings the window forward at the same time.
 *
 * That makes two things wait until the window has focus. A screen reader passes
 * over what changes in a window without it. And WebKit focuses the first control
 * of a window that comes up for the first time, so the terminal is focused again
 * after that.
 */
export function welcomeTerminals(text: string) {
  const focusTerminals = () => useTerminalStore.setState({ focusWanted: true });
  const { announce } = useTerminalStore.getState();
  focusTerminals();
  if (document.hasFocus()) {
    announce(text);
    return;
  }
  const arrive = () => {
    window.removeEventListener('focus', arrive);
    clearTimeout(timer);
    focusTerminals();
    announce(text);
  };
  const timer = setTimeout(arrive, FOCUS_WAIT);
  window.addEventListener('focus', arrive);
}
