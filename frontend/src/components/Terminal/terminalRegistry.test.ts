import { waitFor } from '@testing-library/react';
import type { Terminal as XTerm } from '@xterm/xterm';
import { useIDEStore } from '../../stores/ideStore';
import { useTerminalStore } from '../../stores/terminalStore';
import { mainTerminalHost } from '../../terminalWindow/mainHost';
import { ResizeTerminal, WriteTerminal, WriteTerminalBinary } from '../../wails/bindings';
import { EventsOn } from '../../wails/runtime';

jest.unmock('@xterm/xterm');
jest.unmock('@xterm/addon-fit');
jest.unmock('@xterm/addon-serialize');
jest.mock('../../wails/bindings', () => ({
  WriteTerminal: jest.fn(),
  WriteTerminalBinary: jest.fn(),
  ResizeTerminal: jest.fn(),
}));

beforeEach(() => {
  // xterm probes canvas at import; jsdom supports only its DOM rendering fallback.
  jest.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  jest.mocked(WriteTerminal).mockReset().mockResolvedValue(undefined);
  jest.mocked(WriteTerminalBinary).mockReset().mockResolvedValue(undefined);
  jest.mocked(ResizeTerminal).mockReset().mockResolvedValue(undefined);
  useIDEStore.setState({ toast: null });
});

afterEach(() => {
  useTerminalStore.setState({ terminalSessions: [], activeTerminalSessionId: null });
  document.body.replaceChildren();
  jest.restoreAllMocks();
});

const newContainer = () => document.body.appendChild(document.createElement('div'));

// What + does: open the xterm, start the shell, show the session.
async function startSession(sessionId: string, container = newContainer()) {
  const { Terminal } = await import('@xterm/xterm');
  const registry = await import('./terminalRegistry');
  const open = jest.spyOn(Terminal.prototype, 'open');
  registry.setTerminalHost(mainTerminalHost);
  registry.ensureGlobalTerminalListener();
  const opened = registry.openTerminal(newContainer());
  registry.adoptTerminal(opened, { id: sessionId, title: `Title of ${sessionId}` });
  registry.acquireTerminal(sessionId, container);
  const term = open.mock.contexts.at(-1) as XTerm;
  const flush = () => new Promise<void>((resolve) => term.write('', resolve));
  return { registry, open, term, flush, container };
}

// Sends a backend event through the handler the registry registered for it,
// numbered as the backend numbers them.
const sent = new Map<string, number>();
function emit(
  event: 'terminal:output' | 'terminal:exit',
  payload: { termId: string; [field: string]: unknown }
) {
  const seq = (sent.get(payload.termId) ?? 0) + 1;
  sent.set(payload.termId, seq);
  const registration = jest.mocked(EventsOn).mock.calls.find(([name]) => name === event);
  if (!registration) throw new Error(`${event} listener not registered`);
  (registration[1] as (evt: object) => void)({ seq, ...payload });
}

const lines = (term: XTerm) => {
  const { active } = term.buffer;
  return Array.from({ length: active.length }, (_, i) =>
    active.getLine(i)!.translateToString(true)
  );
};

// Lets queued calls to the backend run.
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

it('preserves real scrollback, viewport and OSC markers while detached, until session close', async () => {
  // jsdom has no font geometry; the container still measures 0x0, so fitting is skipped.
  jest.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(256);
  jest.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(16);
  const sessionId = 'retained-real-xterm';
  const { registry, open, term, flush, container: firstContainer } = await startSession(sessionId);
  const output = (evt: { termId: string; data: string }) => emit('terminal:output', evt);
  const buffer = term.buffer.active;
  const element = term.element!;

  output({
    termId: sessionId,
    data:
      '\x1b]133;A\x07before collapse\x1b]133;C\x07\x1b]133;D;0\x07\r\n' +
      Array.from({ length: 40 }, (_, i) => `line ${i}\r\n`).join(''),
  });
  await flush();
  expect(buffer.getLine(0)?.translateToString(true)).toBe('before collapse');
  expect(buffer.baseY).toBeGreaterThan(0);
  const firstMarker = term.markers[0];
  expect(firstMarker).toBeDefined();
  term.scrollToLine(5);
  expect(buffer.viewportY).toBe(5);

  firstContainer.remove();
  output({
    termId: sessionId,
    data: '\x1b]133;A\x07during collapse\x1b]133;C\x07\x1b]133;D;1\x07\r\n',
  });
  await flush();
  expect(buffer.getLine(41)?.translateToString(true)).toBe('during collapse');
  expect(buffer.viewportY).toBe(5);
  const secondMarker = term.markers[1];
  expect(secondMarker).toBeDefined();
  expect(secondMarker.line).toBe(41);

  const nextContainer = newContainer();
  registry.acquireTerminal(sessionId, nextContainer);
  expect(open).toHaveBeenCalledTimes(1);
  expect(nextContainer).toContainElement(element);
  expect(term.buffer.active).toBe(buffer);
  expect(buffer.getLine(0)?.translateToString(true)).toBe('before collapse');
  expect(buffer.getLine(41)?.translateToString(true)).toBe('during collapse');
  expect(buffer.viewportY).toBe(5);
  expect(term.markers).toEqual([firstMarker, secondMarker]);
  expect(firstMarker.isDisposed).toBe(false);

  useTerminalStore.getState().removeTerminalSession(sessionId);
  expect(firstMarker.isDisposed).toBe(true);
  expect(secondMarker.isDisposed).toBe(true);
  expect(element.isConnected).toBe(false);
  expect(nextContainer).toBeEmptyDOMElement();
});

it('focuses a shell whether focus is requested before or after it is shown (#276)', async () => {
  const { openTerminal, adoptTerminal, acquireTerminal, focusTerminal } =
    await import('./terminalRegistry');
  const start = (sessionId: string) => {
    const starting = newContainer();
    adoptTerminal(openTerminal(starting), { id: sessionId, title: sessionId });
    const input = starting.querySelector('.xterm-helper-textarea');
    expect(input).not.toBeNull();
    return { input, show: () => acquireTerminal(sessionId, newContainer()) };
  };

  // Before: the xterm is still in the hidden box it was opened in, which
  // cannot hold focus in a browser, so focus waits for the move.
  const first = start('focus-requested-first');
  focusTerminal('focus-requested-first');
  expect(first.input).not.toHaveFocus();
  first.show();
  expect(first.input).toHaveFocus();

  const later = start('focus-requested-later');
  later.show();
  expect(later.input).not.toHaveFocus();
  focusTerminal('focus-requested-later');
  expect(later.input).toHaveFocus();
});

it('refreshes git status when a command finishes in a terminal (#602)', async () => {
  const { useGitStore } = await import('../../stores/gitStore');
  const original = useGitStore.getState().scheduleRefresh;
  const scheduleRefresh = jest.fn();
  useGitStore.setState({ scheduleRefresh });
  try {
    const sessionId = 'git-refresh-on-command';
    const { flush } = await startSession(sessionId);
    const output = (evt: { termId: string; data: string }) => emit('terminal:output', evt);

    output({ termId: sessionId, data: '\x1b]133;A\x07% \x1b]133;C\x07' });
    await flush();
    expect(scheduleRefresh).not.toHaveBeenCalled();
    output({ termId: sessionId, data: '\x1b]133;D;0\x07\r\n' });
    await flush();
    expect(scheduleRefresh).toHaveBeenCalledTimes(1);
  } finally {
    useGitStore.setState({ scheduleRefresh: original });
  }
});

describe('the size a shell starts at (#562 C2)', () => {
  it('lays out early output at the size the xterm was opened at, wherever it is shown', async () => {
    const { FitAddon } = await import('@xterm/addon-fit');
    jest.spyOn(FitAddon.prototype, 'proposeDimensions').mockReturnValue({ cols: 120, rows: 30 });
    const { openTerminal, adoptTerminal, acquireTerminal, ensureGlobalTerminalListener } =
      await import('./terminalRegistry');
    ensureGlobalTerminalListener();
    const box = newContainer();
    Object.defineProperty(box, 'clientWidth', { value: 960 });
    Object.defineProperty(box, 'clientHeight', { value: 480 });

    const { term } = openTerminal(box);
    expect([term.cols, term.rows]).toEqual([120, 30]);

    // The shell prints before its ID is known, and the user has moved to
    // another panel tab by then, so the container has no size to fit to.
    const opened = openTerminal(box);
    emit('terminal:output', { termId: 'early-wide', data: '\x1b[110Gright' });
    adoptTerminal(opened, { id: 'early-wide', title: 'Terminal 1' });
    acquireTerminal('early-wide', newContainer());
    await new Promise<void>((resolve) => opened.term.write('', resolve));

    expect(lines(opened.term)[0]).toBe(`${' '.repeat(109)}right`);
  });

  it('draws early output before it fits to a panel that shrank meanwhile', async () => {
    const { FitAddon } = await import('@xterm/addon-fit');
    const propose = jest
      .spyOn(FitAddon.prototype, 'proposeDimensions')
      .mockReturnValue({ cols: 120, rows: 30 });
    const registry = await import('./terminalRegistry');
    registry.ensureGlobalTerminalListener();
    const sized = () => {
      const element = newContainer();
      Object.defineProperty(element, 'clientWidth', { value: 960 });
      Object.defineProperty(element, 'clientHeight', { value: 480 });
      return element;
    };
    const opened = registry.openTerminal(sized());
    emit('terminal:output', { termId: 'shrank', data: '\x1b[110Gright\r\n% ' });
    propose.mockReturnValue({ cols: 80, rows: 30 });
    registry.adoptTerminal(opened, { id: 'shrank', title: 'Terminal 1' });
    registry.acquireTerminal('shrank', sized());
    registry.fitToContainer('shrank');

    await waitFor(() => expect(ResizeTerminal).toHaveBeenCalledWith('shrank', 30, 80));
    expect(opened.term.cols).toBe(80);
    // Drawn at 80 columns it would have been clamped there and split in two.
    expect(lines(opened.term).join('|')).toContain('right|');
  });
});

describe('input and resizes (#562 C3, C4)', () => {
  function deferred() {
    let resolve!: () => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<void>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }
  const cancellable = (promise: Promise<void>) => promise as ReturnType<typeof WriteTerminal>;

  it('sends input one call at a time, text and bytes in the order they came', async () => {
    const { term } = await startSession('ordered');
    const slow = deferred();
    jest.mocked(WriteTerminal).mockReturnValueOnce(cancellable(slow.promise));

    term.input('a');
    // A click at column 110 in the original mouse encoding: 0x20 + 110 = 0x8e.
    const core = (
      term as unknown as { _core: { coreService: { triggerBinaryEvent(d: string): void } } }
    )._core;
    core.coreService.triggerBinaryEvent('\x1b[M \x8e!');
    term.input('b');
    await settle();
    expect(WriteTerminal).toHaveBeenCalledTimes(1);
    expect(WriteTerminalBinary).not.toHaveBeenCalled();

    slow.resolve();
    await settle();
    expect(WriteTerminalBinary).toHaveBeenCalledWith('ordered', btoa('\x1b[M \x8e!'));
    expect(jest.mocked(WriteTerminal).mock.calls).toEqual([
      ['ordered', 'a'],
      ['ordered', 'b'],
    ]);
    expect(jest.mocked(WriteTerminalBinary).mock.invocationCallOrder[0]).toBeLessThan(
      jest.mocked(WriteTerminal).mock.invocationCallOrder[1]
    );
  });

  it('resizes while input waits on a program that is not reading', async () => {
    const container = newContainer();
    const { registry, term, flush } = await startSession('blocked-paste', container);
    await flush();
    jest.mocked(WriteTerminal).mockReturnValueOnce(cancellable(new Promise(() => {})));
    term.input('a long paste');
    await settle();

    Object.defineProperty(container, 'clientWidth', { value: 640 });
    Object.defineProperty(container, 'clientHeight', { value: 320 });
    registry.fitToContainer('blocked-paste');
    await settle();

    expect(ResizeTerminal).toHaveBeenCalledWith('blocked-paste', term.rows, term.cols);
  });

  it('says once that input is failing, and again only after it has worked', async () => {
    const { term } = await startSession('failing');
    const toast = () => useIDEStore.getState().toast?.message;
    const type = async (data: string) => {
      term.input(data);
      await settle();
    };

    jest.mocked(WriteTerminal).mockRejectedValue(new Error('session not found: failing'));
    await type('a');
    expect(toast()).toBe('Title of failing did not receive your input: session not found: failing');
    useIDEStore.getState().clearToast();
    await type('b');
    expect(toast()).toBeUndefined();

    jest.mocked(WriteTerminal).mockResolvedValueOnce(undefined);
    await type('c');
    await type('d');
    expect(toast()).toContain('did not receive your input');
  });

  it('says that a resize failed', async () => {
    const container = newContainer();
    const { registry, flush } = await startSession('unsized', container);
    await flush();
    jest.mocked(ResizeTerminal).mockRejectedValue(new Error('bad ioctl'));
    Object.defineProperty(container, 'clientWidth', { value: 640 });
    Object.defineProperty(container, 'clientHeight', { value: 320 });
    registry.fitToContainer('unsized');
    await settle();
    expect(useIDEStore.getState().toast?.message).toBe(
      'Title of unsized could not be resized: bad ioctl'
    );
  });

  it('drops queued input, silently, when the tab closes', async () => {
    const { term } = await startSession('closed-mid-paste');
    const paste = deferred();
    jest.mocked(WriteTerminal).mockReturnValueOnce(cancellable(paste.promise));
    term.input('a long paste');
    term.input('typed behind it');
    await settle();

    useTerminalStore.getState().removeTerminalSession('closed-mid-paste');
    paste.reject(new Error('file already closed'));
    await settle();

    expect(WriteTerminal).toHaveBeenCalledTimes(1);
    expect(useIDEStore.getState().toast).toBeNull();
  });
});

describe('the end of a shell (#562 D2)', () => {
  it.each([
    [{ exitCode: 0, signal: '' }, 'exited', 'The shell exited'],
    [{ exitCode: 3, signal: '' }, 'exit 3', 'The shell exited with code 3'],
    [{ exitCode: -1, signal: 'killed' }, 'killed', 'The shell was ended by a signal: killed'],
  ])('describes %j', async (exit, word, sentence) => {
    const { describeExit } = await import('./terminalRegistry');
    expect(describeExit(exit)).toEqual({ word, sentence });
  });

  it('prints the exit after the last output and takes no more input', async () => {
    const { term } = await startSession('ends');
    emit('terminal:output', { termId: 'ends', data: '\x1b[?1003h\x1b[31m% exit 3' });
    emit('terminal:exit', { termId: 'ends', exitCode: 3, signal: '' });

    await waitFor(() =>
      expect(lines(term).slice(0, 2)).toEqual(['% exit 3', '[The shell exited with code 3]'])
    );
    // Not in the red the shell left behind.
    expect(term.buffer.active.getLine(1)!.getCell(0)!.isFgDefault()).toBe(true);
    // With mouse reporting still on, a drag would not select text.
    expect(term.modes.mouseTrackingMode).toBe('none');
    expect(useTerminalStore.getState().terminalSessions[0].ended).toEqual({
      exitCode: 3,
      signal: '',
    });

    term.input('still typing');
    await settle();
    expect(WriteTerminal).not.toHaveBeenCalled();
  });

  it('prints that the exit status is unavailable when the wait failed', async () => {
    const { term } = await startSession('unknown-status');
    emit('terminal:exit', { termId: 'unknown-status', exitCode: -1, signal: '' });

    await waitFor(() =>
      expect(lines(term)).toContain('[The shell ended. Its exit status is unavailable]')
    );
  });

  it('lets Tab leave an ended terminal, and only then', async () => {
    const { container } = await startSession('tab-out');
    const input = container.querySelector('.xterm-helper-textarea')!;
    // WebKitGTK names Shift+Tab "Unidentified"; its keyCode is still Tab's.
    const tab = (init: KeyboardEventInit = { key: 'Tab' }) => {
      const event = new KeyboardEvent('keydown', {
        ...init,
        keyCode: 9,
        bubbles: true,
        cancelable: true,
      });
      input.dispatchEvent(event);
      return event;
    };
    expect(tab().defaultPrevented).toBe(true);
    emit('terminal:exit', { termId: 'tab-out', exitCode: 0, signal: '' });
    expect(tab().defaultPrevented).toBe(false);
    expect(tab({ key: 'Unidentified', shiftKey: true }).defaultPrevented).toBe(false);
  });

  it('prints the exit below output that the cursor was left above', async () => {
    const { term } = await startSession('progress');
    // A progress display redraws its lines from the top, so a program killed
    // while it does leaves the cursor there.
    emit('terminal:output', {
      termId: 'progress',
      data: 'building 1/3\r\nbuilding 2/3\r\nimportant error message here\x1b[2A\r',
    });
    emit('terminal:exit', { termId: 'progress', exitCode: 1, signal: '' });

    await waitFor(() =>
      expect(lines(term).slice(0, 4)).toEqual([
        'building 1/3',
        'building 2/3',
        'important error message here',
        '[The shell exited with code 1]',
      ])
    );
  });

  it('prints the exit below a screen full of output', async () => {
    const { term } = await startSession('full');
    const output = Array.from({ length: term.rows + 5 }, (_, i) => `line ${i}`);
    emit('terminal:output', { termId: 'full', data: `${output.join('\r\n')}\x1b[H` });
    emit('terminal:exit', { termId: 'full', exitCode: 0, signal: '' });

    await waitFor(() => expect(lines(term)).toEqual([...output, '[The shell exited]']));
  });

  // 1049 saves the cursor on the way in; the older 47 does not.
  it.each(['1049', '47'])(
    'returns to the normal screen when a full-screen program (mode %s) went with the shell',
    async (mode) => {
      const termId = `full-screen-${mode}`;
      const { term, flush } = await startSession(termId);
      emit('terminal:output', {
        termId,
        data: `% ls\r\nfile\r\n% vim\r\n\x1b[?${mode}h\x1b[Hfull screen`,
      });
      await flush();
      expect(term.buffer.active.type).toBe('alternate');
      emit('terminal:exit', { termId, exitCode: -1, signal: 'killed' });

      await waitFor(() =>
        expect(lines(term).filter(Boolean)).toEqual([
          '% ls',
          'file',
          '% vim',
          '[The shell was ended by a signal: killed]',
        ])
      );
      expect(term.buffer.active.type).toBe('normal');
    }
  );

  it('keeps the last line whole when the panel narrows after the end', async () => {
    const { term } = await startSession('narrowed');
    emit('terminal:exit', { termId: 'narrowed', exitCode: 3, signal: '' });
    await waitFor(() => expect(lines(term)).toContain('[The shell exited with code 3]'));

    // A live shell redraws its own line after a resize; an ended one cannot.
    term.resize(20, 24);
    expect(lines(term).join('')).toContain('[The shell exited with code 3]');
  });

  it('prints nothing into a tab closed just as its shell ended', async () => {
    const error = jest.spyOn(console, 'error');
    const warn = jest.spyOn(console, 'warn');
    const { registry, term } = await startSession('closed-at-the-end');
    const write = jest.spyOn(term, 'write');
    emit('terminal:output', { termId: 'closed-at-the-end', data: 'last words' });
    emit('terminal:exit', { termId: 'closed-at-the-end', exitCode: 0, signal: '' });
    registry.cleanupSessionBuffers('closed-at-the-end');
    useTerminalStore.getState().removeTerminalSession('closed-at-the-end');
    write.mockClear();
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(write).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it('keeps an exit that comes before the session has a tab', async () => {
    const registry = await import('./terminalRegistry');
    registry.ensureGlobalTerminalListener();
    const opened = registry.openTerminal(newContainer());
    emit('terminal:output', { termId: 'dead-on-arrival', data: 'no such shell' });
    emit('terminal:exit', { termId: 'dead-on-arrival', exitCode: 127, signal: '' });
    registry.adoptTerminal(opened, { id: 'dead-on-arrival', title: 'Terminal 1' });

    await waitFor(() =>
      expect(lines(opened.term).slice(0, 2)).toEqual([
        'no such shell',
        '[The shell exited with code 127]',
      ])
    );
    expect(useTerminalStore.getState().terminalSessions[0].ended?.exitCode).toBe(127);
  });

  it('keeps nothing for a tab that closed before its shell ended', async () => {
    const { registry } = await startSession('closed-first');
    registry.cleanupSessionBuffers('closed-first');
    useTerminalStore.getState().removeTerminalSession('closed-first');
    emit('terminal:output', { termId: 'closed-first', data: 'logout' });
    emit('terminal:exit', { termId: 'closed-first', exitCode: -1, signal: 'hangup' });

    // The backend never reuses an ID. Reusing it here shows what was kept for
    // it: neither its last output nor, once its exit has come, its ID, which
    // would hold back this output.
    sent.delete('closed-first');
    emit('terminal:output', { termId: 'closed-first', data: 'fresh' });
    const { term, flush } = await startSession('closed-first');
    await flush();
    expect(lines(term)[0]).toBe('fresh');
    expect(useTerminalStore.getState().terminalSessions[0].ended).toBeUndefined();
  });
});
