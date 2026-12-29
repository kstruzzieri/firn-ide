import type { ProfileTag, ProfileType, RunProfile } from '../types/runProfile';

export interface EnvRow {
  key: string;
  value: string;
}

export interface RunProfileFormValues {
  type?: ProfileType;
  name: string;
  command: string;
  workingDir: string;
  envRows: EnvRow[];
  envFile: string;
  tags: ProfileTag[];
  workspaceId: string;
  steps?: string[];
}

export type PendingFormRequest =
  | { status: 'pending'; kind: 'save' | 'delete' }
  | { status: 'failed'; message?: string; fieldErrors?: Record<string, string> };

export type FormState =
  | null
  | {
      mode: 'create';
      workspaceId?: string;
      // Keep raw fields across panel remounts while a save is in flight.
      draft?: RunProfileFormValues;
      request?: PendingFormRequest;
    }
  | {
      mode: 'edit';
      profile: RunProfile;
      // Keep raw fields (including incomplete env rows) across panel remounts.
      draft?: RunProfileFormValues;
      // The panel can unmount mid-request. Keep pending save/delete state and
      // outcomes with the open form so remounts preserve completion ownership.
      request?: PendingFormRequest;
      // The panel can unmount mid-request. Keep the draft and its outcome
      // with the open edit so a remount cannot restore stale Save/Delete.
      move?: { draft: RunProfile } & (
        | { status: 'pending' }
        | { status: 'failed' | 'incomplete'; message: string }
      );
    };

export function formValuesEqual(a: RunProfileFormValues, b: RunProfileFormValues): boolean {
  const aSteps = a.steps ?? [];
  const bSteps = b.steps ?? [];
  return (
    (a.type ?? 'single') === (b.type ?? 'single') &&
    a.name === b.name &&
    a.command === b.command &&
    a.workingDir === b.workingDir &&
    a.envFile === b.envFile &&
    a.workspaceId === b.workspaceId &&
    a.tags.length === b.tags.length &&
    a.tags.every((t, i) => t === b.tags[i]) &&
    aSteps.length === bSteps.length &&
    aSteps.every((s, i) => s === bSteps[i]) &&
    a.envRows.length === b.envRows.length &&
    a.envRows.every((r, i) => r.key === b.envRows[i]?.key && r.value === b.envRows[i]?.value)
  );
}

// Match the original owner, never the draft's proposed move destination.
export function findEditedProfile(profiles: RunProfile[], original: RunProfile) {
  return profiles.find(
    (p) =>
      p.id === original.id &&
      p.workspaceId === original.workspaceId &&
      p.workspaceRelDir === original.workspaceRelDir &&
      p.source === original.source
  );
}

// Compare the normalized snapshot, including fields the editor cannot display.
// Ignore UI-only pin availability and object key order, but keep step and variant order.
export function sameProfileVersion(a: RunProfile, b: RunProfile | undefined): boolean {
  if (!b) return false;
  if (a === b) return true;
  const version = (profile: RunProfile) =>
    JSON.stringify({ ...profile, canUnpin: undefined }, (_, value) =>
      value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(
            Object.keys(value)
              .sort()
              .map((key) => [key, value[key]])
          )
        : value
    );
  return version(a) === version(b);
}

/** Seed a descriptive name: "<Workspace> — <command>", or the bare name for
 *  repo-root / workspace-less profiles. */
export function seedName(profile: RunProfile): string {
  const ws = profile.workspaceName?.trim();
  if (!ws || !profile.workspaceRelDir) {
    return profile.name;
  }
  return `${ws} — ${profile.name}`;
}

/** Build the env map: trim keys, skip fully-empty and empty-key rows. */
export function envRowsToMap(rows: EnvRow[]): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const row of rows) {
    const key = row.key.trim();
    if (key === '') continue; // empty key (incl. fully-empty rows) is unusable
    out[key] = row.value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function mapToEnvRows(env: Record<string, string> | undefined): EnvRow[] {
  if (!env) return [];
  return Object.entries(env).map(([key, value]) => ({ key, value }));
}

/** Non-empty keys (after trim) that appear more than once. */
export function duplicateEnvKeys(rows: EnvRow[]): string[] {
  const seen = new Set<string>();
  const dups = new Set<string>();
  for (const row of rows) {
    const key = row.key.trim();
    if (key === '') continue;
    if (seen.has(key)) dups.add(key);
    else seen.add(key);
  }
  return [...dups];
}

function normPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+$/, '');
}

/** Relativize an absolute picked dir against the repo root.
 *  ponytail: POSIX/Windows separator-normalized prefix match; no symlink resolution. */
export function relativizeWorkingDir(
  absPicked: string,
  repoRoot: string
): { ok: true; relDir: string } | { ok: false } {
  const root = normPath(repoRoot);
  const picked = normPath(absPicked);
  if (picked === root) return { ok: true, relDir: '' };
  const prefix = root + '/';
  if (picked.startsWith(prefix)) return { ok: true, relDir: picked.slice(prefix.length) };
  return { ok: false };
}

function defaultGenId(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (c?.randomUUID) return c.randomUUID();
  // Fallback for environments without crypto.randomUUID.
  return 'user-' + Math.random().toString(36).slice(2) + Date.now().toString(36);
}

/** Only same-type edits can reuse an ID. Live runs and retained output
 *  rely on that ID to distinguish commands from pipelines. */
export function buildProfileFromForm(
  values: RunProfileFormValues,
  base: { mode: 'create'; workspaceId?: string } | { mode: 'edit'; profile: RunProfile },
  genId: () => string = defaultGenId
): RunProfile {
  const original = base.mode === 'edit' ? base.profile : undefined;
  const profileType = values.type ?? original?.type ?? 'single';
  const carried = original?.type === profileType ? original : undefined;
  const baseFields = {
    id: carried?.id ?? genId(),
    name: values.name.trim(),
    type: profileType,
    source: 'user' as const,
    tags: values.tags.length > 0 ? [...values.tags] : undefined,
    workspaceId: values.workspaceId,
    order: carried?.order,
    workspaceName: carried?.workspaceName,
    workspaceRelDir: carried?.workspaceRelDir,
  };

  if (profileType === 'compound') {
    const steps = (values.steps ?? []).filter((s) => s.trim() !== '');
    // The pipeline editor doesn't expose the command or environment settings.
    // Keep them on same-type edits without copying hidden inputs into a new pipeline.
    return {
      ...carried,
      ...baseFields,
      steps,
    };
  }

  const workingDir = values.workingDir.trim();
  const envFile = values.envFile.trim();
  return {
    ...baseFields,
    command: values.command.trim(),
    workingDir: workingDir || undefined,
    env: envRowsToMap(values.envRows),
    envFile: envFile || undefined,
    envVariants: carried?.envVariants,
    activeVariant: carried?.activeVariant,
  };
}
