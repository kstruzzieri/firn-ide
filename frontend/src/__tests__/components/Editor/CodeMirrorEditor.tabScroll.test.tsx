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

// A browser-like layout for the editor, so real CodeMirror measures: lines are
// 18px tall (CodeMirror estimates 14px until it measures), each character is
// 7px wide, and the scroller clamps its offsets to the content the way a browser
// does, using only the lines that are rendered at that moment.
const LINE = 18;
const CHAR = 7;
const WIDTH = 600;
const HEIGHT = 400;

const clamp = (value: number, max: number) => Math.max(0, Math.min(value, max));

function simulateLayout(view: EditorView) {
  const scroller = view.scrollDOM;
  const widest = () =>
    Math.max(
      0,
      ...Array.from(
        view.contentDOM.querySelectorAll('.cm-line'),
        (line) => (line.textContent ?? '').length * CHAR
      )
    );
  const maxTop = () => Math.max(0, view.contentHeight - HEIGHT);
  const maxLeft = () => Math.max(0, widest() - WIDTH);
  let top = 0;
  let left = 0;
  Object.defineProperties(scroller, {
    clientHeight: { configurable: true, get: () => HEIGHT },
    clientWidth: { configurable: true, get: () => WIDTH },
    scrollHeight: { configurable: true, get: () => Math.max(HEIGHT, view.contentHeight) },
    scrollTop: {
      configurable: true,
      get: () => (top = clamp(top, maxTop())),
      set: (value: number) => (top = clamp(value, maxTop())),
    },
    scrollLeft: {
      configurable: true,
      get: () => (left = clamp(left, maxLeft())),
      set: (value: number) => (left = clamp(value, maxLeft())),
    },
  });

  const original = Element.prototype.getBoundingClientRect;
  jest.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: Element
  ) {
    if (this === scroller) return new DOMRect(0, 0, WIDTH, HEIGHT);
    if (this === view.contentDOM) {
      return new DOMRect(-left, -top, Math.max(WIDTH, widest()), view.contentHeight);
    }
    if (this.classList.contains('cm-line')) return new DOMRect(0, 0, WIDTH, LINE);
    return original.call(this);
  });
  // jsdom cannot hit-test; the word wrap anchor (#619) asks for the top line.
  jest
    .spyOn(view, 'posAtCoords')
    .mockImplementation(({ y }) => view.lineBlockAtHeight(y - view.documentTop).from);
}

// jsdom has no text geometry; real CodeMirror measures ranges between user events.
beforeAll(() => {
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () => new DOMRect();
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

/** The text of the line at the top edge of the scroller (sampled 1px in), or `rows` lines below. */
function topLine(view: EditorView, rows = 0): string {
  const top = view.scrollDOM.scrollTop - view.documentPadding.top + 1;
  const block = view.lineBlockAtHeight(top + rows * LINE);
  return view.state.doc.lineAt(block.from).text;
}

const lines = (count: number, text: (n: number) => string) =>
  Array.from({ length: count }, (_, i) => text(i + 1)).join('\n');

async function openEditor(aContent: string, wordWrap = true) {
  useIDEStore.setState({
    openFiles: [file('/w/a.ts', aContent), file('/w/b.ts', 'beta')],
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
