/**
 * Golem configuration workspace — the app-global `tab-golem-config` surface
 * (#263 Slice B, spec §3.1/§4).
 *
 * This component owns the whole write flow: the draft, the key vault, the two
 * bootstrap sources, the Apply/Confirm/Cancel calls, and every §4.6/§4.6a
 * transition they can land in. Two rules shape all of it:
 *
 * - The draft and any pending API-key VALUE live in refs on THIS component,
 *   never in a store and never in anything serializable (§3.2). Crossing the
 *   pane boundary for tab close and app quit therefore ships FUNCTIONS through
 *   `configCloseGuard`, not data.
 * - `settleDraft` is the single place a draft settles and the single place key
 *   refs are cleared (§5.6). Every outcome below — result, expiry, cancel,
 *   discard, teardown, transport rejection — reaches it through `settle`, so
 *   "were the values dropped?" has exactly one answer per outcome.
 *
 * It also hosts a SECOND, independent flow: the grant-only approval (spec D13,
 * I15). It shares the consent prompt and the cancel binding but nothing else —
 * it writes no document, so it never reaches `settle` and therefore never
 * settles a draft or clears a key ref. The prompt's `intent` is what keeps the
 * two apart; the section that owns it is marked below.
 *
 * There is one instance per app, so nothing here is workspace-scoped: Firn's
 * settings calls read one process-wide snapshot.
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import { useGolemStore } from '../../stores/golemStore';
import { useActiveAccent } from '../../stores/ideStore';
import { showGolem } from '../../utils/commands';
import { WindowRaise } from '../../wails/runtime';
import { moveTwoButtonDialogFocus } from '../../utils/twoButtonDialog';
import { useLiveAnnouncement } from '../../hooks/useLiveAnnouncement';
import {
  ApplyGolemSettings,
  CancelGolemSettingsApply,
  ConfirmGolemDestinationGrants,
  ConfirmGolemSettingsApply,
  CreateGolemSettings,
  GetGolemSettings,
  ListGolemProfiles,
  LoadGolemProfile,
  PrepareGolemDestinationGrants,
  RefreshGolemProviderModels,
  ReloadGolemSettings,
  RetryGolemCredentials,
  SaveGolemProfileAs,
} from '../../wails/bindings';
import type { ai } from '../../wails/bindings';
import {
  boundedGolemMessage,
  parseSettingsProjection,
  parseSettingsReloadResult,
  type ProviderProjection,
  type SettingsDiagnostic,
  type SettingsProjection,
} from '../../types/golem';
import {
  KeyVault,
  buildApplyRequest,
  changeStableID,
  cleanDraft,
  draftChangeCount,
  effectiveRoutes,
  isDraftDirty,
  answersOf,
  meetsUseCaseFloor,
  parseCancelSettingsApplyResult,
  parseDestinationGrantsResult,
  parseGolemProfileListResult,
  parseGolemProfileLoadResult,
  parseGolemProfileSaveResult,
  parseSaveGolemProfileAsRequest,
  parseRefreshGolemProviderModelsResult,
  parseSettingsApplyResult,
  providerAccessChanged,
  projectDraft,
  providerUsage,
  readActiveProfile,
  recordApplyProvenance,
  replaceStagedChanges,
  retainsKeys,
  setTargetRevision,
  settleDraft,
  stageChange,
  unstageChange,
  type ApplyChallenge,
  type ApplyConflictKind,
  type ApplyMode,
  type Change,
  type ChangeDropSet,
  type ConsentPromptIntent,
  type CredentialOutcome,
  type DestinationGrantsStatus,
  type DraftEvent,
  type GolemProfileSaveResult,
  type KeyDestination,
  type ProfileDraftProjection,
  type SettingsApplyRequest,
  type SettingsApplyResult,
} from '../../types/golemConfig';
import {
  capitalizeStoreName,
  formatProfileDiagnostic,
  formatSettingsDiagnostic,
  storeName,
} from '../../utils/settingsDiagnostics';
import { changedListingRows, listingMessages, maskProviderEvidence } from './listingResults';
import { listingCost } from './providerPresets';
import { ModelDiscoveryContext } from './modelDiscovery';
import { useDiscoveryActions } from './useDiscoveryActions';
import { useActionAnnouncements } from './useActionAnnouncements';
import { ApplyBar, type EditorFocusRequest } from './ApplyBar';
import { SaveProfileButton, type AcquireRevisionOutcome } from './SaveProfileButton';
import { registerConfigCloseHandler, type ConfigCloseIntent } from './configCloseGuard';
import styles from './GolemConfig.module.css';
import {
  APPLIED_SOURCE_VALUE,
  BLANK_SOURCE_VALUE,
  LIST_LIMITED_COPY,
  TRANSPORT_UNAVAILABLE_COPY,
  buildProfileSelectModel,
  sourceSelectValue,
  startFromProfileId,
  type ProfileListState,
} from './profileSelect';
import {
  SourcePicker,
  SOURCE_DESCRIPTION_ID,
  SOURCE_LOADING_ID,
  SOURCE_PICKER_ID,
} from './SourcePicker';
import { CapabilityContext } from './capabilityContext';
import { GOLEM_CHANGE_ID, GOLEM_ROW_KEY, GolemModelCard } from './GolemModelCard';
import { GOLEM_USE_CASE } from './golemModel';
import { endpointScope } from '../../utils/golemConsentScope';
import { PROVIDERS_HEADING_ID, ProvidersCard } from './ProvidersCard';
import { RoutingCard } from './RoutingCard';
import { routeRowKey, routingOwnsDiagnostic } from './routingRows';
import { StatusText, type StatusTone } from './StatusText';

/** Keep editor instances alive while a standalone listing awaits approval. */
function ConfigurationCards({
  value,
  children,
  inert,
}: ComponentProps<typeof CapabilityContext.Provider> & { inert: boolean }) {
  return (
    <CapabilityContext.Provider value={value}>
      <div inert={inert} className={styles.cardGroup}>
        {children}
      </div>
    </CapabilityContext.Provider>
  );
}

const STATE_LABEL: Record<SettingsProjection['state'], string> = {
  ready: 'Ready',
  limited: 'Limited',
  invalid: 'Invalid',
  missing: 'Missing',
};

const STATE_TONE: Record<SettingsProjection['state'], StatusTone> = {
  ready: 'ok',
  limited: 'limited',
  invalid: 'bad',
  missing: 'dim',
};

const ORIGIN_LABEL: Record<SettingsProjection['sourceOrigin'], string> = {
  none: 'No configuration found',
  env: 'Environment override',
  working_directory: 'Working directory models.json',
  user_config: 'User configuration directory',
  legacy: 'Legacy configuration directory',
};

/**
 * Why editing is off (spec §4.6). `limited` covers both write-blocked reasons —
 * a read-only document and an unsafe mutation identity — because the backend
 * collapses `readOnly || !editable` onto that state and emits the naming
 * diagnostic beside it. `missing` is not a block: it is the bootstrap path.
 */
const EDITING_UNAVAILABLE: Partial<Record<SettingsProjection['state'], string>> = {
  limited:
    'Editing is unavailable while this configuration is Limited. The notices below name the reason; repair it in the file, then Refresh.',
  invalid:
    'Editing is unavailable: this configuration could not be loaded, so there is nothing safe to change. Repair it in the file, then Refresh.',
};

/** The CAS token is 64 hex characters; the head identifies a revision at a
 * glance and the full value stays available on hover. */
const REVISION_HEAD = 12;

/** The one copy vocabulary, shared with the diagnostics the backend returns. */
const copy = (code: Parameters<typeof formatSettingsDiagnostic>[0]): string =>
  formatSettingsDiagnostic(code, '', '').text;

const APPLIED = 'Configuration applied.';
const APPLIED_UNCERTAIN =
  'Configuration applied. Golem could not confirm the write reached disk; check it after a restart.';
/** §5.6: shown before the base copy for `consentOutcome: 'recorded'`. */
const CONSENT_RECORDED = 'Destination approval saved; configuration not applied.';
const CONSENT_UNCERTAIN = copy('consent_store_failed');
const CHALLENGE_EXPIRED =
  'The approval request expired. Nothing was written. Re-enter any API key and apply again.';
const CHALLENGE_CANCELLED =
  'The approval request was cancelled. Nothing was written. Re-enter any API key and apply again.';
const CANCEL_FAILED =
  'The approval request could not be cancelled. Try again before closing this tab.';
const BUSY_NOTICE =
  'Golem is busy — a run or pending consent prompt owns the idle barrier. Nothing was written; retry when idle.';
const LIMITED_NOTICE = 'This configuration cannot be written. Nothing was applied.';
const REFRESH_BUSY =
  'Golem is busy — a run or pending consent prompt is active. Showing the configuration currently in effect; refresh when idle.';
/** §5.2 fixed copy for the outcome-unknown recovery state. */
const OUTCOME_UNKNOWN = 'The Apply result is unknown. Refresh before making more changes.';
const BUILD_REFUSED = `${copy('invalid_argument')} Review the changes waiting for Apply, then try again.`;
/** #435: the typed keys are dropped, so the refusal is a notice: shown and announced. */
const KEY_DESTINATION_CHANGED = copy('key_destination_changed');

const UNSTAGED_GATE =
  'Apply is unavailable while an editor has unstaged changes. Stage or cancel them first.';
const REVIEW_GATE =
  'Apply is unavailable until every change marked Needs review is re-staged or discarded.';
/** A `target` or `profile_source` conflict: a document moved under the draft. */
const DOCUMENT_CONFLICT =
  'The configuration or a model capability answer changed while this draft was open, so models.json was not written. Reload and re-stage each retained change against the fresh document, or discard the draft.';
/**
 * A `challenge` conflict is a different animal: nothing moved, the approval
 * simply no longer matches the request it was granted for. The token is spent
 * either way (§4.6a), so there is nothing to reload — only a draft to re-stage.
 */
const CHALLENGE_CONFLICT =
  'The destination approval no longer matches this request, so nothing was written and the approval was cancelled. Re-stage each retained change, then apply again to approve the destination once more.';
/** [#490] Why the Golem model and Shared configuration cannot be edited here. */
const GOLEM_READ_ONLY =
  "This configuration is read-only in Firn, so Golem's model can't be changed here. The notices above say why.";
const SHARED_READ_ONLY =
  "This configuration is read-only in Firn, so its routes can't be edited here. The notices above say why.";
/**
 * [#490] The picker and the agent route editor both stage `route:agent`.
 * Neither replaces the other's unfinished input: it asks for it first.
 */
const GOLEM_BLOCKED_BY_SHARED =
  'There are unfinished changes to this route in Shared configuration. Stage or cancel them there first.';
const SHARED_BLOCKED_BY_GOLEM =
  'The Golem model picker has a model chosen but not used. Use it or cancel it under Golem model first.';
const BOOTSTRAP_GATE =
  'A blank configuration needs one provider and an agent route that meets chat, stream, and tool_call.';
/** #435: staged literals were shown going to different places; one request sends one destination. */
const mixedKeysGate = (sName: string, retype: readonly string[]): string =>
  `Apply is unavailable: some staged API keys were entered for ${sName}, others for models.json in plaintext. ${
    retype.length === 1
      ? `Enter the API key for provider ${retype[0]} again.`
      : `Enter the API keys for providers ${retype.join(', ')} again.`
  }`;

/**
 * The grant-only approval (spec D13, I15). It approves destinations for the
 * ACTIVE configuration and writes no document, so every outcome below speaks
 * only about approval — and none of them mentions the draft, because none of
 * them touches it.
 */
const APPROVE_ACTION = 'Check destinations…';
/** Ruling 5: D13 forbids a mount-time probe, so the click is a QUERY — the verb and the tooltip say so. */
const APPROVE_TITLE =
  'Lists remote destinations your agent route can reach that are not yet approved. Approving writes only the consent store; your configuration is unchanged.';
/**
 * [#355] Only the agent route's destination is checked (#491). A model on the
 * same endpoint is covered by its grant; one on another endpoint is not.
 */
const GOLEM_ONLY_CHECKED =
  "Only the Golem model's destination is checked; a destination that only other use cases use is not part of this approval.";
const GRANT_PROMPT_EXPLAINER = `Remote destinations your agent route can reach that have no approval yet. ${GOLEM_ONLY_CHECKED} Approving records consent only; your configuration is not changed.`;
const GRANT_NONE =
  'Nothing to approve. Every remote destination the agent route reaches is already approved.';
/** Never "nothing to approve": a configuration that would not load answered
 * nothing at all, and the diagnostics on this page are the repair. */
const GRANT_CONFIG_INVALID = 'Configuration failed to load — fix the diagnostics above first.';
/** The store's own repair path: one invalid record fails the whole file
 * closed, and no grant can persist until it is fixed or removed. */
const GRANT_UNAVAILABLE =
  'Consent storage unavailable — see repair steps: fix or remove ~/.firn/golem-consent.json, restart Firn, then approve again. Nothing can be approved until it opens cleanly.';
const GRANT_GRANTED = 'Destinations approved. Your configuration was not changed.';
const GRANT_UNCERTAIN =
  'Golem could not confirm whether the approval was saved. Try approving again.';
const GRANT_CONFLICT = `This approval no longer matches: the configuration or a model capability answer changed, or it expired. Nothing was approved. Choose ${APPROVE_ACTION} again to review the current set.`;
const LISTING_EXPIRED = 'The approval request expired. Choose Refresh models again.';
const LISTING_NOTICE = {
  busy: 'Golem is busy. Try again when idle.',
  conflict: 'The provider or approval changed. Reload settings and try again.',
  unavailable: 'Model listing is unavailable. Review the provider and its permissions.',
  uncertain: 'Could not verify destination approval. No model list was requested.',
};

const listingFormat = (sources: readonly string[]) =>
  sources.includes('listing/ollama')
    ? 'ollama'
    : sources.includes('listing/openai-compat')
      ? 'openai-compat'
      : undefined;

const GRANT_EXPIRED = `The approval request expired. Nothing was approved. Choose ${APPROVE_ACTION} again.`;
const GRANT_CANCELLED = 'The approval request was cancelled. Nothing was approved.';

/** One line per closed status; `consent_required` answers with the prompt. */
const GRANT_NOTICE: Record<DestinationGrantsStatus, string> = {
  none: GRANT_NONE,
  consent_required: '',
  granted: GRANT_GRANTED,
  uncertain: GRANT_UNCERTAIN,
  conflict: GRANT_CONFLICT,
  busy: BUSY_NOTICE,
  unavailable: GRANT_UNAVAILABLE,
  config_invalid: GRANT_CONFIG_INVALID,
};

/**
 * The prompt's opening sentence. The intent decides what is at stake — a
 * settings apply is holding a write, a grant-only approval is holding nothing
 * — and the count decides the grammar.
 */
const promptLead = (intent: ConsentPromptIntent, count: number): string => {
  const subject = count === 1 ? 'this remote destination' : `these ${count} remote destinations`;
  return intent === 'grant-only'
    ? `Approve ${subject}. Nothing is written to your configuration.`
    : `Approve ${subject} before the configuration is written.`;
};

/**
 * Says only what discarding does. Whether the draft reached disk is not always
 * known: Confirm can save a destination approval before Apply is cancelled, and
 * a lost Apply reply keeps the draft for review though the file may be saved.
 */
const DISCARD_BODY =
  'The staged changes and any API key you entered are dropped, and models.json does not change.';
const CHALLENGE_CANCELLED_FIRST = 'The pending destination approval is cancelled first.';
const DISCARD_BODY_CHALLENGED = `${DISCARD_BODY} ${CHALLENGE_CANCELLED_FIRST}`;
/** #435: a kept result already changed the store, so "nothing has been written" would be false. */
const discardBodyStoreChanged = (sName: string): string =>
  `The staged changes and any API key you entered are dropped, and models.json does not change. Key changes ${sName} already made stay.`;
/**
 * A grant-only prompt with a CLEAN draft behind it: closing, refreshing, or
 * switching source has nothing staged to discard — the only thing `unsaved`
 * is protecting is the open approval, so the dialog says exactly that instead
 * of claiming staged changes and a key are being dropped.
 */
/**
 * A draft whose ONLY change is the replacement source (§3.3 counts that as one
 * change, so the guard fires) has nothing staged and no key: claiming staged
 * changes and an API key are dropped would be a lie. It says what actually goes.
 */
const SOURCE_ONLY_BODY =
  'This draft only replaces the source; switching drops that replacement, and models.json does not change.';
/** #435: a result dropped the key edits it wrote to the store and kept only the source. */
const sourceOnlyBodyStoreChanged = (sName: string): string =>
  `This draft only replaces the source; switching drops that replacement, and models.json does not change. Key changes ${sName} already made stay.`;
const CANCEL_GRANT_TITLE = 'Cancel the pending approval?';
const CANCEL_GRANT_BODY = 'The destination approval is cancelled. Nothing staged is dropped.';
const CANCEL_GRANT_CONFIRM = 'Cancel approval';

/** [#490] The control a write was started from. */
type ApplyOrigin = 'page' | 'golem';

type Phase =
  | { kind: 'loading' }
  | { kind: 'ready'; projection: SettingsProjection; busyNotice: boolean }
  | { kind: 'error'; message: string };

/**
 * Everything the cards render. The active projection satisfies it, and so does
 * a profile preview or the blank builder — which is exactly the point: a draft
 * layered on a replacement source paints THAT document, not the applied one
 * underneath it (§3.3).
 */
type Body = Pick<
  SettingsProjection,
  | 'state'
  | 'readOnly'
  | 'editable'
  | 'capabilityStore'
  | 'routes'
  | 'models'
  | 'providers'
  | 'diagnostics'
>;

/** A blank source is frontend builder state: no document exists yet (§3.3). */
const BLANK_PREVIEW: ProfileDraftProjection = {
  state: 'ready',
  readOnly: false,
  editable: true,
  routes: [],
  models: [],
  providers: [],
  diagnostics: [],
};

/** What the last write left behind. Exactly one shape, cleared as one value. */
interface WriteOutcome {
  challenge: ApplyChallenge | null;
  /**
   * Which flow the open challenge belongs to. It rides beside the challenge
   * rather than in a state of its own so the two can never disagree: one
   * `setOutcome` opens the prompt and names its intent, and clearing the
   * challenge clears the intent with it.
   */
  intent: ConsentPromptIntent;
  drops: ChangeDropSet[] | null;
  conflict: ApplyConflictKind | null;
  /** A busy result: the same request stays retryable. */
  busy: boolean;
  /** Outcome-unknown recovery: every write is disabled (§4.6a). */
  unknown: boolean;
  notice: string;
  /** #435: a credential Retry's line, shown after `notice` and taken back alone. */
  retryNotice: string;
  diagnostics: SettingsDiagnostic[];
}

const NO_OUTCOME: WriteOutcome = {
  challenge: null,
  intent: 'settings-apply',
  drops: null,
  conflict: null,
  busy: false,
  unknown: false,
  notice: '',
  retryNotice: '',
  diagnostics: [],
};

interface Prompt {
  title: string;
  body: string;
  confirmLabel: string;
}

/**
 * §5.2: a blank Apply stays disabled until one provider plus a floor-valid
 * agent route can form a complete `BootstrapSpec`. The frontend checks it so
 * the refusal lands on the control rather than as an opaque diagnostics result;
 * the backend checks it again before `NewDocument`.
 */
function bootstrapComplete(changes: readonly Change[]): boolean {
  if (!changes.some((change) => change.kind === 'provider-add')) return false;
  const agent = changes.find((change) => change.kind === 'route' && change.useCase === 'agent');
  return agent?.kind === 'route' && meetsUseCaseFloor('agent', answersOf(agent).caps);
}

/**
 * #435: a diagnostics result with nothing else to say still says, aloud, that
 * nothing was applied and why: row diagnostics are not a live region. A
 * subjectless one is listed with the page's (or the picker's) diagnostics,
 * not with a setting, so its own sentence is said here.
 */
function nothingApplied(diagnostics: readonly SettingsDiagnostic[]): string {
  if (diagnostics.length !== 1)
    return `Nothing was applied: ${diagnostics.length} problems were found.`;
  const [only] = diagnostics;
  const { text, subject } = formatSettingsDiagnostic(only.code, only.subjectKind, only.subjectName);
  return subject === ''
    ? `Nothing was applied. ${text}`
    : `Nothing was applied. The reason is shown with ${subject}.`;
}

/** §5.6: `recorded` and `uncertain` both prepend their own sentence. */
const consentCopy = (outcome: 'unchanged' | 'recorded' | 'uncertain'): string =>
  outcome === 'recorded' ? CONSENT_RECORDED : outcome === 'uncertain' ? CONSENT_UNCERTAIN : '';

export function GolemConfigWorkspace({ onClose }: { onClose: () => void }) {
  const [phase, setPhase] = useState<Phase>({ kind: 'loading' });
  const [inFlight, setInFlight] = useState(false);
  const [sourceLoading, setSourceLoading] = useState(false);
  const generation = useRef(0);
  /**
   * A credential repaint, Retry or Refresh can replace evidence without
   * changing the document revision. Only the latest such read can repaint.
   */
  const credentialEpoch = useRef(0);
  const headingRef = useRef<HTMLHeadingElement>(null);

  // The draft and the pending key VALUES live here and nowhere else (§3.2):
  // the values in a plain ref, reachable only through the KeyVault facade, so
  // they never enter React state, a store, or anything serializable.
  // The vault itself lives in a ref, not useMemo: it also records which keys
  // were typed under the credential store's copy, which a recomputed memo
  // would forget.
  const vaultRef = useRef<KeyVault | null>(null);
  vaultRef.current ??= new KeyVault(new Map<string, string>());
  const vault = vaultRef.current;
  const [draft, setDraft] = useState(cleanDraft);
  /**
   * #435: a result this draft kept had already changed the store (its
   * credentialOutcome was applied, partial or uncertain), so Discard cannot say
   * nothing was written. Gone once the draft is clean, applied or discarded.
   */
  const [storeChanged, setStoreChanged] = useState(false);
  if (storeChanged && !isDraftDirty(draft)) setStoreChanged(false);
  /** #435: the mixed-destination gate last announced, so it is announced once as it appears. */
  const [spokenKeyGate, setSpokenKeyGate] = useState<string | null>(null);
  /** Editors holding fields the user has not staged (§4.2: Apply is blocked). */
  const [unstagedEditors, setUnstagedEditors] = useState<ReadonlySet<string>>(new Set());
  /** Bumped by every draft reset, to remount the cards and their editors. */
  const [draftEpoch, setDraftEpoch] = useState(0);
  /** The profile preview or blank builder a replacement source paints (§3.3). */
  const [preview, setPreview] = useState<ProfileDraftProjection | null>(null);
  const [sourceError, setSourceError] = useState('');
  const [sourceOpen, setSourceOpen] = useState(false);
  const [outcome, setOutcome] = useState<WriteOutcome>(NO_OUTCOME);
  /** The grant-only action's own line. It never speaks about the draft. */
  const [grantNotice, setGrantNotice] = useState('');
  /**
   * #314: the notices below are announced as their results land, through one
   * live region that is always in the tree. A result that repeats the last one
   * (Busy, Retry, Busy, or a second Apply) clears the region and is published
   * again, and a notice that only stays on screen is never announced twice.
   */
  const [announcement, setAnnouncement] = useState<{ text: string; queued?: boolean }>({
    text: '',
  });
  const projection = phase.kind === 'ready' ? phase.projection : null;
  const pendingProviders = useMemo(
    () =>
      new Set(
        (projection?.providers ?? [])
          .filter(
            ({ name }) => unstagedEditors.has(name) || providerAccessChanged(draft.changes, name)
          )
          .map(({ name }) => name)
      ),
    [projection, draft.changes, unstagedEditors]
  );
  const { liveAnnouncement, enqueue, clearQueue } = useActionAnnouncements(
    announcement,
    pendingProviders
  );
  // A fresh outcome can repeat the same conflict; navigation must not repeat it.
  const conflictAnnouncement = useMemo(
    () => ({
      text:
        outcome.conflict === 'challenge'
          ? CHALLENGE_CONFLICT
          : outcome.conflict !== null
            ? DOCUMENT_CONFLICT
            : '',
    }),
    [outcome]
  );
  const liveConflictAnnouncement = useLiveAnnouncement(conflictAnnouncement, true);
  /** The page conflict's recovery action: Reload & review draft, or Return to draft. */
  const conflictActionRef = useRef<HTMLButtonElement>(null);
  const announce = useCallback((text: string) => {
    if (text !== '') setAnnouncement({ text });
  }, []);
  useEffect(() => {
    // Success removes Apply; a Use model conflict replaces the focused card;
    // a page conflict can settle the whole draft away (#435: a key move that
    // landed in the store), taking Apply. Recover lost focus before publishing,
    // without taking it from another control.
    if (
      (announcement.text === APPLIED ||
        announcement.text === APPLIED_UNCERTAIN ||
        conflictAnnouncement.text !== '') &&
      document.activeElement === document.body
    ) {
      // [#490] Use model returns focus to Change after its card is replaced,
      // unless applying already handed focus back to Golem chat (#497).
      if (applyOriginRef.current === 'golem') {
        if (!returnedToChatRef.current) document.getElementById(GOLEM_CHANGE_ID)?.focus();
        return;
      }
      if (conflictAnnouncement.text !== '') {
        conflictActionRef.current?.focus();
        return;
      }
      const source = document.getElementById(SOURCE_PICKER_ID);
      // An overlapping profile Save can still disable Source after Apply ends.
      // The stable heading can take focus immediately, without a later retry.
      if (source instanceof HTMLButtonElement && !source.disabled) source.focus();
      else headingRef.current?.focus();
    }
  }, [announcement, conflictAnnouncement]);
  const showGrantNotice = (text: string): void => {
    setGrantNotice(text);
    announce(text);
  };
  /**
   * True while a profile Save (or its collider acquisition) is in flight.
   * Deliberately separate from `sending`: a Save runs OUTSIDE the
   * `beginOperation` gate — it never touches the draft — so it disables the
   * other profile actions (§4.8) without freezing the settings write path.
   */
  const [saving, setSaving] = useState(false);
  /** True while an Apply/Confirm/Cancel owns the surface (§3.3). */
  const [sending, setSending] = useState(false);
  const [checkingModel, setCheckingModel] = useState(false);
  const sendingRef = useRef(false);
  /**
   * #435: a credential Retry in flight. It holds `sendingRef` — one store
   * prompt or write at a time — but never `sending`: Retry leaves the draft
   * alone, and `locked` would remount the providers card under the very button
   * that was pressed, dropping its focus and any open editor's unstaged input.
   */
  const [retrying, setRetrying] = useState(false);
  const [applyingListings, setApplyingListings] = useState(false);
  const [listingProvider, setListingProvider] = useState<string | null>(null);
  /** An Apply result may have removed the focused Apply bar (see its effect below). */
  const [resultFocusPending, setResultFocusPending] = useState(false);
  const [prompt, setPrompt] = useState<Prompt | null>(null);
  const [focusRequest, setFocusRequest] = useState<EditorFocusRequest | null>(null);
  /**
   * [#490] The Golem model picker and the Shared configuration fold. Page
   * state: both outlive the card remount every lock and reset causes.
   */
  const pickerRequest = useGolemStore((state) => state.pickerRequest);
  const [seenPickerRequest, setSeenPickerRequest] = useState(pickerRequest);
  const [golemOpen, setGolemOpen] = useState(!!pickerRequest);
  if (pickerRequest !== seenPickerRequest) {
    setSeenPickerRequest(pickerRequest);
    if (pickerRequest) setGolemOpen(true);
  }
  // A challenge or conflict can remount the editor. Only the original
  // open gets to move focus into the list, even if Apply needs a retry.
  const [consumedRequest, setConsumedRequest] = useState<typeof pickerRequest>();
  const returnedToChatRef = useRef(false);
  const closePicker = (reason: 'applied' | 'cancel' | 'staged'): boolean => {
    setGolemOpen(false);
    const state = useGolemStore.getState();
    if (!pickerRequest || state.pickerRequest !== pickerRequest) return false;
    useGolemStore.setState({ pickerRequest: undefined });
    if (reason === 'staged') return false;
    const { runId, mode } = pickerRequest;
    if (
      state.selectedConversationId &&
      state.conversations[state.selectedConversationId]?.runs[runId]
    ) {
      showGolem(undefined, {
        runId,
        target: reason === 'applied' && mode === 'try' ? 'retry' : mode,
      });
      return true;
    }
    return false;
  };
  const [sharedOpen, setSharedOpen] = useState(false);
  /**
   * [#490] Which control started the write the outcome belongs to: the page's
   * Apply, or the picker's Use model, whose refusal or challenge shows in the
   * picker. The ref is what `receive` reads: it runs in a closure from before
   * the write.
   */
  const [applyOrigin, setApplyOriginState] = useState<ApplyOrigin>('page');
  const applyOriginRef = useRef<ApplyOrigin>('page');
  const setApplyOrigin = (origin: ApplyOrigin): void => {
    applyOriginRef.current = origin;
    setApplyOriginState(origin);
  };
  /** [#490] Use model staged its change; Apply runs once that draft has committed. */
  const [golemApplyPending, setGolemApplyPending] = useState(false);

  /** The exact request Confirm and Retry resend: Call 1 retained none of it. */
  const pendingRequestRef = useRef<SettingsApplyRequest | null>(null);
  /** The writes an app-close handshake must wait out (§4.6a, §5.5). */
  const writeRef = useRef<Promise<void>>(Promise.resolve());
  const answerRef = useRef<((ok: boolean) => void) | null>(null);

  /**
   * §5.5 close-wait registration that COMPOSES. The shipped writeRef is a
   * single slot, and Save runs OUTSIDE the beginOperation gate, so it can
   * overlap a settings RPC — a plain assignment would let the later RPC's
   * completion release the close handshake while Save is still in flight.
   * Every registration folds into the ref instead, so `await writeRef.current`
   * awaits every outstanding write registered SO FAR — a write registered
   * DURING that await is not in the awaited promise, which is why the close
   * handler drains in a loop (below) instead of awaiting once.
   *
   * A write counts as settled once React has committed what it left (#435):
   * its result is set as state, and the close handler reads the draft through
   * refs a render updates, so deciding before that commit asks to discard a
   * draft the write already saved. The tick forces the commit. A surface
   * that unmounted commits nothing more, so its waiters resolve at once.
   */
  const commitWaitersRef = useRef<Array<() => void>>([]);
  const mountedRef = useRef(false);
  const [, setWriteTick] = useState(0);
  useEffect(() => {
    for (const resolve of commitWaitersRef.current.splice(0)) resolve();
  });
  useEffect(() => {
    mountedRef.current = true; // set here, so a remount sets it again
    const waiters = commitWaitersRef.current; // one array for the surface's life
    return () => {
      mountedRef.current = false;
      for (const resolve of waiters.splice(0)) resolve();
    };
  }, []);
  const registerWrite = (run: Promise<unknown>): void => {
    const settled = run
      .then(
        () => undefined,
        () => undefined
      )
      .then(
        () =>
          new Promise<void>((resolve) => {
            if (!mountedRef.current) {
              resolve();
              return;
            }
            commitWaitersRef.current.push(resolve);
            setWriteTick((tick) => tick + 1);
          })
      );
    writeRef.current = Promise.all([writeRef.current, settled]).then(() => undefined);
  };

  const invalidateLoads = useCallback(() => {
    generation.current += 1;
    setInFlight(false);
    setSourceLoading(false);
  }, []);

  /**
   * [#550] The control focused when the current operation began: the button the
   * user pressed. An approval it opens takes focus from it, and gives it back
   * when the operation that closes it began inside the prompt (its own Cancel or
   * Approve) — not when a source switch or Discard cancelled it from outside.
   */
  const operationInvokerRef = useRef<Element | null>(null);
  const operationFromPromptRef = useRef(false);
  const grantAlertRef = useRef<HTMLDivElement>(null);
  const beginOperation = (listing?: string): boolean => {
    if (sendingRef.current) return false;
    sendingRef.current = true;
    operationInvokerRef.current = document.activeElement;
    operationFromPromptRef.current =
      grantAlertRef.current?.contains(document.activeElement) ?? false;
    if (listing !== undefined) {
      setListingProvider(listing);
      return true;
    }
    setSending(true);
    // [K5][N4] Every operation flips `locked`, which REMOUNTS both cards — and a
    // fresh card replays whatever `focusRequest` still stands, reopening an editor
    // the user closed a round trip ago. The request belongs to the surface the
    // operation just replaced, so it is spent HERE, once, for every lock cycle —
    // an Apply that lands `consent_required` or `busy` included.
    setFocusRequest(null);
    return true;
  };

  const endOperation = (): void => {
    sendingRef.current = false;
    setSending(false);
  };

  const load = useCallback(async (): Promise<boolean> => {
    const gen = ++generation.current;
    clearQueue();
    setSourceLoading(false);
    setFocusRequest(null);
    setInFlight(true);
    try {
      const result = parseSettingsReloadResult(await ReloadGolemSettings());
      if (gen !== generation.current) return false; // superseded or unmounted
      // A busy reload shows the configuration in effect, which Golem chat and
      // commit messages both use (#491), so say so on open as on Refresh.
      setPhase({ kind: 'ready', projection: result.projection, busyNotice: result.busy });
      if (result.busy) announce(REFRESH_BUSY);
      // The draft targets whichever revision the document is on now — including
      // after a conflict, where adopting it is the whole point of the reload.
      setDraft((current) => setTargetRevision(current, result.projection.revision));
      return !result.busy;
    } catch (err) {
      if (gen !== generation.current) return false;
      setPhase({ kind: 'error', message: boundedGolemMessage(err) });
      return false;
    } finally {
      if (gen === generation.current) setInFlight(false);
    }
  }, [announce, clearQueue]);

  /**
   * The result is a line beside the outcome notice: the announcement retires
   * once its line leaves the screen, so an announce alone would say nothing.
   * It never replaces an Apply notice (partial's "Apply again to finish"), and
   * a Retry that unlocks everything takes back only the line a Retry left.
   */
  const showRetryNotice = useCallback(
    (notice: string): void => {
      setOutcome((current) =>
        current.retryNotice === notice ? current : { ...current, retryNotice: notice }
      );
      announce(notice);
    },
    [announce]
  );

  const retryCredentials = useCallback(
    async (provider: string): Promise<void> => {
      if (sendingRef.current) return;
      sendingRef.current = true;
      // A column repaint already on its way would land older than this answer.
      const epoch = ++credentialEpoch.current;
      const gen = generation.current;
      clearQueue();
      setRetrying(true);
      try {
        // The provider asked about is read first: a prompt denied for another
        // one ends the retry before later rows are read.
        const next = parseSettingsProjection(await RetryGolemCredentials(provider));
        if (gen !== generation.current || epoch !== credentialEpoch.current) return;
        setPhase((current) =>
          current.kind === 'ready'
            ? { ...current, projection: next }
            : { kind: 'ready', projection: next, busyNotice: false }
        );
        showRetryNotice(
          next.providers.some((row) => row.credentialState === 'store_locked')
            ? `${capitalizeStoreName(next.credentialStore?.backend)} is still locked.`
            : ''
        );
      } catch (err) {
        if (gen === generation.current && epoch === credentialEpoch.current)
          showRetryNotice(boundedGolemMessage(err));
      } finally {
        sendingRef.current = false;
        setRetrying(false);
      }
    },
    [showRetryNotice, clearQueue]
  );

  useEffect(() => {
    void load();
    return () => {
      generation.current += 1; // invalidate any pending response on unmount
    };
  }, [load]);

  const [profileList, setProfileList] = useState<ProfileListState>({ kind: 'unloaded' });
  const listGeneration = useRef(0);

  /**
   * §4.8: a list refresh never changes the selected source — it only repaints
   * the options. Failures are bounded and leave the masthead fully usable
   * (the retained-option rule keeps the current source visible regardless).
   */
  const refreshProfileList = useCallback(async (): Promise<void> => {
    const gen = ++listGeneration.current;
    try {
      const result = parseGolemProfileListResult(await ListGolemProfiles());
      if (gen !== listGeneration.current) return;
      if (result.status === 'diagnostics') {
        setProfileList({
          kind: 'unavailable',
          message: formatProfileDiagnostic(result.diagnostics[0]),
        });
        return;
      }
      setProfileList({ kind: result.status, profiles: result.profiles });
    } catch {
      if (gen !== listGeneration.current) return;
      setProfileList({ kind: 'unavailable', message: TRANSPORT_UNAVAILABLE_COPY });
    }
  }, []);

  useEffect(() => {
    void refreshProfileList();
    return () => {
      listGeneration.current += 1;
    };
  }, [refreshProfileList]);

  // The tab mounts when it is opened and focused, so this lands the caret on the
  // surface the user just asked for rather than leaving it on the palette.
  useEffect(() => {
    headingRef.current?.focus();
  }, []);

  // Teardown is terminal for keys (§3.2). It goes through the same reducer
  // table as every other outcome, so "were the values dropped?" has one answer.
  const draftRef = useRef(draft);
  draftRef.current = draft;
  useEffect(
    () => () => {
      settleDraft(draftRef.current, { kind: 'teardown' }, vault);
    },
    [vault]
  );

  // -------------------------------------------------------------------------
  // The one settle path
  // -------------------------------------------------------------------------

  /**
   * Records provenance, settles the draft, and replaces the visible outcome.
   * The three nonterminal results keep their key refs and their pending
   * request; every other event drops both and remounts the editors, because a
   * reset draft must not leave an editor holding fields staged against it.
   */
  /**
   * Remounts both cards, and clears the per-mount UI state that only made sense
   * for the document they were showing. A focus request left standing would be
   * REPLAYED by the fresh mount — re-expanding a row and stealing focus — so
   * every epoch bump goes through here rather than bumping the counter alone.
   */
  const resetCards = (): void => {
    setDraftEpoch((current) => current + 1);
    setFocusRequest(null);
    setSourceOpen(false);
  };

  const settle = (event: DraftEvent, next: Partial<WriteOutcome> = {}): void => {
    invalidateLoads();
    recordApplyProvenance(draftRef.current.source, event);
    setDraft((current) => settleDraft(current, event, vault));
    // A source switch can make the discarded draft dirty again in the same batch.
    if (event.kind === 'discard') setStoreChanged(false);
    if (!retainsKeys(event)) {
      pendingRequestRef.current = null;
      resetCards();
    }
    setOutcome({ ...NO_OUTCOME, ...next });
    if (
      event.kind === 'result' &&
      event.result.status === 'applied' &&
      event.result.listingOutcomes?.length
    ) {
      const text = next.notice ?? '';
      setAnnouncement({ text, queued: true });
      enqueue([
        { text },
        ...listingMessages(event.result.projection, event.result.listingOutcomes),
      ]);
    } else announce(next.notice ?? '');
    // Retire notices from earlier standalone approvals and listing actions.
    setGrantNotice('');
  };
  const settleRef = useRef(settle);
  settleRef.current = settle;

  const outcomeRef = useRef(outcome);
  outcomeRef.current = outcome;

  // The consent challenge outlives nothing: its own expiry is a terminal event.
  //
  // For a GRANT-ONLY prompt there is nothing to settle — no draft moved, no key
  // ref is at stake — so it arms no timer at all and simply lapses; the next
  // interaction with it is treated as a Cancel (spec D13, F17).
  useEffect(() => {
    const challenge = outcome.challenge;
    if (challenge === null || sending || outcome.intent !== 'settings-apply') return;
    const expire = () => {
      if (sendingRef.current) return;
      settleRef.current({ kind: 'expired' }, { notice: CHALLENGE_EXPIRED });
    };
    const delay = challenge.expiresAt - Date.now();
    if (delay <= 0) {
      expire();
      return;
    }
    const timer = setTimeout(expire, delay);
    return () => clearTimeout(timer);
  }, [outcome.challenge, outcome.intent, sending]);

  // -------------------------------------------------------------------------
  // Editors
  // -------------------------------------------------------------------------

  const stage = useCallback(
    (changes: Change[], drop: string[], keep: Change[] = []) => {
      setDraft((current) => {
        const cleared = drop.reduce((next, id) => unstageChange(next, id, vault), current);
        const staged = changes.reduce((next, change) => stageChange(next, change, vault), cleared);
        // A kept change must not move: staging order decides a selector
        // group's authority.
        return keep.length === 0 ? staged : replaceStagedChanges(staged, keep);
      });
    },
    [vault]
  );

  const noteUnstaged = useCallback((rowKey: string, unstaged: boolean) => {
    setUnstagedEditors((current) => {
      if (current.has(rowKey) === unstaged) return current; // no render, no churn
      const next = new Set(current);
      if (unstaged) next.add(rowKey);
      else next.delete(rowKey);
      return next;
    });
  }, []);

  // -------------------------------------------------------------------------
  // Destructive transitions (§4.6a)
  // -------------------------------------------------------------------------

  const ask = useCallback(
    (next: Prompt) =>
      new Promise<boolean>((resolve) => {
        answerRef.current?.(false); // a superseded question answers itself
        answerRef.current = resolve;
        setPrompt(next);
      }),
    []
  );

  const answer = useCallback((ok: boolean) => {
    setPrompt(null);
    const resolve = answerRef.current;
    answerRef.current = null;
    resolve?.(ok);
  }, []);

  /** §4.6a: staged changes, an open row with unstaged edits, or a challenge. */
  const unsaved = isDraftDirty(draft) || unstagedEditors.size > 0 || outcome.challenge !== null;
  const unsavedRef = useRef(unsaved);
  unsavedRef.current = unsaved;

  /**
   * A challenge-state transition first calls and awaits the cancel; a
   * cancellation failure keeps the surface open rather than dropping a token
   * the backend still honours (§4.6a).
   */
  const cancelChallenge = async (): Promise<boolean> => {
    const token = outcomeRef.current.challenge?.token;
    if (token === undefined) return true;
    if (!beginOperation()) return false;
    const run = (async () => {
      try {
        parseCancelSettingsApplyResult(await CancelGolemSettingsApply(token));
        return true;
      } catch {
        setOutcome((current) => ({ ...current, notice: CANCEL_FAILED }));
        announce(CANCEL_FAILED);
        return false;
      } finally {
        endOperation();
      }
    })();
    registerWrite(run);
    return run;
  };

  /**
   * Confirm, then cancel any challenge. Callers only reach it while dirty
   * (`unsaved`), which a grant-only prompt satisfies on its own even with a
   * clean draft and no unstaged editors — in that one case there is nothing
   * staged to discard, only an approval to cancel, so the dialog says that
   * instead of the standard discard copy.
   */
  const clearForTransition = async (title: string, confirmLabel: string): Promise<boolean> => {
    const challenge = outcomeRef.current.challenge;
    const grantOnlyCancel =
      challenge !== null &&
      outcomeRef.current.intent !== 'settings-apply' &&
      !isDraftDirty(draft) &&
      unstagedEditors.size === 0;
    const sourceOnly =
      challenge === null &&
      draft.changes.length === 0 &&
      unstagedEditors.size === 0 &&
      draft.source.kind !== 'applied';
    const sName = storeName(
      phase.kind === 'ready' ? phase.projection.credentialStore?.backend : undefined
    );
    const discardBody = sourceOnly
      ? storeChanged
        ? sourceOnlyBodyStoreChanged(sName)
        : SOURCE_ONLY_BODY
      : storeChanged
        ? challenge === null
          ? discardBodyStoreChanged(sName)
          : `${discardBodyStoreChanged(sName)} ${CHALLENGE_CANCELLED_FIRST}`
        : challenge === null
          ? DISCARD_BODY
          : DISCARD_BODY_CHALLENGED;
    const dialog = grantOnlyCancel
      ? { title: CANCEL_GRANT_TITLE, body: CANCEL_GRANT_BODY, confirmLabel: CANCEL_GRANT_CONFIRM }
      : { title, body: discardBody, confirmLabel };
    if (!(await ask(dialog))) return false;
    return cancelChallenge();
  };
  const clearForTransitionRef = useRef(clearForTransition);
  clearForTransitionRef.current = clearForTransition;

  // Registered once: the object reads refs, so the panes that can close this
  // surface never hold a stale closure — and never hold draft or key data.
  const closeHandler = useRef({
    hasUnsavedWork: () => unsavedRef.current,
    confirm: async (intent: ConfigCloseIntent): Promise<boolean> => {
      // The backend has torn down nothing yet, so waiting out an in-flight
      // write is safe and is what §4.6a requires before any decision.
      //
      // §5.5: drain until stable. A write registered while this loop was
      // awaiting is not in `pending`, so re-await until the set is empty AND
      // unchanged across one settle — the same register/await/re-check idiom
      // the backend close machine uses. Terminates: every extra iteration
      // consumes a registration made during the previous await.
      for (;;) {
        const pending = writeRef.current;
        await pending.catch(() => undefined);
        if (writeRef.current === pending) break;
      }
      // A tab close took the surface while this close waited: its draft went
      // with it, and no dialog can open on it.
      if (!mountedRef.current) return true;
      if (!unsavedRef.current) return true; // clean: acknowledge, no dialog
      // The caller reveals a surface that was dirty when it looked, but a write
      // still in flight then can leave something to ask about only now, behind
      // another tab. The dialog is rendered outside the pane for that reason.
      // For a quit the window may be minimised or covered as well, and the
      // backend quits over a question nobody answers.
      if (intent === 'quit') WindowRaise();
      const confirmLabel = intent === 'quit' ? 'Discard & quit' : 'Discard & close';
      const ok = await clearForTransitionRef.current(
        'Discard your staged configuration changes?',
        confirmLabel
      );
      if (!ok) return false;
      settleRef.current({ kind: 'teardown' });
      return true;
    },
  });

  useEffect(() => {
    registerConfigCloseHandler(closeHandler.current);
    return () => registerConfigCloseHandler(null);
  }, []);

  /**
   * §3.3: Discard "invalidates a pending settings challenge", which makes it
   * one of §4.6a's cancel-then-transition paths — the token dies before the
   * draft does, and a failed cancellation keeps the surface exactly as it is
   * rather than abandoning a token the backend still honours. It needs no
   * confirmation of its own: pressing Discard IS the confirmation.
   *
   * Resolves false when the challenge could not be cancelled and the draft was
   * therefore left standing, so a caller that chains work onto it can stop.
   */
  const discard = async (): Promise<boolean> => {
    if (!(await cancelChallenge())) return false;
    settle({ kind: 'discard' });
    setPreview(null);
    setSourceError('');
    return true;
  };

  const refresh = async () => {
    if (!unsavedRef.current) {
      await load();
      void refreshProfileList();
      return;
    }
    if (!(await clearForTransition('Discard your staged changes and reload?', 'Discard & reload')))
      return;
    settle({ kind: 'discard' });
    setPreview(null);
    await load();
    void refreshProfileList();
  };

  // -------------------------------------------------------------------------
  // Sources (§4.6 bootstrap, §5.3)
  // -------------------------------------------------------------------------

  /** Resolves true only when the preview actually landed. */
  const adoptProfile = async (profileId: string, keepDraft: boolean): Promise<boolean> => {
    // §4.8: a failed selection returns to the PRIOR source, not Applied. The
    // settle below is the authorized §4.6a discard (edits and keys stay
    // dropped); only the source identity and its clean preview are restored.
    const priorSource = draftRef.current.source;
    const priorPreview = preview;
    if (!keepDraft) {
      settle({ kind: 'discard' });
      setPreview(null);
    }
    const gen = ++generation.current;
    clearQueue();
    setInFlight(false);
    setFocusRequest(null);
    setSourceLoading(true);
    setSourceError('');
    const restorePriorSource = (): void => {
      if (keepDraft) return; // the conflict-reload path never discarded anything
      setPreview(priorPreview);
      setDraft((current) => ({ ...current, source: priorSource }));
      resetCards();
    };
    try {
      const result = parseGolemProfileLoadResult(await LoadGolemProfile(profileId));
      if (gen !== generation.current) return false;
      if (result.status === 'diagnostics') {
        setSourceError(formatProfileDiagnostic(result.diagnostics[0]));
        restorePriorSource();
        return false;
      }
      const source = {
        kind: 'profile' as const,
        profileId: result.profileId,
        sourceRevision: result.sourceRevision,
      };
      setPreview(result.projection);
      // A conflict reload keeps the draft under review; a fresh choice clears
      // it through the one terminal path (§4.6a).
      setDraft((current) => ({ ...current, source }));
      // Either way the document the editors derive from has just been replaced,
      // so they re-derive: a row reopened against the old preview would read
      // back a stale model as if the user had chosen it.
      resetCards();
      return true;
    } catch (err) {
      if (gen !== generation.current) return false;
      setSourceError(boundedGolemMessage(err));
      restorePriorSource();
      return false;
    } finally {
      if (gen === generation.current) setSourceLoading(false);
    }
  };

  const startBlank = async (): Promise<boolean> => {
    if (
      unsavedRef.current &&
      !(await clearForTransition(
        'Discard your staged changes and switch source?',
        'Discard & switch'
      ))
    )
      return false;
    settle({ kind: 'discard' });
    setSourceError('');
    clearQueue();
    setPreview(BLANK_PREVIEW);
    setDraft((current) => ({ ...current, source: { kind: 'blank' } }));
    return true;
  };

  /** §4.8 source switching. The Source picker's value derives from draft.source, so
   *  a refused guard or failed load never moves it — React re-renders the prior
   *  value and the transient choice is discarded. */
  const selectSource = async (value: string): Promise<boolean> => {
    const current = sourceSelectValue(draft.source);
    if (value === current || value === BLANK_SOURCE_VALUE) return false;
    if (
      unsavedRef.current &&
      !(await clearForTransition(
        'Discard your staged changes and switch source?',
        'Discard & switch'
      ))
    )
      return false;
    if (value === APPLIED_SOURCE_VALUE) {
      await discard();
      return true;
    }
    return adoptProfile(value, false);
  };

  /**
   * [K3] START FROM is a COMMAND, not a selection: "start from curated local"
   * while `curated/local` is already the source is a legitimate request to throw
   * the staged work away and re-adopt that profile clean. `selectSource` refuses
   * it (`value === current` short-circuits), so the command runs the same §4.6a
   * guard and then re-adopts unconditionally.
   */
  const startFromProfile = async (profileId: string): Promise<boolean> => {
    if (
      unsavedRef.current &&
      !(await clearForTransition(
        'Discard your staged changes and switch source?',
        'Discard & switch'
      ))
    )
      return false;
    return adoptProfile(profileId, false);
  };

  /**
   * §4.8: Save never touches the staged draft, the ancestry record, or the
   * KeyVault — no settle, no provenance write, no vault access. It registers
   * in the §5.5 close-wait set through registerWrite, so the close handshake
   * waits it out alongside any settings RPC. The revisions come from the
   * CALLER (the Save button freezes the confirmed overwrite tuple — controller
   * ruling, plan header): this function never substitutes the live projection
   * revision into a confirmed request. The outbound request is validated by
   * the same parser that guards inbound payloads.
   */
  const saveProfileAs = (
    id: string,
    revisions: { appliedRevision: string; expectedRevision?: string }
  ): Promise<GolemProfileSaveResult> => {
    const request = parseSaveGolemProfileAsRequest({
      id,
      appliedRevision: revisions.appliedRevision,
      ...(revisions.expectedRevision === undefined
        ? {}
        : { expectedRevision: revisions.expectedRevision }),
    });
    setSaving(true);
    const run = (async () => {
      try {
        const result = parseGolemProfileSaveResult(await SaveGolemProfileAs(request as never));
        if (result.status === 'saved') void refreshProfileList();
        return result;
      } finally {
        setSaving(false);
      }
    })();
    registerWrite(run);
    return run;
  };

  /** §4.8 acquisition: read the collider's raw revision WITHOUT staging it —
   *  no draft, preview, or source change; adoptProfile is never called. It
   *  holds `saving` for its duration so the acquisition leg of the save flow
   *  disables the other profile actions like the RPC legs do. */
  const acquireProfileRevision = async (id: string): Promise<AcquireRevisionOutcome> => {
    setSaving(true);
    try {
      const result = parseGolemProfileLoadResult(await LoadGolemProfile(id));
      return result.status === 'loaded'
        ? { kind: 'revision', revision: result.sourceRevision }
        : { kind: 'unloadable' };
    } catch {
      return { kind: 'transport' };
    } finally {
      setSaving(false);
    }
  };

  // -------------------------------------------------------------------------
  // The write itself (§5.2)
  // -------------------------------------------------------------------------

  // Both pickers, Details and the provider table read this same filtered view.
  const body: Body | null = useMemo(
    () => preview ?? (projection && maskProviderEvidence(projection, pendingProviders)),
    [preview, projection, pendingProviders]
  );
  const store = projection?.credentialStore;
  const storedKeyNote =
    store === undefined || store.backend === 'none'
      ? ''
      : ` A provider with the same name and endpoint can still use a key ${storeName(store.backend)} holds.`;
  const mode: ApplyMode = projection?.state === 'missing' ? 'create' : 'apply';

  const projected = useMemo(
    () => projectDraft(body ?? { routes: [], models: [] }, draft),
    [body, draft]
  );
  /**
   * [A2] The ONE derived view of the routes as they will stand after Apply.
   * Both cards read from it, so provider usage and route values can never
   * disagree.
   */
  const usage = useMemo(() => {
    const base = body ?? { routes: [], models: [] };
    // [X3] `base` folds in the fallback-inclusive `routedUseCases` the backend
    // already resolved, so a provider reached only through a fallback chain is
    // never reported as `not routed`.
    return providerUsage(effectiveRoutes(base, projected.changes), base, projected.changes);
  }, [body, projected]);

  const credentialOutcomeNotice = (result: SettingsApplyResult): string => {
    const backend = phase.kind === 'ready' ? phase.projection.credentialStore?.backend : undefined;
    const sNameCap = capitalizeStoreName(backend);
    // The store operations may have been saves, deletes, or both: the copy names neither.
    if (result.status === 'conflict') {
      if (result.credentialOutcome === 'applied') {
        return `${sNameCap} finished the key changes, but models.json was not changed.`;
      }
      return '';
    }
    if (result.status === 'diagnostics') {
      // The draft keeps its keys and changes (retainsKeys), so Apply finishes the job.
      // "finished", not "updated": a repeated delete of an absent key changes nothing.
      if (result.credentialOutcome === 'applied') {
        return `${sNameCap} finished the key changes, but models.json was not changed. Apply again to finish.`;
      }
      if (result.credentialOutcome === 'partial') {
        if (result.diagnostics.some((d) => d.code === 'key_migration_conflict')) {
          return `${sNameCap} made some of the other key changes. models.json is unchanged. Undo the conflicting move before applying the remaining changes.`;
        }
        return `${sNameCap} made some of the key changes before it stopped; models.json was not changed. Apply again to finish.`;
      }
      // Never "open Settings again": closing Settings discards the kept keys. Nor
      // "check the API key column": a kept key change shows "Key staged" there.
      if (result.credentialOutcome === 'uncertain') {
        return `${sNameCap} may or may not have made the change; models.json was not changed. Apply again to finish.`;
      }
      if (
        result.credentialOutcome === 'unchanged' &&
        result.diagnostics.some((d) => d.code === 'credential_store_failed')
      ) {
        // The failed operation may have been a save or a delete; the result cannot tell.
        // Scoped to the store and models.json: a destination approval may still have been saved.
        return `${sNameCap} did not make the change, and models.json was not changed; try Apply again.`;
      }
    }
    return '';
  };

  const joinNotices = (...parts: string[]): string => parts.filter((p) => p !== '').join(' ');

  /**
   * #435: a result that wrote nothing may still have changed the store. Its
   * column is repainted from the settings in effect — never the draft, and
   * only while they are still the revision on screen.
   */
  const affectedProviders = (): ReadonlySet<string> =>
    new Set(
      draftRef.current.source.kind === 'applied'
        ? draftRef.current.changes.flatMap((change) =>
            change.kind.startsWith('provider-') && 'name' in change ? [change.name] : []
          )
        : projection?.providers.map(({ name }) => name)
    );

  const refreshCredentialColumns = async (affected = affectedProviders()): Promise<void> => {
    const gen = generation.current;
    const epoch = ++credentialEpoch.current;
    clearQueue();
    // Even if this read is lost, an Undo must never restore an uncertain key's evidence.
    setPhase((current) =>
      current.kind === 'ready'
        ? { ...current, projection: maskProviderEvidence(current.projection, affected) }
        : current
    );
    try {
      const next = parseSettingsProjection(await GetGolemSettings());
      // A reload or a later result owns the phase; a later Retry painted newer columns.
      if (gen !== generation.current || epoch !== credentialEpoch.current) return;
      setPhase((current) =>
        current.kind === 'ready' && current.projection.revision === next.revision
          ? { ...current, projection: next }
          : current
      );
    } catch {
      // The outcome notice already says the store may have changed; Refresh repaints it.
    }
  };
  const storeMayHaveChanged = (outcome?: CredentialOutcome): boolean =>
    outcome === 'applied' || outcome === 'partial' || outcome === 'uncertain';

  const receive = (result: SettingsApplyResult): void => {
    switch (result.status) {
      case 'applied':
        returnedToChatRef.current = applyOriginRef.current === 'golem' && closePicker('applied');
        settle(
          { kind: 'result', result },
          { notice: result.warning === undefined ? APPLIED : APPLIED_UNCERTAIN }
        );
        setPreview(null);
        setPhase({ kind: 'ready', projection: result.projection, busyNotice: false });
        return;
      case 'consent_required':
        settle({ kind: 'result', result }, { challenge: result.challenge });
        return;
      case 'drop_confirmation_required':
        settle({ kind: 'result', result }, { drops: result.drops });
        return;
      case 'conflict':
        settle(
          { kind: 'result', result },
          {
            conflict: result.conflict,
            notice: joinNotices(
              credentialOutcomeNotice(result),
              consentCopy(result.consentOutcome)
            ),
          }
        );
        if (storeMayHaveChanged(result.credentialOutcome)) {
          setStoreChanged(true);
          void refreshCredentialColumns();
        }
        return;
      case 'diagnostics': {
        const destinationChanged = result.diagnostics.some(
          (d) => d.code === 'key_destination_changed'
        );
        // The notice says the subjectless one; a provider's stays on its row.
        const requestRefused = result.diagnostics.some(
          (d) => d.code === 'key_destination_changed' && d.subjectName === ''
        );
        const diagnostics = result.diagnostics.filter(
          (d) => d.code !== 'key_destination_changed' || d.subjectName !== ''
        );
        settle(
          { kind: 'result', result },
          {
            diagnostics,
            notice:
              joinNotices(
                requestRefused ? KEY_DESTINATION_CHANGED : '',
                credentialOutcomeNotice(result),
                consentCopy(result.consentOutcome)
              ) || nothingApplied(diagnostics),
          }
        );
        setResultFocusPending(applyOriginRef.current === 'page');
        if (storeMayHaveChanged(result.credentialOutcome)) setStoreChanged(true);
        // Same revision only: a reload could adopt settings another editor moved,
        // and a kept stored-key delete would then reach a different endpoint's key.
        if (destinationChanged || storeMayHaveChanged(result.credentialOutcome))
          void refreshCredentialColumns();
        return;
      }
      case 'busy':
        if (
          outcomeRef.current.challenge !== null &&
          outcomeRef.current.challenge.expiresAt <= Date.now()
        ) {
          settle({ kind: 'expired' }, { notice: CHALLENGE_EXPIRED });
          return;
        }
        // §5.2: Busy is the only NONTERMINAL confirmation result — it leaves the
        // token and the key refs retryable. Carrying the challenge forward is
        // what makes that true on this side: drop it and the panel vanishes,
        // Retry falls back to Call 1, and the user re-approves a destination
        // the backend has already been asked about.
        settle(
          { kind: 'result', result },
          { busy: true, challenge: outcomeRef.current.challenge, notice: BUSY_NOTICE }
        );
        return;
      case 'limited':
        settle(
          { kind: 'result', result },
          { diagnostics: result.diagnostics, notice: LIMITED_NOTICE }
        );
        setResultFocusPending(applyOriginRef.current === 'page');
        return;
    }
  };

  /**
   * §5.2: an Apply/Confirm rejection is NOT a retryable domain result — the
   * response may have been lost after the save. A malformed response is the
   * same situation for the same reason: the outcome is unknown either way.
   */
  const send = (call: () => Promise<unknown>, token: string | null): void => {
    if (!beginOperation()) return;
    setApplyingListings(
      draftRef.current.changes.some((c) => c.kind === 'provider-add' && c.listAfterApply)
    );
    const run = (async () => {
      try {
        receive(parseSettingsApplyResult(await call()));
      } catch {
        // One best-effort cancel for a known token; failure is ignored locally
        // and the backend record expires normally.
        if (token !== null) void CancelGolemSettingsApply(token).catch(() => undefined);
        // The recovery panel below carries the copy; a second notice saying the
        // same sentence would only make the surface louder, not clearer.
        const affected = affectedProviders();
        settleRef.current({ kind: 'rejected' }, { unknown: true });
        setPreview(null);
        // A profile replacement can change every provider without a single
        // staged row. Re-read the active settings offline without replaying.
        void refreshCredentialColumns(affected);
      } finally {
        setApplyingListings(false);
        endOperation();
      }
    })();
    registerWrite(run);
  };

  const dispatchRequest = (request: SettingsApplyRequest): void => {
    const payload = request as unknown as ai.SettingsApplyRequest;
    send(
      () => (mode === 'create' ? CreateGolemSettings(payload) : ApplyGolemSettings(payload)),
      null
    );
  };

  /**
   * The page's Apply, and [#490] the picker's Use model: one write path, one
   * request built from the whole draft. Use model runs it only when the
   * draft holds nothing but the picker's change (`golemApplies`).
   */
  const apply = (origin: ApplyOrigin = 'page') => {
    if (body === null) return;
    returnedToChatRef.current = false;
    setApplyOrigin(origin);
    // A page write owns its own focus recovery, even if the picker is open.
    if (origin === 'page' && pickerRequest) useGolemStore.setState({ pickerRequest: undefined });
    let request: SettingsApplyRequest;
    try {
      // #435: a literal goes only where its editor said it would when it was
      // staged, whatever the store's state now. If the store has since come or
      // gone, the backend refuses rather than writing it elsewhere. Literals
      // shown going to different places never share a request (`keyGate`).
      const destinations = new Set(vault.literalDestinations().values());
      if (destinations.size > 1) return;
      const keyDestination: KeyDestination = destinations.has('file') ? 'file' : 'store';
      request = buildApplyRequest(
        { routes: body.routes, models: body.models },
        draft,
        vault,
        mode,
        keyDestination
      );
    } catch {
      // A drafting bug the transport refuses: a local refusal, never a call.
      setOutcome({ ...NO_OUTCOME, notice: BUILD_REFUSED });
      announce(BUILD_REFUSED);
      return;
    }
    pendingRequestRef.current = request;
    dispatchRequest(request);
  };

  // -------------------------------------------------------------------------
  // Grant-only approval (spec D13, I15)
  //
  // The rule that shapes every function here: this flow approves destinations
  // for the ACTIVE configuration and writes no document, so it must never reach
  // `settle` — which means it never reaches `settleDraft` and never clears the
  // key vault. The staged draft and every key ref the user has entered survive
  // Confirm, Cancel, and a lapsed prompt alike (F17).
  // -------------------------------------------------------------------------

  /** A prompt the user left standing past its deadline. */
  const lapsed = (challenge: ApplyChallenge): boolean => challenge.expiresAt <= Date.now();

  const closeListingPrompt = () =>
    setOutcome((previous) => ({
      ...previous,
      challenge: null,
      intent: 'settings-apply',
      notice: previous.notice === CANCEL_FAILED ? '' : previous.notice,
    }));

  /**
   * Revokes the token — it must not linger for its TTL (R3/I18) — and dismisses
   * the prompt. A cancellation that failed leaves the panel exactly where it is,
   * the same rule the settings flow follows.
   */
  const dismissGrants = async (notice: string): Promise<void> => {
    if (!(await cancelChallenge())) return;
    if (outcomeRef.current.intent === 'listing') closeListingPrompt();
    else setOutcome(NO_OUTCOME);
    showGrantNotice(notice);
  };

  /** One grant RPC. Every landing is a `setOutcome`, never a `settle`. */
  const sendGrants = (call: () => Promise<unknown>, token: string | null): void => {
    if (!beginOperation()) return;
    const run = (async () => {
      try {
        const { status, challenge } = parseDestinationGrantsResult(await call());
        // The challenge is present iff the status is consent_required, so this
        // one branch covers both without a second, contradictable check.
        if (challenge !== undefined) {
          setOutcome({ ...NO_OUTCOME, challenge, intent: 'grant-only' });
          setGrantNotice('');
          return;
        }
        // Busy consumed nothing: the token stays retryable, so the prompt stays
        // up and its own Confirm is the retry. Every other status spent it.
        if (status !== 'busy') setOutcome(NO_OUTCOME);
        showGrantNotice(GRANT_NOTICE[status]);
      } catch (err) {
        // The approval outcome is unknown; preserve the draft and best-effort
        // cancel any known challenge.
        if (token !== null) void CancelGolemSettingsApply(token).catch(() => undefined);
        setOutcome(NO_OUTCOME);
        showGrantNotice(boundedGolemMessage(err));
      } finally {
        endOperation();
      }
    })();
    registerWrite(run);
  };

  /** Call 1, fresh on every click: there is no subscription to keep it warm. */
  const approveDestinations = (): void => {
    // [#490] The page's own flow: its prompt never lands in the picker.
    setApplyOrigin('page');
    setGrantNotice('');
    sendGrants(() => PrepareGolemDestinationGrants(), null);
  };

  // Refresh updates only the active evidence view. It never settles a draft,
  // retargets a revision, or uses the settings write confirmation binding.
  const refreshModels = (provider: string, challengeToken?: string): void => {
    const revision = projection?.revision;
    if (!revision || preview || pendingProviders.has(provider) || !beginOperation(provider)) return;
    const gen = generation.current;
    const epoch = ++credentialEpoch.current;
    const current = () => generation.current === gen && credentialEpoch.current === epoch;
    setApplyOrigin('page');
    setGrantNotice('');
    const run = (async () => {
      try {
        const result = parseRefreshGolemProviderModelsResult(
          await RefreshGolemProviderModels({
            provider,
            revision,
            ...(challengeToken === undefined ? {} : { challengeToken }),
          })
        );
        if (!current()) return;
        if (result.status === 'consent_required') {
          if (result.challenge.destinations[0].provider !== provider) throw new Error();
          setOutcome((previous) => ({
            ...previous,
            challenge: result.challenge,
            intent: 'listing',
          }));
          return;
        }
        // Busy leaves the confirmation token usable.
        if (result.status !== 'busy' && challengeToken !== undefined) closeListingPrompt();
        if (result.status === 'completed') {
          if (
            result.projection.revision !== revision ||
            result.listingOutcomes[0].provider !== provider
          )
            throw new Error();
          setPhase({ kind: 'ready', projection: result.projection, busyNotice: false });
          setAnnouncement({ text: '' });
          enqueue(
            listingMessages(result.projection, result.listingOutcomes),
            changedListingRows(projection, result.projection, provider)
          );
          return;
        }
        showGrantNotice(LISTING_NOTICE[result.status]);
      } catch {
        if (!current()) return;
        if (challengeToken !== undefined)
          void CancelGolemSettingsApply(challengeToken).catch(() => undefined);
        if (challengeToken !== undefined) closeListingPrompt();
        showGrantNotice('Could not confirm the model list result. Reload settings to check it.');
        void refreshCredentialColumns(new Set([provider]));
      } finally {
        sendingRef.current = false;
        setListingProvider(null);
      }
    })();
    registerWrite(run);
  };

  const confirmDestination = () => {
    const challenge = outcome.challenge;
    if (challenge === null) return;
    if (outcome.intent === 'listing') {
      if (lapsed(challenge)) void dismissGrants(LISTING_EXPIRED);
      else refreshModels(challenge.destinations[0].provider, challenge.token);
      return;
    }
    if (outcome.intent === 'grant-only') {
      if (lapsed(challenge)) void dismissGrants(GRANT_EXPIRED);
      else sendGrants(() => ConfirmGolemDestinationGrants(challenge.token), challenge.token);
      return;
    }
    const request = pendingRequestRef.current;
    if (request === null) return;
    send(
      () =>
        ConfirmGolemSettingsApply({
          challengeToken: challenge.token,
          request,
        } as unknown as ai.ConfirmSettingsApplyRequest),
      challenge.token
    );
  };

  const retry = () => {
    if (outcome.challenge !== null) {
      confirmDestination();
      return;
    }
    const request = pendingRequestRef.current;
    if (request === null) apply(applyOriginRef.current);
    else dispatchRequest(request);
  };

  // [#490] Use model: the change is staged in the same event, so Apply runs
  // after that draft commits. The ref reads this render's `apply`.
  const applyRef = useRef(apply);
  applyRef.current = apply;
  useEffect(() => {
    if (!golemApplyPending) return;
    setGolemApplyPending(false);
    // Checked again on the committed draft: exactly the picker's one change,
    // or nothing is sent and the page's Apply takes it from here.
    const { changes, source } = draftRef.current;
    if (
      source.kind !== 'applied' ||
      changes.length !== 1 ||
      changeStableID(changes[0]) !== `route:${GOLEM_USE_CASE}`
    )
      return;
    applyRef.current('golem');
  }, [golemApplyPending]);

  /**
   * Opens the editor a change belongs to. Route and defined-model rows live
   * in Shared configuration, so it unfolds first (#490).
   */
  const requestEditor = useCallback((changeId: string, query?: string): void => {
    if (changeId.startsWith('route:') || changeId.startsWith('role:')) setSharedOpen(true);
    setFocusRequest((current) => ({
      changeId,
      nonce: (current?.nonce ?? 0) + 1,
      ...(query === undefined ? {} : { query }),
    }));
  }, []);

  const cancelDestination = async () => {
    const { challenge, intent } = outcomeRef.current;
    if (challenge !== null && intent !== 'settings-apply') {
      const expired = intent === 'listing' ? LISTING_EXPIRED : GRANT_EXPIRED;
      await dismissGrants(lapsed(challenge) ? expired : GRANT_CANCELLED);
      return;
    }
    if (await cancelChallenge()) settle({ kind: 'cancelled' }, { notice: CHALLENGE_CANCELLED });
  };

  /**
   * §5.2: the frontend discloses the dropped fields and re-stages that change
   * with the backend's exact set. The user still presses Apply — nothing is
   * resent on their behalf. The change is answered where it stands: moving it
   * to the end would make it its selector group's authority.
   */
  /**
   * [#490] Restaging a drop set rewrites the agent route's staged change,
   * which re-seeds both editors of that route; while either holds unfinished
   * input, the panel says so instead of discarding it. '' when it may run.
   */
  const dropsBlocked: string = !(outcome.drops ?? []).some(
    (set) => set.changeId === `route:${GOLEM_USE_CASE}`
  )
    ? ''
    : unstagedEditors.has(GOLEM_ROW_KEY)
      ? SHARED_BLOCKED_BY_GOLEM
      : unstagedEditors.has(routeRowKey(GOLEM_USE_CASE))
        ? GOLEM_BLOCKED_BY_SHARED
        : '';

  const restageDrops = () => {
    if (dropsBlocked !== '') return;
    const sets = outcome.drops ?? [];
    setDraft((current) =>
      replaceStagedChanges(
        current,
        sets.flatMap((set) => {
          const change = current.changes.find((staged) => changeStableID(staged) === set.changeId);
          return change?.kind === 'route' ? [{ ...change, confirmDrops: set.fields }] : [];
        })
      )
    );
    setOutcome(NO_OUTCOME);
  };

  /**
   * The conflict panel is the only way back from a conflict, so it survives a
   * reload that did not land — a busy or failed reload leaves the draft
   * stranded with `Needs review` rows and no action otherwise. Same shape as
   * `recover`: clear the outcome only once the reload actually succeeded.
   */
  /** #435: the panel takes its focused button with it; Providers takes the focus. */
  const closeConflict = () => {
    setOutcome(NO_OUTCOME);
    setResultFocusPending(true);
  };

  const reviewConflict = async () => {
    const kind = outcome.conflict;
    if (kind === 'profile_source') {
      const source = draftRef.current.source;
      if (source.kind !== 'profile') return;
      if (await adoptProfile(source.profileId, true)) closeConflict();
      return;
    }
    if (kind === 'target') {
      if (await load()) closeConflict();
      return;
    }
    // A `challenge` conflict has nothing to reload — no document moved, and the
    // token is already spent — so `Return to draft` dismisses the panel and
    // hands the retained `Needs review` rows back for re-staging. The next
    // Apply mints a fresh challenge, which is exactly the recovery §4.6a wants.
    closeConflict();
  };

  const discardConflict = async () => {
    // A discard that could not cancel its challenge left the draft standing;
    // reloading on top of it would show a fresh document under changes the user
    // still holds.
    if (!(await discard())) return;
    setResultFocusPending(true); // the discard closed the panel
    await load();
  };

  const recover = async () => {
    // Busy or another transport failure keeps the recovery state, and the old
    // request is never resent (§5.2).
    if (await load()) setOutcome(NO_OUTCOME);
  };

  // -------------------------------------------------------------------------
  // Render
  // -------------------------------------------------------------------------

  const recovery = outcome.unknown;
  /**
   * #435: staged literals the editors showed going to different places (one
   * typed under the plaintext warning, one under the store's copy) cannot share
   * a request, so Apply waits until the keys whose destination has changed since
   * are typed again under what the editor shows now.
   */
  const literalDestinations = vault.literalDestinations();
  const shownNow: KeyDestination = store?.state === 'unavailable' ? 'file' : 'store';
  const keyGate =
    new Set(literalDestinations.values()).size > 1
      ? mixedKeysGate(
          storeName(store?.backend),
          [...literalDestinations].filter(([, shown]) => shown !== shownNow).map(([name]) => name)
        )
      : null;
  /**
   * An announcement is retired as soon as its notice leaves the screen, so it
   * cannot be read back later, and a notice that returns without a new result
   * (a failed reload recovering under a standing outcome) is not announced again.
   */
  const visibleNotices = [
    grantNotice,
    phase.kind === 'ready' && phase.busyNotice ? REFRESH_BUSY : '',
    projection ? outcome.notice : '',
    projection ? outcome.retryNotice : '',
    keyGate ?? '',
  ];
  if (announcement.text !== '' && !visibleNotices.includes(announcement.text)) {
    setAnnouncement({ text: '' });
  }
  // After the cleanup above: a gate that replaces the one being retired is
  // queued last, so the clear cannot overwrite it.
  if (keyGate !== spokenKeyGate) {
    setSpokenKeyGate(keyGate);
    announce(keyGate ?? '');
  }
  /**
   * §4.6a: while challenged, the only enabled draft actions are Confirm,
   * Cancel, and the cancel-then-transition paths (Discard, Refresh, source
   * switch, tab close, quit). Everything the request is made of — editors,
   * chips, and Apply — is frozen, because the visible request is what the
   * challenge token is bound to. Bootstrap source switches stay available as
   * cancel-then-transition paths and use the narrower lock below.
   *
   * A Busy result holds the surface for the same reason: §5.2 keeps that exact
   * request retryable, and Retry resends the RETAINED bytes. An edit made
   * beside the Retry button would be invisible to it and then erased by the
   * settle of a write that never carried it. Locking the request is one
   * condition in one place; clearing the retained request on every draft
   * mutation would be the same invariant restated at every mutation site.
   */
  const locked =
    inFlight || sourceLoading || sending || recovery || outcome.busy || outcome.challenge !== null;
  // A listing prompt holds the controls inert without remounting open editors.
  const listingPrompt = outcome.challenge !== null && outcome.intent === 'listing';
  const listingPendingEdit =
    listingPrompt && pendingProviders.has(outcome.challenge!.destinations[0].provider);
  const cardLocked = locked && !listingPrompt;
  const sourceLocked =
    checkingModel ||
    inFlight ||
    sourceLoading ||
    sending ||
    recovery ||
    outcome.busy ||
    listingProvider !== null;
  /**
   * [#550] A load or write in flight. A button it holds is aria-disabled, its
   * press ignored, never natively disabled: WebKit moves keyboard focus to
   * <body> when the focused button becomes disabled and does not give it back,
   * so every button that runs one of these would drop the user who pressed it.
   * Native `disabled` stays for what cannot be done at all.
   */
  const busy =
    checkingModel || inFlight || sourceLoading || sending || retrying || listingProvider !== null;

  /**
   * A diagnostics or limited result drops the typed keys; when they were the
   * whole draft the Apply bar goes, and the focus it held falls to <body>. Once
   * the surface unlocks (a reload may follow), the Providers heading takes it —
   * the card the dropped keys belong to. Never from where the user moved it.
   * Closing a conflict panel takes its focused recovery button the same way.
   */
  useEffect(() => {
    if (!resultFocusPending || locked) return;
    setResultFocusPending(false);
    if (document.activeElement === document.body)
      (document.getElementById(PROVIDERS_HEADING_ID) ?? headingRef.current)?.focus();
  }, [resultFocusPending, locked]);

  /**
   * [#550] An approval opened by a press makes that button impossible (natively
   * disabled again), so focus moves to the prompt holding the decision; when the
   * prompt's own Cancel or Approve closes it, the button that opened it takes
   * focus back. Neither takes focus from a user who moved elsewhere meanwhile,
   * nor from the Source handoff a cancelling source switch runs.
   */
  const promptHeadingRef = useRef<HTMLHeadingElement>(null);
  const promptInvokerRef = useRef<Element | null>(null);
  const promptProvider = useRef<string | undefined>(undefined);
  const challengeOpenRef = useRef(false);
  useEffect(() => {
    const open = outcome.challenge !== null;
    const wasOpen = challengeOpenRef.current;
    challengeOpenRef.current = open;
    const active = document.activeElement;
    const nowhere = active === null || active === document.body;
    if (open && !wasOpen) {
      const invoker = operationInvokerRef.current;
      promptInvokerRef.current = invoker;
      promptProvider.current =
        outcome.intent === 'listing' ? outcome.challenge?.destinations[0].provider : undefined;
      if (nowhere || active === invoker) promptHeadingRef.current?.focus();
    } else if (!open && wasOpen) {
      const invoker = promptInvokerRef.current;
      promptInvokerRef.current = null;
      const provider = promptProvider.current;
      promptProvider.current = undefined;
      if (nowhere && operationFromPromptRef.current && provider !== undefined) {
        const trigger = Array.from(
          document.querySelectorAll<HTMLButtonElement>('button[data-refresh-provider]')
        ).find((button) => button.dataset.refreshProvider === provider);
        (trigger ?? document.getElementById(PROVIDERS_HEADING_ID) ?? headingRef.current)?.focus();
        return;
      }
      if (
        nowhere &&
        operationFromPromptRef.current &&
        invoker instanceof HTMLButtonElement &&
        invoker.isConnected &&
        !invoker.disabled
      )
        invoker.focus();
    }
  }, [outcome.challenge, outcome.intent]);

  /**
   * [C28] One source of truth for the Check-destinations button's `disabled`
   * and `title`: the reason named here IS the reason shown, in the order the
   * conditions are checked.
   */
  const checkBusy = projection !== null && busy;
  const checkDisabledReason: string =
    projection === null
      ? 'Nothing to check until a configuration is loaded.'
      : checkBusy
        ? 'Wait for the current operation to finish.'
        : recovery
          ? 'Recover state first.'
          : unstagedEditors.size > 0
            ? 'Finish or cancel the open editor first.'
            : outcome.challenge !== null
              ? 'An approval is already open.'
              : outcome.drops !== null || outcome.busy || outcome.conflict !== null
                ? 'Resolve the pending Apply result first.'
                : '';

  /** The picker's ONE gate (§4.8 amended), named once: the trigger's `disabled` and
   *  the [N6] bootstrap focus effect must agree on when it can take focus. */
  const sourceTriggerDisabled = projection === null || sourceLocked || saving;

  const listLimited = profileList.kind === 'limited';
  // Two refusals on purpose: the STATE refusal blocks every Save (create and
  // overwrite alike), while the LIMIT refusal blocks only creation — §5.6
  // keeps replacement by exact id/revision available while the list is
  // limited, and Overwrite gates on saveRefusal alone.
  const saveRefusal =
    projection === null || projection.state !== 'ready' || projection.revision === undefined
      ? 'Save needs a Ready applied configuration.'
      : '';
  const createRefusal = listLimited ? 'Too many profiles exist to create another.' : '';
  // [K8][N5] ONE refusal for the picker's two unselectable halves. §4.6 disables
  // profile SELECTION off `ready` and §5.6's Invalid/Limited states disable the
  // START FROM entries — the same two states, so two near-identical notices under
  // one list said the same thing twice and both landed in `aria-describedby`.
  // `missing` is excluded on purpose: it renders no profile rows at all, and its
  // START FROM entries are exactly the bootstrap path a Missing user needs.
  // The refusal deliberately ignores listLimited (Ruling 13): §5.6 scopes the
  // profile-count limit to CREATION, never to the Start actions. Start blank
  // is purely local and never reads the store, and the curated block always
  // sorts inside the first maxProjectionEntries rows, so "Start from curated"
  // has its rows regardless of the limit — a limited list must never leave a
  // Missing-state user with zero bootstrap path.
  const pickerRefusal =
    projection !== null && (projection.state === 'invalid' || projection.state === 'limited')
      ? 'Profiles and Start from are unavailable while the configuration is Invalid or Limited.'
      : '';

  const changeCount = draftChangeCount(draft);
  // Editing needs a document that is both loaded and writable. A profile or
  // blank source supplies its own: the draft is layered on THAT preview.
  const canEdit =
    body !== null && body.state === 'ready' && body.editable && !body.readOnly && !cardLocked;

  const discovery = useDiscoveryActions({
    source: preview === null && draft.source.kind === 'applied' ? projection : null,
    pending: pendingProviders,
    open: golemOpen || sharedOpen,
    busy: busy || locked,
    checking: checkingModel,
    begin: () => {
      if (sendingRef.current) return false;
      sendingRef.current = true;
      credentialEpoch.current++;
      setCheckingModel(true);
      return true;
    },
    finish: () => {
      sendingRef.current = false;
      setCheckingModel(false);
    },
    register: registerWrite,
    capture: () => {
      const gen = generation.current,
        epoch = credentialEpoch.current;
      return () => generation.current === gen && credentialEpoch.current === epoch;
    },
    publish: (next) => setPhase({ kind: 'ready', projection: next, busyNotice: false }),
    recover: (affected, message) => {
      showGrantNotice(message);
      return refreshCredentialColumns(affected);
    },
    notice: showGrantNotice,
    announce: (provider, text) => enqueue([{ provider, text }]),
  });
  const capabilityContextValue = useMemo(
    () => ({
      store: body?.capabilityStore,
      changes: projected.changes,
      reviewAccess: canEdit
        ? (provider: string) => requestEditor(`provider-key:${provider}`)
        : undefined,
    }),
    [body?.capabilityStore, projected.changes, canEdit, requestEditor]
  );

  /**
   * [#490] Editing the Golem model and the routes needs a writable document.
   * A transient lock (a write, a challenge) is not a reason to show: the
   * picker shows the write itself.
   */
  const documentLocked =
    body !== null && (body.state !== 'ready' || !body.editable || body.readOnly);
  /**
   * [#490] Use model applies in one step only when nothing is staged on the
   * page and no other editor holds unstaged edits, so the request carries the
   * picker's change and nothing else — not even an earlier edit to the agent
   * route the picker would otherwise re-send. Otherwise it reads Done, as it
   * does while a credential Retry holds the write gate (#435): the pick is
   * staged for the page's Apply rather than sent behind the Retry.
   */
  const golemApplies =
    !retrying &&
    listingProvider === null &&
    !listingPrompt &&
    draft.source.kind === 'applied' &&
    draft.changes.length === 0 &&
    draft.needsReview.length === 0 &&
    [...unstagedEditors].every((key) => key === GOLEM_ROW_KEY);

  // A provider a defined model still references cannot be removed.
  const usedProviders = body?.models.map((entry) => entry.provider) ?? [];
  // Providers this draft is creating, projected from the staged adds. The
  // providers card renders one strip each so they can be reopened, corrected,
  // and unstaged; the routing card needs them because a route must be able to
  // name one — the blank builder is exactly one provider-add plus one route
  // (§5.2), and neither half exists in the document yet.
  const stagedProviders: ProviderProjection[] = draft.changes
    .filter((change) => change.kind === 'provider-add')
    .map((change) => ({
      name: change.name,
      endpoint: change.endpoint,
      classification: 'unknown',
      apiFormat: change.apiFormat ?? 'openai-compat',
      credentialState: 'none',
      credentialSource: 'none',
      keyMigratable: false,
    }));
  // A failed load can identify the provider with an unresolved key. Only its
  // sanitized diagnostic is available. Keep it out of editable/routable data.
  const unavailableKeyProviders =
    projection?.state === 'invalid' && preview === null
      ? projection.diagnostics
          .filter(
            (item) =>
              item.code === 'key_reference_unavailable' &&
              item.blocking &&
              item.subjectKind === 'provider' &&
              item.subjectName !== ''
          )
          .map((item) => item.subjectName)
      : [];
  const routableProviders = [...(body?.providers ?? []), ...stagedProviders];

  // A diagnostic about a provider or a use case that has a row belongs inside
  // that row (§4.3b, §4.3); one naming an entity this projection does not show
  // stays here, where it is still readable. Apply-result diagnostics route by
  // the same (subjectKind, subjectName) tuple as loaded ones.
  //
  // [#490] A write Use model started reports in the picker while it is open:
  // its result diagnostics render there, not in the rows or the page list.
  const golemOutcome = applyOrigin === 'golem' && golemOpen;
  const diagnostics = [...(body?.diagnostics ?? []), ...(golemOutcome ? [] : outcome.diagnostics)];
  const providerRows = new Set(body?.providers.map((entry) => entry.name) ?? []);
  // A route row owns its diagnostic only while Shared configuration shows it:
  // a folded section never hides a reason.
  const ownedByRow = (diagnostic: SettingsDiagnostic): boolean =>
    (diagnostic.subjectKind === 'provider' && providerRows.has(diagnostic.subjectName)) ||
    (sharedOpen && routingOwnsDiagnostic(body?.routes ?? [], diagnostic));
  const pageDiagnostics = diagnostics.filter((entry) => !ownedByRow(entry));

  // A profile source with no row changes is a complete write on its own — the
  // loaded, scrubbed profile document is the change — so nothing gates it here.
  const blocked =
    keyGate ??
    (unstagedEditors.size > 0
      ? UNSTAGED_GATE
      : draft.needsReview.length > 0
        ? REVIEW_GATE
        : draft.source.kind === 'blank' && !bootstrapComplete(projected.changes)
          ? BOOTSTRAP_GATE
          : null);

  // Hoisted out of the masthead JSX (was an inline IIFE) so the description
  // it carries can render on its own full-width line beneath `.controls`,
  // instead of only inside the Source picker's column — see the masthead's
  // `.controls`/`.actions` layout below.
  const selectModel = buildProfileSelectModel({
    source: draft.source,
    list: profileList,
    provenance: readActiveProfile(),
    appliedRevision: projection?.revision,
    state: projection?.state ?? null,
  });

  // [C25] Two rungs: `sourceLoading`, then `sourceLocked || saving` (a pending
  // Save can overlap a Refresh that returns Missing). This is the trigger-level
  // gate, not the picker's — the trigger's own gate is `sourceTriggerDisabled`,
  // which also folds in `projection === null`; the picker's START FROM rows are
  // gated separately by `pickerRefusal`.
  // [K12][C2] …and the ladder that NAMES which of those it is, so a greyed-out
  // Start button is never a dead end. `disabled` derives from the reason, so the
  // two can never disagree. [N7] Two rungs, not four: the buttons this reason
  // serves render ONLY while `projection.state === 'missing'`, so the
  // `projection === null` and Invalid/Limited rungs were unreachable there.
  const startDisabledReason = sourceLoading
    ? 'Wait for the profile to finish loading.'
    : sourceLocked || saving
      ? 'Wait for the current operation to finish.'
      : '';
  const startGateBlocked = startDisabledReason !== '';

  // [C7] `flatMap` narrows `description` by control flow — the filter/map pair
  // needed a cast to re-assert what the filter had already proven.
  const curatedDescriptions: Array<[string, string]> =
    profileList.kind === 'loaded' || profileList.kind === 'limited'
      ? profileList.profiles.flatMap((row) =>
          row.curated && row.description !== undefined && row.description !== ''
            ? [[row.id.slice(row.id.indexOf('/') + 1), row.description] as [string, string]]
            : []
        )
      : [];

  /**
   * [A6] Both bootstrap buttons unmount on success, so the handler hands focus to the
   * control that now names the staged source — only when the start actually landed.
   * The same two-effect shape the cards' own `focusRequest` uses (see ProvidersCard):
   * the Source trigger's enabled, focusable state does not exist until the state
   * change a successful start makes has committed, so the flag is state (picked up
   * by an effect after that commit), never a synchronous read right after the await.
   */
  const [bootstrapFocusPending, setBootstrapFocusPending] = useState(false);
  useEffect(() => {
    if (!bootstrapFocusPending) return;
    // [K1] Only when nothing holds focus. The §4.6a dialog hands focus back to
    // whatever opened the start — an empty-state Start button that a refusal leaves
    // on screen keeps it — and the user may have moved on during the load. The
    // check belongs HERE, after the commit: a successful start unmounts the control
    // it was launched from, and until that commit lands it is still the active one.
    if (document.activeElement !== null && document.activeElement !== document.body) {
      setBootstrapFocusPending(false);
      return;
    }
    // [N6] A disabled control cannot take focus, and a start that ends while its own
    // write is still settling leaves the trigger disabled. Hold the request across
    // those commits — the effect re-runs when the gate clears — instead of spending
    // it on a no-op focus() and stranding focus on <body>.
    if (sourceTriggerDisabled) return;
    setBootstrapFocusPending(false);
    document.getElementById(SOURCE_PICKER_ID)?.focus();
  }, [bootstrapFocusPending, sourceTriggerDisabled]);
  const bootstrapFrom = async (start: () => Promise<boolean>): Promise<void> => {
    // [K1] Not only on success: a start that FAILED (diagnostics, a transport
    // catch, a cancellation that would not cancel) left the picker closed and focus
    // on <body>, beside a notice nobody was sent to. What it must NOT do is steal
    // focus something else already holds — the §4.6a dialog hands focus back to
    // whatever opened it (the picker trigger, or an empty-state Start button that
    // is still on screen), and the user may have moved on during the load. So it
    // claims the trigger only when nothing holds focus (the effect above decides
    // that, after the commit this start produced).
    await start();
    setBootstrapFocusPending(true);
  };

  /**
   * Every panel a write leaves behind. [#490] Use model's refusal or challenge
   * shows in the picker, with the result's diagnostics beside it.
   */
  const outcomeBlock = (
    <>
      {/*
       * The result of the last write, rendered where the control that
       * caused it lives. Above the cards these sat one or two screens up:
       * on a real configuration the Apply button is at the bottom of a
       * scrolled page, so every outcome — applied, busy, conflict, or a
       * local refusal — landed out of view and Apply read as doing nothing.
       */}
      {/*
       * [#550] Mounted while empty: a region inserted together with its text
       * reaches VoiceOver as created, not changed, and is not spoken. A
       * challenge keeps the draft's key refs, so the Golem card holding this
       * for Use model is not remounted under it.
       *
       * [#591] The frame holds the region and, outside it, the ticking
       * countdown, laid over the prompt's head. WebKit reports any DOM change
       * under a live region, aria-hidden or not, so a countdown inside handed
       * VoiceOver the whole assertive prompt again every second. The frame is
       * unstyled but for cancelling the flex gap while no prompt stands.
       */}
      <div className={styles.grantFrame} data-open={outcome.challenge !== null || undefined}>
        <div ref={grantAlertRef} role="alert" data-testid="golem-grant-alert">
          {outcome.challenge !== null && (
            // [C27] No data-tone here: `.panel[data-tone='caution']` (0,2,0) would beat `.grant`
            // (0,1,0) whatever the source order, and the approved prompt is accent-outlined.
            <div className={`${styles.panel} ${styles.grant}`}>
              <div className={styles.grantHead}>
                <h3 ref={promptHeadingRef} tabIndex={-1} className={styles.grantTitle}>
                  {listingPrompt
                    ? 'Approve model listing'
                    : outcome.intent === 'grant-only'
                      ? 'Approve destinations'
                      : 'Approve before writing'}
                </h3>
                <span
                  className={styles.srOnly}
                >{`Expires at ${new Date(outcome.challenge.expiresAt).toLocaleTimeString()}.`}</span>
              </div>
              <p className={styles.panelText}>
                {listingPrompt
                  ? 'Approve this remote destination for Golem to request its model list. Your configuration is unchanged.'
                  : outcome.challenge.destinations.some((destination) =>
                        listingFormat(destination.provenance)
                      )
                    ? `Approve ${
                        outcome.challenge.destinations.length === 1
                          ? 'this remote destination'
                          : `these ${outcome.challenge.destinations.length} remote destinations`
                      } for Golem before Apply. Requested model lists are fetched after the configuration is saved. This is a settings approval, separate from run approval.`
                    : outcome.intent === 'grant-only'
                      ? GRANT_PROMPT_EXPLAINER
                      : `${promptLead(outcome.intent, outcome.challenge.destinations.length)} ${GOLEM_ONLY_CHECKED} This is a settings approval, separate from run approval.`}
              </p>
              {/* One row per destination in the digest order the backend sent:
            provider · model · endpoint · class, the class as the row's
            fourth cell rather than a repeated sentence, then the grant's real
            scope (#355): the whole endpoint, not the one model the row names.
            Listing provenance adds the request cost, including on merged rows. It reads the
            parsed `classification` rather than repeating the word: the
            parser refuses any other value (`readApplyDestination`), so the
            cell now says so by construction instead of by coincidence. */}
              <ul className={styles.grantList}>
                {outcome.challenge.destinations.map((destination) => {
                  const format = listingFormat(destination.provenance);
                  return (
                    // [C29] The shipped key, verbatim: NUL-separated, because spaces are legal in identifiers.
                    <li
                      key={`${destination.endpoint}\u0000${destination.provider}\u0000${destination.model}`}
                    >
                      <span className={styles.grantProvider}>{destination.provider}</span>
                      <span className={styles.identifier}>
                        {destination.model !== '' ? (
                          destination.model
                        ) : format ? (
                          'List models'
                        ) : (
                          <span className={styles.absent}>—</span>
                        )}
                      </span>
                      <span className={styles.grantEndpoint}>{destination.endpoint}</span>
                      <span className={styles.grantClass}>{destination.classification}</span>
                      <span className={styles.metaSub}>{endpointScope(destination.model)}</span>
                      {format && (
                        <span>
                          {destination.model !== '' && 'List models. '}
                          {listingCost(format)}
                        </span>
                      )}
                    </li>
                  );
                })}
              </ul>
              {listingPendingEdit && (
                <p className={styles.panelText}>
                  Cancel approval, then apply or undo the provider change first.
                </p>
              )}
              <div className={`${styles.panelActions} ${styles.grantActions}`}>
                <button
                  type="button"
                  className={`${styles.button} ${styles.quiet}`}
                  aria-disabled={busy}
                  onClick={busy ? undefined : () => void cancelDestination()}
                >
                  {outcome.intent !== 'settings-apply' ? 'Cancel' : 'Cancel approval'}
                </button>
                <button
                  type="button"
                  className={`${styles.button} ${styles.primary}`}
                  aria-disabled={busy || listingPendingEdit}
                  onClick={busy || listingPendingEdit ? undefined : confirmDestination}
                >
                  {listingPrompt
                    ? 'Approve for Golem and refresh models'
                    : outcome.intent === 'grant-only'
                      ? `Approve ${outcome.challenge.destinations.length} destination${outcome.challenge.destinations.length === 1 ? '' : 's'}`
                      : 'Confirm destination'}
                </button>
              </div>
            </div>
          )}
        </div>
        {outcome.challenge !== null && <Countdown expiresAt={outcome.challenge.expiresAt} />}
      </div>

      {outcome.drops !== null && (
        <div className={styles.panel} data-tone="caution">
          <p className={styles.panelText}>
            These changes remove model-specific settings the file authors. Confirm the exact set and
            the changes are re-staged with it; nothing is written until you Apply.
          </p>
          {dropsBlocked !== '' && (
            <p id="golem-config-drops-blocked" className={styles.panelText}>
              {dropsBlocked}
            </p>
          )}
          <ul className={styles.dropList}>
            {outcome.drops.map((drop) => (
              <li key={drop.changeId} className={styles.panelText}>
                {`${drop.changeId} → ${drop.fields.join(', ')}`}
              </li>
            ))}
          </ul>
          <div className={styles.panelActions}>
            <button
              type="button"
              className={`${styles.button} ${styles.primary}`}
              disabled={inFlight || sourceLoading || sending || dropsBlocked !== ''}
              aria-describedby={dropsBlocked !== '' ? 'golem-config-drops-blocked' : undefined}
              onClick={restageDrops}
            >
              Confirm and restage
            </button>
          </div>
        </div>
      )}

      {/* Not a live region: the page's conflict alert below says it. */}
      {outcome.conflict !== null && (
        <div className={styles.panel} data-tone="blocking">
          <p className={styles.panelText}>
            {outcome.conflict === 'challenge' ? CHALLENGE_CONFLICT : DOCUMENT_CONFLICT}
          </p>
          <div className={styles.panelActions}>
            <button
              ref={conflictActionRef}
              type="button"
              className={styles.button}
              disabled={sending || inFlight || sourceLoading}
              onClick={() => void reviewConflict()}
            >
              {outcome.conflict === 'challenge' ? 'Return to draft' : 'Reload & review draft'}
            </button>
            <button
              type="button"
              className={`${styles.button} ${styles.quiet}`}
              disabled={sending || inFlight || sourceLoading}
              onClick={() => void discardConflict()}
            >
              Discard draft
            </button>
          </div>
        </div>
      )}

      {(outcome.notice !== '' || outcome.retryNotice !== '') && (
        <p className={styles.notice}>{joinNotices(outcome.notice, outcome.retryNotice)}</p>
      )}

      {outcome.busy && (
        <div className={styles.panelActions}>
          <button
            type="button"
            className={styles.button}
            disabled={inFlight || sourceLoading || sending}
            onClick={retry}
          >
            Retry
          </button>
        </div>
      )}
      {golemOutcome && outcome.diagnostics.length > 0 && (
        <ul className={styles.diagnostics} aria-label="Why the model was not applied">
          {outcome.diagnostics.map((diagnostic, index) => {
            const { text, subject } = formatSettingsDiagnostic(
              diagnostic.code,
              diagnostic.subjectKind,
              diagnostic.subjectName
            );
            return (
              <li
                key={`${diagnostic.code}-${diagnostic.subjectKind}-${diagnostic.subjectName}-${index}`}
                className={styles.diagnostic}
                data-tone={diagnostic.blocking ? 'blocking' : 'caution'}
              >
                <span className={styles.diagnosticText}>
                  {subject === '' ? text : `${text} — ${subject}`}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </>
  );

  return (
    <div className={styles.root}>
      <div className={styles.page}>
        <header className={styles.masthead} data-testid="golem-config-masthead">
          <div className={styles.identity}>
            <h2 ref={headingRef} tabIndex={-1} className={styles.title}>
              Golem Configuration
            </h2>
            {projection && (
              <div className={styles.mastheadMeta}>
                <StatusText tone={STATE_TONE[projection.state]}>
                  {STATE_LABEL[projection.state]}
                </StatusText>
                {/* §4.2: a dirty draft overlays `Modified` beside the document state. */}
                {isDraftDirty(draft) && <StatusText tone="warn">Modified</StatusText>}
                {/* `none` only repeats the Missing state. Any other origin names
                    where Create will write, including an env target not there yet. */}
                {projection.sourceOrigin !== 'none' && (
                  <span className={styles.source}>{ORIGIN_LABEL[projection.sourceOrigin]}</span>
                )}
                {projection.revision !== undefined && (
                  <span className={styles.revision} title={projection.revision}>
                    rev {projection.revision.slice(0, REVISION_HEAD)}
                  </span>
                )}
              </div>
            )}
            {/* Ruling 2: Close is the identity row's corner icon, not a masthead action. */}
            <button
              type="button"
              className={`${styles.button} ${styles.closeIcon}`}
              aria-label="Close configuration"
              disabled={checkingModel || sending || listingProvider !== null}
              // [F4] An icon button that greys out with no explanation is a dead end;
              // name the cause the same way every other disabled action here does.
              title={
                checkingModel || sending || listingProvider !== null
                  ? 'Wait for the current operation to finish.'
                  : undefined
              }
              onClick={onClose}
            >
              <svg viewBox="0 0 12 12" aria-hidden="true">
                <path d="M2 2l8 8M10 2l-8 8" />
              </svg>
            </button>
          </div>
          {/*
           * Layout is a function of container width only (§4.7 amended). The
           * picker is a fixed 280px column and the actions anchor BESIDE it —
           * a right-anchored cluster shifts its left edge by 200+px whenever
           * the conditional approval button appears (measured on the mockup).
           * Nothing here wraps by content: the 799 and 599 container queries
           * decide the form.
           */}
          <div className={styles.controls}>
            <SourcePicker
              model={selectModel}
              disabled={sourceTriggerDisabled}
              describedBy={
                [
                  sourceLoading ? SOURCE_LOADING_ID : '',
                  selectModel.description !== '' ? SOURCE_DESCRIPTION_ID : '',
                ]
                  .filter((id) => id !== '')
                  .join(' ') || undefined
              }
              refusal={pickerRefusal}
              listNotice={
                profileList.kind === 'unavailable'
                  ? profileList.message
                  : profileList.kind === 'unloaded'
                    ? 'Loading profiles…'
                    : profileList.kind === 'limited'
                      ? LIST_LIMITED_COPY
                      : ''
              }
              onOpen={() => void refreshProfileList()}
              // [F3][K1] Every start routes through `bootstrapFrom`, so any start that
              // ENDS — landed or failed — hands focus back to the Source trigger, the
              // control that names the source either way, once the commit that re-enables
              // it has flushed. A start whose guard was refused leaves focus wherever the
              // dialog put it back.
              onSelect={(value) => void bootstrapFrom(() => selectSource(value))}
              onStartBlank={() => void bootstrapFrom(startBlank)}
              onStartFromProfile={(id) => void bootstrapFrom(() => startFromProfile(id))}
            />
            {/*
             * §4.8: the one write action left behind the masthead — Start
             * blank / Start from curated now live in the Source picker's own
             * START FROM group (#312). `disabled` composes the SHIPPED lock
             * conditions: `sourceLocked` covers write/busy/recovery/in-flight,
             * `locked` additionally freezes the surface while a consent
             * challenge holds the visible request, and `outcome.drops !==
             * null` is named EXPLICITLY because `locked` does not include the
             * drop panel — which holds the visible request the same way a
             * challenge does, and a Save would settle a document out from
             * under it. `reason` names whichever of those the current lock
             * is, for the title shown while the trigger is disabled. The
             * picker above keeps the narrower `sourceLocked || saving`: a
             * source switch is a §4.6a cancel-then-transition path, and the
             * dirty-draft guard intercepts it while a challenge or drop set
             * stands.
             */}
            <div className={styles.actions}>
              <SaveProfileButton
                saveRefusal={saveRefusal}
                createRefusal={createRefusal}
                disabled={projection === null || sourceLocked || locked || outcome.drops !== null}
                reason={
                  projection === null || projection.state === 'missing'
                    ? 'Nothing to save until a configuration is applied.'
                    : sourceLoading
                      ? 'Wait for the profile to finish loading.'
                      : saving
                        ? 'A save is already in progress.'
                        : saveRefusal !== ''
                          ? saveRefusal
                          : createRefusal !== ''
                            ? createRefusal
                            : locked || outcome.drops !== null
                              ? 'Unavailable while a write, approval, or review is in progress.'
                              : ''
                }
                saving={saving}
                appliedRevision={projection?.revision}
                saveProfileAs={saveProfileAs}
                acquireProfileRevision={acquireProfileRevision}
              />
              {recovery ? (
                <button
                  type="button"
                  className={`${styles.button} ${styles.warn}`}
                  aria-disabled={busy}
                  title={busy ? 'Wait for the current operation to finish.' : undefined}
                  onClick={busy ? undefined : () => void recover()}
                >
                  Recover state
                </button>
              ) : (
                <button
                  type="button"
                  className={styles.button}
                  aria-disabled={busy}
                  title={busy ? 'Wait for the current operation to finish.' : undefined}
                  onClick={busy ? undefined : () => void refresh()}
                >
                  Refresh
                </button>
              )}
              {/*
               * Permanent (spec I15): nothing probes for missing destinations on
               * mount and no event tells this surface when the set changes, so the
               * action is always offered and every click asks Call 1 afresh. It
               * needs a loaded document to have something to list against.
               */}
              <button
                type="button"
                className={`${styles.button} ${styles.checkDestinations}`}
                // [#550] Busy is the one transient rung of the ladder: aria-disabled.
                disabled={checkDisabledReason !== '' && !checkBusy}
                aria-disabled={checkBusy}
                title={checkDisabledReason !== '' ? checkDisabledReason : APPROVE_TITLE}
                onClick={checkDisabledReason === '' ? approveDestinations : undefined}
              >
                {APPROVE_ACTION}
              </button>
            </div>
          </div>
          {/* [C12][A6] A live region must pre-exist its text AND stay in the tree: this is the
              codebase's persistent sr-only status pattern (see the card announcement regions).
              `hidden` would lose to the author `display`, and hiding it would remove it before
              it speaks — so the announcement and the visible spinner line are two elements. */}
          <span
            id={SOURCE_LOADING_ID}
            className={styles.srOnly}
            role="status"
            aria-live="polite"
            aria-atomic="true"
          >
            {sourceLoading ? 'Loading profile…' : ''}
          </span>
          {sourceLoading && (
            <span className={styles.selectDescription} aria-hidden="true">
              <span className={styles.spinner} />
              Loading profile…
            </span>
          )}
          {selectModel.description !== '' && (
            <span id={SOURCE_DESCRIPTION_ID} className={styles.selectDescription}>
              {selectModel.description}
            </span>
          )}
        </header>

        {grantNotice !== '' && (
          <p className={styles.notice} data-testid="golem-grant-notice">
            {grantNotice}
          </p>
        )}

        <div className={styles.srOnly} role="status" aria-live="polite" aria-atomic="true">
          {projection
            ? `Configuration ${STATE_LABEL[projection.state]}. Source ${ORIGIN_LABEL[projection.sourceOrigin]}.`
            : ''}
        </div>

        {/* [#724] Outside the page: an outcome can land after this page is
            hidden, as when Use model hands focus back to Golem chat and a
            narrow window then hides Files. Text in a hidden region is never
            announced. */}
        {createPortal(
          <div
            className={styles.srOnly}
            role="status"
            aria-live="polite"
            aria-atomic="true"
            data-testid="golem-config-notice-announcement"
          >
            {liveAnnouncement !== '' && <span>{liveAnnouncement}</span>}
          </div>,
          document.body
        )}

        {/* [#550] A conflict's alert lives here, outside every card: a Use model
            conflict settles the draft, which remounts the Golem card the visible
            panel sits in. Publish after the redraw and lost-focus recovery. */}
        <div className={styles.srOnly} role="alert" data-testid="golem-conflict-alert">
          {liveConflictAnnouncement}
        </div>

        {phase.kind === 'loading' && <p className={styles.loading}>Loading configuration…</p>}

        {/* [#550] Mounted while the configuration loads, before any failure. */}
        <div role="alert" data-testid="golem-config-load-alert">
          {phase.kind === 'error' && (
            <div className={styles.error}>
              <p className={styles.errorText}>{phase.message}</p>
              <button
                type="button"
                className={styles.button}
                disabled={inFlight}
                onClick={() => void load()}
              >
                Retry
              </button>
            </div>
          )}
        </div>

        {projection && body && (
          <div className={styles.body}>
            {phase.kind === 'ready' && phase.busyNotice && (
              <p className={styles.notice} data-tone="info">
                {REFRESH_BUSY}
              </p>
            )}

            {projection.state === 'missing' && preview === null && (
              <p className={styles.notice} data-tone="info">
                Start from the curated configuration or build a blank one — nothing is written until
                you Apply.
              </p>
            )}

            {EDITING_UNAVAILABLE[projection.state] !== undefined && (
              <p className={styles.notice} data-tone="caution">
                {EDITING_UNAVAILABLE[projection.state]}
              </p>
            )}

            {/* [#550] Mounted with the body, before either notice. */}
            <div
              role="alert"
              className={`${styles.alertSlot} ${styles.blockingAlerts}`}
              data-testid="golem-config-blocking-alert"
            >
              {sourceError !== '' && (
                <p className={styles.notice} data-tone="blocking">
                  {sourceError}
                </p>
              )}

              {recovery && (
                <div className={styles.panel} data-tone="blocking">
                  <p className={styles.panelText}>{OUTCOME_UNKNOWN}</p>
                  <p className={styles.panelText}>
                    Every retained change is waiting for review. Recover state reloads the active
                    configuration; re-stage what you still want before applying anything.
                  </p>
                </div>
              )}
            </div>

            {pageDiagnostics.length > 0 && (
              <ul className={styles.diagnostics} aria-label="Configuration diagnostics">
                {pageDiagnostics.map((diagnostic, index) => {
                  const { text, subject } = formatSettingsDiagnostic(
                    diagnostic.code,
                    diagnostic.subjectKind,
                    diagnostic.subjectName
                  );
                  // A diagnostic about a model names no row of its own; the route
                  // that resolves to it is the only place the reader can act.
                  const jump =
                    diagnostic.subjectKind === 'model'
                      ? (body?.routes.find((route) => route.role === diagnostic.subjectName)
                          ?.useCase ?? null)
                      : null;
                  return (
                    <li
                      key={`${diagnostic.code}-${diagnostic.subjectKind}-${diagnostic.subjectName}-${index}`}
                      className={styles.diagnostic}
                      data-tone={diagnostic.blocking ? 'blocking' : 'caution'}
                    >
                      <span className={styles.severity}>
                        {diagnostic.blocking ? 'Blocking' : 'Notice'}
                      </span>
                      <span className={styles.diagnosticText}>
                        {text}
                        {subject !== '' && (
                          <>
                            {' — '}
                            {jump !== null ? (
                              // [A1] Navigation stays visible while locked, but it must
                              // not open editable controls.
                              <button
                                type="button"
                                className={styles.bannerRef}
                                disabled={!canEdit}
                                title={
                                  canEdit
                                    ? `Jump to the ${jump} route and open its editor`
                                    : 'Editing is unavailable while this configuration cannot be changed.'
                                }
                                onClick={() => requestEditor(`route:${jump}`)}
                              >
                                {subject}
                              </button>
                            ) : (
                              <span className={styles.subject}>{subject}</span>
                            )}
                          </>
                        )}
                      </span>
                    </li>
                  );
                })}
              </ul>
            )}

            {sourceOpen && draft.source.kind !== 'applied' && (
              <div className={styles.panel} data-tone="info">
                <p className={styles.panelText}>
                  {/* A blank draft is offered over a Ready configuration too, where
                      Apply runs in `apply` mode and the result replaces the file. */}
                  {/* #435: a stored key is not in the file, so a provider recreated
                      with the same name and endpoint still finds it. The projection
                      omits the store for ./models.json, which never uses it. */}
                  {draft.source.kind === 'blank'
                    ? mode === 'create'
                      ? 'This draft builds a new configuration from nothing. Applying it creates the file; the rows below are all pending.'
                      : `This draft builds a new configuration from nothing. Applying it replaces the active configuration: its providers, routes and the API keys saved in models.json are not kept.${storedKeyNote} The rows below are all pending.`
                    : `This draft comes from profile ${draft.source.profileId} at revision ${draft.source.sourceRevision.slice(0, REVISION_HEAD)}. Applying it replaces the active configuration, and the API keys saved in models.json are not kept.${storedKeyNote}`}
                </p>
              </div>
            )}

            {projection.state === 'missing' && draft.source.kind === 'applied' ? (
              <section className={styles.emptyState} aria-labelledby="golem-config-empty">
                <h3 id="golem-config-empty" className={styles.emptyTitle}>
                  No applied configuration
                </h3>
                <p className={styles.emptyText}>
                  Golem has nothing to route with. Start a draft, edit its providers and routes,
                  then Apply. Nothing is written until you apply.
                </p>
                <div className={styles.emptyActions}>
                  {selectModel.startFrom.curated.map((option) => {
                    const id = startFromProfileId(option.value);
                    return id === null ? null : (
                      <button
                        key={option.value}
                        type="button"
                        className={`${styles.button} ${styles.primary}`}
                        disabled={startGateBlocked}
                        title={startDisabledReason !== '' ? startDisabledReason : undefined}
                        onClick={() => void bootstrapFrom(() => startFromProfile(id))}
                      >
                        {/* [C7] The slug comes from the ID, the one place it is
                            authoritative; stripping a prefix off the display
                            label breaks the moment that label is reworded. */}
                        {`Start from curated ${id.slice(id.indexOf('/') + 1)}`}
                      </button>
                    );
                  })}
                  <button
                    type="button"
                    className={styles.button}
                    disabled={startGateBlocked}
                    title={startDisabledReason !== '' ? startDisabledReason : undefined}
                    onClick={() => void bootstrapFrom(startBlank)}
                  >
                    Start blank
                  </button>
                </div>
                {profileList.kind === 'unavailable' ? (
                  <p className={styles.emptyNote}>{profileList.message}</p>
                ) : profileList.kind === 'unloaded' ? (
                  <p className={styles.emptyNote}>Loading profiles…</p>
                ) : null}
                {curatedDescriptions.map(([slug, description]) => (
                  <p key={slug} className={styles.emptyNote}>
                    <b>{`Curated ${slug}`}</b> {description}
                  </p>
                ))}
              </section>
            ) : (
              <ModelDiscoveryContext.Provider value={discovery}>
                <ConfigurationCards value={capabilityContextValue} inert={listingPrompt}>
                  <GolemModelCard
                    // A document move re-derives the picker; a lock only hides
                    // it (it is unmounted while the surface is not editable).
                    key={`golem-${draftEpoch}:${projection.revision ?? ''}`}
                    routes={body.routes}
                    models={body.models}
                    providers={routableProviders}
                    draft={draft}
                    changes={projected.changes}
                    editable={canEdit}
                    lockReason={documentLocked ? GOLEM_READ_ONLY : ''}
                    open={golemOpen}
                    request={pickerRequest === consumedRequest ? undefined : pickerRequest}
                    onToggle={() => {
                      if (golemOpen) useGolemStore.setState({ pickerRequest: undefined });
                      setGolemOpen(!golemOpen);
                    }}
                    onClose={closePicker}
                    applies={golemApplies}
                    applying={golemApplyPending || sending}
                    outcome={golemOutcome ? outcomeBlock : undefined}
                    onStage={stage}
                    onUnstagedChange={noteUnstaged}
                    onUse={() => {
                      setConsumedRequest(pickerRequest);
                      setGolemApplyPending(true);
                      return !!pickerRequest;
                    }}
                    onNotListed={(name) => requestEditor(`route:${GOLEM_USE_CASE}`, name)}
                    stageBlocked={
                      unstagedEditors.has(routeRowKey(GOLEM_USE_CASE))
                        ? GOLEM_BLOCKED_BY_SHARED
                        : ''
                    }
                  />
                  <ProvidersCard
                    // Remount when the surface locks and on every document the open
                    // editors could be diffing against. An editor derives its fields
                    // once but stages against the live projection, so keeping it
                    // mounted across a reload could re-stage stale values.
                    key={`providers-${draftEpoch}:${projection.revision ?? ''}:${cardLocked}`}
                    providers={body.providers}
                    unavailableKeyProviders={unavailableKeyProviders}
                    usedProviders={usedProviders}
                    usage={usage}
                    changes={draft.changes}
                    rows={projected.providerRows}
                    diagnostics={diagnostics}
                    stagedProviders={stagedProviders}
                    vault={vault}
                    editable={canEdit}
                    sourceOrigin={projection.sourceOrigin}
                    credentialStore={projection.credentialStore}
                    onRefreshModels={
                      preview === null && projection.revision !== undefined
                        ? refreshModels
                        : undefined
                    }
                    pendingProviders={pendingProviders}
                    memoryOnly={projection.capabilityStore === 'memory-only'}
                    listingProvider={listingProvider}
                    onRetryCredentials={retryCredentials}
                    busy={busy}
                    // Retry's result takes the outcome's notice line, so it also waits
                    // out a drop review or conflict panel, as Check destinations does.
                    locked={locked || outcome.drops !== null || outcome.conflict !== null}
                    focusRequest={focusRequest}
                    onStage={stage}
                    onUnstagedChange={noteUnstaged}
                  />
                  <RoutingCard
                    // Same remount rule as the providers card: an open route editor
                    // must not survive a lock or read stale values back as a choice.
                    key={`routing-${draftEpoch}:${projection.revision ?? ''}:${cardLocked}`}
                    routes={body.routes}
                    models={body.models}
                    providers={routableProviders}
                    draft={draft}
                    // The COALESCED changes, never `draft.changes`: a row and a
                    // reopened editor must show the selector-wide truth Apply sends
                    // (§3.3), which is rebuilt from each group's last authority.
                    changes={projected.changes}
                    rows={projected.routeRows}
                    roleRows={projected.roleRows}
                    selectorUseCases={projected.selectorUseCases}
                    routeReach={projected.routeReach}
                    reachGroups={projected.reachGroups}
                    diagnostics={diagnostics}
                    editable={canEdit}
                    focusRequest={focusRequest}
                    onStage={stage}
                    onUnstagedChange={noteUnstaged}
                    open={sharedOpen}
                    onToggle={() => setSharedOpen((current) => !current)}
                    lockReason={documentLocked ? SHARED_READ_ONLY : ''}
                    agentStageBlocked={
                      unstagedEditors.has(GOLEM_ROW_KEY) ? SHARED_BLOCKED_BY_GOLEM : ''
                    }
                  />
                </ConfigurationCards>
              </ModelDiscoveryContext.Provider>
            )}

            {/*
             * The result of the last write, rendered where the control that
             * caused it lives: here, under the cards, for the page's Apply;
             * in the picker for Use model (#490).
             */}
            {!golemOutcome && outcomeBlock}

            {isDraftDirty(draft) && !recovery && (
              <ApplyBar
                source={draft.source}
                changes={projected.changes}
                reach={projected.reachGroups}
                count={changeCount}
                blocked={blocked}
                locked={locked}
                busy={busy}
                listing={applyingListings}
                discardLocked={
                  checkingModel ||
                  inFlight ||
                  sourceLoading ||
                  sending ||
                  recovery ||
                  listingProvider !== null
                }
                onApply={() => apply('page')}
                onDiscard={() => void discard()}
                onOpenChange={(changeId) => requestEditor(changeId)}
                onOpenSource={() => setSourceOpen((current) => !current)}
              />
            )}
          </div>
        )}
      </div>

      {/* Outside the pane: a top-layer dialog is still not rendered while an
          ancestor is hidden, and this pane hides behind another editor tab,
          with the Files column, or when another window asks for a surface. */}
      {prompt !== null &&
        createPortal(
          <ConfirmDialog prompt={prompt} onAnswer={answer} fallbackFocus={headingRef} />,
          document.body
        )}
    </div>
  );
}

/**
 * `expires in m:ss`, ticking once a second while the prompt stands; `lapsed()` still decides
 * behaviour. [C13] aria-hidden: the prompt's own static sr-only sentence announces the expiry
 * once. [#591] Rendered beside the prompt's alert region, never inside it.
 */
function Countdown({ expiresAt }: { expiresAt: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const remaining = Math.max(0, Math.round((expiresAt - now) / 1000));
  return (
    <span className={styles.grantTtl} aria-hidden="true">
      {remaining === 0
        ? 'expired'
        : `expires in ${Math.floor(remaining / 60)}:${String(remaining % 60).padStart(2, '0')}`}
    </span>
  );
}

function isFocusTargetAvailable(element: HTMLElement): boolean {
  if (element === document.body || element === document.documentElement) return false;
  if (element.hasAttribute('disabled')) return false;
  for (let node: HTMLElement | null = element; node; node = node.parentElement) {
    if (node.hidden || node.hasAttribute('inert') || getComputedStyle(node).display === 'none') {
      return false;
    }
  }
  return true;
}

/**
 * The §4.6a confirmation: a native modal dialog, initially focused on the
 * non-destructive choice, cancelled by Escape, restoring focus to whatever
 * opened it. The same pattern the merge surface uses, for the same reason.
 */
function ConfirmDialog({
  prompt,
  onAnswer,
  fallbackFocus,
}: {
  prompt: Prompt;
  onAnswer: (ok: boolean) => void;
  fallbackFocus?: RefObject<HTMLElement | null>;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const keepRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const invokerRef = useRef<HTMLElement | null>(null);
  // The shell sets the workspace accent on its own root. This dialog is
  // rendered outside it and would fall back to the default accent.
  const accent = useActiveAccent();

  useEffect(() => {
    const dialog = dialogRef.current;
    // Already open: StrictMode is replaying this effect, and the control with
    // focus is now this dialog's own button, not the invoker.
    if (!dialog || dialog.open) return;
    const active = document.activeElement;
    invokerRef.current = active instanceof HTMLElement ? active : null;
    dialog.showModal();
    keepRef.current?.focus();
  }, []);

  // §4.7: focus returns to the control that opened this, on both answers. A
  // control the answer itself removes (the tab's close button) is simply gone
  // by then, and the pane that removed it owns focus from there.
  const settleWith = (ok: boolean) => {
    // Everything outside a modal dialog is inert until it closes, so the
    // invoker cannot take focus while the dialog is open.
    dialogRef.current?.close();
    const invoker = invokerRef.current;
    onAnswer(ok);
    if (invoker?.isConnected && isFocusTargetAvailable(invoker)) {
      invoker.focus();
      if (document.activeElement === invoker) return;
    }
    // Revealing a hidden configuration tab before a quit prompt hides the
    // previous surface's focused control; keep focus on this surface on cancel.
    if (!ok) {
      const fallback = fallbackFocus?.current;
      if (fallback?.isConnected && isFocusTargetAvailable(fallback)) fallback.focus();
    }
  };

  return (
    <dialog
      ref={dialogRef}
      className={styles.dialog}
      role="alertdialog"
      aria-modal="true"
      data-accent={accent}
      aria-labelledby="golem-config-confirm-title"
      aria-describedby="golem-config-confirm-body"
      onKeyDown={(event) => moveTwoButtonDialogFocus(event, keepRef.current, confirmRef.current)}
      onCancel={(event) => {
        event.preventDefault(); // Escape cancels the transition, not the draft
        settleWith(false);
      }}
    >
      <h2 id="golem-config-confirm-title" className={styles.dialogTitle}>
        {prompt.title}
      </h2>
      <p id="golem-config-confirm-body" className={styles.dialogBody}>
        {prompt.body}
      </p>
      <div className={styles.dialogActions}>
        <button
          ref={keepRef}
          type="button"
          className={`${styles.button} ${styles.quiet}`}
          onClick={() => settleWith(false)}
        >
          Keep editing
        </button>
        <button
          ref={confirmRef}
          type="button"
          className={`${styles.button} ${styles.primary}`}
          onClick={() => settleWith(true)}
        >
          {prompt.confirmLabel}
        </button>
      </div>
    </dialog>
  );
}
