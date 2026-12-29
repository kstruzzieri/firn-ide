import { useLayoutEffect, useMemo } from 'react';
import { useFileApproval } from '../../golem/approvalSession';
import { useGolemPermissions } from '../../hooks/useGolemPermissions';
import { useShallow } from 'zustand/react/shallow';
import { useDraftStore } from '../../golem/draftStore';
import { reportGolemWindowError, undockGolem } from '../../golem/windowRelay';
import {
  activeRunOf,
  buildGolemView,
  chatPlace,
  isBoundTo,
  newChatState,
  readOnlyCause,
  selectedConversation,
  STATUS_LABEL,
} from '../../golem/projection';
import { useGolemStore } from '../../stores/golemStore';
import { useIDEStore } from '../../stores/ideStore';
import type { GolemActionResult } from '../../types/golem';
import { showGolemConfiguration } from '../../utils/commands';
import golemIcon from '../../assets/branding/golem-icon.svg';
import { PlusIcon, SettingsIcon } from '../icons';
import { PanelBarButton, PanelCommandBar } from '../layout/PanelCommandBar';
import { GolemSurface, type GolemSurfaceActions } from './GolemSurface';
import styles from './GolemPanel.module.css';

/**
 * The docked host for the Golem chat (#226; docked half of #271 §5.1).
 *
 * Two jobs, and only two: the command bar and header context that belong to
 * the IDE's panel chrome, and the *adapter* that turns the passive
 * `GolemSurface`'s callbacks into store calls. The chat tree itself lives in
 * `GolemSurface`, which the undocked window renders with the same projection
 * and a relay-backed set of the same callbacks.
 *
 * Composer text is deliberately not store state: it lives in `useDraftStore`,
 * which is per-window, so the executing owner has nothing to project across the
 * window boundary. The host drops a draft only when admission *accepted* it —
 * a refusal keeps what the user typed and says why.
 */

/**
 * The message a refusal shows when the store somehow omitted its reason. The
 * store never does — every `ok: false` path names one — but `reason` is
 * optional in the contract, and silently swallowing a refusal is the one thing
 * this adapter must not do.
 */
const UNEXPLAINED_REFUSAL = 'Golem refused that action.';

const reportRefusal = (result: GolemActionResult): void => {
  if (result.ok) return;
  useIDEStore.getState().showToast(result.reason ?? UNEXPLAINED_REFUSAL, 'error');
};

interface GolemPanelProps {
  /**
   * The shell's *effective* visibility (#271). Not the saved collapse flag: a
   * saved-open island is still a rail under window pressure, and a hidden mount
   * must neither steal focus nor try to measure itself. Once the satellite
   * window owns the view this is false too, so only one host announces.
   */
  visible: boolean;
  /**
   * The transfer barrier. True only while a docked/undocked handoff is in
   * flight, during which this window is not the owner and may dispatch nothing.
   * The window relay supplies it from the lifecycle; docked-only there is no
   * handoff, so it is absent and the barrier is down.
   */
  frozen?: boolean;
}

export function GolemPanel({ visible, frozen = false }: GolemPanelProps) {
  useGolemPermissions(visible && !frozen);
  // The exact slices `buildGolemView` reads, shallow-compared so an unrelated
  // store change does not rebuild the projection. Deliberately NOT
  // `useShallow(buildGolemView)`: the builder makes a fresh nested
  // `conversations` object on every read, which breaks zustand's stable-snapshot
  // expectation and re-renders forever.
  const slices = useGolemStore(
    useShallow((state) => ({
      conversations: state.conversations,
      permissions: state.permissions,
      sandbox: state.sandbox,
      bridgePhase: state.bridgePhase,
      bridgeError: state.bridgeError,
      hydratedIdentity: state.hydratedIdentity,
      selectedConversationId: state.selectedConversationId,
      composerFocusRevision: state.composerFocusRevision,
      refusalFocus: state.refusalFocus,
      chatSurface: state.chatSurface,
      folderLabel: state.folderLabel,
      repoKey: state.repoKey,
      lastChatByWorkspace: state.lastChatByWorkspace,
    }))
  );
  const view = useMemo(() => buildGolemView(slices), [slices]);
  const windowPhase = useGolemStore((state) => state.windowState.phase);
  const session = useFileApproval()?.session;
  useLayoutEffect(() => {
    if (!session) return;
    // Observe committed owner changes even if two selections are batched into
    // one render. A collapse or transfer keeps the same chat and run.
    const sync = (state: ReturnType<typeof useGolemStore.getState>) => {
      const id = state.selectedConversationId;
      const chat = id ? state.conversations[id] : null;
      if (
        !chat?.available ||
        state.bridgePhase !== 'ready' ||
        !isBoundTo(state.hydratedIdentity, chat.identity)
      ) {
        session.visibility(false, null);
        return;
      }
      session.visibility(
        visible && !frozen && !state.hostFrozen && state.windowState.phase === 'closed',
        { ...chat.identity, runId: chat.activeRunId ?? '' }
      );
    };
    sync(useGolemStore.getState());
    const offChat = useGolemStore.subscribe(sync);
    // The isolated chat owns a disposable root. It still has to retire
    // when the IDE commits a different folder or workspace in either host.
    const offWorkspace = useIDEStore.subscribe((state, previous) => {
      if (
        state.workspace?.path !== previous.workspace?.path ||
        state.activeWorkspaceId !== previous.activeWorkspaceId
      )
        session.retire();
    });
    return () => {
      offChat();
      offWorkspace();
    };
  }, [session, visible, frozen]);

  const conversation = selectedConversation(view);
  const conversationId = conversation?.identity.conversationId ?? null;

  // Subscribed on its own so typing re-renders the composer without rebuilding
  // the whole projection.
  const draft = useDraftStore((state) =>
    conversationId === null ? '' : (state.drafts[conversationId] ?? '')
  );

  // Not manually memoized: the React Compiler keeps this stable on its own, and
  // a hand-written useCallback over `conversationId` defeats its analysis.
  const onDraftChange = (text: string) => {
    if (conversationId === null) return;
    useDraftStore.getState().setDraft(conversationId, text);
  };

  /**
   * The docked adapter. Admission is synchronous here — the store is in this
   * window — so an accepted Send drops the draft in the same tick and a refused
   * one keeps it and explains itself. New chat keeps the chat it leaves, draft
   * and all (#684). (The satellite holds its Send lock open until the relay
   * acknowledges instead, and must not run this clearing adapter: an uncertain
   * relay failure has to keep both the draft and the action id.)
   */
  const actions = useMemo<GolemSurfaceActions>(
    () => ({
      send(id, text) {
        const result = useGolemStore.getState().submitTurn(id, text);
        if (result.ok) useDraftStore.getState().clear(id);
        else reportRefusal(result);
      },
      newChat: (id) => reportRefusal(useGolemStore.getState().newChat(id)),
      allowAndSend: (id, runId, challengeId) =>
        reportRefusal(useGolemStore.getState().allowAndSend(id, runId, challengeId)),
      cancelRun: (runId) => reportRefusal(useGolemStore.getState().cancelRun(runId)),
      retry: (id) => reportRefusal(useGolemStore.getState().retryLastFailed(id)),
      updateQueued: (id, queueId, text) =>
        reportRefusal(useGolemStore.getState().updateQueuedTurn(id, queueId, text)),
      removeQueued: (id, queueId) =>
        reportRefusal(useGolemStore.getState().removeQueuedTurn(id, queueId)),
      select: (id) => reportRefusal(useGolemStore.getState().selectConversation(id)),
      heard: (id, heard) => void useGolemStore.getState().markHeard(id, heard),
      openConfig: showGolemConfiguration,
      retrySandbox: () => useGolemStore.getState().checkPermissions(true),
    }),
    []
  );

  const activeRun = activeRunOf(conversation);
  const statusLabel = activeRun ? STATUS_LABEL[activeRun.phase] : undefined;
  const readOnly = conversation !== null && readOnlyCause(view, conversation) !== null;

  // New chat starts another chat and keeps this one (#684). Whenever it is off
  // its tooltip names why (board F), so it is never refused after a click.
  const newChat = newChatState(view, conversation);
  // Deliberately not gated on `bridgePhase`: a window is a place to put the
  // chat, and it opens with no repository bound at all (#271 §5.3).
  const canUndock = windowPhase === 'closed' && !frozen;

  return (
    // data-accent pins the whole panel to the glacier accent the way
    // Terminal.tsx does, so Send, focus rings, and the Golem chrome share one
    // accent regardless of the workspace.
    // data-surface is the Appearance menu's Golem chat colours (#684).
    <div className={styles.panel} data-accent="project" data-surface={view.chatSurface}>
      <div className={styles.chrome}>
        <PanelCommandBar
          panel="golem"
          name="GOLEM"
          tile={
            // Decorative, and still while a run is live: the chat shows the run
            // (its working line, or the approval it waits on), and the sr-only
            // status in `meta` names its phase.
            <img src={golemIcon} alt="" draggable={false} />
          }
          meta={
            conversation || statusLabel ? (
              <>
                {/* Layout O (#684): the chat's folder and workspace, shortened
                    with an ellipsis (the tooltip has it all), and a read-only
                    chat's state outside that span, so it is never cut off. */}
                {conversation && (
                  <span className={styles.hdrContext} title={chatPlace(conversation)}>
                    {chatPlace(conversation)}
                  </span>
                )}
                {readOnly && <span className={styles.hdrRo}>· Read-only</span>}
                {statusLabel && <span className={styles.srOnly}>{statusLabel}</span>}
              </>
            ) : undefined
          }
          controls={
            <>
              <PanelBarButton label="Configuration" onClick={() => actions.openConfig()}>
                <SettingsIcon aria-hidden="true" />
              </PanelBarButton>
              {/* Same predicate as the `golem-undock` command, and the
                  same error handler: a window already open, opening, or handing
                  back is not something a second request can help. */}
              <PanelBarButton
                label="Undock into a window"
                title={canUndock ? 'Undock into a window' : 'Golem is already moving windows'}
                disabled={!canUndock}
                onClick={() => {
                  void undockGolem().catch(reportGolemWindowError);
                }}
              >
                <span className={styles.undockGlyph} aria-hidden="true">
                  ⧉
                </span>
              </PanelBarButton>
              <PanelBarButton
                label="New chat"
                title={frozen ? 'Golem is moving windows' : newChat.title}
                disabled={!newChat.enabled || frozen}
                onClick={() => {
                  if (frozen || !newChat.enabled || conversationId === null) return;
                  actions.newChat(conversationId);
                }}
              >
                <PlusIcon aria-hidden="true" />
              </PanelBarButton>
            </>
          }
          onCollapse={() => useIDEStore.getState().setGolemPanelCollapsed(true)}
        />
      </div>

      <GolemSurface
        view={view}
        draft={draft}
        onDraftChange={onDraftChange}
        actions={actions}
        frozen={frozen}
        // Spec §5.3: the frozen host says why its composer is disabled, placed
        // beneath the chat band so it never splits the header block.
        frozenNotice={frozen ? 'Moving Golem to its own window…' : undefined}
        // Docked admission settles inside the handler, so nothing is pending.
        composerPending={false}
        focusRevision={view.composerFocusRevision}
        visible={visible}
        shownElsewhere={windowPhase === 'ready'}
        fileReviewHost={windowPhase === 'closed'}
      />
    </div>
  );
}
