/**
 * Editor Component
 *
 * The main editor panel with tab bar and CodeMirror integration.
 * Manages open files, tab switching, and editor state.
 */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useInsertionEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import styles from './Editor.module.css';
import {
  useOpenFiles,
  useActiveFile,
  useIDEStore,
  useRecentWorkspaces,
  useWorkspace,
  useWorkspaces,
  type EditorScrollPlace,
} from '../../stores/ideStore';
import { FileIcon } from '../FileExplorer/FileIcon';
import { ChevronRightIcon, FolderOutlineIcon, GitBranchIcon, SettingsIcon } from '../icons';
import { GolemConfigWorkspace } from '../GolemConfig/GolemConfigWorkspace';
import { confirmConfigClose, hasUnsavedConfigWork } from '../GolemConfig/configCloseGuard';
import { useGolemStore } from '../../stores/golemStore';
import { formatShortcut, isMac } from '../../utils/platform';
import { openWorkspaceByPath, shortenPath } from '../../utils/workspace';
import { focusConfigTab, focusEditorSurface } from '../../utils/editorSurface';
import {
  beginEditorIntent,
  currentEditorTicket,
  recordFilePick,
  takeBackgroundActivation,
} from '../../utils/editorIntent';
import { CodeMirrorEditor, type EditorFocusRequest } from './CodeMirrorEditor';
import { LSPSetupCard } from './LSPSetupCard';
import { findServerStatusForFile, useLSPStore } from '../../stores/lspStore';
import { lspFamilyForFile } from '../../utils/lspLanguageId';
import { GitDiffView } from './GitDiffView';
import { MergeResolutionView } from './MergeResolutionView';
import { useGitStore } from '../../stores/gitStore';
import { useGitBaseline } from '../../hooks/useGitBaseline';
import { useLiveAnnouncement } from '../../hooks/useLiveAnnouncement';
import { getLanguageName } from './codemirror';
import { createWorkspacePathResolver } from '../../utils/workspaceRegions';
import { accentVar } from '../../utils/accent';
import type { workspace as workspaceModels } from '../../wails/bindings';
import firnLogo from '../../assets/branding/banner-transparent.svg';

export function Editor({ filesVisible = true }: { filesVisible?: boolean }) {
  const openFiles = useOpenFiles();
  const activeFile = useActiveFile();
  const workspace = useWorkspace();
  const workspaces = useWorkspaces();
  const recentWorkspaces = useRecentWorkspaces();
  const resolveWorkspace = useMemo(
    () => createWorkspacePathResolver(workspace?.path ?? '', workspaces),
    [workspace?.path, workspaces]
  );
  const diffSession = useGitStore((state) => state.diffSession);
  const diffFocused = useGitStore((state) => state.diffFocused);
  const mergeSession = useGitStore((state) => state.mergeSession);
  const mergeFocused = useGitStore((state) => state.mergeFocused);
  const mergeAdvancePending = useGitStore((state) => state.mergeAdvancePending);
  // The store owns the queue, so it owns the hand-off text too; this component
  // only keeps the live region mounted outside the conditional merge view, so a
  // next surface that mounts late cannot swallow the announcement.
  const queueAnnouncement = useGitStore((state) => state.mergeQueueAnnouncement);
  // The one app-global configuration tab (#263 spec §3.1). It is an explicit
  // fourth editor surface beside file/diff/merge — not an EditorFile, not a
  // virtual-document registry — so the store carries nothing but its open and
  // focus flags.
  const configTabOpen = useGolemStore((state) => state.configTabOpen);
  const configTabFocused = useGolemStore((state) => state.configTabFocused);
  const gitBaseline = useGitBaseline(activeFile?.path);
  const setActiveFile = useIDEStore((state) => state.setActiveFile);
  const closeFile = useIDEStore((state) => state.closeFile);
  const updateFileContent = useIDEStore((state) => state.updateFileContent);
  const setCursorPosition = useIDEStore((state) => state.setCursorPosition);
  const setFileCursorPosition = useIDEStore((state) => state.setFileCursorPosition);
  const setScrollPosition = useIDEStore((state) => state.setScrollPosition);
  const tabRevealNonce = useIDEStore((state) => state.editorTabRevealNonce);
  const editorRef = useRef<HTMLDivElement>(null);
  // State, not a ref: the strip mounts and unmounts with the welcome screen,
  // and its overflow tracking has to follow the element that is actually there.
  const [tabBar, setTabBar] = useState<HTMLDivElement | null>(null);
  const tabOverflow = useTabStripOverflow(tabBar);
  // A press on the strip focuses its target too, and revealing on that focus
  // would scroll the target out from under the pointer before mouseup, so the
  // click (a close, say) would miss it. The focus is mousedown's own default
  // action, in the same task, so the flag lasts one task and cannot stick when
  // a context menu or a drag swallows the mouseup. mousedown, not pointerdown:
  // a tap's compatibility mousedown, which is what focuses, comes after its
  // pointerup.
  const tabPressRef = useRef(false);
  // The intent ticket when a close asked for focus back, or null. The restore
  // runs a moment later and yields if the user acted in between (#772).
  const restoreFocusAfterCloseRef = useRef<number | null>(null);
  const [mergeFinalizing, setMergeFinalizing] = useState(false);
  // The Finish click's ticket while its write and stage run. The session ends
  // only after them, so a tab the user clicked meanwhile is newer than the
  // close, not the close itself (#772).
  const finalizeTicketRef = useRef<number | null>(null);
  const handleFinalizingChange = useCallback((finalizing: boolean) => {
    setMergeFinalizing(finalizing);
    if (finalizing) {
      // The flag goes up just before the store call that takes the click's
      // ticket, synchronously before its first await; read it after that call.
      queueMicrotask(() => {
        finalizeTicketRef.current = currentEditorTicket();
      });
    } else if (useGitStore.getState().mergeSession) {
      // Refused, failed, or handed off to the next queued file: no close.
      finalizeTicketRef.current = null;
    }
  }, []);
  // State, not a ref: StrictMode replays an editor's mount effects, and the
  // replay must see the request too. The editor hands it back once handled.
  const [fileFocusRequest, setFileFocusRequest] = useState<EditorFocusRequest | null>(null);
  const finishFileFocusRequest = useCallback((request: EditorFocusRequest) => {
    setFileFocusRequest((current) => (current === request ? null : current));
  }, []);

  // Handle content changes from the editor
  const handleContentChange = useCallback(
    (fileId: string, content: string) => {
      updateFileContent(fileId, content);
    },
    [updateFileContent]
  );

  // Suppress the webview's native Cmd+F / Ctrl+F find dialog whenever nothing
  // else claimed the shortcut. When an editor is focused, CodeMirror handles
  // Mod-f and calls preventDefault before this window-level listener runs, so
  // the guard below leaves it alone. Without this, focusing the file tree or
  // welcome screen and pressing Cmd+F surfaces a browser find bar that cannot
  // search workspace files (WebView2 ships one built in). Cmd+Shift+F is left
  // untouched because it is reserved for the project Search panel.
  useEffect(() => {
    const handleNativeFindSuppression = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (event.shiftKey || event.altKey) return;
      // Ctrl+Cmd+F is the macOS toggle-fullscreen shortcut; never swallow it.
      if (isMac() && event.ctrlKey) return;

      const key = event.key.toLowerCase();
      if (key !== 'f') return;

      const usesPlatformModifier = isMac() ? event.metaKey : event.ctrlKey;
      if (!usesPlatformModifier) return;

      // Suppress only the native find UI; do not navigate or mutate anything.
      event.preventDefault();
    };

    window.addEventListener('keydown', handleNativeFindSuppression);
    return () => window.removeEventListener('keydown', handleNativeFindSuppression);
  }, []);

  // Opening or switching to a real file supersedes the diff preview: the diff
  // is a transient tab, so yield focus to the file the user just opened
  // (e.g. a double-click in the file tree). Only react to an actual change of
  // the active file, not the initial mount, so a diff opened while a file
  // happens to be active isn't immediately dismissed. Opening a diff never
  // changes the active file id, so this doesn't fight the diff on open.
  const activeFileId = activeFile?.id;
  const prevActiveFileIdRef = useRef(activeFileId);
  useEffect(() => {
    if (prevActiveFileIdRef.current === activeFileId) return;
    prevActiveFileIdRef.current = activeFileId;
    // A restore's activation made after any user action since the restore
    // began leaves whatever surface is in front where it is (#772).
    const background = takeBackgroundActivation(activeFileId);
    if (activeFileId && !background) {
      // Passive: this mirrors an activation someone else already performed (and
      // already revealed for, when it was an intent). Revealing here would also
      // fire for a workspace restore's reopened tabs.
      focusEditorSurface('file', { reveal: false });
    }
    return undefined;
  }, [activeFileId]);

  // A diff or merge opened from elsewhere (the Git panel, a conflict queue)
  // takes editor focus in the git store directly, so watch that rising edge and
  // retire the configuration tab's focus with it. Tab clicks re-assert focus on
  // an already-focused surface, which is no edge at all, so they clear the flag
  // themselves through focusEditorSurface.
  const otherFocusRef = useRef({ diff: diffFocused, merge: mergeFocused });
  useEffect(() => {
    const previous = otherFocusRef.current;
    // Per surface, not on the disjunction: focus moving straight from the diff
    // to the merge leaves the disjunction flat and would look like no change.
    if ((diffFocused && !previous.diff) || (mergeFocused && !previous.merge)) {
      useGolemStore.getState().setConfigTabFocused(false);
    }
    otherFocusRef.current = { diff: diffFocused, merge: mergeFocused };
  }, [diffFocused, mergeFocused]);

  // Precedence: the configuration tab wins while it is the focused surface, and
  // also when nothing else is left to show — the same rule the diff tab follows
  // so the panel never renders blank.
  const showConfig =
    configTabOpen && (configTabFocused || (!activeFile && !diffSession && !mergeSession));
  // Show the diff when it's focused, or when there's simply no file to show
  // instead (e.g. the file opened from a diff was closed, leaving only the
  // diff tab) — otherwise the panel would render blank.
  const showDiff = !showConfig && !!diffSession && (diffFocused || (!activeFile && !mergeSession));
  const showMerge = !showConfig && !!mergeSession && !showDiff && (mergeFocused || !activeFile);
  const showFile = !showDiff && !showMerge && !showConfig;
  const shownFileId = showFile && filesVisible ? (activeFile?.id ?? null) : null;
  const shownFileIdRef = useRef(shownFileId);
  // Child layout effects can report a jump before the parent layout effect runs.
  useInsertionEffect(() => {
    shownFileIdRef.current = shownFileId;
  }, [shownFileId]);

  // Mount each file in the same commit that first shows it. Keep existing
  // pane order stable so React never moves a mounted DOM subtree (which
  // resets its scroller's offsets in WebKit and Chromium), and forget closed tabs.
  const [visitedIds, setVisitedIds] = useState<string[]>(() => (shownFileId ? [shownFileId] : []));
  const filesById = useMemo(() => new Map(openFiles.map((file) => [file.id, file])), [openFiles]);
  const visitedFiles = visitedIds
    .map((id) => filesById.get(id))
    .filter((file) => file !== undefined);
  const addId =
    shownFileId && filesById.has(shownFileId) && !visitedIds.includes(shownFileId)
      ? shownFileId
      : null;
  if (addId || visitedFiles.length !== visitedIds.length) {
    const retained = visitedFiles.map((file) => file.id);
    if (addId) retained.push(addId);
    setVisitedIds(retained);
  }

  // A hidden view can still report a cursor when its document changes.
  const handleCursorChange = useCallback(
    (fileId: string, line: number, column: number) => {
      setFileCursorPosition(fileId, { line, column });
      if (fileId === shownFileIdRef.current) setCursorPosition({ line, column });
    },
    [setCursorPosition, setFileCursorPosition]
  );
  const handleScrollChange = useCallback(
    (fileId: string, place: EditorScrollPlace) => setScrollPosition(fileId, place),
    [setScrollPosition]
  );
  const filesVisibleRef = useRef(filesVisible);
  useLayoutEffect(() => {
    filesVisibleRef.current = filesVisible;
  }, [filesVisible]);

  const handleFocusLost = useCallback(() => {
    const ticket = currentEditorTicket();
    // Let a tab click, jump, close or another control claim focus first.
    window.setTimeout(() => {
      if (
        !editorRef.current ||
        ticket !== currentEditorTicket() ||
        restoreFocusAfterCloseRef.current !== null
      )
        return;
      if (document.activeElement && document.activeElement !== document.body) return;
      const target = filesVisibleRef.current
        ? editorRef.current.querySelector<HTMLElement>('#editor-tabpanel')
        : document.querySelector<HTMLElement>('button[data-panel="files"]');
      target?.focus();
    }, 0);
  }, []);

  const selectedTabId = showConfig
    ? 'tab-golem-config'
    : showMerge
      ? 'tab-merge-resolution'
      : showDiff
        ? 'tab-git-diff'
        : activeFile
          ? editorTabId(activeFile.id)
          : undefined;
  const diffOwner = diffSession ? resolveWorkspace(diffSession.absPath) : null;
  const mergeOwner = mergeSession ? resolveWorkspace(mergeSession.absPath) : null;

  // It describes the merge surface, so picking another tab before it is read
  // out drops it (#772).
  const queueText = showMerge && !mergeAdvancePending ? queueAnnouncement : '';
  const queueAnnouncementRequest = useMemo(() => ({ text: queueText }), [queueText]);
  // The next merge view owns Result focus; publish after its focus change settles.
  const publishedQueueAnnouncement = useLiveAnnouncement(queueAnnouncementRequest, true);
  // Each hand-off is read once: leaving its merge surface spends it, read or
  // not, so picking that tab again does not read it a second time (#772).
  useEffect(() => {
    if (queueAnnouncement && !showMerge && !mergeAdvancePending) {
      useGitStore.setState({ mergeQueueAnnouncement: '' });
    }
  }, [queueAnnouncement, showMerge, mergeAdvancePending]);

  // Any close of the merge surface — Escape, the tab X, the resolved-outside
  // notice, or a confirmed discard — ends with the session becoming null. One
  // effect observing that transition restores focus for all of them. A queue
  // hand-off also passes through null, so it is excluded: focus would bounce
  // out of the merge surface and back for every file in the queue.
  const hadMergeSessionRef = useRef(mergeSession !== null);
  useEffect(() => {
    const had = hadMergeSessionRef.current;
    if (mergeSession !== null) {
      hadMergeSessionRef.current = true;
    } else if (!mergeAdvancePending) {
      hadMergeSessionRef.current = false;
    }
    if (had && mergeSession === null && !mergeAdvancePending) {
      restoreFocusAfterCloseRef.current = finalizeTicketRef.current ?? currentEditorTicket();
      finalizeTicketRef.current = null;
    }
  }, [mergeSession, mergeAdvancePending]);

  useEffect(() => {
    if (restoreFocusAfterCloseRef.current === null) return undefined;

    // Closing an active file can also update diff focus in a following effect.
    // Wait for that state to settle, then focus the final selected tab or the
    // main landmark when the tablist became empty.
    const timeout = window.setTimeout(() => {
      const closeTicket = restoreFocusAfterCloseRef.current;
      restoreFocusAfterCloseRef.current = null;
      if (closeTicket !== currentEditorTicket()) return;
      // Moving to another control while Finish stages takes no editor ticket.
      // Restore only focus lost when the closing surface was removed.
      const active = document.activeElement;
      if (active && active !== document.body) return;
      const selectedTab = editorRef.current?.querySelector<HTMLElement>(
        '[role="tab"][aria-selected="true"]'
      );
      const fallback = document.getElementById('main-content') ?? editorRef.current;
      (selectedTab ?? fallback)?.focus();
    }, 0);

    return () => window.clearTimeout(timeout);
  }, [
    activeFileId,
    configTabOpen,
    diffFocused,
    diffSession,
    mergeAdvancePending,
    mergeSession,
    openFiles,
  ]);

  // Re-fetch the diff each time it becomes visible so it reflects edits made in
  // the editor while it was in the background (the working-tree side re-reads
  // the live buffer).
  const prevShowDiffRef = useRef(showDiff);
  useEffect(() => {
    if (showDiff && !prevShowDiffRef.current) {
      void useGitStore.getState().refreshOpenDiff();
    }
    prevShowDiffRef.current = showDiff;
  }, [showDiff]);

  // #309, generalized by #406: the strip scrolls, so the selected tab of any
  // kind is brought into view whenever the selection changes (a close, a diff
  // opened from the Git panel) and on every activation intent, which bumps the
  // nonce even when it re-selects the tab already selected. A merge queue
  // handing off to its next file selects whatever tab is left for a moment;
  // following it would swing the strip away and back for every queued file.
  useEffect(() => {
    if (!tabBar || !selectedTabId || mergeAdvancePending) return;
    // The tab's whole box, not just its role="tab" target, so its close button
    // comes into view too.
    const tab = document.getElementById(selectedTabId)?.parentElement;
    if (tab) revealTab(tabBar, tab);
  }, [tabBar, selectedTabId, tabRevealNonce, mergeAdvancePending]);

  // A page is the strip less the two controls overlaying its edges, so what sat
  // under the control clicked ends up just inside the control opposite.
  const scrollTabs = (event: ReactMouseEvent<HTMLButtonElement>, direction: -1 | 1) => {
    if (!tabBar) return;
    const control = event.currentTarget.offsetWidth;
    tabBar.scrollBy({ left: direction * Math.max(tabBar.clientWidth - 2 * control, control) });
  };

  // The one choke point for closing the configuration surface, so the §4.6a
  // prompt cannot be routed around. A dirty surface is revealed first: the
  // dialog it raises lives inside that pane, and a hidden pane cannot show one.
  const closeConfigTab = () => {
    // Closing it while in front changes what is shown (#772).
    if (showConfig) beginEditorIntent();
    if (hasUnsavedConfigWork()) focusConfigTab();
    void confirmConfigClose('close').then((proceed) => {
      if (!proceed) return;
      restoreFocusAfterCloseRef.current = currentEditorTicket();
      useGolemStore.getState().closeConfigTab();
    });
  };

  // Picking a diff or merge tab is the user's newest action: a file open still
  // reading must not land in front of it (#772).
  const pickGitSurface = (surface: 'diff' | 'merge') => {
    beginEditorIntent();
    focusEditorSurface(surface);
  };

  // The first child of the editor root in both returns below, so the welcome
  // screen between two queued conflicted files keeps it the same element: a
  // region mounted together with its text reaches VoiceOver as created, not
  // changed, and is not spoken.
  const queueAnnouncer = (
    <div
      key="merge-queue-announcement"
      data-testid="merge-queue-announcement"
      role="status"
      aria-live="polite"
      className={styles.srOnly}
    >
      {publishedQueueAnnouncement}
    </div>
  );

  // Keep one live region across the welcome screen and every file switch.
  const family = shownFileId && activeFile ? lspFamilyForFile(activeFile.name) : '';
  const setupStatus = useLSPStore((state) =>
    shownFileId && family
      ? findServerStatusForFile(state.serverStatuses, shownFileId, family)
      : undefined
  );
  const setupCard = (
    <LSPSetupCard
      key="lsp-setup-card"
      status={setupStatus}
      workspacePath={setupStatus?.workspace ?? ''}
    />
  );

  // Welcome screen when no editor surface at all is open
  if (openFiles.length === 0 && !diffSession && !mergeSession && !configTabOpen) {
    // Filter out the currently open workspace from recent list
    const recentProjects = recentWorkspaces.filter((w) => w.path !== workspace?.path);

    return (
      <div ref={editorRef} className={styles.editor} tabIndex={-1}>
        {queueAnnouncer}
        {setupCard}
        <div className={styles.welcome}>
          <img src={firnLogo} alt="Firn IDE" className={styles.welcomeLogo} />
          <div className={styles.shortcuts}>
            <div className={styles.shortcutItem}>
              <span className={styles.shortcutLabel}>Open Folder</span>
              <kbd>{formatShortcut('\u2318O')}</kbd>
            </div>
            <div className={styles.shortcutItem}>
              <span className={styles.shortcutLabel}>Command Palette</span>
              <kbd>{formatShortcut('\u2318\u21e7P')}</kbd>
            </div>
            <div className={styles.shortcutItem}>
              <span className={styles.shortcutLabel}>Search in Workspace</span>
              <kbd>{formatShortcut('\u2318\u21e7F')}</kbd>
            </div>
          </div>
          {recentProjects.length > 0 && (
            <div className={styles.recentProjects}>
              <h3 className={styles.recentTitle}>Recent Projects</h3>
              <ul className={styles.recentList}>
                {recentProjects.map((project) => (
                  <li key={project.path}>
                    <button
                      type="button"
                      className={styles.recentItem}
                      onClick={() => openWorkspaceByPath(project.path)}
                      title={project.path}
                    >
                      <FolderOutlineIcon className={styles.recentIcon} aria-hidden="true" />
                      <div className={styles.recentItemText}>
                        <span className={styles.recentName}>{project.name}</span>
                        <span className={styles.recentPath}>{shortenPath(project.path)}</span>
                      </div>
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <div ref={editorRef} className={styles.editor} tabIndex={-1}>
      {queueAnnouncer}
      {setupCard}
      {/* Tab bar */}
      <div className={styles.tabStrip}>
        <div
          ref={setTabBar}
          className={styles.tabBar}
          role="tablist"
          aria-label="Open editors"
          onMouseDown={() => {
            tabPressRef.current = true;
            window.setTimeout(() => {
              tabPressRef.current = false;
            });
          }}
          onFocus={(event) => {
            // Focus lands on a tab's target (arrow keys, a restore after a
            // close) or its close button (Tab); reveal the tab holding it. A
            // pressed tab is revealed by its click's activation instead.
            if (tabPressRef.current) return;
            const tab = event.target.parentElement;
            if (tab) revealTab(event.currentTarget, tab);
          }}
        >
          <div className={styles.tabRow}>
            {openFiles.map((file, index) => {
              // A focused diff tab owns the active state, so the file tab it was
              // opened from doesn't also read as active.
              const isActive = file.id === activeFile?.id && showFile;
              // With no tab selected (a workspace restore still reading files,
              // #772) the first tab is the strip's tab stop.
              const isTabStop = isActive || (!selectedTabId && index === 0);
              const languageName = getLanguageName(file.name);
              const owner = resolveWorkspace(file.path);

              // The pick takes a ticket, so an open still reading its file
              // lands behind this tab, and a restore keeps it (#772).
              const activateFileTab = () => {
                const intent = beginEditorIntent();
                recordFilePick(intent, file.id);
                focusEditorSurface('file');
                setActiveFile(file.id);
                return intent;
              };

              return (
                <div
                  key={file.id}
                  className={`${styles.tab} ${owner ? styles.workspaceTab : ''} ${isActive ? styles.active : ''}`}
                  style={tabAccentStyle(owner)}
                  title={`${file.path}\n${languageName}`}
                  onClick={() => {
                    const intent = activateFileTab();
                    setFileFocusRequest({ fileId: file.id, intent });
                  }}
                >
                  <div
                    id={editorTabId(file.id)}
                    className={styles.tabTarget}
                    role="tab"
                    tabIndex={isTabStop ? 0 : -1}
                    aria-selected={isActive}
                    aria-controls="editor-tabpanel"
                    onKeyDown={(event) => handleTabKeyDown(event, activateFileTab)}
                  >
                    <FileIcon name={file.name} isDir={false} className={styles.tabIcon} />
                    <span className={styles.tabName}>{file.name}</span>
                    {file.isModified && (
                      <span className={styles.tabDot} role="img" aria-label="Modified" />
                    )}
                  </div>
                  <button
                    className={styles.tabClose}
                    onClick={(e) => {
                      e.stopPropagation();
                      // Closing the tab in front picks the next one, and
                      // closing the active file behind a diff, merge or
                      // configuration tab puts the next file in front of it.
                      // Closing any other tab, or the last file behind one,
                      // changes nothing the user sees.
                      if (isActive || (file.id === activeFileId && openFiles.length > 1)) {
                        beginEditorIntent();
                      }
                      restoreFocusAfterCloseRef.current = currentEditorTicket();
                      closeFile(file.id);
                    }}
                    aria-label={`Close ${file.name}`}
                    type="button"
                  >
                    <CloseIcon />
                  </button>
                </div>
              );
            })}
            {diffSession && (
              <div
                className={`${styles.tab} ${diffOwner ? styles.workspaceTab : ''} ${showDiff ? styles.active : ''}`}
                style={tabAccentStyle(diffOwner)}
                title={`${diffSession.path}\n${diffSession.left.label} ↔ ${diffSession.right.label}`}
                onClick={() => pickGitSurface('diff')}
              >
                <div
                  id="tab-git-diff"
                  className={styles.tabTarget}
                  role="tab"
                  tabIndex={showDiff ? 0 : -1}
                  aria-selected={showDiff}
                  aria-controls="editor-tabpanel"
                  onKeyDown={(event) => handleTabKeyDown(event, () => pickGitSurface('diff'))}
                >
                  <GitBranchIcon className={styles.tabIcon} aria-hidden="true" />
                  <span className={styles.tabName}>{diffTabName(diffSession.path)} (diff)</span>
                </div>
                <button
                  className={styles.tabClose}
                  onClick={(e) => {
                    e.stopPropagation();
                    // As with a file tab: only closing it in front is an intent.
                    if (showDiff) beginEditorIntent();
                    restoreFocusAfterCloseRef.current = currentEditorTicket();
                    useGitStore.getState().closeDiff();
                  }}
                  aria-label="Close diff"
                  type="button"
                >
                  <CloseIcon />
                </button>
              </div>
            )}
            {mergeSession && (
              <div
                className={`${styles.tab} ${mergeOwner ? styles.workspaceTab : ''} ${showMerge ? styles.active : ''}`}
                style={tabAccentStyle(mergeOwner)}
                title={mergeSession.path}
                onClick={() => pickGitSurface('merge')}
              >
                <div
                  id="tab-merge-resolution"
                  className={styles.tabTarget}
                  role="tab"
                  tabIndex={showMerge ? 0 : -1}
                  aria-selected={showMerge}
                  aria-controls="editor-tabpanel"
                  onKeyDown={(event) => handleTabKeyDown(event, () => pickGitSurface('merge'))}
                >
                  <GitBranchIcon className={styles.tabIcon} aria-hidden="true" />
                  <span className={styles.tabName}>{diffTabName(mergeSession.path)} (merge)</span>
                </div>
                <button
                  className={styles.tabClose}
                  onClick={(event) => {
                    event.stopPropagation();
                    if (mergeFinalizing) return;
                    // Same guard as Escape and the resolved-outside notice: a
                    // touched session gets the discard confirmation, and focus
                    // restoration is handled by the close effect below rather than
                    // by this handler, which view-originated closes never reach.
                    // Asking to close it in front is an intent even if a discard
                    // prompt follows (#772).
                    if (showMerge) beginEditorIntent();
                    useGitStore.getState().requestMergeClose();
                  }}
                  aria-label="Close merge resolution"
                  type="button"
                  disabled={mergeFinalizing}
                >
                  <CloseIcon />
                </button>
              </div>
            )}
            {configTabOpen && (
              <div
                className={`${styles.tab} ${showConfig ? styles.active : ''}`}
                title={'Golem Configuration\nApplies to every workspace'}
                onClick={focusConfigTab}
              >
                <div
                  id="tab-golem-config"
                  className={styles.tabTarget}
                  role="tab"
                  tabIndex={showConfig ? 0 : -1}
                  aria-selected={showConfig}
                  aria-controls="editor-tabpanel"
                  onKeyDown={(event) => handleTabKeyDown(event, focusConfigTab)}
                >
                  <SettingsIcon className={styles.tabIcon} aria-hidden="true" />
                  <span className={styles.tabName}>Golem Configuration</span>
                </div>
                <button
                  className={styles.tabClose}
                  onClick={(event) => {
                    event.stopPropagation();
                    closeConfigTab();
                  }}
                  aria-label="Close Golem Configuration"
                  type="button"
                >
                  <CloseIcon />
                </button>
              </div>
            )}
          </div>
        </div>
        {/* Mouse-only edge controls (#406): keyboard reach stays the tablist's
          arrow keys, so they are no tab stops, and a press keeps focus where it
          was rather than on a control that vanishes once its side is scrolled. */}
        {tabOverflow.left && (
          <button
            type="button"
            tabIndex={-1}
            className={`${styles.tabScroll} ${styles.tabScrollLeft}`}
            aria-label="Scroll tabs left"
            onMouseDown={(event) => event.preventDefault()}
            onClick={(event) => scrollTabs(event, -1)}
          >
            <ChevronRightIcon aria-hidden="true" />
          </button>
        )}
        {tabOverflow.right && (
          <button
            type="button"
            tabIndex={-1}
            className={`${styles.tabScroll} ${styles.tabScrollRight}`}
            aria-label="Scroll tabs right"
            onMouseDown={(event) => event.preventDefault()}
            onClick={(event) => scrollTabs(event, 1)}
          >
            <ChevronRightIcon aria-hidden="true" />
          </button>
        )}
      </div>

      {/* Editor content */}
      <div
        id="editor-tabpanel"
        className={styles.content}
        role="tabpanel"
        tabIndex={0}
        aria-labelledby={selectedTabId}
      >
        {/* Both surfaces stay mounted and are toggled with CSS so switching
            between a file and its diff preserves scroll position (no rebuild):
            the diff keeps its merge-view scroll, and the editor doesn't jump
            back to the top and re-restore its scroll on every return. */}
        {diffSession && (
          <div className={styles.pane} style={{ display: showDiff ? undefined : 'none' }}>
            <GitDiffView session={diffSession} visible={showDiff} />
          </div>
        )}
        {mergeSession && (
          <div className={styles.pane} style={{ display: showMerge ? undefined : 'none' }}>
            <MergeResolutionView
              session={mergeSession}
              visible={showMerge}
              onFinalizingChange={handleFinalizingChange}
            />
          </div>
        )}
        {/* Same hidden-pane pattern: the configuration surface stays mounted
            behind a file or diff so its loaded projection — and, from the next
            tasks on, its draft — survives a switch away and back. */}
        {configTabOpen && (
          <div className={styles.pane} style={{ display: showConfig ? undefined : 'none' }}>
            <GolemConfigWorkspace onClose={closeConfigTab} />
          </div>
        )}
        <div className={styles.editorContent} style={{ display: showFile ? undefined : 'none' }}>
          {visitedFiles.map((file) => {
            const shown = file.id === shownFileId;
            return (
              <div
                key={file.id}
                className={styles.filePane}
                data-testid="file-editor"
                data-file-id={file.id}
                data-shown={shown ? 'true' : 'false'}
                style={shown ? undefined : { display: 'none' }}
              >
                <CodeMirrorEditor
                  fileId={file.id}
                  shown={shown}
                  focusRequest={fileFocusRequest?.fileId === file.id ? fileFocusRequest : null}
                  onFocusRequestDone={finishFileFocusRequest}
                  filename={file.name}
                  content={file.content || ''}
                  gitBaseline={shown ? gitBaseline : undefined}
                  onContentChange={handleContentChange}
                  onCursorChange={handleCursorChange}
                  onScrollChange={handleScrollChange}
                  onFocusLost={handleFocusLost}
                />
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

/** Width of the scroll controls overlaying the strip's edges; the stylesheet owns it. */
function edgeControlWidth(strip: Element): number {
  return parseFloat(getComputedStyle(strip).getPropertyValue('--tab-scroll-control-width')) || 0;
}

/**
 * Scroll the strip, and only the strip, until `tab` is fully in view clear of
 * the edge controls; a tab wider than that room shows its start. Not
 * scrollIntoView: WebKit before its 2026 fix (bug 290096) counts the strip's
 * scroll-padding as visible, which leaves a "revealed" tab under a control.
 */
function revealTab(strip: HTMLElement, tab: Element) {
  const control = edgeControlWidth(strip);
  const view = strip.getBoundingClientRect();
  const box = tab.getBoundingClientRect();
  const before = box.left - (view.left + control);
  const after = box.right - (view.right - control);
  const delta = before < 0 ? before : after > 0 ? Math.min(after, before) : 0;
  // Absolute, not scrollBy, so a reveal arriving mid-scroll still lands on the
  // tab; and issued even with nothing to move, because a new scroll is what
  // cancels a smooth one still carrying the strip somewhere else.
  strip.scrollTo({ left: strip.scrollLeft + delta });
}

/**
 * #406: which sides of the tab strip hide tabs, for its edge controls. Also
 * marks every close button not fully in view with `data-clipped`: it is an
 * `×`, and an edge cutting through one leaves a `>` that reads as a scroll
 * arrow, so the stylesheet hides a clipped close button outright.
 *
 * Event-driven only (no polling): a scroll, a resize of the strip, and a resize
 * of the row holding the tabs, which is how a tab being added, removed or
 * relabelled shows up.
 */
function useTabStripOverflow(strip: HTMLDivElement | null) {
  const [overflow, setOverflow] = useState({ left: false, right: false });

  // A layout effect, so a strip remounted after the welcome screen is measured
  // before it paints rather than showing the last strip's controls for a frame.
  useLayoutEffect(() => {
    const row = strip?.firstElementChild;
    if (!strip || !row) return undefined;
    const update = () => {
      // 1px of slack: scroll offsets are fractional on scaled displays.
      const left = strip.scrollLeft > 1;
      const right = strip.scrollLeft + strip.clientWidth < strip.scrollWidth - 1;
      setOverflow((prev) => (prev.left === left && prev.right === right ? prev : { left, right }));

      // The controls overlay the strip's edges, so a button under one is
      // clipped too.
      const control = edgeControlWidth(strip);
      const view = strip.getBoundingClientRect();
      const start = view.left + (left ? control : 0);
      const end = view.right - (right ? control : 0);
      // Each tab's one button is its close button. Measure them all before
      // marking any, so the marks cannot force a layout per button.
      const closeButtons = Array.from(row.querySelectorAll('button'));
      const clipped = closeButtons.map((button) => {
        const box = button.getBoundingClientRect();
        return box.left < start - 1 || box.right > end + 1;
      });
      closeButtons.forEach((button, index) =>
        button.toggleAttribute('data-clipped', clipped[index])
      );
    };

    update();
    const observer = new ResizeObserver(update);
    observer.observe(strip);
    observer.observe(row);
    strip.addEventListener('scroll', update, { passive: true });
    return () => {
      observer.disconnect();
      strip.removeEventListener('scroll', update);
    };
  }, [strip]);

  return overflow;
}

function editorTabId(fileId: string): string {
  return `tab-file-${encodeURIComponent(fileId)}`;
}

/** Inline style carrying a tab's owning-workspace accent token, if any. */
function tabAccentStyle(owner: workspaceModels.WorkspaceDef | null): CSSProperties | undefined {
  if (!owner) return undefined;
  return { ['--tab-accent' as string]: accentVar(owner.accent) } as CSSProperties;
}

/** Tab label for the diff preview: filename only, path lives in the tooltip. */
function diffTabName(path: string): string {
  const idx = path.lastIndexOf('/');
  return idx === -1 ? path : path.slice(idx + 1);
}

function handleTabKeyDown(event: ReactKeyboardEvent<HTMLDivElement>, action: () => void) {
  if (event.currentTarget !== event.target) return;

  const tabs = Array.from(
    event.currentTarget
      .closest('[role="tablist"]')
      ?.querySelectorAll<HTMLElement>('[role="tab"]') ?? []
  );
  const index = tabs.indexOf(event.currentTarget);
  let next: number | null = null;

  switch (event.key) {
    case 'ArrowRight':
      next = index < tabs.length - 1 ? index + 1 : 0;
      break;
    case 'ArrowLeft':
      next = index > 0 ? index - 1 : tabs.length - 1;
      break;
    case 'Home':
      next = 0;
      break;
    case 'End':
      next = tabs.length - 1;
      break;
    case 'Enter':
    case ' ':
      event.preventDefault();
      action();
      return;
  }

  if (next !== null) {
    event.preventDefault();
    tabs[next]?.focus();
  }
}

/**
 * Close icon for tab close buttons.
 */
function CloseIcon() {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
      <path d="M18 6L6 18M6 6l12 12" />
    </svg>
  );
}
