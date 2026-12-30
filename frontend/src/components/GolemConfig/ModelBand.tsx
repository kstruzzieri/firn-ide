/**
 * The inline model band (#263 spec §4.4/§4.7, picker revamp v2 Treatment 1).
 *
 * The editor row GROWS instead of overlaying: provider select, filter field and
 * a card grid, then one master-detail strip. The models, the declare path and
 * the hidden-by-floor set are all permanently visible surfaces — nothing about
 * CHOOSING a model hides behind a layer. The one floating thing is a card's
 * detail popup, which portals out so no ancestor clips it and is dismissed by
 * Escape, by a pointerdown outside it, or by the pointer simply leaving.
 *
 * Cards are uniformly COMPACT and never expand: a name, then the numbers or the
 * abilities, then the note or the abilities — two or three lines, each ONE line
 * with an ellipsis. A hover or focus popup carries what they cut short, and the
 * strip below owns the rest, so a grid row can never inflate and the geometry
 * never moves under the cursor. The strip has three states — the declare form, a
 * one-line placeholder, or the readout — so it never jumps into existence.
 *
 * Arrowing the grid PREVIEWS the focused card in the strip: its facts in the
 * head, what it would expose as INERT chips, its own card in words and its note
 * in full. The editable exposure editor belongs to what is actually selected and
 * steps aside while previewing, because editing exposure you have not chosen
 * would stage a lie.
 *
 * Everything here is a filter and a pre-check. The backend independently
 * re-derives eligibility and refuses a model that does not meet the affected
 * requirements, so nothing below is authoritative.
 */

import { useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import {
  MODEL_TYPES,
  readListedModels,
  type CapabilityName,
  type ModelPickerRequest,
  type ModelProjection,
  type ModelType,
  type ProviderProjection,
  type RouteProjection,
} from '../../types/golem';
import { providerMove, shortfallLine, type FloorShortfall } from '../../types/golemConfig';
import { useModelDiscovery, type NamedFailure } from './modelDiscovery';
import { ModelCheckPrompt } from './ModelCheckPrompt';
import { CapabilityContext } from './capabilityContext';
import { FloorWarnings } from './CapabilityDetails';
import { AbilityChips } from './AbilityChips';
import { GOLEM_FLOOR, golemModelVerdict, type GolemModelVerdict } from './golemModel';
import styles from './GolemConfig.module.css';
import { ModelCardPopup, type CardInfo } from './ModelCardPopup';
import { buildModelRows, canonicalCaps, rowKey, selectorKey, type ModelRow } from './modelRows';
import {
  TYPE_LABEL,
  WINDOW_IN_FILE,
  WINDOW_UNSET,
  abilitiesLine,
  declaredWindow,
  factsLine,
  noteOf,
  usedByOf,
  type ManualModel,
} from './routeEdit';
import { IDENTIFIER_INPUT_PROPS } from '../../utils/identifierInput';

/** How long the match count waits after the band mounts before it is first set (#314). */
const COUNT_ANNOUNCE_DELAY_MS = 100;

/**
 * Why the card popup is open, held by up to three independent facts at once,
 * plus the pointer modality that decides whether a focus opens it at all. Every
 * one names the CARD it belongs to, so a hold can neither outlive its card nor
 * be inherited by the card React mounts in its place.
 */
interface PopupHold {
  /** The card the pointer is on. */
  hoverKey: string | null;
  /** The pointer is on the popup itself (WCAG 1.4.13: it has to be reachable). */
  popHovered: boolean;
  /** The card that has focus. */
  focusKey: string | null;
  /**
   * The card a press is on, set on MOUSEDOWN. The focus a click brings must NOT
   * open the popup — it would land over the strip the click was aiming at — while
   * keyboard and programmatic focus still open at once. `:focus-visible` cannot
   * tell them apart here: jsdom aliases it to `:focus`.
   *
   * Mousedown, not pointerdown, because the compatibility mouse event is the one
   * that precedes focus in BOTH modalities: a mouse press is pointerdown >
   * mousedown > focus, and a touch tap is pointerdown > pointerup > mousedown >
   * focus. A cancelled touch (a scroll, a drag away) fires no mouse events at
   * all, so there is nothing to clear.
   */
  pointerKey: string | null;
  /**
   * Removes the live per-press `mouseup` listener. It is registered at the
   * DOCUMENT (a release off the card is heard nowhere else), so it outlives the
   * card that set it and has to be taken away by hand: on the next press, when
   * it fires, and on unmount.
   */
  releaseListener: (() => void) | null;
  /**
   * Removes the one-shot document `mouseup` listener a selection drag out of
   * the popup registers: the pointer leaves the popup with the button down,
   * and the RELEASE decides — outside the popup it is the departure the leave
   * was not; back over it, nothing. Same lifetime rules as `releaseListener`.
   */
  selectionRelease: (() => void) | null;
  /** A pending hover-open, for `pendingKey`. */
  openTimer: number;
  pendingKey: string | null;
  closeTimer: number;
}

/** Hover detail wherever the abbreviated context renders: the exact count. */
const contextTitle = (model: ModelProjection): string | undefined =>
  model.contextWindow === undefined
    ? undefined
    : `${model.contextWindow.toLocaleString('en-US')} tokens`;

const nameError: Record<NamedFailure, string> = {
  invalid: 'Could not add this model. Check its name and provider, then try again.',
  busy: 'Wait for the current operation to finish, then add this model again.',
  conflict: 'Settings changed. Reload settings before adding this model.',
  save_failed: 'Could not save this model name. Check the capability store and try again.',
  unavailable: 'Cannot add this model. Review the provider and capability store.',
  no_result: 'Could not confirm the named model. Review the list before trying again.',
};

export interface ModelBandProps {
  /** DOM id root; the grid is `<id>-grid` and its cards `<id>-card-N`. */
  id: string;
  /** The use case being routed — the one thing every card below can serve. */
  useCase: string;
  /**
   * That use case's own floor: the filter label, and what a fresh declaration
   * starts with (a new name has no selector siblings yet).
   */
  floor: readonly CapabilityName[];
  /**
   * The union floor of everything the CURRENT candidate governs — `floor` plus
   * whatever its own selector siblings need: the declare form's `(required)`
   * marks (a declared name can join an existing selector) and the readout's
   * highlighted chips. A mark is not a lock: only a cap the declaration already
   * carries locks, because a declaration is what the user asserts.
   */
  required: readonly CapabilityName[];
  /**
   * One card's verdict: each floor capability the model lacks, with the use
   * cases that need it. A card's OWN selector siblings count beyond `useCase`,
   * which is why this is a question per card rather than one floor. Empty
   * means the card can be chosen.
   */
  shortfalls: (model: ModelProjection) => readonly FloorShortfall[];
  /** Every model the document defines, across providers. */
  models: readonly ModelProjection[];
  provider: string;
  providers: readonly ProviderProjection[];
  /** The applied model stays marked while the editor previews or selects another. */
  current: ModelProjection | null;
  /** The chosen model, or null. The MODEL, not its name: two rows can share one. */
  selected: ModelProjection | null;
  /** Non-null while the declare fieldset is open. */
  manual: ManualModel | null;
  /**
   * The exposure editor for the SELECTED model (capabilities + think mode),
   * owned by the route editor and placed in the strip's right half. Passing it
   * as a node keeps the staging state where it already lives.
   */
  exposure?: ReactNode;
  /** The applied routes: what a card's own roles are "used by", on the card and in the strip. */
  routes: readonly RouteProjection[];
  /** The use cases whose floor `required` comes from — the REQUIRED group names them. */
  owners: readonly string[];
  /**
   * What a given card would expose and the floor it would meet, for the
   * preview strip — derived the way `shortfalls` is, cached per role next to
   * it. A previewed card's floor is its OWN: its selector siblings, not the
   * candidate's.
   */
  preview: (model: ModelProjection) => {
    required: CapabilityName[];
    owners: string[];
    offered: CapabilityName[];
  };
  onProviderChange: (provider: string) => void;
  onSelect: (model: ModelProjection) => void;
  strip?: (model: ModelProjection) => ReactNode;
  onChecked?: (model: ModelProjection) => void;
  /** `commitName` marks Declare or leaving the name field, never a keystroke. */
  onManual: (manual: ManualModel | null, commitName?: boolean) => void;
  /**
   * [#490] A name for the filter, from the Golem model picker's pointer.
   * Applied on mount and again whenever its nonce changes, so a repeated
   * request reaches an editor that is already open without remounting it.
   */
  queryRequest?: { query: string; nonce: number };
  /** #490: the Golem model picker's reading of this band; absent for a route editor. */
  golem?: GolemBand;
}

/**
 * The Golem model picker's band (#490, design 5.1): every provider at once,
 * grouped by whether each model can run Golem.
 */
export interface GolemBand {
  request?: ModelPickerRequest;
  /** A typed name nothing lists: open the agent route editor on it. */
  onNotListed: (name: string) => void;
}

export function ModelBand({
  id,
  useCase,
  floor,
  required,
  shortfalls,
  models,
  provider,
  providers,
  current,
  selected,
  manual,
  exposure,
  routes,
  owners,
  preview,
  onProviderChange,
  onSelect,
  strip,
  onChecked,
  onManual,
  queryRequest,
  golem,
}: ModelBandProps) {
  const [query, setQuery] = useState(queryRequest?.query ?? '');
  const [seenQuery, setSeenQuery] = useState(queryRequest?.nonce);
  /**
   * [#490] The picker lists one entry per provider and model; a route editor
   * one card per full set of facts. `same` is that identity, for every
   * "is this the same card" question below.
   */
  const groupKey = golem === undefined ? rowKey : selectorKey;
  // Discovery may refine the type on check. Authored cards must keep the
  // route editor's full identity even when two cards share one selector.
  const optionKey = (model: ModelProjection) => (model.role ? groupKey(model) : selectorKey(model));
  const same = (a: ModelProjection | null, b: ModelProjection): boolean =>
    a !== null && groupKey(a) === groupKey(b);
  /** What the applied model is called: Golem runs one, a route is assigned one. */
  const appliedMark = golem ? 'current' : 'assigned';
  const modelMark = (model: ModelProjection) => {
    if (same(current, model)) return appliedMark;
    return same(selected, model) ? 'selected' : null;
  };
  /**
   * #314: the count region mounts with the band, and a live region speaks only
   * text that arrives after it is in the accessibility tree. An effect after the
   * click that opened the editor can still run in that same task, so the first
   * count waits a beat; every later change updates a region that already exists.
   */
  const [countLive, setCountLive] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setCountLive(true), COUNT_ANNOUNCE_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, []);
  const discovery = useModelDiscovery();
  const busy = discovery?.checking ?? false;
  const [active, setActive] = useState(0);
  // An explicit choice stays pinned by selector while new evidence moves it
  // between groups. Walking, by contrast, never plans or selects anything.
  const [inspection, inspect] = useState<{ key: string; prompt: boolean; retryForce?: boolean }>();
  const [seenEpoch, setSeenEpoch] = useState(discovery?.epoch);
  const [seenProvider, setSeenProvider] = useState(provider);
  const providerRef = useRef<HTMLSelectElement>(null);
  const [returnTo, setReturnTo] = useState<string>();
  const [addFailed, setAddFailed] = useState<NamedFailure>();
  const addRequest = useRef<symbol>(undefined);
  useEffect(
    () => () => {
      addRequest.current = undefined;
    },
    [provider, query, discovery?.epoch, golem?.request]
  );

  const [showHidden, setShowHidden] = useState(false);
  /**
   * Detail-follows-focus: arrowing through the grid previews the focused card
   * in the strip without assigning it. Cards never expand — the strip is the
   * only place facts are shown, so the grid geometry never moves.
   */
  const [previewing, setPreviewing] = useState(false);
  if (seenEpoch !== discovery?.epoch || provider !== seenProvider) {
    if (seenEpoch !== discovery?.epoch) setQuery('');
    setSeenProvider(provider);
    setSeenEpoch(discovery?.epoch);
    setActive(0);
    setPreviewing(false);
    const retry = discovery?.retryCheck;
    const match =
      retry?.editor === id && seenEpoch !== discovery?.epoch
        ? models.find((m) => selectorKey(m) === retry.selector)
        : undefined;
    inspect(
      match && retry ? { key: optionKey(match), prompt: true, retryForce: retry.force } : undefined
    );
    setReturnTo(undefined);
    setAddFailed(undefined);
  }
  // A later pointer request replaces the filter (render-phase adjustment).
  if (queryRequest !== undefined && queryRequest.nonce !== seenQuery) {
    setSeenQuery(queryRequest.nonce);
    inspect(undefined);
    setQuery(queryRequest.query);
    setActive(0);
    setPreviewing(false);
  }
  const context = useContext(CapabilityContext);
  const detailRef = useRef<HTMLDivElement>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  // Keep a walked Golem card while its Details or Review access has focus.
  // Otherwise a blur would retarget the button before its click runs.
  const leavePreview = (event: React.FocusEvent) => {
    const next = event.relatedTarget;
    if (busy || gridRef.current?.contains(next) || detailRef.current?.contains(next)) return;
    setPreviewing(false);
  };
  /** True only for the render that follows a keyboard move. */
  const navigatedRef = useRef(false);
  const filterRef = useRef<HTMLInputElement>(null);

  const gridId = `${id}-grid`;

  // The verdict rides on the row: one call per card per render, and a blocked
  // card renders the very shortfall that blocked it.
  // #490: the picker lists every provider while its select reads All providers.
  // One entry per provider and model; its card is the current one when the
  // entry holds it, so its verdict and the change it stages carry those facts.
  const judged = buildModelRows(
    models,
    golem !== undefined && provider === '' ? null : provider,
    providers,
    groupKey
  )
    .map((row) =>
      golem !== undefined && current !== null && same(current, row.model)
        ? { ...row, model: current }
        : row
    )
    .map((row) => {
      const short = shortfalls(row.model);
      const moved = context !== null && !!providerMove(context.changes, row.model.provider);
      // [#490] The picker's groups are `golemModelVerdict`'s, the one function
      // #493 pins to Apply's gates; a route editor reads the shortfall.
      const verdict: GolemModelVerdict =
        golem === undefined
          ? short.length === 0
            ? { eligible: true }
            : short.every((item) => item.unverified)
              ? golemModelVerdict(row.model, short, moved)
              : { eligible: false, reason: shortfallLine(short) }
          : golemModelVerdict(row.model, short, moved);
      return { ...row, short, verdict, moved };
    });
  const eligible = judged.filter((row) => row.verdict.eligible);
  const unknown = (row: (typeof judged)[number]) =>
    !row.verdict.eligible && row.short.length > 0 && row.short.every((item) => item.unverified);
  const unverified = judged.filter(unknown);
  const blocked = judged.filter((row) => !row.verdict.eligible && !unknown(row));
  const canLabel = golem ? 'Can run Golem' : `Can serve ${useCase}`;

  // A chat link walks to the admitted model, even after the route has
  // changed. Preview alone must never stage a change or discard an edit.
  const request = golem?.request;
  const target = request?.destination;
  const matchesTarget = ({ model }: ModelRow) =>
    !!target && model.provider === target.provider && model.modelName === target.model;
  const blockedTarget =
    request?.mode === 'settings' && target ? blocked.find(matchesTarget) : undefined;
  const [seenRequest, setSeenRequest] = useState<ModelPickerRequest>();
  if (request && request !== seenRequest) {
    setSeenRequest(request);
    inspect(undefined);
    setQuery('');
    if (blockedTarget) setShowHidden(true);
    const index = [...eligible, ...unverified, ...(blockedTarget ? blocked : [])].findIndex(
      matchesTarget
    );
    setActive(Math.max(0, index));
    setPreviewing(index >= 0);
  }
  const focusGrid = request;
  useEffect(() => {
    if (!focusGrid) return;
    const option = gridRef.current?.querySelector<HTMLElement>('[data-active]');
    (option ?? gridRef.current)?.focus();
  }, [focusGrid]);

  const needle = query.trim().toLowerCase();
  const named = (row: ModelRow): boolean => row.model.modelName.toLowerCase().includes(needle);
  const available = eligible.filter(named);
  const uncertain = unverified.filter(named);
  const shownBlocked = blocked.filter(named);
  const groupLabel = golem
    ? `${shownBlocked.length} can't run Golem`
    : `${shownBlocked.length} cannot serve ${useCase}`;
  const matches = [...available, ...uncertain, ...(showHidden ? shownBlocked : [])];
  const live =
    !!discovery &&
    providers.some(
      (entry) => entry.listingState !== undefined && (!provider || entry.name === provider)
    );
  const exact = (live || golem ? judged : eligible).some((row) =>
    live ? row.model.modelName === query.trim() : row.model.modelName.toLowerCase() === needle
  );
  const unlisted = needle !== '' && !exact;
  const invalidName = live && unlisted && readListedModels([query.trim()]) === null;
  const addByName =
    live && unlisted && !invalidName && !discovery?.loading && !discovery?.pending.has(provider);
  const declaring = !live && golem === undefined && unlisted;
  const addOption = declaring || addByName;
  // A blocked card can be inspected but cannot be assigned.
  const stops = matches.length + (addOption ? 1 : 0);
  const inspectedIndex = inspection
    ? matches.findIndex((row) => optionKey(row.model) === inspection.key)
    : -1;
  const activeIndex = inspectedIndex >= 0 ? inspectedIndex : Math.min(active, stops - 1);
  const returnIndex = returnTo ? matches.findIndex((row) => optionKey(row.model) === returnTo) : -1;
  useEffect(() => {
    if (!returnTo) return;
    const card = returnIndex < 0 ? null : document.getElementById(`${id}-card-${returnIndex}`);
    (card ?? filterRef.current)?.focus();
    setReturnTo(undefined);
  }, [returnTo, returnIndex, id]);

  /**
   * How many cards sit on one grid row, measured from the laid-out cards —
   * `auto-fill` decides the count, so it cannot be derived from the data.
   * jsdom reports every offset as 0, which collapses this to one column and
   * makes a row step equal a single card.
   */
  const columns = (): number => {
    const cards = gridRef.current?.querySelectorAll<HTMLElement>('[role=option]') ?? [];
    if (cards.length < 2) return 1;
    const top = cards[0].offsetTop;
    let count = 1;
    while (
      count < cards.length &&
      cards[count].offsetTop === top &&
      cards[count].parentElement === cards[0].parentElement
    )
      count += 1;
    return count;
  };

  /** A card's facts in full, for its popup: the APPLIED card, never a staged declaration. */
  const cardInfo = (row: ModelRow): CardInfo => ({
    name: row.model.modelName,
    provider: row.model.provider,
    type: TYPE_LABEL[row.model.type],
    facts: [
      row.model.parameters === undefined ? undefined : `${row.model.parameters} parameters`,
      row.model.contextWindow === undefined
        ? undefined
        : `${row.model.contextWindow.toLocaleString('en-US')}-token context`,
      row.model.dimensions === undefined ? undefined : `${row.model.dimensions} dimensions`,
    ]
      .filter((part): part is string => part !== undefined)
      .join(' · '),
    abilities: abilitiesLine(row.model.capabilityFacts.caps),
    evidence: row.model.capabilityFacts.evidence,
    notes: row.descriptions,
    usedBy: usedByOf(routes, row.roles),
    // #490: the picker names no role.
    showRoles: golem === undefined,
  });

  /**
   * The popup's holds, each OWNED by a card key rather than a band-wide
   * boolean: one card's hover or focus must never keep another card's popup
   * alive, and a handler must never read a stale closure. Timers live here for
   * the same reason.
   */
  const hold = useRef<PopupHold>({
    hoverKey: null,
    popHovered: false,
    focusKey: null,
    pointerKey: null,
    releaseListener: null,
    selectionRelease: null,
    openTimer: 0,
    pendingKey: null,
    closeTimer: 0,
  });
  const [popup, setPopup] = useState<{ key: string; anchor: HTMLElement } | null>(null);

  const cancelOpen = () => {
    clearTimeout(hold.current.openTimer);
    hold.current.pendingKey = null;
  };
  const clearTimers = () => {
    cancelOpen();
    clearTimeout(hold.current.closeTimer);
  };
  /**
   * Closes the popup. Card holds are NOT touched: they record where the
   * pointer and focus really are, and Escape does not move either — a card
   * still hovered or focused after Escape reopens on the next enter/focus and
   * is held as before. Only the popup's own hover ends with the popup.
   */
  const closePopup = () => {
    clearTimers();
    hold.current.popHovered = false;
    setPopup(null);
  };
  /**
   * Forgets holds naming cards that are no longer shown. A card React removes
   * fires neither `onBlur` nor `onMouseLeave` (focus moves to the body
   * silently; the pointer is simply over nothing), so its holds would outlive
   * it and be inherited by its next mount. Holds on cards still shown survive.
   */
  const dropHoldsNotIn = (shown: ReadonlySet<string>) => {
    const h = hold.current;
    if (h.hoverKey !== null && !shown.has(h.hoverKey)) h.hoverKey = null;
    if (h.focusKey !== null && !shown.has(h.focusKey)) h.focusKey = null;
    if (h.pointerKey !== null && !shown.has(h.pointerKey)) h.pointerKey = null;
    if (h.pendingKey !== null && !shown.has(h.pendingKey)) cancelOpen();
  };
  /**
   * Closes 120 ms later unless the OPEN card is still hovered or REALLY focused,
   * or the popup is hovered. The updater reads the popup React holds now, not a
   * copy this render captured — the timer may outlive several renders.
   */
  const settle = () => {
    clearTimeout(hold.current.closeTimer);
    hold.current.closeTimer = window.setTimeout(() => {
      setPopup((current) => {
        if (current === null) return current;
        const h = hold.current;
        // A focus hold counts only while the document agrees: a removed card kept
        // its key without a blur, and its replacement must not inherit the hold.
        const focused = h.focusKey === current.key && document.activeElement === current.anchor;
        return h.hoverKey === current.key || focused || h.popHovered ? current : null;
      });
    }, 120);
  };
  /**
   * Opens (or replaces) the popup for one card; a pending hover-open for any
   * card is dropped. Only the card's KEY is held: what the popup says is read
   * from the card as it stands at render, so a reload that rewrites a note or
   * a fact while the popup is up shows at once rather than at the next open.
   */
  const open = (key: string, anchor: HTMLElement) => {
    cancelOpen();
    clearTimeout(hold.current.closeTimer);
    setPopup({ key, anchor });
  };
  // The authored card survives a credential retry and reads the replacement
  // evidence in place. A listing is scoped to that credential, even if the
  // replacement listing happens to contain the same model name.
  const cardKey = (row: ModelRow) =>
    row.provenance === 'discovered'
      ? String(discovery?.epoch) + '\u0000' + selectorKey(row.model)
      : rowKey(row.model);
  const popupRow = popup === null ? undefined : matches.find((row) => cardKey(row) === popup.key);
  const popupInfo = popupRow === undefined ? null : cardInfo(popupRow);

  /**
   * What the grid actually SHOWS as a stop, as one string: eligibility and the
   * filter both count, and React compares this by identity where the rebuilt
   * `matches` array would differ on every render.
   */
  const shownKey = `${provider}\u0000${query}\u0000${matches.map(cardKey).join('\u0001')}`;
  useEffect(() => {
    const shown = new Set(matches.map(cardKey));
    dropHoldsNotIn(shown); // also cancels a PENDING open whose card just left
    if (popup !== null && !shown.has(popup.key)) closePopup();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- shownKey is derived FROM matches, and the popup only ever leaves with a card, so the string alone is the honest trigger
  }, [shownKey]);
  // Belt and braces for anything else that takes the anchor out of the
  // document: React never observes `isConnected`, so it has to be read on every
  // commit. It cannot loop — the close renders once more with no popup.
  useEffect(() => {
    if (popup !== null && !popup.anchor.isConnected) {
      dropHoldsNotIn(new Set(matches.map(cardKey)));
      closePopup();
    }
  });
  /*
   * Two things dismiss an open popup from anywhere.
   *
   * Escape, wherever focus is: hovering a card takes no focus, so the band's own
   * handler would never hear it. And a pointerdown OUTSIDE the popup — it is
   * opaque and sits over the cards below it (or over the strip), so a press
   * heading for something underneath has to take it away first, before the click
   * lands on it and is swallowed. A pointerdown INSIDE it is a scrollbar drag or
   * a text selection on a long note, and never a dismissal.
   */
  useEffect(() => {
    if (popup === null) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') closePopup();
    };
    const onPointerDown = (event: PointerEvent) => {
      const node = document.getElementById(`${id}-card-pop`);
      if (node === null || !node.contains(event.target as Node)) closePopup();
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onPointerDown, true);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- closePopup only touches the hold ref and setPopup; listing it would re-register both listeners every render
  }, [popup, id]);
  // A pending timer, or a press still waiting for its release, would reach into
  // an unmounted tree.
  useEffect(
    () => () => {
      clearTimers();
      hold.current.releaseListener?.();
      hold.current.selectionRelease?.();
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- clearTimers only touches the hold ref, whose identity never changes
    []
  );

  const choose = (model: ModelProjection) => {
    inspect(undefined);
    setPreviewing(false);
    onSelect(model);
  };

  const chooseAt = (index: number) => {
    if (busy) return;
    const row = matches[index];
    if (row !== undefined) {
      if (row.verdict.eligible) choose(row.model);
      else {
        closePopup();
        inspect({ key: optionKey(row.model), prompt: unknown(row) });
        setPreviewing(false);
      }
      return;
    }
    if (declaring) onManual({ model: query.trim(), type: '', caps: canonicalCaps(floor) }, true);
    if (addByName && discovery) {
      if (!provider) {
        providerRef.current?.focus();
        return;
      }
      const name = query.trim();
      const request = Symbol();
      addRequest.current = request;
      setAddFailed(undefined);
      void discovery.addName(provider, name).then((added) => {
        if (addRequest.current !== request) return;
        if (added !== 'completed') {
          setAddFailed(added);
          return;
        }
        const key = selectorKey({ provider, modelName: name });
        inspect({ key, prompt: true });
        setReturnTo(key);
      });
    }
  };

  /** One edit of the hand-declared facts; null-safe because the fieldset only
   *  renders while `manual` is non-null. */
  const patch = (next: Partial<ManualModel>) => {
    if (manual !== null) onManual({ ...manual, ...next });
  };

  const moveTo = (index: number) => {
    inspect(undefined);
    const next = Math.min(stops - 1, Math.max(0, index));
    // Armed only for a REAL move: a step past either end clamps to the same
    // index, the focus effect (keyed on activeIndex) never runs, and a flag
    // left armed here would fire on the NEXT index change — typing the first
    // character into the filter resets active to 0 — yanking focus onto the
    // grid mid-keystroke.
    if (next !== activeIndex) navigatedRef.current = true;
    setPreviewing(true);
    setActive(next);
  };

  const onGridKeyDown = (event: React.KeyboardEvent) => {
    if (busy) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      inspect(undefined);
      setPreviewing(false);
      return;
    }
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      if (activeIndex >= 0) chooseAt(activeIndex);
      return;
    }
    if (stops === 0) return;
    // §4.7 names Home/End alongside the arrows.
    if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault();
      moveTo(event.key === 'Home' ? 0 : stops - 1);
      return;
    }
    const step = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: columns(), ArrowUp: -columns() }[
      event.key
    ];
    if (step === undefined) return;
    event.preventDefault();
    moveTo(activeIndex + step);
  };

  /**
   * Roving focus: the active card IS the tab stop, so navigating has to move
   * real focus with it — otherwise the focus ring sits on the card the user
   * left, Tab re-enters the grid instead of leaving it, and a screen reader is
   * told nothing. Guarded by the nav flag so first paint never steals focus.
   */
  useEffect(() => {
    if (!navigatedRef.current) return;
    navigatedRef.current = false;
    gridRef.current?.querySelector<HTMLElement>('[data-active]')?.focus();
  }, [activeIndex]);

  const assignedKey = selected === null ? null : rowKey(selected);
  const paintedRef = useRef(false);
  useEffect(() => {
    if (!paintedRef.current) {
      paintedRef.current = true;
      return;
    }
    // The grid is the scroll region now, so this moves the GRID, not the page.
    // Arrow navigation needs no equivalent: focusing a card scrolls its own
    // scroller natively, and a second call would fight that.
    gridRef.current
      ?.querySelector<HTMLElement>('[aria-selected="true"]')
      ?.scrollIntoView({ block: 'nearest' });
  }, [assignedKey]);

  // Leaving the declare fieldset returns the caret to the filter it was opened
  // from (§4.4).
  const wasManual = useRef(manual !== null);
  // The picker never opens the declare form, so leaving one is a card click there.
  const declares = golem === undefined;
  useEffect(() => {
    if (declares && wasManual.current && manual === null) filterRef.current?.focus();
    wasManual.current = manual !== null;
  }, [manual, declares]);

  /**
   * What the strip READS OUT. Preview follows keyboard focus, so the left half
   * can describe a card the user is only walking past; the selection is what
   * the exposure editor stays bound to.
   */
  // Walking onto the selected card reads the selection itself: a reopened
  // route's selection carries the staged declaration (RouteEditor's `seedFrom`).
  // The ROW, not just its model: the strip reads its roles and their notes.
  const previewEntry = inspection
    ? judged.find((row) => optionKey(row.model) === inspection.key)
    : previewing
      ? matches[activeIndex]
      : undefined;
  /** A walked card: its row, plus the floor IT would meet — asked once per render. */
  const previewed =
    previewEntry === undefined || same(selected, previewEntry.model)
      ? undefined
      : { ...previewEntry, shape: preview(previewEntry.model) };
  const previewingOther = previewed !== undefined;
  const detail = previewed?.model ?? selected;
  const detailFacts = detail === null ? '' : factsLine(detail);
  const previewUsedBy = previewed === undefined ? [] : usedByOf(routes, previewed.roles);
  /**
   * The notes of whatever the strip is reading out. The card ellipsises the
   * first and the popup needs a pointer, so this is where a keyboard reaches
   * them all — in EITHER state, not only while previewing.
   *
   * For the selection that means its ROW, found by identity and independent of
   * the filter (a hidden card's model is still assigned). A selection with no row
   * on this provider at all — a reopened route naming a model the document no
   * longer lists — falls back to the model's own note.
   */
  const detailNotes =
    previewed?.descriptions ??
    (detail === null
      ? []
      : (judged.find((row) => same(detail, row.model))?.descriptions ??
        (detail.description === undefined
          ? []
          : [{ role: detail.role, description: detail.description }])));
  // A chat link can preview the failed route while Shared configuration
  // holds a declaration. Keep that edit intact behind the preview.
  const declaration = (request || inspection) && previewingOther ? null : manual;
  /** The strip's own mark while it reads the selection: a pick the route does not run yet is not assigned. */
  const selectionMark = detail !== null && same(current, detail) ? appliedMark : 'selected';
  const detailState =
    declaration !== null
      ? 'declaring'
      : detail === null
        ? 'empty'
        : previewingOther
          ? 'previewing'
          : selectionMark;

  /** [#506] A declaration with no window yet: blank, not text that is no number. */
  const windowUnset = manual !== null && declaredWindow(manual.contextWindow) === undefined;
  const declareForm =
    manual === null ? null : (
      <fieldset className={styles.manual}>
        <legend className={styles.editorLegend}>Enter a model manually</legend>
        <div className={styles.field}>
          <label className={styles.fieldLabel} htmlFor={`${id}-manual-model`}>
            Model name
          </label>
          <input
            className={styles.input}
            id={`${id}-manual-model`}
            {...IDENTIFIER_INPUT_PROPS}
            value={manual.model}
            onChange={(event) => patch({ model: event.target.value })}
            onBlur={() => onManual(manual, true)}
          />
        </div>
        <div className={styles.field}>
          <label className={styles.fieldLabel} htmlFor={`${id}-manual-type`}>
            Type
          </label>
          <select
            className={styles.input}
            id={`${id}-manual-type`}
            value={manual.type}
            onChange={(event) => patch({ type: event.target.value as ModelType })}
          >
            <option value="">Choose a type</option>
            {MODEL_TYPES.map((type) => (
              <option key={type} value={type}>
                {TYPE_LABEL[type]}
              </option>
            ))}
          </select>
          <span className={styles.fieldHint}>
            Required. Golem stores the model type, and no inventory can supply it for a model you
            enter by hand.
          </span>
        </div>
        {/* [#506] Optional: a blank field is omitted from the request, never zero. */}
        <div className={styles.field}>
          <label className={styles.fieldLabel} htmlFor={`${id}-manual-window`}>
            Context window
          </label>
          <input
            className={styles.input}
            id={`${id}-manual-window`}
            type="text"
            inputMode="numeric"
            autoComplete="off"
            value={manual.contextWindow ?? ''}
            aria-describedby={
              windowUnset
                ? `${id}-manual-window-hint ${id}-manual-window-unset`
                : `${id}-manual-window-hint`
            }
            onChange={(event) => patch({ contextWindow: event.target.value })}
          />
          <span className={styles.fieldHint} id={`${id}-manual-window-hint`}>
            Optional. The most tokens this model accepts in one request; check the provider&apos;s
            documentation. Commas are optional.
          </span>
          {windowUnset && (
            <span className={styles.fieldHint} id={`${id}-manual-window-unset`}>
              {WINDOW_UNSET}
            </span>
          )}
        </div>
        {/* Same chips as the exposure editor, in declaration mode: here they ARE
            the card, so a chip outside it is no assertion to footnote. A
            required cap the declaration lacks stays off and enabled — ticking
            it is the user's assertion, never the form's (§4.4). */}
        <AbilityChips
          id={`${id}-manual-caps`}
          legend="Capabilities this model supports"
          legendVisible
          required={required}
          owners={owners}
          declared={[]}
          model={manual.model}
          selected={manual.caps}
          mode="declaration"
          onToggle={(cap, on) =>
            patch({
              caps: canonicalCaps(
                on ? [...manual.caps, cap] : manual.caps.filter((other) => other !== cap)
              ),
            })
          }
        />
        <span className={styles.fieldHint}>
          {`This becomes the model's card.${required.length > 0 ? ' The route needs the capabilities marked required.' : ''}`}
        </span>
        <button
          type="button"
          className={`${styles.button} ${styles.quiet}`}
          onClick={() => onManual(null)}
        >
          Back to the model list
        </button>
      </fieldset>
    );

  const filterLabel =
    floor.length === 0
      ? `${useCase} has no capability requirements`
      : `${useCase} needs ${floor.join(' · ')}`;

  return (
    <div
      className={styles.band}
      // Capture only REORDERS: both handlers run in either phase, so one Escape
      // dismisses the popup AND returns the preview to the selection — by
      // design, topmost first. The same handler sees Escape from the filter, the
      // selects and the declare form, where closePopup() is a no-op. Focus
      // outside the band entirely is the document listener's case.
      onKeyDownCapture={(event) => {
        if (event.key !== 'Escape') return;
        closePopup();
        const cancel = event.currentTarget.querySelector<HTMLButtonElement>(
          '[data-model-check-cancel]'
        );
        if (cancel) {
          event.preventDefault();
          event.stopPropagation();
          cancel.click();
        }
      }}
    >
      {request && (!target || !judged.some(matchesTarget)) && (
        <p className={styles.fieldHint} role="status">
          {target
            ? `${target.model} via ${target.provider} is no longer in this model list.`
            : 'The model for this failed run is unavailable.'}
        </p>
      )}
      <div className={styles.bandHead}>
        <span className={styles.bandFilter}>
          {golem ? `Golem needs ${GOLEM_FLOOR.join(' · ')}` : filterLabel}
        </span>
      </div>

      <div className={styles.bandRow}>
        <label className={styles.srOnly} htmlFor={`${id}-provider`}>
          Provider
        </label>
        <select
          className={`${styles.input} ${styles.bandProvider}`}
          id={`${id}-provider`}
          ref={providerRef}
          disabled={busy}
          value={provider}
          onChange={(event) => onProviderChange(event.target.value)}
        >
          <option value="">{golem === undefined ? 'Choose a provider' : 'All providers'}</option>
          {providers.map((entry) => (
            <option key={entry.name} value={entry.name}>
              {entry.name}
            </option>
          ))}
        </select>
        <label className={styles.srOnly} htmlFor={`${id}-filter`}>
          Filter models
        </label>
        <input
          ref={filterRef}
          className={styles.input}
          id={`${id}-filter`}
          disabled={busy}
          {...IDENTIFIER_INPUT_PROPS}
          placeholder={
            live
              ? 'Filter models or add by exact name'
              : golem === undefined
                ? 'Filter models — or type a new name to declare it'
                : 'Filter models'
          }
          value={query}
          onChange={(event) => {
            inspect(undefined);
            setAddFailed(undefined);
            setQuery(event.target.value);
            setActive(0);
            setPreviewing(false);
          }}
        />
      </div>

      <div
        ref={gridRef}
        id={gridId}
        role="listbox"
        tabIndex={request && !stops ? -1 : undefined}
        aria-label={golem === undefined ? `Models for ${useCase}` : 'Golem models'}
        className={styles.modelGrid}
        onKeyDown={onGridKeyDown}
        // The grid is the bounded scroller: its scroll CLIPS the anchor instead
        // of moving the popup with it, so re-placing onto the card's rect would
        // put the popup over the band head. One narrowing of "scroll re-places":
        // an ancestor or page scroll still does.
        //
        // Focus is the exception, and only while its card is still IN this box.
        // Focusing an off-screen card scrolls the grid to it natively — the
        // roving focus relies on that — so that scroll arrives right behind the
        // open it caused and must not undo it; the window capture listener
        // re-places it instead. A WHEEL scroll of the same focused card is not
        // the same thing: once the card is clipped out of the grid, the popup
        // would be re-placed onto its rect over the band head. jsdom computes no
        // rects, so a zero-rect anchor reads as visible there.
        onScroll={(event) => {
          if (popup !== null && document.activeElement === popup.anchor) {
            const anchor = popup.anchor.getBoundingClientRect();
            const grid = event.currentTarget.getBoundingClientRect();
            if (!(anchor.bottom < grid.top || anchor.top > grid.bottom)) return;
          }
          closePopup();
        }}
        onBlur={leavePreview}
      >
        {[
          { key: 'can', label: canLabel, entries: available, offset: 0 },
          { key: 'unknown', label: 'Not verified', entries: uncertain, offset: available.length },
          {
            key: 'cannot',
            label: groupLabel,
            entries: shownBlocked,
            offset: available.length + uncertain.length,
          },
        ].map(
          ({ key: group, label, entries, offset }) =>
            entries.length > 0 && (
              <div
                key={group}
                role="group"
                id={`${id}-${group}`}
                aria-labelledby={`${id}-${group}-title`}
                hidden={group === 'cannot' && !showHidden}
                className={styles.modelGroup}
              >
                <h4 className={styles.bandGroup} id={`${id}-${group}-title`}>
                  {label}
                </h4>
                {(group !== 'cannot' || showHidden) &&
                  entries.map((row, position) => {
                    const index = position + offset;
                    const mark = modelMark(row.model);
                    const key = cardKey(row);
                    const facts = factsLine(row.model);
                    const abilities = abilitiesLine(row.model.capabilityFacts.caps);
                    const note = noteOf(row.descriptions);
                    return (
                      <div
                        key={key}
                        id={`${id}-card-${index}`}
                        role="option"
                        aria-selected={same(selected, row.model)}
                        aria-disabled={busy || group === 'cannot' || undefined}
                        aria-describedby={popup?.key === key ? `${id}-card-pop` : undefined}
                        tabIndex={index === activeIndex ? 0 : -1}
                        data-active={index === activeIndex || undefined}
                        data-provenance={row.provenance}
                        className={`${styles.modelCard} ${group === 'cannot' ? styles.modelCardBlocked : ''}`}
                        onClick={() => {
                          setActive(index);
                          chooseAt(index);
                        }}
                        // A hover-open needs a real hover, which only a mouse or a pen
                        // has. A touch tap dispatches its COMPATIBILITY mouseenter after
                        // pointerdown (pointerenter > pointerdown > pointerleave >
                        // mouseenter > mousedown > focus), so a mouse-keyed hover would
                        // schedule an open the press cannot cancel and pin a popup over
                        // the strip the tap was aiming at. The LEAVE ignores touch for the
                        // mirror reason: on a hybrid device a finger's leave must not drop
                        // the hover or the pending open a mouse is holding.
                        onPointerEnter={(event) => {
                          if (event.pointerType === 'touch') return;
                          const anchor = event.currentTarget; // captured: React clears currentTarget after dispatch
                          hold.current.hoverKey = key;
                          if (popup?.key === key) {
                            clearTimeout(hold.current.closeTimer); // re-entry: keep it
                            return;
                          }
                          // A drag is not a hover: a selection drag crossing this card
                          // must not schedule its open, or lingering here past 160 ms
                          // would replace the popup the selection lives in. The hover
                          // hold above still tells the truth — a drag that releases
                          // back on the popup's own card keeps it — only the open is
                          // withheld; a release, leave and re-entry hovers as usual.
                          // `> 0`, not `!== 0`: jsdom's pointer events carry no
                          // `buttons` at all, and a missing value is no button.
                          if (event.buttons > 0) return;
                          cancelOpen();
                          hold.current.pendingKey = key;
                          hold.current.openTimer = window.setTimeout(() => {
                            if (hold.current.pendingKey === key) open(key, anchor);
                          }, 160);
                        }}
                        onPointerLeave={(event) => {
                          if (event.pointerType === 'touch') return;
                          if (hold.current.hoverKey === key) hold.current.hoverKey = null;
                          if (hold.current.pendingKey === key) cancelOpen();
                          settle();
                        }}
                        onPointerDown={() => {
                          // A press is a choice, not a request to read: whatever the
                          // pointer started 160 ms ago on the way in is dropped, and the
                          // open popup (if any) is taken away by the document listener.
                          cancelOpen();
                        }}
                        onMouseDown={() => {
                          const h = hold.current;
                          h.pointerKey = key;
                          // A press on an ALREADY focused card fires no focus event to
                          // consume the flag, and a release off the card fires no mouseup
                          // ON it (a mouse has no implicit pointer capture), so the
                          // release is heard at the document. One shot, capture, and
                          // independent of whether any popup is open.
                          h.releaseListener?.(); // a press whose release never arrived
                          const onRelease = () => {
                            h.releaseListener = null; // `once` already took it off
                            if (h.pointerKey === key) h.pointerKey = null;
                          };
                          h.releaseListener = () => {
                            document.removeEventListener('mouseup', onRelease, true);
                            h.releaseListener = null;
                          };
                          document.addEventListener('mouseup', onRelease, {
                            once: true,
                            capture: true,
                          });
                        }}
                        onFocus={(event) => {
                          hold.current.focusKey = key;
                          const byPointer = hold.current.pointerKey === key;
                          hold.current.pointerKey = null;
                          if (!byPointer) open(key, event.currentTarget);
                        }}
                        onBlur={() => {
                          if (hold.current.focusKey === key) hold.current.focusKey = null;
                          settle();
                        }}
                      >
                        <span className={styles.modelCardTop}>
                          <span className={styles.modelName} data-model-name>
                            {row.model.modelName}
                          </span>
                          {/* aria-selected already conveys the pending choice. */}
                          {mark && (
                            <span
                              className={styles.modelCardMark}
                              aria-hidden={mark === 'selected' || undefined}
                            >
                              {mark}
                            </span>
                          )}
                        </span>
                        {/* #490: the picker lists every provider, so each card names its own. */}
                        {golem !== undefined && (
                          <span className={styles.modelCardProvider}>{row.model.provider}</span>
                        )}
                        {/*
                         * Two or three lines, each ONE line: the numbers when there are
                         * any, the abilities otherwise, then the note — so a card never
                         * repeats its abilities and never grows under the cursor. The
                         * popup and the strip carry everything these ellipsise.
                         */}
                        {!row.verdict.eligible && (
                          <span className={styles.cannotReason} data-reason>
                            {row.verdict.reason}
                            {group === 'unknown' && ' · Check and use'}
                          </span>
                        )}
                        <span className={styles.modelCardMeta}>
                          <span className={styles.factTag}>{row.model.type}</span>
                          {facts === '' ? (
                            <span className={styles.modelCardAbilities}>{abilities}</span>
                          ) : (
                            <span
                              className={styles.modelCardFacts}
                              title={group === 'cannot' ? contextTitle(row.model) : undefined}
                            >
                              {facts}
                            </span>
                          )}
                        </span>
                        {group === 'cannot' && !golem ? (
                          <span className={styles.capChips}>
                            {row.short.map(({ cap }) => (
                              <span
                                key={cap}
                                className={`${styles.capChip} ${styles.capChipMissing}`}
                              >{`✕ ${cap}`}</span>
                            ))}
                          </span>
                        ) : golem &&
                          !row.moved &&
                          row.model.capabilityFacts.evidence.some(
                            (e) => e.flag && GOLEM_FLOOR.includes(e.capability)
                          ) ? (
                          <span className={styles.modelCardNote}>
                            <FloorWarnings compact model={row.model} />
                          </span>
                        ) : note !== undefined ? (
                          <span className={styles.modelCardNote}>{note}</span>
                        ) : (
                          facts !== '' && (
                            <span className={styles.modelCardAbilities}>{abilities}</span>
                          )
                        )}
                      </div>
                    );
                  })}
              </div>
            )
        )}

        {addOption && (
          <div
            id={`${id}-card-${matches.length}`}
            role="option"
            aria-selected={false}
            tabIndex={matches.length === activeIndex ? 0 : -1}
            data-active={matches.length === activeIndex || undefined}
            className={`${styles.modelCard} ${styles.modelCardDeclare}`}
            aria-disabled={busy || undefined}
            onClick={() => {
              setActive(matches.length);
              chooseAt(matches.length);
            }}
          >
            <span className={styles.modelName}>
              {addByName ? `Add "${query.trim()}" by its exact name` : `Declare "${query.trim()}"`}
            </span>
            <span className={styles.modelCardFacts}>
              {addByName
                ? provider
                  ? `on ${provider}`
                  : 'Choose a provider first'
                : 'no exact match — opens the facts editor'}
            </span>
          </div>
        )}
      </div>

      {/*
       * One popup per band, after the grid: the card it belongs to is named by
       * `popup.key`, and `showHidden` joins the layout key because revealing a
       * blocked card can stretch the grid row an eligible card shares — moving
       * the anchor's bottom edge with no scroll and no resize to hear.
       */}
      <ModelCardPopup
        id={`${id}-card-pop`}
        open={popup !== null}
        anchor={popup?.anchor ?? null}
        info={popupInfo}
        layoutKey={`${shownKey}\u0000${showHidden}`}
        onEnter={() => {
          hold.current.popHovered = true;
          clearTimeout(hold.current.closeTimer);
        }}
        onLeave={(event) => {
          const h = hold.current;
          if (event.buttons !== 0) {
            // A selection drag past the popup's edge, button still down: not a
            // departure. The release decides, wherever it lands.
            h.selectionRelease?.();
            const onRelease = (release: MouseEvent) => {
              h.selectionRelease = null; // `once` already took it off
              const node = document.getElementById(`${id}-card-pop`);
              if (node !== null && node.contains(release.target as Node)) return;
              // Released outside with a selection anchored in the popup: the
              // drag WAS the selection, and closing now would take the DOM it
              // lives in before it can be copied. Nothing is scheduled, so the
              // popup and its selection stand until the next thing that
              // settles or dismisses — a card leave or blur, a press outside
              // (which also collapses the selection), Escape — or a later
              // hover-open of another card, which replaces it. The card the
              // release lands on is not that: the popup sits below its card,
              // so an overshoot usually ends on the next one, whose pending
              // hover-open is dropped here. The hold still tells the truth,
              // the pointer has left: a stale hover hold would be inherited by
              // the next card's popup and never let it close.
              const selection = document.getSelection();
              h.popHovered = false;
              if (
                node !== null &&
                selection !== null &&
                !selection.isCollapsed &&
                selection.anchorNode !== null &&
                node.contains(selection.anchorNode)
              ) {
                clearTimeout(h.closeTimer);
                cancelOpen();
                return;
              }
              settle();
            };
            h.selectionRelease = () => {
              document.removeEventListener('mouseup', onRelease, true);
              h.selectionRelease = null;
            };
            document.addEventListener('mouseup', onRelease, { once: true, capture: true });
            return;
          }
          h.popHovered = false;
          settle();
        }}
      />

      <span className={styles.srOnly} role="status" aria-live="polite">
        {countLive
          ? `${matches.length} model${matches.length === 1 ? ' matches' : 's match'} this filter`
          : ''}
      </span>

      {discovery?.loading && <p className={styles.fieldHint}>Reading saved models…</p>}
      {invalidName && !matches.length && (
        <p className={styles.fieldHint}>
          Enter a valid model name, including its namespace if needed.
        </p>
      )}
      {addFailed && (
        <p className={styles.fieldCaution} role="alert">
          {nameError[addFailed]}
        </p>
      )}
      {live && !discovery?.loading && discovery?.pending.has(provider) && (
        <p className={styles.fieldHint}>Apply or undo the provider change first.</p>
      )}
      {golem === undefined && matches.length === 0 && !addOption && !live && (
        <p className={styles.fieldHint}>
          No defined model meets this filter. Type a name above to declare one by hand.
        </p>
      )}

      {golem !== undefined && unlisted && !live && (
        <p className={styles.fieldHint} data-testid="golem-not-listed">
          {'Not listed? '}
          <button
            type="button"
            className={`${styles.button} ${styles.small} ${styles.quiet}`}
            onClick={() => golem.onNotListed(query.trim())}
          >
            Add it in Shared configuration
          </button>
        </p>
      )}

      {/*
       * The master-detail strip (Treatment 1). One surface below the grid, in
       * three states, so the layout never jumps into existence and the grid
       * never reflows: the declare form, a one-line dashed placeholder, or the
       * readout — facts left, the exposure editor right of a hairline rule.
       */}
      <div
        className={`${styles.detail} ${detailState === 'empty' ? styles.detailEmpty : ''}`}
        ref={detailRef}
        tabIndex={-1}
        onBlur={leavePreview}
        onMouseDownCapture={(event) => {
          // WebKit does not focus a clicked button by default, so blur can
          // have a null relatedTarget even on a press inside the strip.
          if (!previewingOther || event.button !== 0 || !(event.target instanceof Element)) return;
          const button = event.target.closest('button');
          if (button) {
            event.preventDefault();
            button.focus();
          }
        }}
        data-testid="model-detail"
        data-state={detailState}
      >
        {declaration !== null && golem !== undefined ? (
          // [#490] A hand declaration staged in Shared configuration reads
          // back here, read-only: the picker offers models already in the file.
          <>
            <div className={styles.detailHead}>
              <span className={styles.detailName}>{declaration.model}</span>
              <span className={styles.grow} />
              <span className={styles.detailOwner}>declared in Shared configuration</span>
            </div>
            <p className={styles.fieldHint}>
              Choose a model above, or change this one in Shared configuration.
            </p>
            {declaredWindow(declaration.contextWindow) === undefined && (
              <p className={styles.fieldHint}>{WINDOW_UNSET}</p>
            )}
          </>
        ) : declaration !== null ? (
          <>
            <div className={styles.detailHead}>
              <span className={styles.detailName}>
                {`declare "${declaration.model === '' ? '…' : declaration.model}"`}
              </span>
              <span className={styles.grow} />
              <span className={styles.detailOwner}>
                {`on ${provider} — facts you assert, nothing detects them`}
              </span>
            </div>
            {declareForm}
            {exposure !== undefined && (
              <div className={styles.detailDeclaredExposure}>
                {exposure}
                {/* The exposure chips write back into the card above, one way:
                    §4.4 never withdraws a declaration on the user's behalf. */}
                <span className={styles.fieldHint}>
                  Turning one on here adds it to the card above; turning one off leaves the card
                  alone.
                </span>
              </div>
            )}
          </>
        ) : detail === null ? (
          golem === undefined ? (
            // A route that runs a model has one assigned whatever the editor holds.
            `${current === null ? 'No model assigned.' : 'No model selected.'} Select a card above — its facts and the exposure editor land here, together.`
          ) : (
            'Choose a model above.'
          )
        ) : (
          <>
            <div className={styles.detailHead}>
              <span className={styles.detailName}>{detail.modelName}</span>
              <span className={styles.factTag}>{detail.type}</span>
              {previewingOther ? (
                <>
                  {/* Walking back onto the applied card must not read as a model the route lacks. */}
                  {same(current, detail) && (
                    <span className={styles.modelCardMark}>{appliedMark}</span>
                  )}
                  <span className={styles.detailHint}>
                    {previewed.verdict.eligible ? 'press Enter to choose' : 'preview'}
                  </span>
                </>
              ) : (
                <span className={styles.modelCardMark}>{selectionMark}</span>
              )}
              {detailFacts !== '' && <span className={styles.detailFacts}>{detailFacts}</span>}
              {/* Who already routes to this card — a PREVIEW's reading. An
                  assigned model's use cases are the rows' own business, and
                  "used by no route" is not worth a line. */}
              {previewUsedBy.length > 0 && (
                <span className={styles.detailFacts}>{`used by ${previewUsedBy.join(', ')}`}</span>
              )}
              <span className={styles.grow} />
              <span className={styles.detailOwner}>{`from ${detail.provider}`}</span>
            </div>

            <div className={styles.detailBody}>
              {strip?.(detail)}
              {onChecked && (
                <ModelCheckPrompt
                  key={selectorKey(detail)}
                  editor={id}
                  retryForce={
                    inspection?.key === optionKey(detail) ? inspection.retryForce : undefined
                  }
                  model={detail}
                  useCase={useCase}
                  apiFormat={providers.find((row) => row.name === detail.provider)?.apiFormat}
                  eligible={shortfalls(detail).length === 0}
                  prompt={
                    inspection?.key === optionKey(detail) &&
                    inspection.prompt &&
                    (inspection.retryForce !== undefined || shortfalls(detail).length > 0)
                  }
                  onStart={() => {
                    // A walked card is shown by its index, and a finished check
                    // moves the model to another group. Hold it by key, as
                    // Enter does, so the result and Use model stay on it.
                    const key = optionKey(detail);
                    if (inspection?.key !== key) inspect({ key, prompt: false });
                    setPreviewing(false);
                  }}
                  onReturn={() => {
                    const key = optionKey(detail);
                    inspect({ key, prompt: false });
                    setReturnTo(key);
                  }}
                  onUse={() => {
                    inspect(undefined);
                    setPreviewing(false);
                    onChecked(detail);
                  }}
                />
              )}
              {golem !== undefined ? null : previewed === undefined ? (
                /*
                 * Bound to the SELECTION (or the hand declaration), never to a
                 * preview: editing exposure you have not chosen would stage a
                 * lie. The owner decides whether there is anything to expose.
                 */
                exposure
              ) : (
                <>
                  {/* Inert: the same chips as the editor, so the walked card is
                      read in the grammar it would be edited in. */}
                  <AbilityChips
                    id={`${id}-preview`}
                    legend={`Capabilities ${detail.modelName} would expose to ${useCase}`}
                    required={previewed.shape.required}
                    owners={previewed.shape.owners}
                    declared={detail.capabilityFacts.caps}
                    model={detail.modelName}
                    selected={previewed.shape.offered}
                    readOnly
                    // The preview's chips match the editor's, so its legend says what they are.
                    legendVisible
                  />
                  <span className={styles.detailCard}>
                    {`${detail.modelName} answers yes for: ${abilitiesLine(detail.capabilityFacts.caps)}`}
                  </span>
                </>
              )}

              {/* [#506] A model in the file with no window: what that costs, and
                  where it is set. The picker says it in Details instead. */}
              {golem === undefined && detail.contextWindow === undefined && (
                <p className={styles.fieldHint}>{`${WINDOW_UNSET} ${WINDOW_IN_FILE}`}</p>
              )}

              {/* The note in full, whichever state the body is in. */}
              {detailNotes.map((note) => (
                <p key={note.role} className={styles.detailNote}>
                  {golem === undefined && detailNotes.length > 1 && (
                    <span className={styles.detailNoteRole}>{note.role}</span>
                  )}
                  {note.description}
                </p>
              ))}
            </div>
          </>
        )}
      </div>

      {shownBlocked.length > 0 && (
        <button
          type="button"
          className={styles.hiddenLine}
          aria-expanded={showHidden}
          aria-controls={`${id}-cannot`}
          disabled={busy}
          onClick={() => {
            if (showHidden && inspectedIndex >= available.length + uncertain.length)
              inspect(undefined);
            setShowHidden((visible) => !visible);
          }}
        >
          {groupLabel}
        </button>
      )}
    </div>
  );
}
