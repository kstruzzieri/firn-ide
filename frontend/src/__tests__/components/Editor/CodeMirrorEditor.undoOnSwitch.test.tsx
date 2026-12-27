import { StrictMode } from 'react';
import { render, screen, fireEvent, act, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { EditorView } from '@codemirror/view';
import { undo, undoDepth } from '@codemirror/commands';
import { foldEffect, foldedRanges } from '@codemirror/language';
import { openSearchPanel } from '@codemirror/search';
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

function getView(container: HTMLElement, fileId = '/w/a.ts'): EditorView {
  const dom = container.querySelector<HTMLElement>(
    '[data-testid="file-editor"][data-file-id="' + fileId + '"] .cm-editor'
  );
  const view = dom ? EditorView.findFromDOM(dom) : null;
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
  it('switching back keeps selection, undo, folds and the find panel', () => {
    const original = 'function alpha() {\n  return 1;\n}';
    useIDEStore.setState({ openFiles: [file('/w/a.ts', original), file('/w/b.ts', 'beta')] });
    const { container } = render(<Editor />);
    const a = getView(container);
    act(() => {
      a.dispatch({
        changes: { from: a.state.doc.length, insert: '\nalpha();' },
        userEvent: 'input.type',
      });
      a.dispatch({ selection: { anchor: 9, head: 14 } });
      a.dispatch({
        effects: foldEffect.of({ from: a.state.doc.line(1).to, to: a.state.doc.line(3).from }),
      });
      openSearchPanel(a);
    });
    expect(a.state.doc.toString()).toBe(original + '\nalpha();');

    switchToTab(/b\.ts/);
    switchToTab(/a\.ts/);

    const returned = getView(container);
    expect(returned.state.selection.main).toMatchObject({ anchor: 9, head: 14 });
    expect(foldedRanges(returned.state).size).toBe(1);
    expect(returned.dom.querySelector('.cm-search')).toBeVisible();
    act(() => {
      undo(returned);
    });
    expect(returned.state.doc.toString()).toBe(original);
  });

  it('find and replace in A changes only A', () => {
    useIDEStore.setState({
      openFiles: [file('/w/a.ts', 'match match'), file('/w/b.ts', 'match too')],
    });
    const { container } = render(<Editor />);
    const a = getView(container);
    switchToTab(/b\.ts/);
    const b = getView(container, '/w/b.ts');
    switchToTab(/a\.ts/);

    act(() => {
      openSearchPanel(a);
    });
    const panel = within(a.dom);
    const find = panel.getByRole('textbox', { name: 'Find' });
    const replace = panel.getByRole('textbox', { name: 'Replace' });
    act(() => find.focus());
    fireEvent.change(find, { target: { value: 'match' } });
    act(() => replace.focus());
    fireEvent.change(replace, { target: { value: 'new' } });
    fireEvent.click(panel.getByRole('button', { name: 'replace all' }));

    expect(a.state.doc.toString()).toBe('new new');
    expect(b.state.doc.toString()).toBe('match too');
    expect(useIDEStore.getState().openFiles.map((entry) => entry.content)).toEqual([
      'new new',
      'match too',
    ]);
  });

  it('each visited file has its own view and only the shown one is displayed', () => {
    const { container } = render(<Editor />);
    const a = getView(container);
    switchToTab(/b\.ts/);
    const b = getView(container, '/w/b.ts');
    expect(b).not.toBe(a);
    expect(a.dom).not.toBeVisible();
    expect(b.dom).toBeVisible();

    switchToTab(/a\.ts/);
    expect(getView(container)).toBe(a);
    expect(getView(container, '/w/b.ts')).toBe(b);
    expect(a.dom).toBeVisible();
    expect(b.dom).not.toBeVisible();
  });

  it('restored tabs create no editor until shown', () => {
    useIDEStore.setState({
      openFiles: [...useIDEStore.getState().openFiles, file('/w/c.ts', 'gamma')],
    });
    const { container } = render(<Editor />);
    expect(container.querySelectorAll('.cm-editor')).toHaveLength(1);
    expect(getView(container).dom).toBeVisible();
    switchToTab(/c\.ts/);
    expect(container.querySelectorAll('.cm-editor')).toHaveLength(2);
    expect(getView(container, '/w/c.ts').dom).toBeVisible();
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

    // The original selection survives A -> B -> A.
    act(() => switchToTab(/b\.ts/));
    act(() => switchToTab(/a\.ts/));

    view = getView(container);
    expect(view.state.selection.main.anchor).toBe(2);
  });

  it('closing a tab destroys its editor and a reopen starts with fresh history and one popup host', async () => {
    const { container } = render(<Editor />);
    const a = getView(container);
    const destroy = jest.spyOn(a, 'destroy');
    const host = '[data-editor-popups="/w/a.ts"]';
    expect(document.querySelectorAll(host)).toHaveLength(1);
    act(() => {
      a.dispatch({ changes: { from: 5, insert: '!' }, userEvent: 'input.type' });
    });
    expect(undoDepth(a.state)).toBe(1);

    // This isolated Editor has no autosave hook. Complete the save before close.
    act(() => useIDEStore.getState().setFileModified('/w/a.ts', false));
    await act(async () => useIDEStore.getState().closeFile('/w/a.ts'));
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(document.querySelector(host)).toBeNull();

    await act(async () => useIDEStore.getState().openFile(file('/w/a.ts', 'alpha')));
    const reopened = getView(container);
    expect(reopened).not.toBe(a);
    expect(undoDepth(reopened.state)).toBe(0);
    expect(reopened.state.doc.toString()).toBe('alpha');
    expect(document.querySelectorAll(host)).toHaveLength(1);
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

describe('editor themes across tabs (#153)', () => {
  it('both retained views get a new theme and returning needs no reapply', () => {
    const { container } = render(<Editor />);
    const a = getView(container);
    switchToTab(/b\.ts/);
    const b = getView(container, '/w/b.ts');
    applyEditorThemeSpy.mockClear();

    act(() => useIDEStore.setState({ editorSyntaxTheme: 'solar' }));
    expect(applyEditorThemeSpy).toHaveBeenCalledWith(a, 'solar');
    expect(applyEditorThemeSpy).toHaveBeenCalledWith(b, 'solar');
    applyEditorThemeSpy.mockClear();

    switchToTab(/a\.ts/);
    expect(applyEditorThemeSpy).not.toHaveBeenCalled();
  });
});

describe('file tab input focus (#507)', () => {
  it('focuses the real editor after clicks on the current, another, and a previously visited file tab', async () => {
    const user = userEvent.setup();
    const { container } = render(<Editor />);
    const a = getView(container);

    for (const name of ['a.ts', 'b.ts', 'a.ts', 'a.ts']) {
      await user.click(screen.getByRole('tab', { name }));
      expect(useIDEStore.getState().activeFileId).toBe(`/w/${name}`);
      const view = getView(container, '/w/' + name);
      expect(view === a).toBe(name === 'a.ts');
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
    await user.click(screen.getByRole('button', { name: 'Diff control' }));
    expect(container.querySelector('.cm-editor')).toBeNull();
    await user.click(screen.getByRole('tab', { name: 'a.ts' }));
    const view = getView(container);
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
          shown
          focusRequest={focusRequest}
          onFocusRequestDone={done}
        />
      </StrictMode>
    );
    const done = jest.fn();
    const { rerender } = render(editorFor(null));
    act(() => screen.getByRole('button', { name: 'Tab' }).focus());
    const request = { fileId: '/w/a.ts', intent: beginEditorIntent() };
    // The user clicks into the terminal before the editor handles the click.
    act(() => screen.getByRole('textbox', { name: 'Terminal' }).focus());

    rerender(editorFor(request));

    expect(screen.getByRole('textbox', { name: 'Terminal' })).toHaveFocus();
    expect(done).toHaveBeenCalledWith(request);
  });
});
