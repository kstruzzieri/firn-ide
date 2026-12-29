import type { ConversationIdentity, RunIdentity } from '../types/golem';

type Operation = 'create' | 'overwrite' | 'edit' | 'promote';

export interface ApprovalRequest {
  id: string;
  identity: RunIdentity;
  deadline: number;
  canGrant: boolean;
  heard?: boolean;
  evidence: {
    operation: Operation;
    path: string;
    detail: string;
    warning: string;
    diff: string;
    promotion?: {
      id: string;
      parent: string;
      createOnly: true;
      size: number;
      mode: string;
      hash: string;
      diffBytes: number;
    };
  };
}

export interface ApprovalOutcome {
  id: string;
  number: number;
  identity: RunIdentity;
  operation: Operation | '';
  outcome: 'allowed' | 'granted' | 'reused' | 'denied' | 'expired' | 'canceled' | 'unavailable';
  execution?: 'running' | 'completed' | 'failed' | 'indeterminate' | 'interrupted';
  heard?: AnnouncementKind[];
}

export interface ApprovalSnapshot {
  revision: number;
  pending?: ApprovalRequest;
  granted: boolean;
  grantIdentity?: RunIdentity;
  outcomes: ApprovalOutcome[];
  history?: ApprovalOutcome[];
}

export interface ApprovalReply {
  revision: number;
  id: string;
  identity: RunIdentity;
  choice: 'once' | 'deny' | 'grant' | 'cancel';
}

export type AnnouncementKind = 'request' | 'outcome' | NonNullable<ApprovalOutcome['execution']>;

/** Injected only in isolated hosts. No Wails binding or chat relay can install this. */
export interface ApprovalTransport {
  subscribe(onChange: () => void): () => void;
  snapshot(): Promise<unknown>;
  checkEvidence(
    revision: number,
    request: ApprovalRequest
  ): Promise<'current' | 'stale' | 'invalid'>;
  decide(reply: ApprovalReply): Promise<boolean>;
  revoke(revision: number): Promise<boolean>;
  visibility(visible: boolean, identity: RunIdentity | null): Promise<void>;
  lost(): Promise<void>;
  claim(id: string, kind: AnnouncementKind, revision: number): Promise<boolean>;
}

export function sameChat(a: ConversationIdentity, b: ConversationIdentity): boolean {
  return (
    a.repoEpoch === b.repoEpoch &&
    a.workspaceId === b.workspaceId &&
    a.conversationId === b.conversationId
  );
}

export const sameRun = (a: RunIdentity, b: RunIdentity) => sameChat(a, b) && a.runId === b.runId;

// GolemSurface cannot import types/golem at runtime. That module reaches Wails.
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const identifier = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 1024;

function validIdentity(value: unknown): value is RunIdentity {
  return (
    record(value) &&
    typeof value.repoEpoch === 'number' &&
    Number.isSafeInteger(value.repoEpoch) &&
    value.repoEpoch > 0 &&
    identifier(value.workspaceId) &&
    identifier(value.conversationId) &&
    identifier(value.runId)
  );
}

const operation = (value: unknown): value is Operation =>
  value === 'create' || value === 'overwrite' || value === 'edit' || value === 'promote';

const MAX_BYTES = 64 * 1024;

// Treat the pending selection as an indivisible set of facts. The quoted
// path uses literal slash separators. Go checks the original bytes and
// parent identity again before permitting the library to install them.
function validPromotion(p: unknown, path: string, detail: string, diff: string): boolean {
  if (!record(p) || Object.keys(p).length !== 7) return false;
  const slash = path.lastIndexOf('/');
  const parent = slash === -1 ? '"."' : path.slice(0, slash) + '"';
  return (
    p.createOnly === true &&
    p.parent === parent &&
    typeof p.id === 'string' &&
    /^scr-[a-f0-9]{32}$/.test(p.id) &&
    typeof p.mode === 'string' &&
    /^0[0-7]{3}$/.test(p.mode) &&
    typeof p.hash === 'string' &&
    /^[a-f0-9]{64}$/.test(p.hash) &&
    typeof p.size === 'number' &&
    Number.isSafeInteger(p.size) &&
    p.size >= 0 &&
    p.size <= MAX_BYTES &&
    detail.startsWith(`Result is ${p.size} ${p.size === 1 ? 'byte' : 'bytes'} (`) &&
    /\((?:ends with (?:CRLF|LF)|no final newline|empty file)\)\.$/.test(detail) &&
    p.diffBytes === diff.length
  );
}

// Hunk counts cover the complete change, including context on both sides.
// Go compares the exact copy again before the host enables the controls.
function validDiff(action: Operation, diff: string): boolean {
  const rows = diff.split('\n');
  if (action === 'create' || action === 'promote')
    return rows.every((row) => /^\+ "(?:[^"\\]|\\.)*"$/.test(row));

  let oldLeft = 0;
  let newLeft = 0;
  let oldEnd = 0;
  let newEnd = 0;
  let changed = false;
  for (const [index, row] of rows.entries()) {
    const header = /^@@ -(\d+),(\d+) \+(\d+),(\d+) @@$/.exec(row);
    if (header) {
      if (oldLeft || newLeft || (index && !changed)) return false;
      const [oldStart, removed, newStart, added] = header.slice(1).map(Number);
      if (oldStart > MAX_BYTES || newStart > MAX_BYTES || removed > 400 || added > 400)
        return false;
      const a = oldStart - Number(removed > 0);
      const b = newStart - Number(added > 0);
      if (a < oldEnd || a - oldEnd !== b - newEnd) return false;
      oldEnd = a + removed;
      newEnd = b + added;
      oldLeft = removed;
      newLeft = added;
      changed = false;
      continue;
    }
    if (!/^[ +-] "(?:[^"\\]|\\.)+"$/.test(row)) return false;
    if (row[0] !== '+') oldLeft--;
    if (row[0] !== '-') newLeft--;
    if (oldLeft < 0 || newLeft < 0) return false;
    if (row[0] !== ' ') changed = true;
  }
  return changed && !oldLeft && !newLeft;
}

function validRequest(value: unknown): value is ApprovalRequest {
  if (!record(value) || !identifier(value.id) || !validIdentity(value.identity)) return false;
  if (
    typeof value.canGrant !== 'boolean' ||
    (value.heard !== undefined && typeof value.heard !== 'boolean') ||
    typeof value.deadline !== 'number' ||
    !Number.isSafeInteger(value.deadline) ||
    value.deadline <= 0 ||
    value.deadline > Date.now() + 300000
  )
    return false;
  const evidence = value.evidence;
  if (!record(evidence)) return false;
  const { operation: action, path, detail, warning, diff } = evidence;
  if (!operation(action) || (action === 'promote' && value.canGrant)) return false;
  // Go supplies escaped, inert ASCII. Literal LF separates lines in only two fields.
  let lines = 0;
  for (const field of [action, path, detail, warning, diff]) {
    if (typeof field !== 'string' || field.length > MAX_BYTES || /[^\x20-\x7e\n]/.test(field))
      return false;
    if (field) lines += field.split('\n').length;
  }
  if (lines > 400 || typeof path !== 'string' || !/^"(?:[^"\\\n]|\\.)+"$/.test(path)) return false;
  if (typeof detail !== 'string' || !detail.trim() || detail.includes('\n')) return false;
  if (typeof diff !== 'string' || !diff.trim()) return false;
  if (action === 'promote') {
    if (
      Object.keys(evidence).length !== 6 ||
      !validPromotion(evidence.promotion, path, detail, diff)
    )
      return false;
  } else if (Object.keys(evidence).length !== 5) return false;
  if (!validDiff(action, diff)) return false;
  // JSON.stringify doesn't apply encoding/json's six-byte HTML escapes.
  return JSON.stringify(evidence).replace(/[<>&]/g, 'xxxxxx').length <= MAX_BYTES;
}

function validOutcome(value: unknown): value is ApprovalOutcome {
  if (!record(value) || !identifier(value.id) || !validIdentity(value.identity)) return false;
  const { outcome, execution, heard } = value;
  return (
    typeof value.number === 'number' &&
    Number.isSafeInteger(value.number) &&
    value.number > 0 &&
    (heard === undefined ||
      (Array.isArray(heard) &&
        heard.length <= 5 &&
        heard.every(
          (kind) =>
            kind === 'outcome' ||
            kind === 'running' ||
            kind === 'completed' ||
            kind === 'failed' ||
            kind === 'indeterminate' ||
            kind === 'interrupted'
        ))) &&
    (operation(value.operation) || (value.operation === '' && outcome === 'unavailable')) &&
    (outcome === 'allowed' ||
      outcome === 'granted' ||
      outcome === 'reused' ||
      outcome === 'denied' ||
      outcome === 'expired' ||
      outcome === 'canceled' ||
      outcome === 'unavailable') &&
    (execution === undefined ||
      execution === 'running' ||
      execution === 'completed' ||
      execution === 'failed' ||
      execution === 'indeterminate' ||
      execution === 'interrupted')
  );
}

export function parseApprovalSnapshot(value: unknown): ApprovalSnapshot | null {
  if (!record(value)) return null;
  const { revision, pending, granted, grantIdentity, outcomes, history = [] } = value;
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) return null;
  if (typeof granted !== 'boolean' || (granted && !validIdentity(grantIdentity))) return null;
  if (pending != null && !validRequest(pending)) return null;
  if (
    !Array.isArray(outcomes) ||
    !Array.isArray(history) ||
    outcomes.length + history.length > 32 ||
    !outcomes.every(validOutcome) ||
    !history.every(validOutcome)
  )
    return null;
  const all = [...history, ...outcomes];
  const ids = new Set(all.map((item) => item.id));
  if (ids.size !== all.length || (pending && ids.has(pending.id))) return null;
  if (new Set(all.map((item) => item.number)).size !== all.length) return null;
  return {
    revision,
    granted,
    ...(granted && validIdentity(grantIdentity) && { grantIdentity }),
    ...(pending && { pending }),
    outcomes,
    ...(history.length > 0 && { history }),
  };
}
