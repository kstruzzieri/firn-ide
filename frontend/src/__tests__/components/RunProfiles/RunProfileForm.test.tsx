import { StrictMode } from 'react';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { RunProfileForm } from '../../../components/RunProfiles/RunProfileForm';
import { useIDEStore } from '../../../stores/ideStore';
import { SaveRunProfile, DeleteRunProfile, OpenFolderDialog } from '../../../wails/bindings';
import type { RunProfile } from '../../../types/runProfile';
import type { workspace } from '../../../wails/bindings';
import { expectIdentifierInput } from '../../helpers/identifierInput';

const mockMoveRunProfile = jest.fn();
jest.mock('../../../wails/bindings', () => ({
  MoveRunProfile: (...args: unknown[]) => mockMoveRunProfile(...args),
  SaveRunProfile: jest.fn(),
  DeleteRunProfile: jest.fn(),
  OpenFolderDialog: jest.fn(),
}));

const defs = [
  { id: 'project', name: 'Project', relDir: '', type: 'project', accent: 'project' },
  { id: 'frontend', name: 'Frontend', relDir: 'frontend', type: 'frontend', accent: 'frontend' },
] as workspace.WorkspaceDef[];

const detected: RunProfile = {
  id: 'detected:frontend:dev',
  name: 'npm run dev',
  type: 'single',
  source: 'detected',
  command: 'npm run dev',
  workspaceId: 'frontend',
  workspaceName: 'Frontend',
  workspaceRelDir: 'frontend',
  tags: ['dev'],
};

const rootDetected: RunProfile = {
  id: 'detected:root:go-test',
  name: 'go test',
  type: 'single',
  source: 'detected',
  command: 'go test ./...',
  workspaceId: 'root:go',
  workspaceName: 'Go',
  workspaceRelDir: '',
  tags: ['test'],
};

function seedStore() {
  useIDEStore.setState({
    workspace: { name: 'repo', path: '/repo' },
    workspaces: defs,
    activeWorkspaceId: 'frontend',
    runProfiles: [detected, rootDetected],
  } as Partial<ReturnType<typeof useIDEStore.getState>> as never);
}

beforeEach(() => {
  jest.resetAllMocks();
  seedStore();
  useIDEStore.getState().closeRunProfileForm();
});

it('keeps preview-tag text independent of the workspace accent', () => {
  const css = readFileSync(
    resolve(__dirname, '../../../components/RunProfiles/RunProfileForm.module.css'),
    'utf8'
  );
  expect(css).toMatch(/\.tag\s*\{[^}]*color:\s*var\(--text-primary\)/s);
  expect(css).not.toMatch(/\.tag\s*\{[^}]*color:\s*var\(--accent\)/s);
});

it('keeps command, paths and env vars exactly as typed (#642)', () => {
  render(<RunProfileForm state={{ mode: 'create' }} />);
  fireEvent.click(screen.getByRole('button', { name: /add variable/i }));
  for (const label of ['Command', 'Working directory', 'Env key 1', 'Env value 1', 'Env file']) {
    expectIdentifierInput(screen.getByLabelText(label));
  }
});

it('disables Save until name and command are present', () => {
  render(<RunProfileForm state={{ mode: 'create' }} />);
  const save = screen.getByRole('button', { name: /save/i });
  expect(save).toBeDisabled();
  fireEvent.change(screen.getByLabelText(/^name/i), { target: { value: 'My Dev' } });
  fireEvent.change(screen.getByLabelText(/^command/i), { target: { value: 'npm run dev' } });
  expect(save).toBeEnabled();
});

it('does not submit an enclosing form when Cancel is clicked', () => {
  const onSubmit = jest.fn((event: React.FormEvent) => event.preventDefault());
  render(
    <form onSubmit={onSubmit}>
      <RunProfileForm state={{ mode: 'create' }} />
    </form>
  );

  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

  expect(onSubmit).not.toHaveBeenCalled();
});

it('saves a new profile and closes on a valid result', async () => {
  (SaveRunProfile as jest.Mock).mockResolvedValue({ valid: true, errors: [] });
  useIDEStore.getState().openRunProfileForm({ mode: 'create' });
  render(<RunProfileForm state={{ mode: 'create' }} />);
  fireEvent.change(screen.getByLabelText(/^name/i), { target: { value: 'My Dev' } });
  fireEvent.change(screen.getByLabelText(/^command/i), { target: { value: 'npm run dev' } });
  fireEvent.click(screen.getByRole('button', { name: /save/i }));

  await waitFor(() => expect(SaveRunProfile).toHaveBeenCalledTimes(1));
  const saved = (SaveRunProfile as jest.Mock).mock.calls[0][0] as RunProfile;
  expect(saved).toMatchObject({
    name: 'My Dev',
    command: 'npm run dev',
    type: 'single',
    workspaceId: 'frontend',
  });
  expect(saved.id).toBeTruthy();
  await waitFor(() => expect(useIDEStore.getState().runProfileForm).toBeNull());
});

it('renders backend field errors inline and stays open', async () => {
  (SaveRunProfile as jest.Mock).mockResolvedValue({
    valid: false,
    errors: [{ field: 'command', message: 'command is required for single profiles' }],
  });
  useIDEStore.getState().openRunProfileForm({ mode: 'create' });
  render(<RunProfileForm state={{ mode: 'create' }} />);
  fireEvent.change(screen.getByLabelText(/^name/i), { target: { value: 'X' } });
  fireEvent.change(screen.getByLabelText(/^command/i), { target: { value: 'x' } });
  fireEvent.click(screen.getByRole('button', { name: /save/i }));

  expect(await screen.findByText(/command is required/i)).toBeInTheDocument();
  expect(useIDEStore.getState().runProfileForm).not.toBeNull();
});

it('surfaces backend errors not tied to an inline field (no silent failure)', async () => {
  (SaveRunProfile as jest.Mock).mockResolvedValue({
    valid: false,
    errors: [{ field: 'id', message: 'profile id already exists in another workspace' }],
  });
  useIDEStore.getState().openRunProfileForm({ mode: 'create' });
  render(<RunProfileForm state={{ mode: 'create' }} />);
  fireEvent.change(screen.getByLabelText(/^name/i), { target: { value: 'Dup' } });
  fireEvent.change(screen.getByLabelText(/^command/i), { target: { value: 'echo hi' } });
  fireEvent.click(screen.getByRole('button', { name: /save/i }));

  expect(await screen.findByText(/already exists in another workspace/i)).toBeInTheDocument();
  expect(useIDEStore.getState().runProfileForm).not.toBeNull();
});

it('shows an inline error when the folder picker fails', async () => {
  (OpenFolderDialog as jest.Mock).mockRejectedValue(new Error('dialog unavailable'));
  render(<RunProfileForm state={{ mode: 'create' }} />);
  fireEvent.click(screen.getByRole('button', { name: /browse/i }));
  expect(await screen.findByText(/dialog unavailable/i)).toBeInTheDocument();
});

it('seeds name/command from a detected command via Start from', () => {
  render(<RunProfileForm state={{ mode: 'create' }} />);
  fireEvent.change(screen.getByLabelText(/start from/i), {
    target: { value: 'detected:frontend:dev' },
  });
  expect((screen.getByLabelText(/^name/i) as HTMLInputElement).value).toBe(
    'Frontend — npm run dev'
  );
  expect((screen.getByLabelText(/^command/i) as HTMLInputElement).value).toBe('npm run dev');
  expect(screen.getByText('dev')).toBeInTheDocument();
});

it('includes root typed detected commands when Project is selected', () => {
  useIDEStore.setState({ activeWorkspaceId: 'project' });
  render(<RunProfileForm state={{ mode: 'create' }} />);
  fireEvent.change(screen.getByLabelText(/start from/i), {
    target: { value: 'detected:root:go-test' },
  });
  expect((screen.getByLabelText(/^command/i) as HTMLInputElement).value).toBe('go test ./...');
});

it('rejects a Browse pick outside the repo root', async () => {
  (OpenFolderDialog as jest.Mock).mockResolvedValue('/elsewhere/thing');
  render(<RunProfileForm state={{ mode: 'create' }} />);
  fireEvent.click(screen.getByRole('button', { name: /browse/i }));
  expect(await screen.findByText(/inside the workspace/i)).toBeInTheDocument();
  expect((screen.getByLabelText(/working directory/i) as HTMLInputElement).value).toBe('');
});

it('flags duplicate env keys and disables Save', () => {
  render(<RunProfileForm state={{ mode: 'create' }} />);
  fireEvent.change(screen.getByLabelText(/^name/i), { target: { value: 'X' } });
  fireEvent.change(screen.getByLabelText(/^command/i), { target: { value: 'x' } });
  fireEvent.click(screen.getByRole('button', { name: /add variable/i }));
  fireEvent.click(screen.getByRole('button', { name: /add variable/i }));
  const keys = screen.getAllByLabelText(/env key/i);
  fireEvent.change(keys[0], { target: { value: 'A' } });
  fireEvent.change(keys[1], { target: { value: 'A' } });
  expect(screen.getByText(/duplicate/i)).toBeInTheDocument();
  expect(screen.getByRole('button', { name: /save/i })).toBeDisabled();
});

it('shows Delete when editing a user profile, hides it when customizing detected', () => {
  const user: RunProfile = { ...detected, id: 'u1', source: 'user' };
  useIDEStore.setState({ runProfiles: [user, detected] });
  const { rerender } = render(<RunProfileForm state={{ mode: 'edit', profile: user }} />);
  expect(screen.getByRole('button', { name: /delete profile/i })).toBeInTheDocument();

  rerender(<RunProfileForm state={{ mode: 'edit', profile: detected }} />);
  expect(screen.queryByRole('button', { name: /delete profile/i })).not.toBeInTheDocument();
});

it('deletes a user profile after confirm and closes', async () => {
  (DeleteRunProfile as jest.Mock).mockResolvedValue(undefined);
  const user: RunProfile = { ...detected, id: 'u1', source: 'user' };
  useIDEStore.setState({ runProfiles: [user, detected] });
  useIDEStore.getState().openRunProfileForm({ mode: 'edit', profile: user });
  render(<RunProfileForm state={{ mode: 'edit', profile: user }} />);
  fireEvent.click(screen.getByRole('button', { name: /delete profile/i }));
  fireEvent.click(screen.getByRole('button', { name: /confirm delete/i }));
  await waitFor(() => expect(DeleteRunProfile).toHaveBeenCalledWith('u1'));
  await waitFor(() => expect(useIDEStore.getState().runProfileForm).toBeNull());
});

const defsWithGo = [
  { id: 'project', name: 'Project', relDir: '', type: 'project', accent: 'project' },
  { id: 'frontend', name: 'Frontend', relDir: 'frontend', type: 'frontend', accent: 'frontend' },
  { id: 'go', name: 'Go', relDir: '', type: 'go', accent: 'go' },
] as workspace.WorkspaceDef[];

it('defaults the workspace to the matching toolchain as the command is typed (create)', () => {
  useIDEStore.setState({ workspaces: defsWithGo, activeWorkspaceId: 'frontend' });
  render(<RunProfileForm state={{ mode: 'create' }} />);
  const wsSelect = screen.getByLabelText('Workspace') as HTMLSelectElement;
  expect(wsSelect.value).toBe('frontend');
  fireEvent.change(screen.getByLabelText(/^command/i), { target: { value: 'go test ./...' } });
  expect(wsSelect.value).toBe('go');
});

it('stops auto-selecting the workspace once the user picks one', () => {
  useIDEStore.setState({ workspaces: defsWithGo, activeWorkspaceId: 'frontend' });
  render(<RunProfileForm state={{ mode: 'create' }} />);
  const wsSelect = screen.getByLabelText('Workspace') as HTMLSelectElement;
  fireEvent.change(wsSelect, { target: { value: 'project' } });
  fireEvent.change(screen.getByLabelText(/^command/i), { target: { value: 'go test ./...' } });
  expect(wsSelect.value).toBe('project');
});

// WebKit posts AXLiveRegionCreated, not AXLiveRegionChanged, for a live region
// inserted together with its text, and VoiceOver says nothing; the packaged app
// recorded that for the "looks like a Frontend command" warning. jsdom has no accessibility tree, so this pins the
// cause: the region is mounted before the text arrives and keeps its class.
it('mounts the mismatch status region before a warning arrives', () => {
  useIDEStore.setState({ workspaces: defsWithGo, activeWorkspaceId: 'frontend' });
  render(<RunProfileForm state={{ mode: 'create' }} />);
  fireEvent.change(screen.getByLabelText('Workspace'), { target: { value: 'frontend' } });
  const region = screen.getByRole('status');
  expect(region).toBeEmptyDOMElement();

  fireEvent.change(screen.getByLabelText(/^command/i), { target: { value: 'go test ./...' } });

  expect(screen.getByRole('status')).toBe(region);
  expect(region).toHaveTextContent(/looks like a Go command/i);
  expect(region).not.toHaveAttribute('class');
});

it('warns (non-blocking) when the command does not match the selected workspace', () => {
  useIDEStore.setState({ workspaces: defsWithGo, activeWorkspaceId: 'frontend' });
  render(<RunProfileForm state={{ mode: 'create' }} />);
  // Pick Frontend explicitly, then type a Go command.
  fireEvent.change(screen.getByLabelText('Workspace'), { target: { value: 'frontend' } });
  fireEvent.change(screen.getByLabelText(/^command/i), { target: { value: 'go test ./...' } });
  expect(screen.getByText(/looks like a Go command/i)).toBeInTheDocument();
  // Warning is advisory only — Save stays enabled.
  fireEvent.change(screen.getByLabelText(/^name/i), { target: { value: 'gt' } });
  expect(screen.getByRole('button', { name: /save/i })).toBeEnabled();
});

it('shows the Workspace dropdown when editing a user profile', () => {
  const user: RunProfile = { ...detected, id: 'u1', source: 'user' };
  render(<RunProfileForm state={{ mode: 'edit', profile: user }} />);
  expect(screen.getByLabelText('Workspace')).toBeInTheDocument();
});

it('hides the Workspace dropdown when customizing a detected profile', () => {
  render(<RunProfileForm state={{ mode: 'edit', profile: detected }} />);
  expect(screen.queryByLabelText('Workspace')).not.toBeInTheDocument();
});

function StoredForm() {
  const form = useIDEStore((s) => s.runProfileForm);
  return form && <RunProfileForm state={form} />;
}

function editAndMove() {
  const user: RunProfile = { ...detected, id: 'u1', source: 'user', workingDir: 'frontend' };
  useIDEStore.setState({ runProfiles: [user, detected, rootDetected] });
  const form = { mode: 'edit' as const, profile: user };
  useIDEStore.getState().openRunProfileForm(form);
  const view = render(<StoredForm />);
  fireEvent.change(screen.getByLabelText('Workspace'), { target: { value: 'project' } });
  const save = screen.getByRole('button', { name: 'Save' });
  save.focus();
  fireEvent.click(save);
  return { save, ...view };
}

it('keeps the source when the destination write fails and restoration would fail too', async () => {
  const failure = new Error('Cannot move npm run dev to Project. Disk full.');
  (DeleteRunProfile as jest.Mock).mockResolvedValueOnce(undefined);
  (SaveRunProfile as jest.Mock)
    .mockRejectedValueOnce(failure)
    .mockRejectedValueOnce(new Error('read only'));
  mockMoveRunProfile.mockRejectedValueOnce(failure);

  const { save } = editAndMove();

  expect(await screen.findByText(failure.message)).toBeInTheDocument();
  expect(DeleteRunProfile).not.toHaveBeenCalled();
  expect(SaveRunProfile).not.toHaveBeenCalled();
  expect(screen.getByRole('alert')).toHaveTextContent('npm run dev');
  expect(save).toHaveFocus();
  expect(useIDEStore.getState().runProfileForm).not.toBeNull();
});

it('moves the original and edit in one call and closes only on success', async () => {
  mockMoveRunProfile.mockResolvedValueOnce({ validation: { valid: true } });
  editAndMove();
  await waitFor(() => expect(useIDEStore.getState().runProfileForm).toBeNull());
  expect(mockMoveRunProfile).toHaveBeenCalledWith(
    useIDEStore.getState().workspaceEpoch,
    expect.objectContaining({ id: 'u1', workspaceId: 'frontend' }),
    expect.objectContaining({ id: 'u1', workspaceId: 'project', workingDir: 'frontend' })
  );
  expect(DeleteRunProfile).not.toHaveBeenCalled();
  expect(SaveRunProfile).not.toHaveBeenCalled();
});

it('shows move validation errors without closing the edit', async () => {
  mockMoveRunProfile.mockResolvedValueOnce({
    validation: { valid: false, errors: [{ field: 'workspaceId', message: 'Unknown workspace' }] },
  });
  editAndMove();
  expect(await screen.findByText('Unknown workspace')).toBeInTheDocument();
  expect(useIDEStore.getState().runProfileForm).not.toBeNull();
});

it('leaves the live announcement to the panel and focuses a safe exit without retry or delete', async () => {
  const incomplete =
    'Move of npm run dev incomplete. Compare Project and Frontend, then choose Reload.';
  mockMoveRunProfile.mockResolvedValueOnce({ validation: { valid: false }, incomplete });
  editAndMove();
  expect(await screen.findByText(incomplete)).toBeInTheDocument();
  expect(screen.queryByRole('alert')).toBeNull();
  const back = screen.getByRole('button', { name: 'Back to profiles' });
  expect(back).toHaveFocus();
  expect(back).toHaveAccessibleDescription(incomplete);
  expect(screen.queryByRole('button', { name: /Save|Delete profile/ })).toBeNull();
  fireEvent.click(back);
  expect(useIDEStore.getState().runProfileForm).toBeNull();
});

it('keeps recovery across a panel remount and a Reload with only the newer source left', async () => {
  const incomplete = 'Move incomplete. Check both files and choose Reload.';
  mockMoveRunProfile.mockResolvedValueOnce({ validation: { valid: false }, incomplete });
  const view = editAndMove();
  expect(await screen.findByText(incomplete)).toBeInTheDocument();
  view.unmount();
  const newer: RunProfile = { ...detected, id: 'u1', source: 'user', command: 'echo newer' };
  useIDEStore.getState().setRunProfilesSnapshot([newer], {}, undefined, undefined, [], defs);
  render(<StoredForm />);
  expect(screen.queryByRole('button', { name: /Save|Delete profile/ })).toBeNull();
  expect(screen.getByRole('button', { name: 'Back to profiles' })).toHaveFocus();
  expect(screen.getByText(incomplete)).toBeInTheDocument();
  expect(screen.queryByRole('alert')).toBeNull();
});

it('cannot dismiss or repeat a pending move, even if the panel remounts before rejection', async () => {
  let refuse!: (err: Error) => void;
  mockMoveRunProfile.mockReturnValueOnce(
    new Promise((_, reject) => {
      refuse = reject;
    })
  );
  const view = editAndMove();
  expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Back to profiles' })).toBeDisabled();
  expect(screen.getByLabelText('Workspace')).toBeDisabled();
  expect(screen.getByLabelText('Name')).toBeDisabled();
  view.unmount();
  render(<StoredForm />);
  expect(screen.getByLabelText('Workspace')).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: 'Saving' }));
  expect(mockMoveRunProfile).toHaveBeenCalledTimes(1);
  expect(SaveRunProfile).not.toHaveBeenCalled();
  await act(async () => refuse(new Error('Cannot move npm run dev')));
  expect(screen.getByRole('alert')).toHaveTextContent('Cannot move npm run dev');
  expect(screen.getByLabelText('Workspace')).toHaveValue('project');
  expect(screen.getByLabelText('Workspace')).toBeEnabled();
  expect(screen.getByRole('button', { name: 'Cancel' })).toBeEnabled();
});

it('hides a prior move failure alert when switching to Save as new', async () => {
  mockMoveRunProfile.mockRejectedValueOnce(new Error('Cannot move npm run dev'));
  (SaveRunProfile as jest.Mock).mockResolvedValueOnce({
    valid: false,
    errors: [{ field: 'name', message: 'Duplicate name' }],
  });
  editAndMove();
  expect(await screen.findByRole('alert')).toHaveTextContent('Cannot move npm run dev');
  fireEvent.click(screen.getByRole('button', { name: 'Pipeline' }));
  expect(screen.queryByRole('alert')).toBeNull();
  fireEvent.change(screen.getByLabelText('Add pipeline step'), {
    target: { value: 'detected:frontend:dev' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Save as new' }));
  expect(await screen.findByText('Duplicate name')).toBeInTheDocument();
  expect(screen.queryByRole('alert')).toBeNull();
  // Switching back to the original type keeps the move refusal guard active.
  fireEvent.click(screen.getByRole('button', { name: 'Single' }));
  expect(screen.getByRole('alert')).toHaveTextContent('Cannot move npm run dev');
  expect(screen.queryByRole('button', { name: /Delete profile/ })).toBeNull();
});

it('still checks the original when returning to the source after a refused move', async () => {
  mockMoveRunProfile
    .mockRejectedValueOnce(new Error('Changed on disk'))
    .mockRejectedValueOnce(new Error('Reopen the saved profile'));
  editAndMove();
  await screen.findByText('Changed on disk');
  fireEvent.change(screen.getByLabelText('Workspace'), { target: { value: 'frontend' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  expect(SaveRunProfile).not.toHaveBeenCalled();
  expect(await screen.findByText('Reopen the saved profile')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /Delete profile/ })).toBeNull();
});

it('blocks a second move even after switching back when Reload changed the source', async () => {
  mockMoveRunProfile.mockRejectedValueOnce(new Error('Changed on disk'));
  editAndMove();
  await screen.findByText('Changed on disk');
  const newer: RunProfile = { ...detected, id: 'u1', source: 'user', command: 'echo newer' };
  act(() =>
    useIDEStore.getState().setRunProfilesSnapshot([newer], {}, undefined, undefined, [], defs)
  );
  fireEvent.change(screen.getByLabelText('Workspace'), { target: { value: 'frontend' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  expect(SaveRunProfile).not.toHaveBeenCalled();
  expect(mockMoveRunProfile).toHaveBeenCalledTimes(1);
  expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  expect(screen.queryByRole('button', { name: /Delete profile/ })).toBeNull();
});

it('keeps the pending move and its recovery when Reload removes the source mid-move', async () => {
  let finish!: () => void;
  const incomplete = 'Move incomplete. Check both files and choose Reload.';
  mockMoveRunProfile.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = () => resolve({ validation: { valid: false }, incomplete });
    })
  );
  const view = editAndMove();
  act(() =>
    useIDEStore.getState().setRunProfilesSnapshot([], {}, undefined, undefined, [incomplete], defs)
  );
  view.unmount();
  render(<StoredForm />);
  expect(screen.getByLabelText('Workspace')).toHaveValue('project');
  expect(screen.queryByText(/Discard draft/)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Saving' }));
  await act(async () => finish());
  expect(mockMoveRunProfile).toHaveBeenCalledTimes(1);
  expect(screen.getByRole('button', { name: 'Back to profiles' })).toHaveFocus();
  expect(screen.queryByRole('button', { name: /Save|Delete profile/ })).toBeNull();
  expect(screen.getByText(incomplete)).toBeVisible();
});

it('ignores a move completion after switching roots and opening a different form', async () => {
  let finish!: () => void;
  mockMoveRunProfile.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = () => resolve({ validation: { valid: true } });
    })
  );
  editAndMove();
  act(() => {
    useIDEStore.setState({ workspaceEpoch: useIDEStore.getState().workspaceEpoch + 1 });
    useIDEStore.getState().openRunProfileForm({ mode: 'create' });
  });
  await act(async () => finish());
  expect(useIDEStore.getState().runProfileForm).toEqual({ mode: 'create' });
});

// #359: a refused write (unreadable run-profiles.json) must reach the user with
// the backend's remedy, not only the log.
it('shows a rejected save inline and keeps the form open', async () => {
  const refusal =
    'run profile changes are not saved, to preserve a profiles file that could not be loaded (parsing profiles file /repo/.firn/run-profiles.json: invalid character); Fix or remove the file, then choose Reload in the Run Profiles panel';
  (SaveRunProfile as jest.Mock).mockRejectedValue(new Error(refusal));
  useIDEStore.getState().openRunProfileForm({ mode: 'create' });
  render(<RunProfileForm state={{ mode: 'create' }} />);
  fireEvent.change(screen.getByLabelText(/^name/i), { target: { value: 'My Dev' } });
  fireEvent.change(screen.getByLabelText(/^command/i), { target: { value: 'npm run dev' } });
  fireEvent.click(screen.getByRole('button', { name: /save/i }));

  expect(await screen.findByText(refusal)).toBeInTheDocument();
  expect(useIDEStore.getState().runProfileForm).not.toBeNull();
});

// PR #546 VoiceOver check: WebKit moves keyboard focus to <body> when the
// focused button becomes disabled and does not give it back, so a Save that
// disabled itself in flight dropped focus just as the refusal notice appeared.
// jsdom does not model that blur, so this pins the cause instead: Save is never
// natively disabled just because a save is in flight.
it('keeps Save focusable while a save is in flight, and ignores a second press', async () => {
  let rejectSave!: (err: Error) => void;
  (SaveRunProfile as jest.Mock).mockImplementation(
    () =>
      new Promise((_resolve, reject) => {
        rejectSave = reject;
      })
  );
  useIDEStore.getState().openRunProfileForm({ mode: 'create' });
  render(<RunProfileForm state={{ mode: 'create' }} />);
  fireEvent.change(screen.getByLabelText(/^name/i), { target: { value: 'My Dev' } });
  fireEvent.change(screen.getByLabelText(/^command/i), { target: { value: 'npm run dev' } });
  const save = screen.getByRole('button', { name: 'Save' });
  fireEvent.click(save);

  const inFlight = await screen.findByRole('button', { name: 'Saving' });
  expect(inFlight).toBe(save);
  expect(inFlight).not.toHaveAttribute('disabled');
  expect(inFlight).toHaveAttribute('aria-disabled', 'true');
  fireEvent.click(inFlight);
  expect(SaveRunProfile).toHaveBeenCalledTimes(1);

  rejectSave(new Error('refused'));
  expect(await screen.findByText('refused')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Save' })).toHaveAttribute('aria-disabled', 'false');
});

// Delete profile and Confirm delete replace each other in place, so the focused
// button unmounts on every swap; WebKit then leaves keyboard focus on <body>.
// fireEvent.click does not focus, so these tests focus the button first, as a
// keyboard or VoiceOver press does.
describe('delete row focus', () => {
  const user: RunProfile = { ...detected, id: 'u1', source: 'user' };

  beforeEach(() => {
    useIDEStore.setState({ runProfiles: [user] });
  });

  function pressDelete() {
    const del = screen.getByRole('button', { name: 'Delete profile' });
    del.focus();
    fireEvent.click(del);
  }

  it('moves focus to Confirm delete, and back to Delete profile on Cancel', () => {
    render(<RunProfileForm state={{ mode: 'edit', profile: user }} />);
    pressDelete();
    expect(screen.getByRole('button', { name: 'Confirm delete' })).toHaveFocus();

    const cancel = screen.getAllByRole('button', { name: 'Cancel' }).at(-1)!;
    cancel.focus();
    fireEvent.click(cancel);
    expect(screen.getByRole('button', { name: 'Delete profile' })).toHaveFocus();
  });

  it('keeps Confirm delete focusable while deleting, and returns focus to Delete profile when refused', async () => {
    let rejectDelete!: (err: Error) => void;
    (DeleteRunProfile as jest.Mock).mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          rejectDelete = reject;
        })
    );
    useIDEStore.getState().openRunProfileForm({ mode: 'edit', profile: user });
    render(<RunProfileForm state={{ mode: 'edit', profile: user }} />);
    pressDelete();
    const confirm = screen.getByRole('button', { name: 'Confirm delete' });
    confirm.focus();
    fireEvent.click(confirm);

    await waitFor(() => expect(confirm).toHaveAttribute('aria-disabled', 'true'));
    expect(confirm).not.toHaveAttribute('disabled');
    fireEvent.click(confirm);
    expect(DeleteRunProfile).toHaveBeenCalledTimes(1);

    rejectDelete(new Error('run profile changes are not saved'));
    expect(await screen.findByText('run profile changes are not saved')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Delete profile' })).toHaveFocus();
    expect(useIDEStore.getState().runProfileForm).not.toBeNull();
  });

  it('leaves focus where it is when the delete row did not have it', async () => {
    let rejectDelete!: (err: Error) => void;
    (DeleteRunProfile as jest.Mock).mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          rejectDelete = reject;
        })
    );
    render(<RunProfileForm state={{ mode: 'edit', profile: user }} />);
    const name = screen.getByLabelText(/^name/i);

    // Mouse presses: WebKit does not focus the button, so focus stays on Name.
    name.focus();
    fireEvent.click(screen.getByRole('button', { name: 'Delete profile' }));
    expect(name).toHaveFocus();
    fireEvent.click(screen.getAllByRole('button', { name: 'Cancel' }).at(-1)!);
    expect(name).toHaveFocus();

    // Keyboard press on Confirm delete, then the user moves on before the refusal:
    // where focus is when the delete fails decides, not where it was at the press.
    pressDelete();
    const confirm = screen.getByRole('button', { name: 'Confirm delete' });
    fireEvent.click(confirm);
    await waitFor(() => expect(confirm).toHaveAttribute('aria-disabled', 'true'));
    name.focus();
    rejectDelete(new Error('refused'));

    expect(await screen.findByText('refused')).toBeInTheDocument();
    expect(name).toHaveFocus();
  });

  it('does not rewrite store.runProfileForm when StrictMode mounts an unchanged edit form', () => {
    const initial = { mode: 'edit' as const, profile: user };
    useIDEStore.getState().openRunProfileForm(initial);
    render(
      <StrictMode>
        <StoredForm />
      </StrictMode>
    );
    expect(useIDEStore.getState().runProfileForm).toBe(initial);
  });

  it('resets Confirm delete and moves focus when a background update makes the edit stale', () => {
    useIDEStore.getState().openRunProfileForm({ mode: 'edit', profile: user });
    render(<StoredForm />);
    pressDelete();
    const confirm = screen.getByRole('button', { name: 'Confirm delete' });
    expect(confirm).toHaveFocus();

    const newer: RunProfile = { ...user, command: 'npm run dev -- --host' };
    act(() => useIDEStore.setState({ runProfiles: [newer] }));
    expect(screen.queryByRole('button', { name: 'Confirm delete' })).toBeNull();
    expect(
      screen.getByRole('button', { name: 'Discard draft and load saved profile' })
    ).toHaveFocus();
  });

  it('disarms Confirm delete if Reload starts and finishes with the profile unchanged', () => {
    useIDEStore.getState().openRunProfileForm({ mode: 'edit', profile: user });
    render(<StoredForm />);
    pressDelete();
    expect(screen.getByRole('button', { name: 'Confirm delete' })).toBeInTheDocument();

    act(() => useIDEStore.setState({ profilesReloading: true }));
    expect(screen.queryByRole('button', { name: 'Confirm delete' })).toBeNull();

    act(() => useIDEStore.setState({ profilesReloading: false }));
    expect(screen.queryByRole('button', { name: 'Confirm delete' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Delete profile' })).toBeInTheDocument();
  });
});

it('clears copied tags when customizing detected and command changes before save', () => {
  render(<RunProfileForm state={{ mode: 'edit', profile: detected }} />);
  expect(screen.getByText('dev')).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText(/^command/i), { target: { value: 'npm run start' } });
  expect(screen.queryByText('dev')).not.toBeInTheDocument();
});

it('preserves saved-user tags when command changes', async () => {
  (SaveRunProfile as jest.Mock).mockResolvedValue({ valid: true, errors: [] });
  const user: RunProfile = { ...detected, id: 'u1', source: 'user', tags: ['dev'] };
  useIDEStore.setState({ runProfiles: [user, detected] });
  render(<RunProfileForm state={{ mode: 'edit', profile: user }} />);
  fireEvent.change(screen.getByLabelText(/^command/i), { target: { value: 'npm run start' } });
  fireEvent.click(screen.getByRole('button', { name: /save/i }));
  await waitFor(() => expect(SaveRunProfile).toHaveBeenCalledTimes(1));
  const saved = (SaveRunProfile as jest.Mock).mock.calls[0][0] as RunProfile;
  expect(saved.tags).toEqual(['dev']);
});

describe('Pipeline builder mode', () => {
  const pipeline: RunProfile = {
    id: 'check',
    name: 'Check',
    type: 'compound',
    source: 'user',
    steps: [detected.id],
    workspaceId: 'frontend',
  };

  it('uses the latest ordered steps and hidden fields after explicitly discarding the draft', async () => {
    (SaveRunProfile as jest.Mock).mockResolvedValueOnce({ valid: true });
    const latest = {
      ...pipeline,
      steps: [rootDetected.id, detected.id, detected.id],
      envVariants: [{ name: 'ci', envFile: '.ci' }],
      activeVariant: 'ci',
      order: 23,
    };
    useIDEStore.setState({ runProfiles: [pipeline, detected, rootDetected] });
    useIDEStore.getState().openRunProfileForm({ mode: 'edit', profile: pipeline });
    render(<StoredForm />);
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Draft' } });
    act(() => useIDEStore.setState({ runProfiles: [latest, detected, rootDetected] }));
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Discard draft and load saved profile' }));
    expect(screen.getByLabelText('Name')).toHaveValue('Check');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(SaveRunProfile).toHaveBeenCalledWith(expect.objectContaining(latest))
    );
  });

  it('saves a type change as a new pipeline without overwriting or moving the running command', async () => {
    (SaveRunProfile as jest.Mock).mockResolvedValue({ valid: true, errors: [] });
    const profile: RunProfile = { ...detected, id: 'my-dev', source: 'user' };
    useIDEStore.setState({ runProfiles: [profile, detected] });
    render(<RunProfileForm state={{ mode: 'edit', profile }} />);

    fireEvent.click(screen.getByRole('button', { name: 'Pipeline' }));
    expect(screen.getByRole('status')).toHaveTextContent(/original profile/i);
    expect(screen.queryByRole('button', { name: 'Delete profile' })).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Workspace'), { target: { value: 'project' } });
    fireEvent.change(screen.getByLabelText('Add pipeline step'), { target: { value: profile.id } });
    fireEvent.click(screen.getByRole('button', { name: 'Save as new' }));
    await waitFor(() => expect(SaveRunProfile).toHaveBeenCalledTimes(1));
    const saved = (SaveRunProfile as jest.Mock).mock.calls[0][0] as RunProfile;
    expect(saved.id).toBeTruthy();
    expect(saved.id).not.toBe(profile.id);
    expect(saved).toMatchObject({ type: 'compound', workspaceId: 'project', steps: [profile.id] });
    expect(DeleteRunProfile).not.toHaveBeenCalled();
  });

  it('saves a new command separately from an existing pipeline', async () => {
    (SaveRunProfile as jest.Mock).mockResolvedValue({ valid: true, errors: [] });
    useIDEStore.setState({ runProfiles: [pipeline, detected] });
    render(<RunProfileForm state={{ mode: 'edit', profile: pipeline }} />);
    fireEvent.click(screen.getByRole('button', { name: 'Single' }));
    fireEvent.change(screen.getByLabelText('Command'), { target: { value: 'npm run build' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save as new' }));
    await waitFor(() => expect(SaveRunProfile).toHaveBeenCalledTimes(1));
    const saved = (SaveRunProfile as jest.Mock).mock.calls[0][0] as RunProfile;
    expect(saved.id).not.toBe(pipeline.id);
    expect(saved).toMatchObject({ type: 'single', command: 'npm run build' });
    expect(DeleteRunProfile).not.toHaveBeenCalled();
  });

  it('can edit and reorder a saved pipeline without converting it to a command', async () => {
    (SaveRunProfile as jest.Mock).mockResolvedValue({ valid: true, errors: [] });
    useIDEStore.setState({ runProfiles: [pipeline, detected, rootDetected] });
    render(<RunProfileForm state={{ mode: 'edit', profile: pipeline }} />);

    fireEvent.click(screen.getByRole('button', { name: 'Single' }));
    fireEvent.click(screen.getByRole('button', { name: 'Pipeline' }));
    expect(screen.queryByLabelText('Command')).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Add pipeline step'), {
      target: { value: rootDetected.id },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Move step 2 up' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() =>
      expect(SaveRunProfile).toHaveBeenCalledWith(
        expect.objectContaining({
          id: pipeline.id,
          type: 'compound',
          steps: [rootDetected.id, detected.id],
        })
      )
    );
  });

  it('keeps the moved step focused when a saved pipeline repeats a command', () => {
    const profile = { ...pipeline, steps: [detected.id, detected.id, rootDetected.id] };
    useIDEStore.setState({ runProfiles: [profile, detected, rootDetected] });
    render(<RunProfileForm state={{ mode: 'edit', profile }} />);
    const move = screen.getByRole('button', { name: 'Move step 3 up' });
    move.focus();
    fireEvent.click(move);
    expect(screen.getByRole('button', { name: 'Move step 2 up' })).toHaveFocus();
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
  });

  it('follows the moved command at both ends of a two-step pipeline', async () => {
    const user = userEvent.setup();
    const profile = { ...pipeline, steps: [detected.id, rootDetected.id] };
    render(<RunProfileForm state={{ mode: 'edit', profile }} />);
    const down = screen.getByRole('button', { name: 'Move step 1 down' });
    const up = screen.getByRole('button', { name: 'Move step 1 up' });
    down.focus();

    await user.keyboard('{Enter}');
    expect(up).toHaveAccessibleName('Move step 2 up');
    expect(up).toHaveFocus();
    expect(down).toBeDisabled();

    await user.keyboard(' ');
    expect(down).toHaveAccessibleName('Move step 1 down');
    expect(down).toHaveFocus();
    expect(up).toBeDisabled();
  });

  it('moves the same occurrence past an identical neighbor and on to the next command', async () => {
    const user = userEvent.setup();
    (SaveRunProfile as jest.Mock).mockResolvedValue({ valid: true, errors: [] });
    const profile = { ...pipeline, steps: [detected.id, detected.id, rootDetected.id] };
    useIDEStore.setState({ runProfiles: [profile, detected, rootDetected] });
    render(<RunProfileForm state={{ mode: 'edit', profile }} />);
    const down = screen.getByRole('button', { name: 'Move step 1 down' });
    down.focus();

    await user.keyboard('{Enter}');
    expect(down).toHaveAccessibleName('Move step 2 down');
    expect(down).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('button', { name: 'Move step 3 up' })).toHaveFocus();

    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(SaveRunProfile).toHaveBeenCalledWith(
      expect.objectContaining({ steps: [detected.id, rootDetected.id, detected.id] })
    );
  });

  it('leaves focus outside the step controls after an unfocused move click', () => {
    const profile = { ...pipeline, steps: [detected.id, rootDetected.id] };
    render(<RunProfileForm state={{ mode: 'edit', profile }} />);
    const name = screen.getByLabelText('Name');
    name.focus();
    fireEvent.click(screen.getByRole('button', { name: 'Move step 1 down' }));
    expect(name).toHaveFocus();
  });

  it.each([
    [pipeline.id, /its own steps/],
    ['nested', /step 2 is unavailable/i],
    ['missing', /step 2 is unavailable/i],
  ] as const)('blocks an invalid pipeline step (%s) until removed', (id, message) => {
    const profile = { ...pipeline, steps: [detected.id, id] };
    useIDEStore.setState({ runProfiles: [profile, detected, { ...pipeline, id: 'nested' }] });
    render(<RunProfileForm state={{ mode: 'edit', profile }} />);
    const save = screen.getByRole('button', { name: 'Save' });

    expect(save).toBeDisabled();
    expect(screen.getByText(message)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Remove step 2' }));
    expect(save).toBeEnabled();
    expect(screen.queryByText(message)).not.toBeInTheDocument();
  });

  it('rechecks selected steps when a detected command vanishes with the form open', () => {
    render(<RunProfileForm state={{ mode: 'create', workspaceId: 'frontend' }} />);
    fireEvent.click(screen.getByRole('button', { name: 'Pipeline' }));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'CI' } });
    fireEvent.change(screen.getByLabelText('Add pipeline step'), {
      target: { value: detected.id },
    });
    const save = screen.getByRole('button', { name: 'Save' });
    expect(save).toBeEnabled();
    act(() => {
      useIDEStore.setState({ runProfiles: [rootDetected] });
    });
    expect(save).toBeDisabled();
    expect(screen.getByRole('status')).toHaveTextContent(/step 1 is unavailable/i);
  });

  it('switches to Pipeline mode, adds/reorders steps, and saves a compound profile', async () => {
    (SaveRunProfile as jest.Mock).mockResolvedValue({ valid: true, errors: [] });
    const stepB: RunProfile = {
      id: 'd2',
      name: 'lint',
      type: 'single',
      source: 'detected',
      command: 'npm run lint',
      workspaceId: 'ws-fe',
      workspaceName: 'frontend',
    };
    useIDEStore.setState({ runProfiles: [detected, stepB] });

    render(<RunProfileForm state={{ mode: 'create', workspaceId: 'ws-fe' }} />);
    fireEvent.click(screen.getByRole('button', { name: 'Pipeline' }));
    fireEvent.change(screen.getByLabelText(/^name/i), { target: { value: 'Pre-Push Check' } });

    const picker = screen.getByLabelText('Add pipeline step');
    fireEvent.change(picker, { target: { value: detected.id } });
    fireEvent.change(picker, { target: { value: stepB.id } });

    // Move second step up to index 0
    fireEvent.click(screen.getByRole('button', { name: 'Move step 2 up' }));

    fireEvent.click(screen.getByRole('button', { name: /^save$/i }));
    await waitFor(() => expect(SaveRunProfile).toHaveBeenCalledTimes(1));

    const saved = (SaveRunProfile as jest.Mock).mock.calls[0][0] as RunProfile;
    expect(saved.type).toBe('compound');
    expect(saved.name).toBe('Pre-Push Check');
    expect(saved.steps).toEqual([stepB.id, detected.id]);
    expect(saved.workspaceId).toBe('ws-fe');
  });
});
