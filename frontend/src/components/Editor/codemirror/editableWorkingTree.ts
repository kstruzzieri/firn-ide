/**
 * Editable working-tree side of the git diff viewer (issue #169).
 *
 * The working tree is the only side of a diff that is a live file rather than a
 * revision snapshot, so it is the only side the user may edit — and only in an
 * unstaged diff, where the right pane shows the working tree (in a staged diff
 * the right pane is the index snapshot). Edits route to a single source of
 * truth: the open editor buffer if the file is open (the diff already reads that
 * buffer), else straight to disk. Extracted from GitDiffView so the persist +
 * update-listener wiring is unit-testable without a live CodeMirror view.
 */
import { EditorView, type ViewUpdate } from '@codemirror/view';
import { Prec, type EditorState, type Extension } from '@codemirror/state';
import type { DiffSession } from '../../../stores/gitStore';
import { useIDEStore } from '../../../stores/ideStore';
import {
  isWritableFormat,
  openBufferText,
  pendingWorkingTreeEdit,
  queueWorkingTreeEdit,
} from '../../../utils/fileWrites';
import { externalDocUpdate, reconcileDoc } from './reconcileDoc';

/**
 * Whether the working-tree (right) pane of this diff is editable: only an
 * unstaged, textual, in-size diff qualifies. Staged (HEAD → index), binary, and
 * too-large diffs stay read-only on both sides.
 */
export function isWorkingTreeEditable(session: DiffSession): boolean {
  return (
    session.context === 'unstaged' &&
    !session.binary &&
    !session.truncated &&
    isWritableFormat(session.worktreeEncoding, session.worktreeLineEndings)
  );
}

/**
 * Persist an edit to the working-tree side of a diff. If the file is open in the
 * editor, route the edit through its buffer so the editor and the diff stay a
 * single source of truth — autosave then debounces the write to disk and the
 * FS-watcher-driven git refresh repaints the diff.
 */
export function persistWorkingTreeEdit(
  session: DiffSession,
  content: string,
  onSaved?: () => void
): void {
  // The shared queue routes to an open buffer when present, otherwise to a
  // debounced, per-path serialized disk write.
  const encoding = session.worktreeEncoding;
  const lineEndings = session.worktreeLineEndings;
  if (encoding === undefined || lineEndings === undefined) {
    // Unreachable while isWorkingTreeEditable gates the listener, but if that
    // invariant ever breaks this drops user keystrokes — scream, don't swallow.
    useIDEStore.getState().showToast(`Cannot save ${session.path}: unknown file encoding`, 'error');
    return;
  }
  queueWorkingTreeEdit({
    absPath: session.absPath,
    displayPath: session.path,
    content,
    encoding,
    lineEndings,
    onSaved,
  });
}

/**
 * The open buffer's text when the pane is behind it, else null. The pane shows
 * the buffer as the last refresh read it, and the user may have saved from the
 * editor since, or another program changed the file.
 */
function newerBuffer(session: DiffSession, shown: EditorState): string | null {
  const buffer = openBufferText(session.absPath);
  if (buffer === undefined) return null;
  const pane = shown.doc.toString();
  // The buffer can be the older one: it was read from disk while an edit made
  // here waited to be written there.
  if (pendingWorkingTreeEdit(session.absPath)?.content === pane) return null;
  const text = buffer.includes('\r') ? shown.toText(buffer).toString() : buffer;
  return text === pane ? null : text;
}

/**
 * A CodeMirror extension for the working-tree pane that persists edits as they
 * happen. Attach it to the right pane only, and only when the diff is editable
 * (see isWorkingTreeEditable). Non-doc updates (scroll, selection, folding) are
 * ignored so only real edits write back.
 *
 * An edit writes the pane's whole text over the file, so a pane behind the open
 * buffer would erase what it does not show. The key, paste or drop that finds it
 * behind only brings it up to date: the text it was aimed at may have moved, and
 * the selection may be gone.
 */
export function workingTreeEditListener(
  session: DiffSession,
  onEdit?: () => void,
  onSaved?: () => void
): Extension {
  const catchUp = (view: EditorView, shown: EditorState): boolean => {
    const newer = newerBuffer(session, shown);
    if (newer === null) return false;
    reconcileDoc(view, newer);
    useIDEStore
      .getState()
      .showToast(
        `${session.path} changed since this diff was read. The diff is up to date now; make that edit again.`,
        'info'
      );
    return true;
  };
  const instead = (_event: Event, view: EditorView) => catchUp(view, view.state);
  return [
    // Before the key bindings, which would edit the older text.
    Prec.highest(
      EditorView.domEventHandlers({
        keydown: (event, view) =>
          // A modifier only starts a shortcut: the shortcut's own key has to be the
          // one that finds the pane behind.
          !['Alt', 'Control', 'Meta', 'Shift'].includes(event.key) && instead(event, view),
        beforeinput: instead,
        cut: instead,
        paste: instead,
        drop: instead,
      })
    ),
    EditorView.updateListener.of((update: ViewUpdate) => {
      const externallyReconciled = update.transactions.some(
        (transaction) => transaction.annotation(externalDocUpdate) === true
      );
      if (!update.docChanged || externallyReconciled) return;
      // An edit no input came before, such as a button's.
      if (catchUp(update.view, update.startState)) return;
      onEdit?.();
      persistWorkingTreeEdit(session, update.state.doc.toString(), onSaved);
    }),
  ];
}
