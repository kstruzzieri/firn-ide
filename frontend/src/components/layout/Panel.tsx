import type { ReactNode, Ref } from 'react';
import barStyles from './PanelCommandBar.module.css';
import styles from './Panel.module.css';

/**
 * The identity colour a panel header keys on (#652). `files` is the #271 FILES
 * key; `git` keys Source Control; `workspace` follows the active workspace
 * accent. (The terminal keys on glacier through its own tab bar.)
 */
export type PanelKey = 'files' | 'git' | 'workspace';

export interface PanelHeaderProps {
  /** Panel name, in title case: the bar sets it in capitals. */
  title: string;
  /** Glyph for the 26px tile. Decorative; the title carries the meaning. */
  icon: ReactNode;
  panelKey: PanelKey;
  /** Right-aligned icon buttons (`PanelAction`). */
  actions?: ReactNode;
}

/**
 * The 38px keyed bar every side and bottom panel opens with (#652 option A).
 * It wears the #271 command bar's styles, but it is not a drag or reorder
 * handle: only the center panels reorder, through `PanelCommandBar`. A fixed
 * height means a panel's state (no Refresh action, a form open) can no longer
 * move the content below it.
 */
export function PanelHeader({ title, icon, panelKey, actions }: PanelHeaderProps) {
  return (
    <header className={barStyles.bar} data-key={panelKey}>
      <div className={styles.identity}>
        <span className={barStyles.tile} aria-hidden="true">
          {icon}
        </span>
        <span className={`${barStyles.name} ${styles.name}`}>{title}</span>
      </div>
      {actions && <div className={barStyles.controls}>{actions}</div>}
    </header>
  );
}

interface PanelProps extends PanelHeaderProps {
  /**
   * View controls (Project / Workspace and the like) on a row under the bar.
   * They do not fit beside a title in a 260px or 280px panel, so they never go
   * in the bar itself.
   */
  toolbar?: ReactNode;
  children: ReactNode;
  className?: string;
}

export function Panel({ toolbar, children, className = '', ...header }: PanelProps) {
  return (
    <div className={`${styles.panel} ${className}`}>
      <PanelHeader {...header} />
      {toolbar && <div className={styles.toolbar}>{toolbar}</div>}
      <div className={styles.content}>{children}</div>
    </div>
  );
}

interface PanelActionProps {
  icon: ReactNode;
  title?: string;
  onClick?: () => void;
  disabled?: boolean;
  ariaLabel?: string;
  ref?: Ref<HTMLButtonElement>;
}

export function PanelAction({ icon, title, onClick, disabled, ariaLabel, ref }: PanelActionProps) {
  // aria-disabled, never native: WebKit moves keyboard focus to <body> when the
  // focused button becomes disabled and does not give it back, so pressing an
  // action that disables itself while it runs would drop the user.
  return (
    <button
      ref={ref}
      type="button"
      className={barStyles.control}
      title={title}
      onClick={disabled ? undefined : onClick}
      aria-disabled={disabled}
      aria-label={ariaLabel || title}
    >
      {icon}
    </button>
  );
}
