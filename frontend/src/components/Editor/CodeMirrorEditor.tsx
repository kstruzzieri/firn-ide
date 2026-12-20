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

import { useEffect, useRef, useLayoutEffect, useState, memo } from 'react';
import {
  EditorView,
  EditorState,
  createEditorExtensions,
  applyEditorTheme,
  closeEditorPopups,
  cursorLineColumn,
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
import { useEditorWordWrap, useIDEStore, type EditorScrollPlace } from '../../stores/ideStore';
import { useLSPStore, findServerStatusForFile } from '../../stores/lspStore';
import { isNavigationCurrent } from './applyNavigation';
import { editorPlace } from './editorPlace';
import { editorViewport, viewportHooks } from './editorViewport';
import { filePathToURI } from '../../utils/lspUri';
import { editorIntentMayTakeFocus, type EditorIntent } from '../../utils/editorIntent';
import { lspFamilyForFile } from '../../utils/lspLanguageId';
import styles from './CodeMirrorEditor.module.css';

function savedSelection(state: EditorState, saved: { line: number; column: number }) {
  const line = state.doc.line(Math.max(1, Math.min(saved.line, state.doc.lines)));
  return { anchor: line.from + Math.max(0, Math.min(saved.column - 1, line.length)) };
}

/** A tab click asking the editor of `fileId` to take focus. */
export interface EditorFocusRequest {
  fileId: string;
  intent: EditorIntent;
}

interface CodeMirrorEditorProps {
  /** Unique identifier for the file */
  fileId: string;
  /** False while a diff, merge or configuration tab covers the file. */
  shown: boolean;
  /** Set only by pointer file-tab clicks, not passive file selection. */
  focusRequest?: EditorFocusRequest | null;
  /** Called with the request once this editor has handled it. */
  onFocusRequestDone?: (request: EditorFocusRequest) => void;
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
  onCursorChange?: (fileId: string, line: number, column: number) => void;
  /** Callback when editor is focused */
  onFocus?: () => void;
  /** Callback when editor is blurred */
  onBlur?: () => void;
  /** Callback when the place the file is scrolled to changes */
  onScrollChange?: (fileId: string, place: EditorScrollPlace) => void;
  onFocusLost?: (fileId: string) => void;
  /** HEAD content for the git change gutter; null renders no markers. */
  gitBaseline?: string | null;
}

/**
 * CodeMirror editor component with full IDE integration.
 * Memoized to prevent unnecessary re-renders.
 */
export const CodeMirrorEditor = memo(function CodeMirrorEditor({
  fileId,
  shown,
  focusRequest = null,
  onFocusRequestDone,
  filename,
  content,
  readOnly = false,
  tabSize = 2,
  onContentChange,
  onCursorChange,
  onFocus,
  onBlur,
  onScrollChange,
  onFocusLost,
  gitBaseline,
}: CodeMirrorEditorProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<EditorView | null>(null);
  const popupHost = useRef<HTMLDivElement | null>(null);
  const viewport = useRef<ReturnType<typeof editorViewport> | null>(null);
  const syncing = useRef(false);
  const callbacks = useRef({
    onCursorChange,
    onContentChange,
    onScrollChange,
    onFocus,
    onBlur,
    onFocusLost,
  });
  callbacks.current = {
    onCursorChange,
    onContentChange,
    onScrollChange,
    onFocus,
    onBlur,
    onFocusLost,
  };
  const [place] = useState(editorPlace);
  const pristine = useRef(true);
  const replay = useRef<
    | ({
        state: EditorState;
        host: HTMLDivElement;
        snapshot: ReturnType<EditorView['scrollSnapshot']>;
        hadFocus: boolean;
      } & ReturnType<ReturnType<typeof editorViewport>['pending']>)
    | null
  >(null);

  // The parent keys this component by file. Its state, including history,
  // selection, folds and the search panel, lives as long as that tab.
  useLayoutEffect(() => {
    const parent = containerRef.current;
    if (!parent) return;
    const previous = replay.current;
    replay.current = null;
    const host = previous?.host ?? document.createElement('div');
    host.dataset.editorPopups = fileId;
    if (!previous) document.body.appendChild(host);
    popupHost.current = host;
    const store = useIDEStore.getState();
    let state =
      previous?.state ??
      EditorState.create({
        doc: content,
        extensions: [
          place.extensions,
          viewportHooks(() => viewport.current),
          createEditorExtensions({
            filename,
            filePath: fileId,
            readOnly,
            tabSize,
            tooltipParent: host,
            syntaxThemeId: store.editorSyntaxTheme,
            wordWrap: store.editorWordWrap,
            onChange: (text) => {
              if (syncing.current) return;
              viewport.current?.retireRestore();
              callbacks.current.onContentChange?.(fileId, text);
            },
            onCursorChange: (line, column) => {
              pristine.current = false;
              callbacks.current.onCursorChange?.(fileId, line, column);
            },
          }),
        ],
      });
    const saved = store.cursorPositions[fileId];
    if (!previous && saved) {
      pristine.current = false;
      state = state.update({ selection: savedSelection(state, saved) }).state;
      const actual = cursorLineColumn(state);
      if (actual.line !== saved.line || actual.column !== saved.column)
        store.setFileCursorPosition(fileId, actual);
    }
    const jump = previous?.nav && isNavigationCurrent(previous.nav) ? previous.nav : undefined;
    const view = new EditorView({
      state,
      parent,
      scrollTo: jump || previous?.savedScrollPending ? undefined : previous?.snapshot,
    });
    editorRef.current = view;
    const scroll = editorViewport(view, fileId, (next) =>
      callbacks.current.onScrollChange?.(fileId, next)
    );
    viewport.current = scroll;
    if (shown) {
      scroll.show();
      if (jump) scroll.jump(jump);
      else if (!previous || previous.savedScrollPending) scroll.restore();
      if (
        previous?.hadFocus &&
        (!document.activeElement || document.activeElement === document.body)
      )
        view.focus();
    }

    const existing = useLSPStore.getState().diagnostics.get(filePathToURI(fileId));
    if (existing?.length) updateEditorDiagnostics(view, existing, fileId);
    const focus = () => callbacks.current.onFocus?.();
    const blur = () => callbacks.current.onBlur?.();
    view.contentDOM.addEventListener('focus', focus);
    view.contentDOM.addEventListener('blur', blur);
    return () => {
      view.contentDOM.removeEventListener('focus', focus);
      view.contentDOM.removeEventListener('blur', blur);
      // StrictMode replays the mount synchronously in this commit. Capture
      // the pending jump before cancellation calls its settlement callback.
      const stash = {
        state: view.state,
        host,
        snapshot: view.scrollSnapshot(),
        hadFocus: view.hasFocus,
        ...scroll.pending(),
      };
      replay.current = stash;
      place.destroy();
      scroll.destroy();
      viewport.current = null;
      view.destroy();
      void Promise.resolve().then(() => {
        if (replay.current === stash) {
          host.remove();
          replay.current = null;
        }
      });
      popupHost.current = null;
      editorRef.current = null;
    };
    // Initial options are read once. Content and live settings have their own effects.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A disk reload, diff edit or merge can arrive while this pane is hidden.
  useLayoutEffect(() => {
    const view = editorRef.current;
    if (!view) return;
    syncing.current = true;
    try {
      reconcileDoc(view, content);
    } finally {
      syncing.current = false;
    }
  }, [content]);

  const heldFocus = useRef(false);
  useLayoutEffect(() => {
    const view = editorRef.current;
    const host = popupHost.current;
    const parent = containerRef.current;
    if (!view || !host || !parent) return;
    const inside = (element: Element | null) => parent.contains(element) || host.contains(element);
    if (!shown) {
      const owned = heldFocus.current || inside(document.activeElement);
      heldFocus.current = false;
      pristine.current = false;
      place.hide();
      closeEditorPopups(view);
      viewport.current?.hide();
      host.style.display = 'none';
      if (owned) {
        const active = document.activeElement;
        if (active instanceof HTMLElement && inside(active)) active.blur();
        if (!document.activeElement || document.activeElement === document.body)
          callbacks.current.onFocusLost?.(fileId);
      }
      return;
    }
    if (host.style.display === 'none') closeEditorPopups(view);
    host.style.display = '';
    viewport.current?.show();
    useIDEStore.getState().setCursorPosition(cursorLineColumn(view.state));
    const remember = () => {
      if (document.activeElement !== document.body)
        heldFocus.current = inside(document.activeElement);
    };
    remember();
    document.addEventListener('focusin', remember);
    return () => document.removeEventListener('focusin', remember);
  }, [shown, fileId, place]);

  const editorWordWrap = useEditorWordWrap();
  useLayoutEffect(() => {
    const view = editorRef.current;
    if (!shown || !view) return;
    const nav = useIDEStore.getState().pendingEditorNavigation;
    place.show(view, editorWordWrap, nav?.fileId === fileId && isNavigationCurrent(nav));
  }, [shown, editorWordWrap, fileId, place]);

  useEffect(() => {
    if (!shown || !focusRequest || focusRequest.fileId !== fileId) return;
    if (editorIntentMayTakeFocus(focusRequest.intent)) editorRef.current?.focus();
    onFocusRequestDone?.(focusRequest);
  }, [shown, focusRequest, fileId, onFocusRequestDone]);

  // Only the visible pane consumes requests. A superseded jump is discarded.
  useLayoutEffect(() => {
    if (!shown) return;
    const consume = () => {
      const store = useIDEStore.getState();
      const nav = store.pendingEditorNavigation;
      if (nav?.fileId !== fileId) return;
      viewport.current?.jump(nav);
      store.clearPendingEditorNavigation(fileId, nav.revision);
    };
    consume();
    return useIDEStore.subscribe((state, prev) => {
      if (state.pendingEditorNavigation !== prev.pendingEditorNavigation) consume();
      // #770: accept a late first restore only until this view has reported
      // a position or been hidden. Never echo live selections as a restore.
      const view = editorRef.current;
      if (!view || !pristine.current || state.cursorPositions === prev.cursorPositions) return;
      const saved = state.cursorPositions[fileId];
      if (!saved) return;
      pristine.current = false;
      view.dispatch({ selection: savedSelection(view.state, saved) });
    });
  }, [shown, fileId]);

  // An absent baseline leaves the hidden file's own change markers intact.
  const lastBaselineRef = useRef<string | null>(null);
  useEffect(() => {
    const view = editorRef.current;
    if (!view || gitBaseline === undefined || gitBaseline === lastBaselineRef.current) return;
    lastBaselineRef.current = gitBaseline;
    view.dispatch({ effects: setGitBaseline.of(gitBaseline) });
  }, [gitBaseline]);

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

  return <div ref={containerRef} className={styles.container} data-testid="codemirror-editor" />;
});
CodeMirrorEditor.displayName = 'CodeMirrorEditor';
