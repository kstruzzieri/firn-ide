import { createContext, useContext } from 'react';
import type { RunIdentity } from '../types/golem';
import {
  parseApprovalSnapshot,
  sameRun,
  type AnnouncementKind,
  type ApprovalReply,
  type ApprovalSnapshot,
  type ApprovalTransport,
} from './approvals';

interface Presentation {
  snapshot: ApprovalSnapshot | null;
  busy: boolean;
  problem: string;
}

const UNAVAILABLE = 'File review unavailable. Check the chat status before continuing.';
const UNKNOWN = 'Outcome unavailable. Check the status before continuing.';

/**
 * One invalidation subscription per host. React may skip intermediate renders,
 * so retire old gestures synchronously and serialize main's visibility changes.
 * Chat projections and action acknowledgements never carry decisions.
 */
export class ApprovalSession {
  private state: Presentation = { snapshot: null, busy: false, problem: '' };
  private listeners = new Set<() => void>();
  private connected = false;
  private serial = 0;
  private revision = -1;
  private timer?: number;
  private owner?: { visible: boolean; identity: RunIdentity | null };
  private handoff = Promise.resolve();
  private visibilityState: 'moving' | 'confirmed' | 'retired' = 'confirmed';
  private submitting?: number;
  private reportedLoss = false;
  private announced = new Map<string, Set<AnnouncementKind>>();

  constructor(readonly transport: ApprovalTransport) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  get = () => this.state;

  selected(identity: RunIdentity) {
    return !!this.owner?.identity && sameRun(this.owner.identity, identity);
  }

  heard(id: string, kind: AnnouncementKind) {
    return this.announced.get(id)?.has(kind) === true;
  }

  // Called after the live region commit. Keep a local record while the
  // acknowledgement is in flight, bounded to the broker's live receipts.
  markHeard(snapshot: ApprovalSnapshot, id: string, kind: AnnouncementKind) {
    if (
      !this.connected ||
      this.state.snapshot !== snapshot ||
      this.state.busy ||
      this.heard(id, kind)
    )
      return;
    const kinds = this.announced.get(id) ?? new Set<AnnouncementKind>();
    this.announced.set(id, kinds.add(kind));
    void this.transport.claim(id, kind, snapshot.revision).catch(() => false);
  }

  private publish(next: Partial<Presentation>) {
    this.state = { ...this.state, ...next };
    this.listeners.forEach((listener) => listener());
  }

  connect() {
    this.connected = true;
    const off = this.transport.subscribe(() => {
      if (!this.connected) return;
      void this.refresh();
    });
    window.addEventListener('pagehide', this.pageHidden);
    if (this.owner) this.move(this.owner);
    else void this.refresh();
    return () => {
      this.connected = false;
      this.serial++;
      window.clearTimeout(this.timer);
      window.removeEventListener('pagehide', this.pageHidden);
      off();
    };
  }

  private pageHidden = () => {
    this.connected = false;
    this.unavailable();
  };

  private unavailable() {
    this.serial++;
    window.clearTimeout(this.timer);
    this.publish({ snapshot: null, busy: true, problem: UNAVAILABLE });
    // A failed handoff cannot be proof of a continued review. Report loss
    // once, including when retirement itself sends another invalidation.
    if (!this.reportedLoss) {
      this.reportedLoss = true;
      void this.transport.lost().catch(() => {});
    }
  }

  // Main alone can retire a chat. A hidden panel reports its actual chat
  // identity, whereas leaving the binding reports null.
  visibility(visible: boolean, identity: RunIdentity | null) {
    const last = this.owner;
    if (!last && !identity) return;
    if (
      last?.visible === visible &&
      (last.identity && identity ? sameRun(last.identity, identity) : last.identity === identity)
    )
      return;
    this.owner = { visible, identity };
    if (this.connected) this.move(this.owner);
  }

  // A committed departure or an unconfirmed ownership change ends this
  // broker generation. Returning to the same chat cannot resurrect it.
  retire() {
    this.visibilityState = 'retired';
    this.unavailable();
  }

  private retired() {
    return this.visibilityState === 'retired';
  }

  private move(owner: NonNullable<ApprovalSession['owner']>) {
    if (this.retired()) return;
    this.serial++;
    this.visibilityState = 'moving';
    this.publish({ busy: true });
    this.handoff = this.handoff.then(async () => {
      if (!this.connected || this.retired()) return;
      try {
        await this.transport.visibility(owner.visible, owner.identity);
      } catch {
        // Even a superseded update may be the only report of departure.
        this.retire();
        return;
      }
      if (!this.connected || this.retired() || this.owner !== owner) return;
      this.visibilityState = 'confirmed';
      // Do not queue a departure behind a slow snapshot.
      void this.refresh();
    });
  }

  refresh = async () => {
    if (!this.connected || this.visibilityState !== 'confirmed') return;
    const serial = ++this.serial;
    let snapshot: ApprovalSnapshot | null = null;
    try {
      snapshot = parseApprovalSnapshot(await this.transport.snapshot());
      if (serial !== this.serial) return;
      if (snapshot?.pending) {
        // Shape checks alone cannot detect a dropped row or an equal-length
        // substitution. Compare the actual display copy with the pending plan.
        const check = await this.transport.checkEvidence(snapshot.revision, snapshot.pending);
        if (check === 'stale') return; // superseded by a broker invalidation
        if (check !== 'current') snapshot = null;
      }
    } catch {
      snapshot = null;
    }
    if (serial !== this.serial || (snapshot && snapshot.revision < this.revision)) return;
    window.clearTimeout(this.timer);
    const deadline = snapshot?.pending?.deadline;
    if (!snapshot) {
      this.unavailable();
      return;
    }
    if (deadline && deadline <= Date.now()) {
      this.publish({ snapshot: null, busy: false, problem: UNAVAILABLE });
      return;
    }
    this.reportedLoss = false;
    const ids = new Set(snapshot.outcomes.map((item) => item.id));
    if (snapshot.pending) ids.add(snapshot.pending.id);
    for (const id of this.announced.keys()) if (!ids.has(id)) this.announced.delete(id);
    if (deadline) this.timer = window.setTimeout(this.refresh, deadline - Date.now());
    // An event and a receipt read can return the identical presentation.
    // Leave its live-region claim and any in-flight choice undisturbed.
    if (this.state.snapshot?.revision === snapshot.revision && !this.state.busy) return;
    this.revision = snapshot.revision;
    this.publish({ snapshot, busy: this.submitting === snapshot.revision, problem: '' });
  };

  async answer(expected: ApprovalSnapshot, choice: ApprovalReply['choice'] | 'revoke') {
    if (!this.connected || this.state.busy || expected !== this.state.snapshot) return;
    if (this.owner && !this.owner.visible) return;
    const { pending, revision, granted } = expected;
    if (choice === 'revoke' ? !granted : !pending || pending.deadline <= Date.now()) return;
    if (choice !== 'revoke' && pending && this.owner && !this.selected(pending.identity)) return;
    if (choice === 'grant' && !pending?.canGrant) return;
    this.submitting = revision;
    this.publish({ busy: true });
    try {
      if (choice === 'revoke') await this.transport.revoke(revision);
      else if (pending)
        await this.transport.decide({
          revision,
          id: pending.id,
          identity: pending.identity,
          choice,
        });
    } catch {
      // A lost acknowledgement is indistinguishable from a lost decision.
      // Ask only for the receipt. Never send a choice twice.
    }
    if (this.submitting === revision) this.submitting = undefined;
    await this.refresh();
    if (!this.connected || this.visibilityState !== 'confirmed') return;
    const current = this.state.snapshot;
    if (
      choice === 'revoke'
        ? !current || current.granted
        : !pending ||
          ![...(current?.history ?? []), ...(current?.outcomes ?? [])].some(
            (item) => item.id === pending.id && sameRun(item.identity, pending.identity)
          )
    ) {
      this.publish({ problem: UNKNOWN });
    }
  }
}

export const ApprovalContext = createContext<(Presentation & { session: ApprovalSession }) | null>(
  null
);

export function useFileApproval() {
  return useContext(ApprovalContext);
}

/** Only main owns rails and the status bar. No evidence is copied into chrome. */
export function useWaitingFileChat() {
  const approval = useFileApproval();
  const identity = approval?.snapshot?.pending?.identity;
  return identity && approval?.session.selected(identity) ? identity.conversationId : null;
}
