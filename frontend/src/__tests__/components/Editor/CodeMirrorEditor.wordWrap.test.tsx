import { readFileSync } from 'fs';
import { join } from 'path';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { EditorView } from '@codemirror/view';
import { undo } from '@codemirror/commands';
import { Editor } from '../../../components/Editor';
import { useIDEStore, type EditorFile } from '../../../stores/ideStore';
import { useGitStore } from '../../../stores/gitStore';
import { beginEditorIntent } from '../../../utils/editorIntent';
import { focusEditorSurface } from '../../../utils/editorSurface';

jest.mock('../../../wails/bindings', () => ({
  OpenFolderDialog: jest.fn(),
  ListRecentWorkspaces: jest.fn(() => Promise.resolve([])),
}));
jest.mock('../../../wails/runtime', () => ({ WindowSetTitle: jest.fn() }));
jest.mock('../../../components/Editor/GitDiffView', () => ({
  GitDiffView: () => <button>Diff control</button>,
}));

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

const wraps = (view: EditorView) => view.contentDOM.classList.contains('cm-lineWrapping');
const switchToTab = (name: RegExp) => fireEvent.click(screen.getByRole('tab', { name }));
const toggleWrap = () => act(() => useIDEStore.getState().toggleEditorWordWrap());

/** A search result's jump into an open tab, as navigateToEditorLocation makes
 * it: one action requests the jump and then brings the tab to the front. A tab
 * click would be a newer action and drop the jump. */
function jumpTo(fileId: string, line: number, column: number) {
  const intent = beginEditorIntent();
  act(() => useIDEStore.getState().requestEditorNavigation(fileId, line, column, intent));
  return () =>
    act(() => {
      useIDEStore.getState().setActiveFile(fileId);
      focusEditorSurface('file');
    });
}

function showDiff() {
  act(() =>
    useGitStore.setState({
      diffSession: {
        path: 'a.ts',
        absPath: '/w/a.ts',
        context: 'unstaged',
        left: { label: 'Index', content: 'alpha' },
        right: { label: 'Working Tree', content: 'alpha' },
        binary: false,
        truncated: false,
        hunks: [],
      },
      diffFocused: true,
    })
  );
}

beforeEach(() => {
  localStorage.clear();
  useGitStore.setState({ diffSession: null, diffFocused: false });
  useIDEStore.setState({
    workspace: { name: 'w', path: '/w' },
    openFiles: [file('/w/a.ts', 'alpha'), file('/w/b.ts', 'beta')],
    activeFileId: '/w/a.ts',
    recentWorkspaces: [],
    scrollPositions: {},
    cursorPositions: {},
    pendingEditorNavigation: null,
    editorWordWrap: true,
  });
});

afterEach(() => {
  jest.restoreAllMocks();
  localStorage.clear();
});

// #619: one global setting, followed live by the open editor and by every tab
// the per-file state cache (#153) brings back.
describe('editor word wrap', () => {
  it('starts from the saved setting', () => {
    useIDEStore.setState({ editorWordWrap: false });
    const { container } = render(<Editor />);
    expect(wraps(getView(container))).toBe(false);
  });

  it('follows the setting live without touching the document, selection or undo', () => {
    const { container } = render(<Editor />);
    const view = getView(container);
    act(() => {
      view.dispatch({ changes: { from: 5, insert: ' EDITED' }, userEvent: 'input.type' });
      view.dispatch({ selection: { anchor: 1, head: 4 } });
    });
    const before = view.state;

    toggleWrap();
    expect(wraps(view)).toBe(false);
    expect(view.state.doc).toBe(before.doc);
    expect(view.state.selection.eq(before.selection)).toBe(true);

    toggleWrap();
    expect(wraps(view)).toBe(true);
    act(() => {
      undo(view);
    });
    expect(view.state.doc.toString()).toBe('alpha');
  });

  it('gives a tab restored from the cache the current setting, with its history intact', () => {
    const { container } = render(<Editor />);
    let view = getView(container);
    act(() => {
      view.dispatch({ changes: { from: 5, insert: '!' }, userEvent: 'input.type' });
    });

    act(() => switchToTab(/b\.ts/));
    toggleWrap();
    act(() => switchToTab(/a\.ts/));

    view = getView(container);
    expect(wraps(view)).toBe(false);
    act(() => {
      undo(view);
    });
    expect(view.state.doc.toString()).toBe('alpha');
  });

  it('restores both scroll offsets when wrapping has not changed', () => {
    useIDEStore.setState({ editorWordWrap: false });
    const { container } = render(<Editor />);
    const view = getView(container);
    view.scrollDOM.scrollTop = 516;
    view.scrollDOM.scrollLeft = 240;

    act(() => switchToTab(/b\.ts/));
    view.scrollDOM.scrollTop = 0;
    view.scrollDOM.scrollLeft = 30;
    act(() => switchToTab(/a\.ts/));

    expect(view.scrollDOM.scrollTop).toBe(516);
    expect(view.scrollDOM.scrollLeft).toBe(240);
  });

  it.each([true, false])(
    'restores the visible word of a cached tab after wrap changes from %s',
    (wrap) => {
      const longLine = 'word '.repeat(500);
      useIDEStore.setState({
        editorWordWrap: wrap,
        openFiles: [file('/w/a.ts', longLine + '\nshort'), file('/w/b.ts', 'beta')],
      });
      const { container } = render(<Editor />);
      const view = getView(container);
      jest
        .spyOn(view.scrollDOM, 'getBoundingClientRect')
        .mockReturnValue(new DOMRect(0, 100, 600, 400));
      const top = jest.spyOn(view, 'posAtCoords').mockReturnValue(1050);
      const scroll = jest.spyOn(EditorView, 'scrollIntoView');
      view.scrollDOM.scrollTop = wrap ? 180 : 0;
      view.scrollDOM.scrollLeft = wrap ? 0 : 8400;
      act(() => switchToTab(/b\.ts/));
      expect(scroll).toHaveBeenCalledWith(1050, { y: 'start', x: 'start', yMargin: 0 });
      const anchor = scroll.mock.results[0].value;
      top.mockReturnValue(2);
      toggleWrap();

      const update = jest.spyOn(view, 'update');
      act(() => switchToTab(/a\.ts/));
      expect(wraps(view)).toBe(!wrap);
      expect(update.mock.calls.some(([trs]) => trs.some((tr) => tr.effects.includes(anchor)))).toBe(
        true
      );
    }
  );

  it('lets a pending jump take priority over a cached word after a wrap change', () => {
    const { container } = render(<Editor />);
    const view = getView(container);
    jest
      .spyOn(view.scrollDOM, 'getBoundingClientRect')
      .mockReturnValue(new DOMRect(0, 100, 600, 400));
    jest.spyOn(view, 'posAtCoords').mockReturnValue(1);
    const scroll = jest.spyOn(EditorView, 'scrollIntoView');
    act(() => switchToTab(/b\.ts/));
    const anchor = scroll.mock.results[0].value;
    toggleWrap();
    const bringToFront = jumpTo('/w/a.ts', 1, 5);
    const update = jest.spyOn(view, 'update');
    bringToFront();
    expect(update.mock.calls.some(([trs]) => trs.some((tr) => tr.effects.includes(anchor)))).toBe(
      false
    );
    expect(view.state.selection.main.head).toBe(4);
    expect(wraps(view)).toBe(false);
  });

  it('keeps the first visible character when wrap changes behind the diff', () => {
    const { container } = render(<Editor />);
    const view = getView(container);
    const rect = jest.spyOn(view.scrollDOM, 'getBoundingClientRect');
    jest.spyOn(view, 'posAtCoords').mockReturnValue(3);
    showDiff();
    expect(view.contentDOM).not.toBeVisible();
    rect.mockReturnValue(new DOMRect());
    toggleWrap();

    rect.mockReturnValue(new DOMRect(0, 100, 600, 400));
    const scroll = jest.spyOn(EditorView, 'scrollIntoView');
    act(() => switchToTab(/^a\.ts$/));
    expect(view.contentDOM).toBeVisible();
    expect(wraps(view)).toBe(false);
    expect(scroll).toHaveBeenCalledWith(3, { y: 'start', x: 'start', yMargin: 0 });
  });

  it('applies a search jump after the file behind a diff is visible and rewrapped', () => {
    const { container } = render(<Editor />);
    const view = getView(container);
    showDiff();
    toggleWrap();
    const bringToFront = jumpTo('/w/a.ts', 1, 4);
    expect(useIDEStore.getState().pendingEditorNavigation).not.toBeNull();
    bringToFront();
    expect(wraps(view)).toBe(false);
    expect(view.state.selection.main.head).toBe(3);
    expect(useIDEStore.getState().pendingEditorNavigation).toBeNull();
  });

  it('opens a new file at its left edge', () => {
    const { container } = render(<Editor />);
    getView(container).scrollDOM.scrollLeft = 240;
    act(() => switchToTab(/b\.ts/));
    expect(getView(container).scrollDOM.scrollLeft).toBe(0);
  });

  it('opens a file after the change with the current setting', () => {
    const { container } = render(<Editor />);
    toggleWrap();
    act(() => switchToTab(/b\.ts/));
    expect(wraps(getView(container))).toBe(false);
  });
});

// An animated scroll reads back its old position right after it is set, and
// CodeMirror reads scrollTop back to keep the top line in place when line
// heights change. With smooth scrolling on its scroller, a wrap change in WebKit
// landed lines away from where the reader was.
test('the editor scroller does not scroll smoothly', () => {
  const css = readFileSync(
    join(__dirname, '../../../components/Editor/CodeMirrorEditor.module.css'),
    'utf8'
  ).replace(/\/\*[\s\S]*?\*\//g, '');
  expect(css).not.toMatch(/scroll-behavior\s*:\s*smooth/);
});
