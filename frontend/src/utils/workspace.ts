import { useIDEStore } from '../stores/ideStore';
import { confirmMergeLeave } from '../stores/gitStore';
import { WindowSetTitle } from '../wails/runtime';
import { reconcileTreeWithDisk } from '../hooks/useEnsurePathLoaded';
import { getCachedWorkspaceTree } from './workspaceTreeCache';
import { flushAllFileEdits } from './fileWrites';
import { pathUnderRoot, relativePathFromRoot } from './workspaceRegions';

const MAX_RECENT = 10;
let latestOpen = 0;

/** A drive-letter or UNC path, where `\` and `/` both separate and case folds. */
const WINDOWS_PATH = /^[a-z]:[\\/]|^\\\\|^\/\//i;

/**
 * Whether `candidate` names the same directory as `active`. Windows paths
 * compare through relativePathFromRoot (either separator, drive-letter case);
 * on macOS and Linux a backslash is an ordinary filename character, so
 * `/tmp/a\b` is not `/tmp/a/b` and only trailing slashes are ignored.
 */
function isSameWorkspacePath(candidate: string, active: string): boolean {
  if (WINDOWS_PATH.test(active)) return relativePathFromRoot(candidate, active) === '';
  return candidate.replace(/\/+$/, '') === active.replace(/\/+$/, '');
}

/**
 * Opens a workspace by its absolute path. Handles clearing stale tree,
 * setting workspace state, updating the window title, and optimistically
 * updating the recent workspaces list. Reselecting the already-open path
 * only reconciles the explorer tree with disk.
 *
 * Shared by both the native dialog flow and recent-project clicks.
 */
export async function openWorkspaceByPath(folderPath: string) {
  if (!folderPath || !folderPath.trim()) {
    return;
  }

  const store = useIDEStore.getState();

  // Already on this workspace (same directory, whatever the trailing slash or
  // drive-letter case): a reopen is a tree-only refresh under the active path.
  // A full open would pause run events and reset run state for no reason, but
  // doing nothing leaves whatever the watcher missed on screen indefinitely (#256).
  const active = store.workspace;
  if (active && isSameWorkspacePath(folderPath, active.path)) {
    latestOpen++;
    const visiblePaths = new Set(store.expandedPaths);
    const scope = store.workspaces.find((w) => w.id === store.activeWorkspaceId);
    if (scope?.id !== 'project' && scope?.relDir) {
      // Workspace View's root need not be expanded. Include it explicitly so
      // reselecting also retries a failed read whose dirty flag is already set.
      visiblePaths.add(pathUnderRoot(active.path, scope.relDir));
    }
    void reconcileTreeWithDisk(
      active.path,
      visiblePaths,
      () => useIDEStore.getState().workspace?.path !== active.path
    );
    return;
  }

  const decision = confirmMergeLeave('switch');
  // A repeated request blocked by the merge prompt must not supersede it.
  if (!decision) return;
  const request = ++latestOpen;
  const canLeave = decision instanceof Promise ? await decision : decision;
  const isCurrent = () => request === latestOpen && useIDEStore.getState().workspace === active;
  if (!canLeave || !isCurrent() || !canLeave()) return;

  // Restore clears the outgoing tabs. Keep both drafts until the editor
  // flush succeeds and the merge choice is still the one the user approved.
  if (useIDEStore.getState().openFiles.some((file) => file.isModified)) {
    try {
      await flushAllFileEdits();
    } catch {
      return; // The save already surfaced its error or conflict.
    }
    if (!isCurrent() || !canLeave()) return;
  }

  // Only a Windows path separates on `\`; on macOS and Linux it is part of a name.
  const separator = WINDOWS_PATH.test(folderPath) && folderPath.includes('\\') ? '\\' : '/';
  const folderName = folderPath.split(separator).pop() || folderPath;
  const cachedTree = getCachedWorkspaceTree(folderPath);

  try {
    store.pauseRunEvents();
    store.resetWorkspaceRunState();
    // Switch workspace and tree state in one store update so the explorer can
    // immediately render a cached tree for the target workspace, while still
    // avoiding any brief stale-tree flash from the previous workspace.
    useIDEStore.setState(
      {
        workspace: { name: folderName, path: folderPath },
        workingDirectory: folderPath,
        directoryTree: cachedTree ?? [],
        isLoadingTree: cachedTree === undefined,
        treeError: null,
      },
      false,
      'openWorkspace'
    );

    // Update window title
    WindowSetTitle(`${folderName} \u2014 Firn`);

    // Optimistically update the recent workspaces list so the UI reflects
    // the change immediately, without waiting for the backend save + refetch.
    // Bump the version so any in-flight backend fetch knows to discard its result.
    const now = new Date().toISOString();
    const filtered = useIDEStore.getState().recentWorkspaces.filter((w) => w.path !== folderPath);
    const updated = [{ name: folderName, path: folderPath, lastOpened: now }, ...filtered];
    useIDEStore.setState(
      (s) => ({
        recentWorkspaces: updated.slice(0, MAX_RECENT),
        recentWorkspacesVersion: s.recentWorkspacesVersion + 1,
      }),
      false,
      'setRecentWorkspaces/optimistic'
    );
  } catch (err) {
    console.error('Failed to open workspace:', err);
    store.showToast(
      `Failed to open workspace: ${err instanceof Error ? err.message : 'Unknown error'}`,
      'error'
    );
  }
}

/**
 * Shortens a filesystem path for display by replacing the home directory with ~.
 */
export function shortenPath(fullPath: string): string {
  if (!fullPath) return fullPath;

  // Unix: /Users/<name>/rest... or /home/<name>/rest... -> ~/rest...
  if (fullPath.startsWith('/Users/') || fullPath.startsWith('/home/')) {
    const parts = fullPath.split('/');
    if (parts.length > 3) {
      return '~/' + parts.slice(3).join('/');
    }
    return '~';
  }

  // Windows: C:\Users\<name>\rest... -> ~\rest...
  if (/^[A-Z]:\\Users\\/i.test(fullPath)) {
    const parts = fullPath.split('\\');
    if (parts.length > 3) {
      return '~\\' + parts.slice(3).join('\\');
    }
    return '~';
  }

  return fullPath;
}
