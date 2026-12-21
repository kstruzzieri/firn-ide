import { EventsOn } from '../wails/runtime';

const TEXT_INPUTS = new Set(['text', 'search', 'url', 'tel', 'email', 'password', 'number']);

// A field WebKit's own undo serves. Not a button or checkbox: WebKit's undo
// list is page-wide, so from there it would undo typing somewhere else. Not a
// terminal either: its hidden textarea has nothing of its own to undo.
function isTextField(el: Element | null): boolean {
  if (el instanceof HTMLTextAreaElement) {
    return !el.readOnly && !el.disabled && !el.classList.contains('xterm-helper-textarea');
  }
  if (el instanceof HTMLInputElement) {
    return TEXT_INPUTS.has(el.type) && !el.readOnly && !el.disabled;
  }
  return el instanceof HTMLElement && el.isContentEditable;
}

type HistoryCommand = 'undo' | 'redo';

/** Every window receives Edit commands. Only the IDE has CodeMirror editors. */
export function installMenuHistory(handleEditor?: (kind: HistoryCommand) => boolean): () => void {
  // Wails can queue a command behind a large event. Drop it if focus has
  // moved since Go stamped the command in Unix milliseconds (#786).
  let focusMovedAt = 0;
  const noteFocusMove = () => {
    focusMovedAt = Date.now();
  };
  const runMenuHistory = (kind: HistoryCommand, sentAt: number) => {
    if (focusMovedAt > sentAt || handleEditor?.(kind)) return;
    if (isTextField(document.activeElement)) document.execCommand(kind);
  };

  document.addEventListener('focusin', noteFocusMove, true);
  document.addEventListener('focusout', noteFocusMove, true);
  const offUndo = EventsOn<number>('edit:undo', (sentAt) => runMenuHistory('undo', sentAt));
  const offRedo = EventsOn<number>('edit:redo', (sentAt) => runMenuHistory('redo', sentAt));
  return () => {
    document.removeEventListener('focusin', noteFocusMove, true);
    document.removeEventListener('focusout', noteFocusMove, true);
    offUndo();
    offRedo();
  };
}
