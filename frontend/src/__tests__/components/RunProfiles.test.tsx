import { readFileSync } from 'fs';
import { resolve } from 'path';
import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { RunProfiles } from '../../components/RunProfiles/RunProfiles';
import { useIDEStore } from '../../stores/ideStore';
import type { RunProfile, RunProfileUIState } from '../../types/runProfile';
import type { RunOutput } from '../../types/runOutput';
import { navigateToEditorLocation } from '../../utils/editorNavigation';
import { cssRule } from '../helpers/cssRule';

const mockStartProfile = jest.fn<Promise<void>, [string]>(() => Promise.resolve());
const mockStopRunInstance = jest.fn<Promise<void>, [string]>(() => Promise.resolve());
const mockStopProfile = jest.fn<Promise<void>, [string]>(() => Promise.resolve());
const mockRestartProfile = jest.fn<Promise<void>, [string]>(() => Promise.resolve());
const mockDeleteProfile = jest.fn<Promise<void>, [string]>(() => Promise.resolve());
const mockSaveProfile = jest.fn<Promise<unknown>, [unknown]>(() =>
  Promise.resolve({ valid: true, errors: [] })
);
// ReloadRunProfiles resolves the snapshot it also emitted; loadWarnings tells the
// panel whether a load problem remains.
const reloadSnapshot = (loadWarnings: string[]) => ({
  profiles: [],
  profileState: {},
  workspaceEpoch: 0,
  loadWarnings,
});
const mockReloadRunProfiles = jest.fn<Promise<unknown>, []>(() =>
  Promise.resolve(reloadSnapshot([]))
);
// A promise the test settles by hand, to hold a reload in flight.
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

jest.mock('../../utils/editorNavigation', () => ({
  navigateToEditorLocation: jest.fn(() => Promise.resolve()),
}));

jest.mock('../../wails/bindings', () => ({
  StartRunProfile: (id: string) => mockStartProfile(id),
  StopRunInstance: (id: string) => mockStopRunInstance(id),
  StopRunProfile: (id: string) => mockStopProfile(id),
  RestartRunProfile: (id: string) => mockRestartProfile(id),
  DeleteRunProfile: (id: string) => mockDeleteProfile(id),
  SaveRunProfile: (profile: unknown) => mockSaveProfile(profile),
  PinRunProfile: jest.fn(() => Promise.resolve()),
  UnpinRunProfile: jest.fn(() => Promise.resolve()),
  SetActiveVariant: jest.fn(() => Promise.resolve()),
  AdoptRunProfile: jest.fn(() => Promise.resolve()),
  UnadoptRunProfile: jest.fn(() => Promise.resolve()),
  ReloadRunProfiles: () => mockReloadRunProfiles(),
}));

const WS = 'frontend';

// One profile per section, all scoped to the same workspace so the
// workspace-view grouping resolves them into Working Set / Pinned / Recent / Detected.
const activatedProfile: RunProfile = {
  id: 'activated-1',
  name: 'Build',
  type: 'single',
  source: 'detected',
  command: 'npm run build',
  workspaceId: WS,
  workspaceName: 'Frontend',
};
const pinnedProfile: RunProfile = {
  id: 'pinned-1',
  name: 'Dev',
  type: 'single',
  source: 'user',
  command: 'npm run dev',
  workspaceId: WS,
  workspaceName: 'Frontend',
};
const recentProfile: RunProfile = {
  id: 'recent-1',
  name: 'Test',
  type: 'single',
  source: 'detected',
  command: 'npm test',
  workspaceId: WS,
  workspaceName: 'Frontend',
};
const detectedProfile: RunProfile = {
  id: 'detected-1',
  name: 'Lint',
  type: 'single',
  source: 'detected',
  command: 'npm run lint',
  workspaceId: WS,
  workspaceName: 'Frontend',
};

const allProfiles = [activatedProfile, pinnedProfile, recentProfile, detectedProfile];

const profileState: Record<string, RunProfileUIState> = {
  // adopted detected -> activated (Working Set)
  [activatedProfile.id]: { adopted: true, lastRunAt: 1000 },
  // non-adopted detected with lastRunAt > 0 -> recent
  [recentProfile.id]: { lastRunAt: 500 },
  // detectedProfile has no lastRunAt -> detected
};

function makeRunOutput(
  profileId: string,
  state: RunOutput['state'],
  runInstanceId = 'r1',
  launchSeq = 1,
  text?: string
): RunOutput {
  return {
    runInstanceId,
    profileId,
    state,
    exitCode: 0,
    entries: text == null ? [] : [{ stream: 'stdout', text, timestamp: launchSeq }],
    launchSeq,
    workspaceEpoch: 1,
  } as RunOutput;
}

const setRunIdentityState = (patch: Partial<ReturnType<typeof useIDEStore.getState>>) => {
  useIDEStore.setState(patch);
};

beforeEach(() => {
  jest.clearAllMocks();
  useIDEStore.setState({
    runProfiles: allProfiles,
    runProfileState: profileState,
    activeWorkspaceId: WS, // workspace view
    runOutputs: {},
    runInstanceIdsByProfile: {},
    latestRunInstanceIdByProfile: {},
    runCompounds: {},
    compoundIdByRunInstance: {},
    runHistory: {},
    runStartTimestamps: {},
    hiddenProfileIds: [],
    stoppingProfileIds: [],
    restartingProfileIds: [],
    isLoadingProfiles: false,
    profilesError: null,
    profilesLoadWarnings: [],
    profilesReloading: false,
    workspaceEpoch: 0,
    runEventsPaused: false,
    toast: null,
  });
  // Form state persists across tests in the singleton store; reset it so a
  // leaked open-form from one test doesn't render over the list in the next.
  useIDEStore.getState().closeRunProfileForm();
});

describe('RunProfiles panel grouping (workspace view)', () => {
  it('renders all four section labels', () => {
    render(<RunProfiles />);

    expect(screen.getByText('Working Set')).toBeInTheDocument();
    expect(screen.getByText('Pinned')).toBeInTheDocument();
    expect(screen.getByText('Recent')).toBeInTheDocument();
    expect(screen.getByText('Detected')).toBeInTheDocument();
  });
});

describe('RunProfiles panel header counter', () => {
  it('shows running and total counts scoped to the active workspace', () => {
    useIDEStore.setState({
      runOutputs: { r1: makeRunOutput(pinnedProfile.id, 'running') },
      runInstanceIdsByProfile: { [pinnedProfile.id]: ['r1'] },
      latestRunInstanceIdByProfile: { [pinnedProfile.id]: 'r1' },
    });

    render(<RunProfiles />);

    expect(screen.getByText(/1 running/i)).toBeInTheDocument();
    expect(screen.getByText(/\d+ total/i)).toBeInTheDocument();
  });

  // #697: the count reads "N running" with no leading bullet.
  it('shows the running count without a bullet', () => {
    useIDEStore.setState({
      runOutputs: { r1: makeRunOutput(pinnedProfile.id, 'running') },
      runInstanceIdsByProfile: { [pinnedProfile.id]: ['r1'] },
      latestRunInstanceIdByProfile: { [pinnedProfile.id]: 'r1' },
    });

    render(<RunProfiles />);

    expect(screen.getByText('1 running')).toBeInTheDocument();
    expect(screen.queryByText(/●/)).not.toBeInTheDocument();
  });

  // #652 moved the counts out of the title onto the toolbar row; the form hides
  // the view toggle there but must not take the counts with it.
  it('keeps the counts, without the view toggle, while the profile form is open', () => {
    useIDEStore.setState({
      runOutputs: { r1: makeRunOutput(pinnedProfile.id, 'running') },
      runInstanceIdsByProfile: { [pinnedProfile.id]: ['r1'] },
      latestRunInstanceIdByProfile: { [pinnedProfile.id]: 'r1' },
      runProfileForm: null,
    });
    render(<RunProfiles />);
    act(() => useIDEStore.getState().openRunProfileForm({ mode: 'create' }));

    expect(screen.getByText(/1 running/i)).toBeInTheDocument();
    expect(screen.getByText(/\d+ total/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Project' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'New profile' })).not.toBeInTheDocument();
  });

  it('counts running state from the explicit latest run instance', () => {
    useIDEStore.setState({
      runOutputs: {
        old: makeRunOutput(pinnedProfile.id, 'success'),
        live: { ...makeRunOutput(pinnedProfile.id, 'running'), runInstanceId: 'live' },
      },
      runInstanceIdsByProfile: { [pinnedProfile.id]: ['old', 'live'] },
      latestRunInstanceIdByProfile: { [pinnedProfile.id]: 'live' },
    });

    render(<RunProfiles />);

    expect(screen.getByText(/1 running/i)).toBeInTheDocument();
  });

  it('uses the newest live execution for a mixed live-and-failed profile card', () => {
    setRunIdentityState({
      runProfiles: [pinnedProfile],
      runProfileState: {},
      runOutputs: {
        live: makeRunOutput(pinnedProfile.id, 'running', 'live', 10, 'live output'),
        failed: makeRunOutput(pinnedProfile.id, 'failed', 'failed', 11, 'failed output'),
      },
      runInstanceIdsByProfile: { [pinnedProfile.id]: ['live', 'failed'] },
      latestRunInstanceIdByProfile: { [pinnedProfile.id]: 'failed' },
      runLaunchSeqByInstance: { live: 10, failed: 11 },
      runStartTimestamps: { live: Date.now() - 1000 },
    });

    render(<RunProfiles />);

    expect(screen.getByText(/1 running/i)).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Stop Dev' }).length).toBeGreaterThan(0);
    // Open Profile Detail to inspect the trailing output preview of the live run.
    fireEvent.click(screen.getByRole('button', { name: 'Inspect Dev' }));
    expect(screen.getByText('live output')).toBeInTheDocument();
    expect(screen.queryByText('failed output')).not.toBeInTheDocument();
  });

  it('offers Run another with one live plus one terminal execution and removes it at the two-live cap', () => {
    setRunIdentityState({
      runProfiles: [pinnedProfile],
      runProfileState: {},
      runOutputs: {
        terminal: makeRunOutput(pinnedProfile.id, 'failed', 'terminal', 19),
        first: makeRunOutput(pinnedProfile.id, 'running', 'first', 20),
      },
      runInstanceIdsByProfile: { [pinnedProfile.id]: ['terminal', 'first'] },
      latestRunInstanceIdByProfile: { [pinnedProfile.id]: 'first' },
      runLaunchSeqByInstance: { terminal: 19, first: 20 },
      runStartTimestamps: { first: Date.now() - 1000 },
    });

    render(<RunProfiles />);

    fireEvent.click(screen.getByRole('button', { name: 'Inspect Dev' }));
    const runAnother = screen.getByRole('button', { name: 'Run another instance of Dev' });
    fireEvent.click(runAnother);
    expect(mockStartProfile).toHaveBeenCalledWith(pinnedProfile.id);

    act(() => {
      setRunIdentityState({
        runOutputs: {
          first: makeRunOutput(pinnedProfile.id, 'running', 'first', 20),
          second: makeRunOutput(pinnedProfile.id, 'idle', 'second', 21),
        },
        runInstanceIdsByProfile: { [pinnedProfile.id]: ['first', 'second'] },
        latestRunInstanceIdByProfile: { [pinnedProfile.id]: 'second' },
        runLaunchSeqByInstance: { first: 20, second: 21 },
        runStartTimestamps: { first: Date.now() - 1000, second: Date.now() - 500 },
      });
    });

    expect(
      screen.queryByRole('button', { name: 'Run another instance of Dev' })
    ).not.toBeInTheDocument();
  });

  it('badges the card only once a profile has more than one live execution', () => {
    setRunIdentityState({
      runProfiles: [pinnedProfile],
      runProfileState: {},
      runOutputs: {
        terminal: makeRunOutput(pinnedProfile.id, 'failed', 'terminal', 19),
        first: makeRunOutput(pinnedProfile.id, 'running', 'first', 20),
      },
      runInstanceIdsByProfile: { [pinnedProfile.id]: ['terminal', 'first'] },
      latestRunInstanceIdByProfile: { [pinnedProfile.id]: 'first' },
      runLaunchSeqByInstance: { terminal: 19, first: 20 },
      runStartTimestamps: { first: Date.now() - 1000 },
    });

    render(<RunProfiles />);

    // A retained terminal sibling is not a concurrent run, so no badge yet.
    expect(screen.queryByText('×2')).not.toBeInTheDocument();

    act(() => {
      setRunIdentityState({
        runOutputs: {
          first: makeRunOutput(pinnedProfile.id, 'running', 'first', 20),
          second: makeRunOutput(pinnedProfile.id, 'idle', 'second', 21),
        },
        runInstanceIdsByProfile: { [pinnedProfile.id]: ['first', 'second'] },
        latestRunInstanceIdByProfile: { [pinnedProfile.id]: 'second' },
        runLaunchSeqByInstance: { first: 20, second: 21 },
        runStartTimestamps: { first: Date.now() - 1000, second: Date.now() - 500 },
      });
    });

    // Both live: the row's status and Stop track only the newest, so ×2 tells
    // the user a sibling survives a Stop.
    expect(screen.getByText('×2')).toBeInTheDocument();

    act(() => {
      setRunIdentityState({
        runOutputs: {
          first: makeRunOutput(pinnedProfile.id, 'stopped', 'first', 20),
          second: makeRunOutput(pinnedProfile.id, 'running', 'second', 21),
        },
      });
    });

    expect(screen.queryByText('×2')).not.toBeInTheDocument();
  });

  it('counts a compound through its aggregate run instance without an ordinary output', () => {
    const compoundProfile: RunProfile = {
      id: 'ci',
      name: 'CI',
      type: 'compound',
      source: 'user',
      steps: [pinnedProfile.id],
      workspaceId: WS,
      workspaceName: 'Frontend',
    };
    useIDEStore.setState({
      runProfiles: [compoundProfile],
      latestRunInstanceIdByProfile: { ci: 'agg-r1' },
      runCompounds: {
        ci: {
          runInstanceId: 'agg-r1',
          compoundId: 'ci',
          name: 'CI',
          state: 'running',
          currentStep: 0,
          steps: [],
          stepOutputs: {},
        },
      },
      compoundIdByRunInstance: { 'agg-r1': 'ci' },
    });

    render(<RunProfiles />);

    expect(screen.getByText(/1 running/i)).toBeInTheDocument();
  });

  it('renders a failed compound card exit code from its aggregate run', () => {
    const compoundProfile: RunProfile = {
      id: 'ci',
      name: 'CI',
      type: 'compound',
      source: 'user',
      steps: [pinnedProfile.id],
      workspaceId: WS,
      workspaceName: 'Frontend',
    };
    useIDEStore.setState({
      runProfiles: [compoundProfile],
      runProfileState: { ci: { adopted: true } },
      latestRunInstanceIdByProfile: { ci: 'agg-r1' },
      runCompounds: {
        ci: {
          runInstanceId: 'agg-r1',
          compoundId: 'ci',
          name: 'CI',
          state: 'failed',
          exitCode: 3,
          currentStep: 0,
          steps: [],
          stepOutputs: {},
        },
      },
      compoundIdByRunInstance: { 'agg-r1': 'ci' },
      runHistory: { ci: [{ state: 'failed', duration: 1000, timestamp: 2000 }] },
    });

    render(<RunProfiles />);

    expect(screen.getByText('exit 3')).toBeInTheDocument();
  });

  it('shows the stopping UI (not "Restarting") when a live compound is stopped', () => {
    const compoundProfile: RunProfile = {
      id: 'ci',
      name: 'CI',
      type: 'compound',
      source: 'user',
      steps: [pinnedProfile.id],
      workspaceId: WS,
      workspaceName: 'Frontend',
    };
    useIDEStore.setState({
      runProfiles: [compoundProfile],
      runProfileState: { ci: { adopted: true } },
      latestRunInstanceIdByProfile: { ci: 'agg-r1' },
      runCompounds: {
        ci: {
          runInstanceId: 'agg-r1',
          compoundId: 'ci',
          name: 'CI',
          state: 'running',
          currentStep: 0,
          steps: [],
          stepOutputs: {},
        },
      },
      compoundIdByRunInstance: { 'agg-r1': 'ci' },
      stoppingProfileIds: ['ci'],
      stopRequestTimestamps: { ci: 1000 },
    });

    render(<RunProfiles />);

    // The real-stop path keys off the compound's live 'running' state, which is
    // only visible to the card because the aggregate run is synthesized into a
    // RunOutput. A regression would fall back to the restart indicator.
    expect(screen.queryByText(/Restarting/i)).not.toBeInTheDocument();
  });
});

// Profiles for project view: two workspaces, one with a detected profile.
const goDetectedProfile: RunProfile = {
  id: 'go-detected-1',
  name: 'Go Build',
  type: 'single',
  source: 'detected',
  command: 'go build ./...',
  workspaceId: 'go',
  workspaceName: 'Go',
};
const goUserProfile: RunProfile = {
  id: 'go-user-1',
  name: 'Go Test',
  type: 'single',
  source: 'user',
  command: 'go test ./...',
  workspaceId: 'go',
  workspaceName: 'Go',
};

describe('RunProfiles panel — project view', () => {
  beforeEach(() => {
    // Switching to project view: activeWorkspaceId === 'project'
    useIDEStore.setState({
      runProfiles: [pinnedProfile, detectedProfile, goUserProfile, goDetectedProfile],
      runProfileState: {
        // pinnedProfile is user-sourced with no state entry — lands in Pinned section
        // detectedProfile has no lastRunAt — stays in Detected section
        // goUserProfile: no state — Pinned (user source)
      },
      activeWorkspaceId: 'project',
      runOutputs: {},
      runHistory: {},
      runStartTimestamps: {},
      hiddenProfileIds: [],
      stoppingProfileIds: [],
      restartingProfileIds: [],
      isLoadingProfiles: false,
      profilesError: null,
      toast: null,
    });
  });

  it('renders both workspace names as group headers', () => {
    render(<RunProfiles />);
    expect(screen.getByText('Frontend')).toBeInTheDocument();
    expect(screen.getByText('Go')).toBeInTheDocument();
  });

  // #697: no colour dot before the workspace name and no bullet before the
  // group's running count.
  it('renders workspace well headers without a dot or a bullet', () => {
    useIDEStore.setState({
      runOutputs: { r1: makeRunOutput(pinnedProfile.id, 'running') },
      runInstanceIdsByProfile: { [pinnedProfile.id]: ['r1'] },
      latestRunInstanceIdByProfile: { [pinnedProfile.id]: 'r1' },
    });
    render(<RunProfiles />);

    expect(screen.getByText('Frontend')).toBeInTheDocument();
    // Panel counter plus the Frontend well header.
    expect(screen.getAllByText('1 running')).toHaveLength(2);
    expect(screen.queryByText(/●/)).not.toBeInTheDocument();
  });

  it('renders the Detected section inside a collapsible tray toggle', () => {
    render(<RunProfiles />);
    const detectedToggles = screen.getAllByRole('button', { name: /Detected/i });
    expect(detectedToggles.length).toBeGreaterThan(0);
    expect(detectedToggles[0]).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(detectedToggles[0]);
    expect(detectedToggles[0]).toHaveAttribute('aria-expanded', 'true');
  });
});

describe('RunProfiles panel — empty state', () => {
  it('renders the empty-state hint when there are no profiles', () => {
    useIDEStore.setState({
      runProfiles: [],
      runProfileState: {},
      isLoadingProfiles: false,
      profilesError: null,
    });

    render(<RunProfiles />);

    expect(screen.getByText(/No profiles detected\./i)).toBeInTheDocument();
  });

  it('renders the empty-state hint in Workspace View when the active workspace has no profiles but another does', () => {
    // Active workspace ('frontend') owns zero profiles; another workspace ('go')
    // owns one. The view-aware gate must show the empty hint, not blank.
    useIDEStore.setState({
      runProfiles: [goDetectedProfile], // belongs to workspace 'go'
      runProfileState: {},
      activeWorkspaceId: WS, // workspace view, scoped to 'frontend' (empty)
      runOutputs: {},
      runHistory: {},
      runStartTimestamps: {},
      hiddenProfileIds: [],
      stoppingProfileIds: [],
      restartingProfileIds: [],
      isLoadingProfiles: false,
      profilesError: null,
      toast: null,
    });

    render(<RunProfiles />);

    expect(screen.getByText(/No profiles detected\./i)).toBeInTheDocument();
  });
});

describe('RunProfiles panel — load warnings notice', () => {
  it('protects an unsaved rename after refusal and Reload until the draft is discarded', async () => {
    const user = userEvent.setup();
    const original = { ...pinnedProfile, command: 'make a' };
    const saved = { ...original, command: 'make b' };
    useIDEStore.setState({ runProfiles: [original] });
    useIDEStore.getState().openRunProfileForm({ mode: 'edit', profile: original });
    render(<RunProfiles />);
    const warning = 'Changed on disk. Choose Reload.';
    mockSaveProfile.mockImplementationOnce(async () => {
      useIDEStore
        .getState()
        .setRunProfilesSnapshot([original], {}, undefined, undefined, [warning]);
      throw new Error(warning);
    });
    mockReloadRunProfiles.mockImplementationOnce(async () => {
      useIDEStore.getState().setRunProfilesSnapshot([saved], {}, undefined, undefined, []);
      return { ...reloadSnapshot([]), profiles: [saved] };
    });
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'My draft' } });
    const save = screen.getByRole('button', { name: 'Save' });
    save.focus();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('alert')).toHaveTextContent(warning);
    screen.getByRole('button', { name: 'Reload' }).focus();
    await user.keyboard('{Enter}');
    expect(screen.getByLabelText('Name')).toHaveValue('My draft');
    expect(screen.getByLabelText('Command')).toHaveValue('make a');
    fireEvent.click(save);
    expect(mockSaveProfile).toHaveBeenCalledTimes(1);
    expect(save).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Delete profile' })).toBeNull();
    const discard = screen.getByRole('button', { name: 'Discard draft and load saved profile' });
    expect(panelStatus()).toHaveFocus();
    await user.tab();
    await user.tab();
    await user.tab();
    expect(discard).toHaveFocus();
    const name = screen.getByLabelText<HTMLInputElement>('Name');
    const focusedValues: string[] = [];
    name.addEventListener('focus', () => focusedValues.push(name.value));
    await user.keyboard('{Enter}');
    expect(focusedValues).toEqual([saved.name]);
    expect(screen.getByLabelText('Name')).toHaveFocus();
    expect(screen.getByLabelText('Command')).toHaveValue('make b');
    screen.getByRole('button', { name: 'Save' }).focus();
    await user.keyboard('{Enter}');
    expect(mockSaveProfile).toHaveBeenLastCalledWith(
      expect.objectContaining({ command: 'make b' })
    );
  });

  it.each([{ profiles: [] }, { profiles: [{ ...pinnedProfile, workspaceId: 'other' }] }])(
    'keeps the draft through remount when the original is deleted or moved (%#)',
    async ({ profiles }) => {
      const user = userEvent.setup();
      useIDEStore.setState({ profilesLoadWarnings: ['Choose Reload'] });
      useIDEStore.getState().openRunProfileForm({ mode: 'edit', profile: pinnedProfile });
      const view = render(<RunProfiles />);
      fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Unsaved' } });
      const reload = deferred<unknown>();
      mockReloadRunProfiles.mockReturnValueOnce(reload.promise);
      await user.click(screen.getByRole('button', { name: 'Reload' }));
      expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
      view.unmount();
      await act(async () => reload.resolve({ ...reloadSnapshot([]), profiles }));
      render(<RunProfiles />);
      expect(screen.getByLabelText('Name')).toHaveValue('Unsaved');
      expect(screen.getByText(/unavailable in its original workspace/)).toBeVisible();
      expect(screen.queryByText(/Discard draft and load/)).toBeNull();
      await user.click(screen.getByRole('button', { name: 'Save' }));
      expect(mockSaveProfile).not.toHaveBeenCalled();
      screen.getByRole('button', { name: 'Cancel' }).focus();
      await user.keyboard('{Enter}');
      expect(screen.getByRole('button', { name: 'New profile' })).toHaveFocus();
    }
  );

  it('does not mistake an unrelated event for the reload of the edited profile', async () => {
    const user = userEvent.setup();
    const reload = deferred<unknown>();
    mockReloadRunProfiles.mockReturnValueOnce(reload.promise);
    useIDEStore.setState({ profilesLoadWarnings: ['Choose Reload'] });
    useIDEStore.getState().openRunProfileForm({ mode: 'edit', profile: pinnedProfile });
    render(<RunProfiles />);
    await user.click(screen.getByRole('button', { name: 'Reload' }));
    act(() =>
      useIDEStore
        .getState()
        .setRunProfilesSnapshot([{ ...pinnedProfile }], {}, undefined, undefined, ['Choose Reload'])
    );
    const updated = { ...pinnedProfile, order: 14 };
    await act(async () => reload.resolve({ ...reloadSnapshot([]), profiles: [updated] }));
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  });

  it('keeps a newer restoration of the original when an earlier Reload result arrives last', async () => {
    const user = userEvent.setup();
    const reload = deferred<unknown>();
    mockReloadRunProfiles.mockReturnValueOnce(reload.promise);
    useIDEStore.setState({ profilesLoadWarnings: ['Choose Reload'] });
    useIDEStore.getState().openRunProfileForm({ mode: 'edit', profile: pinnedProfile });
    render(<RunProfiles />);
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'My draft' } });
    await user.click(screen.getByRole('button', { name: 'Reload' }));
    const intermediate = { ...pinnedProfile, command: 'make b' };
    act(() => {
      const store = useIDEStore.getState();
      store.setRunProfilesSnapshot([intermediate], {}, undefined, undefined, []);
      store.setRunProfilesSnapshot([{ ...pinnedProfile }], {}, undefined, undefined, []);
    });
    await act(async () => reload.resolve({ ...reloadSnapshot([]), profiles: [intermediate] }));
    expect(useIDEStore.getState().runProfiles).toEqual([pinnedProfile]);
    expect(screen.getByLabelText('Name')).toHaveValue('My draft');
    expect(screen.queryByText(/Discard draft/)).toBeNull();
  });

  it('does not apply a late Reload or close a new edit with the same ID in another project', async () => {
    const user = userEvent.setup();
    const reload = deferred<unknown>();
    mockReloadRunProfiles.mockReturnValueOnce(reload.promise);
    useIDEStore.setState({ workspaceEpoch: 1, profilesLoadWarnings: ['Choose Reload'] });
    useIDEStore.getState().openRunProfileForm({ mode: 'edit', profile: pinnedProfile });
    render(<RunProfiles />);
    await user.click(screen.getByRole('button', { name: 'Reload' }));
    const other = { ...pinnedProfile, command: 'make other' };
    act(() => {
      const store = useIDEStore.getState();
      store.resetWorkspaceRunState();
      store.setRunProfilesSnapshot([other], {}, 2, undefined, []);
      store.openRunProfileForm({ mode: 'edit', profile: other });
    });
    await act(async () => reload.resolve({ ...reloadSnapshot([]), workspaceEpoch: 1 }));
    expect(useIDEStore.getState().toast).toBeNull();
    expect(screen.getByLabelText('Command')).toHaveValue('make other');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(mockSaveProfile).toHaveBeenCalledWith(
      expect.objectContaining({ command: 'make other' })
    );
  });

  it('does not replay an old result over a newly opened edit in the same project', async () => {
    const user = userEvent.setup();
    const reload = deferred<unknown>();
    mockReloadRunProfiles.mockReturnValueOnce(reload.promise);
    useIDEStore.setState({ profilesLoadWarnings: ['Choose Reload'] });
    useIDEStore.getState().openRunProfileForm({ mode: 'edit', profile: pinnedProfile });
    render(<RunProfiles />);
    await user.click(screen.getByRole('button', { name: 'Reload' }));
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    const newer = { ...pinnedProfile, command: 'make c' };
    act(() => {
      const store = useIDEStore.getState();
      store.setRunProfilesSnapshot([newer], {}, undefined, undefined, []);
      store.openRunProfileForm({ mode: 'edit', profile: newer });
    });
    await act(async () => reload.resolve({ ...reloadSnapshot([]), profiles: [pinnedProfile] }));
    expect(screen.getByLabelText('Command')).toHaveValue('make c');
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
    expect(useIDEStore.getState().runProfiles).toEqual([newer]);
  });

  it('retains edits after a failed Reload and uses the latest event over a late partial result', async () => {
    const user = userEvent.setup();
    const reload = deferred<unknown>();
    mockReloadRunProfiles
      .mockRejectedValueOnce(new Error('offline'))
      .mockReturnValueOnce(reload.promise);
    useIDEStore.setState({ profilesLoadWarnings: ['Choose Reload'] });
    useIDEStore.getState().openRunProfileForm({ mode: 'edit', profile: pinnedProfile });
    render(<RunProfiles />);
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'My rename' } });
    await user.click(screen.getByRole('button', { name: 'Reload' }));
    expect(useIDEStore.getState().toast?.message).toMatch(/offline/);
    expect(screen.getByLabelText('Name')).toHaveValue('My rename');
    await user.click(screen.getByRole('button', { name: 'Reload' }));
    const warnings = ['Another workspace is unreadable'];
    const first = { ...pinnedProfile, command: 'make b' };
    const latest = { ...pinnedProfile, command: 'make c' };
    act(() => {
      const store = useIDEStore.getState();
      store.setRunProfilesSnapshot([first], {}, undefined, undefined, warnings);
      store.setRunProfilesSnapshot([latest], {}, undefined, undefined, warnings);
    });
    await act(async () => reload.resolve({ ...reloadSnapshot(warnings), profiles: [first] }));
    expect(screen.getByLabelText('Name')).toHaveValue('My rename');
    expect(screen.getByText(warnings[0])).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Discard draft and load saved profile' }));
    expect(screen.getByLabelText('Command')).toHaveValue('make c');
    act(() => useIDEStore.getState().setRunProfilesSnapshot([first], {}, undefined, undefined, []));
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    expect(mockSaveProfile).not.toHaveBeenCalled();
  });

  it('clears the refusal alert and allows saving when Reload only changed another profile', async () => {
    const user = userEvent.setup();
    const original = { ...pinnedProfile, command: 'make a' };
    const sibling = { ...detectedProfile, id: 'sibling', name: 'Sibling', command: 'make s1' };
    const updatedSibling = { ...sibling, command: 'make s2' };
    useIDEStore.setState({ runProfiles: [original, sibling] });
    useIDEStore.getState().openRunProfileForm({ mode: 'edit', profile: original });
    render(<RunProfiles />);
    const warning = 'Changed on disk. Choose Reload.';
    mockSaveProfile
      .mockImplementationOnce(async () => {
        useIDEStore
          .getState()
          .setRunProfilesSnapshot([original, sibling], {}, undefined, undefined, [warning]);
        throw new Error(warning);
      })
      .mockResolvedValueOnce({ valid: true, errors: [] });
    mockReloadRunProfiles.mockImplementationOnce(async () => {
      useIDEStore
        .getState()
        .setRunProfilesSnapshot([original, updatedSibling], {}, undefined, undefined, []);
      return { ...reloadSnapshot([]), profiles: [original, updatedSibling] };
    });
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Renamed' } });
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(screen.getByRole('alert')).toHaveTextContent(warning);
    await user.click(screen.getByRole('button', { name: 'Reload' }));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText(/Discard draft/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(mockSaveProfile).toHaveBeenLastCalledWith(expect.objectContaining({ name: 'Renamed' }));
    expect(useIDEStore.getState().runProfileForm).toBeNull();
  });

  it('does not show a Reload error toast if workspace events were paused before Reload rejects', async () => {
    const user = userEvent.setup();
    const reload = deferred<unknown>();
    mockReloadRunProfiles.mockReturnValueOnce(reload.promise);
    useIDEStore.setState({ profilesLoadWarnings: ['Choose Reload'] });
    render(<RunProfiles />);
    await user.click(screen.getByRole('button', { name: 'Reload' }));
    act(() => useIDEStore.getState().pauseRunEvents());
    await act(async () => reload.reject(new Error('no workspace loaded')));
    expect(useIDEStore.getState().toast).toBeNull();
  });

  it('shows the load warnings in the status region and Reload re-reads in place without reopening the workspace', async () => {
    const user = userEvent.setup();
    useIDEStore.setState({
      profilesLoadWarnings: ['Saved profiles could not be loaded'],
      runEventsPaused: false,
    });
    const before = useIDEStore.getState().profilesReloadNonce;

    render(<RunProfiles />);

    expect(screen.getByRole('status')).toHaveTextContent('Saved profiles could not be loaded');
    await user.click(screen.getByRole('button', { name: 'Reload' }));

    expect(mockReloadRunProfiles).toHaveBeenCalledTimes(1);
    await waitFor(() =>
      expect(useIDEStore.getState().toast).toEqual({
        message: 'Run profiles reloaded',
        type: 'info',
      })
    );
    // A clean reload unmounts the button once the snapshot lands, so focus
    // moves to the status region first rather than falling to the document.
    expect(document.activeElement).toBe(screen.getByRole('status'));
    // The full load path (nonce bump) pauses run events and resets live run
    // state; Reload must leave both alone.
    expect(useIDEStore.getState().profilesReloadNonce).toBe(before);
    expect(useIDEStore.getState().runEventsPaused).toBe(false);
  });

  // PR #546 VoiceOver check 9: WebKit rebuilds an element's accessibility
  // object when its display type changes. The live region's wrapper flipped
  // from block to flex as the first warning arrived, so WebKit posted
  // AXLiveRegionCreated for a region that already held the text, and VoiceOver
  // said nothing. jsdom has no accessibility tree, so this pins the cause: the
  // wrapper's declared display is the same with and without warnings.
  it('keeps the live region wrapper display unchanged when warnings appear and clear', () => {
    const css = readFileSync(
      resolve(__dirname, '../../components/RunProfiles/RunProfiles.module.css'),
      'utf8'
    );
    const displayOf = (el: HTMLElement) => {
      let display = 'block';
      for (const cls of Array.from(el.classList)) {
        let rule = '';
        try {
          rule = cssRule(css, `.${cls}`);
        } catch {
          continue;
        }
        const declared = rule.match(/display:\s*([a-z-]+)/)?.[1];
        if (declared) display = declared;
      }
      return display;
    };
    useIDEStore.setState({ profilesLoadWarnings: [], runEventsPaused: false });
    render(<RunProfiles />);
    const region = screen.getByRole('status');
    const wrapper = region.parentElement as HTMLElement;
    const clean = displayOf(wrapper);

    act(() => useIDEStore.setState({ profilesLoadWarnings: ['changed on disk'] }));
    expect(screen.getByRole('status')).toBe(region);
    expect(region.parentElement).toBe(wrapper);
    expect(displayOf(wrapper)).toBe(clean);

    act(() => useIDEStore.setState({ profilesLoadWarnings: [] }));
    expect(displayOf(wrapper)).toBe(clean);
  });

  it('does not change the warning live region while Reload starts and finishes', async () => {
    const user = userEvent.setup();
    const pending = deferred<unknown>();
    mockReloadRunProfiles.mockReturnValueOnce(pending.promise);
    useIDEStore.setState({ profilesLoadWarnings: ['Saved profiles could not be loaded'] });

    render(<RunProfiles />);
    const region = screen.getByRole('status');
    expect(region).toHaveTextContent('Saved profiles could not be loaded');
    const mutations: MutationRecord[] = [];
    const observer = new MutationObserver((records) => mutations.push(...records));
    observer.observe(region, { childList: true, characterData: true, subtree: true });

    try {
      await user.click(screen.getByRole('button', { name: 'Reload' }));
      expect(screen.getByRole('button', { name: 'Reloading…' })).toBeInTheDocument();

      await act(async () => {
        // Reload emits a fresh snapshot even when the warning is unchanged.
        useIDEStore.setState({ profilesLoadWarnings: ['Saved profiles could not be loaded'] });
        pending.resolve(reloadSnapshot(['Saved profiles could not be loaded']));
      });

      expect(screen.getByRole('button', { name: 'Reload' })).toBeInTheDocument();
      expect(screen.getByRole('status')).toBe(region);
      expect(region).toHaveTextContent('Saved profiles could not be loaded');
      expect(mutations.length).toBe(0);
    } finally {
      observer.disconnect();
    }
  });

  it('ignores a second Reload click while the first is still in flight', async () => {
    const user = userEvent.setup();
    const pending = deferred<unknown>();
    mockReloadRunProfiles.mockReturnValueOnce(pending.promise);
    useIDEStore.setState({ profilesLoadWarnings: ['Saved profiles could not be loaded'] });
    const toasts: unknown[] = [];
    const unsubscribe = useIDEStore.subscribe((state, prev) => {
      if (state.toast && state.toast !== prev.toast) toasts.push(state.toast);
    });

    try {
      const { unmount } = render(<RunProfiles />);
      const reload = screen.getByRole('button', { name: 'Reload' });

      await user.click(reload);
      await user.click(reload);

      expect(mockReloadRunProfiles).toHaveBeenCalledTimes(1);
      expect(reload).toHaveAttribute('aria-disabled', 'true');
      expect(reload).toHaveAccessibleName('Reloading…');
      expect(useIDEStore.getState().profilesReloading).toBe(true);

      // The in-flight flag lives in the store, so collapsing and re-expanding
      // the panel mid-reload neither resets it nor allows a second call.
      unmount();
      render(<RunProfiles />);
      const remounted = screen.getByRole('button', { name: 'Reloading…' });
      expect(remounted).toHaveAttribute('aria-disabled', 'true');
      await user.click(remounted);
      expect(mockReloadRunProfiles).toHaveBeenCalledTimes(1);

      await act(async () => {
        pending.resolve(reloadSnapshot([]));
      });

      await waitFor(() => expect(useIDEStore.getState().profilesReloading).toBe(false));
      expect(remounted).toHaveAttribute('aria-disabled', 'false');
      expect(remounted).toHaveAccessibleName('Reload');
      expect(toasts).toEqual([{ message: 'Run profiles reloaded', type: 'info' }]);
    } finally {
      unsubscribe();
    }
  });

  it.each(['Reload', 'Run profile load problems'])(
    'returns focus from %s to the status region when the watcher clears the last warning',
    (name) => {
      useIDEStore.setState({
        profilesLoadWarnings: ['Makefile was not read', 'package.json was not read'],
      });
      render(<RunProfiles />);
      const region = screen.getByRole('status');
      const control = screen.getByRole(name === 'Reload' ? 'button' : 'group', { name });
      control.focus();

      act(() => useIDEStore.setState({ profilesLoadWarnings: ['Makefile was not read'] }));
      expect(control).toHaveFocus();
      act(() => useIDEStore.setState({ profilesLoadWarnings: [] }));

      expect(region).toHaveFocus();
      expect(region).toBeEmptyDOMElement();
      expect(mockReloadRunProfiles).not.toHaveBeenCalled();
    }
  );

  it('keeps focus elsewhere when the watcher clears a warning', () => {
    useIDEStore.setState({ profilesLoadWarnings: ['Makefile was not read'] });
    render(<RunProfiles />);
    screen.getByRole('button', { name: 'Reload' }).focus();
    const filter = screen.getByRole('searchbox', { name: 'Filter run profiles' });
    filter.focus();

    act(() => useIDEStore.setState({ profilesLoadWarnings: [] }));

    expect(filter).toHaveFocus();
  });

  it('does not take focus when the watcher clears an unfocused notice', () => {
    useIDEStore.setState({ profilesLoadWarnings: ['Makefile was not read'] });
    render(<RunProfiles />);
    expect(document.body).toHaveFocus();

    act(() => useIDEStore.setState({ profilesLoadWarnings: [] }));

    expect(document.body).toHaveFocus();
  });

  // The runprofiles:changed event and the call result arrive in either order.
  it('moves focus to the status region when the clean snapshot lands before the reload result', async () => {
    const user = userEvent.setup();
    const pending = deferred<unknown>();
    mockReloadRunProfiles.mockReturnValueOnce(pending.promise);
    useIDEStore.setState({ profilesLoadWarnings: ['Saved profiles could not be loaded'] });

    render(<RunProfiles />);
    await user.click(screen.getByRole('button', { name: 'Reload' }));
    const region = screen.getByRole('status');
    const focus = jest.spyOn(region, 'focus');

    // The event applies the clean snapshot first, unmounting the focused button.
    act(() => {
      useIDEStore.setState({ profilesLoadWarnings: [] });
    });
    expect(screen.queryByRole('button', { name: /Reload/ })).toBeNull();
    expect(region).toHaveFocus();

    await act(async () => {
      pending.resolve(reloadSnapshot([]));
    });

    await waitFor(() => expect(useIDEStore.getState().profilesReloading).toBe(false));
    expect(region).toHaveFocus();
    expect(focus).toHaveBeenCalledTimes(1);
  });

  it('moves focus to the remounted status region after a clean Reload', async () => {
    const user = userEvent.setup();
    const pending = deferred<unknown>();
    mockReloadRunProfiles.mockReturnValueOnce(pending.promise);
    useIDEStore.setState({ profilesLoadWarnings: ['Saved profiles could not be loaded'] });

    const { unmount } = render(<RunProfiles />);
    await user.click(screen.getByRole('button', { name: 'Reload' }));
    unmount();
    render(<RunProfiles />);

    await act(async () => {
      pending.resolve(reloadSnapshot([]));
    });

    await waitFor(() => expect(useIDEStore.getState().profilesReloading).toBe(false));
    expect(document.activeElement).toBe(screen.getByRole('status'));
  });

  it('leaves focus alone after a clean Reload when the user has moved on', async () => {
    const user = userEvent.setup();
    const pending = deferred<unknown>();
    mockReloadRunProfiles.mockReturnValueOnce(pending.promise);
    useIDEStore.setState({ profilesLoadWarnings: ['Saved profiles could not be loaded'] });

    render(<RunProfiles />);
    await user.click(screen.getByRole('button', { name: 'Reload' }));
    const elsewhere = screen.getByRole('button', { name: 'New profile' });
    elsewhere.focus();

    await act(async () => {
      pending.resolve(reloadSnapshot([]));
    });

    await waitFor(() => expect(useIDEStore.getState().profilesReloading).toBe(false));
    expect(document.activeElement).toBe(elsewhere);
  });

  it('says a load problem remains when Reload still cannot read the file', async () => {
    const user = userEvent.setup();
    mockReloadRunProfiles.mockResolvedValueOnce(reloadSnapshot(['still broken']));
    useIDEStore.setState({ profilesLoadWarnings: ['still broken'] });

    render(<RunProfiles />);
    await user.click(screen.getByRole('button', { name: 'Reload' }));

    await waitFor(() =>
      expect(useIDEStore.getState().toast).toEqual({
        message: 'Run profiles reloaded, but a problem remains',
        type: 'error',
      })
    );
    // The runprofiles:changed event, not the handler, applies the snapshot.
    expect(useIDEStore.getState().profilesLoadWarnings).toEqual(['still broken']);
  });

  it('reports a failed Reload in an error toast and still leaves the reload nonce alone', async () => {
    const user = userEvent.setup();
    mockReloadRunProfiles.mockRejectedValueOnce(new Error('disk gone'));
    useIDEStore.setState({ profilesLoadWarnings: ['Saved profiles could not be loaded'] });
    const before = useIDEStore.getState().profilesReloadNonce;

    render(<RunProfiles />);
    await user.click(screen.getByRole('button', { name: 'Reload' }));

    await waitFor(() =>
      expect(useIDEStore.getState().toast).toEqual({
        message: 'Could not reload run profiles: disk gone',
        type: 'error',
      })
    );
    expect(useIDEStore.getState().profilesReloadNonce).toBe(before);
  });

  it('keeps an empty status region and no Reload button when there are no warnings', () => {
    useIDEStore.setState({ profilesLoadWarnings: [] });

    render(<RunProfiles />);

    expect(screen.queryByRole('button', { name: 'Reload' })).toBeNull();
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
  });

  it('keeps the status region in the tree while loading and after a hard load error', () => {
    useIDEStore.setState({ isLoadingProfiles: true });
    const { unmount } = render(<RunProfiles />);
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
    unmount();

    useIDEStore.setState({
      isLoadingProfiles: false,
      profilesError: 'boom',
      profilesLoadWarnings: [],
    });
    render(<RunProfiles />);
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
  });

  it('leaves the live region itself unstyled so it stays in the accessibility tree while empty', () => {
    // display: none on an empty region removes it from the accessibility tree,
    // so a screen reader sees the region and its content appear in one step and
    // may not announce it. The notice wrapper is decorated only with warnings;
    // jsdom resolves no module CSS, so the stylesheet is read too.
    useIDEStore.setState({ profilesLoadWarnings: [] });
    const { unmount } = render(<RunProfiles />);
    expect(screen.getByRole('status')).not.toHaveAttribute('class');
    unmount();

    useIDEStore.setState({ profilesLoadWarnings: ['Saved profiles could not be loaded'] });
    render(<RunProfiles />);
    expect(screen.getByRole('status').parentElement).toHaveClass('loadNotice');

    const css = readFileSync(
      resolve(__dirname, '../../components/RunProfiles/RunProfiles.module.css'),
      'utf8'
    );
    expect(css).not.toMatch(/\.loadNotice:empty/);
  });

  // #697: the notice is a bordered box with a warning triangle, not an amber
  // edge bar. The triangle is a CSS mask on the wrapper, so the live region
  // keeps its place and shape for VoiceOver (see the display test above).
  it('marks the load notice with a warning triangle, not an edge bar', () => {
    const css = readFileSync(
      resolve(__dirname, '../../components/RunProfiles/RunProfiles.module.css'),
      'utf8'
    );
    const notice = cssRule(css, '.loadNotice');
    expect(notice).not.toMatch(/border-left/);
    expect(notice).toMatch(/border:\s*1px solid var\(--surface-border\)/);
    const mark = cssRule(css, '.loadNotice::before');
    expect(mark).toMatch(/position:\s*absolute/);
    expect(mark).toMatch(/background-color:\s*var\(--status-warning\)/);
    // The shared glyph token (tokens.css), with -webkit-mask-* longhands
    // because older WebKit rejects `/ contain` in the `-webkit-mask` shorthand.
    expect(mark).toMatch(/(?:^|[\s;])mask:\s*var\(--glyph-warning\)/);
    expect(mark).toMatch(/-webkit-mask-image:\s*var\(--glyph-warning\)/);
    expect(mark).toMatch(/-webkit-mask-size:\s*contain/);
    expect(mark).not.toMatch(/-webkit-mask:\s*[^;]*\//);
    expect(mark).not.toMatch(/border-radius/);
  });

  const panelStatus = () =>
    screen.getAllByRole('status').find((el) => el.hasAttribute('data-run-profiles-status'));

  it('keeps the status region and Reload mounted while the profile form replaces the list', () => {
    // Saving from the form is exactly what the load refusal blocks, so the
    // notice must not unmount when the form takes the list's place.
    useIDEStore.setState({ profilesLoadWarnings: ['Saved profiles could not be loaded'] });
    useIDEStore.getState().openRunProfileForm({ mode: 'create' });

    render(<RunProfiles />);

    expect(screen.getByRole('button', { name: /^save$/i })).toBeInTheDocument();
    // The form has its own status region, for its workspace-mismatch warning.
    expect(panelStatus()).toHaveTextContent('Saved profiles could not be loaded');
    expect(screen.getByRole('button', { name: 'Reload' })).toBeInTheDocument();
  });

  it('keeps an empty status region in the tree while the profile form is open without warnings', () => {
    useIDEStore.setState({ profilesLoadWarnings: [] });
    useIDEStore.getState().openRunProfileForm({ mode: 'create' });

    render(<RunProfiles />);

    expect(screen.getByRole('button', { name: /^save$/i })).toBeInTheDocument();
    expect(panelStatus()).toBeEmptyDOMElement();
  });

  it('wraps long paths in a warning instead of overflowing the sidebar', () => {
    const css = readFileSync(
      resolve(__dirname, '../../components/RunProfiles/RunProfiles.module.css'),
      'utf8'
    );
    expect(cssRule(css, '.loadNoticeText')).toMatch(/overflow-wrap:\s*anywhere/);
  });

  it('scrolls long or many warnings in a capped box and keeps Reload visible below it', () => {
    useIDEStore.setState({ profilesLoadWarnings: ['first warning', 'second warning'] });

    render(<RunProfiles />);

    const messages = screen.getByText('first warning').parentElement;
    expect(messages).toHaveClass('loadNoticeMessages');
    expect(messages).toContainElement(screen.getByText('second warning'));
    expect(messages).not.toContainElement(screen.getByRole('button', { name: 'Reload' }));

    const css = readFileSync(
      resolve(__dirname, '../../components/RunProfiles/RunProfiles.module.css'),
      'utf8'
    );
    const rule = cssRule(css, '.loadNoticeMessages');
    expect(rule).toMatch(/max-height:\s*\S+/);
    expect(rule).toMatch(/overflow-y:\s*auto/);
  });

  it('puts the capped message scroller in the tab order so the keyboard can scroll it', () => {
    // WebKit does not make an overflow container keyboard-scrollable unless it
    // is focusable.
    useIDEStore.setState({ profilesLoadWarnings: ['Saved profiles could not be loaded'] });

    render(<RunProfiles />);

    const group = screen.getByRole('group', { name: 'Run profile load problems' });
    expect(group).toHaveClass('loadNoticeMessages');
    expect(group.tabIndex).toBe(0);
    expect(screen.getByRole('status')).not.toHaveAttribute('class');

    const css = readFileSync(
      resolve(__dirname, '../../components/RunProfiles/RunProfiles.module.css'),
      'utf8'
    );
    expect(cssRule(css, '.loadNoticeMessages:focus-visible')).toMatch(
      /outline:\s*2px solid var\(--focus-ring\)/
    );
  });

  it('hides warnings left over from the previous load while profiles are loading', () => {
    useIDEStore.setState({ profilesLoadWarnings: ['stale'], isLoadingProfiles: true });

    render(<RunProfiles />);

    expect(screen.queryByRole('button', { name: 'Reload' })).toBeNull();
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
  });

  it('sizes Reload and Retry for their labels with auto width', () => {
    useIDEStore.setState({ profilesLoadWarnings: ['Saved profiles could not be loaded'] });
    const { unmount } = render(<RunProfiles />);
    const reload = screen.getByRole('button', { name: 'Reload' });
    expect(reload).toHaveClass('reloadButton');
    expect(reload.closest('.panelBody')).not.toBeNull();
    unmount();

    useIDEStore.setState({ profilesError: 'boom', profilesLoadWarnings: [] });
    render(<RunProfiles />);
    const retry = screen.getByRole('button', { name: 'Retry' });
    expect(retry).toHaveClass('reloadButton');
    expect(retry.closest('.panelBody')).not.toBeNull();

    const css = readFileSync(
      resolve(__dirname, '../../components/RunProfiles/RunProfiles.module.css'),
      'utf8'
    );
    expect(cssRule(css, '.reloadButton')).toMatch(/width:\s*auto/);
  });

  it('still offers Retry when loading failed outright, and Retry takes the full load path', async () => {
    const user = userEvent.setup();
    useIDEStore.setState({ profilesError: 'boom', profilesLoadWarnings: ['stale'] });
    const before = useIDEStore.getState().profilesReloadNonce;

    render(<RunProfiles />);

    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(useIDEStore.getState().profilesReloadNonce).toBe(before + 1);
    expect(mockReloadRunProfiles).not.toHaveBeenCalled();
  });
});

test('marks the effective run target row as selected', () => {
  useIDEStore.setState({
    runProfiles: [{ id: 'p1', name: 'dev', type: 'single', source: 'user', workspaceId: WS }],
    runProfileState: {},
    hiddenProfileIds: [],
    activeWorkspaceId: WS,
    selectedProfileId: 'p1',
  });
  render(<RunProfiles />);
  const row = screen.getByRole('option', { name: 'dev' });
  expect(row).toHaveAttribute('aria-selected', 'true');
  expect(row).toHaveAttribute('data-selected-target', 'true');
});

describe('RunProfiles 1A — Workspace Wells, Filter & Keyboard Navigation', () => {
  beforeEach(() => {
    useIDEStore.setState({
      runProfiles: [pinnedProfile, detectedProfile, goUserProfile],
      runProfileState: {},
      workspaces: [
        { id: 'project', name: 'Project', relDir: '', accent: 'project' },
        { id: WS, name: 'Frontend', relDir: 'frontend', accent: 'frontend' },
        { id: 'go', name: 'Go', relDir: 'go', accent: 'go' },
      ] as never,
      activeWorkspaceId: 'project',
      selectedProfileId: pinnedProfile.id,
      runOutputs: {},
      runInstanceIdsByProfile: {},
      latestRunInstanceIdByProfile: {},
      runLaunchSeqByInstance: {},
      runHistory: {},
      runStartTimestamps: {},
      hiddenProfileIds: [],
      stoppingProfileIds: [],
      restartingProfileIds: [],
      isLoadingProfiles: false,
      profilesError: null,
      profilesLoadWarnings: [],
      runProfileForm: null,
    });
  });

  it('opens a workspace-prebound create form from the workspace well + button', () => {
    render(<RunProfiles />);
    fireEvent.click(screen.getByRole('button', { name: 'New profile in Go' }));
    expect(useIDEStore.getState().runProfileForm).toEqual({ mode: 'create', workspaceId: 'go' });
  });

  it('keeps Stop all reachable when no row matches and the last profile disappears', async () => {
    useIDEStore.setState({
      ...useIDEStore.getInitialState(),
      activeWorkspaceId: 'project',
      runProfiles: [detectedProfile],
    });
    const store = useIDEStore.getState();
    store.handleRunStatus({
      profileId: detectedProfile.id,
      runInstanceId: 'gone',
      launchSeq: 1,
      state: 'running',
      exitCode: 0,
      stepIdx: 0,
      owner: {
        workspaceId: WS,
        workspaceName: 'Frontend',
        name: detectedProfile.name,
        type: 'single',
      },
    });
    render(<RunProfiles />);
    fireEvent.change(screen.getByLabelText('Filter run profiles'), {
      target: { value: 'no-match' },
    });
    expect(screen.getByRole('button', { name: 'Stop all in Frontend' })).toBeEnabled();
    expect(screen.getByText('No matching profiles')).toBeInTheDocument();
    act(() => store.setRunProfilesSnapshot([], {}, undefined, undefined, []));
    expect(screen.getByText('No profiles detected.')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Stop all in Frontend' }));
    expect(mockStopRunInstance.mock.calls).toEqual([['gone']]);
    expect(mockStopProfile).not.toHaveBeenCalled();
  });

  it('stops all live instances in the workspace, including filtered profiles and pipelines', async () => {
    const dev = pinnedProfile.id;
    const lint = detectedProfile.id;
    const go = goUserProfile.id;
    const pipeline: RunProfile = {
      id: 'ci',
      name: 'CI',
      type: 'compound',
      source: 'user',
      workspaceId: WS,
      workspaceName: 'Frontend',
      steps: [lint],
    };
    useIDEStore.setState({
      runProfiles: [pinnedProfile, detectedProfile, goUserProfile, pipeline],
      runOutputs: {
        first: makeRunOutput(dev, 'running', 'first', 1),
        second: makeRunOutput(dev, 'running', 'second', 2),
        old: makeRunOutput(lint, 'failed', 'old', 3),
        pending: makeRunOutput(lint, 'idle', 'pending', 4),
        other: makeRunOutput(go, 'running', 'other', 5),
      },
      runInstanceIdsByProfile: {
        [dev]: ['first', 'second'],
        [lint]: ['old', 'pending'],
        [go]: ['other'],
      },
      latestRunInstanceIdByProfile: {
        [dev]: 'second',
        [lint]: 'pending',
        [go]: 'other',
        ci: 'aggregate',
      },
      runCompounds: {
        ci: {
          runInstanceId: 'aggregate',
          compoundId: 'ci',
          name: 'CI',
          state: 'running',
          currentStep: 0,
          steps: [],
          stepOutputs: {},
        },
      },
      compoundIdByRunInstance: { aggregate: 'ci' },
    });
    render(<RunProfiles />);
    fireEvent.change(screen.getByLabelText('Filter run profiles'), { target: { value: 'Dev' } });
    await userEvent.click(screen.getByRole('button', { name: 'Stop all in Frontend' }));
    expect(mockStopRunInstance.mock.calls.flat().sort()).toEqual(['first', 'pending', 'second']);
    expect(mockStopProfile.mock.calls).toEqual([['ci']]);
  });

  it('keeps Stop all available when the only matching row is idle', async () => {
    useIDEStore.setState({
      runOutputs: { r1: makeRunOutput(detectedProfile.id, 'running') },
      runInstanceIdsByProfile: { [detectedProfile.id]: ['r1'] },
      latestRunInstanceIdByProfile: { [detectedProfile.id]: 'r1' },
    });
    render(<RunProfiles />);
    fireEvent.change(screen.getByLabelText('Filter run profiles'), { target: { value: 'Dev' } });
    await userEvent.click(screen.getByRole('button', { name: 'Stop all in Frontend' }));
    expect(mockStopRunInstance).toHaveBeenCalledWith('r1');
  });

  it('opens a failure relative to the original working directory under the repository root', () => {
    useIDEStore.setState({
      workspace: { name: 'repo', path: '/repo' },
      runProfiles: [{ ...pinnedProfile, workingDir: 'frontend', workspaceRelDir: 'frontend' }],
      runOutputs: {
        r1: {
          ...makeRunOutput(pinnedProfile.id, 'failed', 'r1', 1, 'src/file.ts:15:2'),
          workingDir: 'frontend',
        },
      },
      runInstanceIdsByProfile: { [pinnedProfile.id]: ['r1'] },
      latestRunInstanceIdByProfile: { [pinnedProfile.id]: 'r1' },
    });
    render(<RunProfiles />);
    fireEvent.click(screen.getByText('src/file.ts:15'));
    expect(navigateToEditorLocation).toHaveBeenCalledWith('/repo/frontend/src/file.ts', 15, 2);
    act(() =>
      useIDEStore.setState({ runProfiles: [{ ...pinnedProfile, workingDir: 'frontend/moved' }] })
    );
    fireEvent.click(screen.getByText('src/file.ts:15'));
    expect(navigateToEditorLocation).toHaveBeenLastCalledWith('/repo/frontend/src/file.ts', 15, 2);
  });

  it('resolves links from a repository-root launch even after the profile moves to a subfolder', () => {
    useIDEStore.setState({
      workspace: { name: 'repo', path: '/repo' },
      runProfiles: [{ ...pinnedProfile, workingDir: 'frontend' }],
      runOutputs: {
        r1: {
          ...makeRunOutput(pinnedProfile.id, 'failed', 'r1', 1, 'src/file.ts:15:2'),
          workingDir: undefined,
        },
      },
      runInstanceIdsByProfile: { [pinnedProfile.id]: ['r1'] },
    });
    render(<RunProfiles />);
    fireEvent.click(screen.getByText('src/file.ts:15'));
    expect(navigateToEditorLocation).toHaveBeenCalledWith('/repo/src/file.ts', 15, 2);
  });

  it('announces only detail moves, keeps focus and runs the inspected profile', async () => {
    const user = userEvent.setup();
    useIDEStore.setState({
      runOutputs: { r1: makeRunOutput(goUserProfile.id, 'failed') },
      runInstanceIdsByProfile: { [goUserProfile.id]: ['r1'] },
    });
    render(<RunProfiles />);
    screen.getByRole('option', { name: 'Dev' }).focus();
    await user.keyboard('{ArrowRight}');
    const detail = screen.getByRole('group', { name: 'Dev, idle' });
    expect(detail).toHaveFocus();
    const status = within(detail).getByRole('status');
    expect(status).toBeEmptyDOMElement();
    const messages: string[] = [];
    // Count clears too: WebKit can report both the clear and the refill
    // with the new text, producing two announcements for a single move.
    const observer = new MutationObserver((records) => {
      for (const record of records) messages.push(record.target.textContent ?? '');
    });
    observer.observe(status, { childList: true, characterData: true, subtree: true });

    await user.keyboard('{ArrowDown}');
    expect(detail).toHaveAccessibleName('Go Test, failed');
    expect(detail).toHaveFocus();
    await user.keyboard('{ArrowUp}');
    expect(detail).toHaveFocus();
    expect(detail).toHaveAccessibleName('Dev, idle');
    observer.disconnect();
    expect(messages).toEqual(['Go Test, failed', 'Dev, idle']);

    await user.keyboard('{ArrowDown}{Enter}{ArrowLeft}');
    expect(mockRestartProfile).toHaveBeenCalledWith(goUserProfile.id);
    expect(useIDEStore.getState().selectedProfileId).toBe(pinnedProfile.id);
    expect(screen.getByRole('option', { name: 'Restart failed profile: Go Test' })).toHaveFocus();
  });

  it('keeps single-profile navigation and state-only refreshes quiet', async () => {
    useIDEStore.setState({ runProfiles: [pinnedProfile] });
    const user = userEvent.setup();
    render(<RunProfiles />);
    screen.getByRole('option', { name: 'Dev' }).focus();
    await user.keyboard('{ArrowRight}{ArrowDown}{ArrowUp}');
    const detail = screen.getByRole('group', { name: 'Dev, idle' });
    act(() =>
      useIDEStore.setState({
        runOutputs: { r1: makeRunOutput(pinnedProfile.id, 'success') },
        runInstanceIdsByProfile: { [pinnedProfile.id]: ['r1'] },
      })
    );
    expect(detail).toHaveAccessibleName('Dev, passed');
    expect(detail).toHaveFocus();
    expect(within(detail).getByRole('status')).toBeEmptyDOMElement();
  });

  it('stops the running profile reached by Up and returns to its row on Escape', async () => {
    const user = userEvent.setup();
    useIDEStore.setState({
      runOutputs: { r1: makeRunOutput(goUserProfile.id, 'running') },
      runInstanceIdsByProfile: { [goUserProfile.id]: ['r1'] },
    });
    render(<RunProfiles />);
    screen.getByRole('option', { name: 'Dev' }).focus();
    await user.keyboard('{ArrowRight}{ArrowUp}');
    const detail = screen.getByRole('group', { name: 'Go Test, running' });
    expect(detail).toHaveFocus();
    await user.keyboard('{Enter}{Escape}');
    expect(mockStopProfile).toHaveBeenCalledWith(goUserProfile.id);
    expect(screen.getByRole('option', { name: 'Stop Go Test' })).toHaveFocus();
    expect(useIDEStore.getState().selectedProfileId).toBe(pinnedProfile.id);
  });

  it('counts only navigable namesakes when announcing identical names and outcomes', async () => {
    const user = userEvent.setup();
    useIDEStore.setState({
      runProfiles: [
        { ...pinnedProfile, id: 'hidden' },
        pinnedProfile,
        { ...goUserProfile, name: 'Dev' },
      ],
      hiddenProfileIds: ['hidden'],
    });
    render(<RunProfiles />);
    screen.getAllByRole('option', { name: 'Dev' })[0].focus();
    await user.keyboard('{ArrowRight}{ArrowDown}');
    const detail = screen.getByRole('group', { name: 'Dev, idle, Go, 2 of 2' });
    const status = within(detail).getByRole('status');
    expect(status).toHaveTextContent('Dev, idle, Go, 2 of 2');
    await user.keyboard('{ArrowUp}');
    expect(detail).toHaveFocus();
    expect(status).toHaveTextContent('Dev, idle, Frontend, 1 of 2');
  });

  it('keeps the run target while inspecting and browsing until explicitly changed', () => {
    render(<RunProfiles />);
    fireEvent.click(screen.getByRole('button', { name: 'Inspect Go Test' }));
    expect(useIDEStore.getState().selectedProfileId).toBe(pinnedProfile.id);
    const detail = document.querySelector('[data-profile-detail]') as HTMLElement;
    fireEvent.keyDown(detail, { key: 'ArrowUp' });
    expect(screen.getByLabelText('More options for Dev')).toBeInTheDocument();
    fireEvent.keyDown(detail, { key: 'ArrowDown' });
    expect(useIDEStore.getState().selectedProfileId).toBe(pinnedProfile.id);
    fireEvent.click(screen.getByLabelText('More options for Go Test'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Set as ⌘R target' }));
    expect(useIDEStore.getState().selectedProfileId).toBe(goUserProfile.id);
  });

  it('keeps the prior target when double-clicking a different row to inspect it', async () => {
    render(<RunProfiles />);
    await userEvent.dblClick(screen.getByRole('option', { name: 'Go Test' }));
    expect(screen.getByLabelText('More options for Go Test')).toBeInTheDocument();
    expect(useIDEStore.getState().selectedProfileId).toBe(pinnedProfile.id);
  });

  it('returns to the inspected row and acts on it independently of the run target', async () => {
    render(<RunProfiles />);
    fireEvent.click(screen.getByRole('button', { name: 'Inspect Go Test' }));
    fireEvent.click(screen.getByRole('button', { name: 'Back to all profiles' }));
    const row = screen.getByRole('option', { name: 'Go Test' });
    await waitFor(() => expect(row).toHaveFocus());
    fireEvent.keyDown(row, { key: 'Enter' });
    expect(mockStartProfile).toHaveBeenCalledWith(goUserProfile.id);
    expect(useIDEStore.getState().selectedProfileId).toBe(pinnedProfile.id);
  });

  it.each(['project', WS])(
    'retains keyboard focus when a detected row moves to Recent in %s view',
    (activeWorkspaceId) => {
      useIDEStore.setState({ activeWorkspaceId });
      render(<RunProfiles />);
      if (activeWorkspaceId === 'project') fireEvent.click(screen.getByText('Detected'));
      const row = screen.getByRole('option', { name: 'Lint' });
      row.focus();
      fireEvent.click(row);
      fireEvent.keyDown(row, { key: 'Enter' });
      expect(mockStartProfile).toHaveBeenCalledWith(detectedProfile.id);
      act(() =>
        useIDEStore.setState({
          runProfileState: { [detectedProfile.id]: { lastRunAt: Date.now() } },
        })
      );
      expect(screen.getByRole('option', { name: 'Lint' })).toHaveFocus();
      fireEvent.keyDown(document.activeElement!, { key: 'ArrowRight' });
      expect(screen.getByLabelText('More options for Lint')).toBeInTheDocument();
    }
  );

  it.each(['project', WS])(
    'restores row focus after activating the nested Run button in %s view',
    async (activeWorkspaceId) => {
      useIDEStore.setState({ activeWorkspaceId });
      const user = userEvent.setup();
      render(<RunProfiles />);
      if (activeWorkspaceId === 'project') await user.click(screen.getByText('Detected'));
      screen.getByRole('button', { name: 'Run Lint' }).focus();
      await user.keyboard('{Enter}');
      expect(mockStartProfile).toHaveBeenCalledWith(detectedProfile.id);
      act(() =>
        useIDEStore.setState({
          runProfileState: { [detectedProfile.id]: { lastRunAt: Date.now() } },
        })
      );
      expect(screen.getByRole('option', { name: 'Lint' })).toHaveFocus();
    }
  );

  it('leaves focus in the filter if the launched row moves after focus has left', () => {
    useIDEStore.setState({ activeWorkspaceId: WS });
    render(<RunProfiles />);
    const row = screen.getByRole('option', { name: 'Lint' });
    row.focus();
    fireEvent.keyDown(row, { key: 'Enter' });
    const filter = screen.getByLabelText('Filter run profiles');
    filter.focus();
    act(() =>
      useIDEStore.setState({ runProfileState: { [detectedProfile.id]: { lastRunAt: Date.now() } } })
    );
    expect(filter).toHaveFocus();
  });

  it('can still run and return to a profile moved from Working Set to Detected during inspection', async () => {
    useIDEStore.setState({ runProfileState: { [detectedProfile.id]: { adopted: true } } });
    const user = userEvent.setup();
    render(<RunProfiles />);
    await user.click(screen.getByRole('button', { name: 'Inspect Lint' }));
    act(() => useIDEStore.setState({ runProfileState: {} }));
    await user.keyboard('{Enter}');
    expect(mockStartProfile).toHaveBeenCalledWith(detectedProfile.id);
    await user.keyboard('{Escape}');
    expect(screen.getByRole('option', { name: 'Lint' })).toHaveFocus();
  });

  it('runs the inspected profile after a rename stops matching the filter', async () => {
    const user = userEvent.setup();
    useIDEStore.setState({ runProfiles: [{ ...pinnedProfile, name: 'Alias' }] });
    render(<RunProfiles />);
    await user.type(screen.getByLabelText('Filter run profiles'), 'Alias');
    await user.click(screen.getByRole('button', { name: 'Inspect Alias' }));
    await user.click(screen.getByRole('button', { name: 'Edit' }));
    const name = screen.getByRole('textbox', { name: 'Name' });
    await user.clear(name);
    await user.type(name, 'Deploy');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    const saved = mockSaveProfile.mock.calls[0][0] as RunProfile;
    act(() => useIDEStore.setState({ runProfiles: [saved] }));
    expect(screen.getByLabelText('More options for Deploy')).toBeInTheDocument();
    await user.keyboard('{Enter}');
    expect(mockStartProfile).toHaveBeenCalledWith(pinnedProfile.id);
    await user.keyboard('{Escape}');
    expect(screen.getByLabelText('Filter run profiles')).toHaveFocus();
    expect(screen.queryByRole('option', { name: 'Deploy' })).not.toBeInTheDocument();
  });

  it('leaves warning scroll keys and Enter alone when profiles are present', () => {
    useIDEStore.setState({ profilesLoadWarnings: ['bad file'] });
    render(<RunProfiles />);
    const messages = screen.getByRole('group', { name: 'Run profile load problems' });
    messages.focus();
    expect(fireEvent.keyDown(messages, { key: 'ArrowDown' })).toBe(true);
    fireEvent.keyDown(messages, { key: 'Enter' });
    expect(mockStartProfile).not.toHaveBeenCalled();
    expect(messages).toHaveFocus();
    expect(useIDEStore.getState().selectedProfileId).toBe(pinnedProfile.id);
  });

  it('keeps a filter on refresh but clears it for a different folder with the same name', () => {
    const workspace = { name: 'repo', path: '/one/repo' };
    useIDEStore.setState({ workspace, runProfiles: [pinnedProfile] });
    render(<RunProfiles />);
    const filter = screen.getByRole('searchbox');
    filter.focus();
    fireEvent.change(filter, { target: { value: 'Dev' } });
    act(() =>
      useIDEStore.setState({
        workspace: { ...workspace },
        workspaceEpoch: 2,
        runProfiles: [pinnedProfile, goUserProfile],
      })
    );
    expect(filter).toHaveValue('Dev');
    expect(screen.getByText('2 total')).toBeInTheDocument();
    expect(screen.getAllByRole('option')).toHaveLength(1);

    act(() =>
      useIDEStore.setState({
        workspace: { name: 'repo', path: '/two/repo' },
        runProfiles: [goUserProfile],
      })
    );
    expect(filter).toHaveFocus();
    expect(filter).toHaveValue('');
    expect(screen.getByText('1 total')).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Go Test' })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: 'Dev' })).not.toBeInTheDocument();
    fireEvent.change(filter, { target: { value: 'missing' } });
    expect(screen.getByText('No matching profiles')).toBeInTheDocument();
    act(() =>
      useIDEStore.setState({ workspace: { name: 'empty', path: '/empty' }, runProfiles: [] })
    );
    expect(filter).toHaveValue('');
    expect(screen.getByText('0 total')).toBeInTheDocument();
    expect(screen.getByText('No profiles detected.')).toBeInTheDocument();
  });

  it('reports an empty workspace even with a nonempty filter', () => {
    useIDEStore.setState({ activeWorkspaceId: WS, runProfiles: [goUserProfile] });
    render(<RunProfiles />);
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'missing' } });
    expect(screen.getByText('No profiles detected.')).toBeInTheDocument();
    expect(screen.queryByText('No matching profiles')).not.toBeInTheDocument();
  });

  it('returns focus to the filter when a folder change removes focused details', async () => {
    const user = userEvent.setup();
    useIDEStore.setState({ workspace: { name: 'repo', path: '/repo' } });
    render(<RunProfiles />);
    screen.getByRole('option', { name: 'Dev' }).focus();
    await user.keyboard('{ArrowRight}');
    expect(document.activeElement).toHaveAttribute('data-profile-detail', pinnedProfile.id);
    act(() => {
      useIDEStore.getState().resetWorkspaceRunState();
      useIDEStore.getState().setWorkspace({ name: 'other', path: '/other' });
    });
    expect(screen.getByRole('searchbox')).toHaveFocus();
    expect(screen.getByText('No profiles detected.')).toBeInTheDocument();
  });

  it('leaves filtered details on folder change even when a profile ID is reused', async () => {
    const user = userEvent.setup();
    useIDEStore.setState({ workspace: { name: 'repo', path: '/repo' } });
    render(<RunProfiles />);
    await user.type(screen.getByRole('searchbox'), 'test');
    screen.getByRole('option', { name: 'Go Test' }).focus();
    await user.keyboard('{ArrowRight}{ArrowLeft}');
    expect(screen.getByRole('searchbox')).toHaveValue('test');
    expect(screen.getByRole('option', { name: 'Go Test' })).toHaveFocus();
    await user.keyboard('{ArrowRight}');
    expect(screen.getByLabelText('More options for Go Test')).toBeInTheDocument();
    const outside = screen.getByRole('button', { name: 'New profile' });
    outside.focus();
    act(() => {
      useIDEStore.getState().resetWorkspaceRunState();
      useIDEStore.getState().setWorkspace({ name: 'repo-next', path: '/repo-next' });
    });
    act(() => useIDEStore.setState({ runProfiles: [{ ...goUserProfile, name: 'Ship' }] }));
    expect(screen.getByRole('searchbox')).toHaveValue('');
    expect(screen.getByRole('option', { name: 'Ship' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Back to all profiles')).not.toBeInTheDocument();
    expect(outside).toHaveFocus();
    expect(useIDEStore.getState().selectedProfileId).toBeNull();
    expect(mockStartProfile).not.toHaveBeenCalled();
  });

  it('filters profiles live and supports ArrowDown, ArrowRight, ArrowLeft, and Enter', () => {
    render(<RunProfiles />);
    const devRow = screen.getByRole('option', { name: 'Dev' });
    devRow.focus();

    fireEvent.keyDown(devRow, { key: 'ArrowDown' });
    expect(useIDEStore.getState().selectedProfileId).toBe(goUserProfile.id);

    const goRow = screen.getByRole('option', { name: 'Go Test' });
    fireEvent.keyDown(goRow, { key: 'Enter' });
    expect(mockStartProfile).toHaveBeenCalledWith(goUserProfile.id);

    fireEvent.keyDown(goRow, { key: 'ArrowRight' });
    expect(screen.getByRole('button', { name: 'Back to all profiles' })).toBeInTheDocument();

    const detail = document.querySelector('[data-profile-detail]') as HTMLElement;
    fireEvent.keyDown(detail, { key: 'ArrowLeft' });
    expect(screen.queryByRole('button', { name: 'Back to all profiles' })).not.toBeInTheDocument();

    const filter = screen.getByLabelText('Filter run profiles');
    fireEvent.change(filter, { target: { value: 'go test' } });
    expect(screen.getByRole('option', { name: 'Go Test' })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: 'Dev' })).not.toBeInTheDocument();
  });
});

describe('RunProfiles panel — create form', () => {
  it('opens the create form from the header + button', () => {
    render(<RunProfiles />);
    fireEvent.click(screen.getByRole('button', { name: /new profile/i }));
    expect(useIDEStore.getState().runProfileForm).toEqual({ mode: 'create' });
    expect(screen.getByRole('button', { name: /^save$/i })).toBeInTheDocument();
  });

  it('renders the form instead of the list when a form is active', () => {
    useIDEStore.getState().openRunProfileForm({ mode: 'create' });
    render(<RunProfiles />);
    expect(screen.queryByRole('button', { name: /new profile/i })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^save$/i })).toBeInTheDocument();
  });
});

describe('RunProfiles panel — hidden section', () => {
  it('does not show hidden profiles from other workspaces in Workspace view', () => {
    useIDEStore.setState({
      runProfiles: [pinnedProfile, detectedProfile, goUserProfile],
      runProfileState: {},
      activeWorkspaceId: WS,
      hiddenProfileIds: [goUserProfile.id],
      runOutputs: {},
      runHistory: {},
      runStartTimestamps: {},
      stoppingProfileIds: [],
      restartingProfileIds: [],
      isLoadingProfiles: false,
      profilesError: null,
      toast: null,
    });

    render(<RunProfiles />);

    expect(screen.queryByText('Hidden')).not.toBeInTheDocument();
    expect(screen.queryByText('Go Test')).not.toBeInTheDocument();
  });
});

describe('RunProfiles panel — view toggle', () => {
  it('renders a Workspace/Project segmented toggle and switching to Project drives setTreeViewMode', async () => {
    const user = userEvent.setup();
    // Provide a real non-project workspace so the Workspace segment is enabled
    // and setTreeViewMode('workspace') has a valid target.
    useIDEStore.setState({
      runProfiles: allProfiles,
      runProfileState: profileState,
      workspaces: [
        { id: 'project', name: 'Project', relDir: '', accent: 'project' },
        { id: WS, name: 'Frontend', relDir: 'frontend', accent: 'frontend' },
      ] as never,
      activeWorkspaceId: WS, // start in workspace view
      runOutputs: {},
      runHistory: {},
      runStartTimestamps: {},
      hiddenProfileIds: [],
      stoppingProfileIds: [],
      restartingProfileIds: [],
      isLoadingProfiles: false,
      profilesError: null,
      toast: null,
    });

    render(<RunProfiles />);

    const projectBtn = screen.getByRole('button', { name: 'Project' });
    const workspaceBtn = screen.getByRole('button', { name: 'Workspace' });
    expect(projectBtn).toBeInTheDocument();
    expect(workspaceBtn).toBeInTheDocument();
    // Currently in workspace view
    expect(workspaceBtn).toHaveAttribute('aria-pressed', 'true');
    expect(projectBtn).toHaveAttribute('aria-pressed', 'false');

    await user.click(projectBtn);

    // setTreeViewMode('project') sets activeWorkspaceId to 'project'
    expect(useIDEStore.getState().activeWorkspaceId).toBe('project');
    expect(screen.getByRole('button', { name: 'Project' })).toHaveAttribute('aria-pressed', 'true');
  });
});

// #552: the form replaces the list and New profile while it is open, so every way
// of closing it unmounts the focused control, and WebKit leaves focus on <body>.
describe('RunProfiles panel — focus after the profile form closes', () => {
  beforeEach(() => {
    useIDEStore.setState({ runProfileForm: null });
  });

  const newProfile = () => screen.getByRole('button', { name: 'New profile' });

  it('returns focus to New profile when a create form is cancelled', async () => {
    const user = userEvent.setup();
    render(<RunProfiles />);
    expect(newProfile()).not.toHaveFocus();
    await user.click(newProfile());
    await user.click(screen.getByRole('button', { name: 'Cancel' }));

    expect(newProfile()).toHaveFocus();
  });

  // Not to the profile's card: a save, reassignment or delete is followed by
  // runprofiles:changed, which can remove or remount the card after it was
  // focused, and Back can close the form while such a write is still in flight.
  it('returns focus to New profile when an edit form goes back', async () => {
    const user = userEvent.setup();
    render(<RunProfiles />);
    act(() => useIDEStore.getState().openRunProfileForm({ mode: 'edit', profile: pinnedProfile }));
    await user.click(screen.getByRole('button', { name: 'Back to profiles' }));

    expect(newProfile()).toHaveFocus();
  });

  it('returns focus to New profile after a save', async () => {
    const user = userEvent.setup();
    render(<RunProfiles />);
    act(() => useIDEStore.getState().openRunProfileForm({ mode: 'edit', profile: pinnedProfile }));
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(useIDEStore.getState().runProfileForm).toBeNull());
    expect(newProfile()).toHaveFocus();
  });

  it('returns focus to New profile after a delete', async () => {
    const user = userEvent.setup();
    render(<RunProfiles />);
    act(() => useIDEStore.getState().openRunProfileForm({ mode: 'edit', profile: pinnedProfile }));
    await user.click(screen.getByRole('button', { name: 'Delete profile' }));
    await user.click(screen.getByRole('button', { name: 'Confirm delete' }));

    await waitFor(() => expect(useIDEStore.getState().runProfileForm).toBeNull());
    expect(newProfile()).toHaveFocus();
  });

  it.each(['Save', 'Save as new', 'Delete profile'] as const)(
    'preserves pending %s ownership and closes after panel unmount/remount',
    async (action) => {
      const user = userEvent.setup();
      const pending = deferred<void>();
      if (action === 'Delete profile') {
        mockDeleteProfile.mockReturnValueOnce(pending.promise);
      } else {
        mockSaveProfile.mockReturnValueOnce(pending.promise.then(() => ({ valid: true })));
      }
      useIDEStore.setState({ runProfiles: [pinnedProfile, detectedProfile] });
      useIDEStore.getState().openRunProfileForm({ mode: 'edit', profile: pinnedProfile });
      const firstView = render(<RunProfiles />);
      fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'In-flight edit' } });
      if (action === 'Save as new') {
        await user.click(screen.getByRole('button', { name: 'Pipeline' }));
        fireEvent.change(screen.getByLabelText('Add pipeline step'), {
          target: { value: detectedProfile.id },
        });
      }
      await user.click(screen.getByRole('button', { name: action }));
      if (action === 'Delete profile') {
        await user.click(screen.getByRole('button', { name: 'Confirm delete' }));
      }
      // Collapse and reopen while still pending: draft stays intact and duplicate submits are ignored.
      firstView.unmount();
      const midView = render(<RunProfiles />);
      expect(screen.getByLabelText('Name')).toHaveValue('In-flight edit');
      const savingBtn = screen.getByRole('button', { name: 'Saving' });
      expect(savingBtn).toHaveAttribute('aria-disabled', 'true');
      fireEvent.click(savingBtn);
      expect(
        action === 'Delete profile' ? mockDeleteProfile : mockSaveProfile
      ).toHaveBeenCalledTimes(1);
      // Unmount again before completion, then resolve with the updated snapshot.
      midView.unmount();
      await act(async () => {
        if (action === 'Delete profile') {
          useIDEStore
            .getState()
            .setRunProfilesSnapshot([detectedProfile], {}, undefined, undefined, []);
        } else if (action === 'Save') {
          useIDEStore
            .getState()
            .setRunProfilesSnapshot(
              [{ ...pinnedProfile, name: 'In-flight edit' }, detectedProfile],
              {},
              undefined,
              undefined,
              []
            );
        }
        pending.resolve();
      });
      expect(useIDEStore.getState().runProfileForm).toBeNull();
      render(<RunProfiles />);
      expect(screen.queryByLabelText('Name')).toBeNull();
    }
  );

  it('recovers cleanly when Save fails while the panel is unmounted', async () => {
    const user = userEvent.setup();
    const pending = deferred<unknown>();
    mockSaveProfile
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce({ valid: true, errors: [] });
    useIDEStore.setState({ runProfiles: [pinnedProfile] });
    useIDEStore.getState().openRunProfileForm({ mode: 'edit', profile: pinnedProfile });
    const view = render(<RunProfiles />);
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Draft on error' } });
    await user.click(screen.getByRole('button', { name: 'Save' }));
    view.unmount();
    await act(async () => pending.reject(new Error('disk full')));
    render(<RunProfiles />);
    expect(screen.getByLabelText('Name')).toHaveValue('Draft on error');
    expect(screen.getByRole('alert')).toHaveTextContent('disk full');
    const save = screen.getByRole('button', { name: 'Save' });
    expect(save).toHaveAttribute('aria-disabled', 'false');
    await user.click(save);
    expect(useIDEStore.getState().runProfileForm).toBeNull();
  });

  it.each(['Save', 'Delete profile'])(
    'keeps a new draft when an earlier %s finishes late',
    async (action) => {
      const user = userEvent.setup();
      const pending = deferred<void>();
      if (action === 'Save')
        mockSaveProfile.mockReturnValueOnce(pending.promise.then(() => ({ valid: true })));
      else mockDeleteProfile.mockReturnValueOnce(pending.promise);
      useIDEStore.getState().openRunProfileForm({ mode: 'edit', profile: pinnedProfile });
      render(<RunProfiles />);
      await user.click(screen.getByRole('button', { name: action }));
      if (action !== 'Save')
        await user.click(screen.getByRole('button', { name: 'Confirm delete' }));
      await user.click(screen.getByRole('button', { name: 'Back to profiles' }));
      act(() => {
        const store = useIDEStore.getState();
        const newer = { ...pinnedProfile, command: 'make b' };
        store.setRunProfilesSnapshot([newer], {}, 2, undefined, []);
        store.openRunProfileForm({ mode: 'edit', profile: newer });
      });
      fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'New draft' } });
      await act(async () => pending.resolve());
      expect(screen.queryByLabelText('Name')).toHaveValue('New draft');
    }
  );

  it('keeps focus outside Profile Detail when an edit finishes after the user moves on', async () => {
    const user = userEvent.setup();
    const save = deferred<unknown>();
    mockSaveProfile.mockReturnValueOnce(save.promise);
    render(
      <>
        <button type="button">Outside</button>
        <RunProfiles />
      </>
    );
    await user.click(screen.getByRole('button', { name: 'Inspect Dev' }));
    await user.click(screen.getByRole('button', { name: 'Edit' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    const outside = screen.getByRole('button', { name: 'Outside' });
    await user.click(outside);
    await act(async () => save.resolve({ valid: true, errors: [] }));
    expect(screen.getByLabelText('More options for Dev')).toBeInTheDocument();
    expect(outside).toHaveFocus();
  });

  it('leaves focus alone when the form closes while focus is elsewhere', async () => {
    const user = userEvent.setup();
    render(
      <>
        <button type="button">Outside</button>
        <RunProfiles />
      </>
    );
    await user.click(newProfile());
    const outside = screen.getByRole('button', { name: 'Outside' });
    outside.focus();
    act(() => useIDEStore.getState().closeRunProfileForm());

    expect(outside).toHaveFocus();
  });
});
