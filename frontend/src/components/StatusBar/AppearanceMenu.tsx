import { useCallback, useEffect, useId, useRef, useState } from 'react';
import styles from './AppearanceMenu.module.css';
import { useEditorSyntaxTheme, useIDEStore } from '../../stores/ideStore';
import { useGolemStore } from '../../stores/golemStore';
import { SYNTAX_THEMES, SYNTAX_THEME_BY_ID } from '../../components/Editor/codemirror/palettes';
import type { GolemChatSurface } from '../../types/golem';

/** The Golem chat's two colour sets (#684 board M), in menu order. */
const CHAT_SURFACES: readonly { id: GolemChatSurface; label: string; hint: string }[] = [
  { id: 'quiet', label: 'Quiet', hint: 'default' },
  { id: 'ink', label: 'Ink', hint: 'darker' },
];

interface Choice {
  id: string;
  label: string;
  hint?: string;
}

interface Group {
  label: string;
  choices: readonly Choice[];
  active: string;
  choose(id: string): void;
}

/**
 * The status bar's Appearance menu. A custom popover (not a native `<select>`,
 * which the OS height-clips into a scrollbar when anchored at the bottom of the
 * window) so every choice always shows, opening upward. Global app state, so
 * it is always rendered regardless of whether a file is open.
 *
 * Two labelled listboxes: the editor theme, and the Golem chat's colours
 * (#684). Arrow keys move within a list, Tab moves to the other one (each list
 * keeps its chosen option as its one tab stop), Enter or Space chooses and
 * closes, Escape closes. The button still names the editor theme, the choice
 * most people change here.
 */
export function AppearanceMenu() {
  const editorTheme = useEditorSyntaxTheme();
  const setEditorTheme = useIDEStore((state) => state.setEditorSyntaxTheme);
  const chatSurface = useGolemStore((state) => state.chatSurface);
  const setChatSurface = useGolemStore((state) => state.setChatSurface);
  const editorLabel = SYNTAX_THEME_BY_ID.get(editorTheme)?.label ?? editorTheme;
  const chatLabel =
    CHAT_SURFACES.find((surface) => surface.id === chatSurface)?.label ?? chatSurface;
  const dialogId = useId();

  const groups: Group[] = [
    {
      label: 'Editor theme',
      choices: SYNTAX_THEMES,
      active: editorTheme,
      // The store ignores an id it does not know, so no cast can widen it.
      choose: (id) => setEditorTheme(id as typeof editorTheme),
    },
    {
      label: 'Golem chat',
      choices: CHAT_SURFACES,
      active: chatSurface,
      choose: (id) => setChatSurface(id as GolemChatSurface),
    },
  ];

  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const optionRefs = useRef<Array<Array<HTMLLIElement | null>>>([]);

  const close = useCallback((restoreFocus = false) => {
    setOpen(false);
    if (restoreFocus) triggerRef.current?.focus();
  }, []);

  // Close on click outside the menu.
  useEffect(() => {
    if (!open) return;
    const onPointer = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        close();
      }
    };
    document.addEventListener('mousedown', onPointer);
    return () => document.removeEventListener('mousedown', onPointer);
  }, [open, close]);

  // Opening lands on the chosen editor theme, as the theme picker always did.
  useEffect(() => {
    if (!open) return;
    const index = SYNTAX_THEMES.findIndex((theme) => theme.id === editorTheme);
    optionRefs.current[0]?.[Math.max(0, index)]?.focus();
  }, [open, editorTheme]);

  const moveFocus = (group: number, from: number, delta: number) => {
    const count = groups[group].choices.length;
    optionRefs.current[group]?.[(from + delta + count) % count]?.focus();
  };

  /** A list's chosen option: where Tab lands in it, wherever the arrows left focus. */
  const focusChosen = (group: number) => {
    const index = groups[group].choices.findIndex((choice) => choice.id === groups[group].active);
    optionRefs.current[group]?.[Math.max(0, index)]?.focus();
  };

  return (
    <div
      className={styles.picker}
      ref={containerRef}
      // Escape closes from anywhere in the menu, the button included: Shift+Tab
      // from the first list lands there with the menu still open.
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || !open) return;
        event.preventDefault();
        event.stopPropagation();
        close(true);
      }}
      onBlur={(event) => {
        if (!open) return;
        const nextTarget = event.relatedTarget;
        if (nextTarget instanceof Node && event.currentTarget.contains(nextTarget)) return;
        close();
      }}
    >
      <button
        type="button"
        ref={triggerRef}
        className={styles.trigger}
        // The visible theme name is part of the name (WCAG 2.5.3).
        aria-label={`Appearance, ${editorLabel}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? dialogId : undefined}
        title={`${editorLabel} · Golem chat: ${chatLabel}`}
        // Prevent macOS WebKit from blurring the open listbox with
        // relatedTarget=null before click toggles the button closed.
        onMouseDown={(event) => {
          if (open) event.preventDefault();
        }}
        onClick={() => setOpen((value) => !value)}
        onKeyDown={(event) => {
          if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
            event.preventDefault();
            if (open) focusChosen(0);
            else setOpen(true);
          }
        }}
      >
        <span className={styles.triggerLabel}>{editorLabel}</span>
        <span className={styles.chevron} aria-hidden="true">
          ▾
        </span>
      </button>

      {open && (
        // A dialog, not a listbox: it holds two of them. `tabIndex={-1}` keeps
        // clicks on headings or padding inside the container so blur doesn't
        // dismiss the popup.
        <div
          id={dialogId}
          className={styles.menu}
          role="dialog"
          aria-label="Appearance"
          tabIndex={-1}
        >
          {groups.map((group, groupIndex) => (
            <div key={group.label} className={styles.group}>
              {/* Seen, not read: the list below carries the same name. */}
              <p className={styles.groupLabel} aria-hidden="true">
                {group.label}
              </p>
              <ul className={styles.list} role="listbox" aria-label={group.label}>
                {group.choices.map((choice, index) => {
                  const selected = choice.id === group.active;
                  return (
                    <li
                      key={choice.id}
                      ref={(element) => {
                        optionRefs.current[groupIndex] ??= [];
                        optionRefs.current[groupIndex][index] = element;
                      }}
                      role="option"
                      aria-selected={selected}
                      aria-label={choice.hint ? `${choice.label}, ${choice.hint}` : undefined}
                      tabIndex={selected ? 0 : -1}
                      className={`${styles.option} ${selected ? styles.optionSelected : ''}`}
                      onClick={() => {
                        group.choose(choice.id);
                        close(true);
                      }}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter' || event.key === ' ') {
                          event.preventDefault();
                          group.choose(choice.id);
                          close(true);
                        } else if (event.key === 'ArrowDown') {
                          event.preventDefault();
                          moveFocus(groupIndex, index, 1);
                        } else if (event.key === 'ArrowUp') {
                          event.preventDefault();
                          moveFocus(groupIndex, index, -1);
                        } else if (event.key === 'Home') {
                          event.preventDefault();
                          optionRefs.current[groupIndex]?.[0]?.focus();
                        } else if (event.key === 'End') {
                          event.preventDefault();
                          optionRefs.current[groupIndex]?.[
                            groups[groupIndex].choices.length - 1
                          ]?.focus();
                        } else if (event.key === 'Tab') {
                          // The tab stop follows the list, not the option the
                          // arrows reached. Past the last list Tab leaves the
                          // menu, which closes it.
                          const next = groupIndex + (event.shiftKey ? -1 : 1);
                          if (next < 0) {
                            event.preventDefault();
                            triggerRef.current?.focus();
                          } else if (next < groups.length) {
                            event.preventDefault();
                            focusChosen(next);
                          } else {
                            // Clear tabIndex on the last list's options so a
                            // later selected option (e.g. Ink after Quiet)
                            // cannot intercept native Tab leaving the dialog.
                            for (const el of optionRefs.current[groupIndex] ?? []) {
                              if (el) el.tabIndex = -1;
                            }
                          }
                        }
                      }}
                    >
                      <span className={styles.check} aria-hidden="true">
                        {selected ? '✓' : ''}
                      </span>
                      {choice.label}
                      {choice.hint && (
                        <span className={styles.hint} aria-hidden="true">
                          {choice.hint}
                        </span>
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
