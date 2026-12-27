import { useDraftStore } from '../../golem/draftStore';
import {
  buildGolemView,
  chatTitle,
  formatChatTime,
  isEmptyChat,
  isLivePhase,
  newChatState,
  readOnlyCause,
} from '../../golem/projection';
import { __resetGolemStore, useGolemStore } from '../../stores/golemStore';
import { GolemContractError } from '../../types/golem';
import type {
  ConsentChallenge,
  ConversationView,
  ProviderDestination,
  RunIdentity,
} from '../../types/golem';
import { parseGolemView } from '../../types/golemWindow';

beforeEach(() => {
  localStorage.removeItem('firn.golemChatSurface');
  __resetGolemStore();
  useDraftStore.setState({ drafts: {} });
});

const destination: ProviderDestination = {
  provider: 'ollama',
  model: 'qwen3',
  endpoint: 'http://127.0.0.1:11434',
  classification: 'local',
  digest: 'sha256:abc',
};

const runIdentity: RunIdentity = {
  repoEpoch: 1,
  workspaceId: 'project',
  conversationId: 'c1',
  runId: 'r1',
};

const challenge: ConsentChallenge = {
  id: 'ch1',
  identity: runIdentity,
  destination,
  destinationDigest: destination.digest,
  expiresAt: 1_700_000_000,
};

it('projects store state without drafts or raw events', () => {
  useGolemStore.setState((s) => ({
    selectedConversationId: 'c1',
    conversations: {
      ...s.conversations,
      c1: {
        identity: { repoEpoch: 1, workspaceId: 'project', conversationId: 'c1' },
        workspaceLabel: 'repo',
        available: true,
        needsConsent: false,
        warnings: [],
        initError: null,
        destination: null,
        rawEvents: [{ protocol: 1 } as never],
        transcript: [],
        runs: {},
        activeRunId: null,
        queuedTurns: [],
        pendingConsentTurn: null,
        lastFailedTurn: null,
        title: null,
        lastActivityAt: 0,
        folderLabel: '',
        repoKey: '',
      },
    },
  }));
  useDraftStore.getState().setDraft('c1', 'secret typing');
  const view = buildGolemView(useGolemStore.getState());
  expect(view.selectedConversationId).toBe('c1');
  expect(view.conversations.c1).not.toHaveProperty('draft');
  expect(view.conversations.c1).not.toHaveProperty('rawEvents');
  expect(view.conversations.c1.workspaceLabel).toBe('repo');
  expect(JSON.stringify(view)).not.toContain('secret typing');
});

it('relays only the refusal actions and return focus when a retry reuses the user entry', () => {
  const c = seedRichConversation();
  // Both attempts have settled. The shared fixture starts with a live
  // approval, which would correctly suppress the model-switch action.
  c.activeRunId = null;
  c.pendingConsentTurn = null;
  c.queuedTurns = [];
  c.runs = { r1: { ...c.runs.r1, phase: 'failed' }, r2: { ...c.runs.r2, userEntryId: 'e1' } };
  c.transcript[0].runId = 'r2';
  c.lastFailedTurn = {
    userEntryId: 'e1',
    draft: { message: 'owner-only prompt', contextRefs: [] },
  };
  c.transcript = [
    c.transcript[0],
    ...['r1', 'r2'].map((runId) => ({
      id: 'error-' + runId,
      runId,
      kind: 'error' as const,
      text: 'refused',
      raw: { ...c.rawEvents[0], runId, type: 'run.failed', payload: { code: 'provider_rejected' } },
    })),
  ];
  useGolemStore.setState({
    selectedConversationId: 'c1',
    conversations: { c1: c },
    refusalFocus: { runId: 'r2', target: 'retry' },
  });
  const wire = JSON.stringify(buildGolemView(useGolemStore.getState()));
  const view = parseGolemView(JSON.parse(wire));
  expect(view.conversations.c1.transcript.map((e) => e.refusal)).toEqual([
    undefined,
    'settings',
    'retry',
  ]);
  expect(view.refusalFocus).toEqual({ runId: 'r2', target: 'retry' });
  expect(wire).not.toMatch(/raw-event-body|owner-only prompt/);
});

/** Every optional and nullable branch the projection can emit, in one place. */
function seedRichConversation(): ConversationView {
  const conversation: ConversationView = {
    identity: { repoEpoch: 1, workspaceId: 'project', conversationId: 'c1' },
    workspaceLabel: 'repo',
    available: true,
    needsConsent: true,
    warnings: ['model is remote'],
    initError: null,
    destination,
    rawEvents: [
      {
        protocol: 1,
        threadId: 'c1',
        runId: 'r1',
        seq: 4,
        type: 'tool',
        payload: { secret: 'raw-event-body' },
        raw: '{"secret":"raw-event-body"}',
      },
    ],
    transcript: [
      { id: 'e1', runId: 'r1', kind: 'user', text: 'ship it' },
      {
        id: 'e2',
        runId: 'r1',
        kind: 'tool',
        text: 'reading files',
        toolCallId: 'tc1',
        toolName: 'read',
        activity: 'running',
        raw: {
          protocol: 1,
          threadId: 'c1',
          runId: 'r1',
          seq: 4,
          type: 'tool',
          payload: null,
          raw: '{"secret":"raw-entry-body"}',
        },
      },
      { id: 'e3', runId: 'r2', kind: 'error', text: 'model refused' },
    ],
    runs: {
      r1: {
        identity: runIdentity,
        phase: 'running',
        lastSeq: 4,
        request: { message: 'owner-only prompt', contextRefs: ['a.ts'] },
        userEntryId: 'e1',
        destination,
        model: 'ollama/qwen3',
      },
      r2: {
        identity: { ...runIdentity, runId: 'r2' },
        phase: 'failed',
        lastSeq: 0,
        error: 'model refused',
      },
      // The store's initial/unknown sequence sentinel, which every freshly
      // admitted run carries until its first event arrives.
      r3: { identity: { ...runIdentity, runId: 'r3' }, phase: 'admitting', lastSeq: -1 },
    },
    activeRunId: 'r1',
    queuedTurns: [
      { queueId: 'q1', state: 'queued', message: 'next up', contextRefs: [] },
      {
        queueId: 'q2',
        state: 'reopen-required',
        message: 'blocked',
        contextRefs: ['b.ts'],
        userEntryId: 'e9',
      },
    ],
    pendingConsentTurn: {
      draft: { message: 'owner-only consent prompt', contextRefs: [] },
      identity: runIdentity,
      challenge,
      userEntryId: 'e1',
    },
    lastFailedTurn: { draft: { message: 'owner-only retry', contextRefs: [] }, userEntryId: 'e3' },
    title: null,
    lastActivityAt: 0,
    folderLabel: '',
    repoKey: '',
    heard: { outcome: 'r1', working: 'r1|Golem is working.' },
  };
  useGolemStore.setState((s) => ({
    selectedConversationId: 'c1',
    hydratedIdentity: conversation.identity,
    bridgePhase: 'ready',
    conversations: { ...s.conversations, c1: conversation },
  }));
  // The composer text lives in the visible host now (#271 B4), never in the
  // store — so the projection cannot ship it even by accident. The assertion
  // that a serialized view never contains it stays exactly as strict.
  useDraftStore.getState().setDraft('c1', 'secret typing');
  return conversation;
}

it('round-trips a rich projection through JSON and its own parser', () => {
  seedRichConversation();
  useGolemStore.getState().setChatSurface('ink');
  const view = buildGolemView(useGolemStore.getState());
  const wire: unknown = JSON.parse(JSON.stringify(view));
  expect(parseGolemView(wire)).toEqual(view);
  // So does what was read out, so that window does not read it again (#732).
  expect(view.conversations.c1.heard).toEqual({ outcome: 'r1', working: 'r1|Golem is working.' });
  // The app-wide Quiet or Ink choice reaches the undocked window (#684).
  expect(view.chatSurface).toBe('ink');

  const serialized = JSON.stringify(view);
  expect(serialized).not.toContain('secret typing');
  expect(serialized).not.toContain('raw-event-body');
  expect(serialized).not.toContain('raw-entry-body');
  expect(serialized).not.toContain('owner-only');

  const projected = view.conversations.c1;
  expect(projected.lastFailedTurn).toBe(true);
  expect(projected.pendingConsentTurn).toEqual({ identity: runIdentity, challenge });
  // The admitted target travels for the turn's receipt (#492); the model
  // run.finished named stays with the owner.
  expect(projected.runs.r1).toEqual({
    identity: runIdentity,
    phase: 'running',
    lastSeq: 4,
    destination,
  });
  expect(projected.runs.r2.error).toBe('model refused');
  expect(projected.runs.r3.lastSeq).toBe(-1);
  expect(projected.transcript[1]).toEqual({
    id: 'e2',
    runId: 'r1',
    kind: 'tool',
    text: 'reading files',
    toolCallId: 'tc1',
    toolName: 'read',
    activity: 'running',
  });
  expect(projected.queuedTurns).toEqual([
    { queueId: 'q1', state: 'queued', message: 'next up', contextRefs: [] },
    {
      queueId: 'q2',
      state: 'reopen-required',
      message: 'blocked',
      contextRefs: ['b.ts'],
      userEntryId: 'e9',
    },
  ]);
});

it('copies the live arrays it carries rather than aliasing store state', () => {
  const conversation = seedRichConversation();
  const projected = buildGolemView(useGolemStore.getState()).conversations.c1;
  // An in-flight payload must not be mutable through the store it came from.
  expect(projected.warnings).not.toBe(conversation.warnings);
  expect(projected.warnings).toEqual(conversation.warnings);
  expect(projected.queuedTurns).not.toBe(conversation.queuedTurns);
  expect(projected.queuedTurns[0]).not.toBe(conversation.queuedTurns[0]);
  expect(projected.queuedTurns[1].contextRefs).not.toBe(conversation.queuedTurns[1].contextRefs);
  expect(projected.queuedTurns).toEqual(conversation.queuedTurns);
});

type Mutate = (wire: Record<string, never>) => void;

/** Each mutation breaks exactly one nested field the parser must reject. */
const corruptions: ReadonlyArray<readonly [string, Mutate]> = [
  ['unknown bridge phase', (w) => ((w as never as { bridgePhase: string }).bridgePhase = 'warm')],
  [
    'fractional composer revision',
    (w) => ((w as never as { composerFocusRevision: number }).composerFocusRevision = 1.5),
  ],
  [
    'negative processed watermark',
    (w) => ((w as never as { processedThrough: number }).processedThrough = -1),
  ],
  ['unknown chat surface', (w) => ((w as never as { chatSurface: string }).chatSurface = 'neon')],
  [
    'conversation key that disagrees with its identity',
    (w) => {
      const view = w as never as { conversations: Record<string, unknown> };
      view.conversations.c2 = view.conversations.c1;
      delete view.conversations.c1;
    },
  ],
  [
    'non-integer repo epoch',
    (w) =>
      ((
        w as never as { conversations: { c1: { identity: { repoEpoch: number } } } }
      ).conversations.c1.identity.repoEpoch = 1.25),
  ],
  [
    'warnings holding a non-string',
    (w) =>
      ((
        w as never as { conversations: { c1: { warnings: unknown[] } } }
      ).conversations.c1.warnings = [7]),
  ],
  [
    'undefined initError instead of null',
    (w) => {
      delete (w as never as { conversations: { c1: { initError?: unknown } } }).conversations.c1
        .initError;
    },
  ],
  [
    'destination missing its classification',
    (w) => {
      delete (
        w as never as { conversations: { c1: { destination: { classification?: unknown } } } }
      ).conversations.c1.destination.classification;
    },
  ],
  [
    'unknown transcript kind',
    (w) =>
      ((
        w as never as { conversations: { c1: { transcript: { kind: string }[] } } }
      ).conversations.c1.transcript[0].kind = 'system'),
  ],
  [
    'unknown transcript activity',
    (w) =>
      ((
        w as never as { conversations: { c1: { transcript: { activity: string }[] } } }
      ).conversations.c1.transcript[1].activity = 'thinking'),
  ],
  [
    'unknown run phase',
    (w) =>
      ((
        w as never as { conversations: { c1: { runs: Record<string, { phase: string }> } } }
      ).conversations.c1.runs.r1.phase = 'thinking'),
  ],
  [
    'run sequence below the unknown sentinel',
    (w) =>
      ((
        w as never as { conversations: { c1: { runs: Record<string, { lastSeq: number }> } } }
      ).conversations.c1.runs.r1.lastSeq = -2),
  ],
  [
    'fractional run sequence',
    (w) =>
      ((
        w as never as { conversations: { c1: { runs: Record<string, { lastSeq: number }> } } }
      ).conversations.c1.runs.r1.lastSeq = 4.5),
  ],
  [
    'run key that disagrees with its identity',
    (w) => {
      const runs = (w as never as { conversations: { c1: { runs: Record<string, unknown> } } })
        .conversations.c1.runs;
      runs.r3 = runs.r1;
      delete runs.r1;
    },
  ],
  [
    'run destination missing its classification',
    (w) => {
      delete (
        w as never as {
          conversations: {
            c1: { runs: Record<string, { destination: { classification?: unknown } }> };
          };
        }
      ).conversations.c1.runs.r1.destination.classification;
    },
  ],
  [
    'run destination model as a non-string',
    (w) =>
      ((
        w as never as {
          conversations: { c1: { runs: Record<string, { destination: { model: unknown } }> } };
        }
      ).conversations.c1.runs.r1.destination.model = 7),
  ],
  [
    'run destination as null',
    (w) =>
      ((
        w as never as { conversations: { c1: { runs: Record<string, { destination: unknown }> } } }
      ).conversations.c1.runs.r1.destination = null),
  ],
  [
    'unknown queue state',
    (w) =>
      ((
        w as never as { conversations: { c1: { queuedTurns: { state: string }[] } } }
      ).conversations.c1.queuedTurns[0].state = 'sent'),
  ],
  [
    'queued turn without contextRefs',
    (w) => {
      delete (w as never as { conversations: { c1: { queuedTurns: { contextRefs?: unknown }[] } } })
        .conversations.c1.queuedTurns[0].contextRefs;
    },
  ],
  [
    'consent challenge missing its destination',
    (w) => {
      delete (
        w as never as {
          conversations: { c1: { pendingConsentTurn: { challenge: { destination?: unknown } } } };
        }
      ).conversations.c1.pendingConsentTurn.challenge.destination;
    },
  ],
  [
    'retry availability as a draft rather than a boolean',
    (w) =>
      ((
        w as never as { conversations: { c1: { lastFailedTurn: unknown } } }
      ).conversations.c1.lastFailedTurn = { message: 'owner-only retry' }),
  ],
  [
    'non-string title',
    (w) =>
      ((w as never as { conversations: { c1: { title: unknown } } }).conversations.c1.title = 42),
  ],
  [
    'negative lastActivityAt',
    (w) =>
      ((
        w as never as { conversations: { c1: { lastActivityAt: unknown } } }
      ).conversations.c1.lastActivityAt = -1),
  ],
  [
    'fractional lastActivityAt',
    (w) =>
      ((
        w as never as { conversations: { c1: { lastActivityAt: unknown } } }
      ).conversations.c1.lastActivityAt = 1.5),
  ],
  [
    'lastActivityAt past JS Date range',
    (w) =>
      ((
        w as never as { conversations: { c1: { lastActivityAt: unknown } } }
      ).conversations.c1.lastActivityAt = 8_640_000_000_000_001),
  ],
  [
    'non-string folderLabel on conversation',
    (w) =>
      ((
        w as never as { conversations: { c1: { folderLabel: unknown } } }
      ).conversations.c1.folderLabel = null),
  ],
  [
    'non-string repoKey on conversation',
    (w) =>
      ((w as never as { conversations: { c1: { repoKey: unknown } } }).conversations.c1.repoKey =
        null),
  ],
  [
    'non-string view folderLabel',
    (w) => ((w as never as { folderLabel: unknown }).folderLabel = null),
  ],
  ['non-string view repoKey', (w) => ((w as never as { repoKey: unknown }).repoKey = null)],
  [
    'non-string view homeConversationId',
    (w) => ((w as never as { homeConversationId: unknown }).homeConversationId = 123),
  ],
];

it.each(corruptions)('rejects a projection with %s', (_label, mutate) => {
  seedRichConversation();
  const wire = JSON.parse(JSON.stringify(buildGolemView(useGolemStore.getState())));
  expect(parseGolemView(wire)).toBeDefined();
  mutate(wire);
  expect(() => parseGolemView(wire)).toThrow(GolemContractError);
});

// #684 board F: every disabled New chat names its own cause.
it('names why New chat is off, cause by cause', () => {
  const chat = (over: Record<string, unknown> = {}) =>
    ({
      identity: { repoEpoch: 1, workspaceId: 'frontend', conversationId: 'c1' },
      workspaceLabel: 'Frontend',
      folderLabel: 'firn-ide',
      available: true,
      needsConsent: false,
      warnings: [],
      initError: null,
      destination: null,
      activeRunId: null,
      queuedTurns: [],
      transcript: [{ id: 'u1', runId: 'r1', kind: 'user', text: 'q' }],
      runs: {},
      pendingConsentTurn: null,
      lastFailedTurn: false,
      title: 'q',
      lastActivityAt: 0,
      ...over,
    }) as never;
  const view = (over: Record<string, unknown> = {}) =>
    ({
      bridgePhase: 'ready',
      bridgeError: null,
      hydratedIdentity: { repoEpoch: 1, workspaceId: 'frontend', conversationId: 'c1' },
      selectedConversationId: 'c1',
      conversations: {},
      composerFocusRevision: 0,
      processedThrough: 0,
      chatSurface: 'quiet',
      folderLabel: 'firn-ide',
      homeConversationId: 'c1',
      ...over,
    }) as never;
  const title = (v: never, c: never | null) => newChatState(v, c).title;

  expect(newChatState(view(), chat())).toEqual({ enabled: true, title: 'New chat' });
  expect(title(view({ bridgePhase: 'binding' }), chat())).toBe('Golem is connecting');
  expect(title(view({ bridgePhase: 'error' }), chat())).toBe(
    'Golem is not connected to this workspace yet'
  );
  expect(
    title(
      view({ hydratedIdentity: { repoEpoch: 2, workspaceId: 'frontend', conversationId: 'c1' } }),
      chat()
    )
  ).toBe('firn-ide is not open: New chat starts chats in the open workspace');
  expect(
    title(
      view({ hydratedIdentity: { repoEpoch: 1, workspaceId: 'go', conversationId: 'c2' } }),
      chat()
    )
  ).toBe('firn-ide · Frontend is not the open workspace');
  expect(title(view(), chat({ activeRunId: 'r1' }))).toBe('Finish or cancel the current run first');
  expect(title(view(), chat({ transcript: [], title: null }))).toBe('This chat is already new');
});

// #684 review: kept chats must not grow every view toward the relay's limit.
it('ships the transcript and finished runs of the open chat only', () => {
  const seeded = seedRichConversation();
  const later = 'c1.aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  useGolemStore.setState((s) => ({
    conversations: {
      ...s.conversations,
      [later]: {
        ...seeded,
        identity: { ...seeded.identity, conversationId: later },
        title: 'kept chat',
      },
    },
    selectedConversationId: later,
  }));

  const view = buildGolemView(useGolemStore.getState());
  const kept = view.conversations.c1;
  expect(kept.transcript).toEqual([]);
  expect(seeded.queuedTurns.length).toBeGreaterThan(0);
  expect(kept.queuedTurns).toEqual([]);
  // Only its live runs remain, for the background rows: the failed one goes.
  expect(Object.keys(seeded.runs)).toContain('r2');
  expect(Object.keys(kept.runs)).not.toContain('r2');
  expect(Object.keys(kept.runs).length).toBeGreaterThan(0);
  for (const run of Object.values(kept.runs)) expect(isLivePhase(run.phase)).toBe(true);
  expect(kept.title).toBe(seeded.title);
  expect(view.conversations[later].transcript.length).toBe(seeded.transcript.length);
  expect(Object.keys(view.conversations[later].runs)).toEqual(Object.keys(seeded.runs));
});

it('tells a chat of the open folder from one of a closed folder by its repository', () => {
  const chat = (repoKey: string, repoEpoch: number) =>
    ({
      identity: { repoEpoch, workspaceId: 'frontend', conversationId: 'c-frontend' },
      repoKey,
    }) as never;
  const view = {
    hydratedIdentity: { repoEpoch: 9, workspaceId: 'backend', conversationId: 'c-backend' },
    repoKey: 'key-open',
  } as never;
  // Reopened under a new epoch, same folder: another workspace, not closed.
  expect(readOnlyCause(view, chat('key-open', 3))).toBe('other-workspace');
  expect(readOnlyCause(view, chat('key-other', 9))).toBe('closed');
  // A chat whose key is unknown falls back to the epoch.
  expect(readOnlyCause(view, chat('', 9))).toBe('other-workspace');
  expect(readOnlyCause(view, chat('', 3))).toBe('closed');
  // An unknown view repoKey also falls back to the epoch rather than returning 'closed'.
  const viewNoKey = {
    hydratedIdentity: { repoEpoch: 9, workspaceId: 'backend', conversationId: 'c-backend' },
    repoKey: '',
  } as never;
  expect(readOnlyCause(viewNoKey, chat('key-open', 9))).toBe('other-workspace');
  expect(readOnlyCause(viewNoKey, chat('key-open', 3))).toBe('closed');
});

it('handles invalid, zero, out-of-range, same-day, and prior-day timestamps in formatChatTime', () => {
  const now = Date.UTC(2026, 11, 10, 15, 30, 0);
  expect(formatChatTime(0, now)).toBe('');
  expect(formatChatTime(-100, now)).toBe('');
  expect(formatChatTime(Number.NaN, now)).toBe('');
  expect(formatChatTime(9_000_000_000_000_000, now)).toBe('');
  expect(formatChatTime(now - 60_000, now)).not.toBe('');
  expect(formatChatTime(now - 3 * 86_400_000, now)).not.toBe('');
});

it('does not split a UTF-16 surrogate pair when truncating chatTitle', () => {
  const withEmoji = `${'a'.repeat(79)}🚀tail`;
  const title = chatTitle(withEmoji);
  expect(title.endsWith('…')).toBe(true);
  // No lone high surrogate left before the ellipsis.
  const beforeEllipsis = title.charCodeAt(title.length - 2);
  expect(beforeEllipsis >= 0xd800 && beforeEllipsis <= 0xdbff).toBe(false);
});

it('treats chats with adopted runs, titles, or failed turns as non-empty in isEmptyChat', () => {
  const empty = {
    title: null,
    transcript: [],
    queuedTurns: [],
    activeRunId: null,
    pendingConsentTurn: null,
    lastFailedTurn: false,
    runs: {},
  } as never;
  expect(isEmptyChat(empty)).toBe(true);
  expect(isEmptyChat({ ...(empty as object), title: 'asked' } as never)).toBe(false);
  expect(isEmptyChat({ ...(empty as object), lastFailedTurn: true } as never)).toBe(false);
  expect(isEmptyChat({ ...(empty as object), runs: { r1: { phase: 'failed' } } } as never)).toBe(
    false
  );
});

it('rejects malformed permission fields and host diagnostics at the relay', () => {
  const view = buildGolemView(useGolemStore.getState());
  const permissions = {
    mode: 'inspect',
    workspace: '/repo',
    tools: ['list'],
    runtime: 'n/a',
    network: 'n/a',
    readOnlyRoots: [],
    verification: 'none',
  };
  expect(parseGolemView({ ...view, sandbox: 'windows' }).sandbox).toBe('windows');
  expect(() => parseGolemView({ ...view, sandbox: 'raw error' })).toThrow(GolemContractError);
  for (const change of [
    { workspace: '/root\u202e' },
    { workspace: 'a'.repeat(1025) },
    { network: undefined },
    { readOnlyRoots: null },
    { tools: ['list\x1b'] },
    { mode: 'trusted' },
  ]) {
    expect(() => parseGolemView({ ...view, permissions: { ...permissions, ...change } })).toThrow(
      GolemContractError
    );
  }
});

it('accepts a larger Inspect tool set, digits in tool names and every host result', () => {
  const view = buildGolemView(useGolemStore.getState());
  const permissions = {
    mode: 'inspect',
    workspace: '/repo',
    tools: ['read_file', 'search', 'glob', 'list', 'grep2'],
    runtime: 'n/a',
    network: 'n/a',
    readOnlyRoots: [],
    verification: 'none',
  };
  expect(parseGolemView({ ...view, permissions }).permissions).toEqual(permissions);
  for (const sandbox of ['timed-out', 'temp-unavailable'])
    expect(parseGolemView({ ...view, sandbox }).sandbox).toBe(sandbox);
});
