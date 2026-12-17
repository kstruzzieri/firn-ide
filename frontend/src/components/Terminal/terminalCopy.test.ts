import type { Terminal as XTerm } from '@xterm/xterm';
import recording from '../../__tests__/fixtures/terminalRecording.json';
import { createShellIntegration, type ShellIntegration } from './shellIntegration';
import type * as TerminalCopyModule from './terminalCopy';

jest.unmock('@xterm/xterm');
jest.unmock('@xterm/addon-serialize');

const COLORS = { fail: 'red', ok: 'gray', separator: 'silver' };

interface Opened {
  term: XTerm;
  shell: ShellIntegration;
  serializer: ReturnType<typeof TerminalCopyModule.createSerializer>;
  finished: jest.Mock;
}

let Terminal: typeof XTerm;
let copies: typeof TerminalCopyModule;
beforeAll(async () => {
  // xterm and the add-on probe canvas at import, which jsdom does not have.
  jest.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  ({ Terminal } = await import('@xterm/xterm'));
  copies = await import('./terminalCopy');
});

function open(rows = recording.rows, cols = recording.cols): Opened {
  const term = new Terminal({ rows, cols, allowProposedApi: true });
  const finished = jest.fn();
  return {
    term,
    finished,
    shell: createShellIntegration(term, COLORS, finished),
    serializer: copies.createSerializer(term),
  };
}

// At once: write() parses on a timer, and these tests write thousands of times.
const write = ({ term }: Opened, data: string) => coreOf(term).writeSync(data);

// Copies what was written so far into a new terminal.
async function move(from: Opened, written: string, limit?: number) {
  const to = open(from.term.rows, from.term.cols);
  const tail = new copies.OutputTail();
  tail.add(written);
  const copy = copies.copyTerminal(from.term, from.serializer, from.shell, tail.toString(), limit);
  await copies.drawCopy(to.term, to.shell, copy);
  return { to, copy };
}

interface Core {
  writeSync(data: string): void;
  coreService: { isCursorHidden: boolean; decPrivateModes: object };
  coreMouseService: { activeEncoding: string };
  buffer: { scrollTop: number; scrollBottom: number };
}
const coreOf = (term: XTerm) => (term as unknown as { _core: Core })._core;

// Everything a user could tell two terminals apart by.
function look({ term }: Opened) {
  const core = coreOf(term);
  const cells = [term.buffer.normal, term.buffer.alternate].map((buffer) => {
    const lines = Array.from({ length: buffer.length }, (_, y) => {
      const line = buffer.getLine(y)!;
      let text = line.isWrapped ? '~' : '';
      for (let x = 0; x < term.cols; x++) {
        const cell = line.getCell(x)!;
        const ink = cell.getChars().trim();
        text += ink || ' ';
        // The color of a space with no background or underline cannot be seen.
        if (ink) text += `{${cell.getFgColorMode()},${cell.getFgColor()},${cell.isBold()}}`;
        if (!cell.isBgDefault() || cell.isInverse() || cell.isUnderline()) {
          text += `[${cell.getBgColorMode()},${cell.getBgColor()},${cell.isInverse()},${cell.isUnderline()}]`;
        }
      }
      return text;
    });
    return { lines, baseY: buffer.baseY, x: buffer.cursorX, y: buffer.cursorY };
  });
  return {
    cells,
    active: term.buffer.active.type,
    modes: { ...term.modes },
    mouse: core.coreMouseService.activeEncoding,
    cursorHidden: core.coreService.isCursorHidden,
    margins: [core.buffer.scrollTop, core.buffer.scrollBottom],
    marks: term.markers.map((marker) => marker.line),
  };
}

it('finds the part of the output that is not a whole sequence yet', () => {
  const unfinished = (output: string) => {
    // The same whether it comes at once or a character at a time.
    const whole = new copies.OutputTail();
    whole.add(output);
    const parts = new copies.OutputTail();
    for (const part of output) parts.add(part);
    expect(parts.toString()).toBe(whole.toString());
    return whole.toString();
  };
  expect(unfinished('plain')).toBe('');
  expect(unfinished('done \x1b[31m')).toBe('');
  expect(unfinished('\x1b[31mred\x1b')).toBe('\x1b');
  expect(unfinished('\x1b[31mred\x1b[3')).toBe('\x1b[3');
  expect(unfinished('\x1b[?10')).toBe('\x1b[?10');
  expect(unfinished('\x1b(')).toBe('\x1b(');
  expect(unfinished('\x1b]133;D')).toBe('\x1b]133;D');
  // The end of a title can be cut in half too: ESC, then a backslash.
  expect(unfinished('\x1b]0;title\x1b')).toBe('\x1b]0;title\x1b');
  expect(unfinished('\x1b]0;title\x1b\\')).toBe('');
  expect(unfinished('\x1b]0;title\x07')).toBe('');
});

// An inline image is one sequence of megabytes, in chunks of 4 KiB. Looked through
// from its start at each chunk, 5 MiB took seconds.
it('keeps up with a sequence that goes on and on', () => {
  const tail = new copies.OutputTail();
  const chunk = 'A'.repeat(4096);
  tail.add('\x1b]1337;File=inline=1:');
  const start = performance.now();
  for (let i = 0; i < 5 * 256; i++) tail.add(chunk);
  expect(performance.now() - start).toBeLessThan(200);
  expect(tail.toString()).toHaveLength(21 + 5 * 256 * 4096);
  tail.add('\x07$ ');
  expect(tail.toString()).toBe('');
});

// A prompt with command marks, colors, wide characters, vim with the mouse and a
// visual selection, then back to the prompt. Moved at any point, it has to look
// and go on as if it had never moved.
it('moves a session at any point without a trace', async () => {
  const bar = '#'.repeat(recording.cols);
  const output =
    recording.output +
    // Lines as wide as the screen, written over as a progress display does, on
    // the normal screen and on a full-screen program's.
    `\r\n${bar}\r50%\r\n${bar}\x1b[?1049h\x1b[H${bar}\rback${bar}\x1b[?1049l\r\n${bar}\x1b[31mred\r\n$ `;
  const stayed = open();
  write(stayed, output);
  const end = look(stayed);
  expect(end.active).toBe('normal');

  const from = open();
  let seen = 0;
  for (let cut = 1; cut <= output.length; cut += 1) {
    write(from, output.slice(cut - 1, cut));
    const { to } = await move(from, output.slice(0, cut));
    const now = look(to);
    if (now.active === 'alternate') seen += 1;
    // Compared as text first: Jest's own comparison of this many cells is slow.
    if (JSON.stringify(now) !== JSON.stringify(look(from))) {
      throw new Error(`differs at ${cut}: ${JSON.stringify(output.slice(cut - 20, cut))}`);
    }
    write(to, output.slice(cut));
    if (JSON.stringify(look(to)) !== JSON.stringify(end)) {
      throw new Error(
        `ends differently from ${cut}: ${JSON.stringify(output.slice(cut - 20, cut))}`
      );
    }
    to.term.dispose();
  }
  expect(seen).toBeGreaterThan(500); // it was moved while vim was up, many times
}, 60_000);

const screen = ({ term }: Opened) => {
  const { active } = term.buffer;
  return Array.from({ length: term.rows }, (_, y) =>
    active.getLine(active.baseY + y)!.translateToString(true)
  ).filter(Boolean);
};

it.each([
  ['line drawing', '\x1b(0lqq', 'qk\x1b(B ok', ['┌───┐ ok']],
  ['line drawing in the second set', '\x1b)0\x0eqq', 'q\x0fq', ['───q']],
  ['a saved cursor', 'ab\x1b7\r\n\r\nzz', '\x1b8CD', ['abCD', 'zz']],
  // A line as wide as the screen leaves the cursor past its end.
  [
    'a full line that is being written over',
    `${'0'.repeat(20)}\rHello`,
    'X',
    ['HelloX00000000000000'],
  ],
  ['the end of a full line', '0'.repeat(20), 'X', ['0'.repeat(20), 'X']],
  [
    'a full line under a full-screen program',
    `${'0'.repeat(20)}\rHello\x1b[?1049h\x1b[Hedit`,
    '\x1b[?1049lX',
    ['HelloX00000000000000'],
  ],
  ['origin mode', '\x1b[3;6r\x1b[?6h\x1b[2;1Hab', 'cd', ['abcd']],
])('keeps %s', async (_name, before, after, want) => {
  const from = open(8, 20);
  write(from, before);
  const { to } = await move(from, before);
  write(to, after);
  expect(screen(to)).toEqual(want);
});

it('keeps the color a saved cursor was saved with', async () => {
  const from = open(8, 20);
  const before = '\x1b[32mab\x1b7\x1b[31m red';
  write(from, before);
  const { to } = await move(from, before);
  write(to, '\x1b8C');
  const line = to.term.buffer.active.getLine(0)!;
  expect(line.getCell(2)!.getFgColor()).toBe(2);
  expect(line.getCell(3)!.getFgColor()).toBe(1);
});

it('keeps the shape of the cursor', async () => {
  const from = open(8, 20);
  write(from, '\x1b[5 q');
  const { to } = await move(from, '\x1b[5 q');
  expect(coreOf(to.term).coreService.decPrivateModes).toMatchObject({
    cursorStyle: 'bar',
    cursorBlink: true,
  });
});

it('keeps the marks of commands, and one that is still running, under a full-screen program', async () => {
  const from = open(8, 20);
  const before =
    '\x1b]133;A\x07% ok\x1b]133;C\x07\r\n\x1b]133;D;0\x07' +
    '\x1b]133;A\x07% bad\x1b]133;C\x07\r\n\x1b]133;D;1\x07' +
    '\x1b]133;A\x07% vim\x1b]133;C\x07\r\n\x1b[?1049hfull screen';
  write(from, before);
  const decorate = jest.spyOn(Terminal.prototype, 'registerDecoration');
  const { to } = await move(from, before);
  // One bar for the first command; a bar and a separator for the second.
  expect(decorate).toHaveBeenCalledTimes(3);
  expect(to.finished).not.toHaveBeenCalled();

  // The command ends after the move: it gets its mark and is reported, once.
  write(to, '\x1b[?1049l\x1b]133;D;0\x07');
  expect(decorate).toHaveBeenCalledTimes(5);
  expect(to.term.markers.map(({ line }) => line)).toEqual([0, 1, 2]);
  expect(to.finished).toHaveBeenCalledTimes(1);
  decorate.mockRestore();
});

it('keeps less history rather than go over the limit, and says how much', async () => {
  const from = open(8, 20);
  const before = Array.from({ length: 400 }, (_, i) => `line ${i}`).join('\r\n');
  write(from, before);
  const whole = await move(from, before);
  expect(whole.copy.kept).toBeUndefined();

  const { to, copy } = await move(from, before, 2000);
  expect(new Blob([JSON.stringify(copy)]).size).toBeLessThanOrEqual(2000);
  expect(copy.kept).toBeGreaterThan(0);
  expect(to.term.buffer.active.length).toBe(copy.kept! + 8);
  expect(screen(to)).toEqual(screen(from));
});

// A copy reads state that xterm keeps to itself. An upgrade that renames one of
// these would lose it without an error.
it('still finds the private state it copies', () => {
  const core = coreOf(open().term);
  const buffer = {
    x: 0,
    y: 0,
    ybase: 0,
    scrollTop: 0,
    scrollBottom: recording.rows - 1,
    savedX: 0,
    savedY: 0,
    savedCurAttrData: { fg: expect.any(Number), bg: expect.any(Number) },
  };
  expect(core).toMatchObject({
    coreService: { isCursorHidden: false, decPrivateModes: expect.any(Object) },
    coreMouseService: { activeEncoding: 'DEFAULT' },
    buffers: {
      normal: buffer,
      alt: buffer,
      active: buffer,
      _onBufferActivate: { fire: expect.any(Function) },
    },
    _charsetService: { glevel: 0, _charsets: expect.any(Array) },
  });
});
