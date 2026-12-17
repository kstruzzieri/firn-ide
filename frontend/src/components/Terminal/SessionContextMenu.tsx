import styles from './Terminal.module.css';
import { useCallback, useEffect, useRef, type KeyboardEvent as ReactKeyboardEvent } from 'react';

interface SessionContextMenuProps {
  x: number;
  y: number;
  sessionTitle: string;
  onRename: () => void;
  onClose: () => void;
  onTab: (reverse: boolean) => void;
  onDismiss: (restoreFocus: boolean) => void;
}

export function SessionContextMenu({
  x,
  y,
  sessionTitle,
  onRename,
  onClose,
  onTab,
  onDismiss,
}: SessionContextMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
  }, []);

  // Clamp menu position to viewport on mount via callback ref.
  // The context menu remounts each time it opens, so this runs with fresh x/y.
  const clampRef = useCallback((node: HTMLDivElement | null) => {
    menuRef.current = node;
    if (!node) return;
    const rect = node.getBoundingClientRect();
    if (rect.right > window.innerWidth) {
      node.style.left = `${window.innerWidth - rect.width - 4}px`;
    }
    if (rect.bottom > window.innerHeight) {
      node.style.top = `${window.innerHeight - rect.height - 4}px`;
    }
  }, []);

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Tab') {
      event.preventDefault();
      onTab(event.shiftKey);
      return;
    }

    if (event.key === 'Escape') {
      event.preventDefault();
      onDismiss(true);
      return;
    }

    const items = Array.from(
      event.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]')
    );
    const index = items.indexOf(document.activeElement as HTMLElement);
    let next: number | null = null;

    switch (event.key) {
      case 'ArrowDown':
        next = index < items.length - 1 ? index + 1 : 0;
        break;
      case 'ArrowUp':
        next = index > 0 ? index - 1 : items.length - 1;
        break;
      case 'Home':
        next = 0;
        break;
      case 'End':
        next = items.length - 1;
        break;
    }

    if (next !== null) {
      event.preventDefault();
      items[next]?.focus();
    }
  };

  return (
    <>
      <div
        className={styles.contextMenuOverlay}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => onDismiss(menuRef.current?.contains(document.activeElement) ?? false)}
      />
      <div
        ref={clampRef}
        className={styles.contextMenu}
        style={{ left: x, top: y }}
        role="menu"
        aria-label={`Actions for ${sessionTitle}`}
        onKeyDown={handleKeyDown}
      >
        <button
          type="button"
          className={styles.contextMenuItem}
          role="menuitem"
          tabIndex={-1}
          onClick={onRename}
        >
          <svg
            width="12"
            height="12"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />
          </svg>
          Rename
        </button>
        <div className={styles.contextMenuDivider} />
        <button
          type="button"
          className={`${styles.contextMenuItem} ${styles.contextMenuItemDanger}`}
          role="menuitem"
          tabIndex={-1}
          onClick={onClose}
        >
          <svg
            width="12"
            height="12"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <line x1="18" y1="6" x2="6" y2="18" />
            <line x1="6" y1="6" x2="18" y2="18" />
          </svg>
          Close Terminal
        </button>
      </div>
    </>
  );
}
