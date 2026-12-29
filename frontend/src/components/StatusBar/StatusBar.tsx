import { useMemo } from 'react';
import styles from './StatusBar.module.css';
import { StatusBranchIcon, CheckIcon, AlertCircleIcon } from '../icons';
import { useActiveFile, useEditorWordWrap, useIDEStore } from '../../stores/ideStore';
import { useGitBranchInfo, useGitStore } from '../../stores/gitStore';
import { useGolemStore } from '../../stores/golemStore';
import { useWaitingFileChat } from '../../golem/approvalSession';
import { golemChromeStatus } from '../../utils/golemAttention';
import { computeProblemsSeverityTotals } from '../../stores/lspStore';
import { useProblemsProjection } from '../../hooks/useProblemsProjection';
import { showGolem } from '../../utils/commands';
import { EXIT_HINT_ID } from '../Terminal/terminalRegistry';
import { AppearanceMenu } from './AppearanceMenu';

export function StatusBar() {
  const { branch, ahead, behind } = useGitBranchInfo();
  // Same conflict-aware projection as the Problems tab, so both surfaces of
  // the window chrome agree during a merge: unresolved conflict regions count
  // as warnings and the conflicted file's raw diagnostics are suppressed.
  const problems = useProblemsProjection();
  const {
    errors: errorCount,
    warnings: warningCount,
    info: infoCount,
  } = useMemo(() => computeProblemsSeverityTotals(problems), [problems]);
  const activeFile = useActiveFile();
  const cursorPosition = useIDEStore((s) =>
    s.activeFileId ? s.cursorPositions[s.activeFileId] : undefined
  ) ?? { line: 1, column: 1 };
  const wordWrap = useEditorWordWrap();

  // The git segment is a control, not a label: clicking the branch opens the
  // always-visible header branch switcher; the arrows push/pull directly.
  const handleBranchClick = () => {
    useGitStore.getState().requestBranchPopupFocus();
  };

  return (
    <>
      <div className={styles.left}>
        {branch && (
          <span className={styles.item}>
            <button
              type="button"
              className={styles.segmentBtn}
              onClick={handleBranchClick}
              aria-label={`Branch: ${branch}. Open branch switcher`}
              title="Switch branch"
            >
              <StatusBranchIcon aria-hidden="true" />
              <span>{branch}</span>
            </button>
            {ahead > 0 && (
              <button
                type="button"
                className={`${styles.segmentBtn} ${styles.aheadBehind}`}
                onClick={() => void useGitStore.getState().push()}
                aria-label={`Push ${ahead} outgoing ${ahead === 1 ? 'commit' : 'commits'}`}
                title="Push"
              >
                {`↑${ahead}`}
              </button>
            )}
            {behind > 0 && (
              <button
                type="button"
                className={`${styles.segmentBtn} ${styles.aheadBehind}`}
                onClick={() => void useGitStore.getState().pull()}
                aria-label={`Pull ${behind} incoming ${behind === 1 ? 'commit' : 'commits'}`}
                title="Pull"
              >
                {`↓${behind}`}
              </button>
            )}
          </span>
        )}
        <DiagnosticsIndicator errors={errorCount} warnings={warningCount} info={infoCount} />
      </div>
      <div className={styles.spacer}>
        {/* Always here, shown by CSS: a terminal's input points at it. */}
        <span id={EXIT_HINT_ID} className={styles.terminalExitHint}>
          Control+Tab or Control+Shift+Tab to leave the terminal
        </span>
      </div>
      <div className={styles.right}>
        <GolemIndicator />
        <AppearanceMenu />
        {activeFile && (
          <>
            <span className={styles.item}>{activeFile.language || 'Plain Text'}</span>
            <span className={styles.item}>{activeFile.encoding || 'UTF-8'}</span>
            <span className={styles.item}>
              {/* A toggle like the explorer's Show hidden folders: one name, with
                  the state as pressed. The On/Off text is for sighted users. */}
              <button
                type="button"
                className={styles.segmentBtn}
                onClick={() => useIDEStore.getState().toggleEditorWordWrap()}
                aria-label="Word wrap"
                aria-pressed={wordWrap}
                title="Toggle word wrap"
              >
                Word Wrap: {wordWrap ? 'On' : 'Off'}
              </button>
            </span>
            <span className={styles.item}>
              Ln {cursorPosition.line}, Col {cursorPosition.column}
            </span>
          </>
        )}
      </div>
    </>
  );
}

/**
 * The persistent Golem segment (#226 Task B8).
 *
 * Always mounted, because it is the only Golem surface that survives a
 * collapsed right panel or Runs mode — background activity in another
 * workspace would otherwise have nowhere to be seen.
 */
function GolemIndicator() {
  const waiting = useWaitingFileChat();
  const conversations = useGolemStore((state) => state.conversations);
  const lastActiveConversationId = useGolemStore((state) => state.lastActiveConversationId);
  const activityRevision = useGolemStore((state) => state.activityRevision);
  const lastFailureConversationId = useGolemStore((state) => state.lastFailureConversationId);
  const failureRevision = useGolemStore((state) => state.failureRevision);
  const selectedConversationId = useGolemStore((state) => state.selectedConversationId);
  const lastChatByWorkspace = useGolemStore((state) => state.lastChatByWorkspace);

  const { label, state, conversationId } = useMemo(() => {
    if (waiting)
      return { label: 'File approval needed', state: 'attention', conversationId: waiting };
    return golemChromeStatus({
      conversations,
      lastActiveConversationId,
      activityRevision,
      lastFailureConversationId,
      failureRevision,
      selectedConversationId,
      lastChatByWorkspace,
    });
  }, [
    waiting,
    conversations,
    lastActiveConversationId,
    activityRevision,
    lastFailureConversationId,
    failureRevision,
    selectedConversationId,
    lastChatByWorkspace,
  ]);

  return (
    <span className={styles.item}>
      <button
        type="button"
        className={styles.segmentBtn}
        data-golem-state={state}
        // Deliberately state-only: a repository root or a provider endpoint has
        // no business being read out of the window chrome.
        aria-label={`Golem: ${label}. Open the Golem panel`}
        title="Open Golem"
        onClick={() => showGolem(conversationId ?? undefined)}
      >
        <span>Golem: {label}</span>
      </button>
    </span>
  );
}

interface DiagnosticsIndicatorProps {
  errors: number;
  warnings: number;
  info: number;
}

function DiagnosticsIndicator({ errors, warnings, info }: DiagnosticsIndicatorProps) {
  const hasIssues = errors > 0 || warnings > 0 || info > 0;

  return (
    <span className={`${styles.item} ${errors > 0 ? styles.error : ''}`}>
      {hasIssues ? (
        <>
          <AlertCircleIcon aria-hidden="true" />
          <span>{formatDiagnosticsSummary(errors, warnings, info)}</span>
        </>
      ) : (
        <>
          <CheckIcon aria-hidden="true" />
          <span>No issues</span>
        </>
      )}
    </span>
  );
}

function formatDiagnosticsSummary(errors: number, warnings: number, info: number): string {
  const parts: string[] = [];

  if (errors > 0) {
    parts.push(`${errors} ${errors === 1 ? 'error' : 'errors'}`);
  }
  if (warnings > 0) {
    parts.push(`${warnings} ${warnings === 1 ? 'warning' : 'warnings'}`);
  }
  if (info > 0) {
    parts.push(`${info} info`);
  }

  return parts.join(', ');
}
