import { golemAttention } from '../../utils/golemAttention';
import type { ConversationView, RunPhase } from '../../types/golem';

const conv = (over: Partial<ConversationView>): ConversationView =>
  ({
    identity: { repoEpoch: 1, workspaceId: 'project', conversationId: 'c1' },
    workspaceLabel: 'repo',
    available: true,
    needsConsent: false,
    warnings: [],
    initError: null,
    destination: null,
    rawEvents: [],
    transcript: [],
    runs: {},
    activeRunId: null,
    draft: '',
    queuedTurns: [],
    pendingConsentTurn: null,
    lastFailedTurn: null,
    ...over,
  }) as ConversationView;

const state = (
  conversations: Record<string, ConversationView>,
  lastChatByWorkspace: Record<string, string> = {}
) => ({
  conversations,
  lastChatByWorkspace,
  lastActiveConversationId: null,
  lastFailureConversationId: null,
  activityRevision: 0,
  failureRevision: 0,
  selectedConversationId: null,
});

const run = (phase: RunPhase, unanswered = false): ConversationView['runs'] => ({
  r1: { identity: { ...conv({}).identity, runId: 'r1' }, phase, lastSeq: 0, unanswered },
});

it('is null with no live work', () => {
  expect(golemAttention(state({ c1: conv({}) }))).toBeNull();
});

it('reports running for an active run', () => {
  expect(golemAttention(state({ c1: conv({ runs: run('running'), activeRunId: 'r1' }) }))).toBe(
    'running'
  );
});

it('approval outranks running across conversations', () => {
  expect(
    golemAttention(
      state({
        c1: conv({ runs: run('running'), activeRunId: 'r1' }),
        c2: conv({ runs: run('needs-consent') }),
      })
    )
  ).toBe('approval');
});

it('canceling outranks approval', () => {
  expect(
    golemAttention(
      state({
        c1: conv({ runs: run('canceling') }),
        c2: conv({ runs: run('needs-consent') }),
      })
    )
  ).toBe('canceling');
});

it('reports failures and unanswered outcomes, but a live run outranks them', () => {
  const failed = conv({ runs: run('failed') });
  expect(golemAttention(state({ c1: failed }))).toBe('failure');
  expect(golemAttention(state({ c1: conv({ runs: run('done', true) }) }))).toBe('failure');
  expect(golemAttention(state({ c1: failed, c2: conv({ runs: run('running') }) }))).toBe('running');
});

it('does not let an old chat failure hold attention after starting a new chat', () => {
  const chats = { c1: conv({ runs: run('failed') }), 'c1.new': conv({}) };
  expect(golemAttention(state(chats, { c1: 'c1.new' }))).toBeNull();
});

it('reports adopted failures in an unhydrated workspace without reporting its stub', () => {
  expect(golemAttention(state({ 'c1.new': conv({ available: false }) }))).toBeNull();
  expect(golemAttention(state({ 'c1.new': conv({ available: false, runs: run('failed') }) }))).toBe(
    'failure'
  );
});
