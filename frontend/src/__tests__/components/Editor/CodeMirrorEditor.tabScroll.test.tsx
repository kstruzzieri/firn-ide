import { render, screen, fireEvent, act } from '@testing-library/react';
import { EditorView } from '@codemirror/view';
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
  // Behind a diff the editor's pane is display: none and has no size.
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
    scrollHeight: { configurable: true, get: () => Math.max(HEIGHT, view.contentHeight) },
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

  const original = Element.prototype.getBoundingClientRect;
  jest.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: Element
  ) {
    if (view.dom.contains(this) && hidden()) return new DOMRect();
    if (this === scroller) return new DOMRect(0, 0, WIDTH, HEIGHT);
    if (this === view.contentDOM) {
      return new DOMRect(-left, -top, Math.max(WIDTH, widest()), view.contentHeight);
    }
    if (this.classList.contains('cm-line')) {
      // A row holds as many whole characters as fit across the content.
      const perRow = Math.floor(WIDTH / CHAR) * CHAR;
      const rows = wraps() ? Math.max(1, Math.ceil(textWidth(this) / perRow)) : 1;
      return new DOMRect(0, 0, WIDTH, rows * LINE);
    }
    return original.call(this);
  });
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

function getView(container: HTMLElement): EditorView {
  const dom = container.querySelector('.cm-editor');
  const view = dom ? EditorView.findFromDOM(dom as HTMLElement) : null;
  if (!view) throw new Error('CodeMirror view not found');
  return view;
}

const switchToTab = (name: RegExp) => act(() => fireEvent.click(screen.getByRole('tab', { name })));

// CodeMirror measures in an animation frame, as it does in the app.
async function frames(count = 4) {
  for (let i = 0; i < count; i++) {
    await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
  }
}

/**
 * Scroll so the given line (1-based) starts at the top of the scroller. The
 * second pass lands exactly once CodeMirror has measured the lines there.
 */
async function scrollTo(view: EditorView, line: number, left = 0) {
  for (let pass = 0; pass < 2; pass++) {
    view.scrollDOM.scrollTop = (line - 1) * LINE + view.documentPadding.top;
    view.scrollDOM.scrollLeft = left;
    // jsdom has no IntersectionObserver, which CodeMirror needs to measure on scroll.
    view.requestMeasure();
    await frames();
  }
}

/**
 * What the reader sees at the top: the line there and how far it is scrolled
 * into it. Lines further up that were never drawn are estimates, so the raw
 * scrollTop can differ between two views of the same place.
 */
function place(view: EditorView) {
  const top = view.scrollDOM.scrollTop - view.documentPadding.top + 1;
  const block = view.lineBlockAtHeight(top);
  return { line: view.state.doc.lineAt(block.from).text, into: Math.round(top - block.top) };
}

/** The text of the line at the top edge of the scroller (sampled 1px in), or `rows` lines below. */
function topLine(view: EditorView, rows = 0): string {
  const top = view.scrollDOM.scrollTop - view.documentPadding.top + 1;
  const block = view.lineBlockAtHeight(top + rows * LINE);
  return view.state.doc.lineAt(block.from).text;
}

/** Put a diff in front of the editor, which hides the editor's pane. */
function showDiff() {
  act(() =>
    useGitStore.setState({
      diffSession: {
        path: 'c.ts',
        absPath: '/w/c.ts',
        context: 'unstaged',
        left: { label: 'Index', content: 'c' },
        right: { label: 'Working Tree', content: 'c' },
        binary: false,
        truncated: false,
        hunks: [],
      },
      diffFocused: true,
    })
  );
}

const lines = (count: number, text: (n: number) => string) =>
  Array.from({ length: count }, (_, i) => text(i + 1)).join('\n');

async function openEditor(aContent: string, wordWrap = true, bContent = 'beta') {
  useIDEStore.setState({
    openFiles: [file('/w/a.ts', aContent), file('/w/b.ts', bContent)],
    editorWordWrap: wordWrap,
  });
  const { container } = render(<Editor />);
  const view = getView(container);
  simulateLayout(view);
  await frames();
  return view;
}

beforeEach(() => {
  localStorage.clear();
  useGitStore.setState({ diffSession: null, diffFocused: false });
  useIDEStore.setState({
    workspace: { name: 'w', path: '/w' },
    activeFileId: '/w/a.ts',
    recentWorkspaces: [],
    scrollPositions: {},
    cursorPositions: {},
    pendingEditorNavigation: null,
  });
});

afterEach(() => {
  jest.restoreAllMocks();
  localStorage.clear();
});

// #766: the per-file cache (#153) swaps in a fresh view state, whose line
// heights are estimates until CodeMirror measures them again. A tab must come
// back to the line and the sideways offset it was left at.
describe('a cached tab coming back', () => {
  it('shows the line it was left at, once CodeMirror has measured it', async () => {
    const view = await openEditor(lines(1000, (n) => `line ${n}`));
    await scrollTo(view, 233);
    expect(topLine(view)).toBe('line 233');
    const left = view.scrollDOM.scrollTop;

    switchToTab(/b\.ts/);
    await frames();
    switchToTab(/a\.ts/);
    await frames();

    expect(topLine(view)).toBe('line 233');
    expect(view.scrollDOM.scrollTop).toBe(left);
  });

  it('keeps its sideways offset when short lines come first', async () => {
    const content =
      lines(100, (n) => `short ${n}`) + '\n' + lines(200, (n) => `wide ${n} ${'x'.repeat(200)}`);
    const view = await openEditor(content, false);
    await scrollTo(view, 151, 240);
    expect(topLine(view)).toMatch(/^wide 51 /);
    expect(view.scrollDOM.scrollLeft).toBe(240);
    // The cursor stays on line 1, among the short lines.
    expect(view.state.selection.main.head).toBe(0);

    switchToTab(/b\.ts/);
    await frames();
    switchToTab(/a\.ts/);
    await frames();

    expect(view.scrollDOM.scrollLeft).toBe(240);
    expect(topLine(view)).toMatch(/^wide 51 /);
  });

  // Right after applying a snapshot CodeMirror re-anchors to the offset the
  // scroller had before it (b.ts's) when wrapped lines settle their height.
  // Found by Codex; this geometry is one that triggers it.
  it('shows its own line when the other tab was scrolled elsewhere and lines wrap', async () => {
    const view = await openEditor(
      lines(1000, (n) => 'x'.repeat(n % 7 === 2 ? 440 : 6) + (n - 1)),
      true,
      lines(1000, (n) => `line ${n}`)
    );
    // Both are cached tabs: b.ts is visited once at its top.
    switchToTab(/b\.ts/);
    await frames();
    switchToTab(/a\.ts/);
    await frames();
    await scrollTo(view, 351);
    const left = place(view);
    expect(left.into).toBeGreaterThan(0);

    switchToTab(/b\.ts/);
    await frames();
    await scrollTo(view, 312);
    switchToTab(/a\.ts/);
    await frames();

    expect(place(view)).toEqual(left);
  });

  // The restore starts from the top, so CodeMirror can apply the snapshot
  // before it draws a wide line further down the view. Found by Codex.
  it('keeps its sideways offset when only a line lower in the view is wide', async () => {
    const view = await openEditor(
      lines(1000, (n) => `line ${n}` + (n === 52 ? 'x'.repeat(300) : '')),
      false,
      lines(1000, (n) => `b ${n}`)
    );
    // Both are cached tabs: b.ts is visited once at its top.
    switchToTab(/b\.ts/);
    await frames();
    switchToTab(/a\.ts/);
    await frames();
    await scrollTo(view, 33, 240);
    expect(topLine(view)).toBe('line 33');
    expect(view.scrollDOM.scrollLeft).toBe(240);

    switchToTab(/b\.ts/);
    await frames();
    await scrollTo(view, 33);
    switchToTab(/a\.ts/);
    await frames();

    expect(topLine(view)).toBe('line 33');
    expect(view.scrollDOM.scrollLeft).toBe(240);
  });

  // A fresh tab asks for its saved workspace offset a frame later (#153). If
  // the user is already back on the cached tab by then, that offset is not its.
  it('is not moved by the scroll a tab it just left asked for', async () => {
    useIDEStore.setState({ scrollPositions: { '/w/b.ts': 325 } });
    const view = await openEditor(
      lines(1000, (n) => `line ${n} ${'x'.repeat(200)}`),
      false,
      lines(50, (n) => `b ${n}`)
    );
    await scrollTo(view, 33, 240);

    switchToTab(/b\.ts/);
    switchToTab(/a\.ts/); // before b.ts's saved offset is applied
    await frames();

    expect(topLine(view)).toMatch(/^line 33 /);
    expect(view.scrollDOM.scrollLeft).toBe(240);
  });

  // Closing the tab in front while a diff is shown brings a cached tab back
  // behind the diff; the editor is revealed only afterwards. Found by Codex.
  it('keeps its place when it comes back behind a diff', async () => {
    const view = await openEditor(
      lines(1000, (n) => `line ${n}` + (n === 52 ? 'x'.repeat(300) : '')),
      false,
      lines(1000, (n) => `b ${n}`)
    );
    switchToTab(/b\.ts/);
    await frames();
    switchToTab(/a\.ts/);
    await frames();
    await scrollTo(view, 33, 240);
    switchToTab(/b\.ts/);
    await frames();

    showDiff();
    expect(view.contentDOM).not.toBeVisible();
    act(() => fireEvent.click(screen.getByRole('button', { name: 'Close b.ts' })));
    await frames();

    expect(view.contentDOM).toBeVisible();
    expect(topLine(view)).toBe('line 33');
    expect(view.scrollDOM.scrollLeft).toBe(240);
  });

  // Hidden, the scroller ignores the move to the top, so the re-anchoring
  // above would start from b.ts's offset when the editor is shown.
  it('keeps its place behind a diff when the other tab was scrolled elsewhere and lines wrap', async () => {
    const view = await openEditor(
      lines(1000, (n) => 'x'.repeat(n % 7 === 2 ? 440 : 6) + (n - 1)),
      true,
      lines(1000, (n) => `line ${n}`)
    );
    switchToTab(/b\.ts/);
    await frames();
    switchToTab(/a\.ts/);
    await frames();
    await scrollTo(view, 351);
    const left = place(view);
    switchToTab(/b\.ts/);
    await frames();
    await scrollTo(view, 312);

    showDiff();
    act(() => fireEvent.click(screen.getByRole('button', { name: 'Close b.ts' })));
    await frames();

    expect(view.contentDOM).toBeVisible();
    expect(place(view)).toEqual(left);
  });

  // CodeMirror keeps line breaks as \n; the file on disk may use \r\n or \r.
  it.each([
    ['\r\n', 'CRLF'],
    ['\r', 'CR'],
  ])('comes back to its line in a file with %j line endings (%s)', async (eol) => {
    const view = await openEditor(lines(1000, (n) => `line ${n}`).replace(/\n/g, eol));
    await scrollTo(view, 233);
    expect(topLine(view)).toBe('line 233');

    switchToTab(/b\.ts/);
    await frames();
    switchToTab(/a\.ts/);
    await frames();

    expect(topLine(view)).toBe('line 233');
  });

  it('keeps its place when it is left again before its restore was drawn', async () => {
    const content =
      lines(100, (n) => `short ${n}`) + '\n' + lines(200, (n) => `wide ${n} ${'x'.repeat(200)}`);
    const view = await openEditor(content, false);
    await scrollTo(view, 151, 240);
    expect(topLine(view)).toMatch(/^wide 51 /);

    switchToTab(/b\.ts/);
    await frames();
    switchToTab(/a\.ts/);
    switchToTab(/b\.ts/); // before the next animation frame
    await frames();
    switchToTab(/a\.ts/);
    await frames();

    expect(view.scrollDOM.scrollLeft).toBe(240);
    expect(topLine(view)).toMatch(/^wide 51 /);
  });

  /** Leave a.ts at line 233, change it on disk from b.ts, then come back. */
  async function reloadWhileHidden(edit: (lines: string[]) => string[]) {
    const view = await openEditor(lines(1000, (n) => `line ${n}`));
    await scrollTo(view, 233);
    expect(topLine(view)).toBe('line 233');

    switchToTab(/b\.ts/);
    await frames();
    act(() =>
      useIDEStore.setState((s) => ({
        openFiles: s.openFiles.map((f) =>
          f.id === '/w/a.ts' ? { ...f, content: edit((f.content ?? '').split('\n')).join('\n') } : f
        ),
      }))
    );
    switchToTab(/a\.ts/);
    await frames();
    return view;
  }

  it('follows its line through a reload from disk while it was hidden', async () => {
    const view = await reloadWhileHidden((ls) => [
      ...lines(50, (n) => `added ${n}`).split('\n'),
      ...ls,
    ]);
    expect(view.state.doc.line(1).text).toBe('added 1');
    expect(topLine(view)).toBe('line 233');
  });

  // CodeMirror maps the snapshot's position toward the text before an
  // insertion, so lines added exactly where the view began are shown first.
  it('shows lines added exactly at its top line first, with that line below them', async () => {
    const view = await reloadWhileHidden((ls) => [
      ...ls.slice(0, 232),
      'added 1',
      'added 2',
      ...ls.slice(232),
    ]);
    expect(topLine(view)).toBe('added 1');
    expect(topLine(view, 2)).toBe('line 233');
  });
});

/**
 * WebKit reports a changed scroll offset with a scroll event before the next
 * animation frame. Fires it when the vertical offset moved since `from`.
 */
function fireScrollIfMoved(view: EditorView, from: number) {
  if (view.scrollDOM.scrollTop === from) return;
  act(() => {
    view.scrollDOM.dispatchEvent(new Event('scroll'));
  });
}

// The scroller is shared by every tab, so a file shown for the first time must
// not keep the offset the last tab left in it.
describe('a file opened for the first time', () => {
  it('starts at its top, not where the last tab was scrolled', async () => {
    const view = await openEditor(
      lines(1000, (n) => `line ${n}`),
      true,
      lines(1000, (n) => `b ${n}`)
    );
    await scrollTo(view, 233);

    switchToTab(/b\.ts/);
    await frames();

    expect(view.scrollDOM.scrollTop).toBe(0);
    expect(topLine(view)).toBe('b 1');
  });

  // Closing the tab in front while a diff is shown can bring up a file never
  // shown before, behind the diff; the editor is revealed only afterwards.
  it('starts at its top and left edge when it first comes up behind a diff', async () => {
    const view = await openEditor(
      lines(1000, (n) => `line ${n} ${'x'.repeat(200)}`),
      false,
      lines(1000, (n) => `b ${n} ${'x'.repeat(200)}`)
    );
    await scrollTo(view, 233, 240);

    showDiff();
    act(() => fireEvent.click(screen.getByRole('button', { name: 'Close a.ts' })));
    await frames();

    expect(view.contentDOM).toBeVisible();
    expect(view.scrollDOM.scrollTop).toBe(0);
    expect(view.scrollDOM.scrollLeft).toBe(0);
    expect(topLine(view)).toMatch(/^b 1 /);
  });

  // Its saved offset is applied a frame later. Moving to the top first would
  // fire a scroll event before that frame, which saves 0 over it.
  it('still opens at the offset the workspace saved for it', async () => {
    useIDEStore.setState({ scrollPositions: { '/w/b.ts': 325 } });
    const view = await openEditor(
      lines(1000, (n) => `line ${n}`),
      true,
      lines(1000, (n) => `b ${n}`)
    );
    await scrollTo(view, 233);
    const before = view.scrollDOM.scrollTop;

    switchToTab(/b\.ts/);
    fireScrollIfMoved(view, before);
    await frames();

    expect(view.scrollDOM.scrollTop).toBe(325);
  });

  // A shorter file pulls the last tab's offset in to its own end, and the
  // browser reports that as a scroll before the saved offset's frame.
  it('opens at its saved offset, and keeps it, when it is shorter than where the last tab was', async () => {
    useIDEStore.setState({ scrollPositions: { '/w/b.ts': 325 } });
    const view = await openEditor(
      lines(1000, (n) => `line ${n}`),
      true,
      lines(100, (n) => `b ${n}`)
    );
    await scrollTo(view, 900);
    const before = view.scrollDOM.scrollTop;

    switchToTab(/b\.ts/);
    fireScrollIfMoved(view, before);
    await frames();

    expect(view.scrollDOM.scrollTop).toBe(325);
    expect(useIDEStore.getState().scrollPositions['/w/b.ts']).toBe(325);

    // Once it is applied, the reader's own scrolling is saved again.
    view.scrollDOM.scrollTop = 500;
    fireScrollIfMoved(view, 325);
    expect(useIDEStore.getState().scrollPositions['/w/b.ts']).toBe(500);
  });

  // The reader scrolling before the saved offset's frame wins over it.
  it('keeps the place the reader scrolled to before its saved offset was applied', async () => {
    useIDEStore.setState({ scrollPositions: { '/w/b.ts': 325 } });
    const view = await openEditor(
      lines(1000, (n) => `line ${n}`),
      true,
      lines(1000, (n) => `b ${n}`)
    );
    await scrollTo(view, 233);
    const before = view.scrollDOM.scrollTop;

    switchToTab(/b\.ts/);
    fireScrollIfMoved(view, before);
    act(() => {
      view.scrollDOM.dispatchEvent(new Event('wheel'));
    });
    view.scrollDOM.scrollTop = 165;
    fireScrollIfMoved(view, 0);
    await frames();

    // CodeMirror keeps the line at 165 on top as it measures, so the offset
    // itself moves; the saved one was not applied over it.
    expect(useIDEStore.getState().scrollPositions['/w/b.ts']).toBe(165);
    expect(view.scrollDOM.scrollTop).not.toBe(325);
  });

  // Left before its saved offset's frame, it was never placed (#766). a.ts
  // has the same saved offset, so nothing else re-applies b.ts's.
  it('gets its saved offset on its next visit when it was left before the offset was applied', async () => {
    useIDEStore.setState({ scrollPositions: { '/w/a.ts': 325, '/w/b.ts': 325 } });
    const view = await openEditor(
      lines(1000, (n) => `line ${n}`),
      true,
      lines(1000, (n) => `b ${n}`)
    );
    await scrollTo(view, 233);

    switchToTab(/b\.ts/);
    switchToTab(/a\.ts/); // before b.ts's saved offset is applied
    await frames();
    expect(topLine(view)).toBe('line 233');

    switchToTab(/b\.ts/);
    await frames();
    expect(view.scrollDOM.scrollTop).toBe(325);
    expect(useIDEStore.getState().scrollPositions['/w/b.ts']).toBe(325);
  });

  // Hidden, the scroller ignores the offset; it is applied once it has a box.
  it('gets its saved offset when a diff put in front of it before its frame is closed', async () => {
    useIDEStore.setState({ scrollPositions: { '/w/b.ts': 325 } });
    const view = await openEditor(
      lines(1000, (n) => `line ${n}`),
      true,
      lines(1000, (n) => `b ${n}`)
    );
    await scrollTo(view, 233);

    switchToTab(/b\.ts/);
    showDiff();
    await frames();
    expect(view.contentDOM).not.toBeVisible();

    switchToTab(/b\.ts/);
    resized();
    await frames();
    expect(view.contentDOM).toBeVisible();
    expect(view.scrollDOM.scrollTop).toBe(325);
  });

  // A workspace reopened with the Files column collapsed mounts the editor
  // hidden, though the editor itself counts as shown.
  it('gets its saved offset when the editor starts hidden and is shown later', async () => {
    useIDEStore.setState({
      openFiles: [
        file(
          '/w/a.ts',
          lines(1000, (n) => `line ${n}`)
        ),
        file('/w/b.ts', 'beta'),
      ],
      editorWordWrap: true,
      scrollPositions: { '/w/a.ts': 325 },
    });
    const column = document.body.appendChild(document.createElement('div'));
    column.style.display = 'none';
    const { container } = render(<Editor />, { container: column });
    const view = getView(container);
    simulateLayout(view);
    await frames();

    column.style.display = '';
    resized();
    await frames();
    expect(view.scrollDOM.scrollTop).toBe(325);
    column.remove();
  });

  // A search result consumed while hidden owns the viewport once shown.
  it('does not apply its saved offset over a jump made while the editor was hidden', async () => {
    useIDEStore.setState({
      openFiles: [
        file(
          '/w/a.ts',
          lines(1000, (n) => `line ${n}`)
        ),
        file('/w/b.ts', 'beta'),
      ],
      editorWordWrap: true,
      scrollPositions: { '/w/a.ts': 325 },
    });
    const column = document.body.appendChild(document.createElement('div'));
    column.style.display = 'none';
    const { container } = render(<Editor />, { container: column });
    const view = getView(container);
    simulateLayout(view);
    await frames();

    act(() => useIDEStore.getState().requestEditorNavigation('/w/a.ts', 700, 1));
    await frames();
    column.style.display = '';
    resized();
    await frames();

    expect(view.state.doc.lineAt(view.state.selection.main.head).number).toBe(700);
    expect(view.scrollDOM.scrollTop).not.toBe(325);
    column.remove();
  });

  // Shown again within a frame of the switch, the saved offset's frame can
  // run before the resize is reported; the report must not undo it.
  it('keeps its saved offset when the resize is reported after its frame', async () => {
    useIDEStore.setState({ scrollPositions: { '/w/b.ts': 325 } });
    const view = await openEditor(
      lines(1000, (n) => `line ${n}`),
      true,
      lines(1000, (n) => `b ${n}`)
    );
    await scrollTo(view, 233);
    const column = view.dom.closest('body > div') as HTMLElement;

    column.style.display = 'none';
    act(() => useIDEStore.getState().setActiveFile('/w/b.ts'));
    column.style.display = '';
    await frames();
    expect(view.scrollDOM.scrollTop).toBe(325);

    resized();
    await frames();
    expect(view.scrollDOM.scrollTop).toBe(325);
  });

  it('starts at its top when it comes up while the Files column is collapsed', async () => {
    const view = await openEditor(
      lines(1000, (n) => `line ${n}`),
      true,
      lines(1000, (n) => `b ${n}`)
    );
    await scrollTo(view, 233);
    // The render container stands in for the Files column.
    const column = view.dom.closest('body > div') as HTMLElement;

    column.style.display = 'none';
    // Its tabs are hidden too; a search result or the palette switches files.
    act(() => useIDEStore.getState().setActiveFile('/w/b.ts'));
    await frames();
    column.style.display = '';
    resized();
    await frames();

    expect(view.scrollDOM.scrollTop).toBe(0);
    expect(topLine(view)).toBe('b 1');
  });

  // The move to the top is saved as the file's offset, which must not turn
  // into a saved offset applied a frame later, after a search result's jump.
  it('is not sent back to its top after a jump made right after it opened', async () => {
    const view = await openEditor(
      lines(1000, (n) => `line ${n}`),
      true,
      lines(1000, (n) => `b ${n}`)
    );
    await scrollTo(view, 233);
    const before = view.scrollDOM.scrollTop;

    switchToTab(/b\.ts/);
    fireScrollIfMoved(view, before);
    // A jump moves the view before the next frame.
    view.scrollDOM.scrollTop = 30 * LINE;
    await frames();

    expect(view.scrollDOM.scrollTop).toBeGreaterThan(0);
    expect(topLine(view)).not.toBe('b 1');
  });
});
