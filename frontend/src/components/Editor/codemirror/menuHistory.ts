import { redo, undo } from '@codemirror/commands';
import { Prec, type Extension } from '@codemirror/state';
import { EditorView } from '@codemirror/view';

/**
 * Edit > Undo and Redo in the macOS menu bar are the native undo:/redo:
 * actions. WebKit replays them as a beforeinput historyUndo/historyRedo on the
 * element that took the typing, and since every visited file keeps its own
 * view that element can be a hidden editor. `history()` would then undo there
 * and autosave would write a file the user is not looking at (#784).
 *
 * Only the editor holding the page's focus acts on these events. Any other
 * view cancels the event and hands the command to that editor, or drops it
 * when no editor's text has focus. This compares document.activeElement
 * rather than view.hasFocus, which is also false whenever the window itself is
 * inactive.
 * Keyboard Cmd+Z never gets here: the keymap handles it in the focused view
 * first.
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
