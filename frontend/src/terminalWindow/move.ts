import {
  copySession,
  dropReceived,
  findHole,
  giveUpSessions,
  holdOutput,
  installSessions,
  listSessions,
  newSessionSettled,
  receiveSession,
  recoverSessions,
  releaseInput,
  resumeOutput,
  type MovedSession,
  type SessionList,
} from '../components/Terminal/terminalRegistry';
import type { TerminalInput } from '../components/Terminal/inputQueue';
import { useTerminalStore, type TerminalWindowState } from '../stores/terminalStore';
import {
  GetTerminalWindowState,
  ListTerminals,
  PostTerminalWindowMessage,
} from '../wails/bindings';
import { EventsOn } from '../wails/runtime';

/**
 * Moving the terminals between the main window and their own (#606), for either
 * window's page.
 *
 * Go decides (app_terminal_window.go): a page acts on the state Go sends, and
 * says what it has done. The window that has the terminals sends copies and goes
 * on if the move is called off; the other one holds the terminals' output until
 * Go says that the move happened. Every wait can end in another state, so what
 * follows one checks that its move is still the one under way.
 */

const STATE_EVENT = 'terminal:window-state';
const MESSAGE_EVENT = 'terminal:window-message';

// Go gives up on a terminal window it has not heard from for 10 seconds.
const ALIVE_INTERVAL = 2000;
// A terminal can be asked for just before a move, and its shell waits for the
// user's login environment.
const NEW_SESSION_WAIT = 8000;

export interface MovePage {
  // This is the terminal window, not the main one.
  satellite: boolean;
  say(message: string): void;
  // This window got the terminals.
  arrived(state: TerminalWindowState): void;
  // This window gave the terminals away.
  left(state: TerminalWindowState): void;
  // A message that is not about a move.
  told(kind: string, payload: unknown): void;
}

interface Message {
  kind: string;
  move: number;
  payload: unknown;
}

interface Move {
  number: number;
  sending: boolean;
  // For the window the terminals go to: what it is to get, and what it still
  // has not.
  list: SessionList | null;
  missing: Set<string>;
  drawing: Promise<void>;
  // The move happened.
  done: boolean;
  // The input the other window had not sent, if it came before Go's word that
  // the move happened.
  rest: Record<string, TerminalInput[]> | null;
  alive: ReturnType<typeof setInterval> | undefined;
}

let page: MovePage;
let move: Move | null = null;
// Messages of a move this page has not heard of yet. Go sends a message straight
// to its window, and a state through the queue of all events.
const early: Message[] = [];
// The last list the terminal window reported, for a window that is lost.
let known: SessionList = { sessions: [], activeId: null, closing: [] };

const stateNow = () => useTerminalStore.getState().windowState;
const isCurrent = (candidate: Move) => move === candidate && !candidate.done;
const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Sends a message of the move this page is in. */
export function post(kind: string, payload: unknown = null): Promise<void> {
  return PostTerminalWindowMessage({ kind, move: stateNow().move, payload });
}

/** Follows the moves from here on. A page does this once. */
export function followMoves(followed: MovePage) {
  page = followed;
  EventsOn<TerminalWindowState>(STATE_EVENT, applyState);
  EventsOn<Message>(MESSAGE_EVENT, receiveMessage);
}

/** Asks Go for the state, in case this page missed or misread one. */
export async function refreshState() {
  try {
    applyState(await GetTerminalWindowState());
  } catch (err) {
    page.say(`The terminal window's state is unknown: ${errorText(err)}`);
  }
}

export function applyState(
  next: TerminalWindowState | Awaited<ReturnType<typeof GetTerminalWindowState>>
) {
  const state = next as TerminalWindowState;
  const last = stateNow();
  // Go counts every change, so this one was overtaken.
  if (state.revision <= last.revision) return;
  useTerminalStore.setState({ windowState: state });

  const { phase } = state;
  if (move && !move.done && move.number < state.move && !state.lost) callOffMove(move);
  const away = page.satellite ? phase === 'docked' : phase === 'undocked';
  if (phase === 'moving' || phase === 'docking') {
    if (move?.number !== state.move)
      beginMove(state.move, (phase === 'docking') === page.satellite);
  } else if (move && !move.done && move.number === state.move) {
    if (move.sending === away) void finishMove(move, state);
    else callOffMove(move);
  } else if (state.lost && !page.satellite) {
    void recover(state);
  } else if (last.revision < 0 && away) {
    // The main window's page started over, in development, with the terminals
    // in their own window.
    dropReceived();
  }
  if (state.reason) page.say(state.reason);
  for (const message of early.splice(0)) receiveMessage(message);
}

// ── A move ──────────────────────────────────────────────────────────────────

function beginMove(number: number, sending: boolean) {
  endMove();
  move = {
    number,
    sending,
    list: null,
    missing: new Set(),
    drawing: Promise.resolve(),
    done: false,
    rest: null,
    alive: page.satellite
      ? setInterval(() => void post('alive').catch(() => {}), ALIVE_INTERVAL)
      : undefined,
  };
  if (sending) void send(move);
  else holdOutput();
}

function endMove() {
  clearInterval(move?.alive);
  move = null;
}

async function send(current: Move) {
  useTerminalStore.setState({ locked: true });
  try {
    await Promise.race([
      newSessionSettled(),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error('A new terminal is still starting.')), NEW_SESSION_WAIT)
      ),
    ]);
    if (!isCurrent(current)) return;
    holdOutput();
    const list = listSessions();
    known = list;
    await post('list', list);
    for (const { id } of list.sessions) {
      const copied = await copySession(id);
      if (!isCurrent(current)) return;
      await post('copy', copied);
    }
  } catch (err) {
    await abort(current, err);
  }
}

// Asks Go to call the move off. If Go has another view of it, that one counts.
async function abort(current: Move, err: unknown) {
  if (!isCurrent(current)) return;
  try {
    await post('abort', { reason: `The terminals stayed where they were: ${errorText(err)}` });
  } catch {
    await refreshState();
  }
}

function receiveMessage(message: Message) {
  const state = stateNow();
  if (!isMoveKind(message.kind)) {
    page.told(message.kind, message.payload);
    if (message.kind === 'sessions') known = message.payload as SessionList;
    return;
  }
  if (message.move > state.move) early.push(message);
  if (message.move !== state.move || !move || move.sending) return;
  const current = move;
  switch (message.kind) {
    case 'list':
      current.list = message.payload as SessionList;
      current.missing = new Set(current.list.sessions.map(({ id }) => id));
      void confirmArrival(current);
      break;
    case 'copy': {
      const copied = message.payload as MovedSession;
      // One at a time, in the order they came.
      current.drawing = current.drawing.then(async () => {
        if (!isCurrent(current)) return;
        try {
          await receiveSession(copied);
          current.missing.delete(copied.id);
          await confirmArrival(current);
        } catch (err) {
          await abort(current, err);
        }
      });
      break;
    }
    case 'rest':
      current.rest = message.payload as Record<string, TerminalInput[]>;
      if (current.done) releaseRest(current);
      break;
  }
}

const isMoveKind = (kind: string) => kind === 'list' || kind === 'copy' || kind === 'rest';

// Tells Go once every terminal is here, and nothing is missing from its output.
async function confirmArrival(current: Move) {
  if (!isCurrent(current) || !current.list || current.missing.size > 0) return;
  const hole = findHole(current.list.sessions);
  if (hole) {
    await abort(current, `some output of ${hole} did not arrive.`);
    return;
  }
  try {
    await post('installed');
  } catch {
    await refreshState();
  }
}

async function finishMove(current: Move, state: TerminalWindowState) {
  current.done = true;
  clearInterval(current.alive);
  if (current.sending) {
    page.left(state);
    const rest = await giveUpSessions();
    if (move === current) move = null;
    useTerminalStore.setState({ locked: false });
    // Go tells the other window itself if this does not reach it.
    await post('rest', rest).catch(() => {});
    return;
  }
  installSessions(current.list ?? { sessions: [], activeId: null, closing: [] });
  page.arrived(state);
  if (current.rest) releaseRest(current);
}

function releaseRest(current: Move) {
  releaseInput(current.rest ?? {});
  if (move === current) move = null;
}

function callOffMove(current: Move) {
  endMove();
  if (current.sending) {
    resumeOutput();
    useTerminalStore.setState({ locked: false });
  } else {
    dropReceived();
  }
}

// ── A window that is lost ───────────────────────────────────────────────────

async function recover(state: TerminalWindowState) {
  endMove();
  dropReceived();
  holdOutput();
  try {
    const shells = await ListTerminals();
    if (stateNow().revision !== state.revision) return;
    recoverSessions(shells ?? [], known);
    page.arrived(state);
  } catch (err) {
    resumeOutput();
    page.say(`The terminals could not be brought back: ${errorText(err)}`);
  }
}
