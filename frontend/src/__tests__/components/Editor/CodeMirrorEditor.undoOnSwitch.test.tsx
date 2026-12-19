import { StrictMode } from 'react';
import { render, screen, fireEvent, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { EditorView } from '@codemirror/view';
import { undo, redo } from '@codemirror/commands';
import { Editor } from '../../../components/Editor';
import { CodeMirrorEditor } from '../../../components/Editor/CodeMirrorEditor';
import { beginEditorIntent } from '../../../utils/editorIntent';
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

const applyEditorThemeSpy = jest.fn();
jest.mock('../../../components/Editor/codemirror', () => {
  const actual = jest.requireActual('../../../components/Editor/codemirror');
  return { ...actual, applyEditorTheme: (...args: unknown[]) => applyEditorThemeSpy(...args) };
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

function switchToTab(name: RegExp) {
  fireEvent.click(screen.getByRole('tab', { name }));
}

beforeEach(() => {
  useGitStore.setState({ diffSession: null, diffFocused: false });
  useIDEStore.setState({
    workspace: { name: 'w', path: '/w' },
    openFiles: [file('/w/a.ts', 'alpha'), file('/w/b.ts', 'beta')],
    activeFileId: '/w/a.ts',
    recentWorkspaces: [],
    scrollPositions: {},
    cursorPositions: {},
  });
});

describe('per-file undo across tab switch (#153)', () => {
  it('restores the pre-switch edit when undoing after switching back', () => {
    const { container } = render(<Editor />);

    // Edit file A.
    let view = getView(container);
    act(() => {
      view.dispatch({
        changes: { from: view.state.doc.length, insert: ' EDITED' },
        userEvent: 'input.type',
      });
    });
    expect(view.state.doc.toString()).toBe('alpha EDITED');

    // Switch A -> B -> A.
    act(() => switchToTab(/b\.ts/));
    act(() => switchToTab(/a\.ts/));

    // Undo must restore A's pre-edit content (history survived the switch).
    view = getView(container);
    act(() => {
      undo(view);
    });
    expect(view.state.doc.toString()).toBe('alpha');
  });

  it('does not push phantom history when switching with no external change', () => {
    const { container } = render(<Editor />);

    let view = getView(container);
    act(() => {
      view.dispatch({
        changes: { from: view.state.doc.length, insert: '!' },
        userEvent: 'input.type',
      });
    });

    act(() => switchToTab(/b\.ts/));
    act(() => switchToTab(/a\.ts/));

    // A single undo reverts ONLY the real edit; a second undo finds nothing.
    view = getView(container);
    act(() => {
      undo(view);
    });
    expect(view.state.doc.toString()).toBe('alpha');
    act(() => {
      const more = undo(view);
      expect(more).toBe(false);
    });
  });

  it('preserves the per-file cursor/selection across a tab switch', () => {
    const { container } = render(<Editor />);

    // Place A's cursor mid-document (selection lives in EditorState).
    let view = getView(container);
    act(() => {
      view.dispatch({ selection: { anchor: 2 } });
    });
    expect(view.state.selection.main.anchor).toBe(2);

    // Switch A -> B -> A; the cached state must restore the selection.
    act(() => switchToTab(/b\.ts/));
    act(() => switchToTab(/a\.ts/));

    view = getView(container);
    expect(view.state.selection.main.anchor).toBe(2);
  });

  it('evicts cached state when a tab is closed, giving a fresh history on reopen', () => {
    const { container } = render(<Editor />);

    // Edit A and undo it, leaving the edit on A's REDO stack.
    let view = getView(container);
    act(() => {
      view.dispatch({
        changes: { from: view.state.doc.length, insert: ' EDITED' },
        userEvent: 'input.type',
      });
    });
    act(() => {
      undo(view);
    });
    expect(view.state.doc.toString()).toBe('alpha');

    // Close A (switches active to B), then reopen A from the tree.
    act(() => {
      useIDEStore.getState().closeFile('/w/a.ts');
    });
    act(() => {
      useIDEStore.getState().openFile(file('/w/a.ts', 'alpha'));
      useIDEStore.getState().setActiveFile('/w/a.ts');
    });

    // Fresh history: redo finds nothing. Without eviction, the closed tab's
    // cached state would be restored and redo would resurrect 'alpha EDITED'.
    view = getView(container);
    act(() => {
      const didRedo = redo(view);
      expect(didRedo).toBe(false);
    });
    expect(view.state.doc.toString()).toBe('alpha');
  });

  it('an external reload of the active file is not undoable', () => {
    const { container } = render(<Editor />);

    // Simulate an external reload of the active file A (e.g. file watcher).
    act(() => {
      useIDEStore.getState().updateFileContent('/w/a.ts', 'alpha reloaded from disk');
    });

    const view = getView(container);
    expect(view.state.doc.toString()).toBe('alpha reloaded from disk');

    // The disk change must NOT be on the undo stack.
    act(() => {
      const didUndo = undo(view);
      expect(didUndo).toBe(false);
    });
    expect(view.state.doc.toString()).toBe('alpha reloaded from disk');
  });
});

describe('theme reapplied on switch-in (#153)', () => {
  it('reapplies the current syntax theme when restoring a cached tab', () => {
    render(<Editor />);
    applyEditorThemeSpy.mockClear();

    // Switch A -> B so A becomes cached.
    act(() => switchToTab(/b\.ts/));
    // Change the global syntax theme while A is inactive.
    act(() => {
      useIDEStore.setState({ editorSyntaxTheme: 'solar' });
    });
    applyEditorThemeSpy.mockClear();

    // Switch back to A: its cached state must be re-themed to the current theme.
    act(() => switchToTab(/a\.ts/));

    expect(applyEditorThemeSpy).toHaveBeenCalled();
    const lastCall = applyEditorThemeSpy.mock.calls.at(-1);
    expect(lastCall?.[1]).toBe('solar');
  });
});

describe('file tab input focus (#507)', () => {
  it('focuses the real editor after clicks on the current, another, and a cached file tab', async () => {
    const user = userEvent.setup();
    const { container } = render(<Editor />);
    const view = getView(container);

    for (const name of ['a.ts', 'b.ts', 'a.ts', 'a.ts']) {
      await user.click(screen.getByRole('tab', { name }));
      expect(useIDEStore.getState().activeFileId).toBe(`/w/${name}`);
      expect(view.contentDOM).toHaveFocus();
      expect(view.state.doc.toString()).toBe(name === 'a.ts' ? 'alpha' : 'beta');
    }
  });

  it('does not take focus on mount or a passive active-file change', async () => {
    const user = userEvent.setup();
    render(<button>Outside editor</button>);
    const outside = screen.getByRole('button', { name: 'Outside editor' });
    await user.click(outside);
    render(<Editor />);
    expect(outside).toHaveFocus();
    act(() => useIDEStore.getState().setActiveFile('/w/b.ts'));
    expect(outside).toHaveFocus();
  });

  it('focuses the editor when clicking its tab returns from a hidden pane', async () => {
    const user = userEvent.setup();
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
    });
    const { container } = render(<Editor />);
    const view = getView(container);
    await user.click(screen.getByRole('button', { name: 'Diff control' }));
    expect(view.contentDOM).not.toBeVisible();
    await user.click(screen.getByRole('tab', { name: 'a.ts' }));
    expect(view.contentDOM).toBeVisible();
    expect(view.contentDOM).toHaveFocus();
  });

  it('does not replay an old tab click after closing every file and opening one again', async () => {
    const user = userEvent.setup();
    render(
      <>
        <button>Outside editor</button>
        <Editor />
      </>
    );
    await user.click(screen.getByRole('tab', { name: 'a.ts' }));
    act(() => useIDEStore.setState({ openFiles: [], activeFileId: null }));
    const outside = screen.getByRole('button', { name: 'Outside editor' });
    await user.click(outside);
    act(() => useIDEStore.getState().openFile(file('/w/a.ts', 'alpha')));
    expect(outside).toHaveFocus();
  });

  it('keeps keyboard focus in the tab strip during arrow navigation and activation', async () => {
    const user = userEvent.setup();
    render(<Editor />);
    const first = screen.getByRole('tab', { name: 'a.ts' });
    const second = screen.getByRole('tab', { name: 'b.ts' });
    act(() => first.focus());
    await user.keyboard('{ArrowRight}{Enter}');
    expect(useIDEStore.getState().activeFileId).toBe('/w/b.ts');
    expect(second).toHaveFocus();
    await user.keyboard('{ArrowLeft} ');
    expect(useIDEStore.getState().activeFileId).toBe('/w/a.ts');
    expect(first).toHaveFocus();
  });
});

// Dev builds render under StrictMode, which runs mount effects twice and keeps
// refs across the replay, so these do too (#772).
describe('tab click focus under StrictMode (#772)', () => {
  function renderStrict() {
    return render(
      <StrictMode>
        <Editor />
      </StrictMode>
    );
  }

  it('a tab click that mounts the editor focuses it', async () => {
    const user = userEvent.setup();
    // A restore publishes its tabs before it activates any.
    useIDEStore.setState({ activeFileId: null });
    const { container } = renderStrict();
    expect(container.querySelector('.cm-editor')).toBeNull();

    await user.click(screen.getByRole('tab', { name: 'a.ts' }));

    const view = getView(container);
    expect(view.state.doc.toString()).toBe('alpha');
    expect(view.contentDOM).toHaveFocus();
  });

  it('an old click is not replayed after every tab closed and a file opened again', async () => {
    const user = userEvent.setup();
    const { container } = renderStrict();
    await user.click(screen.getByRole('tab', { name: 'a.ts' }));
    expect(getView(container).contentDOM).toHaveFocus();

    // The welcome screen takes nothing, so focus falls to the body, where a
    // request still pending would be allowed to take it.
    act(() => useIDEStore.setState({ openFiles: [], activeFileId: null }));
    expect(document.body).toHaveFocus();
    act(() => useIDEStore.getState().openFile(file('/w/a.ts', 'alpha')));

    expect(getView(container).contentDOM).not.toHaveFocus();
  });

  it('a click request handled after focus moved to another control leaves it there', () => {
    const editorFor = (focusRequest: Parameters<typeof CodeMirrorEditor>[0]['focusRequest']) => (
      <StrictMode>
        <button>Tab</button>
        <input aria-label="Terminal" />
        <CodeMirrorEditor
          fileId="/w/a.ts"
          filename="a.ts"
          content="alpha"
          openFileIds={['/w/a.ts']}
          focusRequest={focusRequest}
          onFocusRequestDone={done}
        />
      </StrictMode>
    );
    const done = jest.fn();
    const { container, rerender } = render(editorFor(null));
    act(() => screen.getByRole('button', { name: 'Tab' }).focus());
    const request = { fileId: '/w/a.ts', intent: beginEditorIntent() };
    // The user clicks into the terminal before the editor handles the click.
    act(() => screen.getByRole('textbox', { name: 'Terminal' }).focus());

    rerender(editorFor(request));

    expect(screen.getByRole('textbox', { name: 'Terminal' })).toHaveFocus();
    expect(getView(container).contentDOM).not.toHaveFocus();
    expect(done).toHaveBeenCalledWith(request);
  });
});
