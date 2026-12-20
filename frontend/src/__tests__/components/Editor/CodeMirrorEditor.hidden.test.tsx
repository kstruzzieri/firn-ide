import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { EditorView, hoverTooltip } from '@codemirror/view';
import { StateEffect } from '@codemirror/state';
import { openSearchPanel } from '@codemirror/search';
import { autocompletion, completionStatus, startCompletion } from '@codemirror/autocomplete';
import { completionCompartment } from '../../../components/Editor/codemirror/completion';
import { IDEShell } from '../../../components/layout';
import { beginEditorIntent } from '../../../utils/editorIntent';
import { Editor } from '../../../components/Editor';
import { CodeMirrorEditor } from '../../../components/Editor/CodeMirrorEditor';
import { gitGutterField } from '../../../components/Editor/codemirror/gitGutter';
import { useGitBaseline } from '../../../hooks/useGitBaseline';
import { useIDEStore, type EditorFile } from '../../../stores/ideStore';

jest.mock('../../../wails/bindings', () => ({
  OpenFolderDialog: jest.fn(),
  ListRecentWorkspaces: jest.fn(() => Promise.resolve([])),
}));
jest.mock('../../../wails/runtime', () => ({
  WindowSetTitle: jest.fn(),
  EventsOn: jest.fn(() => jest.fn()),
}));
jest.mock('../../../hooks/useGitBaseline');

const a = '/w/a.ts';
const b = '/w/b.ts';
const baseline = 'old first\nold second';
const content = 'first\nsecond';

function file(id: string, text: string): EditorFile {
  return {
    id,
    path: id,
    name: id.split('/').pop() ?? id,
    content: text,
    language: 'typescript',
    isModified: false,
    encoding: 'utf-8',
    lineEndings: 'LF',
  };
}

// jsdom has no range geometry for CodeMirror's selection measurements.
beforeAll(() => {
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () => new DOMRect();
});

afterAll(() => {
  Reflect.deleteProperty(Range.prototype, 'getClientRects');
  Reflect.deleteProperty(Range.prototype, 'getBoundingClientRect');
});

beforeEach(() => {
  jest.useFakeTimers();
  useIDEStore.setState(useIDEStore.getInitialState());
  jest.mocked(useGitBaseline).mockImplementation((id) => (id === a ? baseline : 'old B'));
  useIDEStore.setState({
    workspace: { name: 'w', path: '/w' },
    openFiles: [file(a, content), file(b, 'bravo')],
    activeFileId: a,
    scrollPositions: {},
    cursorPositions: {},
    cursorPosition: { line: 1, column: 1 },
  });
});

afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
});

function viewFor(id: string) {
  const dom = document.querySelector<HTMLElement>(`[data-file-id="${id}"] .cm-editor`);
  const view = dom && EditorView.findFromDOM(dom);
  if (!view) throw new Error(`Missing editor for ${id}`);
  return view;
}

function popupHost(id: string) {
  const host = document.querySelector<HTMLElement>(`[data-editor-popups="${id}"]`);
  if (!host) throw new Error(`Missing popup host for ${id}`);
  return host;
}

function activate(id: string) {
  act(() => useIDEStore.getState().setActiveFile(id));
}

function openRevert(view: EditorView) {
  fireEvent.mouseDown(view.dom.querySelector('.cm-gitGutterMarker')!);
  return within(popupHost(a)).getByRole('button', { name: 'Revert' });
}

function openFind(view: EditorView) {
  act(() => {
    openSearchPanel(view);
  });
  return view.dom.querySelector<HTMLInputElement>('.cm-search input[name="search"]')!;
}

it('cursor reports from a hidden file go to that file only', () => {
  render(<Editor />);
  activate(b);
  act(() => viewFor(b).dispatch({ selection: { anchor: 2 } }));
  act(() => viewFor(a).dispatch({ selection: { anchor: 7 } }));
  const { cursorPositions, cursorPosition } = useIDEStore.getState();
  expect(cursorPositions[a]).toEqual({ line: 2, column: 2 });
  expect(cursorPositions[b]).toEqual({ line: 1, column: 3 });
  expect(cursorPosition).toEqual(cursorPositions[b]);
});

it('a hidden editor keeps its gutter and the shown one follows the baseline', () => {
  const { rerender } = render(<Editor />);
  const gutter = (id: string) => viewFor(id).state.field(gitGutterField);
  expect(gutter(a).baseline).toBe(baseline);
  activate(b);
  expect(gutter(b).baseline).toBe('old B');
  jest.mocked(useGitBaseline).mockReturnValue(null);
  rerender(<Editor />);
  expect(gutter(b).baseline).toBeNull();
  expect(gutter(a).baseline).toBe(baseline);
  expect(viewFor(a).dom.querySelector('.cm-gitGutterMarker')).toBeInTheDocument();
  activate(a);
  expect(gutter(a).baseline).toBeNull();
});

it('a passive switch away from a focused editor blurs it and Enter reaches no hidden view', () => {
  render(<Editor />);
  activate(b);
  activate(a);
  const view = viewFor(a);
  const enter = () => fireEvent.keyDown(document.activeElement!, { key: 'Enter', keyCode: 13 });
  act(() => view.focus());
  expect(view.contentDOM).toHaveFocus();
  enter();
  expect(view.state.doc.lines).toBe(3);
  const edited = view.state.doc;
  activate(b);
  expect(view.dom.closest('[data-file-id]')!.contains(document.activeElement)).toBe(false);
  enter();
  expect(view.state.doc).toBe(edited);
});

describe('focus ownership on hide', () => {
  function mount() {
    const onFocusLost = jest.fn();
    const editor = (shown: boolean) => (
      <>
        <button>Outside</button>
        <div data-file-id={a} style={shown ? undefined : { display: 'none' }}>
          <CodeMirrorEditor
            fileId={a}
            filename="a.ts"
            content={content}
            gitBaseline={baseline}
            shown={shown}
            onFocusLost={onFocusLost}
          />
        </div>
      </>
    );
    const { rerender } = render(editor(true));
    return { view: viewFor(a), onFocusLost, hide: () => rerender(editor(false)) };
  }

  it.each(['find input', 'popup button'])('focus in the %s counts as editor focus', (target) => {
    const { view, hide, onFocusLost } = mount();
    const control = target === 'find input' ? openFind(view) : openRevert(view);
    act(() => control.focus());
    expect(control).toHaveFocus();
    hide();
    expect(document.body).toHaveFocus();
    expect(onFocusLost).toHaveBeenCalledWith(a);
    expect(onFocusLost).toHaveBeenCalledTimes(1);
  });

  it('focus already lost to the body during the hide still counts', () => {
    const { view, hide, onFocusLost } = mount();
    act(() => view.focus());
    expect(view.contentDOM).toHaveFocus();
    act(() => view.contentDOM.blur());
    expect(document.body).toHaveFocus();
    hide();
    expect(onFocusLost).toHaveBeenCalledWith(a);
  });

  it('a control that took focus during the hide keeps it', () => {
    const { view, hide, onFocusLost } = mount();
    const outside = screen.getByRole('button', { name: 'Outside' });
    act(() => view.focus());
    expect(view.contentDOM).toHaveFocus();
    view.contentDOM.addEventListener('blur', () => outside.focus(), { once: true });
    hide();
    expect(outside).toHaveFocus();
    expect(onFocusLost).not.toHaveBeenCalled();
  });
});

it("hiding closes the editor's popups and hides its popup host", () => {
  render(<Editor />);
  activate(b);
  activate(a);
  const view = viewFor(a);
  const host = popupHost(a);
  const dom = document.createElement('span');
  const source = jest.fn(() => ({ pos: 0, create: () => ({ dom }) }));
  const hover = hoverTooltip(source, { hoverTime: 5 });
  act(() => view.dispatch({ effects: StateEffect.appendConfig.of(hover) }));
  jest.spyOn(view, 'posAtCoords').mockReturnValue(0);
  jest.spyOn(view, 'coordsAtPos').mockReturnValue(new DOMRect(10, 10, 5, 15));
  fireEvent.mouseMove(view.contentDOM.querySelector('.cm-line')!, { clientX: 11, clientY: 15 });
  act(() => jest.advanceTimersByTime(5));
  expect(source).toHaveBeenCalled();
  expect(host).toContainElement(dom);
  const button = openRevert(view);
  expect(host).toContainElement(dom);
  activate(b);
  expect(host).toHaveStyle({ display: 'none' });
  expect(host.querySelector('.cm-tooltip')).toBeNull();
  expect(button).not.toBeInTheDocument();
  expect(dom).not.toBeInTheDocument();
  expect(popupHost(b)).toBeVisible();
  activate(a);
  expect(popupHost(a)).toBe(host);
  expect(host).toBeVisible();
});

describe('focus recovery after a passive switch', () => {
  function switchAway(target = 'content') {
    render(<Editor />);
    const view = viewFor(a);
    const control = target === 'content' ? view.contentDOM : openFind(view);
    act(() => control.focus());
    expect(control).toHaveFocus();
    activate(b);
    expect(document.body).toHaveFocus();
  }

  it.each(['content', 'find input'])('the tab panel gets focus lost by the %s', (target) => {
    switchAway(target);
    act(() => jest.advanceTimersByTime(0));
    expect(document.getElementById('editor-tabpanel')).toHaveFocus();
  });

  it('a newer action cancels the recovery', () => {
    switchAway();
    beginEditorIntent();
    act(() => jest.advanceTimersByTime(0));
    expect(document.body).toHaveFocus();
  });

  it('a control that took focus keeps it', () => {
    switchAway();
    const tab = screen.getByRole('tab', { name: /b\.ts/ });
    act(() => tab.focus());
    act(() => jest.advanceTimersByTime(0));
    expect(tab).toHaveFocus();
  });

  it('a pending close restore owns the recovery', () => {
    switchAway();
    // Closing the inactive tab schedules its own restore without taking a ticket.
    fireEvent.click(screen.getByRole('button', { name: 'Close a.ts' }));
    act(() => jest.advanceTimersByTime(0));
    expect(screen.getByRole('tab', { name: /b\.ts/ })).toHaveFocus();
  });
});

it("width pressure collapsing Files hands a focused popup's focus to the rail", () => {
  const width = jest.replaceProperty(window, 'innerWidth', 1440);
  const state = useIDEStore.getState();
  state.setPanelSize('left', 180);
  state.setPanelSize('right', 180);
  state.revealCenterPanel('golem');
  state.setScrollPosition(a, { scrollTop: 120 });
  render(
    <IDEShell
      header={() => <div />}
      sidebar={<div />}
      leftPanel={<div />}
      centerPanel={(visible) => <Editor filesVisible={visible} />}
      golemPanel={() => <div />}
      bottomPanel={<div />}
      rightPanel={<div />}
      statusBar={<div />}
    />
  );
  act(() => jest.advanceTimersByTime(32));
  const view = viewFor(a);
  expect(view.scrollDOM.scrollTop).toBe(120);
  const button = openRevert(view);
  act(() => button.focus());
  expect(button).toHaveFocus();
  width.replaceValue(1024);
  act(() => {
    window.dispatchEvent(new Event('resize'));
    jest.advanceTimersByTime(32);
  });
  expect(useIDEStore.getState().isFilesPanelCollapsed).toBe(false);
  expect(button).not.toBeInTheDocument();
  view.scrollDOM.scrollTop = 0;
  fireEvent.scroll(view.scrollDOM);
  act(() => jest.advanceTimersByTime(32));
  expect(document.querySelector('button[data-panel="files"]')).toHaveFocus();
  expect(useIDEStore.getState().scrollPositions).toEqual({ [a]: { scrollTop: 120 } });
});

it('popups opened while hidden are closed on show', async () => {
  render(<Editor />);
  const view = viewFor(a);
  activate(b);
  const source = jest.fn(() => ({ from: 0, options: [{ label: 'firstChoice' }] }));
  act(() => {
    view.dispatch({
      effects: completionCompartment.reconfigure(autocompletion({ override: [source] })),
    });
    startCompletion(view);
  });
  await act(async () => jest.advanceTimersByTimeAsync(100));
  expect(source).toHaveBeenCalled();
  expect(completionStatus(view.state)).toBe('active');
  expect(popupHost(a).querySelector('.cm-tooltip-autocomplete')).toBeInTheDocument();
  activate(a);
  await act(async () => jest.advanceTimersByTimeAsync(100));
  expect(completionStatus(view.state)).toBeNull();
  expect(popupHost(a).querySelector('.cm-tooltip-autocomplete')).toBeNull();
});
