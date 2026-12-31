import { act, fireEvent, render, renderHook, screen, within } from '@testing-library/react';
import { EditorView } from '@codemirror/view';
import { Editor } from '../../../components/Editor';
import { Header } from '../../../components/Header';
import { useAutosave } from '../../../hooks/useAutosave';
import { useOpenFolder } from '../../../hooks/useOpenFolder';
import { useKeyboardShortcuts } from '../../../hooks/useKeyboardShortcuts';
import { isMac } from '../../../utils/platform';
import { useLSPDocumentSync } from '../../../hooks/useLSPDocumentSync';
import { confirmMergeLeave, useGitStore } from '../../../stores/gitStore';
import { useIDEStore, type EditorFile } from '../../../stores/ideStore';
import { queueWorkingTreeEdit } from '../../../utils/fileWrites';
import { reloadCleanEditorFile } from '../../../utils/editorFile';
import { ensureEditorFileOpen } from '../../../utils/editorNavigation';
import { openWorkspaceByPath } from '../../../utils/workspace';
import { CancellablePromise, WindowSetTitle } from '../../../wails/runtime';
import {
  GitConflictState,
  GitStageConflictResult,
  GitWriteConflictResult,
  OpenFolderDialog,
  ReadFile,
  LSPDidChange,
  LSPDidClose,
  LSPDidOpen,
  LSPDidSave,
  SaveEditorFile,
} from '../../../wails/bindings';

jest.mock('../../../wails/bindings', () => ({
  OpenFolderDialog: jest.fn(),
  ReadFile: jest.fn(),
  ReadDirectoryShallow: jest.fn().mockResolvedValue([]),
  SetLSPWorkspaceRoot: jest.fn().mockResolvedValue(undefined),
  LSPDidOpen: jest.fn().mockResolvedValue(undefined),
  LSPDidChange: jest.fn().mockResolvedValue(undefined),
  LSPDidSave: jest.fn().mockResolvedValue(undefined),
  LSPDidClose: jest.fn().mockResolvedValue(undefined),
  lsp: { TextDocumentContentChangeEvent: jest.fn((change) => change) },
  SaveEditorFile: jest.fn().mockResolvedValue({ version: 'written' }),
  GitConflictState: jest.fn(),
  GitWriteConflictResult: jest
    .fn()
    .mockResolvedValue({ applied: true, sourceVersion: 'written', fileVersion: 'merged-bytes' }),
  GitStageConflictResult: jest.fn().mockResolvedValue({ applied: true }),
  GitStatus: jest.fn().mockResolvedValue({ isRepo: true, repoRoot: '/w', files: [] }),
}));

const path = '/w/a.ts';
const initial = 'const n = 1;\n';
const conflict = '<<<<<<< HEAD\nconst n = 1;\n=======\nconst n = 2;\n>>>>>>> feature\n';

function file(name: string, content: string): EditorFile {
  return {
    name,
    id: `/w/${name}`,
    path: `/w/${name}`,
    language: name.endsWith('.ts') ? 'typescript' : 'markdown',
    encoding: 'utf-8',
    lineEndings: 'lf',
    content,
    diskVersion: 'base',
    isModified: false,
  };
}

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () => new DOMRect();
});

afterAll(() => {
  Reflect.deleteProperty(Range.prototype, 'getClientRects');
  Reflect.deleteProperty(Range.prototype, 'getBoundingClientRect');
});

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  useGitStore.getState().resetForWorkspace('/w');
  useIDEStore.setState({
    ...useIDEStore.getInitialState(),
    workspace: { path: '/w', name: 'w' },
    updateFileContent: jest.fn(useIDEStore.getInitialState().updateFileContent),
  });
});

afterEach(() => {
  jest.useRealTimers();
});

async function hideFile(content: string) {
  renderHook(() => {
    useLSPDocumentSync();
    useAutosave();
  });
  await act(async () => useIDEStore.getState().openFile(file('a.ts', content)));
  expect(LSPDidOpen).toHaveBeenCalledWith(path, 'typescript', 1, content);
  render(<Editor />);
  const pane = document.querySelector<HTMLElement>(`[data-file-id="${path}"]`)!;
  expect(pane).toBeInTheDocument();
  const view = EditorView.findFromDOM(pane.querySelector<HTMLElement>('.cm-editor')!)!;
  expect(view.state.doc.toString()).toBe(content);
  act(() => useIDEStore.getState().openFile(file('other.md', 'notes')));
  expect(pane).not.toBeVisible();
  return view;
}

async function expectSynced(view: EditorView, content: string, expectedEdits = 1) {
  // Settle both the LSP change debounce and any autosave, including their promises.
  await act(async () => jest.advanceTimersByTimeAsync(2000));
  expect(view.dom).toBeInTheDocument();
  expect(view.dom).not.toBeVisible();
  expect(view.state.doc.toString()).toBe(content);
  act(() => useIDEStore.getState().setActiveFile(path));
  expect(view.dom).toBeVisible();
  await act(async () => jest.advanceTimersByTimeAsync(2000));

  // An echo would count as an extra edit even if the same-text guard suppressed a write.
  expect(useIDEStore.getState().updateFileContent).toHaveBeenCalledTimes(expectedEdits);
  expect(useIDEStore.getState().openFiles.find((f) => f.id === path)?.isModified).toBe(false);
  expect(LSPDidOpen).toHaveBeenCalledTimes(1);
  expect(LSPDidClose).not.toHaveBeenCalled();
  expect(jest.mocked(LSPDidChange).mock.calls).toEqual([[path, 2, [{ text: content }]]]);
  expect(jest.mocked(LSPDidSave).mock.calls).toEqual([[path]]);
  const change = jest.mocked(LSPDidChange).mock.invocationCallOrder[0];
  expect(change).toBeGreaterThan(jest.mocked(LSPDidOpen).mock.invocationCallOrder[0]);
  expect(change).toBeLessThan(jest.mocked(LSPDidSave).mock.invocationCallOrder[0]);
}

it('a diff edit reaches the hidden buffer, LSP and autosave exactly once', async () => {
  const view = await hideFile(initial);
  const content = 'const n = 2;\n';
  act(() =>
    queueWorkingTreeEdit({
      absPath: path,
      displayPath: 'a.ts',
      content,
      encoding: 'utf-8',
      lineEndings: 'lf',
    })
  );
  await expectSynced(view, content);
  expect(jest.mocked(SaveEditorFile).mock.calls).toEqual([[path, content, 'utf-8', 'lf', 'base']]);
  const write = jest.mocked(SaveEditorFile).mock.invocationCallOrder[0];
  expect(write).toBeGreaterThan(jest.mocked(LSPDidChange).mock.invocationCallOrder[0]);
  expect(write).toBeLessThan(jest.mocked(LSPDidSave).mock.invocationCallOrder[0]);
});

it('a watcher reload updates the hidden buffer and LSP without writing back to disk', async () => {
  const view = await hideFile(initial);
  const content = '// from disk\n' + initial;
  const file = useIDEStore.getState().openFiles.find((f) => f.id === path)!;
  jest.mocked(ReadFile).mockResolvedValueOnce({
    content,
    version: 'replacement',
    encoding: 'utf-16le',
    lineEndings: 'lf',
    size: 2 + content.length * 2,
    isBinary: false,
  });
  await act(async () => reloadCleanEditorFile(file, () => true));
  expect(useIDEStore.getState().activeFileId).toBe('/w/other.md');
  await expectSynced(view, content, 0);
  expect(SaveEditorFile).not.toHaveBeenCalled();
});

const binary = {
  content: 'ab\0ÿ\n',
  version: 'binary',
  encoding: 'latin-1',
  lineEndings: 'none',
  size: 5,
  isBinary: true,
};

it('returns focus to the surviving tab after binary replacement and allows a valid reopen', async () => {
  const view = await hideFile(initial);
  act(() => useIDEStore.getState().setActiveFile(path));
  act(() => view.focus());
  expect(view.contentDOM).toHaveFocus();
  const file = useIDEStore.getState().openFiles.find((f) => f.id === path)!;
  jest.mocked(ReadFile).mockResolvedValueOnce(binary).mockResolvedValueOnce(binary);
  await act(async () => reloadCleanEditorFile(file, () => true));
  await act(async () => jest.advanceTimersByTimeAsync(50));
  expect(view.dom).not.toBeInTheDocument();
  expect(screen.getByRole('tab', { name: 'other.md' })).toHaveFocus();
  await act(async () => {
    expect(await ensureEditorFileOpen(path)).toBeNull();
  });
  fireEvent.blur(window);
  await act(async () => jest.advanceTimersByTimeAsync(2000));
  expect(SaveEditorFile).not.toHaveBeenCalled();
  jest.mocked(ReadFile).mockResolvedValueOnce({
    content: 'valid\n',
    version: 'valid',
    encoding: 'utf-8',
    lineEndings: 'lf',
    size: 6,
    isBinary: false,
  });
  await act(async () => {
    expect(await ensureEditorFileOpen(path)).toMatchObject({
      content: 'valid\n',
      diskVersion: 'valid',
    });
  });
});

it('restores focus after binary replacement when activeElement becomes null', async () => {
  const view = await hideFile(initial);
  act(() => useIDEStore.getState().setActiveFile(path));
  act(() => view.focus());
  expect(view.contentDOM).toHaveFocus();
  const file = useIDEStore.getState().openFiles.find((f) => f.id === path)!;
  jest.mocked(ReadFile).mockResolvedValueOnce(binary);
  await act(async () => reloadCleanEditorFile(file, () => true));
  const tab = screen.getByRole('tab', { name: 'other.md' });
  const focusSpy = jest.spyOn(tab, 'focus');
  const activeSpy = jest.spyOn(document, 'activeElement', 'get').mockReturnValue(null);
  try {
    await act(async () => jest.advanceTimersByTimeAsync(50));
    expect(focusSpy).toHaveBeenCalledTimes(1);
  } finally {
    activeSpy.mockRestore();
    focusSpy.mockRestore();
  }
});

async function openMerge({ sides = false } = {}) {
  const state: Awaited<ReturnType<typeof GitConflictState>> = {
    sourceVersion: 'initial',
    stages: {
      path: 'a.ts',
      base: null,
      binary: false,
      ours: { hash: 'abc', mode: '100644', size: 13 },
      theirs: { hash: 'def', mode: '100644', size: 13 },
    },
    heads: {
      operation: 'merge',
      ours: { label: 'HEAD', hash: '123', subject: 'ours' },
      theirs: { label: 'feature', hash: '456', subject: 'theirs' },
    },
    snapshot: sides
      ? undefined
      : {
          content: conflict,
          encoding: 'utf-8',
          lineEndings: 'lf',
          regions: [
            {
              index: 0,
              startLine: 1,
              endLine: 5,
              ours: ['const n = 1;'],
              theirs: ['const n = 2;'],
              base: [],
              hasBase: false,
              oursLabel: 'HEAD',
              theirLabel: 'feature',
            },
          ],
        },
  };
  jest.mocked(GitConflictState).mockResolvedValue(state);
  await act(async () => {
    const store = useGitStore.getState();
    expect(await store.openMergeResolution('a.ts', ['a.ts'])).toBe(true);
  });
  return state;
}

it('does not displace a focused merge when a file behind it becomes binary', async () => {
  await hideFile(initial);
  const behind = useIDEStore.getState().openFiles.find((f) => f.name === 'other.md')!;
  await openMerge();
  const edit = screen.getByRole('button', { name: 'Edit manually' });
  act(() => edit.focus());
  jest.mocked(ReadFile).mockResolvedValueOnce(binary);
  await act(async () => reloadCleanEditorFile(behind, () => true));
  await act(async () => jest.advanceTimersByTimeAsync(50));
  expect(useIDEStore.getState().activeFileId).toBe(path);
  expect(edit).toBeVisible();
  expect(edit).toHaveFocus();
  expect(SaveEditorFile).not.toHaveBeenCalled();
});

it('leaves a pristine merge without a prompt or a write', async () => {
  render(<Editor />);
  await openMerge();
  expect(screen.getByText('1 unresolved')).toBeVisible();
  await act(async () => openWorkspaceByPath('/other'));
  expect(screen.queryByRole('alertdialog')).toBeNull();
  expect(useIDEStore.getState().workspace?.path).toBe('/other');
  expect(GitWriteConflictResult).not.toHaveBeenCalled();
  expect(GitStageConflictResult).not.toHaveBeenCalled();
});

it('Recent asks before switching away from a manually edited merge', async () => {
  render(<Editor />);
  await openMerge();
  fireEvent.click(screen.getByRole('button', { name: 'Edit manually' }));
  const result = EditorView.findFromDOM(document.querySelector<HTMLElement>('.cm-editor')!)!;
  act(() => result.dispatch({ changes: { from: 0, insert: 'my edit' } }));
  const draft = result.state.doc.toString();
  result.focus();
  expect(screen.getByText('0 unresolved')).toBeInTheDocument();
  const before = useIDEStore.getState();
  let switching!: Promise<void>;
  act(() => {
    switching = openWorkspaceByPath('/other');
  });
  expect(useIDEStore.getState().workspace).toBe(before.workspace);
  expect(useIDEStore.getState().runEventsPaused).toBe(false);
  expect(useIDEStore.getState().recentWorkspaces).toBe(before.recentWorkspaces);
  expect(WindowSetTitle).not.toHaveBeenCalled();
  expect(screen.getByRole('alertdialog', { name: 'Discard your merge decisions?' })).toBeVisible();
  const keep = screen.getByRole('button', { name: 'Keep working' });
  expect(keep).toHaveFocus();
  // The global Open Folder shortcut is still registered over a modal.
  const picker = renderHook(useOpenFolder);
  await act(async () => picker.result.current.openFolder());
  expect(OpenFolderDialog).not.toHaveBeenCalled();
  fireEvent.click(keep);
  // The switch resumes after the answer: assert once it has had its chance.
  await act(async () => switching);
  expect(result.contentDOM).toHaveFocus();
  expect(result.state.doc.toString()).toBe(draft);
  expect(screen.getByText('0 unresolved')).toBeInTheDocument();
  expect(useGitStore.getState().mergeSession).toMatchObject({ decisions: { 0: 'M' } });
  expect(useIDEStore.getState().workspace).toBe(before.workspace);
  expect(GitWriteConflictResult).not.toHaveBeenCalled();
  expect(GitStageConflictResult).not.toHaveBeenCalled();
});

it('rejects a stale discard if a new choice lands before the switch resumes', async () => {
  render(<Editor />);
  await openMerge();
  fireEvent.click(screen.getByRole('button', { name: 'Take Incoming' }));
  act(() => {
    openWorkspaceByPath('/other');
  });
  await act(async () => {
    useGitStore.getState().confirmMergeClose();
    useGitStore.getState().recordDecision(0, 'C');
  });
  expect(WindowSetTitle).not.toHaveBeenCalled();
  expect(useIDEStore.getState().workspace?.path).toBe('/w');
  expect(useGitStore.getState().mergeSession).toMatchObject({ decisions: { 0: 'C' } });
  // The user pressed Discard and switch; a switch that then does not happen
  // has to say so.
  expect(useIDEStore.getState().toast).toMatchObject({
    type: 'info',
    message: expect.stringContaining('did not switch folders'),
  });
});

it('says to answer the open question when another exit is tried over it', async () => {
  render(<Editor />);
  await openMerge();
  fireEvent.click(screen.getByRole('button', { name: 'Take Current' }));
  fireEvent.click(screen.getByRole('button', { name: 'Close merge resolution' }));
  expect(screen.getByRole('button', { name: 'Discard and close' })).toBeInTheDocument();

  const dialog = screen.getByRole('alertdialog');
  const reminder = within(dialog).getByRole('status');
  expect(reminder).toBeEmptyDOMElement();

  // Quit, as App's close guard asks it. The dialog itself says what to do: the
  // page behind a modal is inert, so a toast there reaches nobody.
  act(() => {
    expect(confirmMergeLeave('quit')).toBe(false);
  });
  expect(reminder).toHaveTextContent('Answer this question first.');
  expect(useIDEStore.getState().toast).toBeNull();

  const picker = renderHook(useOpenFolder);
  await act(async () => picker.result.current.openFolder());
  expect(OpenFolderDialog).not.toHaveBeenCalled();

  expect(screen.getAllByRole('alertdialog')).toEqual([dialog]);
});

// The picker lock is still held while its own prompt is open, and must not
// swallow the second request before the prompt can answer it.
it('a repeated Open Folder over its own discard prompt gets the reminder', async () => {
  render(<Editor />);
  await openMerge();
  fireEvent.click(screen.getByRole('button', { name: 'Take Current' }));
  const { result } = renderHook(useOpenFolder);
  jest.mocked(OpenFolderDialog).mockResolvedValueOnce('/next');
  let opening!: Promise<void>;
  await act(async () => {
    opening = result.current.openFolder();
  });
  const reminder = within(screen.getByRole('alertdialog')).getByRole('status');
  expect(reminder).toBeEmptyDOMElement();

  await act(async () => result.current.openFolder());
  expect(reminder).toHaveTextContent('Answer this question first.');
  expect(OpenFolderDialog).toHaveBeenCalledTimes(1);

  fireEvent.click(screen.getByRole('button', { name: 'Keep working' }));
  await act(async () => opening);
  expect(useIDEStore.getState().workspace?.path).toBe('/w');
});

it('the Open Folder shortcut over a discard prompt gets the reminder, not the picker', async () => {
  render(<Editor />);
  await openMerge();
  fireEvent.click(screen.getByRole('button', { name: 'Take Current' }));
  fireEvent.click(screen.getByRole('button', { name: 'Close merge resolution' }));
  const reminder = within(screen.getByRole('alertdialog')).getByRole('status');
  renderHook(() => useKeyboardShortcuts(useOpenFolder().openFolder, jest.fn(), jest.fn(), false));

  const shortcut = new KeyboardEvent('keydown', {
    key: 'o',
    metaKey: isMac(),
    ctrlKey: !isMac(),
    bubbles: true,
    cancelable: true,
  });
  await act(async () => {
    window.dispatchEvent(shortcut);
  });
  // Still taken from the webview, which has its own use for the key.
  expect(shortcut.defaultPrevented).toBe(true);
  expect(OpenFolderDialog).not.toHaveBeenCalled();
  expect(reminder).toHaveTextContent('Answer this question first.');
  expect(useGitStore.getState().mergeSession).toMatchObject({ decisions: { 0: 'C' } });
});

it('asks before leaving a whole-file side choice', async () => {
  render(<Editor />);
  await openMerge({ sides: true });
  act(() => useGitStore.getState().selectMergeSide('ours'));
  let switching!: Promise<void>;
  act(() => {
    switching = openWorkspaceByPath('/other');
  });
  fireEvent.click(screen.getByRole('button', { name: 'Keep working' }));
  // The switch resumes after the answer: assert once it has had its chance.
  await act(async () => switching);
  expect(useGitStore.getState().mergeSession).toMatchObject({ selectedSide: 'ours' });
  expect(useIDEStore.getState().workspace?.path).toBe('/w');
});

it('an open overwrite question cannot approve a newer change reported by the watcher', async () => {
  render(<Editor />);
  const state = await openMerge();
  fireEvent.click(screen.getByRole('button', { name: 'Take Current' }));
  const reportChange = async (sourceVersion: string) => {
    jest.mocked(GitConflictState).mockResolvedValue({ ...state, sourceVersion });
    await act(async () => useGitStore.getState().notifyMergeFileChanged(path));
  };
  await reportChange('outside');
  fireEvent.click(screen.getByRole('button', { name: 'Keep working' }));
  const write = screen.getByRole('button', { name: 'Write & stage' });
  write.focus();
  fireEvent.click(write);
  await reportChange('newer');
  await act(async () =>
    fireEvent.click(screen.getByRole('button', { name: 'Overwrite and stage' }))
  );

  expect(GitWriteConflictResult).not.toHaveBeenCalled();
  expect(GitStageConflictResult).not.toHaveBeenCalled();
  expect(useGitStore.getState().mergeSession).toMatchObject({
    decisions: { 0: 'C' },
    external: { observedVersion: 'newer', hidden: false },
  });
  expect(useIDEStore.getState().toast?.message).toContain('Nothing was written or staged');
  expect(write).toHaveFocus();
  expect(screen.queryByRole('alertdialog')).toBeNull();
});

it('keeps the result of a failed save behind both exits', async () => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  render(<Editor />);
  await openMerge();
  fireEvent.click(screen.getByRole('button', { name: 'Take Current' }));
  jest.mocked(GitWriteConflictResult).mockRejectedValueOnce(new Error('no space left on device'));
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Write & stage' })));
  expect(useIDEStore.getState().toast?.message).toContain('no space left on device');
  expect(useGitStore.getState().mergeSession).toMatchObject({ decisions: { 0: 'C' }, dirty: true });

  let switching!: Promise<void>;
  act(() => {
    switching = openWorkspaceByPath('/other');
  });
  fireEvent.click(screen.getByRole('button', { name: 'Keep working' }));
  await act(async () => switching);
  expect(useIDEStore.getState().workspace?.path).toBe('/w');

  let quit!: ReturnType<typeof confirmMergeLeave>;
  act(() => {
    quit = confirmMergeLeave('quit');
  });
  fireEvent.click(screen.getByRole('button', { name: 'Keep working' }));
  await expect(quit).resolves.toBe(false);
  expect(useGitStore.getState().mergeSession).toMatchObject({ decisions: { 0: 'C' }, dirty: true });
  expect(GitStageConflictResult).not.toHaveBeenCalled();
});

it('Open Folder protects a hidden choice and only the first requested switch runs', async () => {
  render(<Editor />);
  await openMerge();
  fireEvent.click(screen.getByRole('button', { name: 'Take Current' }));
  act(() => {
    useIDEStore.getState().openFile(file('notes.md', 'notes'));
    useGitStore.getState().setEditorFocus('file');
  });
  const invoker = screen.getByRole('tab', { name: /notes.md/ });
  invoker.focus();
  const { result } = renderHook(useOpenFolder);
  jest.mocked(OpenFolderDialog).mockResolvedValueOnce('').mockResolvedValueOnce('/next');
  await act(async () => {
    await result.current.openFolder();
    await openWorkspaceByPath('/w/');
  });
  expect(screen.queryByRole('alertdialog')).toBeNull();
  let opening!: Promise<void>;
  await act(async () => {
    opening = result.current.openFolder();
  });
  const dialog = screen.getByRole('alertdialog');
  expect(dialog).toBeVisible();
  expect(screen.getByRole('button', { name: 'Keep working' })).toHaveFocus();
  fireEvent(dialog, new Event('cancel', { cancelable: true }));
  await opening;
  expect(invoker).toHaveFocus();
  expect(useGitStore.getState().mergeSession).toMatchObject({ decisions: { 0: 'C' } });
  expect(useGitStore.getState().mergeFocused).toBe(false);
  expect(WindowSetTitle).not.toHaveBeenCalled();

  jest.mocked(OpenFolderDialog).mockResolvedValueOnce('/next');
  await act(async () => {
    opening = result.current.openFolder();
  });
  await act(async () => {
    await openWorkspaceByPath('/ignored');
  });
  fireEvent.click(screen.getByRole('button', { name: 'Discard and switch' }));
  await act(async () => opening);
  expect(useIDEStore.getState().workspace?.path).toBe('/next');
  expect(WindowSetTitle).toHaveBeenCalledTimes(1);
  expect(GitWriteConflictResult).not.toHaveBeenCalled();
  expect(GitStageConflictResult).not.toHaveBeenCalled();
});

it.each(['Open Folder', 'Recent'])(
  '%s keeps the merge and editor drafts if a save conflicts after discard approval',
  async (source) => {
    render(<Editor />);
    await openMerge();
    fireEvent.click(screen.getByRole('button', { name: 'Take Current' }));
    act(() => {
      useIDEStore.getState().openFile(file('notes.md', 'base'));
      useIDEStore.getState().updateFileContent('/w/notes.md', 'draft');
    });
    const { result } = renderHook(useOpenFolder);
    if (source === 'Open Folder') jest.mocked(OpenFolderDialog).mockResolvedValueOnce('/next');
    const disk = {
      version: 'v2',
      content: 'outside',
      size: 7,
      encoding: 'utf-8',
      lineEndings: 'lf',
      isBinary: false,
    };
    jest.mocked(SaveEditorFile).mockResolvedValueOnce({ conflict: disk, version: '', warning: '' });
    let opening!: Promise<void>;
    await act(async () => {
      opening =
        source === 'Open Folder' ? result.current.openFolder() : openWorkspaceByPath('/next');
    });
    expect(SaveEditorFile).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Discard and switch' }));
    await act(async () => opening);
    expect(useIDEStore.getState().workspace?.path).toBe('/w');
    expect(WindowSetTitle).not.toHaveBeenCalled();
    expect(useIDEStore.getState().openFiles[0]).toMatchObject({
      content: 'draft',
      isModified: true,
      diskConflict: disk,
    });
    expect(useGitStore.getState().mergeSession).toMatchObject({
      dirty: true,
      closeRequested: false,
      decisions: { 0: 'C' },
    });
  }
);

it('rechecks merge approval if a choice changes while an editor save is pending', async () => {
  render(<Editor />);
  await openMerge();
  fireEvent.click(screen.getByRole('button', { name: 'Take Incoming' }));
  act(() => {
    useIDEStore.getState().openFile(file('notes.md', 'base'));
    useIDEStore.getState().updateFileContent('/w/notes.md', 'draft');
  });
  let finish!: () => void;
  jest.mocked(SaveEditorFile).mockImplementationOnce(
    () =>
      new CancellablePromise((resolve) => {
        finish = () => resolve({ version: 'saved', warning: '', conflict: null });
      })
  );
  let opening!: Promise<void>;
  act(() => {
    opening = openWorkspaceByPath('/next');
  });
  await act(async () => useGitStore.getState().confirmMergeClose());
  expect(SaveEditorFile).toHaveBeenCalledTimes(1);
  await act(async () => {
    useGitStore.getState().recordDecision(0, 'C');
    finish();
    await opening;
  });
  expect(useIDEStore.getState().workspace?.path).toBe('/w');
  expect(useGitStore.getState().mergeSession).toMatchObject({ decisions: { 0: 'C' } });
  expect(useIDEStore.getState().toast?.message).toContain('did not switch folders');
});

it('returns focus to the Repository menu when the recent item is gone', async () => {
  useIDEStore.setState({ recentWorkspaces: [{ name: 'other', path: '/other', lastOpened: '' }] });
  render(
    <>
      <Header onOpenCommandPalette={jest.fn()} />
      <Editor />
    </>
  );
  await openMerge();
  fireEvent.click(screen.getByRole('button', { name: 'Take Incoming' }));
  const trigger = screen.getByRole('button', { name: 'Repository menu' });
  fireEvent.click(trigger);
  const item = screen.getByRole('menuitem', { name: 'other' });
  item.focus();
  fireEvent.click(item);
  fireEvent.click(screen.getByRole('button', { name: 'Keep working' }));
  expect(trigger).toHaveFocus();
});

it('refuses both exits during Write & stage and protects the result after a version mismatch', async () => {
  render(<Editor />);
  await openMerge();
  fireEvent.click(screen.getByRole('button', { name: 'Take Current' }));
  let refuseWrite!: () => void;
  jest.mocked(GitWriteConflictResult).mockImplementationOnce(
    () =>
      new CancellablePromise((resolve) => {
        refuseWrite = () => resolve({ applied: false, sourceVersion: 'changed' });
      })
  );
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Write & stage' })));
  expect(GitWriteConflictResult).toHaveBeenCalledTimes(1);
  act(() => {
    openWorkspaceByPath('/other');
  });
  expect(screen.queryByRole('alertdialog')).toBeNull();
  expect(confirmMergeLeave('quit')).toBe(false);
  await act(async () => refuseWrite());
  expect(useIDEStore.getState().workspace?.path).toBe('/w');
  expect(useIDEStore.getState().toast?.message).toContain('NOT written');
  let switching!: Promise<void>;
  act(() => {
    switching = openWorkspaceByPath('/other');
  });
  fireEvent.click(screen.getByRole('button', { name: 'Keep working' }));
  await act(async () => switching);
  expect(useIDEStore.getState().workspace?.path).toBe('/w');
  expect(screen.getByText('0 unresolved')).toBeVisible();
  expect(useGitStore.getState().mergeSession).toMatchObject({ decisions: { 0: 'C' } });
  expect(GitWriteConflictResult).toHaveBeenCalledTimes(1);
  expect(GitStageConflictResult).not.toHaveBeenCalled();
});

it('a merge completion updates the hidden buffer, diskVersion and LSP without a second write', async () => {
  const view = await hideFile(conflict);
  const content = 'const n = 3;\n';
  await openMerge();
  await act(async () => {
    const store = useGitStore.getState();
    store.recordDecision(0, 'C');
    expect(await store.mergeFinalizeAndStage(content)).toBe(true);
  });
  await expectSynced(view, content);
  expect(jest.mocked(GitWriteConflictResult).mock.calls).toEqual([
    ['/w', 'a.ts', 'initial', content, 'utf-8', 'lf'],
  ]);
  expect(SaveEditorFile).not.toHaveBeenCalled();
  expect(useIDEStore.getState().openFiles[0]).toMatchObject({
    content,
    isModified: false,
    diskVersion: 'merged-bytes',
  });

  // A follow-up edit before any watcher reload saves against the merge bytes
  // rather than tripping a false outside-edit conflict on the stale version.
  const followUp = 'const n = 4;\n';
  await act(async () => {
    useIDEStore.getState().updateFileContent(path, followUp);
    jest.advanceTimersByTime(1600);
    await Promise.resolve();
  });
  expect(jest.mocked(SaveEditorFile).mock.calls).toEqual([
    [path, followUp, 'utf-8', 'lf', 'merged-bytes'],
  ]);
  expect(useIDEStore.getState().openFiles[0]).toMatchObject({
    content: followUp,
    isModified: false,
    diskVersion: 'written',
    diskConflict: undefined,
  });
});
