/**
 * Model routing section card (#263 spec §4.1/§4.2/§4.3, mockup v10).
 *
 * One row per use case, joined to the model its role resolves to, and a
 * subgroup for models the file defines but nothing routes.
 *
 * The row list is the union of Firn's KNOWN use cases and the ones this file
 * authors: a known use case with no route is an offer ("Assign"), not an
 * omission, and an authored use case Firn has no floor for is still a row.
 *
 * A row shows what is WAITING for Apply, not only what is applied: a staged
 * route change paints its own model, and a staged unassign paints none. Without
 * that a new assignment would read as "No model" until the write landed.
 *
 * Rows are `role="row"` inside a `role="table"` (#308): the header row names the
 * columns once for assistive technology at every width. An open row and its
 * editor share one `role="rowgroup"`, which is where the editor's `fieldset` —
 * illegal directly inside a row — has a legal home.
 */

import { useEffect, useMemo, useState, type RefObject } from 'react';
import {
  CAPABILITY_NAMES,
  type CapabilityName,
  type ModelProjection,
  type ProviderProjection,
  type RouteProjection,
  type SettingsDiagnostic,
  type ThinkMode,
} from '../../types/golem';
import {
  changeStableID,
  exposureAfter,
  answersAfter,
  roleUsers,
  stagedAnswersOf,
  type CapabilityAnswers,
  type FloorShortfall,
  floorShortfalls,
  leavingRoutes,
  losesCapabilityList,
  meetsUseCaseFloor,
  USE_CASE_FLOORS,
  overridesSelector,
  sameModelFacts,
  shortfallLine,
  withReach,
  stagedRoutes,
  type Change,
  type Draft,
  type RouteChange,
  type RouteReach,
  type ReachGroup,
  type RouteReachEntry,
  type RowMarkers,
} from '../../types/golemConfig';
import { orderModelsForDisplay } from '../../utils/golemModelOrder';
import { listUseCases } from '../../utils/listUseCases';
import { formatSettingsDiagnostic } from '../../utils/settingsDiagnostics';
import type { EditorFocusRequest } from './ApplyBar';
import { AssignList, type AssignOption } from './AssignList';
import { Cell, HeadRow, Staged, Was, type Column } from './Cell';
import styles from './GolemConfig.module.css';
import { RouteEditor } from './RouteEditor';
import { GOLEM_USE_CASE, missingSource } from './golemModel';
import { projectedRoleModels, roleChain, routeRowKey, routeUseCases } from './routingRows';
import { StatusText, type StatusTone } from './StatusText';
import { useRemeasuredRows } from './useRemeasuredRows';

/** [#318] Each table's header row and its spanning cells' `aria-colspan` read one list. */
const ROUTE_COLUMNS: readonly Column[] = [
  { label: 'Use case' },
  { label: 'Provider' },
  { label: 'Model' },
  { label: 'Think' },
  { label: 'Status' },
  { label: 'Actions', srOnly: true },
];
const DEFINED_COLUMNS: readonly Column[] = [
  { label: 'Role' },
  { label: 'Provider' },
  { label: 'Model' },
  { label: 'Actions', srOnly: true },
];

/** What a row paints: the staged intent when there is one, else the applied truth. */
interface RouteView {
  provider: string;
  model: string;
  think: ThinkMode;
  caps: readonly CapabilityName[];
  /** [#459] What the model answers once applied: the floor is judged on these. */
  answers: CapabilityAnswers;
}

/** [W6] The status sub-line: why a reached row reads Modified / Affected. */
const REACH_DETAIL: Record<RouteReach, string> = {
  edited: 'edited here',
  'same-model': 'model changes',
  fallback: 'fallback changes',
};

interface LostListShortfall {
  fallback?: string;
  short: FloorShortfall[];
}

const hasDefiniteNo = (short: FloorShortfall[]) =>
  short.some((shortfall) => shortfall.unverified !== true);

function routeStatus(
  view: RouteView | null,
  useCase: string,
  markers: RowMarkers | undefined,
  reach: RouteReach | undefined,
  sourceReplaced: boolean,
  model: ModelProjection | undefined,
  asserted: boolean,
  lostList?: LostListShortfall
): { label: string; tone: StatusTone; detail?: string } {
  // §3.3: No model and Incompatible take precedence over Modified.
  if (view === null) return { label: 'No model', tone: 'dim' };
  const primary = floorShortfalls(view.answers, [useCase]);
  // Apply always checks the agent and checks primaries the draft changes.
  // Their definite failure takes precedence over an unverified fallback.
  const checkPrimary =
    useCase === GOLEM_USE_CASE ||
    sourceReplaced ||
    markers?.modified === true ||
    reach !== undefined;
  const loss = checkPrimary && hasDefiniteNo(primary) ? undefined : lostList;
  const short = loss?.short ?? primary;
  if (short.length > 0) {
    // #493: what is missing, as visible text. A row the draft changes is one
    // Apply refuses; one it leaves alone already falls short, and Apply no
    // longer refuses an unrelated edit for it, so it only warns. [#459] A
    // missing answer is not verified, never incompatible.
    const changes =
      lostList !== undefined ||
      sourceReplaced ||
      markers?.modified === true ||
      markers?.affected === true ||
      reach !== undefined;
    const subject = loss?.fallback === undefined ? '' : `fallback ${loss.fallback} `;
    const sources = short.flatMap(({ cap, unverified }) => {
      if (unverified) return [];
      if (loss) return ['after removing the capability list'];
      if (asserted) return ['omitted from the staged capabilities'];
      const source = missingSource(
        cap,
        model?.capabilityFacts.evidence.find((entry) => entry.capability === cap)
      );
      return source ? [source] : [];
    });
    const reason = [...new Set(sources)].join(' · ');
    return {
      label: hasDefiniteNo(short) ? 'Incompatible' : 'Not verified',
      tone: changes ? 'bad' : 'warn',
      detail: `${subject}needs ${short.map(({ cap }) => cap).join(', ')}${reason ? ` · ${reason}` : ''}`,
    };
  }
  const detail = reach === undefined ? undefined : REACH_DETAIL[reach];
  // Review outranks the reach labels, but the row still says how it is reached.
  if (markers?.needsReview === true) return { label: 'Needs review', tone: 'warn', detail };
  if (markers?.modified === true) return { label: 'Modified', tone: 'warn', detail };
  // A profile or blank source has nothing applied underneath it, so every
  // populated row is a pending change — "its own values stay" would be false,
  // so Affected yields, and no sub-line contradicts the label.
  if (sourceReplaced) return { label: 'Modified', tone: 'warn' };
  // [W6] Reached through a fallback only: the row's own values stay.
  if (markers?.affected === true) return { label: 'Affected', tone: 'info', detail };
  return { label: 'Ready', tone: 'ok' };
}

/** Canonical order over both sides, as every capability list on this surface reads. */
const capDiff = (
  before: readonly CapabilityName[],
  after: readonly CapabilityName[]
): { added: CapabilityName[]; removed: CapabilityName[]; all: CapabilityName[] } => ({
  added: CAPABILITY_NAMES.filter((cap) => after.includes(cap) && !before.includes(cap)),
  removed: CAPABILITY_NAMES.filter((cap) => before.includes(cap) && !after.includes(cap)),
  all: CAPABILITY_NAMES.filter((cap) => before.includes(cap) || after.includes(cap)),
});

/** `Think becomes auto` / `Think is cleared`, or null when Think does not change. */
const thinkClause = (think: ThinkMode | null, owner = ''): string | null =>
  think === null
    ? null
    : think === ''
      ? `${owner}Think is cleared`
      : `${owner}Think becomes ${think}`;

/**
 * [W6] One sentence per reached row saying HOW the staged change reaches it.
 * An edited row names what its model also serves; a same-model row describes
 * ITS OWN before/after (two roles on one selector may start from different
 * baselines, so the group's union would overstate one of them); a fallback
 * row describes the model in its chain, never a first-hop order (chains are
 * A → B → X).
 */
function reachSentence(
  useCase: string,
  entry: RouteReachEntry,
  own: { added: CapabilityName[]; removed: CapabilityName[]; think: ThinkMode | null }
): string {
  const { group } = entry;
  switch (entry.reach) {
    case 'edited': {
      // Co-edited routes on the same selector carry their own `edited` badge and
      // sentence, so this names only what the change REACHES beyond the edits.
      const clauses = [
        group.sameModel.length > 0 ? `also serves ${listUseCases(group.sameModel)}` : '',
        group.fallback.length > 0 ? `is the fallback for ${listUseCases(group.fallback)}` : '',
      ].filter((clause) => clause !== '');
      return clauses.length === 0
        ? 'You edited this route.'
        : `You edited this route. The model ${clauses.join(' and ')}.`;
    }
    case 'same-model': {
      const caps = [
        own.added.length > 0 ? `gets ${listUseCases(own.added)} too` : '',
        own.removed.length > 0 ? `loses ${listUseCases(own.removed)}` : '',
      ]
        .filter((clause) => clause !== '')
        .join(' and ');
      const think = thinkClause(own.think);
      // A same-model row is one whose own values change, so one clause is always
      // non-empty; the last arm keeps the sentence honest should that ever not hold.
      const body =
        caps === ''
          ? (think ?? "the model's configuration changes")
          : `capabilities belong to the model, so it ${caps}${think === null ? '' : `, and ${think}`}`;
      return `Same model as ${listUseCases(group.edited.map((edit) => edit.useCase))} — ${body}.`;
    }
    case 'fallback': {
      // The delta of the roles in THIS row's chain, never the group's union.
      const delta = group.fallbackDeltas.get(useCase);
      const lead = `${group.model} is in this route's fallback chain — `;
      if (delta === undefined) return `${lead}its configuration changes.`;
      const caps = [
        delta.addedCaps.length > 0 ? `now have ${listUseCases(delta.addedCaps)}` : '',
        delta.removedCaps.length > 0 ? `lose ${listUseCases(delta.removedCaps)}` : '',
      ]
        .filter((clause) => clause !== '')
        .join(' and ');
      const parts = [
        caps === '' ? '' : `it will ${caps}`,
        thinkClause(delta.think, 'its ') ?? '',
      ].filter((part) => part !== '');
      return parts.length ? `${lead}${parts.join(', and ')}.` : `${lead}its model changes.`;
    }
  }
}

export interface RoutingCardProps {
  routes: RouteProjection[];
  models: ModelProjection[];
  providers: ProviderProjection[];
  /** The raw draft: its source, and the base the editor's preview stages onto. */
  draft: Draft;
  /**
   * The draft's changes AS PROJECTED (`projectDraft().changes`) — never
   * `draft.changes`. A selector group is rebuilt from its last authority, so
   * the raw change a row was staged with can differ from the one Apply sends;
   * painting the raw one would show the user a request that does not exist.
   */
  changes: readonly Change[];
  /** Route-identity row markers from `projectDraft`. */
  rows: ReadonlyMap<string, RowMarkers>;
  /** Role-identity row markers from `projectDraft`. */
  roleRows: ReadonlyMap<string, RowMarkers>;
  /**
   * Staged use case → the use cases the backend asks the user to confirm for
   * it (`projectDraft`'s `selectorUseCases`), wider than what the change
   * alters. A row reads it to find the staged change on its own model whose
   * values it paints (`governingChange`).
   */
  selectorUseCases: ReadonlyMap<string, readonly string[]>;
  /** [W6] Use case → how a staged model change reaches its row (`projectDraft`). */
  routeReach: ReadonlyMap<string, RouteReachEntry>;
  /** [W6] Every staged selector group (`projectDraft`): a row's refusal is explained from the groups that reach it. */
  reachGroups: readonly ReachGroup[];
  diagnostics: readonly SettingsDiagnostic[];
  /** False while the document is Limited, Invalid, or otherwise unwritable. */
  editable: boolean;
  /** The Apply bar asking for one of this card's editors (§3.3 chips). */
  focusRequest?: EditorFocusRequest | null;
  /** `keep` accepts retained changes in place, clearing their Needs review. */
  onStage: (changes: Change[], drop: string[], keep?: Change[]) => void;
  onUnstagedChange: (rowKey: string, unstaged: boolean) => void;
  /**
   * [#490] Shared configuration is a fold, closed by default on the page. The
   * workspace owns its state (it outlives a remount); rendered on its own the
   * card starts open.
   */
  open?: boolean;
  onToggle?: () => void;
  /** Why nothing here can be edited, as visible text; '' when it can. */
  lockReason?: string;
  /**
   * [#490] Why the agent route editor may not stage right now: the Golem
   * model picker holds an unfinished choice for the same route. '' when it may.
   */
  agentStageBlocked?: string;
}

/** The DOM id of the Shared configuration fold. */
export const SHARED_BODY_ID = 'golem-config-shared-body';

/** The DOM id of a defined-model row: a `role-remove` chip's only target. */
const definedRowId = (role: string): string => `golem-defined-row-${role}`;

// Only called for roles the draft no longer reaches. Apply checks each removal
// in role-name order, so keep Remove gated on the returned projection even
// when the last parent is staged for removal.
function removalReason(
  model: ModelProjection,
  routes: readonly RouteProjection[],
  roleRows: ReadonlyMap<string, RowMarkers>
): string {
  if (model.removable) return '';
  const parents = model.fallbackFor?.filter((role) => !roleRows.get(role)?.modified);
  const direct = routes.filter((route) => route.role === model.role).map((route) => route.useCase);
  const reasons = [];
  if (parents?.length) reasons.push(`Fallback for ${parents.join(', ')}`);
  if (direct.length) reasons.push(`Routed from ${direct.join(', ')} until Apply`);
  if (!parents?.length && (model.fallbackFor?.length || direct.length))
    reasons.push('Remove becomes available after Apply');
  return reasons.join(' · ');
}

export function RoutingCard({
  routes,
  models,
  providers,
  draft,
  changes,
  rows,
  roleRows,
  selectorUseCases,
  routeReach,
  reachGroups,
  diagnostics,
  editable,
  focusRequest = null,
  onStage,
  onUnstagedChange,
  open: foldOpen,
  onToggle,
  lockReason = '',
  agentStageBlocked = '',
}: RoutingCardProps) {
  const [ownFold, setOwnFold] = useState(true);
  const shared = foldOpen ?? ownFold;
  const toggleShared = onToggle ?? (() => setOwnFold((current) => !current));
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  /**
   * [#490] Use case → the name for its editor's filter: the Golem model
   * picker's pointer hands a name it does not list to the agent route editor,
   * open or not. The request's nonce makes a repeated name a new request.
   */
  const [queries, setQueries] = useState<ReadonlyMap<string, { query: string; nonce: number }>>(
    new Map()
  );
  /** A fresh object per request, so a repeated chip click focuses again. */
  const [pendingFocus, setPendingFocus] = useState<{ elementId: string } | null>(null);
  /**
   * #284: the staging announcement must outlive the editor that produced it,
   * so the live region is the card's, mounted for the card's whole life.
   */
  const [announcement, setAnnouncement] = useState('');
  const firnTableRef = useRemeasuredRows();
  const otherTableRef = useRemeasuredRows();
  const definedTableRef = useRemeasuredRows();
  /**
   * The row a jump just landed on, for ~1.4s (ruling 7), held as the change
   * identity `route:<useCase>` / `role:<role>`. [X11] Both namespaces flash, and a
   * use case and a model role may legally share a name, so the namespace rides
   * along rather than the bare name. [K4] So does the request's nonce: a SECOND
   * jump to the same row inside the flash window is otherwise an identical
   * `setFlash`, which React bails out of — the attribute never changes and the row
   * the user asked for twice flashes once. [N3] The two live in separate fields
   * rather than one `<key>#<nonce>` string: `#` is a legal identifier character.
   */
  const [flash, setFlash] = useState<{ key: string; nonce: number } | null>(null);
  const flashNonce = (key: string): number | undefined =>
    flash?.key === key ? flash.nonce : undefined;
  /** [W4-3] The defined-model row whose Assign list is open — one at a time — by role. */
  const [assigning, setAssigning] = useState<string | null>(null);
  /**
   * [W4-3] Use case → the defined model its editor opens on, from the Assign
   * list. Read once, when the editor mounts; cleared when that editor closes.
   */
  const [preselect, setPreselect] = useState<ReadonlyMap<string, ModelProjection>>(new Map());

  // More than one row may be expanded at once: collapsing an editor outside
  // its explicit actions would silently discard unstaged fields (§4.6a).
  const openEditor = (useCase: string, elementId: string) => {
    setOpen((current) => (current.has(useCase) ? current : new Set(current).add(useCase)));
    setPendingFocus({ elementId });
    setAnnouncement('');
  };

  /**
   * [C22] `elementId` is the control focus returns to — the row's Edit button,
   * so Cancel lands back where the editor was opened from.
   */
  const close = (useCase: string, elementId?: string) => {
    setOpen((current) => {
      if (!current.has(useCase)) return current;
      const next = new Set(current);
      next.delete(useCase);
      return next;
    });
    setPreselect((current) => {
      if (!current.has(useCase)) return current;
      const next = new Map(current);
      next.delete(useCase);
      return next;
    });
    setQueries((current) => {
      if (!current.has(useCase)) return current;
      const next = new Map(current);
      next.delete(useCase);
      return next;
    });
    if (elementId !== undefined) setPendingFocus({ elementId });
  };

  // Named `announceStaged`, not `staged`: the row map below already binds
  // `staged` to the row's Change (`stagedFor(useCase)`), and that shadow
  // would silently turn the handler call into a call on a Change object.
  const announceStaged = (useCase: string, editorId: string, message: string) => {
    setAnnouncement(message);
    close(useCase);
    setPendingFocus({ elementId: `${editorId}-edit` });
  };

  // Two effects, because the editor does not exist until the open state has
  // committed: the first expands the row, the second focuses what that commit
  // mounted. A `role-remove` chip has no editor at all, so it lands on the
  // defined-model row itself.
  useEffect(() => {
    // [A1] The shared boundary: a request can never open editable controls on a
    // locked, consenting, busy, Limited/Invalid or read-only surface.
    if (focusRequest === null || !editable) return;
    const separator = focusRequest.changeId.indexOf(':');
    const namespace = focusRequest.changeId.slice(0, separator);
    const name = focusRequest.changeId.slice(separator + 1);
    if (namespace === 'role') {
      // [X11] A `role-remove` chip has no editor, so the defined-model row itself is
      // the target — and it flashes like any other landed jump.
      setPendingFocus({ elementId: definedRowId(name) });
      setFlash({ key: `role:${name}`, nonce: focusRequest.nonce });
      const roleTimer = window.setTimeout(() => setFlash(null), 1400);
      return () => window.clearTimeout(roleTimer);
    }
    if (namespace !== 'route') {
      setFlash(null); // the jump landed in the other card: no stale flash here
      return;
    }
    const index = routeUseCases(routes).indexOf(name);
    if (index < 0) return;
    const editorId = `golem-route-editor-${index}`;
    const query = focusRequest.query;
    if (query !== undefined)
      setQueries((current) => new Map(current).set(name, { query, nonce: focusRequest.nonce }));
    openEditor(name, `${editorId}-filter`); // the Model field, not the fieldset
    // [C26] Never interpolate an identifier into a selector (quotes are legal in
    // use-case names); the row carries an index-derived id instead.
    // `scrollIntoView` is optional-called because jsdom does not implement it.
    document.getElementById(`${editorId}-row`)?.scrollIntoView?.({ block: 'center' });
    setFlash({ key: `route:${name}`, nonce: focusRequest.nonce });
    const timer = window.setTimeout(() => setFlash(null), 1400);
    return () => window.clearTimeout(timer);
    // Routes are stable for the life of one card mount (the workspace remounts
    // it when the document moves), so the request alone drives this.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusRequest]);

  useEffect(() => {
    if (pendingFocus === null) return;
    document.getElementById(pendingFocus.elementId)?.focus();
    setPendingFocus(null);
  }, [pendingFocus]);

  const byRole = new Map(models.map((model) => [model.role, model]));
  const byUseCase = new Map(routes.map((route) => [route.useCase, route.role]));
  // Grouped by provider in the providers card's own order, then role-alpha —
  // the one reading order every model list on this surface shares.
  const users = roleUsers({ routes, models }, changes);
  const sharedChanges = changes.filter(
    (change): change is RouteChange => change.kind === 'route' && !!change.changeRole
  );
  const projectedModels = projectedRoleModels(models, sharedChanges);
  const unrouted = orderModelsForDisplay(
    models.filter((model) => users.get(model.role)?.length === 0),
    providers
  );
  const sourceReplaced = draft.source.kind !== 'applied';
  // One object per document: the editor caches its per-card verdicts on it.
  const base = useMemo(() => ({ routes, models }), [routes, models]);

  const stagedFor = (useCase: string): Change | undefined =>
    changes.find((change) => changeStableID(change) === `route:${useCase}`);
  /** As the user staged it (`draft.changes`), before projection coalesces it. */
  const rawStaged = (useCase: string): Change | undefined =>
    draft.changes.find((change) => changeStableID(change) === `route:${useCase}`);
  /** The staged route changes by use case, once per render (every row reads it). */
  const stagedByUseCase = stagedRoutes(changes);

  /**
   * [W4-1][#315] The staged route change whose selector `applied` shares, and
   * whether its group is an OVERRIDE (a change onto the model its use case
   * already has — the full facts, as the backend classifies it). It decides
   * the row's Think: written selector-wide only by an override
   * (SetRoleOverrides) — a role joining the selector leaves a neighbour with
   * no staged change of its own alone (a staged neighbour takes the group's
   * coalesced Think, on its own row). Capabilities follow Apply's own rule
   * instead (`exposureAfter`, #512). A sibling the projection marks only
   * through its ROLE — the
   * source role a retarget forks away from, a fallback chain — keeps every
   * applied value: §5.2b, siblings never change silently.
   */
  const governingChange = (
    useCase: string,
    applied: ModelProjection | null
  ): { change: RouteChange; override: boolean } | undefined => {
    if (applied === null) return undefined;
    const group: RouteChange[] = [];
    for (const [stagedUseCase, affected] of selectorUseCases) {
      if (!affected.includes(useCase)) continue;
      const change = stagedFor(stagedUseCase);
      if (
        change?.kind === 'route' &&
        !change.role &&
        change.modelFacts.provider === applied.provider &&
        change.modelFacts.model === applied.modelName
      )
        group.push(change);
    }
    if (group.length === 0) return undefined;
    return {
      change: group[0],
      override: overridesSelector(base, group, {
        provider: applied.provider,
        model: applied.modelName,
      }),
    };
  };

  const assignId = (index: number): string => `golem-defined-assign-${index}`;

  /**
   * [W4-3] Every use case, with why this model cannot take it — the verdict the
   * picker gives a card, from the same helpers. An open editor is listed
   * disabled rather than re-seeded: re-seeding would drop its unstaged fields.
   */
  const assignOptions = (model: ModelProjection): AssignOption[] =>
    routeUseCases(routes).map((useCase) => {
      if (open.has(useCase)) return { useCase, reason: 'editor open' };
      return {
        useCase,
        reason: shortfallLine(floorShortfalls(answersAfter(base, draft.changes, model), [useCase])),
      };
    });

  /** Choosing a use case opens ITS editor on this model — the Edit path, seeded. */
  const assignTo = (model: ModelProjection, useCase: string) => {
    const editorId = `golem-route-editor-${routeUseCases(routes).indexOf(useCase)}`;
    setPreselect((current) => new Map(current).set(useCase, model));
    setAssigning(null);
    openEditor(useCase, editorId);
    document.getElementById(`${editorId}-row`)?.scrollIntoView?.({ block: 'center' });
  };

  /** Close this row's list if it is the open one, without touching another row's. */
  const dropAssign = (role: string) => setAssigning((open) => (open === role ? null : open));

  /** Escape or a second press: the list unmounts and focus returns to the trigger it opened from. */
  const closeAssign = (index: number) => {
    setAssigning(null);
    setPendingFocus({ elementId: `${assignId(index)}-trigger` });
  };

  const rowDiagnostics = (useCase: string) =>
    diagnostics.filter(
      (diagnostic) => diagnostic.subjectKind === 'use_case' && diagnostic.subjectName === useCase
    );
  /**
   * [#311][#338] The backend refuses an ineligible route on the USE CASE whose
   * floor fails. On that row, say what fails and how the route reaches the
   * staged model — the same clause the editor's pre-check and the picker's
   * blocked card use — from EVERY staged group that GATES this row and falls
   * short of its floor, not only the one the row's marker names (a route
   * edited onto an eligible model can still be broken by an override on a
   * selector it falls back to, and a join that changes nothing anyone can see
   * still gates the routes its selector's roles reach).
   */
  const rowDiagnosticText = (useCase: string, diagnostic: SettingsDiagnostic): string => {
    const { text } = formatSettingsDiagnostic(
      diagnostic.code,
      diagnostic.subjectKind,
      diagnostic.subjectName
    );
    if (diagnostic.code !== 'eligibility_ineligible' && diagnostic.code !== 'eligibility_unknown')
      return text;
    const clauses = reachGroups.flatMap((group) => {
      // Gate membership, not displayed change: a join onto an owned selector
      // with the owner's own exposure changes nothing anyone can see and still
      // gates every route the selector's roles reach.
      if (!group.governed.includes(useCase)) return [];
      const short = withReach(
        floorShortfalls(group.answers, [useCase]),
        base,
        { provider: group.provider, model: group.model },
        group.edited.map((edit) => edit.useCase)
      );
      return short.length === 0 ? [] : [shortfallLine(short)];
    });
    return clauses.length === 0 ? text : `${text} ${clauses.join('; ')}.`;
  };

  /** One route row and its detail rows, as one table renders it. */
  const renderRoute = (useCase: string, index: number) => {
    const role = byUseCase.get(useCase) ?? null;
    const applied = role === null ? null : (byRole.get(role) ?? null);
    const own = stagedFor(useCase);
    const staged = own ?? sharedChanges.find((change) => change.changeRole === role);
    const governing = staged === undefined ? governingChange(useCase, applied) : undefined;
    const view: RouteView | null =
      staged?.kind === 'route'
        ? {
            provider: staged.modelFacts.provider,
            model: staged.modelFacts.model,
            think: staged.thinkMode,
            caps: staged.exposedCaps,
            answers: stagedAnswersOf(base, changes, staged),
          }
        : staged?.kind === 'route-unassign' || applied === null
          ? null
          : {
              provider: applied.provider,
              model: applied.modelName,
              think: governing?.override === true ? governing.change.thinkMode : applied.thinkMode,
              // [#512] The group's exposure only where Apply writes it onto
              // the selector: a join it sends without a list leaves this
              // role on its own set. Never empty: the editor and both
              // request parsers refuse an empty exposure [W5-1].
              caps: exposureAfter(base, changes, applied),
              answers: answersAfter(base, changes, applied),
            };
    const markers = rows.get(useCase);
    const reach = routeReach.get(useCase);
    const expanded = open.has(useCase);
    const editorId = `golem-route-editor-${index}`;
    const notices = rowDiagnostics(useCase);
    /**
     * The routes this row's APPLIED model also serves after Apply, from
     * the fallback-inclusive `routedUseCases` — "also serves" is true of a
     * fallback route, where RouteEditor's fork notice ("run on") names
     * the assigned routes only (`usedByOf`). For any ONE row the two are
     * never on screen together, since this marker hides while that row
     * is expanded.
     * While a RETARGET is staged the row paints another model and this
     * coupling belongs to the one being replaced, so the marker is
     * suppressed; an override paints the applied model, whose coupling
     * holds. [W6] A sibling this draft routes DIRECTLY off the model leaves
     * (`leavingRoutes`: a retarget rewrites its role, a fork copies it away);
     * one that reaches the model only through its chain stays — a retarget
     * keeps its role's fallbacks — and an unassign leaves every chain.
     */
    const paintsAnotherModel =
      staged?.kind === 'route' &&
      (applied === null ||
        staged.modelFacts.provider !== applied.provider ||
        staged.modelFacts.model !== applied.modelName);
    const leaving = applied === null ? undefined : leavingRoutes(base, stagedByUseCase, applied);
    const shownUsers =
      staged?.kind === 'route'
        ? (staged.role ?? staged.changeRole ?? (staged.newRole ? null : role))
        : role;
    const shared =
      !shownUsers ||
      (paintsAnotherModel && staged?.kind === 'route' && !staged.role && !staged.changeRole)
        ? []
        : (users.get(shownUsers) ?? []).filter(
            (other) =>
              other !== useCase &&
              (shownUsers !== role || leaving?.has(other) !== true) &&
              stagedFor(other)?.kind !== 'route-unassign'
          );
    /**
     * [W6] The coupling fact stays wherever the reach sentence does not
     * already name it: an edited row's sentence names the same-model and
     * fallback routes its change reaches; a same-model row's names the
     * edited routes; a fallback row's sentence is about ANOTHER model, so
     * its own model's siblings all stay.
     */
    const named =
      reach === undefined
        ? []
        : reach.reach === 'edited'
          ? [...reach.group.sameModel, ...reach.group.fallback]
          : reach.reach === 'same-model'
            ? reach.group.edited.map((edit) => edit.useCase)
            : [];
    const unsaid = shared.filter((other) => !named.includes(other));
    // Ruling 7: one `WAS` line per field whose APPLIED value differs — `applied`
    // being the DRAFT BASE row [A2]. [C23] `data-changed` follows the projected
    // row marker — the shipped definition of "this row has a staged change" — so
    // think-only, exposure-only and assign-into-empty changes mark the row too. [C5] Only
    // `modified`: `keyStaged` is set on PROVIDER rows alone, so the disjunct this
    // line used to carry could never be true here.
    const changed = markers?.modified === true;
    const wasModel =
      staged?.kind === 'route' && applied !== null && staged.modelFacts.model !== applied.modelName
        ? applied.modelName
        : null;
    const wasProvider =
      staged?.kind === 'route' &&
      applied !== null &&
      staged.modelFacts.provider !== applied.provider
        ? applied.provider
        : null;
    /** The think mode about to land on this row: its own staged change's, or — only for an override group — the sibling's. */
    const incomingThink =
      staged?.kind === 'route'
        ? staged.thinkMode
        : governing?.override === true
          ? governing.change.thinkMode
          : undefined;
    const wasThink =
      incomingThink !== undefined && applied !== null && incomingThink !== applied.thinkMode
        ? applied.thinkMode === ''
          ? '—'
          : applied.thinkMode
        : null;
    const wasAssigned =
      staged?.kind === 'route-unassign' && applied !== null ? applied.modelName : null;
    // [W6] This row's own exposure before → after; pills only where the row's
    // own values change (edited / same-model), never on a fallback row.
    const caps =
      reach !== undefined && reach.reach !== 'fallback' && applied !== null && view !== null
        ? capDiff(applied.exposedCapabilities, view.caps)
        : null;
    const showCaps = caps !== null && (caps.added.length > 0 || caps.removed.length > 0);
    const ownThink = wasThink !== null && incomingThink !== undefined ? incomingThink : null;
    /**
     * #344: the role this row runs through, beneath its use case, so a
     * role that shares a use case's name no longer reads as a
     * contradiction with Defined models. Explicit plans know the destination
     * role before Apply. A legacy automatic fork can still mint a name.
     */
    const action = staged?.kind === 'route' ? staged : undefined;
    const targetRole = action?.role ?? action?.newRole ?? action?.changeRole;
    const keepsRole = !action || (applied !== null && sameModelFacts(applied, action.modelFacts));
    const shownRole = view === null ? null : (targetRole ?? (keepsRole ? role : null));
    const chainRole = action?.forkFrom ?? (action?.newRole ? null : (targetRole ?? role));
    const chain =
      view === null
        ? null
        : chainRole === null
          ? action?.newRole
            ? []
            : null
          : roleChain(chainRole, projectedModels, action?.modelFacts);
    const lostList = (): LostListShortfall | undefined => {
      if (!view || !applied || stagedByUseCase.size === 0 || !USE_CASE_FLOORS.has(useCase)) return;
      let unknown: LostListShortfall | undefined;
      for (const name of [applied.role, ...(chain ?? [])]) {
        const model = byRole.get(name);
        const primary = name === applied.role;
        if (!model || (primary && paintsAnotherModel)) continue;
        if (!meetsUseCaseFloor(useCase, model.capabilityFacts.caps)) continue;
        if (!losesCapabilityList(base, changes, model)) continue;
        const answers = primary ? view.answers : answersAfter(base, changes, model);
        const short = floorShortfalls(answers, [useCase]);
        if (short.length === 0) continue;
        const loss = { fallback: primary ? undefined : name, short };
        // Match Apply's worst verdict over the whole chain.
        if (hasDefiniteNo(short)) return loss;
        unknown ??= loss;
      }
      return unknown;
    };
    const target =
      staged?.kind === 'route'
        ? (byRole.get(staged.role ?? '') ??
          models.find((model) => sameModelFacts(model, staged.modelFacts)))
        : (applied ?? undefined);
    const asserted =
      (staged?.kind === 'route' ? staged : governing?.change)?.assertCapabilities !== undefined;
    const status = routeStatus(
      view,
      useCase,
      markers,
      reach?.reach,
      sourceReplaced,
      target,
      asserted,
      lostList()
    );
    const row = (
      <div
        key={`row:${useCase}`}
        id={`${editorId}-row`}
        role="row"
        data-testid={`route-row-${useCase}`}
        className={styles.row}
        data-expanded={expanded || undefined}
        data-changed={changed || undefined}
        data-mark={reach?.reach}
        data-flash={flashNonce(`route:${useCase}`)}
      >
        <Cell className={styles.useCase}>
          {/* [#490] Firn names only the consumer it has; any other key
                      reads as itself. */}
          {useCase === GOLEM_USE_CASE ? (
            <>
              <span className={styles.consumer}>Golem chat and commit messages</span>
              <small className={styles.roleLine}>{useCase}</small>
            </>
          ) : (
            useCase
          )}
          {expanded && <span className={styles.editingTag}>editing</span>}
          {shownRole !== null && (
            <small className={styles.roleLine} data-testid="route-role">
              <b>role</b>{' '}
              {shownRole !== role ? (
                <>
                  <Staged value={shownRole} />
                  {role && <Was value={role} />}
                </>
              ) : (
                shownRole
              )}
            </small>
          )}
          {/* [#490] The effective chain, read-only, each role once. */}
          {chain !== null && (
            <small className={styles.roleLine} data-testid="route-chain">
              {chain.length === 0 ? 'No fallbacks' : `Falls back to ${chain.join(', ')}`}
            </small>
          )}
          {useCase === GOLEM_USE_CASE && chain !== null && chain.length > 0 && (
            <small className={styles.roleLine}>
              Firn sends only to the first; the golem CLI uses the rest
            </small>
          )}
        </Cell>
        <Cell className={styles.providerCell}>
          {view ? (
            wasProvider !== null ? (
              <Staged value={view.provider} />
            ) : (
              view.provider
            )
          ) : (
            <span className={styles.absent}>—</span>
          )}
          {wasProvider !== null && <Was value={wasProvider} />}
        </Cell>
        <Cell className={styles.modelCell}>
          {/* The role a broken route still names is the only lead a
                      reader has for repairing it externally, so it is
                      meaningful copy rather than an inert placeholder. */}
          {view ? (
            <>
              {wasModel !== null ? <Staged value={view.model} /> : view.model}
              {/* The coupling, surfaced BEFORE the editor opens: a neutral
                          fact, the sibling names visible [W6]. Hidden while the row
                          is expanded — the editor's notice names the routes assigned
                          to the model (its fork sentence) and whatever the chosen
                          model reaches (its reach sentence) — and while the row is
                          reached (the sentence below carries it). */}
              {!expanded && unsaid.length > 0 && (
                <span className={styles.sharedMarker}>
                  {`Model also serves ${listUseCases(unsaid)}`}
                </span>
              )}
            </>
          ) : role !== null && staged?.kind !== 'route-unassign' ? (
            `role ${role} has no model`
          ) : (
            <span className={styles.absent}>—</span>
          )}
          {(wasModel ?? wasAssigned) !== null && <Was value={(wasModel ?? wasAssigned)!} />}
          {showCaps && caps !== null && (
            <span className={styles.capsRow}>
              {/* A visual echo at every width; the list carries the name for AT. */}
              <b className={styles.capsLabel} aria-hidden="true">
                Capabilities
              </b>
              <span role="list" aria-label="Capabilities" className={styles.capPills}>
                {caps.all.map((cap) => (
                  <span role="listitem" key={cap} className={styles.capPill}>
                    {caps.added.includes(cap) ? (
                      <Staged value={`+ ${cap}`} />
                    ) : caps.removed.includes(cap) ? (
                      <Staged value={`− ${cap}`} removed />
                    ) : (
                      cap
                    )}
                  </span>
                ))}
              </span>
            </span>
          )}
          {/* [W6] How the staged change reaches this row, in words — the
                      fact the editor's disclosure tells, surfaced on the row. */}
          {reach !== undefined && (
            <small className={styles.reachSentence} data-testid="reach-sentence">
              {reachSentence(useCase, reach, {
                added: caps?.added ?? [],
                removed: caps?.removed ?? [],
                think: ownThink,
              })}
            </small>
          )}
        </Cell>
        <Cell label="Think" className={styles.metaCell}>
          {view && view.think !== '' ? (
            wasThink !== null ? (
              <Staged value={view.think} />
            ) : (
              view.think
            )
          ) : (
            <span className={styles.absent}>—</span>
          )}
          {wasThink !== null && <Was value={wasThink} />}
        </Cell>
        {/* Ruling 6: an open row carries the EDITING tag beside its use
                    case, so the status column reports nothing while it edits. */}
        <Cell className={styles.statusCell}>
          {!expanded && (
            <StatusText tone={status.tone} detail={status.detail}>
              {status.label}
            </StatusText>
          )}
        </Cell>
        <Cell className={styles.actionsCell}>
          {editable && (
            <button
              type="button"
              id={`${editorId}-edit`}
              className={`${styles.button} ${styles.small}`}
              aria-expanded={expanded}
              aria-controls={editorId}
              onClick={() => openEditor(useCase, editorId)}
            >
              {role === null ? 'Assign' : 'Edit'}
              <span className={styles.srOnly}>{` route ${useCase}`}</span>
            </button>
          )}
        </Cell>
      </div>
    );

    const detail = (
      <>
        {notices.map((diagnostic, position) => (
          <div key={`${diagnostic.code}-${position}`} role="row" className={styles.detailRow}>
            <p
              role="cell"
              aria-colspan={ROUTE_COLUMNS.length}
              className={styles.rowDiagnostic}
              data-tone={diagnostic.blocking ? 'blocking' : 'caution'}
            >
              {rowDiagnosticText(useCase, diagnostic)}
            </p>
          </div>
        ))}
        {expanded && (
          <div role="row" className={styles.detailRow}>
            {/* [C21] Visual spanning is not accessible spanning: name the span. */}
            <div role="cell" aria-colspan={ROUTE_COLUMNS.length} className={styles.editorCell}>
              <RouteEditor
                // [#490] Two surfaces edit the agent route: re-seed its editor
                // when the route's raw staged change moves under it, so it never
                // compares against a row that is gone. Every path that moves it
                // waits while either editor holds unfinished input. Other routes
                // have one editor and keep the identity they always had.
                key={
                  useCase === GOLEM_USE_CASE
                    ? `${editorId}:${JSON.stringify(rawStaged(useCase) ?? null)}`
                    : editorId
                }
                id={editorId}
                useCase={useCase}
                role={role}
                current={applied}
                providers={providers}
                models={models}
                base={base}
                draft={draft}
                staged={own}
                preselect={preselect.get(useCase)}
                queryRequest={queries.get(useCase)}
                stageBlocked={useCase === GOLEM_USE_CASE ? agentStageBlocked : ''}
                rowKey={routeRowKey(useCase)}
                onStage={onStage}
                onClose={() => close(useCase, `${editorId}-edit`)}
                onUnstagedChange={onUnstagedChange}
                onStaged={(message) => announceStaged(useCase, editorId, message)}
              />
            </div>
          </div>
        )}
      </>
    );

    // Ruling 6: an open row and its editor are ONE outlined group. [C6] The wrapper's
    // key differs from the bare row's: with the same key React would reuse the row's
    // DOM node AS the group and slide a new row inside it. [X1] The discriminator is a
    // PREFIX, not a suffix: `a` and `a:group` are both legal use-case names, so a
    // suffix would let one row's group key collide with another row's key.
    return expanded || notices.length > 0 ? (
      <div
        key={`group:${useCase}`}
        role="rowgroup"
        className={expanded ? styles.editGroup : styles.noticeGroup}
      >
        {row}
        {detail}
      </div>
    ) : (
      row
    );
  };

  /** [#490] One table per group; each row keeps its index among every use case. */
  const table = (
    labelId: string,
    useCases: readonly string[],
    tableRef: RefObject<HTMLDivElement | null>
  ) => (
    <div
      ref={tableRef}
      className={`${styles.table} ${styles.routeTable}`}
      role="table"
      aria-labelledby={labelId}
    >
      <HeadRow columns={ROUTE_COLUMNS} />
      {useCases.map((useCase) => renderRoute(useCase, allUseCases.indexOf(useCase)))}
    </div>
  );
  const allUseCases = routeUseCases(routes);
  const otherUseCases = allUseCases.filter((useCase) => useCase !== GOLEM_USE_CASE);
  const routeCount = routes.length;
  const firnUses = routes.some((route) => route.useCase === GOLEM_USE_CASE) ? 1 : 0;

  return (
    <section className={styles.card} aria-labelledby="golem-config-routing">
      <div className={styles.cardHead}>
        {/* [#490] A disclosure, folded on the page: its state, the fold it
            controls, focus kept on it. The fold stays mounted, hidden. */}
        <h3 id="golem-config-routing" className={styles.cardTitle}>
          <button
            type="button"
            className={styles.foldToggle}
            aria-expanded={shared}
            aria-controls={SHARED_BODY_ID}
            onClick={toggleShared}
          >
            <span className={styles.caret} data-open={shared || undefined} aria-hidden="true" />
            Shared configuration
          </button>
        </h3>
        <span className={styles.hint}>
          {`${routeCount} route${routeCount === 1 ? '' : 's'} in this configuration; Firn uses ${firnUses}`}
        </span>
      </div>
      <div className={styles.cardBody} id={SHARED_BODY_ID} hidden={!shared}>
        {lockReason !== '' && <p className={styles.fieldHint}>{lockReason}</p>}
        {/* §4.6 bootstrap: an empty section names its prerequisite. The rows
            below still list every known use case, so the offer is visible. */}
        {models.length === 0 && (
          <p className={styles.empty}>
            Add a provider, then assign a model to each use case — nothing is routed yet.
          </p>
        )}
        <h4 id="golem-config-used-by-firn" className={styles.subgroup}>
          Used by Firn
        </h4>
        {table('golem-config-used-by-firn', [GOLEM_USE_CASE], firnTableRef)}
        <h4 id="golem-config-other-routes" className={styles.subgroup}>
          Other configured routes
        </h4>
        {table('golem-config-other-routes', otherUseCases, otherTableRef)}

        {/* [W6] The legend, only while a row is reached or every row reads Modified
            under a replaced source — never for a lone unassign, which nothing here explains. */}
        {(routeReach.size > 0 || sourceReplaced) && (
          <p className={styles.legend}>
            {
              'Modified — this route\u2019s model or values change · Affected — only what it falls back to changes · '
            }
            <em className={styles.stagedValue}>amber italic</em>
            {' — staged, not applied'}
          </p>
        )}

        <span className={styles.srOnly} role="status" aria-live="polite" aria-atomic="true">
          {announcement}
        </span>

        {unrouted.length > 0 && (
          <>
            <h4 id="golem-config-defined-models" className={styles.subgroup}>
              Defined models
            </h4>
            <p className={styles.empty}>
              A role names a model, its capabilities and fallbacks. No route reaches these roles in
              the current draft.
            </p>
            <div
              ref={definedTableRef}
              className={`${styles.table} ${styles.definedTable}`}
              role="table"
              aria-labelledby="golem-config-defined-models"
            >
              <HeadRow columns={DEFINED_COLUMNS} />
              {unrouted.map((model, index) => {
                const markers = roleRows.get(model.role);
                const listId = assignId(index);
                const reason = removalReason(model, routes, roleRows);
                const reasonId = reason ? `${listId}-reason` : undefined;
                // [C3] A row staged for removal offers nothing to route to.
                const canAssign = editable && markers?.modified !== true;
                const listOpen = canAssign && assigning === model.role;
                const row = (
                  <div
                    key={`row:${model.role}`}
                    role="row"
                    id={definedRowId(model.role)}
                    tabIndex={-1}
                    data-testid={`defined-model-row-${model.role}`}
                    className={styles.row}
                    data-expanded={listOpen || undefined}
                    // [X11] A staged `role-remove` marks its row changed like every
                    // other staged change, and a landed `role:` jump flashes it. [W6] So
                    // does a selector override that rewrites this role, with the tint a
                    // same-model route row carries — unless a removal is staged too,
                    // which is the stronger fact; the row then forfeits the same-model
                    // tint and the `model changes` sub-line alone says the override
                    // reaches it. The row carries no edge stripe (#697): its Status
                    // column says what changed.
                    data-changed={
                      markers?.modified === true || markers?.affected === true || undefined
                    }
                    data-mark={
                      markers?.affected === true && markers.modified !== true
                        ? ('same-model' satisfies RouteReach)
                        : undefined
                    }
                    data-flash={flashNonce(`role:${model.role}`)}
                  >
                    {/* [W4-3] A role and a use case may share a name (`agent`): the record
                        form says which this is, the way TYPE / THINK label their cells. */}
                    <Cell label="Role" className={styles.identifier}>
                      {model.role}
                      {model.description && (
                        <small className={styles.roleLine}>{model.description}</small>
                      )}
                      {reason && (
                        <small id={reasonId} className={styles.roleLine}>
                          {reason}
                        </small>
                      )}
                    </Cell>
                    <Cell className={styles.providerCell}>{model.provider}</Cell>
                    <Cell className={styles.modelCell}>{model.modelName}</Cell>
                    <Cell className={styles.actionsCell}>
                      {/* [W6] A selector override rewrites this role's OWN values too,
                          though nothing routes it — Modified, as a same-model route row
                          reads (Affected is reserved for rows whose values stay). Review
                          outranks the label; the sub-line rides `affected` alone, whose
                          only source is `affectedRoles` in projectDraft — the role
                          analogue of same-model — so it is kept beside a staged removal. */}
                      {(markers?.needsReview === true ||
                        markers?.modified === true ||
                        markers?.affected === true) && (
                        <StatusText
                          tone="warn"
                          detail={
                            markers?.affected === true ? REACH_DETAIL['same-model'] : undefined
                          }
                        >
                          {markers?.needsReview === true ? 'Needs review' : 'Modified'}
                        </StatusText>
                      )}
                      {/* An inline disclosure (W4-3), so no aria-haspopup: expanded +
                          controls describe it. It routes the MODEL — the backend never
                          binds the defined role itself — so the name says which model. */}
                      {canAssign && (
                        <button
                          type="button"
                          id={`${listId}-trigger`}
                          className={`${styles.button} ${styles.small}`}
                          aria-describedby={reasonId}
                          aria-expanded={listOpen}
                          aria-controls={listOpen ? listId : undefined}
                          onClick={() => (listOpen ? closeAssign(index) : setAssigning(model.role))}
                        >
                          Assign…
                          <span className={styles.srOnly}>
                            {` model ${model.modelName}, role ${model.role}`}
                          </span>
                        </button>
                      )}
                      {/* §5.2b: removal is guarded backend-side and offered only
                          for a role the projection reports as unreferenced —
                          fallback targets included. Once staged, the same
                          control takes it back: re-pressing Remove would only
                          re-stage the identity it already holds, which is no
                          undo at all. Either press closes this row's Assign
                          list for good: left merely hidden, it would remount
                          and take focus when the removal is unstaged. */}
                      {editable &&
                        model.removable &&
                        (markers?.modified === true ? (
                          <button
                            type="button"
                            className={`${styles.button} ${styles.small} ${styles.quiet}`}
                            onClick={() => {
                              dropAssign(model.role);
                              onStage([], [`role:${model.role}`]);
                            }}
                          >
                            Unstage removal
                            <span className={styles.srOnly}>{` of model role ${model.role}`}</span>
                          </button>
                        ) : (
                          <button
                            type="button"
                            className={`${styles.button} ${styles.small} ${styles.quiet}`}
                            onClick={() => {
                              dropAssign(model.role);
                              onStage([{ kind: 'role-remove', role: model.role }], []);
                            }}
                          >
                            Remove
                            <span className={styles.srOnly}>{` model role ${model.role}`}</span>
                          </button>
                        ))}
                    </Cell>
                  </div>
                );
                // [C6] The group's key differs from the row's: the same rule as the route rows.
                return listOpen ? (
                  <div key={`group:${model.role}`} role="rowgroup" className={styles.editGroup}>
                    {row}
                    <div role="row" className={styles.detailRow}>
                      {/* [C21] Name the span: every column in this table. */}
                      <div
                        role="cell"
                        aria-colspan={DEFINED_COLUMNS.length}
                        className={styles.editorCell}
                      >
                        <AssignList
                          id={listId}
                          modelName={model.modelName}
                          options={assignOptions(model)}
                          onChoose={(useCase) => assignTo(model, useCase)}
                          onClose={() => closeAssign(index)}
                        />
                      </div>
                    </div>
                  </div>
                ) : (
                  row
                );
              })}
            </div>
          </>
        )}
      </div>
    </section>
  );
}
