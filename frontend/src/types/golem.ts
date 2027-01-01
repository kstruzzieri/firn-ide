/**
 * Golem chat contract for the frontend (#226 Task B7).
 *
 * Everything crossing the Wails boundary arrives as `unknown`: the generated
 * `ai.*` classes are constructed from `any` and never validate, so they are
 * INPUTS to the validators below rather than trusted UI state. Nothing here
 * casts an untrusted value into a declared type.
 *
 * `ai.RelayedEvent` and `ai.RunStatusEvent` are deliberately absent from the
 * generated models — no bound method returns them, so Wails never emits their
 * TypeScript shapes. `GolemEvent` and `GolemRunStatusEvent` are hand-written
 * mirrors of `internal/ai.RelayedEvent` / `internal/ai.RunStatusEvent`.
 */

import { ai } from '../wails/bindings';
import { GOLEM_UNAVAILABLE } from '../golem/projection';
// Type-only, so the cycle with `types/golemWindow.ts` (which imports this
// module's validators at runtime) is erased rather than made circular.
import type { GolemWindowState } from './golemWindow';

export interface ConversationIdentity {
  repoEpoch: number;
  workspaceId: string;
  conversationId: string;
}

export interface RunIdentity extends ConversationIdentity {
  runId: string;
}

export interface ProviderDestination {
  provider: string;
  model: string;
  endpoint: string;
  classification: 'local' | 'remote';
  digest: string;
}

export interface GolemEvent {
  protocol: 1;
  threadId: string;
  runId: string;
  seq: number;
  type: string;
  payload: unknown;
  raw: string;
}

export interface GolemRunStatusEvent {
  identity: RunIdentity;
  state: 'failed' | 'canceled';
  message?: string;
}

export interface ConsentChallenge {
  id: string;
  identity: RunIdentity;
  destination: ProviderDestination;
  destinationDigest: string;
  expiresAt: number;
}

export interface ContextReceipt {
  included: number;
  bytes: number;
  excluded: number;
}

export interface TurnAdmissionBase {
  identity: RunIdentity;
  destination: ProviderDestination;
  context: ContextReceipt;
}

export type TurnAdmission =
  | (TurnAdmissionBase & { state: 'accepted'; consentChallenge?: never })
  | (TurnAdmissionBase & {
      state: 'needs_consent';
      consentChallenge: ConsentChallenge;
    });

export interface ActiveRunStatus {
  identity: RunIdentity;
  workspaceLabel: string;
  state: 'running' | 'canceling';
}

export interface GolemStatus {
  available: boolean;
  workspaceLabel: string;
  identity: ConversationIdentity;
  destination?: ProviderDestination;
  needsConsent: boolean;
  consentChallenge?: ConsentChallenge;
  activeRuns: ActiveRunStatus[];
  warnings?: string[];
  initError?: string;
}

export interface InspectPermissions {
  mode: 'inspect';
  workspace: string;
  tools: string[];
  runtime: string;
  network: string;
  readOnlyRoots: string[];
  verification: string;
}

export type PermissionState = InspectPermissions | 'loading' | 'unavailable';
const sandboxResults = [
  'seatbelt',
  'bwrap',
  'missing-bwrap',
  'namespace-check-failed',
  'seatbelt-failed',
  'bwrap-failed',
  'windows',
  'unsupported',
  'timed-out',
  'temp-unavailable',
  'unknown',
] as const;
export type SandboxResult = (typeof sandboxResults)[number];
export type SandboxState = SandboxResult | 'checking' | 'retrying';

export type RunPhase =
  | 'admitting'
  | 'needs-consent'
  | 'running'
  | 'canceling'
  | 'done'
  | 'failed'
  | 'canceled';

export interface TranscriptEntry {
  id: string;
  runId: string;
  kind: 'user' | 'assistant' | 'tool' | 'error';
  text: string;
  toolCallId?: string;
  toolName?: string;
  activity?: 'running' | 'done' | 'failed' | 'interrupted';
  raw?: GolemEvent;
}

export interface ModelPickerIntent {
  runId: string;
  mode: 'settings' | 'try';
}

export interface ModelPickerRequest extends ModelPickerIntent {
  destination?: Pick<ProviderDestination, 'provider' | 'model'>;
}

export interface RefusalFocus {
  runId: string;
  target: 'settings' | 'try' | 'retry';
}

export interface TurnDraft {
  message: string;
  contextRefs: string[];
}

export interface RunView {
  identity: RunIdentity;
  phase: RunPhase;
  lastSeq: number;
  unanswered?: boolean; // finished without assistant text, independent of Retry eligibility
  request?: TurnDraft; // absent when reconstructed only from backend Status
  userEntryId?: string;
  error?: string;
  /** The target the backend admitted this run for (#492): what its receipt names. */
  destination?: ProviderDestination;
  /** The model `run.finished` named, "provider/model"; owner-only, never projected. */
  model?: string;
}

export interface QueuedTurn extends TurnDraft {
  queueId: string;
  state: 'queued' | 'reopen-required';
  userEntryId?: string; // retained only when a consented prompt was already projected
}

export interface PendingConsentTurn {
  draft: TurnDraft;
  identity: RunIdentity;
  challenge: ConsentChallenge;
  userEntryId: string;
}

export interface RetryTurn {
  draft: TurnDraft;
  userEntryId: string;
}

export interface ConversationView {
  identity: ConversationIdentity;
  workspaceLabel: string;
  available: boolean;
  needsConsent: boolean;
  warnings: string[];
  initError: string | null;
  destination: ProviderDestination | null;
  rawEvents: GolemEvent[];
  transcript: TranscriptEntry[];
  runs: Record<string, RunView>;
  activeRunId: string | null;
  queuedTurns: QueuedTurn[];
  pendingConsentTurn: PendingConsentTurn | null;
  lastFailedTurn: RetryTurn | null;
  /**
   * The chat's name in the chat list (#684): its first question, cut at a word
   * near 80 characters. Null until a question is sent ("New chat").
   */
  title: string | null;
  /** When a question was last sent here, or the chat started, in ms: orders the list. */
  lastActivityAt: number;
  /** What was read out of this chat; absent until something was. */
  heard?: GolemHeard;
  /** The folder the chat's workspace is in, as the IDE names it; '' when unknown. */
  folderLabel: string;
  /**
   * That folder's repository key (a hash of its canonical path, never the
   * path); '' when unknown. Unlike the epoch it survives a reopen, so a chat
   * of the open folder is never taken for one of a closed folder.
   */
  repoKey: string;
}

/**
 * The Golem chat's colours (#684 board M): Quiet, the default, or Ink, the
 * darker ground. Colours only; type, shapes and layout are the same in both.
 */
export type GolemChatSurface = 'quiet' | 'ink';

export const GOLEM_CHAT_SURFACES: readonly GolemChatSurface[] = ['quiet', 'ink'];

export const isGolemChatSurface = (value: unknown): value is GolemChatSurface =>
  GOLEM_CHAT_SURFACES.includes(value as GolemChatSurface);

/**
 * The chat lines a screen reader has read out (#732), each by the id it had
 * then. Kept on the conversation, so either window knows what was heard.
 */
export type GolemHeardLine = 'outcome' | 'error' | 'approval' | 'working';
export type GolemHeard = Partial<Record<GolemHeardLine, string>>;

export interface GolemStoreState {
  permissions?: PermissionState;
  sandbox?: SandboxState;
  checkPermissions(retry: boolean, reopen?: boolean): void;
  conversations: Record<string, ConversationView>;
  runToConversation: Record<string, string>;
  selectedConversationId: string | null;
  hydratedIdentity: ConversationIdentity | null;
  bridgePhase: 'unbound' | 'binding' | 'ready' | 'error';
  bridgeError: string | null;
  lastActiveConversationId: string | null;
  activityRevision: number;
  lastFailureConversationId: string | null;
  failureRevision: number;
  /**
   * The app-global configuration tab (#263) and an optional chat link (#497).
   * The draft and any pending API-key value stay inside the mounted workspace.
   * Focus is meaningful only while the tab is open.
   */
  configTabOpen: boolean;
  configTabFocused: boolean;
  pickerRequest?: ModelPickerRequest;
  openConfigTab(): void;
  closeConfigTab(): void;
  setConfigTabFocused(focused: boolean): void;
  composerFocusRevision: number;
  /** A picker return targets the original refusal or Retry instead of the composer. */
  refusalFocus?: RefusalFocus;
  requestComposerFocus(refusalFocus?: RefusalFocus): void;
  /**
   * The undocked-window lifecycle (#271 spec §5), as Go last published it.
   *
   * These three are app-scoped: a repository unbind, rebind or status
   * hydration must leave them exactly as they were, because the satellite
   * window outlives every one of those. Only `golem/windowRelay.ts` writes
   * them, and only from an authoritative Go snapshot.
   */
  windowState: GolemWindowState;
  /**
   * The docked host's interaction barrier. True from the moment an undock is
   * requested until the authoritative transition settles it, so the text a
   * user is typing can never be edited while ownership is uncertain.
   * Deliberately not derived from `windowState.phase` alone: the barrier goes
   * up synchronously, before Go has said anything.
   */
  hostFrozen: boolean;
  /**
   * The last window failure the user has not been shown past, or null.
   * Distinct from `bridgeError`: a window that would not open must not make a
   * working docked AI look broken.
   */
  windowError: string | null;
  /**
   * App-wide like the window lifecycle above, and saved beside the editor
   * theme: never per workspace, so no binding change touches it. It lives
   * here rather than in the IDE store because the projection carries it to
   * the undocked window, which cannot read the IDE store.
   */
  chatSurface: GolemChatSurface;
  setChatSurface(surface: GolemChatSurface): void;
  /**
   * The open folder's name, as the IDE names it, stamped when the bridge starts
   * binding it; '' while none is open. Chats take it as their `folderLabel`.
   */
  folderLabel: string;
  /** The open folder's repository key, set with `folderLabel`; '' while none is open. */
  repoKey: string;
  /**
   * The chat last open in each workspace, keyed by the workspace's first chat
   * ID (#684): a workspace reopens on it.
   */
  lastChatByWorkspace: Record<string, string>;
  setWindowState(state: GolemWindowState): void;
  setHostFrozen(frozen: boolean): void;
  setWindowError(error: string | null): void;
  hydrateStatus(status: GolemStatus): void;
  invalidateBinding(): void;
  ingestEvent(value: unknown): void;
  ingestRunStatus(value: unknown): void;
  /**
   * Local admission (#271 spec §5.2). Each of these answers for the state
   * transition it just made or refused, synchronously, before the provider has
   * said anything: the visible host needs a definitive yes/no *now* to decide
   * whether to drop the text the user typed. Provider completion and failure
   * keep landing through the transcript, `lastFailedTurn` and the run phases,
   * exactly as before — a rejected provider promise is not a refusal, because
   * admission already took ownership of that prompt.
   *
   * `newChat` starts another chat in the workspace of the one named and opens
   * it, keeping the one it leaves (#684).
   */
  selectConversation(conversationId: string): GolemActionResult;
  /** Records what the window showing this chat has read out (#732). */
  markHeard(conversationId: string, heard: GolemHeard): GolemActionResult;
  newChat(conversationId: string): GolemActionResult;
  submitTurn(conversationId: string, text: string): GolemActionResult;
  allowAndSend(conversationId: string, runId: string, challengeId: string): GolemActionResult;
  retryLastFailed(conversationId: string): GolemActionResult;
  updateQueuedTurn(conversationId: string, queueId: string, message: string): GolemActionResult;
  removeQueuedTurn(conversationId: string, queueId: string): GolemActionResult;
  cancelRun(runId: string): GolemActionResult;
}

/**
 * The outcome of admitting one user intent against the executing owner
 * (#271 spec §5.2). `ok: false` is a *definitive* refusal the host may act
 * on — it never encodes "not yet known": an uncertain relay timeout keeps the
 * action pending instead. `reason` is already bounded by the producer.
 */
export interface GolemActionResult {
  ok: boolean;
  reason?: string;
}

// ── Wails inputs ──────────────────────────────────────────────────────────────
// v3 constructors Object.assign their entire source object rather than
// copying field by field, so passing a caller-supplied object straight
// through (spread, or a variable handed to the constructor whole) ships
// anything extra it carries -- a QueuedTurn's `queueId`/`state` riding along
// on a TurnDraft, for example. Every builder below is enumerated field by
// field from the declared shape of its input type, so nothing beyond those
// fields ever reaches the wire. TypeScript types are not a runtime guard for
// this: excess-property checks only fire on object literals passed inline,
// never on a caller's variable, which is exactly how a QueuedTurn reaches
// toTurnRequest. The Go side is not a backstop either -- ai.TurnRequest,
// ai.StatusRequest, and ai.RunIdentity decode with plain json.Unmarshal, with
// none of settings_apply.go/consent.go's strictUnmarshal rejecting unknown
// fields. This file is the only enforcement point on the request side of the
// boundary.

export const toStatusRequest = (identity: ConversationIdentity) =>
  new ai.StatusRequest({
    repoEpoch: identity.repoEpoch,
    workspaceId: identity.workspaceId,
  });

export const toTurnRequest = (identity: RunIdentity, draft: TurnDraft, consentChallengeId = '') =>
  new ai.TurnRequest({
    identity: new ai.RunIdentity({
      repoEpoch: identity.repoEpoch,
      workspaceId: identity.workspaceId,
      conversationId: identity.conversationId,
      runId: identity.runId,
    }),
    message: draft.message,
    contextRefs: draft.contextRefs,
    consentChallengeId,
  });

export const toCancelRequest = (identity: RunIdentity) =>
  new ai.RunIdentity({
    repoEpoch: identity.repoEpoch,
    workspaceId: identity.workspaceId,
    conversationId: identity.conversationId,
    runId: identity.runId,
  });

export const toConversationIdentity = (identity: ConversationIdentity) =>
  new ai.ConversationIdentity({
    repoEpoch: identity.repoEpoch,
    workspaceId: identity.workspaceId,
    conversationId: identity.conversationId,
  });

// ── Boundary validators ───────────────────────────────────────────────────────

/**
 * The single error the request/response boundary raises. The message is fixed
 * so a malformed payload — which may embed provider or filesystem text — can
 * never reach the UI through the error path.
 */
export class GolemContractError extends Error {
  constructor() {
    super('Golem returned an unexpected response.');
    this.name = 'GolemContractError';
  }
}

export const contractError = (): never => {
  throw new GolemContractError();
};

const MAX_ERROR_CHARS = 200;

/**
 * Shown whenever a failure carries no usable message of its own. Defined in
 * `golem/projection` — the bindings-free half — because the satellite's chat
 * surface needs it and must never reach this module; re-exported here so the
 * store and the validators keep their single import surface.
 */
export { GOLEM_UNAVAILABLE };

/**
 * Clamps any rejection value to a short, displayable string. The backend
 * already sanitizes its own errors; this only bounds length and shape so a
 * hostile or oversized rejection cannot become the UI.
 */
export function boundedGolemMessage(value: unknown): string {
  const raw = typeof value === 'string' ? value : value instanceof Error ? value.message : '';
  const text = raw.trim() || GOLEM_UNAVAILABLE;
  return text.length > MAX_ERROR_CHARS ? `${text.slice(0, MAX_ERROR_CHARS - 1)}…` : text;
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isString = (value: unknown): value is string => typeof value === 'string';

const isNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);

/** Absent means absent: `undefined` and `null` are the same missing optional. */
const isAbsent = (value: unknown): boolean => value === undefined || value === null;

export function readConversationIdentity(value: unknown): ConversationIdentity | null {
  if (!isRecord(value)) return null;
  if (!isNumber(value.repoEpoch) || !isString(value.workspaceId) || !isString(value.conversationId))
    return null;
  return {
    repoEpoch: value.repoEpoch,
    workspaceId: value.workspaceId,
    conversationId: value.conversationId,
  };
}

export function readRunIdentity(value: unknown): RunIdentity | null {
  const base = readConversationIdentity(value);
  if (!base || !isRecord(value)) return null;
  if (!isString(value.runId) || value.runId === '') return null;
  return { ...base, runId: value.runId };
}

export function readDestination(value: unknown): ProviderDestination | null {
  if (!isRecord(value)) return null;
  const { provider, model, endpoint, classification, digest } = value;
  if (!isString(provider) || !isString(model) || !isString(endpoint) || !isString(digest))
    return null;
  if (classification !== 'local' && classification !== 'remote') return null;
  return { provider, model, endpoint, classification, digest };
}

function readContextReceipt(value: unknown): ContextReceipt | null {
  if (!isRecord(value)) return null;
  if (!isNumber(value.included) || !isNumber(value.bytes) || !isNumber(value.excluded)) return null;
  return { included: value.included, bytes: value.bytes, excluded: value.excluded };
}

export function readConsentChallenge(value: unknown): ConsentChallenge | null {
  if (!isRecord(value)) return null;
  if (!isString(value.id) || value.id === '') return null;
  if (!isString(value.destinationDigest) || !isNumber(value.expiresAt)) return null;
  const challengeIdentity = readRunIdentity(value.identity);
  const destination = readDestination(value.destination);
  if (!challengeIdentity || !destination) return null;
  return {
    id: value.id,
    identity: challengeIdentity,
    destination,
    destinationDigest: value.destinationDigest,
    expiresAt: value.expiresAt,
  };
}

function readActiveRun(value: unknown): ActiveRunStatus | null {
  if (!isRecord(value)) return null;
  const activeIdentity = readRunIdentity(value.identity);
  if (!activeIdentity || !isString(value.workspaceLabel)) return null;
  if (value.state !== 'running' && value.state !== 'canceling') return null;
  return { identity: activeIdentity, workspaceLabel: value.workspaceLabel, state: value.state };
}

const sameRunIdentity = (a: RunIdentity, b: RunIdentity): boolean =>
  a.repoEpoch === b.repoEpoch &&
  a.workspaceId === b.workspaceId &&
  a.conversationId === b.conversationId &&
  a.runId === b.runId;

const sameDestination = (a: ProviderDestination, b: ProviderDestination): boolean =>
  a.provider === b.provider &&
  a.model === b.model &&
  a.endpoint === b.endpoint &&
  a.classification === b.classification &&
  a.digest === b.digest;

export function parseSandboxResult(value: unknown): SandboxResult {
  return sandboxResults.find((code) => code === value) ?? contractError();
}

// Both the Wails read and the detached window cross an untyped boundary.
// Reject broken snapshots as a whole. Missing fields never mean "n/a" or none.
// The list bound only keeps a broken payload small. The backend owns which
// tools and roots exist, so it is far above any policy's real size.
const MAX_PERMISSION_ITEMS = 64;
export function parseInspectPermissions(value: unknown): InspectPermissions {
  const path = (s: unknown): s is string =>
    isString(s) && s.length > 0 && s.length <= 1024 && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(s);
  const word = (s: unknown): s is string => isString(s) && /^[a-z0-9_/-]{1,48}$/.test(s);
  if (
    !isRecord(value) ||
    value.mode !== 'inspect' ||
    !path(value.workspace) ||
    !word(value.runtime) ||
    !word(value.network) ||
    !word(value.verification) ||
    !Array.isArray(value.tools) ||
    value.tools.length > MAX_PERMISSION_ITEMS ||
    !value.tools.every(word) ||
    !Array.isArray(value.readOnlyRoots) ||
    value.readOnlyRoots.length > MAX_PERMISSION_ITEMS ||
    !value.readOnlyRoots.every(path)
  )
    return contractError();
  return {
    mode: value.mode,
    workspace: value.workspace,
    tools: [...value.tools],
    runtime: value.runtime,
    network: value.network,
    verification: value.verification,
    readOnlyRoots: [...value.readOnlyRoots],
  };
}

export function parseGolemStatus(value: unknown): GolemStatus {
  if (!isRecord(value)) return contractError();
  if (typeof value.available !== 'boolean' || typeof value.needsConsent !== 'boolean')
    return contractError();
  if (!isString(value.workspaceLabel)) return contractError();

  const statusIdentity = readConversationIdentity(value.identity);
  if (!statusIdentity) return contractError();

  if (!Array.isArray(value.activeRuns)) return contractError();
  const activeRuns: ActiveRunStatus[] = [];
  for (const entry of value.activeRuns) {
    const run = readActiveRun(entry);
    if (!run) return contractError();
    activeRuns.push(run);
  }

  const status: GolemStatus = {
    available: value.available,
    workspaceLabel: value.workspaceLabel,
    identity: statusIdentity,
    needsConsent: value.needsConsent,
    activeRuns,
  };

  if (!isAbsent(value.destination)) {
    const destination = readDestination(value.destination);
    if (!destination) return contractError();
    status.destination = destination;
  }
  if (!isAbsent(value.consentChallenge)) {
    const challenge = readConsentChallenge(value.consentChallenge);
    if (!challenge) return contractError();
    status.consentChallenge = challenge;
  }
  if (!isAbsent(value.warnings)) {
    if (!Array.isArray(value.warnings) || !value.warnings.every(isString)) return contractError();
    status.warnings = [...value.warnings];
  }
  if (!isAbsent(value.initError)) {
    if (!isString(value.initError)) return contractError();
    status.initError = value.initError;
  }
  return status;
}

export function parseTurnAdmission(value: unknown): TurnAdmission {
  if (!isRecord(value)) return contractError();
  const admissionIdentity = readRunIdentity(value.identity);
  const destination = readDestination(value.destination);
  const context = readContextReceipt(value.context);
  if (!admissionIdentity || !destination || !context) return contractError();

  if (value.state === 'accepted') {
    // An accepted admission that still carries a challenge is a contract break,
    // not a challenge to honour.
    if (!isAbsent(value.consentChallenge)) return contractError();
    return { state: 'accepted', identity: admissionIdentity, destination, context };
  }

  if (value.state !== 'needs_consent') return contractError();
  const challenge = readConsentChallenge(value.consentChallenge);
  if (!challenge) return contractError();
  if (!sameRunIdentity(challenge.identity, admissionIdentity)) return contractError();
  if (!sameDestination(challenge.destination, destination)) return contractError();
  if (challenge.destinationDigest !== destination.digest) return contractError();

  return {
    state: 'needs_consent',
    identity: admissionIdentity,
    destination,
    context,
    consentChallenge: challenge,
  };
}

/** Streamed events are advisory: a malformed one is dropped, never surfaced. */
export function parseGolemEvent(value: unknown): GolemEvent | null {
  if (!isRecord(value)) return null;
  if (value.protocol !== 1) return null;
  if (!isString(value.threadId) || value.threadId === '') return null;
  if (!isString(value.runId) || value.runId === '') return null;
  if (!isNumber(value.seq) || value.seq < 0) return null;
  if (!isString(value.type) || value.type === '') return null;
  if (!isString(value.raw)) return null;
  return {
    protocol: 1,
    threadId: value.threadId,
    runId: value.runId,
    seq: value.seq,
    type: value.type,
    payload: value.payload,
    raw: value.raw,
  };
}

export function parseRunStatus(value: unknown): GolemRunStatusEvent | null {
  if (!isRecord(value)) return null;
  const statusIdentity = readRunIdentity(value.identity);
  if (!statusIdentity) return null;
  if (value.state !== 'failed' && value.state !== 'canceled') return null;
  if (!isAbsent(value.message) && !isString(value.message)) return null;
  const event: GolemRunStatusEvent = { identity: statusIdentity, state: value.state };
  if (isString(value.message)) event.message = value.message;
  return event;
}

// ── Settings projection (#263 Phase 1) ───────────────────────────────────────
// Read-only. EVERY enum below is a CLOSED set — including capability names and
// diagnostic codes — and unknown KEYS are contract breaks too: every reader
// rejects them (hasOnlyKeys), mirroring the Go corpus harness's
// DisallowUnknownFields, so the validators are strict in both directions.
// That is deliberate: the producer and this validator ship from the same repo
// in lockstep, so an unknown key or value is contract drift, not forward
// compatibility. Phase 2 grows the sets on both sides of the boundary in the
// same change. Limits mirror internal/ai/settings.go and are exercised by the
// shared corpus in internal/ai/testdata/settings_contract/.

export type SettingsState = 'missing' | 'invalid' | 'limited' | 'ready';
export type SettingsSourceOrigin = 'none' | 'env' | 'working_directory' | 'user_config' | 'legacy';
export type ProviderClassification = 'local' | 'remote' | 'unknown';
export type CredentialState =
  | 'none'
  | 'available'
  | 'reference_unavailable'
  | 'store_unavailable'
  | 'store_locked'
  | 'store_skipped'
  /** #435: source `none`; Firn has not looked up this provider's stored key yet. */
  | 'store_unchecked';
export type CredentialSource = 'none' | 'store' | 'file' | 'env';
export type CredentialStoreBackend = 'keychain' | 'credential_manager' | 'secret_service' | 'none';
/** #435: `unchecked` — Firn has not checked the store yet. */
export type CredentialStoreState = 'available' | 'unavailable' | 'locked' | 'unchecked';
export interface CredentialStoreProjection {
  backend: CredentialStoreBackend;
  state: CredentialStoreState;
}
export type DiagnosticSubjectKind = '' | 'role' | 'model' | 'provider' | 'use_case';
export type SettingsDiagnosticCode =
  | 'config_missing'
  | 'json_invalid'
  | 'config_invalid'
  | 'agent_role_missing'
  | 'agent_capabilities_insufficient'
  | 'agent_capabilities_unverified'
  | 'provider_endpoint_unsupported'
  | 'projection_limited'
  | 'duplicate_keys'
  | 'provider_required'
  | 'provider_name_invalid'
  | 'provider_endpoint_invalid'
  | 'provider_format_invalid'
  | 'slot_policy_invalid'
  | 'model_invalid'
  | 'think_invalid'
  | 'provider_not_found'
  | 'defaults_invalid'
  | 'key_reference_malformed'
  | 'key_reference_unavailable'
  | 'key_reference_refused'
  | 'selector_conflict'
  | 'identifier_not_editable'
  // Write/action codes: produced by the apply pipeline, never by a load.
  | 'invalid_argument'
  | 'role_not_found'
  | 'provider_exists'
  | 'provider_in_use'
  | 'eligibility_ineligible'
  | 'eligibility_unknown'
  | 'key_value_invalid'
  | 'profile_source_unavailable'
  | 'consent_store_failed'
  | 'config_save_failed'
  | 'key_store_limit'
  | 'key_destination_changed'
  | 'key_working_directory_refused'
  | 'credential_store_failed'
  | 'key_migration_conflict';
export type CapabilityName =
  | 'chat'
  | 'generate'
  | 'stream'
  | 'embed'
  | 'tool_call'
  | 'thinking'
  | 'insert';

export type ModelType = 'dense' | 'moe' | 'embedding';
export type ThinkMode = '' | 'none' | 'always' | 'toggle' | 'auto';
export type APIFormat = 'ollama' | 'openai-compat';

export interface RouteProjection {
  useCase: string;
  role: string;
}

/** An Apply request's capability facts for a route's model (two masks). */
export interface CapabilityFacts {
  caps: CapabilityName[];
  knownCaps: CapabilityName[];
}

/** [#459] Closed vocabularies of go-llm's capability evidence, as Firn projects them. */
export const EVIDENCE_STATES = ['yes', 'no', 'inconclusive', 'unknown'] as const;
export const EVIDENCE_ANSWER_STATES = ['yes', 'no', 'inconclusive'] as const;
export const EVIDENCE_SOURCES = [
  'explicit',
  'probe',
  'observed',
  'provider',
  'catalog',
  'type',
  'history',
  'none',
] as const;
export const EVIDENCE_IDENTITIES = ['content-digest', 'name-only'] as const;
export const EVIDENCE_ADAPTERS = ['ollama', 'openai-compat'] as const;
export const EVIDENCE_DETAILS = [
  'tool_called',
  'tool_ignored',
  'tool_not_called',
  'request_rejected',
  'cut_off',
  'tool_call_invalid',
  'check_failed',
  'run_refused',
  'other',
] as const;
export const EVIDENCE_PROBE_METHODS = ['chat-stream-tools', 'chat-stream', 'ollama-show'] as const;
export const ACCESS_STATES = ['answered', 'refused'] as const;
export const CAPABILITY_STORE_STATUSES = ['file', 'memory-only', 'disabled', 'unreadable'] as const;
/** Bound on a projected listing's model names. */
export const MAX_LISTING_MODELS = 500;

export type EvidenceState = (typeof EVIDENCE_STATES)[number];
export type EvidenceAnswerState = (typeof EVIDENCE_ANSWER_STATES)[number];
export type EvidenceSource = (typeof EVIDENCE_SOURCES)[number];
export type EvidenceIdentity = (typeof EVIDENCE_IDENTITIES)[number];
export type EvidenceAdapter = (typeof EVIDENCE_ADAPTERS)[number];
export type EvidenceDetail = (typeof EVIDENCE_DETAILS)[number];
export type AccessState = (typeof ACCESS_STATES)[number];
export type CapabilityStoreStatus = (typeof CAPABILITY_STORE_STATUSES)[number];

/** A stored answer or attempt shown beside a fact's winner. */
export interface EvidenceAnswer {
  requestedTokens?: number;
  state: EvidenceAnswerState;
  method?: string;
  detail?: EvidenceDetail;
  at?: string;
  unsaved?: boolean;
}

/** A problem seen with the capability in use; never changes the state. */
export interface EvidenceFlag {
  cause: EvidenceDetail;
  at?: string;
  status?: 400 | 422;
  unsaved?: boolean;
}

/** An answer stored through the other API at the same endpoint; never counts. */
export interface EvidenceOtherAdapter {
  adapter: EvidenceAdapter;
  state: EvidenceAnswerState;
  method?: string;
  at?: string;
  unsaved?: boolean;
}

/** The legacy tool_call verdict, filed under a provider name; never counts. */
export interface EvidenceHistory {
  provider: string;
  state: EvidenceAnswerState;
  at?: string;
}

/** [#459] Where one capability's answer comes from. Times are RFC 3339, UTC. */
export interface CapabilityEvidence {
  requestedTokens?: number;
  capability: CapabilityName;
  state: EvidenceState;
  source: EvidenceSource;
  method?: string;
  detail?: EvidenceDetail;
  identity?: EvidenceIdentity;
  checkedAt?: string;
  freshUntil?: string;
  expiresAt?: string;
  stale?: boolean;
  unsaved?: boolean;
  lastCheck?: EvidenceAnswer;
  lastAttempt?: EvidenceAnswer;
  flag?: EvidenceFlag;
  otherAdapter?: EvidenceOtherAdapter;
  history?: EvidenceHistory;
}

/**
 * [#459] What go-llm's evidence says about a model: `caps` the saved yes
 * answers, `knownCaps` the saved yes and no answers, `evidence` one entry per
 * canonical capability, in canonical order.
 */
export interface ModelCapabilityFacts {
  caps: CapabilityName[];
  knownCaps: CapabilityName[];
  evidence: CapabilityEvidence[];
}

/** [#459] The newest access answer for a model under the provider's current key. */
export interface ModelAccess {
  state: AccessState;
  at?: string;
  status?: number;
}

/**
 * [#459] A provider's model listing for its current key: `total` models
 * listed, of which `models` holds at most MAX_LISTING_MODELS that read as a
 * model identifier.
 */
export interface ProviderListing {
  choices?: ModelChoice[];
  listedAt?: string;
  models: string[];
  total: number;
  /** Names withheld by validation, independent of paging. */
  truncated: number;
  next?: string;
}

const LISTING_STATES = [
  'ready',
  'no_list',
  'key_unavailable',
  'store_unavailable',
  'invalid_target',
] as const;
export type ListingState = (typeof LISTING_STATES)[number];

export const LISTING_FAILURE_REASONS = {
  listing_unsupported: 'This provider does not list its models. Add one by its exact name.',
  auth_failed: 'the provider refused access',
  rate_limited: 'the provider is rate limiting requests',
  rejected: 'the provider rejected the request',
  timeout: 'the request timed out',
  unreachable: 'the provider could not be reached',
  server_error: 'the provider reported a server error',
  malformed_response: 'the provider returned an unreadable list',
  save_failed: 'the new list could not be saved',
  no_result: 'no usable result',
} as const;
export type ListingFailure = keyof typeof LISTING_FAILURE_REASONS;

export interface ModelChoice {
  model: string;
  capabilityFacts: ModelCapabilityFacts;
  access?: ModelAccess;
}

export interface ModelProjection {
  role: string;
  modelName: string;
  provider: string;
  type: ModelType;
  description?: string;
  parameters?: string;
  contextWindow?: number;
  dimensions?: number;
  effectiveCapabilities: CapabilityName[];
  capabilityFacts: ModelCapabilityFacts;
  /**
   * [#459] Present when the selector holds an explicit list: the saved yes
   * and yes-or-no answers go-llm gives once no role on it holds one, so a
   * draft that takes the list away is judged as Apply will judge it.
   */
  unlistedFacts?: CapabilityFacts;
  /** [#459] Access for the provider's current key; absent when none or not held. */
  access?: ModelAccess;
  exposedCapabilities: CapabilityName[];
  /**
   * This role's own EXPLICIT capability override (#335); absent for a role
   * that derives its set from its type, even on a selector another role
   * overrides — `exposedCapabilities` shows the folded override either way.
   * Per role, like `thinkMode`, because the editor's pre-check needs to know
   * which siblings OWN the lock. Equals `exposedCapabilities` whenever present.
   */
  capabilityOverride?: CapabilityName[];
  thinkMode: ThinkMode;
  routedUseCases: string[];
  /**
   * The role's own authored fallback chain, in order; absent when it has none
   * (#311: how a use case reaches a model it never routes to directly).
   */
  fallbacks?: string[];
  /** Sorted direct parents, including roles with no routes. */
  fallbackFor?: string[];
  /** Existence facts only — a retarget drops these, the values never cross. */
  hasThinkTags: boolean;
  hasSlots: boolean;
  /**
   * [#480] Existence facts too: go-llm clears both, without asking, when the
   * role moves to another provider or model, and keeps both otherwise.
   */
  hasPrice: boolean;
  hasQualityCtxCeiling: boolean;
  removable: boolean;
}

export interface ProviderProjection {
  name: string;
  endpoint: string;
  classification: ProviderClassification;
  apiFormat: APIFormat;
  credentialState: CredentialState;
  credentialSource: CredentialSource;
  keyMigratable: boolean;
  /** [#459] The current key's listing; absent when none or the key is not held. */
  listing?: ProviderListing;
  named?: ProviderListing;
  listingState?: ListingState;
  listingFailure?: ListingFailure;
}

export interface SettingsDiagnostic {
  code: SettingsDiagnosticCode;
  subjectKind: DiagnosticSubjectKind;
  subjectName: string;
  blocking: boolean;
}

export interface SettingsProjection {
  state: SettingsState;
  sourceOrigin: SettingsSourceOrigin;
  revision?: string;
  readOnly: boolean;
  editable: boolean;
  credentialStore?: CredentialStoreProjection;
  /** [#459] What backs go-llm's capability store; absent when none was read. */
  capabilityStore?: CapabilityStoreStatus;
  routes: RouteProjection[];
  models: ModelProjection[];
  providers: ProviderProjection[];
  diagnostics: SettingsDiagnostic[];
}

export interface SettingsReloadResult {
  busy: boolean;
  projection: SettingsProjection;
}

// The primitives below are exported for golemConfig.ts, the sibling validator
// that owns the WRITE transport. They stay internal to the frontend contract
// layer: one definition of each bound, rune class, and ordering rule, shared
// by both validators so the read and write sides cannot drift apart.
export const MAX_PROJECTION_ENTRIES = 256;
// All string limits are UTF-8 BYTE counts, matching internal/ai/settings.go
// (Go len()). Measured here with TextEncoder — never String.length, whose
// UTF-16 code units disagree with Go on non-ASCII input.
const MAX_IDENTIFIER_BYTES = 256;
export const MAX_ENDPOINT_BYTES = 1024;
/** §5.6 profile description bound — its own constant, never the endpoint's. */
export const MAX_PROFILE_DESCRIPTION_BYTES = 1024;
/** The model note's bound (internal/ai maxModelDescriptionLen), UTF-8 bytes. */
export const MAX_MODEL_DESCRIPTION_BYTES = 1024;
// Worst case the backend can emit: one endpoint diagnostic per provider plus
// one agent diagnostic (see internal/ai/settings.go maxProjectionDiagnostics).
export const MAX_DIAGNOSTICS = MAX_PROJECTION_ENTRIES + 1;

const utf8Encoder = new TextEncoder();
export const utf8Length = (value: string): number => utf8Encoder.encode(value).length;

const SETTINGS_STATES: readonly SettingsState[] = ['missing', 'invalid', 'limited', 'ready'];
const SOURCE_ORIGINS: readonly SettingsSourceOrigin[] = [
  'none',
  'env',
  'working_directory',
  'user_config',
  'legacy',
];
const CLASSIFICATIONS: readonly ProviderClassification[] = ['local', 'remote', 'unknown'];
const CREDENTIAL_STATES: readonly CredentialState[] = [
  'none',
  'available',
  'reference_unavailable',
  'store_unavailable',
  'store_locked',
  'store_skipped',
  'store_unchecked',
];
const CREDENTIAL_SOURCES: readonly CredentialSource[] = ['none', 'store', 'file', 'env'];
const CREDENTIAL_STORE_BACKENDS: readonly CredentialStoreBackend[] = [
  'keychain',
  'credential_manager',
  'secret_service',
  'none',
];
const CREDENTIAL_STORE_STATES: readonly CredentialStoreState[] = [
  'available',
  'unavailable',
  'locked',
  'unchecked',
];
const SUBJECT_KINDS: readonly DiagnosticSubjectKind[] = [
  '',
  'role',
  'model',
  'provider',
  'use_case',
];
const DIAGNOSTIC_CODES: readonly SettingsDiagnosticCode[] = [
  'config_missing',
  'json_invalid',
  'config_invalid',
  'agent_role_missing',
  'agent_capabilities_insufficient',
  'agent_capabilities_unverified',
  'provider_endpoint_unsupported',
  'projection_limited',
  'duplicate_keys',
  'provider_required',
  'provider_name_invalid',
  'provider_endpoint_invalid',
  'provider_format_invalid',
  'slot_policy_invalid',
  'model_invalid',
  'think_invalid',
  'provider_not_found',
  'defaults_invalid',
  'key_reference_malformed',
  'key_reference_unavailable',
  'key_reference_refused',
  'selector_conflict',
  'identifier_not_editable',
  'invalid_argument',
  'role_not_found',
  'provider_exists',
  'provider_in_use',
  'eligibility_ineligible',
  'eligibility_unknown',
  'key_value_invalid',
  'profile_source_unavailable',
  'consent_store_failed',
  'config_save_failed',
  'key_store_limit',
  'key_destination_changed',
  'key_working_directory_refused',
  'credential_store_failed',
  'key_migration_conflict',
];
export const CAPABILITY_NAMES: readonly CapabilityName[] = [
  'chat',
  'generate',
  'stream',
  'embed',
  'tool_call',
  'thinking',
  'insert',
];

export const isBoundedString = (value: unknown, maxBytes: number): value is string =>
  isString(value) && utf8Length(value) <= maxBytes;

// Presence in the settings/apply contract documents means "own key holding a
// DEFINED value", and both helpers below apply that rule -- deliberately not
// the policy isAbsent states higher in this file for the run/status documents
// (`undefined` and `null` alike missing): there a null optional is nothing,
// here a null is a real value the strict-both-ways mirror must still see.
//
// Wails v3 hands every binding result back as a generated class instance --
// every result EXCEPT the nine Golem calls src/wails/bindings.ts reads raw
// through the runtime's Call.ByID, which is how the documents these validators
// govern reach them today. tsconfig sets useDefineForClassFields, so on a
// generated instance each declared optional member ("revision"?: string)
// becomes an own property valued `undefined` -- whether or not the wire carried
// it. JSON cannot represent `undefined`, so an own key valued `undefined` can
// only come from the class shape and never from the producer; ignoring those
// keys restores the exact wire semantics the v2 plain objects had. The rule is
// retained rather than dropped with the raw routing: it keeps the helpers
// correct for any generated instance that ever reaches them, and it is a no-op
// on the raw wire path precisely because JSON cannot carry `undefined`.
//
// Strictness is untouched: a key carrying any real value -- null included --
// still counts as present, so hasOnlyKeys still rejects genuine unknown keys,
// a strict-both-ways mirror of the Go corpus harness's DisallowUnknownFields
// (see the section comment).
export const hasPresentKey = (value: Record<string, unknown>, key: string): boolean =>
  Object.hasOwn(value, key) && value[key] !== undefined;

export const hasOnlyKeys = (value: Record<string, unknown>, allowed: readonly string[]): boolean =>
  Object.keys(value).every((key) => value[key] === undefined || allowed.includes(key));

export const MODEL_TYPES: readonly ModelType[] = ['dense', 'moe', 'embedding'];
export const THINK_MODES: readonly ThinkMode[] = ['', 'none', 'always', 'toggle', 'auto'];
export const API_FORMATS: readonly APIFormat[] = ['ollama', 'openai-compat'];
export const REVISION = /^[0-9a-f]{64}$/;
const MAX_MODEL_NUMBER = 2147483647;
// Identifier spoofing guard: every Unicode Cc (control) and Cf (format) rune
// -- including bidi overrides/isolates and zero-widths that can reorder or
// hide characters. Unicode property escapes close the full Cc/Cf category
// that an explicit enumerated range table cannot express; this MUST stay
// identical to contractIdentifier's rune check in internal/ai/settings_test.go,
// or a corpus fixture with an exotic Cf rune could split verdicts between the
// two oracles. The Go builder scrubs the same categories to U+FFFD, which is
// safe: producer stricter than contract.
export const FORBIDDEN_IDENTIFIER_RUNES = /[\p{Cc}\p{Cf}]/u;
/**
 * The identifier scrub for prose, with one rune kept: ZERO WIDTH JOINER
 * (U+200D) controls emoji composition and script shaping and is not a bidi
 * control, and a note is display prose, never an identifier. Deliberately
 * that one rune (ZWNJ and the emoji TAG characters stay scrubbed). Mirrors
 * the backend's forbiddenProseRune.
 */
export const FORBIDDEN_PROSE_RUNES = /(?!\u200D)[\p{Cc}\p{Cf}]/u;

// A canonical endpoint is always plain ASCII: NormalizeEndpoint rejects a
// non-ASCII host outright (Cyrillic/fullwidth/ideographic-dot homoglyphs
// included -- a confusable host could spoof a trusted domain, and a
// non-ASCII host is never resolvable as-is; internationalized hosts must be
// supplied as their punycode form) and percent-escapes any non-ASCII byte in
// the path. This is defense-in-depth on the reader's side of a boundary the
// producer already closes.
export const NON_ASCII_RUNE = /[^\x20-\x7E]/;

export const isCleanIdentifier = (value: unknown, maxBytes: number): value is string =>
  isBoundedString(value, maxBytes) && !FORBIDDEN_IDENTIFIER_RUNES.test(value);

export const isIdentifier = (value: unknown): value is string =>
  isCleanIdentifier(value, MAX_IDENTIFIER_BYTES) && value !== '';

export const isOneOf = <T extends string>(value: unknown, allowed: readonly T[]): value is T =>
  isString(value) && (allowed as readonly string[]).includes(value);

// compareString orders by emitted UTF-8 byte value, matching Go's `<` on
// strings -- never String.length/localeCompare, whose UTF-16 code-unit order
// disagrees with Go on non-BMP characters (see accept-utf8-order-nonbmp.json).
export const compareString = (a: string, b: string): number => {
  const left = utf8Encoder.encode(a);
  const right = utf8Encoder.encode(b);
  const shared = Math.min(left.length, right.length);
  for (let i = 0; i < shared; i += 1) {
    if (left[i] !== right[i]) return left[i] - right[i];
  }
  return left.length - right.length;
};

export function isStrictlyOrdered<T>(
  values: readonly T[],
  compare: (a: T, b: T) => number
): boolean {
  for (let i = 1; i < values.length; i += 1) {
    if (compare(values[i - 1], values[i]) >= 0) return false;
  }
  return true;
}

export function isCanonicalCapabilities(values: readonly CapabilityName[]): boolean {
  let previous = -1;
  for (const value of values) {
    const index = CAPABILITY_NAMES.indexOf(value);
    if (index <= previous) return false;
    previous = index;
  }
  return true;
}

export const isOptionalModelNumber = (value: unknown): value is number =>
  Number.isInteger(value) && (value as number) >= 1 && (value as number) <= MAX_MODEL_NUMBER;

export function readCappedArray<T>(
  value: unknown,
  max: number,
  read: (entry: unknown) => T | null
): T[] | null {
  if (!Array.isArray(value) || value.length > max) return null;
  const out: T[] = [];
  for (const entry of value) {
    const item = read(entry);
    if (item === null) return null;
    out.push(item);
  }
  return out;
}

function readRoute(value: unknown): RouteProjection | null {
  if (!isRecord(value)) return null;
  if (!hasOnlyKeys(value, ['useCase', 'role'])) return null;
  if (!isIdentifier(value.useCase)) return null;
  if (!isIdentifier(value.role)) return null;
  return { useCase: value.useCase, role: value.role };
}

/** RFC 3339 in UTC, second precision, as the producer formats every time. */
const EVIDENCE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

function isOptionalTime(value: Record<string, unknown>, key: string): boolean {
  return (
    !hasPresentKey(value, key) || (typeof value[key] === 'string' && EVIDENCE_TIME.test(value[key]))
  );
}

/** A producer-omitted false: present only as true. */
function isOptionalTrue(value: Record<string, unknown>, key: string): boolean {
  return !hasPresentKey(value, key) || value[key] === true;
}

/** A probe method, `type`, `catalog:<family>`, `type:<types>`, or `other`. */
function isEvidenceMethod(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (isOneOf(value, EVIDENCE_PROBE_METHODS) || value === 'type' || value === 'other') return true;
  const match = /^(catalog|type):([\s\S]+)$/.exec(value);
  return match !== null && isIdentifier(match[2]);
}

function isOptionalMethod(value: Record<string, unknown>): boolean {
  return !hasPresentKey(value, 'method') || isEvidenceMethod(value.method);
}

function isOptionalDetail(value: Record<string, unknown>, key = 'detail'): boolean {
  return !hasPresentKey(value, key) || isOneOf(value[key], EVIDENCE_DETAILS);
}

/** Copies the keys `value` holds a defined value for, and no other. */
function presentKeys<T>(value: Record<string, unknown>, keys: readonly string[]): T {
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    if (hasPresentKey(value, key)) out[key] = value[key];
  }
  return out as T;
}

function validRequestedTokens(value: Record<string, unknown>): boolean {
  return (
    !hasPresentKey(value, 'requestedTokens') ||
    (value.detail === 'cut_off' && isOptionalModelNumber(value.requestedTokens))
  );
}

const ANSWER_KEYS = ['state', 'method', 'detail', 'at', 'unsaved', 'requestedTokens'] as const;

function readEvidenceAnswer(value: unknown): EvidenceAnswer | null {
  if (!isRecord(value) || !hasOnlyKeys(value, ANSWER_KEYS)) return null;
  if (
    !isOneOf(value.state, EVIDENCE_ANSWER_STATES) ||
    !isOptionalMethod(value) ||
    !isOptionalDetail(value) ||
    !validRequestedTokens(value) ||
    !isOptionalTime(value, 'at') ||
    !isOptionalTrue(value, 'unsaved')
  )
    return null;
  return presentKeys<EvidenceAnswer>(value, ANSWER_KEYS);
}

const EVIDENCE_KEYS = [
  'requestedTokens',
  'capability',
  'state',
  'source',
  'method',
  'detail',
  'identity',
  'checkedAt',
  'freshUntil',
  'expiresAt',
  'stale',
  'unsaved',
] as const;

function readEvidence(value: unknown, capability: CapabilityName): CapabilityEvidence | null {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, [
      ...EVIDENCE_KEYS,
      'lastCheck',
      'lastAttempt',
      'flag',
      'otherAdapter',
      'history',
    ])
  )
    return null;
  if (
    value.capability !== capability ||
    !isOneOf(value.state, EVIDENCE_STATES) ||
    !isOneOf(value.source, EVIDENCE_SOURCES) ||
    !isOptionalMethod(value) ||
    !isOptionalDetail(value) ||
    !validRequestedTokens(value) ||
    (hasPresentKey(value, 'identity') && !isOneOf(value.identity, EVIDENCE_IDENTITIES)) ||
    !['checkedAt', 'freshUntil', 'expiresAt'].every((key) => isOptionalTime(value, key)) ||
    !isOptionalTrue(value, 'stale') ||
    !isOptionalTrue(value, 'unsaved')
  )
    return null;
  const out = presentKeys<CapabilityEvidence>(value, EVIDENCE_KEYS);
  for (const key of ['lastCheck', 'lastAttempt'] as const) {
    if (!hasPresentKey(value, key)) continue;
    const answer = readEvidenceAnswer(value[key]);
    if (answer === null) return null;
    out[key] = answer;
  }
  if (hasPresentKey(value, 'flag')) {
    const flag = value.flag;
    const keys = ['cause', 'at', 'status', 'unsaved'] as const;
    if (
      !isRecord(flag) ||
      !hasOnlyKeys(flag, keys) ||
      !isOneOf(flag.cause, EVIDENCE_DETAILS) ||
      !isOptionalTime(flag, 'at') ||
      (hasPresentKey(flag, 'status') && flag.status !== 400 && flag.status !== 422) ||
      !isOptionalTrue(flag, 'unsaved')
    )
      return null;
    out.flag = presentKeys<EvidenceFlag>(flag, keys);
  }
  if (hasPresentKey(value, 'otherAdapter')) {
    const other = value.otherAdapter;
    const keys = ['adapter', 'state', 'method', 'at', 'unsaved'] as const;
    if (
      !isRecord(other) ||
      !hasOnlyKeys(other, keys) ||
      !isOneOf(other.adapter, EVIDENCE_ADAPTERS) ||
      !isOneOf(other.state, EVIDENCE_ANSWER_STATES) ||
      !isOptionalMethod(other) ||
      !isOptionalTime(other, 'at') ||
      !isOptionalTrue(other, 'unsaved')
    )
      return null;
    out.otherAdapter = presentKeys<EvidenceOtherAdapter>(other, keys);
  }
  if (hasPresentKey(value, 'history')) {
    const history = value.history;
    const keys = ['provider', 'state', 'at'] as const;
    if (
      !isRecord(history) ||
      !hasOnlyKeys(history, keys) ||
      !isIdentifier(history.provider) ||
      !isOneOf(history.state, EVIDENCE_ANSWER_STATES) ||
      !isOptionalTime(history, 'at')
    )
      return null;
    out.history = presentKeys<EvidenceHistory>(history, keys);
  }
  return out;
}

/**
 * [#459] The model's evidence: exactly one entry per canonical capability, in
 * canonical order, and caps / knownCaps exactly the saved yes / yes-or-no
 * answers it holds (so caps ⊆ knownCaps). The config's effective and exposed
 * sets are not bounded by it.
 */
function readCapabilityFacts(value: unknown): ModelCapabilityFacts | null {
  if (!isRecord(value) || !hasOnlyKeys(value, ['caps', 'knownCaps', 'evidence'])) return null;
  const caps = readCappedArray(value.caps, CAPABILITY_NAMES.length, (cap) =>
    isOneOf(cap, CAPABILITY_NAMES) ? cap : null
  );
  const knownCaps = readCappedArray(value.knownCaps, CAPABILITY_NAMES.length, (cap) =>
    isOneOf(cap, CAPABILITY_NAMES) ? cap : null
  );
  if (!Array.isArray(value.evidence) || value.evidence.length !== CAPABILITY_NAMES.length)
    return null;
  const evidence: CapabilityEvidence[] = [];
  for (const [index, entry] of value.evidence.entries()) {
    const read = readEvidence(entry, CAPABILITY_NAMES[index]);
    if (read === null) return null;
    evidence.push(read);
  }
  if (caps === null || knownCaps === null) return null;
  const counted = evidence.filter((entry) => entry.unsaved !== true);
  const yes = counted.filter((entry) => entry.state === 'yes').map((entry) => entry.capability);
  const known = counted
    .filter((entry) => entry.state === 'yes' || entry.state === 'no')
    .map((entry) => entry.capability);
  const same = (a: readonly string[], b: readonly string[]): boolean =>
    a.length === b.length && a.every((item, index) => item === b[index]);
  if (!same(caps, yes) || !same(knownCaps, known)) return null;
  return { caps, knownCaps, evidence };
}

/** [#459] Two canonical masks, every yes also answered. */
function readUnlistedFacts(value: unknown): CapabilityFacts | null {
  if (!isRecord(value) || !hasOnlyKeys(value, ['caps', 'knownCaps'])) return null;
  const read = (list: unknown): CapabilityName[] | null =>
    readCappedArray(list, CAPABILITY_NAMES.length, (cap) =>
      isOneOf(cap, CAPABILITY_NAMES) ? cap : null
    );
  const caps = read(value.caps);
  const knownCaps = read(value.knownCaps);
  if (
    caps === null ||
    knownCaps === null ||
    !isCanonicalCapabilities(caps) ||
    !isCanonicalCapabilities(knownCaps) ||
    !caps.every((cap) => knownCaps.includes(cap))
  )
    return null;
  return { caps, knownCaps };
}

function readAccess(value: unknown): ModelAccess | null {
  const keys = ['state', 'at', 'status'] as const;
  if (!isRecord(value) || !hasOnlyKeys(value, keys)) return null;
  if (!isOneOf(value.state, ACCESS_STATES) || !isOptionalTime(value, 'at')) return null;
  if (
    hasPresentKey(value, 'status') &&
    !(
      Number.isInteger(value.status) &&
      (value.status as number) >= 400 &&
      (value.status as number) <= 499
    )
  )
    return null;
  return presentKeys<ModelAccess>(value, keys);
}

// Mirror unsafeListingID in internal/ai/evidence_projection.go.
const UNSAFE_LISTING_ID =
  /(?:^|[^a-z0-9])(?:sk-|gh[pousr]_|github_pat_|AIza[0-9a-z_-]{20}|xox[baprs]-|AKIA[A-Z0-9]{16}|Bearer[:=]|(?:api[_-]?key|token|secret|password)=)|%(?:25|2e|2f|5c|00)|:\/\//iu;

// The producer also checks names against secrets, which never reach the UI.
// Keep names intact: a repaired name could refer to a different model.
export function readListedModels(value: unknown): string[] | null {
  const models = readCappedArray(value, MAX_LISTING_MODELS, (name) => {
    if (
      !isIdentifier(name) ||
      /[\s\\\p{Cs}]|^~|^[a-zA-Z]:/u.test(name) ||
      UNSAFE_LISTING_ID.test(name)
    )
      return null;
    if (name.split('/').some((part) => !part || part === '.' || part === '..')) return null;
    return name;
  });
  return models && new Set(models).size === models.length ? models : null;
}

export const isListingCursor = (value: unknown): value is string =>
  isCleanIdentifier(value, 256) && value !== '';

/** A page may carry explanations only for its exact ordered, safe members. */
export function readChoices(value: unknown, models: readonly string[]): ModelChoice[] | null {
  if (!Array.isArray(value) || value.length !== models.length || models.length === 0) return null;
  const out: ModelChoice[] = [];
  for (const [i, item] of value.entries()) {
    if (
      !isRecord(item) ||
      !hasOnlyKeys(item, ['model', 'capabilityFacts', 'access']) ||
      item.model !== models[i]
    )
      return null;
    const capabilityFacts = readCapabilityFacts(item.capabilityFacts);
    const access = hasPresentKey(item, 'access') ? readAccess(item.access) : undefined;
    if (!capabilityFacts || access === null) return null;
    out.push({ model: models[i], capabilityFacts, ...(access ? { access } : {}) });
  }
  return out;
}

function readListing(value: unknown): ProviderListing | null {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, ['listedAt', 'models', 'total', 'truncated', 'next', 'choices'])
  )
    return null;
  if (!isOptionalTime(value, 'listedAt')) return null;
  const { total, truncated, next } = value;
  const models = readListedModels(value.models);
  if (
    models === null ||
    typeof total !== 'number' ||
    !Number.isSafeInteger(total) ||
    typeof truncated !== 'number' ||
    !Number.isSafeInteger(truncated) ||
    truncated < 0 ||
    models.length !== Math.min(total - truncated, MAX_LISTING_MODELS)
  )
    return null;
  if (total - truncated > MAX_LISTING_MODELS ? !isListingCursor(next) : next !== undefined)
    return null;
  const choices = hasPresentKey(value, 'choices') ? readChoices(value.choices, models) : undefined;
  if (choices === null) return null;
  return {
    ...(choices ? { choices } : {}),
    ...(hasPresentKey(value, 'listedAt') ? { listedAt: value.listedAt as string } : {}),
    models,
    total,
    truncated,
    ...(typeof next === 'string' ? { next } : {}),
  };
}

function readModel(value: unknown): ModelProjection | null {
  if (!isRecord(value)) return null;
  if (
    !hasOnlyKeys(value, [
      'role',
      'modelName',
      'provider',
      'type',
      'description',
      'parameters',
      'contextWindow',
      'dimensions',
      'effectiveCapabilities',
      'capabilityFacts',
      'unlistedFacts',
      'access',
      'exposedCapabilities',
      'capabilityOverride',
      'thinkMode',
      'routedUseCases',
      'fallbacks',
      'fallbackFor',
      'hasThinkTags',
      'hasSlots',
      'hasPrice',
      'hasQualityCtxCeiling',
      'removable',
    ])
  )
    return null;

  const { role, modelName, provider, type, thinkMode, removable } = value;
  const { hasThinkTags, hasSlots, hasPrice, hasQualityCtxCeiling } = value;
  if (
    !isIdentifier(role) ||
    !isIdentifier(modelName) ||
    !isIdentifier(provider) ||
    !isOneOf(type, MODEL_TYPES) ||
    !isOneOf(thinkMode, THINK_MODES) ||
    typeof removable !== 'boolean' ||
    typeof hasThinkTags !== 'boolean' ||
    typeof hasSlots !== 'boolean' ||
    typeof hasPrice !== 'boolean' ||
    typeof hasQualityCtxCeiling !== 'boolean'
  )
    return null;

  const hasParameters = hasPresentKey(value, 'parameters');
  const hasContextWindow = hasPresentKey(value, 'contextWindow');
  const hasDimensions = hasPresentKey(value, 'dimensions');
  if (hasParameters && !isIdentifier(value.parameters)) return null;
  if (hasContextWindow && !isOptionalModelNumber(value.contextWindow)) return null;
  if (hasDimensions && !isOptionalModelNumber(value.dimensions)) return null;

  const hasDescription = hasPresentKey(value, 'description');
  // Prose, not an identifier: any bytes, but the producer scrubs Cc/Cf (bar
  // the zero width joiner) to U+FFFD and trims to the byte bound, and this
  // boundary is independent (§5.6), so either fault is a break here too.
  if (
    hasDescription &&
    !(
      isBoundedString(value.description, MAX_MODEL_DESCRIPTION_BYTES) &&
      value.description !== '' &&
      !FORBIDDEN_PROSE_RUNES.test(value.description)
    )
  )
    return null;

  const effectiveCapabilities = readCappedArray(
    value.effectiveCapabilities,
    CAPABILITY_NAMES.length,
    (cap) => (isOneOf(cap, CAPABILITY_NAMES) ? cap : null)
  );
  const exposedCapabilities = readCappedArray(
    value.exposedCapabilities,
    CAPABILITY_NAMES.length,
    (cap) => (isOneOf(cap, CAPABILITY_NAMES) ? cap : null)
  );
  const capabilityFacts = readCapabilityFacts(value.capabilityFacts);
  const routedUseCases = readCappedArray(value.routedUseCases, MAX_PROJECTION_ENTRIES, (useCase) =>
    isIdentifier(useCase) ? useCase : null
  );
  if (
    effectiveCapabilities === null ||
    exposedCapabilities === null ||
    capabilityFacts === null ||
    routedUseCases === null ||
    !isCanonicalCapabilities(effectiveCapabilities) ||
    !isCanonicalCapabilities(exposedCapabilities) ||
    !isCanonicalCapabilities(capabilityFacts.caps) ||
    !isCanonicalCapabilities(capabilityFacts.knownCaps) ||
    !isStrictlyOrdered(routedUseCases, compareString)
  )
    return null;

  let unlistedFacts: CapabilityFacts | undefined;
  if (hasPresentKey(value, 'unlistedFacts')) {
    const read = readUnlistedFacts(value.unlistedFacts);
    if (read === null) return null;
    unlistedFacts = read;
  }

  let access: ModelAccess | undefined;
  if (hasPresentKey(value, 'access')) {
    const read = readAccess(value.access);
    if (read === null) return null;
    access = read;
  }

  let capabilityOverride: CapabilityName[] | undefined;
  if (hasPresentKey(value, 'capabilityOverride')) {
    const override = readCappedArray(value.capabilityOverride, CAPABILITY_NAMES.length, (cap) =>
      isOneOf(cap, CAPABILITY_NAMES) ? cap : null
    );
    // An owner's resolved set IS its explicit set (ResolvedCapabilities), and
    // the producer folds that set into exposedCapabilities and omits the key
    // rather than sending an empty list: a projection whose override differs
    // from either, or that names an empty override, was not produced by it.
    const sameAs = (caps: readonly CapabilityName[]): boolean =>
      override !== null &&
      override.length === caps.length &&
      override.every((cap, index) => cap === caps[index]);
    if (
      override === null ||
      override.length === 0 ||
      !sameAs(exposedCapabilities) ||
      !sameAs(effectiveCapabilities)
    )
      return null;
    capabilityOverride = override;
  }

  let fallbacks: string[] | undefined;
  if (hasPresentKey(value, 'fallbacks')) {
    // Authored order, role names: the producer omits the key for an empty
    // chain, so an empty list was not produced by it.
    const chain = readCappedArray(value.fallbacks, MAX_PROJECTION_ENTRIES, (role) =>
      isIdentifier(role) ? role : null
    );
    if (chain === null || chain.length === 0) return null;
    fallbacks = chain;
  }

  let fallbackFor: string[] | undefined;
  if (hasPresentKey(value, 'fallbackFor')) {
    const parents = readCappedArray(value.fallbackFor, MAX_PROJECTION_ENTRIES, (role) =>
      isIdentifier(role) ? role : null
    );
    if (parents === null || !parents.length || !isStrictlyOrdered(parents, compareString))
      return null;
    fallbackFor = parents;
  }

  return {
    role,
    modelName,
    provider,
    type,
    ...(hasDescription ? { description: value.description as string } : {}),
    ...(hasParameters ? { parameters: value.parameters as string } : {}),
    ...(hasContextWindow ? { contextWindow: value.contextWindow as number } : {}),
    ...(hasDimensions ? { dimensions: value.dimensions as number } : {}),
    effectiveCapabilities,
    capabilityFacts,
    ...(unlistedFacts === undefined ? {} : { unlistedFacts }),
    ...(access === undefined ? {} : { access }),
    exposedCapabilities,
    ...(capabilityOverride === undefined ? {} : { capabilityOverride }),
    thinkMode,
    routedUseCases,
    ...(fallbacks === undefined ? {} : { fallbacks }),
    ...(fallbackFor === undefined ? {} : { fallbackFor }),
    hasThinkTags,
    hasSlots,
    hasPrice,
    hasQualityCtxCeiling,
    removable,
  };
}

function readProvider(value: unknown): ProviderProjection | null {
  if (!isRecord(value)) return null;
  if (
    !hasOnlyKeys(value, [
      'name',
      'endpoint',
      'classification',
      'apiFormat',
      'credentialState',
      'credentialSource',
      'keyMigratable',
      'listing',
      'named',
      'listingState',
      'listingFailure',
    ])
  )
    return null;
  const { listingState, listingFailure } = value;
  if (listingState !== undefined && !isOneOf(listingState, LISTING_STATES)) return null;
  if (listingState !== 'ready' && (listingFailure !== undefined || hasPresentKey(value, 'listing')))
    return null;
  if (
    listingFailure !== undefined &&
    (typeof listingFailure !== 'string' || !Object.hasOwn(LISTING_FAILURE_REASONS, listingFailure))
  )
    return null;
  const named = hasPresentKey(value, 'named') ? readListing(value.named) : undefined;
  if (
    named === null ||
    (named &&
      (named.listedAt !== undefined ||
        !named.models.length ||
        (listingState !== 'ready' && listingState !== 'no_list')))
  )
    return null;
  let listing: ProviderListing | undefined;
  if (hasPresentKey(value, 'listing')) {
    const read = readListing(value.listing);
    if (read === null) return null;
    listing = read;
  }
  const {
    name,
    endpoint,
    classification,
    apiFormat,
    credentialState,
    credentialSource,
    keyMigratable,
  } = value;
  if (!isIdentifier(name)) return null;
  // Endpoint is not an identifier (so an empty endpoint stays valid), but a
  // non-empty one must still be free of Cc/Cf runes and fully ASCII -- see
  // NON_ASCII_RUNE above for why the producer already guarantees this.
  if (!isBoundedString(endpoint, MAX_ENDPOINT_BYTES)) return null;
  if (
    endpoint !== '' &&
    (FORBIDDEN_IDENTIFIER_RUNES.test(endpoint) || NON_ASCII_RUNE.test(endpoint))
  )
    return null;
  if (!isOneOf(classification, CLASSIFICATIONS)) return null;
  if (!isOneOf(apiFormat, API_FORMATS)) return null;
  if (!isOneOf(credentialState, CREDENTIAL_STATES)) return null;
  if (!isOneOf(credentialSource, CREDENTIAL_SOURCES)) return null;
  if (typeof keyMigratable !== 'boolean') return null;
  return {
    name,
    endpoint,
    classification,
    apiFormat,
    credentialState,
    credentialSource,
    keyMigratable,
    ...(listing === undefined ? {} : { listing }),
    ...(named ? { named } : {}),
    ...(listingState === undefined ? {} : { listingState }),
    ...(listingFailure === undefined ? {} : { listingFailure: listingFailure as ListingFailure }),
  };
}

function readCredentialStore(value: unknown): CredentialStoreProjection | null {
  if (!isRecord(value) || !hasOnlyKeys(value, ['backend', 'state'])) return null;
  if (!isOneOf(value.backend, CREDENTIAL_STORE_BACKENDS)) return null;
  if (!isOneOf(value.state, CREDENTIAL_STORE_STATES)) return null;
  return { backend: value.backend, state: value.state };
}

export function readSettingsDiagnostic(value: unknown): SettingsDiagnostic | null {
  if (!isRecord(value)) return null;
  if (!hasOnlyKeys(value, ['code', 'subjectKind', 'subjectName', 'blocking'])) return null;
  const { code, subjectKind, subjectName, blocking } = value;
  if (!isOneOf(code, DIAGNOSTIC_CODES)) return null;
  if (!isOneOf(subjectKind, SUBJECT_KINDS)) return null;
  if (!isCleanIdentifier(subjectName, MAX_IDENTIFIER_BYTES)) return null;
  if (typeof blocking !== 'boolean') return null;
  return { code, subjectKind, subjectName, blocking };
}

export function parseSettingsProjection(value: unknown): SettingsProjection {
  if (!isRecord(value)) return contractError();
  if (
    !hasOnlyKeys(value, [
      'state',
      'sourceOrigin',
      'revision',
      'readOnly',
      'editable',
      'credentialStore',
      'capabilityStore',
      'routes',
      'models',
      'providers',
      'diagnostics',
    ])
  )
    return contractError();
  if (
    !isOneOf(value.state, SETTINGS_STATES) ||
    !isOneOf(value.sourceOrigin, SOURCE_ORIGINS) ||
    typeof value.readOnly !== 'boolean' ||
    typeof value.editable !== 'boolean'
  )
    return contractError();

  const loaded = value.state === 'ready' || value.state === 'limited';
  const hasRevision = hasPresentKey(value, 'revision');
  if (
    loaded !== hasRevision ||
    (loaded && (typeof value.revision !== 'string' || !REVISION.test(value.revision)))
  )
    return contractError();
  if (!loaded && (value.readOnly || value.editable)) return contractError();
  if (value.state === 'ready' && (value.readOnly || !value.editable)) return contractError();

  const routes = readCappedArray(value.routes, MAX_PROJECTION_ENTRIES, readRoute);
  const models = readCappedArray(value.models, MAX_PROJECTION_ENTRIES, readModel);
  const providers = readCappedArray(value.providers, MAX_PROJECTION_ENTRIES, readProvider);
  const diagnostics = readCappedArray(value.diagnostics, MAX_DIAGNOSTICS, readSettingsDiagnostic);
  if (routes === null || models === null || providers === null || diagnostics === null)
    return contractError();
  if (!loaded && (routes.length !== 0 || models.length !== 0 || providers.length !== 0))
    return contractError();
  const limitedHasCause =
    value.readOnly ||
    !value.editable ||
    diagnostics.some((diagnostic) => diagnostic.code === 'projection_limited');
  if (value.state === 'limited' && !limitedHasCause) return contractError();

  const routeOrder = (a: RouteProjection, b: RouteProjection): number =>
    compareString(a.useCase, b.useCase);
  const diagnosticOrder = (a: SettingsDiagnostic, b: SettingsDiagnostic): number =>
    (a.blocking === b.blocking ? 0 : a.blocking ? -1 : 1) ||
    compareString(a.code, b.code) ||
    compareString(a.subjectKind, b.subjectKind) ||
    compareString(a.subjectName, b.subjectName);
  if (
    !isStrictlyOrdered(routes, routeOrder) ||
    !isStrictlyOrdered(models, (a, b) => compareString(a.role, b.role)) ||
    !isStrictlyOrdered(providers, (a, b) => compareString(a.name, b.name)) ||
    !isStrictlyOrdered(diagnostics, diagnosticOrder)
  )
    return contractError();

  const hasCredentialStore = hasPresentKey(value, 'credentialStore');
  let credentialStore: CredentialStoreProjection | undefined;
  if (hasCredentialStore) {
    const parsed = readCredentialStore(value.credentialStore);
    if (parsed === null) return contractError();
    credentialStore = parsed;
  }
  const hasCapabilityStore = hasPresentKey(value, 'capabilityStore');
  if (hasCapabilityStore && !isOneOf(value.capabilityStore, CAPABILITY_STORE_STATUSES))
    return contractError();

  return {
    state: value.state,
    sourceOrigin: value.sourceOrigin,
    ...(loaded ? { revision: value.revision as string } : {}),
    readOnly: value.readOnly,
    editable: value.editable,
    ...(credentialStore !== undefined ? { credentialStore } : {}),
    ...(hasCapabilityStore
      ? { capabilityStore: value.capabilityStore as CapabilityStoreStatus }
      : {}),
    routes,
    models,
    providers,
    diagnostics,
  };
}

export function parseSettingsReloadResult(value: unknown): SettingsReloadResult {
  if (!isRecord(value)) return contractError();
  if (!hasOnlyKeys(value, ['busy', 'projection'])) return contractError();
  if (typeof value.busy !== 'boolean') return contractError();
  return { busy: value.busy, projection: parseSettingsProjection(value.projection) };
}
