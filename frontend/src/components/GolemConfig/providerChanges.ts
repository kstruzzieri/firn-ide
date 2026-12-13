import type { APIFormat, ProviderProjection } from '../../types/golem';
import type { Change } from '../../types/golemConfig';

export interface ProviderFields {
  name: string;
  endpoint: string;
  apiFormat: APIFormat;
  keyValue: string;
  clearKey: boolean;
  listAfterApply?: boolean;
}

export interface StagedProviderChanges {
  changes: Change[];
  /** Stable identities this editor owns and is NOT staging, so a change the
   * user has just reverted leaves the draft instead of lingering. */
  drop: string[];
}

/**
 * The changes these fields mean, against the APPLIED provider.
 *
 * An update carries only the members the user actually changed: the projection
 * shows the normalized endpoint, and re-sending it would overwrite a different
 * authored spelling — and every provider member the transport does not model
 * (§4.3b). Provider and key are separate identities, so an add and its key are
 * one ordered sequence rather than one change (§5.2 mutation order).
 */
export function providerChanges(
  applied: ProviderProjection | null,
  fields: ProviderFields,
  stagedKey?: Change,
  /** The endpoint a staged key was typed for: the endpoint already in the draft. */
  keyEndpoint?: string
): StagedProviderChanges {
  const name = applied?.name ?? fields.name;
  const changes: Change[] = [];
  const drop: string[] = [];

  if (applied === null) {
    changes.push({
      kind: 'provider-add',
      name,
      endpoint: fields.endpoint,
      apiFormat: fields.apiFormat,
      ...(fields.listAfterApply ? { listAfterApply: true as const } : {}),
    });
  } else {
    const patch: { endpoint?: string; apiFormat?: APIFormat } = {};
    if (fields.endpoint !== applied.endpoint) patch.endpoint = fields.endpoint;
    if (fields.apiFormat !== applied.apiFormat) patch.apiFormat = fields.apiFormat;
    if (Object.keys(patch).length > 0) changes.push({ kind: 'provider-update', name, ...patch });
    else drop.push(`provider:${name}`);
  }

  const endpointChanged = applied !== null && fields.endpoint !== applied.endpoint;
  if (fields.keyValue !== '') changes.push({ kind: 'provider-key-set', name });
  else if (fields.clearKey) changes.push({ kind: 'provider-key-clear', name });
  // A staged key belongs to the endpoint it was typed for: an endpoint edit
  // drops it (and its vault value), or Apply would store it for another host.
  else if (
    stagedKey?.kind === 'provider-key-set' &&
    keyEndpoint !== undefined &&
    fields.endpoint !== keyEndpoint
  )
    drop.push(`provider-key:${name}`);
  // An empty password field cannot mean "revert my key": it is empty after
  // every successful stage, so dropping the identity here would silently
  // delete both the staged key-set and its vault value on the next stage from
  // this editor. An unchecked Clear box, by contrast, IS the revert.
  // A staged provider-key-migrate survives format-only edits, but is dropped
  // when the endpoint changes so a migration never targets a different host.
  else if (
    applied !== null &&
    stagedKey?.kind !== 'provider-key-set' &&
    !(stagedKey?.kind === 'provider-key-migrate' && !endpointChanged)
  )
    drop.push(`provider-key:${name}`);

  return { changes, drop };
}
