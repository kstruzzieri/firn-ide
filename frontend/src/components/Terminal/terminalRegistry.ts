// Terminal session state that outlives TerminalContent: the output routing
// for every PTY and each session's xterm. It is kept out of Terminal.tsx so
// that a Fast Refresh of the component module re-runs none of it; a second
// registry would open a second xterm over a session's live one (#275).

import { Terminal as XTerm } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import type { SerializeAddon } from '@xterm/addon-serialize';
import {
  useTerminalStore,
  type TerminalExit,
  type TerminalSession,
} from '../../stores/terminalStore';
import {
  CloseTerminal,
  CreateTerminal,
  ResizeTerminal,
  WriteTerminal,
  WriteTerminalBinary,
} from '../../wails/bindings';
import { EventsOn } from '../../wails/runtime';
import { InputQueue, type TerminalInput } from './inputQueue';
import { createShellIntegration, type ShellIntegration } from './shellIntegration';
import {
  copyTerminal,
  createSerializer,
  drawCopy,
  noteFullScreen,
  OutputTail,
  type TerminalCopy,
} from './terminalCopy';
import { XTERM_OPTIONS } from './xtermConfig';
import { MONO_FALLBACK_STACK, MONO_FONT_FACE, MONO_FONT_STACK } from '../../utils/fonts';

// The line in the status bar that says which keys leave a terminal.
export const EXIT_HINT_ID = 'terminal-exit-hint';

// Gutter marker / separator colors for shell-integration decorations.
const SHELL_INTEGRATION_COLORS = {
  fail: '#F87171', // red-400 — failed command
  ok: '#334155', // slate-700 — succeeded command (neutral)
  separator: 'rgba(148, 163, 184, 0.18)', // slate-400 @ low alpha
};

// What the terminals need from the window they are in. The main window answers
// from its own stores. The undocked terminal window has none of those, and
// passes the rest on to the main window (#606).
export interface TerminalHost {
  // Shows a failure to the user.
  say(message: string, sticky?: boolean): void;
  // A command finished in a terminal.
  commandFinished(): void;
  // Focus left the terminals.
  left(): void;
  // The folder a new shell starts in.
  workspacePath(): string;
}

let host: TerminalHost | null = null;

export function setTerminalHost(next: TerminalHost) {
  host = next;
}

export const errorText = (err: unknown) =>
  err instanceof Error ? err.message : String(err ?? 'Unknown error');

// A terminal's events are numbered from 1, its exit included (#606).
type TerminalEvent = { seq: number } & ({ data: string } | { exit: TerminalExit });

// What this window does with the terminals' events. Wails sends them to every
// window, and only the one that shows the terminals draws them (#606).
//   draw: they go to their terminals.
//   hold: they are kept, while the terminals are on their way in or out.
//   ignore: another window draws them.
let output: 'draw' | 'hold' | 'ignore' = 'draw';
let held: Array<[sessionId: string, event: TerminalEvent]> = [];

// Holds a session's events until its xterm takes them. The backend sends the
// first ones (the shell's prompt, rc output) before CreateTerminal has returned
// the session's ID.
const earlyEvents = new Map<string, TerminalEvent[]>();
const eventListeners = new Map<string, (event: TerminalEvent) => void>();
// Sessions the user closed whose shell is still ending. Its final bytes can
// arrive after the close, and with no listener left to drain them a buffer
// would sit under an ID the backend never reuses. An ID not yet in the store is
// not here, so early events still buffer. The exit is a session's last event
// and takes its ID out again.
const closedSessionIds = new Set<string>();

let listening = false;

export function ensureGlobalTerminalListener() {
  if (listening) return;
  listening = true;
  EventsOn('terminal:output', (evt: { termId: string; seq: number; data: string }) => {
    if (evt?.termId) receive(evt.termId, { seq: evt.seq, data: evt.data ?? '' });
  });
  EventsOn('terminal:exit', (evt: { termId: string; seq: number } & TerminalExit) => {
    if (!evt?.termId) return;
    receive(evt.termId, {
      seq: evt.seq,
      exit: { exitCode: evt.exitCode, signal: evt.signal },
    });
  });
}

function receive(sessionId: string, event: TerminalEvent) {
  if (output === 'draw') deliver(sessionId, event);
  else if (output === 'hold') held.push([sessionId, event]);
}

function deliver(sessionId: string, event: TerminalEvent) {
  const listener = eventListeners.get(sessionId);
  if (listener) {
    listener(event);
  } else if (!closedSessionIds.has(sessionId)) {
    const early = earlyEvents.get(sessionId);
    if (early) early.push(event);
    else earlyEvents.set(sessionId, [event]);
  }
  if ('exit' in event) closedSessionIds.delete(sessionId);
}

function drawHeld() {
  output = 'draw';
  for (const [sessionId, event] of held.splice(0)) deliver(sessionId, event);
}

function attachSessionListener(sessionId: string, listener: (event: TerminalEvent) => void) {
  eventListeners.set(sessionId, listener);
  earlyEvents.get(sessionId)?.forEach(listener);
  earlyEvents.delete(sessionId);
}

const findSession = (sessionId: string) =>
  useTerminalStore.getState().terminalSessions.find((session) => session.id === sessionId);

export function cleanupSessionBuffers(sessionId: string) {
  if (!findSession(sessionId)?.ended) closedSessionIds.add(sessionId);
  earlyEvents.delete(sessionId);
  eventListeners.delete(sessionId);
}

interface OpenedTerminal {
  term: XTerm;
  fitAddon: FitAddon;
  serializer: SerializeAddon;
  shellIntegration: ShellIntegration;
  // Null until the backend has started the shell and named its session.
  sessionId: string | null;
  // True once the xterm is in its session's panel rather than the box it was
  // opened in.
  shown: boolean;
  // True once the output that came before the session had its ID is drawn. The
  // shell wrote it for the size it started at, so the xterm keeps that size
  // until then.
  ready: boolean;
  disposed: boolean;
  // The last event it took. Null takes whichever comes first.
  through: number | null;
  // The unfinished escape sequence its output ends in, if it does.
  tail: OutputTail;
  // Resolves once the line that says how the shell ended is drawn.
  ending: Promise<void> | null;
  input: InputQueue;
  // Resizes still to be made, in order.
  resizes: Promise<void>;
  failing: Set<CallKind>;
}

type CallKind = 'input' | 'resize';

// Each session's xterm lives here rather than in TerminalContent: IDEShell
// unmounts the whole bottom panel on collapse, and disposing the xterm there
// threw away its scrollback (#275). Its lifetime follows the session's place
// in the store, so it is disposed when the session leaves terminalSessions.
const retainedTerminals = new Map<string, OpenedTerminal>();
let followingSessions = false;
// Sessions whose xterm takes keyboard focus once it is shown: only one the user
// just created, never one remounted by a panel expand or shown by a tab switch
// (#276).
const pendingFocus = new Set<string>();

// Keeps each xterm in step with its session in the store: the input is named
// after the session's title, and the xterm goes when the session does.
function followSessions() {
  if (followingSessions) return;
  followingSessions = true;
  useTerminalStore.subscribe((state, prev) => {
    if (state.terminalSessions === prev.terminalSessions) return;
    for (const [sessionId, retained] of retainedTerminals) {
      const session = state.terminalSessions.find(({ id }) => id === sessionId);
      if (session) {
        nameInput(retained, session.title);
        continue;
      }
      eventListeners.delete(sessionId);
      disposeTerminal(retained);
      retainedTerminals.delete(sessionId);
    }
  });
}

const nameInput = ({ term }: OpenedTerminal, title: string) =>
  term.textarea?.setAttribute('aria-label', `${title} input`);

// Opens the xterm for a session whose shell has yet to start, in a box laid out
// like the session's panel. The shell is then started at this xterm's size, so
// its first prompt fits (#562 C2), and output that arrives before the session is
// shown is laid out at that size too. Pass it to adoptTerminal, or to
// disposeTerminal if the shell does not start.
export function openTerminal(box: HTMLElement): OpenedTerminal {
  const opened = createTerminal();
  openIn(opened, box);
  fitXterm(opened);
  return opened;
}

function openIn({ term }: OpenedTerminal, box: HTMLElement) {
  term.open(box);
  term.textarea?.setAttribute('aria-describedby', EXIT_HINT_ID);
}

// An xterm that is not on the page yet. It draws what it is given all the same.
function createTerminal(size?: { rows: number; cols: number }): OpenedTerminal {
  // xterm measures its cell size once, from whatever font is drawable at open.
  // Opened before the bundled mono face has loaded (#656), it would lay every
  // cell out with the fallback's metrics, so open on the fallback outright and
  // switch when the face arrives: a fontFamily change makes xterm re-measure.
  const monoFont = `${XTERM_OPTIONS.fontWeight} ${XTERM_OPTIONS.fontSize}px "${MONO_FONT_FACE}"`;
  const monoReady = document.fonts?.check(monoFont) ?? true;
  const term = new XTerm({
    ...XTERM_OPTIONS,
    ...(monoReady ? {} : { fontFamily: MONO_FALLBACK_STACK }),
    ...size,
  });
  const fitAddon = new FitAddon();
  term.loadAddon(fitAddon);
  // Register the OSC 133 handler before any output, so early shell-integration
  // sequences (prompt/exit markers) are parsed, not printed.
  // A finished command may have changed only the index or HEAD (git rm
  // --cached, commit, checkout), which no watched file reports (#602).
  const shellIntegration = createShellIntegration(term, SHELL_INTEGRATION_COLORS, () =>
    host?.commandFinished()
  );
  const opened: OpenedTerminal = {
    term,
    fitAddon,
    serializer: createSerializer(term),
    shellIntegration,
    sessionId: null,
    shown: false,
    ready: false,
    disposed: false,
    through: 0,
    tail: new OutputTail(),
    ending: null,
    input: new InputQueue((input) => sendInput(opened, input), true),
    resizes: Promise.resolve(),
    failing: new Set(),
  };
  if (!monoReady) {
    document.fonts.load(monoFont).then(
      () => {
        // The session may have closed while the face loaded.
        if (opened.disposed) return;
        term.options.fontFamily = MONO_FONT_STACK;
        fitSession(opened);
      },
      (error: unknown) => {
        // The terminal stays usable on the system monospace face.
        console.warn('Terminal font failed to load:', MONO_FONT_FACE, error);
      }
    );
  }
  return opened;
}

export function disposeTerminal(opened: OpenedTerminal) {
  opened.disposed = true;
  opened.shellIntegration.dispose();
  opened.term.dispose();
}

// Gives an opened xterm the session the backend started for it, and the session
// its tab. The session goes into the store before its early events are replayed,
// because one of them can be the exit of a shell that ended at once.
export function adoptTerminal(opened: OpenedTerminal, session: { id: string; title: string }) {
  opened.sessionId = session.id;
  retain(opened, session.id);
  useTerminalStore.getState().addTerminalSession(session);
  listen(opened, session.id);
  takeInput(opened);
  fitWhenDrawn(opened);
}

function retain(opened: OpenedTerminal, sessionId: string) {
  retainedTerminals.set(sessionId, opened);
  followSessions();
}

// Output keeps flowing into the xterm while the panel is collapsed.
function listen(opened: OpenedTerminal, sessionId: string) {
  attachSessionListener(sessionId, (event) => {
    const { through } = opened;
    // A copy of the terminal had it already.
    if (through !== null && event.seq <= through) return;
    // CAN ends a sequence the lost output may have begun.
    if (through !== null && event.seq > through + 1) {
      opened.term.write('\x18\r\n[Some output was lost here]\r\n');
      opened.tail = new OutputTail();
    }
    opened.through = event.seq;
    if ('exit' in event) {
      // It can be known already, for a terminal that was brought back.
      if (!findSession(sessionId)?.ended) endTerminal(opened, sessionId, event.exit);
    } else {
      opened.tail.add(event.data);
      opened.term.write(event.data);
    }
  });
}

function takeInput({ term, input }: OpenedTerminal) {
  term.onData((text) => input.add({ text }));
  // Mouse reports in the original encoding are bytes, one per character of
  // data. Wails carries bytes as base64.
  term.onBinary((data) => input.add({ bytes: btoa(data) }));
}

// The size has to wait for what was written for another one.
function fitWhenDrawn(opened: OpenedTerminal) {
  opened.term.write('', () => {
    opened.ready = true;
    fitSession(opened);
  });
}

// Shows a session's xterm in container, its panel.
export function acquireTerminal(sessionId: string, container: HTMLElement) {
  // Every session in the store came through adoptTerminal; only a hot reload of
  // this module in development forgets them.
  const retained = retainedTerminals.get(sessionId);
  if (!retained) return;
  const { element } = retained.term;
  if (!element) {
    // It came from another window.
    openIn(retained, container);
    noteFullScreen(retained.term);
    nameInput(retained, findSession(sessionId)?.title ?? '');
  } else if (element.parentElement !== container) {
    // open() on an opened xterm is a no-op, so move its element by hand. Not
    // within the same container: StrictMode replays this on mount, and the
    // move would blur the input a new session just focused (#276).
    container.appendChild(element);
  }
  retained.shown = true;
  fitSession(retained);
  if (pendingFocus.delete(sessionId)) retained.term.focus();
}

function nextTerminalTitle(sessions: TerminalSession[]) {
  const usedNumbers = new Set<number>();
  for (const { title } of sessions) {
    const match = /^Terminal (\d+)$/.exec(title);
    if (match) usedNumbers.add(Number(match[1]));
  }
  let nextNumber = 1;
  while (usedNumbers.has(nextNumber)) nextNumber += 1;
  return `Terminal ${nextNumber}`;
}

// The new terminal being started, if any: one at a time. It is kept here
// because the panel that asked for it can be gone before the shell is up.
let creating: Promise<void> | null = null;

// Starts a shell for an xterm opened in box, and gives it focus if that is still
// wanted once the shell is up.
export function createSession(box: HTMLElement, focusWanted: () => boolean) {
  if (useTerminalStore.getState().locked) return;
  creating ??= startSession(box, focusWanted).finally(() => {
    creating = null;
  });
}

async function startSession(box: HTMLElement, focusWanted: () => boolean) {
  let opened: OpenedTerminal | undefined;
  try {
    // Listen before creating the PTY so early output is buffered.
    ensureGlobalTerminalListener();
    opened = openTerminal(box);
    // Start the shell in the loaded workspace root (not the app process's
    // cwd, which under wails dev is the firn checkout itself).
    const id = await CreateTerminal(
      host?.workspacePath() ?? '',
      opened.term.rows,
      opened.term.cols
    );
    const focus = focusWanted();
    adoptTerminal(opened, {
      id,
      title: nextTerminalTitle(useTerminalStore.getState().terminalSessions),
    });
    if (focus) focusTerminal(id);
  } catch (err) {
    if (opened) disposeTerminal(opened);
    host?.say(`Failed to create terminal: ${errorText(err)}`);
  }
}

// Ends a session at the user's request, its shell with it.
export function closeSession(sessionId: string) {
  if (useTerminalStore.getState().locked) return;
  cleanupSessionBuffers(sessionId);
  // The frontend row goes at once; a failed backend close would orphan the PTY
  // invisibly, so at least say so.
  CloseTerminal(sessionId).catch((err: unknown) =>
    host?.say(`Failed to close terminal: ${errorText(err)}`)
  );
  useTerminalStore.getState().removeTerminalSession(sessionId);
}

// Focus left the terminals.
export function leaveTerminals() {
  host?.left();
}

// Focus a session's shell, now or as soon as it is shown.
export function focusTerminal(sessionId: string) {
  const retained = retainedTerminals.get(sessionId);
  if (retained?.shown) retained.term.focus();
  else pendingFocus.add(sessionId);
}

export function fitToContainer(sessionId: string) {
  const retained = retainedTerminals.get(sessionId);
  if (retained) fitSession(retained);
}

// Fits a session's xterm to where it is shown, and the PTY to the xterm. Only in
// the window that has the terminal.
function fitSession(opened: OpenedTerminal) {
  const { term, sessionId, input } = opened;
  if (output !== 'draw' || !input.isOpen) return;
  if (!sessionId || !opened.ready || opened.disposed || !fitXterm(opened)) return;
  // Reads the size when the call is made, so a queued one sends the latest.
  resize(opened, () => ResizeTerminal(sessionId, term.rows, term.cols));
}

// Resizes queue apart from input, which can wait on a program that is not
// reading.
function resize(opened: OpenedTerminal, send: () => Promise<void>) {
  opened.resizes = opened.resizes.then(() => call(opened, 'resize', send));
}

// A container outside the layout (display: none on it or an ancestor) has no
// size to fit to, and FitAddon would then shrink the xterm and, through
// ResizeTerminal, the PTY to a sliver that reflows the shell (#275).
function fitXterm({ term, fitAddon }: OpenedTerminal): boolean {
  const container = term.element?.parentElement;
  if (!container || container.clientWidth === 0 || container.clientHeight === 0) return false;
  fitAddon.fit();
  return true;
}

const FAILURE_TEXT: Record<CallKind, string> = {
  input: 'did not receive your input',
  resize: 'could not be resized',
};

function sendInput(opened: OpenedTerminal, input: TerminalInput) {
  const sessionId = opened.sessionId!;
  return call(opened, 'input', () =>
    'text' in input
      ? WriteTerminal(sessionId, input.text)
      : WriteTerminalBinary(sessionId, input.bytes)
  );
}

// Makes a call to the backend for a session. A failure is said once, then not
// again until a call has worked (#562 C4). Calls for a session that has ended or
// closed are dropped.
async function call(opened: OpenedTerminal, kind: CallKind, send: () => Promise<void>) {
  const liveSession = () => {
    const session = opened.sessionId ? findSession(opened.sessionId) : undefined;
    return session?.ended ? undefined : session;
  };
  const before = liveSession();
  if (!before) return;
  try {
    await send();
    opened.failing.delete(kind);
  } catch (err) {
    // A queue that was stopped belongs to a terminal that has moved on, not to
    // one that has closed.
    const session = liveSession() ?? (opened.input.isOpen ? undefined : before);
    if (!session || opened.failing.has(kind)) return;
    opened.failing.add(kind);
    if (kind === 'input' && opened.input.discardHandover()) {
      warnAboutInput();
      return;
    }
    host?.say(`${session.title} ${FAILURE_TEXT[kind]}: ${errorText(err)}`);
  }
}

// What a terminal's end is called on its tab, and in full.
export function describeExit({ exitCode, signal }: TerminalExit) {
  if (signal) return { word: signal, sentence: `The shell was ended by a signal: ${signal}` };
  // Without a signal, -1 means the backend could not collect the exit status.
  if (exitCode < 0) {
    return { word: 'status unknown', sentence: 'The shell ended. Its exit status is unavailable' };
  }
  if (exitCode !== 0) {
    return { word: `exit ${exitCode}`, sentence: `The shell exited with code ${exitCode}` };
  }
  return { word: 'exited', sentence: 'The shell exited' };
}

// What an xterm does differently once its shell is gone.
function stopTerminal({ term }: OpenedTerminal) {
  term.options.disableStdin = true;
  // xterm cuts the cursor's line when the terminal narrows and leaves it to the
  // shell to draw again, so from here on it has to wrap that line too.
  term.options.reflowCursorLine = true;
  // No shell is left to want Tab, so it moves focus again. By keyCode, as
  // WebKitGTK names Shift+Tab "Unidentified".
  term.attachCustomKeyEventHandler((event) => event.keyCode !== 9);
}

function endTerminal(opened: OpenedTerminal, sessionId: string, exit: TerminalExit) {
  stopTerminal(opened);
  opened.ending = drawExit(opened, exit);
  useTerminalStore.getState().endTerminalSession(sessionId, exit);
}

function drawExit(opened: OpenedTerminal, exit: TerminalExit): Promise<void> {
  const { term } = opened;
  return new Promise((resolve) => {
    // Each step runs once xterm has drawn what came before it.
    term.write('', () => {
      if (opened.disposed) return resolve(); // the tab closed first
      // A full-screen program that went with the shell leaves its own screen up.
      const normalScreen = term.buffer.active.type === 'alternate' ? '\x1b[?1049l' : '';
      // Undo what the shell left set: colours, margins and character set, then
      // mouse reporting, which keeps a drag from selecting text. Hide the cursor.
      term.write(`${normalScreen}\x1b[!p\x1b[?1000l\x1b[?25l`, () => {
        if (opened.disposed) return resolve();
        // Below all output: a progress display that was redrawing itself, for
        // one, leaves the cursor above its last lines.
        const { active } = term.buffer;
        const cursor = active.baseY + active.cursorY;
        let last = active.length - 1;
        while (last > cursor && !active.getLine(last)?.translateToString(true)) last -= 1;
        term.write(`\x1b[${last - active.baseY + 1}H\r\n[${describeExit(exit).sentence}]`, resolve);
      });
    });
  });
}

// ── Moving the terminals to another window (#606) ──────────────────────────
//
// The window that has the terminals copies them, and goes on as before if the
// move is called off. The other window draws the copies and then the output it
// held, from the first event the copy does not have.

export interface SessionList {
  sessions: TerminalSession[];
  activeId: string | null;
  // Closed sessions whose shell is still ending.
  closing: string[];
}

export interface MovedSession {
  id: string;
  title: string;
  // The last event the copy has. Null if it has none, and cannot tell which were
  // before it: the terminal was brought back without its output.
  through: number | null;
  copy: TerminalCopy;
}

// Sessions on their way in, not in the store yet.
const received = new Map<string, OpenedTerminal>();

/** Resolves once no new terminal is being started. */
export async function newSessionSettled(): Promise<void> {
  await creating;
}

/** Keeps every event from here on, and draws none. */
export function holdOutput() {
  output = 'hold';
}

/** Takes up drawing again after a move that was called off. */
export function resumeOutput() {
  drawHeld();
  for (const opened of retainedTerminals.values()) if (opened.shown) fitSession(opened);
}

export function listSessions(): SessionList {
  const { terminalSessions, activeTerminalSessionId } = useTerminalStore.getState();
  return {
    sessions: terminalSessions,
    activeId: activeTerminalSessionId,
    closing: [...closedSessionIds],
  };
}

/** Copies a session once it has drawn all it was given. */
export async function copySession(id: string): Promise<MovedSession> {
  const opened = retainedTerminals.get(id);
  const session = findSession(id);
  if (!opened || !session) throw new Error(`There is no terminal ${id} to move.`);
  const { term, serializer, shellIntegration } = opened;
  await new Promise<void>((resolve) => term.write('', resolve));
  await opened.ending;
  return {
    id,
    title: session.title,
    through: opened.through,
    copy: copyTerminal(term, serializer, shellIntegration, opened.tail.toString()),
  };
}

/** Draws a copied session, out of sight until installSessions. */
export async function receiveSession({ id, through, copy }: MovedSession) {
  const opened = createTerminal({ rows: copy.rows, cols: copy.cols });
  received.set(id, opened);
  opened.sessionId = id;
  opened.through = through;
  opened.tail.add(copy.tail);
  opened.input = new InputQueue((input) => sendInput(opened, input), false);
  // Its input is not listened to yet: drawing a copy can make xterm reply. It
  // reports its focus when a program's focus reports are turned on, for one.
  await drawCopy(opened.term, opened.shellIntegration, copy);
}

/** Names a received terminal that misses output between its copy and what was held. */
export function findHole(titles: SessionList['sessions']): string | null {
  for (const [id, { through }] of received) {
    let next = through === null ? null : through + 1;
    for (const [sessionId, { seq }] of held) {
      if (sessionId !== id) continue;
      next ??= seq;
      if (seq < next) continue;
      if (seq > next) return titles.find((session) => session.id === id)?.title ?? id;
      next += 1;
    }
  }
  return null;
}

/** Throws away what was received, and leaves the output to the other window. */
export function dropReceived() {
  output = 'ignore';
  held = [];
  for (const opened of received.values()) disposeTerminal(opened);
  received.clear();
}

/**
 * Makes the received sessions this window's, in the list's order. Their input
 * and their size wait for releaseInput.
 */
export function installSessions({ sessions, activeId, closing }: SessionList) {
  for (const id of closing) closedSessionIds.add(id);
  for (const [id, opened] of received) {
    retain(opened, id);
    if (sessions.find((session) => session.id === id)?.ended) stopTerminal(opened);
  }
  useTerminalStore.setState({ terminalSessions: sessions, activeTerminalSessionId: activeId });
  for (const [id, opened] of received) {
    takeInput(opened);
    listen(opened, id);
  }
  received.clear();
  drawHeld();
}

// A missing transfer affects every session. A write with an unknown outcome
// affects only the session that made it.
export type RemainingInput = Record<string, TerminalInput[] | null>;

function warnAboutInput() {
  host?.say(
    'Input typed during the move may be incomplete. Firn discarded queued input. Check or clear the line before continuing.',
    true
  );
}

/** Lets the installed sessions' input go, behind what the other window had left. */
export function releaseInput(rest: RemainingInput | null) {
  let uncertain = false;
  for (const [id, opened] of retainedTerminals) {
    if (opened.input.isOpen) continue;
    const before = rest && (id in rest ? rest[id] : []);
    if (before === null) uncertain = true;
    opened.input.release(before);
    fitWhenDrawn(opened);
  }
  if (uncertain) warnAboutInput();
}

/**
 * Gives up every session to the window that installed them, and hands back the
 * input that has not been sent.
 */
export async function giveUpSessions(): Promise<RemainingInput> {
  output = 'ignore';
  held = [];
  const opened = [...retainedTerminals];
  const rest = Promise.all(
    opened.map(async ([id, { input, failing }]) => {
      const pending = await input.stop();
      return [id, failing.has('input') ? null : pending] as const;
    })
  );
  // Retire these views before waiting for writes. If the other window crashes
  // meanwhile, recovery can already have installed new views for the same IDs.
  earlyEvents.clear();
  closedSessionIds.clear();
  useTerminalStore.setState({ terminalSessions: [], activeTerminalSessionId: null });
  return Object.fromEntries(await rest);
}

/**
 * Opens a terminal for every shell the backend has, after the window that had
 * them was lost with their output. known is the last list it reported.
 */
export function recoverSessions(
  shells: Array<{ termId: string; ended: boolean } & TerminalExit>,
  known: SessionList
) {
  const place = (id: string) => {
    const index = known.sessions.findIndex((session) => session.id === id);
    return index < 0 ? known.sessions.length : index;
  };
  const sessions: TerminalSession[] = [];
  for (const shell of [...shells].sort((a, b) => place(a.termId) - place(b.termId))) {
    const { termId: id, exitCode, signal } = shell;
    const exit = { exitCode, signal };
    // Go knows of an exit before the last output and the exit itself are here. If
    // they are on their way, they end it as they would any terminal.
    const ended = shell.ended && !held.some(([sessionId]) => sessionId === id);
    const title = known.sessions.find((session) => session.id === id)?.title;
    sessions.push({
      id,
      title: title ?? nextTerminalTitle(sessions),
      ...(ended ? { ended: exit } : {}),
    });
    const opened = createTerminal();
    opened.sessionId = id;
    opened.through = null;
    retain(opened, id);
    opened.term.write('[Earlier output was lost with the terminal window]\r\n');
    if (ended) {
      stopTerminal(opened);
      opened.ending = drawExit(opened, exit);
    }
  }
  const activeId = sessions.some(({ id }) => id === known.activeId)
    ? known.activeId
    : (sessions[0]?.id ?? null);
  useTerminalStore.setState({ terminalSessions: sessions, activeTerminalSessionId: activeId });
  for (const { id } of sessions) {
    const opened = retainedTerminals.get(id)!;
    const { rows, cols } = opened.term;
    takeInput(opened);
    listen(opened, id);
    // Each shell still has the size of the window that is gone. A full-screen
    // program has to draw itself again too, and is told of a size only if it is
    // a new one.
    resize(opened, () => ResizeTerminal(id, rows - 1, cols));
    resize(opened, () => ResizeTerminal(id, rows, cols));
    fitWhenDrawn(opened);
  }
  drawHeld();
}
