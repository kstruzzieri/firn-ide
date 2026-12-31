import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { useIDEStore } from '../stores/ideStore';
import type { FileEvent } from '../types/watcher';
import { pathUnderRoot, relativePathFromRoot } from '../utils/workspaceRegions';
import { CancelSearch, ListWorkspaceFiles } from '../wails/bindings';
import { EventsOn } from '../wails/runtime';

let nextRequest = 0;

type Listing = { paths: string[] } | { error: string };
type State = ReturnType<typeof useIDEStore.getState>;

function fileSource(state: State) {
  const workspace = state.workspace;
  const scope =
    state.activeWorkspaceId === 'project'
      ? ''
      : state.workspaces.find((w) => w.id === state.activeWorkspaceId)?.relDir;
  const folder = workspace && scope !== undefined ? pathUnderRoot(workspace.path, scope) : null;
  return { workspace, scope, folder, hidden: state.showHiddenFolders };
}

export function useWorkspaceFiles(open: boolean) {
  const [source, setSource] = useState(() => fileSource(useIDEStore.getState()));
  const latest = useRef(source);
  const [listing, setListing] = useState<Listing | null>(null);
  const cache = useRef<Listing | null>(null);
  const [recent, setRecent] = useState<string[]>([]);

  // Only successes survive Escape. A retry should start in the loading state.
  if (!open && listing && 'error' in listing) setListing(null);

  useLayoutEffect(() => {
    const remember = (id: string | null) => {
      const { folder } = latest.current;
      const path = id && folder && relativePathFromRoot(id, folder);
      if (path) setRecent((prev) => [path, ...prev.filter((p) => p !== path)].slice(0, 12));
    };
    remember(useIDEStore.getState().activeFileId);
    return useIDEStore.subscribe((state, prev) => {
      // Observe each switch synchronously. A -> B -> A in one React render
      // is a new session even if the final path and visibility are identical.
      if (
        state.workspace !== prev.workspace ||
        state.showHiddenFolders !== prev.showHiddenFolders ||
        state.activeWorkspaceId !== prev.activeWorkspaceId ||
        state.workspaces !== prev.workspaces
      ) {
        const next = fileSource(state);
        const switched =
          state.workspace !== prev.workspace ||
          state.activeWorkspaceId !== prev.activeWorkspaceId ||
          next.scope !== latest.current.scope;
        if (switched || state.showHiddenFolders !== prev.showHiddenFolders) {
          latest.current = next;
          setSource(next);
          cache.current = null;
          setListing(null);
          if (switched) {
            const active =
              state.activeFileId && next.folder
                ? relativePathFromRoot(state.activeFileId, next.folder)
                : null;
            setRecent(active ? [active] : []);
            return;
          }
        }
      }
      if (state.activeFileId !== prev.activeFileId) remember(state.activeFileId);
    });
  }, []);

  useLayoutEffect(() => {
    const { workspace, scope, hidden } = source;
    if (!workspace || scope === undefined || (!open && !cache.current)) return;
    const root = workspace.path;
    let request: string | null = null;
    let timer: number | undefined;
    const cancel = () => {
      window.clearTimeout(timer);
      if (request) {
        void CancelSearch(request).catch((err) => console.error('File listing cancel failed', err));
        request = null;
      }
    };
    const load = async () => {
      const id = `files-${++nextRequest}`;
      request = id;
      const current = () => request === id && latest.current === source;
      try {
        const paths = await ListWorkspaceFiles(id, root, scope, hidden);
        if (!current()) return;
        cache.current = { paths };
        setListing(cache.current);
      } catch (err) {
        if (!current()) return;
        setListing({ error: err instanceof Error ? err.message : String(err) });
      } finally {
        if (request === id) request = null;
      }
    };

    // A burst cancels immediately, then costs one fresh walk only while
    // visible. While closed, leave the next walk to the next user action.
    const invalidate = () => {
      cancel();
      cache.current = null;
      setListing(null);
      if (open) timer = window.setTimeout(load, 150);
    };
    const within = (path: string) => relativePathFromRoot(path, root) !== null;
    const offChange = EventsOn<FileEvent>('file:changed', (event) => {
      if (within(event.path) || (event.oldPath && within(event.oldPath))) invalidate();
    });
    const offStale = EventsOn<string[]>('filetree:stale', (dirs) => {
      if (dirs.some(within)) invalidate();
    });
    if (open && !cache.current) void load();
    return () => {
      cancel();
      offChange();
      offStale();
    };
  }, [source, open]);

  const isCurrent = useCallback(
    () => latest.current === source && cache.current === listing,
    [source, listing]
  );
  // Once selected, an unrelated watcher event must not abort a normal file read.
  const sameSession = useCallback(() => latest.current === source, [source]);

  return {
    folder: source.folder,
    listing,
    recent,
    isCurrent,
    sameSession,
  };
}
