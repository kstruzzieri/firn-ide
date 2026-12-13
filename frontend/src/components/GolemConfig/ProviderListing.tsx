import { useId } from 'react';
import { LISTING_FAILURE_REASONS, type ProviderProjection } from '../../types/golem';
import { listingCost, listingKind } from './providerPresets';
import { listingSummary } from './listingResults';
import styles from './GolemConfig.module.css';

const BLOCKED = {
  invalid_target: 'Review the provider endpoint.',
  key_unavailable: 'Could not read the key. Review access.',
  store_unavailable: 'Could not read the model list. Check the capability store.',
};

interface Props {
  provider: ProviderProjection;
  pending: boolean;
  memoryOnly: boolean;
  busy: boolean;
  running: boolean;
  onRefresh: (name: string) => void;
}

export function ProviderListing({
  provider,
  pending,
  memoryOnly,
  busy,
  running,
  onRefresh,
}: Props) {
  const { listingState, name, apiFormat, endpoint, credentialState, listing } = provider;
  const description = useId();
  const kind = listingKind(endpoint, apiFormat);
  if (listingState === 'no_list' || kind === 'none')
    return <small className={styles.usedBy}>{LISTING_FAILURE_REASONS.listing_unsupported}</small>;
  if (!listingState) return null;
  const blocked = pending
    ? 'Apply or undo the change first.'
    : listingState === 'ready'
      ? ''
      : BLOCKED[listingState];
  const summary = blocked ? { text: blocked } : listingSummary(provider);
  return (
    <span className={styles.listing}>
      <span id={description}>
        {summary.text}
        {summary.today && <span className={styles.srOnly}>{`, ${summary.today}`}</span>}
      </span>
      {running && <span>Listing models…</span>}
      <button
        type="button"
        className={`${styles.button} ${styles.small} ${styles.quiet}`}
        aria-label={`Refresh models for ${name}`}
        aria-describedby={blocked ? description : `${description} ${description}-cost`}
        data-refresh-provider={name}
        aria-disabled={busy || !!blocked}
        onClick={busy || blocked ? undefined : () => onRefresh(name)}
      >
        Refresh models
      </button>
      {!blocked && (
        <small className={styles.usedBy} id={`${description}-cost`}>
          {listing && memoryOnly && <span>For this session only. </span>}
          {listing && listing.truncated > 0 && (
            <span>{`${listing.truncated} model name${listing.truncated === 1 ? '' : 's'} withheld. `}</span>
          )}
          {kind === 'catalog' && <span>Some models may be outside your plan. </span>}
          {apiFormat === 'ollama' && credentialState === 'available' && (
            <span>Ollama receives no API key. Firn saves this list for the current key. </span>
          )}
          {listingCost(apiFormat)}
        </small>
      )}
    </span>
  );
}
