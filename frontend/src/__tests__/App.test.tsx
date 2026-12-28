/**
 * Test: React Testing Library Works
 *
 * Tests that React components can be rendered and tested.
 * TDD: Written first to define expected behavior.
 */

import { StrictMode } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import App from '../App';
import { registerConfigCloseHandler } from '../components/GolemConfig/configCloseGuard';
import { useGitStore } from '../stores/gitStore';
import { CancelBeforeClose, ConfirmBeforeCloseReady, git } from '../wails/bindings';
import { WindowRaise } from '../wails/runtime';
import * as fileWrites from '../utils/fileWrites';
import { useIDEStore } from '../stores/ideStore';
import { clearWorkspaceTreeCache } from '../utils/workspaceTreeCache';
import { useSearchStore } from '../stores/searchStore';
import { resetLSPDocumentSyncState } from '../utils/lspDocumentSync';
import { __resetEnsurePathLoaded } from '../hooks/useEnsurePathLoaded';
import { installVirtualLayout } from './helpers/virtualTree';
import type { FileEvent } from '../types/watcher';

const mockReadDirectory = jest.fn();
const mockReadDirectoryShallow = jest.fn();
const mockReadFile = jest.fn();
const mockSaveEditorFile = jest.fn();
const mockSnapshot = jest.fn();
const mockUseFileWatcher = jest.fn();
const mockDidOpen = jest.fn().mockResolvedValue(undefined);
const mockDidChange = jest.fn().mockResolvedValue(undefined);
const mockDidSave = jest.fn().mockResolvedValue(undefined);
const mockDidClose = jest.fn().mockResolvedValue(undefined);
const mockSearchWorkspace = jest.fn().mockResolvedValue({});
const mockCancelSearch = jest.fn().mockResolvedValue(undefined);
type RunEventCallback = (...args: unknown[]) => void;

const mockRunEventCallbacks = new Map<string, Map<symbol, RunEventCallback>>();
const mockEventsOn = jest.fn((event: string, callback: RunEventCallback) => {
  const callbacks = mockRunEventCallbacks.get(event) ?? new Map<symbol, RunEventCallback>();
  const registration = Symbol();
  callbacks.set(registration, callback);
  mockRunEventCallbacks.set(event, callbacks);
  return () => {
    callbacks.delete(registration);
    if (callbacks.size === 0) {
      mockRunEventCallbacks.delete(event);
    }
  };
});
const emitRunEvent = (event: string, payload: unknown) => {
  for (const callback of mockRunEventCallbacks.get(event)?.values() ?? []) callback(payload);
};
const mockAppendRunHistoryRecord = jest.fn((record: Record<string, unknown>) =>
  Promise.resolve({
    historyId: `${record.kind}:${record.profileId}`,
    kind: record.kind,
    profileId: record.profileId,
    profileName: record.profileName,
    state: record.state,
    exitCode: record.exitCode,
    startedAt: record.startedAt,
    completedAt: record.completedAt,
    outputAvailable: record.kind === 'ordinary',
  })
);

// Mock Wails bindings
jest.mock('../wails/bindings', () => {
  const actual = jest.requireActual('../wails/bindings');
  return {
    ...actual,
    ReadDirectory: (...args: unknown[]) => mockReadDirectory(...args),
    ReadDirectoryShallow: (...args: unknown[]) => mockReadDirectoryShallow(...args),
    ReadFile: (...args: unknown[]) => mockReadFile(...args),
    WriteFile: jest.fn(),
    SaveEditorFile: (...args: unknown[]) => mockSaveEditorFile(...args),
    ReadEditorSnapshot: (...args: unknown[]) => mockSnapshot(...args),
    OpenFolderDialog: jest.fn(),
    GetWatchedPath: jest.fn(),
    SetWatchedPath: jest.fn(),
    CreateTerminal: jest.fn(() => Promise.resolve('term-1')),
    WriteTerminal: jest.fn(),
    CloseTerminal: jest.fn(),
    ResizeTerminal: jest.fn(),
    ConfirmBeforeCloseReady: jest.fn(() => Promise.resolve()),
    CancelBeforeClose: jest.fn(() => Promise.resolve()),
    SaveWorkspaceState: jest.fn(() => Promise.resolve()),
    LoadWorkspaceState: jest.fn(() => Promise.resolve(null)),
    ListRecentWorkspaces: jest.fn(() => Promise.resolve([])),
    LoadRunProfiles: jest.fn(() => Promise.resolve()),
    GetRunProfilesSnapshot: jest.fn(() => Promise.resolve({ profiles: [], profileState: {} })),
    SetActiveVariant: jest.fn(() => Promise.resolve()),
    LSPDidOpen: (...args: unknown[]) => mockDidOpen(...args),
    LSPDidChange: (...args: unknown[]) => mockDidChange(...args),
    LSPDidSave: (...args: unknown[]) => mockDidSave(...args),
    LSPDidClose: (...args: unknown[]) => mockDidClose(...args),
    SearchWorkspace: (...args: unknown[]) => mockSearchWorkspace(...args),
    CancelSearch: (...args: unknown[]) => mockCancelSearch(...args),
    DetectWorkspaces: jest.fn(() => Promise.resolve([])),
    AppendRunHistoryRecord: (record: Record<string, unknown>) => mockAppendRunHistoryRecord(record),
    ClearAllRunHistory: jest.fn(() => Promise.resolve()),
    // App now mounts useGolemBridge; an unbound repository is the quiet default.
    GetWorkspaceInfo: jest.fn((path: string) =>
      Promise.resolve({ name: '', path, repoKey: '', repoEpoch: 0 })
    ),
    GetGolemStatus: jest.fn(() =>
      Promise.resolve({
        available: false,
        workspaceLabel: '',
        identity: { repoEpoch: 0, workspaceId: '', conversationId: '' },
        needsConsent: false,
        activeRuns: [],
      })
    ),
    RunGolemTurn: jest.fn(() => Promise.resolve(null)),
    CancelGolemRun: jest.fn(() => Promise.resolve(false)),
  };
});

jest.mock('../wails/runtime', () => ({
  WindowSetTitle: jest.fn(),
  WindowRaise: jest.fn(),
  EventsOn: (event: string, callback: (...args: unknown[]) => void) =>
    mockEventsOn(event, callback),
}));

jest.mock('../hooks/useFileWatcher', () => ({
  useFileWatcher: (...args: unknown[]) => mockUseFileWatcher(...args),
}));

jest.mock('../components/Editor', () => ({
  Editor: () => null,
}));

// Mock useDirectoryTree to prevent automatic fetching
jest.mock('../components/FileExplorer/useDirectoryTree', () => ({
  useDirectoryTree: () => ({ refetch: jest.fn() }),
}));

beforeAll(() => {
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
    configurable: true,
    value(this: HTMLDialogElement) {
      this.setAttribute('open', '');
    },
  });
  Object.defineProperty(HTMLDialogElement.prototype, 'close', {
    configurable: true,
    value(this: HTMLDialogElement) {
      this.removeAttribute('open');
    },
  });
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
    configurable: true,
    value: jest.fn(),
  });
});

describe('App Component', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    mockReadDirectory.mockReset();
    mockReadDirectoryShallow.mockReset();
    mockReadDirectoryShallow.mockResolvedValue([]);
    mockReadFile.mockReset();
    mockSaveEditorFile.mockReset();
    mockSnapshot.mockReset();
    mockUseFileWatcher.mockReset();
    __resetEnsurePathLoaded();
    // The tree cache is module-level: a tree cached by an earlier test would
    // make the restore reconcile this test's workspace with disk.
    clearWorkspaceTreeCache();
    mockDidOpen.mockClear();
    mockDidChange.mockClear();
    mockDidSave.mockClear();
    mockDidClose.mockClear();
    mockSearchWorkspace.mockClear();
    mockCancelSearch.mockClear();
    mockEventsOn.mockClear();
    mockRunEventCallbacks.clear();
    mockAppendRunHistoryRecord.mockClear();
    resetLSPDocumentSyncState();
    useIDEStore.setState({
      workspace: null,
      openFiles: [],
      activeFileId: null,
      directoryTree: [],
      treeError: null,
      activeSidebarView: 'explorer',
      isLeftPanelCollapsed: false,
      expandedPaths: new Set<string>(),
      loadingPaths: new Set<string>(),
      dirtyPaths: new Set<string>(),
      isRootExpanded: true,
    });
    useSearchStore.setState({
      query: '',
      options: { regex: false, caseSensitive: false, wholeWord: false },
      uiState: { kind: 'no-workspace' },
      expandedFiles: new Set<string>(),
      activeRequestId: null,
      focusInputRevision: 0,
    });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  describe('normal quit with an unwritten merge', () => {
    const requestQuit = () => act(async () => emitRunEvent('app:beforeclose', null));
    const discard = () => act(async () => useGitStore.getState().confirmMergeClose());
    const config = jest.fn();

    beforeEach(async () => {
      jest.mocked(CancelBeforeClose).mockClear();
      jest.mocked(ConfirmBeforeCloseReady).mockClear();
      jest.mocked(WindowRaise).mockClear();
      jest.spyOn(fileWrites, 'flushAllFileEdits');
      await act(async () => {
        render(<App />);
      });
      config.mockReset().mockResolvedValue(true);
      registerConfigCloseHandler({ hasUnsavedWork: () => true, confirm: config });
      act(() =>
        useGitStore.setState({
          mergeSession: {
            kind: 'text',
            path: 'merge.txt',
            absPath: '/repo/merge.txt',
            repoRoot: '/repo',
            labels: new git.MergeHeads(),
            stages: new git.ConflictStages({ path: 'merge.txt' }),
            fileQueue: ['merge.txt'],
            epoch: useGitStore.getState().epoch,
            fileWriteRevision: 0,
            sourceVersion: 'initial',
            requestRevision: 1,
            reloadPending: false,
            readOnly: false,
            content: '<<<<<<< HEAD\nleft\n=======\nright\n>>>>>>> incoming\n',
            encoding: 'utf-8',
            lineEndings: 'lf',
            regions: [new git.ConflictRegion({ index: 0, startLine: 1, endLine: 5 })],
            dirty: true,
            decisions: { 0: 'I' },
            closeRequested: false,
          },
        })
      );
    });

    afterEach(() => {
      registerConfigCloseHandler(null);
      jest.restoreAllMocks();
      act(() => useGitStore.getState().closeMergeResolution());
    });

    it('asks once before settings, keeps both drafts on cancel, and permits a retry', async () => {
      await requestQuit();
      expect(useGitStore.getState().mergeSession?.closeRequested).toBe(true);
      await requestQuit();
      expect(CancelBeforeClose).not.toHaveBeenCalled();
      expect(config).not.toHaveBeenCalled();
      await act(async () => useGitStore.getState().cancelMergeClose());
      expect(CancelBeforeClose).toHaveBeenCalledTimes(1);
      expect(ConfirmBeforeCloseReady).not.toHaveBeenCalled();
      expect(useGitStore.getState().mergeSession).toMatchObject({ decisions: { 0: 'I' } });

      await requestQuit();
      await discard();
      expect(config).toHaveBeenCalledWith('quit');
      expect(ConfirmBeforeCloseReady).toHaveBeenCalledTimes(1);
    });

    it.each(['settings veto', 'settings error', 'flush error', 'failed acknowledgement'])(
      'keeps the draft and allows a fresh quit after a %s',
      async (failure) => {
        jest.spyOn(console, 'error').mockImplementation(() => {});
        const flush = jest.mocked(fileWrites.flushAllFileEdits);
        if (failure === 'settings veto') config.mockResolvedValueOnce(false);
        if (failure === 'settings error') config.mockRejectedValueOnce(new Error('settings'));
        if (failure === 'flush error') flush.mockRejectedValueOnce(new Error('flush'));
        if (failure === 'failed acknowledgement') {
          jest.mocked(ConfirmBeforeCloseReady).mockRejectedValueOnce(new Error('transport'));
        }
        await requestQuit();
        await discard();
        expect(CancelBeforeClose).toHaveBeenCalledTimes(1);
        expect(flush).toHaveBeenCalledTimes(failure.startsWith('settings') ? 0 : 1);
        expect(useGitStore.getState().mergeSession).toMatchObject({
          decisions: { 0: 'I' },
          dirty: true,
          closeRequested: false,
        });
        jest.mocked(ConfirmBeforeCloseReady).mockClear();
        await requestQuit();
        expect(useGitStore.getState().mergeSession?.closeRequested).toBe(true);
        await discard();
        expect(ConfirmBeforeCloseReady).toHaveBeenCalledTimes(1);
      }
    );

    it('keeps both drafts when the editor detects an outside edit after quit approval', async () => {
      jest.spyOn(console, 'error').mockImplementation(() => {});
      const path = '/repo/notes.ts';
      mockSaveEditorFile.mockResolvedValueOnce({
        conflict: { version: 'v2', content: 'outside', encoding: 'utf-8', lineEndings: 'lf' },
      });
      act(() => {
        useIDEStore.getState().openFile({
          id: path,
          path,
          name: 'notes.ts',
          language: 'typescript',
          content: 'draft',
          encoding: 'utf-8',
          lineEndings: 'lf',
          diskVersion: 'v1',
          isModified: true,
        });
      });
      await requestQuit();
      expect(mockSaveEditorFile).not.toHaveBeenCalled();
      await discard();
      expect(config).toHaveBeenCalledTimes(1);
      expect(CancelBeforeClose).toHaveBeenCalledTimes(1);
      expect(ConfirmBeforeCloseReady).not.toHaveBeenCalled();
      expect(useIDEStore.getState().openFiles[0]).toMatchObject({
        content: 'draft',
        isModified: true,
        diskConflict: { version: 'v2' },
      });
      expect(useGitStore.getState().mergeSession).toMatchObject({
        decisions: { 0: 'I' },
        dirty: true,
        closeRequested: false,
      });
    });

    it('does not quit over a newer manual edit made during the final flush', async () => {
      jest.mocked(fileWrites.flushAllFileEdits).mockImplementationOnce(async () => {
        useGitStore.getState().markMergeDirty();
      });
      await requestQuit();
      await discard();
      expect(ConfirmBeforeCloseReady).not.toHaveBeenCalled();
      expect(CancelBeforeClose).toHaveBeenCalledTimes(1);
      // The user answered Discard and quit; a quit that then does not happen
      // has to say so.
      expect(useIDEStore.getState().toast).toMatchObject({
        type: 'info',
        message: expect.stringContaining('did not quit'),
      });
    });

    // A question in a minimised or covered window is never answered, and the
    // backend then quits over it.
    it('brings the window forward with the merge question', async () => {
      registerConfigCloseHandler(null);
      await requestQuit();
      expect(useGitStore.getState().mergeSession?.closeRequested).toBe(true);
      expect(WindowRaise).toHaveBeenCalledTimes(1);
    });

    // The app stays open after the user asked it to quit, with only a notice
    // to say why: that notice has to be where the user can see it.
    it('brings the window forward when a quit with nothing to ask fails', async () => {
      jest.spyOn(console, 'error').mockImplementation(() => {});
      registerConfigCloseHandler(null);
      act(() => useGitStore.getState().closeMergeResolution());
      jest.mocked(fileWrites.flushAllFileEdits).mockRejectedValueOnce(new Error('flush'));
      await requestQuit();
      expect(CancelBeforeClose).toHaveBeenCalledTimes(1);
      expect(ConfirmBeforeCloseReady).not.toHaveBeenCalled();
      expect(WindowRaise).toHaveBeenCalledTimes(1);
    });

    // Keep working is answered in the window. Raising it after that, when the
    // user has already moved to another application, would pull them back.
    it('leaves the window alone when the user was in it as the quit was called off', async () => {
      registerConfigCloseHandler(null);
      const inWindow = jest.spyOn(document, 'hasFocus').mockReturnValue(true);
      await requestQuit();
      jest.mocked(WindowRaise).mockClear();
      jest.mocked(CancelBeforeClose).mockImplementationOnce((async () => {
        inWindow.mockReturnValue(false); // gone by the time the cancel lands
      }) as never);
      await act(async () => useGitStore.getState().cancelMergeClose());
      expect(CancelBeforeClose).toHaveBeenCalledTimes(1);
      expect(WindowRaise).not.toHaveBeenCalled();
    });

    it('quits without raising the window when there is nothing to ask', async () => {
      registerConfigCloseHandler(null);
      act(() => useGitStore.getState().closeMergeResolution());
      await requestQuit();
      expect(ConfirmBeforeCloseReady).toHaveBeenCalledTimes(1);
      expect(WindowRaise).not.toHaveBeenCalled();
    });

    it('cancels when the prompted session is replaced, even at the same path', async () => {
      await requestQuit();
      const session = useGitStore.getState().mergeSession!;
      await act(async () => {
        useGitStore.setState({
          mergeSession: { ...session, requestRevision: 2, leave: undefined, closeRequested: false },
        });
      });
      expect(CancelBeforeClose).toHaveBeenCalledTimes(1);
      await requestQuit();
      await act(async () => useGitStore.getState().confirmMergeClose(session.requestRevision));
      expect(useGitStore.getState().mergeSession?.closeRequested).toBe(true);
      expect(ConfirmBeforeCloseReady).not.toHaveBeenCalled();
      await discard();
      expect(ConfirmBeforeCloseReady).toHaveBeenCalledTimes(1);
    });
  });

  it('should render without crashing', async () => {
    await act(async () => {
      render(<App />);
    });
    // The app should render the IDE shell
    expect(document.body).toBeInTheDocument();
  });

  it('should render the Firn IDE header', async () => {
    await act(async () => {
      render(<App />);
    });
    // Look for the app name in the header
    expect(screen.getByText('Firn')).toBeInTheDocument();
  });

  it('shows the FileExplorer in the left panel when sidebar view is explorer', async () => {
    useIDEStore.setState({ activeSidebarView: 'explorer' });
    await act(async () => {
      render(<App />);
    });
    // SearchPanel exposes a textbox labelled "Search query"; the explorer does not.
    expect(screen.queryByLabelText('Search query')).not.toBeInTheDocument();
  });

  it('routes the left panel to the SearchPanel when sidebar view is search', async () => {
    useIDEStore.setState({ activeSidebarView: 'search' });
    await act(async () => {
      render(<App />);
    });
    expect(screen.getByLabelText('Search query')).toBeInTheDocument();
  });

  it('opens the command palette from Search Everywhere without switching sidebar views', async () => {
    useIDEStore.setState({
      workspace: { name: 'workspace', path: '/test/workspace' },
      activeSidebarView: 'explorer',
      isLeftPanelCollapsed: true,
    });
    await act(async () => {
      render(<App />);
    });

    fireEvent.click(screen.getByRole('button', { name: 'Search everywhere' }));

    expect(screen.getByRole('dialog', { name: 'Command palette' })).toHaveAttribute('open');
    await waitFor(() =>
      expect(screen.getByRole('combobox', { name: 'Command palette' })).toHaveFocus()
    );
    expect(useIDEStore.getState().activeSidebarView).toBe('explorer');
    expect(screen.queryByRole('textbox', { name: 'Search query' })).not.toBeInTheDocument();
  });

  it.each(['created', 'deleted', 'renamed'] as const)(
    'should surgically reconcile the parent dir on %s file watcher events',
    async (type) => {
      // Seed workspace with root loaded (directoryTree = []) and expanded
      useIDEStore.setState({
        workspace: { name: 'workspace', path: '/test/workspace' },
        directoryTree: [],
        isRootExpanded: true,
      });

      // ReadDirectoryShallow returns the new on-disk state for the root dir
      mockReadDirectoryShallow.mockResolvedValueOnce([
        { name: 'new.ts', path: '/test/workspace/new.ts', isDir: false },
      ]);

      await act(async () => {
        render(<App />);
      });

      const watcherCallback = mockUseFileWatcher.mock.calls[0]?.[1] as
        | ((event: FileEvent) => void)
        | undefined;
      expect(watcherCallback).toBeDefined();

      act(() => {
        watcherCallback!({
          type,
          path: '/test/workspace/new.ts',
          isDir: false,
          time: new Date().toISOString(),
        });
        jest.advanceTimersByTime(100);
      });

      await act(async () => {
        await Promise.resolve();
      });

      // Surgical reconcile: calls ReadDirectoryShallow on the parent dir, NOT ReadDirectory
      expect(mockReadDirectory).not.toHaveBeenCalled();
      expect(mockReadDirectoryShallow).toHaveBeenCalledWith('/test/workspace', '/test/workspace');
      expect(useIDEStore.getState().directoryTree).toEqual([
        { name: 'new.ts', path: '/test/workspace/new.ts', isDir: false },
      ]);
    }
  );

  it.each(['Keep mine', 'Use disk'])(
    'compares without writing and rechecks %s before resolving',
    async (choice) => {
      const path = '/test/notes.ts';
      const conflict = {
        version: 'v2',
        content: 'outside',
        encoding: 'latin-1',
        lineEndings: 'crlf',
      };
      const later = { ...conflict, version: 'v3', content: 'changed again' };
      mockSaveEditorFile.mockResolvedValueOnce({ conflict });
      await act(async () => {
        render(<App />);
      });
      act(() => {
        useIDEStore.getState().openFile({
          id: path,
          path,
          name: 'notes.ts',
          language: 'typescript',
          content: 'base',
          encoding: 'utf-8',
          lineEndings: 'lf',
          diskVersion: 'v1',
          isModified: false,
        });
        useIDEStore.getState().updateFileContent(path, 'draft');
      });
      await act(async () => jest.advanceTimersByTimeAsync(1600));
      const compare = screen.getByRole('button', { name: 'Compare' });
      expect(
        screen
          .getAllByRole('alert')
          .filter((a) => a.textContent?.includes('notes.ts changed outside Firn'))
      ).toHaveLength(1);
      fireEvent.keyDown(window, { key: 's', ctrlKey: true, metaKey: true });
      expect(compare).toHaveFocus();
      fireEvent.click(compare);
      expect(screen.getByDisplayValue('draft')).toHaveAttribute('readonly');
      expect(screen.getByDisplayValue('outside')).toHaveAttribute('readonly');
      fireEvent.click(screen.getByRole('button', { name: 'Back' }));
      expect(compare).toHaveFocus();
      expect(mockSaveEditorFile).toHaveBeenCalledTimes(1);
      expect(mockDidSave).not.toHaveBeenCalled();

      if (choice === 'Keep mine') {
        mockSaveEditorFile
          .mockResolvedValueOnce({ conflict: later })
          .mockResolvedValueOnce({ version: 'v4' });
      } else {
        mockSnapshot.mockResolvedValue(later);
      }
      const resolve = () =>
        act(async () => {
          fireEvent.click(screen.getByRole('button', { name: choice }));
        });
      await resolve();
      expect(useIDEStore.getState().openFiles[0]).toMatchObject({
        content: 'draft',
        diskConflict: later,
        isModified: true,
      });
      await resolve();
      expect(screen.queryByRole('button', { name: 'Compare' })).toBeNull();
      if (choice === 'Keep mine') {
        expect(mockSaveEditorFile.mock.calls.map((args) => args[4])).toEqual(['v1', 'v2', 'v3']);
        expect(useIDEStore.getState().openFiles[0]).toMatchObject({
          content: 'draft',
          diskVersion: 'v4',
          isModified: false,
        });
      } else {
        expect(mockSaveEditorFile).toHaveBeenCalledTimes(1);
        expect(useIDEStore.getState().openFiles[0]).toMatchObject({
          content: 'changed again',
          diskVersion: 'v3',
          isModified: false,
          encoding: 'latin-1',
          lineEndings: 'crlf',
        });
        expect(mockDidChange).toHaveBeenLastCalledWith(path, expect.any(Number), [
          { text: 'changed again' },
        ]);
      }
      act(() => useIDEStore.getState().updateFileContent(path, 'next edit'));
      mockSaveEditorFile.mockResolvedValueOnce({ version: 'v5' });
      await act(async () => jest.advanceTimersByTimeAsync(2000));
      expect(mockSaveEditorFile.mock.calls.at(-1)[4]).toBe(choice === 'Keep mine' ? 'v4' : 'v3');
      expect(useIDEStore.getState().openFiles[0].isModified).toBe(false);
    }
  );

  it('should sync LSP content when an unmodified open file is externally reloaded', async () => {
    useIDEStore.setState({
      workspace: { name: 'workspace', path: '/test/workspace' },
    });

    mockReadFile.mockResolvedValueOnce({
      version: 'new-version',
      content: 'const x = 2;',
      encoding: 'utf-8',
      lineEndings: 'LF',
    });

    await act(async () => {
      render(<App />);
    });

    act(() => {
      useIDEStore.getState().openFile({
        id: '/test/workspace/main.ts',
        name: 'main.ts',
        path: '/test/workspace/main.ts',
        language: 'typescript',
        encoding: 'utf-8',
        lineEndings: 'LF',
        content: 'const x = 1;',
        isModified: false,
      });
    });

    await act(async () => {
      await Promise.resolve();
    });

    const watcherCallback = mockUseFileWatcher.mock.calls[0]?.[1] as
      | ((event: FileEvent) => void)
      | undefined;
    expect(watcherCallback).toBeDefined();

    await act(async () => {
      watcherCallback!({
        type: 'modified',
        path: '/test/workspace/main.ts',
        isDir: false,
        time: new Date().toISOString(),
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(useIDEStore.getState().openFiles[0]).toEqual(
      expect.objectContaining({
        content: 'const x = 2;',
        diskVersion: 'new-version',
        isModified: false,
      })
    );
    expect(mockDidChange).toHaveBeenCalledWith(
      '/test/workspace/main.ts',
      2,
      expect.arrayContaining([expect.objectContaining({ text: 'const x = 2;' })])
    );
    expect(mockDidSave).toHaveBeenCalledWith('/test/workspace/main.ts');
    expect(mockDidChange.mock.invocationCallOrder[0]).toBeLessThan(
      mockDidSave.mock.invocationCallOrder[0]
    );
  });

  // git restore/checkout/stash/switch and rename-over saves unlink the file and
  // create a new one. The backend delivers the last event it saw for the path,
  // which is `created` whenever its watch on the new file misses the write
  // (#563).
  describe('when something outside Firn replaces an open file', () => {
    const openMain = async (isModified: boolean) => {
      useIDEStore.setState({
        workspace: { name: 'workspace', path: '/test/workspace' },
        directoryTree: [],
        isRootExpanded: true,
      });
      await act(async () => {
        render(<App />);
      });
      act(() => {
        useIDEStore.getState().openFile({
          id: '/test/workspace/main.py',
          name: 'main.py',
          path: '/test/workspace/main.py',
          language: 'python',
          encoding: 'utf-8',
          lineEndings: 'LF',
          content: '1\n2\n3\n4\n',
          diskVersion: 'opened',
          isModified,
        });
      });
      const watcherCallback = mockUseFileWatcher.mock.calls[0]?.[1] as
        | ((event: FileEvent) => void)
        | undefined;
      expect(watcherCallback).toBeDefined();
      return async (type: FileEvent['type']) => {
        await act(async () => {
          watcherCallback!({
            type,
            path: '/test/workspace/main.py',
            isDir: false,
            time: new Date().toISOString(),
          });
          jest.advanceTimersByTime(100);
          await Promise.resolve();
          await Promise.resolve();
        });
      };
    };

    const fireOnMain = async (isModified: boolean, type: FileEvent['type']) =>
      (await openMain(isModified))(type);

    const deferredRead = (metadata = { encoding: 'utf-8', lineEndings: 'lf', version: 'read' }) => {
      let resolve!: (content: string) => void;
      const promise = new Promise<string>((r) => (resolve = r)).then((content) => ({
        content,
        ...metadata,
      }));
      return { promise, resolve };
    };

    it.each(['modified', 'created'] as const)(
      'publishes one clean snapshot on %s and saves the next edit in its format',
      async (type) => {
        const fire = await openMain(false);
        const original = useIDEStore.getState().openFiles[0];
        const read = {
          content: 'hi\r\n',
          encoding: 'utf-16le',
          lineEndings: 'crlf',
          version: 'replacement',
        };
        mockReadFile.mockResolvedValueOnce(read);
        const snapshots: (typeof original)[] = [];
        const unsubscribe = useIDEStore.subscribe((state, prev) => {
          if (state.openFiles !== prev.openFiles) snapshots.push(state.openFiles[0]);
        });
        await fire(type);
        unsubscribe();
        expect(snapshots).toEqual([
          {
            ...original,
            content: read.content,
            encoding: read.encoding,
            lineEndings: read.lineEndings,
            diskVersion: read.version,
          },
        ]);
        expect(useIDEStore.getState().activeFileId).toBe(original.id);
        await act(async () => jest.advanceTimersByTimeAsync(1600));
        expect(mockSaveEditorFile).not.toHaveBeenCalled();

        mockSaveEditorFile.mockResolvedValueOnce({ version: 'saved' });
        act(() => useIDEStore.getState().updateFileContent(original.id, 'hi!\n'));
        await act(async () => jest.advanceTimersByTimeAsync(1600));
        expect(mockSaveEditorFile).toHaveBeenCalledWith(
          original.path,
          'hi!\n',
          'utf-16le',
          'crlf',
          read.version
        );
      }
    );

    const binary = {
      content: 'ab\0ÿ\n',
      encoding: 'latin-1',
      lineEndings: 'none',
      isBinary: true,
      version: 'binary',
    };

    it.each(['modified', 'created'] as const)(
      'closes a clean binary replacement on %s with an alert and no writes',
      async (type) => {
        mockReadFile.mockResolvedValueOnce(binary);
        await fireOnMain(false, type);
        expect(useIDEStore.getState().openFiles).toHaveLength(0);
        expect(useIDEStore.getState().activeFileId).toBeNull();
        expect(
          screen.getByText(/closed main\.py.*binary/i).closest('[role="alert"]')
        ).toBeVisible();
        expect(mockDidChange).not.toHaveBeenCalled();
        fireEvent.blur(window);
        fireEvent.keyDown(window, { key: 's', ctrlKey: true, metaKey: true });
        await act(async () => jest.advanceTimersByTimeAsync(2000));
        await fileWrites.flushAllFileEdits();
        expect(mockSaveEditorFile).not.toHaveBeenCalled();
      }
    );

    it.each([null, { content: 'unversioned', version: '' }, new Error('read denied')])(
      'reports a failed reload and retains the entire previous snapshot (%p)',
      async (failure) => {
        const fire = await openMain(false);
        const before = useIDEStore.getState().openFiles[0];
        if (failure instanceof Error) mockReadFile.mockRejectedValueOnce(failure);
        else mockReadFile.mockResolvedValueOnce(failure);
        await fire('modified');
        expect(useIDEStore.getState().openFiles[0]).toBe(before);
        expect(screen.getByText(/failed to reload main\.py/i)).toBeVisible();
        expect(mockSaveEditorFile).not.toHaveBeenCalled();
      }
    );

    it('adopts a format-only replacement even when the decoded text is identical', async () => {
      const fire = await openMain(false);
      const original = useIDEStore.getState().openFiles[0];
      mockReadFile.mockResolvedValueOnce({
        content: original.content,
        encoding: 'utf-16le',
        lineEndings: 'lf',
        version: 'bom',
      });
      await fire('created');
      expect(useIDEStore.getState().openFiles[0]).toEqual({
        ...original,
        encoding: 'utf-16le',
        lineEndings: 'lf',
        diskVersion: 'bom',
      });
      expect(mockDidChange).not.toHaveBeenCalled();
    });

    it('ignores a binary result after closing and reopening the same path', async () => {
      const read = deferredRead(binary);
      mockReadFile.mockReturnValueOnce(read.promise);
      await fireOnMain(false, 'modified');
      const reopened = { ...useIDEStore.getState().openFiles[0] };
      act(() => {
        useIDEStore.getState().closeFile(reopened.id);
        useIDEStore.getState().openFile(reopened);
      });
      const previousNotice = useIDEStore.getState().toast;
      await act(async () => read.resolve(binary.content));
      expect(useIDEStore.getState().openFiles[0]).toBe(reopened);
      expect(useIDEStore.getState().toast).toBe(previousNotice);
    });

    it('does not apply a superseded binary read when the newest read fails', async () => {
      const read = deferredRead(binary);
      const fire = await openMain(false);
      const original = useIDEStore.getState().openFiles[0];
      mockReadFile.mockReturnValueOnce(read.promise).mockRejectedValueOnce(new Error('denied'));
      await fire('created');
      await fire('modified');
      await act(async () => read.resolve(binary.content));
      expect(useIDEStore.getState().openFiles[0]).toBe(original);
      expect(screen.getByText(/failed to reload main\.py.*denied/i)).toBeVisible();
    });

    it('ignores both an older read and the watcher echo of a completed save', async () => {
      const earlier = deferredRead();
      const fire = await openMain(false);
      mockReadFile.mockReturnValueOnce(earlier.promise);
      await fire('modified');
      mockSaveEditorFile.mockResolvedValueOnce({ version: 'published' });
      act(() => useIDEStore.getState().updateFileContent('/test/workspace/main.py', 'edit\n'));
      await act(async () => jest.advanceTimersByTimeAsync(1600));
      await act(async () => earlier.resolve('old\n'));
      mockReadFile.mockResolvedValueOnce({ content: 'edit\r\n', version: 'published' });
      await fire('created');
      await act(async () => jest.advanceTimersByTimeAsync(1600));
      expect(useIDEStore.getState().openFiles[0]).toMatchObject({
        content: 'edit\n',
        isModified: false,
        diskVersion: 'published',
      });
      expect(mockSaveEditorFile).toHaveBeenCalledTimes(1);
    });

    it('keeps the newest contents when two reloads finish out of order', async () => {
      const first = deferredRead();
      const second = deferredRead({ encoding: 'latin-1', lineEndings: 'crlf', version: 'newest' });
      mockReadFile.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);

      const fire = await openMain(false);
      await fire('created');
      await fire('modified');
      await act(async () => {
        second.resolve('café\r\n');
        await second.promise;
      });
      await act(async () => {
        first.resolve('older\n');
        await first.promise;
      });

      expect(useIDEStore.getState().openFiles[0]).toMatchObject({
        content: 'café\r\n',
        encoding: 'latin-1',
        lineEndings: 'crlf',
        diskVersion: 'newest',
        isModified: false,
      });
    });

    it.each(['text', 'binary'])('keeps edits typed during a %s reload', async (kind) => {
      const read = deferredRead(kind === 'binary' ? binary : undefined);
      mockReadFile.mockReturnValueOnce(read.promise);

      await fireOnMain(false, 'created');
      act(() => {
        useIDEStore.getState().updateFileContent('/test/workspace/main.py', 'typed\n');
      });
      await act(async () => {
        read.resolve(kind === 'binary' ? binary.content : '1\n2\n3\n');
        await read.promise;
      });

      expect(useIDEStore.getState().openFiles[0]).toEqual(
        expect.objectContaining({ content: 'typed\n', isModified: true })
      );
    });

    it('reloads an unmodified tab on a created event and still refreshes its folder', async () => {
      mockReadFile.mockResolvedValueOnce({
        version: 'created',
        content: '1\n2\n3\n',
        encoding: 'utf-8',
        lineEndings: 'LF',
      });

      await fireOnMain(false, 'created');

      expect(mockReadFile).toHaveBeenCalledWith('/test/workspace/main.py');
      expect(useIDEStore.getState().openFiles[0]).toEqual(
        expect.objectContaining({ content: '1\n2\n3\n', isModified: false })
      );
      expect(mockReadDirectoryShallow).toHaveBeenCalledWith('/test/workspace', '/test/workspace');
    });

    it.each(['modified', 'created'] as const)(
      'never overwrites a tab with unsaved edits on a %s event',
      async (type) => {
        mockReadFile.mockResolvedValue({
          content: '1\n2\n3\n',
          encoding: 'utf-8',
          lineEndings: 'LF',
        });

        await fireOnMain(true, type);

        expect(mockReadFile).not.toHaveBeenCalled();
        expect(useIDEStore.getState().openFiles[0]).toEqual(
          expect.objectContaining({ content: '1\n2\n3\n4\n', isModified: true })
        );
      }
    );
  });

  it('keeps run capture alive while the bottom panel is collapsed', async () => {
    const restoreLayout = installVirtualLayout();
    try {
      useIDEStore.setState({
        ...useIDEStore.getInitialState(),
        activeTerminalTab: 'output',
        isBottomPanelCollapsed: false,
        runProfiles: [
          {
            id: 'build',
            name: 'Build',
            type: 'single',
            source: 'user',
            command: 'go build ./...',
          },
          {
            id: 'ci',
            name: 'CI',
            type: 'compound',
            source: 'user',
            steps: ['build'],
          },
        ],
        workspaceEpoch: 7,
      });

      await act(async () => {
        render(
          <StrictMode>
            <App />
          </StrictMode>
        );
      });
      expect(screen.getByRole('tablist', { name: 'Terminal panels' })).toBeInTheDocument();

      act(() => {
        useIDEStore.getState().toggleBottomPanel();
      });
      expect(screen.queryByRole('tablist', { name: 'Terminal panels' })).not.toBeInTheDocument();

      act(() => {
        emitRunEvent('run:status', {
          runInstanceId: 'ordinary-run',
          profileId: 'build',
          stepIdx: 0,
          launchSeq: 1,
          workspaceEpoch: 7,
          state: 'running',
          exitCode: 0,
          timestamp: 100,
        });
        emitRunEvent('run:output', {
          runInstanceId: 'ordinary-run',
          profileId: 'build',
          stepIdx: 0,
          launchSeq: 1,
          workspaceEpoch: 7,
          stream: 'stdout',
          data: 'captured while hidden\n',
          timestamp: 110,
        });
        emitRunEvent('run:status', {
          runInstanceId: 'ordinary-run',
          profileId: 'build',
          stepIdx: 0,
          launchSeq: 1,
          workspaceEpoch: 7,
          state: 'success',
          exitCode: 0,
          timestamp: 120,
        });
        emitRunEvent('run:status', {
          runInstanceId: 'compound-run',
          profileId: 'ci',
          stepIdx: 0,
          launchSeq: 2,
          workspaceEpoch: 7,
          state: 'running',
          exitCode: 0,
          timestamp: 200,
        });
        emitRunEvent('run:compound', {
          runInstanceId: 'compound-run',
          compoundId: 'ci',
          launchSeq: 2,
          workspaceEpoch: 7,
          name: 'CI',
          state: 'running',
          currentStep: 0,
          steps: [
            {
              idx: 0,
              runInstanceId: 'compound-step',
              profileId: 'build',
              name: 'Build',
              state: 'running',
              exitCode: 0,
              workingDir: '/repo',
              durationMs: 0,
              startedAt: 210,
            },
          ],
        });
        emitRunEvent('run:output', {
          runInstanceId: 'compound-step',
          parentRunInstanceId: 'compound-run',
          profileId: 'build',
          stepIdx: 0,
          launchSeq: 0,
          workspaceEpoch: 7,
          stream: 'stdout',
          data: 'compound output while hidden\n',
          timestamp: 220,
        });
        emitRunEvent('run:compound', {
          runInstanceId: 'compound-run',
          compoundId: 'ci',
          launchSeq: 2,
          workspaceEpoch: 7,
          name: 'CI',
          state: 'success',
          currentStep: 1,
          steps: [
            {
              idx: 0,
              runInstanceId: 'compound-step',
              profileId: 'build',
              name: 'Build',
              state: 'success',
              exitCode: 0,
              workingDir: '/repo',
              durationMs: 40,
              startedAt: 210,
              endedAt: 250,
            },
          ],
        });
        emitRunEvent('run:status', {
          runInstanceId: 'compound-run',
          profileId: 'ci',
          stepIdx: 0,
          launchSeq: 2,
          workspaceEpoch: 7,
          state: 'success',
          exitCode: 0,
          timestamp: 260,
        });
      });

      const hiddenState = useIDEStore.getState();
      expect(hiddenState.runOutputs['ordinary-run']?.entries).toEqual([
        { stream: 'stdout', text: 'captured while hidden', timestamp: 110 },
      ]);
      expect(hiddenState.runCompounds.ci).toMatchObject({
        runInstanceId: 'compound-run',
        state: 'success',
        stepOutputs: {
          0: [{ stream: 'stdout', text: 'compound output while hidden', timestamp: 220 }],
        },
      });
      expect(hiddenState.runHistory.build).toHaveLength(2);
      expect(hiddenState.runHistory.ci).toHaveLength(1);

      await waitFor(() => {
        expect(mockAppendRunHistoryRecord).toHaveBeenCalledTimes(3);
        expect(Object.keys(useIDEStore.getState().runHistorySummaries)).toHaveLength(3);
      });
      expect(mockAppendRunHistoryRecord.mock.calls.map(([record]) => record.kind).sort()).toEqual([
        'compound-aggregate',
        'compound-step',
        'ordinary',
      ]);

      act(() => {
        useIDEStore.setState({ activeRunOutputId: 'ordinary-run' });
        useIDEStore.getState().toggleBottomPanel();
      });

      expect(screen.getByText('captured while hidden')).toBeInTheDocument();
      for (const event of ['run:output', 'run:status', 'run:compound']) {
        expect(mockRunEventCallbacks.get(event)?.size).toBe(1);
      }
    } finally {
      restoreLayout();
    }
  });
});
