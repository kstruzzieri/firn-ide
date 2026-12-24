import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type ChangeEvent,
  type MouseEvent,
  type Ref,
} from 'react';
import { RunStateGlyph } from '../RunOutput/RunStateGlyph';
import {
  ChevronDownIcon,
  ChevronRightIcon,
  ExternalLinkIcon,
  PlayIcon,
  RestartIcon,
  StopIcon,
} from '../icons';
import { SetActiveVariant } from '../../wails/bindings';
import { BrowserOpenURL } from '../../wails/runtime';
import { useIDEStore } from '../../stores/ideStore';
import { useProfileActions } from '../../hooks/useProfileActions';
import { formatDuration } from '../../utils/formatDuration';
import { detectLoopbackUrl, latestFailureReference } from '../../utils/loopbackUrl';
import { resolveFileReferencePath } from '../../utils/parseFileReferences';
import { navigateToEditorLocation } from '../../utils/editorNavigation';
import type { RunProfile } from '../../types/runProfile';
import type { CompoundRun, RunHistoryEntry, RunOutput, VisualState } from '../../types/runOutput';
import { getStopProgressPercent, STOP_GRACE_PERIOD_MS, useElapsedTimer } from './useElapsedTimer';
import styles from './RunProfileRow.module.css';

export interface RunProfileRowProps {
  ref?: Ref<HTMLDivElement>;
  profile: RunProfile;
  visualState: VisualState;
  runOutput: RunOutput | undefined;
  compoundRun: CompoundRun | undefined;
  runHistory: RunHistoryEntry[];
  isDormant: boolean;
  isDuplicate: boolean;
  isSelectedTarget: boolean;
  /** The one row Tab reaches; the arrow keys move from there. */
  isTabStop: boolean;
  liveRunCount?: number;
  workspacePath?: string;
  onSelect: (profileId: string | null) => void;
  onInspect: (profileId: string) => void;
}

function primaryActionLabel(profile: RunProfile, visualState: VisualState): string {
  switch (visualState) {
    case 'running':
      return `Stop ${profile.name}`;
    case 'stopping':
      return `Stopping ${profile.name}`;
    case 'failed':
      return `Restart failed profile: ${profile.name}`;
    case 'stopped':
      return `Restart ${profile.name}`;
    default:
      return `Run ${profile.name}`;
  }
}

/** Enter runs, stops or restarts by state, so the row's name says which it is in. */
function rowLabel(profile: RunProfile, visualState: VisualState): string {
  if (visualState === 'idle') return profile.name;
  return `${profile.name}, ${visualState === 'success' ? 'passed' : visualState}`;
}

function compoundSummaryText(profile: RunProfile, compoundRun: CompoundRun | undefined): string {
  if (compoundRun && compoundRun.steps.length > 0) {
    const failedStep = compoundRun.steps.find((s) => s.state === 'failed');
    if (failedStep) {
      const idx = compoundRun.steps.indexOf(failedStep) + 1;
      return `failed at ${failedStep.name} (${idx}/${compoundRun.steps.length})`;
    }
    const runningStep = compoundRun.steps.find((s) => s.state === 'running');
    if (runningStep) {
      const idx = compoundRun.steps.indexOf(runningStep) + 1;
      return `step ${idx}/${compoundRun.steps.length} · ${runningStep.name}`;
    }
    return compoundRun.steps.map((s) => s.name).join(' → ');
  }
  if (profile.steps && profile.steps.length > 0) {
    return `${profile.steps.length} steps`;
  }
  return profile.command ?? 'Pipeline';
}

export function RunProfileRow({
  ref,
  profile,
  visualState,
  runOutput,
  compoundRun,
  runHistory,
  isDormant,
  isDuplicate,
  isSelectedTarget,
  isTabStop,
  liveRunCount = 0,
  workspacePath,
  onSelect,
  onInspect,
}: RunProfileRowProps) {
  const showToast = useIDEStore((s) => s.showToast);
  const startTs = useIDEStore(
    (s) => s.runStartTimestamps[runOutput?.runInstanceId ?? ''] ?? s.runStartTimestamps[profile.id]
  );
  const stopRequestTs = useIDEStore(
    (s) =>
      s.stopRequestTimestamps[runOutput?.runInstanceId ?? ''] ?? s.stopRequestTimestamps[profile.id]
  );

  const rowNodeRef = useRef<HTMLDivElement | null>(null);
  const restoreRowFocus = useRef(false);
  const targetBeforeClick = useRef<string | null>(null);
  const [compoundExpanded, setCompoundExpanded] = useState(false);

  const setRowRef = useCallback(
    (node: HTMLDivElement | null) => {
      rowNodeRef.current = node;
      if (!node) return;
      if (typeof ref === 'function') {
        const cleanup = ref(node);
        return () => {
          rowNodeRef.current = null;
          if (typeof cleanup === 'function') cleanup();
          else ref(null);
        };
      }
      if (ref) ref.current = node;
      return () => {
        rowNodeRef.current = null;
        if (ref) ref.current = null;
      };
    },
    [ref]
  );

  // Transient subtitle buttons (e.g. a pipeline's step summary discarded after
  // an edit) unmount while the row stays mounted. Capture focus before removal
  // so it falls back to the row instead of <body>.
  const registerSubtitleButton = useCallback((node: HTMLButtonElement | null) => {
    if (!node) return;
    return () => {
      if (node.contains(document.activeElement)) restoreRowFocus.current = true;
    };
  }, []);

  useLayoutEffect(() => {
    if (!restoreRowFocus.current) return;
    restoreRowFocus.current = false;
    if (!document.activeElement || document.activeElement === document.body) {
      rowNodeRef.current?.focus({ preventScroll: true });
    }
  });

  const isRunningOrStopping = visualState === 'running' || visualState === 'stopping';
  const elapsed = useElapsedTimer(isRunningOrStopping ? startTs : undefined, 1000);
  const stopElapsed = useElapsedTimer(visualState === 'stopping' ? stopRequestTs : undefined, 250);

  const { start, stop, restart } = useProfileActions(profile);

  const handlePrimary = (e: MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    if (visualState === 'stopping') return;
    if (visualState === 'running') {
      stop();
    } else if (visualState === 'failed' || visualState === 'stopped') {
      restart();
    } else {
      start();
    }
  };

  const handleVariantChange = (e: ChangeEvent<HTMLSelectElement>) => {
    e.stopPropagation();
    const nextVariant = e.target.value;
    SetActiveVariant(profile.id, nextVariant).catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      showToast(`Failed to switch environment for "${profile.name}": ${msg}`, 'error');
    });
  };

  const loopback = visualState === 'running' ? detectLoopbackUrl(runOutput?.entries) : null;
  const failRef = visualState === 'failed' ? latestFailureReference(runOutput?.entries) : null;

  const lastHistory = runHistory.length > 0 ? runHistory[runHistory.length - 1] : undefined;
  const stopRemainingSecs = Math.max(1, Math.ceil((STOP_GRACE_PERIOD_MS - stopElapsed) / 1000));
  const stopPct =
    visualState === 'stopping' ? getStopProgressPercent(stopElapsed, STOP_GRACE_PERIOD_MS) : 0;

  let metricText = '';
  let metricClass = styles.metric;
  if (visualState === 'running') {
    metricText = formatDuration(elapsed);
    metricClass = `${styles.metric} ${styles.metricRunning}`;
  } else if (visualState === 'stopping') {
    metricText = `${stopRemainingSecs}s`;
    metricClass = `${styles.metric} ${styles.metricStopping}`;
  } else if (visualState === 'failed') {
    metricText = `exit ${runOutput?.exitCode ?? 1}`;
    metricClass = `${styles.metric} ${styles.metricFailed}`;
  } else if (!isDormant && lastHistory) {
    metricText = formatDuration(lastHistory.duration);
  }

  const hoverIcon =
    visualState === 'running' ? (
      <StopIcon aria-hidden="true" />
    ) : visualState === 'failed' || visualState === 'stopped' ? (
      <RestartIcon aria-hidden="true" />
    ) : (
      <PlayIcon aria-hidden="true" />
    );

  const envVariants = profile.envVariants ?? [];
  const hasEnvVariants = envVariants.length > 0;

  const rowClasses = [
    styles.row,
    isSelectedTarget ? styles.selectedTarget : '',
    isDormant ? styles.dormant : '',
  ]
    .filter(Boolean)
    .join(' ');

  const handleJumpToFailure = (e: MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    if (!failRef) return;
    // The profile may have been edited since launch. An explicit undefined
    // working directory on the run means the repository root.
    const workingDir =
      runOutput && 'workingDir' in runOutput ? runOutput.workingDir : profile.workingDir;
    const resolved = resolveFileReferencePath(failRef.path, workingDir, workspacePath);
    navigateToEditorLocation(resolved, failRef.line, failRef.column).catch(() => {});
  };

  const handleOpenLoopback = (e: MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    if (!loopback) return;
    BrowserOpenURL(loopback.url);
  };

  const renderSubtitle = () => {
    if (failRef) {
      return (
        <button
          ref={registerSubtitleButton}
          type="button"
          className={styles.subLink}
          onClick={handleJumpToFailure}
          title={`Open ${failRef.path}:${failRef.line} in editor`}
        >
          {failRef.path}:{failRef.line}
        </button>
      );
    }

    if (profile.type === 'compound') {
      const hasSteps = (compoundRun?.steps?.length ?? 0) > 0;
      if (hasSteps) {
        return (
          <button
            ref={registerSubtitleButton}
            type="button"
            className={`${styles.subLink} ${styles.subLinkMuted}`}
            onClick={(e) => {
              e.stopPropagation();
              setCompoundExpanded((v) => !v);
            }}
            aria-expanded={compoundExpanded}
          >
            {compoundSummaryText(profile, compoundRun)} {compoundExpanded ? '▾' : '▸'}
          </button>
        );
      }
      return <span className={styles.subText}>{compoundSummaryText(profile, compoundRun)}</span>;
    }

    if (loopback) {
      return (
        <button
          ref={registerSubtitleButton}
          type="button"
          className={styles.portLink}
          onClick={handleOpenLoopback}
          title={`Open ${loopback.url} in browser`}
        >
          <span>listening :{loopback.port}</span>
          <ExternalLinkIcon aria-hidden="true" />
        </button>
      );
    }

    if (visualState === 'stopping') {
      return (
        <span className={styles.subText}>sending SIGTERM · force-kill in {stopRemainingSecs}s</span>
      );
    }

    if (profile.command) {
      return (
        <span className={styles.subText}>
          {profile.command}
          {isDuplicate && profile.detectedFrom && (
            <span className={styles.sourceTag}>{profile.detectedFrom}</span>
          )}
        </span>
      );
    }

    return null;
  };

  const subtitle = renderSubtitle();

  return (
    <div
      ref={setRowRef}
      className={rowClasses}
      data-profile-row={profile.id}
      data-selected-target={isSelectedTarget ? 'true' : undefined}
      tabIndex={isTabStop ? 0 : -1}
      role="option"
      aria-selected={isSelectedTarget}
      aria-label={rowLabel(profile, visualState)}
      onClick={(e) => {
        e.currentTarget.focus({ preventScroll: true });
        // A double-click delivers two clicks before the inspect gesture.
        // Keep single-click selection immediate, then undo it on the second.
        if (e.detail === 2) {
          onSelect(targetBeforeClick.current);
          return;
        }
        targetBeforeClick.current = useIDEStore.getState().selectedProfileId;
        onSelect(profile.id);
      }}
      onDoubleClick={(e) => {
        if (!(e.target as Element).closest('button, select')) onInspect(profile.id);
      }}
    >
      <div className={styles.top}>
        <button
          type="button"
          className={`${styles.lead} ${visualState === 'running' ? styles.leadRunning : ''}`}
          onClick={handlePrimary}
          aria-disabled={visualState === 'stopping' ? true : undefined}
          aria-label={primaryActionLabel(profile, visualState)}
          title={primaryActionLabel(profile, visualState)}
        >
          <span className={styles.restIcon}>
            <RunStateGlyph state={visualState} tone="quiet" idleAsPlay={isDormant} />
          </span>
          <span className={styles.hoverIcon}>{hoverIcon}</span>
        </button>

        <span className={styles.name}>{profile.name}</span>

        {liveRunCount > 1 && <span className={styles.metric}>×{liveRunCount}</span>}
        {metricText && <span className={metricClass}>{metricText}</span>}

        <button
          type="button"
          className={styles.inspectBtn}
          onClick={(e) => {
            e.stopPropagation();
            onInspect(profile.id);
          }}
          aria-label={`Inspect ${profile.name}`}
          title="Inspect details (→)"
        >
          <ChevronRightIcon aria-hidden="true" />
        </button>
      </div>

      {(subtitle || hasEnvVariants) && (
        <div className={styles.sub}>
          {subtitle}
          {hasEnvVariants && (
            <div
              className={styles.envWrap}
              onClick={(e) => e.stopPropagation()}
              onPointerDown={(e) => e.stopPropagation()}
            >
              <select
                className={styles.envSelect}
                value={profile.activeVariant ?? ''}
                onChange={handleVariantChange}
                aria-label={`${profile.name} environment variant`}
              >
                <option value="">base</option>
                {envVariants.map((v) => (
                  <option key={v.name} value={v.name}>
                    {v.name}
                  </option>
                ))}
              </select>
              <ChevronDownIcon className={styles.envChevron} aria-hidden="true" />
            </div>
          )}
        </div>
      )}

      {visualState === 'stopping' && (
        <div className={styles.stopTrack}>
          <div className={styles.stopFill} style={{ width: `${stopPct}%` }} />
        </div>
      )}

      {compoundExpanded && compoundRun && compoundRun.steps.length > 0 && (
        <div className={styles.compoundInline}>
          {compoundRun.steps.map((step) => {
            const stepCls = [
              styles.compoundStepRow,
              step.state === 'running'
                ? styles.compoundStepRunning
                : step.state === 'failed'
                  ? styles.compoundStepFailed
                  : '',
            ]
              .filter(Boolean)
              .join(' ');
            return (
              <div key={`${step.idx}:${step.profileId}`} className={stepCls}>
                <RunStateGlyph state={step.state} tone="quiet" />
                <span className={styles.compoundStepName}>{step.name}</span>
                <span>{step.durationMs ? formatDuration(step.durationMs) : step.state}</span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
