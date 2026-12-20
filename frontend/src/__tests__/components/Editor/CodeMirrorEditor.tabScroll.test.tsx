import { render, fireEvent, act } from '@testing-library/react';
import { EditorSelection } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { wordWrapCompartment } from '../../../components/Editor/codemirror/extensions';
import { beginEditorIntent } from '../../../utils/editorIntent';
import { Editor } from '../../../components/Editor';
import { useIDEStore, type EditorFile } from '../../../stores/ideStore';
import { useGitStore } from '../../../stores/gitStore';

jest.mock('../../../wails/bindings', () => ({
  OpenFolderDialog: jest.fn(),
  ListRecentWorkspaces: jest.fn(() => Promise.resolve([])),
}));
jest.mock('../../../wails/runtime', () => ({ WindowSetTitle: jest.fn() }));
jest.mock('../../../components/Editor/GitDiffView', () => ({
  GitDiffView: () => <button>Diff control</button>,
}));

// A browser-like layout for the editor, so real CodeMirror measures: a row is
// 18px tall (CodeMirror estimates 14px until it measures), each character is
// 7px wide, a wrapped line takes the rows its characters need, and the
// scroller clamps its offsets to the content the way a browser does, using only
// the lines that are rendered at that moment.
const LINE = 18;
const CHAR = 7;
const WIDTH = 600;
const HEIGHT = 400;

const clamp = (value: number, max: number) => Math.max(0, Math.min(value, max));

function simulateLayout(view: EditorView) {
  const scroller = view.scrollDOM;
  const hidden = () => view.dom.closest('[style*="display: none"]') !== null;
  const wraps = () => view.contentDOM.classList.contains('cm-lineWrapping');
  const textWidth = (line: Element) => (line.textContent ?? '').length * CHAR;
  const widest = () =>
    wraps()
      ? WIDTH
      : Math.max(0, ...Array.from(view.contentDOM.querySelectorAll('.cm-line'), textWidth));
  const maxTop = () => Math.max(0, view.contentHeight - HEIGHT);
  const maxLeft = () => Math.max(0, widest() - WIDTH);
  // Hidden, the scroller has no box: it reads 0 and ignores writes, and it
  // gets back the offsets it had when it is shown again, as in WebKit.
  let top = 0;
  let left = 0;
  Object.defineProperties(scroller, {
    clientHeight: { configurable: true, get: () => (hidden() ? 0 : HEIGHT) },
    clientWidth: { configurable: true, get: () => (hidden() ? 0 : WIDTH) },
    scrollHeight: {
      configurable: true,
      get: () => Math.max(HEIGHT, view.contentHeight),
    },
    scrollTop: {
      configurable: true,
      get: () => (hidden() ? 0 : (top = clamp(top, maxTop()))),
      set: (value: number) => {
        if (!hidden()) top = clamp(value, maxTop());
      },
    },
    scrollLeft: {
      configurable: true,
      get: () => (hidden() ? 0 : (left = clamp(left, maxLeft()))),
      set: (value: number) => {
        if (!hidden()) left = clamp(value, maxLeft());
      },
    },
  });

  scroller.getBoundingClientRect = () =>
    hidden() ? new DOMRect() : new DOMRect(0, 0, WIDTH, HEIGHT);
  view.contentDOM.getBoundingClientRect = () =>
    hidden()
      ? new DOMRect()
      : new DOMRect(-left, -top, Math.max(WIDTH, widest()), view.contentHeight);
  // jsdom cannot hit-test; the word wrap anchor (#619) asks for the top line.
  jest
    .spyOn(view, 'posAtCoords')
    .mockImplementation(({ y }) => view.lineBlockAtHeight(y - view.documentTop).from);
}

// jsdom has no ResizeObserver; `resized` reports a size change to every one,
// as a browser does when a hidden editor gets its box back.
const resizeCallbacks = new Set<() => void>();
class FakeResizeObserver {
  private readonly fire: () => void;
  constructor(callback: ResizeObserverCallback) {
    this.fire = () => callback([], this as unknown as ResizeObserver);
  }
  observe() {
    resizeCallbacks.add(this.fire);
  }
  unobserve() {}
  disconnect() {
    resizeCallbacks.delete(this.fire);
  }
}
const resized = () => act(() => resizeCallbacks.forEach((fire) => fire()));

// jsdom has no text geometry; real CodeMirror measures ranges between user events.
beforeAll(() => {
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () => new DOMRect();
  globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;
});

function file(id: string, content: string): EditorFile {
  return {
    id,
    path: id,
    name: id.split('/').pop() ?? id,
    content,
    isModified: false,
  } as EditorFile;
}

function getView(container: HTMLElement, fileId: string): EditorView {
  const dom = container.querySelector<HTMLElement>('[data-file-id="' + fileId + '"] .cm-editor');
  const view = dom ? EditorView.findFromDOM(dom) : null;
  if (!view) throw new Error('CodeMirror view not found');
  return view;
}

const A = '/w/a.ts';
const B = '/w/b.ts';
const show = (id: string) => act(() => useIDEStore.getState().setActiveFile(id));
// Drain CodeMirror's resize debounce and subsequent animation frames.
const frames = () =>
  act(() => {
    jest.advanceTimersByTime(128);
  });

const lines = (count: number, text: (n: number) => string) =>
  Array.from({ length: count }, (_, i) => text(i + 1)).join('\n');

beforeEach(() => {
  jest.useFakeTimers();
  localStorage.clear();
  useGitStore.setState({ diffSession: null, diffFocused: false });
  useIDEStore.setState({
    workspace: { name: 'w', path: '/w' },
    activeFileId: A,
    recentWorkspaces: [],
    scrollPositions: {},
    cursorPositions: {},
    pendingEditorNavigation: null,
  });
});

afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
  resizeCallbacks.clear();
  localStorage.clear();
});

function observePositioning() {
  return {
    scroll: jest.spyOn(EditorView, 'scrollIntoView'),
    wrap: jest.spyOn(wordWrapCompartment, 'reconfigure'),
  };
}

describe('switching between unchanged files', () => {
  beforeEach(() => {
    // Rows created as a file scrolls must use the wrapping of their own editor.
    const original = Element.prototype.getBoundingClientRect;
    jest.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: Element
    ) {
      if (!this.classList.contains('cm-line')) return original.call(this);
      if (this.closest('[style*="display: none"]')) return new DOMRect();
      const perRow = Math.floor(WIDTH / CHAR);
      const rows = this.closest('.cm-lineWrapping')
        ? Math.max(1, Math.ceil((this.textContent ?? '').length / perRow))
        : 1;
      return new DOMRect(0, 0, WIDTH, rows * LINE);
    });
  });

  it.each([
    {
      name: 'deeply wrapped text',
      wrap: true,
      row: 351,
      left: 0,
      text: (n: number) => 'x'.repeat(n % 7 === 2 ? 440 : 6) + n,
    },
    {
      name: 'sideways-scrolled text',
      wrap: false,
      row: 151,
      left: 240,
      text: (n: number) => 'x'.repeat(200) + n,
    },
    {
      name: 'a short top line above a wide line',
      wrap: false,
      row: 33,
      left: 240,
      text: (n: number) => 'line ' + n + (n === 52 ? 'x'.repeat(300) : ''),
    },
  ])('keeps both offsets exactly for $name without positioning', ({ wrap, row, left, text }) => {
    useIDEStore.setState({
      openFiles: [
        file(A, lines(1000, text)),
        file(
          B,
          lines(1000, (n) => 'other ' + n)
        ),
      ],
      editorWordWrap: wrap,
    });
    const { container } = render(<Editor />);
    const a = getView(container, A);
    simulateLayout(a);
    frames();

    // Measure the target rows once before setting the final offsets.
    for (let pass = 0; pass < 2; pass++) {
      a.scrollDOM.scrollTop = (row - 1) * LINE + a.documentPadding.top;
      a.scrollDOM.scrollLeft = left;
      fireEvent.scroll(a.scrollDOM);
      a.requestMeasure();
      frames();
    }
    const top = a.scrollDOM.scrollTop;
    expect(top).toBeGreaterThan(HEIGHT);
    expect(a.scrollDOM.scrollLeft).toBe(left);
    if (!wrap) {
      const first = a.lineBlockAtHeight(top - a.documentPadding.top + 1);
      expect(a.state.doc.lineAt(first.from).number).toBe(row);
    }

    const { scroll, wrap: reconfigure } = observePositioning();
    show(B);
    const b = getView(container, B);
    simulateLayout(b);
    resized();
    frames();
    b.scrollDOM.scrollTop = 800;
    fireEvent.scroll(b.scrollDOM);
    b.requestMeasure();
    frames();

    show(A);
    resized();
    frames();
    expect(getView(container, A)).toBe(a);
    expect(a.scrollDOM.scrollTop).toBe(top);
    expect(a.scrollDOM.scrollLeft).toBe(left);
    expect(scroll).not.toHaveBeenCalled();
    expect(reconfigure).not.toHaveBeenCalled();
  });
});

describe('the first visible character after a hidden change', () => {
  const text = lines(80, (n) => 'row ' + n + ' ' + 'x'.repeat(100));
  const initial = text.indexOf('row 32');
  const prefix = 'inserted\n'.repeat(40);
  const reload = (content: string) =>
    act(() => useIDEStore.getState().updateFileContent(A, content));
  const toggleWrap = () => act(() => useIDEStore.getState().toggleEditorWordWrap());

  function open(width = WIDTH) {
    useIDEStore.setState({
      openFiles: [file(A, text), file(B, 'beta')],
      editorWordWrap: false,
    });
    const { container } = render(<Editor />);
    const a = getView(container, A);
    const box = { width };
    Object.defineProperty(a.scrollDOM, 'clientWidth', { get: () => box.width });
    jest
      .spyOn(a.scrollDOM, 'getBoundingClientRect')
      .mockImplementation(() =>
        box.width ? new DOMRect(0, 100, box.width, HEIGHT) : new DOMRect()
      );
    // CodeMirror emits geometry changes only when its editor intersects the window.
    a.dom.getBoundingClientRect = () => a.scrollDOM.getBoundingClientRect();
    const pos = jest.spyOn(a, 'posAtCoords').mockReturnValue(initial);
    frames();
    return { a, box, pos };
  }

  it.each(['above', 'at'])('maps a hidden insertion %s the anchor to the same text', (where) => {
    const { a } = open();
    show(B);
    const at = where === 'above' ? 0 : initial;
    reload(text.slice(0, at) + prefix + text.slice(at));
    frames();

    const { scroll, wrap } = observePositioning();
    const update = jest.spyOn(a, 'update');
    show(A);
    expect(scroll).toHaveBeenCalledTimes(1);
    expect(scroll).toHaveBeenCalledWith(initial + prefix.length, {
      y: 'start',
      yMargin: 0,
    });
    const pin = scroll.mock.results[0].value;
    expect(update.mock.calls.some(([trs]) => trs.some((tr) => tr.effects.includes(pin)))).toBe(
      true
    );
    expect(a.state.doc.sliceString(initial + prefix.length, initial + prefix.length + 6)).toBe(
      'row 32'
    );
    expect(wrap).not.toHaveBeenCalled();
  });

  it('maps the last scroll even when the file hides immediately before an insertion', () => {
    // With an intersecting scroller CodeMirror measures synchronously at the
    // end of its scroll handler. A separate animation frame would be too late.
    const original = globalThis.IntersectionObserver;
    globalThis.IntersectionObserver = class {
      constructor(private callback: IntersectionObserverCallback) {}
      observe(target: Element) {
        // CodeMirror sets the content class after registering its observer.
        requestAnimationFrame(() => {
          if (target.classList.contains('cm-content')) {
            this.callback(
              [{ target, intersectionRatio: 1 } as IntersectionObserverEntry],
              this as unknown as IntersectionObserver
            );
          }
        });
      }
      disconnect() {}
      unobserve() {}
    } as unknown as typeof IntersectionObserver;
    try {
      const { a, pos } = open();
      const next = text.indexOf('row 50');
      pos.mockClear();
      pos.mockReturnValue(next);
      a.scrollDOM.scrollTop = 950;
      fireEvent.scroll(a.scrollDOM);
      expect(pos).toHaveBeenCalled();
      show(B);
      reload(prefix + text);

      const { scroll } = observePositioning();
      show(A);
      expect(scroll).toHaveBeenCalledWith(next + prefix.length, {
        y: 'start',
        yMargin: 0,
      });
    } finally {
      globalThis.IntersectionObserver = original;
    }
  });

  it('a horizontal-only scroll updates the sample', () => {
    const { a, pos } = open();
    pos.mockReturnValue(initial + 25);
    a.scrollDOM.scrollLeft = 175;
    fireEvent.scroll(a.scrollDOM);
    frames();
    show(B);
    reload(prefix + text);
    const { scroll } = observePositioning();
    show(A);
    expect(scroll).toHaveBeenCalledWith(initial + 25 + prefix.length, {
      y: 'start',
      yMargin: 0,
    });
  });

  it('a geometry-only change updates the sample', () => {
    const { a, box, pos } = open();
    pos.mockReturnValue(initial + 8);
    box.width -= 100;
    a.requestMeasure();
    frames();
    show(B);
    reload(prefix + text);
    const { scroll } = observePositioning();
    show(A);
    expect(scroll).toHaveBeenCalledWith(initial + 8 + prefix.length, {
      y: 'start',
      yMargin: 0,
    });
  });

  // Wrapped text reflows without a scroll event, so what is at the top can
  // change while the offsets stay put.
  it('a visible width change saves the new first visible character', () => {
    const { a, box, pos } = open();
    pos.mockReturnValue(initial + 8);
    box.width -= 100;
    a.requestMeasure();
    frames();
    const line = a.state.doc.lineAt(initial + 8);
    expect(useIDEStore.getState().scrollPositions[A]).toMatchObject({
      topLine: line.number,
      topColumn: initial + 8 - line.from + 1,
    });
  });

  it('pins the sampled position after a hidden width change', () => {
    const { box } = open();
    show(B);
    box.width -= 160;
    const { scroll, wrap } = observePositioning();
    show(A);
    expect(scroll).toHaveBeenCalledWith(initial, { y: 'start', yMargin: 0 });
    expect(wrap).not.toHaveBeenCalled();
  });

  it('reconfigures wrap without scrolling if no sample was completed', () => {
    const { box } = open(0);
    show(B);
    box.width = WIDTH;
    toggleWrap();
    const { scroll, wrap } = observePositioning();
    show(A);
    expect(scroll).not.toHaveBeenCalled();
    expect(wrap).toHaveBeenCalledTimes(1);
  });

  it('uses the last sample for a wrap change even if a jump was overtaken', () => {
    const { pos } = open();
    show(B);
    pos.mockReturnValue(0);
    toggleWrap();
    act(() => useIDEStore.getState().requestEditorNavigation(A, 65, 1, beginEditorIntent()));
    beginEditorIntent();
    const { scroll, wrap } = observePositioning();
    show(A);
    expect(wrap).toHaveBeenCalledTimes(1);
    expect(scroll).toHaveBeenCalledTimes(1);
    expect(scroll).toHaveBeenCalledWith(initial, {
      y: 'start',
      x: 'start',
      yMargin: 0,
    });
  });

  it('a current jump owns scrolling while wrap is reconfigured', () => {
    const { a } = open();
    show(B);
    toggleWrap();
    act(() => useIDEStore.getState().requestEditorNavigation(A, 65, 1, beginEditorIntent()));
    const { scroll, wrap } = observePositioning();
    show(A);
    expect(wrap).toHaveBeenCalledTimes(1);
    expect(scroll).not.toHaveBeenCalled();
    expect(a.state.selection.main.head).toBe(a.state.doc.line(65).from);
  });
});

// Rows created as a file scrolls use the wrapping of their own editor.
function measureRows() {
  const original = Element.prototype.getBoundingClientRect;
  jest.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: Element
  ) {
    if (!this.classList.contains('cm-line')) return original.call(this);
    if (this.closest('[style*="display: none"]')) return new DOMRect();
    const perRow = Math.floor(WIDTH / CHAR);
    const rows = this.closest('.cm-lineWrapping')
      ? Math.max(1, Math.ceil((this.textContent ?? '').length / perRow))
      : 1;
    return new DOMRect(0, 0, WIDTH, rows * LINE);
  });
}

// Pixels point into estimated line heights until the lines are drawn, so a
// wrapped file reopened from them lands lines away (#772). A saved place
// names its first visible character instead, plus the sideways offset.
describe('a saved place', () => {
  const wide = lines(1000, (n) => 'x'.repeat(200) + n);
  const wrapped = lines(1000, (n) => 'x'.repeat(n % 7 === 2 ? 440 : 6) + n);
  const pinned = (scroll: jest.SpyInstance) =>
    scroll.mock.calls.map(([target, options]) => ({
      head: typeof target === 'number' ? target : target.head,
      assoc: typeof target === 'number' ? 0 : target.assoc,
      options,
    }));

  beforeEach(measureRows);

  function open(text: string, wrap: boolean) {
    useIDEStore.setState({ openFiles: [file(A, text), file(B, 'beta')], editorWordWrap: wrap });
    const { scroll } = observePositioning();
    const { container } = render(<Editor />);
    const a = getView(container, A);
    simulateLayout(a);
    const pixels = jest.spyOn(a.scrollDOM, 'scrollTop', 'set');
    const update = jest.spyOn(a, 'update');
    frames();
    frames();
    return { a, container, scroll, pixels, update };
  }

  it('pins its first visible character to the top and restores the sideways offset', () => {
    useIDEStore.setState({
      scrollPositions: { [A]: { scrollTop: 9999, topLine: 151, topColumn: 1, scrollLeft: 240 } },
    });
    const { a, scroll, pixels, update } = open(wide, false);

    const top = a.state.doc.line(151).from;
    expect(pinned(scroll)).toEqual([{ head: top, assoc: 1, options: { y: 'start', yMargin: 0 } }]);
    const pin = scroll.mock.results[0].value;
    expect(update.mock.calls.some(([trs]) => trs.some((tr) => tr.effects.includes(pin)))).toBe(
      true
    );
    // The place moves the view, never the cursor.
    expect(a.state.selection.main.head).toBe(0);
    expect(pixels).not.toHaveBeenCalledWith(9999);
    expect(a.scrollDOM.scrollLeft).toBe(240);
  });

  it('a place saved as pixels only is restored from its pixels, then saved by character', () => {
    useIDEStore.setState({ scrollPositions: { [A]: { scrollTop: 2718 } } });
    const { a, scroll, pixels } = open(wide, false);
    expect(scroll).not.toHaveBeenCalled();
    expect(pixels).toHaveBeenCalledWith(2718);
    expect(a.scrollDOM.scrollTop).toBe(2718);
    const top = a.lineBlockAtHeight(2718 - a.documentPadding.top + 1).from;
    expect(useIDEStore.getState().scrollPositions[A]).toEqual({
      scrollTop: 2718,
      scrollLeft: 0,
      topLine: a.state.doc.lineAt(top).number,
      topColumn: 1,
    });
  });

  it('saves the column of a first visible character inside a wrapped line', () => {
    const { a } = open(wrapped, true);
    const line = a.state.doc.line(408);
    jest.spyOn(a, 'posAtCoords').mockReturnValue(line.from + 42);
    a.scrollDOM.scrollTop = 900;
    fireEvent.scroll(a.scrollDOM);
    frames();
    expect(useIDEStore.getState().scrollPositions[A]).toMatchObject({
      topLine: 408,
      topColumn: 43,
    });
  });

  it('pins a character inside a wrapped line, clamped to the text that is there now', () => {
    const line = 408; // 443 characters, many rows when wrapped
    useIDEStore.setState({
      scrollPositions: { [A]: { scrollTop: 9999, topLine: line, topColumn: 301, scrollLeft: 0 } },
    });
    const { a, scroll } = open(wrapped, true);
    expect(pinned(scroll)).toEqual([
      { head: a.state.doc.line(line).from + 300, assoc: 1, options: { y: 'start', yMargin: 0 } },
    ]);
  });

  it('clamps a place past the end of a file that got shorter', () => {
    useIDEStore.setState({
      scrollPositions: { [A]: { scrollTop: 9999, topLine: 5000, topColumn: 900, scrollLeft: 0 } },
    });
    const { a, scroll } = open(wide, false);
    expect(pinned(scroll)).toEqual([
      { head: a.state.doc.length, assoc: 1, options: { y: 'start', yMargin: 0 } },
    ]);
  });

  it('reports the first visible character with both offsets as the user scrolls', () => {
    const { a } = open(wide, false);
    for (let pass = 0; pass < 2; pass++) {
      a.scrollDOM.scrollTop = 150 * LINE + a.documentPadding.top;
      a.scrollDOM.scrollLeft = 240;
      fireEvent.scroll(a.scrollDOM);
      a.requestMeasure();
      frames();
    }
    expect(useIDEStore.getState().scrollPositions[A]).toEqual({
      scrollTop: a.scrollDOM.scrollTop,
      scrollLeft: 240,
      topLine: 151,
      topColumn: 1,
    });
  });

  // A branch switch can rewrite a file whose tab is behind another one.
  it('a hidden tab follows a change on disk, so reopening it lands on the same text', () => {
    const { a, container } = open(wide, false);
    for (let pass = 0; pass < 2; pass++) {
      a.scrollDOM.scrollTop = 150 * LINE + a.documentPadding.top;
      fireEvent.scroll(a.scrollDOM);
      a.requestMeasure();
      frames();
    }
    expect(useIDEStore.getState().scrollPositions[A]).toMatchObject({ topLine: 151 });
    show(B);
    const changed = 'new\n'.repeat(10) + wide;
    act(() => useIDEStore.getState().updateFileContent(A, changed));
    expect(useIDEStore.getState().scrollPositions[A]).toMatchObject({
      topLine: 161,
      topColumn: 1,
    });

    act(() => useIDEStore.getState().closeFile(A));
    const { scroll } = observePositioning();
    act(() => {
      beginEditorIntent();
      useIDEStore.getState().openFile(file(A, changed));
    });
    const reopened = getView(container, A);
    simulateLayout(reopened);
    frames();
    frames();
    expect(pinned(scroll).map((call) => call.head)).toEqual([reopened.state.doc.line(161).from]);
  });

  it('a reopened tab returns to its place and cursor, and drops an older jump', () => {
    const { a, container } = open(wide, false);
    for (let pass = 0; pass < 2; pass++) {
      a.scrollDOM.scrollTop = 150 * LINE + a.documentPadding.top;
      a.scrollDOM.scrollLeft = 240;
      fireEvent.scroll(a.scrollDOM);
      a.requestMeasure();
      frames();
    }
    const cursor = a.state.doc.line(160).from + 4;
    act(() => a.dispatch({ selection: { anchor: cursor } }));
    const place = useIDEStore.getState().scrollPositions[A];
    const saved = useIDEStore.getState().cursorPositions[A];
    expect(place).toMatchObject({ topLine: 151, scrollLeft: 240 });

    show(B);
    // An older jump into the hidden tab, overtaken by the close.
    act(() => useIDEStore.getState().requestEditorNavigation(A, 900, 1, beginEditorIntent()));
    act(() => useIDEStore.getState().closeFile(A));
    expect(useIDEStore.getState().pendingEditorNavigation).toBeNull();
    const { scroll } = observePositioning();

    // Opening it again from Files: a newer action, reading the file afresh.
    act(() => {
      beginEditorIntent();
      useIDEStore.getState().openFile(file(A, wide));
    });
    const reopened = getView(container, A);
    expect(reopened).not.toBe(a);
    simulateLayout(reopened);
    frames();
    frames();

    expect(pinned(scroll)).toEqual([
      {
        head: reopened.state.doc.line(151).from,
        assoc: 1,
        options: { y: 'start', yMargin: 0 },
      },
    ]);
    expect(reopened.scrollDOM.scrollLeft).toBe(240);
    expect(reopened.state.selection.main).toEqual(EditorSelection.cursor(cursor));
    expect(useIDEStore.getState().cursorPositions[A]).toEqual(saved);
    expect(useIDEStore.getState().pendingEditorNavigation).toBeNull();
  });
});
