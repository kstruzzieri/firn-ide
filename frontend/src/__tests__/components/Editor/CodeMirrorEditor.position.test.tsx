import { render, act, fireEvent } from '@testing-library/react';
import { EditorView } from '@codemirror/view';
import { EditorSelection, type SelectionRange } from '@codemirror/state';

type ScrollOptions = Parameters<Parameters<typeof EditorView.scrollHandler.of>[0]>[2];
import { CodeMirrorEditor } from '../../../components/Editor/CodeMirrorEditor';
import { useIDEStore, type EditorScrollPlace } from '../../../stores/ideStore';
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
    rerender: (next: { content: string; shown: boolean }) =>
      result.rerender(<CodeMirrorEditor {...props} {...next} onScrollChange={onScroll} />),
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
    .mockImplementation((fileId: string, place: EditorScrollPlace) =>
      useIDEStore.getState().setScrollPosition(fileId, place)
    );
  useIDEStore.setState({
    scrollPositions: { [id]: { scrollTop: 400 } },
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
  expect(useIDEStore.getState().scrollPositions[id]).toEqual({ scrollTop: 0, scrollLeft: 0 });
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
  expect(onScroll.mock.calls).toEqual([[id, { scrollTop: 30, scrollLeft: 0 }]]);
  scroll(30);
  frame();
  scroll(40);
  hide();
  frame();
  scroll(0);
  frame();
  expect(onScroll.mock.calls).toEqual([[id, { scrollTop: 30, scrollLeft: 0 }]]);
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
  expect(useIDEStore.getState().scrollPositions[id]).toEqual({ scrollTop: 40, scrollLeft: 0 });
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
  expect(useIDEStore.getState().scrollPositions[id]).toEqual({ scrollTop: 400 });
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

describe('a place saved by its first visible character (#772)', () => {
  beforeEach(() => {
    useIDEStore.setState({
      scrollPositions: { [id]: { scrollTop: 400, topLine: 40, topColumn: 3, scrollLeft: 120 } },
    });
  });
  const pins = () => jest.spyOn(EditorView, 'scrollIntoView');
  const heads = (spy: jest.SpyInstance) =>
    spy.mock.calls.map(([target]) => (typeof target === 'number' ? target : target.head));

  it.each(['before mount', 'after mount'])('a jump %s takes priority', (when) => {
    const pin = pins();
    if (when === 'before mount') jump(50);
    const { view } = mount();
    if (when === 'after mount') act(() => jump(50));
    frame();
    frame();
    expect(heads(pin)).not.toContain(view.state.doc.line(40).from + 2);
    expect(view.scrollDOM.scrollLeft).toBe(0);
    expect(view.state.selection.main.head).toBe(view.state.doc.line(50).from);
  });

  it('waits until the file is shown', () => {
    const pin = pins();
    const { view, hide, show } = mount();
    hide();
    frame();
    frame();
    expect(pin).not.toHaveBeenCalled();
    show();
    frame();
    frame();
    expect(heads(pin)).toEqual([view.state.doc.line(40).from + 2]);
    expect(view.scrollDOM.scrollLeft).toBe(120);
  });

  it('the scroll that places the character does not cancel the sideways offset', () => {
    const pin = pins();
    const { view } = mount();
    frame();
    expect(pin).toHaveBeenCalledTimes(1);
    fireEvent.scroll(view.scrollDOM);
    frame();
    expect(view.scrollDOM.scrollLeft).toBe(120);
    expect(onScroll).toHaveBeenCalledWith(id, { scrollTop: 0, scrollLeft: 120 });
  });

  // The pixels are only kept for older builds; the character decides.
  it.each([
    ['a later line', { scrollTop: 0, topLine: 40, topColumn: 1 }, 40, 1],
    ['a later column of the first line', { scrollTop: 0, topLine: 1, topColumn: 4 }, 1, 4],
  ])('restores %s even when its pixels read 0', (_name, place, line, column) => {
    useIDEStore.setState({ scrollPositions: { [id]: place } });
    const pin = pins();
    const { view } = mount();
    frame();
    expect(heads(pin)).toEqual([view.state.doc.line(line).from + column - 1]);
  });

  it('leaves the very start of the file alone', () => {
    useIDEStore.setState({
      scrollPositions: { [id]: { scrollTop: 3, topLine: 1, topColumn: 1, scrollLeft: 0 } },
    });
    const pin = pins();
    const { view } = mount();
    const setter = jest.spyOn(view.scrollDOM, 'scrollTop', 'set');
    frame();
    frame();
    expect(pin).not.toHaveBeenCalled();
    expect(setter).not.toHaveBeenCalled();
  });

  it('restores a sideways offset at the very first line', () => {
    useIDEStore.setState({
      scrollPositions: { [id]: { scrollTop: 0, topLine: 1, topColumn: 1, scrollLeft: 120 } },
    });
    const { view } = mount();
    frame();
    frame();
    expect(view.scrollDOM.scrollLeft).toBe(120);
  });

  // CodeMirror keeps a scroll target until its next measure, and a scroll
  // event measures at once: the pin must not undo the user's own scroll.
  it('a wheel before CodeMirror places the character cancels the pin', () => {
    const pin = pins();
    const { view } = mount();
    frame();
    const [range, options] = pin.mock.calls[0] as unknown as [SelectionRange, ScrollOptions];
    const handlers = view.state.facet(EditorView.scrollHandler);
    const claimed = () => handlers.some((handle) => handle(view, range, options));
    fireEvent.wheel(view.scrollDOM);
    expect(claimed()).toBe(true);
    // Only that one pin: a later scroll to the same character goes ahead.
    expect(claimed()).toBe(false);
  });

  it('an edit above the pending pin does not let it slip past the cancel', () => {
    const pin = pins();
    const { view } = mount();
    frame();
    const [range, options] = pin.mock.calls[0] as unknown as [SelectionRange, ScrollOptions];
    const handlers = view.state.facet(EditorView.scrollHandler);
    fireEvent.wheel(view.scrollDOM);
    // CodeMirror maps its queued target through the edit.
    let mapped = range;
    act(() => {
      const tr = view.state.update({ changes: { from: 0, insert: '  ' } });
      mapped = range.map(tr.changes);
      view.dispatch(tr);
    });
    expect(handlers.some((handle) => handle(view, mapped, options))).toBe(true);
  });

  it('a pin left queued while the file was hidden never fires on return', () => {
    const pin = pins();
    const { view, hide, show } = mount();
    frame();
    const [range, options] = pin.mock.calls[0] as unknown as [SelectionRange, ScrollOptions];
    hide();
    show();
    const handlers = view.state.facet(EditorView.scrollHandler);
    // CodeMirror measures on return before the restore pins again.
    expect(handlers.some((handle) => handle(view, range, options))).toBe(true);
    frame();
    frame();
    expect(pin).toHaveBeenCalledTimes(2);
    expect(handlers.some((handle) => handle(view, range, options))).toBe(false);
    expect(view.scrollDOM.scrollLeft).toBe(120);
  });

  it('a pin follows separate edits in one update the way CodeMirror maps its target', () => {
    useIDEStore.setState({ scrollPositions: { [id]: { scrollTop: 0, topLine: 1, topColumn: 2 } } });
    const pin = pins();
    const { view } = mount();
    frame();
    const [range, options] = pin.mock.calls[0] as unknown as [SelectionRange, ScrollOptions];
    fireEvent.wheel(view.scrollDOM);
    const first = view.state.update({ changes: { from: 0, insert: 'XY' } });
    const second = first.state.update({ changes: { from: 1, to: 4 } });
    // Mapped one transaction after the other, as CodeMirror does: 1, not 0.
    const mapped = range.map(first.changes).map(second.changes);
    expect(mapped.head).toBe(1);
    act(() => view.update([first, second]));
    const handlers = view.state.facet(EditorView.scrollHandler);
    expect(handlers.some((handle) => handle(view, mapped, options))).toBe(true);
  });

  it('a pin that CodeMirror replaced is forgotten', () => {
    const pin = pins();
    const { view } = mount();
    frame();
    const [range, options] = pin.mock.calls[0] as unknown as [SelectionRange, ScrollOptions];
    const handlers = view.state.facet(EditorView.scrollHandler);
    // CodeMirror applies whatever replaced the pin, for example a jump.
    const other = EditorSelection.cursor(0);
    expect(handlers.some((handle) => handle(view, other, { ...options, y: 'nearest' }))).toBe(
      false
    );
    fireEvent.wheel(view.scrollDOM);
    expect(handlers.some((handle) => handle(view, range, options))).toBe(false);
  });

  it('a restore waiting for its file follows a change on disk made while it was hidden', () => {
    const pin = pins();
    const { view, hide, rerender } = mount();
    hide();
    // A reload reaches a hidden file through its content, not as an edit of the user's.
    rerender({ content: 'new\r\n'.repeat(5) + props.content, shown: false });
    expect(useIDEStore.getState().scrollPositions[id]).toMatchObject({
      topLine: 45,
      topColumn: 3,
    });
    rerender({ content: 'new\r\n'.repeat(5) + props.content, shown: true });
    frame();
    expect(heads(pin)).toEqual([view.state.doc.line(45).from + 2]);
  });

  it('a change on disk before the restore runs moves the character it pins', () => {
    const pin = pins();
    const { view, rerender } = mount();
    rerender({ content: 'new\r\n'.repeat(5) + props.content, shown: true });
    frame();
    expect(heads(pin)).toEqual([view.state.doc.line(45).from + 2]);
  });

  it('a key press before the sideways offset lands keeps the user in charge', () => {
    const { view } = mount();
    frame();
    fireEvent.keyDown(view.scrollDOM, { key: 'PageDown' });
    frame();
    expect(view.scrollDOM.scrollLeft).toBe(0);
  });
});
