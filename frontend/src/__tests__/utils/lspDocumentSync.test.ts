const mockDidOpen = jest.fn().mockResolvedValue(undefined);
const mockDidChange = jest.fn().mockResolvedValue(undefined);
const mockDidSave = jest.fn().mockResolvedValue(undefined);
const mockDidClose = jest.fn().mockResolvedValue(undefined);
const mockSetRoot = jest.fn().mockResolvedValue(undefined);

jest.mock('../../wails/bindings', () => {
  const actual = jest.requireActual('../../wails/bindings');
  return {
    ...actual,
    LSPDidOpen: (...args: unknown[]) => mockDidOpen(...args),
    LSPDidChange: (...args: unknown[]) => mockDidChange(...args),
    LSPDidSave: (...args: unknown[]) => mockDidSave(...args),
    LSPDidClose: (...args: unknown[]) => mockDidClose(...args),
    SetLSPWorkspaceRoot: (...args: unknown[]) => mockSetRoot(...args),
  };
});

import {
  activateLSPFolder,
  closeLSPDocument,
  flushLSPDocumentChange,
  openLSPDocument,
  reopenLSPDocument,
  resetLSPDocumentSyncState,
  scheduleLSPDocumentChange,
  saveLSPDocument,
  trackedLSPDocumentPaths,
} from '../../utils/lspDocumentSync';

beforeEach(() => {
  jest.useFakeTimers();
  mockDidOpen.mockClear();
  mockDidChange.mockClear();
  mockDidSave.mockClear();
  mockDidClose.mockClear();
  mockSetRoot.mockClear();
  resetLSPDocumentSyncState();
});

afterEach(() => {
  jest.useRealTimers();
});

async function flushPromises() {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

/** Makes the next switch of the backend's folder wait, and returns its end. */
function holdFolderSwitch(): (err?: Error) => void {
  let end: (err?: Error) => void = () => {};
  mockSetRoot.mockReturnValueOnce(
    new Promise<void>((resolve, reject) => {
      end = (err) => (err ? reject(err) : resolve());
    })
  );
  return end;
}

describe('activateLSPFolder', () => {
  // The backend drops an open that reaches it before it serves the folder, and
  // nothing sends that open again.
  it('holds opens back until the backend serves the folder', async () => {
    const path = '/test/b/main.py';
    const switched = holdFolderSwitch();
    activateLSPFolder('/test/b');
    const open = openLSPDocument(path, 'python', 'x = 1');
    await flushPromises();
    expect(mockSetRoot).toHaveBeenCalledWith('/test/b');
    expect(mockDidOpen).not.toHaveBeenCalled();

    switched();
    await open;
    expect(mockDidOpen).toHaveBeenCalledWith(path, 'python', 1, 'x = 1');
  });

  // One folder can be inside the other, with the same file open in both.
  it('holds back a file also open in the previous folder until both are done', async () => {
    const path = '/test/a/pkg/main.py';
    await openLSPDocument(path, 'python', 'x = 1');
    let closed: () => void = () => {};
    mockDidClose.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        closed = resolve;
      })
    );
    const switched = holdFolderSwitch();
    void closeLSPDocument(path);
    activateLSPFolder('/test/a/pkg');
    const open = openLSPDocument(path, 'python', 'x = 2');

    closed();
    await flushPromises();
    expect(mockDidOpen).toHaveBeenCalledTimes(1);

    switched();
    await open;
    expect(mockDidOpen).toHaveBeenCalledTimes(2);
  });

  it('does not open a file closed before the backend served its folder', async () => {
    const path = '/test/b/main.py';
    const switched = holdFolderSwitch();
    activateLSPFolder('/test/b');
    const open = openLSPDocument(path, 'python', 'x = 1');
    const close = closeLSPDocument(path);
    switched();
    await open;
    await close;

    expect(mockDidOpen).not.toHaveBeenCalled();
    expect(mockDidClose).not.toHaveBeenCalled();
  });

  it('switches one folder at a time and skips one left before its turn', async () => {
    const switched = holdFolderSwitch();
    activateLSPFolder('/test/a');
    await flushPromises();
    activateLSPFolder('/test/c');
    activateLSPFolder('/test/b');
    activateLSPFolder('/test/c');
    const open = openLSPDocument('/test/c/main.py', 'python', 'x = 1');
    await flushPromises();
    expect(mockSetRoot.mock.calls).toEqual([['/test/a']]);
    expect(mockDidOpen).not.toHaveBeenCalled();

    switched();
    await open;
    expect(mockSetRoot.mock.calls).toEqual([['/test/a'], ['/test/c']]);
    expect(mockDidOpen).toHaveBeenCalledTimes(1);
  });

  it('still opens files, and switches again, after a failed switch', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    const switched = holdFolderSwitch();
    activateLSPFolder('/test/b');
    const open = openLSPDocument('/test/b/main.py', 'python', 'x = 1');
    switched(new Error('no backend'));
    await open;
    expect(mockDidOpen).toHaveBeenCalledTimes(1);
    expect(consoleError).toHaveBeenCalledTimes(1);

    activateLSPFolder('/test/c');
    await openLSPDocument('/test/c/main.py', 'python', 'x = 1');
    expect(mockSetRoot).toHaveBeenLastCalledWith('/test/c');
    consoleError.mockRestore();
  });
});

describe('lspDocumentSync', () => {
  it('flushes the current buffer immediately when a completion request races the debounce', async () => {
    await openLSPDocument(
      '/test/workspace/main.ts',
      'typescript',
      'const features = getFeatures()'
    );

    await flushLSPDocumentChange(
      '/test/workspace/main.ts',
      'const features = getFeatures();\nfeatures.'
    );

    expect(mockDidOpen).toHaveBeenCalledWith(
      '/test/workspace/main.ts',
      'typescript',
      1,
      'const features = getFeatures()'
    );
    expect(mockDidChange).toHaveBeenCalledWith(
      '/test/workspace/main.ts',
      2,
      expect.arrayContaining([
        expect.objectContaining({ text: 'const features = getFeatures();\nfeatures.' }),
      ])
    );
  });

  it('waits for an in-flight didOpen even when there is no change to send', async () => {
    let resolveOpen: (() => void) | undefined;
    mockDidOpen.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveOpen = resolve;
        })
    );
    const open = openLSPDocument('/test/workspace/main.py', 'python', 'x = 1');

    let flushed = false;
    const flush = flushLSPDocumentChange('/test/workspace/main.py').then(() => {
      flushed = true;
    });
    for (let i = 0; i < 5; i++) await Promise.resolve();

    expect(mockDidOpen).toHaveBeenCalledTimes(1);
    expect(flushed).toBe(false);

    resolveOpen?.();
    await open;
    await flush;

    expect(flushed).toBe(true);
    expect(mockDidChange).not.toHaveBeenCalled();
  });

  it('flushes changes scheduled while waiting for an in-flight didOpen', async () => {
    let resolveOpen: (() => void) | undefined;
    mockDidOpen.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveOpen = resolve;
        })
    );
    const open = openLSPDocument('/test/workspace/main.py', 'python', 'x = 1');

    const flush = flushLSPDocumentChange('/test/workspace/main.py');
    for (let i = 0; i < 5; i++) await Promise.resolve();

    scheduleLSPDocumentChange('/test/workspace/main.py', 'x = 2');

    resolveOpen?.();
    await open;
    await expect(flush).resolves.toBe(true);
    expect(mockDidChange).toHaveBeenCalledTimes(1);
    expect(mockDidChange).toHaveBeenCalledWith(
      '/test/workspace/main.py',
      2,
      expect.arrayContaining([expect.objectContaining({ text: 'x = 2' })])
    );
  });

  it('cancels the scheduled debounce after an explicit flush', async () => {
    await openLSPDocument('/test/workspace/main.ts', 'typescript', 'const x = 1;');

    scheduleLSPDocumentChange('/test/workspace/main.ts', 'const x = 2;');
    await flushLSPDocumentChange('/test/workspace/main.ts');

    expect(mockDidChange).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(300);

    expect(mockDidChange).toHaveBeenCalledTimes(1);
  });

  it('clears stale pending content when an explicit flush is already synced', async () => {
    await openLSPDocument('/test/workspace/main.ts', 'typescript', 'const x = 1;');

    scheduleLSPDocumentChange('/test/workspace/main.ts', 'const x = 2;');

    await expect(flushLSPDocumentChange('/test/workspace/main.ts', 'const x = 1;')).resolves.toBe(
      false
    );
    await expect(flushLSPDocumentChange('/test/workspace/main.ts')).resolves.toBe(false);

    expect(mockDidChange).not.toHaveBeenCalled();
  });

  it('flushes the latest pending content when didOpen is still in flight', async () => {
    let resolveOpen: () => void = () => {};
    mockDidOpen.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        resolveOpen = resolve;
      })
    );

    const openPromise = openLSPDocument('/test/workspace/main.ts', 'typescript', 'const x = 1;');
    await Promise.resolve();

    scheduleLSPDocumentChange('/test/workspace/main.ts', 'const x = 2;');
    const flushPromise = flushLSPDocumentChange('/test/workspace/main.ts');
    scheduleLSPDocumentChange('/test/workspace/main.ts', 'const x = 3;');

    resolveOpen();
    await openPromise;
    await flushPromise;

    expect(mockDidChange).toHaveBeenCalledTimes(1);
    expect(mockDidChange).toHaveBeenCalledWith(
      '/test/workspace/main.ts',
      2,
      expect.arrayContaining([expect.objectContaining({ text: 'const x = 3;' })])
    );
  });

  it('keeps newer pending content when an explicit flush waits for didOpen', async () => {
    let resolveOpen: () => void = () => {};
    mockDidOpen.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        resolveOpen = resolve;
      })
    );

    const openPromise = openLSPDocument('/test/workspace/main.ts', 'typescript', 'const x = 1;');
    await Promise.resolve();

    const flushPromise = flushLSPDocumentChange('/test/workspace/main.ts', 'const x = 2;');
    scheduleLSPDocumentChange('/test/workspace/main.ts', 'const x = 3;');

    resolveOpen();
    await openPromise;
    await flushPromise;

    expect(mockDidChange).toHaveBeenCalledWith(
      '/test/workspace/main.ts',
      2,
      expect.arrayContaining([expect.objectContaining({ text: 'const x = 2;' })])
    );

    jest.advanceTimersByTime(200);
    await Promise.resolve();

    expect(mockDidChange).toHaveBeenCalledTimes(2);
    expect(mockDidChange).toHaveBeenLastCalledWith(
      '/test/workspace/main.ts',
      3,
      expect.arrayContaining([expect.objectContaining({ text: 'const x = 3;' })])
    );
  });

  it('sends didSave after syncing unsent content', async () => {
    await openLSPDocument('/test/workspace/main.ts', 'typescript', 'const x = 1;');

    scheduleLSPDocumentChange('/test/workspace/main.ts', 'const x = 2;');
    await saveLSPDocument('/test/workspace/main.ts', 'const x = 2;');

    expect(mockDidChange).toHaveBeenCalledTimes(1);
    expect(mockDidSave).toHaveBeenCalledWith('/test/workspace/main.ts');
    expect(mockDidChange.mock.invocationCallOrder[0]).toBeLessThan(
      mockDidSave.mock.invocationCallOrder[0]
    );
  });

  it('sends didClose with the latest content on close', async () => {
    await openLSPDocument('/test/workspace/main.ts', 'typescript', 'const x = 1;');

    scheduleLSPDocumentChange('/test/workspace/main.ts', 'const x = 2;');
    await closeLSPDocument('/test/workspace/main.ts', 'const x = 2;');

    expect(mockDidChange).toHaveBeenCalledTimes(1);
    expect(mockDidClose).toHaveBeenCalledWith('/test/workspace/main.ts');
    expect(mockDidChange.mock.invocationCallOrder[0]).toBeLessThan(
      mockDidClose.mock.invocationCallOrder[0]
    );
  });

  // The close gives back the document's reference; a failed final change must
  // not keep it, or the backend counts a file the editor has closed.
  it('sends didClose even when the final didChange fails', async () => {
    const path = '/test/workspace/main.py';
    await openLSPDocument(path, 'python', 'x = 1');
    mockDidChange.mockRejectedValueOnce(new Error('server exited'));

    await expect(closeLSPDocument(path, 'x = 2')).rejects.toThrow('server exited');

    expect(mockDidChange).toHaveBeenCalledTimes(1);
    expect(mockDidClose).toHaveBeenCalledTimes(1);
    expect(mockDidClose).toHaveBeenCalledWith(path);
  });

  it('logs the final didChange failure when didClose also fails', async () => {
    const path = '/test/workspace/main.py';
    await openLSPDocument(path, 'python', 'x = 1');
    const changeErr = new Error('change failed');
    const closeErr = new Error('close failed');
    mockDidChange.mockRejectedValueOnce(changeErr);
    mockDidClose.mockRejectedValueOnce(closeErr);
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    try {
      await expect(closeLSPDocument(path, 'x = 2')).rejects.toThrow('close failed');
      expect(mockDidChange).toHaveBeenCalledTimes(1);
      expect(mockDidClose).toHaveBeenCalledTimes(1);
      expect(errorSpy).toHaveBeenCalledWith(
        `LSP didChange before close failed for ${path}:`,
        changeErr
      );
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('waits for an in-flight close before reopening the same path', async () => {
    let resolveClose: () => void = () => {};
    mockDidClose.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        resolveClose = resolve;
      })
    );

    await openLSPDocument('/test/workspace/main.ts', 'typescript', 'const x = 1;');

    const closePromise = closeLSPDocument('/test/workspace/main.ts');
    const reopenPromise = openLSPDocument('/test/workspace/main.ts', 'typescript', 'const x = 2;');

    await Promise.resolve();

    expect(mockDidClose).toHaveBeenCalledTimes(1);
    expect(mockDidOpen).toHaveBeenCalledTimes(1);

    resolveClose();
    await closePromise;
    await reopenPromise;

    expect(mockDidOpen).toHaveBeenCalledTimes(2);
    expect(mockDidClose.mock.invocationCallOrder[0]).toBeLessThan(
      mockDidOpen.mock.invocationCallOrder[1]
    );
    expect(mockDidOpen).toHaveBeenLastCalledWith(
      '/test/workspace/main.ts',
      'typescript',
      2,
      'const x = 2;'
    );
  });

  it('does not save a reopened document from a stale in-flight save', async () => {
    let resolveOpen: () => void = () => {};
    mockDidOpen.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        resolveOpen = resolve;
      })
    );

    const openPromise = openLSPDocument('/test/workspace/main.ts', 'typescript', 'const x = 1;');
    await Promise.resolve();

    const savePromise = saveLSPDocument('/test/workspace/main.ts', 'const x = 2;');
    const closePromise = closeLSPDocument('/test/workspace/main.ts', 'const x = 2;');
    const reopenPromise = openLSPDocument('/test/workspace/main.ts', 'typescript', 'const y = 1;');

    resolveOpen();
    await openPromise;
    await closePromise;
    await reopenPromise;
    await savePromise;

    expect(mockDidOpen).toHaveBeenCalledTimes(2);
    expect(mockDidClose).toHaveBeenCalledTimes(1);
    expect(mockDidSave).not.toHaveBeenCalled();
  });

  it('does not leave a tracked document after didOpen fails', async () => {
    mockDidOpen.mockRejectedValueOnce(new Error('server unavailable'));

    await expect(
      openLSPDocument('/test/workspace/main.ts', 'typescript', 'const x = 1;')
    ).rejects.toThrow('server unavailable');

    expect(trackedLSPDocumentPaths()).toEqual([]);

    await openLSPDocument('/test/workspace/main.ts', 'typescript', 'const x = 2;');
    expect(mockDidOpen).toHaveBeenCalledTimes(2);
  });

  // The backend keeps a server up for a file whose open failed, since the file
  // is still on screen. Without its close, that server would never stop.
  it('sends didClose once for a document whose didOpen failed', async () => {
    const path = '/test/workspace/main.py';
    mockDidOpen.mockRejectedValueOnce(new Error('server unavailable'));
    await expect(openLSPDocument(path, 'python', 'x = 1')).rejects.toThrow('server unavailable');

    await closeLSPDocument(path);
    await closeLSPDocument(path);

    expect(mockDidClose).toHaveBeenCalledTimes(1);
    expect(mockDidClose).toHaveBeenCalledWith(path);
    expect(mockDidChange).not.toHaveBeenCalled();
  });

  it('sends didClose for a document closed before its didOpen failed', async () => {
    const path = '/test/workspace/main.py';
    let rejectOpen: (err: Error) => void = () => {};
    mockDidOpen.mockReturnValueOnce(
      new Promise<void>((_, reject) => {
        rejectOpen = reject;
      })
    );
    const open = openLSPDocument(path, 'python', 'x = 1');
    await flushPromises();
    const close = closeLSPDocument(path);
    await flushPromises();
    expect(mockDidClose).not.toHaveBeenCalled();

    rejectOpen(new Error('server unavailable'));
    await expect(open).rejects.toThrow('server unavailable');
    await close;

    expect(mockDidClose).toHaveBeenCalledTimes(1);
  });

  // lsp:reconnect re-opens a document the backend lost. If an open of it is
  // still in flight (a reopen, or the replay of an earlier reconnect), the
  // backend must get that open first, since it tells a replay from a fresh
  // open by what is registered. A close that lands meanwhile must not cancel
  // the replay: the earlier open may register the document, and only a close
  // sent after both opens removes it.
  it('orders a reopen after an in-flight didOpen, and a close after both', async () => {
    let resolveOpen: () => void = () => {};
    mockDidOpen.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        resolveOpen = resolve;
      })
    );
    const path = '/test/workspace/main.py';
    const earlier = openLSPDocument(path, 'python', 'x = 1');
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(mockDidOpen).toHaveBeenCalledTimes(1);

    const replay = reopenLSPDocument(path, 'python', 'x = 2');
    const close = closeLSPDocument(path);
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(mockDidOpen).toHaveBeenCalledTimes(1);
    expect(mockDidClose).not.toHaveBeenCalled();

    resolveOpen();
    await earlier;
    await replay;
    await close;

    expect(mockDidOpen).toHaveBeenCalledTimes(2);
    expect(mockDidOpen).toHaveBeenLastCalledWith(path, 'python', 2, 'x = 2');
    expect(mockDidClose).toHaveBeenCalledTimes(1);
    expect(mockDidOpen.mock.invocationCallOrder[1]).toBeLessThan(
      mockDidClose.mock.invocationCallOrder[0]
    );
  });

  it('reopens after an in-flight didOpen that fails', async () => {
    let rejectOpen: (err: Error) => void = () => {};
    mockDidOpen.mockReturnValueOnce(
      new Promise<void>((_, reject) => {
        rejectOpen = reject;
      })
    );
    const path = '/test/workspace/main.py';
    const earlier = openLSPDocument(path, 'python', 'x = 1');
    for (let i = 0; i < 5; i++) await Promise.resolve();

    const replay = reopenLSPDocument(path, 'python', 'x = 2');
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(mockDidOpen).toHaveBeenCalledTimes(1);

    rejectOpen(new Error('server unavailable'));
    await expect(earlier).rejects.toThrow('server unavailable');
    await replay;

    expect(mockDidOpen).toHaveBeenCalledTimes(2);
    expect(trackedLSPDocumentPaths()).toEqual([path]);
  });

  // A close, and any reopen queued behind it, must reach the backend after a
  // change the closed document has in flight. Otherwise the older change can
  // land on the reopened document, or on its replay, over newer content.
  it('orders a close, and the reopen after it, after an in-flight didChange', async () => {
    const path = '/test/workspace/main.py';
    await openLSPDocument(path, 'python', 'x = 1');
    let resolveChange: () => void = () => {};
    mockDidChange.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        resolveChange = resolve;
      })
    );
    scheduleLSPDocumentChange(path, 'x = 2');
    const flushing = flushLSPDocumentChange(path);
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(mockDidChange).toHaveBeenCalledTimes(1);

    const close = closeLSPDocument(path);
    const reopen = openLSPDocument(path, 'python', 'x = 2');
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(mockDidClose).not.toHaveBeenCalled();
    expect(mockDidOpen).toHaveBeenCalledTimes(1);

    resolveChange();
    await flushing;
    await close;
    await reopen;

    expect(mockDidClose).toHaveBeenCalledTimes(1);
    expect(mockDidOpen).toHaveBeenCalledTimes(2);
    expect(mockDidChange.mock.invocationCallOrder[0]).toBeLessThan(
      mockDidClose.mock.invocationCallOrder[0]
    );
  });

  // A change the replaced document has in flight must reach the backend before
  // the replay. Otherwise the backend can forward the replay's newer content
  // and then apply the older change over it, while the frontend counts the
  // newer content as synced.
  it('orders a reopen after an in-flight didChange', async () => {
    const path = '/test/workspace/main.py';
    await openLSPDocument(path, 'python', 'x = 1');
    let resolveChange: () => void = () => {};
    mockDidChange.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        resolveChange = resolve;
      })
    );
    scheduleLSPDocumentChange(path, 'x = 2');
    const flushing = flushLSPDocumentChange(path);
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(mockDidChange).toHaveBeenCalledTimes(1);

    const replay = reopenLSPDocument(path, 'python', 'x = 3');
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(mockDidOpen).toHaveBeenCalledTimes(1);

    resolveChange();
    await flushing;
    await replay;

    expect(mockDidOpen).toHaveBeenCalledTimes(2);
    expect(mockDidOpen).toHaveBeenLastCalledWith(path, 'python', 3, 'x = 3');
    expect(mockDidChange.mock.invocationCallOrder[0]).toBeLessThan(
      mockDidOpen.mock.invocationCallOrder[1]
    );
  });
});
