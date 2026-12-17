import { useTerminalStore } from '../stores/terminalStore';

// For a desktop that does not let a window take focus by itself.
const FOCUS_WAIT = 1000;

/**
 * Gives focus to the terminals that just came to this window, and says where
 * they are. Go brings the window forward at the same time.
 *
 * WebKit focuses the first control of a window that comes up for the first time,
 * and sends the page a focus event for it while the window is still hidden, so
 * the terminal is focused again at each one. What is said waits until the window
 * has focus: a screen reader passes over what changes in one without it.
 */
export function welcomeTerminals(text: string) {
  const { move } = useTerminalStore.getState().windowState;
  // Or they have moved on meanwhile.
  const areHere = () => useTerminalStore.getState().windowState.move === move;
  const say = () => {
    window.removeEventListener('focus', onFocus);
    clearTimeout(timer);
    if (areHere()) useTerminalStore.getState().announce(text);
  };
  const onFocus = () => {
    if (areHere()) useTerminalStore.setState({ focusWanted: true });
    if (document.hasFocus()) say();
  };
  const timer = setTimeout(say, FOCUS_WAIT);
  window.addEventListener('focus', onFocus);
  onFocus();
}
