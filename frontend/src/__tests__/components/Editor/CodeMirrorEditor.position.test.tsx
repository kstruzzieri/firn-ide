import { render, act, fireEvent } from '@testing-library/react';
import { EditorView } from '@codemirror/view';
import { CodeMirrorEditor } from '../../../components/Editor/CodeMirrorEditor';
import { useIDEStore } from '../../../stores/ideStore';
import { beginEditorIntent } from '../../../utils/editorIntent';

const id = '/a.ts';
const props = {
  fileId: id,
  filename: 'a.ts',
  content: Array.from({ length: 60 }, (_, i) => 'row ' + i).join('\r\n'),
};
const onScroll = jest.fn();
const mount = () => {
  const result = render(<CodeMirrorEditor {...props} shown onScrollChange={onScroll} />);
  const view = EditorView.findFromDOM(result.container.querySelector<HTMLElement>('.cm-editor')!)!;
  return {
    view,
    show: () => result.rerender(<CodeMirrorEditor {...props} shown onScrollChange={onScroll} />),
    hide: () =>
      result.rerender(<CodeMirrorEditor {...props} shown={false} onScrollChange={onScroll} />),
  };
};
const jump = (line: number) =>
  useIDEStore.getState().requestEditorNavigation(id, line, 1, beginEditorIntent());
const frame = () => act(() => jest.advanceTimersByTime(17));
beforeEach(() => {
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () => new DOMRect();
  jest.useFakeTimers();
  onScroll
    .mockReset()
    .mockImplementation((fileId: string, top: number) =>
      useIDEStore.getState().setScrollPosition(fileId, top)
    );
  useIDEStore.setState({
    scrollPositions: { [id]: 400 },
    cursorPositions: {},
    pendingEditorNavigation: null,
  });
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

it('places a saved cursor in normalized text and keeps the first selection', () => {
  useIDEStore.setState({ cursorPositions: { [id]: { line: 3, column: 2 } } });
  const { view } = mount();
  expect(view.state.selection.main.head).toBe(13);
  act(() => view.dispatch({ selection: { anchor: 13, head: 14 } }));
  act(() => useIDEStore.getState().setFileCursorPosition(id, { line: 3, column: 3 }));
  expect(view.state.selection.main.from).toBe(13);
  expect(view.state.selection.main.to).toBe(14);
});

it('corrects a clamped cursor once', () => {
  useIDEStore.setState({ cursorPositions: { [id]: { line: 99, column: 99 } } });
  const { view } = mount();
  expect(view.state.selection.main.head).toBe(view.state.doc.length);
  expect(useIDEStore.getState().cursorPositions[id]).toEqual({ line: 60, column: 7 });
});

it.each(['before mount', 'after mount'])('a jump %s cancels the saved scroll', (when) => {
  if (when === 'before mount') jump(50);
  const { view } = mount();
  const setter = jest.spyOn(view.scrollDOM, 'scrollTop', 'set');
  if (when === 'after mount') act(() => jump(50));
  frame();
  expect(setter).not.toHaveBeenCalledWith(400);
  expect(view.state.selection.main.head).toBe(view.state.doc.line(50).from);
});
it('replaces a retired saved scroll even when the jump emits no scroll event', () => {
  mount();
  act(() => jump(1));
  act(() => jest.advanceTimersByTime(200));
  expect(useIDEStore.getState().scrollPositions[id]).toBe(0);
});
it('an edit without a keydown retires the saved scroll', () => {
  const { view } = mount();
  act(() => view.dispatch({ changes: { from: 0, insert: 'paste' }, userEvent: 'input.paste' }));
  frame();
  expect(view.scrollDOM.scrollTop).toBe(0);
});
it('reports the latest changed offset once per frame only while shown', () => {
  const { view, hide } = mount();
  expect(onScroll).not.toHaveBeenCalled();
  frame();
  expect(view.scrollDOM.scrollTop).toBe(400);
  const scroll = (top: number) => {
    view.scrollDOM.scrollTop = top;
    fireEvent.scroll(view.scrollDOM);
  };
  scroll(10);
  scroll(20);
  scroll(30);
  expect(onScroll).not.toHaveBeenCalled();
  frame();
  expect(onScroll.mock.calls).toEqual([[id, 30]]);
  scroll(30);
  frame();
  scroll(40);
  hide();
  frame();
  scroll(0);
  frame();
  expect(onScroll.mock.calls).toEqual([[id, 30]]);
});

it('reports a scroll interrupted by a hide once the file is visible again', () => {
  const { view, hide, show } = mount();
  frame();
  view.scrollDOM.scrollTop = 40;
  fireEvent.scroll(view.scrollDOM);
  hide();
  frame();
  expect(onScroll).not.toHaveBeenCalled();
  show();
  frame();
  expect(useIDEStore.getState().scrollPositions[id]).toBe(40);
});

it('preserves a pending saved scroll when hidden before its first frame', () => {
  const { view, hide, show } = mount();
  hide();
  frame();
  expect(view.scrollDOM.scrollTop).toBe(0);
  expect(onScroll).not.toHaveBeenCalled();
  show();
  frame();
  expect(view.scrollDOM.scrollTop).toBe(400);
  expect(useIDEStore.getState().scrollPositions[id]).toBe(400);
});

it('a jump arriving before return supersedes a deferred saved scroll', () => {
  const { view, hide, show } = mount();
  const setter = jest.spyOn(view.scrollDOM, 'scrollTop', 'set');
  hide();
  frame();
  act(() => jump(50));
  show();
  frame();
  expect(setter).not.toHaveBeenCalledWith(400);
  expect(view.state.selection.main.head).toBe(view.state.doc.line(50).from);
});
