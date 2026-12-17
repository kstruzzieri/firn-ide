// A copy of a terminal, to draw in another window (#606). The serialize add-on
// turns a screen, its history and most modes into output that draws them again.
// It leaves out some state, which is added here.

import { SerializeAddon } from '@xterm/addon-serialize';
import type { Terminal as XTerm } from '@xterm/xterm';
import type { SavedMarks, ShellIntegration } from './shellIntegration';

export interface TerminalCopy {
  rows: number;
  cols: number;
  // Draws the history and the normal screen.
  normal: string;
  // Draws what comes after: a full-screen program's own screen, and the modes.
  rest: string;
  // The start of the escape sequence the output was cut in, if it was.
  tail: string;
  // Of the normal screen and the full-screen program's.
  cursors: { normal: Cursor; alt: Cursor };
  marks: SavedMarks;
  // How many lines of history it has, when it could not have them all.
  kept?: number;
}

// Where a screen's cursor is, and the place and colors saved for a program to
// return to. savedRow counts from the screen's first line, because a copy can
// have less history.
interface Cursor {
  x: number;
  y: number;
  savedX: number;
  savedRow: number;
  fg: number;
  bg: number;
}

// The largest copy sent to another window, in bytes of JSON. A thousand lines
// with every cell in its own colors take 14 MiB at 400 columns.
const COPY_LIMIT = 32 << 20;

// State xterm has no public way to read. The add-on reads this object too.
// terminalCopy.test.ts fails if an upgrade renames any of it.
interface Core {
  coreService: {
    isCursorHidden: boolean;
    decPrivateModes: { cursorStyle?: 'block' | 'underline' | 'bar'; cursorBlink?: boolean };
  };
  coreMouseService: { activeEncoding: string };
  buffers: {
    normal: CoreBuffer;
    alt: CoreBuffer;
    active: CoreBuffer;
    _onBufferActivate: {
      fire(change: { activeBuffer: CoreBuffer; inactiveBuffer: CoreBuffer }): void;
    };
  };
  _charsetService: { glevel: number; _charsets: (Record<string, string> | undefined)[] };
}

interface CoreBuffer {
  x: number;
  y: number;
  ybase: number;
  scrollTop: number;
  scrollBottom: number;
  savedX: number;
  savedY: number;
  savedCurAttrData: { fg: number; bg: number };
}

const coreOf = (term: XTerm) => (term as unknown as { _core: Core })._core;

export function createSerializer(term: XTerm): SerializeAddon {
  const serializer = new SerializeAddon();
  term.loadAddon(serializer);
  return serializer;
}

// The end of output that stops inside an escape sequence, from its ESC on, or
// ''. A string (a title, say) ends with BEL or ESC \, and the cut can fall
// between those two as well. Sequences that start with a C1 byte are not found.
// eslint-disable-next-line no-control-regex -- control characters are what it looks for
const UNFINISHED = /\x1b(?:[\]PX^_][^\x07\x1b]*\x1b?|\[[0-?]*[ -/]*|[ -/]*)$/;

// A sequence that holds a string, which can be long: an inline image is one.
// eslint-disable-next-line no-control-regex -- as above
const STRING = /^\x1b[\]PX^_]/;

/** Follows a terminal's output and keeps the unfinished sequence it ends in. */
export class OutputTail {
  private parts: string[] = [];
  private inString = false;

  add(output: string) {
    if (this.inString && !output.includes('\x07') && !output.includes('\x1b')) {
      this.parts.push(output);
      return;
    }
    const tail = UNFINISHED.exec(this.toString() + output)?.[0] ?? '';
    this.parts = tail ? [tail] : [];
    // After an ESC in a string, what comes next can end it.
    this.inString = STRING.test(tail) && !tail.endsWith('\x1b');
  }

  toString() {
    return this.parts.join('');
  }
}

// The state the add-on leaves out, as sequences that set it.
function extraState(term: XTerm): string {
  const { coreService, coreMouseService, buffers, _charsetService: charsets } = coreOf(term);
  let state = '';

  const { scrollTop, scrollBottom } = buffers.active;
  if (scrollTop !== 0 || scrollBottom !== term.rows - 1) {
    state += `\x1b[${scrollTop + 1};${scrollBottom + 1}r`;
  }

  const encoding = { SGR: 1006, SGR_PIXELS: 1016 }[coreMouseService.activeEncoding];
  if (encoding) state += `\x1b[?${encoding}h`;
  if (coreService.isCursorHidden) state += '\x1b[?25l';

  const { cursorStyle, cursorBlink } = coreService.decPrivateModes;
  if (cursorStyle) {
    const shape = { block: 1, underline: 3, bar: 5 }[cursorStyle];
    state += `\x1b[${cursorBlink ? shape : shape + 1} q`;
  }

  // Programs that draw boxes switch to the line-drawing set and back, so output
  // can be cut while it is on.
  const isDrawing = (set: number) => charsets._charsets[set]?.q === '─';
  if (isDrawing(0)) state += '\x1b(0';
  if (isDrawing(1)) state += '\x1b)0';
  if (charsets.glevel === 1) state += '\x0e';
  return state;
}

function cursorOf({ x, y, ybase, savedX, savedY, savedCurAttrData }: CoreBuffer): Cursor {
  const { fg, bg } = savedCurAttrData;
  return { x, y, savedX, savedRow: savedY - ybase, fg, bg };
}

function placeCursor(buffer: CoreBuffer, { x, y, savedX, savedRow, fg, bg }: Cursor) {
  buffer.x = x;
  buffer.y = y;
  buffer.savedX = savedX;
  buffer.savedY = buffer.ybase + savedRow;
  buffer.savedCurAttrData.fg = fg;
  buffer.savedCurAttrData.bg = bg;
}

/**
 * Copies a terminal that has drawn all it was given. tail is the unfinished end
 * of that output.
 */
export function copyTerminal(
  term: XTerm,
  serializer: SerializeAddon,
  shell: ShellIntegration,
  tail: string,
  limit = COPY_LIMIT
): TerminalCopy {
  const copyWith = (scrollback: number): TerminalCopy => {
    const normal = serializer.serialize({
      scrollback,
      excludeAltBuffer: true,
      excludeModes: true,
    });
    // The style in force goes with the cursor, at the end of each screen. Left on
    // here it would color the start of the full-screen program's screen, and
    // come back when that program ends.
    const reset = term.buffer.active.type === 'alternate' ? '\x1b[0m' : '';
    const { normal: normalScreen, alt } = coreOf(term).buffers;
    return {
      rows: term.rows,
      cols: term.cols,
      normal,
      rest: reset + serializer.serialize({ scrollback }).slice(normal.length) + extraState(term),
      tail,
      cursors: { normal: cursorOf(normalScreen), alt: cursorOf(alt) },
      marks: shell.save(),
    };
  };

  const history = term.buffer.normal.length - term.rows;
  let copy = copyWith(history);
  for (let kept = history >> 1; new Blob([JSON.stringify(copy)]).size > limit; kept >>= 1) {
    copy = { ...copyWith(kept), kept };
    if (kept === 0) break;
  }
  return copy;
}

/**
 * Tells a terminal that has just been opened that a full-screen program has it.
 * An xterm hides the command marks when its screens switch, and one that was
 * drawn before it was opened has missed that.
 */
export function noteFullScreen(term: XTerm) {
  if (term.buffer.active.type !== 'alternate') return;
  const { normal, alt, _onBufferActivate } = coreOf(term).buffers;
  _onBufferActivate.fire({ activeBuffer: alt, inactiveBuffer: normal });
}

/** Draws a copy in a new terminal of the copy's size. */
export async function drawCopy(term: XTerm, shell: ShellIntegration, copy: TerminalCopy) {
  // The marks belong to the normal screen, and xterm puts a new one on the
  // screen that is showing.
  term.write(copy.normal, () => shell.restore(copy.marks));
  await new Promise<void>((resolve) => term.write(copy.rest + copy.tail, resolve));
  // By hand. The add-on moves the cursor there step by step, and is one column off
  // after a line as wide as the screen; margins and origin mode move it too. And
  // the sequence that saves a cursor saves it with the style in force now.
  const { normal, alt } = coreOf(term).buffers;
  placeCursor(normal, copy.cursors.normal);
  placeCursor(alt, copy.cursors.alt);
}
