import { useEffect, useLayoutEffect, useRef } from 'react';
import { EventsOn } from '../wails/runtime';
import { StartWatching, StopWatching } from '../wails/bindings';
import type { FileEvent } from '../types/watcher';

/**
 * Handler function for file change events.
 */
export type FileChangeHandler = (event: FileEvent) => void;

// Module-level reconciler for the single backend file watcher.
// Switching workspaces (or React StrictMode remounts) runs effect cleanup and
// setup back-to-back; without serialization, a stale StopWatching() can acquire
// the backend lock after StartWatching(nextPath) and tear down the new watcher.
let nextOwnerId = 0;
let activeOwnerId = 0;
let desiredPath: string | null = null;
let watchedPath: string | null = null;
let failedOwnerId: number | null = null;
let reconcilePromise: Promise<void> | null = null;
let flushScheduled = false;

function needsReconcile(): boolean {
  return desiredPath !== watchedPath && activeOwnerId !== failedOwnerId;
}

function scheduleReconcile(): void {
  if (flushScheduled) return;
  flushScheduled = true;
  void Promise.resolve().then(() => {
    flushScheduled = false;
    runReconcile();
  });
}

function runReconcile(): void {
  if (reconcilePromise || !needsReconcile()) return;

  reconcilePromise = (async () => {
    while (needsReconcile()) {
      const target = desiredPath;
      if (target === null) {
        try {
          await StopWatching();
        } catch (err: unknown) {
          console.error('Failed to stop file watching:', err);
        }
        watchedPath = null;
      } else {
        const ownerId = activeOwnerId;
        try {
          await StartWatching(target);
          watchedPath = target;
        } catch (err: unknown) {
          // FSNotifyWatcher.Watch stops any prior watcher before adding the
          // new tree, so a failed start leaves the backend unwatched.
          watchedPath = null;
          // Suppress retries only for this request. A -> B -> A can give the
          // same path a new owner while the first start is still in flight.
          failedOwnerId = ownerId;
          console.error('Failed to start file watching:', err);
        }
      }
    }
  })().finally(() => {
    reconcilePromise = null;
    if (needsReconcile()) {
      runReconcile();
    }
  });
}

/** Reset module-level watcher reconciliation state between tests. */
export function _resetFileWatcherState(): void {
  nextOwnerId = 0;
  activeOwnerId = 0;
  desiredPath = null;
  watchedPath = null;
  failedOwnerId = null;
  reconcilePromise = null;
  flushScheduled = false;
}

/**
 * Hook to watch for file system changes in a directory.
 *
 * @param path - The directory path to watch. Pass null/undefined to disable watching.
 * @param onFileChange - Callback function invoked when a file change event occurs.
 */
export function useFileWatcher(
  path: string | null | undefined,
  onFileChange: FileChangeHandler
): void {
  const onFileChangeRef = useRef(onFileChange);
  useLayoutEffect(() => {
    onFileChangeRef.current = onFileChange;
  }, [onFileChange]);

  useEffect(() => {
    if (!path) {
      return;
    }

    const ownerId = ++nextOwnerId;
    activeOwnerId = ownerId;
    desiredPath = path;

    // Subscribe to file change events from the backend
    const cleanup = EventsOn('file:changed', (event: FileEvent) => {
      onFileChangeRef.current(event);
    });

    scheduleReconcile();

    // Cleanup: unsubscribe from events and schedule stop if no newer mount took over
    return () => {
      cleanup();
      if (activeOwnerId === ownerId) {
        activeOwnerId = 0;
        desiredPath = null;
        scheduleReconcile();
      }
    };
  }, [path]);
}
