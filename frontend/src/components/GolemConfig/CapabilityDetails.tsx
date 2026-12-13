import { useContext } from 'react';
import type {
  CapabilityEvidence,
  EvidenceAnswer,
  EvidenceFlag,
  ModelProjection,
} from '../../types/golem';
import {
  changesAffectModelEvidence,
  providerAccessChanged,
  providerMove,
} from '../../types/golemConfig';
import { CapabilityContext } from './capabilityContext';
import {
  checkAction,
  checkResult,
  evidenceDate,
  GOLEM_FLOOR,
  NOT_VERIFIED,
  sourceWords,
  UNSAVED,
} from './golemModel';
import styles from './GolemConfig.module.css';

/** Render on read. Nothing polls the store or moves a gate as a date ages. */
function Age({ at }: { at?: string }) {
  if (!at) return null;
  const stamp = evidenceDate(at, new Date());
  return stamp === null ? null : (
    <time dateTime={at}>
      <span aria-hidden="true">{` ${stamp.age}`}</span>
      {/* WebKit trims an ordinary leading space on the clipped text when
          flattening a list item's AXValue, joining "checked" to "on". */}
      <span className={styles.srOnly}>{`\u00a0on ${stamp.date}`}</span>
    </time>
  );
}

function Stored({ at, unsaved }: { at?: string; unsaved?: boolean }) {
  const context = useContext(CapabilityContext);
  return (
    <>
      <Age at={at} />
      {unsaved ? `. ${UNSAVED}` : context?.store === 'memory-only' && ', for this session only'}
    </>
  );
}

function Flag({ flag }: { flag: EvidenceFlag }) {
  return (
    <>
      {flag.cause === 'run_refused' ? 'A run was refused' : 'A run reported a problem'}
      {flag.status !== undefined && ` (${flag.status})`}
      <Stored {...flag} />
    </>
  );
}

/** A flag is a warning, independent of whether the answer counts. */
export function FloorWarnings({
  model,
  compact = false,
}: {
  model: ModelProjection;
  compact?: boolean;
}) {
  const context = useContext(CapabilityContext);
  if (context && providerMove(context.changes, model.provider)) return null;
  const flagged = model.capabilityFacts.evidence.filter(
    (entry) => entry.flag && GOLEM_FLOOR.includes(entry.capability)
  );
  return (
    <>
      {flagged.map(
        (entry, index) =>
          entry.flag && (
            <span key={entry.capability} className={styles.evidenceWarning}>
              {`${entry.capability}: `}
              <Flag flag={entry.flag} />
              {(!compact || index < flagged.length - 1) && ' · '}
            </span>
          )
      )}
    </>
  );
}

function Winner({ entry }: { entry: CapabilityEvidence }) {
  if (entry.unsaved) return <>{UNSAVED}</>;
  if (entry.state === 'unknown') return <>{NOT_VERIFIED[entry.capability]}</>;
  if (entry.state === 'inconclusive')
    return (
      <>
        {checkResult(entry)}
        <Stored at={entry.checkedAt} />
        {` · ${checkAction(entry)}`}
      </>
    );
  const streamed = entry.method === 'chat-stream-tools' || entry.method === 'chat-stream';
  return (
    <>
      {`${entry.state}, ${sourceWords(entry)}`}
      {(entry.source === 'probe' || entry.source === 'observed' || entry.source === 'provider') && (
        <Stored at={entry.checkedAt} />
      )}
      {entry.source === 'probe' &&
        (streamed ? ' with a streamed test request' : ' with a test request')}
      {entry.stale && <span className={styles.evidenceWarning}>, may have changed</span>}
    </>
  );
}

function EarlierCheck({ answer }: { answer: EvidenceAnswer }) {
  return (
    <span className={styles.evidenceNote}>
      {answer.state === 'inconclusive' ? checkResult(answer) : `Last check: ${answer.state}`}
      <Stored {...answer} />
    </span>
  );
}

function EvidenceRow({ entry }: { entry: CapabilityEvidence }) {
  const { flag, lastCheck, lastAttempt, otherAdapter, history } = entry;
  const tested =
    entry.source === 'probe' ||
    entry.source === 'observed' ||
    entry.source === 'provider' ||
    flag ||
    lastCheck ||
    lastAttempt;
  return (
    <li>
      <span className={styles.identifier}>{entry.capability}</span>
      {': '}
      <Winner entry={entry} />
      {flag && (
        <span className={styles.evidenceNote}>
          <Flag flag={flag} />
        </span>
      )}
      {lastCheck && <EarlierCheck answer={lastCheck} />}
      {lastAttempt && <EarlierCheck answer={lastAttempt} />}
      {otherAdapter && (
        <span className={styles.evidenceNote}>
          {`Not counted: ${otherAdapter.state}, `}
          {otherAdapter.adapter === 'ollama'
            ? "reported by Ollama's own API"
            : 'checked through the OpenAI-compatible API'}
          {otherAdapter.unsaved ? (
            <>
              <Age at={otherAdapter.at} />
              {!tested && ', not tested through this endpoint'}
              {`. ${UNSAVED}`}
            </>
          ) : (
            <>
              <Stored {...otherAdapter} />
              {!tested && ', not tested through this endpoint'}
            </>
          )}
        </span>
      )}
      {history && (
        <span className={styles.evidenceNote}>
          {`Not counted: ${history.state}, checked earlier under provider ${history.provider}`}
          <Stored at={history.at} />
        </span>
      )}
    </li>
  );
}

/** Shared by the keyboard disclosure and the portaled card popup. A single
 * failed listing or model read can mark the page unreadable alongside saved answers. */
export function CapabilityDetails({
  evidence,
  provider,
  modelName,
}: {
  evidence: readonly CapabilityEvidence[];
  provider?: string;
  modelName?: string;
}) {
  const context = useContext(CapabilityContext);
  const store = context?.store;
  return (
    <>
      {context && changesAffectModelEvidence(context.changes, provider, modelName) && (
        <p className={styles.fieldHint}>Saved answers before staged changes</p>
      )}
      {(store === 'disabled' || store === 'unreadable') && (
        <p className={styles.fieldCaution}>
          {store === 'disabled'
            ? 'Firn could not read its capability store, so only the configuration and the model catalog answer.'
            : 'Where Firn could not read its capability store, only the configuration and the model catalog answer.'}
        </p>
      )}
      <ul role="list" className={styles.answers}>
        {evidence.map((entry) => (
          <EvidenceRow key={entry.capability} entry={entry} />
        ))}
      </ul>
    </>
  );
}

/** Access belongs to the exact model and current key, never to the verdict. */
export function AccessLine({ model }: { model: ModelProjection }) {
  const context = useContext(CapabilityContext);
  const { access, provider } = model;
  if (!access || (context && providerAccessChanged(context.changes, provider))) return null;
  return (
    <p className={styles.golemLine}>
      {access.state === 'answered' ? 'Last succeeded here' : 'Provider refused'}
      {access.status !== undefined && ` (${access.status})`}
      <Stored at={access.at} />
      {access.state === 'refused' && context?.reviewAccess && (
        <>
          {' · '}
          <button
            type="button"
            className={`${styles.button} ${styles.small} ${styles.quiet}`}
            onClick={() => context.reviewAccess?.(provider)}
          >
            Review access<span className={styles.srOnly}>{` for ${provider}`}</span>
          </button>
        </>
      )}
    </p>
  );
}
