import { useEffect } from 'react';
import golemIcon from '../../assets/branding/golem-icon.svg';
import { useDraftStore } from '../../golem/draftStore';
import {
  activeRunOf,
  chatPlace,
  newChatState,
  readOnlyCause,
  selectedConversation,
  STATUS_LABEL,
} from '../../golem/projection';
import { useViewStore } from '../../golem/viewStore';
import {
  requestReDock,
  retryGolemConnection,
  satelliteActions,
  startGolemSatellite,
} from '../../golem/windowSatellite';
import { retryChangesNothing } from '../../types/golemWindow';
import { isMac } from '../../utils/platform';
import { GolemSurface } from '../Golem/GolemSurface';
import { PlusIcon, SettingsIcon } from '../icons';
import panelStyles from '../Golem/GolemPanel.module.css';
import barStyles from '../layout/PanelCommandBar.module.css';
import styles from './GolemWindowRoot.module.css';

/**
 * The root of the undocked Golem window (#271 spec §5.3).
 *
 * It renders the same `GolemSurface` the docked panel does, over a projection
 * that arrived across the relay, and it owns nothing else: no conversation
 * state, no bridge, no workspace persistence, no command palette, and no path
 * to the IDE's stores — not even transitively. `GolemWindowRoot.test.tsx`
 * poisons every one of those modules and mounts this tree, so the boundary is
 * checked at runtime rather than trusted to the imports written above.
 *
 * Everything the window can change goes out through `satelliteActions()`, which
 * posts an action and waits for main to admit or refuse it. Nothing here
 * assumes an action succeeded.
 */

const WINDOW_TITLE = 'Firn — Golem';
const CONNECTING = 'Connecting to the main window…';
const RETRY_WAIT_HINT = 'Waiting for the main window to give up the transfer';

/** The platform's window-close / reload chords, and nothing adjacent to them. */
function isPrimaryModifier(event: globalThis.KeyboardEvent): boolean {
  return isMac() ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
}

export function GolemWindowRoot() {
  const view = useViewStore((state) => state.view);
  const windowState = useViewStore((state) => state.state);
  const frozen = useViewStore((state) => state.frozen);
  const pendingComposers = useViewStore((state) => state.pendingComposers);
  const connectionError = useViewStore((state) => state.error);
  const projectionError = useViewStore((state) => state.projectionError);
  const error = projectionError ?? connectionError;

  // The relay is started here and only here: one subscription pair, one core,
  // torn down on unmount so StrictMode's second mount owns a clean one.
  useEffect(() => startGolemSatellite(), []);

  useEffect(() => {
    document.title = WINDOW_TITLE;
  }, []);

  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      // A reload would throw away the draft map main handed over and leave Go
      // waiting on a `ready` that can never come. There is no reload here.
      if (event.key === 'F5' || (isPrimaryModifier(event) && event.key.toLowerCase() === 'r')) {
        event.preventDefault();
        return;
      }
      if (!isPrimaryModifier(event)) return;
      if (!event.shiftKey && event.key.toLowerCase() === 'w') {
        event.preventDefault();
        void requestReDock();
        return;
      }
      if (event.shiftKey && event.key.toLowerCase() === 'i') {
        event.preventDefault();
        // Selecting the already-selected conversation is what bumps main's
        // composer focus revision; with nothing selected there is nothing to
        // focus, and inventing an id would select somebody else's chat.
        const selected = useViewStore.getState().view?.selectedConversationId;
        if (selected) satelliteActions().select(selected);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const actions = satelliteActions();
  const conversation = view === null ? null : selectedConversation(view);
  const conversationId = conversation?.identity.conversationId ?? null;

  const draft = useDraftStore((state) =>
    conversationId === null ? '' : (state.drafts[conversationId] ?? '')
  );
  const onDraftChange = (text: string) => {
    if (conversationId === null) return;
    useDraftStore.getState().setDraft(conversationId, text);
  };

  const activeRun = activeRunOf(conversation);
  const statusLabel = activeRun ? STATUS_LABEL[activeRun.phase] : undefined;
  const readOnly =
    view !== null && conversation !== null && readOnlyCause(view, conversation) !== null;

  // Only Go's own `ready` makes this window the visible host. Before it, main
  // is still the one announcing; while this window closes neither is, and what
  // comes then is read by whichever shows the chat next.
  const visible = windowState?.phase === 'ready';
  const canRetry = !retryChangesNothing(windowState);
  const composerPending = conversationId !== null && pendingComposers.has(conversationId);

  // As the docked host: New chat says why whenever it is off (#684 board F).
  // A Send still waiting on main leaves the chat's state unsettled.
  const newChat = view === null ? null : newChatState(view, conversation);
  const canNewChat = newChat?.enabled === true && !frozen && !composerPending;

  return (
    // data-accent pins the window to the glacier accent the docked panel uses,
    // so the two hosts of the same conversation never differ in hue. `hues`
    // declares the Golem colors here: the title bar is a sibling of `.panel`,
    // so it would not see its declarations.
    <div className={`${styles.window} ${panelStyles.hues}`} data-accent="project">
      <header className={styles.titlebar} data-traffic-lights={isMac() ? 'true' : undefined}>
        <span className={styles.wordmark}>
          {/* Decorative, and still while a run is live: the chat shows the run
              (its working line, or the approval it waits on), and the sr-only
              status beside it names the phase. */}
          <img src={golemIcon} alt="" draggable={false} />
          {/* Below 520px the word goes sr-only so the workspace fits (#684). */}
          <span className={styles.name}>GOLEM</span>
          {conversation && (
            <span className={panelStyles.hdrContext} title={chatPlace(conversation)}>
              {chatPlace(conversation)}
            </span>
          )}
          {readOnly && <span className={panelStyles.hdrRo}>· Read-only</span>}
          {statusLabel && <span className={panelStyles.srOnly}>{statusLabel}</span>}
        </span>
        <div className={barStyles.controls}>
          <button
            type="button"
            className={barStyles.control}
            aria-label="Configuration"
            title="Configuration"
            onClick={() => actions.openConfig()}
          >
            <SettingsIcon aria-hidden="true" />
          </button>
          <button
            type="button"
            className={barStyles.control}
            aria-label="New chat"
            title={
              composerPending
                ? 'Waiting for the main window to answer'
                : frozen && newChat?.enabled
                  ? windowState?.phase === 'closing'
                    ? 'Moving Golem back to the main window'
                    : projectionError !== null
                      ? 'Dock in main window to continue'
                      : CONNECTING
                  : (newChat?.title ?? CONNECTING)
            }
            disabled={!canNewChat}
            onClick={() => {
              if (!canNewChat || conversationId === null) return;
              actions.newChat(conversationId);
            }}
          >
            <PlusIcon aria-hidden="true" />
          </button>
          {/* The chord is not discoverable; this button is. */}
          <button type="button" className={styles.dock} onClick={() => void requestReDock()}>
            Dock in main window
          </button>
        </div>
      </header>

      {/* Mounted while empty: a region inserted together with its text reaches
          VoiceOver as created, not changed, and is not spoken. */}
      <div role="alert" className={styles.alertRegion}>
        {error !== null && (
          <p className={styles.error}>
            <span className={styles.reason}>
              {error}
              {projectionError !== null ? (
                <span className={styles.hint}>Dock in main window to continue.</span>
              ) : (
                !canRetry && <span className={styles.hint}>{RETRY_WAIT_HINT}</span>
              )}
            </span>
            {/* Retry is a deliberate no-op while Go still believes the transfer is
                running; a live button there reads as broken. Say why instead. */}
            {projectionError === null && (
              <button
                type="button"
                className={styles.retry}
                title={canRetry ? 'Retry connection' : RETRY_WAIT_HINT}
                disabled={!canRetry}
                onClick={retryGolemConnection}
              >
                Retry connection
              </button>
            )}
          </p>
        )}
      </div>

      <div
        className={`${panelStyles.panel} ${styles.body}`}
        // The Appearance menu's Golem chat colours, as main last published them.
        data-surface={view?.chatSurface}
        role="region"
        aria-label="Golem"
      >
        {view === null ? (
          <p className={styles.loading}>{CONNECTING}</p>
        ) : (
          <GolemSurface
            view={view}
            draft={draft}
            onDraftChange={onDraftChange}
            actions={actions}
            frozen={frozen}
            composerPending={composerPending}
            focusRevision={view.composerFocusRevision}
            visible={visible}
            fileReviewHost={visible && error === null}
          />
        )}
      </div>
    </div>
  );
}
