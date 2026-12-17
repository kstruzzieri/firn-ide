import { create } from 'zustand';
import { devtools } from 'zustand/middleware';

// How a terminal's shell ended, as the backend's terminal:exit reports it.
// signal is empty when the shell exited by itself.
export interface TerminalExit {
  exitCode: number;
  signal: string;
}

export interface TerminalSession {
  id: string;
  title: string;
  // Set once the shell has ended. The tab stays until the user closes it.
  ended?: TerminalExit;
}

// Where the terminals are, or are going, as Go publishes it
// (TerminalWindowState in app_terminal_window.go).
export interface TerminalWindowState {
  phase: 'docked' | 'opening' | 'moving' | 'undocked' | 'docking';
  move: number;
  revision: number;
  restorePending: boolean;
  restored: boolean;
  lost: boolean;
  stuck: boolean;
  reason: string;
}

interface TerminalStore {
  terminalSessions: TerminalSession[];
  activeTerminalSessionId: string | null;
  lastEndedTerminalSessionId: string | null;

  // The terminals are on their way to another window (#606). Their tabs stay as
  // they are until they have arrived or the move is called off.
  locked: boolean;
  windowState: TerminalWindowState;
  // The active terminal, or New without one, is to take focus once it is shown.
  focusWanted: boolean;
  // What a move says once it is over. The number tells two with one text apart.
  announcement: { id: number; text: string } | null;
  // A failure this window shows itself, for want of the main window's toasts.
  notice: string | null;

  addTerminalSession: (session: TerminalSession) => void;
  endTerminalSession: (sessionId: string, ended: TerminalExit) => void;
  removeTerminalSession: (sessionId: string) => void;
  setActiveTerminalSession: (sessionId: string) => void;
  renameTerminalSession: (sessionId: string, title: string) => void;
  reorderTerminalSessions: (fromIndex: number, toIndex: number) => void;
  announce: (text: string) => void;
}

// The terminals of this window. The main window and the undocked terminal window
// each have a store of their own, so this file imports no other store (#606).
export const useTerminalStore = create<TerminalStore>()(
  devtools(
    (set) => ({
      terminalSessions: [],
      activeTerminalSessionId: null,
      lastEndedTerminalSessionId: null,
      locked: false,
      windowState: {
        phase: 'docked',
        move: 0,
        revision: -1,
        restorePending: false,
        restored: false,
        lost: false,
        stuck: false,
        reason: '',
      },
      focusWanted: false,
      announcement: null,
      notice: null,

      addTerminalSession: (session) =>
        set(
          (state) => ({
            terminalSessions: [...state.terminalSessions, session],
            activeTerminalSessionId: session.id,
          }),
          false,
          'addTerminalSession'
        ),

      endTerminalSession: (sessionId, ended) =>
        set(
          (state) => ({
            terminalSessions: state.terminalSessions.map((s) =>
              s.id === sessionId ? { ...s, ended } : s
            ),
            lastEndedTerminalSessionId: sessionId,
          }),
          false,
          'endTerminalSession'
        ),

      removeTerminalSession: (sessionId) =>
        set(
          (state) => {
            const oldIndex = state.terminalSessions.findIndex((s) => s.id === sessionId);
            const newSessions = state.terminalSessions.filter((s) => s.id !== sessionId);
            let newActiveId = state.activeTerminalSessionId;
            if (state.activeTerminalSessionId === sessionId) {
              // Fall back to adjacent session: prefer left neighbor, then right, then null
              const fallbackIndex = Math.min(oldIndex, newSessions.length - 1);
              newActiveId = fallbackIndex >= 0 ? newSessions[fallbackIndex].id : null;
            }
            return { terminalSessions: newSessions, activeTerminalSessionId: newActiveId };
          },
          false,
          'removeTerminalSession'
        ),

      setActiveTerminalSession: (sessionId) =>
        set(
          (state) => (state.locked ? state : { activeTerminalSessionId: sessionId }),
          false,
          'setActiveTerminalSession'
        ),

      renameTerminalSession: (sessionId, title) =>
        set(
          (state) =>
            state.locked
              ? state
              : {
                  terminalSessions: state.terminalSessions.map((s) =>
                    s.id === sessionId ? { ...s, title } : s
                  ),
                },
          false,
          'renameTerminalSession'
        ),

      reorderTerminalSessions: (fromIndex, toIndex) =>
        set(
          (state) => {
            if (
              state.locked ||
              fromIndex === toIndex ||
              fromIndex < 0 ||
              toIndex < 0 ||
              fromIndex >= state.terminalSessions.length ||
              toIndex >= state.terminalSessions.length
            ) {
              return state;
            }
            const sessions = [...state.terminalSessions];
            const [moved] = sessions.splice(fromIndex, 1);
            sessions.splice(toIndex, 0, moved);
            return { terminalSessions: sessions };
          },
          false,
          'reorderTerminalSessions'
        ),

      announce: (text) =>
        set(
          (state) => ({ announcement: { id: (state.announcement?.id ?? 0) + 1, text } }),
          false,
          'announce'
        ),
    }),
    { name: 'terminal-store' }
  )
);

// Another window has the terminals.
export const useTerminalsElsewhere = () =>
  useTerminalStore(({ windowState: { phase } }) => phase === 'undocked' || phase === 'docking');
export const useTerminalSessions = () => useTerminalStore((state) => state.terminalSessions);
export const useActiveTerminalSessionId = () =>
  useTerminalStore((state) => state.activeTerminalSessionId);
export const useActiveTerminalSession = () =>
  useTerminalStore((state) => {
    const id = state.activeTerminalSessionId;
    return id ? (state.terminalSessions.find((s) => s.id === id) ?? null) : null;
  });
