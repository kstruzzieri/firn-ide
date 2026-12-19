import { act, render } from '@testing-library/react';
import { EditorView } from '@codemirror/view';
import { undo } from '@codemirror/commands';
import { CodeMirrorEditor } from '../../../components/Editor/CodeMirrorEditor';
import { GitDiffView } from '../../../components/Editor/GitDiffView';
import { getDiffRequestRevision, type DiffSession } from '../../../stores/gitStore';

jest.mock('../../../utils/fileWrites', () => ({
  ...jest.requireActual('../../../utils/fileWrites'),
  queueWorkingTreeEdit: jest.fn(),
}));

const initial = 'aaa\nmiddle tex\nccc';
const reloaded = 'AAA\nmiddle text\nCCC';

function diff(content: string): DiffSession {
  return {
    path: 'a.txt',
    absPath: '/w/a.txt',
    context: 'unstaged',
    left: { label: 'Index', content: initial },
    right: { label: 'Working Tree', content },
    binary: false,
    truncated: false,
    hunks: [],
    worktreeEncoding: 'utf-8',
    worktreeLineEndings: 'lf',
    requestRevision: getDiffRequestRevision() + 1,
  };
}

it.each(['editor', 'working tree'])(
  'keeps selection and undo between reload edits in the %s',
  (pane) => {
    const component = (content: string) =>
      pane === 'editor' ? (
        <CodeMirrorEditor
          openFileIds={['/w/a.txt']}
          fileId="/w/a.txt"
          filename="a.txt"
          content={content}
        />
      ) : (
        <GitDiffView session={diff(content)} />
      );
    const { container, rerender } = render(component(initial));
    const dom = container.querySelector<HTMLElement>('.cm-content[contenteditable="true"]');
    const view = dom && EditorView.findFromDOM(dom);
    if (!view) throw new Error('Missing editable CodeMirror view');

    act(() => {
      view.dispatch({ changes: { from: 14, insert: 't' }, userEvent: 'input.type' });
      view.dispatch({ selection: { anchor: 6, head: 10 } });
    });
    rerender(component(reloaded));
    expect(view.state.doc.toString()).toBe(reloaded);
    const { from, to } = view.state.selection.main;
    expect(view.state.sliceDoc(from, to)).toBe('ddle');
    expect(view.state.selection.main.anchor).toBe(6);

    act(() => {
      view.dispatch({ ...view.state.replaceSelection('X'), userEvent: 'input.type' });
    });
    expect(view.state.doc.toString()).toBe('AAA\nmiX text\nCCC');
    act(() => {
      undo(view);
    });
    expect(view.state.doc.toString()).toBe(reloaded);
    act(() => {
      undo(view);
    });
    expect(view.state.doc.toString()).toBe('AAA\nmiddle tex\nCCC');
  }
);
