/**
 * CodeMirror Editor Component
 *
 * A React wrapper for CodeMirror 6 that provides:
 * - Automatic language detection based on filename
 * - Firn Glacier theme integration
 * - Content change notifications
 * - Cursor position tracking
 * - LSP diagnostics display (underlines + gutter markers)
 * - Programmatic navigation support
 * - Proper cleanup on unmount
 */

import { useEffect, useRef, useCallback, memo, useState } from 'react';
import {
  EditorView,
  EditorState,
  createEditorExtensions,
  applyEditorTheme,
  applyEditorWordWrap,
  wordWrapAnchor,
  withWordWrap,
  wordWrapOf,
  languageCompartment,
  loadLanguageSupport,
  completionCompartment,
  hoverCompartment,
  reconfigureCompletion,
  reconfigureHover,
  resetCompletion,
  reconcileDoc,
  updateEditorDiagnostics,
  setGitBaseline,
} from './codemirror';
import { useEditorWordWrap, useIDEStore } from '../../stores/ideStore';
import { applyNavigation } from './applyNavigation';
import { useLSPStore, findServerStatusForFile } from '../../stores/lspStore';
import type { LSPServerStatus } from '../../stores/lspStore';
import { LSPSetupCard } from './LSPSetupCard';
import { filePathToURI } from '../../utils/lspUri';
import { lspFamilyForFile } from '../../utils/lspLanguageId';
import styles from './CodeMirrorEditor.module.css';

interface CachedTab {
  state: EditorState;
  /**
   * Line and offsets CodeMirror reapplies after measuring the restored file
   * (#766). Null when the tab was left before its saved offset was applied.
   */
  scroll: ReturnType<EditorView['scrollSnapshot']> | null;
  /** The sideways offset in the snapshot, set again once the lines around it are drawn. */
  scrollLeft: number;
  anchor: ReturnType<typeof wordWrapAnchor>;
}

interface CodeMirrorEditorProps {
  /** Unique identifier for the file */
  fileId: string;
  /** False while a diff, merge or configuration tab covers the file. */
  visible?: boolean;
  /** Changed only by explicit file-tab clicks, not passive file selection. */
  focusRevision?: number;
  /** Filename used for language detection */
  filename: string;
  /** Initial content of the file */
  content: string;
  /** Whether the editor is read-only */
  readOnly?: boolean;
  /** Tab size (default: 2) */
  tabSize?: number;
  /** Callback when content changes */
  onContentChange?: (fileId: string, content: string) => void;
  /** Callback when cursor position changes */
  onCursorChange?: (line: number, column: number) => void;
  /** Callback when editor is focused */
  onFocus?: () => void;
  /** Callback when editor is blurred */
  onBlur?: () => void;
  /** Callback when scroll position changes */
  onScrollChange?: (scrollTop: number) => void;
  /** Initial cursor line to set on mount (for workspace restore) */
  initialCursorLine?: number;
  /** Initial cursor column to set on mount (for workspace restore) */
  initialCursorColumn?: number;
  /** Initial scroll top to set on mount (for workspace restore) */
  initialScrollTop?: number;
  /** Ids of all currently-open files; drives cached-state eviction on close. */
  openFileIds: string[];
  /** HEAD content for the git change gutter; null renders no markers. */
  gitBaseline?: string | null;
}

/**
 * CodeMirror editor component with full IDE integration.
 * Memoized to prevent unnecessary re-renders.
 */
export const CodeMirrorEditor = memo(function CodeMirrorEditor({
  fileId,
  visible = true,
  focusRevision = 0,
  filename,
  content,
  readOnly = false,
  tabSize = 2,
  onContentChange,
  onCursorChange,
  onFocus,
  onBlur,
  onScrollChange,
  initialCursorLine,
  initialCursorColumn,
  initialScrollTop,
  openFileIds,
  gitBaseline = null,
}: CodeMirrorEditorProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<EditorView | null>(null);
  const consumedFocusRevision = useRef(focusRevision);
  const fileIdRef = useRef(fileId);
  const hasAppliedInitialCursorRef = useRef(false);
  const hasAppliedInitialScrollRef = useRef(false);
  // Counts file switches, so a scroll queued for one file never lands on the next.
  const switchCountRef = useRef(0);
  // The switch whose saved offset still waits for its frame. Scrolls before
  // then come from the switch itself, not the reader, and saving one would
  // replace the offset about to be applied. The reader scrolling cancels it.
  const initialScrollSwitchRef = useRef(-1);
  // How the scroller starts for the file just switched to, set once the file is
  // visible (#766): from the top, then at `left` sideways (undefined leaves that
  // to CodeMirror). Null leaves the scroller alone.
  const pendingScrollRef = useRef<{ left?: number } | null>(null);
  // Flag to skip onChange during external content sync
  const isSyncingRef = useRef(false);

  // Per-file EditorState cache. History, selection and cursor live in the state;
  // scroll lives in the DOM, so a scroll snapshot rides along (sideways too, #619).
  const stateCacheRef = useRef(new Map<string, CachedTab>());
  const prevFileIdRef = useRef<string | undefined>(undefined);
  // Latest-callback refs so the mount-time DOM listeners never call a stale callback.
  const onScrollChangeRef = useRef(onScrollChange);
  const onFocusRef = useRef(onFocus);
  const onBlurRef = useRef(onBlur);
  onScrollChangeRef.current = onScrollChange;
  onFocusRef.current = onFocus;
  onBlurRef.current = onBlur;

  const [setupStatus, setSetupStatus] = useState<LSPServerStatus | undefined>(undefined);

  // Keep refs in sync
  fileIdRef.current = fileId;

  // Stable callback for content changes
  const handleContentChange = useCallback(
    (newContent: string) => {
      // Skip if we're syncing external content to prevent loops
      if (isSyncingRef.current) return;
      if (onContentChange) {
        onContentChange(fileIdRef.current, newContent);
      }
    },
    [onContentChange]
  );

  const applyInitialCursor = useCallback(() => {
    const view = editorRef.current;
    if (!view || initialCursorLine === undefined || initialCursorLine <= 0) return;

    const lineNum = Math.min(initialCursorLine, view.state.doc.lines);
    const line = view.state.doc.line(lineNum);
    const col = Math.min((initialCursorColumn ?? 1) - 1, line.length);
    view.dispatch({
      selection: { anchor: line.from + col },
      scrollIntoView: false,
    });
    hasAppliedInitialCursorRef.current = true;
  }, [initialCursorColumn, initialCursorLine]);

  const applyInitialScroll = useCallback(() => {
    const view = editorRef.current;
    if (!view || initialScrollTop === undefined || initialScrollTop < 0) return;

    const switchCount = switchCountRef.current;
    initialScrollSwitchRef.current = switchCount;
    requestAnimationFrame(() => {
      const view = editorRef.current;
      // Not once the reader has scrolled, nor after a switch away.
      if (!view || initialScrollSwitchRef.current !== switchCount) return;
      if (switchCountRef.current !== switchCount) return;
      // Hidden, the scroller would ignore it: settleScroll retries once shown.
      if (view.scrollDOM.clientHeight === 0) return;
      initialScrollSwitchRef.current = -1;
      // The switch's own setup first, or a resize reported after this frame
      // would apply it, moving the file back to the top.
      settleScrollRef.current();
      // Measure first: on line heights CodeMirror has only estimated, the
      // offset would land on another line, which it then keeps on top.
      view.requestMeasure();
      view.lineBlockAtHeight(0);
      view.scrollDOM.scrollTop = initialScrollTop;
      hasAppliedInitialScrollRef.current = true;
    });
  }, [initialScrollTop]);

  // Set the scroller up for the file just switched to, once it has a box:
  // hidden (behind a diff, or in a collapsed Files column) it ignores offsets
  // and gets its old ones back when shown (#766). Called after the switch, when
  // the editor is shown, and when the scroller is resized. A ref, so the
  // mount-time ResizeObserver always calls the current one.
  const settleScrollRef = useRef(() => {});
  settleScrollRef.current = () => {
    const view = editorRef.current;
    if (!view || view.scrollDOM.clientHeight === 0) return;
    // A saved offset whose frame found the scroller hidden.
    if (initialScrollSwitchRef.current === switchCountRef.current) applyInitialScroll();
    const pending = pendingScrollRef.current;
    if (!pending) return;
    pendingScrollRef.current = null;
    view.scrollDOM.scrollTop = 0;
    if (pending.left === undefined) return;
    // Starting from the top, CodeMirror can apply a restored tab's snapshot
    // before it draws a wide line further down the view, and the browser then
    // clamps the sideways offset. Run the measure now, which applies the
    // snapshot and draws the lines around it, then set the offset.
    if (pending.left > 0) {
      // Request one in case CodeMirror spent its last measure while hidden;
      // lineBlockAtHeight then runs it at once.
      view.requestMeasure();
      view.lineBlockAtHeight(0);
    }
    view.scrollDOM.scrollLeft = pending.left;
  };

  // Create the single editor view once. It persists across tab switches; the
  // switch effect below swaps EditorState in place so undo history survives.
  useEffect(() => {
    if (!containerRef.current) return;

    const view = new EditorView({
      state: EditorState.create({
        doc: content,
        extensions: createEditorExtensions({
          filename,
          filePath: fileId,
          readOnly,
          tabSize,
          syntaxThemeId: useIDEStore.getState().editorSyntaxTheme,
          wordWrap: useIDEStore.getState().editorWordWrap,
          onChange: handleContentChange,
          onCursorChange,
        }),
      }),
      parent: containerRef.current,
    });

    editorRef.current = view;
    prevFileIdRef.current = fileId;

    applyInitialCursor();
    applyInitialScroll();

    const uri = filePathToURI(fileId);
    const existingDiags = useLSPStore.getState().diagnostics.get(uri);
    if (existingDiags && existingDiags.length > 0) {
      updateEditorDiagnostics(view, existingDiags, fileId);
    }

    const handleFocusEvent = () => onFocusRef.current?.();
    const handleBlurEvent = () => onBlurRef.current?.();
    const handleScroll = () => {
      if (initialScrollSwitchRef.current === switchCountRef.current) return;
      // Saving this offset changes initialScrollTop; it must not read as a
      // saved offset to apply, or a frame later it would undo a search jump.
      hasAppliedInitialScrollRef.current = true;
      onScrollChangeRef.current?.(view.scrollDOM.scrollTop);
    };
    // As applyNavigation does: a wheel or a press on the scroller is the reader.
    const cancelInitialScroll = () => {
      initialScrollSwitchRef.current = -1;
    };

    view.contentDOM.addEventListener('focus', handleFocusEvent);
    view.contentDOM.addEventListener('blur', handleBlurEvent);
    view.scrollDOM.addEventListener('scroll', handleScroll);
    view.scrollDOM.addEventListener('wheel', cancelInitialScroll);
    view.scrollDOM.addEventListener('pointerdown', cancelInitialScroll);
    // A collapsed Files column hides the editor while it still counts as shown.
    const resizeObserver =
      typeof ResizeObserver === 'undefined'
        ? null
        : new ResizeObserver(() => settleScrollRef.current());
    resizeObserver?.observe(view.scrollDOM);

    return () => {
      resizeObserver?.disconnect();
      view.contentDOM.removeEventListener('focus', handleFocusEvent);
      view.contentDOM.removeEventListener('blur', handleBlurEvent);
      view.scrollDOM.removeEventListener('scroll', handleScroll);
      view.scrollDOM.removeEventListener('wheel', cancelInitialScroll);
      view.scrollDOM.removeEventListener('pointerdown', cancelInitialScroll);
      view.destroy();
      editorRef.current = null;
    };
    // Mount once; the switch effect handles per-file state. content/filename/etc.
    // are intentionally captured for the initial file only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Swap EditorState when the active file changes: save the outgoing file's
  // state, restore the incoming file's cached state (or build a fresh one).
  useEffect(() => {
    const view = editorRef.current;
    if (!view) return;

    const prevFileId = prevFileIdRef.current;
    if (prevFileId === fileId) return; // mount already shows this file
    // Left before its saved offset was applied, the tab was never placed.
    const unplaced = initialScrollSwitchRef.current === switchCountRef.current;
    switchCountRef.current += 1;

    if (prevFileId !== undefined) {
      // Anchor first: its posAtCoords flushes a measure still pending from this
      // tab's own restore, so the snapshot reads where the tab really is.
      const anchor = wordWrapAnchor(view);
      stateCacheRef.current.set(prevFileId, {
        state: view.state,
        scroll: unplaced ? null : view.scrollSnapshot(),
        scrollLeft: view.scrollDOM.scrollLeft,
        anchor: unplaced ? null : anchor,
      });
    }

    const cached = stateCacheRef.current.get(fileId);
    if (cached) {
      const wordWrap = useIDEStore.getState().editorWordWrap;
      const wrapChanged = wordWrapOf(cached.state) !== wordWrap;
      view.setState(wrapChanged ? withWordWrap(cached.state, wordWrap) : cached.state);

      // A search result or other explicit jump owns the viewport. After a word
      // wrap change the tab needs its first visible character (#619); otherwise
      // its snapshot, which CodeMirror applies once it has measured the file.
      // Pixels set now would land on estimated line heights and clamp against
      // lines not drawn yet (#766). Queue it before reconcileDoc so CodeMirror
      // maps it through any external edit. The effect below starts it from the
      // top: right after it scrolls there, CodeMirror re-anchors to the offset
      // the scroller had before (the last tab's) as wrapped lines settle their
      // height, and line 1 is the one anchor that never moves.
      const navigating = useIDEStore.getState().pendingEditorNavigation?.fileId === fileId;
      const restore = navigating ? null : (wrapChanged && cached.anchor) || cached.scroll;
      if (restore) view.dispatch({ effects: restore });
      // A tab never placed gets its saved offset now, as on a first visit.
      const placeNow = !navigating && !cached.scroll;
      pendingScrollRef.current = restore
        ? { left: restore === cached.scroll ? cached.scrollLeft : undefined }
        : placeNow
          ? { left: 0 }
          : null;

      // External reload while this tab was inactive: bring doc up to date
      // without touching undo history. CM maps the restored selection through
      // the splice, so the cursor is best-effort here — a large off-screen edit
      // can drift it. Acceptable for the rare reload-while-backgrounded case.
      isSyncingRef.current = true;
      reconcileDoc(view, content);
      isSyncingRef.current = false;
      // The cached state baked in whatever theme was live when cached; the
      // live-theme subscription only updates the active view, so re-theme now.
      applyEditorTheme(view, useIDEStore.getState().editorSyntaxTheme);
      // Restored state already carries selection/scroll; suppress initial apply.
      hasAppliedInitialCursorRef.current = true;
      hasAppliedInitialScrollRef.current = !placeNow;
      if (placeNow) applyInitialScroll();
    } else {
      view.setState(
        EditorState.create({
          doc: content,
          extensions: createEditorExtensions({
            filename,
            filePath: fileId,
            readOnly,
            tabSize,
            syntaxThemeId: useIDEStore.getState().editorSyntaxTheme,
            wordWrap: useIDEStore.getState().editorWordWrap,
            onChange: handleContentChange,
            onCursorChange,
          }),
        })
      );
      // The scroller is shared: a new file must not open at the last tab's
      // offsets. A saved offset is applied a frame later, below.
      pendingScrollRef.current = { left: 0 };
      hasAppliedInitialCursorRef.current = false;
      hasAppliedInitialScrollRef.current = false;
      applyInitialCursor();
      applyInitialScroll();
    }

    // Diagnostics may have arrived while this tab was inactive.
    const diags = useLSPStore.getState().diagnostics.get(filePathToURI(fileId));
    updateEditorDiagnostics(view, diags ?? [], fileId);

    prevFileIdRef.current = fileId;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fileId]);

  // Runs right after the switch effect, and when a diff in front is closed.
  useEffect(() => {
    if (visible) settleScrollRef.current();
  }, [fileId, visible]);

  // Focus after the file state is installed and its pane is visible. Seeding
  // the consumed revision on mount prevents replaying an old tab click.
  useEffect(() => {
    if (consumedFocusRevision.current === focusRevision) return;
    consumedFocusRevision.current = focusRevision;
    editorRef.current?.focus();
  }, [focusRevision]);

  // Language chunks load independently of state construction. The same view
  // serves every tab, so each effect generation must reject late results.
  useEffect(() => {
    const view = editorRef.current;
    if (!view) return;

    let cancelled = false;
    void loadLanguageSupport(filename).then((language) => {
      if (cancelled || editorRef.current !== view) return;
      view.dispatch({ effects: languageCompartment.reconfigure(language ?? []) });
    });

    return () => {
      cancelled = true;
    };
  }, [fileId, filename]);

  // Push the git gutter baseline into the (possibly just-swapped) state.
  // Depends on fileId so a file switch re-applies it after view.setState,
  // which replaces the whole EditorState including the gutter field. The
  // null-on-null skip avoids a no-op dispatch on mount: the field's default
  // is already null, and a fresh state after a switch also starts null.
  const lastBaselineRef = useRef<string | null>(null);
  useEffect(() => {
    const view = editorRef.current;
    if (!view) return;
    const stateIsFresh = lastBaselineRef.current === null;
    if (gitBaseline === null && stateIsFresh) return;
    lastBaselineRef.current = gitBaseline;
    view.dispatch({ effects: setGitBaseline.of(gitBaseline) });
  }, [gitBaseline, fileId]);

  // Evict cached state for files that are no longer open (closed tabs).
  // Runs after the switch effect so the outgoing file's save is never lost.
  const openFileIdsKey = openFileIds.join(' ');
  useEffect(() => {
    const open = new Set(openFileIds);
    for (const id of stateCacheRef.current.keys()) {
      if (!open.has(id)) {
        stateCacheRef.current.delete(id);
      }
    }
    // openFileIdsKey is the stable dep; openFileIds identity changes each render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openFileIdsKey]);

  useEffect(() => {
    if (hasAppliedInitialCursorRef.current) return;
    applyInitialCursor();
  }, [applyInitialCursor]);

  useEffect(() => {
    if (hasAppliedInitialScrollRef.current) return;
    applyInitialScroll();
  }, [applyInitialScroll]);

  // Update content when it changes externally (e.g., file reload). Uses a
  // minimal, non-undoable splice so a disk change never lands on the undo stack.
  useEffect(() => {
    const view = editorRef.current;
    if (!view) return;
    isSyncingRef.current = true;
    reconcileDoc(view, content);
    isSyncingRef.current = false;
  }, [content]);

  // Subscribe to diagnostics for this file's URI
  useEffect(() => {
    const uri = filePathToURI(fileId);
    let prevDiags = useLSPStore.getState().diagnostics.get(uri);

    const cancel = useLSPStore.subscribe((state) => {
      const diags = state.diagnostics.get(uri);
      if (diags === prevDiags) return;
      prevDiags = diags;

      const view = editorRef.current;
      if (!view) return;

      updateEditorDiagnostics(view, diags ?? [], fileId);
    });

    return cancel;
  }, [fileId]);

  // A covered file has no measurable text. Keep its old layout until it is
  // visible again so the live toggle can locate its first visible character.
  const editorWordWrap = useEditorWordWrap();
  useEffect(() => {
    const view = editorRef.current;
    if (visible && view && wordWrapOf(view.state) !== editorWordWrap) {
      applyEditorWordWrap(view, editorWordWrap);
    }
  }, [visible, editorWordWrap]);

  useEffect(() => {
    let prev = useIDEStore.getState().editorSyntaxTheme;
    return useIDEStore.subscribe((state) => {
      if (state.editorSyntaxTheme === prev) return;
      prev = state.editorSyntaxTheme;
      if (editorRef.current) applyEditorTheme(editorRef.current, prev);
    });
  }, []);

  // Enable LSP completion/hover when the matching server becomes ready.
  useEffect(() => {
    const family = lspFamilyForFile(filename);
    if (!family) {
      setSetupStatus(undefined);
      return;
    }

    let lastConfigKey: string | null = null;

    const applyLSPFeatureConfiguration = () => {
      const currentView = editorRef.current;
      if (!currentView) return;

      // fileId is the file's local path (EditorFile.id === EditorFile.path).
      // Status lookup is by file path so nested project-root servers (#20)
      // drive completion/hover correctly inside monorepo packages.
      const status = findServerStatusForFile(useLSPStore.getState().serverStatuses, fileId, family);
      setSetupStatus(status);
      const isReady = status?.state === 'ready';
      const triggerCharacters = status?.completionTriggerCharacters ?? [];
      const nextConfigKey = isReady
        ? `${status?.workspace ?? ''}::${family}::${triggerCharacters.join('\u0000')}`
        : null;

      if (nextConfigKey === lastConfigKey) return;
      if (!nextConfigKey && lastConfigKey === null) return;

      currentView.dispatch({
        effects: [
          completionCompartment.reconfigure(
            isReady ? reconfigureCompletion(fileId, triggerCharacters) : resetCompletion()
          ),
          hoverCompartment.reconfigure(isReady ? reconfigureHover(fileId) : []),
        ],
      });

      lastConfigKey = nextConfigKey;
    };

    applyLSPFeatureConfiguration();

    // Use reference equality on the resolved status entry to skip work during
    // unrelated store updates (e.g. diagnostics arriving on every keystroke).
    let prevStatus = findServerStatusForFile(useLSPStore.getState().serverStatuses, fileId, family);

    const cancelStatus = useLSPStore.subscribe((state) => {
      const status = findServerStatusForFile(state.serverStatuses, fileId, family);
      if (status === prevStatus) return;
      prevStatus = status;
      applyLSPFeatureConfiguration();
    });

    const cancelWorkspace = useIDEStore.subscribe((state, prevState) => {
      if (state.workspace?.path !== prevState.workspace?.path) {
        applyLSPFeatureConfiguration();
      }
    });

    return () => {
      cancelStatus();
      cancelWorkspace();
    };
  }, [fileId, filename]);

  // Consume a jump only once the file is visible, after any deferred reflow.
  useEffect(() => {
    if (!visible) return;
    const jump = (view: EditorView, nav: Parameters<typeof applyNavigation>[1]) => {
      // The jump owns the viewport: drop a saved offset or a switch's setup
      // still waiting for the scroller to get a box (#766).
      initialScrollSwitchRef.current = -1;
      hasAppliedInitialScrollRef.current = true;
      pendingScrollRef.current = null;
      applyNavigation(view, nav);
      useIDEStore.getState().clearPendingEditorNavigation(nav.fileId, nav.revision);
    };
    const cancel = useIDEStore.subscribe((state, prevState) => {
      const nav = state.pendingEditorNavigation;
      const prevNav = prevState.pendingEditorNavigation;
      if (!nav || nav === prevNav || nav.fileId !== fileIdRef.current) return;

      const view = editorRef.current;
      if (!view) return;

      jump(view, nav);
    });

    // Also check if there's a pending navigation right now (e.g., file just opened)
    const nav = useIDEStore.getState().pendingEditorNavigation;
    if (nav && nav.fileId === fileId && editorRef.current) {
      jump(editorRef.current, nav);
    }

    return cancel;
  }, [fileId, visible]);

  return (
    <div className={styles.editorRoot}>
      <LSPSetupCard status={setupStatus} workspacePath={setupStatus?.workspace ?? ''} />
      <div ref={containerRef} className={styles.container} data-testid="codemirror-editor" />
    </div>
  );
});

CodeMirrorEditor.displayName = 'CodeMirrorEditor';
