import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import {
  createMergeResolutionEditor,
  type MergeResolutionEditor,
  type MergeResolutionState,
} from './codemirror';
import {
  useGitStore,
  type MergeDecision,
  type MergeOverwriteRequest,
  type MergeSession,
  type SidesMergeSession,
  type TextMergeSession,
} from '../../stores/gitStore';
import { useEditorSyntaxTheme } from '../../stores/ideStore';
import { useLiveAnnouncement } from '../../hooks/useLiveAnnouncement';
import { beginEditorIntent } from '../../utils/editorIntent';
import { moveTwoButtonDialogFocus } from '../../utils/twoButtonDialog';
import { GitConflictStages, GitFileAtRev } from '../../wails/bindings';
import { decisionLabel, describeMergeAnnouncement } from './mergeAnnouncement';
import { AlertCircleIcon, AlertTriangleIcon } from '../icons';
import styles from './MergeResolutionView.module.css';

type BaseStrip =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'text'; content: string }
  | { status: 'message'; message: string }
  | { status: 'error'; message: string };

const REGIONS_CARRY_BASE = (session: TextMergeSession) =>
  session.regions.some((region) => region.hasBase);

function initialState(session: TextMergeSession): MergeResolutionState {
  return {
    activeIndex: null,
    decisions: session.decisions,
    order: 'current-first',
  };
}

function decisionClass(decision: MergeDecision | undefined): string {
  return decision ? styles[`decision${decision}`] : styles.unresolved;
}

/** Remaining work is stated as a count, not an ordinal: the queue shrinks as
 * files finalize, so "File 2 of 3" would reset to "File 1 of 2" on the next
 * advance and read as going backwards. */
function remainingLabel(session: MergeSession): string {
  const remaining = session.fileQueue.length;
  return `${remaining} conflicted file${remaining === 1 ? '' : 's'} remaining`;
}

/** Where keyboard focus should land after a notice resolves: the live Result
 * document, or the first whole-file side choice. */
type FocusResult = () => void;

export function MergeResolutionView({
  session,
  visible,
  onFinalizingChange,
}: {
  session: MergeSession;
  visible: boolean;
  onFinalizingChange?: (finalizing: boolean) => void;
}) {
  const [finalizing, setFinalizingState] = useState(false);
  // The overwrite confirmation is owned here so both renderers ask the same
  // question, and so the request survives the renderer's own re-renders.
  const [overwriteRequest, setOverwriteRequest] = useState<MergeOverwriteRequest | null>(null);
  const requestOverwrite = (result?: string) => {
    const { external, requestRevision } = session;
    if (external?.kind !== 'changed' || external.scope !== 'worktree') return;
    setOverwriteRequest({ requestRevision, observedVersion: external.observedVersion, result });
  };
  // The wrapper owns the surface element so one key handler covers both
  // renderers (and the editor inside them), and one discard confirmation is
  // rendered no matter which kind is open.
  const sectionRef = useRef<HTMLElement>(null);
  const focusResultRef = useRef<FocusResult>(() => {});
  const focusResult = useCallback(() => focusResultRef.current(), []);
  const setFinalizing = useCallback(
    (next: boolean) => {
      setFinalizingState(next);
      onFinalizingChange?.(next);
    },
    [onFinalizingChange]
  );

  useEffect(() => {
    return () => onFinalizingChange?.(false);
  }, [onFinalizingChange]);

  // [#550] A queue advance passes through no session, so the finalized file's
  // view unmounts with the Write & stage that held focus, and this view is a new
  // one: the focusResult the old view then calls names its own destroyed editor.
  // So the next file's view takes focus into its Result when it mounts during
  // the advance, and only while nothing else holds focus. Children's effects
  // run first, so the Result exists by now.
  useEffect(() => {
    const active = document.activeElement;
    if (!useGitStore.getState().mergeAdvancePending) return;
    if (active === null || active === document.body) focusResult();
  }, [focusResult]);

  const handleKeyDown = (event: React.KeyboardEvent) => {
    if (event.key !== 'Escape') return;
    // CodeMirror consumed it (collapsing a selection), or the platform is
    // ending an IME composition — key code 229 is the Windows/macOS IME
    // placeholder, where `key` is not the physical key at all.
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) return;
    // An open confirmation owns Escape. The browser turns an uncancelled
    // keydown into the dialog's `cancel` event; preventing it here would
    // suppress that and raise an unrelated merge-close request instead.
    if (event.target instanceof Element && event.target.closest('dialog[open]')) return;
    // A write or a reload in flight owns the session; Escape must not race it.
    if (finalizing || session.reloadPending) return;
    event.preventDefault();
    // Closing the surface in front is an intent, as the tab X's is, even if a
    // discard prompt follows (#772).
    if (visible) beginEditorIntent();
    // The store decides pristine-vs-touched: closing writes nothing, so the
    // only thing at stake is the user's in-session work.
    useGitStore.getState().requestMergeClose();
  };

  return (
    <section
      ref={sectionRef}
      className={styles.root}
      aria-label={`Merge resolution for ${session.path}`}
      onKeyDown={handleKeyDown}
    >
      {session.kind === 'sides' ? (
        <SidesResolutionContent
          session={session}
          finalizing={finalizing}
          setFinalizing={setFinalizing}
          focusResult={focusResult}
          focusResultRef={focusResultRef}
          requestOverwrite={requestOverwrite}
        />
      ) : (
        <TextResolutionContent
          session={session}
          visible={visible}
          finalizing={finalizing}
          setFinalizing={setFinalizing}
          focusResult={focusResult}
          focusResultRef={focusResultRef}
          sectionRef={sectionRef}
          requestOverwrite={requestOverwrite}
        />
      )}
      {/* A hidden merge tab (or collapsed Files column) must not hide the modal. */}
      {session.closeRequested &&
        createPortal(
          <MergeDiscardDialog key={session.requestRevision} session={session} />,
          document.body
        )}
      {/* Outside the pane for the same reason: another surface can be put in
          front while this question is open. */}
      {overwriteRequest &&
        overwriteRequest.requestRevision === session.requestRevision &&
        createPortal(
          <MergeOverwriteDialog
            key={overwriteRequest.requestRevision}
            session={session}
            request={overwriteRequest}
            focusResult={focusResult}
            onSettled={() => setOverwriteRequest(null)}
            setFinalizing={setFinalizing}
          />,
          document.body
        )}
    </section>
  );
}

/**
 * The one external-change notice, shared by both renderers.
 *
 * The live region holds only the message; the actions are siblings, so a screen
 * reader announcing the change does not read the buttons as part of it.
 */
function MergeExternalNotice({
  session,
  focusResult,
  disabled,
  onReloadChange,
}: {
  session: MergeSession;
  focusResult: FocusResult;
  disabled: boolean;
  onReloadChange?: (pending: boolean) => void;
}) {
  const actionRef = useRef<HTMLButtonElement>(null);
  const external = session.external;
  const shown = external && !(external.kind === 'changed' && external.hidden) ? external : null;

  const reload = async () => {
    if (session.reloadPending) return;
    onReloadChange?.(true);
    try {
      await useGitStore.getState().applyMergeReload();
      // A notice that survived the read still needs the user's attention.
      if (useGitStore.getState().mergeSession?.external) {
        actionRef.current?.focus();
        return;
      }
      focusResult();
    } finally {
      onReloadChange?.(false);
    }
  };

  // Reload and Retry are aria-disabled, not disabled, while their reload runs:
  // WebKit moves keyboard focus to <body> when the focused button is disabled
  // and does not return it. The store ignores a second press.
  let polite = '';
  let assertive = '';
  let actions: ReactNode = null;
  if (shown?.kind === 'changed') {
    polite =
      shown.scope === 'conflict'
        ? `The conflict in ${session.path} changed outside Firn: Current and Incoming no longer match what you reviewed. Reload to continue.`
        : `${session.path} changed outside Firn while you were resolving it. Reload to start from the file as it is now, or keep working — writing will then ask you to confirm the overwrite.`;
    actions = (
      <>
        <button
          ref={actionRef}
          type="button"
          className={styles.secondaryButton}
          onClick={() => void reload()}
          disabled={disabled}
          aria-disabled={session.reloadPending}
        >
          Reload (discard decisions)
        </button>
        {shown.scope === 'worktree' && (
          <button
            type="button"
            className={styles.secondaryButton}
            onClick={() => {
              useGitStore.getState().acknowledgeMergeExternal();
              focusResult();
            }}
            disabled={disabled || session.reloadPending}
          >
            Keep working
          </button>
        )}
      </>
    );
  } else if (shown?.kind === 'resolved-outside') {
    assertive = shown.message;
    actions = (
      <button
        type="button"
        className={styles.secondaryButton}
        // Through the same guard as every other close: a touched session
        // still gets its discard confirmation. Only clickable while the view is
        // shown (a hidden pane is display: none), so closing it is always an
        // intent (#772).
        onClick={() => {
          beginEditorIntent();
          useGitStore.getState().requestMergeClose();
        }}
        disabled={disabled}
      >
        Close
      </button>
    );
  } else if (shown) {
    assertive = shown.message;
    actions = (
      <button
        ref={actionRef}
        type="button"
        className={styles.secondaryButton}
        onClick={() => void reload()}
        disabled={disabled}
        aria-disabled={session.reloadPending}
      >
        Retry
      </button>
    );
  }

  // Both regions are mounted while empty, under a slot whose display never
  // changes (`.notice` only decorates it): a region inserted together with its
  // text, or whose parent changes display type with it, reaches VoiceOver as
  // created, not changed, and is not spoken. The icon is the regions' sibling,
  // never their wrapper, and hidden: the message says what happened.
  return (
    <div className={shown ? `${styles.noticeSlot} ${styles.notice}` : styles.noticeSlot}>
      {shown && <AlertTriangleIcon className={styles.noticeIcon} aria-hidden="true" />}
      <span className={styles.noticeMessage} data-testid="merge-notice">
        <span role="status">{polite}</span>
        <span role="alert">{assertive}</span>
      </span>
      {actions && <div className={styles.noticeActions}>{actions}</div>}
    </div>
  );
}

/** What the discard confirmation calls each transition that can raise it. */
const DISCARD_COPY = {
  close: { subject: 'Closing', action: 'Discard and close' },
  switch: { subject: 'Switching folders', action: 'Discard and switch' },
  quit: { subject: 'Quitting', action: 'Discard and quit' },
} as const;

/** The shared discard confirmation. Discarding never writes or stages the
 * merge result, so the only thing at stake is the user's in-session work —
 * which is exactly what this names. */
function MergeDiscardDialog({ session }: { session: MergeSession }) {
  const intent = session.leave?.intent ?? 'close';
  const copy = DISCARD_COPY[intent];
  const dialogRef = useRef<HTMLDialogElement>(null);
  const keepRef = useRef<HTMLButtonElement>(null);
  const discardRef = useRef<HTMLButtonElement>(null);
  const invokerRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || dialog.open) return;
    const active = document.activeElement;
    invokerRef.current = active instanceof HTMLElement ? active : null;
    dialog.showModal();
    // Initial focus on the non-destructive choice.
    keepRef.current?.focus();
  }, []);

  const restoreInvoker = () => {
    // Everything outside a modal dialog is inert until it closes, so the
    // invoker cannot take focus while the dialog is open. React unmounts the
    // node afterwards, which would drop focus to <body>.
    dialogRef.current?.close();
    const invoker = invokerRef.current;
    if (invoker?.isConnected) invoker.focus();
  };

  return (
    <dialog
      ref={dialogRef}
      className={styles.dialog}
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="merge-discard-title"
      aria-describedby="merge-discard-description"
      onKeyDown={(event) => moveTwoButtonDialogFocus(event, keepRef.current, discardRef.current)}
      onCancel={(event) => {
        // Escape inside the dialog cancels the request, never the session.
        event.preventDefault();
        useGitStore.getState().cancelMergeClose(session.requestRevision);
        restoreInvoker();
      }}
    >
      <h2 id="merge-discard-title" className={styles.dialogTitle}>
        Discard your merge decisions?
      </h2>
      <p id="merge-discard-description" className={styles.dialogBody}>
        {copy.subject} discards the decisions you have made for {session.path} in this session.
        Discarding does not write or stage the merge result.
        {/* The backend closes the app on a second quit request, or when this
            one goes unanswered, without asking again. */}
        {intent === 'quit' &&
          ' If you quit again or leave this question unanswered, Firn closes and these decisions are lost.'}
      </p>
      {/* Mounted while empty: a region inserted together with its text reaches
          VoiceOver as created, not changed, and is not spoken. Outside the
          description above, whose text is the dialog's own description. */}
      <p role="status" className={styles.dialogReminder}>
        {session.closeReminder ? 'Answer this question first.' : ''}
      </p>
      <div className={styles.dialogActions}>
        <button
          ref={keepRef}
          type="button"
          className={styles.secondaryButton}
          onClick={() => {
            useGitStore.getState().cancelMergeClose(session.requestRevision);
            restoreInvoker();
          }}
        >
          Keep working
        </button>
        <button
          ref={discardRef}
          type="button"
          className={styles.finalizeButton}
          onClick={() => {
            if (session.leave) restoreInvoker();
            useGitStore.getState().confirmMergeClose(session.requestRevision);
          }}
        >
          {copy.action}
        </button>
      </div>
    </dialog>
  );
}

/**
 * Explicit consent to overwrite a working-tree change the user has been shown.
 *
 * "Keep working" only hid the notice; this is the separate, destructive step,
 * and the store re-reads the file at this moment so a version that moved again
 * while the dialog was open is refused rather than clobbered.
 */
function MergeOverwriteDialog({
  session,
  request,
  focusResult,
  onSettled,
  setFinalizing,
}: {
  session: MergeSession;
  request: MergeOverwriteRequest;
  focusResult: FocusResult;
  onSettled: () => void;
  setFinalizing: (finalizing: boolean) => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const invokerRef = useRef<HTMLElement | null>(null);
  const submittingRef = useRef(false);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    const dialog = dialogRef.current;
    // Already open: StrictMode is replaying this effect, and the control with
    // focus is now this dialog's own button, not the invoker.
    if (!dialog || dialog.open) return;
    const active = document.activeElement;
    invokerRef.current = active instanceof HTMLElement ? active : null;
    dialog.showModal();
    // Initial focus on the non-destructive choice.
    cancelRef.current?.focus();
  }, []);

  const closeNow = () => {
    // See restoreInvoker in MergeDiscardDialog: the invoker is inert until the
    // dialog itself closes.
    dialogRef.current?.close();
    const invoker = invokerRef.current;
    onSettled();
    const live = useGitStore.getState().mergeSession;
    const sameSession = live?.requestRevision === request.requestRevision;
    const invokerDisabled =
      (invoker instanceof HTMLButtonElement && invoker.disabled) ||
      (sameSession &&
        Boolean(live.external) &&
        !(live.external?.kind === 'changed' && live.external.scope === 'worktree'));
    if (invoker?.isConnected && !invokerDisabled) {
      invoker.focus();
    } else if (sameSession) {
      focusResult();
    }
  };

  const cancel = () => {
    if (submittingRef.current) return;
    closeNow();
  };

  const confirm = async () => {
    if (submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    setFinalizing(true);
    try {
      await useGitStore.getState().mergeOverwriteAndStage(request);
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
      setFinalizing(false);
      closeNow();
    }
  };

  return (
    <dialog
      ref={dialogRef}
      className={styles.dialog}
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="merge-overwrite-title"
      aria-describedby="merge-overwrite-description"
      onKeyDown={(event) => moveTwoButtonDialogFocus(event, cancelRef.current, confirmRef.current)}
      onCancel={(event) => {
        event.preventDefault();
        cancel();
      }}
    >
      <h2 id="merge-overwrite-title" className={styles.dialogTitle}>
        Overwrite the outside change?
      </h2>
      <p id="merge-overwrite-description" className={styles.dialogBody}>
        {session.path} changed outside Firn after this session opened. Writing your resolution
        replaces those changes on disk and stages the result. If the file changes again before the
        write lands, it will be refused instead.
      </p>
      <div className={styles.dialogActions}>
        <button
          ref={cancelRef}
          type="button"
          className={styles.secondaryButton}
          disabled={submitting}
          onClick={cancel}
        >
          Cancel
        </button>
        <button
          ref={confirmRef}
          type="button"
          className={styles.finalizeButton}
          aria-disabled={submitting}
          onClick={() => void confirm()}
        >
          Overwrite and stage
        </button>
      </div>
    </dialog>
  );
}

function TextResolutionContent({
  session,
  visible,
  finalizing,
  setFinalizing,
  focusResult,
  focusResultRef,
  sectionRef,
  requestOverwrite,
}: {
  session: TextMergeSession;
  visible: boolean;
  finalizing: boolean;
  setFinalizing: (finalizing: boolean) => void;
  focusResult: FocusResult;
  focusResultRef: React.RefObject<FocusResult>;
  sectionRef: React.RefObject<HTMLElement | null>;
  requestOverwrite: (result?: string) => void;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<MergeResolutionEditor | null>(null);
  const sessionRef = useRef(session);
  const openedSessionRef = useRef(session);
  const reloadAnnouncementPendingRef = useRef(false);
  const decisionsRef = useRef(session.decisions);
  const activeIndexRef = useRef<number | null>(null);
  const hadSurfaceFocusRef = useRef(false);
  const themeId = useEditorSyntaxTheme();
  const themeIdRef = useRef(themeId);
  const appliedThemeIdRef = useRef(themeId);
  themeIdRef.current = themeId;
  const [resolutionState, setResolutionState] = useState(() => initialState(session));
  const [resolutionRefusal, setResolutionRefusal] = useState<string | null>(null);
  const [reopened, setReopened] = useState<number | null>(null);
  const [base, setBase] = useState<BaseStrip>({ status: 'idle' });
  const [baseExpanded, setBaseExpanded] = useState(false);
  const [announcement, setAnnouncement] = useState(() => {
    const remaining = session.regions.length - Object.keys(session.decisions).length;
    return {
      text: `${remaining} conflict${remaining === 1 ? '' : 's'} unresolved.`,
      deferred: false,
    };
  });
  const reloadAnnouncement = useMemo(
    () => ({ text: announcement.deferred ? announcement.text : '' }),
    [announcement]
  );
  const liveReloadAnnouncement = useLiveAnnouncement(reloadAnnouncement, true);
  sessionRef.current = session;
  focusResultRef.current = () => editorRef.current?.view.focus();

  const handleReloadChange = (pending: boolean) => {
    const announceCompletion = reloadAnnouncementPendingRef.current;
    reloadAnnouncementPendingRef.current = pending;
    if (!pending && !announceCompletion) return;
    const current = useGitStore.getState().mergeSession;
    const remaining =
      current?.kind === 'text' ? current.regions.length - Object.keys(current.decisions).length : 0;
    setAnnouncement({
      text:
        !pending && current?.kind === 'text' && !current.external
          ? `${remaining} conflict${remaining === 1 ? '' : 's'} unresolved.`
          : '',
      deferred: true,
    });
  };

  // Reset the strip whenever the session identity changes — a new file or a
  // fresh openMergeResolution request must not show the previous file's base.
  useEffect(() => {
    setBase({ status: 'idle' });
    setBaseExpanded(false);
  }, [session.path, session.requestRevision]);

  const loadBase = async () => {
    if (base.status !== 'idle' && base.status !== 'error') return;
    setBase({ status: 'loading' });
    const { path, repoRoot, requestRevision } = sessionRef.current;
    // Session identity is `requestRevision` (monotonic per openMergeResolution),
    // NOT `epoch` — epoch is workspace-scoped and starts at 0, so comparing it to
    // a session epoch would be wrong. If the prop swaps mid-fetch, sessionRef
    // advances and we bail.
    const isStale = () =>
      sessionRef.current.path !== path || sessionRef.current.requestRevision !== requestRevision;
    try {
      const stages = await GitConflictStages(repoRoot, path);
      if (isStale()) return;
      if (!stages.base) {
        setBase({
          status: 'message',
          message: 'No common ancestor — this file was added on both sides.',
        });
        return;
      }
      const file = await GitFileAtRev(repoRoot, ':1', path);
      if (isStale()) return;
      if (file.binary) {
        setBase({ status: 'message', message: 'Base version is binary — nothing to show.' });
        return;
      }
      if (file.truncated) {
        setBase({ status: 'message', message: 'Base version is too large to display.' });
        return;
      }
      const content = file.content.replace(/\r\n?/g, '\n');
      if (content === '') {
        // A present-but-empty base blob (size 0) would otherwise render an empty
        // <pre> — a forbidden placeholder.
        setBase({
          status: 'message',
          message: 'The common ancestor version of this file was empty.',
        });
        return;
      }
      setBase({ status: 'text', content });
    } catch (error) {
      // A rejection from a fetch that belonged to a since-swapped session must
      // not overwrite the new session's freshly-reset strip.
      if (isStale()) return;
      setBase({
        status: 'error',
        message: `Could not read the base version: ${error instanceof Error ? error.message : String(error)}`,
      });
      setBaseExpanded(false);
    }
  };

  // The editor is rebuilt per session identity: a revalidation installs a whole
  // new session with a new requestRevision, and its regions are positional, so
  // the live document from the previous snapshot can never be carried over. A
  // baseline rebase after a successful write keeps the same revision and so
  // keeps the live controller.
  useEffect(() => {
    if (!hostRef.current) return undefined;
    // The surface element outlives every rebuild, so capturing it here is the
    // same node the cleanup needs to ask about focus.
    const surface = sectionRef.current;
    const initialSession = sessionRef.current;
    const editor = createMergeResolutionEditor(hostRef.current, initialSession, {
      syntaxThemeId: themeIdRef.current,
      onDocumentChanged: () => useGitStore.getState().markMergeDirty(),
      onResolutionRefused: (choice, reason) =>
        setResolutionRefusal(
          reason === 'nonterminal-eof'
            ? `${decisionLabel(choice)} cannot be applied because this conflict is not at the end of the document as expected. Reopen merge resolution and try again.`
            : choice === 'B'
              ? "Take Both cannot safely represent this conflict's end-of-file newline. Choose Current or Incoming instead."
              : choice === 'M'
                ? 'Edit manually cannot safely start with both sides because their end-of-file newline state is ambiguous. Choose Current or Incoming, then edit the result.'
                : `${decisionLabel(choice)} cannot be applied because its end-of-file newline state is unavailable. Choose a different side or reopen merge resolution.`
        ),
      onStateChange: (next) => {
        const previous = decisionsRef.current;
        const actions = useGitStore.getState();
        for (const index of new Set([...Object.keys(previous), ...Object.keys(next.decisions)])) {
          const region = Number(index);
          if (previous[region] === next.decisions[region]) continue;
          if (next.decisions[region] === undefined) actions.reopenDecision(region);
          else actions.recordDecision(region, next.decisions[region]);
        }
        const message = describeMergeAnnouncement(
          previous,
          next.decisions,
          sessionRef.current.regions.length
        );
        if (message !== null) {
          reloadAnnouncementPendingRef.current = false;
          setAnnouncement({ text: message, deferred: false });
        }
        if (message !== null || next.activeIndex !== activeIndexRef.current)
          setResolutionRefusal(null);
        decisionsRef.current = next.decisions;
        activeIndexRef.current = next.activeIndex;
        setResolutionState(next);
      },
    });
    editorRef.current = editor;
    appliedThemeIdRef.current = themeIdRef.current;
    const initialEditorState = editor.getState();
    decisionsRef.current = initialEditorState.decisions;
    activeIndexRef.current = initialEditorState.activeIndex;
    setResolutionState(initialEditorState);
    setResolutionRefusal(null);
    setReopened(null);
    // Restore focus into the rebuilt surface only if it was inside before the
    // swap: a background reload must never steal focus from another panel.
    if (hadSurfaceFocusRef.current) {
      hadSurfaceFocusRef.current = false;
      editor.view.focus();
    }
    // Reset the live-region summary for the new file, matching the
    // reopened/base resets — otherwise the previous file's last announcement
    // lingers until the first action here.
    const remainingOnOpen =
      session.regions.length - Object.keys(initialEditorState.decisions).length;
    // Reload moves focus; let it settle before speaking even an unchanged count.
    const previousSession = openedSessionRef.current;
    // The forced reload still has a final backend read and focus call to finish.
    if (!reloadAnnouncementPendingRef.current) {
      setAnnouncement({
        text: `${remainingOnOpen} conflict${remainingOnOpen === 1 ? '' : 's'} unresolved.`,
        deferred:
          previousSession.path === session.path &&
          previousSession.requestRevision !== session.requestRevision,
      });
    }
    openedSessionRef.current = session;
    return () => {
      hadSurfaceFocusRef.current = surface?.contains(document.activeElement) ?? false;
      editor.destroy();
      editorRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session.requestRevision]);

  useEffect(() => {
    if (appliedThemeIdRef.current === themeId) return;
    editorRef.current?.setTheme(themeId);
    appliedThemeIdRef.current = themeId;
  }, [themeId]);

  useEffect(() => {
    if (visible) editorRef.current?.view.requestMeasure();
  }, [visible]);

  // A Reload in flight freezes the document the same way a finalize does: its
  // result is about to be replaced, so edits made now would be discarded
  // without ever being seen.
  useEffect(() => {
    if (session.reloadPending) editorRef.current?.setFrozen(true);
    else if (!finalizing) editorRef.current?.setFrozen(false);
  }, [session.reloadPending, finalizing]);

  const unresolved = session.regions.length - Object.keys(resolutionState.decisions).length;
  // A notice does not freeze editing — "Keep working" has to mean it. Only a
  // write in flight or a reload about to replace the document does.
  const blocked = finalizing || session.reloadPending;
  // A worktree-only change is the one external state the user may knowingly
  // write over, through the confirmation below. Everything else — a moved
  // conflict, a resolution outside Firn, a failed check — stays unwritable.
  const overwritable =
    session.external?.kind === 'changed' && session.external.scope === 'worktree';
  // Write & stage is natively disabled only while there is nothing it could
  // write. A write or reload in flight makes it aria-disabled instead, for the
  // focus reason the external notice's Reload gives: a retryable failure that
  // leaves the session writable leaves the user on the button they pressed.
  const unwritable =
    unresolved !== 0 || session.readOnly || (Boolean(session.external) && !overwritable);
  const disabled = unwritable || blocked;
  const baseStatus =
    base.status === 'loading'
      ? 'Loading base…'
      : base.status === 'text'
        ? 'Base version loaded.'
        : base.status === 'message' || base.status === 'error'
          ? base.message
          : '';
  const finalize = async () => {
    const editor = editorRef.current;
    if (!editor || disabled) return;
    if (overwritable) {
      // Ask before overwriting what someone else wrote.
      requestOverwrite(editor.getResult());
      return;
    }
    editor.setFrozen(true);
    setFinalizing(true);
    try {
      const ok = await useGitStore.getState().mergeFinalizeAndStage(editor.getResult());
      // A successful finalize either advanced to the next queued file or
      // exhausted the queue; when a session is still open, put the user back in
      // the document rather than leaving focus on a disabled button. An advance
      // that unmounted this view is the next view's to focus (see the wrapper).
      if (ok && useGitStore.getState().mergeSession) focusResult();
    } finally {
      if (editorRef.current === editor) editor.setFrozen(false);
      setFinalizing(false);
    }
  };

  return (
    <>
      <header className={styles.header}>
        <span className={styles.path}>{session.path}</span>
        <span className={styles.filePosition}>{remainingLabel(session)}</span>
        <span className={styles.unresolvedCount}>{unresolved} unresolved</span>
        {session.readOnly && (
          <span className={styles.readOnlyReason}>
            Read-only: {session.encoding} / {session.lineEndings} cannot be written losslessly.
          </span>
        )}
        <div className={styles.headerActions}>
          {reopened !== null && resolutionState.decisions[reopened] === undefined && (
            <button
              type="button"
              className={styles.secondaryButton}
              onClick={() => {
                editorRef.current?.activate(reopened);
                setReopened(null);
              }}
              disabled={blocked}
            >
              Conflict {reopened + 1} reopened — go to it
            </button>
          )}
          <button
            type="button"
            className={styles.secondaryButton}
            onClick={() => editorRef.current?.undo()}
            disabled={blocked}
          >
            Undo
          </button>
          <button
            type="button"
            className={styles.secondaryButton}
            onClick={() => editorRef.current?.next(1)}
            disabled={blocked}
          >
            Next unresolved
          </button>
        </div>
      </header>
      <MergeExternalNotice
        session={session}
        focusResult={focusResult}
        disabled={finalizing}
        onReloadChange={handleReloadChange}
      />
      {/* Mounted while empty, like the external notice's regions. */}
      <div
        className={resolutionRefusal ? `${styles.noticeSlot} ${styles.notice}` : styles.noticeSlot}
      >
        {resolutionRefusal && (
          <AlertCircleIcon
            className={`${styles.noticeIcon} ${styles.refusalIcon}`}
            aria-hidden="true"
          />
        )}
        <span className={styles.noticeMessage} role="alert" data-testid="merge-refusal">
          {resolutionRefusal}
        </span>
      </div>
      {!REGIONS_CARRY_BASE(session) && (
        <div className={styles.baseStrip}>
          <button
            type="button"
            className={styles.secondaryButton}
            onClick={() => {
              if (baseExpanded) {
                setBaseExpanded(false);
                return;
              }
              setBaseExpanded(true);
              void loadBase();
            }}
            aria-expanded={baseExpanded}
          >
            {baseExpanded ? 'Hide' : 'Show'} base (common ancestor)
          </button>
          <span
            className={baseExpanded || base.status === 'error' ? styles.baseNote : styles.srOnly}
            aria-live="polite"
          >
            {baseStatus}
          </span>
          {baseExpanded && base.status === 'text' && (
            <pre
              className={styles.basePane}
              role="region"
              tabIndex={0}
              aria-label="Base version, read-only"
            >
              {base.content}
            </pre>
          )}
        </div>
      )}
      <div className={styles.body}>
        <nav className={styles.rail} aria-label="Conflicts">
          {session.regions.map((_, index) => {
            const decision = resolutionState.decisions[index];
            return (
              <button
                key={index}
                type="button"
                className={`${styles.railItem} ${decisionClass(decision)} ${resolutionState.activeIndex === index ? styles.active : ''}`}
                aria-current={resolutionState.activeIndex === index ? 'true' : undefined}
                aria-label={
                  decision === undefined
                    ? `Conflict ${index + 1}: unresolved`
                    : `Reopen conflict ${index + 1} (currently ${decisionLabel(decision)})`
                }
                onClick={() => {
                  const editor = editorRef.current;
                  if (!editor) return;
                  if (resolutionState.decisions[index] === undefined) {
                    editor.activate(index);
                    return;
                  }
                  if (editor.reopen(index)) setReopened(index);
                }}
                disabled={blocked}
              >
                {decision ?? index + 1}
              </button>
            );
          })}
        </nav>
        <div ref={hostRef} className={styles.editorHost} />
      </div>
      <footer className={styles.statusRow}>
        <div className={styles.progress} aria-label={`${unresolved} unresolved conflicts`}>
          {session.regions.map((_, index) => (
            <span
              key={index}
              className={`${styles.segment} ${decisionClass(resolutionState.decisions[index])}`}
            />
          ))}
        </div>
        <button
          type="button"
          className={styles.finalizeButton}
          disabled={unwritable}
          aria-disabled={blocked}
          onClick={() => void finalize()}
        >
          Write &amp; stage
        </button>
      </footer>
      <div role="status" aria-live="polite" className={styles.srOnly}>
        {announcement.deferred ? liveReloadAnnouncement : announcement.text}
      </div>
    </>
  );
}

function SidesResolutionContent({
  session,
  finalizing,
  setFinalizing,
  focusResult,
  focusResultRef,
  requestOverwrite,
}: {
  session: SidesMergeSession;
  finalizing: boolean;
  setFinalizing: (finalizing: boolean) => void;
  focusResult: FocusResult;
  focusResultRef: React.RefObject<FocusResult>;
  requestOverwrite: (result?: string) => void;
}) {
  const firstSideRef = useRef<HTMLButtonElement>(null);
  focusResultRef.current = () => firstSideRef.current?.focus();

  const blocked = finalizing || session.reloadPending;
  const overwritable =
    session.external?.kind === 'changed' && session.external.scope === 'worktree';
  const unwritable = Boolean(session.external) && !overwritable;
  const finalizeBlocked = blocked || unwritable;
  const finalize = async () => {
    if (!session.selectedSide || finalizeBlocked) return;
    if (overwritable) {
      requestOverwrite();
      return;
    }
    setFinalizing(true);
    try {
      const ok = await useGitStore.getState().mergeFinalizeAndStage();
      if (ok && useGitStore.getState().mergeSession) focusResult();
    } finally {
      setFinalizing(false);
    }
  };
  const side = (key: 'ours' | 'theirs') => {
    const keepsFile = Boolean(session.stages[key]);
    const selected = session.selectedSide === key;
    const heading = key === 'ours' ? 'CURRENT' : 'INCOMING';
    const label = session.labels[key].label;
    return (
      <button
        ref={key === 'ours' ? firstSideRef : undefined}
        type="button"
        className={`${styles.sideChoice} ${selected ? styles.sideSelected : ''} ${key === 'ours' ? styles.decisionC : styles.decisionI}`}
        aria-pressed={selected}
        onClick={() => useGitStore.getState().selectMergeSide(key)}
        disabled={blocked}
      >
        <strong>
          {heading} — {label}
        </strong>{' '}
        {keepsFile ? 'keeps this file' : 'deletes this file'}
      </button>
    );
  };

  return (
    <>
      <header className={styles.header}>
        <span className={styles.path}>{session.path}</span>
        <span className={styles.filePosition}>{remainingLabel(session)}</span>
      </header>
      <MergeExternalNotice session={session} focusResult={focusResult} disabled={finalizing} />
      <div className={styles.sides}>
        {side('ours')}
        {side('theirs')}
      </div>
      <footer className={styles.statusRow}>
        <span className={styles.sideStatus}>Choose the side to stage.</span>
        <button
          type="button"
          className={styles.finalizeButton}
          // aria-disabled while blocked, for the same focus reason as the text view.
          disabled={!session.selectedSide || unwritable}
          aria-disabled={blocked}
          onClick={() => void finalize()}
        >
          Write &amp; stage
        </button>
      </footer>
    </>
  );
}
