import { beginEditorIntent, filesRevealedSince, noteFilesReveal } from '../../utils/editorIntent';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { FilesCommandBar } from '../../components/layout/FilesCommandBar';
import { useIDEStore } from '../../stores/ideStore';
import type { EditorFile } from '../../stores/ideStore';
import { ensureEditorFileOpen } from '../../utils/editorNavigation';
import { ReadFile } from '../../wails/bindings';

jest.mock('../../wails/bindings', () => ({ ReadFile: jest.fn(), WriteFile: jest.fn() }));

const mockReadFile = ReadFile as jest.MockedFunction<typeof ReadFile>;

const file = (id: string, isModified = false): EditorFile => ({
  id,
  name: id,
  path: `/repo/${id}`,
  language: 'typescript',
  encoding: 'utf-8',
  lineEndings: 'lf',
  content: '',
  isModified,
});

beforeEach(() => useIDEStore.setState(useIDEStore.getInitialState()));

it('reports open and modified counts', () => {
  useIDEStore.setState({ openFiles: [file('a.ts'), file('b.ts', true), file('c.ts', true)] });
  render(<FilesCommandBar />);
  expect(screen.getByText('3 open · 2 modified')).toBeInTheDocument();
});

it('reports the empty state and collapses the Files panel', () => {
  render(<FilesCommandBar />);
  expect(screen.getByText('no files open')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Collapse Files panel' }));
  expect(useIDEStore.getState().isFilesPanelCollapsed).toBe(true);
});

// #772: the collapse is the user's newest action, so an open still reading
// behind it joins as a background tab and does not bring Files back.
// #772: the collapse also cancels a Files reveal a pending restore would replay.
it('records the collapse so a pending restore does not reopen Files', () => {
  const t = beginEditorIntent().ticket;
  noteFilesReveal();
  render(<FilesCommandBar />);
  fireEvent.click(screen.getByRole('button', { name: 'Collapse Files panel' }));
  expect(filesRevealedSince(t)).toBe(false);
});

it('keeps Files collapsed when an earlier open lands after the collapse', async () => {
  let answer!: (value: Awaited<ReturnType<typeof ReadFile>>) => void;
  mockReadFile.mockReturnValue(
    new Promise((resolve) => {
      answer = resolve;
    }) as ReturnType<typeof ReadFile>
  );
  render(<FilesCommandBar />);
  const opening = ensureEditorFileOpen('/repo/x.ts');
  await waitFor(() => expect(mockReadFile).toHaveBeenCalled());

  fireEvent.click(screen.getByRole('button', { name: 'Collapse Files panel' }));
  await act(async () => {
    answer({
      content: 'x',
      encoding: 'utf-8',
      lineEndings: 'LF',
      size: 1,
      isBinary: false,
    } as Awaited<ReturnType<typeof ReadFile>>);
    await opening;
  });

  const state = useIDEStore.getState();
  expect(state.isFilesPanelCollapsed).toBe(true);
  expect(state.openFiles.map((f) => f.id)).toEqual(['/repo/x.ts']);
  expect(state.activeFileId).toBeNull();
});
