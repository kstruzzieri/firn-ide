import { EditorSelection, EditorState, type Extension, type Transaction } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { history, undo } from '@codemirror/commands';

import { reconcileDoc } from '../../../components/Editor/codemirror/reconcileDoc';

function makeView(doc: string, extensions: Extension[] = []): EditorView {
  return new EditorView({
    state: EditorState.create({ doc, extensions: [history(), ...extensions] }),
  });
}

function changesIn(tr: Transaction) {
  const changes: { from: number; to: number; insert: string }[] = [];
  tr.changes.iterChanges((from, to, _fromB, _toB, insert) => {
    changes.push({ from, to, insert: insert.toString() });
  });
  return changes;
}

describe('reconcileDoc', () => {
  it.each([
    ['', 'abc'],
    ['abc', ''],
    ['', '\n'],
    ['\n', ''],
    ['x', 'x\n'],
    ['x\n', 'x'],
    ['x', 'x\ny'],
    ['x\n', 'x\ny\n'],
    ['a\nb', 'a\n\nb'],
    ['one\ntwo', 'ONE\r\ntwo\r\n'],
    ['one\ntwo', 'ONE\rtwo\r'],
    ['😀\nx\ny\nz\nend', '😇🥝\nx\n字\nz\nlast\n'],
  ])('reconstructs %j → %j exactly', (before, after) => {
    const view = makeView(before);
    reconcileDoc(view, after);
    expect(view.state.doc.toString()).toBe(after.replace(/\r\n?/g, '\n'));
    view.destroy();
  });

  it('trims both ends of each change in one transaction and maps UTF-16 offsets', () => {
    const view = makeView('😀abc\nkeep\ndef');
    const update = jest.spyOn(view, 'update');
    reconcileDoc(view, '😀aXXc\nkeep\ndYf');
    expect(update).toHaveBeenCalledTimes(1);
    const [transactions] = update.mock.calls[0];
    expect(transactions).toHaveLength(1);
    expect(changesIn(transactions[0])).toEqual([
      { from: 3, to: 4, insert: 'XX' },
      { from: 12, to: 13, insert: 'Y' },
    ]);
    view.destroy();
  });

  it('does not split UTF-16 surrogate pairs when trimming hunk boundaries', () => {
    // Shared high surrogate (\uD83D): 😀 (\uD83D\uDE00) -> 😇 (\uD83D\uDE07).
    const view = makeView('x');
    view.dispatch({ changes: { from: 1, insert: '😀' }, userEvent: 'input.type' });
    const update = jest.spyOn(view, 'update');
    reconcileDoc(view, 'x😇');
    expect(changesIn(update.mock.calls[0][0][0])).toEqual([{ from: 1, to: 3, insert: '😇' }]);
    undo(view);
    expect(view.state.doc.toString()).toBe('x😇');
    view.destroy();

    // Shared low surrogate (\uDC00): \uD83D\uDC00 -> \uD83E\uDC00.
    const view2 = makeView('\uD83D\uDC00');
    const update2 = jest.spyOn(view2, 'update');
    reconcileDoc(view2, '\uD83E\uDC00');
    expect(changesIn(update2.mock.calls[0][0][0])).toEqual([
      { from: 0, to: 2, insert: '\uD83E\uDC00' },
    ]);
    expect(view2.state.doc.toString()).toBe('\uD83E\uDC00');
    view2.destroy();
  });

  it('preserves selection and undo beside a change on the same line', () => {
    const view = makeView('alpha beta');
    view.dispatch({ changes: { from: 5, insert: '!' }, userEvent: 'input.type' });
    view.dispatch({ selection: { anchor: 10, head: 7 } });
    reconcileDoc(view, 'alpha! Xbeta');
    expect(view.state.selection.main).toMatchObject({ anchor: 11, head: 8 });
    undo(view);
    expect(view.state.doc.toString()).toBe('alpha Xbeta');
    view.destroy();
  });

  it('keeps all ranges usable when a small trace budget forces a coarse rewrite', () => {
    // Two 200-line rewrites fit the default depth and byte limits. Only
    // the injected budget should force the unchanged middle into the edit.
    const lines = (prefix: string) =>
      Array.from({ length: 5000 }, (_, i) => (i < 200 || i >= 4800 ? prefix : 'keep') + i).join(
        '\n'
      );
    const view = makeView(lines('before'), [EditorState.allowMultipleSelections.of(true)]);
    view.dispatch({
      selection: EditorSelection.create(
        [
          EditorSelection.range(1, 4),
          EditorSelection.range(3012, 3009),
          EditorSelection.cursor(6000),
        ],
        1
      ),
    });
    const update = jest.spyOn(view, 'update');
    const after = lines('after');
    reconcileDoc(view, after, 64);
    expect(changesIn(update.mock.calls[0][0][0])).toHaveLength(1);
    expect(view.state.doc.toString()).toBe(after);
    for (const { from, to } of view.state.selection.ranges) {
      expect(from).toBeGreaterThanOrEqual(0);
      expect(from).toBeLessThanOrEqual(to);
      expect(to).toBeLessThanOrEqual(after.length);
    }
    view.dispatch(view.state.replaceSelection('!'));
    view.destroy();
  });

  it('is a no-op when content already matches', () => {
    const view = makeView('hello');
    reconcileDoc(view, 'hello');
    expect(view.state.doc.toString()).toBe('hello');
  });

  it('updates the document to the new content', () => {
    const view = makeView('hello world');
    reconcileDoc(view, 'hello brave world');
    expect(view.state.doc.toString()).toBe('hello brave world');
  });

  it('applies a minimal splice (preserves the common prefix/suffix region)', () => {
    // Only the middle differs; from/to should bound just the changed region.
    let changedFrom = -1;
    let changedTo = -1;
    const view = makeView('abcXYZdef', [
      EditorState.transactionFilter.of((tr) => {
        tr.changes.iterChanges((fromA, toA) => {
          changedFrom = fromA;
          changedTo = toA;
        });
        return tr;
      }),
    ]);
    reconcileDoc(view, 'abc123def');
    expect(changedFrom).toBe(3);
    expect(changedTo).toBe(6);
  });

  it('does not add the external change to undo history', () => {
    const view = makeView('original');
    reconcileDoc(view, 'reloaded from disk');
    // No prior user edit + non-undoable reconcile => nothing to undo.
    const didUndo = undo(view);
    expect(didUndo).toBe(false);
    expect(view.state.doc.toString()).toBe('reloaded from disk');
  });

  // The document keeps line breaks as \n (#766): a file saved with other line
  // endings is the same document, and only lines that really changed are spliced.
  it.each(['\r\n', '\r'])('reads %j line endings as the line breaks they are', (eol) => {
    const view = makeView('one\ntwo\nthree');
    const update = jest.spyOn(view, 'update');

    reconcileDoc(view, ['one', 'two', 'three'].join(eol));
    expect(update).not.toHaveBeenCalled();

    reconcileDoc(view, ['one', 'TWO', 'three'].join(eol));
    expect(changesIn(update.mock.calls[0][0][0])).toEqual([{ from: 4, to: 7, insert: 'TWO' }]);
    expect(view.state.doc.toString()).toBe('one\nTWO\nthree');
  });
});
