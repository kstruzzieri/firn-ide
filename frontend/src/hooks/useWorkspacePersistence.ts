import { useEffect, useRef, useCallback } from 'react';
import { useIDEStore, type EditorScrollPlace } from '../stores/ideStore';
import {
  CancelBeforeClose,
  ConfirmBeforeCloseReady,
  SaveWorkspaceState,
  LoadWorkspaceState,
  ReadFile,
} from '../wails/bindings';
import { EventsOn, WindowRaise } from '../wails/runtime';
import type { workspace, filesystem } from '../wails/bindings';
import { createEditorFile } from '../utils/editorFile';
import {
  currentEditorTicket,
  filePickSince,
  filesRevealedSince,
  markBackgroundActivation,
} from '../utils/editorIntent';
import { pathsReferToSameFile } from '../utils/lspUri';
import { relativePathFromRoot } from '../utils/workspaceRegions';
import { normalizeCenterLayout } from '../utils/centerLayout';
import { getCachedWorkspaceTree, setCachedWorkspaceTree } from '../utils/workspaceTreeCache';
import { reconcileTreeWithDisk } from './useEnsurePathLoaded';
import { drainRunHistoryForClose } from './useRunOutput';

const SAVE_DEBOUNCE_MS = 2000;

interface WorkspaceIdentity {
  path: string;
  name: string;
}

interface CollectWorkspaceOptions {
  includeTreeSnapshot?: boolean;
}

interface ReportedSaveFailure {
  message: string;
  // Set by a successful restore: the next refusal is reported even if its
  // message is the one already shown.
  rearmed: boolean;
}

/**
 * True when every top-level entry of `snapshot` is an immediate child of `workspacePath`.
 * A snapshot whose entries point elsewhere is cross-workspace pollution
 * (a wrong-project tree saved under this path by a buggy prior switch) and
 * must not be applied. Empty snapshots are never "belonging" — there is
 * nothing to paint and applying `[]` would clobber a correct fresh fetch.
 */
function treeSnapshotBelongsTo(snapshot: filesystem.FileEntry[], workspacePath: string): boolean {
  if (!snapshot.length) return false;
  return snapshot.every((entry) => {
    const rel = relativePathFromRoot(entry.path, workspacePath);
    return rel !== null && rel !== '' && !rel.includes('/');
  });
}

/**
 * Resolves which directory tree to serialize as the explorer snapshot.
 *
 * With an identity override we're flushing a *different* workspace than the
 * live one (a switch flush). At that moment `state.directoryTree` has already
 * been swapped to the NEW workspace by openWorkspaceByPath, so serializing it
 * would persist the wrong project's tree under the old path. Pull the old
 * workspace's tree from the in-memory cache instead, and return undefined on a
 * cache miss rather than the wrong live tree.
 */
function resolveTreeSnapshot(
  directoryTree: filesystem.FileEntry[],
  overrideIdentity?: WorkspaceIdentity
): filesystem.FileEntry[] | undefined {
  if (overrideIdentity) {
    return getCachedWorkspaceTree(overrideIdentity.path);
  }
  return directoryTree;
}

/**
 * Collects the current workspace state from the Zustand store
 * and maps it to the Go backend's WorkspaceState shape.
 *
 * Accepts an optional identity override so callers can serialize
 * the current editor/explorer state under a *different* workspace
 * path (e.g., when flushing the old workspace before a switch).
 */
function collectWorkspaceState(
  overrideIdentity?: WorkspaceIdentity,
  options?: CollectWorkspaceOptions
): workspace.State | null {
  const state = useIDEStore.getState();
  const includeTreeSnapshot = options?.includeTreeSnapshot ?? false;

  const wsPath = overrideIdentity?.path ?? state.workspace?.path;
  const wsName = overrideIdentity?.name ?? state.workspace?.name;
  if (!wsPath) return null;

  return {
    workspacePath: wsPath,
    workspaceName: wsName ?? '',
    lastOpened: '', // set by backend
    layout: {
      panelSizes: { ...state.panelSizes },
      leftCollapsed: state.isLeftPanelCollapsed,
      rightCollapsed: state.isRightPanelCollapsed,
      bottomCollapsed: state.isBottomPanelCollapsed,
      // #271: preferences only. The transient centerReveal and any effective
      // (window-pressure) collapse are deliberately not written.
      centerOrder: state.centerOrder,
      golemCollapsed: state.isGolemPanelCollapsed,
      filesCollapsed: state.isFilesPanelCollapsed,
    },
    editor: {
      activeFilePath: state.activeFileId ?? '',
      openFiles: state.openFiles.map((f) => {
        const place = state.scrollPositions[f.id];
        return {
          path: f.path,
          cursorLine: state.cursorPositions[f.id]?.line ?? 1,
          cursorColumn: state.cursorPositions[f.id]?.column ?? 1,
          scrollTop: place?.scrollTop ?? 0,
          topLine: place?.topLine,
          topColumn: place?.topColumn,
          scrollLeft: place?.scrollLeft,
        };
      }),
    },
    explorer: {
      expandedPaths: Array.from(state.expandedPaths),
      rootExpanded: state.isRootExpanded,
      treeSnapshot: includeTreeSnapshot
        ? resolveTreeSnapshot(state.directoryTree, overrideIdentity)
        : undefined,
    },
    activeSidebar: state.activeSidebarView,
    hiddenProfileIds: state.hiddenProfileIds,
    activeWorkspaceId: state.activeWorkspaceId,
  } as workspace.State;
}

/**
 * Restores workspace state from the backend after a folder is opened.
 * Accepts an AbortSignal so the caller can cancel a stale restore when
 * the user switches workspaces before the previous restore completes.
 * A load that resolves re-arms the workspace's refused-save report, so the
 * next refusal is news again. The toast stays: the backend latch holds for
 * the session, so the warning is still true until a save succeeds.
 */
async function restoreWorkspaceState(
  workspacePath: string,
  signal: AbortSignal,
  reportedSaveFailures: Map<string, ReportedSaveFailure>
): Promise<void> {
  const store = useIDEStore.getState();
  store.setRestoringWorkspace(true);

  const cachedTree = getCachedWorkspaceTree(workspacePath);
  // Whatever the user does from here on outranks the saved session (#772).
  const restoreTicket = currentEditorTicket();
  try {
    // Reset workspace-scoped state before applying saved values.
    store.resetWorkspaceSession();

    if (cachedTree !== undefined) {
      store.setDirectoryTree(cachedTree);
    }

    // The explorer's fresh root read (useDirectoryTree) races this load. If it
    // lands first, the saved snapshot below is older than what is on screen and
    // must not be painted over it; if it failed, painting the snapshot would
    // hide the error behind a stale listing (#256).
    const treeBeforeLoad = useIDEStore.getState().directoryTree;
    const state = await LoadWorkspaceState(workspacePath);
    if (signal.aborted) return;
    const reported = reportedSaveFailures.get(workspacePath);
    if (reported !== undefined) reported.rearmed = true;
    if (!state) {
      // First time opening, use defaults. A cached tree may still have been
      // painted above (a same-session switch-back whose save never landed), and
      // it is as stale as any snapshot (#256). Not awaited, like the refresh
      // below: a read that never answers must not hold the restore.
      if (cachedTree !== undefined) {
        void reconcileTreeWithDisk(
          workspacePath,
          useIDEStore.getState().expandedPaths,
          () => signal.aborted
        );
      }
      return;
    }

    // Restore layout
    if (state.layout) {
      // Validate before the setters. A wrongly *typed* size never reaches here:
      // Go's decode rejects the whole file on a type mismatch, so a hand-edited
      // `"260"` fails the load outright. What does reach here is an absent or
      // null field and any finite number the file cares to name — zero, a
      // negative, an absurd one — so the guard is about range, not type.
      const sizes = state.layout.panelSizes;
      for (const panel of ['left', 'right', 'bottom'] as const) {
        const size: unknown = sizes?.[panel];
        if (typeof size === 'number' && Number.isFinite(size) && size > 0) {
          store.setPanelSize(panel, Math.max(1, Math.round(size)));
        }
      }

      const layout = normalizeCenterLayout({
        centerOrder: state.layout.centerOrder,
        golemWidth: state.layout.panelSizes?.golem,
        golemCollapsed: state.layout.golemCollapsed,
        filesCollapsed: state.layout.filesCollapsed,
      });
      // The reset above starts with Files open. A collapse since then is the
      // user's, even if the saved layout would close Golem instead. Apply the
      // pair once so a late layout never briefly hides the requested panel.
      if (useIDEStore.getState().isFilesPanelCollapsed) {
        layout.isFilesPanelCollapsed = true;
        layout.isGolemPanelCollapsed = false;
      } else if (filesRevealedSince(restoreTicket)) {
        layout.isFilesPanelCollapsed = false;
      }
      store.applyCenterLayout(layout);

      // Restore collapsed states — only toggle if a real boolean differs, so an
      // absent legacy field cannot toggle a default panel closed.
      const current = useIDEStore.getState();
      if (
        typeof state.layout.leftCollapsed === 'boolean' &&
        state.layout.leftCollapsed !== current.isLeftPanelCollapsed
      ) {
        store.toggleLeftPanel();
      }
      if (
        typeof state.layout.rightCollapsed === 'boolean' &&
        state.layout.rightCollapsed !== current.isRightPanelCollapsed
      ) {
        store.toggleRightPanel();
      }
      if (
        typeof state.layout.bottomCollapsed === 'boolean' &&
        state.layout.bottomCollapsed !== current.isBottomPanelCollapsed
      ) {
        store.toggleBottomPanel();
      }
    }

    // Restore sidebar view
    if (state.activeSidebar) {
      store.setSidebarView(state.activeSidebar as 'explorer' | 'search' | 'git' | 'run');
    }

    // Restore hidden profile IDs
    if (state.hiddenProfileIds) {
      useIDEStore.setState({ hiddenProfileIds: state.hiddenProfileIds });
    }

    // Restore active workspace selection
    if (state.activeWorkspaceId) {
      restoreActiveWorkspaceId(state.activeWorkspaceId);
    }

    // Restore explorer expanded paths
    if (state.explorer) {
      if (state.explorer.expandedPaths) {
        useIDEStore.setState({
          expandedPaths: new Set(state.explorer.expandedPaths),
        });
      }
      if (state.explorer.rootExpanded !== undefined) {
        useIDEStore.setState({ isRootExpanded: state.explorer.rootExpanded });
      }
      // Only apply a snapshot that actually belongs to this workspace. A
      // foreign snapshot is disk pollution from a prior buggy switch; ignoring
      // it here self-heals that state — fetchTree then repopulates correctly.
      const live = useIDEStore.getState();
      if (
        state.explorer.treeSnapshot &&
        live.directoryTree === treeBeforeLoad &&
        live.treeError === null &&
        treeSnapshotBelongsTo(state.explorer.treeSnapshot, workspacePath)
      ) {
        // The subscription below caches it as the tree changes.
        store.setDirectoryTree(state.explorer.treeSnapshot);
      }

      // Whatever was just painted (snapshot or cache) was saved before the
      // project was closed. Re-read the root, the expanded paths and the
      // ancestors that lead to them, and distrust the rest (#256). Not
      // awaited: the painted tree is already on screen, and a read that never
      // answers (a hung network or FUSE mount) would otherwise hold the tabs
      // and every session save behind it. The refresh stops on its own when
      // this restore is aborted.
      void reconcileTreeWithDisk(
        workspacePath,
        state.explorer.expandedPaths ?? [],
        () => signal.aborted
      );
    }

    if (signal.aborted) return;

    // Restore open files
    if (state.editor?.openFiles?.length) {
      // Each tab joins as soon as its file is read, with its saved view state
      // in the same update and without being activated: a tab shown before its
      // saved offset arrives is cached by the editor at the top and keeps that
      // place (#766), and activating each would pull the editor away from what
      // the user picked meanwhile (#772). One held back until every read
      // finishes would miss changes on disk and come back after the user
      // closed it.
      const restoredIds: string[] = [];

      // A tab opened by the user keeps its own contents and still counts
      // toward the fallback. If they closed it, skip the saved copy too.
      // Check on both sides of the read, including a close before our turn.
      const skipSavedCopy = (path: string) => {
        const { openFiles, closedDuringRestore } = useIDEStore.getState();
        const open = openFiles.find((f) => pathsReferToSameFile(f.id, path));
        if (open) {
          restoredIds.push(open.id);
          return true;
        }
        return closedDuringRestore.some((id) => pathsReferToSameFile(id, path));
      };

      for (const fileState of state.editor.openFiles) {
        if (signal.aborted) return;
        if (skipSavedCopy(fileState.path)) continue;
        try {
          const fileContent = await ReadFile(fileState.path);
          if (signal.aborted) return;
          // Matches the other ReadFile call sites (gitStore, editorNavigation):
          // a null answer is a backend contract violation, not a fact about
          // the file, so it goes through the catch below rather than being
          // indistinguishable from a deliberate skip.
          if (fileContent === null) {
            throw new Error(`ReadFile returned no content for ${fileState.path}`);
          }
          if (fileContent.isBinary) continue;

          if (skipSavedCopy(fileState.path)) continue;
          const editorFile = createEditorFile(fileState.path, fileContent);

          // Use the normalized file ID for view-state keys so they match the
          // tab's ID (important on Windows where createEditorFile normalizes
          // c:/... -> C:\...).
          const fileId = editorFile.id;
          restoredIds.push(fileId);
          const place = savedPlace(fileState);
          useIDEStore.setState((prev) => ({
            openFiles: [...prev.openFiles, editorFile],
            scrollPositions: place
              ? { ...prev.scrollPositions, [fileId]: place }
              : prev.scrollPositions,
            cursorPositions:
              fileState.cursorLine > 0
                ? {
                    ...prev.cursorPositions,
                    [fileId]: { line: fileState.cursorLine, column: fileState.cursorColumn || 1 },
                  }
                : prev.cursorPositions,
          }));
        } catch (err) {
          // The file is gone, unreadable, or came back empty-handed — drop it
          // from the restore and keep going, so one missing file cannot cost
          // the user every other tab in the session. Still logged, so a
          // silently dropped tab has a trail to follow.
          console.warn(`Failed to restore file ${fileState.path}:`, err);
          continue;
        }
      }

      if (signal.aborted) return;

      // A tab the user picked during the restore stays active while it is
      // still open and in front; closing it puts something else in front,
      // but that was the close, not a pick.
      const live = useIDEStore.getState();
      const picked = filePickSince(restoreTicket);
      const active = live.openFiles.find((f) => f.id === live.activeFileId);
      const keepPicked = picked !== null && !!active && pathsReferToSameFile(picked, active.id);
      if (!keepPicked) {
        // The saved active tab if it opened (compare with pathsReferToSameFile:
        // the saved activeFilePath may differ in case/slash form from the
        // normalized EditorFile.id), else the last restored tab still open,
        // as opening each used to leave it.
        const { activeFilePath } = state.editor;
        const target =
          (activeFilePath
            ? live.openFiles.find((f) => pathsReferToSameFile(f.id, activeFilePath))?.id
            : undefined) ?? restoredIds.findLast((id) => live.openFiles.some((f) => f.id === id));
        if (target && target !== live.activeFileId) {
          // After any user action since the restore began, the tab joins
          // behind whatever surface is in front, picked or not. With none, the
          // editor brings it in front of a surface left from before, as any
          // activation does.
          if (currentEditorTicket() !== restoreTicket) markBackgroundActivation(target);
          store.setActiveFile(target);
        }
      }
    }
  } catch (err) {
    // Surface it: a silently failed restore is indistinguishable from a first
    // open, and the user's tabs/layout appear to have vanished.
    console.warn('Failed to restore workspace state:', err);
    if (!signal.aborted) {
      useIDEStore
        .getState()
        .showToast(
          `Failed to restore workspace session: ${err instanceof Error ? err.message : String(err)}`,
          'error'
        );
      // The cached tree painted before the load is still on screen and still
      // stale (#256). The live expandedPaths are right whether the load itself
      // threw (the session reset emptied them) or a later restore step did
      // (they were restored). reconcileTreeWithDisk never rejects, and is not
      // awaited for the same reason as above.
      if (cachedTree !== undefined) {
        void reconcileTreeWithDisk(
          workspacePath,
          useIDEStore.getState().expandedPaths,
          () => signal.aborted
        );
      }
    }
  } finally {
    if (!signal.aborted) {
      useIDEStore.getState().setRestoringWorkspace(false);
    }
  }
}

/**
 * A saved file's place: its first visible character when the file has one
 * (#772), else the pixel offset of a file saved before that existed.
 */
function savedPlace(file: workspace.FileState): EditorScrollPlace | null {
  if (file.topLine && file.topLine > 0) {
    return {
      scrollTop: file.scrollTop,
      topLine: file.topLine,
      topColumn: file.topColumn || 1,
      scrollLeft: file.scrollLeft || 0,
    };
  }
  return file.scrollTop > 0 ? { scrollTop: file.scrollTop } : null;
}

function restoreActiveWorkspaceId(activeWorkspaceId: string): void {
  const state = useIDEStore.getState();
  if (state.workspaces.length > 0) {
    state.setActiveWorkspace(activeWorkspaceId);
    return;
  }

  // Detection may not have populated the list yet; setWorkspaces will validate
  // this raw id when the detected definitions arrive.
  useIDEStore.setState({ activeWorkspaceId });
}

/**
 * What a close guard answers. `false` cancels the close. A function is consent
 * that can go stale: it is asked again before and after the final writes, and
 * answering no cancels the close.
 */
export type CloseApproval = boolean | (() => boolean);

/**
 * Main persistence hook. Handles:
 * - Debounced save on any relevant state change
 * - Restore on workspace switch (with correct flush of old workspace)
 * - Immediate flush on visibility change, blur, and app close
 */
export function useWorkspacePersistence(
  beforeClose?: () => Promise<void>,
  drainHistory: () => Promise<void> = drainRunHistoryForClose,
  closeGuard?: () => Promise<CloseApproval>
) {
  const workspace = useIDEStore((state) => state.workspace);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const savePromiseRef = useRef<Promise<void>>(Promise.resolve());
  const pendingSaveOptionsRef = useRef<CollectWorkspaceOptions>({});
  const prevWorkspaceRef = useRef<WorkspaceIdentity | null>(null);
  // Workspace path -> the refused-save toast shown for it. A successful save
  // retires the toast and the entry. A successful restore keeps the entry
  // (a later success must still retire the toast) but re-arms the report,
  // so the next refusal is shown again.
  const reportedSaveFailuresRef = useRef(new Map<string, ReportedSaveFailure>());

  /**
   * Flush save — optionally for a specific workspace identity.
   * When switching workspaces, the caller passes the OLD identity
   * so the current editor state is saved under the correct path.
   *
   * If a save is already in flight, waits for it to finish and then
   * saves a fresh snapshot so recent changes are never dropped.
   */
  const flushSave = useCallback(
    async (identityOverride?: WorkspaceIdentity, options?: CollectWorkspaceOptions) => {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }

      const saveOptions = {
        includeTreeSnapshot: Boolean(
          pendingSaveOptionsRef.current.includeTreeSnapshot || options?.includeTreeSnapshot
        ),
      };
      pendingSaveOptionsRef.current = {};

      // For workspace switches, capture the old session before restore/detection
      // clears workspace-scoped state, then wait for any in-flight save.
      const previousWorkspaceState = identityOverride
        ? collectWorkspaceState(identityOverride, saveOptions)
        : null;

      // Wait for any in-flight save to complete before collecting a fresh snapshot.
      await savePromiseRef.current;

      // #360: mid-restore the live session is reset or half-restored, and the
      // file on disk is still the last good snapshot — never overwrite it from
      // a blur, hide, debounce or close. Checked after the await so a restore
      // that began while an earlier save was in flight is caught too. The
      // switch-flush (identityOverride) saved the outgoing session captured
      // above, before the restore began, so it is exempt. The pending options
      // stay cleared: they described the session the restore just replaced.
      if (!identityOverride && useIDEStore.getState().isRestoringWorkspace) {
        // A switch-flush queued behind the same in-flight save issues the
        // outgoing workspace's write when it resumes, which can be after this
        // one does; a close must not confirm before that write lands. Wait
        // until no newer save has been installed. The chain never rejects (it
        // ends in .catch).
        let pending: Promise<void>;
        do {
          pending = savePromiseRef.current;
          await pending;
        } while (pending !== savePromiseRef.current);
        return;
      }

      const state = previousWorkspaceState ?? collectWorkspaceState(identityOverride, saveOptions);
      if (!state) return;

      // Flushes that resume from the same in-flight save would otherwise write
      // together, and the backend takes concurrent saves in any order, so an
      // older snapshot could land after a newer one for the same file (#401).
      // Each write starts only after the write it replaces has landed, so
      // writes land in the order they were issued, and awaiting the ref (the
      // end of the chain) waits for every outstanding write: a close must not
      // confirm before all of them land. The chain never rejects (it ends in
      // .catch), so a refused write never blocks the next one.
      const previousSave = savePromiseRef.current;
      const promise = previousSave
        .then(() => SaveWorkspaceState(state))
        .then(() => {
          // Saving works again: retire the report and its toast, shown or held.
          const shown = reportedSaveFailuresRef.current.get(state.workspacePath);
          if (shown === undefined) return;
          reportedSaveFailuresRef.current.delete(state.workspacePath);
          useIDEStore.getState().retireToast(shown.message);
        })
        .catch((err) => {
          console.error('Failed to save workspace state:', err);
          // Show a refused save once per workspace and reason, in the
          // backend's own words (#290's latch names the consequence, the
          // file, the reason and the remedy). Sticky, because the user has
          // to act on it. The workspace path makes the message this
          // workspace's own, so retiring it can never take another
          // workspace's toast down. A different reason replaces the earlier
          // report: the latest refusal is the one to act on.
          const message = `Workspace session not saved (${state.workspacePath}): ${err instanceof Error ? err.message : String(err)}`;
          const previous = reportedSaveFailuresRef.current.get(state.workspacePath);
          if (previous !== undefined && previous.message === message && !previous.rearmed) return;
          const ide = useIDEStore.getState();
          if (previous !== undefined && previous.message !== message) {
            ide.retireToast(previous.message);
          }
          reportedSaveFailuresRef.current.set(state.workspacePath, { message, rearmed: false });
          ide.showToast(message, 'error', true);
        })
        .finally(() => {
          if (savePromiseRef.current === promise) {
            savePromiseRef.current = Promise.resolve();
          }
        });

      savePromiseRef.current = promise;
      await promise;
    },
    []
  );

  const scheduleSave = useCallback(
    (options?: CollectWorkspaceOptions) => {
      if (useIDEStore.getState().isRestoringWorkspace) return;

      pendingSaveOptionsRef.current = {
        includeTreeSnapshot: Boolean(
          pendingSaveOptionsRef.current.includeTreeSnapshot || options?.includeTreeSnapshot
        ),
      };

      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => flushSave(), SAVE_DEBOUNCE_MS);
    },
    [flushSave]
  );

  // Subscribe to relevant state changes
  useEffect(() => {
    if (!workspace) return;

    const unsubscribe = useIDEStore.subscribe((state, prevState) => {
      if (state.workspace?.path !== prevState.workspace?.path) return;

      // Also during a restore: the fresh reads that reconcile the tree with
      // disk land while isRestoringWorkspace is set, and the switch-away flush
      // serializes this cache as the path's snapshot (#256).
      if (state.workspace?.path && state.directoryTree !== prevState.directoryTree) {
        setCachedWorkspaceTree(state.workspace.path, state.directoryTree);
      }

      if (state.isRestoringWorkspace) return;

      const treeChanged = state.directoryTree !== prevState.directoryTree;
      const shouldSaveTree = treeChanged;

      if (
        state.openFiles !== prevState.openFiles ||
        state.activeFileId !== prevState.activeFileId ||
        shouldSaveTree ||
        state.panelSizes !== prevState.panelSizes ||
        state.isLeftPanelCollapsed !== prevState.isLeftPanelCollapsed ||
        state.isRightPanelCollapsed !== prevState.isRightPanelCollapsed ||
        state.isBottomPanelCollapsed !== prevState.isBottomPanelCollapsed ||
        state.centerOrder !== prevState.centerOrder ||
        state.isGolemPanelCollapsed !== prevState.isGolemPanelCollapsed ||
        state.isFilesPanelCollapsed !== prevState.isFilesPanelCollapsed ||
        state.activeSidebarView !== prevState.activeSidebarView ||
        state.expandedPaths !== prevState.expandedPaths ||
        state.isRootExpanded !== prevState.isRootExpanded ||
        state.scrollPositions !== prevState.scrollPositions ||
        state.cursorPositions !== prevState.cursorPositions ||
        state.hiddenProfileIds !== prevState.hiddenProfileIds ||
        state.activeWorkspaceId !== prevState.activeWorkspaceId
      ) {
        scheduleSave(shouldSaveTree ? { includeTreeSnapshot: true } : undefined);
      }
    });

    return () => {
      unsubscribe();
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [workspace, scheduleSave]);

  // Restore state when workspace changes.
  // An AbortController cancels any in-flight restore when the workspace
  // changes again, preventing stale state from leaking into the new session.
  useEffect(() => {
    if (!workspace?.path) return;

    // A same-path rerun (rename: the name dep changed) whose cleanup just
    // aborted an in-flight restore must act as that restore's successor and
    // run it again — the aborted run deliberately leaves isRestoringWorkspace
    // set for its successor, and skipping here would wedge it (and disable
    // every debounced save) for the rest of the session.
    const interruptedRestore = useIDEStore.getState().isRestoringWorkspace;

    // Don't restore on first mount if workspace was already set.
    if (prevWorkspaceRef.current?.path === workspace.path && !interruptedRestore) {
      // Keep the recorded name fresh so a later switch-flush serializes the
      // outgoing state under the current identity, not the pre-rename one.
      prevWorkspaceRef.current = { path: workspace.path, name: workspace.name };
      return;
    }

    // Flush save for previous workspace BEFORE updating the ref.
    // Pass the old identity so collectWorkspaceState serializes
    // the current editor state under the OLD workspace path. Never flush
    // mid-restore: an aborted restore's partial state must not overwrite the
    // last good snapshot (the restart below re-reads it instead).
    if (prevWorkspaceRef.current && !interruptedRestore) {
      void flushSave(prevWorkspaceRef.current, { includeTreeSnapshot: true });
    }

    prevWorkspaceRef.current = { path: workspace.path, name: workspace.name };

    const controller = new AbortController();
    restoreWorkspaceState(workspace.path, controller.signal, reportedSaveFailuresRef.current);

    return () => {
      controller.abort();
    };
  }, [workspace?.path, workspace?.name, flushSave]);

  // Flush on visibility change and window blur
  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        void flushSave(undefined, { includeTreeSnapshot: true });
      }
    };
    const handleBlur = () => {
      void flushSave(undefined, { includeTreeSnapshot: true });
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('blur', handleBlur);

    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('blur', handleBlur);
    };
  }, [flushSave]);

  // Listen for app:beforeclose event from Go backend. The backend is now
  // waiting in `awaiting_frontend` and has torn down nothing, so this handler
  // owns the decision: confirm and let the app quit, or cancel and leave it
  // exactly as it was.
  useEffect(() => {
    // abandonClose returns the backend to idle. A transport failure is
    // reported, never thrown: the backend backstop is the remaining net. The
    // app stays open after the user asked it to quit, with at most a notice to
    // say why, so the window comes forward for a user who was not in it. One
    // who was, and has moved to another application since, is left there.
    const abandonClose = async () => {
      const away = !document.hasFocus();
      try {
        await CancelBeforeClose();
      } catch (err) {
        console.error('Failed to cancel app close:', err);
      }
      // After the cancel, which is the step that must not be skipped.
      if (away) WindowRaise();
    };

    const handleBeforeClose = async () => {
      try {
        // The guard settles anything that must not be interrupted — an
        // in-flight settings write, an unsaved draft, staged secrets — and
        // answers whether the close may proceed at all.
        const approval = closeGuard ? await closeGuard() : true;
        if (!approval || (typeof approval === 'function' && !approval())) {
          await abandonClose();
          return;
        }
        await Promise.all([
          flushSave(undefined, { includeTreeSnapshot: true }),
          beforeClose?.() ?? Promise.resolve(),
          Promise.resolve()
            .then(() => drainHistory())
            .catch((err) => {
              console.error('Failed to drain run history before close:', err);
            }),
        ]);
        // History or layout persistence may have outlasted the editor flush.
        // Give edits made in that interval the same guarded final save.
        if (useIDEStore.getState().openFiles.some((file) => file.isModified)) {
          await beforeClose?.();
        }
        // Work can change while the final writes are settling. Consent only
        // covers the draft the user was asked about.
        if (typeof approval === 'function' && !approval()) {
          await abandonClose();
          return;
        }
      } catch (err) {
        // Never approve data loss — and never leave the window wedged behind
        // an unanswered handshake either.
        console.error('Failed to prepare for app close:', err);
        await abandonClose();
        return;
      }
      try {
        await ConfirmBeforeCloseReady();
      } catch (err) {
        console.error('Failed to acknowledge app close:', err);
        await abandonClose();
      }
    };

    // Go owns repeated OS close requests. Duplicate delivery of the same
    // frontend event must not cancel or confirm the first request early.
    let handling = false;
    const cancel = EventsOn('app:beforeclose', () => {
      if (handling) return;
      handling = true;
      void handleBeforeClose().finally(() => {
        handling = false;
      });
    });
    return cancel;
  }, [beforeClose, closeGuard, drainHistory, flushSave]);

  // Cleanup timer on unmount
  useEffect(() => {
    return () => {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
      }
    };
  }, []);
}
