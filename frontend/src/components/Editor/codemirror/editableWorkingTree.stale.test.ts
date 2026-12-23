import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { history, undo } from '@codemirror/commands';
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
      extensions: [history(), workingTreeEditListener(session)],
    }),
  });
}

/** What a key does: its keydown, then the edit CodeMirror makes of it. */
function type(pane: EditorView, text: string) {
  pane.contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key: text, bubbles: true }));
  pane.dispatch({ ...pane.state.replaceSelection(text), userEvent: 'input.type' });
}

describe('editing in a pane behind the file', () => {
  it('shows and keeps what was saved since', () => {
    const pane = stalePane('abc\n', 'important new line\nabc\n');
    pane.dispatch({ selection: { anchor: 3 } });
    type(pane, 'x');
    expect(buffer()).toBe('important new line\nabcx\n');
    expect(pane.state.doc.toString()).toBe('important new line\nabcx\n');
    undo(pane);
    expect(buffer()).toBe('important new line\nabc\n');
  });

  it('writes what the pane shows when the same line changed', () => {
    const pane = stalePane('a + b + c', 'x + b + z');
    pane.dispatch({ selection: { anchor: 4, head: 5 } });
    type(pane, 'y');
    expect(buffer()).toBe(pane.state.doc.toString());
    expect(buffer()).toMatch(/^x/);
  });

  it('does not make an edit that no input came before', () => {
    const pane = stalePane('abc\n', 'new\nabc\n');
    pane.dispatch({ changes: { from: 0, to: 3 } });
    expect(buffer()).toBe('new\nabc\n');
    expect(pane.state.doc.toString()).toBe('new\nabc\n');
    expect(useIDEStore.getState().toast?.message).toMatch(/that edit was not made/);
  });

  it('keeps typing that waits for the disk when the file opens behind it', () => {
    useIDEStore.setState({ openFiles: [] });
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
