import styles from './Terminal.module.css';
import { TerminalIcon, PlusIcon } from '../icons';
import {
  useActiveTerminalSessionId,
  useTerminalSessions,
  useTerminalStore,
  type TerminalSession,
} from '../../stores/terminalStore';
import { useCallback, useEffect, useRef, useState } from 'react';
import '@xterm/xterm/css/xterm.css';
import { SessionContextMenu } from './SessionContextMenu';
import { focusRelativeTabStop, moveTabFocus } from './tabStops';
import { TerminalContent } from './TerminalContent';
import {
  closeSession,
  createSession,
  describeExit,
  ensureGlobalTerminalListener,
  focusTerminal,
} from './terminalRegistry';

// The title, and once the shell has ended, how.
function sessionLabel({ title, ended }: TerminalSession) {
  return ended ? `${title}. ${describeExit(ended).sentence}.` : title;
}

/**
 * The terminals' tabs and panes, for the window that shows them: the bottom
 * panel, or the undocked terminal window (#606). They are handed back as parts
 * because each window has its own bar to put the tabs in.
 *
 * tabFallback is where Tab leaves the context menu from if its session's tab is
 * gone.
 */
export function useTerminalView(tabFallback: () => HTMLElement | null) {
  const terminalSessions = useTerminalSessions();
  const activeSessionId = useActiveTerminalSessionId();
  const [lastExit, setLastExit] = useState<{ id: string; text: string } | null>(null);
  const setActiveSession = useTerminalStore((state) => state.setActiveTerminalSession);
  const renameSession = useTerminalStore((state) => state.renameTerminalSession);
  const reorderSessions = useTerminalStore((state) => state.reorderTerminalSessions);
  const locked = useTerminalStore((state) => state.locked);
  const focusWanted = useTerminalStore((state) => state.focusWanted);

  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const renameInputRef = useRef<HTMLInputElement>(null);
  const renameCancelledRef = useRef(false);
  const sessionTabRefs = useRef(new Map<string, HTMLDivElement>());
  const newSessionButtonRef = useRef<HTMLButtonElement>(null);
  const startingBoxRef = useRef<HTMLDivElement>(null);
  const [contextMenu, setContextMenu] = useState<{
    sessionId: string;
    x: number;
    y: number;
  } | null>(null);

  // Listen for output from the start so none is lost
  useEffect(() => {
    ensureGlobalTerminalListener();
  }, []);

  // Said once, in the words of the moment: not again when the terminal is
  // renamed or the panel reopens, when its tab has it.
  useEffect(
    () =>
      useTerminalStore.subscribe((state, prev) => {
        // Forgotten with its terminal, which can come back from another window.
        if (state.terminalSessions !== prev.terminalSessions) {
          setLastExit((last) =>
            last && state.terminalSessions.some(({ id }) => id === last.id) ? last : null
          );
        }
        const id = state.lastEndedTerminalSessionId;
        if (id === prev.lastEndedTerminalSessionId) return;
        const session = state.terminalSessions.find((candidate) => candidate.id === id);
        setLastExit(session ? { id: session.id, text: sessionLabel(session) } : null);
      }),
    []
  );

  // The terminals just came from another window. Their panes are mounted by now:
  // a child's effects run before its parent's.
  useEffect(() => {
    if (!focusWanted) return;
    useTerminalStore.setState({ focusWanted: false });
    if (activeSessionId) focusTerminal(activeSessionId);
    else newSessionButtonRef.current?.focus();
  }, [focusWanted, activeSessionId]);

  // Sessions are created only on explicit user request (the + button): a shell
  // process is a side effect the user should opt into, and an auto-spawned one
  // sat in whatever directory the app started from, inviting wrong-repo
  // commands before the workspace cwd fix could apply.
  const createNewSession = useCallback(() => {
    if (!startingBoxRef.current) return;
    const focusAtRequest = document.activeElement;
    // Focus the new shell only if the panel is still open and focus has not
    // moved while it started; a late request would land on a later expand or
    // pull the user's typing out of the editor (#276).
    createSession(
      startingBoxRef.current,
      () =>
        newSessionButtonRef.current !== null &&
        document.hasFocus() &&
        document.activeElement === focusAtRequest
    );
  }, []);

  const focusSessionOrNew = useCallback((sessionId: string | null) => {
    requestAnimationFrame(() => {
      const destination = sessionId ? sessionTabRefs.current.get(sessionId) : null;
      (destination ?? newSessionButtonRef.current)?.focus();
    });
  }, []);

  const closeAndRefocus = useCallback(
    (sessionId: string) => {
      if (useTerminalStore.getState().locked) return;
      closeSession(sessionId);
      focusSessionOrNew(useTerminalStore.getState().activeTerminalSessionId);
    },
    [focusSessionOrNew]
  );

  const handleCloseSession = useCallback(
    (e: React.MouseEvent, sessionId: string) => {
      e.stopPropagation();
      closeAndRefocus(sessionId);
    },
    [closeAndRefocus]
  );

  const startRename = (session: { id: string; title: string }) => {
    renameCancelledRef.current = false;
    setRenamingId(session.id);
    setRenameValue(session.title);
  };

  const commitRename = (focusSessionId?: string) => {
    if (!renameCancelledRef.current && renamingId && renameValue.trim()) {
      renameSession(renamingId, renameValue.trim());
    }
    renameCancelledRef.current = false;
    setRenamingId(null);
    if (focusSessionId) focusSessionOrNew(focusSessionId);
  };

  const cancelRename = (sessionId: string) => {
    renameCancelledRef.current = true;
    setRenamingId(null);
    focusSessionOrNew(sessionId);
  };

  useEffect(() => {
    if (renamingId && renameInputRef.current) {
      renameInputRef.current.focus();
      renameInputRef.current.select();
    }
  }, [renamingId]);

  const handleContextMenu = useCallback((e: React.MouseEvent, sessionId: string) => {
    e.preventDefault();
    setContextMenu({ sessionId, x: e.clientX, y: e.clientY });
  }, []);

  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [dragOverIndex, setDragOverIndex] = useState<number | null>(null);

  const handleDragStart = useCallback((e: React.DragEvent, index: number) => {
    setDragIndex(index);
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', String(index));
  }, []);

  // Only this strip's own tab drag may light a tab. The app has other drag
  // sources now (#271 moves the center panels by dragging their command bars),
  // and accepting any drag here showed a drop indicator for a gesture `handleDrop`
  // would refuse anyway. `dragIndex` is the strip's own state, so this stays
  // decoupled from whatever else the app learns to drag.
  const handleDragOver = useCallback(
    (e: React.DragEvent, index: number) => {
      if (dragIndex === null) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      setDragOverIndex(index);
    },
    [dragIndex]
  );

  const handleDrop = useCallback(
    (e: React.DragEvent, toIndex: number) => {
      e.preventDefault();
      if (dragIndex !== null && dragIndex !== toIndex) {
        reorderSessions(dragIndex, toIndex);
      }
      setDragIndex(null);
      setDragOverIndex(null);
    },
    [dragIndex, reorderSessions]
  );

  const handleDragEnd = useCallback(() => {
    setDragIndex(null);
    setDragOverIndex(null);
  }, []);

  const contextMenuSession = contextMenu
    ? terminalSessions.find((session) => session.id === contextMenu.sessionId)
    : undefined;

  // Keyed, so two ends that read the same are still two announcements.
  const status = (
    <div role="status" className={styles.srOnly}>
      {lastExit && <span key={lastExit.id}>{lastExit.text}</span>}
    </div>
  );

  const strip = (
    <>
      {terminalSessions.length > 0 && (
        <div
          className={styles.tabList}
          role="tablist"
          aria-label="Terminal sessions"
          onKeyDown={moveTabFocus}
        >
          {terminalSessions.map((session, index) => {
            const isActive = session.id === activeSessionId;
            const isRenaming = session.id === renamingId;
            const isDragging = dragIndex === index;
            const isDragOver = dragOverIndex === index && dragIndex !== index;
            // A forward drag lands after the target (the store removes the
            // dragged tab first), so its caret goes on the target's right.
            const landsAfter = isDragOver && dragIndex !== null && dragIndex < index;
            const sessionTabId = `terminal-session-tab-${session.id}`;
            const sessionPanelId = `terminal-session-panel-${session.id}`;

            return (
              <div
                key={session.id}
                className={`${styles.sessionTab} ${isActive ? styles.active : ''} ${isDragging ? styles.dragging : ''} ${isDragOver ? styles.dragOver : ''} ${landsAfter ? styles.dragOverAfter : ''} ${session.ended ? styles.ended : ''}`}
                draggable={!isRenaming}
                onDragStart={(e) => handleDragStart(e, index)}
                onDragOver={(e) => handleDragOver(e, index)}
                onDrop={(e) => handleDrop(e, index)}
                onDragEnd={handleDragEnd}
                onClick={() => setActiveSession(session.id)}
                onDoubleClick={() => startRename(session)}
                onContextMenu={(e) => handleContextMenu(e, session.id)}
                title={sessionLabel(session)}
              >
                <div
                  ref={(node) => {
                    if (node) sessionTabRefs.current.set(session.id, node);
                    else sessionTabRefs.current.delete(session.id);
                  }}
                  id={sessionTabId}
                  className={styles.sessionTabTarget}
                  role="tab"
                  tabIndex={isActive ? 0 : -1}
                  aria-label={sessionLabel(session)}
                  aria-selected={isActive}
                  aria-controls={sessionPanelId}
                  aria-haspopup="menu"
                  onKeyDown={(e) => {
                    if (e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey)) {
                      e.preventDefault();
                      const rect = e.currentTarget.getBoundingClientRect();
                      setContextMenu({ sessionId: session.id, x: rect.left, y: rect.bottom });
                    } else if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      setActiveSession(session.id);
                    }
                  }}
                >
                  <TerminalIcon aria-hidden="true" />
                  {!isRenaming && <span className={styles.sessionTabLabel}>{session.title}</span>}
                  {!isRenaming && session.ended && (
                    <span className={styles.sessionTabEnded}>
                      {describeExit(session.ended).word}
                    </span>
                  )}
                </div>
                {isRenaming && (
                  <input
                    ref={renameInputRef}
                    className={styles.sessionTabInput}
                    aria-label={`Rename ${session.title}`}
                    value={renameValue}
                    onChange={(e) => setRenameValue(e.target.value)}
                    onBlur={() => commitRename()}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        commitRename(session.id);
                      }
                      if (e.key === 'Escape') {
                        e.preventDefault();
                        cancelRename(session.id);
                      }
                    }}
                    onClick={(e) => e.stopPropagation()}
                    onDoubleClick={(e) => e.stopPropagation()}
                    onContextMenu={(e) => e.stopPropagation()}
                  />
                )}
                <button
                  type="button"
                  className={styles.sessionTabClose}
                  onClick={(e) => handleCloseSession(e, session.id)}
                  onDoubleClick={(e) => e.stopPropagation()}
                  onContextMenu={(e) => e.stopPropagation()}
                  aria-label={`Close ${session.title}`}
                >
                  &times;
                </button>
              </div>
            );
          })}
        </div>
      )}
      <button
        ref={newSessionButtonRef}
        type="button"
        className={styles.newSessionButton}
        onClick={createNewSession}
        aria-label="New terminal session"
        aria-disabled={locked}
        title="New Terminal"
      >
        <PlusIcon aria-hidden="true" />
      </button>
    </>
  );

  const panes = (
    <div className={styles.sessionsContainer}>
      {/* A new session's xterm opens here, at its panel's size, while its
          shell starts. React renders nothing inside. */}
      <div
        ref={startingBoxRef}
        className={`${styles.terminalContent} ${styles.startingTerminal}`}
      />
      {terminalSessions.map((session) => (
        <TerminalContent
          key={session.id}
          sessionId={session.id}
          isVisible={session.id === activeSessionId}
          tabId={`terminal-session-tab-${session.id}`}
          panelId={`terminal-session-panel-${session.id}`}
        />
      ))}
      {terminalSessions.length === 0 && (
        <button type="button" className={styles.terminalEmptyState} onClick={createNewSession}>
          No terminal sessions — click here or press + to open a shell in the workspace root
        </button>
      )}
    </div>
  );

  const menu = contextMenu && contextMenuSession && (
    <SessionContextMenu
      x={contextMenu.x}
      y={contextMenu.y}
      sessionTitle={contextMenuSession.title}
      onRename={() => {
        setContextMenu(null);
        startRename(contextMenuSession);
      }}
      onClose={() => {
        const sessionId = contextMenu.sessionId;
        setContextMenu(null);
        closeAndRefocus(sessionId);
      }}
      onTab={(reverse) => {
        // The session's tab is gone if the panel was switched to Output from
        // elsewhere while the menu was open.
        const tab = sessionTabRefs.current.get(contextMenu.sessionId) ?? tabFallback();
        if (tab) focusRelativeTabStop(tab, reverse);
        setContextMenu(null);
      }}
      onDismiss={(restoreFocus) => {
        const sessionId = contextMenu.sessionId;
        if (restoreFocus) sessionTabRefs.current.get(sessionId)?.focus();
        setContextMenu(null);
      }}
    />
  );

  return { status, strip, panes, menu };
}
