import {
  memo,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent as ReactFocusEvent,
  type KeyboardEvent,
} from 'react';
import Markdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { useFileApproval } from '../../golem/approvalSession';
import { sameRun } from '../../golem/approvals';
import { ApprovalReview, FileDecisions } from './ApprovalReview';
import {
  activeRunOf,
  chatName,
  chatPlace,
  chatsOf,
  chatWorkspaceKey,
  formatChatTime,
  GOLEM_UNAVAILABLE,
  isBound,
  isEmptyChat,
  isLivePhase,
  readOnlyCause,
  selectedConversation,
  STATUS_LABEL,
  turnReceipts,
  workspaceName,
} from '../../golem/projection';
import type {
  GolemHeard,
  GolemHeardLine,
  ModelPickerIntent,
  ProviderDestination,
  RunPhase,
} from '../../types/golem';
import type {
  GolemView,
  ProjectedConversation,
  ProjectedRun,
  ProjectedTranscript,
} from '../../types/golemWindow';
import { endpointScope } from '../../utils/golemConsentScope';
import {
  AlertCircleIcon,
  AlertTriangleIcon,
  ChevronDownIcon,
  CloudIcon,
  ListIcon,
  MonitorIcon,
  WrenchIcon,
} from '../icons';
import styles from './GolemPanel.module.css';
import { GolemPermissions } from './GolemPermissions';

/**
 * The Golem chat tree, as a passive view shared by both hosts (#271 §5.1).
 *
 * This file has one hard rule, and it is a rule about *imports*, not about
 * style: nothing reachable from here may pull in `golemStore`, `ideStore`, the
 * bridge, navigation, persistence or the Wails bindings. The satellite window
 * renders this component with a projection that arrived over a relay and a set
 * of callbacks that post actions back; if importing it could instantiate the
 * executing store, the undocked window would quietly grow a second owner of
 * the conversation. `GolemSurface.imports.test.ts` fails if that ever happens.
 *
 * Everything it draws therefore comes from `view` (the relayed `GolemView`, which
 * carries no host drafts, no raw provider events and no owner-only submitted
 * prompts) and everything it changes goes out through `actions`.
 */

const NO_WORKSPACE = 'Open a workspace to chat with Golem.';
const BINDING = 'Connecting to Golem…';
const UNAVAILABLE = 'Golem is unavailable in this workspace.';
const LIST_FOOT = 'Newest first. Chats stay with this workspace until Firn quits.';
const FIRST_CHAT_FOOT =
  'Your first question names this chat. Chats stay with this workspace until Firn quits.';

/** A chat name read as a sentence: "New chat." but never "…restored?." */
const sentence = (text: string): string => (/[.?!…]$/.test(text) ? text : `${text}.`);

/** What the chat-event region says when the open chat changes (#684 board G). */
function chatEventText(
  view: GolemView,
  conversation: ProjectedConversation,
  switchedWorkspace: boolean,
  isNew: boolean
): string {
  const place = chatPlace(conversation);
  const name = chatName(conversation);
  const cause = readOnlyCause(view, conversation);
  if (cause === 'closed') return `Read-only. ${place} is no longer open.`;
  if (cause === 'other-workspace') return `Read-only. ${place} is not the open workspace.`;
  if (switchedWorkspace) return `Golem: ${place}. ${sentence(name)}`;
  if (isNew) return 'New chat started. The chat you left is in Chats.';
  return `Opened ${name}`;
}

/** Where a remote endpoint runs, for the details: its host, or the whole value. */
function endpointHost(endpoint: string): string {
  try {
    return new URL(endpoint).host || endpoint;
  } catch {
    return endpoint;
  }
}

/**
 * The model button on the Send row (#684 layout O), replacing the chips row.
 * Which machine a prompt reaches is the panel's safety signal, so the button
 * names it by shape and word: a screen and "Local", or a cloud and "Remote".
 * It opens the connection details upward; Escape closes them and returns
 * focus to the button, as the Connection disclosure did.
 */
function ModelButton({
  destination,
  disabled,
  visible,
}: {
  destination: ProviderDestination;
  disabled: boolean;
  visible: boolean;
}) {
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLSpanElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const detailsId = useId();
  const local = destination.classification === 'local';
  const where = local ? 'Local' : 'Remote';

  if (open && (disabled || !visible)) setOpen(false);
  const isOpen = open && !disabled && visible;

  // Close on outside click, focus leaving the anchor (Tab), or Escape anywhere
  // (clicking non-focusable details text to copy blurs the button to body).
  useEffect(() => {
    if (!isOpen) return;
    const onPointer = (event: MouseEvent) => {
      if (!anchorRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onFocusIn = (event: FocusEvent) => {
      if (event.target instanceof Node && !anchorRef.current?.contains(event.target)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent | globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      buttonRef.current?.focus();
    };
    document.addEventListener('mousedown', onPointer);
    document.addEventListener('focusin', onFocusIn);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointer);
      document.removeEventListener('focusin', onFocusIn);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [isOpen]);

  return (
    <span ref={anchorRef} className={styles.destAnchor}>
      <button
        ref={buttonRef}
        type="button"
        className={styles.destButton}
        data-classification={destination.classification}
        aria-expanded={isOpen}
        aria-controls={isOpen ? detailsId : undefined}
        aria-label={`Model and connection: ${destination.model} via ${destination.provider}, ${where}`}
        disabled={disabled}
        onClick={() => setOpen((value) => !value)}
      >
        {local ? <MonitorIcon aria-hidden="true" /> : <CloudIcon aria-hidden="true" />}
        <span className={styles.destModel}>{destination.model}</span>
        <span className={styles.destDot} aria-hidden="true">
          ·
        </span>
        <span className={styles.destWhereWord}>{where}</span>
        <ChevronDownIcon className={styles.destChevron} aria-hidden="true" />
      </button>
      {isOpen && (
        <div className={styles.destPop} id={detailsId} role="group" aria-label="Connection details">
          <dl>
            <dt>Model</dt>
            <dd>{destination.model}</dd>
            <dt>Provider</dt>
            <dd>{destination.provider}</dd>
            <dt>Runs on</dt>
            <dd>
              {local ? 'This computer' : endpointHost(destination.endpoint)} ({where})
            </dd>
            <dt>Endpoint</dt>
            <dd>{destination.endpoint}</dd>
            <dt>Context</dt>
            <dd>Prompt only</dd>
          </dl>
        </div>
      )}
    </span>
  );
}

/**
 * A workspace's chats as a list of plain buttons (#684 board G): Tab reaches
 * every row, the arrows, Home and End move between them, Escape closes the
 * list. The open chat is `aria-current`, filled like the file tree's selection.
 */
function ChatList({
  id,
  chats,
  currentId,
  place,
  disabled,
  onPick,
  onClose,
}: {
  id: string;
  chats: ProjectedConversation[];
  currentId: string;
  place: string;
  disabled: boolean;
  onPick(conversationId: string): void;
  onClose(): void;
}) {
  const rows = useRef<Array<HTMLButtonElement | null>>([]);
  const focusRow = (index: number) =>
    rows.current[Math.max(0, Math.min(index, chats.length - 1))]?.focus();
  const onlyNew = chats.length === 1 && chats[0].title === null;
  return (
    <div className={styles.chatList} id={id}>
      <ul className={styles.chatRows} aria-label={`Chats in ${place}`}>
        {chats.map((chat, index) => {
          const chatId = chat.identity.conversationId;
          return (
            <li key={chatId}>
              <button
                type="button"
                ref={(element) => {
                  rows.current[index] = element;
                }}
                className={styles.chatRow}
                aria-current={chatId === currentId ? 'true' : undefined}
                disabled={disabled}
                onClick={() => onPick(chatId)}
                onKeyDown={(event) => {
                  const target = {
                    ArrowDown: index + 1,
                    ArrowUp: index - 1,
                    Home: 0,
                    End: chats.length - 1,
                  }[event.key];
                  if (target !== undefined) {
                    event.preventDefault();
                    focusRow(target);
                  } else if (event.key === 'Escape') {
                    event.preventDefault();
                    event.stopPropagation();
                    onClose();
                  }
                }}
              >
                <span
                  className={styles.rowName}
                  data-new={chat.title === null ? 'true' : undefined}
                >
                  {chatName(chat)}
                </span>
                <span className={styles.rowTime}>{formatChatTime(chat.lastActivityAt)}</span>
              </button>
            </li>
          );
        })}
      </ul>
      <p className={styles.listFoot}>{onlyNew ? FIRST_CHAT_FOOT : LIST_FOOT}</p>
    </div>
  );
}
const CONSENT_REQUIRED = 'This workspace asks for approval before sending anything to a provider.';

/** The backend has accepted these phases, so a cancellation can name a run it owns. */
const isCancelablePhase = (phase: RunPhase): boolean =>
  phase === 'needs-consent' || phase === 'running';

/** The assistant text a finished run produced, for the live region. */
function completedReply(conversation: ProjectedConversation, runId: string): string {
  for (let index = conversation.transcript.length - 1; index >= 0; index -= 1) {
    const entry = conversation.transcript[index];
    if (entry.kind === 'assistant' && entry.runId === runId && entry.text.trim() !== '') {
      return entry.text;
    }
  }
  return '';
}

/** What the latest terminal run has to say, or '' while none has finished. */
function phaseAnnouncement(
  conversation: ProjectedConversation,
  latest: ProjectedRun | null
): string {
  if (!latest) return '';
  if (latest.phase === 'canceled') return 'Golem run canceled.';
  if (latest.phase === 'failed') return `Golem run failed. ${latest.error ?? ''}`.trim();
  // No fallback sentence for a run that produced no reply. The store appends a
  // transcript row naming why one is missing -- a restraint cap, or a
  // completion with no assistant text at all -- and that row is what the live
  // region below announces. Claiming a reply here would contradict it.
  return completedReply(conversation, latest.identity.runId);
}

/**
 * Sanitized markdown for assistant replies. The security story is entirely
 * structural: react-markdown WITHOUT `rehype-raw` never parses raw HTML — a
 * literal `<b>x</b>` in provider output stays inert text — and we never touch
 * `dangerouslySetInnerHTML`. Markdown carries two live vectors even so, both
 * closed here by rendering our own inert elements:
 *   - links: a `<span>`, never an `<a href>`. In WKWebView an anchor click
 *     navigates the whole app to an attacker URL; a span cannot. The
 *     destination is visible text (react-markdown's default urlTransform has
 *     already stripped javascript:/data: etc.), so every input mode can read
 *     and copy it without making the WebView navigate.
 *   - images: the alt text as a `<span>`, never an `<img>`, so the webview
 *     never fetches an attacker URL (tracking / SSRF). `disallowedElements`
 *     can't preserve alt on a void `<img>`, so a component is the honest fix.
 * `disallowedElements` still drops the embed-family names for defense in depth
 * (they can't appear without rehype-raw, but cost nothing to refuse).
 */
const MARKDOWN_COMPONENTS: Components = {
  a: ({ href, children }) => (
    <span className={styles.mdLink}>
      {children}
      {href && <span className={styles.mdLinkDestination}> ({href})</span>}
    </span>
  ),
  img: ({ alt }) => (alt ? <span className={styles.mdImage}>{alt}</span> : null),
};

const MARKDOWN_REMARK_PLUGINS = [remarkGfm];
const MARKDOWN_DISALLOWED = ['iframe', 'script', 'html', 'style', 'link', 'object', 'embed'];

/** Parsed only for settled replies; memoization keeps older rows untouched. */
const MarkdownMessage = memo(function MarkdownMessage({ text }: { text: string }) {
  return (
    <div className={styles.markdown}>
      <Markdown
        remarkPlugins={MARKDOWN_REMARK_PLUGINS}
        components={MARKDOWN_COMPONENTS}
        disallowedElements={MARKDOWN_DISALLOWED}
        unwrapDisallowed
      >
        {text}
      </Markdown>
    </div>
  );
});

/**
 * One non-tool transcript row (user / assistant / error).
 *
 * A component, not a file split: the transcript is the only genuinely O(n)
 * render here. Pass its scalar fields as props: a satellite's next wire
 * snapshot recreates every entry object, but unchanged fields still let memo
 * skip the older rows. Tool entries take the
 * `ToolChip` / `ToolCluster` path below instead.
 *
 * A live assistant reply stays plain text rather than reparsing the complete
 * growing document. Once its run settles, it renders as sanitized markdown.
 * User prompts and errors always stay plain.
 */
const TranscriptRow = memo(function TranscriptRow({
  live,
  openConfig,
  frozen,
  writable,
  ...entry
}: ProjectedTranscript & {
  live: boolean;
  openConfig: GolemSurfaceActions['openConfig'];
  frozen: boolean;
  writable: boolean;
}) {
  return (
    <div className={`${styles.entry} ${styles[entry.kind]}`}>
      {/* Provider/backend error copy need not say "error", so the glyph names it (#697). */}
      {entry.kind === 'error' && (
        <AlertCircleIcon className={styles.rowMark} role="img" aria-label="Error" />
      )}
      <div className={styles.bubble}>
        {entry.kind === 'assistant' ? (
          live ? (
            <span className={styles.entryText}>{entry.text}</span>
          ) : (
            <MarkdownMessage text={entry.text} />
          )
        ) : (
          // Rendered as text, never as markup: user/error text is not markdown.
          <span className={styles.entryText}>{entry.text}</span>
        )}
        {entry.refusal && (
          <div className={styles.refusalActions}>
            <button
              type="button"
              className={styles.secondaryButton}
              disabled={frozen}
              data-run={entry.runId}
              data-action="settings"
              onClick={() => {
                if (!frozen) openConfig({ runId: entry.runId, mode: 'settings' });
              }}
            >
              Open model settings
            </button>
            {entry.refusal === 'retry' && (
              <button
                type="button"
                className={styles.secondaryButton}
                disabled={frozen || !writable}
                data-run={entry.runId}
                data-action="try"
                onClick={() => {
                  if (!frozen && writable) openConfig({ runId: entry.runId, mode: 'try' });
                }}
              >
                Try another model
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
});

/** Phases in which the agent is actively working (a consent wait is not work). */
const isWorkingPhase = (phase: RunPhase): boolean =>
  phase === 'admitting' || phase === 'running' || phase === 'canceling';

/**
 * What the agent is doing right now, derived from real state only — no invented
 * counts. A currently-running tool wins; otherwise streamed assistant text means
 * it is composing a reply; otherwise it is still thinking.
 */
function workingActivity(conversation: ProjectedConversation, activeRun: ProjectedRun): string {
  if (activeRun.phase === 'canceling') return 'Canceling…';
  const runId = activeRun.identity.runId;
  let responding = false;
  for (const entry of conversation.transcript) {
    if (entry.runId !== runId) continue;
    if (entry.kind === 'tool' && entry.activity === 'running') {
      return `Running ${entry.toolName || 'tool'}…`;
    }
    if (entry.kind === 'assistant' && entry.text.trim() !== '') responding = true;
  }
  return responding ? 'Responding…' : 'Thinking…';
}

function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

/**
 * The Claude-Code-style working line: an obvious "the agent is running" notice
 * in the chat body after a prompt is sent. Elapsed is measured client-side from
 * when the notice appears — the only number here, and a real one. Token counts
 * and task counts are deliberately absent: neither is in the Phase 1 event
 * stream (firn-ide#265). `aria-hidden` because the sr-only phase label already
 * announces the working state and a ticking timer would spam a screen reader.
 */
function RunningNotice({ activity }: { activity: string }) {
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    const start = Date.now();
    const id = window.setInterval(() => setElapsed(Date.now() - start), 1000);
    return () => window.clearInterval(id);
  }, []);
  return (
    <div className={styles.workingNotice} aria-hidden="true">
      <span>{activity}</span>
      <span aria-hidden="true">·</span>
      <span className={styles.workingElapsed}>{formatElapsed(elapsed)}</span>
    </div>
  );
}

/** Worst-first status of a run of tool calls: failed dominates running dominates done. */
type ToolStatus = 'failed' | 'running' | 'done';

function clusterStatus(entries: ProjectedTranscript[]): ToolStatus {
  let running = false;
  for (const entry of entries) {
    // An interrupted tool (a run canceled mid-call) is an abnormal end, so it
    // reads as the failed marker rather than a quiet "done".
    if (entry.activity === 'failed' || entry.activity === 'interrupted') return 'failed';
    if (entry.activity === 'running') running = true;
  }
  return running ? 'running' : 'done';
}

/** Calls that ended abnormally; an interrupted call counts, as in `clusterStatus`. */
const failedCount = (entries: ProjectedTranscript[]): number =>
  entries.filter((entry) => entry.activity === 'failed' || entry.activity === 'interrupted').length;

/** Accessible status phrase for a cluster header, matching the visible count and live state. */
function clusterStatusPhrase(failed: number, running: boolean): string {
  if (failed > 0 && running) return `${failed} failed, in progress`;
  if (failed > 0) return `${failed} failed`;
  return running ? 'in progress' : 'all completed';
}

/** Visible status suffix for a cluster header; omitted once every call finished cleanly. */
function clusterStatusText(failed: number, running: boolean): string | null {
  if (failed > 0 && running) return `· ${failed} failed · running`;
  if (failed > 0) return `· ${failed} failed`;
  return running ? '· running' : null;
}

/** `search ×3, glob` — distinct tool names in first-seen order, counted. */
function toolNameSummary(entries: ProjectedTranscript[]): string {
  const order: string[] = [];
  const counts = new Map<string, number>();
  for (const entry of entries) {
    const name = entry.toolName || 'tool';
    if (!counts.has(name)) order.push(name);
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return order
    .map((name) => (counts.get(name)! > 1 ? `${name} ×${counts.get(name)}` : name))
    .join(', ');
}

/**
 * One tool call as a clickable chip that reveals what the event carries.
 *
 * Honest limit: go-llm's tool events emit only `{toolCallId, name, preview,
 * isError}`, and the four read tools send an empty preview — so the detail
 * available is the tool's name, its status, the call id and a non-empty
 * preview. The raw provider event body is deliberately *not* here: it is
 * owner-only and never crosses the window boundary (`ProjectedTranscript` omits
 * `raw`), and this surface renders the same projection in both windows rather
 * than being richer in one of them.
 *
 * Memoised on scalar fields so a fresh wire snapshot skips unchanged chips.
 * The detail toggle is the chip's own local state,
 * so opening one never touches a store or its neighbours.
 */
const ToolChip = memo(function ToolChip(entry: ProjectedTranscript) {
  const [open, setOpen] = useState(false);
  const status = clusterStatus([entry]);
  const preview = entry.text;
  return (
    <div className={`${styles.entry} ${styles.tool}`}>
      <button
        type="button"
        className={styles.toolChip}
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <WrenchIcon className={styles.toolIcon} data-status={status} aria-hidden="true" />
        <span className={styles.toolName}>{entry.toolName || 'tool'}</span>
        {entry.activity && (
          <span className={styles.toolState} data-status={status}>
            {entry.activity}
          </span>
        )}
      </button>
      {open && (
        <dl className={styles.toolDetail}>
          <div className={styles.detailPair}>
            <dt>Tool</dt>
            <dd>{entry.toolName || 'tool'}</dd>
          </div>
          {entry.activity && (
            <div className={styles.detailPair}>
              <dt>Status</dt>
              <dd>{entry.activity}</dd>
            </div>
          )}
          {entry.toolCallId && (
            <div className={styles.detailPair}>
              <dt>Call ID</dt>
              <dd>{entry.toolCallId}</dd>
            </div>
          )}
          {preview === '' ? (
            <p className={styles.detailNote}>This tool call reported no preview.</p>
          ) : (
            <div className={styles.detailPair}>
              <dt>Preview</dt>
              {/* Text, never markup: the preview is untrusted tool output. */}
              <dd className={styles.detailText}>{preview}</dd>
            </div>
          )}
        </dl>
      )}
    </div>
  );
});

/**
 * A run of consecutive tool calls, folded into one collapsible summary so a
 * four-search turn is one row rather than four chips. Rendered only for two or
 * more calls; a lone tool takes the `ToolChip` path directly.
 */
function ToolCluster({
  entries,
  expanded,
  onToggle,
}: {
  entries: ProjectedTranscript[];
  expanded: boolean;
  onToggle: () => void;
}) {
  const status = clusterStatus(entries);
  const failed = failedCount(entries);
  const running = entries.some((entry) => entry.activity === 'running');
  const statusText = clusterStatusText(failed, running);
  const label = `${entries.length} tool calls, ${clusterStatusPhrase(failed, running)} — ${
    expanded ? 'hide' : 'show'
  } details`;
  return (
    <div className={styles.cluster}>
      <button
        type="button"
        className={styles.clusterHeader}
        aria-expanded={expanded}
        aria-label={label}
        onClick={onToggle}
      >
        {/* #291: the status is in words, and the wrench's colour only repeats
            it. Hidden: the header's name already states the status. */}
        <WrenchIcon className={styles.toolIcon} data-status={status} aria-hidden="true" />
        <span className={styles.clusterSummary}>
          {entries.length} tools · {toolNameSummary(entries)}
        </span>
        {statusText && (
          <span className={styles.toolState} data-status={status} aria-hidden="true">
            {statusText}
          </span>
        )}
        <span className={styles.clusterChevron} aria-hidden="true">
          {expanded ? '▾' : '▸'}
        </span>
      </button>
      {expanded && (
        <div className={styles.clusterBody}>
          {entries.map((entry) => (
            <ToolChip key={entry.id} {...entry} />
          ))}
        </div>
      )}
    </div>
  );
}

/** Render-layer view of the flat transcript: tool runs folded into clusters. */
type TranscriptItem =
  | { type: 'entry'; entry: ProjectedTranscript }
  | { type: 'cluster'; id: string; entries: ProjectedTranscript[] }
  | { type: 'receipt'; id: string; text: string };

/**
 * Folds each run of consecutive `kind: 'tool'` entries into one cluster; any
 * non-tool entry breaks the run. Pure over the entry list — the projection
 * keeps entries flat, so this is the only place the grouping exists.
 *
 * A turn's receipt (#492) follows that run's last entry, so it closes the turn
 * even when a later turn's prompt is already on screen.
 */
function groupTranscript(
  transcript: ProjectedTranscript[],
  receipts: ReadonlyMap<string, string>
): TranscriptItem[] {
  const lastIndex = new Map<string, number>();
  transcript.forEach((entry, index) => lastIndex.set(entry.runId, index));
  const items: TranscriptItem[] = [];
  transcript.forEach((entry, index) => {
    if (entry.kind === 'tool') {
      const last = items[items.length - 1];
      if (last && last.type === 'cluster') last.entries.push(entry);
      else items.push({ type: 'cluster', id: entry.id, entries: [entry] });
    } else {
      items.push({ type: 'entry', entry });
    }
    const receipt = receipts.get(entry.runId);
    if (receipt !== undefined && lastIndex.get(entry.runId) === index) {
      items.push({ type: 'receipt', id: `receipt:${entry.runId}`, text: receipt });
    }
  });
  return items;
}

/** Slack, in px, for treating a scroll position as "at the newest row". */
const PIN_SLACK = 4;

/**
 * Where a composer-focus request goes when the composer cannot take it (#271
 * §7). Everything in the surface a keyboard can land on, matched in DOM order.
 * The scrollable transcript is deliberately in the list: it is focusable and
 * named, and in a view with no conversation it is the only thing here that is.
 */
const SURFACE_FOCUSABLE =
  'button:not(:disabled), input:not(:disabled), textarea:not(:disabled), [tabindex="0"]';

/** Composer auto-grow ceiling, in px, past which the field scrolls. */
const COMPOSER_MAX_HEIGHT = 160;

/** How long a run must work before the run region says so (#732). */
const WORKING_HOLD_MS = 500;

/** One line for the run region. The id tells one saying from the next. */
interface Said {
  id: string;
  text: string;
}
const SILENT: Said = { id: '', text: '' };
/** What the run region can say, in the order it says it. */
const RUN_LINES: readonly GolemHeardLine[] = ['outcome', 'error', 'approval', 'working'];

/**
 * The nine things a user can do to a conversation (#271 spec §5.2) — exactly
 * the `GolemViewAction` vocabulary the relay carries, so a satellite window can
 * post any of them and the docked host can call the store directly.
 *
 * `newChat` and `openConfig` are dispatched by the host's own chrome (the
 * New chat and Configuration buttons); `openConfig` is also reachable from
 * this surface's unavailable notice. Every other member is dispatched from
 * here.
 */
export interface GolemSurfaceActions {
  retrySandbox(): void;
  send(conversationId: string, text: string): void;
  allowAndSend(conversationId: string, runId: string, challengeId: string): void;
  cancelRun(runId: string): void;
  retry(conversationId: string): void;
  updateQueued(conversationId: string, queueId: string, text: string): void;
  removeQueued(conversationId: string, queueId: string): void;
  select(conversationId: string): void;
  newChat(conversationId: string): void;
  /** Not the user's: what this window has read out of the chat (#732). */
  heard(conversationId: string, heard: GolemHeard): void;
  openConfig(picker?: ModelPickerIntent): void;
}

export interface GolemSurfaceProps {
  /** Everything drawn here. Never a store read — see the file comment. */
  view: GolemView;
  /** The selected conversation's composer text, owned by the visible host. */
  draft: string;
  onDraftChange(text: string): void;
  actions: GolemSurfaceActions;
  /**
   * The transfer barrier. While a handoff is in flight the conversation has no
   * single owner, so nothing may be dispatched and nothing may be typed — and
   * the block is enforced in the handlers, not only through `disabled`, so a
   * click already dispatched in the same tick cannot slip past it.
   */
  frozen: boolean;
  /**
   * One selected-conversation Send is awaiting acknowledgement. It locks that
   * composer and its Send; queue edits stay usable.
   */
  composerPending: boolean;
  /** The armed composer-focus request; only a *changed* value focuses. */
  focusRevision: number;
  /**
   * The shell's *effective* visibility, including which window currently owns
   * the view. A hidden surface neither measures itself, nor takes focus, nor
   * announces — otherwise both windows would speak at once.
   */
  visible: boolean;
  /**
   * The undocked window shows this view, so a chat it opens is announced there
   * and not again here (#732). What it read of the chat itself comes back as
   * the conversation's `heard`.
   */
  shownElsewhere?: boolean;
  /** Only a fully delivered docked or detached presentation may take input. */
  fileReviewHost?: boolean;
  /** Optional host-level handoff notice shown below the chat band when frozen. */
  frozenNotice?: string;
}

export function GolemSurface({
  view,
  draft,
  onDraftChange,
  actions,
  frozen,
  composerPending,
  focusRevision,
  visible,
  shownElsewhere = false,
  fileReviewHost = false,
  frozenNotice,
}: GolemSurfaceProps) {
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const transcriptRef = useRef<HTMLDivElement>(null);
  // Follow the stream only while the user is already at the newest row, the
  // same rule the run output follows: scrolling back through a conversation
  // must not be yanked away by the next delta.
  const pinnedRef = useRef(true);
  const retryRef = useRef<HTMLButtonElement>(null);
  // Per-cluster collapse overrides, keyed by the cluster's stable id (its first
  // entry's id). Local, never in a store: a disclosure is view state. Absent
  // means "use the default", so a finished cluster collapses on its own once its
  // running tool settles and stops being the default-expanded one.
  const [clusterOverrides, setClusterOverrides] = useState<Record<string, boolean>>({});

  const conversations = view.conversations;
  const selectedConversationId = view.selectedConversationId;
  const conversation = selectedConversation(view);
  const conversationId = conversation?.identity.conversationId ?? null;

  // Why the open chat is read-only, if it is (#684): its folder closed, or it
  // belongs to another workspace of the open folder.
  const cause = conversation ? readOnlyCause(view, conversation) : null;
  // Queue edits, approval and Retry write into the chat: only a chat of the
  // open workspace, with its binding settled, takes them. Cancel always can.
  const writable = cause === null && view.bridgePhase === 'ready';

  // Each notice names its own cause (#684 board F).
  const notice = useMemo(() => {
    if (view.bridgePhase === 'binding') return BINDING;
    if (view.bridgePhase === 'error') {
      const reason = view.bridgeError ?? GOLEM_UNAVAILABLE;
      return view.folderLabel
        ? `Golem is not connected to ${view.folderLabel} yet. ${reason}`
        : reason;
    }
    if (!conversation) return NO_WORKSPACE;
    if (cause === 'closed') {
      return `${chatPlace(conversation)} is no longer open. Reopen the folder to continue this chat.`;
    }
    if (cause === 'other-workspace') {
      return `${chatPlace(conversation)} is not the open workspace. Switch to ${workspaceName(
        conversation
      )} in the header to continue this chat.`;
    }
    if (!conversation.available) return conversation.initError ?? UNAVAILABLE;
    return null;
  }, [view, conversation, cause]);

  // True only for the notice's "Golem is unavailable" branch above — not the
  // no-workspace, still-binding, or stale-identity cases, none of which have a
  // configuration worth reviewing.
  const unavailable = useMemo(() => {
    if (view.bridgePhase === 'binding' || view.bridgePhase === 'error') return false;
    if (!conversation) return false;
    return isBound(view, conversation) && !conversation.available;
  }, [view, conversation]);

  // Everything the backend flagged, shown in the panel rather than as a toast
  // that scrolls away before the user reads it.
  const inlineWarnings = useMemo(() => {
    if (!conversation) return [] as string[];
    const rows = [...conversation.warnings];
    if (conversation.initError && conversation.initError !== notice) {
      rows.push(conversation.initError);
    }
    if (conversation.needsConsent && !conversation.pendingConsentTurn) rows.push(CONSENT_REQUIRED);
    return rows;
  }, [conversation, notice]);

  const backgroundRuns = useMemo(() => {
    const rows: { run: ProjectedRun; place: string; name: string }[] = [];
    for (const [id, projected] of Object.entries(conversations)) {
      if (id === selectedConversationId) continue;
      for (const run of Object.values(projected.runs)) {
        // The chat as well as its place: one workspace can run several (#684).
        if (isLivePhase(run.phase)) {
          rows.push({ run, place: chatPlace(projected), name: chatName(projected) });
        }
      }
    }
    return rows;
  }, [conversations, selectedConversationId]);

  // The open workspace's chats, for the chat bar's list (#684). A read-only
  // chat has no list: it is not the open workspace's.
  const [listOpen, setListOpen] = useState(false);
  const toggleRef = useRef<HTMLButtonElement>(null);
  // A read-only chat's one way back (#684): where a focus request it cannot
  // answer with its composer lands, ahead of the host's header controls.
  const backRef = useRef<HTMLButtonElement>(null);
  const listId = useId();
  const chats = useMemo(
    () =>
      conversationId !== null && cause === null
        ? chatsOf(view, chatWorkspaceKey(conversationId))
        : [],
    [view, conversationId, cause]
  );
  const showList = listOpen && chats.length > 0;
  const home =
    cause !== null && view.homeConversationId !== null && view.homeConversationId !== conversationId
      ? (conversations[view.homeConversationId] ?? null)
      : null;

  // Chat events get their own polite region (#684 board G), derived by
  // comparing with the last render's selection: the store never says why it
  // changed. Adjusted during render, React's pattern for state that follows
  // props, so the words are there in the same commit as the chat they name.
  const hydratedKey = view.hydratedIdentity
    ? `${view.hydratedIdentity.repoEpoch}:${view.hydratedIdentity.conversationId}`
    : null;
  const [seen, setSeen] = useState(() => ({
    selected: selectedConversationId,
    hydrated: hydratedKey,
    known: new Set(Object.keys(conversations)),
  }));
  const [chatEvent, setChatEvent] = useState({ text: '', key: 0 });
  if (seen.selected !== selectedConversationId || seen.hydrated !== hydratedKey) {
    // A new binding speaks even when the open chat stays the same, so a chat
    // that becomes writable says so. Losing the binding does not: a folder
    // switch passes through it on the way to the next one.
    const speaks =
      seen.selected !== selectedConversationId ||
      (seen.hydrated !== hydratedKey && hydratedKey !== null);
    const isNew =
      conversation !== null &&
      !seen.known.has(conversation.identity.conversationId) &&
      isEmptyChat(conversation);
    const text =
      conversation && speaks
        ? chatEventText(view, conversation, seen.hydrated !== hydratedKey, isNew)
        : '';
    setSeen({
      selected: selectedConversationId,
      hydrated: hydratedKey,
      known: new Set(Object.keys(conversations)),
    });
    if (listOpen) setListOpen(false);
    if (text) setChatEvent((previous) => ({ text, key: previous.key + 1 }));
  }

  const activeRun = activeRunOf(conversation);
  const pending = conversation?.pendingConsentTurn ?? null;
  const fileApproval = useFileApproval();
  const reviewRef = useRef<HTMLButtonElement>(null);
  const request = fileApproval?.snapshot?.pending;
  const fileRequest =
    request &&
    writable &&
    conversation?.available &&
    !pending &&
    activeRun?.phase === 'running' &&
    sameRun(activeRun.identity, request.identity)
      ? request
      : undefined;
  const statusLabel = activeRun ? STATUS_LABEL[activeRun.phase] : undefined;
  const composerLocked = frozen || composerPending || conversationId === null || cause !== null;
  const canSend = notice === null && !composerLocked && draft.trim() !== '';

  /**
   * How the latest finished run ended, and the newest error that counts, each
   * derived rather than accumulated and each with an id that only changes on
   * an event worth hearing. Deltas move the transcript but neither id, so a
   * token stream stays silent.
   */
  const { outcome, error } = useMemo((): { outcome: Said; error: Said } => {
    if (!conversation) return { outcome: SILENT, error: SILENT };
    const runs = conversation.runs;
    const terminal = (run: ProjectedRun | undefined): boolean =>
      run?.phase === 'done' || run?.phase === 'failed' || run?.phase === 'canceled';
    let latest: ProjectedRun | null = null;
    for (const run of Object.values(runs)) {
      if (terminal(run)) latest = run;
    }
    // An error can arrive without moving any phase — a refused cancel restores
    // the run's previous phase and only appends a row — so the newest error row
    // speaks too, not just the phases. Deltas never append one. Error rows stay
    // in the transcript (#303), so a row counts only by the run that owns it
    // (#395): the latest terminal run's, or a run still live. A row with no run
    // (a send that never got a run id) counts only after every terminal run's
    // rows. Ownership, not position: a canceled consent turn's only row is
    // retagged to the run that replaces it, so the latest terminal run can own
    // no rows at all.
    const transcript = conversation.transcript;
    const latestRunId = latest?.identity.runId;
    let boundary = -1;
    transcript.forEach((entry, index) => {
      if (terminal(runs[entry.runId])) boundary = index;
    });
    let lastError: (typeof transcript)[number] | null = null;
    for (let index = 0; index < transcript.length; index += 1) {
      const entry = transcript[index];
      if (entry.kind !== 'error') continue;
      const owner = runs[entry.runId];
      const counts = entry.runId === latestRunId || (owner ? !terminal(owner) : index > boundary);
      if (counts) lastError = entry;
    }
    const ending = phaseAnnouncement(conversation, latest);
    // A failure that already speaks its own error row does not say it twice.
    const told =
      lastError !== null && lastError.runId === latestRunId && ending.includes(lastError.text);
    return {
      // The run and the row as ids let the same words from a later run be
      // spoken again (#395).
      outcome: { id: latestRunId ?? '', text: ending },
      error:
        lastError && !told ? { id: lastError.id, text: `Golem error. ${lastError.text}` } : SILENT,
    };
  }, [conversation]);

  // An approval request's words name only the provider; its run tells one
  // request from the next.
  const approval: Said = pending?.challenge
    ? {
        id: pending.identity.runId,
        text: `Golem needs your approval to send this message to ${pending.challenge.destination.provider}.`,
      }
    : SILENT;

  // What the run in progress has to say, once it has held for WORKING_HOLD_MS:
  // a run refused at once then says only how it ended, and a cancel refused at
  // once only its error. Once "canceling" was read, "working" is news again.
  const workingWords =
    !fileRequest && activeRun && isWorkingPhase(activeRun.phase)
      ? activeRun.phase === 'canceling'
        ? 'Golem is canceling.'
        : 'Golem is working.'
      : '';
  const workingId = workingWords && `${activeRun?.identity.runId}|${workingWords}`;
  const [lasted, setLasted] = useState('');
  if (lasted !== '' && lasted !== workingId) setLasted('');
  useEffect(() => {
    if (workingId === '') return;
    const timer = setTimeout(() => setLasted(workingId), WORKING_HOLD_MS);
    return () => clearTimeout(timer);
  }, [workingId]);
  const working: Said = workingId === lasted ? { id: workingId, text: workingWords } : SILENT;

  // macOS reads a live region whole whenever it changes, reads one that is
  // created with text in it (#724), and reads two changes a few milliseconds
  // apart as the second one, twice (#732). So the run region changes only when
  // there is news, and then holds that news alone. A line is news when its id
  // is not the one last heard of this chat, in either window: shown again, or
  // opened, the chat says only what nobody has read out yet. An approval
  // interrupts its run, so that the run works again after it is news.
  const said: Record<GolemHeardLine, Said> = { outcome, error, approval, working };
  // Go can make this window ready before main's last 'heard' update arrives.
  // Only announcements wait for that view. Focus and layout follow visibility.
  const announcing = visible && !view.announcementsPending;
  const [regions, setRegions] = useState<{
    announcing: boolean;
    conversationId: string | null;
    heard: GolemHeard;
    /** This window has read something since it showed the chat: `heard` is its to report. */
    read: boolean;
    run: Said;
    chat: Said;
    chatHeard: number;
  }>({
    announcing: false,
    conversationId,
    heard: {},
    read: false,
    run: SILENT,
    chat: SILENT,
    chatHeard: chatEvent.key,
  });
  const switched = regions.conversationId !== conversationId;
  const opened = announcing && (switched || !regions.announcing);
  const heard = opened ? (conversation?.heard ?? {}) : regions.heard;
  const news = announcing
    ? RUN_LINES.filter((line) => said[line].text !== '' && heard[line] !== said[line].id)
    : [];
  const chatMoved = (announcing || shownElsewhere) && regions.chatHeard !== chatEvent.key;
  const interrupted = !!(announcing && fileRequest && heard.working);
  if (
    announcing !== regions.announcing ||
    switched ||
    news.length > 0 ||
    chatMoved ||
    interrupted
  ) {
    let nowHeard = heard;
    if (news.length > 0 || interrupted) {
      nowHeard = { ...heard };
      if (news.includes('approval') || interrupted) delete nowHeard.working;
      for (const line of news) nowHeard[line] = said[line].id;
    }
    let chat = announcing && regions.announcing ? regions.chat : SILENT;
    if (announcing && chatMoved) chat = { id: String(chatEvent.key), text: chatEvent.text };
    setRegions({
      announcing,
      conversationId,
      heard: nowHeard,
      read: interrupted || news.length > 0 || (regions.read && !opened),
      run:
        news.length > 0
          ? {
              id: news.map((line) => said[line].id).join(' '),
              text: news.map((line) => said[line].text).join(' '),
            }
          : announcing && !opened && !interrupted
            ? regions.run
            : SILENT,
      chat,
      chatHeard: chatMoved ? chatEvent.key : regions.chatHeard,
    });
  }
  // Commit the record with the live region, before a ready event can arrive
  // and publish the first view owned by the other window.
  useLayoutEffect(() => {
    if (!regions.announcing || !regions.read || regions.conversationId === null) return;
    actions.heard(regions.conversationId, regions.heard);
  }, [actions, regions.announcing, regions.read, regions.conversationId, regions.heard]);

  // The island stays mounted through collapse now (#271), so focus follows an
  // explicit request rather than a mount: only a *changed* revision arms the
  // composer, and only the visible host consumes it. A request raised while the
  // panel is a rail waits here until the panel is shown, so ⌘⇧I still lands;
  // becoming visible on its own (a widened window, a restore) never does.
  // The request is only spent once the composer actually takes the focus, so an
  // absent one — or a composer still disabled because the conversation has not
  // bound yet, a handoff is in flight, or a send is unacknowledged — leaves the
  // request armed instead of dropping it. That is why `composerLocked` is a
  // dependency: it is what re-enables the textarea.
  const consumedFocusRevision = useRef(focusRevision);
  // Where an unanswerable request went in the meantime (#271 §7), tracked apart
  // from the composer's own consumption so the two never cancel each other.
  const divertedFocusRevision = useRef(focusRevision);
  useEffect(() => {
    if (!visible || frozen || composerPending) return;
    if (consumedFocusRevision.current === focusRevision) return;
    // Revealing a waiting chat from either rail or the status bar is a route
    // to Review. It never opens a decision or focuses an Allow control.
    if (fileRequest && reviewRef.current) {
      reviewRef.current.focus();
      if (document.activeElement === reviewRef.current)
        consumedFocusRevision.current = focusRevision;
      return;
    }
    const focus = view.refusalFocus;
    if (focus) {
      const buttons =
        transcriptRef.current?.querySelectorAll<HTMLButtonElement>('button[data-run]') ?? [];
      const source = Array.from(buttons).find(
        (button) =>
          button.dataset.run === focus.runId &&
          button.dataset.action === (focus.target === 'retry' ? 'try' : focus.target)
      );
      const target = focus.target === 'retry' && source ? retryRef.current : source;
      if (target && !target.disabled) {
        target.focus();
        if (document.activeElement === target) {
          consumedFocusRevision.current = focusRevision;
          return;
        }
      }
    }
    const composer = composerRef.current;
    if (!composer) return;
    composer.focus();
    if (document.activeElement === composer) {
      consumedFocusRevision.current = focusRevision;
      return;
    }
    // Something else holds the focus and the composer could have taken it:
    // leave the request armed rather than fighting the user for the caret.
    if (!composer.disabled) return;
    // The composer is disabled because this view has no conversation to type
    // into — a bind that has not landed, or no repository at all. Which of
    // those it is cannot be told from the projection, so the request is *both*
    // answered now and kept: the first control this surface actually offers
    // takes the focus so the keyboard user who asked for the chat is not left
    // nowhere, and the request stays armed for the composer in case a
    // conversation does turn up. Diverting happens once per revision, so a
    // later unrelated render never pulls the focus back.
    if (divertedFocusRevision.current === focusRevision) return;
    // `parentElement` is the host's own container: this component renders a
    // fragment, so every row it draws is a sibling of the transcript, in the
    // order they are read.
    const fallback =
      backRef.current ??
      transcriptRef.current?.parentElement?.querySelector<HTMLElement>(SURFACE_FOCUSABLE) ??
      null;
    if (!fallback) return;
    fallback.focus();
    if (document.activeElement === fallback) {
      divertedFocusRevision.current = focusRevision;
      // On a read-only chat, diverting focus to Back answers the request in
      // full; keeping it armed would steal focus into the composer later when
      // the user switches back to this workspace in the header.
      if (cause !== null) consumedFocusRevision.current = focusRevision;
    }
  }, [
    focusRevision,
    visible,
    frozen,
    composerPending,
    composerLocked,
    cause,
    view.refusalFocus,
    fileRequest,
  ]);

  // [#747] Cancel, the approval buttons, Retry and Remove go away when they are
  // pressed, or when the run ends by itself. WebKit then moves keyboard focus
  // to the page and leaves it there, so the one that held it hands it to the
  // message box. A read-only chat's box takes no focus: its transcript does,
  // where an Enter still held down from the press does nothing. React reports
  // no blur for a button its own commit removes, so one still recorded here
  // held focus until it went away.
  const leavingRef = useRef<HTMLElement | null>(null);
  const handsFocusOn = {
    onFocus: (event: ReactFocusEvent<HTMLElement>) => {
      leavingRef.current = event.target;
    },
    onBlur: (event: ReactFocusEvent<HTMLElement>) => {
      // Still the active element: the window lost focus, not the button.
      if (document.activeElement !== event.target) leavingRef.current = null;
    },
  };
  useLayoutEffect(() => {
    const button = leavingRef.current;
    // Frozen disables every button for a moment, and the message box with them.
    if (
      !button ||
      frozen ||
      (button.isConnected && !(button instanceof HTMLButtonElement && button.disabled))
    )
      return;
    leavingRef.current = null;
    const active = document.activeElement;
    const unclaimed = !active || active === document.body || active === button;
    if (!visible || !unclaimed) return;
    (composerRef.current?.disabled ? transcriptRef.current : composerRef.current)?.focus();
  });

  // A hidden pane cannot be measured or scrolled, so becoming visible re-pins
  // the transcript to the newest row and re-fits the composer — without focus.
  useLayoutEffect(() => {
    if (!visible) return;
    const element = transcriptRef.current;
    if (element && pinnedRef.current) element.scrollTop = element.scrollHeight;
    const composer = composerRef.current;
    if (!composer) return;
    composer.style.height = 'auto';
    composer.style.height = `${Math.min(composer.scrollHeight, COMPOSER_MAX_HEIGHT)}px`;
  }, [visible]);

  const transcript = conversation?.transcript;
  useEffect(() => {
    const element = transcriptRef.current;
    if (element && pinnedRef.current) element.scrollTop = element.scrollHeight;
  }, [transcript, fileApproval?.snapshot?.revision]);

  // Grouping is a pure fold over the entry list and the runs' receipts,
  // memoised on the conversation so it re-runs once per conversation change (a
  // delta, a phase) and not on unrelated re-renders like composer typing. The
  // heavy per-chip work stays in the memoized ToolChip, so a delta still
  // updates one row.
  const renderItems = useMemo(
    () =>
      groupTranscript(
        conversation?.transcript ?? [],
        conversation ? turnReceipts(conversation) : new Map()
      ),
    [conversation]
  );
  // Only the newest cluster defaults open, and only while it holds a live tool —
  // that is the one the user needs to watch; finished clusters stay tucked away.
  const lastClusterId = useMemo(() => {
    let id: string | null = null;
    for (const item of renderItems) if (item.type === 'cluster') id = item.id;
    return id;
  }, [renderItems]);

  // Auto-grow the composer to fit the draft, then scroll past the ceiling. The
  // draft is a prop now, so this keys on that value; the rows=3 intrinsic
  // height is the natural floor, so a cleared draft shrinks the box back.
  useLayoutEffect(() => {
    const element = composerRef.current;
    if (!element) return;
    element.style.height = 'auto';
    element.style.height = `${Math.min(element.scrollHeight, COMPOSER_MAX_HEIGHT)}px`;
  }, [draft]);

  const composerPlaceholder =
    conversation === null || cause === null
      ? 'Ask Golem…'
      : cause === 'closed'
        ? `Reopen ${conversation.folderLabel || chatPlace(conversation)} to continue this chat`
        : `Switch to ${workspaceName(conversation)} to continue this chat`;

  const send = () => {
    // The frozen check is repeated here rather than trusted to `disabled`: a
    // keydown or a click can already be in flight when the barrier goes up.
    if (frozen || composerPending || conversationId === null) return;
    if (draft.trim() === '') return;
    actions.send(conversationId, draft);
    // [#550] A send leaves Send impossible (pending, then an empty draft), and
    // WebKit drops keyboard focus from a button that disables itself. The next
    // thing to do is type, so focus goes to the composer, which only turns
    // read-only while the send is unacknowledged.
    composerRef.current?.focus();
  };

  const handleComposerKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== 'Enter' || event.shiftKey) return;
    // An Enter that commits an IME composition belongs to the composition, not
    // to the conversation.
    if (event.nativeEvent.isComposing) return;
    event.preventDefault();
    // [#747] A held Enter can arrive here from the button that just handed its
    // focus over; only a fresh press sends the draft.
    if (event.repeat) return;
    send();
  };

  const cancel = (runId: string) => {
    if (frozen) return;
    actions.cancelRun(runId);
  };

  return (
    <>
      {/* The chat band (#684 layout O): part of the header block, under the
          host's bar; the list opens inline beneath it. */}
      {conversation && (
        <div className={styles.chatBand}>
          <div className={styles.chatBar}>
            {cause === null && (
              <button
                ref={toggleRef}
                type="button"
                className={styles.chatToggle}
                aria-expanded={showList}
                aria-controls={showList ? listId : undefined}
                disabled={frozen}
                onClick={() => setListOpen((open) => !open)}
                onKeyDown={(event) => {
                  if (event.key !== 'Escape' || !showList) return;
                  event.preventDefault();
                  event.stopPropagation();
                  setListOpen(false);
                }}
              >
                <ListIcon className={styles.chatToggleIcon} aria-hidden="true" />
                <span>Chats</span>
                <span className={styles.chatCount}>{chats.length}</span>
                <ChevronDownIcon className={styles.chatChevron} aria-hidden="true" />
              </button>
            )}
            <p className={styles.chatCurrent}>
              <span
                className={styles.chatName}
                data-new={conversation.title === null ? 'true' : undefined}
              >
                {chatName(conversation)}
              </span>
              <span className={styles.chatTime}>{formatChatTime(conversation.lastActivityAt)}</span>
            </p>
          </div>
        </div>
      )}
      {showList && conversationId !== null && (
        <ChatList
          id={listId}
          chats={chats}
          currentId={conversationId}
          place={chatPlace(conversation!)}
          disabled={frozen}
          onPick={(id) => {
            if (frozen) return;
            setListOpen(false);
            // Selecting arms the composer's focus, so the pick lands there.
            actions.select(id);
          }}
          onClose={() => {
            setListOpen(false);
            toggleRef.current?.focus();
          }}
        />
      )}

      <GolemPermissions
        view={view}
        bound={view.bridgePhase === 'ready' && !!conversation && cause !== 'closed'}
        visible={visible}
        frozen={frozen}
        retry={actions.retrySandbox}
      />
      {frozenNotice && <p className={styles.notice}>{frozenNotice}</p>}
      {notice && (
        <p className={styles.notice}>
          {notice}
          {unavailable && (
            <button
              type="button"
              className={styles.reviewConfigButton}
              disabled={frozen}
              onClick={() => {
                if (frozen) return;
                actions.openConfig();
              }}
            >
              Review configuration
            </button>
          )}
        </p>
      )}
      {/* One way back from a read-only chat: the open workspace's chat. */}
      {home && (
        <div className={styles.backRow}>
          <button
            ref={backRef}
            type="button"
            className={styles.secondaryButton}
            disabled={frozen}
            onClick={() => {
              if (frozen) return;
              actions.select(home.identity.conversationId);
            }}
          >
            Back to the {chatPlace(home)} chat
          </button>
        </div>
      )}

      {/* Provider-supplied strings: two identical warnings are still two rows.
          Such a string need not say it is a warning, so the glyph is named (#697). */}
      {inlineWarnings.map((warning, index) => (
        <p key={`${index}-${warning}`} className={styles.warning}>
          <AlertTriangleIcon className={styles.rowMark} role="img" aria-label="Warning" />
          <span className={styles.warningText}>{warning}</span>
        </p>
      ))}

      {/* Focusable because it scrolls: WKWebView gives a bare scroll container
          no keyboard access of its own. `region`, not `log`: the implicit
          aria-live of a log would fight the one deliberate live region. */}
      <div
        ref={transcriptRef}
        className={styles.transcript}
        // Lights the newest timeline node while a run is live. An attribute
        // rather than a class on the row: the rail has to stay pure CSS so a
        // token delta still re-renders one memoized row and nothing else.
        data-live={statusLabel ? 'true' : undefined}
        tabIndex={0}
        role="region"
        aria-label="Golem transcript"
        onScroll={(event) => {
          const element = event.currentTarget;
          pinnedRef.current =
            element.scrollHeight - element.scrollTop - element.clientHeight <= PIN_SLACK;
        }}
      >
        {renderItems.map((item) => {
          // Plain text in a region that is not live: the receipt is read in
          // place and never announced (#492).
          if (item.type === 'receipt') {
            return (
              <p key={item.id} className={styles.receipt}>
                {item.text}
              </p>
            );
          }
          if (item.type === 'entry') {
            const live =
              item.entry.runId === activeRun?.identity.runId && isLivePhase(activeRun.phase);
            return (
              <TranscriptRow
                key={item.entry.id}
                {...item.entry}
                live={live}
                openConfig={actions.openConfig}
                frozen={frozen}
                writable={writable}
              />
            );
          }
          // A lone tool is a chip on its own, never wrapped in a "1 tool" cluster.
          if (item.entries.length === 1) {
            return <ToolChip key={item.id} {...item.entries[0]} />;
          }
          const defaultExpanded =
            item.id === lastClusterId && item.entries.some((entry) => entry.activity === 'running');
          const expanded = clusterOverrides[item.id] ?? defaultExpanded;
          return (
            <ToolCluster
              key={item.id}
              entries={item.entries}
              expanded={expanded}
              onToggle={() =>
                setClusterOverrides((previous) => ({ ...previous, [item.id]: !expanded }))
              }
            />
          );
        })}
        {fileApproval && fileReviewHost && conversation && (
          <FileDecisions approval={fileApproval} chat={conversation} />
        )}
      </div>

      {fileApproval &&
        fileReviewHost &&
        visible &&
        !frozen &&
        writable &&
        conversation?.available && (
          <ApprovalReview
            {...handsFocusOn}
            approval={fileApproval}
            chat={conversation}
            request={fileRequest}
            reviewRef={reviewRef}
          />
        )}

      {!fileRequest && conversation && activeRun && isWorkingPhase(activeRun.phase) && (
        <RunningNotice
          key={activeRun.identity.runId}
          activity={workingActivity(conversation, activeRun)}
        />
      )}

      {backgroundRuns.length > 0 && (
        <div className={styles.background}>
          {backgroundRuns.map(({ run, place, name }) => (
            <div key={run.identity.runId} className={styles.backgroundRow}>
              <button
                type="button"
                className={styles.backgroundLabel}
                {...handsFocusOn}
                // The phase is in the name because this strip is the only
                // surface that reports a background run's phase at all.
                aria-label={`Show the Golem run in ${place}, ${name}: ${run.phase}`}
                disabled={frozen}
                // That run's own conversation, never the focused one: a
                // background run may belong to a workspace the IDE is not on.
                onClick={() => {
                  if (frozen) return;
                  actions.select(run.identity.conversationId);
                }}
              >
                {place} · {name} · {run.phase}
              </button>
              {isCancelablePhase(run.phase) && (
                <button
                  type="button"
                  className={styles.secondaryButton}
                  {...handsFocusOn}
                  aria-label={`Cancel the Golem run in ${place}, ${name}`}
                  disabled={frozen}
                  onClick={() => cancel(run.identity.runId)}
                >
                  Cancel
                </button>
              )}
            </div>
          ))}
        </div>
      )}

      {pending && (
        <div className={styles.consent} role="group" aria-label="Approval required">
          <p className={styles.consentCopy}>
            Golem needs your approval before this message leaves the machine.
          </p>
          <dl className={styles.destinationList}>
            <div className={styles.destinationPair}>
              <dt>Provider</dt>
              <dd>{pending.challenge.destination.provider}</dd>
            </div>
            <div className={styles.destinationPair}>
              <dt>Model</dt>
              <dd>{pending.challenge.destination.model}</dd>
            </div>
            <div className={styles.destinationPair}>
              <dt>Endpoint</dt>
              <dd>{pending.challenge.destination.endpoint}</dd>
            </div>
          </dl>
          <p className={styles.consentCopy}>{endpointScope(pending.challenge.destination.model)}</p>
          <div className={styles.consentActions}>
            <button
              type="button"
              className={styles.primaryButton}
              {...handsFocusOn}
              // Read-only: approving would send from a chat that cannot send.
              disabled={
                frozen ||
                !writable ||
                conversation?.runs[pending.identity.runId]?.phase !== 'needs-consent'
              }
              onClick={() => {
                if (frozen || !writable || conversationId === null) return;
                // The visible challenge, named explicitly: a grant dispatched
                // from a stale view must not approve a different destination.
                actions.allowAndSend(conversationId, pending.identity.runId, pending.challenge.id);
              }}
            >
              Allow &amp; send
            </button>
            <button
              type="button"
              className={styles.secondaryButton}
              {...handsFocusOn}
              disabled={
                frozen || conversation?.runs[pending.identity.runId]?.phase !== 'needs-consent'
              }
              onClick={() => cancel(pending.identity.runId)}
            >
              Not now
            </button>
          </div>
        </div>
      )}

      {/* Numbered: n queued turns are otherwise n identically named controls. */}
      {conversation?.queuedTurns.map((turn, index) => (
        <div key={turn.queueId} className={styles.queued}>
          <input
            className={styles.queuedInput}
            aria-label={`Queued message ${index + 1}`}
            value={turn.message}
            // A read-only chat keeps its queue as it is (#684).
            disabled={frozen || !writable}
            onChange={(event) => {
              if (frozen || !writable || conversationId === null) return;
              actions.updateQueued(conversationId, turn.queueId, event.target.value);
            }}
          />
          {turn.state === 'reopen-required' && (
            <span className={styles.queuedState}>Waiting for the workspace</span>
          )}
          <button
            type="button"
            className={styles.secondaryButton}
            {...handsFocusOn}
            aria-label={`Remove queued message ${index + 1}`}
            disabled={frozen || !writable}
            onClick={() => {
              if (frozen || !writable || conversationId === null) return;
              actions.removeQueued(conversationId, turn.queueId);
            }}
          >
            Remove
          </button>
        </div>
      ))}

      <div className={styles.composerRow}>
        <textarea
          ref={composerRef}
          className={styles.composer}
          aria-label="Message Golem"
          placeholder={composerPlaceholder}
          rows={3}
          value={draft}
          // [#550] Read-only, not disabled, while a send or clear is pending:
          // a disabled control loses keyboard focus in WebKit for good.
          disabled={frozen || conversationId === null || cause !== null}
          readOnly={composerPending}
          onChange={(event) => {
            if (composerLocked) return;
            onDraftChange(event.target.value);
          }}
          onKeyDown={handleComposerKeyDown}
        />
        <div className={styles.composerActions}>
          <button type="button" className={styles.primaryButton} disabled={!canSend} onClick={send}>
            Send
          </button>
          {activeRun && isCancelablePhase(activeRun.phase) && (
            <button
              type="button"
              className={`${styles.secondaryButton} ${styles.cancelButton}`}
              {...handsFocusOn}
              aria-label="Cancel the current Golem run"
              disabled={frozen}
              onClick={() => cancel(activeRun.identity.runId)}
            >
              Cancel
            </button>
          )}
          {conversation?.lastFailedTurn && (
            <button
              ref={retryRef}
              type="button"
              className={styles.secondaryButton}
              {...handsFocusOn}
              disabled={frozen || !writable}
              onClick={() => {
                if (frozen || !writable || conversationId === null) return;
                actions.retry(conversationId);
              }}
            >
              Retry
            </button>
          )}
          {conversation?.destination && (
            <ModelButton
              key={conversationId ?? ''}
              destination={conversation.destination}
              disabled={frozen}
              visible={visible}
            />
          )}
        </div>
      </div>

      {/* Only the visible host announces: two windows sharing one conversation
          would otherwise say the same thing twice. The region is unmounted
          while hidden, and comes back without what it already said (#724):
          expanding or docking must not read the last reply out again. */}
      {/* Keyed by the open chat (#684): a switch creates it again, with only
          what nobody has heard of that chat. */}
      {announcing && (
        <div
          key={conversationId ?? ''}
          className={styles.srOnly}
          role="status"
          aria-live="polite"
          aria-atomic="false"
        >
          {regions.run.text && <span key={regions.run.id}>{regions.run.text}</span>}
        </div>
      )}
      {/* Chat events (#684 board G): opening a chat, New chat, a workspace
          switch, a read-only chat. Apart from the run region above, which
          speaks only of runs. */}
      {announcing && (
        <div className={styles.srOnly} role="status" aria-live="polite" aria-atomic="true">
          {regions.chat.text && <span key={regions.chat.id}>{regions.chat.text}</span>}
        </div>
      )}
    </>
  );
}
