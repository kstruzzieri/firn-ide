import {
  useCallback,
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  MoveRunProfile,
  SaveRunProfile,
  DeleteRunProfile,
  OpenFolderDialog,
} from '../../wails/bindings';
import type { runprofile } from '../../wails/bindings';
import { ChevronDownIcon, ChevronLeftIcon, ChevronUpIcon, PlusIcon, XIcon } from '../icons';
import {
  useIDEStore,
  useWorkspace,
  useWorkspaces,
  useActiveWorkspaceId,
  useRunProfiles,
} from '../../stores/ideStore';
import type { ProfileTag, ProfileType, RunProfile } from '../../types/runProfile';
import {
  buildProfileFromForm,
  duplicateEnvKeys,
  findEditedProfile,
  formValuesEqual,
  mapToEnvRows,
  relativizeWorkingDir,
  sameProfileVersion,
  seedName,
  type EnvRow,
  type FormState,
  type RunProfileFormValues,
} from '../../utils/runProfileForm';
import { commandWorkspaceMismatch, pickWorkspaceForCommand } from '../../utils/commandWorkspace';
import { IDENTIFIER_INPUT_PROPS } from '../../utils/identifierInput';
import styles from './RunProfileForm.module.css';

const ALL_TAGS: ProfileTag[] = ['build', 'test', 'dev', 'lint', 'deploy'];
const OTHER = '__other__';

interface RunProfileFormProps {
  state: NonNullable<FormState>;
}

// Two adjacent steps can reference the same profile. Move a stable key with
// each occurrence while editing, and save only the ordered profile IDs.
type FormValues = Omit<RunProfileFormValues, 'steps'> & {
  steps: { id: string; key: number }[];
};

function initialValues(state: RunProfileFormProps['state'], activeWorkspaceId: string): FormValues {
  if (state.draft) {
    return { ...state.draft, steps: state.draft.steps?.map((id, key) => ({ id, key })) ?? [] };
  }
  if (state.mode === 'edit') {
    const p = state.move?.draft ?? state.profile;
    return {
      type: p.type,
      name: p.name,
      command: p.command ?? '',
      workingDir: p.workingDir ?? '',
      envRows: mapToEnvRows(p.env),
      envFile: p.envFile ?? '',
      tags: p.tags ? [...p.tags] : [],
      workspaceId: p.workspaceId ?? activeWorkspaceId,
      steps: p.steps?.map((id, key) => ({ id, key })) ?? [],
    };
  }
  return {
    type: 'single',
    name: '',
    command: '',
    workingDir: '',
    envRows: [],
    envFile: '',
    tags: [],
    workspaceId: state.workspaceId ?? activeWorkspaceId,
    steps: [],
  };
}

export function RunProfileForm({ state }: RunProfileFormProps) {
  // Controlled child: RunProfiles mounts this only while the store form-state is
  // set, and the form clears it via close() on cancel / successful save / delete.
  const close = useIDEStore((s) => s.closeRunProfileForm);
  const workspace = useWorkspace();
  const workspaces = useWorkspaces();
  const activeWorkspaceId = useActiveWorkspaceId();
  const allProfiles = useRunProfiles();

  const request = state.request;
  const requestPending = request?.status === 'pending';
  const [values, setValues] = useState<FormValues>(() => initialValues(state, activeWorkspaceId));
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>(() =>
    request?.status === 'failed' ? (request.fieldErrors ?? {}) : {}
  );
  const [formError, setFormError] = useState<string | null>(() =>
    request?.status === 'failed' ? (request.message ?? null) : null
  );
  const [dirError, setDirError] = useState<string | null>(null);
  const move = state.mode === 'edit' ? state.move : undefined;
  const moving = move?.status === 'pending';
  const incompleteMove = move?.status === 'incomplete' ? move.message : '';
  const incompleteMoveId = useId();
  const recovery = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (incompleteMove) recovery.current?.focus();
  }, [incompleteMove]);
  const [savingLocally, setSaving] = useState(false);
  const saving = savingLocally || moving || requestPending;
  const [confirmingDelete, setConfirmingDelete] = useState(false);

  // Delete profile and Confirm delete replace each other in place, so each swap
  // unmounts the focused button and WebKit leaves keyboard focus on <body>.
  const deleteRow = useRef<HTMLDivElement>(null);
  const deleteRowButton = useRef<HTMLButtonElement>(null);
  const refocusDeleteRow = useRef(false);
  const swapDeleteRow = (confirming: boolean) => {
    if (confirming && saving) return;
    refocusDeleteRow.current = deleteRow.current?.contains(document.activeElement) ?? false;
    setConfirmingDelete(confirming);
  };
  useEffect(() => {
    if (!refocusDeleteRow.current) return;
    refocusDeleteRow.current = false;
    deleteRowButton.current?.focus();
  }, [confirmingDelete]);

  // While creating from the top-level + button, workspace auto-follows the
  // command's toolchain until the user picks a workspace themselves. Launching
  // from a specific workspace well's + pre-binds that workspace.
  const [workspaceTouched, setWorkspaceTouched] = useState(
    () => state.mode === 'create' && Boolean(state.workspaceId)
  );

  // For the "clear seeded tags when customizing and command changes" rule.
  const customizing = state.mode === 'edit' && state.profile.source === 'detected';
  const seededCommand = useRef(values.command);
  const seededTags = useRef(values.tags.length > 0);

  const isEdit = state.mode === 'edit';
  const isUserProfile = state.mode === 'edit' && state.profile.source === 'user';
  const profileType: ProfileType = values.type ?? 'single';
  const isPipeline = profileType === 'compound';
  const saveAsNew = isEdit && state.profile.type !== profileType;
  const errorMessage = formError ?? (!saveAsNew && move?.status === 'failed' ? move.message : null);
  const saveLabel = saveAsNew ? 'Save as new' : 'Save';
  const title =
    !isEdit || saveAsNew ? 'New Profile' : customizing ? 'Customize Profile' : 'Edit Profile';

  const detectedOptions = useMemo(() => {
    const selected = workspaces.find((w) => w.id === values.workspaceId);
    return allProfiles.filter(
      (p) =>
        p.source === 'detected' &&
        p.type === 'single' &&
        (p.workspaceId === values.workspaceId ||
          (selected != null && p.workspaceRelDir === selected.relDir))
    );
  }, [allProfiles, workspaces, values.workspaceId]);

  const editingId = isEdit && !saveAsNew ? state.profile.id : undefined;
  const singleProfiles = useMemo(
    () =>
      new Map(
        allProfiles.filter((p) => p.type === 'single' && p.id !== editingId).map((p) => [p.id, p])
      ),
    [allProfiles, editingId]
  );

  const stepIds = useMemo(() => values.steps.map((step) => step.id), [values.steps]);
  const availableSteps = useMemo(
    () => [...singleProfiles.values()].filter((p) => !stepIds.includes(p.id)),
    [singleProfiles, stepIds]
  );

  // A detector refresh can remove a command while the form is open.
  const invalidStep = isPipeline ? stepIds.findIndex((id) => !singleProfiles.has(id)) : -1;
  const stepWarning =
    invalidStep === -1
      ? null
      : stepIds[invalidStep] === editingId
        ? 'Remove this pipeline from its own steps.'
        : `Step ${invalidStep + 1} is unavailable. Remove it or replace it with a single profile.`;

  const dupKeys = duplicateEnvKeys(values.envRows);
  const formComplete = isPipeline
    ? values.name.trim() !== '' && stepIds.length > 0 && invalidStep === -1
    : values.name.trim() !== '' && values.command.trim() !== '' && dupKeys.length === 0;
  const reloading = useIDEStore((s) => s.profilesReloading);
  const paused = useIDEStore((s) => s.runEventsPaused);
  const loadWarnings = useIDEStore((s) => s.profilesLoadWarnings);
  const nextStepKey = useRef(values.steps.length);
  const nameInput = useRef<HTMLInputElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const discardButton = useRef<HTMLButtonElement>(null);

  const original = isEdit ? state.profile : undefined;
  const current = useMemo(
    () => original && findEditedProfile(allProfiles, original),
    [original, allProfiles]
  );
  const stale = useMemo(
    () => !!original && !saving && !sameProfileVersion(original, current),
    [original, current, saving]
  );
  const blocked = stale || (isEdit && (reloading || paused));
  const canSave = formComplete && !saving && !blocked;

  // Clear delete confirmation when the form becomes blocked so a transient
  // Reload cannot leave Confirm delete armed, and clear an old refusal alert
  // after a clean Reload leaves this profile unchanged.
  const [prevBlocked, setPrevBlocked] = useState(blocked);
  if (blocked !== prevBlocked) {
    setPrevBlocked(blocked);
    if (blocked) setConfirmingDelete(false);
  }
  const [prevReloading, setPrevReloading] = useState(reloading);
  if (reloading !== prevReloading) {
    setPrevReloading(reloading);
    if (prevReloading && !reloading && !stale && loadWarnings.length === 0) {
      setFormError(null);
    }
  }

  // If a background snapshot hides the delete controls while focused, move
  // keyboard focus onto a live form action rather than letting WebKit drop it.
  const pendingDeleteFocusLoss = useRef(false);
  const registerDeleteControl = useCallback((node: HTMLButtonElement | null) => {
    if (!node) return;
    return () => {
      if (node === document.activeElement) pendingDeleteFocusLoss.current = true;
    };
  }, []);
  const registerPrimaryDeleteButton = useCallback(
    (node: HTMLButtonElement | null) => {
      deleteRowButton.current = node;
      return registerDeleteControl(node);
    },
    [registerDeleteControl]
  );
  useLayoutEffect(() => {
    if (!pendingDeleteFocusLoss.current) return;
    pendingDeleteFocusLoss.current = false;
    if (!blocked || document.activeElement !== document.body) return;
    (discardButton.current ?? cancelButton.current)?.focus();
  }, [blocked, current, stale]);

  // A snapshot can land between render and a keyboard or pointer activation.
  const snapshotChanged = () => {
    const store = useIDEStore.getState();
    return (
      isEdit &&
      (store.profilesReloading || store.runEventsPaused || store.runProfiles !== allProfiles)
    );
  };

  // Focus only after React has replaced the draft's accessible value.
  const focusSavedName = useRef(false);
  useLayoutEffect(() => {
    if (!focusSavedName.current) return;
    focusSavedName.current = false;
    nameInput.current?.focus();
  }, [original]);

  const loadSaved = () => {
    const store = useIDEStore.getState();
    if (!current || saving || snapshotChanged() || store.runProfileForm !== state) return;
    const edit = { mode: 'edit' as const, profile: current };
    focusSavedName.current = true;
    store.openRunProfileForm(edit);
    const fresh = initialValues(edit, activeWorkspaceId);
    setValues(fresh);
    seededCommand.current = fresh.command;
    seededTags.current = fresh.tags.length > 0;
    nextStepKey.current = fresh.steps.length;
    setConfirmingDelete(false);
    setFieldErrors({});
    setFormError(null);
    setDirError(null);
  };

  // The panel can disappear while Reload is pending. Retain changed raw fields
  // only on unmount, without replacing the identity of an in-flight request or
  // rewriting unchanged state (including StrictMode's dev mount check).
  const rememberDraft = useEffectEvent(() => {
    const store = useIDEStore.getState();
    if (!isEdit || saving || incompleteMove || store.runProfileForm !== state) return;
    const draft: RunProfileFormValues = { ...values, steps: stepIds };
    const baseline = initialValues(state, activeWorkspaceId);
    const baselineDraft: RunProfileFormValues = {
      ...baseline,
      steps: baseline.steps.map((s) => s.id),
    };
    if (formValuesEqual(draft, baselineDraft)) return;
    store.openRunProfileForm({ ...state, draft });
  });
  useLayoutEffect(() => () => rememberDraft(), []);

  const patch = (p: Partial<FormValues>) => setValues((v) => ({ ...v, ...p }));

  const onPickStartFrom = (id: string) => {
    if (id === OTHER || id === '') {
      patch({ name: '', command: '', workingDir: '', tags: [] });
      seededCommand.current = '';
      seededTags.current = false;
      return;
    }
    const src = detectedOptions.find((p) => p.id === id);
    if (!src) return;
    const name = seedName(src);
    const command = src.command ?? '';
    patch({
      name,
      command,
      workingDir: src.workingDir ?? '',
      tags: src.tags ? [...src.tags] : [],
    });
    seededCommand.current = command;
    seededTags.current = (src.tags?.length ?? 0) > 0;
  };

  const onCommandChange = (command: string) => {
    if (customizing && seededTags.current && command !== seededCommand.current) {
      seededTags.current = false;
      patch({ command, tags: [] });
      return;
    }
    if (state.mode === 'create' && !workspaceTouched) {
      patch({
        command,
        workspaceId: pickWorkspaceForCommand(command, workspaces, activeWorkspaceId),
      });
      return;
    }
    patch({ command });
  };

  const onBrowse = async () => {
    setDirError(null);
    const root = workspace?.path;
    try {
      const picked = await OpenFolderDialog();
      if (!picked) return;
      if (!root) {
        patch({ workingDir: picked });
        return;
      }
      const rel = relativizeWorkingDir(picked, root);
      if (!rel.ok) {
        setDirError('Folder must be inside the workspace.');
        return;
      }
      patch({ workingDir: rel.relDir });
    } catch (err) {
      setDirError(err instanceof Error ? err.message : 'Could not open the folder picker.');
    }
  };

  const addEnvRow = () => patch({ envRows: [...values.envRows, { key: '', value: '' }] });
  const updateEnvRow = (i: number, row: EnvRow) =>
    patch({ envRows: values.envRows.map((r, idx) => (idx === i ? row : r)) });
  const removeEnvRow = (i: number) =>
    patch({ envRows: values.envRows.filter((_, idx) => idx !== i) });

  const addStep = (stepId: string) => {
    if (!singleProfiles.has(stepId) || stepIds.includes(stepId)) return;
    patch({ steps: [...values.steps, { id: stepId, key: nextStepKey.current++ }] });
  };

  // Moving a DOM node can lose keyboard focus. At either end the pressed
  // arrow also becomes disabled, so switch to the other arrow on that step.
  const pendingMove = useRef<HTMLButtonElement | null>(null);
  useLayoutEffect(() => {
    const button = pendingMove.current;
    pendingMove.current = null;
    if (!button || (document.activeElement !== button && document.activeElement !== document.body))
      return;
    const target = button.disabled
      ? button.parentElement?.querySelector<HTMLButtonElement>('[data-move-step]:enabled')
      : button;
    target?.focus();
  }, [values.steps]);

  const moveStep = (index: number, delta: -1 | 1, button: HTMLButtonElement) => {
    const next = index + delta;
    if (next < 0 || next >= stepIds.length) return;
    pendingMove.current = document.activeElement === button ? button : null;
    const copy = [...values.steps];
    [copy[index], copy[next]] = [copy[next], copy[index]];
    patch({ steps: copy });
  };

  const removeStep = (index: number) => {
    patch({ steps: values.steps.filter((_, idx) => idx !== index) });
  };

  const toBinding = (p: RunProfile) => p as unknown as runprofile.RunProfile;

  const extractBackendErrors = (result: runprofile.ValidationResult) => {
    const errs: Record<string, string> = {};
    const other: string[] = [];
    for (const e of result.errors ?? []) {
      if (e.field === 'name' || e.field === 'command' || e.field === 'steps') {
        errs[e.field] = e.message;
      } else {
        other.push(e.message);
      }
    }
    const formErr =
      other.length > 0
        ? other.join('; ')
        : Object.keys(errs).length === 0
          ? 'Could not save profile.'
          : null;
    return { errs, formErr };
  };

  const moveProfile = async (original: RunProfile, draft: RunProfile) => {
    const { workspaceEpoch, openRunProfileForm } = useIDEStore.getState();
    const pending = {
      mode: 'edit' as const,
      profile: original,
      move: { status: 'pending' as const, draft },
    };
    openRunProfileForm(pending);
    const stillEditing = () => {
      const current = useIDEStore.getState();
      return current.workspaceEpoch === workspaceEpoch && current.runProfileForm === pending;
    };
    const report = (status: 'failed' | 'incomplete', message: string) => {
      openRunProfileForm({ mode: 'edit', profile: original, move: { status, draft, message } });
    };
    try {
      const result = await MoveRunProfile(workspaceEpoch, toBinding(original), toBinding(draft));
      if (!stillEditing()) return;
      if (result.incomplete) {
        report('incomplete', result.incomplete);
      } else if (result.validation.valid) {
        close();
      } else {
        const errors = result.validation.errors?.map((e) => e.message).join(' ');
        report('failed', errors || `Could not move ${original.name}.`);
      }
    } catch (err) {
      if (stillEditing()) report('failed', err instanceof Error ? err.message : String(err));
    }
  };

  const onSave = async () => {
    if (!canSave || snapshotChanged()) return;
    setFormError(null);
    setFieldErrors({});

    const profile = buildProfileFromForm({ ...values, steps: stepIds }, state);
    if (
      isUserProfile &&
      profile.id === state.profile.id &&
      // After a refused move, even switching back must compare the
      // original against any newer version picked up by Reload.
      (move?.status === 'failed' ||
        (state.profile.workspaceId ?? '') !== (profile.workspaceId ?? ''))
    ) {
      await moveProfile(state.profile, profile);
      return;
    }

    // Back can dismiss this form before the write settles. A later edit,
    // even one of the very same profile, owns its own unsaved draft. Persist
    // pending ownership on FormState so panel remounts cannot break close() or
    // re-enable duplicate submits.
    const store = useIDEStore.getState();
    const ownsStore = store.runProfileForm === state;
    const pending = {
      ...state,
      draft: { ...values, steps: stepIds },
      request: { status: 'pending' as const, kind: 'save' as const },
    };
    if (ownsStore) store.openRunProfileForm(pending);
    const submitted = ownsStore ? pending : store.runProfileForm;
    setSaving(true);
    try {
      const result = await SaveRunProfile(toBinding(profile));
      if (result.valid) {
        if (useIDEStore.getState().runProfileForm === submitted) close();
        return;
      }
      const { errs, formErr } = extractBackendErrors(result);
      setFieldErrors(errs);
      if (formErr) setFormError(formErr);
      if (ownsStore && useIDEStore.getState().runProfileForm === submitted) {
        useIDEStore.getState().openRunProfileForm({
          ...pending,
          request: {
            status: 'failed',
            message: formErr ?? undefined,
            fieldErrors: Object.keys(errs).length > 0 ? errs : undefined,
          },
        });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setFormError(message);
      if (ownsStore && useIDEStore.getState().runProfileForm === submitted) {
        useIDEStore.getState().openRunProfileForm({
          ...pending,
          request: { status: 'failed', message },
        });
      }
    } finally {
      setSaving(false);
    }
  };

  const onDelete = async () => {
    if (state.mode !== 'edit' || saving || blocked || snapshotChanged()) return;
    const store = useIDEStore.getState();
    const ownsStore = store.runProfileForm === state;
    const pending = {
      ...state,
      draft: { ...values, steps: stepIds },
      request: { status: 'pending' as const, kind: 'delete' as const },
    };
    if (ownsStore) store.openRunProfileForm(pending);
    const submitted = ownsStore ? pending : store.runProfileForm;
    setSaving(true);
    setFormError(null);
    try {
      await DeleteRunProfile(state.profile.id);
      if (useIDEStore.getState().runProfileForm === submitted) close();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setFormError(message);
      setSaving(false);
      swapDeleteRow(false);
      if (ownsStore && useIDEStore.getState().runProfileForm === submitted) {
        useIDEStore.getState().openRunProfileForm({
          ...pending,
          request: { status: 'failed', message },
        });
      }
    }
  };

  // The saved copies must be reconciled on disk. A stale form must not
  // offer to save again or delete whichever copy survives Reload.
  if (incompleteMove) {
    return (
      <div className={styles.form}>
        <div className={styles.header}>
          <button
            ref={recovery}
            type="button"
            className={styles.cancel}
            aria-describedby={incompleteMoveId}
            onClick={close}
          >
            Back to profiles
          </button>
        </div>
        <div className={styles.body}>
          {/* The panel's persistent status region announces this move.
              Keep the detailed cause readable without a second alert. */}
          <div id={incompleteMoveId} className={styles.formError}>
            {incompleteMove}
          </div>
        </div>
      </div>
    );
  }

  const multiWorkspace = workspaces.length > 1;
  const variantCount = state.mode === 'edit' ? (state.profile.envVariants?.length ?? 0) : 0;
  const mismatchWarning = !isPipeline
    ? commandWorkspaceMismatch(
        values.command,
        workspaces.find((w) => w.id === values.workspaceId)
      )
    : null;

  return (
    <div className={styles.form}>
      <div className={styles.header}>
        <button
          type="button"
          className={styles.back}
          disabled={moving}
          onClick={close}
          aria-label="Back to profiles"
        >
          <ChevronLeftIcon aria-hidden="true" />
        </button>
        <span className={styles.title}>{title}</span>
        <button
          ref={cancelButton}
          type="button"
          className={styles.cancel}
          disabled={moving}
          onClick={close}
        >
          Cancel
        </button>
        <button
          type="button"
          className={styles.save}
          onClick={onSave}
          disabled={!formComplete || blocked}
          aria-disabled={saving || blocked}
          aria-label={saving ? 'Saving' : saveLabel}
        >
          {saving ? 'Saving…' : saveLabel}
        </button>
      </div>

      <div className={styles.body}>
        <div aria-live="polite" aria-atomic="true">
          {stale && !saving && (
            <div className={styles.warning}>
              {current
                ? 'This profile changed. Copy any edits you want to keep before discarding your draft.'
                : 'This profile is unavailable in its original workspace. Copy any edits you want to keep before cancelling.'}
            </div>
          )}
        </div>
        {stale && !saving && current && (
          <button
            ref={discardButton}
            type="button"
            className={styles.cancel}
            disabled={reloading || paused}
            onClick={loadSaved}
          >
            Discard draft and load saved profile
          </button>
        )}
        {!stale && errorMessage && (
          <div className={styles.formError} role="alert">
            {errorMessage}
          </div>
        )}

        <fieldset className={styles.fields} disabled={moving}>
          {!customizing && (
            <div className={styles.group}>
              <span className={styles.label}>Profile type</span>
              <div className={styles.kindToggle} role="group" aria-label="Profile type">
                <button
                  type="button"
                  className={styles.kindBtn}
                  aria-pressed={!isPipeline}
                  onClick={() => patch({ type: 'single' })}
                >
                  Single
                </button>
                <button
                  type="button"
                  className={styles.kindBtn}
                  aria-pressed={isPipeline}
                  onClick={() => patch({ type: 'compound' })}
                >
                  Pipeline
                </button>
              </div>
            </div>
          )}

          {!isEdit && !isPipeline && (
            <label className={styles.group}>
              <span className={styles.label}>Start from</span>
              <select
                className={`${styles.input} ${styles.select}`}
                defaultValue=""
                onChange={(e) => onPickStartFrom(e.target.value)}
                aria-label="Start from detected command"
              >
                <option value="" disabled>
                  Choose a detected command…
                </option>
                {detectedOptions.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} — {p.command}
                  </option>
                ))}
                <option value={OTHER}>Other — enter manually…</option>
              </select>
            </label>
          )}

          {(!isEdit || isUserProfile) && multiWorkspace && (
            <label className={styles.group}>
              <span className={styles.label}>Workspace</span>
              <select
                className={`${styles.input} ${styles.select}`}
                value={values.workspaceId}
                onChange={(e) => {
                  setWorkspaceTouched(true);
                  patch({ workspaceId: e.target.value });
                }}
                aria-label="Workspace"
              >
                {workspaces.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.name}
                  </option>
                ))}
              </select>
            </label>
          )}

          {/* Always mounted so VoiceOver announces toolchain warnings as changes. */}
          <div role="status">
            {saveAsNew && (
              <div className={styles.warning}>
                Changing type creates a new profile. The original profile and its runs stay
                unchanged.
              </div>
            )}
            {mismatchWarning && <div className={styles.warning}>{mismatchWarning}</div>}
            {stepWarning && <div className={styles.warning}>{stepWarning}</div>}
          </div>

          <label className={styles.group}>
            <span className={`${styles.label} ${styles.required}`}>Name</span>
            <input
              className={styles.input}
              ref={nameInput}
              value={values.name}
              placeholder={isPipeline ? 'e.g. Pre-Push Check' : undefined}
              onChange={(e) => patch({ name: e.target.value })}
              aria-label="Name"
            />
            {fieldErrors.name && <span className={styles.fieldError}>{fieldErrors.name}</span>}
          </label>

          {isPipeline ? (
            <div className={styles.group}>
              <span className={`${styles.label} ${styles.required}`}>Pipeline steps</span>
              <div className={styles.pipeSteps}>
                {stepIds.length === 0 ? (
                  <div className={styles.pipeEmpty}>Add steps below to run in sequence.</div>
                ) : (
                  values.steps.map(({ id: sid, key }, idx) => {
                    const sp = singleProfiles.get(sid);
                    return (
                      <div key={key} className={styles.pipeStepItem}>
                        <span className={styles.pipeIdx}>{idx + 1}.</span>
                        <span className={styles.pipeStepName}>{sp ? sp.name : sid}</span>
                        <span className={styles.pipeStepCtrls}>
                          <button
                            type="button"
                            className={styles.stepCtrlBtn}
                            data-move-step
                            onClick={(e) => moveStep(idx, -1, e.currentTarget)}
                            disabled={idx === 0}
                            aria-label={`Move step ${idx + 1} up`}
                          >
                            <ChevronUpIcon aria-hidden="true" />
                          </button>
                          <button
                            type="button"
                            className={styles.stepCtrlBtn}
                            data-move-step
                            onClick={(e) => moveStep(idx, 1, e.currentTarget)}
                            disabled={idx === stepIds.length - 1}
                            aria-label={`Move step ${idx + 1} down`}
                          >
                            <ChevronDownIcon aria-hidden="true" />
                          </button>
                          <button
                            type="button"
                            className={styles.stepCtrlBtn}
                            onClick={() => removeStep(idx)}
                            aria-label={`Remove step ${idx + 1}`}
                          >
                            <XIcon aria-hidden="true" />
                          </button>
                        </span>
                      </div>
                    );
                  })
                )}
              </div>
              {availableSteps.length > 0 && (
                <select
                  className={`${styles.input} ${styles.select}`}
                  value=""
                  onChange={(e) => addStep(e.target.value)}
                  aria-label="Add pipeline step"
                >
                  <option value="">+ Add step from workspace profiles…</option>
                  {availableSteps.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                      {p.workspaceName ? ` (${p.workspaceName})` : ''}
                    </option>
                  ))}
                </select>
              )}
              {!stepWarning && fieldErrors.steps && (
                <span className={styles.fieldError}>{fieldErrors.steps}</span>
              )}
            </div>
          ) : (
            <>
              <label className={styles.group}>
                <span className={`${styles.label} ${styles.required}`}>Command</span>
                <input
                  className={`${styles.input} ${styles.mono}`}
                  value={values.command}
                  {...IDENTIFIER_INPUT_PROPS}
                  onChange={(e) => onCommandChange(e.target.value)}
                  aria-label="Command"
                />
                {fieldErrors.command && (
                  <span className={styles.fieldError}>{fieldErrors.command}</span>
                )}
              </label>

              <div className={styles.group}>
                <span className={styles.label}>Working directory</span>
                <div className={styles.dirRow}>
                  <input
                    className={`${styles.input} ${styles.mono}`}
                    value={values.workingDir}
                    {...IDENTIFIER_INPUT_PROPS}
                    placeholder="workspace folder"
                    onChange={(e) => patch({ workingDir: e.target.value })}
                    aria-label="Working directory"
                  />
                  <button
                    type="button"
                    className={styles.browse}
                    onClick={onBrowse}
                    aria-label="Browse"
                  >
                    Browse…
                  </button>
                </div>
                {dirError && <span className={styles.fieldError}>{dirError}</span>}
              </div>

              <div className={styles.group}>
                <span className={styles.label}>Environment variables</span>
                {values.envRows.map((row, i) => (
                  <div className={styles.envRow} key={i}>
                    <input
                      className={`${styles.input} ${styles.mono}`}
                      value={row.key}
                      {...IDENTIFIER_INPUT_PROPS}
                      placeholder="KEY"
                      aria-label={`Env key ${i + 1}`}
                      onChange={(e) => updateEnvRow(i, { ...row, key: e.target.value })}
                    />
                    <span className={styles.eq}>=</span>
                    <input
                      className={`${styles.input} ${styles.mono}`}
                      value={row.value}
                      {...IDENTIFIER_INPUT_PROPS}
                      placeholder="value"
                      aria-label={`Env value ${i + 1}`}
                      onChange={(e) => updateEnvRow(i, { ...row, value: e.target.value })}
                    />
                    <button
                      type="button"
                      className={styles.removeRow}
                      onClick={() => removeEnvRow(i)}
                      aria-label={`Remove env row ${i + 1}`}
                    >
                      <XIcon aria-hidden="true" />
                    </button>
                  </div>
                ))}
                {dupKeys.length > 0 && (
                  <span className={styles.fieldError}>Duplicate env key: {dupKeys.join(', ')}</span>
                )}
                <button type="button" className={styles.addRow} onClick={addEnvRow}>
                  <PlusIcon aria-hidden="true" />
                  <span>Add variable</span>
                </button>
              </div>

              <div className={styles.group}>
                <span className={styles.label}>Env file</span>
                <input
                  className={`${styles.input} ${styles.mono}`}
                  value={values.envFile}
                  {...IDENTIFIER_INPUT_PROPS}
                  placeholder=".env.local"
                  onChange={(e) => patch({ envFile: e.target.value })}
                  aria-label="Env file"
                />
                <span className={styles.hint}>Relative to the working directory.</span>
              </div>
            </>
          )}

          {values.tags.length > 0 && (
            <div className={styles.group}>
              <span className={styles.label}>Tags</span>
              <div className={styles.tags}>
                {ALL_TAGS.filter((t) => values.tags.includes(t)).map((t) => (
                  <span key={t} className={styles.tag}>
                    {t}
                  </span>
                ))}
              </div>
            </div>
          )}
        </fieldset>
      </div>

      {!saveAsNew && (isUserProfile || variantCount > 0) && (
        <div className={styles.deleteRow} ref={deleteRow}>
          {/* ID-only deletion needs a fresh edit after a move refusal. */}
          {isUserProfile &&
            !move &&
            !blocked &&
            (confirmingDelete ? (
              <>
                <button
                  ref={registerPrimaryDeleteButton}
                  type="button"
                  className={styles.deleteConfirm}
                  onClick={onDelete}
                  aria-disabled={saving}
                  aria-label="Confirm delete"
                >
                  Confirm delete
                </button>
                <button
                  ref={registerDeleteControl}
                  type="button"
                  className={styles.cancel}
                  onClick={() => swapDeleteRow(false)}
                >
                  Cancel
                </button>
              </>
            ) : (
              <button
                ref={registerPrimaryDeleteButton}
                type="button"
                className={styles.delete}
                onClick={() => swapDeleteRow(true)}
                aria-disabled={saving}
                aria-label="Delete profile"
              >
                Delete profile
              </button>
            ))}
          {variantCount > 0 && (
            <span className={styles.variantNote}>{variantCount} variants preserved</span>
          )}
        </div>
      )}
    </div>
  );
}
