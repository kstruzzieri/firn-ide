import { StrictMode } from 'react';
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
  const dom = container.querySelector('.cm-editor');
  const view = dom ? EditorView.findFromDOM(dom as HTMLElement) : null;
  if (!view) throw new Error('CodeMirror view not found');
  return view;
}

beforeEach(() => {
  useGitStore.setState({ diffSession: null, diffFocused: false });
  useIDEStore.setState({
    workspace: { name: 'w', path: '/w' },
    openFiles: [file('/w/a.ts', 'alpha\nbravo'), file('/w/b.ts', 'charlie\ndelta')],
    activeFileId: '/w/a.ts',
    recentWorkspaces: [],
    scrollPositions: {},
    cursorPositions: {},
  });
});

describe('initial cursor in a file opened without a saved one', () => {
  it.each([
    ['the file shown first', {}, () => {}],
    // Firn renders under StrictMode, which builds the view twice in dev builds.
    ['the file shown first under StrictMode', { wrapper: StrictMode }, () => {}],
    ['a file switched to', {}, () => fireEvent.click(screen.getByRole('tab', { name: /b\.ts/ }))],
  ])('keeps the first range selection in %s', (_where, options, open) => {
    const { container } = render(<Editor />, options);
    act(open);

    const view = getView(container);
    act(() => view.dispatch({ selection: { anchor: 2, head: 5 } }));

    expect(view.state.selection.main.anchor).toBe(2);
    expect(view.state.selection.main.head).toBe(5);
  });

  it('still moves to a saved cursor that arrives after the file is shown', () => {
    const { container } = render(<Editor />);

    act(() => useIDEStore.setState({ cursorPositions: { '/w/a.ts': { line: 2, column: 3 } } }));

    // Line 2 starts at offset 6 ("alpha\n"); column 3 is two characters in.
    expect(getView(container).state.selection.main.head).toBe(8);
  });

  it('keeps a jump made on the first view when StrictMode builds the editor again', () => {
    // The first view consumes the jump before StrictMode replaces it.
    useIDEStore.setState({
      pendingEditorNavigation: { fileId: '/w/a.ts', line: 2, column: 3, revision: 1 },
    });
    const { container } = render(<Editor />, { wrapper: StrictMode });

    expect(getView(container).state.selection.main.head).toBe(8);
  });
});
