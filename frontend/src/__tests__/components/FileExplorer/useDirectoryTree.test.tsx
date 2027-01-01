import { renderHook, waitFor } from '@testing-library/react';
import { useDirectoryTree } from '../../../components/FileExplorer/useDirectoryTree';
import { useIDEStore, type FileEntry } from '../../../stores/ideStore';
import { ReadDirectoryShallow } from '../../../wails/bindings';
import { getCachedWorkspaceTree } from '../../../utils/workspaceTreeCache';
import {
  ensurePathLoaded,
  reconcileTreeWithDisk,
  __resetEnsurePathLoaded,
} from '../../../hooks/useEnsurePathLoaded';
import { act } from 'react';

jest.mock('../../../wails/bindings', () => ({
  ReadDirectory: jest.fn(),
  ReadDirectoryShallow: jest.fn(),
  ReadFile: jest.fn(),
  OpenFolderDialog: jest.fn(),
}));

jest.mock('../../../wails/runtime', () => ({
  WindowSetTitle: jest.fn(),
}));

// ponytail: mock cache so every test starts with no cached tree (forces loading path)
jest.mock('../../../utils/workspaceTreeCache', () => ({
  getCachedWorkspaceTree: jest.fn().mockReturnValue(undefined),
  setCachedWorkspaceTree: jest.fn(),
}));
const mockGetCachedTree = getCachedWorkspaceTree as jest.Mock;

const dir = (path: string, children?: FileEntry[]): FileEntry =>
  ({
    name: path.split('/').pop()!,
    path,
    isDir: true,
    size: 0,
    modTime: '',
    children,
  }) as FileEntry;
const file = (path: string): FileEntry =>
  ({
    name: path.split('/').pop()!,
    path,
    isDir: false,
    size: 0,
    modTime: '',
  }) as FileEntry;

describe('useDirectoryTree', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    __resetEnsurePathLoaded();
    mockGetCachedTree.mockReturnValue(undefined);
    act(() => {
      useIDEStore.setState({
        workspace: { name: 'test-project', path: '/workspace' },
        directoryTree: [],
        expandedPaths: new Set(),
        isLoadingTree: false,
        treeError: null,
        toast: null,
        dirtyPaths: new Set(),
      });
    });
  });

  it('calls ReadDirectoryShallow with the workspace path on mount', async () => {
    (ReadDirectoryShallow as jest.Mock).mockResolvedValue([]);

    renderHook(() => useDirectoryTree());

    await waitFor(() => {
      expect(ReadDirectoryShallow).toHaveBeenCalledWith('/workspace', '/workspace');
    });
  });

  it('preserves hydrated subtrees when the shallow root fetch resolves', async () => {
    (ReadDirectoryShallow as jest.Mock).mockResolvedValue([dir('/workspace/src')]);
    act(() => {
      useIDEStore.setState({
        directoryTree: [dir('/workspace/src', [file('/workspace/src/main.ts')])],
      });
    });

    renderHook(() => useDirectoryTree());

    await waitFor(() => {
      expect(useIDEStore.getState().directoryTree[0].children).toEqual([
        file('/workspace/src/main.ts'),
      ]);
    });
  });

  it('does not call ReadDirectoryShallow when workspace has no path', async () => {
    act(() => {
      useIDEStore.setState({ workspace: null });
    });

    renderHook(() => useDirectoryTree());

    // Give effects a tick to settle
    await act(async () => {});

    expect(ReadDirectoryShallow).not.toHaveBeenCalled();
  });

  it('surfaces an uncached root failure as the tree error', async () => {
    (ReadDirectoryShallow as jest.Mock).mockRejectedValue(
      new Error('open /private/workspace: permission denied')
    );

    renderHook(() => useDirectoryTree());

    await waitFor(() => {
      expect(useIDEStore.getState().treeError).toBe('Failed to read directory');
    });
  });

  it('keeps a cached root tree visible and toasts when its refresh fails', async () => {
    const cached = [dir('/workspace/src', [file('/workspace/src/main.ts')])];
    mockGetCachedTree.mockReturnValue(cached);
    (ReadDirectoryShallow as jest.Mock)
      .mockRejectedValueOnce(new Error('/private/root denied'))
      .mockResolvedValueOnce([file('/workspace/fresh.ts')]);
    act(() => {
      useIDEStore.setState({ directoryTree: cached, treeError: null, toast: null });
    });

    renderHook(() => useDirectoryTree());

    await waitFor(() => {
      expect(useIDEStore.getState().toast).toEqual({
        message: 'Failed to refresh file tree',
        type: 'error',
      });
    });
    expect(useIDEStore.getState().directoryTree).toBe(cached);
    expect(useIDEStore.getState().treeError).toBeNull();
    // A cached refresh never raises the skeleton, and its finally block never
    // lowers it, so a wrongly-raised skeleton would persist past settle.
    expect(useIDEStore.getState().isLoadingTree).toBe(false);
    expect(useIDEStore.getState().dirtyPaths.has('/workspace')).toBe(true);

    await act(async () => {
      await ensurePathLoaded('/workspace');
    });
    expect(ReadDirectoryShallow).toHaveBeenCalledTimes(2);
    expect(useIDEStore.getState().dirtyPaths.has('/workspace')).toBe(false);
    expect(useIDEStore.getState().directoryTree).toEqual([file('/workspace/fresh.ts')]);
  });

  it('surfaces a cached-empty root failure instead of claiming the workspace is empty', async () => {
    mockGetCachedTree.mockReturnValue([]);
    (ReadDirectoryShallow as jest.Mock).mockRejectedValue(new Error('/private/root denied'));

    renderHook(() => useDirectoryTree());

    await waitFor(() => {
      expect(useIDEStore.getState().treeError).toBe('Failed to read directory');
    });
    expect(useIDEStore.getState().toast).toBeNull();
  });

  it('does not flash the loading skeleton for a cached-empty workspace', async () => {
    mockGetCachedTree.mockReturnValue([]);
    let resolveRead!: (entries: FileEntry[]) => void;
    (ReadDirectoryShallow as jest.Mock).mockReturnValue(
      new Promise((resolve) => {
        resolveRead = resolve;
      })
    );

    renderHook(() => useDirectoryTree());

    await waitFor(() => {
      expect(ReadDirectoryShallow).toHaveBeenCalledWith('/workspace', '/workspace');
    });
    // Cached-empty content is already known; the refresh must not surface a
    // loading skeleton across the pending read — only the error strategy differs
    // from the cached-non-empty case.
    expect(useIDEStore.getState().isLoadingTree).toBe(false);

    await act(async () => {
      resolveRead([]);
      await Promise.resolve();
    });
    expect(useIDEStore.getState().isLoadingTree).toBe(false);
    expect(useIDEStore.getState().treeError).toBeNull();
  });

  it('keeps the loading skeleton up while an uncached workspace fetch is pending', async () => {
    let resolveRead!: (entries: FileEntry[]) => void;
    (ReadDirectoryShallow as jest.Mock).mockReturnValue(
      new Promise((resolve) => {
        resolveRead = resolve;
      })
    );

    renderHook(() => useDirectoryTree());

    await waitFor(() => {
      expect(ReadDirectoryShallow).toHaveBeenCalledWith('/workspace', '/workspace');
    });
    // Uncached workspace with an in-flight read: the skeleton must stay up, or
    // the empty directoryTree renders a false "No files in workspace" state.
    expect(useIDEStore.getState().isLoadingTree).toBe(true);

    await act(async () => {
      resolveRead([]);
      await Promise.resolve();
    });
    expect(useIDEStore.getState().isLoadingTree).toBe(false);
    expect(useIDEStore.getState().treeError).toBeNull();
  });

  it('ends the loading skeleton with an error when an uncached fetch fails', async () => {
    let rejectRead!: (reason: unknown) => void;
    (ReadDirectoryShallow as jest.Mock).mockReturnValue(
      new Promise((_resolve, reject) => {
        rejectRead = reject;
      })
    );

    renderHook(() => useDirectoryTree());

    await waitFor(() => {
      expect(ReadDirectoryShallow).toHaveBeenCalledWith('/workspace', '/workspace');
    });
    expect(useIDEStore.getState().isLoadingTree).toBe(true);

    await act(async () => {
      rejectRead(new Error('open /workspace: permission denied'));
      await Promise.resolve();
    });
    expect(useIDEStore.getState().treeError).toBe('Failed to read directory');
    expect(useIDEStore.getState().isLoadingTree).toBe(false);
  });

  it('keeps a root filled by another reader when a stale uncached read fails (#256)', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    // Same-path reopen: ensurePathLoaded refreshed the root while this hook's
    // initial uncached read was still pending, and that older read then fails.
    // Its failure is about a listing that was superseded, so it must not raise
    // the error panel over the fresh tree.
    let reject!: (reason: unknown) => void;
    (ReadDirectoryShallow as jest.Mock).mockReturnValue(
      new Promise((_resolve, rejectPromise) => {
        reject = rejectPromise;
      })
    );

    renderHook(() => useDirectoryTree());
    await waitFor(() => {
      expect(ReadDirectoryShallow).toHaveBeenCalledWith('/workspace', '/workspace');
    });

    const fresh = [file('/workspace/fresh.ts')];
    (ReadDirectoryShallow as jest.Mock).mockResolvedValueOnce(fresh);
    await act(async () => {
      await ensurePathLoaded('/workspace', { force: true });
    });
    const failure = new Error('read timed out');
    await act(async () => {
      reject(failure);
      await Promise.resolve();
    });

    const state = useIDEStore.getState();
    expect(state.treeError).toBeNull();
    expect(state.directoryTree).toEqual(fresh);
    expect(state.isLoadingTree).toBe(false);
    expect(state.toast).toBeNull();
    expect(state.dirtyPaths.has('/workspace')).toBe(false);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('root'), failure);
  });

  it('refreshes every expanded level when the older cached root read fails mid-restore (#443)', async () => {
    const root = '/workspace';
    const src = '/workspace/src';
    const nested = '/workspace/src/nested';
    const cached = [dir(src, [dir(nested, [file(`${nested}/old.ts`)])])];
    const expandedPaths = new Set([src, nested]);
    mockGetCachedTree.mockReturnValue(cached);
    useIDEStore.setState({ directoryTree: cached, expandedPaths });

    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const failure = new Error('read timed out');
    let rejectExplorer!: (error: Error) => void;
    const read = ReadDirectoryShallow as jest.Mock;
    read
      .mockReturnValueOnce(
        new Promise((_, reject) => {
          rejectExplorer = reject;
        })
      )
      .mockResolvedValueOnce([dir(src)])
      .mockImplementationOnce(async () => {
        // Reconcile has merged the root but hasn't checked it after reading src yet.
        rejectExplorer(failure);
        return [dir(nested)];
      })
      .mockResolvedValue([file(`${nested}/fresh.ts`)]);

    renderHook(() => useDirectoryTree());
    await act(async () => {
      await reconcileTreeWithDisk(root, expandedPaths);
    });

    const state = useIDEStore.getState();
    expect(read.mock.calls.map(([path]) => path)).toEqual([root, root, src, nested]);
    expect(state.directoryTree[0].children?.[0].children).toEqual([file(`${nested}/fresh.ts`)]);
    expect(state.dirtyPaths.has(root)).toBe(false);
    expect(state.treeError).toBeNull();
    expect(state.toast).toBeNull();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('root'), failure);
  });

  it('drops an older root listing that resolves after a newer reader merged (#256)', async () => {
    // Same-path reopen while the initial read is pending: the reopen's read
    // starts later and lands first. The initial read's listing predates it and
    // must not remove what the newer listing added.
    let resolveOld!: (entries: FileEntry[]) => void;
    (ReadDirectoryShallow as jest.Mock)
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolveOld = resolve;
        })
      )
      .mockResolvedValueOnce([file('/workspace/old.ts'), file('/workspace/added-later.ts')]);

    renderHook(() => useDirectoryTree());
    await waitFor(() => {
      expect(ReadDirectoryShallow).toHaveBeenCalledWith('/workspace', '/workspace');
    });

    await act(async () => {
      await ensurePathLoaded('/workspace', { force: true });
    });
    await act(async () => {
      resolveOld([file('/workspace/old.ts')]);
      await Promise.resolve();
    });

    expect(useIDEStore.getState().directoryTree.map((e) => e.path)).toEqual([
      '/workspace/old.ts',
      '/workspace/added-later.ts',
    ]);
    expect(useIDEStore.getState().isLoadingTree).toBe(false);
  });

  it('still raises the error panel when a stale snapshot was painted during a failed uncached read (#256)', async () => {
    // The restore painted last session's snapshot while this read was pending.
    // A snapshot is not a root listing: the failure must not be downgraded to
    // a toast, or the stale tree passes for live content.
    let reject!: (reason: unknown) => void;
    (ReadDirectoryShallow as jest.Mock).mockReturnValue(
      new Promise((_resolve, rejectPromise) => {
        reject = rejectPromise;
      })
    );

    renderHook(() => useDirectoryTree());
    await waitFor(() => {
      expect(ReadDirectoryShallow).toHaveBeenCalledWith('/workspace', '/workspace');
    });

    act(() => {
      useIDEStore.getState().setDirectoryTree([file('/workspace/last-session.ts')]);
    });
    await act(async () => {
      reject(new Error('open /workspace: no such file or directory'));
      await Promise.resolve();
    });

    expect(useIDEStore.getState().treeError).toBe('Failed to read directory');
    expect(useIDEStore.getState().toast).toBeNull();
  });

  it('drops a root failure after the workspace closes', async () => {
    let reject!: (reason: unknown) => void;
    (ReadDirectoryShallow as jest.Mock).mockReturnValue(
      new Promise((_resolve, rejectPromise) => {
        reject = rejectPromise;
      })
    );

    renderHook(() => useDirectoryTree());
    await waitFor(() => {
      expect(ReadDirectoryShallow).toHaveBeenCalledWith('/workspace', '/workspace');
    });

    act(() => {
      useIDEStore.setState({ workspace: null });
    });
    await act(async () => {
      reject(new Error('open /private/workspace: permission denied'));
      await Promise.resolve();
    });

    const state = useIDEStore.getState();
    expect(state.directoryTree).toEqual([]);
    expect(state.treeError).toBeNull();
    expect(state.toast).toBeNull();
  });

  it('drops a root result from an unmounted hook instance after remount', async () => {
    let resolveOld!: (entries: FileEntry[]) => void;
    let resolveFresh!: (entries: FileEntry[]) => void;
    (ReadDirectoryShallow as jest.Mock)
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolveOld = resolve;
        })
      )
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolveFresh = resolve;
        })
      );

    const oldHook = renderHook(() => useDirectoryTree());
    await waitFor(() => {
      expect(ReadDirectoryShallow).toHaveBeenCalledTimes(1);
    });
    oldHook.unmount();

    const freshHook = renderHook(() => useDirectoryTree());
    await waitFor(() => {
      expect(ReadDirectoryShallow).toHaveBeenCalledTimes(2);
    });
    await act(async () => {
      resolveFresh([file('/workspace/fresh.ts')]);
      await Promise.resolve();
    });
    expect(useIDEStore.getState().directoryTree).toEqual([file('/workspace/fresh.ts')]);

    await act(async () => {
      resolveOld([file('/workspace/stale.ts')]);
      await Promise.resolve();
    });
    expect(useIDEStore.getState().directoryTree).toEqual([file('/workspace/fresh.ts')]);
    freshHook.unmount();
  });

  it('drops a root result after a batched same-path workspace reopen', async () => {
    let resolveOld!: (entries: FileEntry[]) => void;
    let resolveFresh!: (entries: FileEntry[]) => void;
    (ReadDirectoryShallow as jest.Mock)
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolveOld = resolve;
        })
      )
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolveFresh = resolve;
        })
      );

    renderHook(() => useDirectoryTree());
    await waitFor(() => {
      expect(ReadDirectoryShallow).toHaveBeenCalledTimes(1);
    });

    const reopenedWorkspace = { name: 'reopened-project', path: '/workspace' };
    const reopenedTree = [file('/workspace/reopened.ts')];
    act(() => {
      useIDEStore.setState({
        workspace: { name: 'other-project', path: '/other' },
        directoryTree: [],
      });
      useIDEStore.setState({
        workspace: reopenedWorkspace,
        directoryTree: reopenedTree,
      });
    });

    await waitFor(() => {
      expect(ReadDirectoryShallow).toHaveBeenCalledTimes(2);
    });

    await act(async () => {
      resolveOld([file('/workspace/stale.ts')]);
      await Promise.resolve();
    });
    expect(useIDEStore.getState().workspace).toBe(reopenedWorkspace);
    expect(useIDEStore.getState().directoryTree).toEqual(reopenedTree);

    await act(async () => {
      resolveFresh([file('/workspace/fresh.ts')]);
      await Promise.resolve();
    });
    expect(useIDEStore.getState().directoryTree).toEqual([file('/workspace/fresh.ts')]);
  });
});
