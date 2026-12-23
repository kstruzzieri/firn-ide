import { EditorState } from '@codemirror/state';
import { EditorView, keymap } from '@codemirror/view';
import { defaultKeymap, history, undo } from '@codemirror/commands';
import { workingTreeEditListener } from './editableWorkingTree';
import type { DiffSession } from '../../../stores/gitStore';
import { useIDEStore } from '../../../stores/ideStore';

jest.mock('../../../wails/bindings', () => ({ WriteFile: jest.fn() }));

const path = '/repo/src/a.ts';
const session = {
  path: 'src/a.ts',
  absPath: path,
  context: 'unstaged',
  worktreeEncoding: 'utf-8',
  worktreeLineEndings: 'lf',
} as DiffSession;

const buffer = () => useIDEStore.getState().openFiles[0].content;

/** The diff pane on shown, while the file's open buffer already holds newer. */
function stalePane(shown: string, newer: string) {
  useIDEStore.setState({
    openFiles: [{ id: path, name: 'a.ts', path, encoding: 'utf-8', content: newer }] as never,
  });
  return new EditorView({
    parent: document.body,
    state: EditorState.create({
      doc: shown,
      // The bindings come first, as in the diff.
      extensions: [keymap.of(defaultKeymap), history(), workingTreeEditListener(session)],
    }),
  });
}

/** What a key does: its keydown, then the edit, unless the keydown was taken. */
function press(pane: EditorView, key: string, edit: () => void) {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
  if (pane.contentDOM.dispatchEvent(event)) edit();
}
const type = (pane: EditorView, text: string) =>
  press(pane, text, () =>
    pane.dispatch({ ...pane.state.replaceSelection(text), userEvent: 'input.type' })
  );

describe('editing in a pane behind the file', () => {
  it('first shows what was saved since, and then edits that', () => {
    const pane = stalePane('abc\n', 'important new line\nabc\n');
    pane.dispatch({ selection: { anchor: 3 } });
    type(pane, 'x');
    expect(pane.state.doc.toString()).toBe('important new line\nabc\n');
    expect(buffer()).toBe('important new line\nabc\n');
    expect(useIDEStore.getState().toast?.message).toMatch(/up to date now; make that edit again/);
    type(pane, 'x');
    expect(buffer()).toBe('important new line\nabcx\n');
    undo(pane);
    expect(buffer()).toBe('important new line\nabc\n');
  });

  it('does not edit elsewhere when the selection is lost', () => {
    const pane = stalePane('f(100,200,300,400)\n', 'f(100, 200, 300, 400)\n');
    pane.dispatch({ selection: { anchor: 10, head: 13 } });
    press(pane, 'Meta', () => {});
    expect(pane.state.selection.main.empty).toBe(false);
    press(pane, 'x', () => pane.dispatch({ changes: { from: 0, to: pane.state.doc.length } }));
    expect(buffer()).toBe('f(100, 200, 300, 400)\n');
  });

  it('comes before the key bindings, so a refused key leaves nothing to undo', () => {
    const pane = stalePane('a();\nsubmit();\n', 'b();\nsubmit();\n');
    pane.dispatch({ selection: { anchor: 5, head: 15 } });
    press(pane, 'Delete', () => {});
    undo(pane);
    expect(buffer()).toBe('b();\nsubmit();\n');
    expect(pane.state.doc.toString()).toBe('b();\nsubmit();\n');
  });

  it('does not make an edit that no input came before', () => {
    const pane = stalePane('abc\n', 'new\nabc\n');
    pane.dispatch({ changes: { from: 0, to: 3 } });
    expect(buffer()).toBe('new\nabc\n');
    expect(pane.state.doc.toString()).toBe('new\nabc\n');
  });

  it('keeps typing that waits for the disk when the file opens behind it', () => {
    const pane = stalePane('abc', 'abc');
    useIDEStore.setState({ openFiles: [] });
    pane.dispatch({ selection: { anchor: 3 } });
    type(pane, 'Y'); // queued for the disk
    useIDEStore.setState({
      openFiles: [{ id: path, name: 'a.ts', path, encoding: 'utf-8', content: 'abc' }] as never,
    });
    type(pane, 'Z');
    expect(buffer()).toBe('abcYZ');
  });

  it('is not confused by the line endings of the buffer', () => {
    const pane = stalePane('a\nb\n', 'a\r\nb\r\n');
    pane.dispatch({ selection: { anchor: 1 } });
    type(pane, 'x');
    expect(buffer()).toBe('ax\nb\n');
  });
});
