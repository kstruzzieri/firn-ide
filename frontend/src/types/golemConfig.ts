/**
 * The closed Golem settings WRITE transport (spec §5.6), the mirror of
 * internal/ai/settings_apply.go. Every enum is closed, every unknown key is a
 * contract break, and every bound is measured in UTF-8 BYTES — the shared
 * corpus in internal/ai/testdata/settings_apply_contract/ runs these validators
 * and the Go ones over byte-identical fixtures, so the two cannot drift.
 *
 * Requests are validated here as well as in the backend. The backend is the
 * authority (the frontend is not trusted); validating locally means a drafting
 * bug fails at the boundary that produced it instead of arriving as an opaque
 * diagnostics result.
 *
 * API key values live in `keys` and nowhere else: no result type below has a
 * member that could carry one back.
 */
import {
  CAPABILITY_NAMES,
  MAX_DIAGNOSTICS,
  MAX_LISTING_MODELS,
  FORBIDDEN_IDENTIFIER_RUNES,
  FORBIDDEN_PROSE_RUNES,
  MAX_MODEL_DESCRIPTION_BYTES,
  MAX_ENDPOINT_BYTES,
  MAX_PROFILE_DESCRIPTION_BYTES,
  MAX_PROJECTION_ENTRIES,
  MODEL_TYPES,
  NON_ASCII_RUNE,
  REVISION,
  THINK_MODES,
  API_FORMATS,
  compareString,
  contractError,
  hasOnlyKeys,
  hasPresentKey,
  isBoundedString,
  isCanonicalCapabilities,
  isCleanIdentifier,
  isIdentifier,
  isListingCursor,
  readListedModels,
  readChoices,
  type ModelChoice,
  isOneOf,
  isOptionalModelNumber,
  isRecord,
  isStrictlyOrdered,
  parseSettingsProjection,
  readCappedArray,
  readSettingsDiagnostic,
  utf8Length,
  type APIFormat,
  type CapabilityFacts,
  type CapabilityName,
  type EvidenceSource,
  type ModelType,
  type ProviderProjection,
  type RouteProjection,
  type ModelProjection,
  type SettingsDiagnostic,
  type SettingsProjection,
  type SettingsState,
  type ThinkMode,
} from './golem';
import { listingEndpoint, listingKind } from './providerPresets';

/** §5.6: key values (a literal or a `${NAME}` reference) are 1..4096 UTF-8 bytes. */
export const MAX_KEY_VALUE_BYTES = 4096;
/** #435: the most UTF-8 bytes of a literal key the OS credential store accepts. */
export const MAX_STORE_KEY_BYTES = 2560;
/** §5.6: the consent challenge token is opaque, 1..256 UTF-8 bytes. */
const MAX_CHALLENGE_TOKEN_BYTES = 256;
/**
 * One rendered provenance hop: at most two bounded identifiers joined by a
 * fixed literal (`<use case> via defaults.<source>`). Mirrors
 * maxChallengeProvenanceBytes in internal/ai/settings_apply_test.go.
 */
const MAX_PROVENANCE_HOP_BYTES = 2 * 256 + 32;
const PROFILE_ID = /^(curated|user)\/[a-z0-9][a-z0-9-]{0,63}$/;

/** Apply targets an existing document; Create establishes a new one. */
export type ApplyMode = 'apply' | 'create';

export type ChangeKind =
  | 'route'
  | 'route-unassign'
  | 'provider-add'
  | 'provider-update'
  | 'provider-remove'
  | 'provider-key-set'
  | 'provider-key-clear'
  | 'role-remove';

/**
 * Stable change-identity namespaces (§3.3). Exactly four, and they are NOT the
 * change kinds: provider add/update/remove share one provider identity, and key
 * set/clear share the independent key identity, so an add and a key operation
 * on one provider can coexist.
 */
export type ChangeIdentityNamespace = 'route' | 'provider' | 'provider-key' | 'role';
const IDENTITY_NAMESPACES: readonly ChangeIdentityNamespace[] = [
  'route',
  'provider',
  'provider-key',
  'role',
];

/** Model-specific members a real retarget drops (§5.2b). */
export type DropField = 'slots' | 'think_tags';
const DROP_FIELDS: readonly DropField[] = ['slots', 'think_tags'];

export type ApplySource =
  | { kind: 'applied' }
  | { kind: 'profile'; profileId: string; sourceRevision: string }
  | { kind: 'blank' };

export interface ModelFacts {
  provider: string;
  model: string;
  type: ModelType;
  parameters?: string;
  contextWindow?: number;
  dimensions?: number;
}

// Draft binds carry display facts for the model grid. Only the role and
// any floorless-route acknowledgement cross the wire for a bind.
interface RoleBinding {
  kind: 'route';
  useCase: string;
  role: string;
  confirmUnknown?: true;
  confirmUnknownUseCases?: string[];
}

export interface RouteChange {
  role?: string;
  newRole?: string;
  forkFrom?: string;
  note?: string;
  changeRole?: string;
  kind: 'route';
  useCase: string;
  modelFacts: ModelFacts;
  /**
   * [#459] The model's counted evidence when the change was staged (or a
   * manual declaration's own set). Selector-scoped like the exposure (every
   * staged route onto one model sends the same), but never read for a gate:
   * the backend judges every floor on its own evidence.
   */
  capabilityFacts: CapabilityFacts;
  exposedCaps: CapabilityName[];
  /**
   * [#459] The list the user stated by hand in the exposure checklist,
   * present only then. It alone writes an explicit `capabilities` list; a
   * change without it leaves the model's evidence deciding.
   */
  assertCapabilities?: CapabilityName[];
  thinkMode: ThinkMode;
  confirmUnknown: boolean;
  confirmUnknownUseCases?: string[];
  confirmDrops?: DropField[];
}

export type KeyDestination = 'store' | 'file';

export type Change =
  | RouteChange
  | { kind: 'route-unassign'; useCase: string }
  | {
      kind: 'provider-add';
      name: string;
      endpoint: string;
      apiFormat?: APIFormat;
      listAfterApply?: true;
    }
  | { kind: 'provider-update'; name: string; endpoint?: string; apiFormat?: APIFormat }
  | { kind: 'provider-remove'; name: string; deleteStoredKey?: true }
  | { kind: 'provider-key-set'; name: string }
  | { kind: 'provider-key-clear'; name: string }
  | { kind: 'provider-key-migrate'; name: string }
  | { kind: 'role-remove'; role: string };

export interface SettingsApplyRequest {
  targetRevision?: string;
  source: ApplySource;
  changes: (Change | RoleBinding)[];
  keys: Record<string, string>;
  keyDestination?: KeyDestination;
}

export interface ConfirmSettingsApplyRequest {
  challengeToken: string;
  request: SettingsApplyRequest;
}

/**
 * One remote egress identity a challenge asks about — never a key, never a
 * path. `classification` is always `remote`: a local destination never
 * challenges. Since #491 the backend names only the Golem model's destination,
 * reached by "agent"; `model` and `provenance` stay open shapes so an older
 * backend's empty model or "agent (recommendation)" hop still parses. The
 * prompt shows the grant's endpoint scope in place of provenance (#355).
 */
export interface ApplyDestination {
  provider: string;
  model: string;
  endpoint: string;
  classification: 'remote';
  provenance: readonly string[];
}

/** Every NEW remote destination one write would open (spec D8). */
export interface ApplyChallenge {
  token: string;
  expiresAt: number;
  destinations: readonly ApplyDestination[];
}

/**
 * Which flow a consent prompt belongs to. `settings-apply` answers a pending
 * write and settles the draft; `grant-only` approves destinations for the
 * ACTIVE configuration and writes nothing, so it must never settle a draft or
 * clear the key vault (spec D13, F17). A listing approves one destination
 * and confirms only the pending Refresh.
 */
export type ConsentPromptIntent = 'settings-apply' | 'grant-only' | 'listing';

/**
 * The closed grant-only outcome (spec D13). No projection, no diagnostics, no
 * conflict kind: the status alone says what happened.
 */
export type DestinationGrantsStatus =
  | 'none'
  | 'consent_required'
  | 'granted'
  | 'uncertain'
  | 'conflict'
  | 'busy'
  | 'unavailable'
  | 'config_invalid';

/** `challenge` is present iff `status` is `consent_required`; the parser is
 * what makes that true, so a reader may check either one. */
export interface DestinationGrantsResult {
  status: DestinationGrantsStatus;
  challenge?: ApplyChallenge;
}

export interface ChangeDropSet {
  changeId: string;
  fields: DropField[];
}

export type ConsentOutcome = 'unchanged' | 'recorded' | 'uncertain';
export type CredentialOutcome = 'unchanged' | 'applied' | 'partial' | 'uncertain';
export type ApplyConflictKind = 'target' | 'profile_source' | 'challenge';

const LISTING_OUTCOMES = ['listed', 'failed', 'unsupported', 'skipped', 'cancelled'] as const;

export interface ListingOutcome {
  provider: string;
  outcome: (typeof LISTING_OUTCOMES)[number];
}

export type RefreshGolemProviderModelsResult =
  | { status: 'consent_required'; challenge: ApplyChallenge }
  | { status: 'completed'; projection: SettingsProjection; listingOutcomes: [ListingOutcome] }
  | { status: 'busy' | 'conflict' | 'unavailable' | 'uncertain' };

export type ReadGolemListingPageResult =
  | { status: 'ok'; models: string[]; choices?: ModelChoice[]; next?: string }
  | { status: 'conflict' | 'unavailable' };

export type SettingsApplyResult =
  | {
      status: 'applied';
      projection: SettingsProjection;
      warning?: 'durability_uncertain';
      listingOutcomes?: ListingOutcome[];
      credentialOutcome?: CredentialOutcome;
    }
  | { status: 'consent_required'; challenge: ApplyChallenge }
  | { status: 'drop_confirmation_required'; drops: ChangeDropSet[] }
  | {
      status: 'conflict';
      conflict: ApplyConflictKind;
      projection?: SettingsProjection;
      consentOutcome: ConsentOutcome;
      credentialOutcome?: CredentialOutcome;
    }
  | {
      status: 'diagnostics';
      diagnostics: SettingsDiagnostic[];
      consentOutcome: ConsentOutcome;
      credentialOutcome?: CredentialOutcome;
    }
  | { status: 'busy' }
  | { status: 'limited'; diagnostics: SettingsDiagnostic[] };

export interface CancelSettingsApplyResult {
  status: 'cancelled';
}

/** A profile preview: the projection minus sourceOrigin and revision. */
export interface ProfileDraftProjection {
  capabilityStore?: SettingsProjection['capabilityStore'];
  state: Extract<SettingsState, 'ready' | 'limited'>;
  readOnly: boolean;
  editable: boolean;
  routes: RouteProjection[];
  models: ModelProjection[];
  providers: ProviderProjection[];
  diagnostics: SettingsDiagnostic[];
}

export type ProfileDiagnosticCode =
  | 'invalid_id'
  | 'not_found'
  | 'curated_read_only'
  | 'store_unsafe'
  | 'io'
  | 'config_invalid'
  | 'active_config_invalid'
  | 'profile_limit';

const PROFILE_DIAGNOSTIC_CODES: readonly ProfileDiagnosticCode[] = [
  'invalid_id',
  'not_found',
  'curated_read_only',
  'store_unsafe',
  'io',
  'config_invalid',
  'active_config_invalid',
  'profile_limit',
];

export interface ProfileDiagnostic {
  code: ProfileDiagnosticCode;
  profileId?: string;
}

export type GolemProfileLoadResult =
  | {
      status: 'loaded';
      profileId: string;
      sourceRevision: string;
      projection: ProfileDraftProjection;
    }
  | { status: 'diagnostics'; diagnostics: ProfileDiagnostic[] };

// ---------------------------------------------------------------------------
// Shared predicates
// ---------------------------------------------------------------------------

const isRevision = (value: unknown): value is string =>
  typeof value === 'string' && REVISION.test(value);

const isProfileID = (value: unknown): value is string =>
  typeof value === 'string' && PROFILE_ID.test(value);

/**
 * An authored endpoint: non-empty, bounded, and printable ASCII only. A
 * non-ASCII host is a homoglyph risk and is never resolvable as authored —
 * internationalized hosts must be supplied as punycode.
 */
const isEndpoint = (value: unknown): value is string =>
  isBoundedString(value, MAX_ENDPOINT_BYTES) && value !== '' && !NON_ASCII_RUNE.test(value);

/**
 * Bounded non-empty key value (literal or `${ENV}` reference). Exported for
 * ProviderEditor, which must reach this verdict BEFORE the vault is touched
 * (plan amendment 12) — one definition of the rule, not two.
 */
export const isKeyValue = (value: unknown): value is string =>
  typeof value === 'string' && value !== '' && utf8Length(value) <= MAX_KEY_VALUE_BYTES;

const isChallengeToken = (value: unknown): value is string =>
  isCleanIdentifier(value, MAX_CHALLENGE_TOKEN_BYTES) && value !== '';

const isCapabilityList = (value: unknown): CapabilityName[] | null => {
  const caps = readCappedArray(value, CAPABILITY_NAMES.length, (cap) =>
    isOneOf(cap, CAPABILITY_NAMES) ? cap : null
  );
  return caps !== null && isCanonicalCapabilities(caps) ? caps : null;
};

const isSubsetOf = (values: readonly string[], known: readonly string[]): boolean =>
  values.every((value) => known.includes(value));

/** Non-empty, unique, ascending, drawn from the closed drop vocabulary. */
const readDropFields = (value: unknown): DropField[] | null => {
  const fields = readCappedArray(value, DROP_FIELDS.length, (field) =>
    isOneOf(field, DROP_FIELDS) ? field : null
  );
  if (fields === null || fields.length === 0) return null;
  return isStrictlyOrdered(fields, compareString) ? fields : null;
};

const readSortedIdentifiers = (value: unknown): string[] | null => {
  const values = readCappedArray(value, MAX_PROJECTION_ENTRIES, (entry) =>
    isIdentifier(entry) ? entry : null
  );
  if (values === null || values.length === 0) return null;
  return isStrictlyOrdered(values, compareString) ? values : null;
};

/**
 * The stable change identity a drop set names: `<namespace>:<identifier>` over
 * the four §3.3 namespaces. A bare identifier, an unknown namespace, or a
 * change KIND used as one (`provider-key-set:` rather than `provider-key:`) is
 * a contract break. Splitting on the first `:` recovers the namespace exactly,
 * because no namespace contains one.
 */
const isChangeID = (value: unknown): value is string => {
  if (typeof value !== 'string') return false;
  const separator = value.indexOf(':');
  if (separator < 0) return false;
  return (
    isOneOf(value.slice(0, separator), IDENTITY_NAMESPACES) &&
    isIdentifier(value.slice(separator + 1))
  );
};

/**
 * An explicit `null` is a rejection. An own key valued `undefined` reads as
 * absent (see `hasPresentKey`): v3's generated class instances declare every
 * optional field as an own `undefined` property under
 * `useDefineForClassFields`, and JSON cannot carry `undefined`.
 *
 * The apply/cancel/profile-load results this file parses no longer arrive as
 * generated instances -- they are among the nine calls src/wails/bindings.ts
 * reads raw -- so on the wire path the rule is a no-op, for that same reason
 * that JSON carries no `undefined`. It is kept so the helper stays correct for
 * any generated instance that ever reaches it.
 */
const readOptional = <T>(
  value: Record<string, unknown>,
  key: string,
  read: (entry: unknown) => T | null
): { present: false } | { present: true; value: T } | null => {
  if (!hasPresentKey(value, key)) return { present: false };
  const parsed = read(value[key]);
  return parsed === null ? null : { present: true, value: parsed };
};

// ---------------------------------------------------------------------------
// Request validation
// ---------------------------------------------------------------------------

function readApplySource(value: unknown): ApplySource | null {
  if (!isRecord(value)) return null;
  switch (value.kind) {
    case 'applied':
    case 'blank':
      return hasOnlyKeys(value, ['kind']) ? ({ kind: value.kind } as ApplySource) : null;
    case 'profile':
      if (!hasOnlyKeys(value, ['kind', 'profileId', 'sourceRevision'])) return null;
      if (!isProfileID(value.profileId) || !isRevision(value.sourceRevision)) return null;
      return {
        kind: 'profile',
        profileId: value.profileId,
        sourceRevision: value.sourceRevision,
      };
    default:
      return null;
  }
}

function readModelFacts(value: unknown): ModelFacts | null {
  if (!isRecord(value)) return null;
  if (
    !hasOnlyKeys(value, ['provider', 'model', 'type', 'parameters', 'contextWindow', 'dimensions'])
  )
    return null;
  const { provider, model, type } = value;
  if (!isIdentifier(provider) || !isIdentifier(model) || !isOneOf(type, MODEL_TYPES)) return null;

  const parameters = readOptional(value, 'parameters', (entry) =>
    isIdentifier(entry) ? entry : null
  );
  const contextWindow = readOptional(value, 'contextWindow', (entry) =>
    isOptionalModelNumber(entry) ? entry : null
  );
  const dimensions = readOptional(value, 'dimensions', (entry) =>
    isOptionalModelNumber(entry) ? entry : null
  );
  if (parameters === null || contextWindow === null || dimensions === null) return null;
  return {
    provider,
    model,
    type,
    ...(parameters.present ? { parameters: parameters.value } : {}),
    ...(contextWindow.present ? { contextWindow: contextWindow.value } : {}),
    ...(dimensions.present ? { dimensions: dimensions.value } : {}),
  };
}

function readRequestCapabilityFacts(value: unknown): CapabilityFacts | null {
  if (!isRecord(value) || !hasOnlyKeys(value, ['caps', 'knownCaps'])) return null;
  const caps = isCapabilityList(value.caps);
  const knownCaps = isCapabilityList(value.knownCaps);
  if (caps === null || knownCaps === null || !isSubsetOf(caps, knownCaps)) return null;
  return { caps, knownCaps };
}

export const isRoleNote = (value: unknown): value is string =>
  isBoundedString(value, MAX_MODEL_DESCRIPTION_BYTES) &&
  value !== '' &&
  value.trim() === value &&
  !FORBIDDEN_PROSE_RUNES.test(value) &&
  !/[\u2028\u2029]/u.test(value);

function readRouteChange(value: Record<string, unknown>): Change | RoleBinding | null {
  if (hasPresentKey(value, 'role')) {
    if (
      !hasOnlyKeys(value, [
        'kind',
        'useCase',
        'role',
        'confirmUnknown',
        'confirmUnknownUseCases',
      ]) ||
      !isIdentifier(value.useCase) ||
      !isIdentifier(value.role) ||
      !value.role.trim()
    )
      return null;
    const ack = readOptional(value, 'confirmUnknownUseCases', readSortedIdentifiers);
    if (
      ack === null ||
      (ack.present ? value.confirmUnknown !== true : hasPresentKey(value, 'confirmUnknown'))
    )
      return null;
    return {
      kind: 'route',
      useCase: value.useCase,
      role: value.role,
      ...(ack.present ? { confirmUnknown: true as const, confirmUnknownUseCases: ack.value } : {}),
    };
  }
  const names: Pick<RouteChange, 'newRole' | 'forkFrom' | 'changeRole'> = {};
  for (const key of ['newRole', 'forkFrom', 'changeRole'] as const) {
    if (!hasPresentKey(value, key)) continue;
    const name = value[key];
    if (!isIdentifier(name) || !name.trim()) return null;
    names[key] = name;
  }
  const note = readOptional(value, 'note', (raw) => (isRoleNote(raw) ? raw : null));
  if (note === null || (note.present && !names.forkFrom)) return null;
  if ((names.forkFrom && !names.newRole) || (names.changeRole && names.newRole)) return null;
  if (
    !hasOnlyKeys(value, [
      'kind',
      'useCase',
      'newRole',
      'forkFrom',
      'note',
      'changeRole',
      'modelFacts',
      'capabilityFacts',
      'exposedCaps',
      'assertCapabilities',
      'thinkMode',
      'confirmUnknown',
      'confirmUnknownUseCases',
      'confirmDrops',
    ])
  )
    return null;
  const { useCase, thinkMode, confirmUnknown } = value;
  if (
    !isIdentifier(useCase) ||
    !isOneOf(thinkMode, THINK_MODES) ||
    typeof confirmUnknown !== 'boolean'
  )
    return null;
  const modelFacts = readModelFacts(value.modelFacts);
  const capabilityFacts = readRequestCapabilityFacts(value.capabilityFacts);
  const exposedCaps = isCapabilityList(value.exposedCaps);
  if (modelFacts === null || capabilityFacts === null || exposedCaps === null) return null;
  // An empty exposure is a break, not a clear: the backend would hand upstream
  // a nil override and the model's capabilities would derive from its type
  // again — never the empty set the checklist showed (§4.4).
  if (exposedCaps.length === 0) return null;
  // [#459] Neither the exposure (the config's set, for display) nor an
  // assertion (which may name a capability no source has answered) is
  // bounded by the facts' known set. An assertion, when present, is a
  // non-empty canonical list.
  const assertCapabilities = readOptional(value, 'assertCapabilities', (raw) => {
    const list = isCapabilityList(raw);
    return list === null || list.length === 0 ? null : list;
  });
  if (assertCapabilities === null) return null;

  // Confirmation arrays are omitted when empty; an explicit [] is a break.
  const confirmUnknownUseCases = readOptional(
    value,
    'confirmUnknownUseCases',
    readSortedIdentifiers
  );
  const confirmDrops = readOptional(value, 'confirmDrops', readDropFields);
  if (confirmUnknownUseCases === null || confirmDrops === null) return null;
  return {
    kind: 'route',
    useCase,
    ...names,
    ...(note.present ? { note: note.value } : {}),
    modelFacts,
    capabilityFacts,
    exposedCaps,
    ...(assertCapabilities.present ? { assertCapabilities: assertCapabilities.value } : {}),
    thinkMode,
    confirmUnknown,
    ...(confirmUnknownUseCases.present
      ? { confirmUnknownUseCases: confirmUnknownUseCases.value }
      : {}),
    ...(confirmDrops.present ? { confirmDrops: confirmDrops.value } : {}),
  };
}

function readChange(value: unknown): Change | RoleBinding | null {
  if (!isRecord(value)) return null;
  switch (value.kind) {
    case 'route':
      return readRouteChange(value);
    case 'route-unassign':
      if (!hasOnlyKeys(value, ['kind', 'useCase']) || !isIdentifier(value.useCase)) return null;
      return { kind: 'route-unassign', useCase: value.useCase };
    case 'provider-add': {
      if (!hasOnlyKeys(value, ['kind', 'name', 'endpoint', 'apiFormat', 'listAfterApply']))
        return null;
      if (!isIdentifier(value.name) || !isEndpoint(value.endpoint)) return null;
      const apiFormat = readOptional(value, 'apiFormat', (entry) =>
        isOneOf(entry, API_FORMATS) ? entry : null
      );
      if (apiFormat === null) return null;
      if (
        hasPresentKey(value, 'listAfterApply') &&
        (value.listAfterApply !== true ||
          !apiFormat.present ||
          !listingEndpoint(value.endpoint) ||
          listingKind(value.endpoint, apiFormat.value) === 'none')
      )
        return null;
      return {
        kind: 'provider-add',
        ...(value.listAfterApply === true ? { listAfterApply: true as const } : {}),
        name: value.name,
        endpoint: value.endpoint,
        ...(apiFormat.present ? { apiFormat: apiFormat.value } : {}),
      };
    }
    case 'provider-update': {
      if (!hasOnlyKeys(value, ['kind', 'name', 'endpoint', 'apiFormat'])) return null;
      if (!isIdentifier(value.name)) return null;
      const endpoint = readOptional(value, 'endpoint', (entry) =>
        isEndpoint(entry) ? entry : null
      );
      const apiFormat = readOptional(value, 'apiFormat', (entry) =>
        isOneOf(entry, API_FORMATS) ? entry : null
      );
      if (endpoint === null || apiFormat === null) return null;
      // An update that touches nothing is not a change.
      if (!endpoint.present && !apiFormat.present) return null;
      return {
        kind: 'provider-update',
        name: value.name,
        ...(endpoint.present ? { endpoint: endpoint.value } : {}),
        ...(apiFormat.present ? { apiFormat: apiFormat.value } : {}),
      };
    }
    case 'provider-remove': {
      if (!hasOnlyKeys(value, ['kind', 'name', 'deleteStoredKey']) || !isIdentifier(value.name))
        return null;
      const hasDelete = hasPresentKey(value, 'deleteStoredKey');
      if (hasDelete && value.deleteStoredKey !== true) return null;
      return {
        kind: 'provider-remove',
        name: value.name,
        ...(hasDelete ? { deleteStoredKey: true as const } : {}),
      };
    }
    case 'provider-key-set':
    case 'provider-key-clear':
    case 'provider-key-migrate':
      if (!hasOnlyKeys(value, ['kind', 'name']) || !isIdentifier(value.name)) return null;
      return { kind: value.kind, name: value.name };
    case 'role-remove':
      if (!hasOnlyKeys(value, ['kind', 'role']) || !isIdentifier(value.role)) return null;
      return { kind: 'role-remove', role: value.role };
    default:
      return null;
  }
}

/**
 * The §3.3 stable change identity, `<namespace>:<identity>` — the one
 * identity vocabulary, shared by duplicate detection here and by the drop-set
 * change ids the backend reports. One id per semantic target, never one per
 * change kind.
 */
export function changeStableID(change: Change | RoleBinding): string {
  switch (change.kind) {
    case 'route':
    case 'route-unassign':
      return `route:${change.useCase}`;
    case 'provider-add':
    case 'provider-update':
    case 'provider-remove':
      return `provider:${change.name}`;
    case 'provider-key-set':
    case 'provider-key-clear':
    case 'provider-key-migrate':
      return `provider-key:${change.name}`;
    case 'role-remove':
      return `role:${change.role}`;
  }
}

function changesAreConsistent(
  changes: readonly (Change | RoleBinding)[],
  keys: Record<string, string>
): boolean {
  const identities = new Set<string>();
  const newRoles = new Set<string>();
  const keySets = new Set<string>();
  const removedProviders = new Set<string>();
  const keyedProviders = new Set<string>();
  const migratedProviders = new Set<string>();
  const endpointUpdatedProviders = new Set<string>();
  for (const change of changes) {
    if (change.kind === 'route' && 'newRole' in change && change.newRole) {
      if (newRoles.has(change.newRole)) return false;
      newRoles.add(change.newRole);
    }
    const identity = changeStableID(change);
    if (identities.has(identity)) return false;
    identities.add(identity);
    if (change.kind === 'provider-update' && change.endpoint !== undefined) {
      endpointUpdatedProviders.add(change.name);
    }
    if (change.kind === 'provider-remove') removedProviders.add(change.name);
    if (change.kind === 'provider-key-set') {
      keySets.add(change.name);
      keyedProviders.add(change.name);
    }
    if (change.kind === 'provider-key-clear') keyedProviders.add(change.name);
    if (change.kind === 'provider-key-migrate') {
      keyedProviders.add(change.name);
      migratedProviders.add(change.name);
    }
  }
  // Removing a provider and touching its key in the same Apply contradict.
  for (const name of removedProviders) if (keyedProviders.has(name)) return false;
  // Moving a file key to the store cannot share an Apply with an endpoint edit.
  for (const name of migratedProviders) if (endpointUpdatedProviders.has(name)) return false;
  // Exact 1:1: every provider-key-set carries one key value, and no other
  // change (and no stray entry) may carry one.
  const keyNames = Object.keys(keys);
  if (keyNames.length !== keySets.size) return false;
  return keyNames.every((name) => keySets.has(name));
}

const KEY_DESTINATIONS: readonly KeyDestination[] = ['store', 'file'];

export function parseSettingsApplyRequest(value: unknown, mode: ApplyMode): SettingsApplyRequest {
  if (!isRecord(value)) return contractError();
  if (!hasOnlyKeys(value, ['targetRevision', 'source', 'changes', 'keys', 'keyDestination']))
    return contractError();

  const hasTargetRevision = hasPresentKey(value, 'targetRevision');
  if (mode === 'apply' && !(hasTargetRevision && isRevision(value.targetRevision)))
    return contractError();
  if (mode === 'create' && hasTargetRevision) return contractError();

  const source = readApplySource(value.source);
  if (source === null) return contractError();
  // Create establishes a document that does not exist yet, so there is no
  // applied source to copy from.
  if (mode === 'create' && source.kind === 'applied') return contractError();

  const changes = readCappedArray(value.changes, MAX_PROJECTION_ENTRIES, readChange);
  if (changes === null) return contractError();
  // An empty change set is a write only from a profile source: the loaded,
  // scrubbed profile document IS the change (§3.3 makes a source replacement
  // dirty on its own). An applied source with no change asks for nothing, and a
  // blank one cannot form a BootstrapSpec. Mirrors internal/ai's rule exactly.
  if (changes.length === 0 && source.kind !== 'profile') return contractError();

  const rawKeys = value.keys;
  if (!isRecord(rawKeys) || Object.keys(rawKeys).length > MAX_PROJECTION_ENTRIES)
    return contractError();
  for (const [name, keyValue] of Object.entries(rawKeys)) {
    if (!isIdentifier(name) || !isKeyValue(keyValue)) return contractError();
  }
  // Spread, never per-key assignment: `keys['__proto__'] = v` would invoke the
  // prototype setter and silently drop the entry, so a stray "__proto__" key
  // would pass the 1:1 check here while Go's map still carries it. Spread
  // creates own data properties, so both sides see the same key set.
  const keys = { ...rawKeys } as Record<string, string>;
  if (!changesAreConsistent(changes, keys)) return contractError();

  const hasLiteralKey = Object.values(keys).some((v) => !v.includes('${'));
  const hasKeyDestination = hasPresentKey(value, 'keyDestination');
  let keyDestination: KeyDestination | undefined;
  if (hasLiteralKey) {
    if (!hasKeyDestination || !isOneOf(value.keyDestination, KEY_DESTINATIONS))
      return contractError();
    keyDestination = value.keyDestination;
  } else if (hasKeyDestination) {
    return contractError();
  }

  return {
    ...(hasTargetRevision ? { targetRevision: value.targetRevision as string } : {}),
    source,
    changes,
    keys,
    ...(keyDestination !== undefined ? { keyDestination } : {}),
  };
}

export function parseConfirmSettingsApplyRequest(
  value: unknown,
  mode: ApplyMode
): ConfirmSettingsApplyRequest {
  if (!isRecord(value)) return contractError();
  if (!hasOnlyKeys(value, ['challengeToken', 'request'])) return contractError();
  if (!isChallengeToken(value.challengeToken)) return contractError();
  return {
    challengeToken: value.challengeToken,
    request: parseSettingsApplyRequest(value.request, mode),
  };
}

// ---------------------------------------------------------------------------
// Result validation
// ---------------------------------------------------------------------------

/** Which optional members each status owns; every other member must be absent. */
const RESULT_MEMBERS: Record<string, readonly string[]> = {
  applied: ['projection', 'warning', 'credentialOutcome', 'listingOutcomes'],
  consent_required: ['challenge'],
  drop_confirmation_required: ['drops'],
  conflict: ['conflict', 'projection', 'consentOutcome', 'credentialOutcome'],
  diagnostics: ['diagnostics', 'consentOutcome', 'credentialOutcome'],
  busy: [],
  limited: ['diagnostics'],
};

const CONSENT_OUTCOMES: readonly ConsentOutcome[] = ['unchanged', 'recorded', 'uncertain'];
const CONFLICT_KINDS: readonly ApplyConflictKind[] = ['target', 'profile_source', 'challenge'];

function readApplyDestination(value: unknown): ApplyDestination | null {
  if (!isRecord(value)) return null;
  if (!hasOnlyKeys(value, ['provider', 'model', 'endpoint', 'classification', 'provenance']))
    return null;
  const { provider, model, endpoint, classification } = value;
  if (!isIdentifier(provider) || !isEndpoint(endpoint)) return null;
  // A recommendation entry names a provider and NO model, so "" is a value
  // here and not an absence — the only field in this document where it is.
  if (model !== '' && !isIdentifier(model)) return null;
  if (classification !== 'remote') return null;
  const provenance = readCappedArray(value.provenance, MAX_PROJECTION_ENTRIES, (hop) =>
    isCleanIdentifier(hop, MAX_PROVENANCE_HOP_BYTES) && hop !== '' ? hop : null
  );
  if (provenance === null || provenance.length === 0) return null;
  return { provider, model, endpoint, classification, provenance };
}

function readApplyChallenge(value: unknown): ApplyChallenge | null {
  if (!isRecord(value)) return null;
  if (!hasOnlyKeys(value, ['token', 'expiresAt', 'destinations'])) return null;
  if (!isChallengeToken(value.token)) return null;
  // A Unix-millisecond instant: positive and exactly representable.
  if (!Number.isSafeInteger(value.expiresAt) || (value.expiresAt as number) < 1) return null;
  // A challenge listing NO destination is not a consent question at all.
  const destinations = readCappedArray(
    value.destinations,
    MAX_PROJECTION_ENTRIES,
    readApplyDestination
  );
  if (destinations === null || destinations.length === 0) return null;
  return { token: value.token, expiresAt: value.expiresAt as number, destinations };
}

function parseListingOutcomes(value: unknown): ListingOutcome[] {
  const outcomes = readCappedArray(value, MAX_PROJECTION_ENTRIES, (row) => {
    if (
      !isRecord(row) ||
      !hasOnlyKeys(row, ['provider', 'outcome']) ||
      !isIdentifier(row.provider) ||
      !isOneOf(row.outcome, LISTING_OUTCOMES)
    )
      return null;
    return { provider: row.provider, outcome: row.outcome };
  });
  if (!outcomes?.length || new Set(outcomes.map((row) => row.provider)).size !== outcomes.length)
    return contractError();
  return outcomes;
}

export function parseRefreshGolemProviderModelsResult(
  value: unknown
): RefreshGolemProviderModelsResult {
  if (!isRecord(value)) return contractError();
  const { status } = value;
  switch (status) {
    case 'busy':
    case 'conflict':
    case 'unavailable':
    case 'uncertain':
      if (!hasOnlyKeys(value, ['status'])) return contractError();
      return { status };
    case 'consent_required': {
      if (!hasOnlyKeys(value, ['status', 'challenge'])) return contractError();
      const challenge = readApplyChallenge(value.challenge);
      if (!challenge || challenge.destinations.length !== 1) return contractError();
      const [destination] = challenge.destinations;
      if (
        destination.model !== '' ||
        destination.provenance.length !== 1 ||
        !isOneOf(destination.provenance[0], ['listing/openai-compat', 'listing/ollama']) ||
        !listingEndpoint(destination.endpoint)
      )
        return contractError();
      return { status, challenge };
    }
    case 'completed': {
      if (!hasOnlyKeys(value, ['status', 'projection', 'listingOutcomes'])) return contractError();
      const outcomes = parseListingOutcomes(value.listingOutcomes);
      if (outcomes.length !== 1) return contractError();
      return {
        status,
        projection: parseSettingsProjection(value.projection),
        listingOutcomes: [outcomes[0]],
      };
    }
    default:
      return contractError();
  }
}

export function parseReadGolemListingPageResult(value: unknown): ReadGolemListingPageResult {
  if (!isRecord(value)) return contractError();
  const { status, next } = value;
  if ((status === 'conflict' || status === 'unavailable') && hasOnlyKeys(value, ['status']))
    return { status };
  if (status !== 'ok' || !hasOnlyKeys(value, ['status', 'models', 'next', 'choices']))
    return contractError();
  const models = readListedModels(value.models);
  if (!models?.length) return contractError();
  const choices = hasPresentKey(value, 'choices') ? readChoices(value.choices, models) : undefined;
  if (choices === null) return contractError();
  const page = { models, ...(choices ? { choices } : {}) };
  if (next === undefined) return { status, ...page };
  if (models.length !== MAX_LISTING_MODELS || !isListingCursor(next)) return contractError();
  return { status, ...page, next };
}

function readDropSets(value: unknown): ChangeDropSet[] | null {
  const drops = readCappedArray(value, MAX_PROJECTION_ENTRIES, (entry) => {
    if (!isRecord(entry) || !hasOnlyKeys(entry, ['changeId', 'fields'])) return null;
    if (!isChangeID(entry.changeId)) return null;
    const fields = readDropFields(entry.fields);
    return fields === null ? null : { changeId: entry.changeId, fields };
  });
  if (drops === null || drops.length === 0) return null;
  return new Set(drops.map((drop) => drop.changeId)).size === drops.length ? drops : null;
}

function readResultDiagnostics(value: unknown, blockingOnly: boolean): SettingsDiagnostic[] | null {
  const diagnostics = readCappedArray(value, MAX_DIAGNOSTICS, readSettingsDiagnostic);
  if (diagnostics === null || diagnostics.length === 0) return null;
  if (blockingOnly && diagnostics.some((diagnostic) => !diagnostic.blocking)) return null;
  const order = (a: SettingsDiagnostic, b: SettingsDiagnostic): number =>
    (a.blocking === b.blocking ? 0 : a.blocking ? -1 : 1) ||
    compareString(a.code, b.code) ||
    compareString(a.subjectKind, b.subjectKind) ||
    compareString(a.subjectName, b.subjectName);
  return isStrictlyOrdered(diagnostics, order) ? diagnostics : null;
}

const CREDENTIAL_OUTCOMES: readonly CredentialOutcome[] = [
  'unchanged',
  'applied',
  'partial',
  'uncertain',
];

function readOptionalCredentialOutcome(
  value: Record<string, unknown>
): CredentialOutcome | undefined {
  if (!hasPresentKey(value, 'credentialOutcome')) return undefined;
  if (!isOneOf(value.credentialOutcome, CREDENTIAL_OUTCOMES)) return contractError();
  return value.credentialOutcome;
}

export function parseSettingsApplyResult(value: unknown): SettingsApplyResult {
  if (!isRecord(value) || typeof value.status !== 'string') return contractError();
  // Own properties only: a plain object inherits `toString`, `constructor` and
  // friends, so an unguarded lookup would answer a FUNCTION for
  // `status: "toString"` and then throw a TypeError on the spread below —
  // a crash where the contract calls for a refusal.
  if (!Object.hasOwn(RESULT_MEMBERS, value.status)) return contractError();
  const members = RESULT_MEMBERS[value.status];
  if (!hasOnlyKeys(value, ['status', ...members])) return contractError();

  switch (value.status) {
    case 'applied': {
      if (!hasPresentKey(value, 'projection')) return contractError();
      const projection = parseSettingsProjection(value.projection);
      const credentialOutcome = readOptionalCredentialOutcome(value);
      const listingOutcomes = hasPresentKey(value, 'listingOutcomes')
        ? parseListingOutcomes(value.listingOutcomes)
        : undefined;
      const hasWarning = hasPresentKey(value, 'warning');
      if (hasWarning && value.warning !== 'durability_uncertain') return contractError();
      return {
        status: 'applied',
        projection,
        ...(hasWarning ? { warning: 'durability_uncertain' as const } : {}),
        ...(listingOutcomes ? { listingOutcomes } : {}),
        ...(credentialOutcome !== undefined ? { credentialOutcome } : {}),
      };
    }
    case 'consent_required': {
      const challenge = readApplyChallenge(value.challenge);
      if (challenge === null) return contractError();
      return { status: 'consent_required', challenge };
    }
    case 'drop_confirmation_required': {
      const drops = readDropSets(value.drops);
      if (drops === null) return contractError();
      return { status: 'drop_confirmation_required', drops };
    }
    case 'conflict': {
      if (!isOneOf(value.conflict, CONFLICT_KINDS)) return contractError();
      if (!isOneOf(value.consentOutcome, CONSENT_OUTCOMES)) return contractError();
      const conflict = value.conflict;
      const consentOutcome = value.consentOutcome;
      const credentialOutcome = readOptionalCredentialOutcome(value);
      return {
        status: 'conflict',
        conflict,
        ...(hasPresentKey(value, 'projection')
          ? { projection: parseSettingsProjection(value.projection) }
          : {}),
        consentOutcome,
        ...(credentialOutcome !== undefined ? { credentialOutcome } : {}),
      };
    }
    case 'diagnostics': {
      if (!isOneOf(value.consentOutcome, CONSENT_OUTCOMES)) return contractError();
      const diagnostics = readResultDiagnostics(value.diagnostics, true);
      if (diagnostics === null) return contractError();
      const credentialOutcome = readOptionalCredentialOutcome(value);
      return {
        status: 'diagnostics',
        diagnostics,
        consentOutcome: value.consentOutcome,
        ...(credentialOutcome !== undefined ? { credentialOutcome } : {}),
      };
    }
    case 'busy':
      return { status: 'busy' };
    case 'limited': {
      // Limited keeps the projection's blocking semantics: a non-blocking
      // "this document is not editable" notice is exactly what it carries.
      const diagnostics = readResultDiagnostics(value.diagnostics, false);
      if (diagnostics === null) return contractError();
      return { status: 'limited', diagnostics };
    }
    default:
      return contractError();
  }
}

const GRANT_STATUSES: readonly DestinationGrantsStatus[] = [
  'none',
  'consent_required',
  'granted',
  'uncertain',
  'conflict',
  'busy',
  'unavailable',
  'config_invalid',
];

/**
 * The grant-only result (spec D13). It authorizes no document write, so it
 * carries exactly one optional member: the challenge, present iff the status
 * is `consent_required`. A projection, diagnostics, or a conflict kind riding
 * along is a contract break, not a harmless extra.
 */
export function parseDestinationGrantsResult(value: unknown): DestinationGrantsResult {
  if (!isRecord(value)) return contractError();
  if (!isOneOf(value.status, GRANT_STATUSES)) return contractError();
  const status = value.status;
  if (!hasOnlyKeys(value, status === 'consent_required' ? ['status', 'challenge'] : ['status']))
    return contractError();
  if (status !== 'consent_required') return { status };
  const challenge = readApplyChallenge(value.challenge);
  if (challenge === null) return contractError();
  return { status, challenge };
}

export function parseCancelSettingsApplyResult(value: unknown): CancelSettingsApplyResult {
  if (!isRecord(value) || !hasOnlyKeys(value, ['status']) || value.status !== 'cancelled')
    return contractError();
  return { status: 'cancelled' };
}

/**
 * A draft is exactly a projection minus sourceOrigin and revision, so their
 * PRESENCE is a contract break and the remaining rules are checked once, by
 * the projection validator, with the two omitted members supplied here.
 */
export function parseProfileDraftProjection(value: unknown): ProfileDraftProjection {
  if (!isRecord(value)) return contractError();
  if (
    !hasOnlyKeys(value, [
      'state',
      'readOnly',
      'editable',
      'capabilityStore',
      'routes',
      'models',
      'providers',
      'diagnostics',
    ])
  )
    return contractError();
  if (value.state !== 'ready' && value.state !== 'limited') return contractError();
  const state = value.state;
  const projection = parseSettingsProjection({
    ...value,
    sourceOrigin: 'none',
    revision: '0'.repeat(64),
  });
  // Every loaded draft is credential-free: the loader clears every provider
  // key before the preview is built.
  if (
    projection.providers.some(
      (provider) =>
        provider.credentialState !== 'none' ||
        provider.credentialSource !== 'none' ||
        provider.keyMigratable ||
        provider.listingState !== undefined ||
        provider.listingFailure !== undefined ||
        provider.listing !== undefined
    ) ||
    projection.models.some((model) => model.access !== undefined)
  )
    return contractError();
  return {
    state,
    ...(projection.capabilityStore !== undefined
      ? { capabilityStore: projection.capabilityStore }
      : {}),
    readOnly: projection.readOnly,
    editable: projection.editable,
    routes: projection.routes,
    models: projection.models,
    providers: projection.providers,
    diagnostics: projection.diagnostics,
  };
}

function readProfileDiagnostics(value: unknown): ProfileDiagnostic[] | null {
  const diagnostics = readCappedArray(value, MAX_PROJECTION_ENTRIES, (entry) => {
    if (!isRecord(entry) || !hasOnlyKeys(entry, ['code', 'profileId'])) return null;
    if (!isOneOf(entry.code, PROFILE_DIAGNOSTIC_CODES)) return null;
    const profileId = readOptional(entry, 'profileId', (raw) => (isProfileID(raw) ? raw : null));
    if (profileId === null) return null;
    return {
      code: entry.code,
      ...(profileId.present ? { profileId: profileId.value } : {}),
    };
  });
  if (diagnostics === null || diagnostics.length === 0) return null;
  return diagnostics;
}

export function parseGolemProfileLoadResult(value: unknown): GolemProfileLoadResult {
  if (!isRecord(value)) return contractError();
  switch (value.status) {
    case 'loaded': {
      if (!hasOnlyKeys(value, ['status', 'profileId', 'sourceRevision', 'projection']))
        return contractError();
      if (!isProfileID(value.profileId) || !isRevision(value.sourceRevision))
        return contractError();
      if (!hasPresentKey(value, 'projection')) return contractError();
      return {
        status: 'loaded',
        profileId: value.profileId,
        sourceRevision: value.sourceRevision,
        projection: parseProfileDraftProjection(value.projection),
      };
    }
    case 'diagnostics': {
      if (!hasOnlyKeys(value, ['status', 'diagnostics'])) return contractError();
      const diagnostics = readProfileDiagnostics(value.diagnostics);
      if (diagnostics === null) return contractError();
      return { status: 'diagnostics', diagnostics };
    }
    default:
      return contractError();
  }
}

// ---------------------------------------------------------------------------
// Slice C profile transport (§5.6): the list projection and the SaveAs
// request/result behind ListGolemProfiles / SaveGolemProfileAs.
// ---------------------------------------------------------------------------

const USER_PROFILE_ID = /^user\/[a-z0-9][a-z0-9-]{0,63}$/;
/** The §5.6 user-profile grammar; the save flow writes only this namespace. */
export const isUserProfileID = (value: unknown): value is string =>
  typeof value === 'string' && USER_PROFILE_ID.test(value);
/** The slug half of the grammar, for the inline name field ('user/' is fixed). */
export const PROFILE_SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;

export interface ProfileInfo {
  id: string;
  description?: string;
  curated: boolean;
  revision?: string;
}

export type GolemProfileListResult =
  | { status: 'loaded'; profiles: ProfileInfo[] }
  | { status: 'limited'; profiles: ProfileInfo[] }
  | { status: 'diagnostics'; diagnostics: ProfileDiagnostic[] };

export interface SaveGolemProfileAsRequest {
  id: string;
  expectedRevision?: string;
  appliedRevision: string;
}

export type GolemProfileSaveResult =
  | {
      status: 'saved';
      profile: { id: string; revision: string };
      warning?: 'durability_uncertain';
    }
  | { status: 'conflict'; conflict: 'active_revision' | 'profile_target' }
  | { status: 'diagnostics'; diagnostics: ProfileDiagnostic[] };

function readProfileInfo(value: unknown): ProfileInfo | null {
  if (!isRecord(value) || !hasOnlyKeys(value, ['id', 'description', 'curated', 'revision']))
    return null;
  if (!isProfileID(value.id) || typeof value.curated !== 'boolean') return null;
  // §4.8: the curated flag must agree with the namespace.
  if (value.curated !== value.id.startsWith('curated/')) return null;
  const description = readOptional(value, 'description', (entry) =>
    // The producer sanitizes Cc/Cf to U+FFFD; this boundary is independent (§5.6),
    // so a control or format rune in a description is a break here too.
    isBoundedString(entry, MAX_PROFILE_DESCRIPTION_BYTES) &&
    entry !== '' &&
    !FORBIDDEN_IDENTIFIER_RUNES.test(entry)
      ? entry
      : null
  );
  if (description === null) return null;
  const revision = readOptional(value, 'revision', (entry) => (isRevision(entry) ? entry : null));
  if (revision === null) return null;
  return {
    id: value.id,
    curated: value.curated,
    ...(description.present ? { description: description.value } : {}),
    ...(revision.present ? { revision: revision.value } : {}),
  };
}

function readProfileInfos(value: unknown): ProfileInfo[] | null {
  const profiles = readCappedArray(value, MAX_PROJECTION_ENTRIES, readProfileInfo);
  if (profiles === null) return null;
  // §5.6: ascending UTF-8 byte order and duplicate-free — which also puts the
  // curated block before the user block ('c' < 'u').
  return isStrictlyOrdered(
    profiles.map((profile) => profile.id),
    compareString
  )
    ? profiles
    : null;
}

export function parseGolemProfileListResult(value: unknown): GolemProfileListResult {
  if (!isRecord(value)) return contractError();
  switch (value.status) {
    case 'loaded':
    case 'limited': {
      if (!hasOnlyKeys(value, ['status', 'profiles'])) return contractError();
      const profiles = readProfileInfos(value.profiles);
      if (profiles === null) return contractError();
      return { status: value.status, profiles };
    }
    case 'diagnostics': {
      if (!hasOnlyKeys(value, ['status', 'diagnostics'])) return contractError();
      const diagnostics = readProfileDiagnostics(value.diagnostics);
      if (diagnostics === null) return contractError();
      return { status: 'diagnostics', diagnostics };
    }
    default:
      return contractError();
  }
}

/**
 * Validated on the way OUT as well as in: buildSaveRequest callers route
 * through this parser so a drafting bug fails at the boundary that produced
 * it. Absent expectedRevision is create-only; §5.3 forbids the empty-string
 * sentinel, so present-and-invalid (including '') is a contract break.
 */
export function parseSaveGolemProfileAsRequest(value: unknown): SaveGolemProfileAsRequest {
  if (!isRecord(value) || !hasOnlyKeys(value, ['id', 'expectedRevision', 'appliedRevision']))
    return contractError();
  if (!isUserProfileID(value.id) || !isRevision(value.appliedRevision)) return contractError();
  const expected = readOptional(value, 'expectedRevision', (entry) =>
    isRevision(entry) ? entry : null
  );
  if (expected === null) return contractError();
  return {
    id: value.id,
    appliedRevision: value.appliedRevision,
    ...(expected.present ? { expectedRevision: expected.value } : {}),
  };
}

const SAVE_CONFLICT_KINDS = ['active_revision', 'profile_target'] as const;

export function parseGolemProfileSaveResult(value: unknown): GolemProfileSaveResult {
  if (!isRecord(value)) return contractError();
  switch (value.status) {
    case 'saved': {
      if (!hasOnlyKeys(value, ['status', 'profile', 'warning'])) return contractError();
      const profile = value.profile;
      if (!isRecord(profile) || !hasOnlyKeys(profile, ['id', 'revision'])) return contractError();
      if (!isUserProfileID(profile.id) || !isRevision(profile.revision)) return contractError();
      const warning = readOptional(value, 'warning', (entry) =>
        entry === 'durability_uncertain' ? entry : null
      );
      if (warning === null) return contractError();
      return {
        status: 'saved',
        profile: { id: profile.id, revision: profile.revision },
        ...(warning.present ? { warning: warning.value } : {}),
      };
    }
    case 'conflict': {
      if (!hasOnlyKeys(value, ['status', 'conflict'])) return contractError();
      if (!isOneOf(value.conflict, SAVE_CONFLICT_KINDS)) return contractError();
      return { status: 'conflict', conflict: value.conflict };
    }
    case 'diagnostics': {
      if (!hasOnlyKeys(value, ['status', 'diagnostics'])) return contractError();
      const diagnostics = readProfileDiagnostics(value.diagnostics);
      if (diagnostics === null) return contractError();
      return { status: 'diagnostics', diagnostics };
    }
    default:
      return contractError();
  }
}

// ---------------------------------------------------------------------------
// Draft model (§3.3)
//
// The draft is the request-in-progress: a source, the staged changes keyed by
// their stable identity, and the ids a conflict left waiting for review. It
// holds no key VALUES — those live in a caller-owned ref behind KeyVault — and
// no projection: the base projection is passed in where it is needed, so one
// draft can be projected over a reloaded document without being rebuilt.
// ---------------------------------------------------------------------------

export interface Draft {
  targetRevision?: string;
  source: ApplySource;
  changes: Change[];
  /**
   * Stable ids a conflict or an unknown outcome retained. Apply stays disabled
   * until each is re-staged or discarded (§4.6) — never auto-dropped, never
   * auto-rebased.
   */
  needsReview: string[];
}

export const cleanDraft = (targetRevision?: string): Draft => ({
  ...(targetRevision === undefined ? {} : { targetRevision }),
  source: { kind: 'applied' },
  changes: [],
  needsReview: [],
});

/** The prefix of the §3.3 key identity, the one namespace keys ever occupy. */
const KEY_IDENTITY_PREFIX = 'provider-key:';

/**
 * The Firn use-case capability floor table, mirroring
 * internal/ai/settings.go's firnUseCaseFloors. A drift test reads the shared
 * fixture (internal/ai/testdata/settings_use_case_floors.json) that pins the Go
 * table and compares it to this one, so the two cannot diverge silently.
 */
export const USE_CASE_FLOORS: ReadonlyMap<string, readonly CapabilityName[]> = new Map<
  string,
  readonly CapabilityName[]
>([
  ['agent', ['chat', 'stream', 'tool_call']],
  ['analysis', ['chat', 'stream']],
  ['chat', ['chat', 'stream']],
  ['embedding', ['embed']],
  ['planning', ['chat', 'stream', 'tool_call']],
]);

/**
 * What a model type derives when no explicit capability list is authored —
 * go-llm's derivedCapabilitiesByType, mirrored from
 * `internal/ai/testdata/settings_type_capabilities.json` (the Go test pins
 * the fixture to go-llm). Since #459 it seeds a listless model's checklist and
 * the type floor an openai-compat provider answers (routeFactsOf); whether a
 * list is written is the change's `assertCapabilities`, never a difference
 * from this set.
 */
export const TYPE_DERIVED_CAPABILITIES: Record<ModelType, readonly CapabilityName[]> = {
  dense: ['chat', 'generate', 'stream'],
  moe: ['chat', 'generate', 'stream'],
  embedding: ['embed'],
};

/** A use case outside the table has no floor to meet; it needs confirmation. */
export const meetsUseCaseFloor = (useCase: string, caps: readonly CapabilityName[]): boolean =>
  (USE_CASE_FLOORS.get(useCase) ?? []).every((cap) => caps.includes(cap));

// ---------------------------------------------------------------------------
// Key lifecycle (plan amendment 12)
// ---------------------------------------------------------------------------

/**
 * Dumb storage plus lifecycle over the caller's `useRef<Map<string,string>>`.
 *
 * The vault validates NOTHING and never silently drops an entry: a non-empty,
 * bounded literal or well-formed `${NAME}` reference is enforced in
 * ProviderEditor before `set`, and the rejection is surfaced at the input.
 * `extractForApply` never clears, because Confirm resends the complete request;
 * the ONLY clearing path is `settleDraft`'s terminal table below.
 *
 * A stray entry is never skipped: `extractForApply` hands the whole map to
 * `parseSettingsApplyRequest`, whose exact 1:1 rule fails the Apply loudly.
 *
 * #435: each entry also records whether it was staged while the editor showed
 * the credential store as its destination. A literal goes only where the user
 * was told it would go, so Apply's destination comes from these records
 * (`literalDestinations`), never from the store's state at Apply.
 */
export class KeyVault {
  /** Names whose value was staged while the store was the destination shown. */
  private readonly sawStore = new Set<string>();

  constructor(private readonly entries: Map<string, string>) {}

  set(name: string, value: string, sawStore: boolean): void {
    this.entries.set(name, value);
    if (sawStore) this.sawStore.add(name);
    else this.sawStore.delete(name);
  }

  delete(name: string): void {
    this.entries.delete(name);
    this.sawStore.delete(name);
  }

  clear(): void {
    this.entries.clear();
    this.sawStore.clear();
  }

  has(name: string): boolean {
    return this.entries.has(name);
  }

  /**
   * Each staged LITERAL and the destination shown when it was staged; a
   * reference goes to models.json wherever the store is, so it is not listed.
   */
  literalDestinations(): Map<string, KeyDestination> {
    return new Map(
      [...this.entries]
        .filter(([, value]) => !value.includes('${'))
        .map(([name]) => [name, this.sawStore.has(name) ? 'store' : 'file'])
    );
  }

  /**
   * The request `keys` map. Object.fromEntries creates own data properties, so
   * a provider literally named `__proto__` stays visible to the 1:1 check.
   */
  extractForApply(): Record<string, string> {
    return Object.fromEntries(this.entries);
  }
}

// ---------------------------------------------------------------------------
// Reducer
//
// Every vault mutation reachable from here is an idempotent delete or clear, so
// a React StrictMode double-invoked updater cannot corrupt the map. `set` is
// the editor's alone and is never called from a reducer path.
// ---------------------------------------------------------------------------

/** Restaging an identity replaces it; the newest staging is always last. */
export function stageChange(draft: Draft, change: Change, vault: KeyVault): Draft {
  const identity = changeStableID(change);
  // Removing a provider evicts its staged key change (§3.3); staging a key
  // clear replaces a pending set, so its value goes too.
  const evictedProvider =
    change.kind === 'provider-remove' ||
    change.kind === 'provider-key-clear' ||
    change.kind === 'provider-key-migrate'
      ? change.name
      : null;
  const evicted = evictedProvider === null ? null : `${KEY_IDENTITY_PREFIX}${evictedProvider}`;
  if (evictedProvider !== null) vault.delete(evictedProvider);
  const changes = draft.changes.filter((staged) => {
    const other = changeStableID(staged);
    return other !== identity && other !== evicted;
  });
  changes.push(change);
  return {
    ...draft,
    changes,
    needsReview: draft.needsReview.filter((id) => id !== identity && id !== evicted),
  };
}

/**
 * Accepts staged changes IN PLACE: each replaces the staged change with its
 * stable id where it stands, and its Needs review marker clears. Unlike
 * `stageChange`, which moves a change to the end, this keeps the staging order
 * that decides which change in a selector group is its authority. A
 * replacement with no staged counterpart is ignored.
 */
export function replaceStagedChanges(draft: Draft, replacements: readonly Change[]): Draft {
  const byId = new Map(replacements.map((change) => [changeStableID(change), change]));
  return {
    ...draft,
    changes: draft.changes.map((change) => byId.get(changeStableID(change)) ?? change),
    needsReview: draft.needsReview.filter((id) => !byId.has(id)),
  };
}

export function unstageChange(draft: Draft, changeId: string, vault: KeyVault): Draft {
  if (changeId.startsWith(KEY_IDENTITY_PREFIX)) {
    vault.delete(changeId.slice(KEY_IDENTITY_PREFIX.length));
  }
  return {
    ...draft,
    changes: draft.changes.filter((staged) => changeStableID(staged) !== changeId),
    needsReview: draft.needsReview.filter((id) => id !== changeId),
  };
}

/**
 * A source replacement is destructive (§4.6a): the draft and every key ref
 * clear through the one terminal path before the new source is adopted.
 */
export function replaceSource(draft: Draft, source: ApplySource, vault: KeyVault): Draft {
  return { ...settleDraft(draft, { kind: 'discard' }, vault), source };
}

/** Adopts the revision of a freshly reloaded document. */
export const setTargetRevision = (draft: Draft, targetRevision?: string): Draft => ({
  ...draft,
  ...(targetRevision === undefined ? {} : { targetRevision }),
});

/** §3.3: `changes.length` plus one when the source itself is a replacement. */
export const draftChangeCount = (draft: Draft): number =>
  draft.changes.length + (draft.source.kind === 'applied' ? 0 : 1);

export const isDraftDirty = (draft: Draft): boolean => draftChangeCount(draft) > 0;

export const canApplyDraft = (draft: Draft): boolean =>
  isDraftDirty(draft) && draft.needsReview.length === 0;

// ---------------------------------------------------------------------------
// The central terminal-transition table (§5.6)
// ---------------------------------------------------------------------------

export type DraftEvent =
  | { kind: 'result'; result: SettingsApplyResult }
  /** The consent challenge outlived its `expiresAt`. */
  | { kind: 'expired' }
  /** The user cancelled the challenge, or Cancel settled. */
  | { kind: 'cancelled' }
  /** Discard draft. */
  | { kind: 'discard' }
  /** The surface is going away: unmount, tab close, app quit. */
  | { kind: 'teardown' }
  /** Transport rejection — the outcome of the write is UNKNOWN. */
  | { kind: 'rejected' };

/**
 * The three nonterminal results keep key refs alive: each one is answered by
 * resending the same request.
 */
const KEY_RETAINING_STATUSES = ['consent_required', 'drop_confirmation_required', 'busy'] as const;

/**
 * #435: a diagnostics result keeps the keys AND every change (provider-key-*
 * included) whenever Apply can be retried safely:
 * - it carries a credentialOutcome, so the store was reached: whatever it did,
 *   resending the same request finishes the job (a set or delete repeats
 *   harmlessly) and the user never has to retype a key the store may hold;
 * - or the store's loss stopped one provider's move or stored-key delete
 *   (key_destination_changed naming that provider): no key was refused, and the
 *   user can undo that one change or Apply once the store is back.
 * A request-wide key_destination_changed still drops the keys: they were typed
 * under the store's copy, and must be retyped under the plaintext warning.
 * Everything else — applied, conflict, other diagnostics, limited, expiry,
 * cancel, Discard, teardown, and a transport rejection — is terminal for keys.
 */
export const retainsKeys = (event: DraftEvent): boolean => {
  if (event.kind !== 'result') return false;
  const result = event.result;
  if (isOneOf(result.status, KEY_RETAINING_STATUSES)) return true;
  if (result.status !== 'diagnostics') return false;
  const destinationChanged = result.diagnostics.filter(
    (diagnostic) => diagnostic.code === 'key_destination_changed'
  );
  if (destinationChanged.some((diagnostic) => diagnostic.subjectName === '')) return false;
  return result.credentialOutcome !== undefined || destinationChanged.length > 0;
};

function retainNonKeyChanges(draft: Draft, review: boolean): Draft {
  const changes = draft.changes.filter(
    (change) => !changeStableID(change).startsWith(KEY_IDENTITY_PREFIX)
  );
  const identities = changes.map(changeStableID);
  return {
    ...draft,
    changes,
    needsReview: review ? identities : draft.needsReview.filter((id) => identities.includes(id)),
  };
}

/**
 * The one place a draft settles, and the one place key refs are cleared.
 * Nothing else may call `KeyVault.clear`, so "were the keys dropped?" has
 * exactly one answer per outcome and it is this table.
 */
export function settleDraft(draft: Draft, event: DraftEvent, vault: KeyVault): Draft {
  if (retainsKeys(event)) return draft;
  vault.clear();
  switch (event.kind) {
    case 'discard':
    case 'teardown':
      return cleanDraft(draft.targetRevision);
    case 'rejected':
      // Outcome unknown: the write may already be live, so the old source chip
      // is dropped, the source resets to the active target, and every explicit
      // non-key operation waits for an explicit re-stage or discard (§4.6a).
      return { ...retainNonKeyChanges(draft, true), source: { kind: 'applied' } };
    case 'expired':
    case 'cancelled':
      // Nothing was written. The rows stay staged; only the keys must be
      // re-entered.
      return retainNonKeyChanges(draft, false);
    case 'result':
      switch (event.result.status) {
        case 'applied':
          return cleanDraft(event.result.projection.revision);
        case 'conflict':
          // No automatic merge and no auto-drop: every explicit non-key change
          // survives as `Needs review` (§4.6). The reload the user then chooses
          // supplies the new revision through setTargetRevision.
          return retainNonKeyChanges(draft, true);
        default:
          // diagnostics (the ones retainsKeys does not keep whole) and limited:
          // nothing was written, and the staged rows are still what the user meant.
          return retainNonKeyChanges(draft, false);
      }
  }
}

// ---------------------------------------------------------------------------
// Projected draft
//
// Selector sharing is computed over the BASE projection AND every staged route
// change, because two use cases can be staged onto one provider+model that did
// not share a selector before. The selector-scoped fields are then coalesced
// once per selector, and the unknown-use-case confirmation is derived per
// selector — byte-identical to what internal/ai re-derives, or Apply refuses.
// ---------------------------------------------------------------------------

/**
 * Everything a draft needs from the document it is layered on. Satisfied by
 * both `SettingsProjection` and `ProfileDraftProjection`.
 */
export type DraftBaseProjection = Pick<SettingsProjection, 'routes' | 'models'>;

export interface RowMarkers {
  modified: boolean;
  keyStaged: boolean;
  needsReview: boolean;
  /**
   * [W6] Reached by a model change without its own values changing: a route row
   * through a fallback only, a defined-model row whose selector is overridden.
   * Only those rows ever set it; provider rows never do.
   */
  affected?: boolean;
}

/**
 * [W6] How a staged model change reaches a route row. REACH IS PROJECTED
 * CONFIGURATION — what the row will display after Apply (the projection's
 * override-folded `exposedCapabilities` and per-role `thinkMode`) — never
 * runtime behaviour (the provider bootstrap's selector-level Think is out of
 * scope here).
 * - `edited`: the row has its own staged route change onto the selector.
 * - `same-model`: the row's applied ROLE sits on the selector and its projected
 *   values change (the capability override is per selector; Think only for an
 *   override group), and its final route is still that selector.
 * - `fallback`: a role on the selector OTHER than the row's own applied role
 *   changes and lists it in `routedUseCases` (fallback-inclusive), so what it
 *   falls back to changes. Its own role may share the selector unchanged, or
 *   carry a staged route elsewhere (a retarget keeps the role's fallbacks and a
 *   fork copies them); only a staged unassign leaves every chain.
 * A confirmation-only sibling (a fork's source role's other use cases; an
 * unchanged role) has no reach and no mark.
 */
export type RouteReach = 'edited' | 'same-model' | 'fallback';

export interface ReachEdit {
  role?: string;
  useCase: string;
  /** The applied provider/model this route leaves; null for an override or an unrouted use case. */
  was: { provider: string; model: string } | null;
}

/** What changes for a set of roles on a selector: caps as a union, Think when any differs. */
export interface ReachDelta {
  addedCaps: CapabilityName[];
  removedCaps: CapabilityName[];
  /** The Think an override writes when some role's Think changes; '' = cleared; null = no delta. */
  think: ThinkMode | null;
}

/** One staged selector: what changes on the model and every route it reaches. */
export interface ReachGroup {
  key: string;
  provider: string;
  model: string;
  /** Some applied role already sits on the selector (a join onto an empty one "routes X"). */
  selectorHadRoles: boolean;
  /** Union over the roles on the selector whose projected exposure changes. */
  addedCaps: CapabilityName[];
  removedCaps: CapabilityName[];
  /** The Think an override writes to every role on the selector when some role's Think changes; '' = cleared; null = no delta. */
  think: ThinkMode | null;
  /** The authority's values: what the bar prints for a selector nothing sat on, or that nothing visible changes on. */
  staged: { exposedCaps: CapabilityName[]; thinkMode: ThinkMode };
  /** [#459] What the selector will answer once applied (answersOf the authority). */
  answers: CapabilityAnswers;
  /** [#459] The authority asserts its list: Apply writes it. */
  asserts: boolean;
  /** Staging order. */
  edited: ReachEdit[];
  /** Edited use cases whose applied model is not this selector. Sorted. */
  joins: string[];
  /** Disjoint, sorted. */
  sameModel: string[];
  fallback: string[];
  /**
   * Per fallback use case: the delta of the changed roles that actually list it —
   * never the group's union, which may include roles outside its chain.
   */
  fallbackDeltas: ReadonlyMap<string, ReachDelta>;
  /** Roles on the selector routing nothing whose values change (the override is per selector). Sorted. */
  affectedRoles: string[];
  /**
   * `field value` for each model fact an edited route changes on a role already on
   * the selector (type, parameters, contextWindow, dimensions) — the one visible
   * consequence of a same-name change that is not an override. Sorted, deduped.
   */
  factsChanged: string[];
  /** The first edited route's identity: the group header's jump target. */
  changeId: string;
  /**
   * [#311] Every use case this group's mutations GATE (`selectorGroups`'
   * governed set), sorted: a row's refusal is explained from the groups that
   * gate it, which is wider than the rows whose display changes.
   */
  governed: string[];
}

export interface RouteReachEntry {
  reach: RouteReach;
  group: ReachGroup;
}

export interface ProjectedDraft {
  /** The staged changes, normalized, in staging order — what Apply sends. */
  changes: Change[];
  /** Keyed by use case: edited and same-model rows are `modified`, fallback rows `affected`. */
  routeRows: Map<string, RowMarkers>;
  /** [W6] One group per staged selector, first-staged order. */
  reachGroups: ReachGroup[];
  /** [W6] Use case → its one reach (edited > same-model > fallback across groups). */
  routeReach: Map<string, RouteReachEntry>;
  /** Keyed by role. */
  roleRows: Map<string, RowMarkers>;
  /** Keyed by provider name. */
  providerRows: Map<string, RowMarkers>;
  /**
   * Staged use case → the use cases its selector group can reach: the ones
   * its current role serves, plus the ones the target selector's roles serve
   * when the change overrides or asserts exposure. Sorted. Wider than what
   * changes — a fork leaves the source role's other use cases as they are —
   * so a routing row reads it only to find the staged change whose values it
   * paints; never a floor (`governedUseCases`), a row marker (the reach
   * groups) or the acknowledgement (`confirmUseCases`).
   */
  selectorUseCases: Map<string, string[]>;
  /**
   * [#493] Staged use case → the floorless use cases its selector group must
   * acknowledge: the ones the draft TOUCHES (`touchedUseCasesOf`) that the
   * group's changes reach. Sorted. The backend's `confirmationSets`
   * attributes them the same way, and Apply requires exactly this set.
   */
  confirmUseCases: Map<string, string[]>;
  /**
   * Staged use case → the use cases the change actually GOVERNS (go-llm's
   * `gateRoleEligibility`): the changed one, plus the ones the roles already
   * on the target selector serve under the same override-or-asserted-exposure
   * condition. Sorted. The current role counts only when it sits on that
   * selector. This is the eligibility set: what the picker's floors must
   * read. What a route edit alters is its reach (`editReachFor`). [#493] For
   * an applied source, only agent and the use cases the draft touches: a
   * route the change leaves alone is not this change's to refuse.
   */
  governedUseCases: Map<string, string[]>;
}

// NUL cannot occur inside an identifier (Cc is forbidden), so it separates the
// two halves of the key unambiguously.
const selectorKey = (provider: string, model: string): string => `${provider}\u0000${model}`;

/**
 * Mirrors internal/ai's sameModelFacts: an absent optional fact is the zero
 * value on both sides (the projection omits empty and zero facts).
 *
 * Exported for RouteEditor, which asks the same question the backend's
 * planRouteChanges asks — "is this a real retarget, or a selector override?" —
 * to decide whether hidden model-specific fields are about to be dropped. One
 * definition of the comparison, not two.
 */
export const sameModelFacts = (model: ModelProjection, facts: ModelFacts): boolean =>
  model.provider === facts.provider &&
  model.modelName === facts.model &&
  model.type === facts.type &&
  (model.parameters ?? '') === (facts.parameters ?? '') &&
  (model.contextWindow ?? 0) === (facts.contextWindow ?? 0) &&
  (model.dimensions ?? 0) === (facts.dimensions ?? 0);

/**
 * Whether a staged route change onto `selector` is an OVERRIDE — the same
 * full facts its use case's role already names. That is the one change the
 * backend runs through `SetRoleOverrides`, selector-wide; and since
 * `projectDraft` coalesces a selector group onto its latest change, an
 * override anywhere in the group carries the group's Think to every role on
 * the selector — a join beside it reaches them too. Reads only `modelFacts`,
 * which coalescing never rewrites, so raw and projected changes give the same
 * answer.
 */
export const overridesSelector = (
  base: DraftBaseProjection,
  changes: readonly Change[],
  selector: { readonly provider: string; readonly model: string }
): boolean => {
  const roleOf = new Map(base.routes.map((route) => [route.useCase, route.role]));
  const modelOf = new Map(base.models.map((current) => [current.role, current]));
  return changes.some((change) => {
    if (
      change.kind !== 'route' ||
      change.modelFacts.provider !== selector.provider ||
      change.modelFacts.model !== selector.model
    )
      return false;
    const role = change.changeRole ?? roleOf.get(change.useCase);
    const current = role === undefined ? undefined : modelOf.get(role);
    return (
      !change.role &&
      !change.newRole &&
      current !== undefined &&
      sameModelFacts(current, change.modelFacts)
    );
  });
};

/**
 * Every use case whose route this draft moves or clears — the staged `route`
 * and `route-unassign` changes. The question `providerUsage` asks: what does
 * a provider serve once the WHOLE request has landed? Both kinds have left by
 * then. The gates ask a narrower question — what is still bound when one
 * route plan runs — and read `stagedRoutes` instead: the apply phases are
 * route plans (stable-id order, each create or fork bound as it runs, #474)
 * → overrides → unassigns → removals, so an unassigned route is still bound
 * at every join.
 */
const stagedAwayUseCases = (changes: readonly Change[]): Set<string> =>
  new Set(
    changes.flatMap((change) =>
      change.kind === 'route' || change.kind === 'route-unassign' ? [change.useCase] : []
    )
  );

/** The staged `route` changes by use case: where each staged route is going. */
export const stagedRoutes = (changes: readonly Change[]): Map<string, RouteChange> =>
  new Map(changes.flatMap((change) => (change.kind === 'route' ? [[change.useCase, change]] : [])));

/**
 * The routed use cases `model` loses when the staged routes land, each with
 * the route taking it: those the draft routes onto ANOTHER selector whose
 * applied role is `model.role` — the role a retarget rewrites or a fork
 * copies from. A use case the role reaches only as a fallback stays: the
 * retarget rewrites the use case's own role and preserves that role's
 * fallbacks, so the chain still runs through `model`. Unassigns are not
 * departures here — see `stagedAwayUseCases`.
 */
export const leavingRoutes = (
  base: DraftBaseProjection,
  staged: ReadonlyMap<string, RouteChange>,
  model: ModelProjection
): Map<string, RouteChange> => {
  const out = new Map<string, RouteChange>();
  for (const useCase of model.routedUseCases) {
    const target = staged.get(useCase);
    if (
      target !== undefined &&
      (target.modelFacts.provider !== model.provider ||
        target.modelFacts.model !== model.modelName) &&
      base.routes.some((route) => route.useCase === useCase && route.role === model.role)
    )
      out.set(useCase, target);
  }
  return out;
};

/**
 * The one staged route that truly retargets `model` off this selector: a
 * role routing EXACTLY one use case (fallback-inclusive `routedUseCases`)
 * whose use case is among `leavingRoutes(base, staged, model)`. Mirrors the
 * backend's own split in `planRouteChanges` — fork iff
 * `len(routed[role]) > 1 || fallbacks[role]`, including references from
 * unrouted roles through the projected fallbacks.
 */
export const retargetOf = (
  base: DraftBaseProjection,
  staged: ReadonlyMap<string, RouteChange>,
  model: ModelProjection
): RouteChange | undefined =>
  [...staged.values()].find((change) => {
    if (change.role || change.newRole) return false;
    if (change.changeRole)
      return (
        change.changeRole === model.role &&
        (change.modelFacts.provider !== model.provider ||
          change.modelFacts.model !== model.modelName)
      );
    return (
      model.routedUseCases.length === 1 &&
      !isFallbackTarget(base, model.role) &&
      leavingRoutes(base, staged, model).get(model.routedUseCases[0]) === change
    );
  });

/**
 * [#311] The `fallbacks[role]` half of the backend's fork test: a role any
 * other role lists as a fallback — routed or not — is forked when its one
 * route moves, never retargeted, so it never leaves its selector. Read from
 * the projection's `fallbacks` (a role listing itself cannot leave either).
 */
export const isFallbackTarget = (base: DraftBaseProjection, role: string): boolean =>
  base.models.some((model) => model.fallbacks?.includes(role) === true);

// Rejoin defaults by role identity, including transitive fallbacks. Keep the
// applied graph for classifying legacy writes and computing the before values.
export function roleUsers(
  base: DraftBaseProjection,
  changes: readonly Change[]
): Map<string, string[]> {
  const users = new Map(base.models.map((m) => [m.role, new Set(m.routedUseCases)]));
  const byName = new Map(base.models.map((m) => [m.role, m]));
  for (const change of changes) {
    if (change.kind !== 'route' && change.kind !== 'route-unassign') continue;
    if (change.kind === 'route' && !change.role && !change.newRole && !change.changeRole) continue;
    for (const set of users.values()) set.delete(change.useCase);
    if (change.kind === 'route-unassign') continue;
    const visit = (name: string) => {
      const set = users.get(name);
      if (!set || set.has(change.useCase)) return;
      set.add(change.useCase);
      byName.get(name)?.fallbacks?.forEach(visit);
    };
    const target = change.role ?? change.changeRole;
    if (target) visit(target);
    if (change.forkFrom) byName.get(change.forkFrom)?.fallbacks?.forEach(visit);
  }
  return new Map([...users].map(([name, set]) => [name, [...set].sort(compareString)]));
}

// Like go-llm's gate, compare the chain position by position even when
// distinct roles happen to name the same primary model.
function roleChainNarrows(base: DraftBaseProjection, change: RouteChange): boolean {
  if (
    !change.role &&
    !change.newRole &&
    (!change.changeRole ||
      change.changeRole === base.routes.find((r) => r.useCase === change.useCase)?.role)
  )
    return false;
  const byName = new Map(base.models.map((m) => [m.role, m]));
  function chain(root?: string) {
    const seen = new Set<ModelProjection>();
    const visit = (name: string) => {
      const model = byName.get(name);
      if (!model || seen.has(model)) return;
      seen.add(model);
      model.fallbacks?.forEach(visit);
    };
    if (root) visit(root);
    return [...seen];
  }
  const was = chain(base.routes.find((r) => r.useCase === change.useCase)?.role);
  const next = chain(change.role ?? change.forkFrom ?? change.changeRole);
  if (!was.length || was.length !== Math.max(1, next.length)) return true;
  return was.some((old, i) => {
    const facts = i === 0 ? change.modelFacts : modelFactsOf(next[i]);
    const caps = i === 0 ? change.exposedCaps : next[i].exposedCapabilities;
    const think = i === 0 ? change.thinkMode : next[i].thinkMode;
    return (
      !sameModelFacts(old, facts) ||
      old.exposedCapabilities.some((cap) => !caps.includes(cap)) ||
      (!!old.thinkMode && !think)
    );
  });
}

// A bind never supplies selector-wide exposure or Think, even when staged last.
function selectorWriter(group: SelectorGroup): RouteChange {
  return (
    group.changes.findLast((change) => !change.role) ?? group.changes[group.changes.length - 1]
  );
}

interface SelectorGroup {
  changes: RouteChange[];
  /** The confirmation set (`ProjectedDraft.selectorUseCases`). */
  affected: Set<string>;
  /** The eligibility set (`ProjectedDraft.governedUseCases`). */
  governed: Set<string>;
}

/**
 * Groups staged route changes by provider+model and collects, per group, two
 * sets. `affected` is every use case the group can reach: the role each use
 * case resolves to today, plus every role already sharing the selector when
 * the change is an override or asserts capabilities explicitly — the set a
 * row reads to find the change whose values it paints. `governed` mirrors
 * go-llm's gateRoleEligibility — what the change actually gates: the changed
 * use cases plus the selector's roles under that same condition, never the
 * current role's other use cases unless that role sits on the selector (a
 * fork leaves it as it is) — narrowed to `scope` when given (#493: agent plus
 * what the draft touches).
 */
function selectorGroups(
  base: DraftBaseProjection,
  changes: readonly Change[],
  scope?: ReadonlySet<string>
): Map<string, SelectorGroup> {
  const roleOf = new Map(base.routes.map((route) => [route.useCase, route.role]));
  const modelOf = new Map(base.models.map((model) => [model.role, model]));
  // [W4-10] A sibling contributes what it still routes when the change is
  // gated. The backend applies a request in phases — route plans in stable-id
  // order, then overrides, unassigns, removals — and a route plan sending a
  // use case to ANOTHER selector takes it off this one where the plan runs:
  // a true retarget (SetRoleModel, a role routing exactly this one use case
  // that nothing falls back to) moves the role itself; a fork (ForkRoleModel,
  // for a role still routing more than one use case, or one any role lists
  // as a fallback — `fallbacks[role]`, read from the projection's
  // `fallbacks`) leaves the role and binds the use case to the copy right
  // away (#474). So a departing use case is still governed by a join of the
  // group that sorts before its departure, and never by an override, which
  // runs after every route plan. A change onto THIS selector is in the
  // group, governed by construction; an unassigned route is still bound at
  // every join and every override.
  const staged = stagedRoutes(changes);
  const groups = new Map<string, SelectorGroup>();
  const users = roleUsers(base, changes);
  const currentOf = (change: RouteChange): ModelProjection | undefined => {
    if (change.role || change.newRole) return undefined;
    const role = change.changeRole ?? roleOf.get(change.useCase);
    return role === undefined ? undefined : modelOf.get(role);
  };
  for (const change of changes) {
    if (change.kind !== 'route') continue;
    const key = selectorKey(change.modelFacts.provider, change.modelFacts.model);
    let group = groups.get(key);
    if (group === undefined) {
      group = { changes: [], affected: new Set(), governed: new Set() };
      groups.set(key, group);
    }
    group.changes.push(change);
    group.affected.add(change.useCase);
    group.governed.add(change.useCase);
    if (change.changeRole) {
      for (const use of users.get(change.changeRole) ?? []) group.governed.add(use);
    }
    // The current role feeds the confirmation set only.
    for (const useCase of currentOf(change)?.routedUseCases ?? []) group.affected.add(useCase);
  }
  for (const [key, group] of groups) {
    // [#311] What the backend receives is the group as COALESCED: every change
    // carries the authority's exposure (`coalesceRouteChange`), so whether the
    // selector's roles are gated is judged on that exposure, never on what an
    // earlier change in the group asserted before it was overwritten. An
    // override goes through SetRoleOverrides, which gates every role on the
    // selector (the editor is what keeps an override that changes nothing
    // from being staged at all); a join widens upstream's gate to the
    // selector's roles only when it asserts an explicit override
    // (`assertsOverride`), judged at its own place in stable-id order.
    const authority = selectorWriter(group);
    const overrides = group.changes.some((change) => {
      const current = currentOf(change);
      return (
        !change.role &&
        !change.newRole &&
        current !== undefined &&
        sameModelFacts(current, change.modelFacts)
      );
    });
    // The stable ids of the joins that widen the gate, each where it runs.
    const gatingJoins = group.changes
      .filter((change) => {
        const current = currentOf(change);
        return (
          !(current !== undefined && sameModelFacts(current, change.modelFacts)) &&
          assertsOverride(base, staged, {
            ...change,
            exposedCaps: authority.exposedCaps,
            assertCapabilities: authority.assertCapabilities,
          })
        );
      })
      .map(changeStableID);
    const gates = overrides || gatingJoins.length > 0;
    // The reach set stays wide: every change the editor stages carries a
    // non-empty exposure [W5-1], so the roles already on the selector feed it
    // for every real change; the guard stays for hand-built changes (probes,
    // tests).
    if (!overrides && authority.exposedCaps.length === 0) continue;
    for (const model of base.models) {
      if (selectorKey(model.provider, model.modelName) !== key) continue;
      const leaving = leavingRoutes(base, staged, model);
      for (const useCase of model.routedUseCases) {
        group.affected.add(useCase);
        // Departed once its plan has run: only a join sorting before it meets it.
        const departure = leaving.get(useCase);
        if (
          gates &&
          (departure === undefined ||
            gatingJoins.some((id) => compareString(id, changeStableID(departure)) < 0))
        )
          group.governed.add(useCase);
      }
    }
  }
  // [#493] Decision 12: the gates read agent plus what the draft touches.
  if (scope !== undefined)
    for (const group of groups.values())
      for (const useCase of group.governed) if (!scope.has(useCase)) group.governed.delete(useCase);
  return groups;
}

/**
 * [#311] The roles holding an explicit list on `selector`, with the list,
 * as the backend meets them when the change with stable id `before` runs:
 * the applied holders, replayed through every staged route that sorts
 * earlier and touches the selector, in stable-id order. A holder whose only
 * route leaves for another selector is gone (a shared or fallback-referenced
 * one is forked and stays); a holder retyped in place keeps a list only when
 * the backend re-sends one (`assertedCapabilities`: the group asserts, or it
 * is the sole holder), else its list goes; a join or fork onto a group that
 * asserts adds a holder. `exposure` is the group's coalesced exposure, which
 * every change onto the selector is sent with, its assertion too.
 * Overrides run in a later phase and change nothing here.
 */
const listHoldersAt = (
  base: DraftBaseProjection,
  staged: ReadonlyMap<string, RouteChange>,
  selector: { readonly provider: string; readonly model: string },
  exposure: readonly CapabilityName[],
  before: string
): Map<string, readonly CapabilityName[]> => {
  const onSelector = (model: ModelProjection): boolean =>
    model.provider === selector.provider && model.modelName === selector.model;
  const holders = new Map<string, readonly CapabilityName[]>();
  for (const model of base.models) {
    if (onSelector(model) && model.capabilityOverride !== undefined)
      holders.set(model.role, model.capabilityOverride);
  }
  const roleOf = new Map(base.routes.map((route) => [route.useCase, route.role]));
  const modelOf = new Map(base.models.map((model) => [model.role, model]));
  // [#459] Apply sends the group as coalesced: every change onto the selector
  // carries its authority's assertion (selectorAuthority: the latest staged),
  // never the one a sibling was staged with before it was withdrawn.
  const groupAsserts =
    [...staged.values()]
      .filter(
        (change) =>
          !change.role &&
          change.modelFacts.provider === selector.provider &&
          change.modelFacts.model === selector.model
      )
      .at(-1)?.assertCapabilities !== undefined;
  const earlier = [...staged.values()]
    .filter((change) => compareString(changeStableID(change), before) < 0)
    .sort((a, b) => compareString(changeStableID(a), changeStableID(b)));
  for (const change of earlier) {
    if (change.role) continue;
    const role = change.changeRole ?? roleOf.get(change.useCase);
    const current = role === undefined ? undefined : modelOf.get(role);
    const fromSelector = current !== undefined && onSelector(current);
    const toSelector =
      change.modelFacts.provider === selector.provider &&
      change.modelFacts.model === selector.model;
    if (!fromSelector && !toSelector) continue;
    const forked =
      change.newRole !== undefined ||
      (!change.changeRole &&
        current !== undefined &&
        (current.routedUseCases.length > 1 || isFallbackTarget(base, current.role)));
    if (fromSelector && !toSelector) {
      if (!forked && role !== undefined) holders.delete(role);
      continue;
    }
    if (
      !change.newRole &&
      fromSelector &&
      current !== undefined &&
      sameModelFacts(current, change.modelFacts)
    )
      continue;
    // [#459] As the backend writes them: a list only for the group's
    // assertion, or when a retarget in place re-sends the selector's only one.
    const inPlace = fromSelector && !forked && role !== undefined;
    const asserts = groupAsserts || (inPlace && holders.size === 1 && holders.has(role));
    if (inPlace) {
      if (asserts) holders.set(role, exposure);
      else holders.delete(role);
    } else if (asserts) {
      holders.set(forked || role === undefined ? `\u0000route:${change.useCase}` : role, exposure);
    }
  }
  return holders;
};

/**
 * [#311][#459] Whether a join writes an explicit, selector-wide list in the
 * request, the backend's `assertedCapabilities` mirrored: yes for the user's
 * assertion; else only for a retarget in place (a type change on the same
 * model) of the selector's only list holder, which re-sends that list rather
 * than let SetRoleModel clear it. An unasserted join writes nothing, so the
 * model's evidence (an owner's list included) keeps answering. Only a written
 * list widens upstream's eligibility gate to the selector's other roles.
 */
const assertsOverride = (
  base: DraftBaseProjection,
  staged: ReadonlyMap<string, RouteChange>,
  change: RouteChange
): boolean => {
  if (change.role) return false;
  if (change.assertCapabilities !== undefined) return true;
  if (change.newRole) return false;
  const holders = listHoldersAt(
    base,
    staged,
    change.modelFacts,
    change.exposedCaps,
    changeStableID(change)
  );
  const ownRole =
    change.changeRole ?? base.routes.find((route) => route.useCase === change.useCase)?.role;
  const current = ownRole === undefined ? undefined : base.models.find((m) => m.role === ownRole);
  const inPlace =
    current !== undefined &&
    current.provider === change.modelFacts.provider &&
    current.modelName === change.modelFacts.model &&
    current.routedUseCases.length <= 1 &&
    !isFallbackTarget(base, current.role);
  return inPlace && holders.size === 1 && holders.has(current.role);
};

/**
 * [#307][#459] Whether the staged route changes onto `selector` write an
 * explicit capability list there, as the backend writes one: an override or a
 * join only when the group's authority asserts (`assertCapabilities`), or a
 * retarget in place of the selector's only holder re-sending its list
 * (`assertsOverride`), judged on the group's coalesced exposure. Upstream's
 * gate (`selectorGroups`' `gates`) is wider: every override gates every role
 * on the selector, whether or not it writes a list. Only a written list gives
 * the roles already on the selector the group's exposure.
 */
const writesSelectorCaps = (
  base: DraftBaseProjection,
  changes: readonly Change[],
  selector: { readonly provider: string; readonly model: string }
): boolean => {
  const authority = selectorAuthority(
    { provider: selector.provider, modelName: selector.model },
    changes
  );
  if (authority === undefined) return false;
  // [#459] An override writes the list only when it asserts one; without, the
  // backend keeps the selector's list as it is (an owner's, or none).
  if (overridesSelector(base, changes, selector)) return authority.assertCapabilities !== undefined;
  // As `gates` is skipped: an empty exposure clears a join's list (hand-built changes only, [W5-1]).
  if (authority.exposedCaps.length === 0) return false;
  const staged = stagedRoutes(changes);
  return changes.some(
    (change) =>
      change.kind === 'route' &&
      change.modelFacts.provider === selector.provider &&
      change.modelFacts.model === selector.model &&
      assertsOverride(base, staged, {
        ...change,
        exposedCaps: authority.exposedCaps,
        assertCapabilities: authority.assertCapabilities,
      })
  );
};

/** [#459] The draft with every assertion stripped: what an untouched route meets. */
export const withoutAssertions = (changes: readonly Change[]): Change[] =>
  changes.map((change) =>
    change.kind === 'route' && change.assertCapabilities !== undefined
      ? { ...change, assertCapabilities: undefined }
      : change
  );

/**
 * [#459] Whether the draft moves `provider` to another endpoint or API
 * format, and whether the format is among what moves. Saved answers belong to
 * the endpoint and format they were checked at, so none carries over.
 */
export const providerMove = (
  changes: readonly Change[],
  provider: string
): { format: boolean } | undefined => {
  const update = changes.find(
    (change) =>
      change.kind === 'provider-update' &&
      change.name === provider &&
      (change.endpoint !== undefined || change.apiFormat !== undefined)
  );
  return update?.kind === 'provider-update'
    ? { format: update.apiFormat !== undefined }
    : undefined;
};

/**
 * [#459] Whether the draft changes or removes `provider`'s key or destination.
 * Moving the unchanged key to the OS store (`provider-key-migrate`) keeps the
 * same key and destination, so it does not invalidate current-key access.
 */
export const providerAccessChanged = (changes: readonly Change[], provider: string): boolean =>
  changes.some((change) => {
    switch (change.kind) {
      case 'provider-add':
      case 'provider-update':
      case 'provider-remove':
      case 'provider-key-set':
      case 'provider-key-clear':
        return change.name === provider;
      default:
        return false;
    }
  });

/**
 * [#459] Whether any staged change can alter what a model's saved capability
 * evidence means once applied (moving/removing its provider, or editing a
 * route targeting that selector).
 */
export const changesAffectModelEvidence = (
  changes: readonly Change[],
  provider?: string,
  modelName?: string
): boolean => {
  if (provider === undefined) return changes.length > 0;
  if (providerMove(changes, provider) !== undefined) return true;
  return changes.some((change) => {
    switch (change.kind) {
      case 'provider-add':
      case 'provider-remove':
        return change.name === provider;
      case 'route':
        return (
          change.modelFacts.provider === provider &&
          (modelName === undefined || change.modelFacts.model === modelName)
        );
      default:
        return false;
    }
  });
};

/** A selector's last written list can leave with a retargeted role. */
export function losesCapabilityList(
  base: DraftBaseProjection,
  changes: readonly Change[],
  model: ModelProjection
): boolean {
  const selector = { provider: model.provider, model: model.modelName };
  return (
    base.models.some(
      (other) =>
        other.provider === selector.provider &&
        other.modelName === selector.model &&
        other.capabilityOverride !== undefined
    ) &&
    listHoldersAt(base, stagedRoutes(changes), selector, [], AFTER_EVERY_CHANGE).size === 0 &&
    !writesSelectorCaps(base, changes, selector)
  );
}

/**
 * [#459] What `model` answers once the draft is applied, absent a list a
 * staged assertion writes: its projected evidence, except
 * - when the draft takes its selector's only explicit list away: what go-llm
 *   answers without the list (`unlistedFacts`, which the backend explains with
 *   every list on the selector removed). Its type tier is the union over the
 *   roles on the selector now, the departing holder's type included; Apply
 *   reads the finished document, where a departed role's type is gone and a
 *   joining role's new type is there, so the two can differ when the types
 *   differ.
 * - when the draft moves its provider to another endpoint or API format: only
 *   what does not depend on the endpoint counts, the list's and the catalog's
 *   answers and, while the format stays, the type's; a saved answer belongs
 *   to the old endpoint. A type answer a saved one outranked is not projected,
 *   so the page can read it as not verified where Apply passes.
 *   Taken together with a list removal, nothing is known to be answered.
 */
export const factsAfterDraft = (
  base: DraftBaseProjection,
  changes: readonly Change[],
  model: ModelProjection
): CapabilityAnswers => {
  const moved = providerMove(changes, model.provider);
  if (losesCapabilityList(base, changes, model)) {
    // The backend projects unlistedFacts for every role on a listed selector;
    // a projection without it names no answer, so nothing is verified.
    return moved !== undefined
      ? { caps: [], knownCaps: [] }
      : (model.unlistedFacts ?? { caps: [], knownCaps: [] });
  }
  if (moved === undefined) return model.capabilityFacts;
  // The list and go-llm's catalog (by model name) answer wherever the
  // provider points; the type tier holds only while the format stays.
  const sources: readonly EvidenceSource[] = moved.format
    ? ['explicit', 'catalog']
    : ['explicit', 'catalog', 'type'];
  const counted = model.capabilityFacts.evidence.filter(
    (entry) => entry.unsaved !== true && sources.includes(entry.source)
  );
  return {
    caps: counted.filter((entry) => entry.state === 'yes').map((entry) => entry.capability),
    knownCaps: counted
      .filter((entry) => entry.state === 'yes' || entry.state === 'no')
      .map((entry) => entry.capability),
  };
};

/**
 * [#459] What a staged change's model answers once the draft is applied: its
 * group's assertion; else, for a model the projection defines, what that
 * model answers on the draft (`factsAfterDraft`), never the facts it was
 * staged with, which a later departure (or its withdrawal) or a newly saved
 * answer overtakes, joined by what the change's own type derives; else, for a
 * model the file does not define yet, the facts it was staged with.
 */
export const stagedAnswersOf = (
  base: DraftBaseProjection,
  changes: readonly Change[],
  change: RouteChange
): CapabilityAnswers => {
  // A bind never carries an assertion of its own. Follow the chosen role's
  // current answers even if a sibling has since added or withdrawn a list.
  if (change.role) {
    const target = base.models.find((model) => model.role === change.role);
    if (target) return answersAfter(base, changes, target);
  }
  if (change.assertCapabilities !== undefined) return answersOf(change);
  const onto = base.models.find(
    (model) =>
      model.provider === change.modelFacts.provider && model.modelName === change.modelFacts.model
  );
  if (onto === undefined) return answersOf(change);
  const after = factsAfterDraft(base, changes, onto);
  // A type no role on the model has yet joins it with the change, and
  // go-llm's type answers are the union over the roles: what that type
  // derives, as the change was staged with it, answers wherever the model's
  // evidence has not. Only then: a type already there is in the evidence, and
  // where the draft moved the provider or took a list away, the staged facts
  // carry answers that no longer hold.
  const incoming =
    after === onto.capabilityFacts &&
    !base.models.some(
      (model) =>
        model.provider === onto.provider &&
        model.modelName === onto.modelName &&
        model.type === change.modelFacts.type
    );
  const joined = incoming
    ? TYPE_DERIVED_CAPABILITIES[change.modelFacts.type].filter(
        (cap) => change.capabilityFacts.caps.includes(cap) && !after.knownCaps.includes(cap)
      )
    : [];
  if (joined.length === 0) return after;
  return {
    caps: CAPABILITY_NAMES.filter((cap) => after.caps.includes(cap) || joined.includes(cap)),
    knownCaps: CAPABILITY_NAMES.filter(
      (cap) => after.knownCaps.includes(cap) || joined.includes(cap)
    ),
  };
};

/**
 * [#459] What `role`'s model answers after the draft: the list a staged
 * assertion writes on its selector (answering every capability), else its
 * evidence as the draft leaves it (factsAfterDraft).
 */
export const answersAfter = (
  base: DraftBaseProjection,
  changes: readonly Change[],
  role: ModelProjection
): CapabilityAnswers => {
  const authority = selectorAuthority(role, changes);
  return authority?.assertCapabilities !== undefined &&
    writesSelectorCaps(base, changes, { provider: role.provider, model: role.modelName })
    ? { caps: authority.assertCapabilities, knownCaps: CAPABILITY_NAMES }
    : factsAfterDraft(base, changes, role);
};

/** What a role on a selector shows: its exposure and its Think mode. */
interface RoleValues {
  exposed: readonly CapabilityName[];
  think: ThinkMode;
}

/** A stable id `compareString` sorts after every change's: `listHoldersAt` past the last route plan. */
const AFTER_EVERY_CHANGE = '\u{10FFFF}';

/**
 * [#307] What each role on `selector` shows once `changes` are applied, as
 * projected configuration: the group's exposure when the group writes a list
 * there (`writesSelectorCaps`), its Think when it overrides the selector
 * (only SetRoleOverrides writes Think beyond the joining role), else the
 * role's applied values — except that when no explicit list is left on the
 * selector once the route plans run (none was there, or its only holder was
 * retargeted off it), a role derives its own set from its type, as the
 * backend's projection then resolves it: the staged type for a role
 * retargeted in place on the selector (it routes only that use case and
 * nothing falls back to it, so SetRoleModel rewrites it), its applied type
 * otherwise. For a role nothing retypes that is its applied set.
 */
const selectorValuesOf = (
  base: DraftBaseProjection,
  changes: readonly Change[],
  selector: { readonly provider: string; readonly model: string }
): ((role: ModelProjection) => RoleValues) => {
  const authority = selectorAuthority(
    { provider: selector.provider, modelName: selector.model },
    changes
  );
  const writes = writesSelectorCaps(base, changes, selector);
  const thinks = authority !== undefined && overridesSelector(base, changes, selector);
  const staged = stagedRoutes(changes);
  const typeOf = (role: ModelProjection): ModelType => {
    if (role.routedUseCases.length > 1 || isFallbackTarget(base, role.role)) return role.type;
    const useCase = base.routes.find((route) => route.role === role.role)?.useCase;
    const change = useCase === undefined ? undefined : staged.get(useCase);
    return change !== undefined &&
      !change.role &&
      !change.newRole &&
      change.modelFacts.provider === selector.provider &&
      change.modelFacts.model === selector.model
      ? change.modelFacts.type
      : role.type;
  };
  const listless =
    !writes &&
    listHoldersAt(base, staged, selector, authority?.exposedCaps ?? [], AFTER_EVERY_CHANGE).size ===
      0;
  // Where nothing held a list and nothing retypes the role, its applied set
  // already IS the derived one; read it from the projection.
  const heldList = base.models.some(
    (model) =>
      model.provider === selector.provider &&
      model.modelName === selector.model &&
      model.capabilityOverride !== undefined
  );
  return (role) => ({
    exposed:
      writes && authority !== undefined
        ? authority.exposedCaps
        : listless && (heldList || typeOf(role) !== role.type)
          ? TYPE_DERIVED_CAPABILITIES[typeOf(role)]
          : role.exposedCapabilities,
    think: thinks && authority !== undefined ? authority.thinkMode : role.thinkMode,
  });
};

/**
 * [#512] What `role` exposes once `changes` are applied — what its routing row
 * shows and its route editor opens on: the selector group's exposure only
 * where the group writes a list onto the selector (`writesSelectorCaps`: an
 * asserted override or join, or a retarget in place re-sending the only
 * list), else the role's own (`selectorValuesOf`). A change that writes no
 * list leaves the selector's roles on what they hold or derive.
 */
export const exposureAfter = (
  base: DraftBaseProjection,
  changes: readonly Change[],
  role: ModelProjection
): readonly CapabilityName[] =>
  selectorValuesOf(base, changes, { provider: role.provider, model: role.modelName })(role).exposed;

const appliedValues = (role: ModelProjection): RoleValues => ({
  exposed: role.exposedCapabilities,
  think: role.thinkMode,
});

/**
 * [#493] The current role of each staged route that is a real model change
 * (not an override), and the selectors whose roles the draft can change: every
 * staged destination, and every selector a staged route leaves.
 */
const stagedSelectors = (
  base: DraftBaseProjection,
  changes: readonly Change[]
): Map<string, { provider: string; model: string }> => {
  const roleOf = new Map(base.routes.map((route) => [route.useCase, route.role]));
  const modelOf = new Map(base.models.map((model) => [model.role, model]));
  const out = new Map<string, { provider: string; model: string }>();
  for (const change of changes) {
    if (change.kind !== 'route') continue;
    const { provider, model } = change.modelFacts;
    out.set(selectorKey(provider, model), { provider, model });
    const role = change.changeRole ?? roleOf.get(change.useCase);
    const current = role === undefined ? undefined : modelOf.get(role);
    if (current !== undefined)
      out.set(selectorKey(current.provider, current.modelName), {
        provider: current.provider,
        model: current.modelName,
      });
  }
  return out;
};

/**
 * [#493] The applied roles whose exposure or Think the draft changes while
 * they stay where they are: on a selector a group writes (an asserted list,
 * or an override's Think) or one a retarget leaves without its only list
 * (`selectorValuesOf`, the same values the reach groups paint).
 */
const changedRoles = (
  base: DraftBaseProjection,
  changes: readonly Change[]
): Map<string, RoleValues> => {
  const out = new Map<string, RoleValues>();
  for (const [key, selector] of stagedSelectors(base, changes)) {
    const valuesOf = selectorValuesOf(base, changes, selector);
    for (const model of base.models) {
      if (selectorKey(model.provider, model.modelName) !== key) continue;
      const after = valuesOf(model);
      if (!sameCaps(after.exposed, model.exposedCapabilities) || after.think !== model.thinkMode)
        out.set(model.role, after);
    }
  }
  return out;
};

/**
 * [#493] Design decision 12: every use case the draft TOUCHES — one still
 * routed once it applies whose model, chain or exposure changes. A staged
 * route that is a real model change (a retarget, fork or new route; an
 * override keeps the model) touches its own use case; a role whose exposure
 * or Think changes touches every use case reaching it, fallbacks included
 * (`routedUseCases`). An unassigned route has nothing left to check. Apply
 * compares the documents before and after (internal/ai `touchedUseCases`);
 * this predicts the same set from the projection, and the shared fixture in
 * internal/ai/testdata/apply_gates pins the two to each other.
 */
export function touchedUseCasesOf(
  base: DraftBaseProjection,
  changes: readonly Change[]
): Set<string> {
  const roleOf = new Map(base.routes.map((route) => [route.useCase, route.role]));
  const modelOf = new Map(base.models.map((model) => [model.role, model]));
  const touched = new Set<string>();
  for (const change of changes) {
    if (change.kind !== 'route') continue;
    const role = change.changeRole ?? roleOf.get(change.useCase);
    const current = role === undefined ? undefined : modelOf.get(role);
    if (
      change.role ||
      change.newRole ||
      change.changeRole ||
      current === undefined ||
      !sameModelFacts(current, change.modelFacts)
    )
      touched.add(change.useCase);
    if (change.changeRole && current && !sameModelFacts(current, change.modelFacts))
      for (const use of current.routedUseCases) touched.add(use);
  }
  const changed = changedRoles(base, changes);
  for (const model of base.models)
    if (changed.has(model.role)) for (const useCase of model.routedUseCases) touched.add(useCase);
  for (const change of changes)
    if (change.kind === 'route-unassign') touched.delete(change.useCase);
  return touched;
}

/**
 * [#493] What a draft's gates read: agent plus the touched set. A source that
 * replaces the document (blank, profile) makes every route the Apply's, so
 * nothing narrows: undefined.
 */
const gateScopeOf = (
  base: DraftBaseProjection,
  draft: Pick<Draft, 'source'>,
  changes: readonly Change[]
): Set<string> | undefined =>
  draft.source.kind === 'applied'
    ? new Set(['agent', ...touchedUseCasesOf(base, changes)])
    : undefined;

/** [#350] What a change can take from a route it touches. */
export interface Narrowing {
  /** The model the route moves to (or is newly bound to). */
  movesTo?: string;
  /** Capabilities a role on its chain stops exposing, canonical order. */
  loses: CapabilityName[];
  /** A Think mode on its chain is cleared. */
  thinkCleared: boolean;
}

/**
 * [#350] The touched use cases the draft can NARROW, and how: a route moved
 * to another model (or newly bound), a capability a role on its chain stops
 * exposing, or a Think mode cleared. Adding a capability or setting Think
 * narrows nothing. The backend's `narrowedUseCases` compares the documents;
 * this reads the same changes from the projection.
 */
export function narrowingOf(
  base: DraftBaseProjection,
  changes: readonly Change[]
): Map<string, Narrowing> {
  const roleOf = new Map(base.routes.map((route) => [route.useCase, route.role]));
  const modelOf = new Map(base.models.map((model) => [model.role, model]));
  const staged = stagedRoutes(changes);
  const changed = changedRoles(base, changes);
  const out = new Map<string, Narrowing>();
  for (const useCase of touchedUseCasesOf(base, changes)) {
    const change = staged.get(useCase);
    const role = roleOf.get(useCase);
    const current = role === undefined ? undefined : modelOf.get(role);
    if (
      change !== undefined &&
      (current === undefined || !sameModelFacts(current, change.modelFacts))
    ) {
      out.set(useCase, { movesTo: change.modelFacts.model, loses: [], thinkCleared: false });
      continue;
    }
    const shared = changes.find(
      (entry): entry is RouteChange =>
        entry.kind === 'route' &&
        !!entry.changeRole &&
        base.models.some(
          (m) =>
            m.role === entry.changeRole &&
            m.routedUseCases.includes(useCase) &&
            !sameModelFacts(m, entry.modelFacts)
        )
    );
    if (shared || (change && roleChainNarrows(base, change))) {
      out.set(useCase, {
        movesTo: (shared ?? change!).modelFacts.model,
        loses: [],
        thinkCleared: false,
      });
      continue;
    }
    const lost = new Set<CapabilityName>();
    let thinkCleared = false;
    for (const model of base.models) {
      const after = changed.get(model.role);
      if (after === undefined || !model.routedUseCases.includes(useCase)) continue;
      for (const cap of model.exposedCapabilities) if (!after.exposed.includes(cap)) lost.add(cap);
      if (model.thinkMode !== '' && after.think === '') thinkCleared = true;
    }
    if (lost.size > 0 || thinkCleared)
      out.set(useCase, { loses: CAPABILITY_NAMES.filter((cap) => lost.has(cap)), thinkCleared });
  }
  return out;
}

/**
 * [#493] The backend's `confirmationSets`: each floorless use case in `asked`
 * — [#350] the touched ones the draft can narrow (`narrowingOf`) — attributed
 * to the selector group whose change narrows it, so the editor staging that
 * change is the one that asks. A use case its own staged route moves belongs
 * to its own group; any other keeps its chain and is narrowed by a role on it
 * that loses a capability or its Think (`changedRoles`): that role's selector
 * group when it WRITES the selector (the backend's `wrote`: any override, or
 * an asserted list), else every retarget that left the selector taking its
 * only list, else the selector's group. A group that changes nothing on a selector
 * never attracts a narrowing a later group causes there.
 */
function confirmationSetsOf(
  base: DraftBaseProjection,
  changes: readonly Change[],
  asked: ReadonlySet<string>
): Map<string, Set<string>> {
  const roleOf = new Map(base.routes.map((route) => [route.useCase, route.role]));
  const modelOf = new Map(base.models.map((model) => [model.role, model]));
  const sets = new Map<string, Set<string>>();
  const moved = new Map<string, string>();
  const users = roleUsers(base, changes);
  const sources = new Map<string, string[]>();
  for (const change of changes) {
    if (change.kind !== 'route') continue;
    const key = selectorKey(change.modelFacts.provider, change.modelFacts.model);
    if (!sets.has(key)) sets.set(key, new Set());
    const role = change.changeRole ?? roleOf.get(change.useCase);
    const current = role === undefined ? undefined : modelOf.get(role);
    if (
      change.role ||
      change.newRole ||
      current === undefined ||
      !sameModelFacts(current, change.modelFacts) ||
      roleOf.get(change.useCase) !== role
    )
      moved.set(change.useCase, key);
    if (change.changeRole && current && !sameModelFacts(current, change.modelFacts)) {
      for (const use of users.get(current.role) ?? [])
        if (asked.has(use) && !USE_CASE_FLOORS.has(use)) sets.get(key)?.add(use);
    }
    // A retarget, as planRouteChanges classifies it: a real model change on a
    // role nothing else reaches.
    if (
      !change.role &&
      !change.newRole &&
      current !== undefined &&
      !sameModelFacts(current, change.modelFacts) &&
      (change.changeRole ||
        (current.routedUseCases.length <= 1 && !isFallbackTarget(base, current.role)))
    ) {
      const source = selectorKey(current.provider, current.modelName);
      sources.set(source, [...(sources.get(source) ?? []), key]);
    }
  }
  const changed = changedRoles(base, changes);
  for (const useCase of asked) {
    if (USE_CASE_FLOORS.has(useCase)) continue;
    const own = moved.get(useCase);
    if (own !== undefined) {
      sets.get(own)?.add(useCase);
      continue;
    }
    for (const model of base.models) {
      const after = changed.get(model.role);
      if (after === undefined || !model.routedUseCases.includes(useCase)) continue;
      const narrows =
        model.exposedCapabilities.some((cap) => !after.exposed.includes(cap)) ||
        (model.thinkMode !== '' && after.think === '');
      if (!narrows) continue;
      const key = selectorKey(model.provider, model.modelName);
      const group = sets.get(key);
      const leftBy = sources.get(key) ?? [];
      const selector = { provider: model.provider, model: model.modelName };
      // The backend's `wrote`: every override records its write (Think
      // included), and so does an asserted list.
      if (
        group !== undefined &&
        (overridesSelector(base, changes, selector) || writesSelectorCaps(base, changes, selector))
      )
        group.add(useCase);
      else if (leftBy.length > 0) for (const source of leftBy) sets.get(source)?.add(useCase);
      else group?.add(useCase);
    }
  }
  return sets;
}

/**
 * [#350] Whether the group's acknowledgement still stands. The route editor
 * records the use cases it asked about (`confirmUnknownUseCases` on the raw
 * staged change); once a later staging grows the set the group must
 * acknowledge past that record, the acknowledgement no longer covers it and
 * the request goes out unacknowledged, so Apply refuses until the route is
 * reviewed and acknowledged again. A change carrying no record keeps its flag.
 */
const acknowledges = (authority: RouteChange, unknownUseCases: readonly string[]): boolean =>
  authority.confirmUnknown &&
  (authority.confirmUnknownUseCases === undefined ||
    unknownUseCases.every((useCase) => authority.confirmUnknownUseCases?.includes(useCase)));

/**
 * One staged change rebuilt from its selector's authority. Written out member
 * by member rather than spread, so a stale `confirmUnknownUseCases` from an
 * earlier staging cannot survive into the request.
 */
const coalesceRouteChange = (
  change: RouteChange,
  authority: RouteChange,
  unknownUseCases: readonly string[]
): RouteChange => ({
  kind: 'route',
  useCase: change.useCase,
  ...(change.role && { role: change.role }),
  ...(change.newRole && { newRole: change.newRole }),
  ...(change.forkFrom && { forkFrom: change.forkFrom }),
  ...(change.note && { note: change.note }),
  ...(change.changeRole && { changeRole: change.changeRole }),
  modelFacts: change.modelFacts,
  // Selector-scoped (§3.3): byte-identical across the whole group.
  capabilityFacts: authority.capabilityFacts,
  exposedCaps: authority.exposedCaps,
  ...(authority.assertCapabilities === undefined
    ? {}
    : { assertCapabilities: authority.assertCapabilities }),
  thinkMode: authority.thinkMode,
  confirmUnknown: acknowledges(authority, unknownUseCases),
  ...(unknownUseCases.length > 0 ? { confirmUnknownUseCases: [...unknownUseCases] } : {}),
  // Per change: the drop set belongs to the role being retargeted.
  ...(change.confirmDrops === undefined ? {} : { confirmDrops: change.confirmDrops }),
});

const markRow = (rows: Map<string, RowMarkers>, key: string, patch: Partial<RowMarkers>): void => {
  const current = rows.get(key) ?? {
    modified: false,
    keyStaged: false,
    needsReview: false,
    affected: false,
  };
  rows.set(key, {
    modified: current.modified || patch.modified === true,
    keyStaged: current.keyStaged || patch.keyStaged === true,
    needsReview: current.needsReview || patch.needsReview === true,
    affected: current.affected === true || patch.affected === true,
  });
};

/** Canonical order, as every capability array crosses the transport. */
const canonicalCapList = (caps: readonly CapabilityName[]): CapabilityName[] =>
  CAPABILITY_NAMES.filter((cap) => caps.includes(cap));

export const sameCaps = (a: readonly CapabilityName[], b: readonly CapabilityName[]): boolean => {
  const left = canonicalCapList(a);
  const right = canonicalCapList(b);
  return left.length === right.length && left.every((cap, index) => cap === right[index]);
};

/**
 * [W6] One reach group per staged selector. Per-role before/after on the
 * DESTINATION selector: every role already on it takes the authority's
 * exposure (the override is per selector); Think only for an override group
 * (a join writes Think to its own role). A role truly retargeted off the
 * selector by this draft leaves before the overrides phase and is not counted.
 * Ceilings, named rather than drawn: a SOURCE selector left by a retarget can
 * change its remaining roles' projected exposure when the leaver carried the
 * selector's only explicit override (`capabilityOverride` names the owner
 * since #335, but reach stays a DESTINATION report); reasserting an identical
 * override can change EFFECTIVE caps without changing the projection, which
 * is outside the definition of reach. A fallback role forked by an unrouted
 * referrer (`fallbacks[role]`) stays on its selector here as in
 * `selectorGroups`, since #311 `retargetOf` reads the projection's `fallbacks`.
 */
function reachGroupsOf(
  base: DraftBaseProjection,
  changes: readonly Change[],
  groups: ReadonlyMap<string, SelectorGroup>,
  before: (role: ModelProjection) => RoleValues = appliedValues
): ReachGroup[] {
  const roleOf = new Map(base.routes.map((route) => [route.useCase, route.role]));
  const modelOf = new Map(base.models.map((model) => [model.role, model]));
  const staged = stagedRoutes(changes);
  // A staged bind follows the chosen role. Copies inherit their source chain.
  const unassigned = new Set(
    changes.flatMap((change) => (change.kind === 'route-unassign' ? [change.useCase] : []))
  );
  const final = effectiveRoutes(base, changes);
  const users = roleUsers(base, changes);
  const out: ReachGroup[] = [];
  for (const [key, group] of groups) {
    const authority = selectorWriter(group);
    const { provider, model } = authority.modelFacts;
    const onSelector = (candidate: ModelProjection | undefined): boolean =>
      candidate !== undefined && candidate.provider === provider && candidate.modelName === model;
    const rolesOn = base.models.filter(
      (candidate) => onSelector(candidate) && retargetOf(base, staged, candidate) === undefined
    );
    // [#307] A role changes when what it shows after the draft differs from
    // `before` (the applied values, or for the editor the rest of the draft):
    // its exposure only when the group writes a list onto the selector, its
    // Think only through an override.
    const after = selectorValuesOf(base, changes, { provider, model });
    const changed = rolesOn.filter(
      (role) =>
        !sameCaps(before(role).exposed, after(role).exposed) ||
        before(role).think !== after(role).think
    );
    /** What changes for THESE roles: caps as a union, Think when any of them differs. */
    const deltaOver = (roles: readonly ModelProjection[]): ReachDelta => {
      const added = new Set<CapabilityName>();
      const removed = new Set<CapabilityName>();
      for (const role of roles) {
        const was = before(role).exposed;
        const now = after(role).exposed;
        for (const cap of now) if (!was.includes(cap)) added.add(cap);
        for (const cap of was) if (!now.includes(cap)) removed.add(cap);
      }
      return {
        addedCaps: canonicalCapList([...added]),
        removedCaps: canonicalCapList([...removed]),
        think: roles.some((role) => before(role).think !== after(role).think)
          ? authority.thinkMode
          : null,
      };
    };
    const delta = deltaOver(changed);
    // One route change per use case: `stageChange` replaces by stable id, so a
    // use case is edited in at most one group.
    const editedSet = new Set(group.changes.map((change) => change.useCase));
    const edited: ReachEdit[] = group.changes.map((change) => {
      const applied = modelOf.get(roleOf.get(change.useCase) ?? '');
      return {
        useCase: change.useCase,
        ...((change.role || change.newRole || change.changeRole) && {
          role: change.role ?? change.newRole ?? change.changeRole,
        }),
        was:
          applied === undefined || onSelector(applied)
            ? null
            : { provider: applied.provider, model: applied.modelName },
      };
    });
    // The four optional facts below are the set `sameModelFacts` compares (with the
    // same ''/0 reading of an omitted one): keep the two in step, or a new fact
    // would read as an override here and print `re-asserts` for a real change.
    const factsChanged = new Set<string>();
    for (const change of group.changes) {
      const applied = modelOf.get(roleOf.get(change.useCase) ?? '');
      if (applied === undefined || !onSelector(applied)) continue;
      const facts = change.modelFacts;
      if (applied.type !== facts.type) factsChanged.add(`type ${facts.type}`);
      if ((applied.parameters ?? '') !== (facts.parameters ?? ''))
        factsChanged.add(`parameters ${facts.parameters ?? 'cleared'}`);
      if ((applied.contextWindow ?? 0) !== (facts.contextWindow ?? 0))
        factsChanged.add(`context window ${facts.contextWindow ?? 'cleared'}`);
      if ((applied.dimensions ?? 0) !== (facts.dimensions ?? 0))
        factsChanged.add(`dimensions ${facts.dimensions ?? 'cleared'}`);
    }
    const joins = edited
      .filter((edit) => {
        const applied = modelOf.get(roleOf.get(edit.useCase) ?? '');
        return !onSelector(applied);
      })
      .map((edit) => edit.useCase)
      .sort(compareString);
    const sameModel: string[] = [];
    const fallback: string[] = [];
    const fallbackDeltas = new Map<string, ReachDelta>();
    for (const route of base.routes) {
      const useCase = route.useCase;
      if (editedSet.has(useCase) || unassigned.has(useCase)) continue;
      const applied = modelOf.get(route.role);
      const destination = final.get(useCase);
      if (
        onSelector(applied) &&
        destination !== null &&
        destination !== undefined &&
        destination.provider === provider &&
        destination.model === model &&
        changed.some((role) => role.role === route.role)
      ) {
        sameModel.push(useCase);
        continue;
      }
      // By the CONTRIBUTING role's identity, never by the selectors differing: a
      // fallback role may share the primary's selector while the primary itself
      // is unchanged (same exposure, Think already at the override's value). The
      // row's delta is those roles' alone — the group's union may carry roles
      // outside its chain (another routed role, a defined model nothing routes).
      const retarget = group.changes.find(
        (change) =>
          change.changeRole &&
          users.get(change.changeRole)?.includes(useCase) &&
          !sameModelFacts(modelOf.get(change.changeRole)!, change.modelFacts)
      );
      if (retarget && !staged.has(useCase)) {
        if (retarget.changeRole === route.role) sameModel.push(useCase);
        else {
          fallback.push(useCase);
          // A different fallback model has no exposure-only delta.
        }
        continue;
      }
      const contributing = changed.filter(
        (candidate) => candidate.role !== route.role && users.get(candidate.role)?.includes(useCase)
      );
      if (contributing.length > 0) {
        fallback.push(useCase);
        fallbackDeltas.set(useCase, deltaOver(contributing));
      }
    }
    out.push({
      key,
      provider,
      model,
      // Over the roles STAYING: a selector whose only role is leaving is empty at
      // override time, so a join onto it "routes X", not "also".
      selectorHadRoles: rolesOn.length > 0,
      addedCaps: delta.addedCaps,
      removedCaps: delta.removedCaps,
      think: delta.think,
      staged: {
        exposedCaps: canonicalCapList(authority.exposedCaps),
        thinkMode: authority.thinkMode,
      },
      answers: stagedAnswersOf(base, changes, authority),
      asserts: authority.assertCapabilities !== undefined,
      edited,
      joins,
      sameModel: sameModel.sort(compareString),
      fallback: fallback.sort(compareString),
      fallbackDeltas,
      affectedRoles: changed
        .filter((role) => users.get(role.role)?.length === 0)
        .map((role) => role.role)
        .sort(compareString),
      factsChanged: [...factsChanged].sort(compareString),
      changeId: changeStableID(group.changes[0]),
      governed: [...group.governed].sort(compareString),
    });
  }
  return out;
}

export function projectDraft(base: DraftBaseProjection, draft: Draft): ProjectedDraft {
  const review = new Set(draft.needsReview);
  const routeRows = new Map<string, RowMarkers>();
  const roleRows = new Map<string, RowMarkers>();
  const providerRows = new Map<string, RowMarkers>();
  const selectorUseCases = new Map<string, string[]>();
  const governedUseCases = new Map<string, string[]>();
  const confirmUseCases = new Map<string, string[]>();
  const normalized = new Map<string, RouteChange>();
  const touched = touchedUseCasesOf(base, draft.changes);
  const groups = selectorGroups(
    base,
    draft.changes,
    draft.source.kind === 'applied' ? new Set(['agent', ...touched]) : undefined
  );
  const narrowing = narrowingOf(base, draft.changes);
  const confirmations = confirmationSetsOf(base, draft.changes, new Set(narrowing.keys()));

  for (const [key, group] of groups) {
    const affected = [...group.affected].sort(compareString);
    const governed = [...group.governed].sort(compareString);
    const unknownUseCases = [...(confirmations.get(key) ?? [])].sort(compareString);
    const authority = selectorWriter(group);
    const latest = group.changes[group.changes.length - 1];
    for (const change of group.changes) {
      const target = change.role && base.models.find((m) => m.role === change.role);
      const normalizedChange = coalesceRouteChange(
        change,
        change.role ? change : authority,
        unknownUseCases
      );
      // Binds display the target's final selector values, but never write
      // those values. A later assertion can change them after the bind.
      if (target) {
        const values = selectorValuesOf(base, draft.changes, change.modelFacts)(target);
        normalizedChange.exposedCaps = [...values.exposed];
        normalizedChange.thinkMode = values.think;
        normalizedChange.capabilityFacts = requestFactsFrom(
          answersAfter(base, draft.changes, target)
        );
      }
      normalizedChange.confirmUnknown = acknowledges(latest, unknownUseCases);
      normalized.set(change.useCase, normalizedChange);
      selectorUseCases.set(change.useCase, affected);
      governedUseCases.set(change.useCase, governed);
      confirmUseCases.set(change.useCase, unknownUseCases);
    }
  }

  // [W6] Rows are marked by REACH, not by the confirmation set: edited and
  // same-model rows are modified (their own values change), fallback rows are
  // affected (what they fall back to changes), confirmation-only siblings are
  // left alone. A row reached by several groups keeps its highest reach; its
  // review state is the OR over every group that reaches it (§3.3, §4.6).
  const reachGroups = reachGroupsOf(base, draft.changes, groups);
  const routeReach = new Map<string, RouteReachEntry>();
  const reviewOf = (group: ReachGroup): boolean =>
    groups.get(group.key)?.changes.some((change) => review.has(changeStableID(change))) === true;
  for (const group of reachGroups) {
    for (const edit of group.edited) {
      routeReach.set(edit.useCase, { reach: 'edited', group });
      markRow(routeRows, edit.useCase, { modified: true, needsReview: reviewOf(group) });
    }
  }
  for (const group of reachGroups) {
    for (const useCase of group.sameModel) {
      if (!routeReach.has(useCase)) routeReach.set(useCase, { reach: 'same-model', group });
      markRow(routeRows, useCase, { modified: true, needsReview: reviewOf(group) });
    }
  }
  for (const group of reachGroups) {
    for (const useCase of group.fallback) {
      if (!routeReach.has(useCase)) routeReach.set(useCase, { reach: 'fallback', group });
      markRow(routeRows, useCase, { affected: true, needsReview: reviewOf(group) });
    }
    // A defined model nothing routes still takes the selector's override
    // (SetRoleOverrides is keyed by selector): its row says so.
    for (const role of group.affectedRoles)
      markRow(roleRows, role, { affected: true, needsReview: reviewOf(group) });
  }

  for (const change of draft.changes) {
    const needsReview = review.has(changeStableID(change));
    switch (change.kind) {
      case 'route':
        break; // marked per selector group above
      case 'route-unassign':
        markRow(routeRows, change.useCase, { modified: true, needsReview });
        break;
      case 'provider-add':
      case 'provider-update':
      case 'provider-remove':
        markRow(providerRows, change.name, { modified: true, needsReview });
        break;
      case 'provider-key-set':
      case 'provider-key-clear':
      case 'provider-key-migrate':
        markRow(providerRows, change.name, { keyStaged: true, needsReview });
        break;
      case 'role-remove':
        markRow(roleRows, change.role, { modified: true, needsReview });
        break;
    }
  }

  return {
    changes: draft.changes.map((change) =>
      change.kind === 'route' ? (normalized.get(change.useCase) ?? change) : change
    ),
    routeRows,
    roleRows,
    providerRows,
    selectorUseCases,
    governedUseCases,
    confirmUseCases,
    reachGroups,
    routeReach,
  };
}

/**
 * [A2] The routes as they WILL stand after Apply: the staged route wins, a
 * staged unassign empties the slot, everything else is the base. ONE derivation
 * for row values, provider usage and impact copy, so no card computes a
 * different partial answer.
 */
export function effectiveRoutes(
  base: DraftBaseProjection,
  changes: readonly Change[]
): Map<string, { provider: string; model: string } | null> {
  const byRole = new Map(base.models.map((model) => [model.role, model]));
  const out = new Map<string, { provider: string; model: string } | null>();
  for (const route of base.routes) {
    const model = byRole.get(route.role);
    const shared = changes.find(
      (change): change is RouteChange => change.kind === 'route' && change.changeRole === route.role
    );
    if (shared) {
      out.set(route.useCase, {
        provider: shared.modelFacts.provider,
        model: shared.modelFacts.model,
      });
      continue;
    }
    out.set(
      route.useCase,
      model === undefined ? null : { provider: model.provider, model: model.modelName }
    );
  }
  for (const change of changes) {
    if (change.kind === 'route')
      out.set(change.useCase, {
        provider: change.modelFacts.provider,
        model: change.modelFacts.model,
      });
    if (change.kind === 'route-unassign') out.set(change.useCase, null);
  }
  return out;
}

/**
 * provider → use cases that reach it, sorted; providers nothing reaches are absent.
 *
 * [X3] A direct route is not the only way a use case reaches a provider: the
 * backend resolves fallback chains and reports the result per model as
 * `routedUseCases`. Passing `base` folds that fallback-inclusive truth in, so a
 * provider reached only through a fallback is not reported as `not routed`. A use
 * case bound by identity follows the new chain. Legacy stages without an
 * explicit role keep the older direct-target preview.
 */
export function providerUsage(
  routes: ReadonlyMap<string, { provider: string; model: string } | null>,
  // [K10][C8] Both REQUIRED. Omitting them is not a smaller question, it is a
  // DIFFERENT and quietly wrong answer — a provider reached only through a
  // fallback chain reports as `not routed` — and an optional parameter is an
  // invitation to ask for that answer by accident.
  base: DraftBaseProjection,
  changes: readonly Change[]
): Map<string, string[]> {
  const out = new Map<string, Set<string>>();
  const add = (provider: string, useCase: string) => {
    const seen = out.get(provider);
    if (seen === undefined) out.set(provider, new Set([useCase]));
    else seen.add(useCase);
  };
  for (const [useCase, target] of routes) {
    if (target === null) continue;
    add(target.provider, useCase);
  }
  const staged = stagedAwayUseCases(changes);
  const users = roleUsers(base, changes);
  for (const model of base.models) {
    const shared = changes.find(
      (change): change is RouteChange => change.kind === 'route' && change.changeRole === model.role
    );
    for (const useCase of users.get(model.role) ?? [])
      if (
        !staged.has(useCase) ||
        changes.some(
          (c) =>
            c.kind === 'route' && c.useCase === useCase && (c.role || c.newRole || c.changeRole)
        )
      )
        add(shared?.modelFacts.provider ?? model.provider, useCase);
  }
  return new Map(
    [...out].map(([provider, seen]) => [provider, [...seen].sort(compareString)] as const)
  );
}

// ---------------------------------------------------------------------------
// Floors across a selector (#263 wave 4c)
//
// A route change governs every use case its selector reaches (§4.5), so the
// model it picks must meet EVERY one of their floors, not only the edited use
// case's — Apply is gated on the whole set. The helpers below derive that set
// through `projectDraft`, the same reducer whose normalization Apply sends, so
// the picker's verdict and the request cannot disagree.
// ---------------------------------------------------------------------------

/** The facts a defined model carries, in the shape a route change sends. */
export const modelFactsOf = (model: ModelProjection): ModelFacts => ({
  provider: model.provider,
  model: model.modelName,
  type: model.type,
  ...(model.parameters === undefined ? {} : { parameters: model.parameters }),
  ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
  ...(model.dimensions === undefined ? {} : { dimensions: model.dimensions }),
});

/** The union of the Firn floors of `useCases`, in canonical capability order. */
export const unionFloor = (useCases: readonly string[]): CapabilityName[] =>
  CAPABILITY_NAMES.filter((cap) =>
    useCases.some((useCase) => (USE_CASE_FLOORS.get(useCase) ?? []).includes(cap))
  );

/** `change` staged over the draft as it stands, projected. Route changes never
 *  touch a key ref, so a throwaway vault is honest here. */
const probeProjection = (base: DraftBaseProjection, draft: Draft, change: RouteChange) =>
  projectDraft(base, stageChange(draft, change, new KeyVault(new Map())));

const changedFirst = (useCase: string, set: readonly string[] | undefined): string[] => [
  useCase,
  ...(set ?? []).filter((other) => other !== useCase),
];

/**
 * Every use case the backend would ask the user to CONFIRM for `change`, the
 * changed one first when it is asked: `projectDraft`'s `confirmUseCases` for
 * its selector group — [#493] the floorless use cases the draft touches that
 * the group reaches, never a route the change leaves alone. The editor reads
 * it for the unknown-requirements acknowledgement only; floors read
 * `governedUseCasesOf`.
 */
export function affectedUseCases(
  base: DraftBaseProjection,
  draft: Draft,
  change: RouteChange
): string[] {
  const asked = probeProjection(base, draft, change).confirmUseCases.get(change.useCase) ?? [];
  return asked.includes(change.useCase) ? changedFirst(change.useCase, asked) : [...asked];
}

/**
 * [#350] How `change`, staged over the draft as it stands, can narrow each
 * route it touches (`narrowingOf`): what the question names for each use case
 * it asks about.
 */
export const narrowingFor = (
  base: DraftBaseProjection,
  draft: Draft,
  change: RouteChange
): Map<string, Narrowing> =>
  narrowingOf(base, stageChange(draft, change, new KeyVault(new Map())).changes);

/**
 * Every use case `change` would GOVERN, the changed one first, then the rest
 * sorted: `projectDraft`'s `governedUseCases` for its selector group. The
 * eligibility set — what the picker's floors and the exposure checklist's
 * required caps read. Not what the change alters: that is `editReachFor`.
 */
export function governedUseCasesOf(
  base: DraftBaseProjection,
  draft: Draft,
  change: RouteChange
): string[] {
  return changedFirst(
    change.useCase,
    probeProjection(base, draft, change).governedUseCases.get(change.useCase)
  );
}

/** What staging one route change alters on its selector (`editReachFor`). */
export interface EditReachGroup {
  /**
   * The selector's reach group with the change staged, its roles compared with
   * what the rest of the draft already gives them: `sameModel` and `fallback`
   * hold the routes whose own values or fallback change, `affectedRoles` the
   * roles that route nothing. `edited` still lists every route staged onto it.
   */
  group: ReachGroup;
  /** Whether the other routes staged onto the selector change: Done gives them this change's values. */
  peersChange: boolean;
}

/**
 * [#307] What staging `change` over `draft` alters on its selector, measured
 * from the draft as it stands WITHOUT it: Done replaces this route's own
 * staging and makes it the selector group's latest change, whose values the
 * group takes. The same reach the row markers read (`reachGroupsOf`), with the
 * rest of the draft rather than the applied document as the baseline, so a
 * route another staged change already moved is named only if this one moves
 * it again, and one this change moves back is named too. A destination
 * report, like `reachGroupsOf`: when Done moves this route's own staged change
 * off another model (or drops it), the group it leaves changes too, and only
 * the rows say so. Undefined only for a change the probe does not group
 * (never for a route change).
 */
export function editReachFor(
  base: DraftBaseProjection,
  draft: Draft,
  change: RouteChange
): EditReachGroup | undefined {
  const selector = { provider: change.modelFacts.provider, model: change.modelFacts.model };
  const id = changeStableID(change);
  const others = draft.changes.filter((staged) => changeStableID(staged) !== id);
  const probe = stageChange(draft, change, new KeyVault(new Map())).changes;
  const key = selectorKey(selector.provider, selector.model);
  const selectorGroup = selectorGroups(base, probe, gateScopeOf(base, draft, probe)).get(key);
  if (selectorGroup === undefined) return undefined;
  const [group] = reachGroupsOf(
    base,
    probe,
    new Map([[key, selectorGroup]]),
    selectorValuesOf(base, others, selector)
  );
  const held = selectorAuthority(
    { provider: selector.provider, modelName: selector.model },
    others
  );
  return {
    group,
    peersChange:
      held !== undefined &&
      (!sameCaps(held.exposedCaps, change.exposedCaps) || held.thinkMode !== change.thinkMode),
  };
}

/**
 * The change the editor would stage for a defined model before any exposure
 * edit, from the staged changes alone: the selector authority's exposure,
 * assertion and Think when present, else the model's own, with the model's
 * applied facts. The picker's cards and the Assign list read it through
 * `draftProbe`, which judges it on the draft; a floor that exposure misses
 * is the verdict, never something the probe asserts on the user's behalf.
 */
export function probeRouteChange(
  useCase: string,
  model: ModelProjection,
  changes: readonly Change[] = []
): RouteChange {
  const authority = selectorAuthority(model, changes);
  const exposed = authority?.exposedCaps ?? model.exposedCapabilities;
  return {
    kind: 'route',
    useCase,
    modelFacts: modelFactsOf(model),
    capabilityFacts: requestFactsOf(model),
    // Canonical order, as every capability array crosses the transport.
    exposedCaps: CAPABILITY_NAMES.filter((cap) => exposed.includes(cap)),
    // [#459] A selector's staged assertion answers for the model, as it will
    // once applied.
    ...(authority?.assertCapabilities === undefined
      ? {}
      : { assertCapabilities: authority.assertCapabilities }),
    thinkMode: authority?.thinkMode ?? model.thinkMode,
    confirmUnknown: false,
  };
}

/**
 * [#459] The draft a pick of `model` for `useCase` joins: everything staged
 * except the route's own staging, which counts only while it targets the
 * model (a re-pick restores it; a pick elsewhere replaces it).
 */
export const keptForPick = (
  changes: readonly Change[],
  useCase: string,
  model: Pick<ModelProjection, 'provider' | 'modelName'>
): Change[] =>
  changes.filter(
    (change) =>
      !(
        change.kind === 'route' &&
        change.useCase === useCase &&
        (change.modelFacts.provider !== model.provider ||
          change.modelFacts.model !== model.modelName)
      )
  );

/**
 * [#459] The probe of picking `model` for `useCase`, judged on the draft it
 * joins (`keptForPick`): what the model holds there (`exposureAfter`) and
 * what it answers then (`factsAfterDraft`: a list the draft takes away no
 * longer counts). The picker's cards and the Assign list's reasons read it,
 * so both give the verdict the pick itself would get.
 */
export function draftProbe(
  base: DraftBaseProjection,
  changes: readonly Change[],
  useCase: string,
  model: ModelProjection
): RouteChange {
  const kept = keptForPick(changes, useCase, model);
  const exposed = exposureAfter(base, kept, model);
  return {
    ...probeRouteChange(useCase, model, changes),
    exposedCaps: CAPABILITY_NAMES.filter((cap) => exposed.includes(cap)),
    capabilityFacts: requestFactsFrom(factsAfterDraft(base, kept, model)),
  };
}

/** The latest raw staging is the authority projectDraft coalesces this selector onto. */
export const selectorAuthority = (
  model: Pick<ModelProjection, 'provider' | 'modelName'> | null,
  changes: readonly Change[]
): RouteChange | undefined =>
  model === null
    ? undefined
    : [...changes]
        .reverse()
        .find(
          (change): change is RouteChange =>
            change.kind === 'route' &&
            !change.role &&
            change.modelFacts.provider === model.provider &&
            change.modelFacts.model === model.modelName
        );

/** One floor capability a model lacks, and the use cases whose floor asks for it. */
export interface FloorShortfall {
  cap: CapabilityName;
  useCases: string[];
  /** [#459] No source has answered `cap`: not verified, never a no. */
  unverified?: true;
  /**
   * [#311] Per use case, the roles it passes through to reach the selector —
   * its own role first, the role on the selector last — when it does not run
   * on the selector directly. Attached by `withReach`; absent otherwise.
   */
  via?: ReadonlyMap<string, readonly string[]>;
}

/**
 * [#311] How `useCase` reaches `selector`: the shortest fallback chain from
 * the role it runs on to a role on the selector, both ends included, as the
 * projection's `fallbacks` describe it. Empty when the use case is unrouted
 * or nothing it falls back to is on the selector.
 */
export function reachOf(
  base: DraftBaseProjection,
  useCase: string,
  selector: { readonly provider: string; readonly model: string }
): string[] {
  const start = base.routes.find((route) => route.useCase === useCase)?.role;
  if (start === undefined) return [];
  const byRole = new Map(base.models.map((model) => [model.role, model]));
  const onSelector = (role: string): boolean => {
    const model = byRole.get(role);
    return (
      model !== undefined &&
      model.provider === selector.provider &&
      model.modelName === selector.model
    );
  };
  const parent = new Map<string, string | null>([[start, null]]);
  const queue = [start];
  while (queue.length > 0) {
    const role = queue.shift() as string;
    if (onSelector(role)) {
      const path: string[] = [];
      for (let at: string | null = role; at !== null; at = parent.get(at) ?? null) path.unshift(at);
      return path;
    }
    for (const fallback of byRole.get(role)?.fallbacks ?? []) {
      if (!parent.has(fallback)) {
        parent.set(fallback, role);
        queue.push(fallback);
      }
    }
  }
  return [];
}

/**
 * [#311] The use cases the draft routes onto `selector` itself: after Apply
 * they run there directly, whatever chain their applied role has today.
 */
export const routedOnto = (
  changes: readonly Change[],
  selector: { readonly provider: string; readonly model: string }
): string[] =>
  changes.flatMap((change) =>
    change.kind === 'route' &&
    change.modelFacts.provider === selector.provider &&
    change.modelFacts.model === selector.model
      ? [change.useCase]
      : []
  );

/**
 * [#311] The same shortfalls with each chain-reached use case's route to the
 * selector attached, so every line that names the use case can also say how
 * it gets there — the one code path for the editor's notice and refusal, the
 * picker's blocked card, the Assign list's reason and a refusal the backend
 * returns on that use case's row. `routed` names the use cases the change
 * itself routes onto the selector: after it they run there directly, so the
 * chain their applied role has today is not how they reach it.
 */
export const withReach = (
  short: readonly FloorShortfall[],
  base: DraftBaseProjection,
  selector: { readonly provider: string; readonly model: string },
  routed: readonly string[] = []
): FloorShortfall[] =>
  short.map((entry) => {
    const via = new Map<string, readonly string[]>();
    for (const useCase of entry.useCases) {
      if (routed.includes(useCase)) continue;
      const path = reachOf(base, useCase, selector);
      if (path.length > 1) via.set(useCase, path);
    }
    return via.size === 0 ? entry : { ...entry, via };
  });

/**
 * [#459] What a route change's model will answer for each capability: the
 * user's assertion, which answers every capability, else the model's counted
 * evidence (an owner's list on the selector is in that evidence as explicit).
 */
export interface CapabilityAnswers {
  readonly caps: readonly CapabilityName[];
  readonly knownCaps: readonly CapabilityName[];
}

export const answersOf = (change: RouteChange): CapabilityAnswers =>
  change.assertCapabilities === undefined
    ? change.capabilityFacts
    : { caps: change.assertCapabilities, knownCaps: CAPABILITY_NAMES };

/**
 * [#459] What a model will answer once a role of `type` joins its selector:
 * its projected evidence, plus the type floor go-llm adds offline for an
 * openai-compat provider wherever no explicit list answers and no source has
 * said no (a type outranks only an inconclusive attempt or nothing). The
 * selector Apply explains is the same (withSelector); the shared gate fixture
 * pins the two together. For the card's own type it adds nothing.
 */
export function routeFactsOf(
  model: Pick<ModelProjection, 'capabilityFacts'>,
  type: ModelType,
  apiFormat: string | undefined
): CapabilityFacts {
  const facts = requestFactsOf(model);
  const evidence = model.capabilityFacts.evidence;
  if (apiFormat !== 'openai-compat' || evidence.some((entry) => entry.source === 'explicit')) {
    return facts;
  }
  const typed = new Set(
    TYPE_DERIVED_CAPABILITIES[type].filter((cap) => {
      const entry = evidence.find((e) => e.capability === cap);
      return entry === undefined || entry.state === 'unknown' || entry.state === 'inconclusive';
    })
  );
  return {
    caps: CAPABILITY_NAMES.filter((cap) => facts.caps.includes(cap) || typed.has(cap)),
    knownCaps: CAPABILITY_NAMES.filter((cap) => facts.knownCaps.includes(cap) || typed.has(cap)),
  };
}

/** [#459] A projected model's counted evidence as a request's two masks. */
export const requestFactsOf = (model: Pick<ModelProjection, 'capabilityFacts'>): CapabilityFacts =>
  requestFactsFrom(model.capabilityFacts);

/** [#459] Answers as a request's two masks. */
export const requestFactsFrom = (answers: CapabilityAnswers): CapabilityFacts => ({
  caps: [...answers.caps],
  knownCaps: [...answers.knownCaps],
});

/**
 * Every floor capability `answers` does not say yes to, in canonical order,
 * with the use cases that need it in the order given (the edited one first,
 * from `governedUseCasesOf`); empty means the model serves them all. One no
 * source answered is `unverified` — not verified, never a no, and Apply
 * refuses it all the same (#459).
 */
export function floorShortfalls(
  answers: CapabilityAnswers,
  useCases: readonly string[]
): FloorShortfall[] {
  return CAPABILITY_NAMES.flatMap((cap) => {
    if (answers.caps.includes(cap)) return [];
    const needing = useCases.filter((useCase) =>
      (USE_CASE_FLOORS.get(useCase) ?? []).includes(cap)
    );
    if (needing.length === 0) return [];
    return [
      answers.knownCaps.includes(cap)
        ? { cap, useCases: needing }
        : { cap, useCases: needing, unverified: true as const },
    ];
  });
}

/**
 * `agent needs tool_call` / `chat, agent need tool_call` — a shortfall as one
 * clause per missing capability: the picker's blocked-card line, the Assign
 * list's reason, the editor's refusal and a refusal on a row, so all of them
 * say the same thing. A use case that reaches the model through a fallback
 * chain carries it: `agent (via cloud-coder → cloud-pro) needs tool_call`.
 */
export const shortfallLine = (short: readonly FloorShortfall[]): string =>
  short
    .map(({ cap, useCases, via }) => {
      const named = useCases.map((useCase) => {
        const path = via?.get(useCase);
        return path === undefined ? useCase : `${useCase} (via ${path.join(' → ')})`;
      });
      return `${named.join(', ')} need${useCases.length === 1 ? 's' : ''} ${cap}`;
    })
    .join('; ');

/**
 * The request the draft currently means, validated by the same parser that
 * guards inbound payloads: a drafting bug (a stray key ref, a missing
 * targetRevision, a non-canonical capability array) fails here, at the boundary
 * that produced it, instead of arriving as an opaque diagnostics result.
 */
export function buildApplyRequest(
  base: DraftBaseProjection,
  draft: Draft,
  vault: KeyVault,
  mode: ApplyMode,
  keyDestination: KeyDestination
): SettingsApplyRequest {
  const keys = vault.extractForApply();
  const hasLiteralKey = Object.values(keys).some((v) => !v.includes('${'));
  return parseSettingsApplyRequest(
    {
      ...(mode === 'apply' && draft.targetRevision !== undefined
        ? { targetRevision: draft.targetRevision }
        : {}),
      source: draft.source,
      changes: projectDraft(base, draft).changes.map((change) => {
        if (change.kind !== 'route' || change.role === undefined) return change;
        const { kind, useCase, role, confirmUnknownUseCases } = change;
        return {
          kind,
          useCase,
          role,
          ...(confirmUnknownUseCases
            ? { confirmUnknown: change.confirmUnknown, confirmUnknownUseCases }
            : {}),
        };
      }),
      keys,
      ...(hasLiteralKey ? { keyDestination } : {}),
    },
    mode
  );
}

// ---------------------------------------------------------------------------
// Active-profile provenance
//
// Display-only, schema-versioned, and never trusted: an unreadable, unknown-
// versioned, or malformed record reads as "no provenance" rather than as data.
// Every storage access is wrapped, because the accessor itself throws in a
// blocked-storage context.
// ---------------------------------------------------------------------------

export const ACTIVE_PROFILE_KEY = 'firn.golem.activeProfile';

export interface ActiveProfileProvenance {
  version: 1;
  profileId: string;
  appliedRevision: string;
}

const activeProfileStorage = (): Storage | null => {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null; // storage denied: provenance is display-only, so carry on
  }
};

export function readActiveProfile(): ActiveProfileProvenance | null {
  let raw: string | null;
  try {
    raw = activeProfileStorage()?.getItem(ACTIVE_PROFILE_KEY) ?? null;
  } catch {
    return null;
  }
  if (raw === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(value) || !hasOnlyKeys(value, ['version', 'profileId', 'appliedRevision'])) {
    return null;
  }
  if (value.version !== 1 || !isProfileID(value.profileId) || !isRevision(value.appliedRevision)) {
    return null;
  }
  return { version: 1, profileId: value.profileId, appliedRevision: value.appliedRevision };
}

function writeActiveProfile(value: ActiveProfileProvenance | null): void {
  try {
    const storage = activeProfileStorage();
    if (storage === null) return;
    if (value === null) storage.removeItem(ACTIVE_PROFILE_KEY);
    else storage.setItem(ACTIVE_PROFILE_KEY, JSON.stringify(value));
  } catch {
    return; // a denied or full store loses a label, nothing more
  }
}

/**
 * Only an acknowledged, actually-applied write moves provenance. An apply that
 * came from a profile records it; a blank build clears it; an edit of the
 * active document keeps whatever origin it already had; and an unknown outcome
 * clears it, because the label can no longer be trusted (§4.6a).
 */
export function recordApplyProvenance(source: ApplySource, event: DraftEvent): void {
  if (event.kind === 'rejected') {
    writeActiveProfile(null);
    return;
  }
  if (event.kind !== 'result' || event.result.status !== 'applied') return;
  switch (source.kind) {
    case 'applied':
      return;
    case 'blank':
      writeActiveProfile(null);
      return;
    case 'profile': {
      const appliedRevision = event.result.projection.revision;
      writeActiveProfile(
        isProfileID(source.profileId) && isRevision(appliedRevision)
          ? { version: 1, profileId: source.profileId, appliedRevision }
          : null
      );
    }
  }
}
