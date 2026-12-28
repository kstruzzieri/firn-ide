import { useRef, useState } from 'react';
import { useIDEStore, type EditorFile } from '../../stores/ideStore';
import { EditorConflictError, resolveEditorConflict } from '../../utils/fileWrites';
import { formatShortcut } from '../../utils/platform';
import styles from './SaveConflictNotice.module.css';

// Outside the collapsible Files panel so switching tabs or hiding the editor
// cannot hide a blocked save. Announcing a conflict must not interrupt typing.
export function SaveConflictNotices() {
  const files = useIDEStore((state) => state.openFiles);
  return (
    <div className={styles.notices}>
      {files.map(
        (file) =>
          file.diskConflict && (
            <SaveConflictNotice key={file.id} file={file} disk={file.diskConflict} />
          )
      )}
    </div>
  );
}

function SaveConflictNotice({
  file,
  disk,
}: {
  file: EditorFile;
  disk: NonNullable<EditorFile['diskConflict']>;
}) {
  const compare = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const previous = useRef<HTMLElement | null>(null);
  const [busy, setBusy] = useState(false);
  const [firstConflict] = useState(disk);
  const changedAgain = disk !== firstConflict;
  const missing = disk.version === 'missing';
  const closes = missing || disk.isBinary;
  const detail = missing ? 'The file was deleted.' : disk.isBinary ? 'The file is now binary.' : '';

  const resolve = async (choice: 'mine' | 'disk') => {
    if (busy) return;
    setBusy(true);
    try {
      await resolveEditorConflict(file, choice);
      if (previous.current?.isConnected) previous.current.focus();
      else document.getElementById('main-content')?.focus();
    } catch (error) {
      if (error instanceof EditorConflictError) {
        compare.current?.focus();
      } else {
        const message = error instanceof Error ? error.message : String(error);
        useIDEStore.getState().showToast(message, 'error');
      }
    } finally {
      setBusy(false);
    }
  };

  const back = () => {
    dialog.current?.close();
    compare.current?.focus();
  };

  return (
    <section
      className={styles.notice}
      aria-label={`Save conflict for ${file.path}`}
      onFocusCapture={(event) => {
        const from = event.relatedTarget;
        if (from instanceof HTMLElement && !event.currentTarget.contains(from))
          previous.current = from;
      }}
    >
      <p role="alert" key={disk.version}>
        {file.path} changed {changedAgain ? 'again ' : ''}outside Firn. {detail} Autosave paused.
        {closes ? ' Use disk closes this tab.' : ''} Press {formatShortcut('⌘S')} in this tab to
        review.
      </p>
      <button
        type="button"
        id={`compare-save-${file.id}`}
        ref={compare}
        onClick={() => dialog.current?.showModal()}
      >
        Compare
      </button>
      <button type="button" aria-disabled={busy} onClick={() => void resolve('mine')}>
        Keep mine
      </button>
      <button type="button" aria-disabled={busy} onClick={() => void resolve('disk')}>
        Use disk
      </button>
      <dialog
        ref={dialog}
        className={styles.dialog}
        aria-label={`Compare ${file.name}`}
        onCancel={(event) => {
          event.preventDefault();
          back();
        }}
      >
        <h2>{file.path}</h2>
        <div className={styles.copies}>
          <label>
            My edits
            <textarea readOnly value={file.content} />
          </label>
          {closes ? (
            <p>{detail}</p>
          ) : (
            <label>
              On disk at last check
              <textarea readOnly value={disk.content} />
            </label>
          )}
        </div>
        <button type="button" onClick={back}>
          Back
        </button>
      </dialog>
    </section>
  );
}
