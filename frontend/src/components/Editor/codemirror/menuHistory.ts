import { redo, undo } from '@codemirror/commands';
import { Prec, type Extension } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { EventsOn } from '../../../wails/runtime';

/**
 * WebKit keeps one undo list for the whole page and replays an entry as a
 * beforeinput historyUndo/historyRedo on the element that took the typing.
 * Since every visited file keeps its own view, that element can be a hidden
 * editor: `history()` would then undo there and autosave would write a file
 * the user is not looking at (#784).
 *
 * The macOS menu's Undo and Redo no longer reach WebKit's list for an editor
 * (#786, `installMenuHistory`), but they still do for any other text field,
 * whose own undo is WebKit's, and that entry can be typing in an editor. So
 * only the editor holding the page's focus acts on these events. Any other
 * view cancels the event and hands the command to that editor, or drops it
 * when no editor's text has focus. This compares document.activeElement
 * rather than view.hasFocus, which is also false whenever the window itself is
 * inactive.
 */
export function focusedMenuHistory(): Extension {
  return Prec.highest(
    EditorView.domEventHandlers({
      beforeinput(event, view) {
        const command =
          event.inputType === 'historyUndo'
            ? undo
            : event.inputType === 'historyRedo'
              ? redo
              : null;
        if (!command) return false;
        const focused = focusedEditor();
        if (focused === view) return false;
        event.preventDefault();
        if (focused) command(focused);
        return true;
      },
    })
  );
}

// The editor whose text holds focus. Focus in a field inside an editor (its
// Find box) counts as none, so a menu Undo never edits text the user is not in.
function focusedEditor(): EditorView | null {
  const active = document.activeElement;
  const editor = active?.closest('.cm-editor');
  const view = editor instanceof HTMLElement ? EditorView.findFromDOM(editor) : null;
  return view?.contentDOM === active ? view : null;
}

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

// When focus last moved, in Unix ms like the menu's own stamp.
let focusMovedAt = 0;
const noteFocusMove = () => {
  focusMovedAt = Date.now();
};

/**
 * Edit > Undo or Redo from the macOS menu bar, which Go sends as edit:undo or
 * edit:redo to the window in front, stamped with when the item ran (#786). An
 * editor's text runs CodeMirror's own command, so the menu does exactly what
 * Cmd+Z does there; any other text field gets WebKit's undo, as before; with
 * no text focus nothing happens. Wails can deliver the event late (behind a
 * large one), so a command that arrives after focus has moved is dropped
 * rather than applied to whatever has focus now.
 */
export function runMenuHistory(kind: 'undo' | 'redo', sentAt: number): void {
  if (focusMovedAt > sentAt) return;
  const editor = focusedEditor();
  if (editor) {
    (kind === 'undo' ? undo : redo)(editor);
    return;
  }
  if (isTextField(document.activeElement)) document.execCommand(kind);
}

/** Once per window: every Firn window shares the application menu. */
export function installMenuHistory(): () => void {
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
