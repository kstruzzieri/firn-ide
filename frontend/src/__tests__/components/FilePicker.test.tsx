import type { workspace } from '../../wails/bindings';
import { useState } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { FilePicker } from '../../components/CommandPalette';
import { useIDEStore } from '../../stores/ideStore';
import { matchFiles } from '../../utils/fileMatches';

const mockList = jest.fn();
const mockCancel = jest.fn().mockResolvedValue(undefined);
const mockRead = jest.fn();
const mockEvents = new Map<string, (event: unknown) => void>();

jest.mock('../../wails/bindings', () => ({
  ListWorkspaceFiles: (...args: unknown[]) => mockList(...args),
  CancelSearch: (...args: unknown[]) => mockCancel(...args),
  ReadFile: (...args: unknown[]) => mockRead(...args),
}));
jest.mock('../../wails/runtime', () => ({
  EventsOn(name: string, callback: (event: unknown) => void) {
    mockEvents.set(name, callback);
    return () => mockEvents.delete(name);
  },
}));

function Harness() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button onClick={() => setOpen(true)}>Open</button>
      <FilePicker open={open} onClose={() => setOpen(false)} />
    </>
  );
}

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
});

beforeEach(() => {
  mockList.mockReset();
  mockRead.mockReset();
  mockCancel.mockClear();
  useIDEStore.setState(useIDEStore.getInitialState());
  useIDEStore.setState({ workspace: { name: 'app', path: '/app' }, showHiddenFolders: false });
  render(<Harness />);
});

const launch = () => {
  const button = screen.getByRole('button', { name: 'Open' });
  button.focus();
  fireEvent.click(button);
  return screen.getByRole('combobox');
};
const press = (key: string) => fireEvent.keyDown(screen.getByRole('combobox'), { key });
const emit = (name: string, data: unknown) => act(() => mockEvents.get(name)!(data));

test('one bounded page, recent visible paths first, arrow selection and Escape return', async () => {
  const paths = Array.from({ length: 5000 }, (_, i) => `src/file${i}.ts`);
  mockList.mockResolvedValue(paths);
  act(() => {
    for (const id of [
      '/app/src/file701.ts',
      '/other/file.ts',
      '/app/ignored',
      '/app/src/file510.ts',
    ]) {
      useIDEStore.getState().setActiveFile(id);
    }
  });
  expect(mockList).not.toHaveBeenCalled();
  const input = launch();
  await screen.findByText(paths[510]);
  expect(screen.getAllByRole('option')).toHaveLength(50);
  expect(screen.getByRole('status')).toHaveTextContent('Showing 50 of 5000 files · src/file510.ts');
  press('ArrowDown');
  expect(input).toHaveFocus();
  expect(input).toHaveAttribute(
    'aria-activedescendant',
    screen.getByText(paths[701]).parentElement!.id
  );
  expect(screen.getByRole('status')).toHaveTextContent(paths[701]);
  fireEvent.change(input, { target: { value: 'FILE4999' } });
  expect(screen.getByRole('status')).toHaveTextContent('1 file · src/file4999.ts');
  fireEvent.change(input, { target: { value: 'bad' } });
  expect(input).not.toHaveAttribute('aria-activedescendant');
  expect(screen.getByRole('status')).toHaveTextContent('No files found');
  press('Escape');
  expect(screen.getByRole('button')).toHaveFocus();
  expect(launch()).toHaveValue('');
  expect(mockList).toHaveBeenCalledTimes(1);
});

test('ranks file names and paths without dropping late matches', () => {
  const paths = [...Array(500).keys()]
    .map((i) => `g/r/t/s/${i}`)
    .concat('src/greet.ts', 'x/grts', 'grts');
  expect(matchFiles(paths, 'grts', []).files.slice(0, 3)).toEqual([
    'grts',
    'x/grts',
    'src/greet.ts',
  ]);
  expect(matchFiles(paths, 'src/grts', []).files).toEqual(['src/greet.ts']);
});

test('invalidates on watcher changes and git recovery without walking while closed', async () => {
  mockList
    .mockResolvedValueOnce(['a'])
    .mockResolvedValueOnce(['b'])
    .mockResolvedValueOnce(['tracked']);
  launch();
  await screen.findByText('a');
  press('Escape');
  emit('file:changed', { type: 'created', path: '/app-other/unrelated' });
  launch();
  expect(mockList).toHaveBeenCalledTimes(1);
  press('Escape');
  emit('file:changed', { type: 'created', path: '/app/a' });
  emit('file:changed', { type: 'renamed', oldPath: '/app/a', path: '/app/b' });
  emit('file:changed', { type: 'deleted', path: '/app/c' });
  expect(mockList).toHaveBeenCalledTimes(1);
  launch();
  await screen.findByText('b');
  emit('filetree:stale', ['/app']);
  expect(screen.queryByRole('option')).toBeNull();
  emit('file:changed', { type: 'modified', path: '/app/.ignore' });
  await screen.findByText('tracked');
  expect(mockList).toHaveBeenCalledTimes(3);
});

test('cancels and rejects late results across A-B-A, visibility changes, Escape and workspace close', async () => {
  const resolve: ((files: string[]) => void)[] = [];
  mockList.mockImplementation(() => new Promise((done) => resolve.push(done)));
  launch();
  const change = (path: string | null) =>
    act(() => useIDEStore.getState().setWorkspace(path ? { path, name: 'project' } : null));
  change('/other');
  change('/app');
  act(() => {
    useIDEStore.setState({ showHiddenFolders: true });
  });
  expect(mockList.mock.calls.map((call) => call.slice(1))).toEqual([
    ['/app', '', false],
    ['/other', '', false],
    ['/app', '', false],
    ['/app', '', true],
  ]);
  press('Escape');
  expect(mockCancel.mock.calls.flat()).toEqual(mockList.mock.calls.map(([id]) => id));
  launch();
  await act(async () => {
    resolve[4](['.visible/a']);
    resolve.slice(0, 4).forEach((done) => done(['stale']));
  });
  expect(screen.getByRole('option')).toHaveTextContent('.visible/a');
  change(null);
  expect(screen.queryByRole('option')).toBeNull();
  expect(screen.getByRole('status')).toHaveTextContent('Open a folder');
  expect(mockList).toHaveBeenCalledTimes(5);
});

test('distinguishes error, retry and empty listing', async () => {
  mockList.mockRejectedValueOnce(new Error('ripgrep is missing')).mockResolvedValueOnce([]);
  launch();
  await screen.findByText(/ripgrep is missing/);
  press('Escape');
  launch();
  expect(screen.getByRole('status')).toHaveTextContent('Listing files');
  await screen.findByText('No files in this workspace');
});

test('uses the binary-file guard and drops a file read overtaken by a workspace switch', async () => {
  mockList.mockResolvedValue(['bin']);
  mockRead.mockResolvedValueOnce({ isBinary: true });
  launch();
  fireEvent.click(await screen.findByRole('option'));
  await waitFor(() =>
    expect(useIDEStore.getState().toast?.message).toContain('Cannot open binary file')
  );
  expect(useIDEStore.getState().openFiles).toHaveLength(0);
  let finish!: (file: unknown) => void;
  mockRead.mockImplementationOnce(
    () =>
      new Promise((done) => {
        finish = done;
      })
  );
  launch();
  press('Enter');
  await waitFor(() => expect(mockRead).toHaveBeenCalledTimes(2));
  act(() => useIDEStore.getState().setWorkspace({ path: '/new', name: 'new' }));
  await act(async () => finish({ content: 'old', isBinary: false }));
  expect(useIDEStore.getState().openFiles).toHaveLength(0);
});

test('switching focused workspaces rejects the previous scope and opens relative to the new one', async () => {
  const defs = ['front', 'back'].map((id) => ({
    id,
    relDir: id,
    type: 'go' as workspace.WorkspaceType,
    accent: 'go',
    name: id,
  }));
  act(() => {
    useIDEStore.setState({ workspaces: defs, activeWorkspaceId: 'front' });
  });
  let finish!: (paths: string[]) => void;
  mockList
    .mockImplementationOnce(
      () =>
        new Promise((done) => {
          finish = done;
        })
    )
    .mockResolvedValueOnce(['b.txt']);
  mockRead.mockResolvedValueOnce({ content: 'new', isBinary: false });
  launch();
  expect(mockList).toHaveBeenCalledWith(expect.any(String), '/app', 'front', false);
  act(() => useIDEStore.getState().setActiveWorkspace('back'));
  await screen.findByText('b.txt');
  await act(async () => finish(['a.txt']));
  expect(screen.getByRole('option')).toHaveTextContent('b.txt');
  press('Enter');
  await waitFor(() => expect(mockRead).toHaveBeenCalledWith('/app/back/b.txt'));
});

test('a visibility round trip in one render cannot publish the first walk', async () => {
  let finish!: (paths: string[]) => void;
  mockList
    .mockImplementationOnce(
      () =>
        new Promise((done) => {
          finish = done;
        })
    )
    .mockResolvedValueOnce(['current']);
  const input = launch();
  act(() => {
    useIDEStore.setState({ showHiddenFolders: true });
    useIDEStore.setState({ showHiddenFolders: false });
  });
  await act(async () => finish(['stale']));
  expect(screen.getByRole('option')).toHaveTextContent('current');
  expect(input).toHaveAttribute('autocorrect', 'off');
  expect(input).toHaveAttribute('spellcheck', 'false');
});

test('assigns distinct whitespace-free option ids as filtering changes the top match', async () => {
  mockList.mockResolvedValue(['apple.txt', 'src/my greet.ts']);
  const input = launch();
  await screen.findByText('apple.txt');
  const firstId = input.getAttribute('aria-activedescendant');
  expect(firstId).toBeTruthy();

  fireEvent.change(input, { target: { value: 'greet' } });
  const secondId = input.getAttribute('aria-activedescendant');
  expect(secondId).toBeTruthy();
  expect(secondId).not.toBe(firstId);
  expect(secondId).not.toMatch(/\s/);
  expect(document.getElementById(secondId!)).toHaveTextContent('src/my greet.ts');
});

test('retains the currently active file in recent when focusing its workspace', async () => {
  const defs = ['front', 'back'].map((id) => ({
    id,
    relDir: id,
    type: 'go' as workspace.WorkspaceType,
    accent: 'go',
    name: id,
  }));
  act(() => {
    useIDEStore.setState({
      workspaces: defs,
      activeWorkspaceId: 'project',
      activeFileId: '/app/front/z.ts',
    });
  });
  mockList.mockResolvedValue(['a.ts', 'z.ts']);
  act(() => useIDEStore.getState().setActiveWorkspace('front'));
  launch();
  await screen.findByText('z.ts');
  expect(screen.getAllByRole('option')[0]).toHaveTextContent('z.ts');
});
