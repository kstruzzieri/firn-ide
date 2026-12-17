import {
  ensureGlobalTerminalListener,
  holdOutput,
  listSessions,
  setTerminalHost,
} from '../components/Terminal/terminalRegistry';
import { useTerminalStore } from '../stores/terminalStore';
import { AttachTerminalWindow, DockTerminalWindow } from '../wails/bindings';
import { welcomeTerminals } from './arrival';
import { applyState, followMoves, post } from './move';

// The terminal window's part in moving the terminals (#606).

const say = (notice: string) => useTerminalStore.setState({ notice });
const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

let started = false;
let workspacePath = '';

/** Takes the terminals over from the main window. */
export function startSatellitePage() {
  // Once: React runs effects twice in development, and Go takes a second attach
  // for a page that has lost its terminals.
  if (started) return;
  started = true;

  // The main window does what this one has no stores for. If it does not hear
  // this, the next command or the next file change refreshes Git all the same.
  const tellMain = (kind: string) => void post(kind).catch(() => {});
  setTerminalHost({
    say,
    commandFinished: () => tellMain('command'),
    left: () => tellMain('left'),
    workspacePath: () => workspacePath,
  });
  // Before Go hears of this page: what comes after that has to be here.
  holdOutput();
  ensureGlobalTerminalListener();
  followMoves({
    satellite: true,
    say,
    arrived: ({ restored }) => {
      if (!restored) welcomeTerminals('Terminal moved to its own window');
    },
    left: () => {},
    told: (kind, payload) => {
      if (kind === 'workspace') workspacePath = payload as string;
    },
  });

  // So that the main window can name the tabs again if this window is lost.
  useTerminalStore.subscribe((state, previous) => {
    const changed =
      state.terminalSessions !== previous.terminalSessions ||
      state.activeTerminalSessionId !== previous.activeTerminalSessionId;
    if (!changed || state.windowState.phase !== 'undocked') return;
    void post('sessions', listSessions()).catch(() => {});
  });

  AttachTerminalWindow().then(
    ({ state, workspace }) => {
      workspacePath = (workspace as string | null) ?? '';
      applyState(state);
    },
    (err: unknown) => say(errorText(err))
  );
}

export function dockFromWindow() {
  DockTerminalWindow(false).catch((err: unknown) => say(errorText(err)));
}
