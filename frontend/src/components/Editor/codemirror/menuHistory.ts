import { redo, undo } from '@codemirror/commands';
import { Prec, type Extension } from '@codemirror/state';
import { EditorView } from '@codemirror/view';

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

// Consume the command even when the editor's history is empty. Falling
// through to WebKit would spend an unrelated page-wide undo step (#786).
export function runEditorHistory(kind: 'undo' | 'redo'): boolean {
  const editor = focusedEditor();
  if (!editor) return false;
  (kind === 'undo' ? undo : redo)(editor);
  return true;
}
