import { askGolemAboutFailure, buildFailurePrompt } from '../../utils/askGolemFailure';
import { useIDEStore } from '../../stores/ideStore';
import { useGolemStore } from '../../stores/golemStore';
import { useDraftStore } from '../../golem/draftStore';

const profile = { name: 'go test', command: 'go test ./...' };
const identity = { repoEpoch: 1, workspaceId: 'ws', conversationId: 'ws' };
const mockFocusGolemWindow = jest.fn(() => Promise.resolve());

jest.mock('../../wails/bindings', () => ({
  FocusGolemWindow: () => mockFocusGolemWindow(),
}));

describe('askGolemFailure', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    useDraftStore.getState().installAll({});
    useIDEStore.setState({ activeWorkspaceId: identity.workspaceId, toast: null });
    useGolemStore.setState({
      windowState: {
        mode: 'docked',
        phase: 'closed',
        instance: 0,
        restorePending: false,
        stateRevision: 1,
        handoff: 0,
      },
      hostFrozen: false,
      bridgePhase: 'ready',
      hydratedIdentity: identity,
      selectedConversationId: 'ws.conv-1',
      conversations: {
        'ws.conv-1': { identity: { ...identity, conversationId: 'ws.conv-1' } } as never,
      },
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

  it('seeds the docked Golem composer draft and reveals Golem without auto-sending', async () => {
    const revealSpy = jest.spyOn(useIDEStore.getState(), 'revealCenterPanel');
    const result = await askGolemAboutFailure(profile, {
      exitCode: 1,
      entries: [{ stream: 'stderr', text: 'boom', timestamp: 1 }],
    });

    expect(result).toEqual({ status: 'seeded', conversationId: 'ws.conv-1' });
    expect(revealSpy).toHaveBeenCalledWith('golem');
    expect(useDraftStore.getState().drafts['ws.conv-1']).toContain('boom');
    expect(useGolemStore.getState().composerFocusRevision).toBe(1);
    revealSpy.mockRestore();
  });

  it('appends context without changing the unsent text or another chat’s draft', async () => {
    const unsent = 'First question\n  still editing  ';
    useDraftStore.getState().installAll({ 'ws.conv-1': unsent, 'ws.conv-2': 'Other chat' });

    const send = jest.spyOn(useGolemStore.getState(), 'submitTurn');
    await askGolemAboutFailure(profile, undefined);
    await askGolemAboutFailure(profile, undefined);
    expect(send).not.toHaveBeenCalled();
    send.mockRestore();
    expect(useDraftStore.getState().drafts).toEqual({
      'ws.conv-1': unsent + '\n\n' + buildFailurePrompt(profile, undefined),
      'ws.conv-2': 'Other chat',
    });
    expect(useGolemStore.getState().composerFocusRevision).toBe(2);
  });

  it.each([
    { selectedConversationId: null },
    { selectedConversationId: 'missing' },
    { hydratedIdentity: { ...identity, repoEpoch: 2 } },
    { bridgePhase: 'binding' as const },
    { hostFrozen: true },
  ])('leaves drafts alone without a writable selected chat (%p)', async (state) => {
    useGolemStore.setState(state);
    useDraftStore.getState().setDraft('ws.conv-1', 'Keep this');
    expect(await askGolemAboutFailure(profile, undefined)).toEqual({ status: 'unavailable' });
    expect(useDraftStore.getState().drafts).toEqual({ 'ws.conv-1': 'Keep this' });
    expect(useGolemStore.getState().composerFocusRevision).toBe(0);
  });

  it('rejects the previous chat before the bridge observes a workspace change', async () => {
    useIDEStore.setState({ activeWorkspaceId: 'other' });
    expect(await askGolemAboutFailure(profile, undefined)).toEqual({ status: 'unavailable' });
    expect(useDraftStore.getState().drafts).toEqual({});
    expect(useIDEStore.getState().toast).toMatchObject({ type: 'info' });
  });

  describe('undocked Golem', () => {
    const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const writeText = jest.fn<Promise<void>, [string]>();

    beforeEach(() => {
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
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    });

    afterEach(() => {
      if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard);
      else Reflect.deleteProperty(navigator, 'clipboard');
    });

    it('waits for a successful copy before focusing the window or announcing success', async () => {
      let finishCopy!: () => void;
      writeText.mockReturnValueOnce(
        new Promise<void>((resolve) => {
          finishCopy = resolve;
        })
      );

      const request = askGolemAboutFailure(profile, undefined);

      expect(writeText).toHaveBeenCalledWith(buildFailurePrompt(profile, undefined));
      expect(mockFocusGolemWindow).not.toHaveBeenCalled();
      expect(useIDEStore.getState().toast).toBeNull();
      finishCopy();
      expect(await request).toEqual({ status: 'undocked' });
      expect(mockFocusGolemWindow).toHaveBeenCalledTimes(1);
      expect(useIDEStore.getState().toast).toMatchObject({
        type: 'info',
        message: expect.stringContaining('Copied'),
      });
      expect(useDraftStore.getState().drafts).toEqual({});
    });

    it.each(['missing', 'throws', 'denied'])(
      'reports a %s clipboard without asking the user to paste',
      async (failure) => {
        if (failure === 'missing') {
          Reflect.deleteProperty(navigator, 'clipboard');
        } else if (failure === 'throws') {
          writeText.mockImplementationOnce(() => {
            throw new Error('Clipboard unavailable');
          });
        } else {
          writeText.mockRejectedValueOnce(new Error('Permission denied'));
        }

        const result = await askGolemAboutFailure(profile, undefined);

        expect(result).toEqual({ status: 'unavailable' });
        expect(mockFocusGolemWindow).not.toHaveBeenCalled();
        expect(useIDEStore.getState().toast).toMatchObject({
          type: 'error',
          message: expect.stringContaining('Could not copy'),
        });
        expect(useIDEStore.getState().toast?.message).not.toMatch(/paste|copied/i);
        expect(useDraftStore.getState().drafts).toEqual({});
      }
    );

    it('explains how to use the copied prompt when focusing the window fails', async () => {
      writeText.mockResolvedValueOnce(undefined);
      mockFocusGolemWindow.mockRejectedValueOnce(new Error('Focus failed'));

      await askGolemAboutFailure(profile, undefined);

      expect(useIDEStore.getState().toast).toMatchObject({
        type: 'error',
        message: expect.stringMatching(/Copied.*could not focus/),
      });
    });
  });
});
