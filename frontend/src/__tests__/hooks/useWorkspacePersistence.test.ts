import { act, renderHook, waitFor } from '@testing-library/react';
import { useIDEStore } from '../../stores/ideStore';
import {
  clearWorkspaceTreeCache,
  getCachedWorkspaceTree,
  setCachedWorkspaceTree,
} from '../../utils/workspaceTreeCache';

const mockConfirmBeforeCloseReady = jest.fn(() => Promise.resolve());
const mockCancelBeforeClose = jest.fn(() => Promise.resolve());
let lastSavedWorkspaceState: unknown = null;
const mockSaveWorkspaceState = jest.fn((state: unknown) => {
  lastSavedWorkspaceState = state;
  return Promise.resolve();
});
const mockLoadWorkspaceState = jest.fn<Promise<unknown>, []>(() => Promise.resolve(null));
const mockReadFile = jest.fn();
const mockSaveEditorFile = jest.fn();
// Directory listings by absolute path; anything unlisted reads as empty.
let disk: Record<string, filesystem.FileEntry[]> = {};
const mockReadDirectoryShallow = jest.fn((path: string, _root: string) =>
  Promise.resolve(disk[path] ?? [])
);
const readPaths = () => mockReadDirectoryShallow.mock.calls.map((c) => c[0]);

let beforeCloseHandler: (() => void) | null = null;

jest.mock('../../wails/bindings', () => {
  const actual = jest.requireActual('../../wails/bindings');
  return {
    ...actual,
    ConfirmBeforeCloseReady: mockConfirmBeforeCloseReady,
    CancelBeforeClose: mockCancelBeforeClose,
    SaveWorkspaceState: mockSaveWorkspaceState,
    LoadWorkspaceState: mockLoadWorkspaceState,
    ReadFile: mockReadFile,
    SaveEditorFile: mockSaveEditorFile,
    ReadDirectoryShallow: (...args: [string, string]) => mockReadDirectoryShallow(...args),
  };
});

jest.mock('../../wails/runtime', () => ({
  WindowRaise: jest.fn(),
  EventsOn: jest.fn((event: string, callback: () => void) => {
    if (event === 'app:beforeclose') {
      beforeCloseHandler = callback;
    }
    return jest.fn();
  }),
  WindowSetTitle: jest.fn(),
}));

import { filesystem } from '../../wails/bindings';
import { ensurePathLoaded, __resetEnsurePathLoaded } from '../../hooks/useEnsurePathLoaded';
import * as ensurePathLoadedModule from '../../hooks/useEnsurePathLoaded';
import { useWorkspacePersistence } from '../../hooks/useWorkspacePersistence';
import { trackRunHistoryClear } from '../../hooks/useRunOutput';
import { flushAllFileEdits } from '../../utils/fileWrites';
import { openWorkspaceByPath } from '../../utils/workspace';
import { beginEditorIntent, noteFilesCollapse, recordFilePick } from '../../utils/editorIntent';
import { focusEditorSurface } from '../../utils/editorSurface';
import { ensureEditorFileOpen } from '../../utils/editorNavigation';
import { useGitStore } from '../../stores/gitStore';

const entry = (path: string, isDir = true, children?: filesystem.FileEntry[]) =>
  ({
    name: path.split(/[\\/]/).pop()!,
    path,
    isDir,
    size: 0,
    modTime: new Date().toISOString(),
    ...(children === undefined ? {} : { children }),
  }) as filesystem.FileEntry;

// The restore starts its tree refresh without awaiting it (#256), so a test
// that asserts the refreshed tree waits for the refreshes that restore
// started, not for the restore alone, which can finish first.
const realReconcile = ensurePathLoadedModule.reconcileTreeWithDisk;
let treeRefreshes: Promise<void>[] = [];
jest
  .spyOn(ensurePathLoadedModule, 'reconcileTreeWithDisk')
  .mockImplementation((...args: Parameters<typeof realReconcile>) => {
    const refresh = realReconcile(...args);
    treeRefreshes.push(refresh);
    return refresh;
  });

const restoreAndRefreshSettled = async () => {
  await waitFor(() => expect(useIDEStore.getState().isRestoringWorkspace).toBe(false));
  await act(async () => {
    await Promise.all(treeRefreshes);
  });
};

beforeEach(() => {
  jest.clearAllMocks();
  treeRefreshes = [];
  __resetEnsurePathLoaded();
  disk = {};
  mockReadDirectoryShallow.mockImplementation((path: string) => Promise.resolve(disk[path] ?? []));
  beforeCloseHandler = null;
  lastSavedWorkspaceState = null;
  clearWorkspaceTreeCache();

  useIDEStore.getState().resetWorkspaceSession();
  useIDEStore.setState({
    workspace: null,
    directoryTree: [],
    isLoadingTree: false,
    treeError: null,
    toast: null,
    heldToasts: [],
    isRestoringWorkspace: false,
  });
});

describe('useWorkspacePersistence', () => {
  describe('refused saves (#290)', () => {
    // After a failed load the backend refuses every save for that workspace.
    // The refusal names the consequence, the file, the reason and the remedy,
    // so the hook shows it in the backend's words: once per workspace, sticky
    // until dismissed. A successful save retires the toast; a successful
    // restore keeps it and only re-arms the report for the next refusal.
    const refusal =
      'workspace saving disabled for this session to preserve the existing state file (fix or remove it, then restart Firn): parsing workspace state file /home/u/.firn/workspaces/abc.json: json: cannot unmarshal string into Go struct field Layout.state.layout.golemCollapsed of type bool';
    const shown = `Workspace session not saved (/workspace/w): ${refusal}`;
    const diskFull =
      'writing workspace state file: writing atomic temp file: open /home/u/.firn/workspaces/abc.json: no space left on device';
    // Workspace path -> the reason its saves are refused right now.
    const refusing = new Map<string, string>();
    let originalSave: ((state: unknown) => Promise<void>) | undefined;

    beforeEach(() => {
      jest.useFakeTimers();
      refusing.clear();
      originalSave = mockSaveWorkspaceState.getMockImplementation();
      mockSaveWorkspaceState.mockImplementation((state: unknown) => {
        const path = (state as { workspacePath: string }).workspacePath;
        const reason = refusing.get(path);
        if (reason !== undefined) return Promise.reject(new Error(reason));
        lastSavedWorkspaceState = state;
        return Promise.resolve();
      });
    });

    afterEach(() => {
      mockSaveWorkspaceState.mockImplementation(originalSave);
      jest.useRealTimers();
    });

    const mountAt = async (path: string) => {
      useIDEStore.setState({
        workspace: { name: path.slice(path.lastIndexOf('/') + 1), path },
        directoryTree: [],
        isLoadingTree: false,
      });
      renderHook(() => useWorkspacePersistence());
      await waitFor(() => expect(mockLoadWorkspaceState).toHaveBeenCalledWith(path));
      await waitFor(() => expect(useIDEStore.getState().isRestoringWorkspace).toBe(false));
    };

    // Change the tree so the debounced save fires for the current workspace.
    const saveOnce = async (name: string) => {
      const before = mockSaveWorkspaceState.mock.calls.length;
      act(() => {
        useIDEStore.getState().setDirectoryTree([
          filesystem.FileEntry.createFrom({
            name,
            path: `${useIDEStore.getState().workspace?.path}/${name}`,
            isDir: true,
            size: 0,
            modTime: new Date().toISOString(),
          }),
        ]);
      });
      act(() => {
        jest.advanceTimersByTime(2000);
      });
      await waitFor(() => expect(mockSaveWorkspaceState.mock.calls.length).toBeGreaterThan(before));
      await act(async () => {
        await Promise.resolve();
      });
    };

    it('shows the refusal once, sticky, retires it when saving recovers, and re-arms after', async () => {
      refusing.set('/workspace/w', refusal);
      await mountAt('/workspace/w');

      await saveOnce('a');
      expect(useIDEStore.getState().toast).toEqual({ message: shown, type: 'error', sticky: true });

      // A second refusal neither repeats nor stacks the message.
      await saveOnce('b');
      expect(useIDEStore.getState().toast?.message).toBe(shown);
      expect(useIDEStore.getState().heldToasts).toEqual([]);

      // Covered by a passing toast, then saving recovers: the stale sticky
      // toast is retired from the held stack without touching the cover.
      act(() => useIDEStore.getState().showToast('Passing', 'info'));
      expect(useIDEStore.getState().heldToasts.map((t) => t.message)).toEqual([shown]);
      refusing.delete('/workspace/w');
      await saveOnce('c');
      expect(useIDEStore.getState().toast?.message).toBe('Passing');
      expect(useIDEStore.getState().heldToasts).toEqual([]);
      act(() => useIDEStore.getState().clearToast());
      expect(useIDEStore.getState().toast).toBeNull();

      // The next refusal is news again.
      refusing.set('/workspace/w', refusal);
      await saveOnce('d');
      expect(useIDEStore.getState().toast?.message).toBe(shown);

      // A different reason for the same workspace replaces the report: the
      // latest refusal is the one to act on, and the earlier toast goes.
      refusing.set('/workspace/w', diskFull);
      await saveOnce('e');
      expect(useIDEStore.getState().toast?.message).toBe(
        `Workspace session not saved (/workspace/w): ${diskFull}`
      );
      expect(useIDEStore.getState().heldToasts).toEqual([]);

      // Dismissed by the user: a further refusal for the same reason stays quiet.
      act(() => useIDEStore.getState().clearToast());
      await saveOnce('f');
      expect(useIDEStore.getState().toast).toBeNull();
    });

    it('re-arms the report when the workspace restores again after a switch away and back', async () => {
      // Repair-and-return: the user fixes the file without restarting and
      // switches workspaces and back. The restore now succeeds, the UI looks
      // healthy, but the backend still refuses every save for the session;
      // that refusal must be shown again, not silenced by the earlier one.
      refusing.set('/workspace/w', refusal);
      await mountAt('/workspace/w');
      await saveOnce('a');
      expect(useIDEStore.getState().toast?.message).toBe(shown);

      act(() => {
        useIDEStore.setState({
          workspace: { name: 'other', path: '/workspace/other' },
          directoryTree: [],
          isLoadingTree: false,
        });
      });
      await waitFor(() => expect(mockLoadWorkspaceState).toHaveBeenCalledWith('/workspace/other'));
      await waitFor(() => expect(useIDEStore.getState().isRestoringWorkspace).toBe(false));
      // The switch-away flush of /workspace/w was refused and stayed quiet;
      // the earlier toast is still the user's to dismiss.
      expect(useIDEStore.getState().toast?.message).toBe(shown);

      act(() => {
        useIDEStore.setState({
          workspace: { name: 'w', path: '/workspace/w' },
          directoryTree: [],
          isLoadingTree: false,
        });
      });
      await waitFor(() => expect(mockLoadWorkspaceState).toHaveBeenCalledTimes(3));
      await waitFor(() => expect(useIDEStore.getState().isRestoringWorkspace).toBe(false));
      // The restore keeps the toast: the latch still holds, so the warning
      // is still true. It only re-arms the report.
      expect(useIDEStore.getState().toast?.message).toBe(shown);

      // Dismissed, then refused again after the restore: reported again.
      act(() => useIDEStore.getState().clearToast());
      await saveOnce('b');
      expect(useIDEStore.getState().toast?.message).toBe(shown);

      // Saving that works afterwards still retires the toast: the restore
      // kept the entry, so nothing stale is left behind.
      refusing.delete('/workspace/w');
      await saveOnce('c');
      expect(useIDEStore.getState().toast).toBeNull();

      // And the next refusal is news again.
      refusing.set('/workspace/w', refusal);
      await saveOnce('d');
      expect(useIDEStore.getState().toast?.message).toBe(shown);
    });
  });

  it('recovers when a rename re-runs the restore effect mid-restore (no permanent save freeze)', async () => {
    // The restore effect depends on workspace name; a name-only change aborts
    // the in-flight restore, whose finally deliberately leaves the restoring
    // flag set for a successor. The same-path rerun must BE that successor
    // (restart the restore) - otherwise the flag wedges true forever and
    // every debounced save stays disabled for the session.
    let releaseRestore!: (v: unknown) => void;
    mockLoadWorkspaceState.mockReturnValueOnce(
      new Promise((res) => {
        releaseRestore = res;
      })
    );
    useIDEStore.setState({ workspace: { name: 'A', path: '/workspace/w' } });

    const { rerender } = renderHook(() => useWorkspacePersistence());
    await waitFor(() => expect(useIDEStore.getState().isRestoringWorkspace).toBe(true));

    // Rename the workspace (same path) while the restore hangs.
    act(() => {
      useIDEStore.setState({ workspace: { name: 'B', path: '/workspace/w' } });
    });
    rerender();
    releaseRestore(null);

    await waitFor(() => expect(useIDEStore.getState().isRestoringWorkspace).toBe(false));
  });

  it('resets workspace-scoped UI state to defaults when no saved session exists', async () => {
    useIDEStore.setState({
      workspace: { name: 'new-workspace', path: '/workspace/new-workspace' },
      activeSidebarView: 'git',
      isLeftPanelCollapsed: true,
      isRightPanelCollapsed: true,
      isBottomPanelCollapsed: true,
      panelSizes: { left: 320, right: 360, bottom: 140, golem: 500 },
      expandedPaths: new Set(['/workspace/new-workspace/src']),
      selectedPath: '/workspace/new-workspace/src',
      isRootExpanded: false,
      openFiles: [
        {
          id: '/workspace/new-workspace/main.ts',
          name: 'main.ts',
          path: '/workspace/new-workspace/main.ts',
          language: 'typescript',
          encoding: 'utf-8',
          lineEndings: 'LF',
          content: 'console.log("stale");',
          isModified: false,
        },
      ],
      activeFileId: '/workspace/new-workspace/main.ts',
      cursorPosition: { line: 9, column: 4 },
      scrollPositions: { '/workspace/new-workspace/main.ts': { scrollTop: 48 } },
      cursorPositions: { '/workspace/new-workspace/main.ts': { line: 9, column: 4 } },
    });

    renderHook(() => useWorkspacePersistence());

    await waitFor(() =>
      expect(mockLoadWorkspaceState).toHaveBeenCalledWith('/workspace/new-workspace')
    );
    await waitFor(() => expect(useIDEStore.getState().isRestoringWorkspace).toBe(false));

    const state = useIDEStore.getState();
    expect(state.activeSidebarView).toBe('explorer');
    expect(state.isLeftPanelCollapsed).toBe(false);
    expect(state.isRightPanelCollapsed).toBe(false);
    expect(state.isBottomPanelCollapsed).toBe(false);
    expect(state.panelSizes).toEqual({ left: 260, right: 280, bottom: 200, golem: 420 });
    expect(state.expandedPaths.size).toBe(0);
    expect(state.selectedPath).toBeNull();
    expect(state.isRootExpanded).toBe(true);
    expect(state.openFiles).toEqual([]);
    expect(state.activeFileId).toBeNull();
    expect(state.cursorPosition).toEqual({ line: 1, column: 1 });
    expect(state.scrollPositions).toEqual({});
    expect(state.cursorPositions).toEqual({});
  });

  it('acknowledges app close even when there is no workspace state to save', async () => {
    renderHook(() => useWorkspacePersistence());

    await waitFor(() => expect(beforeCloseHandler).not.toBeNull());

    act(() => {
      beforeCloseHandler?.();
    });

    await waitFor(() => expect(mockConfirmBeforeCloseReady).toHaveBeenCalledTimes(1));
    expect(mockSaveWorkspaceState).not.toHaveBeenCalled();
  });

  it('flushes pending editor work before acknowledging app close', async () => {
    let resolveFlush!: () => void;
    const flushPendingEdits = jest.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveFlush = resolve;
        })
    );
    renderHook(() => useWorkspacePersistence(flushPendingEdits));
    await waitFor(() => expect(beforeCloseHandler).not.toBeNull());

    act(() => {
      beforeCloseHandler?.();
    });
    await waitFor(() => expect(flushPendingEdits).toHaveBeenCalledTimes(1));
    expect(mockConfirmBeforeCloseReady).not.toHaveBeenCalled();

    act(() => resolveFlush());
    await waitFor(() => expect(mockConfirmBeforeCloseReady).toHaveBeenCalledTimes(1));
  });

  it('vetoes the close handshake on an outside edit after the earlier guard approved', async () => {
    const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const guard = jest.fn().mockResolvedValue(true);
      renderHook(() => useWorkspacePersistence(flushAllFileEdits, undefined, guard));
      useIDEStore.getState().openFile({
        id: 'a',
        path: '/ws/a.ts',
        name: 'a.ts',
        content: 'draft',
        language: 'typescript',
        isModified: true,
        encoding: 'utf-8',
        lineEndings: 'lf',
        diskVersion: 'opened',
      });
      mockSaveEditorFile.mockResolvedValueOnce({
        conflict: { content: 'outside', version: 'later' },
      });
      act(() => beforeCloseHandler?.());
      await waitFor(() => expect(mockCancelBeforeClose).toHaveBeenCalledTimes(1));
      expect(guard).toHaveBeenCalledTimes(1);
      expect(mockConfirmBeforeCloseReady).not.toHaveBeenCalled();
      expect(useIDEStore.getState().openFiles[0]).toMatchObject({
        content: 'draft',
        isModified: true,
        diskConflict: { version: 'later' },
      });
    } finally {
      log.mockRestore();
    }
  });

  it('catches edits made after the editor flush while close is waiting on history', async () => {
    const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    let release!: () => void;
    const history = new Promise<void>((resolve) => {
      release = resolve;
    });
    const flush = jest.fn(flushAllFileEdits);
    try {
      renderHook(() => useWorkspacePersistence(flush, () => history));
      act(() => beforeCloseHandler?.());
      await waitFor(() => expect(flush).toHaveBeenCalledTimes(1));
      await flush.mock.results[0].value;
      mockSaveEditorFile.mockResolvedValueOnce({
        conflict: { content: 'outside', version: 'latest' },
      });
      useIDEStore.getState().openFile({
        id: 'a',
        path: '/ws/a.ts',
        name: 'a.ts',
        content: 'late draft',
        language: 'typescript',
        isModified: true,
        encoding: 'utf-8',
        lineEndings: 'lf',
        diskVersion: 'opened',
      });
      await act(async () => release());
      expect(mockConfirmBeforeCloseReady).not.toHaveBeenCalled();
      expect(mockCancelBeforeClose).toHaveBeenCalledTimes(1);
      expect(useIDEStore.getState().openFiles[0]).toMatchObject({
        content: 'late draft',
        isModified: true,
        diskConflict: { version: 'latest' },
      });
    } finally {
      log.mockRestore();
    }
  });

  // A flush that fails must not approve data loss — and must not leave the app
  // wedged behind an unanswered handshake either: it cancels the close.
  it('cancels the close when pending editor work fails to flush', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const flushPendingEdits = jest.fn(() => Promise.reject(new Error('disk full')));
    try {
      renderHook(() => useWorkspacePersistence(flushPendingEdits));
      await waitFor(() => expect(beforeCloseHandler).not.toBeNull());

      act(() => {
        beforeCloseHandler?.();
      });

      await waitFor(() => expect(flushPendingEdits).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(mockCancelBeforeClose).toHaveBeenCalledTimes(1));
      expect(mockConfirmBeforeCloseReady).not.toHaveBeenCalled();
    } finally {
      consoleError.mockRestore();
    }
  });

  // The close guard is the §5.5 preparation step: settle any settings write,
  // resolve unsaved work, clear secrets. It runs BEFORE the flush, and its
  // answer decides whether the app tears down at all.
  it('flushes and confirms once the close guard approves', async () => {
    const closeGuard = jest.fn(() => Promise.resolve(true));
    const flushPendingEdits = jest.fn(() => Promise.resolve());
    renderHook(() => useWorkspacePersistence(flushPendingEdits, undefined, closeGuard));
    await waitFor(() => expect(beforeCloseHandler).not.toBeNull());

    act(() => {
      beforeCloseHandler?.();
    });

    await waitFor(() => expect(mockConfirmBeforeCloseReady).toHaveBeenCalledTimes(1));
    expect(closeGuard).toHaveBeenCalledTimes(1);
    expect(flushPendingEdits).toHaveBeenCalledTimes(1);
    expect(mockCancelBeforeClose).not.toHaveBeenCalled();
  });

  it.each([
    ['declines', () => Promise.resolve(false)],
    ['fails', () => Promise.reject(new Error('draft prompt exploded'))],
  ])('cancels the close and leaves the app usable when the guard %s', async (_name, guard) => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const closeGuard = jest.fn(guard as () => Promise<boolean>);
    const flushPendingEdits = jest.fn(() => Promise.resolve());
    try {
      renderHook(() => useWorkspacePersistence(flushPendingEdits, undefined, closeGuard));
      await waitFor(() => expect(beforeCloseHandler).not.toBeNull());

      act(() => {
        beforeCloseHandler?.();
      });

      await waitFor(() => expect(mockCancelBeforeClose).toHaveBeenCalledTimes(1));
      expect(mockConfirmBeforeCloseReady).not.toHaveBeenCalled();
      // A close the user declined must not flush half-finished work either.
      expect(flushPendingEdits).not.toHaveBeenCalled();
    } finally {
      consoleError.mockRestore();
    }
  });

  // A cancel that cannot reach the backend is reported, never thrown; the
  // backend backstop is the remaining safety net.
  it('survives a failing CancelBeforeClose', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    mockCancelBeforeClose.mockRejectedValueOnce(new Error('transport gone'));
    const closeGuard = jest.fn(() => Promise.resolve(false));
    try {
      renderHook(() => useWorkspacePersistence(undefined, undefined, closeGuard));
      await waitFor(() => expect(beforeCloseHandler).not.toBeNull());

      act(() => {
        beforeCloseHandler?.();
      });

      await waitFor(() => expect(mockCancelBeforeClose).toHaveBeenCalledTimes(1));
      expect(mockConfirmBeforeCloseReady).not.toHaveBeenCalled();
    } finally {
      consoleError.mockRestore();
    }
  });

  it('acknowledges close when the best-effort history drain rejects', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const drainRunHistoryQueue = jest.fn(() => Promise.reject(new Error('history disk full')));
    const historyPersistenceHook = useWorkspacePersistence as unknown as (
      flushPendingEdits?: () => Promise<void>,
      drainHistory?: () => Promise<void>
    ) => void;
    try {
      renderHook(() => historyPersistenceHook(undefined, drainRunHistoryQueue));
      await waitFor(() => expect(beforeCloseHandler).not.toBeNull());

      act(() => {
        beforeCloseHandler?.();
      });

      await waitFor(() => expect(drainRunHistoryQueue).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(mockConfirmBeforeCloseReady).toHaveBeenCalledTimes(1));
    } finally {
      consoleError.mockRestore();
    }
  });

  it.each(['resolve', 'reject'] as const)(
    'waits for a tracked record clear to %s before acknowledging close',
    async (outcome) => {
      let resolveClear!: () => void;
      let rejectClear!: (reason: Error) => void;
      const clear = new Promise<void>((resolve, reject) => {
        resolveClear = resolve;
        rejectClear = reject;
      });
      trackRunHistoryClear(clear);
      renderHook(() => useWorkspacePersistence());
      await waitFor(() => expect(beforeCloseHandler).not.toBeNull());

      act(() => {
        beforeCloseHandler?.();
      });
      await act(async () => {
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(mockConfirmBeforeCloseReady).not.toHaveBeenCalled();

      act(() => {
        if (outcome === 'resolve') {
          resolveClear();
        } else {
          rejectClear(new Error('redaction failed'));
        }
      });
      await waitFor(() => expect(mockConfirmBeforeCloseReady).toHaveBeenCalledTimes(1));
    }
  );

  it('restores a cached explorer tree immediately from saved workspace state', async () => {
    mockLoadWorkspaceState.mockResolvedValueOnce({
      workspacePath: '/workspace/cached',
      workspaceName: 'cached',
      layout: null,
      editor: { activeFilePath: '', openFiles: [] },
      explorer: {
        expandedPaths: ['/workspace/cached/src'],
        rootExpanded: true,
        treeSnapshot: [
          filesystem.FileEntry.createFrom({
            name: 'src',
            path: '/workspace/cached/src',
            isDir: true,
            size: 0,
            modTime: new Date().toISOString(),
            children: [
              {
                name: 'App.tsx',
                path: '/workspace/cached/src/App.tsx',
                isDir: false,
                size: 123,
                modTime: new Date().toISOString(),
              },
            ],
          }),
        ],
      },
      activeSidebar: 'explorer',
      hiddenProfileIds: [],
    });

    disk = { '/workspace/cached': [entry('/workspace/cached/src')] };
    useIDEStore.setState({
      workspace: { name: 'cached', path: '/workspace/cached' },
      directoryTree: [],
      isLoadingTree: true,
    });

    renderHook(() => useWorkspacePersistence());

    await waitFor(() => expect(mockLoadWorkspaceState).toHaveBeenCalledWith('/workspace/cached'));
    await waitFor(() =>
      expect(useIDEStore.getState().directoryTree[0]?.path).toBe('/workspace/cached/src')
    );

    expect(useIDEStore.getState().isLoadingTree).toBe(false);
  });

  it('does not paint a persisted treeSnapshot over a root read that landed mid-restore (#256)', async () => {
    // The explorer's fresh ReadDirectoryShallow and LoadWorkspaceState race on
    // open. When the fresh root lands first, the stale snapshot must not win.
    let resolveLoad!: (state: unknown) => void;
    mockLoadWorkspaceState.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveLoad = resolve;
      })
    );
    const stale = filesystem.FileEntry.createFrom({
      name: 'old',
      path: '/ws/old',
      isDir: true,
      size: 0,
      modTime: new Date().toISOString(),
    });
    const fresh = [
      stale,
      filesystem.FileEntry.createFrom({
        name: 'created-while-closed',
        path: '/ws/created-while-closed',
        isDir: true,
        size: 0,
        modTime: new Date().toISOString(),
      }),
    ];

    disk = { '/ws': fresh };
    useIDEStore.setState({
      workspace: { name: 'ws', path: '/ws' },
      directoryTree: [],
      isLoadingTree: true,
    });

    renderHook(() => useWorkspacePersistence());
    await waitFor(() => expect(mockLoadWorkspaceState).toHaveBeenCalledWith('/ws'));

    // Fresh root read lands while the saved state is still loading.
    act(() => {
      useIDEStore.getState().mergeChildren('/ws', fresh);
    });

    // Hold the reconcile's own root read so the guard, not that read, is what
    // keeps the stale snapshot off the screen.
    let resolveRoot!: (entries: filesystem.FileEntry[]) => void;
    mockReadDirectoryShallow.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveRoot = resolve;
      })
    );
    await act(async () => {
      resolveLoad({
        workspacePath: '/ws',
        workspaceName: 'ws',
        layout: null,
        editor: { activeFilePath: '', openFiles: [] },
        explorer: { expandedPaths: [], rootExpanded: true, treeSnapshot: [stale] },
        activeSidebar: 'explorer',
        hiddenProfileIds: [],
      });
    });
    await waitFor(() => expect(mockReadDirectoryShallow).toHaveBeenCalledWith('/ws', '/ws'));
    expect(useIDEStore.getState().directoryTree.map((e) => e.path)).toEqual([
      '/ws/old',
      '/ws/created-while-closed',
    ]);

    await act(async () => {
      resolveRoot(fresh);
    });
    await restoreAndRefreshSettled();
    expect(useIDEStore.getState().directoryTree.map((e) => e.path)).toEqual([
      '/ws/old',
      '/ws/created-while-closed',
    ]);
    // The cache must hold what is on screen, not the stale snapshot and not
    // nothing: a switch-away flush serializes the cache as this path's snapshot.
    expect(getCachedWorkspaceTree('/ws')).toBe(useIDEStore.getState().directoryTree);
  });

  it('does not paint a snapshot over a root read that failed (#256)', async () => {
    let resolveLoad!: (state: unknown) => void;
    mockLoadWorkspaceState.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveLoad = resolve;
      })
    );
    mockReadDirectoryShallow.mockRejectedValue(new Error('open /ws: permission denied'));
    useIDEStore.setState({
      workspace: { name: 'ws', path: '/ws' },
      directoryTree: [],
      isLoadingTree: true,
    });

    renderHook(() => useWorkspacePersistence());
    await waitFor(() => expect(mockLoadWorkspaceState).toHaveBeenCalledWith('/ws'));
    // useDirectoryTree's uncached root read failed: the error panel is up.
    act(() => {
      useIDEStore.getState().setTreeError('Failed to read directory');
    });
    await act(async () => {
      resolveLoad({
        workspacePath: '/ws',
        workspaceName: 'ws',
        layout: null,
        editor: { activeFilePath: '', openFiles: [] },
        explorer: { expandedPaths: [], rootExpanded: true, treeSnapshot: [entry('/ws/old')] },
        activeSidebar: 'explorer',
        hiddenProfileIds: [],
      });
    });
    await restoreAndRefreshSettled();

    // A stale listing painted over the error would hide the failure.
    expect(useIDEStore.getState().directoryTree).toEqual([]);
    expect(useIDEStore.getState().treeError).toBe('Failed to read directory');
    expect(getCachedWorkspaceTree('/ws')).toBeUndefined();
  });

  it('re-reads expanded paths from disk even when the snapshot already holds their children (#256)', async () => {
    mockLoadWorkspaceState.mockResolvedValueOnce({
      workspacePath: '/ws',
      workspaceName: 'ws',
      layout: null,
      editor: { activeFilePath: '', openFiles: [] },
      explorer: {
        expandedPaths: ['/ws/src'],
        rootExpanded: true,
        treeSnapshot: [
          filesystem.FileEntry.createFrom({
            name: 'src',
            path: '/ws/src',
            isDir: true,
            size: 0,
            modTime: new Date().toISOString(),
            children: [],
          }),
        ],
      },
      activeSidebar: 'explorer',
      hiddenProfileIds: [],
    });

    disk = { '/ws': [entry('/ws/src')], '/ws/src': [entry('/ws/src/new-while-closed')] };
    useIDEStore.setState({
      workspace: { name: 'ws', path: '/ws' },
      directoryTree: [],
      isLoadingTree: false,
    });

    renderHook(() => useWorkspacePersistence());
    await restoreAndRefreshSettled();

    // A snapshot-loaded subtree is a display hint, not disk truth: the hydrate
    // must bypass ensurePathLoaded's already-loaded short-circuit.
    expect(mockReadDirectoryShallow).toHaveBeenCalledWith('/ws/src', '/ws');
    expect(useIDEStore.getState().directoryTree[0].children?.map((e) => e.path)).toEqual([
      '/ws/src/new-while-closed',
    ]);
  });

  it('marks snapshot-loaded collapsed dirs dirty so expanding them re-reads disk (#256)', async () => {
    mockLoadWorkspaceState.mockResolvedValueOnce({
      workspacePath: '/ws',
      workspaceName: 'ws',
      layout: null,
      editor: { activeFilePath: '', openFiles: [] },
      explorer: {
        expandedPaths: [],
        rootExpanded: true,
        // lib was expanded once, then collapsed: the snapshot still carries its children.
        treeSnapshot: [entry('/ws/lib', true, [entry('/ws/lib/old.ts', false)])],
      },
      activeSidebar: 'explorer',
      hiddenProfileIds: [],
    });
    disk = { '/ws': [entry('/ws/lib')], '/ws/lib': [entry('/ws/lib/new.ts', false)] };
    useIDEStore.setState({
      workspace: { name: 'ws', path: '/ws' },
      directoryTree: [],
      isLoadingTree: false,
    });

    renderHook(() => useWorkspacePersistence());
    await restoreAndRefreshSettled();

    // Collapsed: not read on open (nothing visible to refresh) but no longer
    // trusted, so the next expand reads disk instead of short-circuiting.
    expect(readPaths()).not.toContain('/ws/lib');
    expect(useIDEStore.getState().dirtyPaths.has('/ws/lib')).toBe(true);

    await act(async () => {
      await ensurePathLoaded('/ws/lib');
    });
    expect(mockReadDirectoryShallow).toHaveBeenCalledWith('/ws/lib', '/ws');
    expect(useIDEStore.getState().directoryTree[0].children?.map((e) => e.path)).toEqual([
      '/ws/lib/new.ts',
    ]);
  });

  it('loads a collapsed ancestor before an expanded descendant so its children land (#256)', async () => {
    mockLoadWorkspaceState.mockResolvedValueOnce({
      workspacePath: '/ws',
      workspaceName: 'ws',
      layout: null,
      editor: { activeFilePath: '', openFiles: [] },
      // src was collapsed with inner still expanded beneath it; no snapshot.
      explorer: { expandedPaths: ['/ws/src/inner'], rootExpanded: true },
      activeSidebar: 'explorer',
      hiddenProfileIds: [],
    });
    disk = {
      '/ws': [entry('/ws/src')],
      '/ws/src': [entry('/ws/src/inner')],
      '/ws/src/inner': [entry('/ws/src/inner/a.ts', false)],
    };
    useIDEStore.setState({
      workspace: { name: 'ws', path: '/ws' },
      directoryTree: [],
      isLoadingTree: false,
    });

    renderHook(() => useWorkspacePersistence());
    await restoreAndRefreshSettled();

    const calls = readPaths();
    expect(calls.indexOf('/ws')).toBeLessThan(calls.indexOf('/ws/src'));
    expect(calls.indexOf('/ws/src')).toBeLessThan(calls.indexOf('/ws/src/inner'));
    const inner = useIDEStore.getState().directoryTree[0].children?.[0];
    expect(inner?.path).toBe('/ws/src/inner');
    expect(inner?.children?.map((e) => e.path)).toEqual(['/ws/src/inner/a.ts']);
  });

  it('skips an expanded dir that no longer exists instead of toasting on every open (#256)', async () => {
    mockLoadWorkspaceState.mockResolvedValueOnce({
      workspacePath: '/ws',
      workspaceName: 'ws',
      layout: null,
      editor: { activeFilePath: '', openFiles: [] },
      explorer: { expandedPaths: ['/ws/gone'], rootExpanded: true },
      activeSidebar: 'explorer',
      hiddenProfileIds: [],
    });
    disk = { '/ws': [entry('/ws/kept')] };
    useIDEStore.setState({
      workspace: { name: 'ws', path: '/ws' },
      directoryTree: [],
      isLoadingTree: false,
    });

    renderHook(() => useWorkspacePersistence());
    await restoreAndRefreshSettled();

    expect(readPaths()).not.toContain('/ws/gone');
    expect(useIDEStore.getState().toast).toBeNull();
  });

  it('still distrusts a painted cached tree when the saved state fails to load (#256)', async () => {
    mockLoadWorkspaceState.mockRejectedValueOnce(new Error('state file corrupt'));
    setCachedWorkspaceTree('/ws', [entry('/ws/lib', true, [entry('/ws/lib/old.ts', false)])]);
    disk = { '/ws': [entry('/ws/lib')] };
    useIDEStore.setState({
      workspace: { name: 'ws', path: '/ws' },
      directoryTree: [],
      isLoadingTree: false,
    });

    renderHook(() => useWorkspacePersistence());
    await restoreAndRefreshSettled();

    expect(mockReadDirectoryShallow).toHaveBeenCalledWith('/ws', '/ws');
    expect(useIDEStore.getState().dirtyPaths.has('/ws/lib')).toBe(true);
  });

  it('still distrusts a painted cached tree when there is no saved state (#256)', async () => {
    mockLoadWorkspaceState.mockResolvedValueOnce(null);
    setCachedWorkspaceTree('/ws', [entry('/ws/lib', true, [entry('/ws/lib/old.ts', false)])]);
    disk = { '/ws': [entry('/ws/lib')] };
    useIDEStore.setState({
      workspace: { name: 'ws', path: '/ws' },
      directoryTree: [],
      isLoadingTree: false,
    });

    renderHook(() => useWorkspacePersistence());
    await restoreAndRefreshSettled();

    expect(mockReadDirectoryShallow).toHaveBeenCalledWith('/ws', '/ws');
    expect(useIDEStore.getState().dirtyPaths.has('/ws/lib')).toBe(true);
  });

  it('stops the reconcile below a root that failed to read (#256)', async () => {
    mockLoadWorkspaceState.mockResolvedValueOnce({
      workspacePath: '/ws',
      workspaceName: 'ws',
      layout: null,
      editor: { activeFilePath: '', openFiles: [] },
      explorer: {
        expandedPaths: ['/ws/src'],
        rootExpanded: true,
        treeSnapshot: [entry('/ws/src', true, [])],
      },
      activeSidebar: 'explorer',
      hiddenProfileIds: [],
    });
    mockReadDirectoryShallow.mockRejectedValue(new Error('open /ws: permission denied'));
    useIDEStore.setState({
      workspace: { name: 'ws', path: '/ws' },
      directoryTree: [],
      isLoadingTree: false,
    });

    renderHook(() => useWorkspacePersistence());
    await restoreAndRefreshSettled();

    // Nothing beneath an unreadable root can be checked against a fresh parent.
    expect(readPaths()).toEqual(['/ws']);
    expect(useIDEStore.getState().dirtyPaths.has('/ws')).toBe(true);
  });

  // #772: the restore adds the saved tabs behind whatever the user is doing,
  // and activates the saved tab at the end only if the user has not picked one.
  describe('restores tabs in the background (#772)', () => {
    const readResult = (content: string) => ({
      content,
      encoding: 'utf-8',
      lineEndings: 'LF',
      size: content.length,
      isBinary: false,
    });
    type SavedTab = {
      path: string;
      scrollTop?: number;
      topLine?: number;
      topColumn?: number;
      scrollLeft?: number;
      cursorLine?: number;
      cursorColumn?: number;
    };
    const savedSession = (activeFilePath: string, tabs: SavedTab[], layout: unknown = null) => ({
      workspacePath: '/ws',
      workspaceName: 'ws',
      layout,
      editor: {
        activeFilePath,
        openFiles: tabs.map((tab) => ({ scrollTop: 0, cursorLine: 0, cursorColumn: 0, ...tab })),
      },
      explorer: { expandedPaths: [], rootExpanded: true },
      activeSidebar: 'explorer',
      hiddenProfileIds: [],
    });
    /** Every read answers at once except `held`'s, which waits for the returned calls. */
    const holdRead = (held: string) => {
      let answer!: (value: unknown) => void;
      let fail!: (reason: Error) => void;
      const read = new Promise((resolve, reject) => {
        answer = resolve;
        fail = reject;
      });
      mockReadFile.mockImplementation((path: string) =>
        path === held ? read : Promise.resolve(readResult(path))
      );
      return { answer: () => act(async () => answer(readResult(held))), fail };
    };
    const startRestore = () => {
      useIDEStore.setState({
        workspace: { name: 'ws', path: '/ws' },
        directoryTree: [],
        isLoadingTree: false,
      });
      renderHook(() => useWorkspacePersistence());
    };
    const restoreDone = () =>
      waitFor(() => expect(useIDEStore.getState().isRestoringWorkspace).toBe(false));
    // A tab click: the user's newest action, recorded as a pick of that file.
    const pickTab = (id: string) =>
      act(() => {
        recordFilePick(beginEditorIntent(), id);
        useIDEStore.getState().setActiveFile(id);
      });
    const openIds = () => useIDEStore.getState().openFiles.map((f) => f.id);

    afterEach(() => {
      useGitStore.setState({ diffSession: null, diffFocused: false });
    });

    // A tab shown before its saved place arrives would be cached by the editor
    // at the top and keep that place (#766); one held back until every read
    // finished would miss changes on disk meanwhile.
    it('restored tabs join without being activated, with their saved cursor and scroll', async () => {
      mockLoadWorkspaceState.mockResolvedValueOnce(
        savedSession('/ws/b.ts', [
          { path: '/ws/a.ts', scrollTop: 325, cursorLine: 12, cursorColumn: 4 },
          { path: '/ws/b.ts' },
        ])
      );
      const b = holdRead('/ws/b.ts');
      // Every state the editor could render: a.ts never open without its place.
      const withoutPlace: string[] = [];
      const unsubscribe = useIDEStore.subscribe((state) => {
        const a = state.openFiles.find((f) => f.path === '/ws/a.ts');
        if (
          a &&
          (state.scrollPositions[a.id]?.scrollTop !== 325 ||
            state.cursorPositions[a.id]?.line !== 12)
        ) {
          withoutPlace.push(a.id);
        }
      });

      startRestore();
      await waitFor(() => expect(mockReadFile).toHaveBeenCalledWith('/ws/b.ts'));
      await act(async () => {});
      // a.ts is a tab already, with its saved place, but not shown yet.
      expect(openIds()).toEqual(['/ws/a.ts']);
      expect(useIDEStore.getState().scrollPositions['/ws/a.ts']).toEqual({ scrollTop: 325 });
      expect(useIDEStore.getState().cursorPositions['/ws/a.ts']).toEqual({ line: 12, column: 4 });
      expect(useIDEStore.getState().activeFileId).toBeNull();

      await b.answer();
      await restoreDone();
      unsubscribe();

      expect(openIds()).toEqual(['/ws/a.ts', '/ws/b.ts']);
      expect(useIDEStore.getState().activeFileId).toBe('/ws/b.ts');
      expect(withoutPlace).toEqual([]);
    });

    // Pixels point into estimated line heights until the lines are drawn, so a
    // wrapped file reopened from them lands lines away (#772). A file saved
    // before the character place existed has pixels only.
    it('restores each place by its first visible character, or by pixels when that is all it has', async () => {
      mockLoadWorkspaceState.mockResolvedValueOnce(
        savedSession('/ws/a.ts', [
          { path: '/ws/a.ts', scrollTop: 9000, topLine: 412, topColumn: 361 },
          { path: '/ws/b.ts', scrollTop: 2700, topLine: 151, topColumn: 1, scrollLeft: 240 },
          { path: '/ws/c.ts', scrollTop: 325 },
          { path: '/ws/d.ts' },
        ])
      );
      mockReadFile.mockImplementation((path: string) => Promise.resolve(readResult(path)));

      startRestore();
      await restoreDone();

      expect(useIDEStore.getState().scrollPositions).toEqual({
        '/ws/a.ts': { scrollTop: 9000, topLine: 412, topColumn: 361, scrollLeft: 0 },
        '/ws/b.ts': { scrollTop: 2700, topLine: 151, topColumn: 1, scrollLeft: 240 },
        '/ws/c.ts': { scrollTop: 325 },
      });
    });

    it('saves each place by its first visible character next to the pixels older builds read', async () => {
      mockLoadWorkspaceState.mockResolvedValueOnce(
        savedSession('/ws/a.ts', [{ path: '/ws/a.ts' }, { path: '/ws/b.ts' }])
      );
      mockReadFile.mockImplementation((path: string) => Promise.resolve(readResult(path)));
      startRestore();
      await restoreDone();

      jest.useFakeTimers();
      try {
        act(() =>
          useIDEStore.getState().setScrollPosition('/ws/a.ts', {
            scrollTop: 2700,
            topLine: 151,
            topColumn: 1,
            scrollLeft: 240,
          })
        );
        act(() => {
          jest.advanceTimersByTime(2000);
        });
      } finally {
        jest.useRealTimers();
      }
      await waitFor(() => expect(mockSaveWorkspaceState).toHaveBeenCalled());

      const saved = lastSavedWorkspaceState as { editor: { openFiles: unknown[] } };
      expect(saved.editor.openFiles).toEqual([
        {
          path: '/ws/a.ts',
          cursorLine: 1,
          cursorColumn: 1,
          scrollTop: 2700,
          topLine: 151,
          topColumn: 1,
          scrollLeft: 240,
        },
        { path: '/ws/b.ts', cursorLine: 1, cursorColumn: 1, scrollTop: 0 },
      ]);
    });

    it('keeps a tab closed that the user closed while the restore was still reading', async () => {
      mockLoadWorkspaceState.mockResolvedValueOnce(
        savedSession('/ws/b.ts', [{ path: '/ws/a.ts' }, { path: '/ws/b.ts' }])
      );
      const b = holdRead('/ws/b.ts');

      startRestore();
      await waitFor(() => expect(mockReadFile).toHaveBeenCalledWith('/ws/b.ts'));
      await waitFor(() => expect(openIds()).toHaveLength(1));
      act(() => useIDEStore.getState().closeFile('/ws/a.ts'));

      await b.answer();
      await restoreDone();
      expect(openIds()).toEqual(['/ws/b.ts']);
    });

    it('does not read or reselect a saved tab opened and closed before its turn', async () => {
      mockLoadWorkspaceState.mockResolvedValueOnce(
        savedSession('/ws/c.ts', [
          { path: '/ws/a.ts' },
          { path: '/ws/slow.ts' },
          { path: '/ws/c.ts' },
        ])
      );
      const slow = holdRead('/ws/slow.ts');
      startRestore();
      await waitFor(() => expect(openIds()).toEqual(['/ws/a.ts']));
      await act(async () => {
        await ensureEditorFileOpen('/ws/c.ts');
      });
      expect(useIDEStore.getState().activeFileId).toBe('/ws/c.ts');
      act(() => useIDEStore.getState().closeFile('/ws/c.ts'));
      expect(openIds()).toEqual(['/ws/a.ts']);

      await slow.answer();
      await restoreDone();
      expect(mockReadFile.mock.calls.map(([path]) => path)).toEqual([
        '/ws/a.ts',
        '/ws/slow.ts',
        '/ws/c.ts',
      ]);
      expect(openIds()).toEqual(['/ws/a.ts', '/ws/slow.ts']);
      expect(useIDEStore.getState().activeFileId).toBe('/ws/slow.ts');
    });

    it('ignores a saved read if the file was opened and closed under another spelling', async () => {
      const saved = 'C:\\ws\\C.ts';
      mockLoadWorkspaceState.mockResolvedValueOnce(savedSession(saved, [{ path: saved }]));
      const pending = holdRead(saved);
      startRestore();
      await waitFor(() => expect(mockReadFile).toHaveBeenCalledWith(saved));
      await act(async () => {
        const file = await ensureEditorFileOpen('c:/ws/c.ts');
        expect(file).not.toBeNull();
        useIDEStore.getState().closeFile(file!.id);
      });

      await pending.answer();
      await restoreDone();
      expect(openIds()).toEqual([]);
      expect(useIDEStore.getState().activeFileId).toBeNull();

      // Only the old restore was cancelled for this file.
      await act(async () => {
        await ensureEditorFileOpen('c:/ws/c.ts');
      });
      expect(openIds()).toHaveLength(1);
    });

    it('restore keeps a tab the user picked during the restore', async () => {
      mockLoadWorkspaceState.mockResolvedValueOnce(
        savedSession('/ws/a.ts', [{ path: '/ws/a.ts' }, { path: '/ws/b.ts' }, { path: '/ws/c.ts' }])
      );
      const c = holdRead('/ws/c.ts');

      startRestore();
      await waitFor(() => expect(openIds()).toEqual(['/ws/a.ts', '/ws/b.ts']));
      pickTab('/ws/b.ts');
      await c.answer();
      await restoreDone();

      expect(openIds()).toEqual(['/ws/a.ts', '/ws/b.ts', '/ws/c.ts']);
      expect(useIDEStore.getState().activeFileId).toBe('/ws/b.ts');
    });

    it('restore activates the saved tab when the user’s pick was closed', async () => {
      mockLoadWorkspaceState.mockResolvedValueOnce(
        savedSession('/ws/c.ts', [{ path: '/ws/a.ts' }, { path: '/ws/b.ts' }, { path: '/ws/c.ts' }])
      );
      const c = holdRead('/ws/c.ts');

      startRestore();
      await waitFor(() => expect(openIds()).toEqual(['/ws/a.ts', '/ws/b.ts']));
      pickTab('/ws/b.ts');
      // Closing it puts a.ts in front, but that was the close, not a pick.
      act(() => useIDEStore.getState().closeFile('/ws/b.ts'));
      expect(useIDEStore.getState().activeFileId).toBe('/ws/a.ts');
      await c.answer();
      await restoreDone();

      expect(useIDEStore.getState().activeFileId).toBe('/ws/c.ts');
    });

    it('restore activates the saved tab when only a surface was picked', async () => {
      mockLoadWorkspaceState.mockResolvedValueOnce(
        savedSession('/ws/a.ts', [{ path: '/ws/a.ts' }, { path: '/ws/b.ts' }])
      );
      const b = holdRead('/ws/b.ts');
      useGitStore.setState({
        diffSession: {
          path: 'a.ts',
          absPath: '/ws/a.ts',
          context: 'unstaged',
          left: { label: 'Index', content: 'old' },
          right: { label: 'Working Tree', content: 'new' },
          binary: false,
          truncated: false,
          hunks: [],
        },
      });

      startRestore();
      await waitFor(() => expect(openIds()).toEqual(['/ws/a.ts']));
      // The diff tab click.
      act(() => {
        beginEditorIntent();
        focusEditorSurface('diff');
      });
      await b.answer();
      await restoreDone();

      expect(useIDEStore.getState().activeFileId).toBe('/ws/a.ts');
      expect(useGitStore.getState().diffFocused).toBe(true);
    });

    it('restore falls back to the last restored tab still open', async () => {
      mockLoadWorkspaceState.mockResolvedValueOnce(
        savedSession('/ws/b.ts', [{ path: '/ws/a.ts' }, { path: '/ws/b.ts' }, { path: '/ws/c.ts' }])
      );
      const c = holdRead('/ws/c.ts');

      startRestore();
      await waitFor(() => expect(openIds()).toHaveLength(2));
      act(() => useIDEStore.getState().closeFile('/ws/b.ts'));
      // The restore logs the failed read; restored after so later tests still warn.
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        await act(async () => c.fail(new Error('gone')));
        await restoreDone();
      } finally {
        warn.mockRestore();
      }

      expect(openIds()).toEqual(['/ws/a.ts']);
      expect(useIDEStore.getState().activeFileId).toBe('/ws/a.ts');
    });

    // Drive-letter paths compare without case and either slash.
    it('restore skips a file the user opened under another spelling', async () => {
      mockLoadWorkspaceState.mockResolvedValueOnce(
        savedSession('C:\\ws\\A.ts', [
          { path: 'C:\\ws\\A.ts', scrollTop: 90 },
          { path: '/ws/b.ts' },
        ])
      );
      const a = holdRead('C:\\ws\\A.ts');
      const usersTab = {
        id: 'c:/ws/a.ts',
        name: 'a.ts',
        path: 'c:/ws/a.ts',
        content: 'mine',
        isModified: false,
        language: 'typescript',
        encoding: 'utf-8',
        lineEndings: 'LF',
      };

      startRestore();
      await waitFor(() => expect(mockReadFile).toHaveBeenCalledWith('C:\\ws\\A.ts'));
      act(() => {
        recordFilePick(beginEditorIntent(), usersTab.id);
        useIDEStore.getState().openFile(usersTab);
      });
      await a.answer();
      await restoreDone();

      expect(openIds()).toEqual(['c:/ws/a.ts', '/ws/b.ts']);
      expect(useIDEStore.getState().openFiles[0].content).toBe('mine');
      expect(useIDEStore.getState().activeFileId).toBe('c:/ws/a.ts');
    });

    // Reading it anyway would add it back if the user closed it during the read.
    it('restore does not read a file the user opened before it got there', async () => {
      mockLoadWorkspaceState.mockResolvedValueOnce(
        savedSession('/ws/a.ts', [{ path: '/ws/a.ts' }, { path: '/ws/b.ts' }, { path: '/ws/c.ts' }])
      );
      const answers = new Map<string, () => void>();
      mockReadFile.mockImplementation(
        (path: string) =>
          new Promise((resolve) => answers.set(path, () => resolve(readResult(path))))
      );
      const answer = (path: string) => act(async () => answers.get(path)?.());

      startRestore();
      await waitFor(() => expect(mockReadFile).toHaveBeenCalledWith('/ws/a.ts'));
      act(() => {
        recordFilePick(beginEditorIntent(), '/ws/b.ts');
        useIDEStore.getState().openFile({
          id: '/ws/b.ts',
          name: 'b.ts',
          path: '/ws/b.ts',
          content: 'mine',
          isModified: false,
          language: 'typescript',
          encoding: 'utf-8',
          lineEndings: 'LF',
        });
      });
      await answer('/ws/a.ts');
      await waitFor(() => expect(mockReadFile).toHaveBeenCalledTimes(2));
      expect(mockReadFile).not.toHaveBeenCalledWith('/ws/b.ts');

      act(() => useIDEStore.getState().closeFile('/ws/b.ts'));
      await answer('/ws/b.ts');
      await answer('/ws/c.ts');
      await restoreDone();

      expect(openIds()).toEqual(['/ws/a.ts', '/ws/c.ts']);
    });

    // With the saved active tab gone, the restore falls back to the last saved
    // tab still open. A saved tab the user opened first counts, though it was
    // not read again.
    it.each([
      ['alone', ['/ws/a.ts', '/ws/b.ts'], ['/ws/b.ts']],
      ['among several', ['/ws/a.ts', '/ws/c.ts', '/ws/b.ts'], ['/ws/b.ts', '/ws/c.ts']],
    ])(
      'falls back to a saved tab the user opened first when the saved active tab is gone (%s)',
      async (_, saved, open) => {
        mockLoadWorkspaceState.mockResolvedValueOnce(
          savedSession(
            '/ws/a.ts',
            saved.map((path) => ({ path }))
          )
        );
        const a = holdRead('/ws/a.ts');

        startRestore();
        await waitFor(() => expect(mockReadFile).toHaveBeenCalledWith('/ws/a.ts'));
        // The user opens b.ts and acts again before it lands: it joins behind.
        await act(async () => {
          const opening = ensureEditorFileOpen('/ws/b.ts');
          beginEditorIntent();
          await opening;
        });
        expect(openIds()).toEqual(['/ws/b.ts']);
        expect(useIDEStore.getState().activeFileId).toBeNull();

        await act(async () => a.fail(new Error('gone')));
        await restoreDone();

        expect(openIds()).toEqual(open);
        expect(useIDEStore.getState().activeFileId).toBe('/ws/b.ts');
      }
    );

    it('a Files reveal during the state read survives the saved layout', async () => {
      let answerLoad!: (state: unknown) => void;
      mockLoadWorkspaceState.mockReturnValueOnce(
        new Promise((resolve) => {
          answerLoad = resolve;
        })
      );
      mockReadFile.mockImplementation((path: string) => Promise.resolve(readResult(path)));

      startRestore();
      await waitFor(() => expect(mockLoadWorkspaceState).toHaveBeenCalledWith('/ws'));
      // An open from the tree lands while the saved state is still loading.
      await act(async () => {
        await ensureEditorFileOpen('/ws/x.ts');
      });
      await act(async () =>
        answerLoad(
          savedSession('', [], {
            panelSizes: { left: 260, right: 280, bottom: 200, golem: 400 },
            leftCollapsed: false,
            rightCollapsed: false,
            bottomCollapsed: false,
            centerOrder: 'files-first',
            golemCollapsed: false,
            filesCollapsed: true,
          })
        )
      );
      await restoreDone();

      expect(useIDEStore.getState().isFilesPanelCollapsed).toBe(false);
      expect(useIDEStore.getState().centerReveal).toBe('files');
      expect(useIDEStore.getState().activeFileId).toBe('/ws/x.ts');
    });

    it.each([
      { filesCollapsed: true, golemCollapsed: false },
      { filesCollapsed: false, golemCollapsed: false },
      { filesCollapsed: false, golemCollapsed: true },
    ])('keeps a Files collapse over saved layout %j', async (savedLayout) => {
      let answerLoad!: (state: unknown) => void;
      mockLoadWorkspaceState.mockReturnValueOnce(
        new Promise((resolve) => {
          answerLoad = resolve;
        })
      );
      mockReadFile.mockImplementation((path: string) => Promise.resolve(readResult(path)));

      startRestore();
      await waitFor(() => expect(mockLoadWorkspaceState).toHaveBeenCalledWith('/ws'));
      await act(async () => {
        await ensureEditorFileOpen('/ws/x.ts');
      });
      // The FILES header's collapse button: the user's newest word on Files.
      act(() => {
        beginEditorIntent();
        noteFilesCollapse();
        useIDEStore.getState().setFilesPanelCollapsed(true);
      });
      await act(async () =>
        answerLoad(
          savedSession('', [], {
            panelSizes: { left: 260, right: 280, bottom: 200, golem: 400 },
            leftCollapsed: false,
            rightCollapsed: false,
            bottomCollapsed: false,
            centerOrder: 'files-first',
            ...savedLayout,
          })
        )
      );
      await restoreDone();

      expect(useIDEStore.getState().isFilesPanelCollapsed).toBe(true);
      expect(useIDEStore.getState().isGolemPanelCollapsed).toBe(false);
      expect(useIDEStore.getState().centerReveal).toBe('golem');
    });
  });

  // A disk read that has not answered (a hung network or FUSE mount) must not
  // hold the restore: tabs reopen and session saves resume while the tree
  // refresh is still waiting, and the refreshed listing lands when it does.
  // v0.13.0 trusted a snapshot-loaded dir and read nothing for it, so its tabs
  // reopened at once.
  it('reopens tabs and resumes saves while an expanded dir read is still out (#256)', async () => {
    mockLoadWorkspaceState.mockResolvedValueOnce({
      workspacePath: '/ws',
      workspaceName: 'ws',
      layout: null,
      editor: {
        activeFilePath: '/ws/a.ts',
        openFiles: [{ path: '/ws/a.ts', scrollTop: 0, cursorLine: 0, cursorColumn: 0 }],
      },
      explorer: {
        expandedPaths: ['/ws/mnt'],
        rootExpanded: true,
        treeSnapshot: [entry('/ws/mnt', true, [entry('/ws/mnt/old')])],
      },
      activeSidebar: 'explorer',
      hiddenProfileIds: [],
    });
    let answerMnt!: (entries: filesystem.FileEntry[]) => void;
    const mntRead = new Promise<filesystem.FileEntry[]>((resolve) => {
      answerMnt = resolve;
    });
    mockReadDirectoryShallow.mockImplementation((path: string) =>
      path === '/ws/mnt' ? mntRead : Promise.resolve(disk[path] ?? [])
    );
    disk = { '/ws': [entry('/ws/mnt')] };
    mockReadFile.mockResolvedValue({
      content: 'a',
      encoding: 'utf-8',
      lineEndings: 'LF',
      size: 1,
      isBinary: false,
    });
    useIDEStore.setState({
      workspace: { name: 'ws', path: '/ws' },
      directoryTree: [],
      isLoadingTree: false,
    });

    renderHook(() => useWorkspacePersistence());
    await waitFor(() => expect(mockReadDirectoryShallow).toHaveBeenCalledWith('/ws/mnt', '/ws'));

    await waitFor(() => expect(useIDEStore.getState().isRestoringWorkspace).toBe(false));
    expect(useIDEStore.getState().openFiles.map((f) => f.path)).toEqual(['/ws/a.ts']);

    // Saves resume with the read still out, carrying the restored tab.
    act(() => void window.dispatchEvent(new Event('blur')));
    await waitFor(() => expect(mockSaveWorkspaceState).toHaveBeenCalled());
    const saved = lastSavedWorkspaceState as {
      workspacePath: string;
      editor: { openFiles: { path: string }[] };
    };
    expect(saved.workspacePath).toBe('/ws');
    expect(saved.editor.openFiles.map((f) => f.path)).toEqual(['/ws/a.ts']);

    // The refresh is still running and lands the fresh listing when the read
    // answers. (treeRefreshes recording it proves the waits above are real.)
    expect(treeRefreshes).toHaveLength(1);
    expect(useIDEStore.getState().directoryTree[0].children?.map((e) => e.path)).toEqual([
      '/ws/mnt/old',
    ]);
    await act(async () => {
      answerMnt([entry('/ws/mnt/new')]);
      await Promise.all(treeRefreshes);
    });
    expect(useIDEStore.getState().directoryTree[0].children?.map((e) => e.path)).toEqual([
      '/ws/mnt/new',
    ]);
  });

  it('does not read an expanded path that is now a file (#256)', async () => {
    mockLoadWorkspaceState.mockResolvedValueOnce({
      workspacePath: '/ws',
      workspaceName: 'ws',
      layout: null,
      editor: { activeFilePath: '', openFiles: [] },
      // build/ was an expanded directory; it is a file now.
      explorer: { expandedPaths: ['/ws/build'], rootExpanded: true },
      activeSidebar: 'explorer',
      hiddenProfileIds: [],
    });
    disk = { '/ws': [entry('/ws/build', false)] };
    useIDEStore.setState({
      workspace: { name: 'ws', path: '/ws' },
      directoryTree: [],
      isLoadingTree: false,
    });

    renderHook(() => useWorkspacePersistence());
    await restoreAndRefreshSettled();

    expect(readPaths()).not.toContain('/ws/build');
    expect(useIDEStore.getState().toast).toBeNull();
    expect(useIDEStore.getState().directoryTree[0].unreadable).toBeFalsy();
  });

  it('hydrates expanded paths in ancestor-first order on restore', async () => {
    mockLoadWorkspaceState.mockResolvedValueOnce({
      workspacePath: '/r',
      workspaceName: 'r',
      layout: null,
      editor: { activeFilePath: '', openFiles: [] },
      explorer: {
        // deliberately deep-first to verify sorting
        expandedPaths: ['/r/a/b', '/r/a'],
        rootExpanded: true,
      },
      activeSidebar: 'explorer',
      hiddenProfileIds: [],
    });
    disk = { '/r': [entry('/r/a')], '/r/a': [entry('/r/a/b')] };

    useIDEStore.setState({
      workspace: { name: 'r', path: '/r' },
      directoryTree: [],
      isLoadingTree: false,
    });

    renderHook(() => useWorkspacePersistence());

    await waitFor(() => expect(mockLoadWorkspaceState).toHaveBeenCalledWith('/r'));
    await restoreAndRefreshSettled();

    const calls = readPaths();
    expect(calls).toContain('/r/a');
    expect(calls).toContain('/r/a/b');
    // root, then /r/a (depth 1), then /r/a/b (depth 2)
    expect(calls.indexOf('/r')).toBeLessThan(calls.indexOf('/r/a'));
    expect(calls.indexOf('/r/a')).toBeLessThan(calls.indexOf('/r/a/b'));
  });

  it('does not hydrate expanded paths outside the current workspace root', async () => {
    mockLoadWorkspaceState.mockResolvedValueOnce({
      workspacePath: '/r',
      workspaceName: 'r',
      layout: null,
      editor: { activeFilePath: '', openFiles: [] },
      explorer: {
        expandedPaths: ['/r/a', '/other/x'],
        rootExpanded: true,
      },
      activeSidebar: 'explorer',
      hiddenProfileIds: [],
    });
    disk = { '/r': [entry('/r/a')] };

    useIDEStore.setState({
      workspace: { name: 'r', path: '/r' },
      directoryTree: [],
      isLoadingTree: false,
    });

    renderHook(() => useWorkspacePersistence());

    await waitFor(() => expect(mockLoadWorkspaceState).toHaveBeenCalledWith('/r'));
    await restoreAndRefreshSettled();

    const calls = readPaths();
    expect(calls).toContain('/r/a');
    expect(calls).not.toContain('/other/x');
  });

  it('hydrates Windows expanded paths under the current workspace root', async () => {
    mockLoadWorkspaceState.mockResolvedValueOnce({
      workspacePath: 'C:\\repo',
      workspaceName: 'repo',
      layout: null,
      editor: { activeFilePath: '', openFiles: [] },
      explorer: {
        expandedPaths: ['C:\\repo\\a\\b', 'C:\\repo\\a', 'D:\\other\\x'],
        rootExpanded: true,
      },
      activeSidebar: 'explorer',
      hiddenProfileIds: [],
    });
    disk = { 'C:\\repo': [entry('C:\\repo\\a')], 'C:\\repo\\a': [entry('C:\\repo\\a\\b')] };

    useIDEStore.setState({
      workspace: { name: 'repo', path: 'C:\\repo' },
      directoryTree: [],
      isLoadingTree: false,
    });

    renderHook(() => useWorkspacePersistence());

    await waitFor(() => expect(mockLoadWorkspaceState).toHaveBeenCalledWith('C:\\repo'));
    await restoreAndRefreshSettled();

    const calls = readPaths();
    expect(calls).toContain('C:\\repo\\a');
    expect(calls).toContain('C:\\repo\\a\\b');
    expect(calls).not.toContain('D:\\other\\x');
    expect(calls.indexOf('C:\\repo\\a')).toBeLessThan(calls.indexOf('C:\\repo\\a\\b'));
  });

  it('persists tree snapshots when the directory tree changes', async () => {
    jest.useFakeTimers();

    try {
      useIDEStore.setState({
        workspace: { name: 'tree-save', path: '/workspace/tree-save' },
        directoryTree: [],
        isLoadingTree: false,
      });

      renderHook(() => useWorkspacePersistence());

      await waitFor(() =>
        expect(mockLoadWorkspaceState).toHaveBeenCalledWith('/workspace/tree-save')
      );
      await waitFor(() => expect(useIDEStore.getState().isRestoringWorkspace).toBe(false));

      const treeEntry = filesystem.FileEntry.createFrom({
        name: 'src',
        path: '/workspace/tree-save/src',
        isDir: true,
        size: 0,
        modTime: new Date().toISOString(),
      });

      act(() => {
        useIDEStore.getState().setDirectoryTree([treeEntry]);
      });

      act(() => {
        jest.advanceTimersByTime(2000);
      });

      await waitFor(() => expect(mockSaveWorkspaceState).toHaveBeenCalled());

      const savedState = lastSavedWorkspaceState as {
        explorer: { treeSnapshot: filesystem.FileEntry[] };
      };
      expect(savedState.explorer.treeSnapshot).toEqual([treeEntry]);
      expect(getCachedWorkspaceTree('/workspace/tree-save')).toEqual([treeEntry]);
    } finally {
      jest.useRealTimers();
    }
  });

  // #450: Show hidden folders filters only what the explorer shows, so a
  // hidden branch stays in the saved snapshot and the tree cache.
  it('keeps hidden folders in the saved snapshot while they are hidden', async () => {
    jest.useFakeTimers();
    try {
      useIDEStore.setState({
        workspace: { name: 'tree-hidden', path: '/workspace/tree-hidden' },
        directoryTree: [],
        isLoadingTree: false,
      });
      useIDEStore.getState().setShowHiddenFolders(false);
      renderHook(() => useWorkspacePersistence());
      await waitFor(() => expect(useIDEStore.getState().isRestoringWorkspace).toBe(false));

      const github = filesystem.FileEntry.createFrom({
        name: '.github',
        path: '/workspace/tree-hidden/.github',
        isDir: true,
        size: 0,
        modTime: new Date().toISOString(),
      });
      act(() => {
        useIDEStore.getState().setDirectoryTree([github]);
      });
      act(() => {
        jest.advanceTimersByTime(2000);
      });

      await waitFor(() => expect(mockSaveWorkspaceState).toHaveBeenCalled());
      const savedState = lastSavedWorkspaceState as {
        explorer: { treeSnapshot: filesystem.FileEntry[] };
      };
      expect(savedState.explorer.treeSnapshot).toEqual([github]);
      expect(getCachedWorkspaceTree('/workspace/tree-hidden')).toEqual([github]);
    } finally {
      useIDEStore.getState().setShowHiddenFolders(true);
      jest.useRealTimers();
    }
  });

  it('saves the previous workspace tree, not the live one, when switching workspaces', async () => {
    const treeA = filesystem.FileEntry.createFrom({
      name: 'main.go',
      path: '/workspace/A/main.go',
      isDir: false,
      size: 1,
      modTime: new Date().toISOString(),
    });
    const treeB = filesystem.FileEntry.createFrom({
      name: '_deployment',
      path: '/workspace/B/_deployment',
      isDir: true,
      size: 0,
      modTime: new Date().toISOString(),
    });

    // Workspace A is open with its tree cached (as the save subscription would
    // have done while A was active); the disk agrees with it.
    setCachedWorkspaceTree('/workspace/A', [treeA]);
    disk = { '/workspace/A': [treeA] };
    useIDEStore.setState({
      workspace: { name: 'A', path: '/workspace/A' },
      directoryTree: [treeA],
      isLoadingTree: false,
    });

    renderHook(() => useWorkspacePersistence());
    await waitFor(() => expect(mockLoadWorkspaceState).toHaveBeenCalledWith('/workspace/A'));
    await waitFor(() => expect(useIDEStore.getState().isRestoringWorkspace).toBe(false));

    mockSaveWorkspaceState.mockClear();

    // Simulate openWorkspaceByPath: swap workspace AND live directoryTree to B
    // in a single store update. This is the moment the switch-flush of A runs.
    act(() => {
      useIDEStore.setState({
        workspace: { name: 'B', path: '/workspace/B' },
        directoryTree: [treeB],
        isLoadingTree: false,
      });
    });

    await waitFor(() =>
      expect(
        mockSaveWorkspaceState.mock.calls.some(
          (c) => (c[0] as { workspacePath: string }).workspacePath === '/workspace/A'
        )
      ).toBe(true)
    );

    const savedForA = mockSaveWorkspaceState.mock.calls
      .map(
        (c) =>
          c[0] as {
            workspacePath: string;
            explorer: { treeSnapshot?: filesystem.FileEntry[] };
          }
      )
      .find((s) => s.workspacePath === '/workspace/A');

    // A's persisted snapshot must be A's tree, never B's live tree.
    expect(savedForA?.explorer.treeSnapshot).toEqual([treeA]);
  });

  it('saves the outgoing hidden profiles when openWorkspaceByPath resets run state', async () => {
    useIDEStore.setState({ workspace: { name: 'A', path: '/workspace/A' } });

    renderHook(() => useWorkspacePersistence());
    await waitFor(() => expect(mockLoadWorkspaceState).toHaveBeenCalledWith('/workspace/A'));
    await waitFor(() => expect(useIDEStore.getState().isRestoringWorkspace).toBe(false));

    // Hide two profiles while A is the active workspace.
    act(() => {
      useIDEStore.getState().hideProfile('lint');
      useIDEStore.getState().hideProfile('e2e');
    });
    mockSaveWorkspaceState.mockClear();

    // openWorkspaceByPath clears transient run state before publishing the new
    // workspace identity. The switch-flush of A runs afterwards, so it must
    // still see A's hidden profiles rather than an already-emptied list.
    act(() => {
      openWorkspaceByPath('/workspace/B');
    });

    await waitFor(() =>
      expect(
        mockSaveWorkspaceState.mock.calls.some(
          (c) => (c[0] as { workspacePath: string }).workspacePath === '/workspace/A'
        )
      ).toBe(true)
    );

    const savedForA = mockSaveWorkspaceState.mock.calls
      .map((c) => c[0] as { workspacePath: string; hiddenProfileIds?: string[] })
      .find((s) => s.workspacePath === '/workspace/A');
    expect(savedForA?.hiddenProfileIds).toEqual(['lint', 'e2e']);

    // B starts with no inherited hidden profiles once its restore has run.
    await waitFor(() => expect(useIDEStore.getState().hiddenProfileIds).toEqual([]));
  });

  it('ignores a treeSnapshot whose entries are not under the workspace root', async () => {
    // Simulates disk state already polluted by a prior cross-workspace switch:
    // firn's saved snapshot actually holds quantum-trader's tree.
    mockLoadWorkspaceState.mockResolvedValueOnce({
      workspacePath: '/workspace/firn',
      workspaceName: 'firn',
      layout: null,
      editor: { activeFilePath: '', openFiles: [] },
      explorer: {
        expandedPaths: [],
        rootExpanded: true,
        treeSnapshot: [
          filesystem.FileEntry.createFrom({
            name: '_deployment',
            path: '/workspace/quantum/_deployment',
            isDir: true,
            size: 0,
            modTime: new Date().toISOString(),
          }),
        ],
      },
      activeSidebar: 'explorer',
      hiddenProfileIds: [],
    });

    useIDEStore.setState({
      workspace: { name: 'firn', path: '/workspace/firn' },
      directoryTree: [],
      isLoadingTree: false,
    });

    renderHook(() => useWorkspacePersistence());

    await waitFor(() => expect(mockLoadWorkspaceState).toHaveBeenCalledWith('/workspace/firn'));
    await waitFor(() => expect(useIDEStore.getState().isRestoringWorkspace).toBe(false));

    // The foreign (quantum) snapshot must be ignored, not painted under firn,
    // and must not reach the in-memory cache for firn: the cache mirrors what
    // the disk reconcile put on screen.
    expect(useIDEStore.getState().directoryTree).toEqual([]);
    expect(getCachedWorkspaceTree('/workspace/firn')).toBe(useIDEStore.getState().directoryTree);
  });

  it('ignores a treeSnapshot from the folder a/b for a POSIX project in a\\b (#447)', async () => {
    mockLoadWorkspaceState.mockResolvedValueOnce({
      workspacePath: '/workspace/a\\b',
      workspaceName: 'a\\b',
      layout: null,
      editor: { activeFilePath: '', openFiles: [] },
      explorer: {
        expandedPaths: [],
        rootExpanded: true,
        treeSnapshot: [
          filesystem.FileEntry.createFrom({
            name: 'src',
            path: '/workspace/a/b/src',
            isDir: true,
            size: 0,
            modTime: new Date().toISOString(),
          }),
        ],
      },
      activeSidebar: 'explorer',
      hiddenProfileIds: [],
    });

    useIDEStore.setState({
      workspace: { name: 'a\\b', path: '/workspace/a\\b' },
      directoryTree: [],
      isLoadingTree: false,
    });
    // The disk reconcile replaces whatever was painted, so watch every tree shown.
    const shown: string[] = [];
    const unsubscribe = useIDEStore.subscribe((s) =>
      s.directoryTree.forEach((e) => shown.push(e.path))
    );

    renderHook(() => useWorkspacePersistence());

    await waitFor(() => expect(mockLoadWorkspaceState).toHaveBeenCalledWith('/workspace/a\\b'));
    await waitFor(() => expect(useIDEStore.getState().isRestoringWorkspace).toBe(false));
    unsubscribe();

    expect(shown).not.toContain('/workspace/a/b/src');
  });

  it('ignores a treeSnapshot whose top-level entries are nested descendants', async () => {
    mockLoadWorkspaceState.mockResolvedValueOnce({
      workspacePath: '/repo',
      workspaceName: 'repo',
      layout: null,
      editor: { activeFilePath: '', openFiles: [] },
      explorer: {
        expandedPaths: [],
        rootExpanded: true,
        treeSnapshot: [
          filesystem.FileEntry.createFrom({
            name: 'src',
            path: '/repo/frontend/src',
            isDir: true,
            size: 0,
            modTime: new Date().toISOString(),
          }),
        ],
      },
      activeSidebar: 'explorer',
      hiddenProfileIds: [],
    });

    useIDEStore.setState({
      workspace: { name: 'repo', path: '/repo' },
      directoryTree: [],
      isLoadingTree: false,
    });

    renderHook(() => useWorkspacePersistence());

    await waitFor(() => expect(mockLoadWorkspaceState).toHaveBeenCalledWith('/repo'));
    await waitFor(() => expect(useIDEStore.getState().isRestoringWorkspace).toBe(false));

    expect(useIDEStore.getState().directoryTree).toEqual([]);
    expect(getCachedWorkspaceTree('/repo')).toBe(useIDEStore.getState().directoryTree);
  });

  // ---------------------------------------------------------------------
  // #271 center-pair preferences round-trip
  // ---------------------------------------------------------------------

  /** Minimal saved payload; only `layout` varies between the cases below. */
  const savedStateWithLayout = (layout: unknown, workspacePath = '/workspace/center') => ({
    workspacePath,
    workspaceName: 'center',
    layout,
    editor: { activeFilePath: '', openFiles: [] },
    explorer: { expandedPaths: [], rootExpanded: true },
    activeSidebar: 'explorer',
    hiddenProfileIds: [],
  });

  /** Mount the hook against a repository and wait until its restore has settled. */
  const renderRestored = async (path = '/workspace/center') => {
    useIDEStore.setState({
      workspace: { name: 'center', path },
      directoryTree: [],
      isLoadingTree: false,
    });
    const rendered = renderHook(() => useWorkspacePersistence());
    await waitFor(() => expect(mockLoadWorkspaceState).toHaveBeenCalledWith(path));
    await waitFor(() => expect(useIDEStore.getState().isRestoringWorkspace).toBe(false));
    return rendered;
  };

  const savedLayout = () => (lastSavedWorkspaceState as { layout: Record<string, unknown> }).layout;

  it('serializes center preferences with lowercase keys and an explicit golemCollapsed:false', async () => {
    jest.useFakeTimers();
    try {
      await renderRestored();

      act(() => {
        const store = useIDEStore.getState();
        store.setCenterOrder('golem-first');
        store.setPanelSize('golem', 512);
        // Collapsing Files is what opens Golem — the pair invariant lives in the store.
        store.setFilesPanelCollapsed(true);
      });

      act(() => {
        jest.advanceTimersByTime(2000);
      });
      await waitFor(() => expect(mockSaveWorkspaceState).toHaveBeenCalled());

      expect(savedLayout()).toMatchObject({
        centerOrder: 'golem-first',
        golemCollapsed: false,
        filesCollapsed: true,
        panelSizes: expect.objectContaining({ golem: 512 }),
      });
      // Transient reveal and any effective (window-pressure) collapse are preferences' opposite.
      expect(savedLayout()).not.toHaveProperty('centerReveal');
    } finally {
      jest.useRealTimers();
    }
  });

  it('restores an actually-saved open Golem and reveals Files', async () => {
    mockLoadWorkspaceState.mockResolvedValueOnce(
      savedStateWithLayout({
        panelSizes: { left: 260, right: 280, bottom: 200, golem: 512 },
        leftCollapsed: false,
        rightCollapsed: false,
        bottomCollapsed: false,
        centerOrder: 'golem-first',
        golemCollapsed: false,
        filesCollapsed: false,
      })
    );

    await renderRestored();

    const state = useIDEStore.getState();
    expect(state.centerOrder).toBe('golem-first');
    expect(state.isGolemPanelCollapsed).toBe(false);
    expect(state.isFilesPanelCollapsed).toBe(false);
    expect(state.panelSizes.golem).toBe(512);
    expect(state.centerReveal).toBe('files');
  });

  it('normalizes a both-collapsed pair and a zero Golem width in one atomic apply', async () => {
    mockLoadWorkspaceState.mockResolvedValueOnce(
      savedStateWithLayout({
        panelSizes: { left: 260, right: 280, bottom: 200, golem: 0 },
        leftCollapsed: false,
        rightCollapsed: false,
        bottomCollapsed: false,
        centerOrder: 'files-first',
        golemCollapsed: true,
        filesCollapsed: true,
      })
    );

    await renderRestored();

    const state = useIDEStore.getState();
    expect(state.isGolemPanelCollapsed).toBe(true);
    expect(state.isFilesPanelCollapsed).toBe(false);
    expect(state.panelSizes.golem).toBe(420);
    expect(state.centerReveal).toBe('files');
  });

  it('treats missing center keys and a null golemCollapsed as absent', async () => {
    mockLoadWorkspaceState.mockResolvedValueOnce(
      savedStateWithLayout({
        panelSizes: { left: 260, right: 280, bottom: 200 },
        leftCollapsed: false,
        rightCollapsed: false,
        bottomCollapsed: false,
        golemCollapsed: null,
      })
    );

    await renderRestored();

    const state = useIDEStore.getState();
    expect(state.centerOrder).toBe('files-first');
    expect(state.isGolemPanelCollapsed).toBe(true);
    expect(state.isFilesPanelCollapsed).toBe(false);
    expect(state.panelSizes.golem).toBe(420);
  });

  it('rejects an invalid persisted center order', async () => {
    mockLoadWorkspaceState.mockResolvedValueOnce(
      savedStateWithLayout({
        panelSizes: { left: 260, right: 280, bottom: 200, golem: 400 },
        centerOrder: 'sideways',
        golemCollapsed: false,
        filesCollapsed: false,
      })
    );

    await renderRestored();

    expect(useIDEStore.getState().centerOrder).toBe('files-first');
    expect(useIDEStore.getState().panelSizes.golem).toBe(400);
  });

  it.each([
    ['a fractional width rounds to a positive integer', 511.6, 512],
    ['a sub-pixel width clamps up to the seam minimum, never 0', 0.4, 320],
    ['an absurd width clamps down to the seam maximum', 1e9, 900],
    ['a negative width falls back to the default', -5, 420],
    ['a non-finite width falls back to the default', Number.POSITIVE_INFINITY, 420],
  ])('normalizes the persisted Golem width: %s', async (_name, saved, expected) => {
    mockLoadWorkspaceState.mockResolvedValueOnce(
      savedStateWithLayout({
        panelSizes: { left: 260, right: 280, bottom: 200, golem: saved },
        golemCollapsed: false,
        filesCollapsed: false,
      })
    );

    await renderRestored();

    expect(useIDEStore.getState().panelSizes.golem).toBe(expected);
  });

  it('ignores missing or wrong-typed legacy panel fields instead of coercing them', async () => {
    mockLoadWorkspaceState.mockResolvedValueOnce(
      savedStateWithLayout({
        // A numeric string must never reach setPanelSize; nor may NaN/0.
        panelSizes: { left: '999', right: 0, bottom: Number.NaN, golem: 420 },
        // leftCollapsed absent entirely; the others are wrong-typed.
        rightCollapsed: 'true',
        bottomCollapsed: null,
      })
    );

    await renderRestored();

    const state = useIDEStore.getState();
    expect(state.panelSizes).toEqual({ left: 260, right: 280, bottom: 200, golem: 420 });
    expect(state.isLeftPanelCollapsed).toBe(false);
    expect(state.isRightPanelCollapsed).toBe(false);
    expect(state.isBottomPanelCollapsed).toBe(false);
  });

  it('leaves center defaults in place when there is no saved session', async () => {
    await renderRestored();

    const state = useIDEStore.getState();
    expect(state.centerOrder).toBe('files-first');
    expect(state.isGolemPanelCollapsed).toBe(true);
    expect(state.isFilesPanelCollapsed).toBe(false);
    expect(state.panelSizes.golem).toBe(420);
    expect(state.centerReveal).toBe('files');
  });

  it('saves the outgoing center preferences under A before B resets them', async () => {
    mockLoadWorkspaceState.mockResolvedValueOnce(null);
    mockLoadWorkspaceState.mockResolvedValueOnce(null);
    useIDEStore.setState({ workspace: { name: 'A', path: '/workspace/A' } });

    renderHook(() => useWorkspacePersistence());
    await waitFor(() => expect(mockLoadWorkspaceState).toHaveBeenCalledWith('/workspace/A'));
    await waitFor(() => expect(useIDEStore.getState().isRestoringWorkspace).toBe(false));

    act(() => {
      const store = useIDEStore.getState();
      store.setCenterOrder('golem-first');
      store.setGolemPanelCollapsed(false);
      store.setPanelSize('golem', 640);
    });
    mockSaveWorkspaceState.mockClear();

    act(() => {
      useIDEStore.setState({ workspace: { name: 'B', path: '/workspace/B' } });
    });

    await waitFor(() =>
      expect(
        mockSaveWorkspaceState.mock.calls.some(
          (c) => (c[0] as { workspacePath: string }).workspacePath === '/workspace/A'
        )
      ).toBe(true)
    );

    const savedForA = mockSaveWorkspaceState.mock.calls
      .map((c) => c[0] as { workspacePath: string; layout: Record<string, unknown> })
      .find((s) => s.workspacePath === '/workspace/A');
    expect(savedForA?.layout).toMatchObject({
      centerOrder: 'golem-first',
      golemCollapsed: false,
      panelSizes: expect.objectContaining({ golem: 640 }),
    });

    // B starts from the defaults, not A's leftovers.
    await waitFor(() => expect(useIDEStore.getState().centerOrder).toBe('files-first'));
    expect(useIDEStore.getState().isGolemPanelCollapsed).toBe(true);
    expect(useIDEStore.getState().panelSizes.golem).toBe(420);
  });

  it('cannot apply an aborted older restore to the repository that replaced it', async () => {
    let releaseA!: (value: unknown) => void;
    mockLoadWorkspaceState.mockReturnValueOnce(
      new Promise((resolve) => {
        releaseA = resolve;
      })
    );
    mockLoadWorkspaceState.mockResolvedValueOnce(
      savedStateWithLayout(
        {
          panelSizes: { left: 260, right: 280, bottom: 200, golem: 340 },
          centerOrder: 'files-first',
          golemCollapsed: true,
          filesCollapsed: false,
        },
        '/workspace/B'
      )
    );

    useIDEStore.setState({ workspace: { name: 'A', path: '/workspace/A' } });
    renderHook(() => useWorkspacePersistence());
    await waitFor(() => expect(useIDEStore.getState().isRestoringWorkspace).toBe(true));

    act(() => {
      useIDEStore.setState({ workspace: { name: 'B', path: '/workspace/B' } });
    });
    await waitFor(() => expect(mockLoadWorkspaceState).toHaveBeenCalledWith('/workspace/B'));

    // A's load finally answers — too late. Its center layout must not land on B.
    await act(async () => {
      releaseA(
        savedStateWithLayout(
          {
            panelSizes: { left: 260, right: 280, bottom: 200, golem: 900 },
            centerOrder: 'golem-first',
            golemCollapsed: false,
            filesCollapsed: true,
          },
          '/workspace/A'
        )
      );
    });
    await waitFor(() => expect(useIDEStore.getState().isRestoringWorkspace).toBe(false));

    const state = useIDEStore.getState();
    expect(state.centerOrder).toBe('files-first');
    expect(state.panelSizes.golem).toBe(340);
    expect(state.isGolemPanelCollapsed).toBe(true);
    expect(state.isFilesPanelCollapsed).toBe(false);
  });

  it('keeps this repository center layout when the focused workspace id changes', async () => {
    jest.useFakeTimers();
    try {
      await renderRestored();

      act(() => {
        const store = useIDEStore.getState();
        store.setCenterOrder('golem-first');
        store.setGolemPanelCollapsed(false);
        store.setPanelSize('golem', 480);
      });
      mockSaveWorkspaceState.mockClear();

      act(() => {
        useIDEStore.setState({ activeWorkspaceId: 'frontend' });
      });
      act(() => {
        jest.advanceTimersByTime(2000);
      });
      await waitFor(() => expect(mockSaveWorkspaceState).toHaveBeenCalled());

      const state = useIDEStore.getState();
      expect(state.centerOrder).toBe('golem-first');
      expect(state.isGolemPanelCollapsed).toBe(false);
      expect(state.panelSizes.golem).toBe(480);
      expect(savedLayout()).toMatchObject({
        centerOrder: 'golem-first',
        golemCollapsed: false,
        panelSizes: expect.objectContaining({ golem: 480 }),
      });
    } finally {
      jest.useRealTimers();
    }
  });

  it('does not schedule a save when only the transient center reveal changes', async () => {
    jest.useFakeTimers();
    try {
      await renderRestored();
      mockSaveWorkspaceState.mockClear();

      act(() => {
        useIDEStore.setState({ centerReveal: 'golem' });
      });
      act(() => {
        jest.advanceTimersByTime(5000);
      });

      expect(mockSaveWorkspaceState).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('schedules a save when a center collapse or order preference changes', async () => {
    jest.useFakeTimers();
    try {
      await renderRestored();
      mockSaveWorkspaceState.mockClear();

      act(() => {
        useIDEStore.getState().setGolemPanelCollapsed(false);
      });
      act(() => {
        jest.advanceTimersByTime(2000);
      });
      await waitFor(() => expect(mockSaveWorkspaceState).toHaveBeenCalledTimes(1));
      expect(savedLayout()).toMatchObject({ golemCollapsed: false });

      act(() => {
        useIDEStore.getState().swapCenterOrder();
      });
      act(() => {
        jest.advanceTimersByTime(2000);
      });
      await waitFor(() => expect(mockSaveWorkspaceState).toHaveBeenCalledTimes(2));
      expect(savedLayout()).toMatchObject({ centerOrder: 'golem-first' });
    } finally {
      jest.useRealTimers();
    }
  });

  // ---------------------------------------------------------------------
  // #360 no close-time flush while a restore is in progress
  // ---------------------------------------------------------------------
  describe('flushes during a restore (#360)', () => {
    const deferred = <T>() => {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((res) => {
        resolve = res;
      });
      return { promise, resolve };
    };

    const settle = () =>
      act(async () => {
        for (let i = 0; i < 5; i++) await Promise.resolve();
      });

    const savedPaths = () =>
      mockSaveWorkspaceState.mock.calls.map(
        (c) => (c[0] as { workspacePath: string }).workspacePath
      );

    const blur = () => act(() => void window.dispatchEvent(new Event('blur')));

    const mount = async (path = '/workspace/w') => {
      useIDEStore.setState({
        workspace: { name: path.slice(path.lastIndexOf('/') + 1), path },
        directoryTree: [],
        isLoadingTree: false,
      });
      renderHook(() => useWorkspacePersistence());
      await waitFor(() => expect(mockLoadWorkspaceState).toHaveBeenCalledWith(path));
    };

    const mountRestoring = async () => {
      await mount();
      expect(useIDEStore.getState().isRestoringWorkspace).toBe(true);
    };

    it('does not save the reset session on a window blur while the load is pending', async () => {
      const load = deferred<unknown>();
      mockLoadWorkspaceState.mockReturnValueOnce(load.promise);
      await mountRestoring();

      blur();
      await settle();
      expect(mockSaveWorkspaceState).not.toHaveBeenCalled();

      await act(async () => load.resolve(null));
      await waitFor(() => expect(useIDEStore.getState().isRestoringWorkspace).toBe(false));
      expect(mockSaveWorkspaceState).not.toHaveBeenCalled();
    });

    it('does not save the reset session when the page hides while the load is pending', async () => {
      const load = deferred<unknown>();
      mockLoadWorkspaceState.mockReturnValueOnce(load.promise);
      await mountRestoring();

      const visibility = jest.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
      try {
        act(() => void document.dispatchEvent(new Event('visibilitychange')));
        await settle();
        expect(mockSaveWorkspaceState).not.toHaveBeenCalled();
      } finally {
        visibility.mockRestore();
      }

      await act(async () => load.resolve(null));
      await waitFor(() => expect(useIDEStore.getState().isRestoringWorkspace).toBe(false));
      expect(mockSaveWorkspaceState).not.toHaveBeenCalled();
    });

    it('lets the app close during a restore without saving over the good file', async () => {
      const load = deferred<unknown>();
      mockLoadWorkspaceState.mockReturnValueOnce(load.promise);
      await mountRestoring();
      await waitFor(() => expect(beforeCloseHandler).not.toBeNull());

      act(() => beforeCloseHandler?.());

      await waitFor(() => expect(mockConfirmBeforeCloseReady).toHaveBeenCalledTimes(1));
      expect(mockCancelBeforeClose).not.toHaveBeenCalled();
      expect(mockSaveWorkspaceState).not.toHaveBeenCalled();
    });

    it('skips a queued flush when a restore begins while an earlier save is in flight', async () => {
      useIDEStore.setState({
        workspace: { name: 'A', path: '/workspace/A' },
        directoryTree: [],
        isLoadingTree: false,
      });
      renderHook(() => useWorkspacePersistence());
      await waitFor(() => expect(mockLoadWorkspaceState).toHaveBeenCalledWith('/workspace/A'));
      await waitFor(() => expect(useIDEStore.getState().isRestoringWorkspace).toBe(false));

      // First blur starts a save that hangs; the second queues behind it.
      const firstSave = deferred<void>();
      mockSaveWorkspaceState.mockReturnValueOnce(firstSave.promise);
      blur();
      await waitFor(() => expect(mockSaveWorkspaceState).toHaveBeenCalledTimes(1));
      blur();
      await settle();

      // A switch begins B's restore while that save is still in flight.
      const loadB = deferred<unknown>();
      mockLoadWorkspaceState.mockReturnValueOnce(loadB.promise);
      act(() => {
        useIDEStore.setState({ workspace: { name: 'B', path: '/workspace/B' } });
      });
      await waitFor(() => expect(mockLoadWorkspaceState).toHaveBeenCalledWith('/workspace/B'));
      expect(useIDEStore.getState().isRestoringWorkspace).toBe(true);

      await act(async () => firstSave.resolve());
      await settle();

      // The outgoing switch-flush still saves A; B's reset session is never written.
      await waitFor(() => expect(savedPaths().filter((p) => p === '/workspace/A')).toHaveLength(2));
      expect(savedPaths()).not.toContain('/workspace/B');

      await act(async () => loadB.resolve(null));
      await waitFor(() => expect(useIDEStore.getState().isRestoringWorkspace).toBe(false));
      expect(savedPaths()).not.toContain('/workspace/B');
    });

    it('does not save the half-restored session during path hydration or tab reads', async () => {
      const hydrate = deferred<filesystem.FileEntry[]>();
      const readA = deferred<unknown>();
      mockReadDirectoryShallow.mockReturnValueOnce(hydrate.promise);
      mockReadFile.mockReturnValueOnce(readA.promise).mockResolvedValue({
        content: 'b',
        encoding: 'utf-8',
        lineEndings: 'LF',
        size: 1,
        isBinary: false,
      });
      mockLoadWorkspaceState.mockResolvedValueOnce({
        workspacePath: '/workspace/w',
        workspaceName: 'w',
        layout: null,
        editor: {
          activeFilePath: '/workspace/w/b.ts',
          openFiles: [
            { path: '/workspace/w/a.ts', scrollTop: 0, cursorLine: 0, cursorColumn: 0 },
            { path: '/workspace/w/b.ts', scrollTop: 0, cursorLine: 0, cursorColumn: 0 },
          ],
        },
        explorer: { expandedPaths: ['/workspace/w/src'], rootExpanded: true },
        activeSidebar: 'explorer',
        hiddenProfileIds: [],
      });
      await mountRestoring();

      await waitFor(() =>
        expect(mockReadDirectoryShallow).toHaveBeenCalledWith('/workspace/w', '/workspace/w')
      );
      blur();
      await settle();
      expect(mockSaveWorkspaceState).not.toHaveBeenCalled();

      await act(async () => hydrate.resolve([]));
      await waitFor(() => expect(mockReadFile).toHaveBeenCalledWith('/workspace/w/a.ts'));
      blur();
      await settle();
      expect(mockSaveWorkspaceState).not.toHaveBeenCalled();

      await act(async () =>
        readA.resolve({
          content: 'a',
          encoding: 'utf-8',
          lineEndings: 'LF',
          size: 1,
          isBinary: false,
        })
      );
      await waitFor(() => expect(useIDEStore.getState().isRestoringWorkspace).toBe(false));
      expect(mockSaveWorkspaceState).not.toHaveBeenCalled();
      expect(useIDEStore.getState().openFiles.map((f) => f.path)).toEqual([
        '/workspace/w/a.ts',
        '/workspace/w/b.ts',
      ]);
    });

    // Both orders queue the close and the switch-flush behind the same
    // in-flight save; whichever resumes first, the close must not confirm
    // until the outgoing workspace's write has landed.
    it.each([
      ['the switch before the close', false],
      ['the close before the switch', true],
    ])(
      'holds the close for a switch-flush queued behind the same in-flight save (%s)',
      async (_order, closeFirst) => {
        useIDEStore.setState({
          workspace: { name: 'A', path: '/workspace/A' },
          directoryTree: [],
          isLoadingTree: false,
        });
        renderHook(() => useWorkspacePersistence());
        await waitFor(() => expect(mockLoadWorkspaceState).toHaveBeenCalledWith('/workspace/A'));
        await waitFor(() => expect(useIDEStore.getState().isRestoringWorkspace).toBe(false));
        await waitFor(() => expect(beforeCloseHandler).not.toBeNull());

        const blurSave = deferred<void>();
        const switchSave = deferred<void>();
        mockSaveWorkspaceState
          .mockReturnValueOnce(blurSave.promise)
          .mockReturnValueOnce(switchSave.promise);
        blur();
        await waitFor(() => expect(mockSaveWorkspaceState).toHaveBeenCalledTimes(1));

        if (closeFirst) act(() => beforeCloseHandler?.());
        const loadB = deferred<unknown>();
        mockLoadWorkspaceState.mockReturnValueOnce(loadB.promise);
        act(() => {
          useIDEStore.setState({ workspace: { name: 'B', path: '/workspace/B' } });
        });
        await waitFor(() => expect(mockLoadWorkspaceState).toHaveBeenCalledWith('/workspace/B'));

        if (!closeFirst) act(() => beforeCloseHandler?.());
        await act(async () => blurSave.resolve());
        await waitFor(() => expect(savedPaths()).toEqual(['/workspace/A', '/workspace/A']));
        // Real timer: a few microtask ticks are not enough for an early confirm to surface.
        await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
        expect(mockConfirmBeforeCloseReady).not.toHaveBeenCalled();

        await act(async () => switchSave.resolve());
        await waitFor(() => expect(mockConfirmBeforeCloseReady).toHaveBeenCalledTimes(1));
        expect(savedPaths()).not.toContain('/workspace/B');
      }
    );

    // #401: flushes that resume from the same in-flight save must not write at
    // once. The backend takes concurrent saves in any order, so an older
    // snapshot could land after a newer one for the same file. Each write
    // starts only after the write it replaces has landed.
    it('starts each queued write only after the write before it has landed', async () => {
      useIDEStore.setState({
        workspace: { name: 'A', path: '/workspace/A' },
        directoryTree: [],
        isLoadingTree: false,
      });
      renderHook(() => useWorkspacePersistence());
      await waitFor(() => expect(mockLoadWorkspaceState).toHaveBeenCalledWith('/workspace/A'));
      await waitFor(() => expect(useIDEStore.getState().isRestoringWorkspace).toBe(false));

      const first = deferred<void>();
      const second = deferred<void>();
      const third = deferred<void>();
      mockSaveWorkspaceState
        .mockReturnValueOnce(first.promise)
        .mockReturnValueOnce(second.promise)
        .mockReturnValueOnce(third.promise);
      blur();
      await waitFor(() => expect(mockSaveWorkspaceState).toHaveBeenCalledTimes(1));
      // Two more flushes queue behind the in-flight write.
      blur();
      blur();
      await settle();

      await act(async () => first.resolve());
      await waitFor(() => expect(mockSaveWorkspaceState).toHaveBeenCalledTimes(2));
      await settle();
      expect(mockSaveWorkspaceState).toHaveBeenCalledTimes(2);

      await act(async () => second.resolve());
      await waitFor(() => expect(mockSaveWorkspaceState).toHaveBeenCalledTimes(3));
      await act(async () => third.resolve());
    });

    // Queued flushes now write one at a time, and the ref tracks the last of
    // them. The close must still wait for every queued write, the last
    // included.
    it('holds the close until every queued write has landed, in order', async () => {
      useIDEStore.setState({
        workspace: { name: 'A', path: '/workspace/A' },
        directoryTree: [],
        isLoadingTree: false,
      });
      renderHook(() => useWorkspacePersistence());
      await waitFor(() => expect(mockLoadWorkspaceState).toHaveBeenCalledWith('/workspace/A'));
      await waitFor(() => expect(useIDEStore.getState().isRestoringWorkspace).toBe(false));
      await waitFor(() => expect(beforeCloseHandler).not.toBeNull());

      const blurSaveA = deferred<void>();
      const switchSaveA = deferred<void>();
      const switchSaveB = deferred<void>();
      const blurSaveC = deferred<void>();
      mockSaveWorkspaceState
        .mockReturnValueOnce(blurSaveA.promise)
        .mockReturnValueOnce(switchSaveA.promise)
        .mockReturnValueOnce(switchSaveB.promise)
        .mockReturnValueOnce(blurSaveC.promise);
      blur();
      await waitFor(() => expect(mockSaveWorkspaceState).toHaveBeenCalledTimes(1));
      act(() => beforeCloseHandler?.());

      const switchTo = async (name: string) => {
        const load = deferred<unknown>();
        mockLoadWorkspaceState.mockReturnValueOnce(load.promise);
        act(() => {
          useIDEStore.setState({ workspace: { name, path: `/workspace/${name}` } });
        });
        await waitFor(() =>
          expect(mockLoadWorkspaceState).toHaveBeenCalledWith(`/workspace/${name}`)
        );
        return load;
      };

      const loadB = await switchTo('B');
      await act(async () => blurSaveA.resolve());
      await waitFor(() => expect(savedPaths()).toEqual(['/workspace/A', '/workspace/A']));

      // With A's switch-flush still in flight, B finishes restoring, the user
      // moves on to C, C finishes restoring, and the window blurs: B's
      // switch-flush and C's blur flush both queue behind A's write.
      await act(async () => loadB.resolve(null));
      await waitFor(() => expect(useIDEStore.getState().isRestoringWorkspace).toBe(false));
      const loadC = await switchTo('C');
      await act(async () => loadC.resolve(null));
      await waitFor(() => expect(useIDEStore.getState().isRestoringWorkspace).toBe(false));
      blur();

      // B's write starts once A's lands; C's waits for B's.
      await act(async () => switchSaveA.resolve());
      await waitFor(() =>
        expect(savedPaths()).toEqual(['/workspace/A', '/workspace/A', '/workspace/B'])
      );
      await settle();
      expect(savedPaths()).toEqual(['/workspace/A', '/workspace/A', '/workspace/B']);

      await act(async () => switchSaveB.resolve());
      await waitFor(() =>
        expect(savedPaths()).toEqual([
          '/workspace/A',
          '/workspace/A',
          '/workspace/B',
          '/workspace/C',
        ])
      );
      // Real timer: a few microtask ticks are not enough for an early confirm to surface.
      await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
      expect(mockConfirmBeforeCloseReady).not.toHaveBeenCalled();

      await act(async () => blurSaveC.resolve());
      await waitFor(() => expect(mockConfirmBeforeCloseReady).toHaveBeenCalledTimes(1));
    });

    it('saves normally on a blur once the restore has completed', async () => {
      mockLoadWorkspaceState.mockResolvedValueOnce(null);
      await mount();
      await waitFor(() => expect(useIDEStore.getState().isRestoringWorkspace).toBe(false));

      blur();
      await waitFor(() => expect(savedPaths()).toEqual(['/workspace/w']));
    });
  });
});
