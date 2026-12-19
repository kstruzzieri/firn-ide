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

function getView(container: HTMLElement, fileId = '/w/a.ts'): EditorView {
  const dom = container.querySelector<HTMLElement>(
    '[data-testid="file-editor"][data-file-id="' + fileId + '"] .cm-editor'
  );
  const view = dom ? EditorView.findFromDOM(dom) : null;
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

// #619: the global setting applies when each file becomes visible.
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

  it('gives a returning tab the current setting, with its history intact', () => {
    const { container } = render(<Editor />);
    const view = getView(container);
    act(() => {
      view.dispatch({ changes: { from: 5, insert: '!' }, userEvent: 'input.type' });
    });

    act(() => switchToTab(/b\.ts/));
    toggleWrap();
    act(() => switchToTab(/a\.ts/));

    expect(getView(container)).toBe(view);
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
    const other = getView(container, '/w/b.ts');
    other.scrollDOM.scrollTop = 0;
    other.scrollDOM.scrollLeft = 30;
    act(() => switchToTab(/a\.ts/));

    expect(view.scrollDOM.scrollTop).toBe(516);
    expect(view.scrollDOM.scrollLeft).toBe(240);
  });

  it.each([true, false])('wrap toggled while hidden applies on show (initially %s)', (wrap) => {
    useIDEStore.setState({ editorWordWrap: wrap });
    const { container } = render(<Editor />);
    const a = getView(container);
    switchToTab(/b\.ts/);
    const b = getView(container, '/w/b.ts');

    toggleWrap();
    expect(wraps(a)).toBe(wrap);
    expect(wraps(b)).toBe(!wrap);

    switchToTab(/a\.ts/);
    expect(wraps(a)).toBe(!wrap);
  });

  it('keeps the first visible character when wrap changes behind the diff', async () => {
    const { container } = render(<Editor />);
    const view = getView(container);
    const rect = jest.spyOn(view.scrollDOM, 'getBoundingClientRect');
    rect.mockReturnValue(new DOMRect(0, 100, 600, 400));
    Object.defineProperty(view.scrollDOM, 'clientWidth', { value: 600 });
    const top = jest.spyOn(view, 'posAtCoords').mockReturnValue(3);
    await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    showDiff();
    top.mockReturnValue(0);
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
    expect(getView(container, '/w/b.ts').scrollDOM.scrollLeft).toBe(0);
  });

  it('opens a file after the change with the current setting', () => {
    const { container } = render(<Editor />);
    toggleWrap();
    act(() => switchToTab(/b\.ts/));
    expect(wraps(getView(container, '/w/b.ts'))).toBe(false);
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
