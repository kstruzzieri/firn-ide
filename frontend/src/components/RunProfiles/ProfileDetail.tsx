import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import golemIcon from '../../assets/branding/golem-icon.svg';
import { RunStateGlyph } from '../RunOutput/RunStateGlyph';
import {
  CheckIcon,
  ChevronLeftIcon,
  DiffIcon,
  ExternalLinkIcon,
  MoreHorizontalIcon,
  PenIcon,
  PlayIcon,
  PlusIcon,
  RestartIcon,
  StopIcon,
} from '../icons';
import {
  AdoptRunProfile,
  PinRunProfile,
  SetActiveVariant,
  UnadoptRunProfile,
  UnpinRunProfile,
} from '../../wails/bindings';
import { BrowserOpenURL } from '../../wails/runtime';
import { compareRunHistorySummaries, useIDEStore } from '../../stores/ideStore';
import { useProfileActions } from '../../hooks/useProfileActions';
import { formatDuration } from '../../utils/formatDuration';
import { detectLoopbackUrl } from '../../utils/loopbackUrl';
import { askGolemAboutFailure } from '../../utils/askGolemFailure';
import { accentVar } from '../../utils/accent';
import { historySelectionId } from '../../types/runOutput';
import type { CompoundRun, RunHistoryEntry, RunOutput, VisualState } from '../../types/runOutput';
import type { RunProfile } from '../../types/runProfile';
import { getStopProgressPercent, STOP_GRACE_PERIOD_MS, useElapsedTimer } from './useElapsedTimer';
import styles from './ProfileDetail.module.css';

const PREVIEW_TAIL_LINES = 20;

export interface ProfileDetailProps {
  ref?: React.Ref<HTMLDivElement>;
  profile: RunProfile;
  workspaceName: string;
  workspaceAccent?: string;
  visualState: VisualState;
  runOutput: RunOutput | undefined;
  compoundRun: CompoundRun | undefined;
  runHistory: RunHistoryEntry[];
  isSelectedTarget: boolean;
  canRunAnother: boolean;
  liveRunCount: number;
  allProfiles: RunProfile[];
  navigationProfiles?: RunProfile[];
  onBack: () => void;
  onFocusOutput: (profileId: string) => void;
}

function formatHistoryTimestamp(tsMs: number): string {
  if (!tsMs) return '';
  const diffMs = Date.now() - tsMs;
  if (diffMs >= 0 && diffMs < 60_000) return 'Just now';
  if (diffMs >= 60_000 && diffMs < 3_600_000) return `${Math.floor(diffMs / 60_000)}m ago`;
  if (diffMs >= 3_600_000 && diffMs < 86_400_000) return `${Math.floor(diffMs / 3_600_000)}h ago`;
  const d = new Date(tsMs);
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

export function ProfileDetail({
  ref,
  profile,
  workspaceName,
  workspaceAccent,
  visualState,
  runOutput,
  compoundRun,
  runHistory,
  isSelectedTarget,
  canRunAnother,
  liveRunCount,
  allProfiles,
  navigationProfiles = allProfiles,
  onBack,
  onFocusOutput,
}: ProfileDetailProps) {
  const showToast = useIDEStore((s) => s.showToast);
  const openRunProfileForm = useIDEStore((s) => s.openRunProfileForm);
  const setSelectedProfile = useIDEStore((s) => s.setSelectedProfile);
  const hideProfile = useIDEStore((s) => s.hideProfile);
  const setActiveRunOutput = useIDEStore((s) => s.setActiveRunOutput);
  const setRunOutputViewMode = useIDEStore((s) => s.setRunOutputViewMode);
  const isAdopted = useIDEStore((s) => s.runProfileState[profile.id]?.adopted);
  const activeRunOutputId = useIDEStore((s) => s.activeRunOutputId);
  const runOutputViewMode = useIDEStore((s) => s.runOutputViewMode);
  const runInstanceIdsByProfile = useIDEStore((s) => s.runInstanceIdsByProfile);
  const runHistorySummaries = useIDEStore((s) => s.runHistorySummaries);

  const startTs = useIDEStore(
    (s) => s.runStartTimestamps[runOutput?.runInstanceId ?? ''] ?? s.runStartTimestamps[profile.id]
  );
  const stopRequestTs = useIDEStore(
    (s) =>
      s.stopRequestTimestamps[runOutput?.runInstanceId ?? ''] ?? s.stopRequestTimestamps[profile.id]
  );

  const [menuOpen, setMenuOpen] = useState(false);
  const menuWrapRef = useRef<HTMLDivElement>(null);
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const tailRef = useRef<HTMLDivElement>(null);

  const isRunningOrStopping = visualState === 'running' || visualState === 'stopping';
  const elapsed = useElapsedTimer(isRunningOrStopping ? startTs : undefined, 1000);
  const stopElapsed = useElapsedTimer(visualState === 'stopping' ? stopRequestTs : undefined, 250);

  const { start, stop, restart } = useProfileActions(profile);

  const closeMenu = () => {
    setMenuOpen(false);
    menuButtonRef.current?.focus();
  };

  useEffect(() => {
    if (!menuOpen) return;
    menuWrapRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
    const onOutside = (e: Event) => {
      if (!menuWrapRef.current?.contains(e.target as Node)) setMenuOpen(false);
    };
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeMenu();
      }
    };
    document.addEventListener('mousedown', onOutside);
    document.addEventListener('focusin', onOutside);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', onOutside);
      document.removeEventListener('focusin', onOutside);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [menuOpen]);

  const handleMenuKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (!menuOpen) {
      if (e.key === 'ArrowDown') {
        e.stopPropagation();
        e.preventDefault();
        setMenuOpen(true);
      }
      return;
    }
    // Profile navigation must never move the inspection target under an open menu.
    e.stopPropagation();
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
    e.preventDefault();
    const items = Array.from(e.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]'));
    const index = items.findIndex((item) => item === document.activeElement);
    if (e.key === 'Home') items[0]?.focus();
    else if (e.key === 'End') items.at(-1)?.focus();
    else if (e.key === 'ArrowUp') items[index > 0 ? index - 1 : items.length - 1]?.focus();
    else items[(index + 1) % items.length]?.focus();
  };

  const tailEntries = useMemo(
    () => (runOutput?.entries ?? []).slice(-PREVIEW_TAIL_LINES),
    [runOutput?.entries]
  );

  useLayoutEffect(() => {
    const el = tailRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [tailEntries]);

  const archivedSummaries = useMemo(
    () =>
      Object.values(runHistorySummaries)
        .filter((s) => s.profileId === profile.id && s.kind === 'ordinary' && s.outputAvailable)
        .sort((a, b) => compareRunHistorySummaries(b, a)),
    [runHistorySummaries, profile.id]
  );

  // The output panel compares a run with its immediate predecessor in this
  // launch-ordered list. The ordinary focus action prefers a live sibling.
  const retainedIds = runInstanceIdsByProfile[profile.id] ?? [];
  const diffRunId =
    profile.type === 'single' && retainedIds.length >= 2 ? retainedIds.at(-1) : undefined;
  const isDiffActive = runOutputViewMode === 'diff' && activeRunOutputId === diffRunId;
  // Only detected profiles can move into Working Set. A saved profile may
  // already have an adoption flag from before it was pinned.
  const canToggleWorkingSet = profile.source === 'detected' || isAdopted;
  const canTogglePin = profile.source === 'detected' || profile.canUnpin;

  const loopback = visualState === 'running' ? detectLoopbackUrl(runOutput?.entries) : null;
  const lastHistory = runHistory.length > 0 ? runHistory[runHistory.length - 1] : undefined;
  const stopRemainingSecs = Math.max(1, Math.ceil((STOP_GRACE_PERIOD_MS - stopElapsed) / 1000));
  const stopPct =
    visualState === 'stopping' ? getStopProgressPercent(stopElapsed, STOP_GRACE_PERIOD_MS) : 0;

  const metricText =
    visualState === 'running'
      ? formatDuration(elapsed)
      : visualState === 'stopping'
        ? `${stopRemainingSecs}s`
        : lastHistory
          ? formatDuration(lastHistory.duration)
          : '';

  const stateWord =
    visualState === 'running'
      ? 'Running'
      : visualState === 'stopping'
        ? 'Stopping'
        : visualState === 'failed'
          ? `Failed · exit ${runOutput?.exitCode ?? 1}`
          : visualState === 'success'
            ? 'Passed'
            : visualState === 'stopped'
              ? 'Stopped'
              : 'Ready';

  const handleOpenOutput = () => {
    onFocusOutput(profile.id);
    if (runOutputViewMode === 'diff' || runOutputViewMode === 'timeline') {
      setRunOutputViewMode('merged');
    }
  };

  const handleOpenDiff = () => {
    if (!diffRunId) return;
    onFocusOutput(profile.id);
    setActiveRunOutput(diffRunId);
    setRunOutputViewMode('diff');
  };

  const handleOpenArchivedRun = (historyId: string) => {
    // Focusing the dock selects the current run, so select the archive afterwards.
    handleOpenOutput();
    setActiveRunOutput(historySelectionId(historyId));
  };

  const handleVariantPick = (variantName: string) => {
    SetActiveVariant(profile.id, variantName).catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      showToast(`Failed to switch environment for "${profile.name}": ${msg}`, 'error');
    });
  };

  const handleToggleWorkingSet = () => {
    closeMenu();
    const fn = isAdopted ? UnadoptRunProfile : AdoptRunProfile;
    fn(profile.id).catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      showToast(`Failed to update Working Set for "${profile.name}": ${msg}`, 'error');
    });
  };

  const handleTogglePin = () => {
    closeMenu();
    const fn = profile.source === 'detected' ? PinRunProfile : UnpinRunProfile;
    fn(profile.id).catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      showToast(`Failed to update pin for "${profile.name}": ${msg}`, 'error');
    });
  };

  const handleHide = () => {
    setMenuOpen(false);
    hideProfile(profile.id);
    onBack();
  };

  const handleEdit = () => {
    setMenuOpen(false);
    openRunProfileForm({ mode: 'edit', profile });
  };

  const handleAskGolem = () => {
    if (menuOpen) closeMenu();
    void askGolemAboutFailure(profile, runOutput);
  };

  const handleTailKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      handleOpenOutput();
    }
  };

  const envVariants = profile.envVariants ?? [];
  const profileNameById = useMemo(
    () => new Map(allProfiles.map((p) => [p.id, p.name])),
    [allProfiles]
  );

  const stageRows = useMemo(() => {
    if (compoundRun && compoundRun.steps.length > 0) {
      return compoundRun.steps.map((s) => ({
        key: `${s.idx}:${s.profileId}`,
        name: s.name,
        state: s.state,
        meta: s.durationMs ? formatDuration(s.durationMs) : s.state,
      }));
    }
    return (profile.steps ?? []).map((stepId, idx) => ({
      key: `${idx}:${stepId}`,
      name: profileNameById.get(stepId) ?? stepId,
      state: 'idle',
      meta: 'pending',
    }));
  }, [compoundRun, profile.steps, profileNameById]);

  const historyCount = archivedSummaries.length > 0 ? archivedSummaries.length : runHistory.length;

  // Identically named profiles can also have the same outcome. Give each
  // a distinct label so navigating between them still changes the live text.
  const namesakes = useMemo(
    () => navigationProfiles.filter((p) => p.name === profile.name),
    [navigationProfiles, profile.name]
  );
  const position = namesakes.findIndex((p) => p.id === profile.id);
  const qualifier =
    namesakes.length > 1 && position >= 0
      ? `, ${workspaceName}, ${position + 1} of ${namesakes.length}`
      : '';
  const label = `${profile.name}, ${visualState === 'success' ? 'passed' : visualState}${qualifier}`;
  // Focus reads the group on entry. Replace the live text in one update on
  // navigation: clearing and refilling it gives WebKit two notifications.
  const [announcement, setAnnouncement] = useState({ id: profile.id, text: '' });
  if (announcement.id !== profile.id) {
    setAnnouncement({ id: profile.id, text: label });
  } else if (announcement.text && announcement.text !== label) {
    setAnnouncement({ id: profile.id, text: '' });
  }

  return (
    <div
      ref={ref}
      className={styles.subview}
      data-profile-detail={profile.id}
      role="group"
      aria-label={label}
      tabIndex={-1}
      style={{ ['--region-accent' as string]: accentVar(workspaceAccent) } as React.CSSProperties}
    >
      <span className={styles.srOnly} role="status" aria-live="polite" aria-atomic="true">
        {announcement.text}
      </span>
      <div className={styles.crumb}>
        <button
          type="button"
          className={styles.crumbBack}
          onClick={onBack}
          aria-label="Back to all profiles"
        >
          <ChevronLeftIcon aria-hidden="true" />
          <span>Profiles</span>
        </button>
        <span className={styles.crumbSep} aria-hidden="true">
          /
        </span>
        <span className={styles.crumbWs} title={`Workspace: ${workspaceName}`}>
          <span className={styles.wsBar} aria-hidden="true" />
          <span className={styles.crumbWsName}>{workspaceName}</span>
        </span>
      </div>

      <div className={styles.hero}>
        <div className={styles.idRow}>
          <span className={styles.idGlyph}>
            <RunStateGlyph state={visualState} tone="quiet" />
          </span>
          <div className={styles.idText}>
            <div className={styles.titleBar}>
              <span className={styles.title}>{profile.name}</span>
              {metricText && <span className={styles.titleMetric}>{metricText}</span>}
            </div>
            <div className={styles.statusLine}>
              <span
                className={[
                  styles.statusWord,
                  visualState === 'failed' ? styles.statusFailed : '',
                  visualState === 'stopping' ? styles.statusStopping : '',
                ]
                  .filter(Boolean)
                  .join(' ')}
              >
                {stateWord}
              </span>
              {liveRunCount > 1 && (
                <>
                  <span aria-hidden="true">·</span>
                  <span>{liveRunCount} instances</span>
                </>
              )}
            </div>
          </div>
        </div>

        <div className={styles.lifecycleBar} role="toolbar" aria-label="Profile lifecycle controls">
          {visualState === 'running' ? (
            <button
              type="button"
              className={`${styles.primaryBtn} ${styles.primaryStop}`}
              onClick={stop}
            >
              <StopIcon aria-hidden="true" />
              <span>Stop</span>
            </button>
          ) : visualState === 'stopping' ? (
            <button
              type="button"
              className={`${styles.primaryBtn} ${styles.primaryStopping}`}
              aria-disabled="true"
            >
              <span>Stopping…</span>
            </button>
          ) : (
            <button
              type="button"
              className={styles.primaryBtn}
              onClick={visualState === 'failed' || visualState === 'stopped' ? restart : start}
            >
              {visualState === 'failed' || visualState === 'stopped' ? (
                <RestartIcon aria-hidden="true" />
              ) : (
                <PlayIcon aria-hidden="true" />
              )}
              <span>
                {visualState === 'failed' || visualState === 'stopped' ? 'Restart' : 'Run'}
              </span>
            </button>
          )}

          {visualState === 'running' && (
            <button
              type="button"
              className={styles.iconBtn}
              onClick={restart}
              title="Restart"
              aria-label={`Restart ${profile.name}`}
            >
              <RestartIcon aria-hidden="true" />
            </button>
          )}

          {visualState === 'running' && canRunAnother && (
            <button
              type="button"
              className={styles.iconBtn}
              onClick={start}
              title="Run another instance"
              aria-label={`Run another instance of ${profile.name}`}
            >
              <PlusIcon aria-hidden="true" />
            </button>
          )}

          <div className={styles.menuWrap} ref={menuWrapRef} onKeyDown={handleMenuKeyDown}>
            <button
              ref={menuButtonRef}
              type="button"
              className={styles.iconBtn}
              onClick={() => setMenuOpen((o) => !o)}
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              title="More options"
              aria-label={`More options for ${profile.name}`}
            >
              <MoreHorizontalIcon aria-hidden="true" />
            </button>

            {menuOpen && (
              <div className={styles.menu} role="menu" aria-label="Profile options">
                {visualState === 'failed' && (
                  <button
                    type="button"
                    role="menuitem"
                    className={styles.menuItem}
                    onClick={handleAskGolem}
                  >
                    <span>Ask Golem to diagnose</span>
                    <img src={golemIcon} alt="" className={styles.golemImg} aria-hidden="true" />
                  </button>
                )}
                <button
                  type="button"
                  role="menuitem"
                  className={styles.menuItem}
                  onClick={() => {
                    closeMenu();
                    handleOpenOutput();
                  }}
                >
                  <span>Open Output tab</span>
                </button>
                {!isSelectedTarget && (
                  <button
                    type="button"
                    role="menuitem"
                    className={styles.menuItem}
                    onClick={() => {
                      closeMenu();
                      setSelectedProfile(profile.id);
                    }}
                  >
                    <span>Set as ⌘R target</span>
                  </button>
                )}
                <button
                  type="button"
                  role="menuitem"
                  className={styles.menuItem}
                  onClick={handleEdit}
                >
                  <span>
                    {profile.source === 'detected' ? 'Customize profile…' : 'Edit profile…'}
                  </span>
                </button>
                {canToggleWorkingSet && (
                  <button
                    type="button"
                    role="menuitem"
                    className={styles.menuItem}
                    onClick={handleToggleWorkingSet}
                  >
                    <span>{isAdopted ? 'Remove from Working Set' : 'Add to Working Set'}</span>
                  </button>
                )}
                {canTogglePin && (
                  <button
                    type="button"
                    role="menuitem"
                    className={styles.menuItem}
                    onClick={handleTogglePin}
                  >
                    <span>{profile.source === 'detected' ? 'Pin profile' : 'Unpin profile'}</span>
                  </button>
                )}
                <hr className={styles.menuDivider} aria-hidden="true" />
                <button
                  type="button"
                  role="menuitem"
                  className={`${styles.menuItem} ${styles.menuDanger}`}
                  onClick={handleHide}
                >
                  <span>Hide profile</span>
                </button>
              </div>
            )}
          </div>
        </div>

        {visualState === 'stopping' && (
          <div className={styles.stopTrack}>
            <div className={styles.stopFill} style={{ width: `${stopPct}%` }} />
          </div>
        )}
      </div>

      <div className={styles.body}>
        <section className={styles.card} aria-label="Configuration">
          <div className={styles.cardHead}>
            <span className={styles.secLabel}>Configuration</span>
            <button type="button" className={styles.headLink} onClick={handleEdit}>
              <PenIcon aria-hidden="true" />
              <span>{profile.source === 'detected' ? 'Customize' : 'Edit'}</span>
            </button>
          </div>
          <div className={styles.kvList}>
            {profile.command && (
              <div className={styles.kvBlock}>
                <span className={styles.kvKey}>Command</span>
                <span className={styles.kvVal}>{profile.command}</span>
              </div>
            )}
            {loopback && (
              <div className={styles.kvRow}>
                <span className={styles.kvRowKey}>Endpoint</span>
                <button
                  type="button"
                  className={styles.endpointLink}
                  onClick={() => BrowserOpenURL(loopback.url)}
                  title={`Open ${loopback.url} in browser`}
                >
                  <span>:{loopback.port}</span>
                  <ExternalLinkIcon aria-hidden="true" />
                </button>
              </div>
            )}
            <div className={styles.kvRow}>
              <span className={styles.kvRowKey}>Directory</span>
              <span className={styles.kvRowVal}>{profile.workingDir || '.'}</span>
            </div>
            <div className={styles.kvRow}>
              <span className={styles.kvRowKey}>Source</span>
              <span className={styles.kvRowVal}>{profile.detectedFrom || 'User profile'}</span>
            </div>
          </div>
        </section>

        {profile.type === 'compound' && stageRows.length > 0 && (
          <section className={styles.card} aria-label="Pipeline stages">
            <div className={styles.cardHead}>
              <span className={styles.secLabel}>Pipeline Stages</span>
              <span className={styles.headMeta}>{stageRows.length} steps</span>
            </div>
            <div className={styles.histList}>
              {stageRows.map((stage) => (
                <div key={stage.key} className={`${styles.histRow} ${styles.histRowStatic}`}>
                  <RunStateGlyph state={stage.state} tone="quiet" />
                  <span className={`${styles.histWhen} ${styles.stepName}`}>{stage.name}</span>
                  <span>{stage.meta}</span>
                </div>
              ))}
            </div>
          </section>
        )}

        {envVariants.length > 0 && (
          <section className={styles.card} aria-label="Environment">
            <div className={styles.cardHead}>
              <span className={styles.secLabel}>Environment</span>
              <span className={styles.headMeta}>{profile.activeVariant || 'base'}</span>
            </div>
            <div className={styles.envList} role="radiogroup" aria-label="Environment variant">
              <button
                type="button"
                className={styles.envOpt}
                role="radio"
                aria-checked={!profile.activeVariant}
                onClick={() => handleVariantPick('')}
              >
                <span className={styles.envCheck} aria-hidden="true">
                  {!profile.activeVariant && <CheckIcon />}
                </span>
                <span>base</span>
                <span className={styles.envFile}>default</span>
              </button>
              {envVariants.map((v) => {
                const checked = profile.activeVariant === v.name;
                return (
                  <button
                    key={v.name}
                    type="button"
                    className={styles.envOpt}
                    role="radio"
                    aria-checked={checked}
                    onClick={() => handleVariantPick(v.name)}
                  >
                    <span className={styles.envCheck} aria-hidden="true">
                      {checked && <CheckIcon />}
                    </span>
                    <span>{v.name}</span>
                    <span className={styles.envFile}>{v.envFile}</span>
                  </button>
                );
              })}
            </div>
          </section>
        )}

        {tailEntries.length > 0 && (
          <section className={styles.card} aria-label="Recent output">
            <div className={styles.cardHead}>
              <span className={styles.secLabel}>Recent Output</span>
              <span className={styles.headGroup}>
                {visualState === 'failed' && (
                  <button
                    type="button"
                    className={`${styles.headIconBtn} ${styles.headIconGolem}`}
                    onClick={handleAskGolem}
                    title="Ask Golem to diagnose failure"
                    aria-label="Ask Golem to diagnose failure"
                  >
                    <img src={golemIcon} alt="" className={styles.golemImg} aria-hidden="true" />
                  </button>
                )}
                {diffRunId && (
                  <button
                    type="button"
                    className={`${styles.headIconBtn} ${isDiffActive ? styles.headIconBtnActive : ''}`}
                    onClick={handleOpenDiff}
                    title="Diff against previous run"
                    aria-label="Diff against previous run"
                  >
                    <DiffIcon aria-hidden="true" />
                  </button>
                )}
                <button
                  type="button"
                  className={styles.headIconBtn}
                  onClick={handleOpenOutput}
                  title="Open in Output panel"
                  aria-label="Open in Output panel"
                >
                  <ExternalLinkIcon aria-hidden="true" />
                </button>
              </span>
            </div>
            <div
              ref={tailRef}
              className={styles.tail}
              role="button"
              tabIndex={0}
              onClick={() => {
                if ((window.getSelection()?.toString().length ?? 0) > 0) return;
                handleOpenOutput();
              }}
              onKeyDown={handleTailKeyDown}
              aria-label={`Open full output for ${profile.name}`}
            >
              {tailEntries.map((entry, i) => (
                <div key={i} className={entry.stream === 'stderr' ? styles.tailErr : undefined}>
                  {entry.text}
                </div>
              ))}
            </div>
          </section>
        )}

        {historyCount > 0 && (
          <section className={styles.card} aria-label="Run history">
            <div className={styles.cardHead}>
              <span className={styles.secLabel}>Run History</span>
              {diffRunId ? (
                <button type="button" className={styles.headLink} onClick={handleOpenDiff}>
                  <DiffIcon aria-hidden="true" />
                  <span>Diff last 2</span>
                </button>
              ) : (
                <span className={styles.headMeta}>
                  {historyCount} {historyCount === 1 ? 'run' : 'runs'}
                </span>
              )}
            </div>
            <div className={styles.histList}>
              {archivedSummaries.length > 0
                ? archivedSummaries.slice(0, 5).map((summary) => {
                    const selId = historySelectionId(summary.historyId);
                    const isActive = activeRunOutputId === selId;
                    return (
                      <button
                        key={summary.historyId}
                        type="button"
                        className={`${styles.histRow} ${isActive ? styles.histRowActive : ''}`}
                        onClick={() => handleOpenArchivedRun(summary.historyId)}
                        title="View archived run output"
                      >
                        <RunStateGlyph state={summary.state} tone="quiet" />
                        <span className={styles.histWhen}>
                          {formatHistoryTimestamp(summary.completedAt || summary.startedAt)}
                        </span>
                        <span>
                          {summary.completedAt > summary.startedAt
                            ? formatDuration(summary.completedAt - summary.startedAt)
                            : ''}
                        </span>
                      </button>
                    );
                  })
                : [...runHistory]
                    .reverse()
                    .slice(0, 5)
                    .map((entry, idx) => (
                      <div
                        key={`${entry.timestamp}:${idx}`}
                        className={`${styles.histRow} ${styles.histRowStatic}`}
                      >
                        <RunStateGlyph state={entry.state} tone="quiet" />
                        <span className={styles.histWhen}>
                          {formatHistoryTimestamp(entry.timestamp)}
                        </span>
                        <span>{formatDuration(entry.duration)}</span>
                      </div>
                    ))}
            </div>
          </section>
        )}
      </div>
    </div>
  );
}
