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
  savedCursor: SavedCursor | null;
  marks: SavedMarks;
  // How many lines of history it has, when it could not have them all.
  kept?: number;
}

// From the bottom screen's first line, because a copy can have less history.
interface SavedCursor {
  x: number;
  row: number;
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
  buffer: {
    x: number;
    y: number;
    ybase: number;
    scrollTop: number;
    scrollBottom: number;
    savedX: number;
    savedY: number;
    savedCurAttrData: { fg: number; bg: number };
  };
  _charsetService: { glevel: number; _charsets: (Record<string, string> | undefined)[] };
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
  const { coreService, coreMouseService, buffer, _charsetService: charsets } = coreOf(term);
  let state = '';

  const { scrollTop, scrollBottom } = buffer;
  const { originMode } = term.modes;
  const margins = scrollTop !== 0 || scrollBottom !== term.rows - 1;
  if (margins) state += `\x1b[${scrollTop + 1};${scrollBottom + 1}r`;
  // Setting the margins, or origin mode as the add-on does, moves the cursor.
  if (margins || originMode) {
    const row = buffer.y - (originMode ? scrollTop : 0);
    state += `\x1b[${row + 1};${buffer.x + 1}H`;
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

function savedCursor(term: XTerm): SavedCursor | null {
  const { savedX, savedY, savedCurAttrData, ybase } = coreOf(term).buffer;
  if (savedX === 0 && savedY === 0) return null;
  const { fg, bg } = savedCurAttrData;
  return { x: savedX, row: savedY - ybase, fg, bg };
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
    return {
      rows: term.rows,
      cols: term.cols,
      normal,
      rest: reset + serializer.serialize({ scrollback }).slice(normal.length) + extraState(term),
      tail,
      savedCursor: savedCursor(term),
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

/** Draws a copy in a new terminal of the copy's size. */
export async function drawCopy(term: XTerm, shell: ShellIntegration, copy: TerminalCopy) {
  // The marks belong to the normal screen, and xterm puts a new one on the
  // screen that is showing.
  term.write(copy.normal, () => shell.restore(copy.marks));
  await new Promise<void>((resolve) => term.write(copy.rest + copy.tail, resolve));
  if (!copy.savedCursor) return;
  const { buffer } = coreOf(term);
  const { x, row, fg, bg } = copy.savedCursor;
  buffer.savedX = x;
  buffer.savedY = buffer.ybase + row;
  // Set by hand: the sequence that saves a cursor saves it with the style in
  // force now.
  buffer.savedCurAttrData.fg = fg;
  buffer.savedCurAttrData.bg = bg;
}
