import type { EditorState } from '@codemirror/state';
import { act, render, waitFor } from '@testing-library/react';

type DispatchSpec = {
  selection?: { anchor: number };
  changes?: { from: number; to: number; insert: string };
  effects?: unknown | unknown[];
  scrollIntoView?: boolean;
};

let lastEditorView: {
  state: EditorState;
  dispatch: jest.Mock<void, [DispatchSpec]>;
  focus: jest.Mock;
  scrollDOM: HTMLElement;
} | null = null;

const mockCreateEditorExtensions = jest.fn(() => []);
const mockUpdateEditorDiagnostics = jest.fn();
const mockReconfigureCompletion = jest.fn((filePath: string, triggerCharacters: string[]) => ({
  kind: 'completion-source',
  filePath,
  triggerCharacters,
}));
const mockReconfigureHover = jest.fn((filePath: string) => ({
  kind: 'hover-source',
  filePath,
}));
const mockResetCompletion = jest.fn(() => ({
  kind: 'completion-default',
}));
const mockCompletionCompartmentReconfigure = jest.fn((value: unknown) => ({
  kind: 'completion-compartment',
  value,
}));
const mockHoverCompartmentReconfigure = jest.fn((value: unknown) => ({
  kind: 'hover-compartment',
  value,
}));
const mockLanguageCompartmentReconfigure = jest.fn((value: unknown) => ({
  kind: 'language-compartment',
  value,
}));
const mockLoadLanguageSupport = jest.fn<Promise<unknown>, [string]>();

jest.mock('../../../components/Editor/codemirror', () => {
  class MockEditorView {
    state: EditorState;
    scrollDOM = document.createElement('div');
    contentDOM = document.createElement('div');
    dom = document.createElement('div');
    requestMeasure = jest.fn();
    scrollSnapshot = jest.fn();
    dispatch = jest.fn();
    destroy = jest.fn();
    focus = jest.fn();

    constructor({ state, parent }: { state: EditorState; parent: HTMLElement }) {
      this.state = state;
      this.scrollDOM.append(this.contentDOM);
      this.dom.append(this.scrollDOM);
      parent.append(this.dom);
      // eslint-disable-next-line @typescript-eslint/no-this-alias
      lastEditorView = this;
    }
  }

  return {
    EditorView: MockEditorView,
    EditorState: jest.requireActual('@codemirror/state').EditorState,
    closeEditorPopups: jest.fn(),
    reconcileDoc: jest.fn(),
    completionCompartment: {
      reconfigure: mockCompletionCompartmentReconfigure,
    },
    hoverCompartment: {
      reconfigure: mockHoverCompartmentReconfigure,
    },
    languageCompartment: {
      reconfigure: mockLanguageCompartmentReconfigure,
    },
    loadLanguageSupport: mockLoadLanguageSupport,
    createEditorExtensions: mockCreateEditorExtensions,
    applyEditorTheme: jest.fn(),
    applyEditorWordWrap: jest.fn(),
    firstVisiblePos: jest.fn(() => null),
    wordWrapAnchor: jest.fn(() => null),
    wordWrapOf: jest.fn(() => true),
    cursorLineColumn: jest.fn(() => ({ line: 1, column: 1 })),
    reconfigureCompletion: mockReconfigureCompletion,
    reconfigureHover: mockReconfigureHover,
    resetCompletion: mockResetCompletion,
    updateEditorDiagnostics: mockUpdateEditorDiagnostics,
    setGitBaseline: { of: (value: unknown) => ({ value }) },
    gitGutterExtension: jest.fn(() => []),
  };
});

jest.mock('../../../wails/bindings', () => ({
  LSPRetryProvision: jest.fn().mockResolvedValue(undefined),
  LSPSetInterpreter: jest.fn().mockResolvedValue(undefined),
  LSPClearInterpreter: jest.fn().mockResolvedValue(undefined),
  LSPDoctor: jest.fn().mockResolvedValue({ family: 'python', candidates: [] }),
}));

import { CodeMirrorEditor } from '../../../components/Editor/CodeMirrorEditor';
import { applyEditorTheme } from '../../../components/Editor/codemirror';
import { useIDEStore } from '../../../stores/ideStore';
import { useLSPStore } from '../../../stores/lspStore';
import { beginEditorIntent } from '../../../utils/editorIntent';

beforeEach(() => {
  jest.clearAllMocks();
  mockLoadLanguageSupport.mockResolvedValue(null);
  lastEditorView = null;
  useIDEStore.setState(useIDEStore.getInitialState());
  useLSPStore.setState(useLSPStore.getInitialState());
  global.requestAnimationFrame = jest.fn((callback: FrameRequestCallback) => {
    callback(0);
    return 1;
  });
});

describe('CodeMirrorEditor', () => {
  it('reconfigures the current file language after it loads', async () => {
    const language = { name: 'typescript-support' };
    mockLoadLanguageSupport.mockResolvedValueOnce(language);

    render(
      <CodeMirrorEditor
        fileId="/project/main.ts"
        filename="main.ts"
        content="const value = 1;"
        shown
      />
    );

    await waitFor(() => expect(mockLoadLanguageSupport).toHaveBeenCalledWith('main.ts'));
    expect(lastEditorView?.dispatch).toHaveBeenCalledWith({
      effects: { kind: 'language-compartment', value: language },
    });
  });

  it('ignores a language that resolves after unmount', async () => {
    const pending = deferred<unknown>();
    mockLoadLanguageSupport.mockReturnValueOnce(pending.promise);
    const { unmount } = render(
      <CodeMirrorEditor
        fileId="/project/main.ts"
        filename="main.ts"
        content="const value = 1;"
        shown
      />
    );
    await waitFor(() => expect(mockLoadLanguageSupport).toHaveBeenCalled());
    const view = lastEditorView;
    view?.dispatch.mockClear();

    unmount();
    await act(async () => pending.resolve({ name: 'late-language' }));

    expect(view?.dispatch).not.toHaveBeenCalled();
  });

  it('reconfigures the editor theme when the global syntax theme changes', () => {
    render(<CodeMirrorEditor fileId="file-1" filename="main.ts" content={'x = 1'} shown />);
    (applyEditorTheme as jest.Mock).mockClear();

    act(() => {
      useIDEStore.getState().setEditorSyntaxTheme('reef');
    });

    expect(applyEditorTheme).toHaveBeenCalled();
    expect((applyEditorTheme as jest.Mock).mock.calls.at(-1)?.[1]).toBe('reef');
  });

  it('reads the saved cursor and scroll at creation only', () => {
    useIDEStore.setState({
      cursorPositions: { 'file-1': { line: 2, column: 3 } },
      scrollPositions: { 'file-1': { scrollTop: 55 } },
    });
    const props = { fileId: 'file-1', filename: 'main.ts', content: 'one\ntwo\nthree' };
    const { rerender } = render(<CodeMirrorEditor {...props} shown />);

    expect(lastEditorView?.state.selection.main.head).toBe(6);
    expect(lastEditorView?.scrollDOM.scrollTop).toBe(55);

    act(() => {
      useIDEStore.getState().setFileCursorPosition('file-1', { line: 1, column: 2 });
      useIDEStore.getState().setScrollPosition('file-1', { scrollTop: 100 });
    });
    rerender(<CodeMirrorEditor {...props} shown={false} />);
    rerender(<CodeMirrorEditor {...props} shown />);

    expect(lastEditorView?.state.selection.main.head).toBe(6);
    expect(lastEditorView?.scrollDOM.scrollTop).toBe(55);
    expect(lastEditorView?.dispatch).not.toHaveBeenCalledWith(
      expect.objectContaining({ selection: expect.anything() })
    );
  });

  it('passes the absolute file path into editor extensions', () => {
    render(
      <CodeMirrorEditor
        fileId="/project/main.ts"
        filename="main.ts"
        content="const value = 1;"
        shown
      />
    );

    expect(mockCreateEditorExtensions).toHaveBeenCalledWith(
      expect.objectContaining({
        filename: 'main.ts',
        filePath: '/project/main.ts',
      })
    );
  });

  it('reconfigures completion and hover from matching LSP server status', async () => {
    render(
      <CodeMirrorEditor
        fileId="/project/main.ts"
        filename="main.ts"
        content="const value = 1;"
        shown
      />
    );

    expect(lastEditorView).not.toBeNull();
    lastEditorView?.dispatch.mockClear();
    mockReconfigureCompletion.mockClear();
    mockReconfigureHover.mockClear();
    mockCompletionCompartmentReconfigure.mockClear();
    mockHoverCompartmentReconfigure.mockClear();

    act(() => {
      useIDEStore.getState().setWorkspace({ name: 'project', path: '/project' });
      useLSPStore.getState().setServerStatus({
        family: 'typescript',
        workspace: '/project',
        state: 'ready',
        completionTriggerCharacters: ['.', ':'],
      });
    });

    await waitFor(() => {
      expect(mockReconfigureCompletion).toHaveBeenCalledWith('/project/main.ts', ['.', ':']);
      expect(mockReconfigureHover).toHaveBeenCalledWith('/project/main.ts');
    });

    expect(lastEditorView?.dispatch).toHaveBeenCalledWith({
      effects: [
        {
          kind: 'completion-compartment',
          value: {
            kind: 'completion-source',
            filePath: '/project/main.ts',
            triggerCharacters: ['.', ':'],
          },
        },
        {
          kind: 'hover-compartment',
          value: {
            kind: 'hover-source',
            filePath: '/project/main.ts',
          },
        },
      ],
    });

    lastEditorView?.dispatch.mockClear();
    mockCompletionCompartmentReconfigure.mockClear();
    mockHoverCompartmentReconfigure.mockClear();

    act(() => {
      useLSPStore.getState().setServerStatus({
        family: 'typescript',
        workspace: '/project',
        state: 'error',
        error: 'server crashed',
      });
    });

    await waitFor(() => {
      expect(mockResetCompletion).toHaveBeenCalled();
      expect(mockHoverCompartmentReconfigure).toHaveBeenCalledWith([]);
    });

    expect(lastEditorView?.dispatch).toHaveBeenCalledWith({
      effects: [
        {
          kind: 'completion-compartment',
          value: {
            kind: 'completion-default',
          },
        },
        {
          kind: 'hover-compartment',
          value: [],
        },
      ],
    });
  });

  describe('a jump some newer action overtook', () => {
    const X = '/p/x.ts';
    const xProps = {
      fileId: X,
      filename: 'x.ts',
      content: 'one\ntwo\nthree\nfour',
      shown: true,
    };
    const movedSelection = () =>
      lastEditorView!.dispatch.mock.calls.some((c) => (c[0] as DispatchSpec).selection);

    it('a superseded pending jump is dropped, not applied later', () => {
      // A diff is in front of X, so the jump waits for X to be shown.
      const { rerender } = render(<CodeMirrorEditor {...xProps} shown={false} />);
      lastEditorView!.dispatch.mockClear();
      act(() => {
        useIDEStore.getState().requestEditorNavigation(X, 3, 1, beginEditorIntent());
      });
      // The user picks something else (or closes X and reopens it).
      beginEditorIntent();

      rerender(<CodeMirrorEditor {...xProps} />);

      expect(movedSelection()).toBe(false);
      expect(lastEditorView!.focus).not.toHaveBeenCalled();
      expect(useIDEStore.getState().pendingEditorNavigation).toBeNull();
    });

    it('is dropped when it reaches a visible editor', () => {
      render(<CodeMirrorEditor {...xProps} />);
      lastEditorView!.dispatch.mockClear();
      const overtaken = beginEditorIntent();
      beginEditorIntent();

      act(() => {
        useIDEStore.getState().requestEditorNavigation(X, 3, 1, overtaken);
      });

      expect(movedSelection()).toBe(false);
      expect(useIDEStore.getState().pendingEditorNavigation).toBeNull();
    });
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
