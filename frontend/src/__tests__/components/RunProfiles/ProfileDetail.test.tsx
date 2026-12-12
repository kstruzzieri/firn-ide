import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  ProfileDetail,
  type ProfileDetailProps,
} from '../../../components/RunProfiles/ProfileDetail';
import { useIDEStore } from '../../../stores/ideStore';
import { useGolemStore } from '../../../stores/golemStore';
import { normalizeSnapshot } from '../../../hooks/useRunProfiles';
import { useDraftStore } from '../../../golem/draftStore';
import type { RunProfile } from '../../../types/runProfile';
import { ALL_PROFILES_ID, type RunOutput } from '../../../types/runOutput';
import {
  AdoptRunProfile,
  runhistory,
  UnadoptRunProfile,
  PinRunProfile,
  UnpinRunProfile,
} from '../../../wails/bindings';

const mockStart = jest.fn<Promise<void>, [string]>(() => Promise.resolve());
const mockStop = jest.fn<Promise<void>, [string]>(() => Promise.resolve());
const mockRestart = jest.fn<Promise<void>, [string]>(() => Promise.resolve());
const mockSetActiveVariant = jest.fn<Promise<void>, [string, string]>(() => Promise.resolve());
const mockBrowserOpenURL = jest.fn();

jest.mock('../../../wails/bindings', () => ({
  runhistory: jest.requireActual('../../../wails/bindings').runhistory,
  StartRunProfile: (id: string) => mockStart(id),
  StopRunProfile: (id: string) => mockStop(id),
  RestartRunProfile: (id: string) => mockRestart(id),
  SetActiveVariant: (id: string, variant: string) => mockSetActiveVariant(id, variant),
  PinRunProfile: jest.fn(() => Promise.resolve()),
  UnpinRunProfile: jest.fn(() => Promise.resolve()),
  AdoptRunProfile: jest.fn(() => Promise.resolve()),
  UnadoptRunProfile: jest.fn(() => Promise.resolve()),
  FocusGolemWindow: jest.fn(() => Promise.resolve()),
}));

jest.mock('../../../wails/runtime', () => ({
  BrowserOpenURL: (url: string) => mockBrowserOpenURL(url),
}));

const failedProfile: RunProfile = {
  id: 'p-go',
  name: 'go test ./provider/...',
  type: 'single',
  source: 'user',
  command: 'go test -race ./provider/...',
  workingDir: 'provider',
  workspaceId: 'ws-go',
  workspaceName: 'go-llm',
  envVariants: [{ name: 'local', envFile: '.env.local' }],
  activeVariant: 'local',
};

const failedOutput: RunOutput = {
  profileId: 'p-go',
  runInstanceId: 'r2',
  state: 'failed',
  exitCode: 1,
  entries: [{ stream: 'stderr', text: 'provider/admission_test.go:148: fail', timestamp: 100 }],
};

function detailProps(overrides: Partial<ProfileDetailProps> = {}): ProfileDetailProps {
  return {
    profile: failedProfile,
    workspaceName: 'go-llm',
    workspaceAccent: 'go',
    visualState: 'failed',
    runOutput: failedOutput,
    compoundRun: undefined,
    runHistory: [{ state: 'failed', duration: 4200, timestamp: Date.now() - 5000 }],
    isSelectedTarget: false,
    canRunAnother: false,
    liveRunCount: 0,
    allProfiles: [failedProfile],
    onBack: jest.fn(),
    onFocusOutput: useIDEStore.getState().focusProfileOutput,
    ...overrides,
  };
}

describe('ProfileDetail', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    useDraftStore.getState().installAll({});
    useIDEStore.setState({
      ...useIDEStore.getInitialState(),
      activeWorkspaceId: 'ws-go',
      runInstanceIdsByProfile: { 'p-go': ['r1', 'r2'] },
      runOutputViewMode: 'merged',
      activeRunOutputId: null,
      runHistorySummaries: {
        'h-1': {
          historyId: 'h-1',
          kind: runhistory.RecordKind.RecordKindOrdinary,
          profileId: 'p-go',
          profileName: 'go test ./provider/...',
          state: 'success',
          exitCode: 0,
          startedAt: 1000,
          completedAt: 4200,
          outputAvailable: true,
        },
      },
    });
    useGolemStore.setState({
      windowState: {
        mode: 'docked',
        phase: 'closed',
        instance: 0,
        restorePending: false,
        stateRevision: 1,
        handoff: 0,
      },
      bridgePhase: 'ready',
      selectedConversationId: 'ws.c1',
      hydratedIdentity: { repoEpoch: 1, workspaceId: 'ws-go', conversationId: 'ws' },
      conversations: {
        'ws.c1': {
          identity: { repoEpoch: 1, workspaceId: 'ws-go', conversationId: 'ws.c1' },
        } as never,
      },
    });
  });

  it('renders Ask Golem, Diff, and more options on a failed profile', () => {
    const onFocusOutput = jest.fn();
    render(<ProfileDetail {...detailProps({ onFocusOutput })} />);

    // Ask Golem icon button seeds Golem draft
    fireEvent.click(screen.getByRole('button', { name: 'Ask Golem to diagnose failure' }));
    expect(useDraftStore.getState().drafts['ws.c1']).toContain('admission_test.go:148');

    // Diff icon button focuses output and switches Output dock to diff mode
    fireEvent.click(screen.getByRole('button', { name: 'Diff against previous run' }));
    expect(onFocusOutput).toHaveBeenCalledWith('p-go');
    expect(useIDEStore.getState().runOutputViewMode).toBe('diff');

    // More options menu exposes Set as Cmd+R target
    fireEvent.click(screen.getByRole('button', { name: /More options/i }));
    fireEvent.click(screen.getByRole('menuitem', { name: /Set as ⌘R target/i }));
    expect(useIDEStore.getState().selectedProfileId).toBe('p-go');
  });

  it.each([
    ['diff', 'merged'],
    ['timeline', 'merged'],
    ['lanes', 'lanes'],
  ] as const)(
    'opens archived output from %s in %s mode and reveals the dock',
    (mode, expectedMode) => {
      useIDEStore.setState({
        activeRunOutputId: mode === 'timeline' ? ALL_PROFILES_ID : 'r2',
        runOutputViewMode: mode,
        activeTerminalTab: 'terminal',
        isBottomPanelCollapsed: true,
        isFilesPanelCollapsed: true,
        centerReveal: 'golem',
      });
      render(<ProfileDetail {...detailProps()} />);

      fireEvent.click(screen.getByTitle('View archived run output'));

      expect(useIDEStore.getState()).toMatchObject({
        activeRunOutputId: 'history:h-1',
        runOutputViewMode: expectedMode,
        activeTerminalTab: 'output',
        isBottomPanelCollapsed: false,
        isFilesPanelCollapsed: false,
        centerReveal: 'files',
      });
    }
  );

  it('shows the newest five readable runs first and opens the clicked archive', () => {
    const summary = useIDEStore.getState().runHistorySummaries['h-1'];
    const archives = Array.from({ length: 6 }, (_, i) => ({
      ...summary,
      historyId: `h-${i + 1}`,
      completedAt: summary.completedAt + i * 1000,
    }));
    useIDEStore.setState({
      runHistorySummaries: {
        ...Object.fromEntries(archives.map((entry) => [entry.historyId, entry])),
        redacted: { ...summary, historyId: 'redacted', completedAt: 10000, outputAvailable: false },
        step: {
          ...summary,
          historyId: 'step',
          completedAt: 11000,
          kind: runhistory.RecordKind.RecordKindCompoundStep,
        },
      },
    });
    render(<ProfileDetail {...detailProps()} />);

    const rows = screen.getAllByTitle('View archived run output');
    expect(rows).toHaveLength(5);
    fireEvent.click(rows[0]);
    expect(useIDEStore.getState().activeRunOutputId).toBe('history:h-6');
    fireEvent.click(rows[4]);
    expect(useIDEStore.getState().activeRunOutputId).toBe('history:h-2');
  });

  it('opens plain output from the header or preview even after a diff', () => {
    render(<ProfileDetail {...detailProps()} />);
    for (const name of ['Open in Output panel', /Open full output for/]) {
      fireEvent.click(screen.getByRole('button', { name: 'Diff against previous run' }));
      expect(useIDEStore.getState().runOutputViewMode).toBe('diff');
      fireEvent.click(screen.getByRole('button', { name }));
      expect(useIDEStore.getState().runOutputViewMode).toBe('merged');
    }
  });

  it('diffs the latest launch against the first even if only the first is still running', () => {
    const running: RunOutput = { ...failedOutput, runInstanceId: 'r1', state: 'running' };
    useIDEStore.setState({
      runOutputs: { r1: running, r2: failedOutput },
      runLaunchSeqByInstance: { r1: 1, r2: 2 },
      latestRunInstanceIdByProfile: { 'p-go': 'r2' },
    });
    render(
      <ProfileDetail
        {...detailProps({ runOutput: running, visualState: 'running', liveRunCount: 1 })}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: 'Diff last 2' }));
    expect(useIDEStore.getState()).toMatchObject({
      activeRunOutputId: 'r2',
      runOutputViewMode: 'diff',
      activeTerminalTab: 'output',
    });
  });

  it.each(['single', 'compound'] as const)(
    'omits adoption and destructive unpin for user-created %s profiles',
    (type) => {
      render(<ProfileDetail {...detailProps({ profile: { ...failedProfile, type } })} />);
      fireEvent.click(screen.getByRole('button', { name: /More options/i }));
      expect(screen.queryByRole('menuitem', { name: /Working Set/i })).not.toBeInTheDocument();
      expect(screen.queryByRole('menuitem', { name: /pin profile/i })).not.toBeInTheDocument();
    }
  );

  it('offers Working Set actions only for detected commands and keeps unpin for their pinned copies', () => {
    const profile: RunProfile = { ...failedProfile, id: 'detected-go-test', source: 'detected' };
    const open = () => fireEvent.click(screen.getByRole('button', { name: /More options/i }));
    const { rerender } = render(<ProfileDetail {...detailProps({ profile })} />);
    open();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Add to Working Set' }));
    expect(AdoptRunProfile).toHaveBeenCalledWith(profile.id);
    act(() => useIDEStore.getState().adoptProfileLocal(profile.id));
    open();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Remove from Working Set' }));
    expect(UnadoptRunProfile).toHaveBeenCalledWith(profile.id);
    act(() => useIDEStore.getState().unadoptProfileLocal(profile.id));
    open();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Pin profile' }));
    expect(PinRunProfile).toHaveBeenCalledWith(profile.id);
    const saved = { ...profile, source: 'user' };
    const refresh = (pinnedProfileIds: string[]) => {
      const [updated] = normalizeSnapshot({ profiles: [saved], pinnedProfileIds }).profiles;
      rerender(<ProfileDetail {...detailProps({ profile: updated })} />);
    };
    refresh([profile.id]);
    open();
    expect(screen.queryByRole('menuitem', { name: /Working Set/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Unpin profile' }));
    expect(UnpinRunProfile).toHaveBeenCalledWith(profile.id);

    // The saved ID keeps its detected- prefix if the script disappears.
    refresh([]);
    open();
    expect(screen.queryByRole('menuitem', { name: 'Unpin profile' })).not.toBeInTheDocument();
  });

  it('lets a saved profile clear a previous adoption without offering adoption again', () => {
    render(<ProfileDetail {...detailProps()} />);
    const more = screen.getByRole('button', { name: /More options/i });
    act(() => useIDEStore.getState().adoptProfileLocal(failedProfile.id));
    fireEvent.click(more);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Remove from Working Set' }));
    expect(UnadoptRunProfile).toHaveBeenCalledWith(failedProfile.id);
    act(() => useIDEStore.getState().unadoptProfileLocal(failedProfile.id));
    fireEvent.click(more);
    expect(screen.queryByRole('menuitem', { name: /Working Set/ })).not.toBeInTheDocument();
  });

  it('keeps arrow keys inside the options menu and restores trigger focus on Escape', async () => {
    const user = userEvent.setup();
    const parent = jest.fn();
    render(
      <div onKeyDown={parent}>
        <ProfileDetail {...detailProps()} />
      </div>
    );
    const trigger = screen.getByRole('button', { name: /More options/i });
    trigger.focus();
    await user.keyboard('{ArrowDown}');
    const items = screen.getAllByRole('menuitem');
    expect(items[0]).toHaveFocus();
    await user.keyboard('{ArrowDown}');
    expect(items[1]).toHaveFocus();
    await user.keyboard('{ArrowUp}{ArrowUp}');
    expect(items.at(-1)).toHaveFocus();
    await user.keyboard('{ArrowLeft}{Escape}');
    expect(parent).not.toHaveBeenCalled();
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it('activates the focused menu command without forwarding Enter to the panel', async () => {
    const user = userEvent.setup();
    const parent = jest.fn();
    const onFocusOutput = jest.fn();
    render(
      <div onKeyDown={parent}>
        <ProfileDetail {...detailProps({ onFocusOutput })} />
      </div>
    );
    const trigger = screen.getByRole('button', { name: /More options/i });
    await user.click(trigger);
    await user.keyboard('{ArrowDown}{Enter}');
    expect(parent).not.toHaveBeenCalled();
    expect(onFocusOutput).toHaveBeenCalledWith(failedProfile.id);
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it('opens a detected loopback endpoint in the browser when running', () => {
    render(
      <ProfileDetail
        profile={failedProfile}
        workspaceName="go-llm"
        workspaceAccent="go"
        visualState="running"
        runOutput={{
          ...failedOutput,
          state: 'running',
          exitCode: 0,
          entries: [
            { stream: 'stdout', text: 'listening on http://127.0.0.1:34115', timestamp: 1 },
          ],
        }}
        compoundRun={undefined}
        runHistory={[]}
        isSelectedTarget={true}
        canRunAnother={true}
        liveRunCount={1}
        allProfiles={[failedProfile]}
        onBack={jest.fn()}
        onFocusOutput={jest.fn()}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: ':34115' }));
    expect(mockBrowserOpenURL).toHaveBeenCalledWith('http://127.0.0.1:34115');
  });
});
