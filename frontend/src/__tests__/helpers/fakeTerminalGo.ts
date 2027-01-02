import type { TerminalWindowState } from '../../stores/terminalStore';
import type { Page } from './terminalPages';

interface Message {
  kind: string;
  move: number;
  payload: unknown;
}

/**
 * Go's part in moving the terminals (app_terminal_window.go), for tests of the
 * two pages. As in Wails, a state and the shells' output reach every window in
 * one order, each in its own time, and a message goes straight to its window and
 * can overtake them.
 */
export class FakeGo {
  state: TerminalWindowState = {
    phase: 'docked',
    move: 0,
    revision: 0,
    restorePending: false,
    restored: false,
    lost: false,
    stuck: false,
    reason: '',
  };
  satellite: Page | null = null;
  shells = new Map<string, { seq: number; ended: boolean; exitCode: number }>();
  workspace: unknown = null;
  posted: string[] = [];
  /** Leaves an event out on its way to one window, as a failed fetch does. */
  lose: (page: Page, name: string) => boolean = () => false;
  /** How far each window is behind, in milliseconds. */
  lag = { main: 4, satellite: 0 };
  /** Fails a page's fetch of a payload, as many times as it says so. */
  failFetch: (kind: string) => boolean = () => false;
  private payloads: Array<{ kind: string; data: unknown }> = [];
  /** The window that got the terminals has not taken the rest of their input. */
  private handingOver = false;
  private nextId = 1;

  constructor(
    readonly main: Page,
    private readonly openPage: () => Page
  ) {
    this.serve(main, false);
  }

  private serve(page: Page, satellite: boolean) {
    const { calls } = page;
    calls.GetTerminalWindowState.mockImplementation(async () => ({ ...this.state }));
    calls.PostTerminalWindowMessage.mockImplementation(async (message: Message) =>
      this.post(satellite, JSON.parse(JSON.stringify(message)))
    );
    calls.FetchTerminalWindowPayload.mockImplementation(async (number: number) => {
      const { kind, data } = this.payloads[number];
      if (this.failFetch(kind)) throw new Error('Load failed');
      return data;
    });
    calls.DockTerminalWindow.mockImplementation(async (force: boolean) => {
      if (force) this.lost();
      else if (this.state.phase === 'undocked' && !this.handingOver) this.begin('docking');
    });
    calls.CreateTerminal.mockImplementation(async () => this.create());
    calls.CloseTerminal.mockImplementation(async (id: string) => void this.shells.delete(id));
    calls.ListTerminals.mockImplementation(async () =>
      [...this.shells].map(([termId, { ended, exitCode }]) => ({
        termId,
        ended,
        exitCode,
        signal: '',
      }))
    );
    if (satellite) {
      calls.AttachTerminalWindow.mockImplementation(async () => {
        if (this.state.phase !== 'opening') {
          this.lost();
          throw new Error('no terminals to show');
        }
        this.change({ phase: 'moving' });
        return { state: { ...this.state }, workspace: this.workspace };
      });
    } else {
      calls.OpenTerminalWindow.mockImplementation(async () => {
        if (this.state.phase !== 'docked' || this.handingOver) return;
        const restored = this.state.restorePending;
        this.begin('opening', { restored });
        this.satellite = this.openPage();
        this.serve(this.satellite, true);
      });
    }
  }

  create() {
    const id = `term-${this.nextId++}`;
    this.shells.set(id, { seq: 0, ended: false, exitCode: 0 });
    return id;
  }

  print(termId: string, data: string) {
    const shell = this.shells.get(termId)!;
    shell.seq += 1;
    this.emit('terminal:output', { termId, seq: shell.seq, data });
  }

  exit(termId: string, exitCode: number) {
    const shell = this.shells.get(termId)!;
    Object.assign(shell, { seq: shell.seq + 1, ended: true, exitCode });
    this.emit('terminal:exit', { termId, seq: shell.seq, exitCode, signal: '' });
  }

  emit(name: string, payload: object) {
    const { main, satellite } = this;
    const deliver = (page: Page | null, lag: number) =>
      setTimeout(() => {
        if (page && !this.lose(page, name)) page.receive(name, { ...payload });
      }, lag);
    deliver(main, this.lag.main);
    deliver(satellite, this.lag.satellite);
  }

  change(change: Partial<TerminalWindowState>) {
    this.state = { ...this.state, ...change, revision: this.state.revision + 1 };
    this.emit('terminal:window-state', this.state);
  }

  begin(phase: TerminalWindowState['phase'], change: Partial<TerminalWindowState> = {}) {
    this.change({
      restorePending: false,
      restored: false,
      lost: false,
      stuck: false,
      reason: '',
      ...change,
      phase,
      move: this.state.move + 1,
    });
  }

  callOff(reason: string, stuck = false) {
    const out = this.state.phase === 'moving' || this.state.phase === 'opening';
    this.change({ phase: out ? 'docked' : 'undocked', reason, stuck });
  }

  /** The window that gave the terminals away took too long to send its rest. */
  giveUpOnRest() {
    const payload = this.payloads.push({ kind: 'rest', data: null }) - 1;
    const to = this.state.phase === 'undocked' ? this.satellite : this.main;
    to?.receive('terminal:window-message', { kind: 'rest', move: this.state.move, payload });
  }

  giveUpOnRelease() {
    this.handingOver = false;
  }

  lost() {
    this.handingOver = false;
    this.begin('docked', { lost: true });
  }

  private post(satellite: boolean, message: Message) {
    const { kind, payload } = message;
    const { phase, move } = this.state;
    this.posted.push(`${satellite ? 'terminal' : 'main'}: ${kind}`);
    if (kind === 'workspace') this.workspace = payload;
    else if (message.move !== move)
      throw new Error(`${kind} of move ${message.move} in move ${move}`);
    const moving = phase === 'moving' || phase === 'docking';
    if (kind === 'alive') return;
    if (kind === 'released') {
      this.handingOver = false;
      return;
    }
    if (kind === 'installed' && moving) {
      this.handingOver = true;
      this.change({ phase: phase === 'moving' ? 'undocked' : 'docked' });
      return;
    }
    if (kind === 'abort' && moving) {
      this.callOff((payload as { reason: string }).reason);
      return;
    }
    if (['list', 'copy', 'installed', 'abort'].includes(kind) && !moving) {
      throw new Error(`${kind} in phase ${phase}`);
    }
    const to = satellite ? this.main : this.satellite;
    if (!['list', 'copy', 'rest'].includes(kind)) {
      to?.receive('terminal:window-message', message);
      return;
    }
    const number = this.payloads.push({ kind, data: payload }) - 1;
    to?.receive('terminal:window-message', { ...message, payload: number });
  }
}
