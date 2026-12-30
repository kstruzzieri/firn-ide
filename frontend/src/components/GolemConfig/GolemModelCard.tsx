/**
 * The Golem model row (#490, design 5.1 and 5.10).
 *
 * Golem Configuration opens on this card: the model Golem chat and commit
 * messages run on, where it runs, and Change. Change is a disclosure over the
 * picker — the agent route editor in its Golem reading (`RouteEditor`'s
 * `golem`) — which stages through the same candidate and `onStage` as the
 * route editor. Use model hands the staged change to the workspace's Apply;
 * nothing here writes.
 *
 * The row names no role and no CLI: Firn cannot know which file a golem CLI
 * loads, and roles are managed under Shared configuration.
 */

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type {
  ModelPickerRequest,
  ModelProjection,
  ProviderProjection,
  RouteProjection,
} from '../../types/golem';
import {
  answersAfter,
  floorShortfalls,
  providerMove,
  stagedAnswersOf,
  changeStableID,
  type Change,
  type Draft,
} from '../../types/golemConfig';
import { Staged, Was } from './Cell';
import { AccessLine, FloorWarnings, CapabilityDetails } from './CapabilityDetails';
import { CLASSIFICATION_LABEL, GOLEM_USE_CASE, golemModelVerdict } from './golemModel';
import styles from './GolemConfig.module.css';
import { RouteEditor } from './RouteEditor';

export const GOLEM_CHANGE_ID = 'golem-model-change';
export const GOLEM_PICKER_ID = 'golem-model-picker';
const READONLY_DETAILS_ID = 'golem-model-details';
const LOCK_ID = 'golem-model-locked';
const EDITOR_ID = 'golem-model-editor';
/** The picker's Apply gate key; never a route row's (`routeRowKey`). */
export const GOLEM_ROW_KEY = '\u0000golem-model';

export interface GolemModelCardProps {
  routes: readonly RouteProjection[];
  models: readonly ModelProjection[];
  providers: readonly ProviderProjection[];
  draft: Draft;
  /** The draft's changes as projected, as the routing card reads them. */
  changes: readonly Change[];
  /** False while the surface is locked or the document cannot be written. */
  editable: boolean;
  /** Why Change is unavailable, as visible text; '' while it is available. */
  lockReason: string;
  /** Whether the picker is open. The workspace owns it: it outlives a remount. */
  open: boolean;
  request?: ModelPickerRequest;
  onToggle: () => void;
  /** Returns true when closing handed focus to another surface (e.g. Golem chat). */
  onClose: (reason: 'cancel' | 'staged') => boolean;
  /** True when nothing else is staged on the page: the action reads Use model. */
  applies: boolean;
  /** True while a Use model write is pending or in flight: the picker shows its outcome. */
  applying: boolean;
  /** The write's outcome when Use model started it: a refusal or challenge shows here. */
  outcome?: ReactNode;
  onStage: (changes: Change[], drop: string[], keep?: Change[]) => void;
  onUnstagedChange: (rowKey: string, unstaged: boolean) => void;
  /** Apply the change Use model just staged. Returns true while a chat request owns return focus. */
  onUse: () => boolean;
  /** A name the picker does not list: open the agent route editor on it. */
  onNotListed: (name: string) => void;
  /** Why the picker may not stage now (Shared configuration holds unfinished input). */
  stageBlocked: string;
}

export function GolemModelCard({
  routes,
  models,
  providers,
  draft,
  changes,
  editable,
  lockReason,
  open,
  request,
  onToggle,
  onClose,
  applies,
  applying,
  outcome,
  onStage,
  onUnstagedChange,
  onUse,
  onNotListed,
  stageBlocked,
}: GolemModelCardProps) {
  /**
   * The picker mounts on first open and stays mounted while folded, so an
   * edit made inside survives closing it (5.10). Cancel and Done unmount it.
   */
  const [mounted, setMounted] = useState(open);
  if (open && !mounted) setMounted(true);
  const [readOnlyDetailsOpen, setReadOnlyDetailsOpen] = useState(false);
  const [announcement, setAnnouncement] = useState('');
  /** Bumped to hand focus back to Change once the commit that closes the picker lands. */
  const [focusNonce, setFocusNonce] = useState(0);
  useEffect(() => {
    if (focusNonce > 0) document.getElementById(GOLEM_CHANGE_ID)?.focus();
  }, [focusNonce]);

  const role = routes.find((route) => route.useCase === GOLEM_USE_CASE)?.role ?? null;
  const applied = role === null ? null : (models.find((model) => model.role === role) ?? null);
  const staged = changes.find((change) => changeStableID(change) === `route:${GOLEM_USE_CASE}`);
  const affected =
    staged ?? changes.find((change) => change.kind === 'route' && change.changeRole === role);
  const stagedModel = affected?.kind === 'route' ? affected.modelFacts : null;
  /** The agent route's raw staged change, as one string: the editor's identity. */
  const stagedKey = JSON.stringify(
    draft.changes.find((change) => changeStableID(change) === `route:${GOLEM_USE_CASE}`) ?? null
  );
  const shown =
    stagedModel ??
    (applied === null
      ? null
      : {
          provider: applied.provider,
          model: applied.modelName,
        });
  const classification =
    shown === null
      ? undefined
      : providers.find((provider) => provider.name === shown.provider)?.classification;
  const movesModel =
    stagedModel !== null &&
    (applied === null ||
      stagedModel.provider !== applied.provider ||
      stagedModel.model !== applied.modelName);
  // One object per document, as the routing card keeps it: the editor caches
  // its per-card verdicts on it.
  const base = useMemo(() => ({ routes: [...routes], models: [...models] }), [routes, models]);

  // Re-read the exact selector even on a same-revision refresh. A new manual
  // declaration has no access history in this projection.
  const card =
    stagedModel === null
      ? applied
      : models.find(
          (model) =>
            model.provider === stagedModel.provider && model.modelName === stagedModel.model
        );
  const answers =
    affected?.kind === 'route'
      ? stagedAnswersOf(base, changes, affected)
      : applied && answersAfter(base, changes, applied);
  const short = answers && floorShortfalls(answers, [GOLEM_USE_CASE]);
  const target =
    stagedModel !== null
      ? {
          modelName: stagedModel.model,
          type: stagedModel.type,
          capabilityFacts: card?.capabilityFacts,
        }
      : card;
  const verdict =
    target &&
    short &&
    golemModelVerdict(target, short, card ? !!providerMove(changes, card.provider) : false);

  const unavailable = !editable && lockReason !== '';
  const detailsRef = useRef<HTMLButtonElement>(null);
  const inspectReadOnly =
    unavailable &&
    request?.mode === 'settings' &&
    !!card &&
    request.destination?.provider === card.provider &&
    request.destination.model === card.modelName;
  const [seenReadOnly, setSeenReadOnly] = useState<ModelPickerRequest>();
  if (inspectReadOnly && request !== seenReadOnly) {
    setSeenReadOnly(request);
    setReadOnlyDetailsOpen(true);
  }
  useEffect(() => {
    if (!request || !unavailable) return;
    if (inspectReadOnly) detailsRef.current?.focus();
    else document.getElementById(GOLEM_CHANGE_ID)?.focus();
  }, [request, unavailable, inspectReadOnly]);

  return (
    <section className={`${styles.card} ${styles.golemCard}`} aria-labelledby="golem-model-title">
      <div className={styles.golemRow}>
        <h3 id="golem-model-title" className={styles.cardTitle}>
          Golem model
        </h3>
        <span className={styles.golemModel} data-testid="golem-model-current">
          {shown === null ? (
            'No model yet'
          ) : (
            <>
              {movesModel ? <Staged value={shown.model} /> : <strong>{shown.model}</strong>}
              {` via ${shown.provider}`}
            </>
          )}
        </span>
        {/* The chat panel's own badge: where a prompt to this model goes. */}
        {classification !== undefined && (
          <span className={styles.golemBadge} data-classification={classification}>
            {CLASSIFICATION_LABEL[classification]}
          </span>
        )}
        {movesModel && applied !== null && <Was value={applied.modelName} />}
        <span className={styles.grow} />
        {/* A disclosure: its state, the fold it controls, focus kept on it. It
            stays focusable while unavailable so the reason is read with it. */}
        <button
          type="button"
          id={GOLEM_CHANGE_ID}
          className={`${styles.button} ${styles.small}`}
          aria-expanded={open && !unavailable}
          aria-controls={GOLEM_PICKER_ID}
          aria-disabled={unavailable || undefined}
          aria-describedby={unavailable ? LOCK_ID : undefined}
          onClick={() => {
            if (!unavailable) onToggle();
          }}
        >
          Change
          <span className={styles.srOnly}> Golem model</span>
        </button>
      </div>
      <p className={styles.golemLine}>Runs Golem chat and commit messages.</p>
      {verdict && (
        <p className={styles.golemLine}>
          {card && <FloorWarnings model={card} />}
          {verdict.eligible ? (
            'Can run Golem'
          ) : (
            <>
              {short?.some((item) => !item.unverified) && "Can't run Golem · "}
              {verdict.reason}
            </>
          )}
        </p>
      )}
      {card && <AccessLine model={card} />}
      {unavailable && card && (
        <div className={styles.golemLine}>
          <button
            type="button"
            className={`${styles.button} ${styles.small} ${styles.quiet}`}
            ref={detailsRef}
            aria-expanded={readOnlyDetailsOpen}
            aria-controls={READONLY_DETAILS_ID}
            onClick={() => setReadOnlyDetailsOpen((current) => !current)}
          >
            <span
              className={styles.caret}
              data-open={readOnlyDetailsOpen || undefined}
              aria-hidden="true"
            />
            Details
            <span className={styles.srOnly}>{` of ${card.modelName}`}</span>
          </button>
          <div id={READONLY_DETAILS_ID} hidden={!readOnlyDetailsOpen}>
            <CapabilityDetails
              evidence={card.capabilityFacts.evidence}
              provider={card.provider}
              modelName={card.modelName}
            />
          </div>
        </div>
      )}
      {unavailable && (
        <p id={LOCK_ID} className={styles.fieldHint}>
          {lockReason}
        </p>
      )}

      <span className={styles.srOnly} role="status" aria-live="polite" aria-atomic="true">
        {announcement}
      </span>

      <div id={GOLEM_PICKER_ID} className={styles.golemPicker} hidden={!open || unavailable}>
        {outcome}
        {mounted && editable && !applying && (
          <RouteEditor
            // Re-seeded whenever the agent route's staged change moves under
            // it (Shared configuration stages the same route), so the picker
            // never compares against, or re-sends, a row that is gone.
            key={stagedKey}
            id={EDITOR_ID}
            useCase={GOLEM_USE_CASE}
            role={role}
            current={applied}
            providers={providers}
            models={models}
            base={base}
            draft={draft}
            staged={staged}
            rowKey={GOLEM_ROW_KEY}
            golem={{ applies, onNotListed, request }}
            stageBlocked={stageBlocked}
            onStage={onStage}
            onUnstagedChange={onUnstagedChange}
            onClose={(reason) => {
              setMounted(false);
              if (!onClose(reason ?? 'cancel')) setFocusNonce((nonce) => nonce + 1);
            }}
            onStaged={(message) => {
              setMounted(false);
              setAnnouncement(message);
              // Done leaves the draft in configuration for the page's Apply.
              if (applies) {
                if (!onUse()) setFocusNonce((nonce) => nonce + 1);
              } else {
                onClose('staged');
                setFocusNonce((nonce) => nonce + 1);
              }
            }}
          />
        )}
      </div>
    </section>
  );
}
