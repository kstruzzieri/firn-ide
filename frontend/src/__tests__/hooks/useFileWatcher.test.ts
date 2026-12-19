import { StrictMode, createElement, type ReactNode } from 'react';
import { renderHook, act } from '@testing-library/react';
import type { FileEvent } from '../../types/watcher';

type Deferred<T = void> = {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
};

function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const mockStartWatching = jest.fn<Promise<void>, [string]>();
const mockStopWatching = jest.fn<Promise<void>, []>();
const mockEventsOn = jest.fn<() => void, [string, (event: FileEvent) => void]>();

jest.mock('../../wails/bindings', () => ({
  StartWatching: (path: string) => mockStartWatching(path),
  StopWatching: () => mockStopWatching(),
}));

jest.mock('../../wails/runtime', () => ({
  EventsOn: (event: string, cb: (payload: FileEvent) => void) => mockEventsOn(event, cb),
}));

import { useFileWatcher, _resetFileWatcherState } from '../../hooks/useFileWatcher';

async function flushMicrotasks(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await Promise.resolve();
  }
}

describe('useFileWatcher', () => {
  let activeHandler: ((event: FileEvent) => void) | null;
  let unsubscribeMock: jest.Mock;

  beforeEach(() => {
    jest.clearAllMocks();
    _resetFileWatcherState();
    activeHandler = null;
    unsubscribeMock = jest.fn(() => {
      activeHandler = null;
    });
    mockEventsOn.mockImplementation((_event, cb) => {
      activeHandler = cb;
      return unsubscribeMock;
    });
    mockStartWatching.mockImplementation(() => Promise.resolve());
    mockStopWatching.mockImplementation(() => Promise.resolve());
  });

  it('switches workspaces without racing a stale StopWatching against StartWatching', async () => {
    let backendWatched: string | null = null;
    const stopDeferred = deferred();
    const startBDeferred = deferred();

    mockStartWatching.mockImplementation((path) => {
      if (path === '/ws/a') {
        backendWatched = path;
        return Promise.resolve();
      }
      return startBDeferred.promise.then(() => {
        backendWatched = path;
      });
    });
    mockStopWatching.mockImplementation(() =>
      stopDeferred.promise.then(() => {
        backendWatched = null;
      })
    );

    const { rerender, unmount } = renderHook(({ path }) => useFileWatcher(path, jest.fn()), {
      initialProps: { path: '/ws/a' as string | null },
    });

    await act(async () => {
      await flushMicrotasks();
    });
    expect(backendWatched).toBe('/ws/a');

    // Switch from A to B in the same session.
    rerender({ path: '/ws/b' });
    await act(async () => {
      await flushMicrotasks();
    });

    // Even if an earlier StopWatching would have resolved AFTER StartWatching(B),
    // switching A -> B must never leave the new workspace unwatched.
    expect(mockStopWatching).not.toHaveBeenCalled();

    await act(async () => {
      startBDeferred.resolve();
      stopDeferred.resolve();
      await flushMicrotasks();
    });

    expect(backendWatched).toBe('/ws/b');
    expect(mockStartWatching).toHaveBeenLastCalledWith('/ws/b');

    // Clean unmount stops the watcher.
    mockStopWatching.mockImplementation(() => {
      backendWatched = null;
      return Promise.resolve();
    });
    unmount();
    await act(async () => {
      await flushMicrotasks();
    });
    expect(backendWatched).toBeNull();
  });

  it('serializes rapid workspace switches and skips superseded intermediate paths', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const startA = deferred();
    const startC = deferred();

    mockStartWatching.mockImplementation((path) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const gate = path === '/ws/a' ? startA.promise : startC.promise;
      return gate.finally(() => {
        inFlight -= 1;
      });
    });

    const { rerender, unmount } = renderHook(({ path }) => useFileWatcher(path, jest.fn()), {
      initialProps: { path: '/ws/a' as string | null },
    });

    await act(async () => {
      await flushMicrotasks();
    });
    expect(mockStartWatching).toHaveBeenCalledTimes(1);
    expect(mockStartWatching).toHaveBeenCalledWith('/ws/a');

    // Rapidly switch A -> B -> C while A is still in flight.
    rerender({ path: '/ws/b' });
    rerender({ path: '/ws/c' });

    await act(async () => {
      await flushMicrotasks();
    });
    // Still waiting for A to settle; B and C must not overlap with A.
    expect(mockStartWatching).toHaveBeenCalledTimes(1);
    expect(mockStopWatching).not.toHaveBeenCalled();

    await act(async () => {
      startA.resolve();
      await flushMicrotasks();
    });

    // Intermediate /ws/b was superseded; only /ws/c starts next.
    expect(mockStartWatching).toHaveBeenCalledTimes(2);
    expect(mockStartWatching).toHaveBeenNthCalledWith(2, '/ws/c');
    expect(maxInFlight).toBe(1);

    await act(async () => {
      startC.resolve();
      await flushMicrotasks();
    });

    unmount();
    await act(async () => {
      await flushMicrotasks();
    });
    expect(mockStopWatching).toHaveBeenCalledTimes(1);
  });

  it('coalesces React StrictMode mount -> cleanup -> remount into one StartWatching call', async () => {
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(StrictMode, null, children);

    const { unmount } = renderHook(() => useFileWatcher('/ws/strict', jest.fn()), { wrapper });

    await act(async () => {
      await flushMicrotasks();
    });

    expect(mockStartWatching).toHaveBeenCalledTimes(1);
    expect(mockStartWatching).toHaveBeenCalledWith('/ws/strict');
    expect(mockStopWatching).not.toHaveBeenCalled();

    unmount();
    await act(async () => {
      await flushMicrotasks();
    });
    expect(mockStopWatching).toHaveBeenCalledTimes(1);
  });

  it('waits for an in-flight StartWatching before calling StopWatching on close/unmount', async () => {
    const order: string[] = [];
    const startA = deferred();

    mockStartWatching.mockImplementation((path) => {
      order.push(`start:begin:${path}`);
      return startA.promise.then(() => {
        order.push(`start:end:${path}`);
      });
    });
    mockStopWatching.mockImplementation(() => {
      order.push('stop');
      return Promise.resolve();
    });

    const { rerender } = renderHook(({ path }) => useFileWatcher(path, jest.fn()), {
      initialProps: { path: '/ws/a' as string | null },
    });

    await act(async () => {
      await flushMicrotasks();
    });
    expect(order).toEqual(['start:begin:/ws/a']);

    // Close the workspace while StartWatching(/ws/a) is still running.
    rerender({ path: null });
    await act(async () => {
      await flushMicrotasks();
    });
    expect(mockStopWatching).not.toHaveBeenCalled();

    await act(async () => {
      startA.resolve();
      await flushMicrotasks();
    });

    expect(order).toEqual(['start:begin:/ws/a', 'start:end:/ws/a', 'stop']);
    expect(unsubscribeMock).toHaveBeenCalled();
  });

  it('updates the event callback without restarting backend watching', async () => {
    const cb1 = jest.fn();
    const cb2 = jest.fn();

    const { rerender, unmount } = renderHook(({ cb }) => useFileWatcher('/ws/a', cb), {
      initialProps: { cb: cb1 },
    });

    await act(async () => {
      await flushMicrotasks();
    });
    expect(mockStartWatching).toHaveBeenCalledTimes(1);

    rerender({ cb: cb2 });
    await act(async () => {
      await flushMicrotasks();
    });

    expect(mockStartWatching).toHaveBeenCalledTimes(1);
    expect(mockStopWatching).not.toHaveBeenCalled();

    const event: FileEvent = {
      type: 'modified',
      path: '/ws/a/file.txt',
      isDir: false,
      time: new Date().toISOString(),
    };
    act(() => {
      activeHandler?.(event);
    });

    expect(cb1).not.toHaveBeenCalled();
    expect(cb2).toHaveBeenCalledWith(event);

    unmount();
    await act(async () => {
      await flushMicrotasks();
    });
  });

  it('recovers cleanly after a StartWatching failure and can re-watch the prior workspace', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);

    mockStartWatching.mockImplementation((path) => {
      if (path === '/ws/broken') {
        return Promise.reject(new Error('no such directory'));
      }
      return Promise.resolve();
    });

    const { rerender, unmount } = renderHook(({ path }) => useFileWatcher(path, jest.fn()), {
      initialProps: { path: '/ws/a' as string | null },
    });

    await act(async () => {
      await flushMicrotasks();
    });
    expect(mockStartWatching).toHaveBeenCalledWith('/ws/a');

    // Switching to an unwatcheable path fails (backend Watch stops /ws/a first).
    rerender({ path: '/ws/broken' });
    await act(async () => {
      await flushMicrotasks();
    });
    expect(errorSpy).toHaveBeenCalledWith('Failed to start file watching:', expect.any(Error));

    // Switching back to /ws/a must call StartWatching('/ws/a') again because
    // the failed Watch('/ws/broken') stopped the backend watcher.
    rerender({ path: '/ws/a' });
    await act(async () => {
      await flushMicrotasks();
    });
    expect(mockStartWatching).toHaveBeenCalledTimes(3);
    expect(mockStartWatching).toHaveBeenNthCalledWith(3, '/ws/a');

    unmount();
    await act(async () => {
      await flushMicrotasks();
    });
    errorSpy.mockRestore();
  });

  it('retries A after A -> B -> A when the original start for A fails', async () => {
    const firstStart = deferred();
    const failure = new Error('transient watch failure');
    mockStartWatching.mockReturnValueOnce(firstStart.promise);
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const { rerender, unmount } = renderHook((path: string) => useFileWatcher(path, jest.fn()), {
      initialProps: '/ws/a',
    });

    try {
      await act(async () => flushMicrotasks());
      expect(mockStartWatching.mock.calls).toEqual([['/ws/a']]);

      rerender('/ws/b');
      rerender('/ws/a');
      await act(async () => flushMicrotasks());
      expect(mockStartWatching).toHaveBeenCalledTimes(1);

      await act(async () => {
        firstStart.reject(failure);
        await flushMicrotasks();
      });

      expect(errorSpy).toHaveBeenCalledWith('Failed to start file watching:', failure);
      expect(mockStartWatching.mock.calls).toEqual([['/ws/a'], ['/ws/a']]);
      expect(mockStopWatching).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
      unmount();
      await act(async () => flushMicrotasks());
    }
    expect(mockStopWatching).toHaveBeenCalledTimes(1);
  });

  it('re-watches A when switching A -> B -> A while StartWatching(B) is in flight', async () => {
    const startB = deferred();

    mockStartWatching.mockImplementation((path) => {
      if (path === '/ws/b') return startB.promise;
      return Promise.resolve();
    });

    const { rerender, unmount } = renderHook(({ path }) => useFileWatcher(path, jest.fn()), {
      initialProps: { path: '/ws/a' as string | null },
    });

    await act(async () => {
      await flushMicrotasks();
    });
    expect(mockStartWatching).toHaveBeenLastCalledWith('/ws/a');

    // Start switching to B, then switch back to A before B finishes.
    rerender({ path: '/ws/b' });
    await act(async () => {
      await flushMicrotasks();
    });
    expect(mockStartWatching).toHaveBeenLastCalledWith('/ws/b');

    rerender({ path: '/ws/a' });
    await act(async () => {
      await flushMicrotasks();
    });
    expect(mockStartWatching).toHaveBeenCalledTimes(2);

    await act(async () => {
      startB.resolve();
      await flushMicrotasks();
    });

    // After B resolves, the reconciler must re-watch A so backend matches UI.
    expect(mockStartWatching).toHaveBeenCalledTimes(3);
    expect(mockStartWatching).toHaveBeenNthCalledWith(3, '/ws/a');

    unmount();
    await act(async () => {
      await flushMicrotasks();
    });
  });

  it('waits for an in-flight StopWatching before starting a newly opened workspace', async () => {
    const order: string[] = [];
    const stopA = deferred();

    mockStartWatching.mockImplementation((path) => {
      order.push(`start:${path}`);
      return Promise.resolve();
    });
    mockStopWatching.mockImplementation(() => {
      order.push('stop:begin');
      return stopA.promise.then(() => {
        order.push('stop:end');
      });
    });

    const { rerender, unmount } = renderHook(({ path }) => useFileWatcher(path, jest.fn()), {
      initialProps: { path: '/ws/a' as string | null },
    });

    await act(async () => {
      await flushMicrotasks();
    });

    // Close workspace -> StopWatching begins.
    rerender({ path: null });
    await act(async () => {
      await flushMicrotasks();
    });
    expect(order).toEqual(['start:/ws/a', 'stop:begin']);

    // Open workspace B while StopWatching is still in flight.
    rerender({ path: '/ws/b' });
    await act(async () => {
      await flushMicrotasks();
    });
    expect(order).toEqual(['start:/ws/a', 'stop:begin']);

    await act(async () => {
      stopA.resolve();
      await flushMicrotasks();
    });

    expect(order).toEqual(['start:/ws/a', 'stop:begin', 'stop:end', 'start:/ws/b']);

    mockStopWatching.mockImplementation(() => Promise.resolve());
    unmount();
    await act(async () => {
      await flushMicrotasks();
    });
  });
});
