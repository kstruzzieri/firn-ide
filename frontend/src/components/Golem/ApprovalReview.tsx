import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FocusEventHandler,
  type MouseEvent,
  type RefObject,
} from 'react';
import { chatName, chatPlace } from '../../golem/projection';
import {
  sameChat,
  type AnnouncementKind,
  type ApprovalOutcome,
  type ApprovalReply,
  type ApprovalRequest,
} from '../../golem/approvals';
import type { useFileApproval } from '../../golem/approvalSession';
import type { ProjectedConversation } from '../../types/golemWindow';
import styles from './GolemPanel.module.css';

type Presentation = NonNullable<ReturnType<typeof useFileApproval>>;

const ACTION = {
  create: 'Create file',
  edit: 'Edit file',
  overwrite: 'Overwrite file',
  promote: 'Promote file',
  '': 'File change',
};
const DECISION = {
  allowed: 'Allowed once.',
  granted: 'Allowed for this chat.',
  reused: 'Allowed by chat grant.',
  denied: 'Declined. No file was changed by this request.',
  expired: 'Expired. Action did not run.',
  canceled: 'Canceled. Action did not run.',
  unavailable: 'Review unavailable. The change did not run.',
};
const EXECUTION = {
  running: 'Running.',
  completed: 'Completed.',
  failed: 'Failed.',
  indeterminate: 'The file may have changed. Check the destination before retrying.',
  interrupted: 'Interrupted.',
};

const result = (item: ApprovalOutcome) => ACTION[item.operation] + '. ' + DECISION[item.outcome];

interface Notice {
  id: string;
  kind: AnnouncementKind;
  text: string;
  heard?: boolean;
}

// Separate from destination consent and from run activity. Claims survive a
// move, but no file names, previews or other evidence enter the live region.
function Announcements({ approval, chat, request }: ReviewProps) {
  const { snapshot, session, busy } = approval;
  const [news, setNews] = useState<{
    snapshot: Presentation['snapshot'];
    notices: Notice[];
    text: string;
    key: number;
  }>();
  const name = chatName(chat);
  const { conversationId, workspaceId, repoEpoch } = chat.identity;
  const lines = useMemo(() => {
    const current: Notice[] = [];
    for (const item of snapshot?.outcomes ?? []) {
      if (!sameChat({ conversationId, workspaceId, repoEpoch }, item.identity)) continue;
      current.push({
        id: item.id,
        kind: 'outcome',
        text: result(item),
        heard: item.heard?.includes('outcome'),
      });
      if (item.execution)
        current.push({
          id: item.id,
          kind: item.execution,
          text: EXECUTION[item.execution],
          heard: item.heard?.includes(item.execution),
        });
    }
    if (request)
      current.push({
        id: request.id,
        kind: 'request',
        text: 'Approval needed. ' + ACTION[request.evidence.operation] + ' in ' + name + '.',
        heard: request.heard,
      });
    return current;
  }, [snapshot, request, name, conversationId, workspaceId, repoEpoch]);

  useEffect(() => {
    if (busy || !snapshot) return;
    // One atomic edit for adjacent receipts and the next request. WebKit
    // reports both removing and inserting a live child as announcements.
    const timer = window.setTimeout(() => {
      const notices = lines.filter(({ id, kind, heard }) => !heard && !session.heard(id, kind));
      if (!notices.length) return;
      const text = notices.map((line) => line.text).join(' ');
      setNews((last) => ({
        snapshot,
        notices,
        text,
        // Only replace the text node for distinct requests with identical copy.
        key: (last?.key ?? 0) + Number(last?.text === text),
      }));
    }, 100);
    return () => window.clearTimeout(timer);
  }, [busy, lines, session, snapshot]);

  useLayoutEffect(() => {
    if (news?.snapshot)
      for (const { id, kind } of news.notices) session.markHeard(news.snapshot, id, kind);
  }, [news, session]);
  return (
    <div className={styles.srOnly} role="status" aria-live="polite" aria-atomic="true">
      <span key={news?.key ?? 0}>{lines.length > 0 && news?.text}</span>
    </div>
  );
}

interface ReviewProps {
  approval: Presentation;
  request?: ApprovalRequest;
  chat: ProjectedConversation;
  reviewRef: RefObject<HTMLButtonElement | null>;
  onFocus: FocusEventHandler<HTMLElement>;
  onBlur: FocusEventHandler<HTMLElement>;
}

function DecisionButton({
  approval: { session, snapshot, busy },
  choice,
  label,
  description,
}: {
  approval: Presentation;
  choice: ApprovalReply['choice'] | 'revoke';
  label: string;
  description?: string;
}) {
  const pressed = useRef(false);
  const onClick = (event: MouseEvent<HTMLButtonElement>) => {
    // Pointer activation must begin on this same mounted choice. Keyboard
    // and assistive technology also generate trusted clicks with detail 0.
    const startedHere = pressed.current;
    pressed.current = false;
    if (
      !snapshot ||
      busy ||
      !event.nativeEvent.isTrusted ||
      !event.currentTarget.isConnected ||
      document.hidden ||
      !document.hasFocus() ||
      (event.detail > 0 && !startedHere)
    )
      return;
    void session.answer(snapshot, choice);
  };
  return (
    <button
      type="button"
      className={styles.secondaryButton}
      disabled={busy}
      aria-label={
        choice !== 'revoke' && snapshot?.pending
          ? label + ' — ' + ACTION[snapshot.pending.evidence.operation]
          : undefined
      }
      aria-describedby={description}
      onPointerDown={(event) => {
        pressed.current = event.nativeEvent.isTrusted && event.button === 0;
      }}
      onPointerCancel={() => {
        pressed.current = false;
      }}
      onKeyDown={(event) => {
        if (event.repeat && (event.key === 'Enter' || event.key === ' ')) event.preventDefault();
      }}
      onClick={onClick}
    >
      {label}
    </button>
  );
}

function Request({
  approval,
  chat,
  request,
  reviewRef,
}: ReviewProps & { request: ApprovalRequest }) {
  const [openRevision, setOpenRevision] = useState<number | null>(null);
  const open = openRevision === approval.snapshot?.revision;
  const heading = useRef<HTMLHeadingElement>(null);
  const id = useId();
  const scope = useId();
  const { evidence, canGrant } = request;
  const action = ACTION[evidence.operation];
  useLayoutEffect(() => {
    if (open) heading.current?.focus();
  }, [open]);
  return (
    <div
      className={styles.fileReview}
      onKeyDown={(event) => {
        if (open && event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          setOpenRevision(null);
          reviewRef.current?.focus();
        }
      }}
    >
      <div className={styles.reviewStatus}>
        <span>
          Waiting for approval · Expires{' '}
          <time dateTime={new Date(request.deadline).toISOString()}>
            {new Date(request.deadline).toLocaleTimeString()}
          </time>
        </span>
        <button
          ref={reviewRef}
          type="button"
          className={styles.secondaryButton}
          aria-expanded={open}
          onClick={() => setOpenRevision(open ? null : (approval.snapshot?.revision ?? null))}
        >
          Review file change
        </button>
      </div>
      {open && (
        <div role="group" aria-labelledby={id} className={styles.reviewBody}>
          <h3 ref={heading} id={id} tabIndex={-1}>
            {action}
          </h3>
          <div
            className={styles.evidence}
            role="region"
            tabIndex={0}
            aria-label="File change details"
          >
            <p>
              Workspace · <bdi>{chatPlace(chat)}</bdi>
            </p>
            <p>
              Chat · <bdi>{chatName(chat)}</bdi>
            </p>
            <p>
              Destination · <bdi dir="ltr">{evidence.path}</bdi>
            </p>
            {evidence.warning && <p className={styles.fileWarning}>{evidence.warning}</p>}
            <p>
              {evidence.detail}
              {evidence.promotion && (
                <>
                  {' '}
                  Create only from scratch "{evidence.promotion.id}" in parent{' '}
                  {evidence.promotion.parent}. Mode {evidence.promotion.mode}. SHA-256{' '}
                  {evidence.promotion.hash}.
                </>
              )}
            </p>
            <p>
              Minus removes a line. Plus adds a line. Line endings are escaped.
              {(evidence.operation === 'overwrite' || evidence.operation === 'edit') &&
                ' Each @@ header gives the old and new line ranges. Unmarked lines are context.'}
            </p>
            <pre dir="ltr">{evidence.diff}</pre>
            {canGrant && (
              <p id={scope}>
                A chat grant allows writes and edits to other eligible files in this chat without
                asking each time. You can stop allowing writes at any time.
              </p>
            )}
          </div>
          <div className={styles.consentActions}>
            <DecisionButton approval={approval} choice="deny" label="Deny" description={id} />
            <DecisionButton approval={approval} choice="once" label="Allow once" description={id} />
            {canGrant && (
              <DecisionButton
                approval={approval}
                choice="grant"
                label="Allow eligible writes in this chat"
                description={scope}
              />
            )}
            <DecisionButton approval={approval} choice="cancel" label="Cancel run" />
          </div>
        </div>
      )}
    </div>
  );
}

// The transcript retains numbered decisions after their announcement window
// closes. No file path, diff or promotion evidence is part of a receipt.
export function FileDecisions({ approval, chat }: Pick<ReviewProps, 'approval' | 'chat'>) {
  const { snapshot } = approval;
  if (!snapshot) return null;
  const entries = [...(snapshot.history ?? []), ...snapshot.outcomes]
    .filter((item) => sameChat(chat.identity, item.identity))
    .sort((a, b) => a.number - b.number);
  if (!entries.length) return null;
  return (
    <ol aria-label="File decisions" className={styles.fileDecisions}>
      {entries.map((item) => (
        <li key={item.id} value={item.number}>
          {result(item)} {item.execution && EXECUTION[item.execution]}
        </li>
      ))}
    </ol>
  );
}

export function ApprovalReview(props: ReviewProps) {
  const { approval, request, chat, onFocus, onBlur } = props;
  const { snapshot, problem } = approval;
  const granted = snapshot?.grantIdentity && sameChat(chat.identity, snapshot.grantIdentity);
  return (
    <>
      <Announcements key={chat.identity.conversationId} {...props} />
      {(request || granted || problem) && (
        <div className={styles.fileActivity} onFocus={onFocus} onBlur={onBlur}>
          {problem && <p>{problem}</p>}
          {request && <Request key={request.id} {...props} request={request} />}
          {granted && (
            <DecisionButton
              key={snapshot.revision}
              approval={approval}
              choice="revoke"
              label="Stop allowing writes"
            />
          )}
        </div>
      )}
    </>
  );
}
