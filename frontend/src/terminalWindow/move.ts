import {
  copySession,
  dropReceived,
  errorText,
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
  type RemainingInput,
  type SessionList,
} from '../components/Terminal/terminalRegistry';
import { useTerminalStore, type TerminalWindowState } from '../stores/terminalStore';
import {
  FetchTerminalWindowPayload,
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

// Go gives up on a terminal window it has not heard from for 10 seconds. A move
// that gets nowhere in a minute is given up too.
const ALIVE_INTERVAL = 2000;
const ALIVE_LIMIT = 30;
// A call can fail on its way to Go or back.
const TRANSFER_TRIES = 3;
const RETRY_WAIT = 1000;
// Go allows three seconds each for sending and fetching the remaining input.
// The message itself, or the reply to a fetch, may never arrive.
const HANDOVER_WAIT = 6000;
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
  // undefined while waiting, null when delivery could not be confirmed.
  rest: RemainingInput | null | undefined;
  handover?: ReturnType<typeof setTimeout>;
  // What to say about copies that do not have all of their history.
  shortened: string[];
  alive: ReturnType<typeof setInterval> | undefined;
}

let page: MovePage;
let move: Move | null = null;
// Messages of a move this page has not heard of yet. Go sends a message straight
// to its window, and a state through the queue of all events.
const early: Message[] = [];
// The last list the terminal window reported, for a window that is lost.
let known: SessionList = { sessions: [], activeId: null, closing: [] };
// Done once the shells of a lost window have their terminals again.
let recovered: Promise<void> = Promise.resolve();
let recovering = false;

const stateNow = () => useTerminalStore.getState().windowState;
const isCurrent = (candidate: Move) => move === candidate && !candidate.done;
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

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
  // Go can stop waiting for the acknowledgement before our timer fires. Never
  // carry the tail of an uncertain line into the next move.
  if (move?.done && !move.sending && move.number < state.move) releaseRest(move);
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
    recovered = recover(state);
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
    rest: undefined,
    shortened: [],
    alive: page.satellite ? keepAlive() : undefined,
  };
  if (sending) void send(move);
  else holdOutput();
}

function keepAlive() {
  let beats = 0;
  const alive = setInterval(() => {
    beats += 1;
    if (beats > ALIVE_LIMIT) clearInterval(alive);
    else void post('alive').catch(() => {});
  }, ALIVE_INTERVAL);
  return alive;
}

function endMove() {
  clearInterval(move?.alive);
  clearTimeout(move?.handover);
  move = null;
}

async function send(current: Move) {
  useTerminalStore.setState({ locked: true });
  try {
    await Promise.race([
      Promise.all([recovered, newSessionSettled()]),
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

// Go sends the number of a payload that may be large, and keeps it to be fetched.
async function fetchPayload<T>(number: unknown): Promise<T> {
  for (let tries = 1; ; tries += 1) {
    try {
      return (await FetchTerminalWindowPayload(number as number)) as T;
    } catch (err) {
      if (tries === TRANSFER_TRIES) throw err;
    }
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
  // One at a time, in the order they came.
  current.drawing = current.drawing.then(() =>
    message.kind === 'rest'
      ? receiveRest(current, message.payload)
      : receivePart(current, message.kind, message.payload)
  );
}

async function receivePart(current: Move, kind: string, number: unknown) {
  if (!isCurrent(current)) return;
  try {
    if (kind === 'list') {
      current.list = await fetchPayload<SessionList>(number);
      current.missing = new Set(current.list.sessions.map(({ id }) => id));
    } else {
      const moved = await fetchPayload<MovedSession>(number);
      if (!isCurrent(current)) return;
      await receiveSession(moved);
      current.missing.delete(moved.id);
      const { kept } = moved.copy;
      if (kept !== undefined) {
        current.shortened.push(
          `${moved.title} was too large to move whole. It kept its last ${kept} lines of history.`
        );
      }
    }
    await confirmArrival(current);
  } catch (err) {
    await abort(current, err);
  }
}

async function receiveRest(current: Move, number: unknown) {
  if (move !== current || current.rest !== undefined) return;
  const rest = await fetchPayload<RemainingInput | null>(number).catch(() => null);
  if (move !== current) return;
  current.rest = rest;
  if (current.done) releaseRest(current);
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
  // The commit event can arrive even if the reply to this call never does.
  // Leave the message queue free to take the remaining input.
  void post('installed').catch(refreshState);
}

async function finishMove(current: Move, state: TerminalWindowState) {
  current.done = true;
  clearInterval(current.alive);
  if (current.sending) {
    page.left(state);
    const rest = await giveUpSessions();
    // A lost window may already have started recovery or another move.
    if (move !== current) return;
    move = null;
    useTerminalStore.setState({ locked: false });
    // Go accepts only the first handover for this move, even if the reply
    // was lost. Retry the transfer, never a write to the shell.
    for (let tries = 1; ; tries += 1) {
      try {
        await PostTerminalWindowMessage({ kind: 'rest', move: current.number, payload: rest });
        return;
      } catch {
        // On failure Go sends null when its deadline expires.
        if (tries === TRANSFER_TRIES || stateNow().move !== current.number) return;
      }
    }
  }
  installSessions(current.list ?? { sessions: [], activeId: null, closing: [] });
  // The last move away locked the tabs, and may not have ended here yet.
  useTerminalStore.setState({ locked: false });
  page.arrived(state);
  if (current.shortened.length > 0) page.say(current.shortened.join(' '));
  if (current.rest !== undefined) releaseRest(current);
  else current.handover = setTimeout(() => releaseRest(current), HANDOVER_WAIT);
}

function releaseRest(current: Move) {
  endMove();
  releaseInput(current.rest ?? null);
  // Go starts no other move before this, or gives up waiting for it.
  void post('released').catch(() => {});
}

function callOffMove(current: Move) {
  endMove();
  if (current.sending) {
    // With nothing to go on with yet, the recovery below does both.
    if (recovering) return;
    resumeOutput();
    useTerminalStore.setState({ locked: false });
  } else {
    dropReceived();
  }
}

// ── A window that is lost ───────────────────────────────────────────────────

async function recover(state: TerminalWindowState) {
  recovering = true;
  endMove();
  dropReceived();
  holdOutput();
  // A terminal made now would be lost when the others come back.
  useTerminalStore.setState({ locked: true });
  let shells: Awaited<ReturnType<typeof ListTerminals>> | null = null;
  for (let tries = 1; shells === null; tries += 1) {
    try {
      shells = (await ListTerminals()) ?? [];
    } catch (err) {
      if (tries === 1) {
        page.say(`The terminals are not back yet. Firn is still trying: ${errorText(err)}`);
      }
      await wait(RETRY_WAIT);
    }
  }
  recovering = false;
  recoverSessions(shells, known);
  // A move that is waiting for this has its own lock.
  if (!move) useTerminalStore.setState({ locked: false });
  page.arrived(state);
}
