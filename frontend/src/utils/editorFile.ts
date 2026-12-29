import { useIDEStore, type EditorFile } from '../stores/ideStore';
import { ReadFile } from '../wails/bindings';
import { currentEditorTicket, markBackgroundActivation } from './editorIntent';
import { getLanguageName } from './editorLanguage';
import { getFileNameFromPath, toNativeLocalPath } from './lspUri';

interface ReadFileResultLike {
  version: string;
  content: string;
  encoding: string;
  lineEndings: string;
}

function cleanSnapshot(file: ReadFileResultLike) {
  return {
    encoding: file.encoding,
    lineEndings: file.lineEndings,
    content: file.content,
    diskVersion: file.version,
    isModified: false,
  };
}

/** Builds the EditorFile object Firn stores for an opened file tab. */
export function createEditorFile(path: string, fileContent: ReadFileResultLike): EditorFile {
  const localPath = toNativeLocalPath(path);

  return {
    id: localPath,
    name: getFileNameFromPath(localPath),
    path: localPath,
    language: getLanguageName(localPath),
    ...cleanSnapshot(fileContent),
  };
}

function closeBinaryReplacement(file: EditorFile) {
  const state = useIDEStore.getState();
  const focused = document.activeElement;
  const ticket = currentEditorTicket();
  // A passive close must not bring Files in front of a merge, diff or settings.
  if (state.activeFileId === file.id) {
    const next = state.openFiles.findLast((f) => f !== file);
    if (next) markBackgroundActivation(next.id);
  }
  state.closeFile(file.id);
  state.showToast(`Closed ${file.name} because the file is now binary.`, 'error');

  // Restore only focus lost with the removed tab. Never focus another text
  // buffer while the user may still be typing into the one that closed.
  requestAnimationFrame(() => {
    const active = document.activeElement;
    if (
      ticket !== currentEditorTicket() ||
      focused?.isConnected ||
      (active && active !== document.body)
    )
      return;
    const tab = document.querySelector<HTMLElement>(
      '[aria-controls="editor-tabpanel"][aria-selected="true"]'
    );
    (tab ?? document.getElementById('main-content'))?.focus();
  });
}

/** Apply a watcher read only to the clean tab that started it. */
export async function reloadCleanEditorFile(file: EditorFile, isLatest: () => boolean) {
  // Edits, saves and reopening replace the tab object, even if it is clean again.
  const stillCurrent = () =>
    isLatest() && !file.isModified && useIDEStore.getState().openFiles.includes(file);
  try {
    const result = await ReadFile(file.path);
    if (!stillCurrent()) return;
    if (!result?.version) throw new Error('No disk version returned.');
    if (file.diskVersion === result.version) return;
    if (result.isBinary) return closeBinaryReplacement(file);
    // Publish one clean snapshot. A transient dirty edit would arm autosave.
    useIDEStore.setState((state) => ({
      openFiles: state.openFiles.map((f) => (f === file ? { ...f, ...cleanSnapshot(result) } : f)),
    }));
  } catch (err) {
    if (!stillCurrent()) return;
    const message = err instanceof Error ? err.message : String(err);
    useIDEStore.getState().showToast(`Failed to reload ${file.name}: ${message}`, 'error');
  }
}
