/**
 * Task B5 — the undocked window's root.
 *
 * Every forbidden module is replaced with one that throws on evaluation, so
 * this file is also the root's runtime import boundary: chrome, chips and chat
 * all load here, and any of them reaching an executing owner, the bridge,
 * workspace persistence, the main shortcut handler or the command palette makes
 * the whole suite fail on import rather than on some later assertion.
 */

import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { isMac } from '../../../utils/platform';
import type {
  GolemView,
  GolemWindowState,
  ProjectedConversation,
} from '../../../types/golemWindow';

const FORBIDDEN = [
  '../../../App',
  '../../../stores/golemStore',
  '../../../stores/ideStore',
  '../../../hooks/useGolemBridge',
  '../../../hooks/useKeyboardShortcuts',
  '../../../hooks/useWorkspacePersistence',
  '../../../utils/commands',
  '../../../utils/editorSurface',
  '../../../components/CommandPalette/CommandPalette',
  '../../../components/layout/PanelCommandBar',
] as const;

for (const path of FORBIDDEN) {
  jest.mock(path, () => {
    throw new Error(`GolemWindowRoot must not reach ${path}`);
  });
}
const stopSatellite = jest.fn();
const startSatellite = jest.fn(() => stopSatellite);
const requestReDockMock = jest.fn(() => Promise.resolve());
const retryConnectionMock = jest.fn();
const relayActions = {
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
};

jest.mock('../../../golem/windowSatellite', () => ({
  startGolemSatellite: () => startSatellite(),
  // Stable across renders on purpose: the surface memoizes on it.
  satelliteActions: () => relayActions,
  requestReDock: () => requestReDockMock(),
  retryGolemConnection: () => retryConnectionMock(),
}));

import { GolemWindowRoot } from '../../../components/GolemWindow/GolemWindowRoot';
import { useDraftStore } from '../../../golem/draftStore';
import { NO_PENDING_COMPOSERS, useViewStore } from '../../../golem/viewStore';

const identity = (conversationId: string) => ({
  repoEpoch: 7,
  workspaceId: 'frontend',
  conversationId,
});

function conversation(overrides: Partial<ProjectedConversation> = {}): ProjectedConversation {
  return {
    identity: identity('conv-a'),
    workspaceLabel: 'Frontend',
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
    ...overrides,
  };
}

function viewOf(conv: ProjectedConversation = conversation()): GolemView {
  return {
    bridgePhase: 'ready',
    bridgeError: null,
    hydratedIdentity: conv.identity,
    selectedConversationId: conv.identity.conversationId,
    composerFocusRevision: 0,
    processedThrough: 0,
    chatSurface: 'quiet',
    folderLabel: '',
    repoKey: '',
    homeConversationId: null,
    conversations: { [conv.identity.conversationId]: conv },
  };
}

const readyState: GolemWindowState = {
  mode: 'undocked',
  phase: 'ready',
  instance: 1,
  restorePending: false,
  stateRevision: 3,
  handoff: 1,
};

function install(view: GolemView | null, overrides: Partial<Parameters<typeof set>[0]> = {}) {
  set({ view, state: view === null ? null : readyState, frozen: view === null, ...overrides });
}

const set = (partial: {
  view?: GolemView | null;
  state?: GolemWindowState | null;
  frozen?: boolean;
  pendingComposers?: ReadonlyMap<string, 'send'>;
  error?: string | null;
  projectionError?: string | null;
}) => useViewStore.setState(partial);

/** The platform's own window-command modifier, exactly as the root reads it. */
const PRIMARY: KeyboardEventInit = isMac() ? { metaKey: true } : { ctrlKey: true };

const chord = (key: string, init: KeyboardEventInit = {}): KeyboardEvent => {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
  act(() => {
    window.dispatchEvent(event);
  });
  return event;
};

beforeEach(() => {
  jest.clearAllMocks();
  useDraftStore.setState({ drafts: {} });
  useViewStore.setState({
    view: null,
    state: null,
    frozen: true,
    pendingComposers: NO_PENDING_COMPOSERS,
    error: null,
    projectionError: null,
  });
});

describe('lifecycle', () => {
  it('displays relayed permissions and asks the owner to retry without moving the draft', () => {
    const view: GolemView = {
      ...viewOf(),
      permissions: {
        mode: 'inspect',
        workspace: '/repo/frontend',
        runtime: 'n/a',
        network: 'n/a',
        verification: 'none',
        tools: ['list'],
        readOnlyRoots: [],
      },
      sandbox: 'namespace-check-failed',
    };
    install(view);
    render(<GolemWindowRoot />);
    const group = screen.getByRole('group', { name: 'Golem permissions' });
    expect(group).toHaveTextContent('/repo/frontend');
    expect(group).toHaveTextContent('unprivileged user namespaces');
    const draft = screen.getByRole('textbox', { name: 'Message Golem' });
    fireEvent.change(draft, { target: { value: 'work in progress' } });
    fireEvent.click(screen.getByRole('button', { name: 'Retry sandbox check' }));
    expect(relayActions.retrySandbox).toHaveBeenCalledTimes(1);
    draft.focus();
    act(() => install({ ...view, sandbox: 'bwrap' }));
    expect(group).toHaveTextContent('Host sandbox available (bwrap)');
    expect(draft).toHaveFocus();
    expect(draft).toHaveValue('work in progress');
  });

  it('starts the satellite on mount and stops it on unmount', () => {
    const { unmount } = render(<GolemWindowRoot />);
    expect(startSatellite).toHaveBeenCalledTimes(1);
    unmount();
    expect(stopSatellite).toHaveBeenCalledTimes(1);
  });

  it('names the window and exposes one Golem region', () => {
    install(viewOf());
    render(<GolemWindowRoot />);
    expect(document.title).toBe('Firn — Golem');
    expect(screen.getAllByRole('region', { name: 'Golem' })).toHaveLength(1);
  });

  it('waits with a loading notice until the first projection lands', () => {
    render(<GolemWindowRoot />);
    expect(screen.getByText(/connecting/i)).toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: /message golem/i })).not.toBeInTheDocument();
  });

  it('renders the chat once a projection and a ready phase exist', () => {
    install(viewOf());
    render(<GolemWindowRoot />);
    expect(screen.getByRole('textbox', { name: /message golem/i })).toBeEnabled();
  });

  it('paints the Golem chat colours main published (#684)', () => {
    install({ ...viewOf(), chatSurface: 'ink' });
    render(<GolemWindowRoot />);
    expect(screen.getByRole('region', { name: 'Golem' })).toHaveAttribute('data-surface', 'ink');
  });

  // WebKit posts AXLiveRegionCreated, not AXLiveRegionChanged, for a live
  // region inserted together with its text, and VoiceOver says nothing; the
  // main window recorded that for alerts built like this one. jsdom has no
  // accessibility tree, so this pins the cause: the alert region is mounted,
  // empty, before a failure, and the reason arrives in that same element.
  it('announces a failure through an alert region mounted before it', () => {
    install(viewOf());
    render(<GolemWindowRoot />);
    const region = screen.getByRole('alert');
    expect(region).toBeEmptyDOMElement();

    act(() => set({ error: 'The main window stopped answering.' }));
    expect(screen.getByRole('alert')).toBe(region);
    expect(region).toHaveTextContent('The main window stopped answering.');

    act(() => set({ error: null }));
    expect(screen.getByRole('alert')).toBe(region);
    expect(region).toBeEmptyDOMElement();
  });

  it('shows the failure reason with a retry that reconnects', () => {
    install(viewOf(), { error: 'The main window stopped answering.' });
    render(<GolemWindowRoot />);
    expect(screen.getByRole('alert')).toHaveTextContent('The main window stopped answering.');
    const retry = screen.getByRole('button', { name: /retry connection/i });
    expect(retry).toBeEnabled();
    fireEvent.click(retry);
    expect(retryConnectionMock).toHaveBeenCalledTimes(1);
  });

  // A `closing` with no reason is a transfer Go still believes is running, and
  // windowSatellite refuses to act on it. Rendering the control live there would
  // read as broken: pressed, nothing happens, the strip stays.
  it('disables retry while a reason-less closing is still in flight', () => {
    install(viewOf(), {
      state: { ...readyState, phase: 'closing' },
      error: 'The main window stopped answering.',
    });
    render(<GolemWindowRoot />);
    const retry = screen.getByRole('button', { name: /retry connection/i });
    expect(retry).toBeDisabled();
    expect(retry).toHaveAttribute('title', expect.stringMatching(/waiting for the main window/i));
    expect(screen.getByText(/waiting for the main window to give up the transfer/i)).toBeVisible();
    fireEvent.click(retry);
    expect(retryConnectionMock).not.toHaveBeenCalled();
  });

  it('offers docking with the draft intact when the projection stops updating', () => {
    install(viewOf(), {
      projectionError: 'The conversation is too large to display here.',
      frozen: true,
    });
    useDraftStore.getState().setDraft('conv-a', 'Keep this draft');
    render(<GolemWindowRoot />);

    expect(screen.getByRole('alert')).toHaveTextContent(
      'The conversation is too large to display here.'
    );
    expect(screen.getByText('Dock in main window to continue.')).toBeVisible();
    expect(screen.queryByRole('button', { name: /retry connection/i })).not.toBeInTheDocument();
    const composer = screen.getByRole('textbox', { name: /message golem/i });
    expect(composer).toBeDisabled();
    expect(composer).toHaveValue('Keep this draft');
    const dock = screen.getByRole('button', { name: /dock in main window/i });
    expect(dock).toBeEnabled();
    fireEvent.click(dock);
    expect(requestReDockMock).toHaveBeenCalledTimes(1);
  });

  // The same phase once Go names why is a stalled retirement, and Retry there
  // is a fresh close request that does something.
  it('keeps retry live once the stalled close names a reason', () => {
    install(viewOf(), {
      state: { ...readyState, phase: 'closing', reason: 'The window would not close.' },
      error: 'The window would not close.',
    });
    render(<GolemWindowRoot />);
    const retry = screen.getByRole('button', { name: /retry connection/i });
    expect(retry).toBeEnabled();
    fireEvent.click(retry);
    expect(retryConnectionMock).toHaveBeenCalledTimes(1);
  });
});

describe('window chrome', () => {
  it('docks back into the main window on demand', () => {
    install(viewOf());
    render(<GolemWindowRoot />);
    fireEvent.click(screen.getByRole('button', { name: /dock in main window/i }));
    expect(requestReDockMock).toHaveBeenCalledTimes(1);
  });

  // #684 layout O: no chips row; the title bar names the place and the model
  // button by Send says where a prompt goes.
  it('claims no destination it does not know', () => {
    install(viewOf());
    render(<GolemWindowRoot />);
    expect(screen.queryByRole('button', { name: /^Model and connection/ })).toBeNull();
    expect(screen.queryByText('Remote')).not.toBeInTheDocument();
    expect(screen.queryByText('Local')).not.toBeInTheDocument();
  });

  it('names the place in the title bar, and a read-only chat says so', () => {
    install(viewOf(conversation({ folderLabel: 'firn-ide' })));
    render(<GolemWindowRoot />);
    const titlebar = screen.getByRole('banner');
    expect(within(titlebar).getByText('firn-ide · Frontend')).toHaveAttribute(
      'title',
      'firn-ide · Frontend'
    );
    expect(within(titlebar).queryByText('· Read-only')).not.toBeInTheDocument();

    act(() =>
      install({
        ...viewOf(conversation({ folderLabel: 'firn-ide' })),
        hydratedIdentity: { ...identity('conv-a'), repoEpoch: 99 },
      })
    );
    expect(within(titlebar).getByText('· Read-only')).toBeInTheDocument();
    // Below 520px the word GOLEM is read but not shown, so the place fits.
    const css = readFileSync(
      resolve(__dirname, '../../../components/GolemWindow/GolemWindowRoot.module.css'),
      'utf8'
    );
    expect(css).toMatch(/@media \(max-width: 519px\) \{\s*\.name \{[^}]*clip: rect\(0, 0, 0, 0\)/);
  });

  it('keeps the endpoint and context reachable from the keyboard', () => {
    install(
      viewOf(
        conversation({
          destination: {
            provider: 'anthropic',
            model: 'claude',
            endpoint: 'https://api.example.test/v1',
            classification: 'remote',
            digest: 'abc',
          },
        })
      )
    );
    render(<GolemWindowRoot />);
    const button = screen.getByRole('button', {
      name: 'Model and connection: claude via anthropic, Remote',
    });

    fireEvent.click(button);
    const details = screen.getByRole('group', { name: 'Connection details' });
    expect(within(details).getByText('https://api.example.test/v1')).toBeVisible();
    expect(within(details).getByText('Prompt only')).toBeVisible();

    // Escape closes the details even after focus leaves the button to body,
    // and hands focus back to the button.
    button.blur();
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(screen.queryByRole('group', { name: 'Connection details' })).toBeNull();
    expect(document.activeElement).toBe(button);
  });

  it('gates New chat on the projected chat and says why it is off (#684)', () => {
    install(viewOf());
    render(<GolemWindowRoot />);
    // Nothing asked yet: already new, whatever draft this window holds.
    act(() => useDraftStore.getState().setDraft('conv-a', 'typed'));
    const newChat = () => screen.getByRole('button', { name: 'New chat' });
    expect(newChat()).toBeDisabled();
    expect(newChat()).toHaveAttribute('title', 'This chat is already new');

    const asked = { id: 'u1', runId: 'r0', kind: 'user' as const, text: 'a question' };
    act(() => install(viewOf(conversation({ transcript: [asked] }))));
    expect(newChat()).toBeEnabled();
    expect(newChat()).toHaveAttribute('title', 'New chat');
    fireEvent.click(newChat());
    expect(relayActions.newChat).toHaveBeenCalledWith('conv-a');

    act(() => install(viewOf(conversation({ transcript: [asked], activeRunId: 'run-1' }))));
    expect(newChat()).toBeDisabled();
    expect(newChat()).toHaveAttribute('title', 'Finish or cancel the current run first');
  });

  it('opens the configuration through the relay, never through the IDE', () => {
    install(viewOf());
    render(<GolemWindowRoot />);
    fireEvent.click(screen.getByRole('button', { name: 'Configuration' }));
    expect(relayActions.openConfig).toHaveBeenCalledTimes(1);
  });
});

describe('interaction state', () => {
  it('locks only the composer of a conversation awaiting an acknowledgement', () => {
    install(viewOf(), { pendingComposers: new Map([['conv-a', 'send']]) });
    render(<GolemWindowRoot />);
    // Read-only, not disabled: a disabled control loses keyboard focus in
    // WebKit, and the composer is where a send leaves it (#550).
    expect(screen.getByRole('textbox', { name: /message golem/i })).toHaveAttribute('readonly');
    // The window itself is still usable: the re-dock must never be trapped.
    expect(screen.getByRole('button', { name: /dock in main window/i })).toBeEnabled();
  });

  // WebKit moves keyboard focus to <body> when the focused control becomes
  // disabled and does not give it back; the packaged app recorded Send leaving
  // focus on nothing in this window, and the composer disabled itself the same
  // way under an Enter. jsdom does not model that blur, so these pin the cause:
  // a send hands focus to the composer, which stays enabled (read-only) while
  // the send is unacknowledged and keeps the focus once its draft clears.
  it('keeps keyboard focus in the composer through a Send press', () => {
    install(viewOf());
    useDraftStore.getState().setDraft('conv-a', 'hello');
    relayActions.send.mockImplementationOnce(() =>
      set({ pendingComposers: new Map([['conv-a', 'send']]) })
    );
    render(<GolemWindowRoot />);
    const composer = screen.getByRole('textbox', { name: /message golem/i });
    const send = screen.getByRole('button', { name: 'Send' });

    send.focus();
    fireEvent.click(send);
    expect(relayActions.send).toHaveBeenCalledWith('conv-a', 'hello');
    expect(composer).toHaveFocus();
    expect(composer).toBeEnabled();
    expect(composer).toHaveAttribute('readonly');

    act(() => {
      useDraftStore.getState().clear('conv-a');
      set({ pendingComposers: NO_PENDING_COMPOSERS });
    });
    expect(composer).toHaveFocus();
    expect(composer).not.toHaveAttribute('readonly');
  });

  it('keeps the composer enabled and focused through an Enter send', () => {
    install(viewOf());
    useDraftStore.getState().setDraft('conv-a', 'hello');
    relayActions.send.mockImplementationOnce(() =>
      set({ pendingComposers: new Map([['conv-a', 'send']]) })
    );
    render(<GolemWindowRoot />);
    const composer = screen.getByRole('textbox', { name: /message golem/i });

    composer.focus();
    fireEvent.keyDown(composer, { key: 'Enter' });
    expect(relayActions.send).toHaveBeenCalledWith('conv-a', 'hello');
    expect(composer).toBeEnabled();
    expect(composer).toHaveFocus();
  });

  it('announces nothing while Go has not made this window ready', () => {
    const conv = conversation({
      transcript: [{ id: 'e1', runId: 'r1', kind: 'assistant', text: 'answered' }],
    });
    install(viewOf(conv), { state: { ...readyState, phase: 'closing' }, frozen: true });
    render(<GolemWindowRoot />);
    // Main is still the visible host during a transition, and two windows must
    // not read the same reply out loud.
    expect(document.querySelector('[aria-live="polite"]')).toBeNull();

    act(() => install(viewOf(conv)));
    expect(document.querySelector('[aria-live="polite"]')).not.toBeNull();
  });
});

/**
 * #271 B7 — the same window read through each ownership phase.
 *
 * Ownership is not a boolean here: Go's `phase` says who is allowed to host the
 * conversation, and `handoff` says which transfer attempt a phase belongs to.
 * Every row below drives a real sequence of those snapshots and asks the three
 * questions an assistive technology asks — is there one announcer, where is the
 * focus, and can this be operated — rather than checking a rendered class.
 */
describe('ownership phases', () => {
  const answered = conversation({
    transcript: [{ id: 'e1', runId: 'r1', kind: 'assistant', text: 'answered' }],
    runs: {
      r1: {
        identity: { ...identity('conv-a'), runId: 'r1' },
        phase: 'done',
        lastSeq: 1,
      },
    },
  });
  const announcer = () => document.querySelector('[aria-live="polite"]');
  const composer = () => screen.getByRole('textbox', { name: /message golem/i });
  /** A projection arriving with main's post-`ready` focus bump already on it. */
  const armed = (conv = answered, revision = 1): GolemView => ({
    ...viewOf(conv),
    composerFocusRevision: revision,
  });

  it('stays silent and unfocused until Go makes this window ready', () => {
    install(armed(answered, 0), {
      state: { ...readyState, phase: 'bootstrapping', stateRevision: 1, handoff: 1 },
      frozen: true,
    });
    render(<GolemWindowRoot />);
    expect(announcer()).toBeNull();
    expect(composer()).toBeDisabled();

    // Bootstrapped is still not ready: the drafts have not arrived, so main is
    // the one hosting and the one announcing.
    act(() =>
      install(armed(answered, 0), {
        state: { ...readyState, phase: 'bootstrapped', stateRevision: 2, handoff: 1 },
        frozen: true,
      })
    );
    expect(announcer()).toBeNull();
    expect(document.activeElement).not.toBe(composer());

    // Ready, with the focus revision main bumps once the handoff settles.
    act(() =>
      install(armed(), { state: { ...readyState, stateRevision: 3, handoff: 1 }, frozen: false })
    );
    expect(announcer()).toHaveTextContent('answered');
    expect(composer()).toBeEnabled();
    expect(document.activeElement).toBe(composer());
  });

  it.each([true, false])(
    'waits for main’s final announcement record when ready overtakes it (already read: %s) (#732)',
    (alreadyRead) => {
      // The reply reached this window while main could still announce it.
      // Go's ready event and main's next projection travel independently.
      const early = { ...armed(answered, 0), announcementsPending: true as const };
      install(early, {
        state: { ...readyState, phase: 'bootstrapped', stateRevision: 2, handoff: 1 },
        frozen: true,
      });
      render(<GolemWindowRoot />);
      act(() => install(early));
      expect(announcer()?.textContent ?? '').toBe('');
      expect(relayActions.heard).not.toHaveBeenCalled();

      const final = alreadyRead ? { ...answered, heard: { outcome: 'r1' } } : answered;
      act(() => install(armed(final)));
      expect(announcer()?.textContent).toBe(alreadyRead ? '' : 'answered');
      expect(relayActions.heard).toHaveBeenCalledTimes(alreadyRead ? 0 : 1);
      expect(document.activeElement).toBe(composer());
    }
  );

  it('reads on arrival only what main has not read out (#732)', () => {
    // Main read the first reply, and said so in the projection it published.
    const heard = { ...answered, heard: { outcome: 'r1' } };
    install(armed(heard, 0), {
      state: { ...readyState, phase: 'bootstrapped', stateRevision: 2, handoff: 1 },
      frozen: true,
    });
    render(<GolemWindowRoot />);
    act(() => install(armed(heard), { state: { ...readyState, stateRevision: 3, handoff: 1 } }));
    expect(announcer()).toBeEmptyDOMElement();
    expect(relayActions.heard).not.toHaveBeenCalled();

    const next = conversation({
      ...heard,
      transcript: [
        ...answered.transcript,
        { id: 'e2', runId: 'r2', kind: 'assistant', text: 'and again' },
      ],
      runs: {
        ...answered.runs,
        r2: { identity: { ...identity('conv-a'), runId: 'r2' }, phase: 'done', lastSeq: 2 },
      },
    });
    act(() => install(armed(next), { state: { ...readyState, stateRevision: 3, handoff: 1 } }));
    expect(announcer()).toHaveTextContent(/^and again$/);
    // Reported, so main does not read it again on docking.
    expect(relayActions.heard.mock.calls).toEqual([['conv-a', { outcome: 'r2' }]]);
  });

  it('reads a reply that came while it was closing, if the dock then aborts (#732)', () => {
    install(viewOf(), { state: { ...readyState, stateRevision: 3, handoff: 1 } });
    render(<GolemWindowRoot />);
    act(() =>
      install(viewOf(answered), {
        state: { ...readyState, phase: 'closing', stateRevision: 4, handoff: 2 },
        frozen: true,
      })
    );
    expect(announcer()).toBeNull();
    act(() =>
      install(viewOf(answered), { state: { ...readyState, stateRevision: 5, handoff: 2 } })
    );
    expect(announcer()).toHaveTextContent('answered');
  });

  it('recovers the host role when a re-dock aborts back to ready', () => {
    install(armed(), { state: { ...readyState, stateRevision: 3, handoff: 1 } });
    render(<GolemWindowRoot />);
    expect(announcer()).toHaveTextContent('answered');

    // A re-dock opens: ownership is in doubt, so this window stops speaking and
    // stops accepting text — but the way back must never be trapped.
    act(() =>
      install(armed(), {
        state: { ...readyState, phase: 'closing', stateRevision: 4, handoff: 2 },
        frozen: true,
      })
    );
    expect(announcer()).toBeNull();
    expect(composer()).toBeDisabled();
    expect(screen.getByRole('button', { name: /dock in main window/i })).toBeEnabled();

    // The transfer aborted: the same handoff returns to ready and this window
    // is the host again, with one announcer and the caret back in the composer.
    // The bumped revision is not fixture convenience — main sends exactly this
    // on a `closing` → `ready` recovery (§5.1); see windowRelay.ts `installState`
    // and its "focuses the satellite composer once when the transition aborts".
    act(() =>
      install(armed({ ...answered, heard: { outcome: 'r1' } }, 2), {
        state: { ...readyState, stateRevision: 5, handoff: 2 },
        frozen: false,
      })
    );
    expect(screen.getAllByRole('status')).toHaveLength(2); // runs, chat events (#684)
    // Back without the reply it already read out: a region created with text
    // in it is announced (#724).
    expect(announcer()).toBeEmptyDOMElement();
    expect(document.activeElement).toBe(composer());
  });

  it('hands the conversation over silently on a successful re-dock', () => {
    install(armed(), { state: { ...readyState, stateRevision: 3, handoff: 1 } });
    render(<GolemWindowRoot />);
    composer().blur();

    act(() =>
      install(armed(), {
        state: { ...readyState, phase: 'closing', stateRevision: 6, handoff: 3 },
        frozen: true,
      })
    );
    // Go has confirmed the transfer; main owns the conversation and is about to
    // destroy this window. A projection still in flight must not make the
    // closing window announce a reply main is also about to announce, and must
    // not pull the focus out of the window the user is now looking at.
    act(() =>
      install(armed(answered, 4), {
        state: { ...readyState, phase: 'closed', stateRevision: 7, handoff: 0 },
        frozen: true,
      })
    );
    expect(announcer()).toBeNull();
    expect(document.activeElement).not.toBe(composer());
  });

  it('answers a focus request with a real control when there is no conversation', () => {
    const empty: GolemView = {
      bridgePhase: 'ready',
      bridgeError: null,
      hydratedIdentity: null,
      selectedConversationId: null,
      composerFocusRevision: 0,
      processedThrough: 0,
      chatSurface: 'quiet',
      folderLabel: '',
      repoKey: '',
      homeConversationId: null,
      conversations: {},
    };
    install(empty, { frozen: false });
    render(<GolemWindowRoot />);
    expect(composer()).toBeDisabled();

    act(() => install({ ...empty, composerFocusRevision: 1 }, { frozen: false }));
    expect(document.activeElement).not.toBe(composer());
    expect(document.activeElement).toBe(screen.getByRole('region', { name: 'Golem transcript' }));
  });

  it('states a pending approval in words, not only in colour', () => {
    const run = { ...identity('conv-a'), runId: 'r9' };
    const destination = {
      provider: 'anthropic',
      model: 'claude',
      endpoint: 'https://api.example.test/v1',
      classification: 'remote' as const,
      digest: 'digest-remote',
    };
    install(
      viewOf(
        conversation({
          activeRunId: 'r9',
          runs: { r9: { identity: run, phase: 'needs-consent', lastSeq: 0 } },
          pendingConsentTurn: {
            identity: run,
            challenge: {
              id: 'challenge-1',
              identity: run,
              destination,
              destinationDigest: 'digest-remote',
              expiresAt: 0,
            },
          },
        })
      )
    );
    render(<GolemWindowRoot />);

    const approval = screen.getByRole('group', { name: 'Approval required' });
    expect(approval).toHaveTextContent(/approval before this message leaves the machine/i);
    expect(screen.getByRole('button', { name: /allow & send/i })).toBeEnabled();
    expect(screen.getByRole('button', { name: /not now/i })).toBeEnabled();
    // The chrome's live status is text beside the mark, never the mark alone.
    expect(screen.getByText('APPROVAL')).toBeInTheDocument();
    expect(announcer()).toHaveTextContent(/needs your approval/i);
  });
});

/**
 * #271 B7 — the chrome rules jsdom cannot observe, asserted against the source.
 *
 * jsdom has no layout and no `prefers-reduced-motion`, and `--wails-draggable`
 * is read by the native shell, not by the DOM. Rendering therefore proves
 * nothing about any of them; the stylesheet is the artifact that has to be
 * right, so the stylesheet is what is read.
 */
describe('window chrome contract', () => {
  const here = (name: string) =>
    readFileSync(resolve(__dirname, '../../../components/GolemWindow', name), 'utf8');
  const css = here('GolemWindowRoot.module.css');
  const panelCss = readFileSync(
    resolve(__dirname, '../../../components/Golem/GolemPanel.module.css'),
    'utf8'
  );
  const barCss = readFileSync(
    resolve(__dirname, '../../../components/layout/PanelCommandBar.module.css'),
    'utf8'
  );
  const block = (source: string, selector: string): string =>
    source
      .slice(source.indexOf(selector))
      .slice(0, source.slice(source.indexOf(selector)).indexOf('}') + 1);

  it('reserves the native titlebar inset and keeps the controls out of the drag region', () => {
    // macOS overlays its traffic lights on a frameless window; the inset is
    // what stops them landing on top of the wordmark.
    expect(block(css, ".titlebar[data-traffic-lights='true']")).toContain('padding-left: 78px');
    // The bar drags the window, and every interactive thing on it opts out —
    // a control inside a drag region swallows the click as a drag.
    expect(block(css, '.titlebar {')).toContain('--wails-draggable: drag');
    const noDrag = block(css, '.titlebar button');
    expect(noDrag).toContain('--wails-draggable: no-drag');
    for (const selector of ['.titlebar a', ".titlebar [role='button']", '.error']) {
      expect(noDrag).toContain(selector);
    }
  });

  it('lets the identity yield so the controls survive Go 380px floor', () => {
    // golemWindowMinWidth in app_golem_window.go. At that width only the
    // wordmark can give, so it must be able to shrink AND be clipped.
    expect(block(css, '.wordmark {')).toContain('min-width: 0');
    expect(block(css, '.wordmark {')).toContain('overflow: hidden');
    // The three controls are fixed-size and never wrap onto a second row.
    expect(block(barCss, '.controls {')).toContain('flex: none');
    expect(block(css, '.dock {')).toContain('flex: none');
    expect(block(css, '.dock {')).toContain('white-space: nowrap');
  });

  it('honours reduced motion for every animated thing this window draws', () => {
    const reduced = css.slice(css.indexOf('@media (prefers-reduced-motion: reduce)'));
    // The window's only transition of its own.
    expect(reduced).toContain('.dock');
    // Everything else it animates is Plan A's, reused rather than re-declared,
    // so Plan A's rule is what has to cover it.
    const panelReduced = panelCss.slice(
      panelCss.indexOf('@media (prefers-reduced-motion: reduce)')
    );
    expect(panelReduced).toContain(
      ".transcript[data-live='true'] .entry.assistant:last-child .entryText::after"
    );
    expect(barCss.slice(barCss.indexOf('@media (prefers-reduced-motion: reduce)'))).toContain(
      '.control'
    );
  });

  // The window reuses Plan A's classes outside `.panel` (the chips row). A
  // `var(--golem-*)` with no declaration above it is invalid at computed-value
  // time: the workspace chip drew white (#694). No
  // stylesheet is loaded here, but identity-obj-proxy renders each class under
  // its own name, so every rule that reads a Golem hue can be matched against
  // the live window and each match must sit inside a rule that declares it.
  // Ceiling: a token scan, not a CSS parser. A declaration inside an at-rule
  // counts as unconditional, and a class name both stylesheets define is
  // checked against both.
  it('declares every Golem hue above each element of the window that reads it', () => {
    install(
      viewOf(
        conversation({
          activeRunId: 'r1',
          runs: {
            r1: { identity: { ...identity('conv-a'), runId: 'r1' }, phase: 'running', lastSeq: 0 },
          },
          destination: {
            provider: 'anthropic',
            model: 'claude',
            endpoint: 'https://api.example.test/v1',
            classification: 'remote',
            digest: 'abc',
          },
        })
      )
    );
    render(<GolemWindowRoot />);
    // Each state a hue is drawn in: the run is live and the details open.
    fireEvent.click(screen.getByRole('button', { name: /^Model and connection/ }));

    const rules = [
      ...(panelCss + css).replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g),
    ].map(([, selectors, body]) => ({
      // Commas inside :not() or :is() do not separate selectors.
      selectors: selectors.split(/,(?![^(]*\))/).map((selector) => selector.trim()),
      declares: [...body.matchAll(/(--golem-[\w-]+)\s*:/g)].map((match) => match[1]),
      reads: [...body.matchAll(/var\(\s*(--golem-[\w-]+)/g)].map((match) => match[1]),
    }));
    const scopeOf = (hue: string) =>
      rules.filter((rule) => rule.declares.includes(hue)).flatMap((rule) => rule.selectors);

    const matched: string[] = [];
    const unscoped = rules.flatMap(({ selectors, reads }) =>
      reads.length === 0
        ? []
        : selectors.flatMap((selector) => {
            // A pseudo-element is drawn by, and a state pseudo-class applies to,
            // the element the rest of the selector names: that element is the
            // one that has to see the hue, in any state.
            const query = selector.replace(/::[\w-]+|:(hover|focus-visible|focus|active)\b/g, '');
            const elements = [...document.querySelectorAll(query)];
            if (elements.length > 0) matched.push(selector);
            return elements.flatMap((element) =>
              reads
                .filter((hue) => element.closest(scopeOf(hue).join(',') || ':not(*)') === null)
                .map((hue) => `${selector} reads ${hue}`)
            );
          })
    );

    // Since #684 layout O nothing outside `.panel` reads a Golem hue; the
    // band and the Send row's model button do, inside it. Without them in the
    // match set this would pass on a render that never reached them.
    expect(matched).toEqual(expect.arrayContaining(['.chatToggle', '.destButton']));
    expect([...new Set(unscoped)]).toEqual([]);
  });

  // identity-obj-proxy answers any key with its own name, so the test above
  // cannot tell `panelStyles.hues` from `styles.hues`: the window stylesheet
  // defines no `.hues`, and in the app that class would declare nothing. This
  // pins every class the window reads to the stylesheet it reads it from.
  it('reads each class from the stylesheet that defines it', () => {
    const dir = resolve(__dirname, '../../../components/GolemWindow');
    const source = readFileSync(resolve(dir, 'GolemWindowRoot.tsx'), 'utf8');
    const sheets = new Map(
      [...source.matchAll(/^import (\w+) from '(.+\.module\.css)';$/gm)].map(([, name, file]) => [
        name,
        readFileSync(resolve(dir, file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, ''),
      ])
    );
    expect([...sheets.keys()]).toEqual(
      expect.arrayContaining(['barStyles', 'panelStyles', 'styles'])
    );

    const references = [...source.matchAll(/\b(\w+)\.(\w+)\b/g)].filter(([, name]) =>
      sheets.has(name)
    );
    expect(references.map(([reference]) => reference)).toContain('panelStyles.hues');
    const undefinedClasses = references
      .filter(([, name, key]) => !new RegExp(`\\.${key}(?![\\w-])`).test(sheets.get(name)!))
      .map(([reference]) => reference);
    expect(undefinedClasses).toEqual([]);
  });
});

describe('scoped shortcuts', () => {
  it('requests the re-dock on the native close chord', () => {
    install(viewOf());
    render(<GolemWindowRoot />);
    const event = chord('w', PRIMARY);
    expect(event.defaultPrevented).toBe(true);
    expect(requestReDockMock).toHaveBeenCalledTimes(1);
  });

  it('suppresses every reload chord', () => {
    install(viewOf());
    render(<GolemWindowRoot />);
    expect(chord('r', PRIMARY).defaultPrevented).toBe(true);
    expect(chord('R', { ...PRIMARY, shiftKey: true }).defaultPrevented).toBe(true);
    expect(chord('F5').defaultPrevented).toBe(true);
    expect(chord('F5', { ctrlKey: true }).defaultPrevented).toBe(true);
  });

  it('re-selects the focused conversation to bump the composer focus', () => {
    install(viewOf());
    render(<GolemWindowRoot />);
    expect(chord('I', { ...PRIMARY, shiftKey: true }).defaultPrevented).toBe(true);
    expect(relayActions.select).toHaveBeenCalledWith('conv-a');
  });

  it('does nothing on the focus chord with no selected conversation', () => {
    install({ ...viewOf(), selectedConversationId: null });
    render(<GolemWindowRoot />);
    chord('I', { ...PRIMARY, shiftKey: true });
    expect(relayActions.select).not.toHaveBeenCalled();
  });

  it('leaves unrelated chords to the platform', () => {
    install(viewOf());
    render(<GolemWindowRoot />);
    // The window-command modifier is not a licence to swallow everything under
    // it: copy, and the other window's close modifier, both pass through.
    expect(chord('c', PRIMARY).defaultPrevented).toBe(false);
    expect(chord('w', isMac() ? { ctrlKey: true } : { metaKey: true }).defaultPrevented).toBe(
      false
    );
    expect(chord('w').defaultPrevented).toBe(false);
    expect(requestReDockMock).not.toHaveBeenCalled();
  });
});
