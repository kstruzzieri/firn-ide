/**
 * Task B8 — the Golem conversation view.
 *
 * TDD: written before `components/Golem/GolemPanel.tsx` exists.
 *
 * Everything the panel shows is read from `golemStore`, so these tests drive
 * the store the way the bridge does — status hydration, streamed events, run
 * status — and assert only on what a user (or a screen reader) can perceive.
 */

import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { readFileSync } from 'node:fs';
import { useMemo, useState, type ReactElement } from 'react';
import { CommandPalette } from '../../../components/CommandPalette';
import { GolemPanel } from '../../../components/Golem';
import { GolemConfigWorkspace } from '../../../components/GolemConfig/GolemConfigWorkspace';
import { useDraftStore } from '../../../golem/draftStore';
import { useGitStore } from '../../../stores/gitStore';
import { __resetGolemStore, useGolemStore } from '../../../stores/golemStore';
import { useIDEStore } from '../../../stores/ideStore';
import { parseGolemStatus } from '../../../types/golem';
import { computeEffectiveCenter } from '../../../utils/centerLayout';
import { derivedFacts } from '../../helpers/capabilityFacts';
import { createCommands } from '../../../utils/commands';

const mockRunGolemTurn = jest.fn();
const mockPermissions = jest.fn();
const mockSandbox = jest.fn();
const mockCancelGolemRun = jest.fn();
const mockReloadGolemSettings = jest.fn();
const mockApplyGolemSettings = jest.fn();
const mockResetGolemConversation = jest.fn();
const mockPlanGolemModelCheck = jest.fn();
const mockRunGolemModelCheck = jest.fn();

jest.mock('../../../wails/bindings', () => {
  const actual = jest.requireActual('../../../wails/bindings');
  return {
    ...actual,
    RunGolemTurn: (...args: unknown[]) => mockRunGolemTurn(...args),
    GetGolemPermissions: (...args: unknown[]) => mockPermissions(...args),
    ProbeGolemSandbox: (...args: unknown[]) => mockSandbox(...args),
    CancelGolemRun: (...args: unknown[]) => mockCancelGolemRun(...args),
    ReloadGolemSettings: (...args: unknown[]) => mockReloadGolemSettings(...args),
    ApplyGolemSettings: (...args: unknown[]) => mockApplyGolemSettings(...args),
    ListGolemProfiles: async () => ({ status: 'loaded', profiles: [] }),
    ResetGolemConversation: (...args: unknown[]) => mockResetGolemConversation(...args),
    PlanGolemModelCheck: (...args: unknown[]) => mockPlanGolemModelCheck(...args),
    RunGolemModelCheck: (...args: unknown[]) => mockRunGolemModelCheck(...args),
    CancelGolemModelCheck: async () => ({ status: 'cancelled' }),
  };
});

// The command-palette focus-interplay test below mounts the real
// CommandPalette, which relies on <dialog> methods jsdom does not implement.
beforeAll(() => {
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
    configurable: true,
    value(this: HTMLDialogElement) {
      this.setAttribute('open', '');
    },
  });
  Object.defineProperty(HTMLDialogElement.prototype, 'close', {
    configurable: true,
    value(this: HTMLDialogElement) {
      this.removeAttribute('open');
    },
  });
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
    configurable: true,
    value: jest.fn(),
  });
});

// ── fixtures ──────────────────────────────────────────────────────────────────

const EPOCH = 7;
const WS = 'frontend';
const CONV = 'conv-frontend';
const OTHER_WS = 'backend';
const OTHER_CONV = 'conv-backend';
const RUN_A = '11111111-1111-4111-8111-111111111111';
const RUN_B = '22222222-2222-4222-8222-222222222222';
const RUN_BG = '33333333-3333-4333-8333-333333333333';

const identity = { repoEpoch: EPOCH, workspaceId: WS, conversationId: CONV };
const runIdentity = (runId: string, over: Partial<typeof identity> = {}) => ({
  ...identity,
  ...over,
  runId,
});

const remoteDestination = {
  provider: 'anthropic',
  model: 'claude-opus',
  endpoint: 'https://api.example.test/v1',
  classification: 'remote' as const,
  digest: 'digest-remote',
};
const localDestination = {
  provider: 'ollama',
  model: 'qwen3',
  endpoint: 'http://127.0.0.1:11434',
  classification: 'local' as const,
  digest: 'digest-local',
};

const challengeFor = (runId: string) => ({
  id: 'challenge-1',
  identity: runIdentity(runId),
  destination: remoteDestination,
  destinationDigest: remoteDestination.digest,
  expiresAt: Date.now() + 5 * 60_000,
});

const statusPayload = (over: Record<string, unknown> = {}) => ({
  available: true,
  workspaceLabel: 'Frontend',
  identity,
  destination: localDestination,
  needsConsent: false,
  activeRuns: [],
  ...over,
});

const acceptedAdmission = (runId: string) => ({
  state: 'accepted',
  identity: runIdentity(runId),
  destination: localDestination,
  context: { included: 0, bytes: 0, excluded: 0 },
});

const consentAdmission = (runId: string) => ({
  state: 'needs_consent',
  identity: runIdentity(runId),
  destination: remoteDestination,
  context: { included: 0, bytes: 0, excluded: 0 },
  consentChallenge: challengeFor(runId),
});

const eventPayload = (over: Record<string, unknown> = {}) => ({
  protocol: 1,
  threadId: CONV,
  runId: RUN_A,
  seq: 1,
  type: 'run.started',
  payload: {},
  raw: '{}',
  ...over,
});

// ── crypto ────────────────────────────────────────────────────────────────────

let uuidQueue: string[] = [];
const originalCrypto = Object.getOwnPropertyDescriptor(globalThis, 'crypto');

beforeAll(() => {
  Object.defineProperty(globalThis, 'crypto', {
    configurable: true,
    writable: true,
    value: {
      randomUUID: () => {
        const next = uuidQueue.shift();
        if (!next) throw new Error('test exhausted the queued UUIDs');
        return next;
      },
    },
  });
});

afterAll(() => {
  if (originalCrypto) Object.defineProperty(globalThis, 'crypto', originalCrypto);
});

// ── harness ───────────────────────────────────────────────────────────────────

const store = () => useGolemStore.getState();

const hydrate = (over: Record<string, unknown> = {}) => {
  act(() => {
    store().hydrateStatus(parseGolemStatus(statusPayload(over)));
  });
};

const selectFocused = () => {
  act(() => {
    store().selectConversation(CONV);
  });
};

const composer = () => screen.getByRole('textbox', { name: /message golem/i });
const sendButton = () => screen.getByRole('button', { name: 'Send' });
const transcriptRegion = () => screen.getByRole('region', { name: 'Golem transcript' });
const liveRegion = (): HTMLElement => {
  const region = document.querySelector('[aria-live="polite"]');
  if (!(region instanceof HTMLElement)) throw new Error('no polite live region');
  return region;
};

const type = (value: string) => {
  fireEvent.change(composer(), { target: { value } });
};

const pressEnter = (over: Record<string, unknown> = {}) => {
  fireEvent.keyDown(composer(), { key: 'Enter', ...over });
};

const flush = async () => {
  await act(async () => {
    await Promise.resolve();
  });
};

/**
 * The run region says "Golem is working." only once a run has lasted this long
 * (#732). Tests that read those words run on a fake clock.
 */
const WORKING_HOLD_MS = 500;
const holdOver = () =>
  act(() => {
    jest.advanceTimersByTime(WORKING_HOLD_MS);
  });

afterEach(() => {
  jest.useRealTimers();
});

const applyGolemStyles = () => {
  const element = document.createElement('style');
  element.textContent = [
    readFileSync('src/styles/reset.css', 'utf8'),
    readFileSync('src/components/Golem/GolemPanel.module.css', 'utf8'),
  ].join('\n');
  document.head.appendChild(element);
  return element;
};

/**
 * jsdom has no layout, so a scroll container's geometry has to be supplied.
 * `scrollTop` is backed by a real value here because the assertion is whether
 * the panel wrote to it.
 */
const fakeScroll = (
  element: HTMLElement,
  geometry: { scrollTop: number; scrollHeight: number; clientHeight: number }
) => {
  let scrollTop = geometry.scrollTop;
  Object.defineProperty(element, 'scrollTop', {
    configurable: true,
    get: () => scrollTop,
    set: (value: number) => {
      scrollTop = value;
    },
  });
  Object.defineProperty(element, 'scrollHeight', {
    configurable: true,
    get: () => geometry.scrollHeight,
  });
  Object.defineProperty(element, 'clientHeight', {
    configurable: true,
    get: () => geometry.clientHeight,
  });
  fireEvent.scroll(element);
};

beforeEach(() => {
  localStorage.removeItem('firn.golemChatSurface');
  __resetGolemStore();
  // Composer drafts are host-lifetime now (#271 B4), so they outlive a store
  // reset by design — which is exactly why each test has to clear them.
  useDraftStore.setState({ drafts: {} });
  useIDEStore.setState(useIDEStore.getInitialState());
  jest.clearAllMocks();
  mockPermissions.mockReturnValue(new Promise(() => {}));
  mockSandbox.mockReturnValue(new Promise(() => {}));
  uuidQueue = [RUN_A, RUN_B];
  mockRunGolemTurn.mockResolvedValue(acceptedAdmission(RUN_A));
  mockCancelGolemRun.mockResolvedValue(undefined);
  mockResetGolemConversation.mockResolvedValue(undefined);
  mockReloadGolemSettings.mockResolvedValue({
    busy: false,
    projection: {
      state: 'missing',
      sourceOrigin: 'none',
      readOnly: false,
      editable: false,
      routes: [],
      models: [],
      providers: [],
      diagnostics: [{ code: 'config_missing', subjectKind: '', subjectName: '', blocking: true }],
    },
  });
});

it('loads permissions only when visible, ignores stale roots and keeps the host result', async () => {
  const permissions = {
    mode: 'inspect',
    workspace: '/second',
    runtime: 'n/a',
    network: 'n/a',
    verification: 'none',
    tools: ['list'],
    readOnlyRoots: [],
  };
  let finish!: (value: unknown) => void;
  mockPermissions
    .mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      })
    )
    .mockResolvedValueOnce(permissions);
  mockSandbox.mockResolvedValueOnce('seatbelt-failed').mockResolvedValueOnce('seatbelt');
  hydrate();
  const { rerender } = render(<GolemPanel visible={false} />);
  expect(mockPermissions).not.toHaveBeenCalled();
  expect(mockSandbox).not.toHaveBeenCalled();
  rerender(<GolemPanel visible />);
  await flush();
  expect(screen.getByText(/Seatbelt check failed/)).toBeVisible();
  hydrate({
    identity: { ...identity, repoEpoch: identity.repoEpoch + 1, conversationId: 'second' },
  });
  await flush();
  finish({ ...permissions, workspace: '/first' });
  await flush();
  expect(screen.getByText('/second')).toBeVisible();
  expect(screen.queryByText('/first')).toBeNull();
  expect(mockSandbox).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: 'Retry sandbox check' }));
  composer().focus();
  type('draft');
  await flush();
  expect(mockSandbox.mock.calls).toEqual([[false], [true]]);
  const hostReady = screen.getByText('Host sandbox available (Seatbelt).');
  expect(hostReady).toBeVisible();
  expect(hostReady).toHaveAttribute('aria-live', 'polite');
  expect(composer()).toHaveFocus();
  expect(composer()).toHaveValue('draft');
  expect(mockRunGolemTurn).not.toHaveBeenCalled();
  rerender(<GolemPanel visible={false} />);
  rerender(<GolemPanel visible />);
  expect(screen.getByText('Host sandbox available (Seatbelt).')).not.toHaveAttribute('aria-live');
});

it('refreshes permissions across chats in the open repo and retries unavailable reads', async () => {
  const mkPerms = (workspace: string) => ({
    mode: 'inspect',
    workspace,
    runtime: 'n/a',
    network: 'n/a',
    verification: 'none',
    tools: ['list'],
    readOnlyRoots: [],
  });
  mockSandbox.mockResolvedValue('unknown');
  mockPermissions
    .mockRejectedValueOnce(new Error('transient'))
    .mockResolvedValueOnce(mkPerms('/repo/frontend'))
    .mockResolvedValueOnce(mkPerms('/repo/backend'))
    .mockRejectedValueOnce(new Error('transient-2'))
    .mockResolvedValueOnce(mkPerms('/repo/frontend-reopened'));

  useGolemStore.setState({ folderLabel: 'Repo', repoKey: 'repo-1' });
  hydrate({
    identity: { repoEpoch: EPOCH - 1, workspaceId: OTHER_WS, conversationId: OTHER_CONV },
    workspaceLabel: 'Backend',
  });
  hydrate();

  const { rerender } = render(<GolemPanel visible />);
  await flush();
  expect(screen.getByText('Workspace permissions unavailable.')).toBeVisible();

  fireEvent.click(screen.getByRole('button', { name: 'Retry sandbox check' }));
  await flush();
  expect(screen.getByText('/repo/frontend')).toBeVisible();

  act(() => {
    store().selectConversation(OTHER_CONV);
  });
  await flush();
  expect(screen.getByText('/repo/backend')).toBeVisible();
  expect(mockPermissions).toHaveBeenLastCalledWith({
    repoEpoch: EPOCH,
    workspaceId: OTHER_WS,
    conversationId: OTHER_CONV,
  });

  act(() => {
    store().selectConversation(CONV);
  });
  await flush();
  expect(screen.getByText('Workspace permissions unavailable.')).toBeVisible();

  rerender(<GolemPanel visible={false} />);
  rerender(<GolemPanel visible />);
  await flush();
  expect(screen.getByText('/repo/frontend-reopened')).toBeVisible();
});

it('rereads unavailable permissions without probing a host that can never change', async () => {
  mockSandbox.mockResolvedValue('windows');
  mockPermissions.mockRejectedValueOnce(new Error('transient')).mockResolvedValueOnce({
    mode: 'inspect',
    workspace: '/repo/frontend',
    runtime: 'n/a',
    network: 'n/a',
    verification: 'none',
    tools: ['list'],
    readOnlyRoots: [],
  });
  hydrate();
  render(<GolemPanel visible />);
  await flush();
  expect(screen.getByText('Workspace permissions unavailable.')).toBeVisible();

  fireEvent.click(screen.getByRole('button', { name: 'Retry workspace permissions' }));
  await flush();
  expect(screen.getByText('/repo/frontend')).toBeVisible();
  expect(mockSandbox.mock.calls).toEqual([[false]]);
  expect(screen.getByText(/Host sandbox unavailable on Windows/)).toBeVisible();
});

// ── identity and destination ──────────────────────────────────────────────────

describe('GolemPanel destination', () => {
  // #684 layout O: the chips row is gone. The header names the chat's place,
  // and the model button on the Send row says where a prompt goes.
  const modelButton = () => screen.getByRole('button', { name: /^Model and connection/ });

  it('names the place in the header and the model on the Send row', async () => {
    hydrate();
    selectFocused();
    render(<GolemPanel visible />);

    const header = screen.getByRole('group', { name: 'Golem panel header' });
    expect(within(header).getByText('Frontend')).toHaveAttribute('title', 'Frontend');
    expect(within(header).queryByText('· Read-only')).not.toBeInTheDocument();
    expect(screen.queryByText('Connection')).not.toBeInTheDocument();

    expect(modelButton()).toHaveAccessibleName('Model and connection: qwen3 via ollama, Local');
    expect(modelButton()).toHaveTextContent('qwen3·Local');
    expect(modelButton()).toHaveAttribute('aria-expanded', 'false');

    await userEvent.click(modelButton());
    const details = screen.getByRole('group', { name: 'Connection details' });
    expect(modelButton()).toHaveAttribute('aria-controls', details.id);
    expect(
      [...details.querySelectorAll('dt')].map((term) => [
        term.textContent,
        term.nextElementSibling?.textContent,
      ])
    ).toEqual([
      ['Model', 'qwen3'],
      ['Provider', 'ollama'],
      ['Runs on', 'This computer (Local)'],
      ['Endpoint', 'http://127.0.0.1:11434'],
      ['Context', 'Prompt only'],
    ]);
  });

  it('paints the app-wide Golem chat colours and follows a change at once (#684)', () => {
    hydrate();
    selectFocused();
    render(<GolemPanel visible />);
    const panel = screen.getByRole('region', { name: 'Golem transcript' }).parentElement!;
    expect(panel).toHaveClass('panel');
    expect(panel).toHaveAttribute('data-surface', 'quiet');

    act(() => useGolemStore.getState().setChatSurface('ink'));
    expect(panel).toHaveAttribute('data-surface', 'ink');
  });

  it('says Remote by its word and a cloud, never by colour alone', async () => {
    hydrate({ destination: remoteDestination });
    selectFocused();
    render(<GolemPanel visible />);

    expect(modelButton()).toHaveAccessibleName(
      `Model and connection: ${remoteDestination.model} via ${remoteDestination.provider}, Remote`
    );
    expect(modelButton()).toHaveAttribute('data-classification', 'remote');
    expect(within(modelButton()).getByText('Remote')).toBeInTheDocument();
    expect(within(modelButton()).queryByText('Local')).not.toBeInTheDocument();
    // Assert the leading icon explicitly (the trailing chevron also uses <path>).
    const [leadIcon] = modelButton().querySelectorAll('svg');
    expect(leadIcon?.querySelector('path')).not.toBeNull();
    expect(leadIcon?.querySelector('rect')).toBeNull();

    await userEvent.click(modelButton());
    expect(screen.getByText(`${new URL(remoteDestination.endpoint).host} (Remote)`)).toBeVisible();
  });

  it('keeps Connection details open on interior click, closes on outside click or toggle, and falls back for non-URL endpoints', async () => {
    const user = userEvent.setup();
    hydrate({
      destination: {
        ...remoteDestination,
        endpoint: 'custom-gateway-host',
      },
    });
    selectFocused();
    const { rerender } = render(<GolemPanel visible />);

    await user.click(modelButton());
    const details = screen.getByRole('group', { name: 'Connection details' });
    expect(within(details).getByText('custom-gateway-host (Remote)')).toBeVisible();
    // Popover follows the trigger button in DOM order for linear screen-reader reading.
    expect(modelButton().compareDocumentPosition(details) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING
    );

    // Clicking text inside the popover keeps it open (text stays selectable).
    fireEvent.mouseDown(within(details).getByText('Prompt only'));
    expect(screen.getByRole('group', { name: 'Connection details' })).toBeInTheDocument();

    // Clicking outside closes it.
    fireEvent.mouseDown(screen.getByRole('region', { name: 'Golem transcript' }));
    expect(screen.queryByRole('group', { name: 'Connection details' })).toBeNull();
    expect(modelButton()).toHaveAttribute('aria-expanded', 'false');

    // Reopen and toggle closed from the button itself; freezing also closes and disables it.
    await user.click(modelButton());
    expect(screen.getByRole('group', { name: 'Connection details' })).toBeInTheDocument();
    await user.click(modelButton());
    expect(screen.queryByRole('group', { name: 'Connection details' })).toBeNull();

    await user.click(modelButton());
    expect(screen.getByRole('group', { name: 'Connection details' })).toBeInTheDocument();
    rerender(<GolemPanel visible frozen />);
    expect(screen.queryByRole('group', { name: 'Connection details' })).toBeNull();
    expect(modelButton()).toBeDisabled();
  });
});

// ── header live indicator (the sr-only phase) ─────────────────────────────────

describe('GolemPanel live indicator', () => {
  // The reply cursor is the one moving mark a run shows: it says where text is
  // landing. The working line's words and timer say the run is live, so no dot
  // pulses and nothing glows. Ceiling: a token scan of the two Golem sheets;
  // the docked bar's tile comes from PanelCommandBar.module.css and is not in it.
  it('animates only the reply cursor, and no Golem rule draws a glow', () => {
    const sheets = [
      'src/components/Golem/GolemPanel.module.css',
      'src/components/GolemWindow/GolemWindowRoot.module.css',
    ]
      .map((file) => readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, ''))
      .join('\n');
    const animated = [...sheets.matchAll(/([^{}]+)\{([^{}]*)\}/g)].flatMap(
      ([, selectors, body]) => {
        const name = /animation(?:-name)?\s*:(?!\s*none\b)\s*([\w-]+)/.exec(body)?.[1];
        return name ? [{ selector: selectors.trim(), name }] : [];
      }
    );

    expect(animated.map((rule) => rule.selector)).toEqual([
      ".transcript[data-live='true'] .entry.assistant:last-child .entryText::after",
    ]);
    // The cursor still blinks: the keyframes it names exist.
    expect(sheets).toContain(`@keyframes ${animated[0].name} {`);
    expect(sheets).not.toMatch(/box-shadow|drop-shadow/);
  });

  it('names the live phase while a run is live, and is quiet while idle', async () => {
    hydrate();
    selectFocused();
    render(<GolemPanel visible />);

    expect(screen.queryByText('RUNNING')).not.toBeInTheDocument();

    type('long one');
    pressEnter();
    await flush();

    // The phase is readable (sr-only).
    expect(screen.getByText('RUNNING')).toBeInTheDocument();

    // A cancel the backend has not answered yet is its own phase, and the
    // sr-only label names it for a screen reader (the working line's
    // "Canceling…" is aria-hidden).
    mockCancelGolemRun.mockReturnValueOnce(new Promise(() => {}));
    fireEvent.click(screen.getByRole('button', { name: /cancel the current golem run/i }));

    expect(screen.getByText('CANCELING')).toBeInTheDocument();
    expect(screen.queryByText('RUNNING')).not.toBeInTheDocument();

    act(() => {
      store().ingestRunStatus({ identity: runIdentity(RUN_A), state: 'canceled' });
    });

    expect(screen.queryByText('CANCELING')).not.toBeInTheDocument();
  });

  it('shows a working notice while a run is live and removes it on terminal', async () => {
    hydrate();
    selectFocused();
    render(<GolemPanel visible />);

    expect(screen.queryByText(/Thinking|Responding|Running/)).not.toBeInTheDocument();

    type('do the thing');
    pressEnter();
    await flush();

    // No tool running yet → thinking; the notice is present and obvious.
    expect(screen.getByText('Thinking…')).toBeInTheDocument();

    // A running tool becomes the activity verbatim.
    act(() => {
      store().ingestEvent(
        eventPayload({
          seq: 2,
          type: 'tool.started',
          payload: { toolCallId: 'call-1', name: 'search', preview: '' },
        })
      );
    });
    expect(screen.getByText('Running search…')).toBeInTheDocument();
    expect(screen.queryByText('Thinking…')).not.toBeInTheDocument();

    // Terminal clears the notice entirely.
    act(() => {
      store().ingestEvent(eventPayload({ seq: 3, type: 'run.finished', payload: {} }));
    });
    expect(screen.queryByText(/Thinking|Responding|Running/)).not.toBeInTheDocument();
  });

  it('announces a stable working state without exposing the ticking elapsed time', async () => {
    jest.useFakeTimers();
    hydrate();
    selectFocused();
    render(<GolemPanel visible />);

    type('do the thing');
    pressEnter();
    await flush();

    // Only a run that lasts is worth a "working": one that ends at once says
    // only how it ended (#732). The visible working line does not wait.
    act(() => {
      jest.advanceTimersByTime(WORKING_HOLD_MS - 1);
    });
    expect(liveRegion()).toBeEmptyDOMElement();
    expect(screen.getByText('0s')).toBeInTheDocument();
    act(() => {
      jest.advanceTimersByTime(1);
    });
    expect(liveRegion()).toHaveTextContent('Golem is working.');
    expect(liveRegion()).not.toHaveTextContent(/\d+s/);
    expect(liveRegion()).toHaveAttribute('aria-atomic', 'false');

    act(() => {
      store().ingestEvent(
        eventPayload({ seq: 2, type: 'message.delta', payload: { messageId: 'm1', text: 'hi' } })
      );
    });
    expect(liveRegion()).toHaveTextContent('Golem is working.');

    mockCancelGolemRun.mockReturnValueOnce(new Promise(() => {}));
    fireEvent.click(screen.getByRole('button', { name: /cancel the current golem run/i }));
    expect(liveRegion()).toHaveTextContent('Golem is working.');
    holdOver();

    expect(liveRegion()).toHaveTextContent('Golem is canceling.');
    expect(liveRegion()).not.toHaveTextContent(/\d+s/);
  });

  it('restarts elapsed time when a queued run takes over', async () => {
    jest.useFakeTimers();
    try {
      hydrate();
      selectFocused();
      render(<GolemPanel visible />);

      type('first');
      pressEnter();
      await flush();
      act(() => jest.advanceTimersByTime(2200));
      expect(screen.getByText('2s')).toBeInTheDocument();

      type('second');
      pressEnter();
      mockRunGolemTurn.mockResolvedValueOnce(acceptedAdmission(RUN_B));
      act(() => {
        store().ingestEvent(eventPayload({ seq: 2, type: 'run.finished', payload: {} }));
      });
      await flush();

      expect(store().conversations[CONV].activeRunId).toBe(RUN_B);
      expect(screen.getByText('0s')).toBeInTheDocument();
      expect(screen.queryByText('2s')).not.toBeInTheDocument();
    } finally {
      jest.useRealTimers();
    }
  });

  // The silent-run regression, end to end: a capped tool loop reaches the panel
  // as a plain run.finished whose only distinguishing mark is `stopReason`.
  // Nothing else in the run produces a rendered row, so if the notice does not
  // land here the user is left with a prompt, some tool chips, and an idle
  // status bar.
  it('shows and announces a run that stopped at a cap instead of going quiet', async () => {
    hydrate();
    selectFocused();
    render(<GolemPanel visible />);

    type('what is internal/runhistory responsible for?');
    pressEnter();
    await flush();

    act(() => {
      store().ingestEvent(
        eventPayload({
          seq: 1,
          type: 'tool.started',
          payload: { toolCallId: 't1', name: 'read_file', preview: 'read_file(a)' },
        })
      );
      store().ingestEvent(
        eventPayload({
          seq: 2,
          type: 'run.finished',
          payload: { stopReason: 'step_cap_reached', model: 'qwen3.6-35b-a3b' },
        })
      );
    });
    await flush();

    const notice = 'Golem stopped: it reached its tool-call limit. It did not answer.';
    expect(screen.getByText(notice)).toBeInTheDocument();
    expect(liveRegion()).toHaveTextContent(`Golem error. ${notice}`);
    expect(store().conversations[CONV].activeRunId).toBeNull();
  });

  // #395: an error row stays in the transcript, so the announcement must read
  // only the latest run's errors. A retry that answers is not followed by the
  // previous run's no-answer error, and a second no-answer run is spoken again.
  const finishWithoutAnswer = (runId: string, seq: number) => {
    act(() => {
      store().ingestEvent(
        eventPayload({ runId, seq, type: 'run.finished', payload: { stopReason: 'completed' } })
      );
    });
  };
  const noAnswer = 'Golem error. The Golem run ended without an answer.';

  it('does not repeat an earlier run’s error after a later run answers', async () => {
    hydrate();
    selectFocused();
    render(<GolemPanel visible />);

    type('first');
    pressEnter();
    await flush();
    finishWithoutAnswer(RUN_A, 1);
    await flush();
    expect(liveRegion()).toHaveTextContent(noAnswer);

    mockRunGolemTurn.mockResolvedValueOnce(acceptedAdmission(RUN_B));
    type('again');
    pressEnter();
    await flush();
    act(() => {
      store().ingestEvent(
        eventPayload({
          runId: RUN_B,
          seq: 1,
          type: 'message.delta',
          payload: { messageId: 'm2', text: 'the answer' },
        })
      );
    });
    finishWithoutAnswer(RUN_B, 2);
    await flush();

    expect(liveRegion()).toHaveTextContent('the answer');
    expect(liveRegion()).not.toHaveTextContent('Golem error');
  });

  it('does not repeat an earlier run’s error when the latest terminal run has no rows', async () => {
    // A canceled consent turn's only row is retagged to the run that replaces
    // it, so the latest terminal run can own no transcript rows at all. The
    // earlier run's error must still stay out of the announcement.
    hydrate();
    selectFocused();
    render(<GolemPanel visible />);

    type('first');
    pressEnter();
    await flush();
    finishWithoutAnswer(RUN_A, 1);
    await flush();
    expect(liveRegion()).toHaveTextContent(noAnswer);

    act(() => {
      const conversation = store().conversations[CONV];
      useGolemStore.setState({
        conversations: {
          ...store().conversations,
          [CONV]: {
            ...conversation,
            runs: {
              ...conversation.runs,
              [RUN_B]: { identity: runIdentity(RUN_B), phase: 'canceled', lastSeq: -1 },
            },
          },
        },
      });
    });

    expect(liveRegion()).toHaveTextContent('Golem run canceled.');
    expect(liveRegion()).not.toHaveTextContent('Golem error');
  });

  it('announces a second run that ends without an answer again', async () => {
    hydrate();
    selectFocused();
    render(<GolemPanel visible />);

    type('first');
    pressEnter();
    await flush();
    finishWithoutAnswer(RUN_A, 1);
    await flush();
    const first = within(liveRegion()).getByText(noAnswer);

    mockRunGolemTurn.mockResolvedValueOnce(acceptedAdmission(RUN_B));
    type('again');
    pressEnter();
    await flush();
    finishWithoutAnswer(RUN_B, 1);
    await flush();

    // Same words, but a new node: a polite region speaks an insertion, while
    // an unchanged node would stay silent.
    const second = within(liveRegion()).getByText(noAnswer);
    expect(second).not.toBe(first);
  });

  it('announces a terminal run before the queued run working state', async () => {
    jest.useFakeTimers();
    hydrate();
    selectFocused();
    render(<GolemPanel visible />);

    type('first');
    pressEnter();
    await flush();
    holdOver();
    const firstWorkingAnnouncement = within(liveRegion()).getByText('Golem is working.');
    type('second');
    pressEnter();

    mockRunGolemTurn.mockResolvedValueOnce(acceptedAdmission(RUN_B));
    act(() => {
      store().ingestEvent(
        eventPayload({ seq: 2, type: 'message.delta', payload: { messageId: 'm1', text: 'ok' } })
      );
      store().ingestEvent(
        eventPayload({ seq: 3, type: 'run.finished', payload: { stopReason: 'completed' } })
      );
    });
    await flush();

    expect(liveRegion()).toHaveTextContent(/^ok$/);
    holdOver();
    expect(liveRegion()).toHaveTextContent(/^Golem is working\.$/);
    expect(within(liveRegion()).getByText('Golem is working.')).not.toBe(firstWorkingAnnouncement);
  });

  it('disables the live reply caret animation for reduced motion', () => {
    const stylesheet = applyGolemStyles();
    try {
      const media = Array.from(stylesheet.sheet?.cssRules ?? []).find(
        (rule) => (rule as CSSMediaRule).media?.mediaText === '(prefers-reduced-motion: reduce)'
      ) as CSSMediaRule | undefined;
      const caret = Array.from(media?.cssRules ?? []).find((rule) =>
        (rule as CSSStyleRule).selectorText?.includes('.entryText::after')
      ) as CSSStyleRule | undefined;
      expect(caret?.style.animation).toBe('none');
    } finally {
      stylesheet.remove();
    }
  });

  it('flags a turn the consent shelf is holding', async () => {
    hydrate({ destination: remoteDestination });
    selectFocused();
    mockRunGolemTurn.mockResolvedValueOnce(consentAdmission(RUN_A));
    render(<GolemPanel visible />);

    type('send this remotely');
    pressEnter();
    await flush();

    expect(screen.getByText('APPROVAL')).toBeInTheDocument();
  });
});

// ── blocked states ────────────────────────────────────────────────────────────

describe('GolemPanel blocked states', () => {
  it('sends when nothing blocks the conversation', () => {
    hydrate();
    selectFocused();
    render(<GolemPanel visible />);
    type('hello');

    expect(sendButton()).toBeEnabled();
  });

  it('reports no workspace and disables send', () => {
    render(<GolemPanel visible />);

    expect(screen.getByText('Open a workspace to chat with Golem.')).toBeInTheDocument();
    expect(sendButton()).toBeDisabled();
  });

  it('reports a binding still in flight and disables send', () => {
    hydrate();
    selectFocused();
    render(<GolemPanel visible />);
    type('hello');
    act(() => {
      useGolemStore.setState({ bridgePhase: 'binding' });
    });

    expect(screen.getByText('Connecting to Golem…')).toBeInTheDocument();
    expect(sendButton()).toBeDisabled();
  });

  it('reports a stale hydration and disables send', () => {
    hydrate();
    hydrate({
      identity: { repoEpoch: EPOCH, workspaceId: OTHER_WS, conversationId: OTHER_CONV },
      workspaceLabel: 'Backend',
    });
    selectFocused();
    render(<GolemPanel visible />);

    // Same folder, another workspace: read-only, and the notice says how to
    // continue (#684 board F).
    expect(
      screen.getByText(
        'Frontend is not the open workspace. Switch to Frontend in the header to continue this chat.'
      )
    ).toBeInTheDocument();
    expect(composer()).toBeDisabled();
    expect(composer()).toHaveAttribute('placeholder', 'Switch to Frontend to continue this chat');
    // The header says so outside the shortened place, so it is never cut off.
    const header = screen.getByRole('group', { name: 'Golem panel header' });
    expect(within(header).getByText('· Read-only')).not.toHaveClass('hdrContext');
    expect(sendButton()).toBeDisabled();
  });

  it('lands focus on the way back when a read-only chat opens, not on the header', () => {
    hydrate();
    hydrate({
      identity: { repoEpoch: EPOCH, workspaceId: OTHER_WS, conversationId: OTHER_CONV },
      workspaceLabel: 'Backend',
    });
    render(<GolemPanel visible />);

    act(() => {
      store().selectConversation(CONV);
    });

    expect(document.activeElement).toBe(
      screen.getByRole('button', { name: 'Back to the Backend chat' })
    );
  });

  it('reports an unavailable backend and disables send', () => {
    hydrate({ available: false });
    selectFocused();
    render(<GolemPanel visible />);
    type('hello');

    expect(screen.getByText('Golem is unavailable in this workspace.')).toBeInTheDocument();
    expect(sendButton()).toBeDisabled();
  });

  it('renders config, policy, and consent warnings inline rather than only as a toast', () => {
    hydrate({
      available: false,
      needsConsent: true,
      warnings: ['Policy blocks remote providers.', 'No API key is configured.'],
      initError: 'golem.yaml could not be read.',
    });
    selectFocused();
    const { container } = render(<GolemPanel visible />);

    expect(within(container).getByText('Policy blocks remote providers.')).toBeInTheDocument();
    expect(within(container).getByText('No API key is configured.')).toBeInTheDocument();
    expect(within(container).getByText('golem.yaml could not be read.')).toBeInTheDocument();
    expect(
      within(container).getByText(
        'This workspace asks for approval before sending anything to a provider.'
      )
    ).toBeInTheDocument();
  });

  it('prefers the backend init error over the generic unavailable copy', () => {
    hydrate({ available: false, initError: 'golem.yaml could not be read.' });
    selectFocused();
    render(<GolemPanel visible />);

    expect(screen.queryByText('Golem is unavailable in this workspace.')).not.toBeInTheDocument();
    expect(screen.getByText('golem.yaml could not be read.')).toBeInTheDocument();
  });
});

// ── composer ──────────────────────────────────────────────────────────────────

describe('GolemPanel composer', () => {
  beforeEach(() => {
    hydrate();
    selectFocused();
  });

  it('sends on Enter and stages the prompt visibly while clearing the draft', async () => {
    render(<GolemPanel visible />);

    type('hello there');
    pressEnter();
    await flush();

    expect(mockRunGolemTurn).toHaveBeenCalledTimes(1);
    expect(mockRunGolemTurn.mock.calls[0][0]).toMatchObject({
      identity: runIdentity(RUN_A),
      message: 'hello there',
      consentChallengeId: '',
    });
    expect(composer()).toHaveValue('');
    expect(within(transcriptRegion()).getByText('hello there')).toBeInTheDocument();
  });

  it('leaves Shift+Enter to the textarea so it inserts a newline', () => {
    render(<GolemPanel visible />);

    type('first line');
    const event = fireEvent.keyDown(composer(), {
      key: 'Enter',
      shiftKey: true,
      cancelable: true,
    });

    expect(mockRunGolemTurn).not.toHaveBeenCalled();
    // Not prevented: the textarea's own newline insertion must still happen.
    expect(event).toBe(true);
    expect(composer()).toHaveValue('first line');
  });

  it('disables send for a blank or whitespace-only draft', () => {
    render(<GolemPanel visible />);

    expect(sendButton()).toBeDisabled();
    type('   ');
    expect(sendButton()).toBeDisabled();
    pressEnter();
    expect(mockRunGolemTurn).not.toHaveBeenCalled();

    type('real');
    expect(sendButton()).toBeEnabled();
  });

  it('does not send an Enter that is committing an IME composition, but does send the next one', async () => {
    render(<GolemPanel visible />);

    type('こんにちは');
    // `isComposing` is on the native event; the key is identical either way.
    fireEvent.keyDown(composer(), { key: 'Enter', isComposing: true });
    await flush();

    expect(mockRunGolemTurn).not.toHaveBeenCalled();

    pressEnter();
    await flush();

    expect(mockRunGolemTurn).toHaveBeenCalledTimes(1);
  });

  it('sends from the Send button too', async () => {
    render(<GolemPanel visible />);

    type('via button');
    fireEvent.click(sendButton());
    await flush();

    expect(mockRunGolemTurn).toHaveBeenCalledTimes(1);
  });
});

// ── composer focus requests ───────────────────────────────────────────────────

describe('GolemPanel composer focus', () => {
  // ⌘⇧I in the first second of a repository arrives while the bridge is still
  // binding, so the textarea is disabled and cannot take focus. The request has
  // to stay armed until it can be honoured.
  it('honours a focus request raised before the conversation bound', () => {
    render(<GolemPanel visible />);
    expect(composer()).toBeDisabled();

    act(() => store().requestComposerFocus());
    expect(document.activeElement).not.toBe(composer());

    // The bind path: `hydrateStatus` selects the conversation without raising a
    // focus request of its own, so only the armed one can move focus here.
    hydrate();

    expect(composer()).toBeEnabled();
    expect(document.activeElement).toBe(composer());
  });

  it('does not re-spend an honoured request on a later visibility flip', () => {
    hydrate();
    selectFocused();
    const { rerender } = render(<GolemPanel visible />);

    act(() => store().requestComposerFocus());
    expect(document.activeElement).toBe(composer());

    act(() => composer().blur());
    rerender(<GolemPanel visible={false} />);
    rerender(<GolemPanel visible />);

    expect(document.activeElement).not.toBe(composer());
  });
});

// ── draft durability ──────────────────────────────────────────────────────────

describe('GolemPanel draft', () => {
  it('survives an unmount, so the draft outlives any remount of the panel', () => {
    hydrate();
    selectFocused();
    const { unmount } = render(<GolemPanel visible />);

    type('half-written thought');
    unmount();
    render(<GolemPanel visible />);

    expect(composer()).toHaveValue('half-written thought');
  });

  it('survives a workspace change and stays attached to its own conversation', () => {
    hydrate();
    hydrate({
      identity: { repoEpoch: EPOCH, workspaceId: OTHER_WS, conversationId: OTHER_CONV },
      workspaceLabel: 'Backend',
    });
    render(<GolemPanel visible />);
    // The bound workspace's chat takes the draft.
    expect(store().selectedConversationId).toBe(OTHER_CONV);
    type('backend draft');

    act(() => {
      store().selectConversation(CONV);
    });
    expect(composer()).toHaveValue('');

    act(() => {
      store().selectConversation(OTHER_CONV);
    });
    expect(composer()).toHaveValue('backend draft');
  });
});

// ── host admission (#271 B4) ──────────────────────────────────────────────────
//
// The docked host owns the composer text and drops it only when the store's
// admission accepted it. A refusal keeps what the user typed and says why.

describe('GolemPanel admission', () => {
  const newChatButton = () => screen.getByRole('button', { name: 'New chat' });
  const toast = () => useIDEStore.getState().toast;

  beforeEach(() => {
    hydrate();
    selectFocused();
  });

  it('clears an accepted draft immediately, before the provider has answered', () => {
    // Never resolves: the draft must go on local admission alone.
    mockRunGolemTurn.mockReturnValue(new Promise(() => {}));
    render(<GolemPanel visible />);

    type('hello there');
    pressEnter();

    expect(mockRunGolemTurn).toHaveBeenCalledTimes(1);
    expect(composer()).toHaveValue('');
    expect(toast()).toBeNull();
  });

  it('keeps a refused draft and explains the refusal', () => {
    render(<GolemPanel visible />);
    type('keep this');

    // The binding is gone, so the store refuses. The textarea stays enabled —
    // the conversation is still known — so Enter really does reach the adapter.
    act(() => {
      store().invalidateBinding();
    });
    pressEnter();

    expect(mockRunGolemTurn).not.toHaveBeenCalled();
    expect(composer()).toHaveValue('keep this');
    expect(toast()).toMatchObject({ type: 'error' });
    expect(toast()?.message).toEqual(expect.any(String));
    expect(toast()?.message).not.toBe('');
  });

  it('refuses New chat while a run is live and keeps the draft', () => {
    mockRunGolemTurn.mockReturnValue(new Promise(() => {}));
    render(<GolemPanel visible />);

    type('first');
    pressEnter();
    type('leftover');

    // The store would refuse a clear here (a live run could re-hydrate a
    // cleared conversation), so the button is disabled rather than lying.
    expect(newChatButton()).toBeDisabled();
    expect(composer()).toHaveValue('leftover');
  });

  it('freezes every action the moment a handoff starts', () => {
    const { rerender } = render(<GolemPanel visible />);
    type('mid-thought');

    rerender(<GolemPanel visible frozen />);

    expect(composer()).toBeDisabled();
    expect(sendButton()).toBeDisabled();
    expect(newChatButton()).toBeDisabled();
    // Spec §5.3: a disabled composer says why, in text, until the window is
    // ready or the attempt is retired.
    expect(screen.getByText('Moving Golem to its own window…')).toBeInTheDocument();

    // A click or keydown that raced the barrier is refused by the handler too,
    // not only by `disabled` — and the draft is still here for the new owner.
    pressEnter();
    fireEvent.click(sendButton());
    expect(mockRunGolemTurn).not.toHaveBeenCalled();
    expect(composer()).toHaveValue('mid-thought');

    rerender(<GolemPanel visible />);
    expect(screen.queryByText('Moving Golem to its own window…')).toBeNull();
  });
});

// ── queue ─────────────────────────────────────────────────────────────────────

describe('GolemPanel queue', () => {
  const startBusyRun = async () => {
    hydrate();
    selectFocused();
    mockRunGolemTurn.mockReturnValue(new Promise(() => {}));
    render(<GolemPanel visible />);
    type('first');
    pressEnter();
    await flush();
  };

  it('queues a send made while a run is busy and keeps it editable and removable', async () => {
    await startBusyRun();

    type('second');
    pressEnter();
    await flush();

    const queued = screen.getByRole('textbox', { name: /queued message/i });
    expect(queued).toHaveValue('second');
    expect(composer()).toHaveValue('');
    // Only the first turn reached the backend.
    expect(mockRunGolemTurn).toHaveBeenCalledTimes(1);

    fireEvent.change(queued, { target: { value: 'second, edited' } });
    expect(store().conversations[CONV].queuedTurns[0].message).toBe('second, edited');

    fireEvent.click(screen.getByRole('button', { name: /remove queued message/i }));
    expect(store().conversations[CONV].queuedTurns).toHaveLength(0);
    expect(screen.queryByRole('textbox', { name: /queued message/i })).not.toBeInTheDocument();
  });

  it('numbers each queued control instead of repeating one name n times', async () => {
    await startBusyRun();

    type('second');
    pressEnter();
    await flush();
    type('third');
    pressEnter();
    await flush();

    expect(screen.getByRole('textbox', { name: 'Queued message 1' })).toHaveValue('second');
    expect(screen.getByRole('textbox', { name: 'Queued message 2' })).toHaveValue('third');
    expect(screen.getByRole('button', { name: 'Remove queued message 1' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Remove queued message 2' })).toBeInTheDocument();
  });
});

// ── consent ───────────────────────────────────────────────────────────────────

describe('GolemPanel consent', () => {
  const askConsent = async () => {
    hydrate({ destination: remoteDestination });
    selectFocused();
    mockRunGolemTurn.mockResolvedValueOnce(consentAdmission(RUN_A));
    render(<GolemPanel visible />);
    type('send this remotely');
    pressEnter();
    await flush();
  };

  it('shows the real destination and both choices', async () => {
    await askConsent();

    const shelf = screen.getByRole('group', { name: /approval/i });
    expect(within(shelf).getByText('anthropic')).toBeInTheDocument();
    expect(within(shelf).getByText('claude-opus')).toBeInTheDocument();
    expect(within(shelf).getByText('https://api.example.test/v1')).toBeInTheDocument();
    // [#355] Allowing grants the provider endpoint, not the one model named above.
    expect(
      within(shelf).getByText('Covers every model at this endpoint, not just claude-opus.')
    ).toBeInTheDocument();
    expect(within(shelf).getByRole('button', { name: 'Allow & send' })).toBeInTheDocument();
    expect(within(shelf).getByRole('button', { name: 'Not now' })).toBeInTheDocument();
  });

  it('still offers Cancel while the shelf holds the turn', async () => {
    await askConsent();

    // A turn awaiting approval is a run the backend still owns, so the composer
    // keeps the way out that every other live phase has.
    expect(store().conversations[CONV].runs[RUN_A].phase).toBe('needs-consent');
    expect(
      screen.getByRole('button', { name: /cancel the current golem run/i })
    ).toBeInTheDocument();
  });

  it('allowing retries the same turn once with the opaque challenge id', async () => {
    await askConsent();
    mockRunGolemTurn.mockResolvedValue(acceptedAdmission(RUN_A));

    fireEvent.click(screen.getByRole('button', { name: 'Allow & send' }));
    await flush();

    expect(mockRunGolemTurn).toHaveBeenCalledTimes(2);
    expect(mockRunGolemTurn.mock.calls[1][0]).toMatchObject({
      identity: runIdentity(RUN_A),
      message: 'send this remotely',
      consentChallengeId: 'challenge-1',
    });
    expect(store().conversations[CONV].pendingConsentTurn).toBeNull();
  });

  it('disables approval while the consent grant is being admitted', async () => {
    await askConsent();
    mockRunGolemTurn.mockImplementationOnce(() => new Promise(() => {}));

    const allow = screen.getByRole('button', { name: 'Allow & send' });
    fireEvent.click(allow);

    expect(allow).toBeDisabled();
  });

  it('disables cancellation while the consent grant is being admitted', async () => {
    await askConsent();
    let resolveGrant!: (value: unknown) => void;
    mockRunGolemTurn.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveGrant = resolve;
        })
    );

    fireEvent.click(screen.getByRole('button', { name: 'Allow & send' }));

    const decline = screen.getByRole('button', { name: 'Not now' });
    expect(decline).toBeDisabled();
    expect(
      screen.queryByRole('button', { name: /cancel the current golem run/i })
    ).not.toBeInTheDocument();
    fireEvent.click(decline);
    expect(mockCancelGolemRun).not.toHaveBeenCalled();

    resolveGrant(acceptedAdmission(RUN_A));
    await flush();
    expect(
      screen.getByRole('button', { name: /cancel the current golem run/i })
    ).toBeInTheDocument();
  });

  it('declining cancels the pending run identity', async () => {
    await askConsent();

    fireEvent.click(screen.getByRole('button', { name: 'Not now' }));
    await flush();

    expect(mockCancelGolemRun).toHaveBeenCalledTimes(1);
    expect(mockCancelGolemRun.mock.calls[0][0]).toMatchObject(runIdentity(RUN_A));
    // No second turn: declining must not smuggle the prompt out.
    expect(mockRunGolemTurn).toHaveBeenCalledTimes(1);
  });

  it('announces the shelf once rather than on every render', async () => {
    await askConsent();

    const announced = liveRegion().textContent;
    expect(announced).toMatch(/approval/i);
    expect(announced).toContain('anthropic');

    // A re-render that changes nothing about the challenge must not re-announce,
    // which for a polite region means the text must not change.
    type('unrelated keystrokes');
    expect(liveRegion().textContent).toBe(announced);
    expect(document.querySelectorAll('[aria-live]')).toHaveLength(2); // runs, chat events (#684)
  });
});

// ── transcript and announcements ──────────────────────────────────────────────

describe('GolemPanel transcript', () => {
  const startRun = async () => {
    hydrate();
    selectFocused();
    render(<GolemPanel visible />);
    type('what is up');
    pressEnter();
    await flush();
  };

  const delta = (text: string, seq: number) =>
    act(() => {
      store().ingestEvent(
        eventPayload({ seq, type: 'message.delta', payload: { messageId: 'm1', text } })
      );
    });

  const finish = (seq = 3) =>
    act(() => {
      store().ingestEvent(eventPayload({ seq, type: 'run.finished', payload: {} }));
    });

  it('keeps a live reply plain and parses markdown only after the run finishes', async () => {
    await startRun();
    delta('**streaming**', 2);

    const live = screen.getByText('**streaming**');
    expect(live.querySelector('strong')).toBeNull();

    finish();

    const transcript = screen.getByRole('region', { name: 'Golem transcript' });
    const settled = within(transcript).getByText('streaming');
    expect(settled.tagName).toBe('STRONG');
    expect(within(transcript).queryByText('**streaming**')).toBeNull();
  });

  it('restores ordinary list markers while leaving GFM task lists unbulleted', async () => {
    const stylesheet = applyGolemStyles();
    try {
      await startRun();
      delta('- bullet\n\n1. numbered\n\n- [ ] task', 2);
      finish();

      const bullet = screen.getByText('bullet').closest('ul');
      const numbered = screen.getByText('numbered').closest('ol');
      const task = screen.getByText('task').closest('ul');
      expect(bullet).not.toBeNull();
      expect(numbered).not.toBeNull();
      expect(task).not.toBeNull();
      expect(getComputedStyle(bullet!)).toHaveProperty('listStyle', 'disc');
      expect(getComputedStyle(numbered!)).toHaveProperty('listStyle', 'decimal');
      expect(getComputedStyle(task!)).toHaveProperty('listStyle', 'none');
    } finally {
      stylesheet.remove();
    }
  });

  it('does not expose an unsafe link destination after sanitization', async () => {
    await startRun();
    delta('[bad](javascript:alert(1))', 2);
    finish();

    const region = screen.getByRole('region', { name: 'Golem transcript' });
    expect(region).toHaveTextContent('bad');
    expect(region).not.toHaveTextContent('javascript:');
    expect(region.querySelector('a')).toBeNull();
  });

  it('renders assistant markdown but keeps raw HTML inert', async () => {
    await startRun();

    // Two blocks in one delta so the bold and the literal HTML never share a
    // paragraph: **x** must become real bold, <b>y</b> must stay visible text.
    delta('**x**\n\n<b>y</b>', 2);
    finish();

    // Real markdown: a <strong>, not the literal asterisks.
    const bold = screen.getByText('x');
    expect(bold.tagName).toBe('STRONG');
    expect(screen.queryByText('**x**')).toBeNull();

    // The security invariant: raw HTML from the model is inert text. getByText
    // is the guard — an innerHTML render would show a bold "y" whose text
    // content is "y", and this exact-text query would find nothing. No
    // rehype-raw, no dangerouslySetInnerHTML, so the <b> never becomes live.
    const literal = screen.getByText('<b>y</b>');
    expect(literal.querySelector('b')).toBeNull();
  });

  it('renders a fenced code block as a pre > code with the code text', async () => {
    await startRun();
    delta('```\nconst a = 1;\n```', 2);
    finish();

    const code = screen.getByRole('region', { name: 'Golem transcript' }).querySelector('pre code');
    expect(code).not.toBeNull();
    expect(code?.textContent).toContain('const a = 1;');
  });

  it('renders a markdown list as list items', async () => {
    await startRun();
    delta('- a\n- b', 2);
    finish();

    const items = screen.getAllByRole('listitem');
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveTextContent('a');
    expect(items[1]).toHaveTextContent('b');
  });

  it('renders a link as non-navigating text with a visible destination', async () => {
    await startRun();
    delta('[t](http://x.test/p)', 2);
    finish();

    const region = screen.getByRole('region', { name: 'Golem transcript' });
    const link = screen.getByText('t');
    // In WKWebView an <a href> click navigates the whole app to an attacker
    // URL — so there must be no navigating anchor at all.
    expect(link.closest('a')).toBeNull();
    expect(region.querySelector('a[href]')).toBeNull();
    expect(region).toHaveTextContent('t (http://x.test/p)');
  });

  it('drops an image to its alt text with no img element', async () => {
    await startRun();
    delta('![a pixel](http://x.test/p.png)', 2);
    finish();

    const region = screen.getByRole('region', { name: 'Golem transcript' });
    // The webview would fetch an <img src>; alt survives as plain text instead.
    expect(screen.getByText('a pixel')).toBeInTheDocument();
    expect(region.querySelector('img')).toBeNull();
  });

  it('renders a user prompt as literal text, not markdown', async () => {
    hydrate();
    selectFocused();
    render(<GolemPanel visible />);
    type('**x**');
    pressEnter();
    await flush();

    // Markdown is assistant-only: a user's own **x** is not model output.
    const prompt = within(transcriptRegion()).getByText('**x**');
    expect(prompt.tagName).not.toBe('STRONG');
    expect(prompt.querySelector('strong')).toBeNull();
  });

  it('keeps exactly one polite live region stable through deltas', async () => {
    jest.useFakeTimers();
    await startRun();
    holdOver();

    expect(document.querySelectorAll('[aria-live]')).toHaveLength(2); // runs, chat events (#684)
    const working = liveRegion().textContent;
    expect(working).toBe('Golem is working.');

    delta('par', 2);
    delta('tial', 3);

    expect(liveRegion().textContent).toBe(working);
    expect(screen.getByText('partial')).toBeInTheDocument();
  });

  it('announces a completed message when the run finishes', async () => {
    await startRun();
    delta('all done now', 2);

    act(() => {
      store().ingestEvent(eventPayload({ seq: 3, type: 'run.finished', payload: {} }));
    });

    expect(liveRegion()).toHaveTextContent('all done now');
  });

  it('announces a failure transition', async () => {
    await startRun();

    act(() => {
      store().ingestEvent(
        eventPayload({ seq: 2, type: 'run.failed', payload: { message: 'the provider refused' } })
      );
    });

    expect(liveRegion()).toHaveTextContent(/the provider refused/);
  });

  it('shows the whole failure reason a failed run carries and puts it in the polite status region (#640)', async () => {
    await startRun();
    // The Go presenter caps every message at 200 UTF-16 units, the
    // transcript's own error cap, so no part of the reason is cut here. This
    // is its longest sentence with 40-unit provider and model names.
    const reason =
      'The conversation is too long for model ' +
      'm'.repeat(40) +
      ' on ' +
      'p'.repeat(40) +
      ' (HTTP 413). Start a new chat or send a shorter message.';
    expect(reason.length).toBeLessThanOrEqual(200);

    act(() => {
      store().ingestEvent(
        eventPayload({ seq: 2, type: 'run.failed', payload: { code: 'internal', message: reason } })
      );
    });

    expect(screen.getByText(reason)).toBeInTheDocument();
    const region = liveRegion();
    expect(region).toHaveAttribute('role', 'status');
    expect(region).toHaveTextContent(`Golem run failed. ${reason}`);
  });

  it('announces an error that arrives without moving any phase', async () => {
    jest.useFakeTimers();
    await startRun();
    holdOver();
    expect(liveRegion()).toHaveTextContent('Golem is working.');

    mockCancelGolemRun.mockRejectedValueOnce('the backend refused the cancel');
    fireEvent.click(screen.getByRole('button', { name: /cancel the current golem run/i }));
    await flush();

    // A refused cancel puts the run back where it was, so no phase moved and
    // no run is terminal — the error row is the only thing that changed.
    expect(store().conversations[CONV].runs[RUN_A].phase).toBe('running');
    expect(liveRegion()).toHaveTextContent('the backend refused the cancel');
  });

  it('announces a cancellation transition', async () => {
    await startRun();

    act(() => {
      store().ingestRunStatus({ identity: runIdentity(RUN_A), state: 'canceled' });
    });

    expect(liveRegion()).toHaveTextContent(/cancel/i);
  });

  it('exposes the scrolling transcript as a focusable region', async () => {
    await startRun();

    const region = screen.getByRole('region', { name: 'Golem transcript' });
    // WKWebView does not make a bare scroll container keyboard-focusable, so a
    // keyboard-only reader could not scroll back through the conversation.
    expect(region).toHaveAttribute('tabindex', '0');
    act(() => region.focus());
    expect(document.activeElement).toBe(region);
    // `log` would carry an implicit aria-live and fight the one deliberate
    // polite region.
    expect(region).not.toHaveAttribute('aria-live');
    expect(document.querySelectorAll('[aria-live]')).toHaveLength(2); // runs, chat events (#684)
  });

  it('follows the stream while the reader is already at the newest row', async () => {
    await startRun();
    const region = screen.getByRole('region', { name: 'Golem transcript' });
    fakeScroll(region, { scrollTop: 400, scrollHeight: 500, clientHeight: 100 });

    delta('streaming on', 2);

    expect(region.scrollTop).toBe(500);
  });

  it('leaves a reader who has scrolled back exactly where they are', async () => {
    await startRun();
    const region = screen.getByRole('region', { name: 'Golem transcript' });
    fakeScroll(region, { scrollTop: 0, scrollHeight: 500, clientHeight: 100 });

    delta('streaming on', 2);

    expect(region.scrollTop).toBe(0);
  });

  it('leaves every entry but the streaming one referentially stable across a delta', async () => {
    await startRun();
    delta('first', 2);
    const before = store().conversations[CONV].transcript;

    delta(' and more', 3);
    const after = store().conversations[CONV].transcript;

    // Reference stability is what lets the memoized row skip: the array is new
    // on every publish, but only the entry the delta touched is. Asserting the
    // enabling condition rather than a render count — a render-count spy would
    // need the in-file row component exported, which the plan forbids.
    expect(after).not.toBe(before);
    expect(after[0]).toBe(before[0]);
    expect(after[after.length - 1]).not.toBe(before[before.length - 1]);
  });
});

// ── showing the panel again (#724) ────────────────────────────────────────────
//
// WebKit posts a live region created with text as an announcement, so the
// regions must not come back holding what they already said while shown.

describe('GolemPanel live regions when shown again', () => {
  const liveTexts = () =>
    Array.from(document.querySelectorAll('[aria-live]'), (region) => region.textContent ?? '');

  const failRun = (seq: number, message: string) =>
    act(() => {
      store().ingestEvent(eventPayload({ seq, type: 'run.failed', payload: { message } }));
    });

  it('does not bring back a failure or chat event it already announced', async () => {
    jest.useFakeTimers();
    const { rerender } = render(<GolemPanel visible />);
    hydrate();
    selectFocused();
    expect(liveTexts()[1]).toMatch(/New chat/); // the chat event, heard while shown
    type('what is up');
    pressEnter();
    await flush();
    failRun(2, 'the provider refused');
    expect(liveRegion()).toHaveTextContent(/the provider refused/);

    rerender(<GolemPanel visible={false} />);
    rerender(<GolemPanel visible />);

    expect(liveTexts()).toEqual(['', '']);

    // Only what was already said stays quiet: the next run is announced, and
    // starting it does not bring the earlier failure back with it.
    mockRunGolemTurn.mockResolvedValueOnce(acceptedAdmission(RUN_B));
    type('again');
    pressEnter();
    await flush();
    expect(liveRegion()).toBeEmptyDOMElement();
    holdOver();
    expect(liveRegion().textContent?.trim()).toBe('Golem is working.');
    act(() => {
      store().ingestEvent(
        eventPayload({
          runId: RUN_B,
          seq: 2,
          type: 'run.failed',
          payload: { message: 'refused again' },
        })
      );
    });
    expect(liveRegion()).toHaveTextContent(/refused again/);
  });

  it('still announces on showing a result that arrived while hidden', async () => {
    hydrate();
    selectFocused();
    const { rerender } = render(<GolemPanel visible />);
    type('what is up');
    pressEnter();
    await flush();

    rerender(<GolemPanel visible={false} />);
    failRun(2, 'refused while hidden');
    rerender(<GolemPanel visible />);

    expect(liveRegion()).toHaveTextContent(/refused while hidden/);
  });

  it('announces a run that resumes after an approval asked for while hidden', async () => {
    jest.useFakeTimers();
    hydrate({ destination: remoteDestination });
    selectFocused();
    mockRunGolemTurn.mockResolvedValueOnce(consentAdmission(RUN_A));
    const { rerender } = render(<GolemPanel visible />);
    type('send this remotely');
    pressEnter();
    holdOver();
    expect(liveRegion()).toHaveTextContent('Golem is working.');
    rerender(<GolemPanel visible={false} />);
    await flush();
    rerender(<GolemPanel visible />);
    expect(liveRegion()).toHaveTextContent(/approval/);

    mockRunGolemTurn.mockResolvedValue(acceptedAdmission(RUN_A));
    fireEvent.click(screen.getByRole('button', { name: 'Allow & send' }));
    await flush();
    holdOver();
    expect(liveRegion()).toHaveTextContent('Golem is working.');
  });

  it('announces a second approval request for the same provider', async () => {
    hydrate({ destination: remoteDestination });
    selectFocused();
    mockRunGolemTurn.mockResolvedValueOnce(consentAdmission(RUN_A));
    const { rerender } = render(<GolemPanel visible />);
    type('send this remotely');
    pressEnter();
    await flush();
    expect(liveRegion()).toHaveTextContent(/approval/);
    rerender(<GolemPanel visible={false} />);
    rerender(<GolemPanel visible />);
    expect(liveTexts()[0]).toBe('');

    fireEvent.click(screen.getByRole('button', { name: 'Not now' }));
    await flush();
    act(() => {
      store().ingestEvent(eventPayload({ seq: 2, type: 'run.canceled', payload: {} }));
    });
    expect(liveRegion()).not.toHaveTextContent(/approval/);
    mockRunGolemTurn.mockResolvedValueOnce(consentAdmission(RUN_B));
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await flush();
    expect(liveRegion()).toHaveTextContent(/approval/);
  });

  it('announces on showing an approval request for another run made while hidden', async () => {
    hydrate({ destination: remoteDestination });
    selectFocused();
    mockRunGolemTurn.mockResolvedValueOnce(consentAdmission(RUN_A));
    const { rerender } = render(<GolemPanel visible />);
    type('first');
    pressEnter();
    await flush();
    expect(liveRegion()).toHaveTextContent(/approval/);
    type('second');
    pressEnter();
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Not now' }));
    await flush();

    rerender(<GolemPanel visible={false} />);
    mockRunGolemTurn.mockResolvedValueOnce(consentAdmission(RUN_B));
    act(() => {
      store().ingestEvent(eventPayload({ seq: 2, type: 'run.canceled', payload: {} }));
    });
    await flush();
    expect(store().conversations[CONV].pendingConsentTurn?.identity.runId).toBe(RUN_B);
    rerender(<GolemPanel visible />);

    expect(liveRegion()).toHaveTextContent(/approval/);
  });

  it('still announces on showing a workspace switch made while hidden (#684)', () => {
    const { rerender } = render(<GolemPanel visible />);
    hydrate();
    selectFocused();
    rerender(<GolemPanel visible={false} />);
    hydrate({
      identity: { repoEpoch: EPOCH, workspaceId: OTHER_WS, conversationId: OTHER_CONV },
      workspaceLabel: 'Backend',
    });
    rerender(<GolemPanel visible />);

    expect(liveTexts()[1]).toBe('Golem: Backend. New chat.');
  });
});

// ── saying a line once (#732) ───────────────────────────────────────────────
//
// macOS reads the whole run region whenever it changes, so the region holds
// only the latest news, and changes only when there is some: two changes a few
// milliseconds apart are read as the second one, twice.

describe('GolemPanel run region says each line once', () => {
  const liveTexts = () =>
    Array.from(document.querySelectorAll('[aria-live]'), (region) => region.textContent ?? '');
  const runText = () => liveRegion().textContent?.trim();

  const failRun = (runId: string, seq: number, message: string) =>
    act(() => {
      store().ingestEvent(eventPayload({ runId, seq, type: 'run.failed', payload: { message } }));
    });

  /** Every text the run region held after a change, in order. */
  const recordRunRegion = () => {
    const texts: string[] = [];
    const region = liveRegion();
    const observer = new MutationObserver(() => {
      texts.push(region.textContent?.trim() ?? '');
    });
    observer.observe(region, { childList: true, subtree: true, characterData: true });
    return { texts, stop: () => observer.disconnect() };
  };

  it('does not read a refusal again when Retry starts the next run', async () => {
    hydrate();
    selectFocused();
    render(<GolemPanel visible />);
    type('what is up');
    pressEnter();
    await flush();
    const refusal = 'localmock refused the request (404).';
    failRun(RUN_A, 2, refusal);
    expect(runText()).toBe(`Golem run failed. ${refusal}`);

    const record = recordRunRegion();
    mockRunGolemTurn.mockResolvedValueOnce(acceptedAdmission(RUN_B));
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await flush();
    failRun(RUN_B, 2, refusal);
    await flush();
    record.stop();

    // One change, the second refusal: the first is not read again, and a run
    // refused at once never says it is working.
    expect(record.texts).toEqual([`Golem run failed. ${refusal}`]);
  });

  it('reads an approved message that is refused at once as one change', async () => {
    hydrate({ destination: remoteDestination });
    selectFocused();
    mockRunGolemTurn.mockResolvedValueOnce(consentAdmission(RUN_A));
    render(<GolemPanel visible />);
    type('send this remotely');
    pressEnter();
    await flush();
    expect(runText()).toMatch(/approval/);

    const record = recordRunRegion();
    mockRunGolemTurn.mockResolvedValueOnce(acceptedAdmission(RUN_A));
    fireEvent.click(screen.getByRole('button', { name: 'Allow & send' }));
    await flush();
    failRun(RUN_A, 2, 'refused (404).');
    await flush();
    record.stop();

    expect(record.texts).toEqual(['Golem run failed. refused (404).']);
  });

  it('drops an answer already read when it says the next run is working', async () => {
    jest.useFakeTimers();
    hydrate();
    selectFocused();
    render(<GolemPanel visible />);
    type('first');
    pressEnter();
    await flush();
    act(() => {
      store().ingestEvent(
        eventPayload({ seq: 2, type: 'message.delta', payload: { messageId: 'm1', text: 'one' } })
      );
      store().ingestEvent(eventPayload({ seq: 3, type: 'run.finished', payload: {} }));
    });
    expect(runText()).toBe('one');

    mockRunGolemTurn.mockResolvedValueOnce(acceptedAdmission(RUN_B));
    type('second');
    pressEnter();
    await flush();
    holdOver();

    expect(runText()).toBe('Golem is working.');
  });

  it('reads a refused cancel alone', async () => {
    jest.useFakeTimers();
    hydrate();
    selectFocused();
    render(<GolemPanel visible />);
    type('first');
    pressEnter();
    await flush();
    failRun(RUN_A, 2, 'the provider refused');
    expect(runText()).toBe('Golem run failed. the provider refused');

    mockRunGolemTurn.mockResolvedValueOnce(acceptedAdmission(RUN_B));
    type('second');
    pressEnter();
    await flush();
    holdOver();
    mockCancelGolemRun.mockRejectedValueOnce('the backend refused the cancel');
    fireEvent.click(screen.getByRole('button', { name: /cancel the current golem run/i }));
    await flush();

    // Neither the failure before it nor the working state, which was read and
    // still holds.
    expect(runText()).toBe('Golem error. the backend refused the cancel');
    holdOver();
    expect(runText()).toBe('Golem error. the backend refused the cancel');

    // Nor does the answer that follows bring the error back.
    act(() => {
      const event = {
        runId: RUN_B,
        type: 'message.delta',
        payload: { messageId: 'm2', text: 'two' },
      };
      store().ingestEvent(eventPayload({ ...event, seq: 2 }));
      store().ingestEvent(
        eventPayload({ runId: RUN_B, seq: 3, type: 'run.finished', payload: {} })
      );
    });
    expect(runText()).toBe('two');
  });

  it('reads why an approved message could not be sent', async () => {
    hydrate({ destination: remoteDestination });
    selectFocused();
    mockRunGolemTurn.mockResolvedValueOnce(consentAdmission(RUN_A));
    render(<GolemPanel visible />);
    type('send this remotely');
    pressEnter();
    await flush();

    mockRunGolemTurn.mockRejectedValueOnce('the backend refused the grant');
    fireEvent.click(screen.getByRole('button', { name: 'Allow & send' }));
    await flush();

    // The request stays open and was read already, so only the error is news.
    expect(screen.getByRole('button', { name: 'Allow & send' })).toBeEnabled();
    expect(runText()).toBe('Golem error. the backend refused the grant');
  });

  it('does not bring back an earlier failure once the next message is approved', async () => {
    hydrate({ destination: remoteDestination });
    selectFocused();
    render(<GolemPanel visible />);
    type('first');
    pressEnter();
    await flush();
    failRun(RUN_A, 2, 'the provider refused');
    mockRunGolemTurn.mockResolvedValueOnce(consentAdmission(RUN_B));
    type('second');
    pressEnter();
    await flush();
    expect(runText()).toMatch(/^Golem needs your approval/);

    const record = recordRunRegion();
    mockRunGolemTurn.mockResolvedValueOnce(acceptedAdmission(RUN_B));
    fireEvent.click(screen.getByRole('button', { name: 'Allow & send' }));
    await flush();
    failRun(RUN_B, 2, 'refused again');
    await flush();
    record.stop();

    expect(record.texts).toEqual(['Golem run failed. refused again']);
  });

  describe('docking', () => {
    const windowState = (mode: 'docked' | 'undocked', phase: 'closed' | 'ready' | 'closing') =>
      act(() => {
        useGolemStore.setState({
          windowState: {
            mode,
            phase,
            instance: 1,
            restorePending: false,
            stateRevision: 1,
            handoff: 1,
          },
        });
      });

    /** Sends a message, then moves the chat to the undocked window. */
    const undock = async () => {
      hydrate();
      selectFocused();
      const view = render(<GolemPanel visible />);
      type('what is up');
      pressEnter();
      await flush();
      windowState('undocked', 'ready');
      view.rerender(<GolemPanel visible={false} />);
      return view;
    };

    it('does not repeat on docking what the undocked window already read', async () => {
      const { rerender } = await undock();
      failRun(RUN_A, 2, 'read in the other window');
      // That window reports what it read through the relay.
      act(() => {
        store().markHeard(CONV, { outcome: RUN_A });
      });

      windowState('undocked', 'closing');
      windowState('docked', 'closed');
      rerender(<GolemPanel visible />);

      expect(liveTexts()).toEqual(['', '']);
    });

    it('reads on docking a result the undocked window never showed', async () => {
      // Its projection can be dropped as too large, or the window can be slow.
      const { rerender } = await undock();
      failRun(RUN_A, 2, 'never shown there');
      windowState('undocked', 'closing');
      windowState('docked', 'closed');
      rerender(<GolemPanel visible />);

      expect(liveTexts()[0]).toBe('Golem run failed. never shown there');
    });

    it('does not repeat on docking a chat the undocked window opened', async () => {
      const { rerender } = await undock();
      hydrate({
        identity: { repoEpoch: EPOCH, workspaceId: OTHER_WS, conversationId: OTHER_CONV },
        workspaceLabel: 'Backend',
      });
      windowState('undocked', 'closing');
      windowState('docked', 'closed');
      rerender(<GolemPanel visible />);

      expect(liveTexts()).toEqual(['', '']);
    });

    it('still reads on docking what neither window was showing', async () => {
      const { rerender } = await undock();

      // The undocked window stops announcing once a dock begins.
      windowState('undocked', 'closing');
      failRun(RUN_A, 2, 'failed while docking');
      windowState('docked', 'closed');
      rerender(<GolemPanel visible />);

      expect(liveTexts()[0]).toBe('Golem run failed. failed while docking');
    });
  });
});

// ── focus ─────────────────────────────────────────────────────────────────────

describe('GolemPanel focus', () => {
  it('focuses the composer when the focus revision changes, but not on streamed events', async () => {
    hydrate();
    selectFocused();
    render(<GolemPanel visible />);

    type('draft');
    pressEnter();
    await flush();

    act(() => composer().blur());
    expect(document.activeElement).not.toBe(composer());

    act(() => {
      store().selectConversation(CONV);
    });
    expect(document.activeElement).toBe(composer());

    act(() => composer().blur());
    act(() => {
      store().ingestEvent(
        eventPayload({ seq: 2, type: 'message.delta', payload: { messageId: 'm1', text: 'hi' } })
      );
    });

    expect(document.activeElement).not.toBe(composer());
  });
});

// ── conversations and background runs ─────────────────────────────────────────

describe('GolemPanel conversations', () => {
  const withBackground = () => {
    hydrate({
      available: false,
      identity: { repoEpoch: EPOCH, workspaceId: OTHER_WS, conversationId: OTHER_CONV },
      workspaceLabel: 'Backend',
      initError: 'Backend Golem is misconfigured.',
    });
    hydrate({
      activeRuns: [
        {
          identity: { ...runIdentity(RUN_BG), workspaceId: 'infra', conversationId: 'conv-infra' },
          workspaceLabel: 'Infra',
          state: 'running',
        },
      ],
    });
    selectFocused();
  };

  // #684: the open workspace's chats, as a list of buttons under the chat bar.
  const LATER = `${CONV}.22222222-2222-4222-8222-222222222222`;
  const withTwoChats = () => {
    useGolemStore.setState({ folderLabel: 'firn-ide' });
    hydrate();
    act(() => {
      useGolemStore.setState((state) => ({
        conversations: {
          ...state.conversations,
          [CONV]: { ...state.conversations[CONV], title: 'First question', lastActivityAt: 1_000 },
          [LATER]: {
            ...state.conversations[CONV],
            identity: { ...state.conversations[CONV].identity, conversationId: LATER },
            title: 'Second question',
            lastActivityAt: 2_000,
          },
        },
        selectedConversationId: CONV,
      }));
    });
  };

  it('lists the open workspace chats newest first, the open one current', async () => {
    withTwoChats();
    render(<GolemPanel visible />);

    const toggle = screen.getByRole('button', { name: /^Chats 2/ });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('list', { name: /^Chats in/ })).not.toBeInTheDocument();
    await userEvent.click(toggle);

    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const list = screen.getByRole('list', { name: 'Chats in firn-ide · Frontend' });
    expect(toggle).toHaveAttribute('aria-controls', list.parentElement!.id);
    const rows = within(list).getAllByRole('button');
    expect(rows.map((row) => row.querySelector('.rowName')?.textContent)).toEqual([
      'Second question',
      'First question',
    ]);
    expect(rows[1]).toHaveAttribute('aria-current', 'true');
    expect(rows[0]).not.toHaveAttribute('aria-current');
  });

  it('opens a picked chat, closes the list and lands in its composer', async () => {
    withTwoChats();
    useIDEStore.setState({ activeWorkspaceId: WS });
    render(<GolemPanel visible />);
    await userEvent.click(screen.getByRole('button', { name: /^Chats/ }));

    await userEvent.click(screen.getByRole('button', { name: /^Second question/ }));

    expect(store().selectedConversationId).toBe(LATER);
    expect(store().lastChatByWorkspace[CONV]).toBe(LATER);
    expect(screen.queryByRole('list', { name: /^Chats in/ })).not.toBeInTheDocument();
    expect(document.activeElement).toBe(composer());
    // Never the IDE's workspace: a chat is not a workspace.
    expect(useIDEStore.getState().activeWorkspaceId).toBe(WS);
  });

  it('moves between rows by arrow keys, Home and End, and Escape returns to Chats', async () => {
    withTwoChats();
    render(<GolemPanel visible />);
    const toggle = screen.getByRole('button', { name: /^Chats/ });
    await userEvent.click(toggle);

    await userEvent.tab();
    const [second, first] = within(screen.getByRole('list', { name: /^Chats in/ })).getAllByRole(
      'button'
    );
    expect(second).toHaveFocus();
    await userEvent.keyboard('{ArrowDown}');
    expect(first).toHaveFocus();
    // No wrap at either end.
    await userEvent.keyboard('{ArrowDown}');
    expect(first).toHaveFocus();
    await userEvent.keyboard('{Home}');
    expect(second).toHaveFocus();
    await userEvent.keyboard('{End}');
    expect(first).toHaveFocus();

    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('list', { name: /^Chats in/ })).not.toBeInTheDocument();
    expect(toggle).toHaveFocus();
  });

  it('announces a chat switch in its own region and keeps the run region silent', async () => {
    withTwoChats();
    // The open chat's last run finished with an answer the run region read.
    act(() => {
      useGolemStore.setState((state) => ({
        conversations: {
          ...state.conversations,
          [LATER]: {
            ...state.conversations[LATER],
            transcript: [{ id: 'a1', runId: RUN_B, kind: 'assistant', text: 'older answer' }],
            heard: { outcome: RUN_B },
            runs: {
              [RUN_B]: {
                identity: { ...runIdentity(RUN_B), conversationId: LATER },
                phase: 'done',
                lastSeq: 3,
              },
            },
          },
        },
      }));
    });
    render(<GolemPanel visible />);
    const [runRegion, chatRegion] = [...document.querySelectorAll('[aria-live="polite"]')];
    expect(chatRegion).toBeEmptyDOMElement();

    act(() => {
      store().selectConversation(LATER);
    });

    expect(chatRegion).toHaveTextContent('Opened Second question');
    // The run region is created again for the opened chat, and empty: a region
    // created with text in it is read out, and that answer is not news (#732).
    expect(runRegion.isConnected).toBe(false);
    expect(liveRegion()).toBeEmptyDOMElement();
  });

  it('says only that a chat opened when its run is still live (#732)', () => {
    jest.useFakeTimers();
    withTwoChats();
    act(() => {
      useGolemStore.setState((state) => ({
        conversations: {
          ...state.conversations,
          [LATER]: {
            ...state.conversations[LATER],
            activeRunId: RUN_B,
            heard: { working: `${RUN_B}|Golem is working.` },
            runs: {
              [RUN_B]: {
                identity: { ...runIdentity(RUN_B), conversationId: LATER },
                phase: 'running',
                lastSeq: 3,
              },
            },
          },
        },
      }));
    });
    render(<GolemPanel visible />);
    act(() => {
      store().selectConversation(LATER);
    });
    holdOver();

    const [runRegion, chatRegion] = [...document.querySelectorAll('[aria-live="polite"]')];
    expect(chatRegion).toHaveTextContent('Opened Second question');
    expect(runRegion).toBeEmptyDOMElement();
  });

  it('reads on opening a chat only what came while another was open (#732)', async () => {
    withTwoChats();
    render(<GolemPanel visible />);
    const open = (id: string) =>
      act(() => {
        store().selectConversation(id);
      });
    const runText = () => liveRegion().textContent;
    type('slow question');
    pressEnter();
    await flush();
    open(LATER);
    act(() => {
      const delta = { type: 'message.delta', payload: { messageId: 'm1', text: 'late answer' } };
      store().ingestEvent(eventPayload({ ...delta, seq: 2 }));
      store().ingestEvent(eventPayload({ seq: 3, type: 'run.finished', payload: {} }));
    });
    expect(runText()).toBe('');

    open(CONV);
    expect(runText()).toBe('late answer');
    open(LATER);
    open(CONV);
    expect(runText()).toBe('');
  });

  it('keeps an older chat answer out of the run region when it opens while hidden', () => {
    withTwoChats();
    act(() => {
      useGolemStore.setState((state) => ({
        conversations: {
          ...state.conversations,
          [LATER]: {
            ...state.conversations[LATER],
            transcript: [{ id: 'a1', runId: RUN_B, kind: 'assistant', text: 'older answer' }],
            heard: { outcome: RUN_B },
            runs: {
              [RUN_B]: {
                identity: { ...runIdentity(RUN_B), conversationId: LATER },
                phase: 'done',
                lastSeq: 3,
              },
            },
          },
        },
      }));
    });
    const { rerender } = render(<GolemPanel visible />);
    rerender(<GolemPanel visible={false} />);
    act(() => {
      store().selectConversation(LATER);
    });
    rerender(<GolemPanel visible />);

    const [runRegion, chatRegion] = [...document.querySelectorAll('[aria-live="polite"]')];
    expect(chatRegion).toHaveTextContent('Opened Second question');
    expect(runRegion).toBeEmptyDOMElement();
  });

  it('keeps the focused conversation own run out of the background strip', () => {
    hydrate({
      activeRuns: [{ identity: runIdentity(RUN_BG), workspaceLabel: 'Frontend', state: 'running' }],
    });
    selectFocused();
    render(<GolemPanel visible />);

    // The composer's own Cancel already governs this run; repeating it in the
    // strip would offer the same run twice, inches apart.
    expect(
      screen.getByRole('button', { name: /cancel the current golem run/i })
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /show the golem run in frontend/i })
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /cancel the golem run in frontend/i })
    ).not.toBeInTheDocument();
  });

  it('cancels a background run through that run own identity', async () => {
    withBackground();
    render(<GolemPanel visible />);

    fireEvent.click(screen.getByRole('button', { name: /cancel the golem run in infra/i }));
    await flush();

    expect(mockCancelGolemRun).toHaveBeenCalledTimes(1);
    expect(mockCancelGolemRun.mock.calls[0][0]).toMatchObject({
      repoEpoch: EPOCH,
      workspaceId: 'infra',
      conversationId: 'conv-infra',
      runId: RUN_BG,
    });
  });

  it('names the background run phase, which no other surface reports', () => {
    withBackground();
    render(<GolemPanel visible />);

    // The visible row reads "Infra · New chat · running"; an aria-label that stopped at
    // the workspace would hide the phase from a screen reader entirely, and the
    // status bar only ever reports a count.
    expect(
      screen.getByRole('button', { name: 'Show the Golem run in Infra, New chat: running' })
    ).toBeInTheDocument();
  });

  it('selects a background run by its own conversation, not the focused one', () => {
    withBackground();
    render(<GolemPanel visible />);

    fireEvent.click(screen.getByRole('button', { name: /show the golem run in infra/i }));

    expect(store().selectedConversationId).toBe('conv-infra');
    expect(useIDEStore.getState().activeWorkspaceId).toBe(
      useIDEStore.getInitialState().activeWorkspaceId
    );
  });
});

// ── cancel and retry ──────────────────────────────────────────────────────────

describe('GolemPanel cancel and retry', () => {
  it('offers Cancel as a real button while a run is live', async () => {
    hydrate();
    selectFocused();
    render(<GolemPanel visible />);
    type('long one');
    pressEnter();
    await flush();

    const cancel = screen.getByRole('button', { name: /cancel the current golem run/i });
    expect(cancel.tagName).toBe('BUTTON');

    fireEvent.click(cancel);
    await flush();

    expect(mockCancelGolemRun).toHaveBeenCalledTimes(1);
    expect(mockCancelGolemRun.mock.calls[0][0]).toMatchObject(runIdentity(RUN_A));
  });

  async function failTurn(runId: string, code: string, message: string) {
    mockRunGolemTurn.mockResolvedValueOnce(acceptedAdmission(runId));
    type('prompt ' + runId);
    pressEnter();
    await flush();
    act(() => {
      store().ingestEvent(
        eventPayload({ runId, seq: 2, type: 'run.failed', payload: { code, message } })
      );
    });
  }

  it('offers settings on both refusals and Try another model only on the turn Retry will resend', async () => {
    hydrate();
    selectFocused();
    render(<GolemPanel visible />);
    await failTurn(RUN_A, 'provider_rejected', 'hosted refused the request (413).');
    await failTurn(RUN_B, 'provider_rejected', 'hosted refused the request (400).');
    expect(screen.getAllByRole('button', { name: 'Open model settings' })).toHaveLength(2);
    const retryModel = screen.getByRole('button', { name: 'Try another model' });
    expect(screen.getByText('hosted refused the request (400).').parentElement).toContainElement(
      retryModel
    );
  });

  it.each([
    [401, 'internal'],
    [403, 'internal'],
    [429, 'provider_unavailable'],
  ] as const)('keeps a %i message and offers no model actions', async (status, code) => {
    hydrate();
    selectFocused();
    render(<GolemPanel visible />);
    const message = 'provider response (HTTP ' + status + ').';
    await failTurn(RUN_A, code, message);
    expect(screen.getByText(message)).toBeVisible();
    expect(
      screen.queryByRole('button', { name: /Open model settings|Try another model/ })
    ).toBeNull();
  });

  it('withholds Try another model when a later consent request can take over Retry', async () => {
    hydrate();
    selectFocused();
    render(<GolemPanel visible />);
    await failTurn(RUN_A, 'provider_rejected', 'hosted refused the request (413).');
    mockRunGolemTurn.mockResolvedValueOnce(consentAdmission(RUN_B));
    type('requires approval');
    pressEnter();
    await flush();
    expect(screen.getByRole('button', { name: 'Open model settings' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Try another model' })).toBeNull();
  });

  const currentModel = 'qwen3.6:35b-a3b';
  const alternateModel = 'zai-org/GLM-5.2';
  async function openRefusedTurn(
    destination = { provider: 'llamacpp', model: currentModel },
    ui: ReactElement = <PaletteAndPanelHarness />
  ) {
    const reload = JSON.parse(
      readFileSync('../internal/ai/testdata/golem_model_row/hybrid-cc.reload.json', 'utf8')
    );
    mockReloadGolemSettings.mockResolvedValue(reload);
    mockApplyGolemSettings.mockResolvedValue({
      status: 'applied',
      projection: { ...reload.projection, revision: 'e'.repeat(64) },
    });
    hydrate();
    selectFocused();
    render(ui);
    mockRunGolemTurn.mockResolvedValueOnce({
      ...acceptedAdmission(RUN_A),
      destination: { ...localDestination, ...destination },
    });
    type('send this only on Retry');
    pressEnter();
    await flush();
    act(() => {
      store().ingestEvent(
        eventPayload({
          seq: 2,
          type: 'run.failed',
          payload: { code: 'provider_rejected', message: 'llamacpp refused the request (413).' },
        })
      );
    });
    return userEvent.setup();
  }

  it('opens model settings on the refused route with Details expanded', async () => {
    const user = await openRefusedTurn();
    await user.click(screen.getByRole('button', { name: 'Open model settings' }));
    const list = await screen.findByRole('listbox', { name: 'Golem models' });
    expect(within(list).getByText(currentModel).closest('[role=option]')).toHaveFocus();
    expect(screen.getByRole('button', { name: 'Details of ' + currentModel })).toHaveAttribute(
      'aria-expanded',
      'true'
    );
    expect(mockApplyGolemSettings).not.toHaveBeenCalled();
  });

  it('previews an older refused route without changing the current assignment', async () => {
    const user = await openRefusedTurn({ provider: 'commandcode', model: alternateModel });
    await user.click(screen.getByRole('button', { name: 'Open model settings' }));
    const list = await screen.findByRole('listbox', { name: 'Golem models' });
    expect(within(list).getByText(alternateModel).closest('[role=option]')).toHaveFocus();
    expect(within(list).getByText(currentModel).closest('[role=option]')).toHaveAttribute(
      'aria-selected',
      'true'
    );
    expect(screen.getByRole('button', { name: 'Details of ' + alternateModel })).toHaveAttribute(
      'aria-expanded',
      'true'
    );
    expect(mockApplyGolemSettings).not.toHaveBeenCalled();
  });

  it('opens the saved Details when a previously used model is now ineligible', async () => {
    const user = await openRefusedTurn({ provider: 'commandcode', model: 'xai/grok-4.6' });
    await user.click(screen.getByRole('button', { name: 'Open model settings' }));
    const details = await screen.findByRole('button', {
      name: 'Details of xai/grok-4.6',
    });
    expect(details).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('option', { name: /xai\/grok-4.6/ })).toHaveFocus();
    expect(mockApplyGolemSettings).not.toHaveBeenCalled();
  });

  it('explains a removed model without opening the replacement model’s Details', async () => {
    const user = await openRefusedTurn({ provider: 'llamacpp', model: 'removed-model' });
    await user.click(screen.getByRole('button', { name: 'Open model settings' }));
    expect(
      await screen.findByText('removed-model via llamacpp is no longer in this model list.')
    ).toBeVisible();
    expect(screen.getByRole('button', { name: 'Details of ' + currentModel })).toHaveAttribute(
      'aria-expanded',
      'false'
    );
    expect(mockApplyGolemSettings).not.toHaveBeenCalled();
  });

  it('keeps focus in configuration when Done stages a model beside other edits', async () => {
    const user = await openRefusedTurn();
    await user.click(screen.getByRole('button', { name: 'Try another model' }));
    await user.click(await screen.findByRole('button', { name: 'Edit provider llamacpp' }));
    const endpoint = screen.getByLabelText('Endpoint');
    await user.clear(endpoint);
    await user.type(endpoint, 'http://127.0.0.1:8091');
    await user.click(screen.getByRole('button', { name: 'Done' }));
    const list = screen.getByRole('listbox', { name: 'Golem models' });
    await user.click(within(list).getByText(alternateModel));
    await user.click(screen.getByRole('button', { name: 'Done' }));
    expect(screen.getByRole('button', { name: 'Change Golem model' })).toHaveFocus();
    expect(screen.getByRole('button', { name: 'Apply' })).toBeVisible();
    expect(mockApplyGolemSettings).not.toHaveBeenCalled();
    expect(mockRunGolemTurn).toHaveBeenCalledTimes(1);
  });

  it.each(['Use model', 'Apply'])(
    'does not refocus the model list when %s reports a conflict',
    async (action) => {
      const user = await openRefusedTurn();
      let finish!: (result: unknown) => void;
      mockApplyGolemSettings.mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve;
        })
      );
      await user.click(screen.getByRole('button', { name: 'Try another model' }));
      const list = await screen.findByRole('listbox', { name: 'Golem models' });
      if (action === 'Use model') {
        await user.click(within(list).getByText(alternateModel));
      } else {
        await user.click(screen.getByRole('button', { name: 'Edit provider llamacpp' }));
        const endpoint = screen.getByLabelText('Endpoint');
        await user.clear(endpoint);
        await user.type(endpoint, 'http://127.0.0.1:8091');
        await user.click(screen.getByRole('button', { name: 'Done' }));
      }
      await user.click(screen.getByRole('button', { name: action }));
      const title = screen.getByRole('heading', { name: 'Golem Configuration' });
      title.focus();
      await act(async () =>
        finish({ status: 'conflict', conflict: 'target', consentOutcome: 'unchanged' })
      );
      expect(title).toHaveFocus();
      if (action === 'Use model') {
        await user.click(screen.getByRole('button', { name: 'Reload & review draft' }));
        const picker = await screen.findByRole('group', { name: 'Choose the Golem model' });
        await user.click(within(picker).getByRole('button', { name: 'Done' }));
        expect(screen.getByRole('button', { name: 'Change Golem model' })).toHaveFocus();
        // The undocked window must not be brought forward behind this tab.
        expect(store().refusalFocus).toBeUndefined();
      }
      expect(mockRunGolemTurn).toHaveBeenCalledTimes(1);
    }
  );

  it('moves keyboard focus from Try another model to the listbox and back on Cancel', async () => {
    const user = await openRefusedTurn();
    const opener = screen.getByRole('button', { name: 'Try another model' });
    opener.focus();
    await user.keyboard('{Enter}');
    const list = await screen.findByRole('listbox', { name: 'Golem models' });
    expect(list).toContainElement(document.activeElement as HTMLElement);
    const option = within(list).getByText(alternateModel).closest<HTMLElement>('[role=option]')!;
    const options = within(list).getAllByRole('option');
    await user.keyboard('{Home}' + '{ArrowRight}'.repeat(options.indexOf(option)) + '{Enter}');
    screen.getByRole('button', { name: 'Cancel' }).focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(opener).toHaveFocus());
    expect(mockApplyGolemSettings).not.toHaveBeenCalled();
    expect(mockRunGolemTurn).toHaveBeenCalledTimes(1);
  });

  it('returns focus to Retry after Use model and waits for Retry to resend the refused turn', async () => {
    const user = await openRefusedTurn();
    await user.click(screen.getByRole('button', { name: 'Try another model' }));
    const list = await screen.findByRole('listbox', { name: 'Golem models' });
    await user.click(within(list).getByText(alternateModel));
    screen.getByRole('button', { name: 'Use model' }).focus();
    const focusedIds: string[] = [];
    const onFocusIn = (event: FocusEvent) => {
      if (event.target instanceof HTMLElement && event.target.id) focusedIds.push(event.target.id);
    };
    document.addEventListener('focusin', onFocusIn);
    try {
      await user.keyboard('{Enter}');
      const retry = screen.getByRole('button', { name: 'Retry' });
      await waitFor(() => expect(retry).toHaveFocus());
    } finally {
      document.removeEventListener('focusin', onFocusIn);
    }
    expect(focusedIds).not.toContain('golem-model-change');
    expect(mockApplyGolemSettings.mock.calls[0][0].changes).toEqual(
      JSON.parse(
        readFileSync(
          '../internal/ai/testdata/golem_model_row/hybrid-cc.use-glm.request.json',
          'utf8'
        )
      ).changes
    );
    expect(mockRunGolemTurn).toHaveBeenCalledTimes(1);
    mockRunGolemTurn.mockResolvedValueOnce(acceptedAdmission(RUN_B));
    await user.keyboard('{Enter}');
    expect(mockRunGolemTurn).toHaveBeenCalledTimes(2);
    expect(mockRunGolemTurn.mock.calls[1][0]).toMatchObject({
      message: 'send this only on Retry',
      identity: runIdentity(RUN_B),
    });
  });

  it('announces the applied model after returning to a Retry the narrow layout swapped in (#724)', async () => {
    act(() => useIDEStore.getState().revealCenterPanel('golem'));
    const user = await openRefusedTurn(undefined, <CenterPairHarness />);
    const golem = screen.getByTestId('golem-area');
    const spoken = () => Array.from(golem.querySelectorAll('[aria-live]'), (r) => r.textContent);
    expect(spoken().join(' ')).toMatch(/refused the request/);

    await user.click(screen.getByRole('button', { name: 'Try another model' }));
    const list = await screen.findByRole('listbox', { name: 'Golem models' });
    expect(golem).not.toBeVisible();
    await user.click(within(list).getByText(alternateModel));
    await user.click(screen.getByRole('button', { name: 'Use model' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Retry' })).toHaveFocus());
    // The window #724 was found in: Golem and Configuration do not fit side by side.
    expect(screen.getByTestId('files-area')).not.toBeVisible();

    const notice = screen.getByTestId('golem-config-notice-announcement');
    await waitFor(() => expect(notice).toHaveTextContent('Configuration applied.'));
    expect(notice).toBeVisible();
    expect(spoken()).toEqual(['', '']);
    expect(mockRunGolemTurn).toHaveBeenCalledTimes(1);
  });

  it('announces a check from Try another model once each after the narrow layout returns to Retry (#724)', async () => {
    act(() => useIDEStore.getState().revealCenterPanel('golem'));
    const user = await openRefusedTurn(undefined, <CenterPairHarness />);
    const { projection } = JSON.parse(
      readFileSync('../internal/ai/testdata/golem_model_row/hybrid-cc.reload.json', 'utf8')
    );
    const listed = (verified: boolean) => ({
      ...projection,
      capabilityStore: 'file',
      providers: projection.providers.map((provider: { name: string }) =>
        provider.name === 'commandcode'
          ? {
              ...provider,
              listingState: 'ready',
              listing: {
                models: ['org/new-coder'],
                choices: [
                  {
                    model: 'org/new-coder',
                    capabilityFacts: derivedFacts(
                      verified ? ['chat', 'stream', 'tool_call'] : [],
                      'probe'
                    ),
                  },
                ],
                total: 1,
                truncated: 0,
              },
            }
          : provider
      ),
    });
    mockReloadGolemSettings.mockResolvedValue({ busy: false, projection: listed(false) });
    mockPlanGolemModelCheck.mockResolvedValue({
      status: 'ready',
      plan: {
        token: 'check-once',
        host: 'api.commandcode.ai',
        method: 'chat-stream-tools',
        usualRequests: 1,
        maxRequests: 2,
        maxOutputTokensPerRequest: 2048,
        modelLoads: 0,
        store: 'file',
        billingPlan: 'Command Code',
      },
    });
    mockRunGolemModelCheck.mockResolvedValue({
      status: 'completed',
      projection: listed(true),
      eligible: true,
    });
    mockApplyGolemSettings.mockResolvedValue({ status: 'applied', projection: listed(true) });

    await user.click(screen.getByRole('button', { name: 'Try another model' }));
    const list = await screen.findByRole('listbox', { name: 'Golem models' });
    const notice = screen.getByTestId('golem-config-notice-announcement');
    // Every text the region comes to hold, a repeat after a clear included.
    const heard: string[] = [];
    let held = '';
    const observer = new MutationObserver(() => {
      const text = notice.textContent ?? '';
      if (text !== '' && text !== held) heard.push(text);
      held = text;
    });
    observer.observe(notice, { childList: true, subtree: true, characterData: true });
    try {
      await user.click(within(list).getByRole('option', { name: /org\/new-coder/ }));
      await user.click(await screen.findByRole('button', { name: 'Check and use' }));
      await waitFor(() => expect(screen.getByRole('button', { name: 'Retry' })).toHaveFocus());
      expect(screen.getByTestId('files-area')).not.toBeVisible();
      await waitFor(
        () => expect(heard).toEqual(['org/new-coder can run Golem.', 'Configuration applied.']),
        { timeout: 4000 }
      );
      // Past the queue's spacing, so a late repeat would be recorded too.
      await act(() => new Promise((resolve) => setTimeout(resolve, 1500)));
      expect(heard).toEqual(['org/new-coder can run Golem.', 'Configuration applied.']);
    } finally {
      observer.disconnect();
    }
    expect(notice).toBeVisible();
    const golem = screen.getByTestId('golem-area');
    expect(Array.from(golem.querySelectorAll('[aria-live]'), (r) => r.textContent)).toEqual([
      '',
      '',
    ]);
    expect(mockRunGolemTurn).toHaveBeenCalledTimes(1);
  });

  it('returns focus to Try another model without bouncing to Change when closing after a conflict', async () => {
    const user = await openRefusedTurn();
    mockApplyGolemSettings.mockResolvedValueOnce({
      status: 'conflict',
      conflict: 'target',
      consentOutcome: 'unchanged',
    });
    const opener = screen.getByRole('button', { name: 'Try another model' });
    await user.click(opener);
    const list = await screen.findByRole('listbox', { name: 'Golem models' });
    await user.click(within(list).getByText(alternateModel));
    await user.click(screen.getByRole('button', { name: 'Use model' }));
    await user.click(await screen.findByRole('button', { name: 'Reload & review draft' }));
    const picker = await screen.findByRole('group', { name: 'Choose the Golem model' });
    const focusedIds: string[] = [];
    const onFocusIn = (event: FocusEvent) => {
      if (event.target instanceof HTMLElement && event.target.id) focusedIds.push(event.target.id);
    };
    document.addEventListener('focusin', onFocusIn);
    try {
      await user.click(within(picker).getByRole('button', { name: 'Close' }));
      await waitFor(() => expect(opener).toHaveFocus());
    } finally {
      document.removeEventListener('focusin', onFocusIn);
    }
    expect(focusedIds).not.toContain('golem-model-change');
  });

  it('returns focus to Change Golem model on Close when the refused run is no longer in the open chat', async () => {
    const user = await openRefusedTurn();
    await user.click(screen.getByRole('button', { name: 'Try another model' }));
    const picker = await screen.findByRole('group', { name: 'Choose the Golem model' });
    await user.click(screen.getByRole('button', { name: 'New chat' }));
    await user.click(within(picker).getByRole('button', { name: 'Close' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Change Golem model' })).toHaveFocus()
    );
    expect(store().refusalFocus).toBeUndefined();
  });

  it('offers Retry as a real button for a failed turn it still holds the request for', async () => {
    hydrate();
    selectFocused();
    render(<GolemPanel visible />);
    type('retry me');
    pressEnter();
    await flush();

    act(() => {
      store().ingestEvent(
        eventPayload({ seq: 2, type: 'run.failed', payload: { message: 'boom' } })
      );
    });

    const retry = screen.getByRole('button', { name: 'Retry' });
    expect(retry.tagName).toBe('BUTTON');

    mockRunGolemTurn.mockResolvedValue(acceptedAdmission(RUN_B));
    fireEvent.click(retry);
    await flush();

    expect(mockRunGolemTurn).toHaveBeenCalledTimes(2);
    expect(mockRunGolemTurn.mock.calls[1][0]).toMatchObject({
      identity: runIdentity(RUN_B),
      message: 'retry me',
    });
  });

  it('never offers Retry for a status-hydrated run it has no request for', () => {
    hydrate({
      activeRuns: [{ identity: runIdentity(RUN_BG), workspaceLabel: 'Frontend', state: 'running' }],
    });
    selectFocused();
    render(<GolemPanel visible />);

    act(() => {
      store().ingestRunStatus({
        identity: runIdentity(RUN_BG),
        state: 'failed',
        message: 'died in the background',
      });
    });

    // Surfaced (transcript row plus the announcement) but not retryable: the
    // store never captured a request for a run it only learned about by status.
    expect(screen.getAllByText(/died in the background/).length).toBeGreaterThan(0);
    expect(store().conversations[CONV].lastFailedTurn).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
  });
});

// ── bar tile ──────────────────────────────────────────────────────────────────

describe('GolemPanel header', () => {
  it('shows the Golem logo decoratively in the bar tile beside the GOLEM name', () => {
    hydrate();
    selectFocused();
    const { container } = render(<GolemPanel visible />);

    // GOLEM stays the accessible name; the image is decorative, so it must be
    // hidden from the accessibility tree — empty alt, inside the hidden tile.
    expect(screen.getByText('GOLEM')).toBeInTheDocument();
    const logo = container.querySelector('img');
    expect(logo).not.toBeNull();
    expect(logo).toHaveAttribute('alt', '');
    expect(logo?.closest('[aria-hidden="true"]')).not.toBeNull();
  });
});

// ── tool activity clustering ──────────────────────────────────────────────────

describe('GolemPanel tool clustering', () => {
  beforeEach(() => {
    hydrate();
    selectFocused();
  });

  const startRun = async () => {
    const view = render(<GolemPanel visible />);
    type('go');
    pressEnter();
    await flush();
    return view;
  };

  const toolFinished = (
    seq: number,
    over: { toolCallId?: string; name?: string; preview?: string; isError?: boolean } = {}
  ) =>
    act(() => {
      store().ingestEvent(
        eventPayload({
          seq,
          type: 'tool.finished',
          payload: {
            toolCallId: over.toolCallId ?? `call-${seq}`,
            name: over.name ?? 'search',
            preview: over.preview ?? '',
            isError: over.isError ?? false,
          },
        })
      );
    });

  const toolStarted = (
    seq: number,
    over: { toolCallId?: string; name?: string; preview?: string } = {}
  ) =>
    act(() => {
      store().ingestEvent(
        eventPayload({
          seq,
          type: 'tool.started',
          payload: {
            toolCallId: over.toolCallId ?? `call-${seq}`,
            name: over.name ?? 'search',
            preview: over.preview ?? '',
          },
        })
      );
    });

  const assistantDelta = (seq: number, text: string) =>
    act(() => {
      store().ingestEvent(
        eventPayload({ seq, type: 'message.delta', payload: { messageId: 'm1', text } })
      );
    });

  it('folds consecutive tool calls into one collapsed cluster and reveals the chips on expand', async () => {
    await startRun();
    toolFinished(2, { toolCallId: 'c1', name: 'search' });
    toolFinished(3, { toolCallId: 'c2', name: 'search' });
    toolFinished(4, { toolCallId: 'c3', name: 'search' });
    toolFinished(5, { toolCallId: 'c4', name: 'glob' });

    const header = screen.getByRole('button', { name: /4 tool calls, all completed/i });
    expect(header).toHaveAttribute('aria-expanded', 'false');
    expect(header).toHaveTextContent('4 tools');
    expect(header).toHaveTextContent('search ×3, glob');
    // Collapsed: the individual chips are not in the DOM at all.
    expect(screen.queryAllByText('search')).toHaveLength(0);
    expect(screen.queryByText('glob')).not.toBeInTheDocument();

    fireEvent.click(header);

    expect(screen.getByRole('button', { name: /4 tool calls, all completed/i })).toHaveAttribute(
      'aria-expanded',
      'true'
    );
    expect(screen.getAllByText('search')).toHaveLength(3);
    expect(screen.getByText('glob')).toBeInTheDocument();
  });

  it('splits tool calls into two clusters when a non-tool entry falls between them', async () => {
    await startRun();
    toolFinished(2, { toolCallId: 'a1', name: 'search' });
    toolFinished(3, { toolCallId: 'a2', name: 'search' });
    assistantDelta(4, 'thinking'); // a reply breaks the run of tools
    toolFinished(5, { toolCallId: 'b1', name: 'glob' });
    toolFinished(6, { toolCallId: 'b2', name: 'glob' });

    const clusters = screen.getAllByRole('button', { name: /tool calls,/i });
    expect(clusters).toHaveLength(2);
    // Never one combined cluster spanning the reply.
    expect(screen.queryByRole('button', { name: /4 tool calls/i })).not.toBeInTheDocument();
  });

  it('renders a lone tool call as a chip with no cluster wrapper', async () => {
    await startRun();
    toolFinished(2, { toolCallId: 'solo', name: 'search' });

    expect(screen.getByText('search')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /tool calls,/i })).not.toBeInTheDocument();
  });

  it('defaults the newest cluster to expanded while it holds a running tool', async () => {
    await startRun();
    toolFinished(2, { toolCallId: 'd1', name: 'search' }); // done
    toolStarted(3, { toolCallId: 'd2', name: 'glob' }); // still running

    // Last cluster, holds a running tool, so it opens without a click.
    const header = screen.getByRole('button', { name: /2 tool calls, in progress/i });
    expect(header).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('glob')).toBeInTheDocument();
    // The running chip, and the header's own word for the group (#697).
    expect(within(screen.getByRole('button', { name: /glob/ })).getByText('running')).toBeVisible();
    expect(within(header).getByText('· running')).toBeInTheDocument();
  });

  it('reveals a tool chip detail as text, rendering markup literally', async () => {
    const { container } = await startRun();
    toolFinished(2, { toolCallId: 'call-x', name: 'search', preview: '<b>x</b>' });

    const chip = screen.getByRole('button', { name: /search/i });
    expect(chip).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(chip);
    expect(chip).toHaveAttribute('aria-expanded', 'true');

    // The preview renders as literal text, never a real <b> element.
    const preview = screen.getByText('<b>x</b>');
    expect(preview.querySelector('b')).toBeNull();
    expect(screen.getByText('call-x')).toBeInTheDocument();

    // The raw provider event body is owner-only and never projected (#271 B4),
    // so the surface — which renders the same projection in both windows —
    // has nothing to dump. No <pre> means no route for unsanitized markup.
    expect(container.querySelector('pre')).toBeNull();
  });

  it('says so when a tool call reported no preview, rather than inventing detail', async () => {
    await startRun();
    toolFinished(2, { toolCallId: 'call-y', name: 'read', preview: '' });

    fireEvent.click(screen.getByRole('button', { name: /read/i }));
    expect(screen.getByText('This tool call reported no preview.')).toBeInTheDocument();
  });

  it('keeps the streaming assistant reply as the transcript last child after a tool cluster', async () => {
    await startRun();
    toolFinished(2, { toolCallId: 'q1', name: 'search' });
    toolFinished(3, { toolCallId: 'q2', name: 'search' });
    assistantDelta(4, 'the answer');

    const region = screen.getByRole('region', { name: 'Golem transcript' });
    // The caret selector is `.entry.assistant:last-child`; the reply must stay
    // the transcript's last child for the streaming caret to keep matching.
    const last = region.lastElementChild;
    expect(last?.className).toContain('entry');
    expect(last?.className).toContain('assistant');
    expect(last).toHaveTextContent('the answer');
  });
});

// ── composer auto-grow ────────────────────────────────────────────────────────

describe('GolemPanel composer auto-grow', () => {
  beforeEach(() => {
    hydrate();
    selectFocused();
  });

  it('grows the composer to fit a multi-line draft and shrinks back when it clears', () => {
    render(<GolemPanel visible />);
    const box = composer();
    // jsdom has no layout, so the grow target has to be supplied — the assertion
    // is whether the panel wrote a clamped scrollHeight to the inline height.
    let scrollHeight = 132;
    Object.defineProperty(box, 'scrollHeight', {
      configurable: true,
      get: () => scrollHeight,
    });

    type('a\nb\nc\nd\ne');
    expect(box.style.height).toBe('132px');

    scrollHeight = 400; // taller than the 160px ceiling
    type('a\nb\nc\nd\ne\nf\ng\nh');
    expect(box.style.height).toBe('160px');

    scrollHeight = 44;
    type(''); // cleared after a send
    expect(box.style.height).toBe('44px');
  });
});

// ── new chat ──────────────────────────────────────────────────────────────────

describe('GolemPanel new chat', () => {
  const newChatButton = () => screen.getByRole('button', { name: /new chat/i });

  it('starts another chat, keeps the one it leaves, and focuses the composer (#684)', async () => {
    hydrate();
    selectFocused();
    render(<GolemPanel visible />);

    type('hello there');
    pressEnter();
    await flush();
    act(() => {
      store().ingestEvent(
        eventPayload({
          seq: 2,
          type: 'message.delta',
          payload: { messageId: 'm1', text: 'a reply' },
        })
      );
    });
    act(() => {
      store().ingestEvent(eventPayload({ seq: 3, type: 'run.finished', payload: {} }));
    });
    type('half a thought');

    expect(newChatButton()).toBeEnabled();
    expect(newChatButton()).toHaveAttribute('title', 'New chat');
    fireEvent.click(newChatButton());
    await flush();

    const opened = store().selectedConversationId!;
    expect(opened).toMatch(new RegExp(`^${CONV}\\.[0-9a-f-]{36}$`));
    expect(screen.queryByText('hello there')).not.toBeInTheDocument();
    expect(composer()).toHaveValue('');
    expect(document.activeElement).toBe(composer());
    // The chat it left is kept, history and draft alike, and backend history
    // is never reset.
    expect(store().conversations[CONV].transcript.length).toBeGreaterThan(0);
    expect(useDraftStore.getState().drafts[CONV]).toBe('half a thought');
    expect(mockResetGolemConversation).not.toHaveBeenCalled();
    // The new chat is already new: New chat is off and says why.
    expect(newChatButton()).toBeDisabled();
    expect(newChatButton()).toHaveAttribute('title', 'This chat is already new');
  });

  it('is disabled while a run is live, with a reason', async () => {
    hydrate();
    selectFocused();
    mockRunGolemTurn.mockReturnValue(new Promise(() => {}));
    render(<GolemPanel visible />);

    type('long one');
    pressEnter();
    await flush();

    const button = newChatButton();
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute('title', 'Finish or cancel the current run first');
  });

  it('is disabled while a consent is pending', async () => {
    hydrate({ destination: remoteDestination });
    selectFocused();
    mockRunGolemTurn.mockResolvedValueOnce(consentAdmission(RUN_A));
    render(<GolemPanel visible />);

    type('send this remotely');
    pressEnter();
    await flush();

    expect(newChatButton()).toBeDisabled();
  });

  it('is disabled on a chat that is already new, a draft included', () => {
    hydrate();
    selectFocused();
    render(<GolemPanel visible />);
    type('a draft stays with its chat');

    expect(newChatButton()).toBeDisabled();
    expect(newChatButton()).toHaveAttribute('title', 'This chat is already new');
  });
});

// ── configuration routing ────────────────────────────────────────────────────

describe('configuration routing', () => {
  it('offers Review configuration from the unavailable state', async () => {
    hydrate({ available: false, initError: 'golem.yaml could not be read.' });
    selectFocused();
    render(<GolemPanel visible />);

    await userEvent.click(screen.getByRole('button', { name: /review configuration/i }));

    // The editor-area tab is the one configuration surface now (#271 D1): the
    // panel keeps showing the chat, it does not swap itself out for a readout.
    expect(useGolemStore.getState()).toMatchObject({
      configTabOpen: true,
      configTabFocused: true,
    });
    expect(screen.queryByRole('heading', { name: /configuration/i })).toBeNull();
  });
});

// ── command palette focus interplay ──────────────────────────────────────────
//
// The command-palette test file (CommandPalette.test.tsx) renders the palette
// in isolation with stub commands, so it cannot exercise this: the real command
// palette closing must not steal focus back from the configuration surface it
// just opened. Since #263 Slice B that surface is the app-global workspace tab
// the Editor mounts; this harness stands in for the Editor so the real palette
// and the real workspace still meet somewhere.

function PaletteAndPanelHarness() {
  const [open, setOpen] = useState(false);
  const commands = useMemo(() => createCommands(jest.fn(), jest.fn()), []);
  const configTabOpen = useGolemStore((state) => state.configTabOpen);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Open palette
      </button>
      <GolemPanel visible />
      {configTabOpen && <GolemConfigWorkspace onClose={() => {}} />}
      <CommandPalette open={open} commands={commands} onClose={() => setOpen(false)} />
    </>
  );
}

/**
 * IDEShell's center pair over the same budget: a collapsed panel is display:none,
 * and Golem is told whether it is shown. jsdom's 1024px window is too narrow for
 * both, as the window #724 was found in.
 */
function CenterPairHarness() {
  const ide = useIDEStore();
  const { center } = computeEffectiveCenter(ide, window.innerWidth);
  const configTabOpen = useGolemStore((state) => state.configTabOpen);
  const hidden = { display: 'none' } as const;
  return (
    <>
      <div data-testid="files-area" style={center.filesCollapsed ? hidden : undefined}>
        {configTabOpen && <GolemConfigWorkspace onClose={() => {}} />}
      </div>
      <div data-testid="golem-area" style={center.golemCollapsed ? hidden : undefined}>
        <GolemPanel visible={!center.golemCollapsed} />
      </div>
    </>
  );
}

describe('configuration workspace and command palette focus interplay', () => {
  it('opens the app-global tab and lets its heading keep focus after the palette closes', async () => {
    hydrate();
    selectFocused();
    const user = userEvent.setup();
    render(<PaletteAndPanelHarness />);

    await user.click(screen.getByRole('button', { name: 'Open palette' }));
    const combobox = await screen.findByRole('combobox', { name: 'Command palette' });
    await user.type(combobox, 'configuration');
    await user.keyboard('{Enter}');

    expect(useGolemStore.getState().configTabOpen).toBe(true);
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: 'Golem Configuration' })).toHaveFocus()
    );
  });
});

// ── the GOLEM command bar (#271 Task A6) ─────────────────────────────────────

describe('#271 command bar', () => {
  it('renders the GOLEM bar and routes the gear to the configuration tab', () => {
    render(<GolemPanel visible />);
    expect(screen.getByRole('group', { name: 'Golem panel header' })).toBeInTheDocument();
    expect(screen.getByText('GOLEM')).toBeInTheDocument();
    // No hydrated destination: no model button, so nothing claims Local or
    // Remote for a destination nobody knows.
    expect(screen.queryByRole('button', { name: /^Model and connection/ })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Configuration' }));
    expect(useGolemStore.getState()).toMatchObject({ configTabOpen: true, configTabFocused: true });
    expect(useGitStore.getState().diffFocused).toBe(false);
    // The in-panel readout is gone (D1): nothing switches the panel's view.
    expect(screen.queryByRole('heading', { name: /configuration/i })).toBeNull();
  });

  it('collapses the island from the bar', () => {
    useIDEStore.getState().revealCenterPanel('golem');
    render(<GolemPanel visible />);
    fireEvent.click(screen.getByRole('button', { name: 'Collapse Golem panel' }));
    expect(useIDEStore.getState().isGolemPanelCollapsed).toBe(true);
  });

  it('opens the connection details from the model button and closes them on Escape', async () => {
    hydrate();
    render(<GolemPanel visible />);
    const button = screen.getByRole('button', { name: /^Model and connection/ });
    await userEvent.click(button);
    const details = screen.getByRole('group', { name: 'Connection details' });
    expect(within(details).getByText('Prompt only')).toBeVisible();

    // Clicking inside the non-focusable details blurs the button to document.body;
    // Escape must still dismiss the popover and hand focus back to the button.
    button.blur();
    expect(document.activeElement).toBe(document.body);
    await userEvent.keyboard('{Escape}');

    expect(screen.queryByRole('group', { name: 'Connection details' })).toBeNull();
    expect(button).toHaveAttribute('aria-expanded', 'false');
    // Dismissing them hands the keyboard back to the control that opened them.
    expect(document.activeElement).toBe(button);
  });
});
