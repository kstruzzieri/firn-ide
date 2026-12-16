// Terminal session state that outlives TerminalContent: the output routing
// for every PTY and each session's xterm. It is kept out of Terminal.tsx so
// that a Fast Refresh of the component module re-runs none of it; a second
// registry would open a second xterm over a session's live one (#275).

import { Terminal as XTerm } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { useTerminalStore, type TerminalExit } from '../../stores/terminalStore';
import {
  CloseTerminal,
  CreateTerminal,
  ResizeTerminal,
  WriteTerminal,
  WriteTerminalBinary,
} from '../../wails/bindings';
import { EventsOn } from '../../wails/runtime';
import { createShellIntegration, type ShellIntegration } from './shellIntegration';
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
  say(message: string): void;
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

const errorText = (err: unknown) =>
  err instanceof Error ? err.message : String(err ?? 'Unknown error');

type TerminalEvent = { data: string } | { exit: TerminalExit };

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
  EventsOn('terminal:output', (evt: { termId: string; data: string }) => {
    if (evt?.termId) deliver(evt.termId, { data: evt.data ?? '' });
  });
  EventsOn('terminal:exit', (evt: { termId: string } & TerminalExit) => {
    if (!evt?.termId) return;
    deliver(evt.termId, { exit: { exitCode: evt.exitCode, signal: evt.signal } });
    closedSessionIds.delete(evt.termId);
  });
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
  // Calls to the backend still to be made, in order; see sendInOrder.
  queues: Record<CallKind, Promise<void>>;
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
        retained.term.textarea?.setAttribute('aria-label', `${session.title} input`);
        continue;
      }
      eventListeners.delete(sessionId);
      disposeTerminal(retained);
      retainedTerminals.delete(sessionId);
    }
  });
}

// Opens the xterm for a session whose shell has yet to start, in a box laid out
// like the session's panel. The shell is then started at this xterm's size, so
// its first prompt fits (#562 C2), and output that arrives before the session is
// shown is laid out at that size too. Pass it to adoptTerminal, or to
// disposeTerminal if the shell does not start.
export function openTerminal(box: HTMLElement): OpenedTerminal {
  // xterm measures its cell size once, from whatever font is drawable at open.
  // Opened before the bundled mono face has loaded (#656), it would lay every
  // cell out with the fallback's metrics, so open on the fallback outright and
  // switch when the face arrives: a fontFamily change makes xterm re-measure.
  const monoFont = `${XTERM_OPTIONS.fontWeight} ${XTERM_OPTIONS.fontSize}px "${MONO_FONT_FACE}"`;
  const monoReady = document.fonts?.check(monoFont) ?? true;
  const term = new XTerm(
    monoReady ? XTERM_OPTIONS : { ...XTERM_OPTIONS, fontFamily: MONO_FALLBACK_STACK }
  );
  const fitAddon = new FitAddon();
  term.loadAddon(fitAddon);
  term.open(box);
  term.textarea?.setAttribute('aria-describedby', EXIT_HINT_ID);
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
    shellIntegration,
    sessionId: null,
    shown: false,
    ready: false,
    disposed: false,
    queues: { input: Promise.resolve(), resize: Promise.resolve() },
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
  fitXterm(opened);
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
  const { term } = opened;
  opened.sessionId = session.id;
  retainedTerminals.set(session.id, opened);
  followSessions();
  useTerminalStore.getState().addTerminalSession(session);
  // Output keeps flowing into the xterm while the panel is collapsed.
  attachSessionListener(session.id, (event) => {
    if ('exit' in event) endTerminal(opened, session.id, event.exit);
    else term.write(event.data);
  });
  term.onData((data) => sendInOrder(opened, 'input', () => WriteTerminal(session.id, data)));
  // Mouse reports in the original encoding are bytes, one per character of
  // data. Wails carries bytes as base64.
  term.onBinary((data) =>
    sendInOrder(opened, 'input', () => WriteTerminalBinary(session.id, btoa(data)))
  );
  term.write('', () => {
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
  // open() on an opened xterm is a no-op, so move its element by hand. Not
  // within the same container: StrictMode replays this on mount, and the
  // move would blur the input a new session just focused (#276).
  const element = retained.term.element;
  if (element && element.parentElement !== container) container.appendChild(element);
  retained.shown = true;
  fitSession(retained);
  if (pendingFocus.delete(sessionId)) retained.term.focus();
}

function nextTerminalTitle() {
  const usedNumbers = new Set<number>();
  for (const { title } of useTerminalStore.getState().terminalSessions) {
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
export function createSession(box: HTMLElement, focusWanted: () => boolean): Promise<void> {
  creating ??= startSession(box, focusWanted).finally(() => {
    creating = null;
  });
  return creating;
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
    adoptTerminal(opened, { id, title: nextTerminalTitle() });
    if (focus) focusTerminal(id);
  } catch (err) {
    if (opened) disposeTerminal(opened);
    host?.say(`Failed to create terminal: ${errorText(err)}`);
  }
}

// Ends a session at the user's request, its shell with it.
export function closeSession(sessionId: string) {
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

// Fits a session's xterm to where it is shown, and the PTY to the xterm.
function fitSession(opened: OpenedTerminal) {
  const { term, sessionId } = opened;
  if (!sessionId || !opened.ready || opened.disposed || !fitXterm(opened)) return;
  // Reads the size when the call is made, so a queued one sends the latest.
  sendInOrder(opened, 'resize', () => ResizeTerminal(sessionId, term.rows, term.cols));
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

// Makes a session's calls to the backend one at a time. Wails runs every call
// in its own goroutine, so two made together can reach the shell in either
// order, and a program that sends several queries at once tells the replies
// apart by their order. Resizes queue apart from input, which can wait on a
// program that is not reading.
//
// A failure is said once, then not again until a call has worked (#562 C4).
// Calls for a session that has ended or closed are dropped.
function sendInOrder(opened: OpenedTerminal, kind: CallKind, call: () => Promise<void>) {
  const liveSession = () => {
    const session = opened.sessionId ? findSession(opened.sessionId) : undefined;
    return session?.ended ? undefined : session;
  };
  opened.queues[kind] = opened.queues[kind].then(async () => {
    if (!liveSession()) return;
    try {
      await call();
      opened.failing.delete(kind);
    } catch (err) {
      const session = liveSession();
      if (!session || opened.failing.has(kind)) return;
      opened.failing.add(kind);
      host?.say(`${session.title} ${FAILURE_TEXT[kind]}: ${errorText(err)}`);
    }
  });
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

function endTerminal(opened: OpenedTerminal, sessionId: string, exit: TerminalExit) {
  const { term } = opened;
  term.options.disableStdin = true;
  // xterm cuts the cursor's line when the terminal narrows and leaves it to the
  // shell to draw again, so from here on it has to wrap that line too.
  term.options.reflowCursorLine = true;
  // No shell is left to want Tab, so it moves focus again. By keyCode, as
  // WebKitGTK names Shift+Tab "Unidentified".
  term.attachCustomKeyEventHandler((event) => event.keyCode !== 9);
  // Each step runs once xterm has drawn what came before it.
  term.write('', () => {
    if (opened.disposed) return; // the tab closed first
    // A full-screen program that went with the shell leaves its own screen up.
    const normalScreen = term.buffer.active.type === 'alternate' ? '\x1b[?1049l' : '';
    // Undo what the shell left set: colours, margins and character set, then
    // mouse reporting, which keeps a drag from selecting text. Hide the cursor.
    term.write(`${normalScreen}\x1b[!p\x1b[?1000l\x1b[?25l`, () => {
      if (opened.disposed) return;
      // Below all output: a progress display that was redrawing itself, for
      // one, leaves the cursor above its last lines.
      const { active } = term.buffer;
      const cursor = active.baseY + active.cursorY;
      let last = active.length - 1;
      while (last > cursor && !active.getLine(last)?.translateToString(true)) last -= 1;
      term.write(`\x1b[${last - active.baseY + 1}H\r\n[${describeExit(exit).sentence}]`);
    });
  });
  useTerminalStore.getState().endTerminalSession(sessionId, exit);
}
