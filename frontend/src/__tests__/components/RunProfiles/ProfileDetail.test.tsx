import { fireEvent, render, screen } from '@testing-library/react';
import { ProfileDetail } from '../../../components/RunProfiles/ProfileDetail';
import { useIDEStore } from '../../../stores/ideStore';
import { useGolemStore } from '../../../stores/golemStore';
import { useDraftStore } from '../../../golem/draftStore';
import type { RunProfile } from '../../../types/runProfile';
import type { RunOutput } from '../../../types/runOutput';

const mockStart = jest.fn<Promise<void>, [string]>(() => Promise.resolve());
const mockStop = jest.fn<Promise<void>, [string]>(() => Promise.resolve());
const mockRestart = jest.fn<Promise<void>, [string]>(() => Promise.resolve());
const mockSetActiveVariant = jest.fn<Promise<void>, [string, string]>(() => Promise.resolve());
const mockBrowserOpenURL = jest.fn();

jest.mock('../../../wails/bindings', () => ({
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
      runInstanceIdsByProfile: { 'p-go': ['r1', 'r2'] },
      runOutputViewMode: 'merged',
      activeRunOutputId: null,
      runHistorySummaries: {
        'h-1': {
          historyId: 'h-1',
          kind: 'ordinary',
          profileId: 'p-go',
          profileName: 'go test ./provider/...',
          state: 'success',
          exitCode: 0,
          startedAt: 1000,
          completedAt: 4200,
          outputAvailable: true,
        } as never,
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

  it('renders Ask Golem, Diff, clickable Run History, and more options menu on a failed profile', () => {
    const onBack = jest.fn();
    const onFocusOutput = jest.fn();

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
        onBack={onBack}
        onFocusOutput={onFocusOutput}
      />
    );

    // Ask Golem icon button seeds Golem draft
    fireEvent.click(screen.getByRole('button', { name: 'Ask Golem to diagnose failure' }));
    expect(useDraftStore.getState().drafts['ws.c1']).toContain('admission_test.go:148');

    // Diff icon button focuses output and switches Output dock to diff mode
    fireEvent.click(screen.getByRole('button', { name: 'Diff against previous run' }));
    expect(onFocusOutput).toHaveBeenCalledWith('p-go');
    expect(useIDEStore.getState().runOutputViewMode).toBe('diff');

    // Clicking archived run opens history:<id>
    fireEvent.click(screen.getByTitle('View archived run output'));
    expect(useIDEStore.getState().activeRunOutputId).toBe('history:h-1');

    // More options menu exposes Set as Cmd+R target
    fireEvent.click(screen.getByRole('button', { name: /More options/i }));
    fireEvent.click(screen.getByRole('menuitem', { name: /Set as ⌘R target/i }));
    expect(useIDEStore.getState().selectedProfileId).toBe('p-go');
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
