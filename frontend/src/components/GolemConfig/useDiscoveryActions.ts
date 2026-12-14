import { useEffect, useEffectEvent, useMemo, useState } from 'react';
import {
  AddGolemNamedModel,
  CancelGolemModelCheck,
  GetGolemSettings,
  PlanGolemModelCheck,
  ReadGolemListingPage,
  RunGolemModelCheck,
} from '../../wails/bindings';
import {
  CAPABILITY_NAMES,
  parseSettingsProjection,
  readListedModels,
  type ModelChoice,
  type ModelProjection,
  type SettingsProjection,
} from '../../types/golem';
import {
  parseCancelSettingsApplyResult,
  parseReadGolemListingPageResult,
  TYPE_DERIVED_CAPABILITIES,
} from '../../types/golemConfig';
import { readCheckPlan, readCheckRun, readNamedResult } from './modelCheckWire';
import type { CheckRunResult, ModelDiscovery, NamedFailure, RetryCheck } from './modelDiscovery';
import { maskProviderEvidence } from './listingResults';
import { selectorKey } from './modelRows';

type Options = {
  source: SettingsProjection | null;
  open: boolean;
  busy: boolean;
  checking: boolean;
  pending: ReadonlySet<string>;
  capture: () => () => boolean;
  begin: () => boolean;
  finish: () => void;
  register: (work: Promise<unknown>) => void;
  publish: (projection: SettingsProjection) => void;
  recover: (providers: ReadonlySet<string>, message: string) => Promise<void>;
  notice: (message: string) => void;
  announce: ModelDiscovery['announce'];
};

// A roleless card stays out of the settings document and carries no
// assertion. The existing route planner supplies its real role on Apply.
function card(provider: string, modelName: string, info?: ModelChoice): ModelProjection {
  const capabilityFacts: ModelProjection['capabilityFacts'] = info?.capabilityFacts ?? {
    caps: [],
    knownCaps: [],
    evidence: CAPABILITY_NAMES.map((capability) => ({
      capability,
      source: 'none' as const,
      state: 'unknown' as const,
    })),
  };
  const type =
    capabilityFacts.caps.includes('embed') && !capabilityFacts.caps.includes('chat')
      ? 'embedding'
      : 'dense';
  const derived = TYPE_DERIVED_CAPABILITIES[type];
  return {
    provider,
    modelName,
    role: '',
    type,
    capabilityFacts,
    effectiveCapabilities: [...derived],
    exposedCapabilities: [...derived],
    thinkMode: '',
    routedUseCases: [],
    hasThinkTags: false,
    hasSlots: false,
    hasPrice: false,
    hasQualityCtxCeiling: false,
    removable: false,
    ...(info?.access ? { access: info.access } : {}),
  };
}

function inline(source: SettingsProjection) {
  return source.providers.flatMap((row) =>
    [row.listing, row.named].flatMap(
      (page) => page?.models.map((name, i) => card(row.name, name, page.choices?.[i])) ?? []
    )
  );
}

const more = (source: SettingsProjection) =>
  source.providers.some((p) => p.listing?.next || p.named?.next);

// The server consumes a cursor once. Share each projection's promise even
// through Strict Mode, picker reopen or two simultaneous editor mounts.
async function continuations(source: SettingsProjection) {
  const cards: ModelProjection[] = [];
  if (!source.revision) throw new Error();
  for (const row of source.providers) {
    for (const page of [row.listing, row.named]) {
      if (!page?.next) continue;
      const seen = new Set(page.models);
      const used = new Set<string>();
      let cursor: string | undefined = page.next;
      while (cursor) {
        if (used.has(cursor)) throw new Error();
        used.add(cursor);
        const result = parseReadGolemListingPageResult(
          await ReadGolemListingPage({ revision: source.revision, provider: row.name, cursor })
        );
        if (result.status !== 'ok') throw new Error();
        for (const [i, name] of result.models.entries()) {
          if (seen.has(name)) throw new Error();
          seen.add(name);
          cards.push(card(row.name, name, result.choices?.[i]));
        }
        cursor = result.next;
        const remaining = page.total - page.truncated - seen.size;
        if (remaining < 0 || !!cursor !== remaining > 0) throw new Error();
      }
    }
  }
  return cards;
}

function cancel(token: string) {
  return CancelGolemModelCheck(token)
    .then((value) => parseCancelSettingsApplyResult(value).status === 'cancelled')
    .catch(() => false);
}

export function useDiscoveryActions(opts: Options): ModelDiscovery | null {
  const { source, pending, open } = opts;
  const [pages] = useState(() => new WeakMap<SettingsProjection, Promise<ModelProjection[]>>());
  const [view, setView] = useState<{
    source: SettingsProjection | null;
    epoch: number;
    extra?: ModelProjection[];
    retryCheck?: RetryCheck;
  }>({ source, epoch: 0 });
  if (view.source !== source) setView({ source, epoch: view.epoch + 1 });
  const [retry] = useState(() => new WeakSet<SettingsProjection>());
  const choices = useMemo(() => {
    if (!source) return [];
    const authored = new Set(source.models.map(selectorKey));
    return [...inline(source), ...(view.extra ?? [])].filter((m) => {
      const key = selectorKey(m);
      if (pending.has(m.provider) || authored.has(key)) return false;
      authored.add(key);
      return true;
    });
  }, [source, view.extra, pending]);
  const load = (p: SettingsProjection) => {
    let result = pages.get(p);
    if (!result) {
      result = continuations(p);
      pages.set(p, result);
    }
    return result;
  };
  const readPages = useEffectEvent(async (p: SettingsProjection, signal: AbortSignal) => {
    const current = opts.capture();
    try {
      const extra = await load(p);
      if (!signal.aborted && current())
        setView((prev) => (prev.source === p ? { ...prev, extra } : prev));
    } catch {
      if (signal.aborted || !current()) return;
      // A conflicting cursor invalidates the entire derived view. One offline
      // reread is enough. Never retry an expired cursor or refresh a provider.
      try {
        if (retry.has(p)) throw new Error();
        const next = parseSettingsProjection(await GetGolemSettings());
        if (signal.aborted || !current()) return;
        if (next.revision !== p.revision) throw new Error();
        retry.add(next);
        opts.publish(next);
      } catch {
        if (signal.aborted || !current()) return;
        const affected = new Set(
          p.providers.filter((row) => row.listing?.next || row.named?.next).map((row) => row.name)
        );
        opts.publish(maskProviderEvidence(p, affected));
        opts.notice('Could not load all models. Reload settings to try again.');
      }
    }
  });
  const loading = !!source && more(source) && !view.extra;
  useEffect(() => {
    if (!open || !source || !loading || opts.busy) return;
    const ctrl = new AbortController();
    void readPages(source, ctrl.signal);
    return () => ctrl.abort();
  }, [source, open, loading, opts.busy]);
  if (!source?.revision || source.readOnly || !source.editable || source.state !== 'ready')
    return null;
  const revision = source.revision;

  const update = async (
    next: SettingsProjection,
    current: () => boolean,
    reset?: RetryCheck | true
  ) => {
    if (next.revision !== revision) throw new Error();
    const extra = more(next) ? await load(next) : [];
    if (!current()) return false;
    // A stale plan can be the first sign of an OS key rotation. Retire
    // both editors' state. Only the originating editor can ask again,
    // and only for a selector still visible on the new binding.
    const retryCheck =
      reset &&
      reset !== true &&
      [...next.models, ...inline(next), ...extra].some((m) => selectorKey(m) === reset.selector)
        ? reset
        : undefined;
    setView({ source: next, extra, epoch: view.epoch + (reset ? 1 : 0), retryCheck });
    if (reset && !retryCheck) opts.notice('The model list changed. Select a model again.');
    opts.publish(next);
    return true;
  };

  function write<T>(work: (current: () => boolean) => Promise<T>, unavailable: T) {
    if (opts.busy || !opts.begin()) return Promise.resolve(unavailable);
    const current = opts.capture();
    const task = work(current).finally(opts.finish);
    opts.register(task);
    return task;
  }
  return {
    choices,
    pending,
    loading,
    busy: opts.busy,
    checking: opts.checking,
    epoch: view.epoch,
    retryCheck: view.retryCheck,
    announce: opts.announce,
    cancel,
    async plan(req) {
      if (pending.has(req.provider) || opts.busy) return { status: 'busy' };
      const current = opts.capture();
      try {
        const task = PlanGolemModelCheck({ ...req, revision });
        if (req.challengeToken) opts.register(task);
        const result = readCheckPlan(await task);
        if (!current()) {
          if (result.status === 'ready') cancel(result.plan.token);
          if (result.status === 'consent_required') cancel(result.token);
          return { status: 'unavailable' };
        }
        if (result.status === 'fresh' || result.status === 'listing_required') {
          const next = parseSettingsProjection(await GetGolemSettings());
          if (current())
            await update(next, current, result.status === 'listing_required' ? true : undefined);
        }
        return result;
      } catch {
        return { status: 'unavailable' };
      }
    },
    run(token, retryCheck) {
      return write<CheckRunResult>(
        async (current) => {
          try {
            const result = readCheckRun(await RunGolemModelCheck(token));
            if (!current()) return { status: 'cancelled' };
            if (result.projection) {
              if (!(await update(result.projection, current))) return { status: 'cancelled' };
            } else if (result.status === 'plan_stale' || result.status === 'cancelled') {
              const next = parseSettingsProjection(await GetGolemSettings());
              if (
                !current() ||
                !(await update(
                  next,
                  current,
                  result.status === 'plan_stale' ? retryCheck : undefined
                ))
              )
                return { status: 'cancelled' };
            }
            return result;
          } catch {
            if (current())
              await opts.recover(
                new Set(source.providers.map((p) => p.name)),
                'Could not confirm the check result. No model was applied. Review the saved evidence before trying again.'
              );
            return { status: 'failed', code: 'no_result' };
          }
        },
        { status: 'busy' }
      );
    },
    addName(provider, model) {
      if (pending.has(provider) || !readListedModels([model])) return Promise.resolve('invalid');
      return write<'completed' | NamedFailure>(async (current) => {
        try {
          const next = readNamedResult(await AddGolemNamedModel({ provider, model, revision }));
          if (typeof next === 'string') return next;
          return current() && (await update(next, current)) ? 'completed' : 'conflict';
        } catch {
          if (current())
            await opts.recover(
              new Set([provider]),
              'Could not confirm the named model. Review the list before trying again.'
            );
          return 'no_result';
        }
      }, 'busy');
    },
  };
}
