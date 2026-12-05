import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useEffectiveRunTarget } from '../../hooks/useEffectiveRunTarget';
import { Panel, PanelAction } from '../layout';
import { PlayIcon, PlusIcon } from '../icons';
import { RunProfileCard } from './RunProfileCard';
import { RunProfileForm } from './RunProfileForm';
import { TreeViewToggle } from '../FileExplorer/TreeViewToggle';
import { ReloadRunProfiles } from '../../wails/bindings';
import { normalizeSnapshot } from '../../hooks/useRunProfiles';
import {
  useRunProfiles,
  useIsLoadingProfiles,
  useProfilesError,
  useProfilesLoadWarnings,
  useIDEStore,
  useRunProfileState,
  useRunProfileForm,
  useTreeViewMode,
  useActiveWorkspaceId,
  useWorkspaces,
  isLiveRunState,
  representativeRunInstanceId,
} from '../../stores/ideStore';
import { getVisualState } from '../../utils/visualState';
import { estimateRemaining } from '../../utils/estimateCompletion';
import {
  groupProfiles,
  isJustRan,
  SECTION_LABEL,
  type SectionGroup,
  type WorkspaceGroup,
} from '../../utils/groupProfiles';
import type { RunProfile } from '../../types/runProfile';
import type { RunOutput } from '../../types/runOutput';
import styles from './RunProfiles.module.css';
import { accentVar } from '../../utils/accent';

export function RunProfiles() {
  const profiles = useRunProfiles();
  const isLoading = useIsLoadingProfiles();
  const error = useProfilesError();
  const loadWarnings = useProfilesLoadWarnings();
  const reloadRunProfiles = useIDEStore((s) => s.reloadRunProfiles);
  const reloading = useIDEStore((s) => s.profilesReloading);
  const setProfilesReloading = useIDEStore((s) => s.setProfilesReloading);
  const showToast = useIDEStore((s) => s.showToast);
  const runOutputs = useIDEStore((s) => s.runOutputs);
  const latestRunInstanceIdByProfile = useIDEStore((s) => s.latestRunInstanceIdByProfile);
  const runInstanceIdsByProfile = useIDEStore((s) => s.runInstanceIdsByProfile);
  const runLaunchSeqByInstance = useIDEStore((s) => s.runLaunchSeqByInstance);
  const runCompounds = useIDEStore((s) => s.runCompounds);
  const compoundIdByRunInstance = useIDEStore((s) => s.compoundIdByRunInstance);
  const runHistory = useIDEStore((s) => s.runHistory);
  const hiddenProfileIds = useIDEStore((s) => s.hiddenProfileIds);
  const stoppingIds = useIDEStore((s) => s.stoppingProfileIds);
  const restartingIds = useIDEStore((s) => s.restartingProfileIds);
  const stoppingRunIds = useIDEStore((s) => s.stoppingRunInstanceIds);
  const restartingRunIds = useIDEStore((s) => s.restartingRunInstanceIds);
  const runStartTimestamps = useIDEStore((s) => s.runStartTimestamps);
  const focusProfileOutput = useIDEStore((s) => s.focusProfileOutput);
  const runProfileState = useRunProfileState();
  const runProfileForm = useRunProfileForm();
  const openRunProfileForm = useIDEStore((s) => s.openRunProfileForm);
  const viewMode = useTreeViewMode(); // 'project' | 'workspace'
  const activeWorkspaceId = useActiveWorkspaceId();
  const workspaces = useWorkspaces();
  const effectiveTargetId = useEffectiveRunTarget();

  // The form replaces the list and New profile while it is open, so closing it
  // unmounts whatever had focus and WebKit leaves focus on <body>. If focus is
  // lost when the form closes, put it on New profile; focus the user moved
  // elsewhere is left alone. Not on the edited profile's card: a save,
  // reassignment or delete is followed by runprofiles:changed, which can remove
  // the card or remount it in another section after it was focused, and Cancel
  // or Back can close the form while such a write is still in flight.
  const newProfileButton = useRef<HTMLButtonElement>(null);
  const formWasOpen = useRef(runProfileForm != null);
  useEffect(() => {
    const closed = formWasOpen.current && runProfileForm == null;
    formWasOpen.current = runProfileForm != null;
    const active = document.activeElement;
    if (closed && (active == null || active === document.body)) {
      newProfileButton.current?.focus();
    }
  }, [runProfileForm]);
  const currentRun = useCallback(
    (profileId: string) => {
      const ordinaryRunInstanceId = representativeRunInstanceId(
        { runOutputs, runInstanceIdsByProfile, runLaunchSeqByInstance },
        profileId
      );
      const aggregateRunInstanceId = latestRunInstanceIdByProfile[profileId];
      const runInstanceId = ordinaryRunInstanceId ?? aggregateRunInstanceId;
      const ordinaryState = runOutputs[ordinaryRunInstanceId ?? '']?.state;
      return {
        runInstanceId,
        state:
          ordinaryState == null
            ? runCompounds[compoundIdByRunInstance[aggregateRunInstanceId]]?.state
            : isLiveRunState(ordinaryState)
              ? 'running'
              : ordinaryState,
      };
    },
    [
      runOutputs,
      runInstanceIdsByProfile,
      runLaunchSeqByInstance,
      latestRunInstanceIdByProfile,
      runCompounds,
      compoundIdByRunInstance,
    ]
  );
  const currentVisualState = useCallback(
    (profileId: string) => {
      const execution = currentRun(profileId);
      return getVisualState(
        profileId,
        execution.state,
        stoppingIds,
        restartingIds,
        execution.runInstanceId,
        stoppingRunIds,
        restartingRunIds
      );
    },
    [currentRun, stoppingIds, restartingIds, stoppingRunIds, restartingRunIds]
  );

  // Render-time "now" for the just-ran recency window. Kept out of any memo deps
  // so grouping stays pure/memoized; recomputed each render (e.g. via etaTick).
  const nowMs = Date.now();

  // Filter out hidden profiles
  const visibleProfiles = useMemo(
    () => profiles.filter((p) => !hiddenProfileIds.includes(p.id)),
    [profiles, hiddenProfileIds]
  );

  // Detect duplicate names for disambiguation
  const nameCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const p of visibleProfiles) {
      counts.set(p.name, (counts.get(p.name) ?? 0) + 1);
    }
    return counts;
  }, [visibleProfiles]);

  // Periodic tick to refresh ETA sort order while profiles are running.
  // Without this, Date.now() in the sort memo stales until a store change.
  const hasRunning = useMemo(
    () => visibleProfiles.some((p) => currentVisualState(p.id) === 'running'),
    [visibleProfiles, currentVisualState]
  );
  const [etaTick, setEtaTick] = useState(0);
  useEffect(() => {
    if (!hasRunning) return;
    const interval = setInterval(() => setEtaTick((t) => t + 1), 5000);
    return () => clearInterval(interval);
  }, [hasRunning]);

  // Helper: sort running profiles by ETA ascending (finishing soonest first),
  // then non-running profiles in their original order.
  const sortByEta = useMemo(() => {
    return (profiles: RunProfile[]): RunProfile[] => {
      const now = Date.now();
      const running: { profile: RunProfile; eta: number }[] = [];
      const rest: RunProfile[] = [];

      for (const p of profiles) {
        const vs = currentVisualState(p.id);
        if (vs === 'running') {
          const runInstanceId = currentRun(p.id).runInstanceId;
          const startTs =
            (runInstanceId ? runStartTimestamps[runInstanceId] : undefined) ??
            runStartTimestamps[p.id] ??
            now;
          const elapsed = now - startTs;
          const history = runHistory[p.id] ?? [];
          const eta = estimateRemaining(history, elapsed);
          // null ETA (insufficient data) sorts to end of running group
          running.push({ profile: p, eta: eta ?? Infinity });
        } else {
          rest.push(p);
        }
      }

      running.sort((a, b) => a.eta - b.eta);
      return [...running.map((r) => r.profile), ...rest];
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- etaTick forces re-sort when ETA estimates update
  }, [currentRun, currentVisualState, runHistory, runStartTimestamps, etaTick]);

  // Apply ETA sort BEFORE grouping so running-soonest profiles bubble up within
  // their section (groupProfiles preserves input order for activated/pinned/detected).
  const sortedVisible = useMemo(() => sortByEta(visibleProfiles), [visibleProfiles, sortByEta]);
  const grouped = useMemo(
    () => groupProfiles(sortedVisible, runProfileState, { viewMode, activeWorkspaceId }),
    [sortedVisible, runProfileState, viewMode, activeWorkspaceId]
  );

  const renderCard = (profile: RunProfile, section: SectionGroup['key']) => {
    const execution = currentRun(profile.id);
    const ordinaryOutput = execution.runInstanceId
      ? runOutputs[execution.runInstanceId]
      : undefined;
    const compoundRun =
      runCompounds[compoundIdByRunInstance[latestRunInstanceIdByProfile[profile.id]]];
    // A compound never produces an ordinary RunOutput (its output lives in
    // stepOutputs), so synthesize the card-facing view from the aggregate run.
    // The aggregate carries no entries — matching the pre-Phase-2A card — but it
    // does carry state + exitCode, which the card needs for the failed/stop UI.
    const runOutput: RunOutput | undefined =
      ordinaryOutput ??
      (compoundRun
        ? {
            profileId: profile.id,
            runInstanceId: compoundRun.runInstanceId,
            state: compoundRun.state,
            exitCode: compoundRun.exitCode ?? 0,
            entries: [],
          }
        : undefined);
    const vs = currentVisualState(profile.id);
    const isDormant = !runOutput && !runHistory[profile.id]?.length;
    const isDuplicate = (nameCounts.get(profile.name) ?? 0) > 1;
    // Drives both the "Run another" affordance (room for one more) and the
    // concurrency badge (more than one live), so it is counted once.
    const liveRunCount = (runInstanceIdsByProfile[profile.id] ?? []).filter((id) =>
      isLiveRunState(runOutputs[id]?.state)
    ).length;

    return (
      <RunProfileCard
        key={profile.id}
        profile={profile}
        visualState={vs}
        runOutput={runOutput}
        runHistory={runHistory[profile.id] ?? []}
        isDormant={isDormant}
        isDuplicate={isDuplicate}
        section={section}
        isSelectedTarget={effectiveTargetId === profile.id}
        canRunAnother={profile.type === 'single' && liveRunCount === 1}
        liveRunCount={liveRunCount}
        isFreshestRun={
          grouped.freshestRunId === profile.id &&
          isJustRan(runProfileState[profile.id]?.lastRunAt, nowMs)
        }
        onFocusOutput={focusProfileOutput}
      />
    );
  };

  const renderSection = (g: SectionGroup, collapseDetected: boolean) => {
    if (collapseDetected && g.key === 'detected') {
      return (
        <details key={g.key} className={styles.group}>
          <summary className={styles.groupLabel}>
            {SECTION_LABEL[g.key]} <span className={styles.sectionCount}>{g.profiles.length}</span>
          </summary>
          {g.profiles.map((p) => renderCard(p, g.key))}
        </details>
      );
    }
    return (
      <div key={g.key} className={styles.group}>
        <span className={styles.groupLabel}>
          {SECTION_LABEL[g.key]} <span className={styles.sectionCount}>{g.profiles.length}</span>
        </span>
        {g.profiles.map((p) => renderCard(p, g.key))}
      </div>
    );
  };

  // Counter scoped to the current view: running count + total.
  const scopedProfiles = useMemo(
    () =>
      viewMode === 'workspace'
        ? visibleProfiles.filter((p) => (p.workspaceId ?? '') === activeWorkspaceId)
        : visibleProfiles,
    [visibleProfiles, viewMode, activeWorkspaceId]
  );
  // Running count for an arbitrary profile list (used for both the global header
  // counter and the per-workspace group counter in Project View).
  const countRunning = (list: RunProfile[]): number =>
    list.filter((p) => currentVisualState(p.id) === 'running').length;
  const runningCount = countRunning(scopedProfiles);
  const totalCountScoped = scopedProfiles.length;

  // Per-workspace running·total for Project-View group headers. Flatten the
  // group's section profiles so the counter reflects that workspace only.
  const groupCounts = (wg: WorkspaceGroup): { running: number; total: number } => {
    const groupProfilesList = wg.sections.flatMap((s) => s.profiles);
    return { running: countRunning(groupProfilesList), total: groupProfilesList.length };
  };

  const hideableProfiles = useMemo(
    () =>
      viewMode === 'workspace'
        ? profiles.filter((p) => (p.workspaceId ?? '') === activeWorkspaceId)
        : profiles,
    [profiles, viewMode, activeWorkspaceId]
  );

  // Derive hidden count from intersection with the *view-scoped* profile set so a
  // hidden profile in another workspace doesn't inflate the Workspace-View count.
  const hiddenCount = useMemo(() => {
    const profileIds = new Set(hideableProfiles.map((p) => p.id));
    return hiddenProfileIds.filter((id) => profileIds.has(id)).length;
  }, [hideableProfiles, hiddenProfileIds]);

  const counts = (
    <span className={styles.counts}>
      {runningCount > 0 && <span className={styles.runningCount}>● {runningCount} running</span>}
      <span className={styles.totalCount}>{totalCountScoped} total</span>
      {hiddenCount > 0 && <span className={styles.hiddenCount}>({hiddenCount} hidden)</span>}
    </span>
  );

  // Re-reads the saved profiles in place. Unlike Retry, this is not a workspace
  // open: running profiles and language servers must survive it, so it skips the
  // full load path. The runprofiles:changed event applies the snapshot to the
  // store; the returned copy is only read to tell whether a load problem remains.
  // A click while a reload is in flight is ignored, so a double click shows one
  // toast. The flag lives in the store, so a remount mid-reload keeps it.
  const handleReload = async () => {
    if (useIDEStore.getState().profilesReloading) return;
    setProfilesReloading(true);
    try {
      const { loadWarnings: remaining } = normalizeSnapshot(await ReloadRunProfiles());
      if (remaining.length > 0) {
        showToast('Run profiles reloaded, but a problem with the saved profiles remains', 'error');
      } else {
        // The button unmounts once the clean snapshot lands, which may happen
        // before this result arrives, and a remount mid-reload replaces the
        // region; so look the region up now and take over focus unless the user
        // has moved outside the notice (which also contains the Reload button).
        const region = document.querySelector<HTMLElement>('[data-run-profiles-status]');
        const active = document.activeElement;
        if (
          region &&
          (!active || active === document.body || region.parentElement?.contains(active))
        ) {
          region.focus();
        }
        showToast('Run profiles reloaded', 'info');
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      showToast(`Could not reload run profiles: ${message}`, 'error');
    } finally {
      setProfilesReloading(false);
    }
  };

  // View-aware "nothing to show" gate. The active workspace may have zero
  // profiles while other workspaces have some, so we can't gate on the global
  // visible list — that left Workspace View blank. Gate on the rendered set.
  const isViewEmpty =
    viewMode === 'project' ? grouped.workspaceGroups.length === 0 : grouped.sections.length === 0;
  const showLoadNotice = !isLoading && loadWarnings.length > 0;

  return (
    <Panel
      title="Run Profiles"
      icon={<PlayIcon />}
      panelKey="workspace"
      actions={
        runProfileForm ? null : (
          <PanelAction
            ref={newProfileButton}
            icon={<PlusIcon />}
            title="New profile"
            onClick={() => openRunProfileForm({ mode: 'create' })}
          />
        )
      }
      toolbar={
        // The form hides the view toggle; the counts stay in view beside it.
        <>
          {!runProfileForm && <TreeViewToggle ariaLabel="Run profiles view" />}
          {counts}
        </>
      }
    >
      <div className={styles.panelBody}>
        <div
          className={
            showLoadNotice ? `${styles.loadNoticeSlot} ${styles.loadNotice}` : styles.loadNoticeSlot
          }
        >
          {/* Always mounted and unstyled, in the form view too, so warnings are
              announced when they appear. Hide stale warnings while loading, but
              keep the empty region in the accessibility tree. Reload is a sibling
              so its changing label never re-announces unchanged warnings. */}
          <div
            data-run-profiles-status=""
            role="status"
            aria-live="polite"
            aria-atomic="true"
            tabIndex={-1}
          >
            {/* Focusable so the keyboard can scroll it: WebKit does not make an
                overflow container keyboard-scrollable otherwise. */}
            {showLoadNotice && (
              <div
                className={styles.loadNoticeMessages}
                tabIndex={0}
                role="group"
                aria-label="Run profile load problems"
              >
                {loadWarnings.map((warning, i) => (
                  <p key={`${i}:${warning}`} className={styles.loadNoticeText}>
                    {warning}
                  </p>
                ))}
              </div>
            )}
          </div>
          {showLoadNotice && (
            <button
              type="button"
              className={`${styles.createButton} ${styles.textButton}`}
              onClick={handleReload}
              aria-disabled={reloading}
            >
              {reloading ? 'Reloading…' : 'Reload'}
            </button>
          )}
        </div>
        {runProfileForm ? (
          <RunProfileForm state={runProfileForm} />
        ) : (
          <div className={styles.list}>
            {isLoading ? (
              <div className={styles.empty}>
                <p>Loading profiles...</p>
              </div>
            ) : error ? (
              <div className={styles.empty}>
                <p className={styles.errorText}>{error}</p>
                <button
                  type="button"
                  className={`${styles.createButton} ${styles.textButton}`}
                  onClick={reloadRunProfiles}
                >
                  Retry
                </button>
              </div>
            ) : isViewEmpty ? (
              <RunProfilesEmpty />
            ) : viewMode === 'project' ? (
              grouped.workspaceGroups.map((wg) => {
                const counts = groupCounts(wg);
                const accent = workspaces.find((w) => w.id === wg.workspaceId)?.accent;
                return (
                  <div
                    key={wg.workspaceId}
                    className={styles.workspaceGroup}
                    style={
                      { ['--region-accent' as string]: accentVar(accent) } as React.CSSProperties
                    }
                  >
                    <div className={styles.workspaceHeader}>
                      <span
                        className={styles.workspaceDot}
                        style={{ background: accentVar(accent) }}
                      />
                      <span className={styles.workspaceName}>{wg.workspaceName}</span>
                      {counts.running > 0 && (
                        <span className={styles.runningCount}>● {counts.running} running</span>
                      )}
                      <span className={styles.groupTotal}>· {counts.total}</span>
                    </div>
                    {wg.sections.map((s) => renderSection(s, true))}
                  </div>
                );
              })
            ) : (
              grouped.sections.map((s) => renderSection(s, false))
            )}
            <HiddenSection profiles={hideableProfiles} hiddenProfileIds={hiddenProfileIds} />
          </div>
        )}
      </div>
    </Panel>
  );
}

function HiddenSection({
  profiles,
  hiddenProfileIds,
}: {
  profiles: RunProfile[];
  hiddenProfileIds: string[];
}) {
  const unhideProfile = useIDEStore((s) => s.unhideProfile);
  const hidden = profiles.filter((p) => hiddenProfileIds.includes(p.id));
  if (hidden.length === 0) return null;
  return (
    <details className={styles.group}>
      <summary className={styles.groupLabel}>
        Hidden <span className={styles.sectionCount}>{hidden.length}</span>
      </summary>
      {hidden.map((p) => (
        <div key={p.id} className={styles.hiddenRow}>
          <div className={styles.hiddenName}>{p.name}</div>
          <button
            type="button"
            className={styles.hiddenShow}
            onClick={() => unhideProfile(p.id)}
            aria-label={`Show ${p.name}`}
          >
            Show
          </button>
        </div>
      ))}
    </details>
  );
}

function RunProfilesEmpty() {
  return (
    <div className={styles.empty}>
      <span className={styles.emptyText}>No profiles detected.</span>
      <span className={styles.emptyHint}>
        Add a profile with <strong>+</strong> or open a project with package.json, go.mod, or
        Makefile.
      </span>
    </div>
  );
}
