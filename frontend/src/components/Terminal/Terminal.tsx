import styles from './Terminal.module.css';
import barStyles from '../layout/PanelCommandBar.module.css';
import { TerminalIcon, OutputIcon, AlertCircleIcon } from '../icons';
import {
  archivedRunLabel,
  compareRunHistorySummaries,
  isLiveRunState,
  orderedRunIds,
  useIDEStore,
  TerminalTab,
  useRunOutputs,
  useActiveRunOutputId,
} from '../../stores/ideStore';
import {
  type ConflictDiagnosticSummary,
  type LSPDiagnostic,
  type ProblemsGroup,
} from '../../stores/lspStore';
import { useGitStore } from '../../stores/gitStore';
import { useProblemsProjection } from '../../hooks/useProblemsProjection';
import { navigateToEditorLocation } from '../../utils/editorNavigation';
import { getDirectoryPath, getFileNameFromPath, pathsReferToSameFile } from '../../utils/lspUri';
import { joinRepoPath } from '../../utils/paths';
import { useCallback } from 'react';
import { RunOutputPanel } from '../RunOutput';
import { RunStateGlyph } from '../RunOutput/RunOutputTabs';
import { ALL_PROFILES_ID, historyIdFromSelection, historySelectionId } from '../../types/runOutput';
import { getVisualState } from '../../utils/visualState';
import { useTerminalsElsewhere, useTerminalStore } from '../../stores/terminalStore';
import { mainTerminalHost } from '../../terminalWindow/mainHost';
import { undockTerminals } from '../../terminalWindow/mainPage';
import { formatShortcut } from '../../utils/platform';
import { moveTabFocus } from './tabStops';
import { leaveTerminals, setTerminalHost } from './terminalRegistry';
import { TerminalElsewhere } from './TerminalElsewhere';
import { useTerminalView } from './useTerminalView';

const TERMINAL_TABS: Array<{
  id: TerminalTab;
  icon: typeof TerminalIcon;
  label: string;
}> = [
  { id: 'output', icon: OutputIcon, label: 'Output' },
  { id: 'problems', icon: AlertCircleIcon, label: 'Problems' },
  { id: 'terminal', icon: TerminalIcon, label: 'Terminal' },
];

setTerminalHost(mainTerminalHost);

export function Terminal() {
  const activeTab = useIDEStore((state) => state.activeTerminalTab);
  const setTerminalTab = useIDEStore((state) => state.setTerminalTab);
  const problems = useProblemsProjection();
  const problemCount = problems.count;
  // The panel's tab the context menu's Tab goes on from once its session's own
  // tab is gone: the panel was switched to Output from elsewhere meanwhile.
  const terminals = useTerminalView(() =>
    document.getElementById(`terminal-panel-tab-${activeTab}`)
  );

  const elsewhere = useTerminalsElsewhere();
  const canUndock = useTerminalStore((state) => state.windowState.phase === 'docked');

  const runOutputs = useRunOutputs();
  const activeRunOutputId = useActiveRunOutputId();
  const setActiveRunOutput = useIDEStore((s) => s.setActiveRunOutput);
  const runProfiles = useIDEStore((s) => s.runProfiles);
  const runInstanceIdsByProfile = useIDEStore((s) => s.runInstanceIdsByProfile);
  const runLaunchSeqByInstance = useIDEStore((s) => s.runLaunchSeqByInstance);
  const latestRunInstanceIdByProfile = useIDEStore((s) => s.latestRunInstanceIdByProfile);
  const runCompounds = useIDEStore((s) => s.runCompounds);
  const compoundIdByRunInstance = useIDEStore((s) => s.compoundIdByRunInstance);
  const stoppingProfileIds = useIDEStore((s) => s.stoppingProfileIds);
  const restartingProfileIds = useIDEStore((s) => s.restartingProfileIds);
  const stoppingRunInstanceIds = useIDEStore((s) => s.stoppingRunInstanceIds);
  const restartingRunInstanceIds = useIDEStore((s) => s.restartingRunInstanceIds);
  const runHistorySummaries = useIDEStore((s) => s.runHistorySummaries);
  const runIndex = { runOutputs, runInstanceIdsByProfile, runLaunchSeqByInstance };
  const ordinaryOutputIds = Object.keys(runInstanceIdsByProfile).flatMap((profileId) =>
    orderedRunIds(runIndex, profileId).filter((id) => runOutputs[id])
  );
  const compoundOutputIds = Object.values(runCompounds).map((run) => run.runInstanceId);
  const archiveSummaries = Object.values(runHistorySummaries)
    .filter((summary) => summary.kind === 'ordinary' && summary.outputAvailable)
    .sort(compareRunHistorySummaries);
  const archiveOutputIds = archiveSummaries.map((summary) => historySelectionId(summary.historyId));
  const outputIds = [...ordinaryOutputIds, ...archiveOutputIds, ...compoundOutputIds];
  const ordinaryProfileIds = new Set(Object.values(runOutputs).map((output) => output.profileId));
  for (const summary of archiveSummaries) ordinaryProfileIds.add(summary.profileId);

  return (
    <div className={styles.terminal} data-accent="project">
      {terminals.status}
      <div className={styles.tabBar}>
        <span className={`${barStyles.tile} ${styles.tileSlot}`} aria-hidden="true">
          <TerminalIcon />
        </span>
        <div
          className={styles.tabList}
          role="tablist"
          aria-label="Terminal panels"
          onKeyDown={moveTabFocus}
        >
          {TERMINAL_TABS.map(({ id, icon: Icon, label }) => {
            const isActive = id === activeTab;
            const count = id === 'problems' ? problemCount : undefined;

            return (
              <button
                type="button"
                key={id}
                id={`terminal-panel-tab-${id}`}
                className={`${styles.tab} ${isActive ? styles.active : ''}`}
                role="tab"
                aria-selected={isActive}
                aria-controls="terminal-panel-content"
                tabIndex={isActive ? 0 : -1}
                onClick={() => setTerminalTab(id)}
              >
                <Icon aria-hidden="true" />
                <span>{label}</span>
                {count !== undefined && count > 0 && (
                  <span className={styles.badge} aria-label={`${count} issues`}>
                    {count}
                  </span>
                )}
              </button>
            );
          })}
        </div>
        {activeTab === 'terminal' && !elsewhere && (
          <>
            <div className={styles.divider} />
            {terminals.strip}
            <button
              type="button"
              className={styles.undock}
              aria-label="Undock the terminal into a window"
              title={
                canUndock
                  ? `Undock into a window (${formatShortcut('⌘⇧T')})`
                  : 'The terminal is moving'
              }
              aria-disabled={!canUndock}
              onClick={() => {
                if (canUndock) undockTerminals();
              }}
            >
              <span aria-hidden="true">⧉</span>
            </button>
          </>
        )}
        {activeTab === 'output' && outputIds.length > 0 && (
          <>
            <div className={styles.divider} />
            {ordinaryProfileIds.size >= 2 && (
              <button
                type="button"
                className={`${styles.sessionTab} ${activeRunOutputId === ALL_PROFILES_ID ? styles.active : ''}`}
                onClick={() => setActiveRunOutput(ALL_PROFILES_ID)}
                title="All Profiles Timeline"
              >
                <svg
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  width="11"
                  height="11"
                  style={{ flexShrink: 0 }}
                >
                  <circle cx="12" cy="12" r="10" />
                  <polyline points="12 6 12 12 16 14" />
                </svg>
                <span className={styles.sessionTabLabel}>All</span>
              </button>
            )}
            {outputIds.map((id) => {
              const output = runOutputs[id];
              const historyId = historyIdFromSelection(id);
              const historySummary = historyId ? runHistorySummaries[historyId] : undefined;
              const compoundId = compoundIdByRunInstance[id];
              const compound = compoundId ? runCompounds[compoundId] : undefined;
              const isActive = id === activeRunOutputId;
              const visualState = historySummary
                ? historySummary.state
                : output && output.state !== 'running' && output.state !== 'idle'
                  ? output.state
                  : getVisualState(
                      output?.profileId ?? compoundId ?? id,
                      output && isLiveRunState(output.state)
                        ? 'running'
                        : (output?.state ?? compound?.state),
                      output ? [] : stoppingProfileIds,
                      output ? [] : restartingProfileIds,
                      output?.runInstanceId,
                      stoppingRunInstanceIds,
                      restartingRunInstanceIds
                    );
              const profileName = output
                ? (runProfiles.find((profile) => profile.id === output.profileId)?.name ??
                  output.profileId)
                : undefined;
              const historyName = historySummary
                ? (runProfiles.find((profile) => profile.id === historySummary.profileId)?.name ??
                  historySummary.profileName ??
                  historySummary.profileId)
                : undefined;
              const archiveLabel =
                historySummary && historyName
                  ? archivedRunLabel(historySummary, archiveSummaries, historyName)
                  : historyName;
              const profileRunIds = output
                ? ordinaryOutputIds.filter(
                    (runId) => runOutputs[runId]?.profileId === output.profileId
                  )
                : [];
              const hasTwoLiveRuns =
                output != null &&
                profileRunIds.filter((runId) => isLiveRunState(runOutputs[runId]?.state)).length >
                  1;
              const label = output
                ? hasTwoLiveRuns
                  ? `${profileName}, Run ${profileRunIds.indexOf(id) + 1}`
                  : latestRunInstanceIdByProfile[output.profileId] === id
                    ? profileName
                    : `${profileName} (previous)`
                : (archiveLabel ?? compound?.name ?? id);

              return (
                <button
                  type="button"
                  key={id}
                  className={`${styles.sessionTab} ${isActive ? styles.active : ''}`}
                  onClick={() => setActiveRunOutput(id)}
                  title={historySummary ? label : output ? id : (compoundId ?? id)}
                >
                  <RunStateGlyph state={visualState} />
                  <span className={styles.sessionTabLabel}>{label}</span>
                </button>
              );
            })}
          </>
        )}
      </div>
      <div
        id="terminal-panel-content"
        className={styles.content}
        role="tabpanel"
        aria-labelledby={`terminal-panel-tab-${activeTab}`}
        // Output and Problems can hold nothing to focus; the Terminal tab always
        // has a shell or the prompt to open one.
        tabIndex={activeTab === 'terminal' ? undefined : 0}
        onBlur={(event) => {
          // Not for focus that stays inside.
          if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
          leaveTerminals();
        }}
      >
        <div
          className={styles.tabContent}
          style={{ display: activeTab === 'terminal' ? 'flex' : 'none' }}
        >
          {elsewhere ? <TerminalElsewhere /> : terminals.panes}
        </div>
        {activeTab === 'output' && <OutputContent />}
        {activeTab === 'problems' && <ProblemsContent groups={problems.groups} />}
      </div>
      {terminals.menu}
    </div>
  );
}

function OutputContent() {
  return <RunOutputPanel />;
}

function ProblemsContent({ groups }: { groups: ProblemsGroup[] }) {
  if (groups.length === 0) {
    return (
      <div className={styles.emptyState}>
        <p>No problems detected</p>
      </div>
    );
  }

  return (
    <div className={styles.problemsList}>
      {groups.map((group) => (
        <ProblemsFileGroup
          key={group.kind === 'diagnostics' ? group.uri : `${group.repoRoot}:${group.repoPath}`}
          group={group}
        />
      ))}
    </div>
  );
}

function ProblemsFileGroup({ group }: { group: ProblemsGroup }) {
  const fileName = getFileNameFromPath(group.filePath);
  const dirPath = getDirectoryPath(group.filePath);

  return (
    <div className={styles.problemsGroup}>
      <div className={styles.problemsGroupHeader}>
        <span className={styles.problemsFileName}>{fileName}</span>
        {dirPath && <span className={styles.problemsFilePath}>{dirPath}</span>}
        <span className={styles.problemsGroupCount}>
          {group.kind === 'conflict' ? 1 : group.diagnostics.length}
        </span>
      </div>
      {group.kind === 'conflict' ? (
        <ConflictProblemRow conflict={group} />
      ) : (
        group.diagnostics.map((diag, i) => (
          <ProblemRow key={`${group.uri}-${i}`} diagnostic={diag} filePath={group.filePath} />
        ))
      )}
    </div>
  );
}

function ConflictProblemRow({ conflict }: { conflict: ConflictDiagnosticSummary }) {
  const handleResolve = useCallback(() => {
    const git = useGitStore.getState();
    const status = git.status;
    if (!status?.isRepo || !pathsReferToSameFile(status.repoRoot, conflict.repoRoot)) return;

    const queue = (status.files ?? []).filter((file) => file.unmerged);
    const current = queue.find((file) =>
      pathsReferToSameFile(joinRepoPath(status.repoRoot, file.path), conflict.filePath)
    );
    if (!current) return;
    void git.openMergeResolution(
      current.path,
      queue.map((file) => file.path)
    );
  }, [conflict.filePath, conflict.repoRoot]);
  const regions = `${conflict.unresolvedRegionCount} unresolved conflict region${
    conflict.unresolvedRegionCount === 1 ? '' : 's'
  }`;
  const markers = `${conflict.markerLineCount} conflict marker line${
    conflict.markerLineCount === 1 ? '' : 's'
  }`;

  return (
    <div className={`${styles.problemsRow} ${styles.problemsConflictRow}`}>
      <span className={`${styles.problemsSeverity} ${styles.problemsWarning}`}>W</span>
      <span className={styles.problemsMessage}>
        {regions} — language diagnostics are suspended ({markers}).
      </span>
      <button
        className={styles.problemsResolve}
        type="button"
        onClick={handleResolve}
        aria-label={`Resolve ${conflict.repoPath}`}
      >
        Resolve
      </button>
    </div>
  );
}

function ProblemRow({ diagnostic, filePath }: { diagnostic: LSPDiagnostic; filePath: string }) {
  const handleClick = useCallback(() => {
    navigateToEditorLocation(
      filePath,
      diagnostic.range.start.line + 1,
      diagnostic.range.start.character + 1
    );
  }, [filePath, diagnostic.range.start.line, diagnostic.range.start.character]);

  const severityClass =
    diagnostic.severity === 1
      ? styles.problemsError
      : diagnostic.severity === 2
        ? styles.problemsWarning
        : styles.problemsInfo;

  const severityLabel = diagnostic.severity === 1 ? 'E' : diagnostic.severity === 2 ? 'W' : 'I';

  return (
    <button className={styles.problemsRow} onClick={handleClick} type="button">
      <span className={`${styles.problemsSeverity} ${severityClass}`}>{severityLabel}</span>
      <span className={styles.problemsMessage}>{diagnostic.message}</span>
      <span className={styles.problemsLocation}>
        [{diagnostic.range.start.line + 1}:{diagnostic.range.start.character + 1}]
      </span>
      {diagnostic.source && <span className={styles.problemsSource}>{diagnostic.source}</span>}
    </button>
  );
}
