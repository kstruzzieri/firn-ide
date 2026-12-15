import { useEffect } from 'react';
import { useIDEStore } from '../stores/ideStore';
import { DetectWorkspaces } from '../wails/bindings';
import type { workspace } from '../wails/bindings';

/**
 * Detects the focused workspaces inside the open repo whenever the repo path
 * changes. Read-only: results are held in the store, never written to disk.
 * Clears the list when no repo is open. While a repo stays open, run-profile
 * snapshots bring the list up to date (setRunProfilesSnapshot).
 */
export function useWorkspaceDetection() {
  const repoPath = useIDEStore((state) => state.workspace?.path ?? '');

  useEffect(() => {
    if (!repoPath) {
      useIDEStore.getState().setWorkspaces([]);
      return;
    }

    // Clear any prior repo's workspaces immediately so a stale list/selection
    // cannot leak across repo switches. setWorkspaces([]) resets the active id
    // to "project"; detection (and any session restore) repopulate it below.
    useIDEStore.getState().setWorkspaces([]);

    let cancelled = false;
    // The first run-profile snapshot brings the list its profiles belong to. If
    // it is in already, this scan may be the older of the two.
    const fill = (defs: workspace.WorkspaceDef[]) => {
      if (useIDEStore.getState().workspaces.length === 0) {
        useIDEStore.getState().setWorkspaces(defs);
      }
    };
    DetectWorkspaces(repoPath)
      .then((defs) => {
        if (!cancelled) fill(defs ?? []);
      })
      .catch((err) => {
        if (!cancelled) {
          console.error('workspace detection failed:', err);
          fill([]);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [repoPath]);
}
