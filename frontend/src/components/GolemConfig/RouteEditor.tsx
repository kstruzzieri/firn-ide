/**
 * Route row editor (#263 spec §4.3/§4.4/§4.5, mockup v9/v10).
 *
 * The strip expands into a native `fieldset`: on the left the provider select
 * and the filtered model picker, on the right the capabilities this use case
 * exposes and — only while `thinking` is among them — the think mode.
 *
 * Three disclosures separate this from a naive "pick a model" form, and all
 * three exist because a route edit is LOSSY in ways the row cannot show:
 *
 * - a role several use cases share is FORKED by the backend, so the siblings
 *   keep the model they have (§5.2b);
 * - a capability/think override is persisted per provider+model SELECTOR, so it
 *   governs every use case resolving to that selector (§4.5) — and if any of
 *   them is outside Firn's floor table, the change needs an explicit
 *   "requirements unknown" acknowledgement the backend re-derives and verifies;
 * - a real retarget drops the authored, model-specific ThinkTags/Slots, which
 *   the projection reports only as existence facts (§5.2b, plan amendment 13);
 *   a move to another provider or model also clears a hand-written price and
 *   quality context ceiling, which go-llm does without asking (#480).
 *
 * Three more block Done outright, because the backend would refuse the
 * request: a floor capability the checked set lacks (never ticked for the
 * user — an asserted cap is taken as truth), a Think mode a selector sibling
 * already sets differently, and a capability set a selector sibling already
 * fixes explicitly (both go-llm's selectorPairConflict; #335).
 *
 * The affected and governed sets are NEVER re-derived here: the candidate
 * change is projected through `projectDraft`, the same reducer whose
 * normalization Apply sends, so the disclosures and the request cannot
 * disagree. The backend re-derives both sets independently and refuses an
 * omission or an extra. The reach sentence reads the reach the row markers
 * read, measured from the rest of the draft, so it names what Done changes.
 */

import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useLiveAnnouncement } from '../../hooks/useLiveAnnouncement';
import {
  CAPABILITY_NAMES,
  compareString,
  isIdentifier,
  MAX_MODEL_DESCRIPTION_BYTES,
  THINK_MODES,
  type CapabilityFacts,
  type CapabilityName,
  type ModelPickerRequest,
  type ModelProjection,
  type ProviderProjection,
  type ThinkMode,
} from '../../types/golem';
import {
  affectedUseCases,
  narrowingFor,
  changeStableID,
  exposureAfter,
  answersOf,
  answersAfter,
  roleUsers,
  TYPE_DERIVED_CAPABILITIES,
  draftProbe,
  factsAfterDraft,
  keptForPick,
  requestFactsFrom,
  type CapabilityAnswers,
  withoutAssertions,
  floorShortfalls,
  providerMove,
  routeFactsOf,
  governedUseCasesOf,
  isFallbackTarget,
  isRoleNote,
  routedOnto,
  leavingRoutes,
  modelFactsOf,
  overridesSelector,
  probeRouteChange,
  editReachFor,
  effectiveRoutes,
  retargetOf,
  sameCaps,
  sameModelFacts,
  selectorAuthority,
  shortfallLine,
  stagedRoutes,
  unionFloor,
  USE_CASE_FLOORS,
  withReach,
  type Change,
  type Draft,
  type DraftBaseProjection,
  type DropField,
  type FloorShortfall,
  type Narrowing,
  type ModelFacts,
  type RouteChange,
} from '../../types/golemConfig';
import { listUseCases } from '../../utils/listUseCases';
import { formatSettingsDiagnostic } from '../../utils/settingsDiagnostics';
import { AbilityChips } from './AbilityChips';
import { AccessLine, CapabilityDetails } from './CapabilityDetails';
import { golemSummary } from './golemModel';
import styles from './GolemConfig.module.css';
import { RolePicker } from './RolePicker';
import { projectedRoleModels } from './routingRows';
import { ModelBand } from './ModelBand';
import { canonicalCaps, selectorKey } from './modelRows';
import { useModelDiscovery } from './modelDiscovery';
import {
  abilitiesLine,
  declaredWindow,
  effectiveThink,
  THINK_LABEL,
  editReachOf,
  pendingOf,
  generateRoleName,
  fallbackPreview,
  roleReason,
  usedByOf,
  WINDOW_IN_FILE,
  WINDOW_UNSET,
  type EditReach,
  type ManualModel,
  type Seed,
} from './routeEdit';

// Select authored facts by role, and role-free choices by their exact selector.
// A selector key includes a NUL separator which cannot occur in a role.
const modelID = (model: ModelProjection) => model.role || selectorKey(model);

/** The one copy vocabulary, shared with the diagnostics the backend returns. */
const copy = (code: Parameters<typeof formatSettingsDiagnostic>[0]): string =>
  formatSettingsDiagnostic(code, '', '').text;

const MODEL_INVALID = copy('model_invalid');
const INELIGIBLE = copy('eligibility_ineligible');
const UNVERIFIED = copy('eligibility_unknown');
/** [#506] The Context window field holds text that is no window. */
const WINDOW_INVALID =
  'Enter the context window as a whole number of tokens, from 1 to 2,147,483,647, or leave it blank.';
/** [W5-1] What an all-unticked checklist would actually persist. */
const EMPTY_EXPOSURE =
  "Mark at least one capability before staging this route; an empty set falls back to the model type's defaults, not to nothing.";

/** Transport order, the order the backend's drop set is compared in. */
const DROP_ORDER: readonly DropField[] = ['slots', 'think_tags'];

/**
 * The verb that agrees with a `listUseCases` list: "chat also uses" but "chat
 * and completion also use". Getting this wrong is the kind of thing that makes
 * a careful notice read as machine output.
 */
const agrees = (useCases: readonly string[], singular: string, plural: string): string =>
  useCases.length === 1 ? singular : plural;

const routeNames = (names: readonly string[], Tag: 'code' | 'strong' = 'code'): ReactNode =>
  names.map((name, index) => (
    <Fragment key={name}>
      {index === 0 ? '' : index === names.length - 1 ? ' and ' : ', '}
      <Tag>{name}</Tag>
    </Fragment>
  ));

const boldList = (names: readonly string[]): ReactNode => routeNames(names, 'strong');

/**
 * [#350][#337] What the change takes from each route the acknowledgement
 * names — "This change moves summarize to gpt-5-mini and takes stream from
 * completion and chat." — routes the change narrows the same way grouped
 * under one clause. Said apart from why Firn asks, which is that it has no
 * requirements on record for them.
 */
const narrowingSentence = (
  useCases: readonly string[],
  narrowed: ReadonlyMap<string, Narrowing>
): ReactNode => {
  const groups = new Map<string, { narrowing: Narrowing; names: string[] }>();
  for (const useCase of useCases) {
    const narrowing = narrowed.get(useCase);
    if (narrowing === undefined) continue;
    const key = JSON.stringify([narrowing.movesTo ?? '', narrowing.loses, narrowing.thinkCleared]);
    const group = groups.get(key) ?? { narrowing, names: [] };
    group.names.push(useCase);
    groups.set(key, group);
  }
  const clauses: ReactNode[] = [];
  for (const { narrowing, names } of groups.values()) {
    if (narrowing.movesTo !== undefined)
      clauses.push(
        <>
          moves {boldList(names)} to {narrowing.movesTo}
        </>
      );
    if (narrowing.loses.length > 0)
      clauses.push(
        <>
          takes {narrowing.loses.join(', ')} from {boldList(names)}
        </>
      );
    if (narrowing.thinkCleared) clauses.push(<>clears Think for {boldList(names)}</>);
  }
  if (clauses.length === 0) return null;
  return (
    <>
      This change{' '}
      {clauses.map((clause, index) => (
        <Fragment key={index}>
          {index === 0 ? '' : index === clauses.length - 1 ? ' and ' : ', '}
          {clause}
        </Fragment>
      ))}
      .
    </>
  );
};

/**
 * [#307][#349] Who else the chosen model's values reach, by how: "agent also
 * uses gpt-5, planning falls back to it, and it is defined as judge". The
 * model is named where it first appears, "it" after; a fallback is never
 * "uses"; "also" is said once.
 */
const reachClauses = (reach: EditReach): ReactNode => {
  const clauses: { kind: string; text: ReactNode }[] = [];
  const subject = (): ReactNode => (clauses.length === 0 ? <strong>{reach.model}</strong> : 'it');
  if (reach.uses.length > 0)
    clauses.push({
      kind: 'uses',
      text: (
        <>
          {boldList(reach.uses)} also {agrees(reach.uses, 'uses', 'use')} {subject()}
        </>
      ),
    });
  if (reach.fallsBack.length > 0)
    clauses.push({
      kind: 'fallsBack',
      text: (
        <>
          {boldList(reach.fallsBack)} {agrees(reach.fallsBack, 'falls', 'fall')} back to {subject()}
        </>
      ),
    });
  if (reach.definedAs.length > 0)
    clauses.push({
      kind: 'definedAs',
      text: (
        <>
          {subject()} is {clauses.length === 0 ? 'also ' : ''}defined as {boldList(reach.definedAs)}
        </>
      ),
    });
  return clauses.map(({ kind, text }, index) => (
    <Fragment key={kind}>
      {index === 0 ? '' : index === clauses.length - 1 ? ', and ' : ', '}
      {text}
    </Fragment>
  ));
};

/**
 * Amendment 13's opening for hand-set facts the current model carries, ended by
 * `tail` with the pronoun for them ('it' or 'them'); '' for none.
 */
const handSetNotice = (
  names: readonly string[],
  tail: (pronoun: 'it' | 'them') => string
): string =>
  names.length === 0
    ? ''
    : `The current model has ${names.join(' and ')} set up by hand. ${tail(names.length === 1 ? 'it' : 'them')}`;

/**
 * Amendment 13 copy, one clause per hidden fact the current model carries.
 * Reading order is the amendment's; the drop SET stays in transport order
 * (`slots` before `think_tags`), which is what the backend compares against.
 */
const dropNotice = (thinkTags: boolean, slots: boolean): string =>
  handSetNotice(
    [...(thinkTags ? ['custom think tags'] : []), ...(slots ? ['slot configuration'] : [])],
    (pronoun) => `Changing the model removes ${pronoun}.`
  );

export interface RouteEditorProps {
  /** DOM id root; also the `aria-controls` target of the disclosure button. */
  id: string;
  useCase: string;
  /** The applied route's role, or null while this use case is unbound. */
  role: string | null;
  /** The model that role resolves to, or null. */
  current: ModelProjection | null;
  providers: readonly ProviderProjection[];
  models: readonly ModelProjection[];
  /** Routes + models the draft is layered on, for the candidate projection. */
  base: DraftBaseProjection;
  draft: Draft;
  /**
   * The change already staged on this route identity, if any — as COALESCED:
   * its selector-scoped members are the group authority's.
   */
  staged?: Change;
  /**
   * [W4-3] A defined model the Assign list chose: the editor opens with it
   * selected, as an unstaged edit over the row's real baseline. Read once, at mount.
   */
  preselect?: ModelProjection;
  rowKey: string;
  /** `keep` accepts retained changes in place, clearing their Needs review. */
  onStage: (changes: Change[], drop: string[], keep?: Change[]) => void;
  onClose: (reason?: 'staged') => void;
  onUnstagedChange: (rowKey: string, unstaged: boolean) => void;
  /**
   * #284: called exactly once per successful Done staging with the finished
   * announcement. The OWNER announces, closes this editor, and restores
   * focus — the editor cannot, because it unmounts with the message.
   */
  onStaged: (announcement: string) => void;
  /** [#490] A name for the band's filter, from the Golem model picker's pointer. */
  queryRequest?: { query: string; nonce: number };
  /** #490: render as the Golem model picker (design 5.1). */
  golem?: GolemPicker;
  /**
   * [#490] Why Done may not stage now: the route's other editor holds
   * unfinished input that staging here would replace. '' when it may.
   */
  stageBlocked?: string;
}

/**
 * The Golem model picker is this editor for `agent` with the shared-role
 * question and every route-editing control removed: the band over every
 * provider, a summary and Details in the strip, and the edit-impact message
 * in place of the Pending line. It stages through the same candidate, gates
 * and `onStage` as the route editor; nothing here writes.
 */
export interface GolemPicker {
  request?: ModelPickerRequest;
  /**
   * True when nothing else is staged on the page: the action reads Use model,
   * and the owner applies the staged change at once. Otherwise it reads Done.
   */
  applies: boolean;
  /** The pointer's action for a typed name the picker does not list. */
  onNotListed: (name: string) => void;
}

/** What the draft gives a selection, each part changed for every route on the model at once. */
interface DraftValues {
  exposed: CapabilityName[];
  think: ThinkMode;
  /** What a hand-declared model declares; empty for a listed one, whose card answers. */
  declared: CapabilityName[];
}

/** What a staged change declares by hand; a model cannot expose what it does not declare. */
const declaredBy = (change: RouteChange): CapabilityName[] =>
  canonicalCaps([...change.capabilityFacts.caps, ...change.exposedCaps]);

/** `mine`, with every capability that still reads as in `from` taken from `to` instead. */
const followCaps = (
  mine: readonly CapabilityName[],
  from: readonly CapabilityName[],
  to: readonly CapabilityName[]
): CapabilityName[] =>
  CAPABILITY_NAMES.filter((cap) =>
    (mine.includes(cap) === from.includes(cap) ? to : mine).includes(cap)
  );

/** The `factsKey` of a hand-declared model: its declared set, canonical. */
const declarationKey = (caps: readonly CapabilityName[]): string => `manual\u0000${caps.join(',')}`;

/**
 * Reopening shows what is waiting for Apply, not the applied document
 * underneath it. A staged change whose facts match a defined model reads back
 * as that model, its exposure as staged (an assertion rides on the change,
 * #459); anything else was declared by hand and reads back as a manual
 * declaration, because there is no other lossless way to restore it.
 */
/**
 * [#459] What a hand-declared model answers in the request. Asserted, the
 * checked set is the user's statement over the full vocabulary (§4.4).
 * Unasserted (the ticks equal what its type derives), it writes no list: the
 * ticks stand as yes with nothing else known, so the page judges the
 * declaration as declared, while Apply, which reads go-llm's evidence for the
 * model (its catalog, a saved check, the type), decides; the page cannot see
 * the catalog, and judging by the type alone would block a model it knows.
 * Reopened, the ticks come back from these facts.
 */
function manualFacts(
  manual: ManualModel,
  assertion: readonly CapabilityName[] | undefined
): CapabilityFacts {
  const ticks = canonicalCaps(manual.caps);
  return assertion !== undefined
    ? { caps: ticks, knownCaps: [...CAPABILITY_NAMES] }
    : { caps: ticks, knownCaps: [...ticks] };
}

function seedFrom(
  staged: Change | undefined,
  current: ModelProjection | null,
  models: readonly ModelProjection[],
  authority: RouteChange | undefined,
  held?: readonly CapabilityName[]
): Seed {
  // [W4-7] The exposure seeds EXACTLY from what is staged or applied. A floor
  // cap the model lacks is never added here: go-llm takes an asserted cap as
  // truth, so only the user's own tick may assert one.
  if (staged?.kind === 'route') {
    const facts = staged.modelFacts;
    const listed =
      models.find((model) => model.role === staged.role) ??
      models.find((model) => sameModelFacts(model, facts)) ??
      null;
    // [#459] The card is the projection's own: its evidence is live and its
    // facts (context window, parameters, dimensions) are kept. What the user
    // stated by hand rides on the change as its assertion, and the exposure
    // reopens as staged.
    const defined = listed;
    return {
      provider: facts.provider,
      defined,
      manual:
        defined === null
          ? {
              model: facts.model,
              type: facts.type,
              caps: canonicalCaps(staged.capabilityFacts.caps),
              // [#506] Reopening shows the window the change carries.
              ...(facts.contextWindow === undefined
                ? {}
                : { contextWindow: facts.contextWindow.toLocaleString('en-US') }),
            }
          : null,
      exposed: canonicalCaps(staged.exposedCaps),
      think: staged.thinkMode,
      ackUnknown: staged.confirmUnknown,
      ackDrops: staged.confirmDrops !== undefined,
    };
  }
  if (current !== null) {
    // [W5-5] Another route already staged onto this selector: coalescing will
    // hand the group whatever Done stages here, so open on the group's own
    // exposure and Think — a Done that touches neither keeps them for the
    // group. For a row a JOIN governs, that Done is itself a change to the
    // row's own Think, and the footer names it (see `heldSeed`). [#512] The
    // route's own model opens on what its role `held` exposes after the rest
    // of the draft (`exposureAfter`): a join Apply sends without a list
    // leaves it as it is.
    return {
      provider: current.provider,
      defined: current,
      manual: null,
      exposed: canonicalCaps(held ?? authority?.exposedCaps ?? current.exposedCapabilities),
      think: authority?.thinkMode ?? current.thinkMode,
      ackUnknown: false,
      ackDrops: false,
    };
  }
  return {
    provider: '',
    defined: null,
    manual: null,
    exposed: [],
    think: '',
    ackUnknown: false,
    ackDrops: false,
  };
}

/**
 * What the ROW holds — the baseline the footer compares against. Its own
 * staged route, as coalesced; a staged unassignment holds nothing; otherwise
 * the applied model with the exposure its role holds after the rest of the
 * draft (`exposureAfter`, as the row shows it, #512), and the group's Think
 * only when the group OVERRIDES the selector — a join writes no Think onto a
 * neighbour, and RoutingCard reads the row the same way. The editor still
 * OPENS on the group's Think ([W5-5], `seedFrom`), so a Done from here that
 * carries a join's Think is a change the summary names rather than a clean
 * footer that hides it.
 */
function heldSeed(
  staged: Change | undefined,
  current: ModelProjection | null,
  models: readonly ModelProjection[],
  base: DraftBaseProjection,
  others: readonly Change[]
): Seed {
  if (staged?.kind === 'route-unassign') return seedFrom(undefined, null, models, undefined);
  const authority = selectorAuthority(current, others);
  const seed = seedFrom(
    staged,
    current,
    models,
    authority,
    current === null ? undefined : exposureAfter(base, others, current)
  );
  if (staged?.kind === 'route' || current === null) return seed;
  const overrides = overridesSelector(base, others, {
    provider: current.provider,
    model: current.modelName,
  });
  return overrides ? seed : { ...seed, think: current.thinkMode };
}

export function RouteEditor({
  id,
  useCase,
  role,
  current,
  providers,
  models: authored,
  base,
  draft,
  staged,
  preselect,
  rowKey,
  onStage,
  onClose,
  onUnstagedChange,
  onStaged,
  queryRequest,
  golem,
  stageBlocked = '',
}: RouteEditorProps) {
  const discovery = useModelDiscovery();
  const models = useMemo(
    () => (discovery?.choices.length ? [...authored, ...discovery.choices] : authored),
    [authored, discovery?.choices]
  );
  /** Siblings the backend forks away from, rather than changing under them. */
  const sharedRole = (current?.routedUseCases ?? []).filter((other) => other !== useCase);
  /**
   * The draft minus this route's own staging: Done replaces that identity
   * (`stageChange`), so nothing below may read it as a sibling.
   */
  const others = draft.changes.filter(
    (change) => !(change.kind === 'route' && change.useCase === useCase)
  );
  /**
   * The routes ASSIGNED to this model beside the edited one, read from the
   * applied routes like "used by". The fork notice's "run on" and "keep" are
   * claims about assignment, so it never reads the fallback-inclusive
   * `sharedRole` (which stays the `len(routed[role]) > 1` half of the
   * backend's fork test for the Think pre-check): a route that only falls
   * back to the model keeps its chain either way — nothing on its row
   * changes; a change landing on its chain is what the reach sentence
   * reports. Only a sibling the rest of the draft leaves on the model keeps
   * it (`effectiveRoutes`): not one it routes elsewhere or unassigns, nor any
   * of them once it changes the shared role itself.
   */
  const routesAfter = effectiveRoutes(base, others);
  const assignedSiblings =
    current === null
      ? []
      : usedByOf(base.routes, [current.role]).filter((other) => {
          const after = routesAfter.get(other);
          return (
            other !== useCase &&
            after?.provider === current.provider &&
            after?.model === current.modelName
          );
        });
  const prior = staged?.kind === 'route' ? staged : undefined;
  const taken = new Set([
    ...authored.map((m) => m.role),
    ...others.flatMap((c) => (c.kind === 'route' && c.newRole ? [c.newRole] : [])),
  ]);
  /** The role this route's staged change starts from, else the applied one. */
  const openedRole =
    prior?.role ?? prior?.forkFrom ?? prior?.changeRole ?? (prior?.newRole ? null : role);
  const [chosen, setChosen] = useState(preselect?.role ?? openedRole);
  /** Whether the role was chosen here, even the one the editor opened on. */
  const [roleChosen, setRoleChosen] = useState(preselect !== undefined);
  const suggestedName = generateRoleName(useCase, taken);
  const [newName, setNewName] = useState(() => prior?.newRole ?? suggestedName);
  const [note, setNote] = useState(prior?.note ?? '');
  const [retargetScope, setRetargetScope] = useState<string>();
  const [expanded, setExpanded] = useState(false);
  const source = golem ? current : (authored.find((m) => m.role === chosen) ?? null);
  const users = source ? (roleUsers(base, others).get(source.role) ?? []) : [];
  const affectedRoutes = [useCase, ...users.filter((u) => u !== useCase)];
  /**
   * [#512] The route's own model arrives with what its role exposes after the
   * draft (`exposureAfter`), as the editor opens on it and the band judges its
   * card (`cardProbe`): a join Apply sends without a list leaves it as it is.
   * The route's own staging counts while it stays on this model (a re-pick
   * restores it), never once it moves elsewhere (a re-pick returns).
   */
  const keptFor = useCallback(
    (target: ModelProjection): Change[] => keptForPick(draft.changes, useCase, target),
    [draft, useCase]
  );
  const ownHeld = useMemo(
    () =>
      current === null ? undefined : canonicalCaps(exposureAfter(base, keptFor(current), current)),
    [current, base, keptFor]
  );
  const seed = useMemo(
    () =>
      seedFrom(
        preselect === undefined ? staged : undefined,
        preselect ?? current,
        models,
        selectorAuthority(preselect ?? current, draft.changes),
        // [#459] What the model holds on the draft the pick joins, as a pick in
        // the picker seeds it: a preselected model (Assign) included, so a
        // departed owner's list is never asserted by an untouched Done.
        preselect === undefined
          ? ownHeld
          : canonicalCaps(exposureAfter(base, keptFor(preselect), preselect))
      ),
    // Derived once, at mount: the row remounts when the document moves.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    []
  );

  const [provider, setProvider] = useState(seed.provider);
  /** #490: the picker's provider select is a list filter that starts on All providers. */
  const [listProvider, setListProvider] = useState('');
  // Until the user toggles Details, a settings link expands only the
  // refused model. Its replacement may already be the current route.
  const [detailsOverride, setDetailsOverride] = useState<boolean>();
  const [seenRequest, setSeenRequest] = useState<ModelPickerRequest>();
  if (golem?.request && golem.request !== seenRequest) {
    setSeenRequest(golem.request);
    setListProvider('');
    setDetailsOverride(undefined);
  }
  // A credential retry refreshes evidence without changing the document
  // revision. Keep the selection by role so the open editor and its baseline
  // both read the new answers without resetting any edits.
  const [selectedID, setSelectedID] = useState(seed.defined ? modelID(seed.defined) : undefined);
  const liveModel = (identity: string | undefined): ModelProjection | null =>
    identity === undefined ? null : (models.find((model) => modelID(model) === identity) ?? null);
  const defined = liveModel(selectedID);
  // Invalidate a disappearing selection immediately, even if its name later
  // comes back on a different credential. Do not reset an authored edit.
  const [seenEpoch, setSeenEpoch] = useState(discovery?.epoch);
  const rebound = seenEpoch !== discovery?.epoch;
  if (rebound) setSeenEpoch(discovery?.epoch);
  if (selectedID !== undefined && (defined === null || (rebound && !defined.role))) {
    const original = seed.defined?.role ? seed.defined : current;
    setSelectedID(original && liveModel(original.role) ? original.role : undefined);
    setProvider(original?.provider ?? '');
  }
  const [manual, setManual] = useState<ManualModel | null>(seed.manual);
  /** The declared name as last completed: one still being typed may be a prefix of a staged one. */
  const [completedName, setCompletedName] = useState(seed.manual?.model ?? null);
  const [exposed, setExposed] = useState<CapabilityName[]>(seed.exposed);
  /** The Think chosen here, while it is not the one the draft gives anyway. */
  const [thinkEdit, setThinkEdit] = useState<ThinkMode>();
  const [ackUnknown, setAckUnknown] = useState(seed.ackUnknown);
  /**
   * [#350] What the acknowledgement was given for: the question on screen
   * when it was ticked, or the record the staged change carries. It covers
   * nothing a later staging adds to the question; a staged change with no
   * record covers whatever is asked.
   */
  const stagedAckFor = staged?.kind === 'route' ? staged.confirmUnknownUseCases : undefined;
  const [ackedFor, setAckedFor] = useState<readonly string[] | undefined>(stagedAckFor);
  // What the staged acknowledgement covered when the editor opened, captured
  // with `baseline`'s flag: a question that grows while the editor is open is
  // one the row does not hold an answer to, so renewing it stays a change.
  const [baselineAckFor] = useState<readonly string[] | undefined>(stagedAckFor);
  const [ackDrops, setAckDrops] = useState(seed.ackDrops);
  // A fresh request for every Done press, including an identical refusal.
  // Keep the visible message and keyboard focus stable while the alert clears.
  const [refusal, setRefusal] = useReducer(
    (_previous: { text: string }, text: string) => ({ text }),
    { text: '' }
  );
  const liveRefusal = useLiveAnnouncement(refusal);

  // The facts the picker currently yields. `null` means "not choosable yet";
  // submit() names which half is missing.
  // [#506] A blank window is omitted, never zero; text that is no window stages
  // nothing either, and submit() refuses it by name.
  const manualWindow = manual === null ? undefined : declaredWindow(manual.contextWindow);
  const facts: ModelFacts | null =
    provider === ''
      ? null
      : manual !== null
        ? manual.model === '' || manual.type === ''
          ? null
          : {
              provider,
              model: manual.model,
              type: manual.type,
              ...(typeof manualWindow === 'number' ? { contextWindow: manualWindow } : {}),
            }
        : defined === null
          ? null
          : modelFactsOf(defined);

  /**
   * What arrives checked for a selection. §4.5's "declared caps arrive checked"
   * governs a selector Firn has never persisted an exposure for — a manual
   * declaration. A DEFINED model's `exposedCapabilities` already IS that
   * answer: the projection reports the selector override when one exists and
   * the declared set when it does not. Reading it here keeps all three seeding
   * paths (staged, applied, freshly chosen) on one notion of "offered", so
   * retargeting onto a model whose selector another use case narrowed cannot
   * silently re-widen that sibling's persisted contract through
   * `SetRoleOverrides`. A route another use case already STAGED onto the
   * selector comes first [W5-5]: coalescing makes its exposure this one's.
   * Nothing is added to it (see `seedFrom`).
   */
  const authority = selectorAuthority(defined, draft.changes);
  const offeredCaps =
    // [#459] What the model holds after the draft (`keptFor`: this route's
    // own staging counts while it targets the model, so a re-pick restores
    // it, as Think is restored from `authority`): a selector's staged
    // assertion where Apply writes it, else its own exposure as the draft
    // leaves it.
    defined === null ? [] : canonicalCaps(exposureAfter(base, keptFor(defined), defined));
  /** The routes staged onto the name declared by hand, once it is complete. */
  const declaredAuthority =
    manual !== null && manual.model === completedName
      ? selectorAuthority({ provider, modelName: manual.model }, draft.changes)
      : undefined;
  /**
   * The route's staged change while the editor is still on its role and model:
   * coalesced, so its exposure and Think are what the row shows. Choosing a
   * role leaves it, for that role's own values. A binding states no values.
   */
  const ownStaging =
    prior !== undefined &&
    prior.role === undefined &&
    !roleChosen &&
    defined !== null &&
    sameModelFacts(defined, prior.modelFacts)
      ? prior
      : undefined;
  /** A role chosen for the route, as the rest of the draft leaves it. */
  const chosenRole =
    golem === undefined &&
    defined !== null &&
    chosen === defined.role &&
    (roleChosen || chosen !== role)
      ? heldSeed(undefined, defined, models, base, others)
      : undefined;
  /**
   * The values the draft, as it stands, gives the selection; undefined for a
   * declaration no route has staged, which is the user's own.
   */
  const staging = ownStaging ?? declaredAuthority;
  const live: DraftValues | undefined =
    staging !== undefined
      ? {
          exposed: canonicalCaps(staging.exposedCaps),
          think: staging.thinkMode,
          declared: manual === null ? [] : declaredBy(staging),
        }
      : manual !== null
        ? undefined
        : chosenRole !== undefined
          ? {
              exposed: canonicalCaps(chosenRole.exposed),
              // Taken as it is, the role reads its own Think: binding to it
              // writes none. Edited, it is written for every route on the
              // model, and starts from the Think staged for them.
              think: sameCaps(exposed, chosenRole.exposed)
                ? chosenRole.think
                : (selectorAuthority(defined, others)?.thinkMode ?? chosenRole.think),
              declared: [],
            }
          : {
              exposed: offeredCaps,
              think: authority?.thinkMode ?? defined?.thinkMode ?? '',
              declared: [],
            };

  // Choosing a different model re-seeds the checklist from ITS exposure. A
  // declaration seeds itself in onManual. (Render-phase state adjustment: the
  // React "derive state from props" pattern.)
  const factsKey =
    manual !== null
      ? declarationKey(manual.caps)
      : // [#459] The card's type too: two cards of one model differ by type,
        // and each seeds what its own role holds.
        `defined\u0000${provider}\u0000${defined?.modelName ?? ''}\u0000${defined?.type ?? ''}`;
  const [seenKey, setSeenKey] = useState(factsKey);
  /**
   * [#311] What the selected model ARRIVED with — the exposure the checklist
   * was seeded from, captured at each seeding (the mount seed, a change of
   * model, a hand declaration adopting a staged selector, the draft moving
   * under the editor) rather than re-read from `offeredCaps`, which for a
   * hand-declared model is its declared set. It decides whether an
   * unticked capability is a removal, and whether an unticked `thinking`
   * takes a Think with it. The row's baseline cannot: picking the applied
   * model back over a staged change that exposed `thinking` on another model
   * removes nothing.
   */
  const [arrivalExposed, setArrivalExposed] = useState<CapabilityName[]>(() =>
    canonicalCaps(seed.exposed)
  );
  /**
   * [#459] The values last taken from the draft. A capability that differs from
   * them is the user's own edit; the rest follows the draft (below). One the
   * draft has come to hold as well is no edit any more: Pending does not name
   * it, and it follows from there. The Think chosen here is kept apart
   * (`thinkEdit`).
   */
  const [drawn, setDrawn] = useState<DraftValues>(() => ({
    exposed: canonicalCaps(seed.exposed),
    think: seed.think,
    declared: canonicalCaps(seed.manual?.caps ?? []),
  }));
  const givenThink = live?.think ?? drawn.think;
  const think = thinkEdit ?? givenThink;
  if (factsKey !== seenKey) {
    setSeenKey(factsKey);
    setExposed(offeredCaps);
    setArrivalExposed(offeredCaps);
    setThinkEdit(undefined);
    if (live !== undefined) setDrawn(live);
    setAckDrops(false);
    setAckUnknown(false);
  } else if (
    live !== undefined &&
    (!sameCaps(live.exposed, drawn.exposed) ||
      live.think !== drawn.think ||
      !sameCaps(live.declared, drawn.declared))
  ) {
    // [#459][#490] The draft moved under the editor: an owner left with its
    // list, a sibling staged an override. Done stages the checklist and Think
    // whole and last, for every route on the model, so each capability the
    // user has not changed here takes the draft's value, as an unchosen Think
    // does, and only the user's own edits stand. When the draft takes
    // `thinking` away the Think has no control, so it is no edit then either;
    // unticked here, it waits to be ticked again. (Render-phase adjustment.)
    let followed = followCaps(exposed, drawn.exposed, live.exposed);
    if (manual !== null) {
      // What the user exposes here stays declared though the sibling declares
      // it no more; what the user stopped declaring is not exposed again.
      const caps = canonicalCaps([
        ...followCaps(manual.caps, drawn.declared, live.declared),
        ...followed.filter((cap) => !live.exposed.includes(cap)),
      ]);
      followed = followed.filter((cap) => caps.includes(cap));
      setManual({ ...manual, caps });
      setSeenKey(declarationKey(caps));
    }
    setExposed(followed);
    setArrivalExposed(live.exposed);
    if (drawn.exposed.includes('thinking') && !live.exposed.includes('thinking'))
      setThinkEdit(undefined);
    setDrawn(live);
  }
  // [W4-3] The baseline is what the ROW holds: a preselected model is an edit
  // waiting for Done, never a committed state, so it must read as unstaged. Its
  // values are read from the draft as it stands. Its model and acknowledgements
  // stay as the editor opened on them, like the selection and the ticks they
  // are compared with: only this route's own Done changes those.
  const [openedOn] = useState(() => heldSeed(staged, current, models, base, others));
  const holds = heldSeed(staged, current, models, base, others);
  const baseline: Seed = {
    ...openedOn,
    defined: openedOn.defined ? liveModel(modelID(openedOn.defined)) : null,
    manual: openedOn.manual && {
      ...openedOn.manual,
      caps: prior === undefined ? openedOn.manual.caps : declaredBy(prior),
    },
    exposed: holds.exposed,
    think: holds.think,
  };
  const arrival: Seed = {
    provider,
    defined,
    manual,
    exposed: arrivalExposed,
    think,
    ackUnknown,
    ackDrops,
  };

  /**
   * [#459] What the route asserts, the only thing that writes a list: the list
   * the selector's authority states, left as it was (coalescing makes this
   * change the group's, so it carries it); else a hand declaration's set when
   * it states more or less than its declared type derives (ticks that equal
   * the type add nothing a list would, and a list there would override every
   * role on the model, #512); else the checklist when the user moved it away
   * from what the model holds after the rest of the draft. Left at that, it
   * asserts nothing, so the model's evidence keeps deciding, and unticking
   * back withdraws an assertion.
   */
  const untouchedExposure =
    defined === null
      ? null
      : canonicalCaps(exposureAfter(base, withoutAssertions(others), defined));
  // A declaration's own staged list is judged against its type again instead.
  const stated =
    declaredAuthority?.useCase === useCase
      ? undefined
      : (declaredAuthority ?? authority)?.assertCapabilities;
  const assertion: CapabilityName[] | undefined =
    stated !== undefined && sameCaps(exposed, stated)
      ? [...stated]
      : manual !== null
        ? manual.type !== '' && sameCaps(exposed, TYPE_DERIVED_CAPABILITIES[manual.type])
          ? undefined
          : exposed
        : untouchedExposure !== null && !sameCaps(exposed, untouchedExposure)
          ? exposed
          : undefined;

  /**
   * A manual declaration is authoritative: `caps` is the checked set and
   * `knownCaps` the full vocabulary shown (§4.4). A defined model carries what
   * it answers on the draft with this pick staged as Apply will see it: the
   * pick joins its model's group as the authority, so whether it asserts
   * decides whether a list the rest of the draft takes away is gone.
   */
  const afterDraft =
    defined === null || facts === null
      ? null
      : factsAfterDraft(
          base,
          [
            ...others,
            {
              ...probeRouteChange(useCase, defined, others),
              modelFacts: facts,
              exposedCaps: exposed,
              assertCapabilities: assertion,
            },
          ],
          defined
        );
  const capabilityFacts: CapabilityFacts | null =
    manual !== null
      ? manualFacts(manual, assertion)
      : defined === null || facts === null
        ? null
        : afterDraft !== null && afterDraft !== defined.capabilityFacts
          ? // The draft takes the model's list away: its answers are open again.
            requestFactsFrom(afterDraft)
          : routeFactsOf(
              defined,
              facts.type,
              providers.find((row) => row.name === facts.provider)?.apiFormat
            );

  const desiredThink = effectiveThink(
    { provider, defined, manual, exposed, think, ackUnknown, ackDrops },
    arrival
  );
  const sourceSeed = heldSeed(undefined, source, models, base, others);
  // A sibling can give the source role the values of a staged fork, or of a
  // staged change to another role. Reading the same on both is then no decision
  // to give the staged change up and run on that role as it is.
  const keepsStagedRole =
    ownStaging !== undefined &&
    (ownStaging.newRole !== undefined ||
      (ownStaging.changeRole !== undefined && ownStaging.changeRole !== role)) &&
    sameCaps(ownStaging.exposedCaps, exposed) &&
    ownStaging.thinkMode === desiredThink;
  const matches =
    source !== null &&
    facts !== null &&
    !keepsStagedRole &&
    sameModelFacts(source, facts) &&
    sameCaps(sourceSeed.exposed, exposed) &&
    sourceSeed.think === desiredThink;
  const bind = !golem && matches && source?.role !== role;
  const sharedEdit =
    !golem &&
    source !== null &&
    !matches &&
    facts !== null &&
    (affectedRoutes.length > 1 ||
      source.routedUseCases.length > 1 ||
      isFallbackTarget(base, source.role));
  // A choice never authorizes a different model or a newly affected route.
  const scope = JSON.stringify([chosen, affectedRoutes, facts]);
  const [initialScope] = useState(prior?.changeRole && !preselect ? scope : undefined);
  const retarget = (retargetScope ?? initialScope) === scope;
  const copy = sharedEdit && !retarget;
  const creating = !golem && !source;
  const naming = creating || copy;
  const changeShared = sharedEdit && retarget;
  const forkNote = copy ? note.trim() : '';
  const noteError =
    forkNote && !isRoleNote(forkNote)
      ? `Enter a note of up to ${MAX_MODEL_DESCRIPTION_BYTES} bytes on one line, without control or format characters.`
      : '';
  const action: Pick<RouteChange, 'role' | 'newRole' | 'forkFrom' | 'changeRole'> = golem
    ? {}
    : bind
      ? { role: source!.role }
      : naming
        ? { newRole: newName, ...(copy && { forkFrom: source!.role }) }
        : source && (changeShared || source.role !== role)
          ? { changeRole: source.role }
          : {};
  const nameError = !naming
    ? ''
    : !isIdentifier(newName) || !newName.trim()
      ? 'Enter a role name of 1 to 256 bytes without control or format characters.'
      : taken.has(newName)
        ? 'That role name is already taken.'
        : '';
  const { chain, error: chainError } =
    source && facts && !golem
      ? fallbackPreview(source, projectedRoleModels(authored, others), facts.type)
      : { chain: [], error: '' };
  const copyError =
    copy &&
    source &&
    facts &&
    facts.provider === source.provider &&
    facts.model === source.modelName &&
    !sameCaps(sourceSeed.exposed, exposed)
      ? 'Exposure applies to every role on this model. Choose another model or change the shared role.'
      : '';
  const conflict =
    source &&
    others.some(
      (c) =>
        c.kind === 'route' &&
        ((c.changeRole === source.role && !sameModelFacts(source, c.modelFacts)) ||
          (changeShared &&
            facts &&
            !sameModelFacts(source, facts) &&
            (c.role === source.role || c.forkFrom === source.role)))
    );
  const removedSource =
    source && others.some((change) => change.kind === 'role-remove' && change.role === source.role);
  const roleError =
    (removedSource && !golem ? 'This role is marked for removal. Undo its removal first.' : '') ||
    (conflict && !golem ? 'This role has a competing edit. Apply or undo that edit first.' : '') ||
    nameError ||
    chainError ||
    copyError ||
    (bind && source ? roleReason(base, others, source, useCase) : '');
  const candidate: RouteChange | null =
    facts === null || capabilityFacts === null
      ? null
      : {
          kind: 'route',
          useCase,
          ...action,
          ...(forkNote && { note: forkNote }),
          modelFacts: facts,
          capabilityFacts:
            bind && source ? requestFactsFrom(answersAfter(base, others, source)) : capabilityFacts,
          // The checked set, nothing added: what the checklist shows is what is sent.
          exposedCaps: exposed,
          ...(bind || assertion === undefined ? {} : { assertCapabilities: assertion }),
          thinkMode: desiredThink,
          confirmUnknown: false,
        };

  /**
   * [#311] A change that keeps the applied model with the exposure and Think
   * the SELECTOR will hold without this row's own staging — the group's
   * staged values when another route is staged onto it ([W5-5]), else the
   * applied document's — would change nothing: Done is never offered for it
   * (an acknowledgement alone is no change — see `unknownUseCases`), and if
   * the row holds a staged change, Done drops that change instead of staging
   * an override the backend would gate selector-wide. So it gates nothing
   * beyond the route's own floor — not the siblings a real override reaches,
   * which is what refused the model a route already used at open. Returning
   * to the APPLIED exposure while a sibling stages a different one is a real
   * edit — it becomes the group's authority — and is staged and gated.
   */
  const held = heldSeed(undefined, current, models, base, others);
  const heldExposed = held.exposed.join(',');
  const heldThink = held.think;
  const unchanged = useCallback(
    (change: RouteChange): boolean =>
      !change.role &&
      change.newRole === undefined &&
      !change.changeRole &&
      current !== null &&
      sameModelFacts(current, change.modelFacts) &&
      change.exposedCaps.join(',') === heldExposed &&
      change.thinkMode === heldThink,
    [current, heldExposed, heldThink]
  );
  /** The use cases `change` gates: the route alone when it changes nothing. */
  const governedBy = useCallback(
    (change: RouteChange): string[] =>
      unchanged(change) ? [useCase] : governedUseCasesOf(base, draft, change),
    [unchanged, base, draft, useCase]
  );

  /**
   * Two sets from the same reducer Apply sends through, the edited use case
   * first (§4.5). `affected` is what the backend asks the user to CONFIRM —
   * it feeds the unknown-requirements acknowledgement. `governed` is what the
   * change actually gates: the floors and the required caps read it, because
   * a fork leaves the source role's other use cases exactly as they are. What
   * the change ALTERS is narrower again (`reach`, below).
   */
  const affected =
    candidate === null || unchanged(candidate)
      ? [useCase]
      : affectedUseCases(base, draft, candidate);
  /** [#350] What the candidate takes from each route it narrows, for the question's wording. */
  const narrowed =
    candidate === null || unchanged(candidate)
      ? new Map<string, Narrowing>()
      : narrowingFor(base, draft, candidate);
  const governed = candidate === null ? [useCase] : governedBy(candidate);
  /** [W4-2] The floor this route must meet: the union over everything it governs. */
  const floor = unionFloor(governed);
  const floorOwners = governed.filter((other) => (USE_CASE_FLOORS.get(other) ?? []).length > 0);
  /** [W4-7] What the checked set lacks against that floor — named, never ticked for the user. */
  const short =
    candidate === null
      ? []
      : withReach(floorShortfalls(answersOf(candidate), governed), base, candidate.modelFacts, [
          useCase,
          ...routedOnto(draft.changes, candidate.modelFacts),
        ]);
  /**
   * [#311] A shortfall the checklist ARRIVED with is one it took away — an
   * override of the whole selector, said as what it removes and from whom;
   * one it never had keeps the W4-7 copy (pick another, or assert it). The
   * arrival, not the row role's own resolved set: a deriving role on an owned
   * selector arrives with the owner's folded set.
   */
  const removed = short.filter(({ cap }) => arrivalExposed.includes(cap) && !exposed.includes(cap));
  /** [#459] What is short but was not unticked here: a definite no, or not verified. */
  const lacking = short.filter((s) => !removed.includes(s) && s.unverified !== true);
  const unverified = short.filter((s) => !removed.includes(s) && s.unverified === true);
  /**
   * [#307][#349] Who else this edit CHANGES on the chosen model, measured from
   * the rest of the draft (`editReachFor`): the reach the row markers and the
   * Defined models list read — never the governed set, which also gates
   * routes whose values stay as they are. A change that stages nothing
   * reaches nothing; undefined when nothing else changes.
   */
  const reach = editReachOf(
    candidate === null || bind || unchanged(candidate)
      ? undefined
      : editReachFor(base, draft, candidate),
    useCase
  );
  // Nothing to apply, nothing to acknowledge: the question is asked only for a
  // change that would be staged.
  const scopeRoutes =
    changeShared && reach
      ? [...new Set([...affectedRoutes, ...reach.uses, ...reach.fallsBack])]
      : affectedRoutes;
  const unknownUseCases =
    candidate !== null && unchanged(candidate)
      ? []
      : affected.filter((other) => !USE_CASE_FLOORS.has(other));
  /** [#337] The question's first half: what the change takes from each route it names. */
  const narrowingText = narrowingSentence(unknownUseCases, narrowed);

  /**
   * An override — the same full facts the role already names — is the one
   * change that rewrites every role on the selector (`SetRoleOverrides`); a
   * join or fork writes Think to its own role alone. The same question the
   * backend's planRouteChanges asks, through the same comparison.
   */
  const isOverride =
    !bind && !naming && source !== null && facts !== null && sameModelFacts(source, facts);
  /**
   * [W5-2][W5-3][W5-4] Where Think lands. The reducer coalesces a selector
   * group onto its latest change, so Think always reaches every OTHER staged
   * route on the selector (`peers`); it reaches the applied siblings too only
   * when the group holds an override — this change, or one already staged —
   * because only `SetRoleOverrides` writes selector-wide. This route's own
   * earlier staging is not a sibling (`others`): Done replaces it, and
   * `isOverride` already speaks for the candidate. `isOverride` alone still
   * decides what a retarget drops.
   */
  const peers = new Set(
    candidate === null
      ? []
      : others.flatMap((change) =>
          change.kind === 'route' &&
          change.modelFacts.provider === candidate.modelFacts.provider &&
          change.modelFacts.model === candidate.modelFacts.model
            ? [change.useCase]
            : []
        )
  );
  const thinkEverywhere =
    isOverride ||
    !!copyError ||
    (candidate !== null && overridesSelector(base, others, candidate.modelFacts));
  /** Without an override Think reaches the staged peers alone, never a fallback or a defined role. */
  const thinkReach = reach?.uses.filter((other) => peers.has(other)) ?? [];
  const thinkEveryReach =
    reach !== undefined &&
    (thinkEverywhere ||
      (thinkReach.length === reach.uses.length &&
        reach.fallsBack.length === 0 &&
        reach.definedAs.length === 0));

  /**
   * What a real retarget would drop. An override drops nothing, and a
   * confirmation the backend cannot match is refused outright, so this stays
   * exactly the backend's rule.
   */
  const drops: DropField[] =
    source === null || facts === null || isOverride || bind
      ? []
      : DROP_ORDER.filter((field) => (field === 'slots' ? source.hasSlots : source.hasThinkTags));

  /**
   * [#480] go-llm clears a hand-written price and quality context ceiling when
   * the role moves to another provider or model, keeps both on any edit that
   * stays on the same one, and asks for no confirmation. A shared role or a
   * fallback target forks instead: the new entry starts with neither and the
   * original keeps both. go-llm resolves both settings across every entry on a
   * provider and model, so the model picked here may already have its own from
   * another entry; the sentence claims only that this change copies nothing
   * across. So this is said, not asked, and gated on the provider or model
   * name alone: never on `drops`, whose confirm set go-llm takes only as slots
   * and think_tags, and never on `isOverride`, since a new window on the same
   * model keeps both. '' when the model picked keeps both.
   */
  const pricingNotice =
    source === null ||
    facts === null ||
    (source.provider === facts.provider && source.modelName === facts.model)
      ? ''
      : handSetNotice(
          [
            ...(source.hasPrice ? ['a price'] : []),
            ...(source.hasQualityCtxCeiling ? ['a quality context ceiling'] : []),
          ],
          (pronoun) => `This change will not copy ${pronoun} to the model you pick.`
        );

  /**
   * [W4-9] A role joining a selector cannot set a Think mode a sibling on it
   * already sets differently: go-llm refuses the finished document
   * (selectorPairConflict — both sides non-empty). One entry per conflicting
   * mode, naming the routes that set it — each once, since `routedUseCases`
   * is fallback-inclusive and two roles can name the same route.
   *
   * [W4-10] The backend applies a request in phases — route plans in
   * stable-id order, each create or fork bound as it runs (#474), then
   * overrides, unassigns, removals — and
   * validates every mutation, so what counts is the selector as it stands
   * when THIS join runs. A sibling is skipped only when its lock is gone or
   * replaced by then: its one routed use case has a staged route onto
   * another selector (a departure — the retarget rewrites the role onto the
   * new selector) or onto this selector with other model facts (a rewrite),
   * whose plan sorts before every mutation of the group (below).
   * Everything else stays and counts — a fork keeps the source
   * role on the selector, an unassigned route is still bound, and a
   * departure sorting after the join is a transient conflict the backend
   * still refuses — named by the routes it still serves, or as
   * `role <name>` when none is left to name (an unrouted role never leaves).
   * The edited role counts only when shared (this route is leaving it), or
   * when an earlier mutation of the group meets its lock before this plan
   * rewrites it.
   * A sibling's own staged override lands in the overrides phase, after every
   * join, so its APPLIED Think is what this join meets — even while the row
   * already paints the staged one.
   * A lock is replaced (same-selector retarget) or left behind (departure
   * to another selector) at THAT plan's place in stable-id order, and every
   * other mutation of this selector group that runs before it — an earlier
   * join or retarget, coalesced to the same values — still meets the applied
   * lock; overrides run in a later phase and meet nothing here. So a rewrite
   * or a departure counts only when it sorts before every other mutation of
   * the group, not merely before this join.
   * A role any role lists as a fallback — a sibling, or the edited role itself
   * — is forked (`fallbacks[role]`, read from the projection's `fallbacks`
   * since #311), so its lock is never gone.
   *
   * [#335] A capability override conflicts the same way — selectorPairConflict
   * compares two EXPLICIT sets — and is judged by the same staying rule,
   * against each sibling's own `capabilityOverride`: only a sibling that OWNS
   * an override locks the join, and only while it stays, so an owner the draft
   * retargets away before this join unlocks the selector even when a deriving
   * sibling (whose `exposedCapabilities` still shows the folded override)
   * remains. Owners on one selector agree (validation), so the lock is one set.
   *
   * [#506] A context window conflicts the same way — selectorPairConflict
   * refuses two different NONZERO windows on one selector, so a blank field
   * never conflicts — judged by the same staying rule against each sibling's
   * window, with the order read against THIS join (`runsBeforeJoin`: a window
   * is per change, so an earlier join of the group keeps no window in place),
   * and against every other route staged onto the selector, whose plan writes
   * its window into the document whichever order the two run in — restoring
   * the applied model included. A declared name joining a selector inherits no
   * window from it.
   */
  const conflictsByMode = new Map<ThinkMode, Set<string>>();
  const conflictsByWindow = new Map<number, Set<string>>();
  const holdsWindow = (tokens: number, names: readonly string[]) => {
    const held = conflictsByWindow.get(tokens) ?? new Set<string>();
    for (const name of names) held.add(name);
    conflictsByWindow.set(tokens, held);
  };
  const lockedBy = new Set<string>();
  let lockedCaps: CapabilityName[] | undefined;
  if (!bind && !isOverride && candidate !== null) {
    // This row's own staged change is what Done replaces, never a sibling's
    // departure or rewrite: read the OTHER staged routes.
    const staged = stagedRoutes(others);
    const unassigned = new Set(
      others.flatMap((change) => (change.kind === 'route-unassign' ? [change.useCase] : []))
    );
    const joinId = changeStableID(candidate);
    // The stable ids of every mutation of this selector group that runs in
    // the route-plan phase: this join and each other staged join or retarget
    // onto the selector (an override of its own applied model runs later).
    const roleOfUseCase = new Map(base.routes.map((route) => [route.useCase, route.role]));
    const modelOfRole = new Map(base.models.map((entry) => [entry.role, entry]));
    const groupMutations = [
      joinId,
      ...others.flatMap((change) => {
        if (
          change.kind !== 'route' ||
          change.modelFacts.provider !== candidate.modelFacts.provider ||
          change.modelFacts.model !== candidate.modelFacts.model
        )
          return [];
        const applied = modelOfRole.get(roleOfUseCase.get(change.useCase) ?? '');
        return applied !== undefined && sameModelFacts(applied, change.modelFacts)
          ? []
          : [changeStableID(change)];
      }),
    ];
    /** Whether the plan with this id runs before every other mutation of the group. */
    const runsFirst = (id: string): boolean =>
      groupMutations.every((other) => other === id || compareString(id, other) < 0);
    /**
     * [#506] A window is per change, never coalesced: an earlier mutation of
     * the group meets a sibling's window only with its own, so for a window
     * what counts is whether a plan runs before THIS join — and this join's
     * own rewrite of the edited role replaces the old window for it.
     */
    const runsBeforeJoin = (id: string): boolean => id === joinId || compareString(id, joinId) < 0;
    /**
     * Names holding the applied constraints, or null once those are replaced.
     * `runsBefore` says when a replacing plan has run: before every mutation of
     * the group for the selector-scoped Think and capabilities, which coalesce
     * across it; before this join for a window.
     */
    const staying = (
      sibling: ModelProjection,
      runsBefore: (id: string) => boolean = runsFirst
    ): string[] | null => {
      const rewrite =
        sibling.routedUseCases.length === 1 ? staged.get(sibling.routedUseCases[0]) : undefined;
      // A same-selector retarget replaces the old lock — SetRoleModel rewrites
      // the role with the coalesced capabilities and Think — for every
      // mutation of the group that runs after it.
      // [#311] Not when any role lists the sibling as a fallback: the backend
      // FORKS it then (`fallbacks[role]`), so its explicit set stays on the
      // selector and the join still meets it.
      if (
        rewrite !== undefined &&
        rewrite.modelFacts.provider === sibling.provider &&
        rewrite.modelFacts.model === sibling.modelName &&
        !isFallbackTarget(base, sibling.role) &&
        !sameModelFacts(sibling, rewrite.modelFacts) &&
        base.routes.some(
          (route) => route.useCase === rewrite.useCase && route.role === sibling.role
        ) &&
        runsBefore(changeStableID(rewrite))
      )
        return null;
      const leaving = leavingRoutes(base, staged, sibling);
      // The route taking the sibling's ONLY use case elsewhere, if there is one.
      const departure = retargetOf(base, staged, sibling);
      // The edited role's own lock is rewritten by THIS plan: gone for it when
      // nothing else shares the role and nothing lists it as a fallback (the
      // backend forks it then, and the lock stays) — and only if no other
      // mutation of the group runs before it and meets the old lock.
      const rewritten =
        sibling.role === source?.role &&
        !naming &&
        (changeShared || (sharedRole.length === 0 && !isFallbackTarget(base, sibling.role)));
      const gone =
        sibling.role === source?.role
          ? rewritten && runsBefore(joinId)
          : departure !== undefined && runsBefore(changeStableID(departure));
      if (gone) return null;
      const names = sibling.routedUseCases.filter(
        (other) =>
          !leaving.has(other) &&
          !unassigned.has(other) &&
          (sibling.role !== role || other !== useCase)
      );
      // Still here, but only because its plan sorts after this join, or after
      // an earlier mutation of the group — say so. departure !== undefined
      // means the sibling's one route is leaving, so names is always empty
      // then; an UNSHARED edited role's own rewrite is this plan, overtaken by
      // an earlier change of the group (a shared one is forked and simply
      // holds). Either note only ever decorates the role-fallback name.
      const note =
        departure !== undefined
          ? compareString(changeStableID(departure), joinId) > 0
            ? ` (its ${departure.useCase} route leaves after this join)`
            : ` (its ${departure.useCase} route leaves after an earlier change in this group)`
          : rewritten
            ? ' (rewritten after an earlier change in this group)'
            : '';
      return names.length > 0 ? names : [`role ${sibling.role}${note}`];
    };
    for (const sibling of base.models) {
      if (
        sibling.provider !== candidate.modelFacts.provider ||
        sibling.modelName !== candidate.modelFacts.model
      )
        continue;
      const thinkDiffers =
        candidate.thinkMode !== '' &&
        sibling.thinkMode !== '' &&
        sibling.thinkMode !== candidate.thinkMode;
      // A pick can show the exposure after an owner departs later in this
      // draft. Only an explicit assertion can conflict with the owner's list.
      const capsDiffer =
        candidate.assertCapabilities !== undefined &&
        sibling.capabilityOverride !== undefined &&
        !sameCaps(sibling.capabilityOverride, candidate.assertCapabilities);
      const windowDiffers =
        candidate.modelFacts.contextWindow !== undefined &&
        sibling.contextWindow !== undefined &&
        sibling.contextWindow !== candidate.modelFacts.contextWindow;
      if (windowDiffers && sibling.contextWindow !== undefined) {
        const holders = staying(sibling, runsBeforeJoin);
        if (holders !== null) holdsWindow(sibling.contextWindow, holders);
      }
      if (!thinkDiffers && !capsDiffer) continue;
      const names = staying(sibling);
      if (names === null) continue;
      if (thinkDiffers) {
        const held = conflictsByMode.get(sibling.thinkMode) ?? new Set<string>();
        for (const name of names) held.add(name);
        conflictsByMode.set(sibling.thinkMode, held);
      }
      if (capsDiffer) {
        lockedCaps = sibling.capabilityOverride;
        for (const name of names) lockedBy.add(name);
      }
    }
  }
  // Every other route staged onto the selector writes its window whichever
  // order the plans run in — and so does restoring the applied model, which
  // drops this row's own departure and leaves its window beside theirs.
  if (candidate !== null) {
    const joining = candidate.modelFacts.contextWindow;
    for (const change of others) {
      const theirs = change.kind === 'route' ? change.modelFacts.contextWindow : undefined;
      if (
        change.kind === 'route' &&
        change.modelFacts.provider === candidate.modelFacts.provider &&
        change.modelFacts.model === candidate.modelFacts.model &&
        joining !== undefined &&
        theirs !== undefined &&
        theirs !== joining
      )
        holdsWindow(theirs, [change.useCase]);
    }
  }
  const thinkConflicts = [...conflictsByMode].map(([mode, names]) => ({ mode, names: [...names] }));
  const thinkConflictLine = ({ mode, names }: { mode: ThinkMode; names: string[] }): string =>
    `${listUseCases(names)} already ${agrees(names, 'sets', 'set')} Think to ${mode} on this model; a route joining it cannot set a different Think mode.`;
  const windowConflicts = [...conflictsByWindow].map(([tokens, names]) => ({
    tokens,
    names: [...names].sort(compareString),
  }));
  /** [#506] The field is the declaration's to fix; a list card's window is its own. */
  const windowRemedy = (tokens: number): string =>
    manual === null
      ? ''
      : ` Enter ${tokens.toLocaleString('en-US')} in Context window, or leave it blank.`;
  const windowConflictLine = ({ tokens, names }: { tokens: number; names: string[] }): string =>
    `${listUseCases(names)} already ${agrees(names, 'sets', 'set')} the context window to ${tokens.toLocaleString('en-US')} on this model; a route joining it cannot declare a different one.${windowRemedy(tokens)}`;
  const capsConflict = lockedCaps === undefined ? null : { caps: lockedCaps, names: [...lockedBy] };
  const capsConflictLine = ({ caps, names }: { caps: CapabilityName[]; names: string[] }): string =>
    `${listUseCases(names)} already ${agrees(names, 'exposes', 'expose')} ${caps.join(', ')} on this model; a route joining it cannot expose a different set.`;

  /**
   * [#311] A card collapses every role with the same model facts and is
   * represented by one of them; for the APPLIED model that representative
   * may carry another role's Think. The card stands for this row's own role
   * here — its probe, its preview and a re-pick read `current` — so an
   * untouched assignment is judged, and restored, by its own values.
   */
  const cardRole = useCallback(
    (model: ModelProjection): ModelProjection =>
      current !== null && sameModelFacts(current, modelFactsOf(model)) ? current : model,
    [current]
  );

  /**
   * [#459] The shortfall capabilities the user can still tick here: the
   * checklist is shown (never in the Golem picker) and the capability is not
   * already ticked. A ticked one cannot be asserted by ticking it, so the
   * refusal never asks for that.
   */
  const markable = (caps: readonly FloorShortfall[]): CapabilityName[] =>
    golem !== undefined ? [] : caps.map(({ cap }) => cap).filter((cap) => !exposed.includes(cap));
  const markSuffix = (
    shortfall: readonly FloorShortfall[],
    verb: 'declare' | 'state'
  ): ReactNode => {
    const caps = markable(shortfall);
    if (caps.length === 0) return null;
    // Every one named can be ticked: "it"/"them"; only some: name those.
    const which =
      caps.length === shortfall.length ? (
        caps.length === 1 ? (
          'it'
        ) : (
          'them'
        )
      ) : (
        <strong>{caps.join(', ')}</strong>
      );
    return (
      <>
        , or mark {which} here to {verb} that it can
      </>
    );
  };

  /**
   * [#512][#459] A card's probe, judged on the draft as a pick would seed it:
   * what the model holds after the draft (`keptFor`, as `offeredCaps`), and
   * what it answers then (`factsAfterDraft`: a list the draft takes away is
   * no longer counted).
   */
  const cardProbe = useCallback(
    (model: ModelProjection): RouteChange =>
      draftProbe(base, draft.changes, useCase, cardRole(model)),
    [cardRole, useCase, draft, base]
  );

  /**
   * [K6] One verdict per card, cached by card for the life of the draft: the
   * band re-renders on every keystroke in the declare form, and every verdict
   * projects the whole draft.
   */
  const shortfalls = useMemo(() => {
    const cache = new Map<ModelProjection, readonly FloorShortfall[]>();
    return (model: ModelProjection): readonly FloorShortfall[] => {
      const cached = cache.get(model);
      if (cached !== undefined) return cached;
      const probe = cardProbe(model);
      const verdict = withReach(
        floorShortfalls(answersOf(probe), governedBy(probe)),
        base,
        probe.modelFacts,
        [useCase, ...routedOnto(draft.changes, probe.modelFacts)]
      );
      cache.set(model, verdict);
      return verdict;
    };
  }, [base, draft, useCase, governedBy, cardProbe]);

  /**
   * [rev 7] What a card WOULD expose, and the floor it would meet, for the
   * preview strip — per card, because a card's own selector siblings decide
   * its governed set; the candidate's `floor` is not the previewed card's.
   * Cached by card like `shortfalls`.
   */
  const previewFor = useMemo(() => {
    const cache = new Map<
      ModelProjection,
      {
        required: CapabilityName[];
        owners: string[];
        offered: CapabilityName[];
        answers: CapabilityAnswers;
      }
    >();
    return (model: ModelProjection) => {
      const cached = cache.get(model);
      if (cached !== undefined) return cached;
      const probe = cardProbe(model);
      const governedByCard = governedBy(probe);
      const verdict = {
        required: [...unionFloor(governedByCard)],
        owners: governedByCard.filter((other) => (USE_CASE_FLOORS.get(other) ?? []).length > 0),
        offered: canonicalCaps(probe.exposedCaps),
        answers: answersOf(probe),
      };
      cache.set(model, verdict);
      return verdict;
    };
  }, [cardProbe, governedBy]);

  /**
   * #490: the picker's strip for whichever card it reads out — what that card
   * would expose against Golem's floor, then Details: every capability, its
   * saved answer and source. The preview accounts for staged changes.
   */
  const modelStrip = (model: ModelProjection): ReactNode => {
    const card = cardRole(model);
    const destination = golem?.request?.destination;
    const detailsOpen =
      detailsOverride ??
      (golem?.request?.mode === 'settings' &&
        destination?.provider === model.provider &&
        destination.model === model.modelName);
    return (
      <>
        <p className={styles.detailCard} data-testid={golem ? 'golem-summary' : 'route-summary'}>
          {golemSummary(
            previewFor(card).answers,
            providerMove(draft.changes, card.provider) ? [] : card.capabilityFacts.evidence,
            previewFor(card).required
          )}
        </p>
        <AccessLine model={card} />
        <button
          type="button"
          className={`${styles.button} ${styles.small} ${styles.quiet}`}
          aria-expanded={detailsOpen}
          aria-controls={`${id}-details`}
          onClick={() => setDetailsOverride(!detailsOpen)}
        >
          <span className={styles.caret} data-open={detailsOpen || undefined} aria-hidden="true" />
          Details
          <span className={styles.srOnly}>{` of ${model.modelName}`}</span>
        </button>
        <div id={`${id}-details`} hidden={!detailsOpen}>
          <CapabilityDetails
            evidence={card.capabilityFacts.evidence}
            provider={card.provider}
            modelName={card.modelName}
          />
          {/* [#506] Plain text, read with Details: what a missing window costs chat. */}
          {golem && card.contextWindow === undefined && (
            <p className={styles.fieldHint}>{`${WINDOW_UNSET} ${WINDOW_IN_FILE}`}</p>
          )}
        </div>
      </>
    );
  };

  // An acknowledgement counts only while its question is on screen — on BOTH
  // sides. submit() sends `confirmDrops` only with drops to confirm and gates
  // on `ackUnknown` only with unknown use cases, so a tick left behind a
  // change that removed the question is nothing Done would stage; and a
  // staged `confirmUnknown` outlives its question when the unknown use case
  // has since been staged elsewhere (coalescing copies the flag), so an
  // untouched editor must not read it as an edit withdrawn.
  // [#350] And only for the use cases it was given for.
  const asked = (seed: Seed, ackFor: readonly string[] | undefined): Seed => ({
    ...seed,
    ackUnknown:
      seed.ackUnknown &&
      unknownUseCases.length > 0 &&
      (ackFor === undefined || unknownUseCases.every((other) => ackFor.includes(other))),
    ackDrops: seed.ackDrops && drops.length > 0,
  });
  const now = asked({ provider, defined, manual, exposed, think, ackUnknown, ackDrops }, ackedFor);
  // The picker cannot edit exposure or Think; adopting them never holds Apply.
  const was = asked(
    golem === undefined ? baseline : { ...baseline, exposed, think },
    baselineAckFor
  );
  /**
   * What Done would stage that the row does not hold, in words, for the
   * footer — and the one fact the Done/Cancel offer reads (routeEdit.ts), so
   * the two can never disagree. Keith's wave-6 live gate: an edit undone by
   * hand looked no different from a pending one.
   */
  const pending = pendingOf(now, was, arrival);
  // Fork clauses already name the provider and model. Keep independent edits
  // (exposure, Think, acknowledgements and same-name fact changes) visible.
  const details = copy ? pendingOf(now, was, arrival, true) : pending;
  // A route with a staged change of its own is that change's to describe.
  const keepRoutes = affectedRoutes
    .slice(1)
    .filter((route) => !others.some((c) => c.kind === 'route' && c.useCase === route));
  const priorNote = prior?.note ?? '';
  const legacy = prior && !prior.role && !prior.newRole && !prior.changeRole;
  // A sibling may already supply this staged override's selector values.
  // Matching them on reopen is not a decision to discard the retained edit.
  const retainedOverride = matches && chosen === role && prior?.changeRole === chosen;
  const roleDirty =
    !golem &&
    !retainedOverride &&
    !(legacy && !preselect && chosen === role && newName === suggestedName && !retarget) &&
    (action.role !== prior?.role ||
      action.newRole !== prior?.newRole ||
      action.forkFrom !== prior?.forkFrom ||
      action.changeRole !== prior?.changeRole) &&
    (facts !== null || !!prior || newName !== suggestedName);
  const unstaged =
    pending.length > 0 ||
    roleDirty ||
    (copy && forkNote !== priorNote) ||
    (creating && newName !== (prior?.newRole ?? suggestedName));
  // A staged change that names no role (the Golem picker's) is a fork exactly
  // when Apply makes it one (`planRouteChanges`): another model for a role the
  // applied document shares or lists as a fallback. Apply names the new role
  // as `generateRoleName` does here.
  const automaticFork =
    prior !== undefined &&
    !!legacy &&
    current !== null &&
    !sameModelFacts(current, prior.modelFacts) &&
    (sharedRole.length > 0 || isFallbackTarget(base, current.role));
  // Reopening a staged decision must leave the scope editable without
  // holding Apply or offering Done until something actually changes.
  const stagedScope = sharedEdit && !!(prior?.forkFrom || prior?.changeRole || automaticFork);
  // A conflict or transport rejection marks every retained change Needs review,
  // and Apply stays refused until each is kept, re-staged or discarded. A
  // reopened editor seeds from that very change, so nothing differs: Done must
  // still be offered, to keep it (see `keep`).
  const awaitingReview = staged?.kind === 'route' && draft.needsReview.includes(`route:${useCase}`);
  /**
   * Only the new role's name or note differs from this route's staged change.
   * The exposure and Think shown may be a sibling's, staged for the model
   * since, and staging them again would make them this route's own. So once
   * nothing refuses it, the staged change takes the name and note where it
   * stands, as `keep` leaves it. Never for a change awaiting review, which
   * Done stages again in full, nor when the selected card's facts are no
   * longer the staged ones.
   */
  const relabelOnly =
    prior !== undefined &&
    !awaitingReview &&
    naming &&
    pending.length === 0 &&
    (defined === null || sameModelFacts(defined, prior.modelFacts)) &&
    (legacy
      ? automaticFork && copy && chosen === role
      : !!prior.newRole && action.forkFrom === prior.forkFrom);
  // The reach is measured from this editor's own exposure and Think. Done will
  // not stage them when only the name or note changed, so once a sibling has
  // replaced them the reach would warn of a change Done no longer makes.
  const reachShown =
    relabelOnly &&
    candidate !== null &&
    (candidate.thinkMode !== prior.thinkMode || !sameCaps(candidate.exposedCaps, prior.exposedCaps))
      ? undefined
      : reach;
  const copyConflict =
    copy && (thinkConflicts.length > 0 || capsConflict !== null || windowConflicts.length > 0);
  const foldOpen = expanded || !!roleError || !!noteError || copyConflict;
  const nameField = (
    <label className={styles.field}>
      <span className={styles.fieldLabel}>New role name</span>
      <input
        className={styles.input}
        value={newName}
        disabled={!naming}
        aria-invalid={!!roleError}
        aria-describedby={roleError ? id + '-role-error' : undefined}
        onChange={(e) => {
          setNewName(e.target.value);
          setRefusal('');
        }}
      />
    </label>
  );
  const errorLine = roleError && (
    <p className={styles.fieldError} id={id + '-role-error'}>
      {roleError}
    </p>
  );

  useEffect(() => {
    onUnstagedChange(rowKey, unstaged);
  }, [onUnstagedChange, rowKey, unstaged]);

  // Collapsing or unmounting releases the Apply gate this editor was holding.
  useEffect(() => () => onUnstagedChange(rowKey, false), [onUnstagedChange, rowKey]);

  const clearRefusal = () => setRefusal('');

  /**
   * This route's staged change as the draft holds it. The one value answered
   * again is the drop confirmation: Apply refuses a confirmation when nothing
   * is dropped any more, and with no drops this editor asks no question that
   * could correct it.
   */
  const retained = (): RouteChange | undefined => {
    const change = draft.changes.find((c) => changeStableID(c) === `route:${useCase}`);
    if (change?.kind !== 'route') return undefined;
    const { confirmDrops, ...answered } = change;
    return confirmDrops !== undefined && drops.length === 0 ? answered : change;
  };

  const submit = () => {
    if (stageBlocked !== '') {
      setRefusal(stageBlocked);
      return;
    }

    if (provider === '') {
      setRefusal('Choose a provider first — a model needs the endpoint it runs on.');
      return;
    }
    if (manual === null && defined === null) {
      setRefusal('Choose a model, or enter one manually.');
      return;
    }
    if (manual !== null) {
      if (!isIdentifier(manual.model) || manual.model === '') {
        setRefusal(`${MODEL_INVALID} Enter the model id the provider serves.`);
        return;
      }
      if (manual.type === '') {
        setRefusal('A model type is required before this route can be staged.');
        return;
      }
      if (manualWindow === null) {
        setRefusal(WINDOW_INVALID);
        return;
      }
    }
    if (candidate === null) {
      setRefusal('Choose a model, or enter one manually.');
      return;
    }
    // The clause the backend would refuse with, before the round trip.
    if (short.length > 0) {
      // [#459] As the backend refuses: unknown unless some answer is a no.
      const lead = short.every((s) => s.unverified === true) ? UNVERIFIED : INELIGIBLE;
      setRefusal(`${lead} ${shortfallLine(short)}.`);
      return;
    }
    // [W5-1] go-llm reads an empty capability list as "clear it" and derives
    // the model type's defaults — for an override (SetRoleOverrides, nil) and
    // a join alike (roleOptions → applyRoleOverridesFromOpts: len == 0
    // clears); never the empty set the checklist shows (§4.4). After the
    // floor clause, which names what a floored route is missing.
    if (roleError || noteError) {
      setRefusal(roleError || noteError);
      return;
    }
    if (exposed.length === 0) {
      setRefusal(EMPTY_EXPOSURE);
      return;
    }
    if (windowConflicts.length > 0) {
      setRefusal(windowConflicts.map(windowConflictLine).join(' '));
      return;
    }
    if (capsConflict !== null) {
      setRefusal(capsConflictLine(capsConflict));
      return;
    }
    if (thinkConflicts.length > 0) {
      setRefusal(thinkConflicts.map(thinkConflictLine).join(' '));
      return;
    }
    if (unknownUseCases.length > 0 && !now.ackUnknown) {
      setRefusal(
        `The requirements are unknown for ${unknownUseCases.join(', ')}. Confirm the change before staging it.`
      );
      return;
    }
    if (drops.length > 0 && !ackDrops) {
      setRefusal('Confirm what this change removes from the current model before staging it.');
      return;
    }
    // [#311] Back to exactly what the document holds: the only thing to stage
    // is the removal of whatever this row had staged. An override that changes
    // nothing is never sent — the backend would still gate it selector-wide.
    if (unchanged(candidate)) {
      onStage([], staged === undefined ? [] : [changeStableID(candidate)]);
      setRefusal('');
      onStaged(
        golem === undefined
          ? `${useCase} model kept: ${candidate.modelFacts.model}`
          : `Golem model kept: ${candidate.modelFacts.model}`
      );
      return;
    }

    // Only the new role's name or note changed (`relabelOnly`). Every refusal
    // above still applies; what differs is what is staged: the change the
    // draft holds, where it stands, with the new name and note.
    const kept = relabelOnly ? retained() : undefined;
    if (kept) {
      const relabeled: RouteChange = { ...kept, newRole: newName };
      if (copy && source) relabeled.forkFrom = source.role;
      if (forkNote) relabeled.note = forkNote;
      else delete relabeled.note;
      // The removal just confirmed above, not one confirmed for other fields.
      if (drops.length > 0) relabeled.confirmDrops = drops;
      onStage([], [], [relabeled]);
      setRefusal('');
      onStaged(`${useCase} role staged: ${newName}`);
      return;
    }

    onStage(
      [
        {
          ...candidate,
          // The reducer derives the exact `confirmUnknownUseCases` set from the
          // selector group; this is the acknowledgement that set requires,
          // with a record of what it was given for [#350]: a later staging
          // that grows the set does not inherit it.
          confirmUnknown: unknownUseCases.length > 0,
          ...(unknownUseCases.length > 0
            ? { confirmUnknownUseCases: [...unknownUseCases].sort(compareString) }
            : {}),
          ...(drops.length > 0 ? { confirmDrops: drops } : {}),
        },
      ],
      []
    );
    setRefusal('');
    onStaged(
      golem === undefined
        ? bind || naming || changeShared
          ? `${useCase} role staged: ${candidate.role ?? candidate.newRole ?? candidate.changeRole}`
          : `${useCase} model staged: ${candidate.modelFacts.model}`
        : `Golem model staged: ${candidate.modelFacts.model}`
    );
  };

  const select = (model: ModelProjection) => {
    if (golem !== undefined) setProvider(model.provider);
    setSelectedID(modelID(cardRole(model)));
    setManual(null);
    setCompletedName(null);
    clearRefusal();
  };

  // Run the ordinary submit path once, after the checked card has seeded all
  // the same state as a click. A missing acknowledgement stays in the editor.
  const [checked, setChecked] = useState<{ identity: string; epoch: number | undefined }>();
  const submitted = useRef<typeof checked>(undefined);
  useLayoutEffect(() => {
    if (!checked || submitted.current === checked) return;
    submitted.current = checked;
    if (
      checked.epoch === discovery?.epoch &&
      checked.identity === selectedID &&
      defined &&
      !discovery?.pending.has(defined.provider)
    )
      submit();
  });

  const unassign = () => {
    onStage([{ kind: 'route-unassign', useCase }], []);
    onClose();
  };

  // Done on a retained route that matches its row keeps it as staged. It must
  // not rebuild the change from this editor: a model the refreshed catalog no
  // longer matches seeds without its parameters and context window, and the
  // selector-wide values it shows may be a sibling's. The one value it does
  // answer again is the drop confirmation (`retained`).
  const keep = () => {
    if (stageBlocked !== '') {
      setRefusal(stageBlocked);
      return;
    }
    const change = retained();
    if (change) onStage([], [], [change]);
    onClose('staged');
  };

  const capsLegend =
    manual !== null
      ? manual.model.trim() === ''
        ? `What ${useCase} may use`
        : `What ${useCase} may use — from ${manual.model}`
      : facts === null
        ? `Capabilities exposed to ${useCase}`
        : `Capabilities exposed to ${useCase} — from ${facts.model}`;

  // tabIndex is how an Apply-bar chip focuses the editor it names (§3.3).
  return (
    <fieldset className={styles.editor} id={id} tabIndex={-1}>
      {/* The row strip above IS the editor header (v9): the use case and its
          `editing…` status. A visible legend would cut the border line and
          leave a gap across the top, so the accessible name is sr-only. */}
      <legend className={styles.srOnly}>
        {golem === undefined ? `Route ${useCase}` : 'Choose the Golem model'}
      </legend>

      {/*
       * Treatment 1: band, then one master-detail strip. The exposure editor
       * lives in that strip beside the selected model, so what is being
       * edited and what it applies to are one surface — but its STATE stays
       * here, where staging already reads it.
       */}
      {!golem && (
        <>
          <RolePicker
            id={id + '-roles'}
            base={base}
            changes={others}
            value={chosen}
            useCase={useCase}
            onChoose={(model) => {
              setChosen(model?.role ?? null);
              setRoleChosen(true);
              setRetargetScope('');
              setExpanded(false);
              setNewName(suggestedName);
              setNote('');
              setAckDrops(false);
              setAckUnknown(false);
              clearRefusal();
              if (!model) return;
              const held = heldSeed(undefined, model, models, base, others);
              setProvider(model.provider);
              setSelectedID(model.role);
              setManual(null);
              setCompletedName(null);
              setExposed(held.exposed);
              setArrivalExposed(held.exposed);
              setThinkEdit(undefined);
              setDrawn({ exposed: held.exposed, think: held.think, declared: [] });
            }}
          />
          {creating && nameField}
          {!sharedEdit && errorLine}
        </>
      )}
      <ModelBand
        id={id}
        useCase={useCase}
        floor={USE_CASE_FLOORS.get(useCase) ?? []}
        required={floor}
        shortfalls={shortfalls}
        routes={base.routes}
        owners={floorOwners}
        preview={previewFor}
        models={models}
        provider={golem === undefined ? provider : listProvider}
        providers={providers}
        selected={defined}
        manual={manual}
        queryRequest={queryRequest}
        golem={
          golem === undefined
            ? undefined
            : { current, onNotListed: golem.onNotListed, request: golem.request }
        }
        exposure={
          golem !== undefined || (defined === null && manual === null) ? undefined : (
            <>
              {/* Direct children of the strip body, in block flow — see the
                  `.detailBody > * + *` rule for why no flex wrapper. */}
              <AbilityChips
                id={`${id}-caps`}
                legend={capsLegend}
                legendVisible={manual !== null}
                required={floor}
                owners={floorOwners}
                // [#459] What the model answers yes to, or arrived exposing
                // untouched: only a tick beyond both is the user's assertion.
                declared={canonicalCaps([
                  ...(capabilityFacts?.caps ?? []),
                  ...(untouchedExposure ?? []),
                ])}
                held={untouchedExposure ?? undefined}
                model={facts?.model ?? ''}
                selected={exposed}
                baseline={baseline.exposed}
                mode={manual !== null ? 'declaration' : 'assertion'}
                onToggle={(cap, on) => {
                  setExposed((currentCaps) =>
                    canonicalCaps(
                      on ? [...currentCaps, cap] : currentCaps.filter((other) => other !== cap)
                    )
                  );
                  // A hand-declared model cannot expose what it does not
                  // declare: this tick is the declare form's assertion too.
                  // Adding only — unticking never withdraws a declaration.
                  if (on && manual !== null && !manual.caps.includes(cap)) {
                    const caps = canonicalCaps([...manual.caps, cap]);
                    setManual({ ...manual, caps });
                    setSeenKey(declarationKey(caps));
                  }
                  clearRefusal();
                }}
              />

              {/* The staged declaration in plain words: a reopened route reads
                  its STAGED card here, not the list card's. */}
              {manual === null && facts !== null && (
                <span className={styles.detailCard} data-testid="card-readout">
                  {`${facts.model} answers yes for: ${abilitiesLine(capabilityFacts?.caps ?? [])}`}
                </span>
              )}

              {/* Think sits under the capabilities inside the strip's exposure half. */}
              {exposed.includes('thinking') && (
                <div className={styles.field} data-changed={think !== baseline.think || undefined}>
                  <label className={styles.fieldLabel} htmlFor={`${id}-think`}>
                    Think mode
                  </label>
                  <select
                    className={styles.input}
                    id={`${id}-think`}
                    value={think}
                    onChange={(event) => {
                      const mode = event.target.value as ThinkMode;
                      setThinkEdit(mode === givenThink ? undefined : mode);
                      clearRefusal();
                    }}
                  >
                    {THINK_MODES.map((mode) => (
                      <option key={mode} value={mode}>
                        {THINK_LABEL[mode]}
                      </option>
                    ))}
                  </select>
                </div>
              )}
            </>
          )
        }
        onProviderChange={(next) => {
          // The picker's select only narrows the list; the choice stays.
          if (golem !== undefined) {
            setListProvider(next);
            return;
          }
          setProvider(next);
          setSelectedID(undefined);
          setManual(null);
          setCompletedName(null);
          clearRefusal();
        }}
        strip={modelStrip}
        onSelect={select}
        onChecked={(model) => {
          if (shortfalls(model).length > 0 || discovery?.pending.has(model.provider)) return;
          const identity = modelID(cardRole(model));
          select(model);
          setChecked({ identity, epoch: discovery?.epoch });
        }}
        onManual={(next, commitName) => {
          // Leaving the name field hands back the declaration it had; declaring
          // the name again starts a new one, from what is staged as the first did.
          const named =
            next !== null && !!commitName && (next.model !== completedName || next !== manual);
          if (next === null || commitName) setCompletedName(next?.model ?? null);
          if (next === null) setManual(null);
          else {
            // Match only a completed name: a staged selector may be a prefix
            // of the one being typed.
            const stagedSelector = named
              ? selectorAuthority({ provider, modelName: next.model }, draft.changes)
              : undefined;
            // Never add this route's floor to what is staged on its behalf.
            const caps = stagedSelector ? declaredBy(stagedSelector) : canonicalCaps(next.caps);
            // The key moves with the declaration, so a later edit never re-seeds it.
            setManual({ ...next, caps });
            setSeenKey(declarationKey(caps));
            if (stagedSelector !== undefined || (named && next !== manual)) {
              const start: DraftValues = {
                exposed: stagedSelector ? canonicalCaps(stagedSelector.exposedCaps) : caps,
                think: stagedSelector?.thinkMode ?? '',
                declared: caps,
              };
              setExposed(start.exposed);
              setArrivalExposed(start.exposed);
              setThinkEdit(undefined);
              setDrawn(start);
              setAckDrops(false);
              setAckUnknown(false);
            } else if (manual !== null && !sameCaps(manual.caps, caps)) {
              // One box: what it declares is exposed, what it withdraws is not.
              setExposed(followCaps(exposed, manual.caps, caps));
              setArrivalExposed(followCaps(arrivalExposed, manual.caps, caps));
              if (!caps.includes('thinking')) setThinkEdit('');
              setAckDrops(false);
              setAckUnknown(false);
            }
          }
          if (next !== null) setSelectedID(undefined);
          clearRefusal();
        }}
      />

      {/* One notice for one fact: this model is shared. Two paragraphs with two
          subjects, each naming its model — the fork is about the model the row
          HOLDS (siblings keep it); the reach is about the model chosen ABOVE
          (its abilities and Think belong to it, so an edit reaches whatever
          uses it, falls back to it or is defined on it: [W4-8]/[W5-2]/[W5-4],
          Think reaching the applied siblings only through an override). */}
      {golem === undefined &&
      ((source === current &&
        current !== null &&
        assignedSiblings.length > 0 &&
        !changeShared &&
        !creating) ||
        reachShown !== undefined) ? (
        <div className={styles.disclosure} data-tone="caution">
          {source === current &&
            current !== null &&
            assignedSiblings.length > 0 &&
            !changeShared &&
            !creating && (
              <p className={styles.disclosureText}>
                {boldList([useCase, ...assignedSiblings])} run on {current.modelName}. Picking a
                different model here changes <strong>{useCase} only</strong>;{' '}
                {listUseCases(assignedSiblings)} {agrees(assignedSiblings, 'keeps', 'keep')}{' '}
                {current.modelName}.
              </p>
            )}
          {reachShown !== undefined && (
            <p className={styles.disclosureText}>
              {reachClauses(reachShown)}.{' '}
              {thinkEveryReach ? (
                <>
                  The abilities and Think mode above belong to the model, so the change reaches them
                  too.
                </>
              ) : (
                <>
                  The abilities above belong to the model, so the change reaches them too; Think
                  applies to this route
                  {thinkReach.length === 0 ? (
                    ' only'
                  ) : thinkReach.length === 1 ? (
                    <> and {boldList(thinkReach)}</>
                  ) : (
                    <>, {boldList(thinkReach)}</>
                  )}
                  .
                </>
              )}
            </p>
          )}
        </div>
      ) : null}

      {/* Staging is refused while any of these stand. */}
      {windowConflicts.map(({ tokens, names }) => (
        <div key={tokens} className={styles.disclosure} data-tone="blocking">
          <p className={styles.disclosureText}>
            <strong>{listUseCases(names)}</strong> already {agrees(names, 'sets', 'set')} the
            context window to <strong>{tokens.toLocaleString('en-US')}</strong> on this model; a
            route joining it cannot declare a different one.{windowRemedy(tokens)}
          </p>
        </div>
      ))}
      {capsConflict !== null && (
        <div className={styles.disclosure} data-tone="blocking">
          <p className={styles.disclosureText}>
            <strong>{listUseCases(capsConflict.names)}</strong> already{' '}
            {agrees(capsConflict.names, 'exposes', 'expose')}{' '}
            <strong>{capsConflict.caps.join(', ')}</strong> on this model; a route joining it cannot
            expose a different set.
          </p>
        </div>
      )}
      {thinkConflicts.map(({ mode, names }) => (
        <div key={mode} className={styles.disclosure} data-tone="blocking">
          <p className={styles.disclosureText}>
            <strong>{listUseCases(names)}</strong> already {agrees(names, 'sets', 'set')} Think to{' '}
            <strong>{mode}</strong> on this model; a route joining it cannot set a different Think
            mode.
          </p>
        </div>
      ))}

      {/* Staging is refused until this is acknowledged. */}
      {unknownUseCases.length > 0 && (
        <div className={styles.disclosure} data-tone="caution">
          {narrowingText !== null && <p className={styles.disclosureText}>{narrowingText}</p>}
          <p className={styles.disclosureText}>
            Firn has <strong>no requirements on record for {listUseCases(unknownUseCases)}</strong>,
            so it cannot tell whether{' '}
            {agrees(
              unknownUseCases,
              'it still has what it needs',
              'they still have what they need'
            )}
            . Mark <strong>Apply anyway</strong> to accept that.
          </p>
          <label
            className={styles.checkbox}
            data-changed={now.ackUnknown !== was.ackUnknown || undefined}
          >
            <input
              className={styles.checkboxInput}
              type="checkbox"
              checked={now.ackUnknown}
              onChange={(event) => {
                setAckUnknown(event.target.checked);
                setAckedFor([...unknownUseCases]);
                clearRefusal();
              }}
            />
            <span className={styles.checkboxBox} aria-hidden="true" />
            <span className={styles.checkboxText}>Apply anyway</span>
          </label>
        </div>
      )}

      {drops.length > 0 && (
        <div className={styles.disclosure} data-tone="blocking">
          <p className={styles.disclosureText}>
            {dropNotice(source?.hasThinkTags === true, source?.hasSlots === true)}
          </p>
          <p className={styles.disclosureText}>
            They live in the configuration file and are not shown here. Golem confirms exactly what
            goes when you apply.
          </p>
          <label
            className={styles.checkbox}
            data-changed={now.ackDrops !== was.ackDrops || undefined}
          >
            <input
              className={styles.checkboxInput}
              type="checkbox"
              checked={ackDrops}
              onChange={(event) => {
                setAckDrops(event.target.checked);
                clearRefusal();
              }}
            />
            <span className={styles.checkboxBox} aria-hidden="true" />
            <span className={styles.checkboxText}>Remove them and continue</span>
          </label>
        </div>
      )}

      {/* [#480] After the drop question, so its "Remove them" never reads as
          covering these: go-llm asks nothing for them, so neither does this. */}
      {pricingNotice !== '' && (
        <div className={styles.disclosure} data-tone="caution">
          <p className={styles.disclosureText}>{pricingNotice}</p>
        </div>
      )}

      {/* [W4-7] A required cap the model lacks is named, never ticked for the
          user: the tick is an assertion go-llm takes as truth. [#311] One the
          model declares was unticked here: that is a removal from every route
          on the selector, named with the route it breaks and how that route
          reaches the model. */}
      {facts !== null && short.length > 0 && (
        <div className={styles.disclosure} data-tone="blocking">
          {removed.length > 0 && (
            <p className={styles.disclosureText}>
              Unticking <strong>{removed.map(({ cap }) => cap).join(', ')}</strong> takes{' '}
              {removed.length === 1 ? 'it' : 'them'} from every route on{' '}
              <strong>{facts.model}</strong>: {shortfallLine(removed)}.
            </p>
          )}
          {lacking.length > 0 && (
            <p className={styles.disclosureText}>
              <strong>{facts.model}</strong>{' '}
              {manual !== null ? 'does not declare' : 'answers no for'}{' '}
              <strong>{lacking.map(({ cap }) => cap).join(', ')}</strong>: {shortfallLine(lacking)}.
              Pick a model that does
              {markSuffix(lacking, manual !== null ? 'declare' : 'state')}.
            </p>
          )}
          {unverified.length > 0 && (
            <p className={styles.disclosureText}>
              <strong>{facts.model}</strong> is not verified for{' '}
              <strong>{unverified.map(({ cap }) => cap).join(', ')}</strong>:{' '}
              {shortfallLine(unverified)}. Pick a model that is
              {markSuffix(unverified, 'state')}.
            </p>
          )}
        </div>
      )}

      {/* [W5-1] Nothing ticked is not "nothing exposed": go-llm derives the
          model type's defaults for an empty list. Said here, before Done refuses. */}
      {facts !== null && exposed.length === 0 && (
        <div className={styles.disclosure} data-tone="blocking">
          <p className={styles.disclosureText}>{EMPTY_EXPOSURE}</p>
        </div>
      )}

      {/* Mounted before any refusal; only this region announces the result. */}
      <span className={styles.srOnly} role="alert" aria-atomic="true">
        {liveRefusal}
      </span>

      {/* What Done would stage, said before it is pressed: the same facts
          `unstaged` reads, so an edit undone by hand reads as no change. */}
      {/* #490: the picker's edit-impact message, in words, naming no role and
          no chain: one fact to a line, a plain list beside the action, not a
          live region. Neither Firn feature falls back (#491), so the fallbacks
          a fork keeps matter only to the golem CLI. */}
      {golem !== undefined && unstaged && facts !== null && (
        <div className={styles.impact} id={`${id}-changes`} data-testid="golem-impact">
          <ul role="list" className={styles.impactList}>
            {candidate !== null && unchanged(candidate) ? (
              <li>
                Golem chat and commit messages keep <strong>{facts.model}</strong> via{' '}
                {facts.provider}.
              </li>
            ) : (
              <>
                <li>
                  Golem chat and commit messages will use <strong>{facts.model}</strong> via{' '}
                  {facts.provider}.
                </li>
                {pricingNotice !== '' && <li>{pricingNotice}</li>}
                <li>The golem CLI uses this setting too when it loads the same configuration.</li>
                {(current?.fallbacks?.length ?? 0) > 0 && (
                  <li>Its fallbacks are under Shared configuration.</li>
                )}
              </>
            )}
          </ul>
        </div>
      )}

      {golem === undefined && (unstaged || stagedScope) && (
        <div
          className={styles.editorChanges}
          data-testid="editor-changes"
          data-tone={changeShared ? 'caution' : undefined}
        >
          <div id={id + '-changes'}>
            <b>{unstaged ? 'Pending' : 'Staged'}</b>
            <ul role="list" className={styles.impactList}>
              {facts &&
                (copy ? (
                  <>
                    <li>
                      <code>{source?.role}</code> is shared, so <code>{useCase}</code> gets its own
                      role, <code>{newName}</code>.
                    </li>
                    <li>
                      <code>{newName}</code> will run <strong>{facts.model}</strong> from{' '}
                      {facts.provider}.
                    </li>
                  </>
                ) : (
                  <li>
                    {changeShared ? (
                      <>
                        Change <code>{source?.role}</code> for {routeNames(scopeRoutes)}
                      </>
                    ) : (
                      <>
                        <code>{useCase}</code> will use{' '}
                        <code>{naming ? newName : source?.role}</code>
                      </>
                    )}{' '}
                    with <strong>{facts.model}</strong> from {facts.provider}.
                  </li>
                ))}
              {details.map((clause) => (
                <li key={clause} data-facet="true">
                  {clause}.
                </li>
              ))}
              {facts && !chainError && (
                <li>
                  {chain.length === 0 ? (
                    'No fallbacks'
                  ) : (
                    <>
                      {copy
                        ? chain.length === 1
                          ? 'It falls back only to'
                          : 'It falls back to'
                        : 'Falls back to'}{' '}
                      {chain.map((model, i) => (
                        <Fragment key={model.role}>
                          {i ? (copy ? ', then ' : ', ') : ''}
                          <code>{model.role}</code> ({model.modelName},{' '}
                          {copy &&
                          providers.find((p) => p.name === model.provider)?.classification ===
                            'local'
                            ? 'local'
                            : model.provider}
                          )
                        </Fragment>
                      ))}
                    </>
                  )}
                  .
                </li>
              )}
              {copy && keepRoutes.length > 0 && (
                <li>
                  {routeNames(keepRoutes)}{' '}
                  {agrees(keepRoutes, 'keeps its route', 'keep their routes')}.
                </li>
              )}
              {/* Only a note that passed validation is repeated here. */}
              {copy && !noteError && (forkNote || priorNote) && (
                <li>
                  Note:{' '}
                  {forkNote ? (
                    <>
                      “<bdi>{forkNote}</bdi>”
                    </>
                  ) : (
                    'none'
                  )}
                  {priorNote && forkNote !== priorNote && (
                    <>
                      {' '}
                      (was “<bdi>{priorNote}</bdi>”)
                    </>
                  )}
                  .
                </li>
              )}
            </ul>
          </div>
          {sharedEdit && (
            <>
              <button
                className={styles.button}
                type="button"
                aria-expanded={foldOpen}
                aria-controls={id + '-scope'}
                onClick={() => setExpanded(!foldOpen)}
              >
                Change…
              </button>
              {/* An error can hold the fold open on its own. Focus inside
                  keeps it open, so correcting the field does not hide it. */}
              <fieldset id={id + '-scope'} hidden={!foldOpen} onFocus={() => setExpanded(true)}>
                <legend>Change the shared role?</legend>
                <label>
                  <input
                    type="radio"
                    name={id + '-scope'}
                    checked={!retarget}
                    onChange={() => {
                      setRetargetScope('');
                      setAckDrops(false);
                      clearRefusal();
                    }}
                  />
                  New role for {useCase} only
                </label>
                {nameField}
                {errorLine}
                {copy && (
                  <>
                    <label className={styles.field}>
                      <span className={styles.fieldLabel}>Note</span>
                      <input
                        className={styles.input}
                        value={note}
                        placeholder="What this role is for"
                        aria-invalid={!!noteError}
                        aria-describedby={
                          [
                            noteError && id + '-note-error',
                            source?.description && id + '-note-hint',
                          ]
                            .filter(Boolean)
                            .join(' ') || undefined
                        }
                        onChange={(e) => {
                          setNote(e.target.value);
                          clearRefusal();
                        }}
                      />
                    </label>
                    {source?.description && (
                      <p className={styles.fieldHint} id={id + '-note-hint'}>
                        {source.role}'s note describes {source.modelName}, so it is not copied.
                      </p>
                    )}
                    {noteError && (
                      <p className={styles.fieldError} id={id + '-note-error'}>
                        {noteError}
                      </p>
                    )}
                  </>
                )}
                {copyConflict && !roleError && (
                  <p className={styles.fieldError}>
                    A new role cannot use conflicting settings on this model. Resolve the conflict
                    above or choose another model.
                  </p>
                )}
                <label>
                  <input
                    type="radio"
                    name={id + '-scope'}
                    checked={retarget}
                    onChange={() => {
                      setExpanded(true);
                      setRetargetScope(scope);
                      setAckDrops(false);
                      clearRefusal();
                    }}
                  />
                  Change {source?.role} for {listUseCases(affectedRoutes)}
                </label>
              </fieldset>
            </>
          )}
        </div>
      )}

      {refusal.text !== '' && <p className={styles.fieldError}>{refusal.text}</p>}

      <div className={styles.editorFooter}>
        {/* Always enabled once something differs: this button IS the
            validator's entry point, and the refusal above is how the editor
            answers. The global Apply gate is held by `onUnstagedChange`, not
            by a disabled control. Focusing it reads the summary, which renders
            only while something differs. With nothing different on a retained
            route awaiting review, Done keeps that change as staged. */}
        {(unstaged || awaitingReview) && (
          <button
            type="button"
            className={`${styles.button} ${styles.primary}`}
            disabled={discovery?.checking}
            onClick={unstaged ? submit : keep}
            data-unstaged={unstaged || undefined}
            aria-describedby={unstaged ? `${id}-changes` : undefined}
          >
            {golem?.applies === true && unstaged && candidate !== null && !unchanged(candidate)
              ? 'Use model'
              : 'Done'}
          </button>
        )}
        {/* One element either way, so focus never falls to body when the
            footer flips under it: Cancel discards an edit, Close only collapses
            an editor that matches its row — nothing to stage, nothing to cancel. */}
        <button
          type="button"
          className={`${styles.button} ${styles.quiet}`}
          disabled={discovery?.checking}
          onClick={() => onClose()}
        >
          {unstaged ? 'Cancel' : 'Close'}
        </button>
        {/* §4.3: optional use cases only. The agent route is Firn's own run
            path, and the backend refuses to unbind it independently (§5.2). */}
        {/* v9 right-aligns the destructive action away from Done/Cancel. */}
        <span className={styles.grow} />
        {role !== null && useCase !== 'agent' && (
          <button
            type="button"
            className={`${styles.button} ${styles.danger}`}
            disabled={discovery?.checking}
            onClick={unassign}
          >
            Unassign
          </button>
        )}
      </div>
    </fieldset>
  );
}
