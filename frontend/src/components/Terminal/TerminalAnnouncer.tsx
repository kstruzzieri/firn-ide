import styles from './Terminal.module.css';
import { useTerminalStore } from '../../stores/terminalStore';

/**
 * Says where the terminals are after a move (#606). Mounted for as long as the
 * window is: a region that comes with its text in it is not announced.
 */
export function TerminalAnnouncer() {
  const announcement = useTerminalStore((state) => state.announcement);
  return (
    <div role="status" className={styles.srOnly}>
      {announcement && <span key={announcement.id}>{announcement.text}</span>}
    </div>
  );
}
