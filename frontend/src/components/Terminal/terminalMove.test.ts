/** The terminals of one window going on in another (#606). */
import { waitFor } from '@testing-library/react';
import type { Terminal as XTerm } from '@xterm/xterm';
import { linesOf, loadPage, settle, shell, type Page } from '../../__tests__/helpers/terminalPages';

jest.unmock('@xterm/xterm');
jest.unmock('@xterm/addon-fit');
jest.unmock('@xterm/addon-serialize');
jest.mock('../../wails/bindings', () => ({
  WriteTerminal: jest.fn(),
  WriteTerminalBinary: jest.fn(),
  ResizeTerminal: jest.fn(),
  CreateTerminal: jest.fn(),
  CloseTerminal: jest.fn(),
}));

let pages: Page[] = [];
let from: Page;
let to: Page;

beforeEach(() => {
  jest.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  pages = [loadPage(), loadPage()];
  [from, to] = pages;
  from.registry.ensureGlobalTerminalListener();
  // The window that is going to get the terminals holds their output.
  to.registry.holdOutput();
  to.registry.ensureGlobalTerminalListener();
});

afterEach(() => {
  pages.forEach((page) => page.dispose());
  document.body.replaceChildren();
  jest.restoreAllMocks();
});

// What + does, with the shell's ID already known.
function start(page: Page, id: string, title = `Title of ${id}`) {
  const opened = page.registry.openTerminal(page.panel());
  page.registry.adoptTerminal(opened, { id, title });
  page.registry.acquireTerminal(id, page.panel());
  return opened.term;
}

async function copyAll(source = from, target = to) {
  source.registry.holdOutput();
  const list = source.registry.listSessions();
  for (const { id } of list.sessions) {
    await target.registry.receiveSession(await source.registry.copySession(id));
  }
  return list;
}

// A whole move that goes well, without Go's part in it.
async function move(source = from, target = to) {
  const list = await copyAll(source, target);
  expect(target.registry.findHole(list.sessions)).toBeNull();
  target.registry.installSessions(list);
  const terms = list.sessions.map(({ id }) => target.show(id, target.panel()));
  target.registry.releaseInput(await source.registry.giveUpSessions());
  await settle();
  return terms;
}

const count = (n: number, start = 0) =>
  Array.from({ length: n }, (_, i) => `n${start + i}\r\n`).join('');
const numbers = (lines: string[]) => lines.filter((line) => /^n\d+$/.test(line));
const upTo = (n: number) => Array.from({ length: n }, (_, i) => `n${i}`);

it('goes on in the other window with nothing lost and nothing twice, there and back', async () => {
  const sh = shell('term-1', pages);
  start(from, 'term-1');
  sh.print(count(10));
  sh.print(count(10, 10));

  const list = await copyAll();
  sh.print(count(10, 20)); // after the copy, before the other window has it
  to.registry.installSessions(list);
  const there = to.show('term-1', to.panel());
  sh.print(count(10, 30));
  to.registry.releaseInput(await from.registry.giveUpSessions());
  sh.print(count(10, 40));
  await settle();
  expect(numbers(linesOf(there))).toEqual(upTo(50));
  expect(to.store.getState().terminalSessions).toEqual([
    { id: 'term-1', title: 'Title of term-1' },
  ]);
  expect(from.store.getState().terminalSessions).toEqual([]);

  // Back. The first window ignored output all this time.
  const [back] = await move(to, from);
  sh.print(count(10, 50));
  await settle();
  expect(numbers(linesOf(back))).toEqual(upTo(60));
});

it('does not draw a chunk again that the copy had and the window got late', async () => {
  const sh = shell('term-1', pages);
  start(from, 'term-1');
  sh.print(count(5));
  const late = { termId: 'term-1', seq: sh.print(count(5, 5), [from]), data: count(5, 5) };
  const list = await copyAll();
  expect(to.registry.findHole(list.sessions)).toBeNull();
  to.registry.installSessions(list);
  const term = to.show('term-1', to.panel());
  to.receive('terminal:output', late);
  sh.print(count(5, 10));
  await settle();
  expect(numbers(linesOf(term))).toEqual(upTo(15));
});

it('goes on in the middle of an escape sequence, after one move or two', async () => {
  const sh = shell('term-1', pages);
  start(from, 'term-1');
  sh.print('plain \x1b[3');
  await move();
  const [term] = await move(to, from);
  sh.print('1mred');
  await settle();
  expect(linesOf(term)[0]).toBe('plain red');
  expect(term.buffer.active.getLine(0)!.getCell(6)!.getFgColor()).toBe(1);
});

it('finds a chunk that never came, before the move and after it', async () => {
  const sh = shell('term-1', pages);
  start(from, 'term-1');
  sh.print(count(2));
  const list = await copyAll();
  sh.print(count(2, 2), [from]);
  sh.print(count(2, 4));
  expect(to.registry.findHole(list.sessions)).toBe('Title of term-1');

  // The first window still has everything, and goes on.
  to.registry.dropReceived();
  from.registry.resumeOutput();
  await settle();
  expect(from.store.getState().terminalSessions).toEqual(
    list.sessions.map(({ id, title }) => ({ id, title }))
  );

  const term = start(from, 'term-2');
  const other = shell('term-2', [from]);
  other.print('one\r\n');
  other.print('two\r\n', []);
  other.print('three\r\n');
  await settle();
  expect(linesOf(term).filter(Boolean)).toEqual(['one', '[Some output was lost here]', 'three']);
});

it('goes on in the first window when the move is called off', async () => {
  const sh = shell('term-1', pages);
  const term = start(from, 'term-1');
  sh.print(count(5));
  await copyAll();
  sh.print(`${count(5, 5)}\x1b[6n`); // the program asks where the cursor is
  sh.exit(0);
  await settle();
  expect(from.typed('term-1')).toBe('');
  expect(from.store.getState().terminalSessions[0].ended).toBeUndefined();

  to.registry.dropReceived();
  from.registry.resumeOutput();
  await waitFor(() => expect(linesOf(term)).toContain('[The shell exited]'));
  expect(numbers(linesOf(term))).toEqual(upTo(10));
  expect(to.store.getState().terminalSessions).toEqual([]);
  expect(to.typed('term-1')).toBe('');
});

describe('the end of a shell around a move', () => {
  it('keeps a terminal that had ended, with its closing line, and says nothing again', async () => {
    const sh = shell('term-1', pages);
    start(from, 'term-1');
    sh.print('last words');
    sh.exit(3);
    const [term] = await move();
    expect(linesOf(term).filter(Boolean)).toEqual(['last words', '[The shell exited with code 3]']);
    expect(to.store.getState().terminalSessions[0].ended).toEqual({ exitCode: 3, signal: '' });
    expect(to.store.getState().lastEndedTerminalSessionId).toBeNull();
    term.input('still typing');
    await settle();
    expect(to.typed('term-1')).toBe('');
  });

  it('ends a terminal in the window it moved to when its shell ends on the way', async () => {
    const sh = shell('term-1', pages);
    start(from, 'term-1');
    const list = await copyAll();
    sh.print('last words');
    sh.exit(0);
    to.registry.installSessions(list);
    const term = to.show('term-1', to.panel());
    await settle();
    expect(linesOf(term).filter(Boolean)).toEqual(['last words', '[The shell exited]']);
    expect(to.store.getState().lastEndedTerminalSessionId).toBe('term-1');
    expect(from.store.getState().lastEndedTerminalSessionId).toBeNull();
  });

  it('keeps nothing for a tab closed just before the move', async () => {
    start(from, 'term-1');
    start(from, 'term-2');
    from.registry.closeSession('term-1');
    const list = await copyAll();
    to.registry.installSessions(list);
    const sh = shell('term-1', pages);
    sh.print('logout');
    sh.exit(-1, 'hangup');
    // The backend never reuses an ID. Reusing it shows what was kept for it.
    shell('term-1', [to]).print('fresh');
    const term = start(to, 'term-1');
    await settle();
    expect(linesOf(term)[0]).toBe('fresh');
  });
});

describe('input around a move', () => {
  const blocked = () => {
    let finish!: () => void;
    const call = new Promise<void>((resolve) => (finish = resolve));
    return { call, finish };
  };

  it('types what was still waiting before anything typed in the new window', async () => {
    const term = start(from, 'term-1');
    const paste = blocked();
    from.calls.WriteTerminal.mockReturnValueOnce(paste.call);
    term.input('a long paste');
    term.input('then this');
    const list = await copyAll();
    term.input(' and this');
    to.registry.installSessions(list);
    const moved = to.show('term-1', to.panel());
    moved.input('typed in the new window');
    const rest = from.registry.giveUpSessions();
    await settle();
    expect(to.typed('term-1')).toBe('');

    paste.finish();
    to.registry.releaseInput(await rest);
    await settle();
    expect(from.calls.WriteTerminal).toHaveBeenCalledTimes(1);
    expect(to.typed('term-1')).toBe('then this and thistyped in the new window');
  });

  it('does not submit the line when a handed-over write fails in the new window', async () => {
    start(from, 'term-1');
    to.registry.installSessions(await copyAll());
    const moved = to.show('term-1', to.panel());
    moved.input('\r');
    to.calls.WriteTerminal.mockRejectedValueOnce(new Error('write failed'));
    to.registry.releaseInput({ 'term-1': [{ text: 'marker' }] });
    await settle();
    expect(to.typed('term-1')).toBe('');
    expect(to.host.say).toHaveBeenCalled();
    moved.input('fresh');
    await settle();
    expect(to.typed('term-1')).toBe('fresh');
  });

  it.each(['fails', 'times out'])(
    'keeps an uncertain line out of the shell when its last write %s',
    async (failure) => {
      const term = start(from, 'term-1');
      const other = start(from, 'term-2');
      const list = await copyAll();
      const held = blocked();
      from.calls.WriteTerminal.mockImplementationOnce(async () => {
        await held.call;
        throw new Error('write failed');
      });
      term.input('prefix');
      term.input('suffix\r');
      other.input('another session');
      to.registry.installSessions(list);
      const moved = to.show('term-1', to.panel());
      moved.input('\r');
      to.show('term-2', to.panel()).input(' still works');
      jest.useFakeTimers();
      try {
        const rest = from.registry.giveUpSessions();
        if (failure === 'fails') held.finish();
        await jest.advanceTimersByTimeAsync(1100);
        to.registry.releaseInput(await rest);
        held.finish();
      } finally {
        jest.useRealTimers();
      }
      await settle();
      expect(to.typed('term-1')).toBe('');
      expect(to.host.say).toHaveBeenCalled();
      expect(from.typed('term-2') + to.typed('term-2')).toBe('another session still works');
      moved.input('fresh');
      await settle();
      expect(to.typed('term-1')).toBe('fresh');
    }
  );

  it('answers a program from one window only, and never because of the copy', async () => {
    const sh = shell('term-1', pages);
    start(from, 'term-1');
    sh.print('\x1b[?1004h\x1b[6n'); // focus reports on, and a question
    await settle();
    const before = from.typed('term-1');
    expect(before).toContain('\x1b[1;1R');

    const list = await copyAll();
    sh.print('\x1b[5n');
    to.registry.installSessions(list);
    await settle();
    expect(to.typed('term-1')).toBe('');
    to.registry.releaseInput(await from.registry.giveUpSessions());
    await settle();
    expect(to.typed('term-1')).toBe('\x1b[0n');
    expect(from.typed('term-1')).toBe(before);
  });
});

it('sizes the shell once, from the window that has the terminal', async () => {
  start(from, 'term-1');
  await settle();
  from.calls.ResizeTerminal.mockClear();

  const list = await copyAll();
  from.registry.fitToContainer('term-1');
  to.registry.installSessions(list);
  to.show('term-1', to.panel());
  await settle();
  expect(to.calls.ResizeTerminal).not.toHaveBeenCalled();

  to.registry.releaseInput(await from.registry.giveUpSessions());
  await settle();
  expect(from.calls.ResizeTerminal).not.toHaveBeenCalled();
  expect(to.calls.ResizeTerminal).toHaveBeenCalledTimes(1);
});

it('reports a command that ends on the way once, from the window that draws its end', async () => {
  const sh = shell('term-1', pages);
  start(from, 'term-1');
  sh.print('\x1b]133;A\x07% make\x1b]133;C\x07\r\n');
  const list = await copyAll();
  sh.print('\x1b]133;D;0\x07');
  await settle();
  to.registry.installSessions(list);
  await settle();
  expect(to.host.commandFinished).toHaveBeenCalledTimes(1);
  expect(from.host.commandFinished).not.toHaveBeenCalled();
});

it('keeps the command marks off a full-screen program, there and back', async () => {
  const marks = (term: XTerm) =>
    Array.from(
      term.element!.querySelectorAll<HTMLElement>('.xterm-decoration'),
      ({ style }) => style.display
    );
  const sh = shell('term-1', pages);
  start(from, 'term-1');
  sh.print('\x1b]133;A\x07% false\x1b]133;C\x07\r\n\x1b]133;D;1\x07');
  sh.print('\x1b]133;A\x07% vim\x1b]133;C\x07\r\n\x1b[?1049hfull screen');

  const [there] = await move();
  await waitFor(() => expect(marks(there)).toEqual(['none']));
  from.registry.holdOutput();
  const [back] = await move(to, from);
  await waitFor(() => expect(marks(back)).toEqual(['none']));

  // They are back with the prompt.
  sh.print('\x1b[?1049l');
  await waitFor(() => expect(marks(back)).toEqual(['block']));
});

it('keeps the order, the names and the tab that was showing', async () => {
  for (const id of ['term-1', 'term-2', 'term-3']) start(from, id);
  from.store.getState().reorderTerminalSessions(0, 2);
  from.store.getState().renameTerminalSession('term-3', 'build');
  from.store.getState().setActiveTerminalSession('term-3');
  await move();
  const { terminalSessions, activeTerminalSessionId } = to.store.getState();
  expect(terminalSessions.map(({ title }) => title)).toEqual([
    'Title of term-2',
    'build',
    'Title of term-1',
  ]);
  expect(activeTerminalSessionId).toBe('term-3');
});

it('moves a window with no terminals', async () => {
  expect(await move()).toEqual([]);
  expect(to.store.getState().terminalSessions).toEqual([]);
});

it('draws the end of a shell once when it ends while its terminal is brought back', async () => {
  to.registry.recoverSessions([{ termId: 'term-1', ended: true, exitCode: 3, signal: '' }], {
    sessions: [],
    activeId: null,
    closing: [],
  });
  const term = to.show('term-1', to.panel());
  await settle();
  // Go lists the exit a moment before it sends it.
  to.receive('terminal:exit', { termId: 'term-1', seq: 9, exitCode: 3, signal: '' });
  await settle();
  expect(linesOf(term).filter((line) => line.includes('exited'))).toHaveLength(1);
  expect(to.store.getState().lastEndedTerminalSessionId).toBeNull();
});

it('draws the last output of a shell before the line that says it ended', async () => {
  const sh = shell('term-1', [to]);
  sh.print('final output');
  sh.exit(3);
  to.registry.recoverSessions([{ termId: 'term-1', ended: true, exitCode: 3, signal: '' }], {
    sessions: [],
    activeId: null,
    closing: [],
  });
  const term = to.show('term-1', to.panel());
  await settle();
  expect(linesOf(term).filter(Boolean)).toEqual([
    '[Earlier output was lost with the terminal window]',
    'final output',
    '[The shell exited with code 3]',
  ]);
  expect(to.store.getState().terminalSessions[0].ended).toEqual({ exitCode: 3, signal: '' });
});

it('brings terminals back without their output when their window is lost', async () => {
  const info = (termId: string, ended = false, exitCode = 0) => ({
    termId,
    ended,
    exitCode,
    signal: '',
  });
  const sh = shell('term-2', [to]);
  sh.print('held '); // seen after the window was lost, before the list came
  to.registry.recoverSessions([info('term-2'), info('term-4', true, 3), info('term-9')], {
    sessions: [
      { id: 'term-4', title: 'build' },
      { id: 'term-3', title: 'closed since' },
      { id: 'term-2', title: 'server' },
    ],
    activeId: 'term-2',
    closing: [],
  });
  const term = to.show('term-2', to.panel());
  sh.print('and live');
  await settle();

  const { terminalSessions, activeTerminalSessionId } = to.store.getState();
  // The old order first, then one the window had not reported yet.
  expect(terminalSessions).toEqual([
    { id: 'term-4', title: 'build', ended: { exitCode: 3, signal: '' } },
    { id: 'term-2', title: 'server' },
    { id: 'term-9', title: 'Terminal 1' },
  ]);
  expect(activeTerminalSessionId).toBe('term-2');
  expect(to.store.getState().lastEndedTerminalSessionId).toBeNull();
  expect(linesOf(term).filter(Boolean)).toEqual([
    '[Earlier output was lost with the terminal window]',
    'held and live',
  ]);
  // Each live shell gets the size its new terminal draws at, also one whose tab
  // is not showing. A resize to the size it has would tell its program nothing,
  // so it is one row smaller for a moment.
  const { rows, cols } = term;
  expect(to.calls.ResizeTerminal.mock.calls.slice(0, 4)).toEqual([
    ['term-2', rows - 1, cols],
    ['term-9', rows - 1, cols],
    ['term-2', rows, cols],
    ['term-9', rows, cols],
  ]);
  term.input('x');
  await settle();
  expect(to.typed('term-2')).toBe('x');
});
