import {
  LISTING_FAILURE_REASONS,
  type ProviderProjection,
  type SettingsProjection,
} from '../../types/golem';
import type { ListingOutcome } from '../../types/golemConfig';

const countLabel = (total: number) => `${total} model${total === 1 ? '' : 's'}`;

function localDay(date: Date): string {
  const padded = (value: number) => String(value).padStart(2, '0');
  return `${String(date.getFullYear()).padStart(4, '0')}-${padded(date.getMonth() + 1)}-${padded(date.getDate())}`;
}

function snapshotDay(provider: ProviderProjection): string | undefined {
  const stamp = provider.listing?.listedAt;
  if (stamp === undefined) return undefined;
  const date = new Date(stamp);
  return Number.isNaN(date.valueOf()) ? undefined : localDay(date);
}

function previousList(provider: ProviderProjection): string {
  if (!provider.listing)
    return provider.credentialSource === 'none'
      ? 'No previous list.'
      : 'No previous list for this key.';
  const date = snapshotDay(provider);
  return date
    ? `Showing the list from ${date}.`
    : 'Showing the previous list. Listing date unavailable.';
}

// Local display state only. A masked observation says nothing about
// whether this account ever listed models. A fresh projection replaces it.
type DisplayProvider = ProviderProjection & { listingUnconfirmed?: boolean };

/** Calendar text and accessibility text describe exactly the same observation. */
export function listingSummary(provider: DisplayProvider): { text: string; today?: string } {
  if (provider.listingUnconfirmed) return { text: 'Could not confirm the model list.' };
  const { listing, listingFailure, credentialSource } = provider;
  if (listingFailure === 'listing_unsupported') {
    const reason = LISTING_FAILURE_REASONS[listingFailure];
    return { text: listing ? `${reason} ${previousList(provider)}` : reason };
  }
  if (listingFailure) {
    return {
      text: `Could not list models: ${LISTING_FAILURE_REASONS[listingFailure]}. ${previousList(provider)}`,
    };
  }
  if (!listing)
    return {
      text: credentialSource === 'none' ? 'Not listed yet' : 'Not listed with this key yet',
    };
  const counted = `${countLabel(listing.total)} listed`;
  const day = snapshotDay(provider);
  if (!day) return { text: `${counted}. Listing date unavailable` };
  return day === localDay(new Date())
    ? { text: `${counted} today`, today: day }
    : { text: `${counted} on ${day}` };
}

// Refresh rereads every credential. Retire queued messages for other rows
// whose advertised state no longer matches, including same-revision rotations.
// Repeated clicks on the selected row each still get their own announcement.
export function changedListingRows(
  before: SettingsProjection,
  after: SettingsProjection,
  selected: string
) {
  const current = new Map(after.providers.map((row) => [row.name, row]));
  const changed = new Set<string>();
  for (const row of before.providers) {
    if (row.name === selected) continue;
    const next = current.get(row.name);
    if (
      !next ||
      row.credentialState !== next.credentialState ||
      row.credentialSource !== next.credentialSource ||
      row.listingState !== next.listingState ||
      row.listingFailure !== next.listingFailure ||
      row.listing?.listedAt !== next.listing?.listedAt ||
      row.listing?.total !== next.listing?.total ||
      row.listing?.models.join('\0') !== next.listing?.models.join('\0') ||
      row.named?.models.join('\0') !== next.named?.models.join('\0')
    ) {
      changed.add(row.name);
    }
  }
  return changed;
}

/** Only action results trigger announcements. Read counts and dates from the committed view. */
export function listingMessages(
  projection: SettingsProjection,
  outcomes: readonly ListingOutcome[]
) {
  const rows = new Map(projection.providers.map((row) => [row.name, row]));
  return outcomes.map(({ provider, outcome }) => {
    const row = rows.get(provider);
    const failed = `Could not list models from ${provider}.`;
    switch (outcome) {
      case 'listed':
        return {
          provider,
          text: row?.listing ? `Listed ${countLabel(row.listing.total)} from ${provider}.` : failed,
        };
      case 'unsupported':
        return {
          provider,
          text: `${provider} does not list its models. Add one by its exact name.`,
        };
      case 'skipped':
        return {
          provider,
          text:
            `Skipped listing models from ${provider}.` +
            (row?.listingState === 'ready' ? ' Refresh models to try again.' : ''),
        };
      case 'cancelled':
        return { provider, text: `Stopped listing models from ${provider}.` };
      case 'failed': {
        if (!row) return { provider, text: failed };
        const reason = LISTING_FAILURE_REASONS[row.listingFailure ?? 'no_result'];
        const detail = row.listing ? '' : ` ${reason.charAt(0).toUpperCase()}${reason.slice(1)}.`;
        return { provider, text: `${failed}${detail} ${previousList(row)}` };
      }
    }
  });
}

/** Keep authored models and selections, but remove every fact scoped to the old credential. */
export function maskProviderEvidence(
  projection: SettingsProjection,
  affected: ReadonlySet<string>
): SettingsProjection {
  if (!affected.size) return projection;
  return {
    ...projection,
    providers: projection.providers.map((row) => {
      if (!affected.has(row.name)) return row;
      const copy: DisplayProvider = { ...row, listingUnconfirmed: true };
      delete copy.listing;
      delete copy.named;
      delete copy.listingFailure;
      return copy;
    }),
    models: projection.models.map((model) => {
      if (!affected.has(model.provider) || !model.access) return model;
      const copy = { ...model };
      delete copy.access;
      return copy;
    }),
  };
}
