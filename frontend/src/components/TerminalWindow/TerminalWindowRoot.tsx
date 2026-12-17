import { useEffect } from 'react';
import { useTerminalStore } from '../../stores/terminalStore';
import { dockFromWindow, startSatellitePage } from '../../terminalWindow/satellitePage';
import { formatShortcut, isMac } from '../../utils/platform';
import { TerminalIcon } from '../icons';
import { EXIT_HINT_ID, leaveTerminals } from '../Terminal/terminalRegistry';
import { TerminalAnnouncer } from '../Terminal/TerminalAnnouncer';
import { useTerminalView } from '../Terminal/useTerminalView';
import styles from './TerminalWindowRoot.module.css';

const WINDOW_TITLE = 'Firn — Terminal';
const DOCK_ID = 'terminal-window-dock';

/**
 * The root of the undocked terminal window (#606). It shows the terminals with
 * the bottom panel's own tabs and panes, and has nothing else of the IDE: what
 * needs the IDE's stores goes to the main window (satellitePage.ts).
 * TerminalWindowRoot.test.tsx mounts it with those stores poisoned.
 */
export function TerminalWindowRoot() {
  const terminals = useTerminalView(() => document.getElementById(DOCK_ID));
  const notice = useTerminalStore((state) => state.notice);
  const phase = useTerminalStore((state) => state.windowState.phase);
  const here = phase === 'undocked' || phase === 'docking';

  useEffect(() => {
    document.title = WINDOW_TITLE;
    startSatellitePage();
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const key = event.key.toLowerCase();
      const modifier = isMac() ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
      // A reload would lose the terminals' history. A terminal with focus has
      // had the key by now, so Ctrl+R still searches its history.
      if (key === 'f5' || (modifier && !event.altKey && key === 'r')) {
        event.preventDefault();
        return;
      }
      if (!modifier || event.altKey) return;
      // Cmd+W closes a window on macOS, and closing this one docks it. Elsewhere
      // Ctrl+W belongs to the shell.
      if ((event.shiftKey && key === 't') || (isMac() && !event.shiftKey && key === 'w')) {
        event.preventDefault();
        dockFromWindow();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  return (
    <div className={styles.window} data-accent="project">
      <TerminalAnnouncer />
      {terminals.status}
      <header className={styles.titlebar} data-traffic-lights={isMac() ? 'true' : undefined}>
        <span className={styles.wordmark}>
          <TerminalIcon aria-hidden="true" />
          <span>TERMINAL</span>
        </span>
        <div className={styles.tabs}>{here && terminals.strip}</div>
        <button
          id={DOCK_ID}
          type="button"
          className={styles.dock}
          title={`Dock in main window (${formatShortcut('⌘⇧T')})`}
          aria-disabled={phase !== 'undocked'}
          onClick={dockFromWindow}
        >
          Dock in main window
        </button>
      </header>
      {/* Mounted while empty: a region that comes with its text is not announced. */}
      <div role="alert" className={styles.alertRegion}>
        {notice !== null && (
          <p className={styles.notice}>
            <span>{notice}</span>
            <button type="button" onClick={() => useTerminalStore.setState({ notice: null })}>
              Dismiss
            </button>
          </p>
        )}
      </div>
      <main
        className={styles.body}
        onBlur={(event) => {
          if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
          leaveTerminals();
        }}
      >
        {here && terminals.panes}
      </main>
      <footer className={styles.footer}>
        {/* Each terminal's input points at it, as at the main window's. */}
        <span id={EXIT_HINT_ID}>Control+Tab or Control+Shift+Tab to leave the terminal</span>
      </footer>
      {terminals.menu}
    </div>
  );
}
