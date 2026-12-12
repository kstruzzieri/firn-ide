import { act, fireEvent, render, screen } from '@testing-library/react';
import { ProfileDetail } from '../../../components/RunProfiles/ProfileDetail';
import { useIDEStore } from '../../../stores/ideStore';
import { useGolemStore } from '../../../stores/golemStore';
import { useDraftStore } from '../../../golem/draftStore';
import type { RunProfile } from '../../../types/runProfile';
import { ALL_PROFILES_ID, type RunOutput } from '../../../types/runOutput';
import { AdoptRunProfile, runhistory, UnadoptRunProfile } from '../../../wails/bindings';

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

describe('ProfileDetail', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    useDraftStore.getState().installAll({});
    useIDEStore.setState({
      runProfileState: {},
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
      selectedConversationId: 'ws.c1',
      conversations: { 'ws.c1': {} as never },
    });
  });

  function renderFailedProfile(onFocusOutput = useIDEStore.getState().focusProfileOutput) {
    render(
      <ProfileDetail
        profile={failedProfile}
        workspaceName="go-llm"
        workspaceAccent="go"
        visualState="failed"
        runOutput={failedOutput}
        compoundRun={undefined}
        runHistory={[{ state: 'failed', duration: 4200, timestamp: Date.now() - 5000 }]}
        isSelectedTarget={false}
        canRunAnother={false}
        liveRunCount={0}
        allProfiles={[failedProfile]}
        onBack={jest.fn()}
        onFocusOutput={onFocusOutput}
      />
    );
  }

  it('renders Ask Golem, Diff, and more options on a failed profile', () => {
    const onFocusOutput = jest.fn();
    renderFailedProfile(onFocusOutput);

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
      renderFailedProfile();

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
    renderFailedProfile();

    const rows = screen.getAllByTitle('View archived run output');
    expect(rows).toHaveLength(5);
    fireEvent.click(rows[0]);
    expect(useIDEStore.getState().activeRunOutputId).toBe('history:h-6');
    fireEvent.click(rows[4]);
    expect(useIDEStore.getState().activeRunOutputId).toBe('history:h-2');
  });

  it('updates the Working Set action when a saved user profile is adopted', () => {
    renderFailedProfile();
    const more = screen.getByRole('button', { name: /More options/i });
    fireEvent.click(more);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Add to Working Set' }));
    expect(AdoptRunProfile).toHaveBeenCalledWith(failedProfile.id);

    act(() => useIDEStore.getState().adoptProfileLocal(failedProfile.id));
    fireEvent.click(more);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Remove from Working Set' }));
    expect(UnadoptRunProfile).toHaveBeenCalledWith(failedProfile.id);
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
