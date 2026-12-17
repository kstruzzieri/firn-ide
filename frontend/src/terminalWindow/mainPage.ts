import { errorText } from '../components/Terminal/terminalRegistry';
import { useIDEStore } from '../stores/ideStore';
import { useTerminalStore, type TerminalWindowState } from '../stores/terminalStore';
import {
  DockTerminalWindow,
  FocusTerminalWindow,
  OpenTerminalWindow,
  PostTerminalWindowMessage,
} from '../wails/bindings';
import { welcomeTerminals } from './arrival';
import { mainTerminalHost } from './mainHost';
import { followMoves, refreshState } from './move';

// The main window's part in moving the terminals (#606).

const say = mainTerminalHost.say;
const tell = (err: unknown) => say(errorText(err));

let started = false;
// The user asked for the terminals without their window.
let dockingAnyway = false;

/** Follows the moves, and opens the window again if it was open at the last quit. */
export function startMainPage() {
  // Once: React runs effects twice in development.
  if (started) return;
  started = true;
  followMoves({ satellite: false, say, arrived, left, told });

  const postWorkspace = (path: string) =>
    PostTerminalWindowMessage({ kind: 'workspace', move: 0, payload: path }).catch(tell);
  void postWorkspace(mainTerminalHost.workspacePath());
  useIDEStore.subscribe((state, previous) => {
    const path = state.workspace?.path ?? '';
    if (path !== (previous.workspace?.path ?? '')) void postWorkspace(path);
  });

  // The panel offers to dock without a window that does not answer.
  useTerminalStore.subscribe(({ windowState }, previous) => {
    if (windowState.stuck && !previous.windowState.stuck) {
      useIDEStore.getState().showTerminalPanel();
    }
  });

  void refreshState().then(() => {
    if (useTerminalStore.getState().windowState.restorePending) undockTerminals();
  });
}

function arrived({ lost }: TerminalWindowState) {
  useIDEStore.getState().showTerminalPanel();
  if (lost) {
    say(
      'The terminal window was lost. Its shells are still running, without their earlier output.'
    );
    // The button is gone, and focus with it. A window that was lost by itself
    // takes no focus from the editor, nor does one the user did not wait for.
    if (dockingAnyway && document.activeElement === document.body) {
      useTerminalStore.setState({ focusWanted: true });
    }
    dockingAnyway = false;
  } else {
    welcomeTerminals('Terminal docked');
  }
}

function left({ restored }: TerminalWindowState) {
  const { activeTerminalTab, isBottomPanelCollapsed, toggleBottomPanel } = useIDEStore.getState();
  // The panel has nothing more to show, and the editor can use its height.
  if (!restored && activeTerminalTab === 'terminal' && !isBottomPanelCollapsed) toggleBottomPanel();
}

function told(kind: string) {
  if (kind === 'command') mainTerminalHost.commandFinished();
  if (kind === 'left') mainTerminalHost.left();
}

export function undockTerminals() {
  OpenTerminalWindow().catch(tell);
}

export function dockTerminals() {
  DockTerminalWindow(false).catch(tell);
}

/** Docks without a window that does not answer, and without its output. */
export function dockTerminalsAnyway() {
  dockingAnyway = true;
  DockTerminalWindow(true).catch((err: unknown) => {
    dockingAnyway = false;
    tell(err);
  });
}

export function focusTerminalWindow() {
  FocusTerminalWindow().catch(tell);
}

/** Does nothing while the terminals are on their way. */
export function toggleTerminalWindow() {
  const { phase } = useTerminalStore.getState().windowState;
  if (phase === 'docked') undockTerminals();
  else if (phase === 'undocked') dockTerminals();
}
