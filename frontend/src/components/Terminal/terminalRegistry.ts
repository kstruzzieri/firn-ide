// Terminal session state that outlives TerminalContent: the output routing
// for every PTY and each session's xterm. It is kept out of Terminal.tsx so
// that a Fast Refresh of the component module re-runs none of it; a second
// registry would open a second xterm over a session's live one (#275).

import { Terminal as XTerm } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { useGitStore } from '../../stores/gitStore';
import { useIDEStore } from '../../stores/ideStore';
import { WriteTerminal, ResizeTerminal } from '../../wails/bindings';
import { EventsOn } from '../../wails/runtime';
import { createShellIntegration, type ShellIntegration } from './shellIntegration';
import { XTERM_OPTIONS } from './xtermConfig';
import { MONO_FALLBACK_STACK, MONO_FONT_FACE, MONO_FONT_STACK } from '../../utils/fonts';

// Gutter marker / separator colors for shell-integration decorations.
const SHELL_INTEGRATION_COLORS = {
  fail: '#F87171', // red-400 — failed command
  ok: '#334155', // slate-700 — succeeded command (neutral)
  separator: 'rgba(148, 163, 184, 0.18)', // slate-400 @ low alpha
};

// Buffers terminal output per session until TerminalContent mounts and attaches.
// This prevents losing early output (shell prompt, rc output) that the backend
// emits before the React component has subscribed.
const outputBuffers = new Map<string, string[]>();
const outputListeners = new Map<string, (data: string) => void>();
// Sessions the user closed. The shell's final bytes can still arrive after the
// close (the backend reads the PTY until EOF), and with no listener left to
// drain them a buffer would sit under an ID the backend never reuses. An ID
// not yet in the store is not here, so pre-attach output still buffers.
// ponytail: one short ID per closed session for the app's lifetime; a backend
// exit event would let this shrink.
const closedSessionIds = new Set<string>();

let globalOutputCleanup: (() => void) | null = null;

export function ensureGlobalOutputListener() {
  if (globalOutputCleanup) return;
  globalOutputCleanup = EventsOn('terminal:output', (evt: { termId: string; data: string }) => {
    if (!evt?.termId) return;
    const listener = outputListeners.get(evt.termId);
    if (listener) {
      listener(evt.data ?? '');
    } else if (!closedSessionIds.has(evt.termId)) {
      // Buffer output until a listener attaches
      let buf = outputBuffers.get(evt.termId);
      if (!buf) {
        buf = [];
        outputBuffers.set(evt.termId, buf);
      }
      buf.push(evt.data ?? '');
    }
  });
}

function attachSessionListener(sessionId: string, onData: (data: string) => void) {
  outputListeners.set(sessionId, onData);
  // Replay any buffered output
  const buf = outputBuffers.get(sessionId);
  if (buf) {
    for (const chunk of buf) {
      onData(chunk);
    }
    outputBuffers.delete(sessionId);
  }
}

export function cleanupSessionBuffers(sessionId: string) {
  closedSessionIds.add(sessionId);
  outputBuffers.delete(sessionId);
  outputListeners.delete(sessionId);
}

interface RetainedTerminal {
  term: XTerm;
  fitAddon: FitAddon;
  shellIntegration: ShellIntegration;
}

// Each session's xterm lives here rather than in TerminalContent: IDEShell
// unmounts the whole bottom panel on collapse, and disposing the xterm there
// threw away its scrollback (#275). Its lifetime follows the session's place
// in the store, so it is disposed when the session leaves terminalSessions.
const retainedTerminals = new Map<string, RetainedTerminal>();
let pruningRetainedTerminals = false;
// Sessions whose xterm takes keyboard focus once it opens: only one the user
// just created, never one remounted by a panel expand or shown by a tab switch
// (#276).
const pendingFocus = new Set<string>();

function ensureRetainedTerminalPruning() {
  if (pruningRetainedTerminals) return;
  pruningRetainedTerminals = true;
  useIDEStore.subscribe((state, prev) => {
    if (state.terminalSessions === prev.terminalSessions) return;
    for (const [sessionId, retained] of retainedTerminals) {
      if (state.terminalSessions.some((session) => session.id === sessionId)) continue;
      outputListeners.delete(sessionId);
      retained.shellIntegration.dispose();
      retained.term.dispose();
      retainedTerminals.delete(sessionId);
    }
  });
}

export function acquireTerminal(sessionId: string, container: HTMLElement) {
  const retained = retainedTerminals.get(sessionId);
  if (retained) {
    // open() on an opened xterm is a no-op, so move its element by hand. Not
    // within the same container: StrictMode replays this on mount, and the
    // move would blur the input a new session just focused (#276).
    const element = retained.term.element;
    if (element && element.parentElement !== container) container.appendChild(element);
    fitToContainer(sessionId);
    return;
  }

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
  term.open(container);
  if (!monoReady) {
    document.fonts.load(monoFont).then(
      () => {
        // The session may have closed, or been replaced, while the face loaded.
        if (retainedTerminals.get(sessionId)?.term !== term) return;
        term.options.fontFamily = MONO_FONT_STACK;
        fitToContainer(sessionId);
      },
      (error: unknown) => {
        // The terminal stays usable on the system monospace face.
        console.warn('Terminal font failed to load:', MONO_FONT_FACE, error);
      }
    );
  }
  // Register the OSC 133 handler before replaying buffered output, so early
  // shell-integration sequences (prompt/exit markers) are parsed, not printed.
  // A finished command may have changed only the index or HEAD (git rm
  // --cached, commit, checkout), which no watched file reports (#602).
  const shellIntegration = createShellIntegration(term, SHELL_INTEGRATION_COLORS, () =>
    useGitStore.getState().scheduleRefresh()
  );
  retainedTerminals.set(sessionId, { term, fitAddon, shellIntegration });
  ensureRetainedTerminalPruning();
  // Size before the replay below, so early output lays out at the real width.
  fitToContainer(sessionId);
  // Output keeps flowing into the xterm while the panel is collapsed.
  attachSessionListener(sessionId, (data: string) => {
    term.write(data);
  });
  term.onData((data) => {
    void WriteTerminal(sessionId, data);
  });
  if (pendingFocus.delete(sessionId)) term.focus();
}

// Focus a session's shell, now or as soon as its xterm opens.
export function focusTerminal(sessionId: string) {
  const retained = retainedTerminals.get(sessionId);
  if (retained) retained.term.focus();
  else pendingFocus.add(sessionId);
}

// A container outside the layout (display: none on it or an ancestor) has no
// size to fit to, and FitAddon would then shrink the xterm and, through
// ResizeTerminal, the PTY to a sliver that reflows the shell (#275).
export function fitToContainer(sessionId: string) {
  const retained = retainedTerminals.get(sessionId);
  const container = retained?.term.element?.parentElement;
  if (!retained || !container || container.clientWidth === 0 || container.clientHeight === 0) {
    return;
  }
  retained.fitAddon.fit();
  void ResizeTerminal(sessionId, retained.term.rows, retained.term.cols);
}
