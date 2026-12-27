import type { KeyboardEvent } from 'react';

/**
 * Keyboard movement for a modal dialog with exactly two buttons.
 *
 * With two buttons no roving index is needed: Tab, Shift+Tab and the arrow keys
 * all hand focus to the other button, so every move wraps by construction and
 * stays on the dialog's two actions, whatever the webview's own Tab order does.
 * Chords are left to the platform.
 */
export function moveTwoButtonDialogFocus(
  event: KeyboardEvent<HTMLDialogElement>,
  first: HTMLButtonElement | null,
  second: HTMLButtonElement | null
): void {
  if (event.metaKey || event.ctrlKey || event.altKey) return;
  if (!['Tab', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
  event.preventDefault();
  (document.activeElement === first ? second : first)?.focus();
}
