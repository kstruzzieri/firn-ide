import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react';
import { useEffectiveRunTarget } from '../../hooks/useEffectiveRunTarget';
import { Panel, PanelAction } from '../layout';
import { ChevronRightIcon, PlayIcon, PlusIcon, SearchIcon, StopIcon } from '../icons';
import { RunProfileRow } from './RunProfileRow';
import { ProfileDetail } from './ProfileDetail';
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
  useWorkspace,
  useWorkspaces,
  isLiveRunState,
  representativeRunInstanceId,
} from '../../stores/ideStore';
import { getVisualState } from '../../utils/visualState';
import { estimateRemaining } from '../../utils/estimateCompletion';
import { groupProfiles, SECTION_LABEL } from '../../utils/groupProfiles';
import {
  startProfile,
  stopProfile,
  restartProfile,
  stoppableRunsByWorkspace,
  stopWorkspaceProfiles,
} from '../../utils/profileActions';
import { findEditedProfile, sameProfileVersion } from '../../utils/runProfileForm';
import { accentVar } from '../../utils/accent';
import type { RunProfile } from '../../types/runProfile';
import type { RunOutput } from '../../types/runOutput';
import styles from './RunProfiles.module.css';

export function RunProfiles() {
  const profiles = useRunProfiles();
  const isLoading = useIsLoadingProfiles();
  const error = useProfilesError();
  const loadWarnings = useProfilesLoadWarnings();
  const reloadRunProfiles = useIDEStore((s) => s.reloadRunProfiles);
  const epoch = useIDEStore((s) => s.workspaceEpoch);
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
  const setSelectedProfile = useIDEStore((s) => s.setSelectedProfile);
  const runProfileState = useRunProfileState();
  const runProfileForm = useRunProfileForm();
  const openRunProfileForm = useIDEStore((s) => s.openRunProfileForm);
  const viewMode = useTreeViewMode(); // 'project' | 'workspace'
  const activeWorkspaceId = useActiveWorkspaceId();
  const rootWorkspace = useWorkspace();
  const workspaces = useWorkspaces();
  const effectiveTargetId = useEffectiveRunTarget();

  const [filterText, setFilterText] = useState('');
  const [detailProfileId, setDetailProfileId] = useState<string | null>(null);
  const [collapsedWorkspaces, setCollapsedWorkspaces] = useState<Record<string, boolean>>({});
  const [expandedDetected, setExpandedDetected] = useState<Record<string, boolean>>({});
  const [hiddenOpen, setHiddenOpen] = useState(false);

  // Folder-local IDs can recur in another project. Reset before rendering
  // its rows, but keep the filter (and its focus) across same-folder reloads.
  const [folderPath, setFolderPath] = useState(rootWorkspace?.path);
  if (folderPath !== rootWorkspace?.path) {
    setFolderPath(rootWorkspace?.path);
    setFilterText('');
    setDetailProfileId(null);
    setCollapsedWorkspaces({});
    setExpandedDetected({});
    setHiddenOpen(false);
  }

  const panelBodyRef = useRef<HTMLDivElement>(null);
  const filterInputRef = useRef<HTMLInputElement>(null);
  const newProfileButton = useRef<HTMLButtonElement>(null);
  const formWasOpen = useRef(runProfileForm != null);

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

  // Filter out hidden profiles and apply search filter.
  const visibleProfiles = useMemo(
    () => profiles.filter((p) => !hiddenProfileIds.includes(p.id)),
    [profiles, hiddenProfileIds]
  );

  const normalizedFilter = filterText.trim().toLowerCase();
  const filteredProfiles = useMemo(() => {
    if (!normalizedFilter) return visibleProfiles;
    return visibleProfiles.filter(
      (p) =>
        p.name.toLowerCase().includes(normalizedFilter) ||
        (p.command ?? '').toLowerCase().includes(normalizedFilter) ||
        (p.workspaceName ?? '').toLowerCase().includes(normalizedFilter)
    );
  }, [visibleProfiles, normalizedFilter]);

  const nameCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const p of visibleProfiles) {
      counts.set(p.name, (counts.get(p.name) ?? 0) + 1);
    }
    return counts;
  }, [visibleProfiles]);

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

  const sortByEta = useMemo(() => {
    return (list: RunProfile[]): RunProfile[] => {
      const now = Date.now();
      const running: { profile: RunProfile; eta: number }[] = [];
      const rest: RunProfile[] = [];

      for (const p of list) {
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
          running.push({ profile: p, eta: eta ?? Infinity });
        } else {
          rest.push(p);
        }
      }

      running.sort((a, b) => a.eta - b.eta);
      return [...running.map((r) => r.profile), ...rest];
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- etaTick refreshes running ETA order
  }, [currentRun, currentVisualState, runHistory, runStartTimestamps, etaTick]);

  const sortedFiltered = useMemo(() => sortByEta(filteredProfiles), [filteredProfiles, sortByEta]);

  const grouped = useMemo(
    () => groupProfiles(sortedFiltered, runProfileState, { viewMode, activeWorkspaceId }),
    [sortedFiltered, runProfileState, viewMode, activeWorkspaceId]
  );

  // Flat keyboard-navigation order matching currently visible rows.
  const navOrder = useMemo(() => {
    const out: RunProfile[] = [];
    if (viewMode === 'workspace') {
      for (const s of grouped.sections) out.push(...s.profiles);
      return out;
    }
    for (const wg of grouped.workspaceGroups) {
      if (collapsedWorkspaces[wg.workspaceId]) continue;
      const primary = wg.sections.filter((s) => s.key !== 'detected').flatMap((s) => s.profiles);
      const detected = wg.sections.filter((s) => s.key === 'detected').flatMap((s) => s.profiles);
      out.push(...primary);
      const detOpen =
        primary.length === 0 || !!expandedDetected[wg.workspaceId] || normalizedFilter.length > 0;
      // Removing an inspected profile from the Working Set can move it here.
      if (detOpen || detected.some((p) => p.id === detailProfileId)) out.push(...detected);
    }
    return out;
  }, [grouped, viewMode, collapsedWorkspaces, expandedDetected, normalizedFilter, detailProfileId]);

  const profileDataFor = useCallback(
    (profile: RunProfile) => {
      const execution = currentRun(profile.id);
      const ordinaryOutput = execution.runInstanceId
        ? runOutputs[execution.runInstanceId]
        : undefined;
      const compoundRun =
        runCompounds[compoundIdByRunInstance[latestRunInstanceIdByProfile[profile.id]]];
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
      const visualState = currentVisualState(profile.id);
      const history = runHistory[profile.id] ?? [];
      const isDormant = !runOutput && history.length === 0;
      const liveRunCount = (runInstanceIdsByProfile[profile.id] ?? []).filter((id) =>
        isLiveRunState(runOutputs[id]?.state)
      ).length;
      return {
        runOutput,
        compoundRun,
        visualState,
        history,
        isDormant,
        liveRunCount,
        canRunAnother: profile.type === 'single' && liveRunCount === 1,
      };
    },
    [
      currentRun,
      currentVisualState,
      runOutputs,
      runCompounds,
      compoundIdByRunInstance,
      latestRunInstanceIdByProfile,
      runHistory,
      runInstanceIdsByProfile,
    ]
  );

  const detailProfile = useMemo(
    () =>
      detailProfileId ? (visibleProfiles.find((p) => p.id === detailProfileId) ?? null) : null,
    [detailProfileId, visibleProfiles]
  );

  // A first launch moves a detected row to Recent, unmounting the focused
  // node. Capture focus before removal and restore it after the new row mounts.
  const rows = useRef(new Map<string, HTMLDivElement>());
  const pendingRowFocus = useRef<string | null>(null);
  const pendingFilterFocus = useRef(false);
  const registerDetail = useCallback((node: HTMLDivElement | null) => {
    if (!node) return;
    return () => {
      // A folder switch can remove the focused detail without a Back action.
      pendingFilterFocus.current = node.contains(document.activeElement);
    };
  }, []);

  const registerRow = useCallback((node: HTMLDivElement | null) => {
    const id = node?.dataset.profileRow;
    if (!node || !id) return;
    rows.current.set(id, node);
    return () => {
      if (node.contains(document.activeElement)) pendingRowFocus.current = id;
      rows.current.delete(id);
    };
  }, []);

  const focusRow = useCallback((id: string) => {
    const row = rows.current.get(id);
    row?.focus({ preventScroll: true });
    row?.scrollIntoView?.({ block: 'nearest' });
  }, []);

  useLayoutEffect(() => {
    const id = pendingRowFocus.current;
    const lostDetailFocus = pendingFilterFocus.current;
    pendingRowFocus.current = null;
    pendingFilterFocus.current = false;
    if (detailProfile || runProfileForm || document.activeElement !== document.body) return;
    if (id && rows.current.has(id)) focusRow(id);
    else if (id || lostDetailFocus) filterInputRef.current?.focus();
  }, [navOrder, detailProfile, runProfileForm, focusRow]);

  useLayoutEffect(() => {
    const closed = formWasOpen.current && runProfileForm == null;
    formWasOpen.current = runProfileForm != null;
    if (runProfileForm) return;
    // Closing the form can leave WebKit focus on <body>. An asynchronous
    // save may also finish after the user has moved to another panel.
    const active = document.activeElement;
    if (closed && active && active !== document.body) return;
    const detail = panelBodyRef.current?.querySelector<HTMLElement>('[data-profile-detail]');
    if (detail) detail.focus({ preventScroll: true });
    else if (closed) newProfileButton.current?.focus();
  }, [detailProfileId, runProfileForm]);

  const handleBackFromDetail = () => {
    if (
      detailProfile &&
      viewMode === 'project' &&
      grouped.workspaceGroups.some((group) =>
        group.sections.some(
          (section) =>
            section.key === 'detected' &&
            section.profiles.some((profile) => profile.id === detailProfile.id)
        )
      )
    ) {
      const workspaceId = detailProfile.workspaceId ?? '';
      setExpandedDetected((prev) => ({ ...prev, [workspaceId]: true }));
    }
    pendingRowFocus.current = detailProfileId;
    setDetailProfileId(null);
  };

  const triggerPrimaryByKeyboard = useCallback(
    (profile: RunProfile) => {
      const vs = currentVisualState(profile.id);
      if (vs === 'stopping') return;
      if (vs === 'running') stopProfile(profile.id, profile.name);
      else if (vs === 'failed' || vs === 'stopped') restartProfile(profile.id, profile.name);
      else startProfile(profile.id, profile.name);
    },
    [currentVisualState]
  );

  const handlePanelKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (runProfileForm) return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;

    const target = e.target as HTMLElement;
    if (e.defaultPrevented || target.closest('[role="menu"]')) return;
    const inInput = ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName);

    if (e.key === 'Escape') {
      if (inInput && target === filterInputRef.current) {
        e.preventDefault();
        if (filterText) {
          setFilterText('');
        } else {
          filterInputRef.current?.blur();
          const row = navOrder.find((p) => p.id === effectiveTargetId) ?? navOrder[0];
          if (row) focusRow(row.id);
        }
        return;
      }
      if (detailProfile) {
        e.preventDefault();
        handleBackFromDetail();
      }
      return;
    }

    if (inInput) return;

    if (e.key === '/') {
      e.preventDefault();
      if (detailProfile) {
        setDetailProfileId(null);
        requestAnimationFrame(() => filterInputRef.current?.focus());
      } else {
        filterInputRef.current?.focus();
      }
      return;
    }

    if (detailProfile && e.key === 'ArrowLeft') {
      e.preventDefault();
      handleBackFromDetail();
      return;
    }

    // Nested controls and the scrollable load warning own their keyboard events.
    if (!target.matches('[data-profile-row], [data-profile-detail]')) return;
    const id = detailProfile?.id ?? target.dataset.profileRow;
    const curIdx = navOrder.findIndex((p) => p.id === id);
    // A rename can leave the inspected profile outside the filtered list.
    if (e.key === 'Enter') {
      const profile = detailProfile ?? navOrder[curIdx];
      if (profile) {
        e.preventDefault();
        triggerPrimaryByKeyboard(profile);
      }
      return;
    }
    if (curIdx < 0) return;

    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const delta = e.key === 'ArrowDown' ? 1 : -1;
      const next = navOrder[(curIdx + delta + navOrder.length) % navOrder.length];
      if (detailProfile) {
        setDetailProfileId(next.id);
      } else {
        setSelectedProfile(next.id);
        focusRow(next.id);
      }
    } else if (e.key === 'ArrowRight' && !detailProfile) {
      e.preventDefault();
      setDetailProfileId(navOrder[curIdx].id);
    }
  };

  // Counts scoped to current view.
  const scopedProfiles = useMemo(
    () =>
      viewMode === 'workspace'
        ? visibleProfiles.filter((p) => (p.workspaceId ?? '') === activeWorkspaceId)
        : visibleProfiles,
    [visibleProfiles, viewMode, activeWorkspaceId]
  );

  const runningByWorkspace = useMemo(
    () =>
      stoppableRunsByWorkspace({
        runProfiles: profiles,
        runCompounds,
        stoppingProfileIds: stoppingIds,
        runOutputs,
        stoppingRunInstanceIds: stoppingRunIds,
      }),
    [profiles, runCompounds, stoppingIds, runOutputs, stoppingRunIds]
  );

  // Keep the stop control reachable even after the last row disappears.
  const workspaceGroups = useMemo(() => {
    const groups = [...grouped.workspaceGroups];
    const shown = new Set(groups.map((group) => group.workspaceId));
    for (const [workspaceId, { workspaceName }] of runningByWorkspace) {
      if (!shown.has(workspaceId)) groups.push({ workspaceId, workspaceName, sections: [] });
    }
    return groups;
  }, [grouped.workspaceGroups, runningByWorkspace]);

  const countRunning = (list: RunProfile[]): number =>
    list.filter((p) => currentVisualState(p.id) === 'running').length;
  const countFailed = (list: RunProfile[]): number =>
    list.filter((p) => currentVisualState(p.id) === 'failed').length;

  const runningCount = countRunning(scopedProfiles);
  const totalCountScoped = scopedProfiles.length;

  const hideableProfiles = useMemo(
    () =>
      viewMode === 'workspace'
        ? profiles.filter((p) => (p.workspaceId ?? '') === activeWorkspaceId)
        : profiles,
    [profiles, viewMode, activeWorkspaceId]
  );

  const hiddenCount = useMemo(() => {
    const ids = new Set(hideableProfiles.map((p) => p.id));
    return hiddenProfileIds.filter((id) => ids.has(id)).length;
  }, [hideableProfiles, hiddenProfileIds]);

  const counts = (
    <span className={styles.counts}>
      {runningCount > 0 && (
        <>
          <span className={styles.runningCount}>{runningCount} running</span>
          <span aria-hidden="true">·</span>
        </>
      )}
      <span className={styles.totalCount}>{totalCountScoped} total</span>
      {hiddenCount > 0 && <span className={styles.hiddenCount}>({hiddenCount} hidden)</span>}
    </span>
  );

  // A watcher update can remove both focusable parts of the notice without
  // a Reload. Capture focus before removal, then focus the empty live region
  // only if the user was still in the notice and nothing else took focus.
  const showLoadNotice = !isLoading && loadWarnings.length > 0;
  const statusRef = useRef<HTMLDivElement>(null);
  const pendingNoticeFocus = useRef(false);
  const registerNoticeControl = useCallback((node: HTMLElement | null) => {
    if (!node) return;
    return () => {
      if (node.contains(document.activeElement)) pendingNoticeFocus.current = true;
    };
  }, []);

  useLayoutEffect(() => {
    if (pendingNoticeFocus.current && !showLoadNotice && document.activeElement === document.body) {
      statusRef.current?.focus();
    }
    pendingNoticeFocus.current = false;
  }, [showLoadNotice]);

  const handleReload = async () => {
    const before = useIDEStore.getState();
    if (before.profilesReloading || before.runEventsPaused) return;
    const original = before.runProfileForm?.mode === 'edit' && before.runProfileForm.profile;
    // A newer event can restore the original values before Reload resolves.
    // Remember that transition even if React batches both events into one render.
    let sawChange = false;
    const unsubscribe = original
      ? useIDEStore.subscribe(({ runProfiles }, previous) => {
          if (!sawChange && runProfiles !== previous.runProfiles) {
            sawChange = !sameProfileVersion(original, findEditedProfile(runProfiles, original));
          }
        })
      : undefined;
    setProfilesReloading(true);
    try {
      const snapshot = normalizeSnapshot(await ReloadRunProfiles());
      const now = useIDEStore.getState();
      if (
        now.runEventsPaused ||
        now.workspaceEpoch !== before.workspaceEpoch ||
        (snapshot.workspaceEpoch ?? 0) !== now.workspaceEpoch
      )
        return;

      // Reload also emits runprofiles:changed. Protect an open edit if the
      // promise beats that event, without replaying it over a newer snapshot.
      const {
        profiles,
        profileState,
        workspaceEpoch,
        loadWarnings: remaining,
        workspaces,
      } = snapshot;
      const edit = now.runProfileForm;
      const stillOnOriginal =
        original &&
        !sawChange &&
        edit?.mode === 'edit' &&
        edit.profile === original &&
        !sameProfileVersion(original, findEditedProfile(profiles, original));
      if (edit?.mode === 'edit' && (now.runProfiles === before.runProfiles || stillOnOriginal)) {
        now.setRunProfilesSnapshot(
          profiles,
          profileState,
          workspaceEpoch,
          undefined,
          remaining,
          workspaces
        );
      }
      if (remaining.length > 0) {
        showToast('Run profiles reloaded, but a problem remains', 'error');
      } else {
        if (now.runProfileForm?.request?.status === 'failed') {
          now.openRunProfileForm({ ...now.runProfileForm, request: undefined });
        }
        const region = document.querySelector<HTMLElement>('[data-run-profiles-status]');
        const active = document.activeElement;
        if (
          region &&
          active !== region &&
          (!active || active === document.body || region.parentElement?.contains(active))
        ) {
          region.focus();
        }
        showToast('Run profiles reloaded', 'info');
      }
    } catch (err: unknown) {
      const now = useIDEStore.getState();
      if (now.runEventsPaused || now.workspaceEpoch !== before.workspaceEpoch) return;
      const message = err instanceof Error ? err.message : String(err);
      showToast(`Could not reload run profiles: ${message}`, 'error');
    } finally {
      unsubscribe?.();
      setProfilesReloading(false);
    }
  };

  const renderRow = (profile: RunProfile) => {
    const data = profileDataFor(profile);
    return (
      <RunProfileRow
        ref={registerRow}
        key={profile.id}
        profile={profile}
        visualState={data.visualState}
        runOutput={data.runOutput}
        compoundRun={data.compoundRun}
        runHistory={data.history}
        isDormant={data.isDormant}
        isDuplicate={(nameCounts.get(profile.name) ?? 0) > 1}
        isSelectedTarget={effectiveTargetId === profile.id}
        liveRunCount={data.liveRunCount}
        workspacePath={rootWorkspace?.path}
        onSelect={setSelectedProfile}
        onInspect={setDetailProfileId}
      />
    );
  };

  // A workspace kept for Stop all can have no matching profile rows.
  const isViewEmpty = grouped.sections.length === 0;
  const showListChrome = !runProfileForm && !detailProfile;

  const detailData = detailProfile ? profileDataFor(detailProfile) : null;
  const detailWorkspace = detailProfile
    ? workspaces.find((w) => w.id === detailProfile.workspaceId)
    : undefined;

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
        detailProfile ? undefined : (
          <>
            {!runProfileForm && <TreeViewToggle ariaLabel="Run profiles view" />}
            {counts}
          </>
        )
      }
    >
      <div
        ref={panelBodyRef}
        className={styles.panelBody}
        tabIndex={-1}
        onKeyDown={handlePanelKeyDown}
      >
        <div
          className={
            showLoadNotice ? `${styles.loadNoticeSlot} ${styles.loadNotice}` : styles.loadNoticeSlot
          }
        >
          {/* Always mounted in every view so VoiceOver announces load warnings
              when they arrive. Reload stays outside the live region so its
              "Reloading…" label never re-announces unchanged warnings. */}
          <div
            ref={statusRef}
            data-run-profiles-status=""
            role="status"
            aria-live="polite"
            aria-atomic="true"
            tabIndex={-1}
          >
            {showLoadNotice && (
              <div
                ref={registerNoticeControl}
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
              ref={registerNoticeControl}
              type="button"
              className={styles.reloadButton}
              onClick={handleReload}
              aria-disabled={reloading}
            >
              {reloading ? 'Reloading…' : 'Reload'}
            </button>
          )}
        </div>

        {runProfileForm ? (
          <RunProfileForm
            key={JSON.stringify([
              epoch,
              runProfileForm.mode,
              runProfileForm.mode === 'edit' && runProfileForm.profile.workspaceId,
              runProfileForm.mode === 'edit' && runProfileForm.profile.workspaceRelDir,
              runProfileForm.mode === 'edit' && runProfileForm.profile.source,
              runProfileForm.mode === 'edit' && runProfileForm.profile.id,
            ])}
            state={runProfileForm}
          />
        ) : detailProfile && detailData ? (
          <ProfileDetail
            ref={registerDetail}
            profile={detailProfile}
            workspaceName={detailWorkspace?.name ?? detailProfile.workspaceName ?? 'Workspace'}
            workspaceAccent={detailWorkspace?.accent}
            visualState={detailData.visualState}
            runOutput={detailData.runOutput}
            compoundRun={detailData.compoundRun}
            runHistory={detailData.history}
            isSelectedTarget={effectiveTargetId === detailProfile.id}
            canRunAnother={detailData.canRunAnother}
            liveRunCount={detailData.liveRunCount}
            allProfiles={profiles}
            navigationProfiles={navOrder}
            onBack={handleBackFromDetail}
            onFocusOutput={focusProfileOutput}
          />
        ) : (
          <>
            {showListChrome && (
              <div className={styles.filterRow}>
                <div className={styles.filterBox}>
                  <SearchIcon className={styles.filterIcon} aria-hidden="true" />
                  <input
                    ref={filterInputRef}
                    type="search"
                    className={styles.filterInput}
                    value={filterText}
                    onChange={(e) => setFilterText(e.target.value)}
                    placeholder="Filter profiles… (/)"
                    aria-label="Filter run profiles"
                  />
                </div>
              </div>
            )}

            <div
              className={`${styles.list} ${viewMode === 'project' ? styles.wellField : ''}`}
              role="listbox"
              aria-label="Run profiles"
            >
              {isLoading ? (
                <div className={styles.empty}>
                  <p>Loading profiles...</p>
                </div>
              ) : error ? (
                <div className={styles.empty}>
                  <p className={styles.errorText}>{error}</p>
                  <button type="button" className={styles.reloadButton} onClick={reloadRunProfiles}>
                    Retry
                  </button>
                </div>
              ) : viewMode === 'project' ? (
                workspaceGroups.map((wg) => {
                  const allItems = wg.sections.flatMap((s) => s.profiles);
                  const live = runningByWorkspace.get(wg.workspaceId)?.runs.length ?? 0;
                  const failed = countFailed(allItems);
                  const primary = wg.sections
                    .filter((s) => s.key !== 'detected')
                    .flatMap((s) => s.profiles);
                  const detected = wg.sections
                    .filter((s) => s.key === 'detected')
                    .flatMap((s) => s.profiles);
                  const wsAccent = workspaces.find((w) => w.id === wg.workspaceId)?.accent;
                  const collapsed = !!collapsedWorkspaces[wg.workspaceId];
                  const detOpen = !!expandedDetected[wg.workspaceId] || normalizedFilter.length > 0;
                  const statusLabel =
                    live > 0
                      ? `${live} running`
                      : failed > 0
                        ? `${failed} failed`
                        : `${allItems.length}`;

                  return (
                    <section
                      key={wg.workspaceId}
                      className={styles.well}
                      style={
                        {
                          ['--region-accent' as string]: accentVar(wsAccent),
                        } as React.CSSProperties
                      }
                      aria-label={wg.workspaceName}
                    >
                      <div
                        className={`${styles.wellHead} ${collapsed ? styles.wellHeadCollapsed : ''}`}
                      >
                        <button
                          type="button"
                          className={styles.wellCollapse}
                          disabled={!allItems.length}
                          aria-expanded={allItems.length ? !collapsed : undefined}
                          onClick={() =>
                            setCollapsedWorkspaces((prev) => ({
                              ...prev,
                              [wg.workspaceId]: !prev[wg.workspaceId],
                            }))
                          }
                        >
                          <span className={styles.wellBar} aria-hidden="true" />
                          <span className={styles.wellName}>{wg.workspaceName}</span>
                          {allItems.length > 0 && (
                            <span className={styles.wellChev} aria-hidden="true">
                              <ChevronRightIcon />
                            </span>
                          )}
                        </button>

                        <div className={styles.wellTail}>
                          <span
                            className={`${styles.wellStatus} ${failed > 0 && live === 0 ? styles.wellStatusFailed : ''}`}
                          >
                            {statusLabel}
                          </span>

                          <span className={styles.wellHeadActs}>
                            {allItems.length > 0 && (
                              <button
                                type="button"
                                className={styles.wellAct}
                                title={`New profile in ${wg.workspaceName}`}
                                aria-label={`New profile in ${wg.workspaceName}`}
                                onClick={() =>
                                  openRunProfileForm({
                                    mode: 'create',
                                    workspaceId: wg.workspaceId,
                                  })
                                }
                              >
                                <PlusIcon aria-hidden="true" />
                              </button>
                            )}
                            {live > 0 && (
                              <button
                                type="button"
                                className={`${styles.wellAct} ${styles.wellActStop}`}
                                title={`Stop all in ${wg.workspaceName}`}
                                aria-label={`Stop all in ${wg.workspaceName}`}
                                onClick={() => stopWorkspaceProfiles(wg.workspaceId)}
                              >
                                <StopIcon aria-hidden="true" />
                              </button>
                            )}
                          </span>
                        </div>
                      </div>

                      {!collapsed && allItems.length > 0 && (
                        <div className={styles.wellBody}>
                          {primary.map((p) => renderRow(p))}
                          {primary.length === 0
                            ? detected.map((p) => renderRow(p))
                            : detected.length > 0 && (
                                <div className={styles.detectedTray}>
                                  <button
                                    type="button"
                                    className={styles.detectedToggle}
                                    aria-expanded={detOpen}
                                    onClick={() =>
                                      setExpandedDetected((prev) => ({
                                        ...prev,
                                        [wg.workspaceId]: !prev[wg.workspaceId],
                                      }))
                                    }
                                  >
                                    <span className={styles.detectedChev} aria-hidden="true">
                                      <ChevronRightIcon />
                                    </span>
                                    <span>Detected</span>
                                    <span className={styles.detectedCount}>{detected.length}</span>
                                  </button>
                                  {detOpen && detected.map((p) => renderRow(p))}
                                </div>
                              )}
                        </div>
                      )}
                    </section>
                  );
                })
              ) : (
                grouped.sections.map((section) => (
                  <section
                    key={section.key}
                    className={styles.wsSection}
                    aria-label={SECTION_LABEL[section.key]}
                  >
                    <div className={styles.wsSectionHead}>
                      <span>{SECTION_LABEL[section.key]}</span>
                      <span className={styles.sectionCount}>{section.profiles.length}</span>
                    </div>
                    {section.profiles.map((p) => renderRow(p))}
                  </section>
                ))
              )}

              {!isLoading && !error && isViewEmpty && (
                <RunProfilesEmpty hasFilter={totalCountScoped > 0 && normalizedFilter.length > 0} />
              )}
              <HiddenSection
                profiles={hideableProfiles}
                hiddenProfileIds={hiddenProfileIds}
                open={hiddenOpen}
                onToggle={() => setHiddenOpen((v) => !v)}
              />
            </div>
          </>
        )}
      </div>
    </Panel>
  );
}

function HiddenSection({
  profiles,
  hiddenProfileIds,
  open,
  onToggle,
}: {
  profiles: RunProfile[];
  hiddenProfileIds: string[];
  open: boolean;
  onToggle: () => void;
}) {
  const unhideProfile = useIDEStore((s) => s.unhideProfile);
  const hidden = profiles.filter((p) => hiddenProfileIds.includes(p.id));
  if (hidden.length === 0) return null;
  return (
    <div className={styles.hiddenFooter}>
      <button
        type="button"
        className={styles.detectedToggle}
        aria-expanded={open}
        onClick={onToggle}
      >
        <span className={styles.detectedChev} aria-hidden="true">
          <ChevronRightIcon />
        </span>
        <span>Hidden</span>
        <span className={styles.detectedCount}>{hidden.length}</span>
      </button>
      {open &&
        hidden.map((p) => (
          <div key={p.id} className={styles.hiddenRow}>
            <span className={styles.hiddenName}>{p.name}</span>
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
    </div>
  );
}

function RunProfilesEmpty({ hasFilter }: { hasFilter: boolean }) {
  return (
    <div className={styles.empty}>
      <span className={styles.emptyTitle}>
        {hasFilter ? 'No matching profiles' : 'No profiles detected.'}
      </span>
      <span className={styles.emptyHint}>
        {hasFilter ? (
          'Try a different filter term.'
        ) : (
          <>
            Add a profile with <strong>+</strong> or open a project with package.json, go.mod, or
            Makefile.
          </>
        )}
      </span>
    </div>
  );
}
