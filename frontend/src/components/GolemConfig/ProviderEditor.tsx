/**
 * Provider row editor (#263 spec §4.3b, mockup v10).
 *
 * The strip expands into a native `fieldset`: Name (immutable once created —
 * renaming is remove + add), Endpoint, API format, and a write-only API key.
 *
 * The key value lives in this component's state while it is typed and nowhere
 * else. **Done** validates it, hands it to the workspace-root KeyVault,
 * stages the change and closes the editor; reopening never brings the key
 * back, because there is nothing to bring back. Clearing the vault is NOT this
 * component's job — that is the reducer's single terminal path (§3.2).
 *
 * Every check here is a pre-check: the backend independently re-validates the
 * name, the endpoint, and the key, and owns every verdict this cannot reach
 * (userinfo, queries, resolvability, collisions against a document that moved).
 */

import { useEffect, useRef, useState } from 'react';
import {
  API_FORMATS,
  MAX_ENDPOINT_BYTES,
  NON_ASCII_RUNE,
  isBoundedString,
  isIdentifier,
  utf8Length,
  type APIFormat,
  type CredentialStoreProjection,
  type ProviderProjection,
  type SettingsSourceOrigin,
} from '../../types/golem';
import {
  MAX_STORE_KEY_BYTES,
  isKeyValue,
  type Change,
  type KeyDestination,
  type KeyVault,
} from '../../types/golemConfig';
import { formatSettingsDiagnostic, storeName } from '../../utils/settingsDiagnostics';
import styles from './GolemConfig.module.css';
import { CUSTOM_PRESET_ID, PROVIDER_PRESETS, keyLine, listingLine } from './providerPresets';
import { IDENTIFIER_INPUT_PROPS } from '../../utils/identifierInput';

/** The one copy vocabulary, shared with the diagnostics the backend returns. */
const copy = (code: Parameters<typeof formatSettingsDiagnostic>[0]): string =>
  formatSettingsDiagnostic(code, '', '').text;

const NAME_INVALID = copy('provider_name_invalid');
const NAME_TAKEN = copy('provider_exists');
const ENDPOINT_INVALID = copy('provider_endpoint_invalid');
const KEY_INVALID = copy('key_value_invalid');
const PROVIDER_IN_USE = copy('provider_in_use');

/** go-llm's NormalizeEndpoint lowercases the scheme before comparing. */
const HTTP_SCHEME = /^https?:\/\//i;

const FORMAT_LABEL: Record<APIFormat, string> = {
  ollama: 'Ollama',
  'openai-compat': 'OpenAI-compatible',
};

export interface ProviderFields {
  name: string;
  endpoint: string;
  apiFormat: APIFormat;
  keyValue: string;
  clearKey: boolean;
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

interface Problems {
  name?: string;
  endpoint?: string;
  key?: string;
}

const endpointProblem = (value: string): string | undefined => {
  if (value === '') return `${ENDPOINT_INVALID} An endpoint is required.`;
  if (NON_ASCII_RUNE.test(value))
    return `${ENDPOINT_INVALID} Use ASCII only — an internationalized host must be given as punycode.`;
  if (!isBoundedString(value, MAX_ENDPOINT_BYTES))
    return `${ENDPOINT_INVALID} It must be at most ${MAX_ENDPOINT_BYTES} bytes.`;
  if (!HTTP_SCHEME.test(value)) return `${ENDPOINT_INVALID} Use an http:// or https:// URL.`;
  return undefined;
};

const ENV_REF_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** One or more `${NAME}` references and nothing else: no literal text reaches models.json. */
const ONLY_ENV_REFS = /^(?:\$\{[A-Za-z_][A-Za-z0-9_]*\})+$/;

function hasValidEnvRefs(value: string): boolean {
  let cursor = 0;
  while (cursor < value.length) {
    const start = value.indexOf('${', cursor);
    if (start === -1) return true;
    const end = value.indexOf('}', start + 2);
    if (end === -1) return false;
    const name = value.slice(start + 2, end);
    if (!ENV_REF_NAME.test(name)) return false;
    cursor = end + 1;
  }
  return true;
}

/**
 * Amendment 12: the vault stores whatever it is handed, so a value is checked
 * HERE, before it is handed over, and a refusal is shown at the input.
 */
const keyProblem = (
  value: string,
  opts: {
    workingDirectory: boolean;
    destination: 'store' | 'file';
    storeBackend?: CredentialStoreProjection['backend'];
  }
): string | undefined => {
  if (value === '') return undefined; // no key operation at all
  const sName = storeName(opts.storeBackend);
  if (opts.workingDirectory) {
    return `Keys can't be added to a models.json found in the working directory. Point GO_LLM_CONFIG at it to store keys in ${sName}.`;
  }
  if (value.includes('${')) {
    if (!hasValidEnvRefs(value)) {
      return `${copy('key_reference_malformed')} Use \${NAME} with letters, digits, and underscores.`;
    }
    return isKeyValue(value) ? undefined : KEY_INVALID;
  }
  if (opts.destination === 'store' && utf8Length(value) > MAX_STORE_KEY_BYTES) {
    return `This key is longer than ${sName} allows (${MAX_STORE_KEY_BYTES} bytes).`;
  }
  return isKeyValue(value) ? undefined : KEY_INVALID;
};

/** The fields a preset fills; each reads "from preset" until edited. */
type PresetField = 'name' | 'endpoint' | 'apiFormat';
const PRESET_FIELDS: readonly PresetField[] = ['name', 'endpoint', 'apiFormat'];

/** A space-separated id list, or undefined when nothing describes the field. */
const ids = (...parts: (string | false)[]): string | undefined =>
  parts.filter((part) => part !== false).join(' ') || undefined;

const sameFields = (a: ProviderFields, b: ProviderFields): boolean =>
  a.name === b.name &&
  a.endpoint === b.endpoint &&
  a.apiFormat === b.apiFormat &&
  a.keyValue === b.keyValue &&
  a.clearKey === b.clearKey;

export interface ProviderEditorProps {
  /** DOM id root; also the `aria-controls` target of the disclosure button. */
  id: string;
  /** The applied provider, or null while adding one. */
  provider: ProviderProjection | null;
  /** The change already staged on the provider identity, if any. */
  staged?: Change;
  /** The change already staged on the key identity, if any. */
  stagedKey?: Change;
  /** Names a new provider may not take: applied plus already staged. */
  takenNames: readonly string[];
  /** True while a model still references this provider. */
  inUse: boolean;
  vault: KeyVault;
  /** Where the loaded configuration came from: a working-directory config takes no key. */
  sourceOrigin: SettingsSourceOrigin;
  /** Host OS credential store backend and last-probed state, if applicable. */
  credentialStore?: CredentialStoreProjection;
  rowKey: string;
  onStage: (changes: Change[], drop: string[]) => void;
  onClose: () => void;
  onUnstagedChange: (rowKey: string, unstaged: boolean) => void;
}

export function ProviderEditor({
  id,
  provider,
  staged,
  stagedKey,
  takenNames,
  inUse,
  vault,
  sourceOrigin,
  credentialStore,
  rowKey,
  onStage,
  onClose,
  onUnstagedChange,
}: ProviderEditorProps) {
  const [deleteStoredKey, setDeleteStoredKey] = useState(
    staged?.kind === 'provider-remove' && staged.deleteStoredKey === true
  );
  /**
   * #435: the Remove footer's delete box and the Clear box, once shown, stay
   * for the editor's life. A same-revision repaint (a column refresh, a Retry)
   * can turn an offer's live condition off; the box must not vanish under
   * focus, and Done and Remove send exactly what it shows. A stored-key change
   * the store cannot carry out is refused by the backend, and the draft keeps
   * it for the user to undo. State, not a ref: a render React discards must
   * not latch an offer nobody saw.
   */
  const [deleteOffered, setDeleteOffered] = useState(false);
  const [clearOffered, setClearOffered] = useState(false);
  const adding = provider === null;
  const stagedRemoval = staged?.kind === 'provider-remove';
  /**
   * A provider-add already in the draft, editing from its own strip. The name
   * is that change's stable identity (§3.3), so it is fixed here for exactly
   * the reason an applied provider's is: editing it in place would mean
   * creating a SECOND provider while the first one stayed staged, and the key
   * value could not follow — the vault deliberately has no read, so a rename
   * cannot carry the secret across. Renaming is unstage plus re-add.
   */
  const stagedAdd = staged?.kind === 'provider-add' ? staged : null;
  const nameFixed = provider !== null || stagedAdd !== null;

  // Reopening shows what is waiting for Apply, not the applied document
  // underneath it — except the key, which is deliberately unrecoverable.
  const initial = (): ProviderFields => ({
    name: staged?.kind === 'provider-add' ? staged.name : (provider?.name ?? ''),
    endpoint:
      (staged?.kind === 'provider-add' || staged?.kind === 'provider-update'
        ? staged.endpoint
        : undefined) ??
      provider?.endpoint ??
      '',
    apiFormat:
      (staged?.kind === 'provider-add' || staged?.kind === 'provider-update'
        ? staged.apiFormat
        : undefined) ??
      provider?.apiFormat ??
      'openai-compat',
    keyValue: '',
    clearKey: stagedKey?.kind === 'provider-key-clear',
  });

  const [fields, setFields] = useState<ProviderFields>(initial);
  /** What is already in the draft: the baseline the Apply gate compares to. */
  const [committed, setCommitted] = useState<ProviderFields>(initial);
  const [problems, setProblems] = useState<Problems>({});
  const [keyClearedForEndpoint, setKeyClearedForEndpoint] = useState(false);
  // A key may be entered before the first endpoint. Keep it while the first
  // address is typed, until focus leaves the field or that address is replaced.
  const enteringFirstEndpoint = useRef(false);
  const [refusal, setRefusal] = useState('');
  /** #322: only a brand-new provider starts from a preset. */
  const [presetId, setPresetId] = useState(CUSTOM_PRESET_ID);
  /**
   * #435: the destination shown when the literal key now in the field was
   * first typed; null while the field is empty or holds a `${NAME}` reference,
   * which models.json holds wherever the store is. The hint, the size check and
   * the vault entry all follow it, so a Retry or refresh that changes the
   * store's state under a typed key never sends it somewhere the user was not
   * told.
   */
  const [pinnedDestination, setPinnedDestination] = useState<KeyDestination | null>(null);
  const [fromPreset, setFromPreset] = useState<ReadonlySet<PresetField>>(new Set());
  const preset = PROVIDER_PRESETS.find((candidate) => candidate.id === presetId);

  /**
   * #435: the row's Undo can take a staged Clear out of the draft under this
   * open editor. The baseline follows the draft, and so does the box unless
   * the user has already changed it, so Done never sends the Clear back.
   */
  const stagedClear = stagedKey?.kind === 'provider-key-clear';
  const [seenStagedClear, setSeenStagedClear] = useState(stagedClear);
  if (stagedClear !== seenStagedClear) {
    setSeenStagedClear(stagedClear);
    if (committed.clearKey !== stagedClear) {
      setCommitted({ ...committed, clearKey: stagedClear });
      if (fields.clearKey === committed.clearKey) setFields({ ...fields, clearKey: stagedClear });
    }
  }

  const unstaged = !sameFields(fields, committed);

  useEffect(() => {
    onUnstagedChange(rowKey, unstaged);
  }, [onUnstagedChange, rowKey, unstaged]);

  // Collapsing or unmounting releases the Apply gate this editor was holding.
  useEffect(() => () => onUnstagedChange(rowKey, false), [onUnstagedChange, rowKey]);

  // Editing invalidates the last verdict rather than leaving a stale red field:
  // Stage re-checks everything anyway.
  const patch = (next: Partial<ProviderFields>) => {
    // The key in the field can belong to the old endpoint even before Done stages it.
    if (
      next.endpoint !== undefined &&
      next.endpoint !== fields.endpoint &&
      !(enteringFirstEndpoint.current && next.endpoint.startsWith(fields.endpoint)) &&
      fields.keyValue !== ''
    ) {
      next = { ...next, keyValue: '' };
      setKeyClearedForEndpoint(true);
    } else if (next.keyValue !== undefined) {
      setKeyClearedForEndpoint(false);
    }
    if (next.keyValue === '') setPinnedDestination(null);
    setFields((current) => ({ ...current, ...next }));
    setProblems({});
    setRefusal('');
  };

  /** A user edit makes the field theirs: its "from preset" mark goes. */
  const edit = (field: PresetField, next: Partial<ProviderFields>) => {
    patch(next);
    setFromPreset((marks) => new Set([...marks].filter((mark) => mark !== field)));
  };

  /**
   * Fills the name, format and endpoint, with no request. Custom fills blanks
   * and marks nothing; it has no format to give, so the format stays as it is.
   *
   * The key field is EMPTIED, never filled: a key typed for one provider must
   * not be staged under the next, or Apply would save it for that endpoint and
   * Golem would send it with every request there.
   */
  const pickPreset = (nextId: string) => {
    const next = PROVIDER_PRESETS.find((candidate) => candidate.id === nextId);
    if (next === undefined || next.disabledReason !== undefined) return;
    setPresetId(next.id);
    patch({
      name: next.name,
      endpoint: next.endpoint,
      ...(next.apiFormat === null ? {} : { apiFormat: next.apiFormat }),
      keyValue: '',
    });
    setFromPreset(new Set(next.id === CUSTOM_PRESET_ID ? [] : PRESET_FIELDS));
  };

  const presetMark = (field: PresetField) =>
    fromPreset.has(field) && (
      <span className={styles.presetMark} id={`${id}-${field}-preset`}>
        from preset
      </span>
    );
  const presetMarkId = (field: PresetField) => fromPreset.has(field) && `${id}-${field}-preset`;

  const name = provider?.name ?? fields.name;
  const keyLocked = stagedRemoval;

  const keyInWorkingDirectory = sourceOrigin === 'working_directory';
  /** Where a key typed now would go. */
  const liveDestination: KeyDestination =
    credentialStore?.state === 'unavailable' ? 'file' : 'store';
  const keyDestination = pinnedDestination ?? liveDestination;
  /** The store's state changed under a typed key: it still goes where it was shown going. */
  const destinationMoved = keyDestination !== liveDestination;
  const storeShown = !keyInWorkingDirectory && keyDestination === 'store';
  const sName = storeName(credentialStore?.backend);
  const isEnvRef = fields.keyValue.includes('${');
  /** `sk-${SUFFIX}`: a reference with literal text around it, which models.json holds as typed. */
  const mixedEnvRef = !keyInWorkingDirectory && isEnvRef && !ONLY_ENV_REFS.test(fields.keyValue);
  /**
   * The Remove footer offers deleting the stored key, or taking back a delete
   * already staged whatever the store's state; nothing hidden is ever sent.
   */
  const liveDeleteOffer =
    (staged?.kind === 'provider-remove' && staged.deleteStoredKey === true) ||
    (provider !== null &&
      provider.credentialSource === 'store' &&
      !keyInWorkingDirectory &&
      credentialStore?.state !== 'unavailable');
  if (liveDeleteOffer && !deleteOffered) setDeleteOffered(true);
  const offerStoredKeyDelete = liveDeleteOffer || deleteOffered;
  /**
   * A key that is, or may be, held in the store: a locked store projects
   * source `none` + `store_locked` whether or not it holds one, and Apply
   * still reaches it (after an unlock prompt), so every caution about a stored
   * key covers both. Clear, which deletes, needs a key actually read.
   */
  const storedKey =
    provider !== null &&
    (provider.credentialSource === 'store' || provider.credentialState === 'store_locked');
  const endpointEdited = provider !== null && fields.endpoint !== provider.endpoint;
  const endpointEditedOnStored = storedKey && endpointEdited;
  /** `providerChanges` drops a staged move when the endpoint changes; say so. */
  const moveCancelled = endpointEdited && stagedKey?.kind === 'provider-key-migrate';
  /** `providerChanges` drops a staged key once its endpoint changes; say so. */
  const stagedKeyDropped =
    stagedKey?.kind === 'provider-key-set' &&
    fields.keyValue === '' &&
    !fields.clearKey &&
    fields.endpoint !== committed.endpoint;
  /**
   * Clear needs a key to clear: one in models.json (literal or `${NAME}`), or
   * one actually read from the store (a found key keeps source `store` after
   * the store re-locks). A locked store's `store_locked` comes from a probe, not
   * a read, so it proves no key. A provider with neither is not offered Clear,
   * except to take back a Clear already staged.
   */
  const liveClearOffer =
    provider !== null &&
    (provider.credentialSource === 'file' ||
      provider.credentialSource === 'env' ||
      provider.credentialSource === 'store' ||
      stagedKey?.kind === 'provider-key-clear');
  if (liveClearOffer && !clearOffered) setClearOffered(true);
  const offerClear = liveClearOffer || clearOffered;
  /**
   * A `${NAME}` reference is written to models.json wherever the store is, so
   * the store/file destination line (and the store's CLI note) would mislead;
   * the reference note says where it is read from instead.
   */
  const showDestination = keyInWorkingDirectory || !isEnvRef;
  const showStoreNote = !keyInWorkingDirectory && !isEnvRef && keyDestination === 'store';

  const submit = () => {
    // A name this editor already staged is not a collision with itself.
    const taken = takenNames.filter((other) => other !== committed.name);
    const found: Problems = {
      ...(adding
        ? {
            name: !isIdentifier(fields.name)
              ? NAME_INVALID
              : taken.includes(fields.name)
                ? NAME_TAKEN
                : undefined,
          }
        : {}),
      // An untouched endpoint is never re-sent, so it is never re-checked: the
      // applied document is the backend's to judge.
      ...(adding || fields.endpoint !== provider.endpoint
        ? { endpoint: endpointProblem(fields.endpoint) }
        : {}),
      key: keyProblem(fields.keyValue, {
        workingDirectory: keyInWorkingDirectory,
        destination: keyDestination,
        storeBackend: credentialStore?.backend,
      }),
    };
    setProblems(found);
    if (found.name !== undefined || found.endpoint !== undefined || found.key !== undefined) return;

    const { changes, drop } = providerChanges(
      provider,
      { ...fields, clearKey: fields.clearKey && offerClear },
      stagedKey,
      committed.endpoint
    );
    // Recorded per key, so Apply sends it only where the editor said (#435).
    if (fields.keyValue !== '') vault.set(name, fields.keyValue, storeShown);
    onStage(changes, drop);
    // Staged is finished: an editor left open beside its own change, with Done
    // greyed, read as if nothing had happened. Reopening shows the staged state
    // to revise; closing unmounts the editor, so the typed key goes with it.
    onClose();
  };

  const stageRemoval = (deleteKey: boolean) =>
    onStage(
      [
        {
          kind: 'provider-remove',
          name,
          ...(deleteKey && offerStoredKeyDelete ? { deleteStoredKey: true as const } : {}),
        },
      ],
      [`provider-key:${name}`]
    );

  const remove = () => {
    if (inUse) {
      setRefusal(PROVIDER_IN_USE);
      return;
    }
    stageRemoval(deleteStoredKey);
    onClose();
  };

  /** An error joins a field's description while it stands. */
  const errorId = (field: keyof Problems) =>
    problems[field] !== undefined && `${id}-${field}-error`;
  const destinationCopy = keyInWorkingDirectory
    ? `Keys can't be added to a models.json found in the working directory. Point GO_LLM_CONFIG at it to store keys in ${sName}.`
    : destinationMoved
      ? // Apply sends the shown destination; the backend refuses one that no
        // longer matches the store (request-wide, so the keys are dropped).
        keyDestination === 'store'
        ? `Firn now finds ${sName} unavailable. This key still goes to ${sName}, as shown when you typed it: if ${sName} is still unavailable when you Apply, Apply stops without saving anything, and you enter this key again. To write it to models.json in plaintext instead, clear this field and type it again.`
        : `Firn no longer finds ${sName} unavailable. This key still goes to models.json in plaintext, as shown when you typed it: unless ${sName} is unavailable again when you Apply, Apply stops without saving anything, and you enter this key again. To save it in ${sName} instead, clear this field and type it again.`
      : credentialStore?.state === 'unavailable'
        ? 'No credential store is available. This key will be written to models.json in plaintext.'
        : credentialStore?.state === 'locked'
          ? `Saved in ${sName}. Your system may ask you to unlock it.`
          : credentialStore?.state === 'unchecked'
            ? // The key is staged for the store; a store gone by Apply is a
              // request-wide refusal, which drops the typed keys (retainsKeys).
              `Firn has not checked ${sName} yet. If it is not available when you Apply, Apply stops without saving anything, and you enter this key again.`
            : `Saved in ${sName}, not in models.json.`;
  // Clear and Remove delete the applied account even if the draft shows a new endpoint.
  const appliedAccount = endpointEdited
    ? `this provider at ${provider.endpoint}`
    : 'this provider and endpoint';
  const clearConfirmationCopy =
    !adding && fields.clearKey && provider !== null
      ? provider.credentialSource === 'store'
        ? `This deletes the key from ${sName}. Any configuration using ${appliedAccount} loses it.`
        : provider.credentialSource === 'file' || provider.credentialSource === 'env'
          ? keyInWorkingDirectory
            ? `This removes the key from models.json. A models.json in the folder Firn was started from never uses ${sName}, so this provider has no key afterwards.`
            : `This removes the key from models.json. If ${sName} holds a key for this provider and endpoint, Golem uses it afterwards; clear again to delete it.`
          : // A staged or latched Clear the current state no longer proves a stored key
            // for: if the store comes back before Apply, it still deletes a shared key.
            `If ${sName} holds a key for ${appliedAccount}, this deletes it, and any configuration using ${appliedAccount} loses it.`
      : undefined;

  // tabIndex is how an Apply-bar chip focuses the editor it names (§3.3).
  return (
    <fieldset className={styles.editor} id={id} tabIndex={-1}>
      {/* The row strip above IS the editor header (v9). A visible legend
          would cut the border line and leave a gap across the top, so the
          accessible name is sr-only. */}
      <legend className={styles.srOnly}>
        {provider !== null
          ? `Edit provider ${provider.name}`
          : stagedAdd !== null
            ? `Staged provider ${stagedAdd.name}`
            : 'Add a provider'}
      </legend>

      <div className={styles.editorGrid}>
        {!nameFixed && (
          <div className={`${styles.field} ${styles.presetField}`}>
            <label className={styles.fieldLabel} htmlFor={`${id}-preset`}>
              Preset
            </label>
            <select
              className={styles.input}
              id={`${id}-preset`}
              aria-describedby={`${id}-preset-facts`}
              value={presetId}
              onChange={(event) => pickPreset(event.target.value)}
            >
              {PROVIDER_PRESETS.map((option) => (
                <option
                  key={option.id}
                  value={option.id}
                  disabled={option.disabledReason !== undefined}
                >
                  {option.disabledReason === undefined
                    ? option.label
                    : `${option.label} (${option.disabledReason})`}
                </option>
              ))}
            </select>
            {/* Mounted while empty, so the facts of the next pick are announced
                without moving focus off the dropdown. */}
            <div className={styles.presetFacts} id={`${id}-preset-facts`} aria-live="polite">
              {preset !== undefined && preset.id !== CUSTOM_PRESET_ID && (
                <>
                  <p className={styles.fieldHint}>{listingLine(preset)}</p>
                  <p className={styles.fieldHint}>{keyLine(preset)}</p>
                  {preset.notes?.map((note) => (
                    <p key={note} className={styles.fieldHint}>
                      {note}
                    </p>
                  ))}
                </>
              )}
            </div>
          </div>
        )}

        <div className={styles.field}>
          {!nameFixed ? (
            <>
              <span className={styles.labelRow}>
                <label className={styles.fieldLabel} htmlFor={`${id}-name`}>
                  Provider name
                </label>
                {presetMark('name')}
              </span>
              <input
                className={styles.input}
                id={`${id}-name`}
                {...IDENTIFIER_INPUT_PROPS}
                aria-invalid={problems.name === undefined ? undefined : true}
                aria-describedby={ids(presetMarkId('name'), errorId('name'))}
                value={fields.name}
                onChange={(event) => edit('name', { name: event.target.value })}
              />
            </>
          ) : (
            <>
              <span className={styles.fieldLabel}>Provider name</span>
              <span className={styles.identifier}>{fields.name}</span>
              <span className={styles.fieldHint}>
                {provider !== null
                  ? 'The name cannot be changed. To rename, remove this provider and add it again.'
                  : 'The name cannot be changed. To rename, unstage this provider and add it again.'}
              </span>
            </>
          )}
          {problems.name !== undefined && (
            <span className={styles.fieldError} id={`${id}-name-error`}>
              {problems.name}
            </span>
          )}
        </div>

        <div className={styles.field}>
          <span className={styles.labelRow}>
            <label className={styles.fieldLabel} htmlFor={`${id}-endpoint`}>
              Endpoint
            </label>
            {presetMark('endpoint')}
          </span>
          <input
            className={styles.input}
            id={`${id}-endpoint`}
            {...IDENTIFIER_INPUT_PROPS}
            aria-invalid={problems.endpoint === undefined ? undefined : true}
            aria-describedby={ids(
              presetMarkId('endpoint'),
              `${id}-endpoint-hint`,
              endpointEditedOnStored && `${id}-endpoint-caution`,
              moveCancelled && `${id}-endpoint-move`,
              (keyClearedForEndpoint || stagedKeyDropped) && `${id}-endpoint-key`,
              errorId('endpoint')
            )}
            value={fields.endpoint}
            onFocus={() => {
              enteringFirstEndpoint.current = fields.endpoint === '';
            }}
            onBlur={() => {
              enteringFirstEndpoint.current = false;
            }}
            onChange={(event) => {
              const endpoint = event.target.value;
              edit('endpoint', { endpoint });
              // A paste or autofill supplies the address in one action. Even an
              // appended suffix can change its host before the field loses focus.
              const inputType = (event.nativeEvent as InputEvent).inputType;
              if (inputType === 'insertFromPaste' || inputType === 'insertReplacementText') {
                enteringFirstEndpoint.current = false;
              }
            }}
          />
          <span className={styles.fieldHint} id={`${id}-endpoint-hint`}>
            An http:// or https:// URL. Firn checks the shape; Golem validates the rest when you
            apply.
          </span>
          {endpointEditedOnStored && (
            <span className={styles.fieldCaution} id={`${id}-endpoint-caution`}>
              A stored key belongs to one endpoint. Add the key again for the new endpoint.
            </span>
          )}
          {moveCancelled && (
            <span className={styles.fieldCaution} id={`${id}-endpoint-move`}>
              {`Changing the endpoint cancels the move to ${sName}.`}
            </span>
          )}
          {(keyClearedForEndpoint || stagedKeyDropped) && (
            <span className={styles.fieldCaution} id={`${id}-endpoint-key`}>
              {keyClearedForEndpoint
                ? 'Changing the endpoint cleared the key field. Type the API key again for this endpoint.'
                : 'Changing the endpoint drops the key you typed. Type it again for the new endpoint.'}
            </span>
          )}
          {problems.endpoint !== undefined && (
            <span className={styles.fieldError} id={`${id}-endpoint-error`}>
              {problems.endpoint}
            </span>
          )}
        </div>

        <div className={styles.field}>
          <span className={styles.labelRow}>
            <label className={styles.fieldLabel} htmlFor={`${id}-format`}>
              API format
            </label>
            {presetMark('apiFormat')}
          </span>
          <select
            className={styles.input}
            id={`${id}-format`}
            aria-describedby={ids(presetMarkId('apiFormat'))}
            value={fields.apiFormat}
            onChange={(event) => edit('apiFormat', { apiFormat: event.target.value as APIFormat })}
          >
            {API_FORMATS.map((format) => (
              <option key={format} value={format}>
                {FORMAT_LABEL[format]}
              </option>
            ))}
          </select>
        </div>

        <div className={styles.field}>
          <label className={styles.fieldLabel} htmlFor={`${id}-key`}>
            New API key
          </label>
          <input
            className={styles.input}
            id={`${id}-key`}
            type="password"
            autoComplete="off"
            disabled={keyLocked || fields.clearKey}
            aria-invalid={problems.key === undefined ? undefined : true}
            aria-describedby={ids(
              showDestination && `${id}-key-hint`,
              showStoreNote && `${id}-key-cli`,
              !keyInWorkingDirectory && isEnvRef && `${id}-key-reference`,
              mixedEnvRef && `${id}-key-mixed`,
              !keyInWorkingDirectory && isEnvRef && storedKey && `${id}-key-precedence`,
              errorId('key')
            )}
            value={fields.keyValue}
            onChange={(event) => {
              const value = event.target.value;
              // A literal takes the destination shown when it is entered, also
              // when it replaces a reference.
              if (value === '' || value.includes('${')) setPinnedDestination(null);
              else if (pinnedDestination === null) setPinnedDestination(liveDestination);
              patch({ keyValue: value });
            }}
          />
          {/* Mounted while a reference hides it (out of the layout, still in the
              accessibility tree), so where a literal typed over the reference
              goes is announced without moving focus off the field. */}
          <span
            className={
              !showDestination
                ? styles.srOnly
                : keyInWorkingDirectory || keyDestination === 'file' || destinationMoved
                  ? styles.fieldCaution
                  : styles.fieldHint
            }
            id={`${id}-key-hint`}
            aria-live="polite"
          >
            {showDestination ? destinationCopy : ''}
          </span>
          {showStoreNote && (
            <span className={styles.fieldHint} id={`${id}-key-cli`}>
              The golem command-line tool reads keys stored here once it supports the credential
              store (go-llm#690); file and environment keys work there today.
            </span>
          )}
          {!keyInWorkingDirectory && isEnvRef && (
            <span className={styles.fieldHint} id={`${id}-key-reference`}>
              {
                "A ${NAME} reference is read from Firn's environment. Opened from the Dock, Finder, the Start menu or an app launcher rather than a terminal, Firn may not see a variable your terminal has, and then Golem cannot load its configuration."
              }
            </span>
          )}
          {mixedEnvRef && (
            <span className={styles.fieldCaution} id={`${id}-key-mixed`}>
              {'The text outside ${NAME} is saved in models.json in plaintext.'}
            </span>
          )}
          {!keyInWorkingDirectory && isEnvRef && storedKey && (
            <span className={styles.fieldCaution} id={`${id}-key-precedence`}>
              {`The reference takes precedence; the key stored in ${sName} is not deleted.`}
            </span>
          )}
          {problems.key !== undefined && (
            <span className={styles.fieldError} id={`${id}-key-error`}>
              {problems.key}
            </span>
          )}
          {offerClear && (
            <label className={styles.checkbox}>
              <input
                className={styles.checkboxInput}
                type="checkbox"
                disabled={keyLocked}
                aria-describedby={
                  clearConfirmationCopy === undefined ? undefined : `${id}-clear-confirm`
                }
                checked={fields.clearKey}
                onChange={(event) => patch({ clearKey: event.target.checked, keyValue: '' })}
              />
              <span className={styles.checkboxBox} aria-hidden="true" />
              Clear the stored API key
            </label>
          )}
          {clearConfirmationCopy !== undefined && (
            <span className={styles.fieldCaution} id={`${id}-clear-confirm`}>
              {clearConfirmationCopy}
            </span>
          )}
          {keyLocked && (
            <span className={styles.fieldHint}>
              This provider is staged for removal, so its API key cannot also change.
            </span>
          )}
        </div>
      </div>

      {/* Mounted with the editor, before any refusal: a region inserted
          together with its text reaches VoiceOver as created, not changed,
          and is not spoken. Unstyled, so it adds no space while empty. */}
      <div role="alert">{refusal !== '' && <p className={styles.fieldError}>{refusal}</p>}</div>

      <div className={styles.editorFooter}>
        <button
          type="button"
          className={`${styles.button} ${styles.primary}`}
          disabled={!unstaged}
          onClick={submit}
        >
          Done
        </button>
        <button type="button" className={`${styles.button} ${styles.quiet}`} onClick={onClose}>
          Cancel
        </button>
        {/* v9 right-aligns the destructive action away from Done/Cancel. */}
        <span className={styles.grow} />
        {offerStoredKeyDelete && (
          <label className={styles.checkbox}>
            <input
              className={styles.checkboxInput}
              type="checkbox"
              checked={deleteStoredKey}
              onChange={(event) => {
                setDeleteStoredKey(event.target.checked);
                // A staged removal takes the new choice now: neither Done
                // (nothing else changed) nor Cancel would send it.
                if (stagedRemoval) stageRemoval(event.target.checked);
              }}
            />
            <span className={styles.checkboxBox} aria-hidden="true" />
            {`Also delete the stored key from ${sName}, which affects any configuration using ${appliedAccount}`}
          </label>
        )}
        {!adding && (
          <button type="button" className={`${styles.button} ${styles.danger}`} onClick={remove}>
            Remove provider
          </button>
        )}
      </div>
    </fieldset>
  );
}
