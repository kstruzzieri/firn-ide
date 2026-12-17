import type { Terminal as XTerm } from '@xterm/xterm';
import type * as Registry from '../../components/Terminal/terminalRegistry';
import type * as Store from '../../stores/terminalStore';

/** The bindings the terminals use. */
export const TERMINAL_CALLS = [
  'AttachTerminalWindow',
  'CloseTerminal',
  'CreateTerminal',
  'DockTerminalWindow',
  'FetchTerminalWindowPayload',
  'FocusTerminalWindow',
  'GetTerminalWindowState',
  'ListTerminals',
  'OpenTerminalWindow',
  'PostTerminalWindowMessage',
  'ResizeTerminal',
  'WriteTerminal',
  'WriteTerminalBinary',
] as const;

/**
 * Two windows, for tests of moving the terminals between them (#606). Each page
 * is a copy of the frontend's modules of its own, as each window has. The test
 * file has to mock `wails/bindings` with jest.fn()s and unmock xterm.
 */
export interface Page {
  registry: typeof Registry;
  store: typeof Store.useTerminalStore;
  calls: Record<(typeof TERMINAL_CALLS)[number], jest.Mock>;
  host: { [K in keyof Registry.TerminalHost]: jest.Mock };
  /** What the shells got from this page, in order. */
  typed(termId: string): string;
  receive(event: string, payload: object): void;
  /** A panel with a size, as a window lays one out. */
  panel(width?: number, height?: number): HTMLElement;
  /** Puts a session in a panel, as TerminalContent does when React mounts it. */
  show(termId: string, container?: HTMLElement): XTerm;
  dispose(): void;
}

// The xterms of every page that have not been disposed.
const open = new Set<XTerm>();

export function loadPage(load?: (require: NodeJS.Require) => void): Page {
  let page!: Page;
  jest.isolateModules(() => {
    const { Terminal } = require('@xterm/xterm') as { Terminal: typeof XTerm };
    const registry = require('../../components/Terminal/terminalRegistry') as typeof Registry;
    const { useTerminalStore: store } = require('../../stores/terminalStore') as typeof Store;
    const calls = require('../../wails/bindings') as Page['calls'];
    const { EventsOn } = require('../../wails/runtime') as { EventsOn: jest.Mock };
    const listeners: Array<[string, (payload: object) => void]> = [];
    EventsOn.mockImplementation((name: string, listener: (payload: object) => void) => {
      const entry: [string, (payload: object) => void] = [name, listener];
      listeners.push(entry);
      return () => void listeners.splice(listeners.indexOf(entry), 1);
    });
    const order: Array<[string, string]> = [];
    for (const name of TERMINAL_CALLS) calls[name]?.mockResolvedValue(undefined);
    calls.WriteTerminal.mockImplementation(async (id: string, data: string) => {
      order.push([id, data]);
    });
    calls.WriteTerminalBinary.mockImplementation(async (id: string, data: string) => {
      order.push([id, atob(data)]);
    });
    const host = {
      say: jest.fn(),
      commandFinished: jest.fn(),
      left: jest.fn(),
      workspacePath: jest.fn(() => '/repo'),
    };
    registry.setTerminalHost(host);
    const opened: XTerm[] = [];
    const loadAddon = Terminal.prototype.loadAddon;
    jest.spyOn(Terminal.prototype, 'loadAddon').mockImplementation(function (this: XTerm, addon) {
      if (!opened.includes(this)) {
        opened.push(this);
        open.add(this);
      }
      loadAddon.call(this, addon);
    });
    const disposeXTerm = Terminal.prototype.dispose;
    jest.spyOn(Terminal.prototype, 'dispose').mockImplementation(function (this: XTerm) {
      open.delete(this);
      disposeXTerm.call(this);
    });
    load?.(require);

    page = {
      registry,
      store,
      calls,
      host,
      typed: (termId) =>
        order
          .filter(([id]) => id === termId)
          .map(([, data]) => data)
          .join(''),
      receive: (event, payload) => {
        for (const [name, listener] of [...listeners]) if (name === event) listener(payload);
      },
      panel: (width = 960, height = 480) => {
        const element = document.body.appendChild(document.createElement('div'));
        Object.defineProperty(element, 'clientWidth', { value: width });
        Object.defineProperty(element, 'clientHeight', { value: height });
        return element;
      },
      show: (termId, container) => {
        registry.acquireTerminal(termId, container ?? page.panel());
        const term = opened.find(
          (candidate) => candidate.element?.parentElement === container || container === undefined
        );
        return term ?? opened[opened.length - 1];
      },
      dispose: () => opened.forEach((term) => term.dispose()),
    };
  });
  return page;
}

/** A shell whose numbered output reaches every page, in one order. */
export function shell(termId: string, pages: Page[]) {
  let seq = 0;
  return {
    /** Skip pages to leave a chunk out, as a failed fetch does. */
    print(data: string, reaches = pages) {
      seq += 1;
      for (const page of reaches) page.receive('terminal:output', { termId, seq, data });
      return seq;
    },
    exit(exitCode = 0, signal = '') {
      seq += 1;
      for (const page of pages) page.receive('terminal:exit', { termId, seq, exitCode, signal });
    },
  };
}

export const linesOf = (term: XTerm) => {
  const { active } = term.buffer;
  return Array.from({ length: active.length }, (_, i) =>
    active.getLine(i)!.translateToString(true)
  );
};

/**
 * Lets timers and queued calls run, then waits until every xterm has drawn what
 * it was given, however busy the machine is.
 */
export async function settle() {
  const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  await pause(20);
  await Promise.all([...open].map((term) => new Promise<void>((drawn) => term.write('', drawn))));
  await pause(0);
}
