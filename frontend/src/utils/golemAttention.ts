import type { GolemStoreState } from '../types/golem';
import { chatWorkspaceKey } from '../golem/projection';

export type GolemAttention = 'canceling' | 'approval' | 'running' | 'failure' | null;

export const GOLEM_ATTENTION_TEXT: Record<NonNullable<GolemAttention>, string> = {
  canceling: 'canceling',
  approval: 'approval needed',
  running: 'running',
  failure: 'attention needed',
};

type GolemChromeState = Pick<
  GolemStoreState,
  | 'conversations'
  | 'lastActiveConversationId'
  | 'activityRevision'
  | 'lastFailureConversationId'
  | 'failureRevision'
  | 'selectedConversationId'
  | 'lastChatByWorkspace'
>;

interface GolemChromeStatus {
  label: string;
  state: 'active' | 'attention' | 'idle';
  conversationId: string | null;
  attention: GolemAttention;
}

/** A single projection for the status bar and both Golem rails. */
export function golemChromeStatus({
  conversations,
  lastActiveConversationId,
  activityRevision,
  lastFailureConversationId,
  failureRevision,
  selectedConversationId,
  lastChatByWorkspace,
}: GolemChromeState): GolemChromeStatus {
  // A workspace's current chat: the one last open there, else its first.
  const isCurrentChat = (id: string) => {
    const key = chatWorkspaceKey(id);
    return (lastChatByWorkspace[key] ?? key) === id;
  };
  let canceling = 0;
  let live = 0;
  let cancelingOwner: string | null = null;
  let liveOwner: string | null = null;
  let approvalOwner: string | null = null;
  let failureOwner: string | null = null;
  const cancelingOwners = new Set<string>();
  const liveOwners = new Set<string>();
  const approvalOwners = new Set<string>();
  const failureOwners = new Set<string>();
  for (const [id, conversation] of Object.entries(conversations)) {
    for (const run of Object.values(conversation.runs)) {
      if (run.phase === 'canceling') {
        canceling += 1;
        cancelingOwner = cancelingOwner ?? id;
        cancelingOwners.add(id);
      } else if (run.phase === 'running' || run.phase === 'admitting') {
        live += 1;
        liveOwner = liveOwner ?? id;
        liveOwners.add(id);
      } else if (run.phase === 'needs-consent') {
        approvalOwner = approvalOwner ?? id;
        approvalOwners.add(id);
      }
    }
    // A failed run is the signal in its own right. `lastFailedTurn` exists to
    // power Retry, so it is set only for a turn this client sent and holds the
    // request for; a run that died in the background carries neither, and
    // reading only that field would report Idle over a dead run.
    // ponytail: a status-hydrated failure carries no retryable request, so it
    // clears from here only when the workspace itself recovers.
    // #684: a chat the user left for another keeps its history, failures
    // included; leaving it is taken as having seen them, so only each
    // workspace's current chat can ask for attention.
    const key = chatWorkspaceKey(id);
    const adoptedOnly = !(key in lastChatByWorkspace) && !(key in conversations);
    const hasRunFailure = Object.values(conversation.runs).some(
      (run) => run.phase === 'failed' || run.unanswered
    );
    if (!isCurrentChat(id)) {
      // An adopted later-chat run from an unhydrated workspace has no base
      // chat in `conversations` yet: surface its run failure without treating
      // its unhydrated `available: false` stub as a failure.
      if (adoptedOnly && hasRunFailure) {
        failureOwner = failureOwner ?? id;
        failureOwners.add(id);
      }
      continue;
    }
    if (
      !conversation.available ||
      conversation.initError !== null ||
      conversation.lastFailedTurn ||
      hasRunFailure
    ) {
      failureOwner = failureOwner ?? id;
      failureOwners.add(id);
    }
  }

  // Fixed priority: canceling, approval, running, past failure, then idle.
  if (canceling > 0) {
    const active = activityRevision > 0 ? lastActiveConversationId : null;
    const target = active !== null && cancelingOwners.has(active) ? active : cancelingOwner;
    return { label: 'Canceling', state: 'active', conversationId: target, attention: 'canceling' };
  }

  if (approvalOwner !== null) {
    const active = activityRevision > 0 ? lastActiveConversationId : null;
    const target = active !== null && approvalOwners.has(active) ? active : approvalOwner;
    return {
      label: 'Approval needed',
      state: 'attention',
      conversationId: target,
      attention: 'approval',
    };
  }

  if (live > 0) {
    const active = activityRevision > 0 ? lastActiveConversationId : null;
    // `lastActiveConversationId` names the conversation that moved last, which
    // is not always one that is still running: activating the segment must
    // open a conversation the count is actually about.
    const target = active !== null && liveOwners.has(active) ? active : liveOwner;
    return {
      label: `${live} running`,
      state: 'active',
      conversationId: target,
      attention: 'running',
    };
  }

  // Resolved independently of activity: the conversation that last failed is
  // not always the one that last ran. Mirrors the live path above —
  // `lastFailureConversationId` only picks WHICH failure to open when several
  // qualify, so a recovered latest failure cannot hide an older one.
  if (failureOwner !== null) {
    const failed = failureRevision > 0 ? lastFailureConversationId : null;
    const target = failed !== null && failureOwners.has(failed) ? failed : failureOwner;
    return { label: 'Attention', state: 'attention', conversationId: target, attention: 'failure' };
  }

  return { label: 'Idle', state: 'idle', conversationId: selectedConversationId, attention: null };
}

/** The rails only subscribe to the state, not its count or click target. */
export function golemAttention(state: GolemChromeState): GolemAttention {
  return golemChromeStatus(state).attention;
}
