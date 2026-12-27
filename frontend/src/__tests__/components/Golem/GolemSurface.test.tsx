/**
 * Task B4 — the passive Golem chat surface.
 *
 * Nothing here touches a store. The surface is driven exactly the way the
 * undocked window will drive it: a `GolemView` that has been through
 * `parseGolemView` (so the fixture is provably a legal wire payload), a draft
 * string with a host callback, and the nine explicit actions.
 */

import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { useState, type ComponentType, type SVGProps } from 'react';
import { GolemSurface, type GolemSurfaceActions } from '../../../components/Golem/GolemSurface';
import { AlertCircleIcon, AlertTriangleIcon, WrenchIcon } from '../../../components/icons';
import { parseGolemView } from '../../../types/golemWindow';
import type { GolemView } from '../../../types/golemWindow';

const mockRowRenders = jest.fn<void, [string]>();

// Count real row renders while preserving React.memo and every component body.
// Wire snapshots recreate objects, so DOM identity alone cannot detect wasted renders.
jest.mock('react', () => {
  const react = jest.requireActual<typeof import('react')>('react');
  return {
    ...react,
    memo: (
      component: (props: object) => import('react').ReactNode,
      compare?: (previous: object, next: object) => boolean
    ) =>
      react.memo((props: object) => {
        if (component.name === 'TranscriptRow' || component.name === 'ToolChip') {
          mockRowRenders(component.name);
        }
        return react.createElement(component, props);
      }, compare),
  };
});

const identity = { repoEpoch: 7, workspaceId: 'frontend', conversationId: 'conv-frontend' };
const other = { repoEpoch: 7, workspaceId: 'backend', conversationId: 'conv-backend' };
const RUN_A = '11111111-1111-4111-8111-111111111111';
const RUN_BG = '33333333-3333-4333-8333-333333333333';

const destination = {
  provider: 'anthropic',
  model: 'claude-opus',
  endpoint: 'https://api.example.test/v1',
  classification: 'remote' as const,
  digest: 'digest-remote',
};

const actionsMock = (): jest.Mocked<GolemSurfaceActions> => ({
  send: jest.fn(),
  allowAndSend: jest.fn(),
  cancelRun: jest.fn(),
  retry: jest.fn(),
  updateQueued: jest.fn(),
  removeQueued: jest.fn(),
  select: jest.fn(),
  newChat: jest.fn(),
  heard: jest.fn(),
  openConfig: jest.fn(),
  retrySandbox: jest.fn(),
});

/** A ready, bound, idle projection — validated, so it is a legal wire payload. */
function baseView(over: Record<string, unknown> = {}): GolemView {
  return parseGolemView({
    bridgePhase: 'ready',
    bridgeError: null,
    hydratedIdentity: identity,
    selectedConversationId: identity.conversationId,
    composerFocusRevision: 0,
    processedThrough: 0,
    chatSurface: 'quiet',
    folderLabel: '',
    repoKey: '',
    homeConversationId: null,
    conversations: {
      [identity.conversationId]: {
        identity,
        workspaceLabel: 'Frontend',
        available: true,
        needsConsent: false,
        warnings: [],
        initError: null,
        destination,
        activeRunId: null,
        queuedTurns: [],
        transcript: [],
        runs: {},
        pendingConsentTurn: null,
        lastFailedTurn: false,
        title: null,
        lastActivityAt: 0,
        folderLabel: '',
        repoKey: '',
      },
    },
    ...over,
  });
}

const composer = () => screen.getByRole('textbox', { name: /message golem/i });
const sendButton = () => screen.getByRole('button', { name: 'Send' });

interface HarnessProps {
  view: GolemView;
  actions: GolemSurfaceActions;
  frozen?: boolean;
  composerPending?: boolean;
  visible?: boolean;
  focusRevision?: number;
  initialDrafts?: Record<string, string>;
}

/**
 * The host, in miniature: it owns a draft map keyed by conversation, exactly
 * like `useDraftStore`, so "typing only changes the supplied callback" and
 * "switching conversation preserves each draft" are observable.
 */
function Harness({
  view,
  actions,
  frozen = false,
  composerPending = false,
  visible = true,
  focusRevision = 0,
  initialDrafts = {},
}: HarnessProps) {
  const [drafts, setDrafts] = useState<Record<string, string>>(initialDrafts);
  const selected = view.selectedConversationId ?? '';
  return (
    <GolemSurface
      view={view}
      draft={drafts[selected] ?? ''}
      onDraftChange={(text) => setDrafts((current) => ({ ...current, [selected]: text }))}
      actions={actions}
      frozen={frozen}
      composerPending={composerPending}
      focusRevision={focusRevision}
      visible={visible}
    />
  );
}

it('renders only changed rows when a fresh wire snapshot arrives', () => {
  mockRowRenders.mockClear();
  const view = baseView();
  const conversation = view.conversations[identity.conversationId];
  conversation.transcript = [
    { id: 'user-1', runId: RUN_A, kind: 'user', text: 'Read the file' },
    {
      id: 'tool-1',
      runId: RUN_A,
      kind: 'tool',
      text: 'Preview',
      toolName: 'read',
      activity: 'done',
    },
    { id: 'reply-1', runId: RUN_A, kind: 'assistant', text: 'Starting' },
  ];
  conversation.activeRunId = RUN_A;
  conversation.runs[RUN_A] = {
    identity: { ...identity, runId: RUN_A },
    phase: 'running',
    lastSeq: 1,
  };
  const actions = actionsMock();
  const { rerender } = render(<Harness view={view} actions={actions} />);
  expect(mockRowRenders.mock.calls).toEqual([['TranscriptRow'], ['ToolChip'], ['TranscriptRow']]);
  mockRowRenders.mockClear();

  const next = parseGolemView(JSON.parse(JSON.stringify(view)));
  next.conversations[identity.conversationId].transcript[2].text = 'Starting the reply';
  rerender(<Harness view={next} actions={actions} />);

  expect(screen.getByText('Starting the reply')).toBeInTheDocument();
  expect(mockRowRenders.mock.calls).toEqual([['TranscriptRow']]);

  const changedTool = parseGolemView(JSON.parse(JSON.stringify(next)));
  changedTool.conversations[identity.conversationId].transcript[1].activity = 'failed';
  mockRowRenders.mockClear();
  rerender(<Harness view={changedTool} actions={actions} />);
  expect(screen.getByRole('button', { name: 'read failed' })).toBeInTheDocument();
  expect(mockRowRenders.mock.calls).toEqual([['ToolChip']]);
});

describe('GolemSurface dispatch', () => {
  it('sends the conversation id and the typed text explicitly', () => {
    const actions = actionsMock();
    render(<Harness view={baseView()} actions={actions} />);

    fireEvent.change(composer(), { target: { value: 'explain this' } });
    expect(composer()).toHaveValue('explain this');
    // Typing changes only the host's callback: no action is dispatched for it.
    expect(actions.send).not.toHaveBeenCalled();

    fireEvent.click(sendButton());
    expect(actions.send).toHaveBeenCalledWith(identity.conversationId, 'explain this');
  });

  it('sends on Enter but leaves an IME-composing Enter to the composition', () => {
    const actions = actionsMock();
    render(
      <Harness
        view={baseView()}
        actions={actions}
        initialDrafts={{ [identity.conversationId]: 'hi' }}
      />
    );

    fireEvent.keyDown(composer(), { key: 'Enter', isComposing: true });
    expect(actions.send).not.toHaveBeenCalled();

    fireEvent.keyDown(composer(), { key: 'Enter' });
    expect(actions.send).toHaveBeenCalledTimes(1);
  });

  it('approves the exact run and challenge the user is looking at', () => {
    const actions = actionsMock();
    const challenge = {
      id: 'challenge-1',
      identity: { ...identity, runId: RUN_A },
      destination,
      destinationDigest: destination.digest,
      expiresAt: Date.now() + 60_000,
    };
    const view = baseView({
      conversations: {
        [identity.conversationId]: {
          ...baseView().conversations[identity.conversationId],
          activeRunId: RUN_A,
          runs: {
            [RUN_A]: {
              identity: { ...identity, runId: RUN_A },
              phase: 'needs-consent',
              lastSeq: -1,
            },
          },
          pendingConsentTurn: { identity: { ...identity, runId: RUN_A }, challenge },
        },
      },
    });
    render(<Harness view={view} actions={actions} />);

    fireEvent.click(screen.getByRole('button', { name: /allow & send/i }));
    expect(actions.allowAndSend).toHaveBeenCalledWith(
      identity.conversationId,
      RUN_A,
      'challenge-1'
    );

    fireEvent.click(screen.getByRole('button', { name: /not now/i }));
    expect(actions.cancelRun).toHaveBeenCalledWith(RUN_A);
  });

  it('edits and removes queued turns and offers Retry from the projected flag', () => {
    const actions = actionsMock();
    const view = baseView({
      conversations: {
        [identity.conversationId]: {
          ...baseView().conversations[identity.conversationId],
          lastFailedTurn: true,
          queuedTurns: [{ queueId: 'q1', state: 'queued', message: 'next up', contextRefs: [] }],
        },
      },
    });
    render(<Harness view={view} actions={actions} />);

    fireEvent.change(screen.getByRole('textbox', { name: 'Queued message 1' }), {
      target: { value: 'next up, revised' },
    });
    expect(actions.updateQueued).toHaveBeenCalledWith(
      identity.conversationId,
      'q1',
      'next up, revised'
    );

    fireEvent.click(screen.getByRole('button', { name: 'Remove queued message 1' }));
    expect(actions.removeQueued).toHaveBeenCalledWith(identity.conversationId, 'q1');

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(actions.retry).toHaveBeenCalledWith(identity.conversationId);
  });

  it('cancels a background run by that run own identity', () => {
    const actions = actionsMock();
    const base = baseView();
    const view = baseView({
      conversations: {
        ...base.conversations,
        [other.conversationId]: {
          identity: other,
          workspaceLabel: 'Backend',
          available: true,
          needsConsent: false,
          warnings: [],
          initError: null,
          destination: null,
          activeRunId: RUN_BG,
          queuedTurns: [],
          transcript: [],
          runs: {
            [RUN_BG]: { identity: { ...other, runId: RUN_BG }, phase: 'running', lastSeq: 2 },
          },
          pendingConsentTurn: null,
          lastFailedTurn: false,
          title: null,
          lastActivityAt: 0,
          folderLabel: '',
          repoKey: '',
        },
      },
    });
    render(<Harness view={view} actions={actions} />);

    fireEvent.click(screen.getByRole('button', { name: /cancel the golem run in backend/i }));
    expect(actions.cancelRun).toHaveBeenCalledWith(RUN_BG);

    fireEvent.click(screen.getByRole('button', { name: /show the golem run in backend/i }));
    expect(actions.select).toHaveBeenCalledWith(other.conversationId);
  });

  it('opens the configuration from an unavailable notice', () => {
    const actions = actionsMock();
    const view = baseView({
      conversations: {
        [identity.conversationId]: {
          ...baseView().conversations[identity.conversationId],
          available: false,
          initError: null,
        },
      },
    });
    render(<Harness view={view} actions={actions} />);

    fireEvent.click(screen.getByRole('button', { name: 'Review configuration' }));
    expect(actions.openConfig).toHaveBeenCalledTimes(1);
  });
});

describe('GolemSurface barriers', () => {
  const withTwoConversations = () => {
    const base = baseView();
    return baseView({
      conversations: {
        ...base.conversations,
        [other.conversationId]: {
          identity: other,
          workspaceLabel: 'Backend',
          available: true,
          needsConsent: false,
          warnings: [],
          initError: null,
          destination: null,
          activeRunId: null,
          queuedTurns: [],
          transcript: [],
          runs: {},
          pendingConsentTurn: null,
          lastFailedTurn: false,
          title: null,
          lastActivityAt: 0,
          folderLabel: '',
          repoKey: '',
        },
      },
    });
  };

  it('frozen blocks every button, the composer and the keyboard', () => {
    const actions = actionsMock();
    const view = baseView({
      conversations: {
        [identity.conversationId]: {
          ...baseView().conversations[identity.conversationId],
          lastFailedTurn: true,
          activeRunId: RUN_A,
          runs: {
            [RUN_A]: { identity: { ...identity, runId: RUN_A }, phase: 'running', lastSeq: 1 },
          },
          queuedTurns: [{ queueId: 'q1', state: 'queued', message: 'q', contextRefs: [] }],
        },
      },
    });
    render(
      <Harness
        view={view}
        actions={actions}
        frozen
        initialDrafts={{ [identity.conversationId]: 'mid-thought' }}
      />
    );

    expect(composer()).toBeDisabled();
    expect(sendButton()).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Remove queued message 1' })).toBeDisabled();
    expect(screen.getByRole('button', { name: /cancel the current golem run/i })).toBeDisabled();

    // The handlers refuse too, so a keydown or click already in flight when the
    // barrier went up cannot slip an action past it — including an IME Enter.
    fireEvent.keyDown(composer(), { key: 'Enter' });
    fireEvent.keyDown(composer(), { key: 'Enter', isComposing: true });
    fireEvent.click(sendButton());
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    fireEvent.click(screen.getByRole('button', { name: /cancel the current golem run/i }));
    fireEvent.change(composer(), { target: { value: 'typed while frozen' } });

    expect(actions.send).not.toHaveBeenCalled();
    expect(actions.retry).not.toHaveBeenCalled();
    expect(actions.cancelRun).not.toHaveBeenCalled();
    expect(composer()).toHaveValue('mid-thought');
  });

  it('composerPending locks only the selected composer and its Send', () => {
    const actions = actionsMock();
    const view = withTwoConversations();
    render(
      <Harness
        view={view}
        actions={actions}
        composerPending
        initialDrafts={{ [identity.conversationId]: 'in flight' }}
      />
    );

    // Read-only rather than disabled, so it keeps keyboard focus (#550).
    expect(composer()).toHaveAttribute('readonly');
    expect(sendButton()).toBeDisabled();
    fireEvent.keyDown(composer(), { key: 'Enter' });
    expect(actions.send).not.toHaveBeenCalled();

    // Everything that is not this composer stays usable, the chat list too.
    const chats = screen.getByRole('button', { name: /^Chats/ });
    expect(chats).toBeEnabled();
    fireEvent.click(chats);
    expect(chats).toHaveAttribute('aria-expanded', 'true');
  });

  it('keeps each conversation own draft across a selection change', () => {
    const actions = actionsMock();
    const view = withTwoConversations();
    const { rerender } = render(
      <Harness
        view={view}
        actions={actions}
        initialDrafts={{
          [identity.conversationId]: 'frontend draft',
          [other.conversationId]: 'backend draft',
        }}
      />
    );
    expect(composer()).toHaveValue('frontend draft');

    rerender(
      <Harness
        view={{ ...view, selectedConversationId: other.conversationId }}
        actions={actions}
        initialDrafts={{
          [identity.conversationId]: 'frontend draft',
          [other.conversationId]: 'backend draft',
        }}
      />
    );
    expect(composer()).toHaveValue('backend draft');
  });
});

describe('GolemSurface visibility', () => {
  it('a hidden surface neither takes focus nor announces', () => {
    const actions = actionsMock();
    const view = baseView({
      conversations: {
        [identity.conversationId]: {
          ...baseView().conversations[identity.conversationId],
          runs: {
            [RUN_A]: {
              identity: { ...identity, runId: RUN_A },
              phase: 'failed',
              lastSeq: 1,
              error: 'the provider refused',
            },
          },
        },
      },
    });
    const { rerender } = render(
      <Harness view={view} actions={actions} visible={false} focusRevision={0} />
    );

    // A request raised while hidden waits rather than being dropped, and the
    // hidden host stays silent so two windows never speak the same line. The
    // region must be *absent*, not merely empty: a live region that mounts
    // with content already in it is not announced, so a region parked here
    // holding the last reply would re-announce it on expand or re-dock.
    rerender(<Harness view={view} actions={actions} visible={false} focusRevision={1} />);
    expect(document.querySelector('[aria-live="polite"]')).toBeNull();
    expect(document.activeElement).not.toBe(composer());

    rerender(<Harness view={view} actions={actions} visible focusRevision={1} />);
    expect(document.querySelector('[aria-live="polite"]')?.textContent).toContain(
      'the provider refused'
    );
    expect(document.activeElement).toBe(composer());
  });

  it('leaves the focus request armed while the composer is locked', () => {
    const actions = actionsMock();
    const view = baseView();
    const { rerender } = render(
      <Harness view={view} actions={actions} composerPending focusRevision={0} />
    );

    rerender(<Harness view={view} actions={actions} composerPending focusRevision={2} />);
    expect(document.activeElement).not.toBe(composer());

    // Still armed once the lock opens: an unconsumed request is not a lost one.
    rerender(<Harness view={view} actions={actions} focusRevision={2} />);
    expect(document.activeElement).toBe(composer());
  });

  // #271 B7. A view with no conversation cannot answer a focus request with the
  // composer, and the projection cannot say whether one is still coming: the
  // pre-bind state and "no repository open" are the same state. So the request
  // is diverted to a real control now *and* kept for the composer.
  it('lands a focus request on the first available control when the composer is disabled', () => {
    const actions = actionsMock();
    const view = baseView({ selectedConversationId: null, conversations: {} });
    const { rerender } = render(<Harness view={view} actions={actions} focusRevision={0} />);
    const textarea = composer();
    expect(textarea).toBeDisabled();

    rerender(<Harness view={view} actions={actions} focusRevision={1} />);
    expect(document.activeElement).not.toBe(textarea);
    // The only named, reachable thing this view offers.
    expect(document.activeElement).toBe(screen.getByRole('region', { name: 'Golem transcript' }));

    // Diverted once per revision: a later unrelated render must not pull the
    // focus back off wherever the user has since moved it.
    (document.activeElement as HTMLElement).blur();
    rerender(<Harness view={view} actions={actions} focusRevision={1} />);
    expect(document.activeElement).toBe(document.body);

    // Still the composer's request, though: a conversation arriving on the same
    // revision claims it, which is what makes an unbound window's ⌘⇧I land.
    rerender(<Harness view={baseView()} actions={actions} focusRevision={1} />);
    expect(document.activeElement).toBe(composer());
  });

  it('prefers a real control over the transcript when the view offers one', () => {
    const actions = actionsMock();
    // A chat of another workspace in the open folder is read-only (#684): its
    // composer is off, and its one way back is the control focus lands on.
    const view = baseView({
      selectedConversationId: other.conversationId,
      homeConversationId: identity.conversationId,
      conversations: {
        [identity.conversationId]: baseView().conversations[identity.conversationId],
        [other.conversationId]: {
          ...baseView().conversations[identity.conversationId],
          identity: other,
          workspaceLabel: 'Backend',
        },
      },
    });
    const { rerender } = render(<Harness view={view} actions={actions} focusRevision={0} />);
    rerender(<Harness view={view} actions={actions} focusRevision={1} />);

    expect(composer()).toBeDisabled();
    expect(document.activeElement).toBe(
      screen.getByRole('button', { name: 'Back to the Frontend chat' })
    );
  });
});

// #697: a status row or tool group says what it is in words; a glyph marks only
// a warning, an error or a failed group, and never a dot.
describe('GolemSurface status marks', () => {
  /** What an icon draws, to tell one glyph from another. */
  const drawing = (Icon: ComponentType<SVGProps<SVGSVGElement>>) =>
    render(<Icon />, { container: document.createElement('div') }).container.firstElementChild!
      .innerHTML;

  const withConversation = (over: Record<string, unknown>) =>
    baseView({
      conversations: {
        [identity.conversationId]: {
          ...baseView().conversations[identity.conversationId],
          ...over,
        },
      },
    });

  it('leaves a notice bare and names warning and error glyphs', () => {
    render(
      <Harness
        view={withConversation({
          available: false,
          warnings: ['No API key is configured.'],
          transcript: [{ id: 'err-1', runId: RUN_A, kind: 'error', text: 'The provider refused.' }],
        })}
        actions={actionsMock()}
      />
    );

    expect(
      screen.getByText('Golem is unavailable in this workspace.').querySelector('svg')
    ).toBeNull();

    // Provider warnings and errors need not say their severity in copy, so both
    // glyphs are named (#697).
    const warningText = screen.getByText('No API key is configured.');
    expect(warningText).toHaveClass('warningText');
    const warning = warningText.closest('.warning')?.querySelector('svg');
    expect(warning).toHaveAttribute('role', 'img');
    expect(warning).toHaveAccessibleName('Warning');
    expect(warning?.innerHTML).toBe(drawing(AlertTriangleIcon));

    const error = screen.getByText('The provider refused.').closest('.error')?.querySelector('svg');
    expect(error).toHaveAttribute('role', 'img');
    expect(error).toHaveAccessibleName('Error');
    expect(error?.innerHTML).toBe(drawing(AlertCircleIcon));
  });

  it('leads every tool row with a wrench and says a failure or a live call in words (#291)', () => {
    const tool = (id: string, activity?: string, toolName = 'search') => ({
      id,
      runId: RUN_A,
      kind: 'tool',
      text: '',
      toolName,
      ...(activity !== undefined ? { activity } : {}),
    });
    const reply = (id: string) => ({ id, runId: RUN_A, kind: 'assistant', text: id });
    render(
      <Harness
        view={withConversation({
          transcript: [
            tool('a1', 'done'),
            tool('a2', 'failed'),
            tool('a3', 'interrupted'),
            reply('first'),
            tool('b1', 'done'),
            tool('b2', 'running'),
            reply('second'),
            tool('c1', 'done'),
            tool('c2', 'done'),
            reply('third'),
            tool('m1', 'failed'),
            tool('m2', 'running'),
            reply('fourth'),
            tool('d1', 'failed', 'read_file'),
            reply('fifth'),
            tool('d2', 'interrupted', 'glob'),
            reply('sixth'),
            tool('d3', 'running', 'grep'),
            reply('seventh'),
            tool('d4', 'done', 'list'),
            reply('eighth'),
            tool('d5', undefined, 'stat'),
          ],
        })}
        actions={actionsMock()}
      />
    );
    const group = (status: RegExp) => screen.getByRole('button', { name: status });
    const wrench = (row: HTMLElement) => row.querySelector('svg');

    // An interrupted call counts as failed, and the header's accessible name
    // carries the exact failure count that the hidden visual suffix displays.
    const failed = group(/3 tool calls, 2 failed —/);
    expect(within(failed).getByText('· 2 failed')).toHaveAttribute('aria-hidden', 'true');
    expect(wrench(failed)?.getAttribute('data-status')).toBe('failed');

    const running = group(/2 tool calls, in progress —/);
    expect(within(running).getByText('· running')).toHaveAttribute('aria-hidden', 'true');
    expect(wrench(running)?.getAttribute('data-status')).toBe('running');

    const done = group(/2 tool calls, all completed —/);
    expect(done).not.toHaveTextContent(/failed|running/);
    expect(wrench(done)?.getAttribute('data-status')).toBe('done');

    // A cluster with both a failed call and a live call preserves both states
    // visually and in its accessible name.
    const mixed = group(/2 tool calls, 1 failed, in progress —/);
    expect(within(mixed).getByText('· 1 failed · running')).toHaveAttribute('aria-hidden', 'true');
    expect(wrench(mixed)?.getAttribute('data-status')).toBe('failed');

    // Lone calls cover every status and omitted activity.
    const loneFailed = screen.getByRole('button', { name: 'read_file failed' });
    expect(wrench(loneFailed)?.getAttribute('data-status')).toBe('failed');
    expect(within(loneFailed).getByText('failed')).toHaveAttribute('data-status', 'failed');

    const loneInterrupted = screen.getByRole('button', { name: 'glob interrupted' });
    expect(wrench(loneInterrupted)?.getAttribute('data-status')).toBe('failed');
    expect(within(loneInterrupted).getByText('interrupted')).toHaveAttribute(
      'data-status',
      'failed'
    );

    const loneRunning = screen.getByRole('button', { name: 'grep running' });
    expect(wrench(loneRunning)?.getAttribute('data-status')).toBe('running');
    expect(within(loneRunning).getByText('running')).toHaveAttribute('data-status', 'running');

    const loneDone = screen.getByRole('button', { name: 'list done' });
    expect(wrench(loneDone)?.getAttribute('data-status')).toBe('done');
    expect(within(loneDone).getByText('done')).toHaveAttribute('data-status', 'done');

    const loneBare = screen.getByRole('button', { name: 'stat' });
    expect(wrench(loneBare)?.getAttribute('data-status')).toBe('done');
    expect(loneBare.querySelectorAll('span')).toHaveLength(1);

    for (const row of [
      failed,
      running,
      done,
      mixed,
      loneFailed,
      loneInterrupted,
      loneRunning,
      loneDone,
      loneBare,
    ]) {
      expect(wrench(row)).toHaveAttribute('aria-hidden', 'true');
      expect(wrench(row)?.innerHTML).toBe(drawing(WrenchIcon));
    }
  });
});

// #684 boards E, F and G: a chat that is not the open workspace's reads as
// read-only, says why and offers one way back; chat events speak in their own
// region.
describe('GolemSurface chats', () => {
  const folderChat = (over: Record<string, unknown> = {}) => ({
    ...baseView().conversations[identity.conversationId],
    folderLabel: 'firn-ide',
    title: 'Why does the tree flicker?',
    ...over,
  });
  const homeId = 'conv-flux';
  const home = folderChat({
    identity: { repoEpoch: 8, workspaceId: 'project', conversationId: homeId },
    folderLabel: 'flux-ml',
    workspaceLabel: 'Project',
    title: 'Why does training stall?',
  });

  it('shows a chat of a closed folder read-only, with its cause and the way back', () => {
    const actions = actionsMock();
    const view = baseView({
      hydratedIdentity: home.identity,
      homeConversationId: homeId,
      conversations: { [identity.conversationId]: folderChat(), [homeId]: home },
    });
    render(<Harness view={view} actions={actions} />);

    expect(
      screen.getByText(
        'firn-ide · Frontend is no longer open. Reopen the folder to continue this chat.'
      )
    ).toBeInTheDocument();
    expect(composer()).toBeDisabled();
    expect(composer()).toHaveAttribute('placeholder', 'Reopen firn-ide to continue this chat');
    // Not the open workspace's list, so no list toggle; the chat still names itself.
    expect(screen.queryByRole('button', { name: /^Chats/ })).not.toBeInTheDocument();
    expect(screen.getByText('Why does the tree flicker?')).toHaveClass('chatName');

    fireEvent.click(screen.getByRole('button', { name: 'Back to the flux-ml chat' }));
    expect(actions.select).toHaveBeenCalledWith(homeId);
  });

  it('keeps a read-only chat queue, approval and Retry out of reach; Cancel stays', () => {
    const view = baseView({
      hydratedIdentity: home.identity,
      homeConversationId: homeId,
      conversations: {
        [identity.conversationId]: folderChat({
          activeRunId: RUN_A,
          runs: {
            [RUN_A]: { identity: { ...identity, runId: RUN_A }, phase: 'running', lastSeq: 1 },
          },
          queuedTurns: [{ queueId: 'q1', state: 'queued', message: 'later', contextRefs: [] }],
          lastFailedTurn: true,
        }),
        [homeId]: home,
      },
    });
    render(<Harness view={view} actions={actionsMock()} />);

    expect(screen.getByRole('textbox', { name: 'Queued message 1' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Remove queued message 1' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeDisabled();
    expect(screen.getByRole('button', { name: /cancel the current golem run/i })).toBeEnabled();
  });

  it('announces a chat that becomes writable when its workspace opens', () => {
    // The chat stays open while the binding moves to its workspace.
    const readOnly = baseView({
      hydratedIdentity: home.identity,
      homeConversationId: homeId,
      conversations: { [identity.conversationId]: folderChat(), [homeId]: home },
    });
    const { rerender } = render(<Harness view={readOnly} actions={actionsMock()} />);
    const chatRegion = () => document.querySelectorAll('[aria-live="polite"]')[1];

    rerender(
      <Harness
        view={{ ...readOnly, hydratedIdentity: identity, homeConversationId: null }}
        actions={actionsMock()}
      />
    );
    expect(chatRegion()).toHaveTextContent(
      'Golem: firn-ide · Frontend. Why does the tree flicker?'
    );

    // Losing the binding on the way to another folder says nothing.
    rerender(
      <Harness
        view={{ ...readOnly, hydratedIdentity: null, homeConversationId: null }}
        actions={actionsMock()}
      />
    );
    expect(chatRegion()).toHaveTextContent(
      'Golem: firn-ide · Frontend. Why does the tree flicker?'
    );
  });

  it('names the chat a background run belongs to', () => {
    const view = baseView({
      selectedConversationId: homeId,
      hydratedIdentity: home.identity,
      conversations: {
        [homeId]: home,
        [identity.conversationId]: folderChat({
          activeRunId: RUN_BG,
          runs: {
            [RUN_BG]: { identity: { ...identity, runId: RUN_BG }, phase: 'running', lastSeq: 1 },
          },
        }),
      },
    });
    render(<Harness view={view} actions={actionsMock()} />);
    expect(
      screen.getByRole('button', {
        name: 'Show the Golem run in firn-ide · Frontend, Why does the tree flicker?: running',
      })
    ).toHaveTextContent('firn-ide · Frontend · Why does the tree flicker? · running');
  });

  it('announces New chat, a workspace switch and a read-only chat once each', () => {
    const later = `${identity.conversationId}.aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa`;
    const bound = baseView({
      conversations: { [identity.conversationId]: folderChat() },
    });
    const { rerender } = render(<Harness view={bound} actions={actionsMock()} />);
    const chatRegion = () => document.querySelectorAll('[aria-live="polite"]')[1];
    expect(chatRegion()).toBeEmptyDOMElement();

    const started = baseView({
      selectedConversationId: later,
      conversations: {
        [identity.conversationId]: folderChat(),
        [later]: folderChat({
          identity: { ...identity, conversationId: later },
          title: null,
        }),
      },
    });
    rerender(<Harness view={started} actions={actionsMock()} />);
    expect(chatRegion()).toHaveTextContent('New chat started. The chat you left is in Chats.');

    const flux = baseView({
      hydratedIdentity: home.identity,
      selectedConversationId: homeId,
      conversations: { ...started.conversations, [homeId]: home },
    });
    rerender(<Harness view={flux} actions={actionsMock()} />);
    expect(chatRegion()).toHaveTextContent('Golem: flux-ml. Why does training stall?');

    rerender(<Harness view={{ ...flux, selectedConversationId: later }} actions={actionsMock()} />);
    expect(chatRegion()).toHaveTextContent('Read-only. firn-ide · Frontend is no longer open.');
  });

  it('closes the open chat list on workspace switch, chat switch, or read-only transition', () => {
    const later = `${identity.conversationId}.aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa`;
    const initial = baseView({
      conversations: {
        [identity.conversationId]: folderChat(),
        [later]: folderChat({
          identity: { ...identity, conversationId: later },
          title: 'Second chat',
        }),
      },
    });
    const { rerender } = render(<Harness view={initial} actions={actionsMock()} />);
    fireEvent.click(screen.getByRole('button', { name: /Chats/ }));
    expect(screen.getByRole('list', { name: 'Chats in firn-ide · Frontend' })).toBeInTheDocument();

    // Switching to another chat (e.g. via New chat) collapses the open list.
    rerender(
      <Harness view={{ ...initial, selectedConversationId: later }} actions={actionsMock()} />
    );
    expect(screen.queryByRole('list', { name: /Chats in/ })).toBeNull();

    // Reopen, switch to a read-only chat, then return: list stays closed.
    fireEvent.click(screen.getByRole('button', { name: /Chats/ }));
    expect(screen.getByRole('list', { name: 'Chats in firn-ide · Frontend' })).toBeInTheDocument();
    rerender(
      <Harness
        view={{
          ...initial,
          hydratedIdentity: home.identity,
          selectedConversationId: later,
          conversations: { ...initial.conversations, [homeId]: home },
        }}
        actions={actionsMock()}
      />
    );
    expect(screen.queryByRole('list', { name: /Chats in/ })).toBeNull();
    rerender(
      <Harness view={{ ...initial, selectedConversationId: later }} actions={actionsMock()} />
    );
    expect(screen.queryByRole('list', { name: /Chats in/ })).toBeNull();
  });

  it('consumes a read-only focus diversion so returning to the workspace does not steal focus', () => {
    const initial = baseView({
      hydratedIdentity: home.identity,
      homeConversationId: homeId,
      selectedConversationId: homeId,
      composerFocusRevision: 0,
      conversations: {
        [homeId]: home,
        [identity.conversationId]: folderChat(),
      },
    });
    const { rerender } = render(
      <>
        <button type="button">Editor</button>
        <Harness view={initial} actions={actionsMock()} />
      </>
    );

    // Selecting a read-only chat bumps focusRevision; focus diverts to Back.
    const readOnly = {
      ...initial,
      selectedConversationId: identity.conversationId,
      composerFocusRevision: 1,
    };
    rerender(
      <>
        <button type="button">Editor</button>
        <Harness view={readOnly} focusRevision={1} actions={actionsMock()} />
      </>
    );
    expect(screen.getByRole('button', { name: 'Back to the flux-ml chat' })).toHaveFocus();

    // User moves focus elsewhere, then switches workspace back in the header.
    const editor = screen.getByRole('button', { name: 'Editor' });
    editor.focus();
    expect(editor).toHaveFocus();

    const writableAgain = baseView({
      hydratedIdentity: identity,
      homeConversationId: identity.conversationId,
      selectedConversationId: identity.conversationId,
      composerFocusRevision: 1,
      conversations: readOnly.conversations,
    });
    rerender(
      <>
        <button type="button">Editor</button>
        <Harness view={writableAgain} focusRevision={1} actions={actionsMock()} />
      </>
    );
    expect(editor).toHaveFocus();
  });

  it('announces an adopted non-empty background chat as Opened rather than New chat started', () => {
    const adoptedId = `${identity.conversationId}.bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb`;
    const initial = baseView({
      conversations: { [identity.conversationId]: folderChat() },
    });
    const { rerender } = render(<Harness view={initial} actions={actionsMock()} />);
    const chatRegion = () => document.querySelectorAll('[aria-live="polite"]')[1];

    const withAdopted = baseView({
      selectedConversationId: adoptedId,
      conversations: {
        ...initial.conversations,
        [adoptedId]: folderChat({
          identity: { ...identity, conversationId: adoptedId },
          title: 'Background question',
          activeRunId: RUN_BG,
          runs: {
            [RUN_BG]: {
              identity: { ...identity, conversationId: adoptedId, runId: RUN_BG },
              phase: 'running',
              lastSeq: 1,
            },
          },
        }),
      },
    });
    rerender(<Harness view={withAdopted} actions={actionsMock()} />);
    expect(chatRegion()).toHaveTextContent('Opened Background question');
  });
});

describe('GolemSurface buttons that go away while focused (#747)', () => {
  const chat = (over: Record<string, unknown> = {}) =>
    baseView({
      conversations: {
        [identity.conversationId]: {
          ...baseView().conversations[identity.conversationId],
          ...over,
        },
      },
    });
  const run = (phase: string) => ({
    activeRunId: RUN_A,
    runs: { [RUN_A]: { identity: { ...identity, runId: RUN_A }, phase, lastSeq: 1 } },
  });
  const approval = (phase: string) => ({
    ...run(phase),
    pendingConsentTurn: {
      identity: { ...identity, runId: RUN_A },
      challenge: {
        id: 'challenge-1',
        identity: { ...identity, runId: RUN_A },
        destination,
        destinationDigest: destination.digest,
        expiresAt: Date.now() + 60_000,
      },
    },
  });
  const background = (phase: string) =>
    baseView({
      conversations: {
        ...baseView().conversations,
        [other.conversationId]: {
          ...baseView().conversations[identity.conversationId],
          identity: other,
          workspaceLabel: 'Backend',
          activeRunId: RUN_BG,
          runs: { [RUN_BG]: { identity: { ...other, runId: RUN_BG }, phase, lastSeq: 1 } },
        },
      },
    });
  const queued = (...ids: string[]) =>
    chat({
      queuedTurns: ids.map((queueId) => ({
        queueId,
        state: 'queued',
        message: queueId,
        contextRefs: [],
      })),
    });

  const cases: [string, RegExp, GolemView, GolemView][] = [
    ['Cancel', /cancel the current/i, chat(run('running')), chat(run('canceling'))],
    // The request stays, disabled, while either answer is on its way.
    ['Not now', /not now/i, chat(approval('needs-consent')), chat(approval('canceling'))],
    ['Allow & send', /allow & send/i, chat(approval('needs-consent')), chat(approval('admitting'))],
    ['Retry', /^retry$/i, chat({ lastFailedTurn: true }), chat(run('admitting'))],
    ['Remove', /remove queued message 1/i, queued('q1'), queued()],
    [
      'a background Cancel',
      /cancel the golem run in/i,
      background('running'),
      background('canceling'),
    ],
    ['a background run', /show the golem run in/i, background('running'), background('done')],
  ];

  it.each(cases)('%s hands focus to the message box', (_name, name, before, after) => {
    const actions = actionsMock();
    const { rerender } = render(<Harness view={before} actions={actions} />);
    act(() => screen.getByRole('button', { name }).focus());
    rerender(<Harness view={after} actions={actions} />);

    expect(composer()).toHaveFocus();
  });

  it.each(cases)('%s leaves focus the user has moved alone', (_name, name, before, after) => {
    const actions = actionsMock();
    const shown = (view: GolemView) => (
      <>
        <button type="button">Editor</button>
        <Harness view={view} actions={actions} />
      </>
    );
    const { rerender } = render(shown(before));
    act(() => screen.getByRole('button', { name }).focus());
    const editor = screen.getByRole('button', { name: 'Editor' });
    act(() => editor.focus());
    rerender(shown(after));

    expect(editor).toHaveFocus();
  });

  it('still hands focus on when the run ends while another app is in front', () => {
    const actions = actionsMock();
    const { rerender } = render(<Harness view={chat(run('running'))} actions={actions} />);
    const cancel = screen.getByRole('button', { name: /cancel the current/i });
    act(() => cancel.focus());
    // The window losing focus blurs the button but leaves it the active element.
    fireEvent.blur(cancel);
    expect(cancel).toHaveFocus();
    rerender(<Harness view={chat()} actions={actions} />);

    expect(composer()).toHaveFocus();
  });

  it('leaves focus alone when the same update focuses something else', () => {
    const actions = actionsMock();
    const shown = (view: GolemView, dialog: boolean) => (
      <>
        {dialog && <input autoFocus aria-label="Dialog" />}
        <Harness view={view} actions={actions} />
      </>
    );
    const { rerender } = render(shown(chat(run('running')), false));
    act(() => screen.getByRole('button', { name: /cancel the current/i }).focus());
    rerender(shown(chat(), true));

    expect(screen.getByRole('textbox', { name: 'Dialog' })).toHaveFocus();
  });

  it('leaves focus on the page when the user put it there', () => {
    const actions = actionsMock();
    const { rerender } = render(<Harness view={chat(run('running'))} actions={actions} />);
    const cancel = screen.getByRole('button', { name: /cancel the current/i });
    act(() => cancel.focus());
    act(() => cancel.blur());
    rerender(<Harness view={chat()} actions={actions} />);

    expect(document.body).toHaveFocus();
  });

  it('leaves focus alone when the button that went away never had it', () => {
    const actions = actionsMock();
    const { rerender } = render(<Harness view={chat(run('running'))} actions={actions} />);
    fireEvent.click(screen.getByRole('button', { name: /cancel the current/i }));
    rerender(<Harness view={chat(run('canceling'))} actions={actions} />);

    expect(document.body).toHaveFocus();
  });

  it('keeps focus on a Cancel that is still there', () => {
    const actions = actionsMock();
    const { rerender } = render(<Harness view={chat(run('running'))} actions={actions} />);
    const cancel = screen.getByRole('button', { name: /cancel the current/i });
    act(() => cancel.focus());
    rerender(<Harness view={chat({ ...run('running'), queuedTurns: [] })} actions={actions} />);

    expect(cancel).toHaveFocus();
  });

  it('waits for a freeze to end before handing focus on', () => {
    const actions = actionsMock();
    const { rerender } = render(<Harness view={chat(run('running'))} actions={actions} />);
    const cancel = screen.getByRole('button', { name: /cancel the current/i });
    act(() => cancel.focus());
    // Frozen disables Cancel and the message box together, then gives both back.
    rerender(<Harness view={chat(run('running'))} actions={actions} frozen />);
    expect(screen.getByRole('region', { name: 'Golem transcript' })).not.toHaveFocus();
    rerender(<Harness view={chat()} actions={actions} />);

    expect(composer()).toHaveFocus();
  });

  it('takes no focus while hidden', () => {
    const actions = actionsMock();
    const { rerender } = render(<Harness view={chat(run('running'))} actions={actions} />);
    act(() => screen.getByRole('button', { name: /cancel the current/i }).focus());
    rerender(<Harness view={chat()} actions={actions} visible={false} />);

    expect(document.body).toHaveFocus();
  });

  it('hands focus to the transcript when the chat is read-only', () => {
    const homeId = 'conv-home';
    const home = {
      ...baseView().conversations[identity.conversationId],
      identity: { repoEpoch: 8, workspaceId: 'frontend', conversationId: homeId },
    };
    const readOnly = (phase: string) =>
      baseView({
        hydratedIdentity: home.identity,
        homeConversationId: homeId,
        conversations: {
          ...chat(run(phase)).conversations,
          [homeId]: home,
        },
      });
    const actions = actionsMock();
    const { rerender } = render(<Harness view={readOnly('running')} actions={actions} />);
    act(() => screen.getByRole('button', { name: /cancel the current/i }).focus());
    rerender(<Harness view={readOnly('canceling')} actions={actions} />);

    expect(composer()).toBeDisabled();
    expect(screen.getByRole('region', { name: 'Golem transcript' })).toHaveFocus();
  });

  // The message box takes focus while Enter may still be down from the press.
  it('does not send the draft on a held Enter', () => {
    const actions = actionsMock();
    render(
      <Harness
        view={chat(run('canceling'))}
        actions={actions}
        initialDrafts={{ [identity.conversationId]: 'mid-thought' }}
      />
    );
    fireEvent.keyDown(composer(), { key: 'Enter', repeat: true });
    expect(actions.send).not.toHaveBeenCalled();
    expect(composer()).toHaveValue('mid-thought');
    fireEvent.keyDown(composer(), { key: 'Enter' });
    expect(actions.send).toHaveBeenCalledWith(identity.conversationId, 'mid-thought');
  });
});

it('shows Inspect separately from the missing sandbox and preserves the draft on retry', () => {
  const actions = actionsMock();
  const permissions = {
    mode: 'inspect',
    workspace: '/repo/frontend',
    runtime: 'n/a',
    network: 'n/a',
    tools: ['read_file', 'search', 'glob', 'list'],
    readOnlyRoots: [],
    verification: 'none',
  };
  const panel = (sandbox: string) => (
    <Harness actions={actions} view={baseView({ permissions, sandbox })} />
  );
  const { rerender } = render(panel('missing-bwrap'));
  const group = screen.getByRole('group', { name: 'Golem permissions' });
  expect(group).toHaveTextContent('Inspect');
  expect(group).toHaveTextContent('/repo/frontend');
  expect(group).toHaveTextContent('Runtime n/a');
  expect(group).toHaveTextContent('Network n/a');
  expect(group).toHaveTextContent('Read-only toolchain roots none');
  expect(group).toHaveTextContent('read_file, search, glob, list');
  expect(group).toHaveTextContent('/usr/bin/bwrap is missing. Install bubblewrap');
  fireEvent.change(composer(), { target: { value: 'unfinished' } });
  const retry = within(group).getByRole('button', { name: 'Retry sandbox check' });
  retry.focus();
  fireEvent.click(retry);
  expect(actions.retrySandbox).toHaveBeenCalledTimes(1);
  rerender(panel('retrying'));
  expect(retry).toHaveFocus();
  expect(retry).toHaveAttribute('aria-disabled', 'true');
  fireEvent.click(retry);
  expect(actions.retrySandbox).toHaveBeenCalledTimes(1);
  rerender(panel('bwrap'));
  expect(screen.getByText(/Host sandbox available/)).toHaveFocus();
  expect(composer()).toHaveValue('unfinished');
  expect(group).toHaveTextContent('Network n/a');
});

it('keeps the polite live region across recovery when focus returned to chat and shows other-workspace permissions', () => {
  const actions = actionsMock();
  const permissions = {
    mode: 'inspect',
    workspace: '/repo/backend',
    runtime: 'n/a',
    network: 'n/a',
    tools: ['read_file', 'search', 'glob', 'list'],
    readOnlyRoots: ['/opt/toolchain'],
    verification: 'none',
  };
  const { rerender } = render(
    <Harness actions={actions} view={baseView({ permissions, sandbox: 'seatbelt' })} />
  );
  expect(screen.getByText('Host sandbox available (Seatbelt).')).not.toHaveAttribute('aria-live');

  rerender(
    <Harness actions={actions} view={baseView({ permissions, sandbox: 'temp-unavailable' })} />
  );
  expect(screen.getByText(/temporary folder/)).toHaveAttribute('aria-live', 'polite');

  composer().focus();
  rerender(<Harness actions={actions} view={baseView({ permissions, sandbox: 'retrying' })} />);
  rerender(<Harness actions={actions} view={baseView({ permissions, sandbox: 'seatbelt' })} />);
  const recovered = screen.getByText('Host sandbox available (Seatbelt).');
  expect(recovered).toHaveAttribute('aria-live', 'polite');
  expect(composer()).toHaveFocus();

  const otherId = {
    repoEpoch: identity.repoEpoch,
    workspaceId: 'backend',
    conversationId: 'other',
  };
  const openRepoOtherWorkspace = baseView({
    repoKey: 'repo-1',
    selectedConversationId: 'other',
    permissions,
    sandbox: 'seatbelt',
    conversations: {
      [identity.conversationId]: {
        ...baseView().conversations[identity.conversationId],
        repoKey: 'repo-1',
      },
      other: {
        ...baseView().conversations[identity.conversationId],
        identity: otherId,
        workspaceLabel: 'Backend',
        repoKey: 'repo-1',
      },
    },
  });
  rerender(<Harness actions={actions} view={openRepoOtherWorkspace} />);
  const group = screen.getByRole('group', { name: 'Golem permissions' });
  expect(group).toHaveTextContent('/repo/backend');
  expect(group).toHaveTextContent('/opt/toolchain');
  expect(screen.getByText('Host sandbox available (Seatbelt).')).not.toHaveAttribute('aria-live');

  const closedRepoChat = baseView({
    repoKey: 'repo-1',
    selectedConversationId: 'closed',
    sandbox: 'seatbelt',
    conversations: {
      [identity.conversationId]: {
        ...baseView().conversations[identity.conversationId],
        repoKey: 'repo-1',
      },
      closed: {
        ...baseView().conversations[identity.conversationId],
        identity: { repoEpoch: 1, workspaceId: 'old', conversationId: 'closed' },
        workspaceLabel: 'Old',
        repoKey: 'repo-old',
      },
    },
  });
  rerender(<Harness actions={actions} view={closedRepoChat} />);
  expect(group).not.toHaveTextContent('/repo/backend');
});

describe('Golem permissions ways forward', () => {
  const inspect = {
    mode: 'inspect',
    workspace: '/repo/frontend',
    runtime: 'n/a',
    network: 'n/a',
    tools: ['read_file', 'search', 'glob', 'list'],
    readOnlyRoots: [],
    verification: 'none',
  };
  const group = () => screen.getByRole('group', { name: 'Golem permissions' });
  const panel = (over: Record<string, unknown>, actions = actionsMock()) => (
    <Harness
      actions={actions}
      view={baseView({ permissions: inspect, sandbox: 'bwrap', ...over })}
    />
  );

  it.each(['windows', 'unsupported'])(
    'offers no sandbox retry on a %s host, where the result can never change',
    (sandbox) => {
      render(panel({ sandbox }));
      expect(group()).toHaveTextContent('Host sandbox unavailable on');
      expect(within(group()).queryByRole('button')).toBeNull();
    }
  );

  it('names the temporary folder only when it is the cause', () => {
    const { rerender } = render(panel({ sandbox: 'temp-unavailable' }));
    expect(group()).toHaveTextContent('Check access to the temporary folder');
    rerender(panel({ sandbox: 'timed-out' }));
    expect(group()).toHaveTextContent('timed out');
    expect(group()).not.toHaveTextContent('temporary folder');
    rerender(panel({ sandbox: 'unknown' }));
    expect(group()).toHaveTextContent('availability unknown');
    expect(group()).not.toHaveTextContent('temporary folder');
    expect(within(group()).getByRole('button', { name: 'Retry sandbox check' })).toBeVisible();
  });

  it('offers a retry when the workspace permissions cannot be read and keeps focus in the group', () => {
    const actions = actionsMock();
    render(panel({ permissions: 'unavailable' }, actions));
    expect(group()).toHaveTextContent('Workspace permissions unavailable.');
    const retry = within(group()).getByRole('button', { name: 'Retry workspace permissions' });
    retry.focus();
    fireEvent.click(retry);
    expect(actions.retrySandbox).toHaveBeenCalledTimes(1);
    // The button goes away as the read starts. Focus must not go with it.
    expect(group()).toHaveFocus();
  });

  it('leaves focus in the composer when the permissions retry is clicked with the mouse', () => {
    const actions = actionsMock();
    render(panel({ permissions: 'unavailable' }, actions));
    composer().focus();
    fireEvent.click(within(group()).getByRole('button', { name: 'Retry workspace permissions' }));
    expect(actions.retrySandbox).toHaveBeenCalledTimes(1);
    expect(composer()).toHaveFocus();
  });

  it('keeps the last permissions on screen while the same workspace is read again', () => {
    const { rerender } = render(panel({}));
    for (const permissions of [undefined, 'loading']) {
      rerender(panel({ permissions }));
      expect(group()).toHaveTextContent('/repo/frontend');
      expect(group()).not.toHaveTextContent('Reading workspace permissions');
    }
  });

  it('shows a failed read at once and does not bring the old permissions back', () => {
    const { rerender } = render(panel({}));
    rerender(panel({ permissions: 'unavailable' }));
    expect(group()).toHaveTextContent('Workspace permissions unavailable.');
    expect(group()).not.toHaveTextContent('/repo/frontend');
    rerender(panel({ permissions: 'loading' }));
    expect(group()).toHaveTextContent('Reading workspace permissions');
    expect(group()).not.toHaveTextContent('/repo/frontend');
  });

  it('reads another workspace from scratch instead of showing the last one', () => {
    const { rerender } = render(panel({}));
    const here = baseView().conversations[identity.conversationId];
    rerender(
      panel({
        permissions: undefined,
        repoKey: 'repo-1',
        selectedConversationId: 'other',
        conversations: {
          [identity.conversationId]: { ...here, repoKey: 'repo-1' },
          other: {
            ...here,
            identity: {
              repoEpoch: identity.repoEpoch,
              workspaceId: 'backend',
              conversationId: 'other',
            },
            workspaceLabel: 'Backend',
            repoKey: 'repo-1',
          },
        },
      })
    );
    expect(group()).toHaveTextContent('Reading workspace permissions');
    expect(group()).not.toHaveTextContent('/repo/frontend');
  });
});
