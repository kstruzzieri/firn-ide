import { askGolemAboutFailure, buildFailurePrompt } from '../../utils/askGolemFailure';
import { useIDEStore } from '../../stores/ideStore';
import { useGolemStore } from '../../stores/golemStore';
import { useDraftStore } from '../../golem/draftStore';

const mockFocusGolemWindow = jest.fn(() => Promise.resolve());

jest.mock('../../wails/bindings', () => ({
  FocusGolemWindow: () => mockFocusGolemWindow(),
}));

describe('askGolemFailure', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    useDraftStore.getState().installAll({});
    useIDEStore.setState({ toast: null });
    useGolemStore.setState({
      windowState: {
        mode: 'docked',
        phase: 'closed',
        instance: 0,
        restorePending: false,
        stateRevision: 1,
        handoff: 0,
      },
      selectedConversationId: 'ws.conv-1',
      conversations: { 'ws.conv-1': {} as never },
      composerFocusRevision: 0,
    });
  });

  it('builds a concise diagnostic prompt prioritizing stderr lines', () => {
    const prompt = buildFailurePrompt(
      { name: 'go test', command: 'go test ./...', workingDir: 'provider' },
      {
        exitCode: 2,
        entries: [
          { stream: 'stdout', text: 'running tests', timestamp: 1 },
          { stream: 'stderr', text: 'FAIL admission_test.go:148', timestamp: 2 },
        ],
      }
    );
    expect(prompt).toContain('go test');
    expect(prompt).toContain('exit 2');
    expect(prompt).toContain('FAIL admission_test.go:148');
    expect(prompt).not.toContain('running tests');
  });

  it('seeds the docked Golem composer draft and reveals Golem without auto-sending', () => {
    const revealSpy = jest.spyOn(useIDEStore.getState(), 'revealCenterPanel');
    const result = askGolemAboutFailure(
      { name: 'go test', command: 'go test ./...' },
      { exitCode: 1, entries: [{ stream: 'stderr', text: 'boom', timestamp: 1 }] }
    );

    expect(result).toEqual({ status: 'seeded', conversationId: 'ws.conv-1' });
    expect(revealSpy).toHaveBeenCalledWith('golem');
    expect(useDraftStore.getState().drafts['ws.conv-1']).toContain('boom');
    expect(useGolemStore.getState().composerFocusRevision).toBe(1);
    revealSpy.mockRestore();
  });

  it('focuses the undocked Golem window and shows a toast when undocked', () => {
    useGolemStore.setState({
      windowState: {
        mode: 'undocked',
        phase: 'ready',
        instance: 1,
        restorePending: false,
        stateRevision: 2,
        handoff: 1,
      },
    });
    const result = askGolemAboutFailure({ name: 'go test', command: 'go test ./...' }, undefined);
    expect(result).toEqual({ status: 'undocked' });
    expect(mockFocusGolemWindow).toHaveBeenCalledTimes(1);
    expect(useIDEStore.getState().toast?.type).toBe('info');
  });
});
