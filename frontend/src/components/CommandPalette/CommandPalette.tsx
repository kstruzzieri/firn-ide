import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { matchCommands, type Command } from '../../utils/commands';
import { formatShortcut, isMac } from '../../utils/platform';
import styles from './CommandPalette.module.css';

export function CommandPalette({
  open,
  commands,
  onClose,
}: {
  open: boolean;
  commands: readonly Command[];
  onClose: () => void;
}) {
  const results = useCallback(
    (query: string) => {
      const matches = matchCommands(commands, query);
      return { matches, status: matches.length ? '' : 'No commands found' };
    },
    [commands]
  );

  return (
    <Picker
      open={open}
      onClose={onClose}
      label="Command palette"
      listLabel="Commands"
      placeholder="Type a command"
      id="command-palette"
      results={results}
    />
  );
}

export function Picker({
  open,
  onClose,
  label,
  listLabel,
  placeholder,
  id,
  results,
}: {
  open: boolean;
  onClose: () => void;
  label: string;
  listLabel: string;
  placeholder: string;
  id: string;
  results: (query: string) => { matches: Command[]; status: string };
}) {
  const listboxId = `${id}-listbox`;
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const [previousOpen, setPreviousOpen] = useState(open);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const activeOptionRef = useRef<HTMLButtonElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const restorePendingRef = useRef(false);
  const { matches, status } = useMemo(
    () => (open ? results(query) : { matches: [], status: '' }),
    [open, query, results]
  );
  const currentIndex = matches.length ? Math.min(activeIndex, matches.length - 1) : -1;
  const activeCommand = currentIndex >= 0 ? matches[currentIndex] : undefined;
  const activeCommandId = activeCommand?.id;

  if (open !== previousOpen) {
    setPreviousOpen(open);
    if (open) {
      setQuery('');
      setActiveIndex(0);
    }
  }

  const restoreFocus = useCallback(() => {
    if (!restorePendingRef.current) return;
    restorePendingRef.current = false;
    const previous = previousFocusRef.current;
    if (previous?.isConnected && isAvailable(previous)) {
      previous.focus();
      if (document.activeElement === previous) return;
    }
    document.getElementById('main-content')?.focus();
  }, []);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    if (open) {
      const activeElement = document.activeElement;
      previousFocusRef.current = activeElement instanceof HTMLElement ? activeElement : null;
      restorePendingRef.current = true;
      if (!dialog.open) dialog.showModal();
      inputRef.current?.focus();
      return;
    }

    if (dialog.open) dialog.close();
    restoreFocus();
  }, [open, restoreFocus]);

  useEffect(
    () => () => {
      const dialog = dialogRef.current;
      if (dialog?.open) dialog.close();
      restoreFocus();
    },
    [restoreFocus]
  );

  useEffect(() => {
    if (open) activeOptionRef.current?.scrollIntoView({ block: 'nearest' });
  }, [activeCommandId, open]);

  const closePalette = useCallback(() => {
    const dialog = dialogRef.current;
    if (dialog?.open) dialog.close();
    restoreFocus();
    onClose();
  }, [onClose, restoreFocus]);

  const execute = useCallback(
    (command: Command | undefined) => {
      if (!command || command.enabled?.() === false) return;
      // Close first, which puts focus back where the user was: a command that
      // jumps takes focus only while it is still where the command began.
      closePalette();
      command.run();
    },
    [closePalette]
  );

  return (
    <dialog
      ref={dialogRef}
      className={styles.dialog}
      aria-label={label}
      aria-modal="true"
      onCancel={(event) => {
        // Native close requests (e.g. platform Escape handling) must route
        // through closePalette, or the open prop desyncs from the dialog.
        event.preventDefault();
        closePalette();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) closePalette();
      }}
      onKeyDown={(event) => {
        event.stopPropagation();

        // Keep the webview's default Print shortcut from firing when the user
        // presses Cmd/Ctrl+P while a picker dialog already owns focus.
        const mac = isMac();
        const exactPaletteModifier = mac
          ? event.metaKey && !event.ctrlKey
          : event.ctrlKey && !event.metaKey;
        if (exactPaletteModifier && !event.altKey && (event.key === 'p' || event.key === 'P')) {
          event.preventDefault();
          return;
        }

        switch (event.key) {
          case 'ArrowDown':
            event.preventDefault();
            if (matches.length) setActiveIndex((currentIndex + 1) % matches.length);
            break;
          case 'ArrowUp':
            event.preventDefault();
            if (matches.length) {
              setActiveIndex((currentIndex - 1 + matches.length) % matches.length);
            }
            break;
          case 'Home':
            event.preventDefault();
            if (matches.length) setActiveIndex(0);
            break;
          case 'End':
            event.preventDefault();
            if (matches.length) setActiveIndex(matches.length - 1);
            break;
          case 'Enter':
            event.preventDefault();
            execute(activeCommand);
            break;
          case 'Escape':
            event.preventDefault();
            closePalette();
            break;
          case 'Tab':
            event.preventDefault();
            inputRef.current?.focus();
            break;
        }
      }}
    >
      <input
        ref={inputRef}
        className={styles.search}
        role="combobox"
        aria-label={label}
        aria-autocomplete="list"
        aria-controls={listboxId}
        aria-expanded={open}
        aria-activedescendant={activeCommand ? `${id}-option-${activeCommand.id}` : undefined}
        spellCheck={false}
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize="off"
        placeholder={placeholder}
        value={query}
        onChange={(event) => {
          setQuery(event.target.value);
          setActiveIndex(0);
        }}
      />
      <div className={styles.results}>
        <ul id={listboxId} role="listbox" aria-label={listLabel} className={styles.list}>
          {matches.map((command, index) => {
            const selected = index === currentIndex;
            return (
              <li key={command.id}>
                <button
                  ref={selected ? activeOptionRef : undefined}
                  id={`${id}-option-${command.id}`}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  tabIndex={-1}
                  className={styles.option}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => execute(command)}
                >
                  <span className={styles.title}>{command.title}</span>
                  {command.shortcut && (
                    <kbd className={styles.shortcut}>{formatShortcut(command.shortcut)}</kbd>
                  )}
                </button>
              </li>
            );
          })}
        </ul>
      </div>
      {/* Keep the region mounted before its first update so WebKit reports
          the changed result count and selection. */}
      <div role="status" aria-live="polite" aria-atomic="true">
        {status &&
          (activeCommand ? (
            <div className={styles.count}>
              {status}
              <span className={styles.srOnly}>{` · ${activeCommand.title}`}</span>
            </div>
          ) : (
            <p className={styles.empty}>{status}</p>
          ))}
      </div>
    </dialog>
  );
}

// A retained tab can still contain the opener while another tab is shown.
function isAvailable(element: HTMLElement): boolean {
  for (let node: HTMLElement | null = element; node; node = node.parentElement) {
    if (node.hidden || node.hasAttribute('inert') || getComputedStyle(node).display === 'none')
      return false;
  }
  return true;
}
