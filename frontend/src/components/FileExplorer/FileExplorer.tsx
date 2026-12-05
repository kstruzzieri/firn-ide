// src/components/FileExplorer/FileExplorer.tsx
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { defaultRangeExtractor, useVirtualizer } from '@tanstack/react-virtual';
import type { Range } from '@tanstack/react-virtual';
import { Panel, PanelAction } from '../layout';
import { FolderDotIcon, FolderOutlineIcon, MinusIcon } from '../icons';
import {
  useIDEStore,
  useExpandedPaths,
  useSelectedPath,
  useIsRootExpanded,
  useIsLoadingTree,
  useTreeError,
  useActiveFileId,
  useWorkspace,
  useShowHiddenFolders,
} from '../../stores/ideStore';
import { useDirectoryTree as useFetchDirectoryTree } from './useDirectoryTree';
import { useFileTreePresentation } from '../../hooks/useFileTreePresentation';
import { useOpenFolder } from '../../hooks/useOpenFolder';
import { useEnsurePathLoaded } from '../../hooks/useEnsurePathLoaded';
import { useLiveAnnouncement } from '../../hooks/useLiveAnnouncement';
import { TreeRow, ROW_HEIGHT, rowDomId } from './TreeRow';
import { TreeViewToggle } from './TreeViewToggle';
import { WorkspaceTabs } from './WorkspaceTabs';
import { flattenVisibleTree, ROOT_ROW_KEY } from '../../utils/flattenTree';
import type { FlatRow } from '../../utils/flattenTree';
import { useTreeKeyboardNav } from './useTreeKeyboardNav';
import { ensureEditorFileOpen } from '../../utils/editorNavigation';
import { pathUnderRoot, relativePathFromRoot } from '../../utils/workspaceRegions';
import { useGitStatusByPath } from '../../stores/gitStore';
import { normalizeFsPath } from '../../utils/paths';
import { accentVar } from '../../utils/accent';
import { isHiddenFolderName } from '../../utils/hiddenFolders';
import styles from './FileExplorer.module.css';

export function FileExplorer() {
  const workspace = useWorkspace();
  const expandedPaths = useExpandedPaths();
  const selectedPath = useSelectedPath();
  const isRootExpanded = useIsRootExpanded();
  const isLoadingTree = useIsLoadingTree();
  const treeError = useTreeError();
  const activeFileId = useActiveFileId();
  const showHiddenFolders = useShowHiddenFolders();

  const presentation = useFileTreePresentation();
  const {
    mode,
    rootLabel,
    rootPath,
    roots,
    scopedError,
    rootUnreadable,
    getRegionAccent,
    getFileAccent,
    getOwnershipAccent,
    treeAccent,
  } = presentation;
  const gitStatusByPath = useGitStatusByPath();

  const ensurePathLoaded = useEnsurePathLoaded();
  const rootDirty = useIDEStore((state) => state.dirtyPaths.has(rootPath));
  const toggleExpanded = useIDEStore((state) => state.toggleExpanded);
  const toggleRootExpanded = useIDEStore((state) => state.toggleRootExpanded);
  const setSelectedPath = useIDEStore((state) => state.setSelectedPath);
  const toggleLeftPanel = useIDEStore((state) => state.toggleLeftPanel);

  // Generation guard: each new activeFileId gets a unique generation number.
  // If the workspace or activeFileId changes mid-flight, the old async chain sees
  // a stale gen and aborts before writing to the store.
  const revealGenRef = useRef(0);

  // Sync active editor file into the tree selection + sequentially load any
  // unloaded ancestor dirs before expanding them (lazy-load reveal).
  useEffect(() => {
    // Always bump generation so any in-flight reveal from a previous activeFileId
    // or workspace sees a stale gen and aborts.
    const gen = ++revealGenRef.current;

    if (!activeFileId) return;

    // Always sync selection immediately so the tree highlights the file even
    // when it's already visible (matching old synchronous behavior).
    if (activeFileId !== useIDEStore.getState().selectedPath) {
      setSelectedPath(activeFileId);
    }

    const ws = workspace;
    const relPath = ws ? relativePathFromRoot(activeFileId, ws.path) : null;
    if (!ws || !relPath) return;

    const rel = relPath.split('/');
    // A file inside a folder Show hidden folders hides is not revealed (#450).
    if (!showHiddenFolders && rel.slice(0, -1).some(isHiddenFolderName)) return;

    void (async () => {
      const toExpand: string[] = [];
      for (let i = 1; i < rel.length; i++) {
        const cursor = pathUnderRoot(ws.path, rel.slice(0, i).join('/'));
        await ensurePathLoaded(cursor);
        const afterLoad = useIDEStore.getState();
        if (revealGenRef.current !== gen || afterLoad.workspace !== ws) return;
        if (afterLoad.dirtyPaths.has(cursor)) return;
        toExpand.push(cursor);
      }
      const cur = useIDEStore.getState();
      const next = new Set(cur.expandedPaths);
      toExpand.forEach((p) => next.add(p));
      useIDEStore.setState({ expandedPaths: next, selectedPath: activeFileId });
    })();
  }, [activeFileId, ensurePathLoaded, setSelectedPath, workspace, showHiddenFolders]);

  // Workspace-View scoped hydration: when findScopedNode returns null (scopedError),
  // load the relDir chain in the background. If the path exists but was unloaded,
  // mergeChildren will update the tree and scopedError will clear on next render.
  // We track scopeHydrating to show a skeleton while the load is in-flight rather
  // than flashing the error briefly before the node appears.
  const [scopeHydrating, setScopeHydrating] = useState(false);
  // Track which relDir we're hydrating so we don't restart on unrelated re-renders.
  const hydratingForRef = useRef<string | null>(null);
  useEffect(() => {
    if (mode !== 'workspace') {
      setScopeHydrating(false);
      hydratingForRef.current = null;
      return;
    }
    if (!scopedError) {
      // Scope found — reset so next error triggers a fresh hydration.
      setScopeHydrating(false);
      hydratingForRef.current = null;
      return;
    }
    const ws = workspace;
    const active = useIDEStore
      .getState()
      .workspaces.find((w) => w.id === useIDEStore.getState().activeWorkspaceId);
    const relDir = active?.relDir ?? '';
    if (!ws || !relDir) {
      setScopeHydrating(false);
      hydratingForRef.current = null;
      return;
    }
    // Already hydrating this exact relDir — don't restart (avoids loops if the path
    // genuinely doesn't exist and each render re-triggers the effect).
    if (hydratingForRef.current === relDir) return;
    hydratingForRef.current = relDir;
    let cancelled = false;
    setScopeHydrating(true);
    const segments = relDir.split('/');
    void (async () => {
      for (let depth = 0; depth < segments.length; depth++) {
        const cursor = pathUnderRoot(ws.path, segments.slice(0, depth).join('/'));
        await ensurePathLoaded(cursor);
        const state = useIDEStore.getState();
        if (cancelled || state.workspace !== ws) return;
        if (state.dirtyPaths.has(cursor)) {
          setScopeHydrating(false);
          return;
        }
      }
      await ensurePathLoaded(pathUnderRoot(ws.path, relDir));
      if (cancelled || useIDEStore.getState().workspace !== ws) return;
      setScopeHydrating(false);
    })();
    return () => {
      cancelled = true;
      hydratingForRef.current = null;
    };
    // scopedError triggers hydration when scope node is missing; workspace identity
    // invalidates a same-path close/reopen while rootPath handles ordinary switches.
  }, [mode, scopedError, rootPath, ensurePathLoaded, workspace]);

  // Workspace-View root reload: the scope dir is this view's visible root via
  // isRootExpanded, so it need not be in expandedPaths, and a disk reconcile
  // (open, same-path reopen) or a watcher event on a hidden dir only marks it
  // dirty. Nothing else re-reads it, so the explorer reloads its own root. Not
  // gated on isRootExpanded: a collapsed, cached-empty scope renders the empty
  // state, which has no toggle, so an expand could never trigger the read (#256).
  useEffect(() => {
    if (mode !== 'workspace' || scopedError || !rootDirty || !rootPath) return;
    void ensurePathLoaded(rootPath);
  }, [mode, scopedError, rootDirty, rootPath, ensurePathLoaded]);

  const { openFolder } = useOpenFolder();
  const { refetch } = useFetchDirectoryTree();

  const rows = useMemo<FlatRow[]>(
    () =>
      flattenVisibleTree({
        roots,
        expandedPaths,
        selectedPath,
        getRegionAccent,
        getFileAccent,
        getOwnershipAccent,
        rootOwnershipAccent: treeAccent,
        isRootExpanded,
        rootLabel,
        rootPath,
        showHiddenFolders,
      }),
    [
      roots,
      expandedPaths,
      selectedPath,
      getRegionAccent,
      getFileAccent,
      getOwnershipAccent,
      treeAccent,
      isRootExpanded,
      rootLabel,
      rootPath,
      showHiddenFolders,
    ]
  );

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const focusedElementRef = useRef<HTMLElement | null>(null);
  const [focusedKey, setFocusedKey] = useState<string | null>(null);

  // Primitive handlers — single source of truth; used by both TreeRow and actions.
  const handleToggle = useCallback(
    (kind: 'root' | 'entry', path?: string) => {
      if (kind === 'root') {
        const willExpand = !useIDEStore.getState().isRootExpanded;
        toggleRootExpanded();
        if (willExpand) void ensurePathLoaded(rootPath);
        return;
      }
      if (!path) return;
      const willExpand = !useIDEStore.getState().expandedPaths.has(path);
      toggleExpanded(path);
      if (willExpand) void ensurePathLoaded(path);
    },
    [toggleRootExpanded, toggleExpanded, ensurePathLoaded, rootPath]
  );
  const handleSelect = useCallback((path: string) => setSelectedPath(path), [setSelectedPath]);
  const handleOpen = useCallback((path: string) => void ensureEditorFileOpen(path), []);
  const handleHidePanel = useCallback(() => toggleLeftPanel(), [toggleLeftPanel]);

  // Keyboard-nav action adapters — thin wrappers over the primitive handlers above.
  const actions = useMemo(
    () => ({
      toggle: (row: FlatRow) => handleToggle(row.kind, row.entry?.path),
      select: (row: FlatRow) => {
        if (row.entry) handleSelect(row.entry.path);
      },
      open: (row: FlatRow) => {
        if (row.entry && !row.entry.isDir) handleOpen(row.entry.path);
      },
    }),
    [handleToggle, handleSelect, handleOpen]
  );

  const { activeKey, setActiveKey, navigationVersion, onKeyDown } = useTreeKeyboardNav({
    rows,
    actions,
  });
  const activeIndex = rows.findIndex((row) => row.key === activeKey);
  const focusedIndex = rows.findIndex((row) => row.key === focusedKey);
  const rangeExtractor = useCallback(
    (range: Range) => {
      const indexes = new Set(defaultRangeExtractor(range));
      // Keep the entry tab stop mounted even outside the viewport. Retain the
      // old focused row until focus transfers, including a jump to Home/End.
      if (activeIndex >= 0) indexes.add(activeIndex);
      if (focusedIndex >= 0) indexes.add(focusedIndex);
      return [...indexes].sort((a, b) => a - b);
    },
    [activeIndex, focusedIndex]
  );
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 12,
    rangeExtractor,
  });

  useEffect(() => {
    // Focus landing outside the tree cancels removal recovery, including while
    // an error has removed the tree and its own blur handler cannot run.
    const cancelRecovery = (event: FocusEvent) => {
      if (!(event.target instanceof Node) || !scrollRef.current?.contains(event.target)) {
        focusedElementRef.current = null;
      }
    };
    document.addEventListener('focusin', cancelRecovery);
    return () => document.removeEventListener('focusin', cancelRecovery);
  }, []);

  const lastNavigation = useRef({ activeKey, navigationVersion });
  // No dependencies: removal recovery must also run when the tree an error
  // replaced comes back with the same rows (#522).
  useLayoutEffect(() => {
    const last = lastNavigation.current;
    lastNavigation.current = { activeKey, navigationVersion };
    const tree = scrollRef.current;
    if (!tree || activeKey === null) return;
    const focusedElement = focusedElementRef.current;
    if (
      document.activeElement === document.body &&
      focusedElement !== null &&
      !focusedElement.isConnected
    ) {
      // A removed focused row, or a tree an error replaced, drops browser focus
      // to the page. Carry it once to the active row, which stands nearest the
      // removed one, and leave the viewport where it is (#521): the virtualizer
      // restores a replaced tree's scroll, and the next arrow key scrolls the
      // row into view. Focusing the row records it again.
      focusedElementRef.current = null;
      document.getElementById(rowDomId(activeKey))?.focus({ preventScroll: true });
      return;
    }
    // A refresh can shift the active row's index, or remove it so the active
    // key falls back to a neighbour, without moving focus or the viewport.
    const navigated =
      last.navigationVersion !== navigationVersion ||
      (last.activeKey !== activeKey && rows.some((row) => row.key === last.activeKey));
    // Editor-driven reveals update the entry tab stop without taking focus
    // from the editor or controls used to switch workspaces.
    if (!navigated || !tree.contains(document.activeElement)) return;
    virtualizer.scrollToIndex(activeIndex, { align: 'auto' });
    document.getElementById(rowDomId(activeKey))?.focus({ preventScroll: true });
  });

  const handleActivate = useCallback(
    (kind: 'root' | 'entry', path?: string) => {
      const key = kind === 'root' ? ROOT_ROW_KEY : path;
      if (!key) return;
      setActiveKey(key);
      setFocusedKey(key);
      const element = document.getElementById(rowDomId(key));
      focusedElementRef.current = element;
      element?.focus({ preventScroll: true });
    },
    [setActiveKey]
  );

  // Active-file reveal: once ancestors are expanded and rows recomputed, scroll
  // the selected row into view and make it the keyboard entry row.
  // lastRevealed guards against re-running when expandedPaths changes (which
  // rebuilds `rows`) but selectedPath has not changed.
  const lastRevealed = useRef<string | null>(null);
  useEffect(() => {
    if (!selectedPath) return;
    const idx = rows.findIndex((r) => r.kind === 'entry' && r.entry!.path === selectedPath);
    if (idx < 0) {
      // Selected row is not currently visible (an ancestor was collapsed). Clear
      // the guard so the row re-reveals if it reappears, even if selectedPath is
      // unchanged.
      lastRevealed.current = null;
      return;
    }
    if (selectedPath === lastRevealed.current) return;
    lastRevealed.current = selectedPath;
    setActiveKey(rows[idx].key);
    virtualizer.scrollToIndex(idx, { align: 'auto' });
  }, [selectedPath, rows, virtualizer, setActiveKey]);

  // Only show the scoped error when the higher-priority content states are clear.
  const scopedErrorShown =
    !isLoadingTree && !treeError && workspace && !scopeHydrating && scopedError;
  // Hydration clears the first transient error; only publish its settled result.
  const scopedErrorAnnouncement = useMemo(
    () => ({ text: scopedErrorShown ? 'Workspace folder not found' : '' }),
    [scopedErrorShown]
  );
  const liveScopedError = useLiveAnnouncement(scopedErrorAnnouncement);

  const renderContent = () => {
    if (isLoadingTree) return <FileExplorerSkeleton />;
    if (treeError) return <FileExplorerError message={treeError} onRetry={refetch} />;
    if (!workspace) {
      return <FileExplorerEmpty message="Open a folder to get started" onOpenFolder={openFolder} />;
    }
    if (scopeHydrating) return <FileExplorerSkeleton />;
    if (scopedError) return null;
    if (roots.length === 0 && !rootUnreadable) {
      return <FileExplorerEmpty message="No files in workspace" onOpenFolder={openFolder} />;
    }

    const virtualItems = virtualizer.getVirtualItems();
    return (
      <div
        ref={scrollRef}
        className={`${styles.scrollArea}${treeAccent ? ` ${styles.workspaceTree}` : ''}`}
        role="tree"
        aria-label="File explorer"
        // Not a Tab stop: the active row is. A press on the scrollbar sends no
        // click, so it needs somewhere to land other than the page.
        tabIndex={-1}
        onFocus={(event) => {
          // Removal recovery covers the tree itself, as it does a focused row.
          if (event.target === event.currentTarget) focusedElementRef.current = event.currentTarget;
        }}
        onKeyDown={onKeyDown}
        onClick={(event) => {
          // The rows hold the tree's focus, so a click on its blank space hands
          // focus to the active row.
          if (event.target === event.currentTarget && activeKey !== null) {
            document.getElementById(rowDomId(activeKey))?.focus({ preventScroll: true });
          }
        }}
        onBlurCapture={(event) => {
          // Intentionally leaving the tree cancels removal recovery. DOM
          // removal itself does not dispatch blur for the disconnected row.
          if (!event.currentTarget.contains(event.relatedTarget) && event.target.isConnected) {
            focusedElementRef.current = null;
          }
        }}
        style={
          treeAccent
            ? ({ '--tree-accent': accentVar(treeAccent) } as React.CSSProperties)
            : undefined
        }
      >
        <div
          role="presentation"
          style={{ height: `${virtualizer.getTotalSize()}px`, position: 'relative' }}
        >
          {virtualItems.map((vi) => {
            const row = rows[vi.index];
            const unreadable =
              row.kind === 'root' ? rootUnreadable : Boolean(row.entry?.unreadable);
            return (
              <div
                key={row.key}
                role="presentation"
                style={{
                  position: 'absolute',
                  top: 0,
                  left: 0,
                  width: '100%',
                  height: `${ROW_HEIGHT}px`,
                  transform: `translateY(${vi.start}px)`,
                }}
              >
                <TreeRow
                  kind={row.kind}
                  path={row.entry?.path}
                  name={row.name}
                  depth={row.depth}
                  level={row.level}
                  isDir={row.isDir}
                  isExpanded={row.isExpanded}
                  isSelected={row.isSelected}
                  regionAccent={row.regionAccent}
                  fileAccent={row.fileAccent}
                  ownershipAccent={row.ownershipAccent}
                  setSize={row.setSize}
                  posInSet={row.posInSet}
                  rootPath={row.rootPath}
                  rowId={rowDomId(row.key)}
                  isActive={row.key === activeKey}
                  canExpand={row.canExpand || Boolean(row.entry?.isDir && unreadable)}
                  unreadable={unreadable}
                  gitStatus={
                    row.entry ? gitStatusByPath[normalizeFsPath(row.entry.path)] : undefined
                  }
                  onToggle={handleToggle}
                  onActivate={handleActivate}
                  onSelect={handleSelect}
                  onOpen={handleOpen}
                />
              </div>
            );
          })}
        </div>
      </div>
    );
  };

  return (
    <Panel
      title="Explorer"
      icon={<FolderOutlineIcon />}
      panelKey="files"
      toolbar={
        <span className={styles.headerControls}>
          <TreeViewToggle />
          <HiddenFoldersToggle />
        </span>
      }
      actions={
        <PanelAction
          icon={<MinusIcon />}
          title="Hide Panel"
          ariaLabel="Hide Panel"
          onClick={handleHidePanel}
        />
      }
    >
      <div className={styles.explorerBody}>
        {mode === 'workspace' && <WorkspaceTabs />}
        <div className={styles.tree}>
          {/* Keep one status node mounted before hydration settles. The visible
              notice is its content, with no separate hidden copy. */}
          <div className={styles.scopedErrorStatus} role="status">
            {liveScopedError && (
              <div className={styles.scopedError}>
                <p>{liveScopedError}</p>
              </div>
            )}
          </div>
          {renderContent()}
        </div>
      </div>
    </Panel>
  );
}

/**
 * Show hidden folders (#450): on by default, for every project. Off, the tree
 * and search leave out dot-folders such as .github; the stored tree keeps them.
 */
function HiddenFoldersToggle() {
  const show = useShowHiddenFolders();
  const setShowHiddenFolders = useIDEStore((state) => state.setShowHiddenFolders);
  return (
    <button
      type="button"
      className={styles.hiddenToggle}
      aria-label="Show hidden folders"
      aria-pressed={show}
      title="Show hidden folders"
      onClick={() => setShowHiddenFolders(!show)}
    >
      <FolderDotIcon aria-hidden="true" />
    </button>
  );
}

const SKELETON_WIDTHS = [75, 60, 85, 70, 90];

function FileExplorerSkeleton() {
  return (
    <div className={styles.skeleton} role="status" aria-busy="true" aria-label="Loading file tree">
      {SKELETON_WIDTHS.map((width, i) => (
        <div key={i} className={styles.skeletonItem} style={{ width: `${width}%` }} />
      ))}
    </div>
  );
}

interface FileExplorerEmptyProps {
  message: string;
  onOpenFolder?: () => void;
}

function FileExplorerEmpty({ message, onOpenFolder }: FileExplorerEmptyProps) {
  return (
    <div className={styles.empty}>
      <p>{message}</p>
      <button type="button" className={styles.openButton} onClick={onOpenFolder}>
        Open Folder
      </button>
    </div>
  );
}

interface FileExplorerErrorProps {
  message: string;
  onRetry: () => void;
}

function FileExplorerError({ message, onRetry }: FileExplorerErrorProps) {
  return (
    <div className={styles.error}>
      <p>{message}</p>
      <button type="button" className={styles.retryButton} onClick={onRetry}>
        Retry
      </button>
    </div>
  );
}
