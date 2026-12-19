import { act, render, renderHook } from '@testing-library/react';
import { EditorView } from '@codemirror/view';
import { Editor } from '../../../components/Editor';
import { useAutosave } from '../../../hooks/useAutosave';
import { useLSPDocumentSync } from '../../../hooks/useLSPDocumentSync';
import { useGitStore } from '../../../stores/gitStore';
import { useIDEStore, type EditorFile } from '../../../stores/ideStore';
import { queueWorkingTreeEdit } from '../../../utils/fileWrites';
import {
  GitConflictState,
  GitWriteConflictResult,
  LSPDidChange,
  LSPDidClose,
  LSPDidOpen,
  LSPDidSave,
  WriteFile,
} from '../../../wails/bindings';

jest.mock('../../../wails/bindings', () => ({
  LSPDidOpen: jest.fn().mockResolvedValue(undefined),
  LSPDidChange: jest.fn().mockResolvedValue(undefined),
  LSPDidSave: jest.fn().mockResolvedValue(undefined),
  LSPDidClose: jest.fn().mockResolvedValue(undefined),
  lsp: { TextDocumentContentChangeEvent: jest.fn((change) => change) },
  WriteFile: jest.fn().mockResolvedValue(undefined),
  GitConflictState: jest.fn(),
  GitWriteConflictResult: jest.fn().mockResolvedValue({ applied: true, sourceVersion: 'written' }),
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
    isModified: false,
  };
}

beforeAll(() => {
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

async function expectSynced(view: EditorView, content: string) {
  // Settle both the LSP change debounce and any autosave, including their promises.
  await act(async () => jest.advanceTimersByTimeAsync(2000));
  expect(view.dom).toBeInTheDocument();
  expect(view.dom).not.toBeVisible();
  expect(view.state.doc.toString()).toBe(content);
  act(() => useIDEStore.getState().setActiveFile(path));
  expect(view.dom).toBeVisible();
  await act(async () => jest.advanceTimersByTimeAsync(2000));

  // An echo of the external update would call the store a second time, even
  // if its same-text guard subsequently suppressed another change or write.
  expect(useIDEStore.getState().updateFileContent).toHaveBeenCalledTimes(1);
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
  expect(jest.mocked(WriteFile).mock.calls).toEqual([[path, content, 'utf-8', 'lf', false]]);
  const write = jest.mocked(WriteFile).mock.invocationCallOrder[0];
  expect(write).toBeGreaterThan(jest.mocked(LSPDidChange).mock.invocationCallOrder[0]);
  expect(write).toBeLessThan(jest.mocked(LSPDidSave).mock.invocationCallOrder[0]);
});

it('a watcher reload updates the hidden buffer and LSP without writing back to disk', async () => {
  const view = await hideFile(initial);
  const content = '// from disk\n' + initial;
  // App's watcher publishes the read and marks the file clean in the same turn.
  act(() => {
    const state = useIDEStore.getState();
    state.updateFileContent(path, content);
    state.setFileModified(path, false);
  });
  await expectSynced(view, content);
  expect(WriteFile).not.toHaveBeenCalled();
});

it('a merge completion updates the hidden buffer and LSP without a second write', async () => {
  const view = await hideFile(conflict);
  const content = 'const n = 3;\n';
  jest.mocked(GitConflictState).mockResolvedValue({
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
    snapshot: {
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
  });
  await act(async () => {
    const store = useGitStore.getState();
    expect(await store.openMergeResolution('a.ts', ['a.ts'])).toBe(true);
    store.recordDecision(0, 'C');
    expect(await store.mergeFinalizeAndStage(content)).toBe(true);
  });
  await expectSynced(view, content);
  expect(jest.mocked(GitWriteConflictResult).mock.calls).toEqual([
    ['/w', 'a.ts', 'initial', content, 'utf-8', 'lf'],
  ]);
  expect(WriteFile).not.toHaveBeenCalled();
});
