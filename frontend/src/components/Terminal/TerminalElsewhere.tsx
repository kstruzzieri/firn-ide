import styles from './Terminal.module.css';
import { useTerminalStore } from '../../stores/terminalStore';
import {
  dockTerminals,
  dockTerminalsAnyway,
  focusTerminalWindow,
} from '../../terminalWindow/mainPage';

/** What the Terminal tab shows while the terminals are in their own window (#606). */
export function TerminalElsewhere() {
  const { phase, stuck } = useTerminalStore((state) => state.windowState);
  const docking = phase === 'docking';
  // Not disabled: WebKit drops focus from a button that is.
  const unless = (action: () => void) => () => {
    if (!docking) action();
  };
  return (
    <div className={styles.elsewhere}>
      <p>
        {docking
          ? 'The terminal is moving back here.'
          : stuck
            ? 'The terminal window is not answering. Docking it anyway loses the earlier output. The shells keep running.'
            : 'The terminal is in its own window.'}
      </p>
      <div className={styles.elsewhereActions}>
        <button type="button" onClick={unless(focusTerminalWindow)} aria-disabled={docking}>
          Show window
        </button>
        <button
          type="button"
          onClick={unless(stuck ? dockTerminalsAnyway : dockTerminals)}
          aria-disabled={docking}
        >
          {stuck ? 'Dock anyway' : 'Dock'}
        </button>
      </div>
    </div>
  );
}
