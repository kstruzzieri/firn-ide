/**
 * Pure model of a route edit's distance from what its row holds, consumed by
 * RouteEditor's footer. Keith's wave-6 live gate: an edit undone by hand looked
 * no different from a pending one, and Done/Cancel never said what they would
 * change. `pendingOf` names what Done would stage that the row does not hold;
 * the editor is dirty exactly when that list is non-empty. One derivation
 * (`facetsOf`) feeds it and the test oracle `snapshotOf`: every facet that
 * differs is named by a clause (the model's identity facets share one), and
 * routeEdit.test.ts pins that biconditional. A new stageable field belongs in
 * `facetsOf` first, then in `pendingOf`'s wording. Beside it, the helpers the
 * editor's notices and the model cards read: `usedByOf` for the routes a model
 * runs, `editReachOf` for who else an edit changes on the model it picks.
 */
import {
  CAPABILITY_NAMES,
  compareString,
  utf8Length,
  isOptionalModelNumber,
  type CapabilityName,
  type ModelProjection,
  type ModelType,
  type RouteProjection,
  type ThinkMode,
} from '../../types/golem';
import {
  answersAfter,
  retargetOf,
  stagedRoutes,
  floorShortfalls,
  type Change,
  type DraftBaseProjection,
  modelFactsOf,
  type EditReachGroup,
} from '../../types/golemConfig';
import { formatContextWindow } from '../../utils/formatContextWindow';

/** A hand-declared model: authoritative facts, not detected ones (§4.4). */
export interface ManualModel {
  model: string;
  /** Required before staging; `''` is "not chosen yet", never a default. */
  type: ModelType | '';
  caps: CapabilityName[];
  /**
   * [#506] The Context window field's text, as typed. Absent or blank means
   * omitted from the request, never zero; `declaredWindow` reads it.
   */
  contextWindow?: string;
}

/**
 * [#506] The Context window field as the number it stages: undefined while
 * blank, null when it is not a whole number of tokens in the range the backend
 * accepts (1 to 2147483647, `isOptionalModelNumber`). Optional commas must
 * separate groups of three digits; units, signs and exponents are refused.
 */
export const declaredWindow = (text: string | undefined): number | undefined | null => {
  const trimmed = (text ?? '').trim();
  if (trimmed === '') return undefined;
  const value = /^(?:[0-9]+|[0-9]{1,3}(?:,[0-9]{3})+)$/.test(trimmed)
    ? Number(trimmed.replaceAll(',', ''))
    : Number.NaN;
  return isOptionalModelNumber(value) ? value : null;
};

/**
 * [#506] What a model with no context window runs on: Golem chat's input
 * budget falls back to go-llm v0.8.0's `agent.DefaultInputCeiling` (8192)
 * when `deriveInputCeiling` (internal/ai/runtime.go) has no window to read.
 */
export const WINDOW_UNSET =
  'Context window not set. Golem chat on this model uses an 8,192-token input budget.';
/** [#506] A model already in the file has no editor for its window in this release. */
export const WINDOW_IN_FILE =
  'To set it, add context_window to this model in the configuration file.';

/** The editor's state: a chosen provider, a model from the list OR a hand declaration, and the rest. */
export interface Seed {
  provider: string;
  defined: ModelProjection | null;
  manual: ManualModel | null;
  exposed: CapabilityName[];
  think: ThinkMode;
  ackUnknown: boolean;
  ackDrops: boolean;
}

/**
 * What a compact card says beside its type tag: the numbers that tell two
 * same-named models apart. The TYPE is its own tag, so it is not in here.
 * Context reads human-scale ("256K ctx"); the exact count travels in the
 * facts span's title. Dimensions stay raw — small numbers, different unit.
 */
export const factsLine = (model: ModelProjection): string =>
  [
    model.parameters,
    model.contextWindow === undefined
      ? undefined
      : `${formatContextWindow(model.contextWindow)} ctx`,
    model.dimensions === undefined ? undefined : `${model.dimensions} dim`,
  ]
    .filter((part): part is string => part !== undefined)
    .join(' · ');

export const TYPE_LABEL: Record<ModelType, string> = {
  dense: 'Dense',
  moe: 'Mixture of experts',
  embedding: 'Embedding',
};

export const THINK_LABEL: Record<ThinkMode, string> = {
  '': 'Default',
  none: 'None',
  always: 'Always',
  toggle: 'Toggle',
  auto: 'Auto',
};

/** Exposed beyond the model's card: the chips that carry the footnote mark. */
export const assertedOf = (
  exposed: readonly CapabilityName[],
  declared: readonly CapabilityName[]
): CapabilityName[] =>
  CAPABILITY_NAMES.filter((cap) => exposed.includes(cap) && !declared.includes(cap));

/**
 * The use cases routed DIRECTLY to any of these roles — the applied
 * document's `routes`, never the fallback-inclusive `routedUseCases` and
 * never a staged retarget. The card and the strip label it "used by"; the
 * editor's fork notice reads it as the routes that "run on" the model.
 */
export const usedByOf = (routes: readonly RouteProjection[], roles: readonly string[]): string[] =>
  [
    ...new Set(routes.filter((route) => roles.includes(route.role)).map((route) => route.useCase)),
  ].sort(compareString);

/** Who else a route edit changes on the model it picks, by how each reaches the model. Sorted. */
export interface EditReach {
  /** The model's name, as the sentence names it. */
  model: string;
  /** Routes that run on the model: other routes staged onto it, applied routes whose role on it changes. */
  uses: string[];
  /** Routes whose own model stays but whose fallback chain reaches a changed role on the model. */
  fallsBack: string[];
  /** Roles on the model that route nothing (the Defined models list) whose values change. */
  definedAs: string[];
}

/**
 * [#307][#349] `usedByOf`'s counterpart for the editor's reach sentence: who
 * else an edit to `useCase` changes, read from `editReachFor` — the reach the
 * row markers and the Defined models list read, measured from the rest of the
 * draft — so the notice names what Done changes and nothing it leaves as the
 * draft already shows it. `definedAs` is the model's unrouted roles a
 * selector-wide write rewrites, which no route row shows. Undefined when the
 * edit changes nothing beyond its own route.
 */
export const editReachOf = (
  reach: EditReachGroup | undefined,
  useCase: string
): EditReach | undefined => {
  if (reach === undefined) return undefined;
  const { group, peersChange } = reach;
  const peers = peersChange
    ? group.edited.map((edit) => edit.useCase).filter((other) => other !== useCase)
    : [];
  const uses = [...peers, ...group.sameModel].sort(compareString);
  return uses.length + group.fallback.length + group.affectedRoles.length === 0
    ? undefined
    : { model: group.model, uses, fallsBack: group.fallback, definedAs: group.affectedRoles };
};

/** A card's abilities as one line; the line never reads empty. */
export const abilitiesLine = (caps: readonly CapabilityName[]): string =>
  caps.length === 0 ? '—' : caps.join(' ');

/** The card's note: the first in role order; the popup and the strip list them all. */
export const noteOf = (
  descriptions: readonly { role: string; description: string }[]
): string | undefined => descriptions[0]?.description;

/**
 * The Think mode Done would stage. The select's value counts while `thinking`
 * is exposed; unticking a `thinking` the selected model ARRIVED with is an
 * actual removal and clears the mode (re-ticking finds it where it was left).
 * [#311] A mode held BEHIND an unexposed `thinking` (go-llm ties think_mode
 * to no capability) is preserved as long as nothing removed `thinking`: an
 * untouched editor stages nothing, a model chosen above keeps its own
 * authored mode, and picking the applied model back over a staged change
 * that exposed `thinking` elsewhere removes nothing from it. `arrival` is the
 * exposure the selected model came with — what the checklist seeded from.
 */
export const effectiveThink = (seed: Seed, arrival: Seed): ThinkMode =>
  seed.exposed.includes('thinking') || !arrival.exposed.includes('thinking') ? seed.think : '';

/**
 * Which side of the comparison a seed stands on. The editor's state is read
 * as what Done would STAGE; the baseline as what the ROW holds — raw, because
 * a row can hold a Think mode behind an unexposed `thinking` (go-llm ties the
 * two nowhere), and Done then clears it: `Think mode: cleared (was Auto)` before a
 * single edit is the honest reading, not a clean footer.
 */
export type Side = 'stage' | 'row';

/**
 * What Done would stage, as comparable fields. The model is its FACTS, never
 * its role: two roles on one selector are one picker card, and re-picking it
 * changes nothing. `facts` holds the raw numbers that tell two same-named
 * list models apart (parameters, context, dimensions) — raw, because the
 * formatted line collapses 256000 and 262144 into one "256K ctx". Whether the
 * model is a hand declaration is NOT a facet: a declaration that repeats a
 * list model's facts and capabilities stages the same payload, so it reads as
 * clean; provenance only words a clause once something differs.
 */
interface EditFacets {
  provider: string;
  model: string;
  type: ModelType | '';
  facts: string;
  /** The declared capability set; empty while no model is chosen. */
  caps: CapabilityName[];
  exposed: CapabilityName[];
  think: ThinkMode;
  ackUnknown: boolean;
  ackDrops: boolean;
}

/**
 * [#506] A declaration's window in the place a list model's sits among its
 * optional facts: the number it stages, or the text itself while that is no
 * number — still an edit, so Done is offered and names why it refuses.
 */
const windowFacet = (manual: ManualModel): number | string | undefined => {
  const declared = declaredWindow(manual.contextWindow);
  return declared === null ? (manual.contextWindow ?? '').trim() : declared;
};

const facetsOf = (seed: Seed, side: Side, arrival: Seed = seed): EditFacets => {
  const facts = seed.defined === null ? null : modelFactsOf(seed.defined);
  // A list model that carries none of the optional facts reads exactly like a
  // hand declaration of it: both stage {provider, model, type}. A declared
  // window sits where a list model's does, so repeating a card stays clean.
  const optional =
    facts !== null
      ? [facts.parameters, facts.contextWindow, facts.dimensions]
      : seed.manual !== null
        ? [undefined, windowFacet(seed.manual), undefined]
        : [];
  return {
    provider: seed.provider,
    model: facts?.model ?? seed.manual?.model ?? '',
    type: facts?.type ?? seed.manual?.type ?? '',
    facts: optional.some((value) => value !== undefined)
      ? JSON.stringify(optional.map((value) => value ?? null))
      : '',
    caps: seed.manual?.caps ?? seed.defined?.capabilityFacts.caps ?? [],
    exposed: seed.exposed,
    think: side === 'stage' ? effectiveThink(seed, arrival) : seed.think,
    ackUnknown: seed.ackUnknown,
    ackDrops: seed.ackDrops,
  };
};

/** One side as a comparable string — the test oracle for `pendingOf`'s emptiness. */
export const snapshotOf = (seed: Seed, side: Side, arrival: Seed = seed): string =>
  JSON.stringify(facetsOf(seed, side, arrival));

const shown = (value: string): string => value || '—';
/** [#506] Format valid counts; retain invalid input so the pending edit stays visible. */
const windowText = (seed: Seed): string => {
  const text = (seed.manual?.contextWindow ?? '').trim();
  const value = declaredWindow(text);
  return typeof value === 'number' ? value.toLocaleString('en-US') : shown(text);
};
/** The declare form's own Type label, or the placeholder while none is chosen. */
const typeLabel = (type: ModelType | ''): string => (type === '' ? '—' : TYPE_LABEL[type]);

/**
 * How a same-named model is told apart in the summary: a hand declaration by
 * its provenance, a list model by its facts line — or, when two list models'
 * lines read alike (256000 and 262144 are both "256K ctx"), by the raw counts.
 */
const identityText = (seed: Seed, exact: boolean): string => {
  // Only reached with a model on both sides (equal, non-empty names).
  if (seed.defined === null) {
    // [#506] A declaration's one optional fact is its window, read like a card's.
    const declared = seed.manual === null ? undefined : windowFacet(seed.manual);
    if (declared === undefined) return 'declared by hand';
    const text =
      typeof declared === 'number'
        ? exact
          ? declared.toLocaleString('en-US')
          : formatContextWindow(declared)
        : declared;
    return `declared by hand · ${text} ctx`;
  }
  if (!exact) return shown(factsLine(seed.defined));
  const facts = modelFactsOf(seed.defined);
  return shown(
    [
      facts.parameters,
      facts.contextWindow === undefined
        ? undefined
        : `${facts.contextWindow.toLocaleString('en-US')} ctx`,
      facts.dimensions === undefined ? undefined : `${facts.dimensions} dim`,
    ]
      .filter((part): part is string => part !== undefined)
      .join(' · ')
  );
};

/** `Label: + a, b` and `Label: − c` clauses for one capability set against its baseline, canonical order kept. */
const setDelta = (
  label: string,
  now: readonly CapabilityName[],
  was: readonly CapabilityName[]
): string[] => {
  const added = now.filter((cap) => !was.includes(cap));
  const removed = was.filter((cap) => !now.includes(cap));
  return [
    ...(added.length > 0 ? [`${label}: + ${added.join(', ')}`] : []),
    ...(removed.length > 0 ? [`${label}: − ${removed.join(', ')}`] : []),
  ];
};

/**
 * What Done would stage from `now` that the row (`was`) does not hold, in
 * words, each clause named for its control: `Control: value (was value)` for
 * a single value (the Model clause prefixes the shared name when only the
 * facts differ), `Control: + a, b` and `Control: − c` for a checklist (one
 * clause per side it gains or loses), `Control: acknowledged` / `not
 * acknowledged` for a tick. In the order Provider, Model (or, for the same
 * model with the same facts, Declares; for two declarations of one model,
 * Context window then Declares), Type, Capabilities, Think mode, then the
 * acknowledgements. The complete list is empty exactly when the two snapshots
 * match. For display only, identityShown omits the provider and model already
 * named by the fork clauses.
 */
export const pendingOf = (
  now: Seed,
  was: Seed,
  arrival: Seed = was,
  identityShown = false
): string[] => {
  const a = facetsOf(now, 'stage', arrival);
  const b = facetsOf(was, 'row');
  const pending: string[] = [];
  if (!identityShown && a.provider !== b.provider)
    pending.push(`Provider: ${shown(a.provider)} (was ${shown(b.provider)})`);
  // One model on both sides means the same provider AND name: only then can
  // its facts, declaration or type differ on their own. Another provider's
  // same-named model is another model, and the Provider clause says so.
  const sameModel = a.provider === b.provider && a.model === b.model;
  // [#506] Two declarations of one model differ in facts only by the window,
  // which is a field of its own: named for it, beside what else they declare.
  const bothDeclared = now.manual !== null && was.manual !== null;
  if (!identityShown && a.model !== b.model) {
    pending.push(`Model: ${shown(a.model)} (was ${shown(b.model)})`);
  } else if (sameModel && a.facts !== b.facts && !bothDeclared) {
    // The same name, other facts: two list models the picker tells apart, or
    // a hand declaration standing in for one. Exact counts when the lines
    // would read alike.
    const exact = identityText(now, false) === identityText(was, false);
    pending.push(`Model: ${a.model} ${identityText(now, exact)} (was ${identityText(was, exact)})`);
  } else if (sameModel) {
    if (a.facts !== b.facts)
      pending.push(`Context window: ${windowText(now)} (was ${windowText(was)})`);
    // The same model, other declared capabilities: a hand declaration edited,
    // or the picker's one card for a selector carrying another role's resolved
    // set. (Another model's capabilities are its own; the Model clause covers them.)
    pending.push(...setDelta('Declares', a.caps, b.caps));
  }
  // A type stands alone only for the declare form's own select, like Declares.
  if (sameModel && a.type !== b.type)
    pending.push(`Type: ${typeLabel(a.type)} (was ${typeLabel(b.type)})`);
  pending.push(...setDelta('Capabilities', a.exposed, b.exposed));
  if (a.think !== b.think) {
    // The select reads "Default" while it is on screen; once `thinking` the
    // row had exposed is unticked there is no select, and Done clears the
    // mode. A mode kept behind a `thinking` neither side exposes is named.
    const nowLabel =
      now.exposed.includes('thinking') || !arrival.exposed.includes('thinking')
        ? THINK_LABEL[a.think]
        : 'cleared';
    // A row holding no model shows no Think either.
    const wasLabel = b.model === '' ? '—' : THINK_LABEL[b.think];
    pending.push(`Think mode: ${nowLabel} (was ${wasLabel})`);
  }
  if (a.ackUnknown !== b.ackUnknown)
    pending.push(a.ackUnknown ? 'Apply anyway: acknowledged' : 'Apply anyway: not acknowledged');
  if (a.ackDrops !== b.ackDrops)
    pending.push(a.ackDrops ? 'Removal: acknowledged' : 'Removal: not acknowledged');
  return pending;
};

// Match generateRoleName's UTF-8 boundary and suffixes, including names
// reserved by other drafts in this Apply.
export function generateRoleName(useCase: string, taken: ReadonlySet<string>): string {
  for (let n = 1; ; n++) {
    const suffix = n === 1 ? '-m' : '-m-' + n;
    const chars = Array.from(useCase);
    while (utf8Length(chars.join('') + suffix) > 256) chars.pop();
    const name = chars.join('') + suffix;
    if (!taken.has(name)) return name;
  }
}

export function roleReason(
  base: DraftBaseProjection,
  changes: readonly Change[],
  model: ModelProjection,
  useCase: string
): string {
  if (changes.some((c) => c.kind === 'role-remove' && c.role === model.role))
    return 'Marked for removal';
  if (retargetOf(base, stagedRoutes(changes), model))
    return 'Model change pending. Apply or undo it first.';
  const short = floorShortfalls(answersAfter(base, changes, model), [useCase]);
  return short.map((s) => (s.unverified ? 'unverified ' + s.cap : 'lacks ' + s.cap)).join(', ');
}

// A fork retains every fallback role, even when the resolver would skip a
// repeated provider/model. Validate and describe those roles in one traversal.
export function fallbackPreview(
  source: ModelProjection,
  models: readonly ModelProjection[],
  type: ModelType
): { chain: ModelProjection[]; error: string } {
  const byRole = new Map(models.map((m) => [m.role, m]));
  const chain: ModelProjection[] = [];
  const seen = new Set<string>();
  const path = new Set<string>();
  function visit(name: string): string {
    if (path.has(name)) return 'Fallback cycle through ' + name + '.';
    if (seen.has(name)) return '';
    const model = byRole.get(name);
    if (!model) return 'Unknown fallback role ' + name + '.';
    if (name !== source.role && (type === 'embedding') !== (model.type === 'embedding'))
      return 'Incompatible fallback type for ' + name + '.';
    if (name !== source.role) chain.push(model);
    path.add(name);
    for (const child of model.fallbacks ?? []) {
      const error = visit(child);
      if (error) return error;
    }
    path.delete(name);
    seen.add(name);
    return '';
  }
  const error = visit(source.role);
  return { chain: error ? [] : chain, error };
}
