import type {
  ConversationIdentity,
  ConversationView,
  GolemStoreState,
  ProviderDestination,
  RunPhase,
  SandboxState,
  TranscriptEntry,
} from '../types/golem';
import type {
  GolemView,
  ProjectedConversation,
  ProjectedRun,
  ProjectedTranscript,
} from '../types/golemWindow';

/**
 * The presentation projection main publishes to the satellite (#271 spec §5.2).
 *
 * Every field is enumerated rather than spread: a spread of `ConversationView`
 * would ship the transcript's `raw` provider events and each run's owner-only
 * submitted `request` across a window boundary. Adding a field to
 * `ConversationView` must therefore be a deliberate decision to project it, not
 * an accident of structure. (Composer text is not among the risks any more —
 * it lives in the visible host's `draftStore` (#271 §5.1), so the executing
 * owner has nothing to leak — but the enumeration is what keeps that true for
 * the *next* field somebody adds.)
 *
 * `lastFailedTurn` narrows to a boolean on purpose: the satellite needs to know
 * only whether Retry is available, never the prompt that failed.
 */
/**
 * Exactly the slices the projection reads. Narrower than `GolemStoreState` on
 * purpose: it lets a host memoize on those subscriptions instead of on a
 * whole-store `getState()` read the dependency checker cannot see through.
 */
export type GolemProjectionSource = Pick<
  GolemStoreState,
  | 'conversations'
  | 'permissions'
  | 'sandbox'
  | 'bridgePhase'
  | 'bridgeError'
  | 'hydratedIdentity'
  | 'selectedConversationId'
  | 'composerFocusRevision'
  | 'refusalFocus'
  | 'chatSurface'
  | 'folderLabel'
  | 'repoKey'
  | 'lastChatByWorkspace'
>;

// A Retry reuses the user entry and assigns it a new run ID. Only the
// refusal belonging to that run may offer to change models for Retry.
function refusalActions(
  entry: TranscriptEntry,
  retryRunId: string | undefined
): Pick<ProjectedTranscript, 'refusal'> {
  if (entry.kind !== 'error' || entry.raw?.type !== 'run.failed') return {};
  const payload = entry.raw.payload;
  if (
    !payload ||
    typeof payload !== 'object' ||
    !('code' in payload) ||
    payload.code !== 'provider_rejected'
  )
    return {};
  return { refusal: entry.runId === retryRunId ? 'retry' : 'settings' };
}

export function buildGolemView(state: GolemProjectionSource): GolemView {
  const conversations: Record<string, ProjectedConversation> = Object.create(null) as Record<
    string,
    ProjectedConversation
  >;
  for (const [id, c] of Object.entries(state.conversations)) {
    // Only the open chat ships its transcript, queue and finished runs (#684):
    // kept chats would otherwise grow every view toward the relay's size limit.
    // Any other chat needs only its name, its time and its live runs, for the
    // list and the background rows.
    const open = id === state.selectedConversationId;
    // Retry first releases expired consent. Until consent settles, a
    // newer prompt can replace this one without another click in chat.
    const retryRunId =
      open && !c.pendingConsentTurn && c.lastFailedTurn
        ? c.transcript.find((entry) => entry.id === c.lastFailedTurn?.userEntryId)?.runId
        : undefined;
    conversations[id] = {
      identity: c.identity,
      workspaceLabel: c.workspaceLabel,
      available: c.available,
      needsConsent: c.needsConsent,
      // Copied, not aliased: a projection can be in flight while the store
      // mutates, and a payload must never change under the serializer.
      warnings: [...c.warnings],
      initError: c.initError,
      destination: c.destination,
      activeRunId: c.activeRunId,
      queuedTurns: (open ? c.queuedTurns : []).map((turn) => ({
        ...turn,
        contextRefs: [...turn.contextRefs],
      })),
      transcript: (open ? c.transcript : []).map((entry) => ({
        id: entry.id,
        runId: entry.runId,
        kind: entry.kind,
        text: entry.text,
        ...refusalActions(entry, retryRunId),
        ...(entry.toolCallId === undefined ? {} : { toolCallId: entry.toolCallId }),
        ...(entry.toolName === undefined ? {} : { toolName: entry.toolName }),
        ...(entry.activity === undefined ? {} : { activity: entry.activity }),
      })),
      runs: Object.fromEntries(
        Object.entries(c.runs)
          .filter(([, run]) => open || isLivePhase(run.phase))
          .map(([runId, run]): [string, ProjectedRun] => [
            runId,
            {
              identity: run.identity,
              phase: run.phase,
              lastSeq: run.lastSeq,
              ...(run.error === undefined ? {} : { error: run.error }),
              ...(run.destination === undefined ? {} : { destination: run.destination }),
            },
          ])
      ),
      pendingConsentTurn:
        c.pendingConsentTurn === null
          ? null
          : {
              identity: c.pendingConsentTurn.identity,
              challenge: c.pendingConsentTurn.challenge,
            },
      lastFailedTurn: c.lastFailedTurn !== null,
      title: c.title,
      lastActivityAt: c.lastActivityAt,
      ...(c.heard === undefined ? {} : { heard: { ...c.heard } }),
      folderLabel: c.folderLabel,
      repoKey: c.repoKey,
    };
  }
  // The chat the open workspace is on, for a read-only view's way back.
  const home = state.hydratedIdentity?.conversationId ?? null;
  const homeChat = home === null ? undefined : state.lastChatByWorkspace[home];
  const selected = state.selectedConversationId && conversations[state.selectedConversationId];
  return {
    permissions:
      state.bridgePhase === 'ready' &&
      selected &&
      isInOpenRepository(state.hydratedIdentity, state.repoKey, selected)
        ? state.permissions
        : undefined,
    sandbox: state.sandbox,
    bridgePhase: state.bridgePhase,
    bridgeError: state.bridgeError,
    hydratedIdentity: state.hydratedIdentity,
    selectedConversationId: state.selectedConversationId,
    composerFocusRevision: state.composerFocusRevision,
    ...(state.refusalFocus && { refusalFocus: state.refusalFocus }),
    processedThrough: 0, // stamped by the instance's main relay at flush time
    conversations,
    chatSurface: state.chatSurface,
    folderLabel: state.folderLabel,
    repoKey: state.repoKey,
    homeConversationId:
      home === null ? null : homeChat && homeChat in conversations ? homeChat : home,
  };
}

// ── reading a projection ──────────────────────────────────────────────────────
// Pure derivations over a `GolemView`, shared by the passive `GolemSurface` and
// by whichever chrome hosts it, docked or undocked. They live beside the builder rather
// than in the component so both hosts read a projection the same way, and so a
// component file keeps exporting only components.

const sameDestination = (a: ProviderDestination, b: ProviderDestination): boolean =>
  a.provider === b.provider && a.model === b.model && a.endpoint === b.endpoint;

/**
 * Each finished turn's receipt, "<model> via <provider>", keyed by run ID (#492).
 *
 * A turn gets one when it is the conversation's first finished turn, or when
 * its provider, model or endpoint differs from the previous finished turn's.
 * It names the target the turn was admitted for -- what Firn sent the request
 * to, not proof of the model behind the endpoint -- and never the endpoint
 * itself. Failed and canceled turns, and runs adopted from status with no
 * admission, neither get one nor count as the previous turn.
 *
 * Runs are walked in insertion order, which is dispatch order: a turn's run is
 * created when it is sent, and one conversation runs one turn at a time.
 */
export function turnReceipts(conversation: ProjectedConversation): Map<string, string> {
  const receipts = new Map<string, string>();
  let previous: ProviderDestination | null = null;
  for (const run of Object.values(conversation.runs)) {
    if (run.phase !== 'done' || !run.destination) continue;
    if (!previous || !sameDestination(previous, run.destination)) {
      receipts.set(run.identity.runId, `${run.destination.model} via ${run.destination.provider}`);
    }
    previous = run.destination;
  }
  return receipts;
}

/** Phases shown as live in the focused or background run surfaces. */
export const isLivePhase = (phase: RunPhase): boolean =>
  phase === 'admitting' ||
  phase === 'needs-consent' ||
  phase === 'running' ||
  phase === 'canceling';

/**
 * The host chrome's live status, carried as sr-only text beside the Golem
 * name. Keyed by exactly the live phases, so a present label doubles
 * as the "something is happening" flag — the transcript's live rail node reads
 * it rather than testing `isLivePhase` a second time.
 */
export const STATUS_LABEL: Partial<Record<RunPhase, string>> = {
  admitting: 'RUNNING',
  running: 'RUNNING',
  canceling: 'CANCELING',
  'needs-consent': 'APPROVAL',
};

/**
 * Shown whenever a failure carries no usable message of its own.
 *
 * It lives in this module rather than in `types/golem` because both the store
 * and the surface need it, and only this module is reachable from the
 * satellite: `types/golem` pulls in the generated Wails bindings for its
 * request constructors, so importing one string from there would drag the
 * whole backend surface into the undocked window. `types/golem` re-exports it,
 * and this module's own imports from there are type-only, so the two
 * directions never meet at runtime.
 */
export const GOLEM_UNAVAILABLE = 'Golem is unavailable.';

export const workspaceName = (conversation: ProjectedConversation): string =>
  conversation.workspaceLabel || 'Workspace';

/** The conversation a projection has focused, or null when it has none. */
export const selectedConversation = (view: GolemView): ProjectedConversation | null =>
  view.selectedConversationId ? (view.conversations[view.selectedConversationId] ?? null) : null;

/** The run occupying a conversation's active slot, or null. */
export const activeRunOf = (conversation: ProjectedConversation | null): ProjectedRun | null =>
  conversation?.activeRunId != null ? (conversation.runs[conversation.activeRunId] ?? null) : null;

/**
 * Whether a chat belongs to the workspace the backend most recently hydrated
 * (#684): same epoch, same workspace, and the workspace's own chat ID prefix.
 * Only such a chat accepts a turn; any other is read-only.
 */
export const isBoundTo = (
  hydrated: ConversationIdentity | null,
  identity: ConversationIdentity
): boolean =>
  hydrated !== null &&
  hydrated.repoEpoch === identity.repoEpoch &&
  hydrated.workspaceId === identity.workspaceId &&
  chatWorkspaceKey(identity.conversationId) === hydrated.conversationId;

export const isBound = (view: GolemView, conversation: ProjectedConversation): boolean =>
  isBoundTo(view.hydratedIdentity, conversation.identity);

export const isInOpenRepository = (
  hydrated: ConversationIdentity | null,
  repoKey: string,
  conversation: Pick<ProjectedConversation, 'identity' | 'repoKey'>
): boolean => {
  if (!hydrated) return false;
  if (isBoundTo(hydrated, conversation.identity)) return true;
  return conversation.repoKey && repoKey
    ? conversation.repoKey === repoKey
    : hydrated.repoEpoch === conversation.identity.repoEpoch;
};

// A retry can change any settled result except a success and a host that has
// no native policy to check.
export const isSandboxRetryable = (sandbox: SandboxState | undefined): boolean =>
  sandbox !== undefined &&
  sandbox !== 'checking' &&
  sandbox !== 'seatbelt' &&
  sandbox !== 'bwrap' &&
  sandbox !== 'windows' &&
  sandbox !== 'unsupported';

// ── chats (#684) ──────────────────────────────────────────────────────────────

/**
 * The workspace a chat belongs to, named by that workspace's first chat ID.
 * A later chat's ID is that ID, a dot and a UUID (internal/ai/identity.go
 * ConversationInWorkspace), so the ID itself says where it belongs.
 */
export const chatWorkspaceKey = (conversationId: string): string => {
  const dot = conversationId.indexOf('.');
  return dot < 0 ? conversationId : conversationId.slice(0, dot);
};

/** How much of the first question a chat keeps as its name. */
export const CHAT_TITLE_LIMIT = 80;

/**
 * A chat's name from its first question: whitespace collapsed, and past
 * CHAT_TITLE_LIMIT cut at the last word boundary with an ellipsis. A first
 * word too long for the limit is cut inside it rather than left whole.
 */
export function chatTitle(message: string): string {
  const text = message.replace(/\s+/g, ' ').trim();
  if (text.length <= CHAT_TITLE_LIMIT) return text;
  const space = text.lastIndexOf(' ', CHAT_TITLE_LIMIT);
  let cut = space > 0 ? space : CHAT_TITLE_LIMIT;
  // Never split a UTF-16 surrogate pair (e.g. an emoji) at the cut boundary.
  if (cut > 0) {
    const code = text.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
  }
  return `${text.slice(0, cut).trimEnd()}…`;
}

/** The name a chat shows: its first question, or "New chat" before one. */
export const chatName = (conversation: Pick<ProjectedConversation, 'title'>): string =>
  conversation.title ?? 'New chat';

/**
 * Nothing asked and nothing waiting: a workspace keeps at most one such chat,
 * and New chat is off while it is open. A draft does not count; it stays with
 * the chat it was typed in.
 *
 * On `ProjectedConversation`, only valid for the selected conversation because
 * `buildGolemView` strips transcripts, queues, and finished runs from other chats.
 */
export const isEmptyChat = (conversation: ConversationView | ProjectedConversation): boolean =>
  conversation.title === null &&
  conversation.transcript.length === 0 &&
  conversation.queuedTurns.length === 0 &&
  conversation.activeRunId === null &&
  conversation.pendingConsentTurn === null &&
  !conversation.lastFailedTurn &&
  Object.keys(conversation.runs).length === 0;

/** The synthetic workspace DetectWorkspaces lists first for the whole folder. */
const WHOLE_FOLDER_WORKSPACE = 'project';

/**
 * Where a chat lives, as the chip and the list name it: the folder alone for
 * its whole-folder workspace, "folder · workspace" for any other.
 */
export function chatPlace(conversation: ProjectedConversation): string {
  const { folderLabel } = conversation;
  if (!folderLabel) return workspaceName(conversation);
  return conversation.identity.workspaceId === WHOLE_FOLDER_WORKSPACE
    ? folderLabel
    : `${folderLabel} · ${workspaceName(conversation)}`;
}

/** A workspace's chats, newest activity first. */
export function chatsOf(view: GolemView, workspaceKey: string): ProjectedConversation[] {
  return Object.values(view.conversations)
    .filter((c) => chatWorkspaceKey(c.identity.conversationId) === workspaceKey)
    .sort(
      (a, b) =>
        b.lastActivityAt - a.lastActivityAt ||
        a.identity.conversationId.localeCompare(b.identity.conversationId)
    );
}

const CHAT_CLOCK = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
const CHAT_DATE = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });

/** A chat's time: the clock time today, the date before that. */
export function formatChatTime(at: number, now = Date.now()): string {
  if (!Number.isFinite(at) || at <= 0) return '';
  const when = new Date(at);
  if (Number.isNaN(when.getTime())) return '';
  const today = new Date(now);
  const sameDay =
    when.getFullYear() === today.getFullYear() &&
    when.getMonth() === today.getMonth() &&
    when.getDate() === today.getDate();
  return (sameDay ? CHAT_CLOCK : CHAT_DATE).format(when);
}

/**
 * Why a chat cannot take a turn here, for its read-only view: its folder is
 * no longer the bound one, or it belongs to another workspace of the folder
 * that is. Null for a chat of the open workspace.
 */
export function readOnlyCause(
  view: GolemView,
  conversation: ProjectedConversation
): 'closed' | 'other-workspace' | null {
  if (isBound(view, conversation)) return null;
  return isInOpenRepository(view.hydratedIdentity, view.repoKey, conversation)
    ? 'other-workspace'
    : 'closed';
}

/**
 * Whether New chat can start a chat from the open one, and the reason it
 * names when it cannot (#684 board F): every disabled New chat says why, so
 * it is never refused after a click.
 */
export function newChatState(
  view: GolemView,
  conversation: ProjectedConversation | null
): { enabled: boolean; title: string } {
  const off = (title: string) => ({ enabled: false, title });
  if (view.bridgePhase === 'binding') return off('Golem is connecting');
  if (view.bridgePhase === 'error') return off('Golem is not connected to this workspace yet');
  if (!conversation) return off('Open a workspace to chat with Golem');
  const cause = readOnlyCause(view, conversation);
  if (cause === 'closed') {
    const folder = conversation.folderLabel || chatPlace(conversation);
    return off(`${folder} is not open: New chat starts chats in the open workspace`);
  }
  if (cause === 'other-workspace')
    return off(`${chatPlace(conversation)} is not the open workspace`);
  if (conversation.activeRunId !== null || conversation.pendingConsentTurn !== null) {
    return off('Finish or cancel the current run first');
  }
  if (isEmptyChat(conversation)) return off('This chat is already new');
  return { enabled: true, title: 'New chat' };
}
