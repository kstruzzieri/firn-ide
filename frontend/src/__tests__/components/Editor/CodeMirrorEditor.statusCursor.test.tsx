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
  const dom = container.querySelector('[data-shown="true"] .cm-editor');
  const view = dom ? EditorView.findFromDOM(dom as HTMLElement) : null;
  if (!view) throw new Error('CodeMirror view not found');
  return view;
}

const statusCursor = () => useIDEStore.getState().cursorPosition;

beforeEach(() => {
  useGitStore.setState({ diffSession: null, diffFocused: false });
  useIDEStore.setState({
    workspace: { name: 'w', path: '/w' },
    openFiles: [file('/w/a.ts', 'alpha\nbravo'), file('/w/b.ts', 'charlie\ndelta')],
    activeFileId: '/w/a.ts',
    recentWorkspaces: [],
    scrollPositions: {},
    cursorPositions: {},
    cursorPosition: { line: 1, column: 1 },
  });
});

// The status bar shows the store's cursorPosition. A tab switch swaps the
// editor's state with view.setState, which runs no update listeners.
describe("status bar cursor follows the shown file's cursor", () => {
  it('shows a newly opened file at its start, not the last file', () => {
    const { container } = render(<Editor />);
    // Line 2 starts at offset 6 ("alpha\n"); offset 8 is Ln 2, Col 3.
    act(() => getView(container).dispatch({ selection: { anchor: 8 } }));
    expect(statusCursor()).toEqual({ line: 2, column: 3 });

    act(() => fireEvent.click(screen.getByRole('tab', { name: /b\.ts/ })));

    expect(statusCursor()).toEqual({ line: 1, column: 1 });
  });

  it("shows a tab's own cursor when switching back to it", () => {
    const { container } = render(<Editor />);
    act(() => getView(container).dispatch({ selection: { anchor: 8 } }));
    act(() => fireEvent.click(screen.getByRole('tab', { name: /b\.ts/ })));
    // Offset 9 in "charlie\ndelta" is Ln 2, Col 2.
    act(() => getView(container).dispatch({ selection: { anchor: 9 } }));
    expect(statusCursor()).toEqual({ line: 2, column: 2 });

    act(() => fireEvent.click(screen.getByRole('tab', { name: /a\.ts/ })));

    expect(statusCursor()).toEqual({ line: 2, column: 3 });
  });

  it("shows a tab's real cursor when its saved cursor says otherwise", () => {
    const { container } = render(<Editor />);
    act(() => getView(container).dispatch({ selection: { anchor: 8 } }));
    act(() => fireEvent.click(screen.getByRole('tab', { name: /b\.ts/ })));
    act(() => getView(container).dispatch({ selection: { anchor: 9 } }));
    // A restore can set a saved cursor for a tab the editor has already cached;
    // the cached selection is what the file shows.
    act(() =>
      useIDEStore.setState((s) => ({
        cursorPositions: { ...s.cursorPositions, '/w/a.ts': { line: 1, column: 4 } },
      }))
    );

    act(() => fireEvent.click(screen.getByRole('tab', { name: /a\.ts/ })));

    expect(getView(container).state.selection.main.head).toBe(8);
    expect(statusCursor()).toEqual({ line: 2, column: 3 });
    expect(useIDEStore.getState().cursorPositions['/w/a.ts']).toEqual({ line: 1, column: 4 });
  });

  it('shows the first file opened after every tab was closed at its start', () => {
    const { container } = render(<Editor />);
    act(() => getView(container).dispatch({ selection: { anchor: 8 } }));
    act(() => useIDEStore.setState({ openFiles: [], activeFileId: null }));

    act(() => useIDEStore.getState().openFile(file('/w/c.ts', 'echo\nfoxtrot')));

    expect(statusCursor()).toEqual({ line: 1, column: 1 });
  });

  it("leaves the file's saved cursor alone, so it is never applied back as a restore", () => {
    render(<Editor />);

    act(() => fireEvent.click(screen.getByRole('tab', { name: /b\.ts/ })));

    expect(useIDEStore.getState().cursorPositions['/w/b.ts']).toBeUndefined();
  });
});
