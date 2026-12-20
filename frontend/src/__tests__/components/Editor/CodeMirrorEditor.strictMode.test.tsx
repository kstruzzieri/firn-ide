import { StrictMode } from 'react';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { EditorView } from '@codemirror/view';
import { beginEditorIntent } from '../../../utils/editorIntent';
import { Editor } from '../../../components/Editor';
import { useIDEStore, type EditorFile } from '../../../stores/ideStore';

jest.mock('../../../wails/bindings', () => ({
  OpenFolderDialog: jest.fn(),
  ListRecentWorkspaces: jest.fn().mockResolvedValue([]),
}));
jest.mock('../../../wails/runtime', () => ({ WindowSetTitle: jest.fn() }));
const a = '/w/a.ts';
const b = '/w/b.ts';
const file = (id: string) =>
  ({
    id,
    path: id,
    name: id.slice(3),
    content: 'a long row\n'.repeat(1000),
    isModified: false,
  }) as EditorFile;

function mount() {
  const { container } = render(
    <StrictMode>
      <Editor />
    </StrictMode>
  );
  return () =>
    EditorView.findFromDOM(
      container.querySelector<HTMLElement>('[data-shown="true"] .cm-editor')!
    )!;
}

beforeEach(() => {
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () => new DOMRect();
  jest.useFakeTimers({ doNotFake: ['queueMicrotask'] });
  useIDEStore.setState({
    workspace: { name: 'w', path: '/w' },
    openFiles: [file(a), file(b)],
    activeFileId: a,
    cursorPositions: {},
    scrollPositions: {},
    pendingEditorNavigation: null,
  });
});
afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
});

it('retries a first-visit jump on the surviving view', () => {
  useIDEStore.getState().requestEditorNavigation(a, 500, 1, beginEditorIntent());
  const view = mount()();
  expect(view.state.selection.main.head).toBe(view.state.doc.line(500).from);
  jest.spyOn(view, 'coordsAtPos').mockReturnValue(null);
  const dispatch = jest.spyOn(view, 'dispatch');
  const target = jest.spyOn(EditorView, 'scrollIntoView');
  act(() => jest.advanceTimersByTime(20));
  expect(target).toHaveBeenCalledWith(view.state.doc.line(500).from);
  expect(dispatch).toHaveBeenCalledWith({ effects: target.mock.results[0].value });
});
it('focuses the view created by the first click', () => {
  const shown = mount();
  fireEvent.click(screen.getByRole('tab', { name: /b\.ts/ }));
  expect(shown().contentDOM).toHaveFocus();
});
it('keeps the saved cursor and scroll through replay', () => {
  useIDEStore.setState({
    cursorPositions: { [a]: { line: 12, column: 4 } },
    scrollPositions: { [a]: { scrollTop: 300 } },
  });
  const view = mount()();
  act(() => jest.advanceTimersByTime(17));
  expect(view.state.selection.main.head).toBe(view.state.doc.line(12).from + 3);
  expect(view.scrollDOM.scrollTop).toBe(300);
});
it('leaves a single popup host after replay', async () => {
  mount();
  await act(async () => {
    await Promise.resolve();
  });
  expect(document.querySelectorAll('[data-editor-popups]')).toHaveLength(1);
});
