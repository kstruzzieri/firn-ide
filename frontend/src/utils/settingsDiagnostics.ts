/**
 * The single copy vocabulary for Golem settings diagnostics, shared by the dock
 * readout and the configuration workspace (#263 spec §5.6, §4.6).
 *
 * A diagnostic is identified by the (subjectKind, subjectName) TUPLE, never by
 * the name alone: `agent` is simultaneously a plausible provider name, a role
 * name, and a use case, so an unprefixed subject is genuinely ambiguous to the
 * reader and to any later code that routes an error onto a row.
 */

import type {
  CredentialStoreProjection,
  DiagnosticSubjectKind,
  SettingsDiagnosticCode,
} from '../types/golem';
import {
  MAX_KEY_VALUE_BYTES,
  MAX_STORE_KEY_BYTES,
  type ProfileDiagnostic,
} from '../types/golemConfig';

export function storeName(
  backend?: CredentialStoreProjection['backend']
): 'Keychain' | 'Credential Manager' | 'Secret Service' | 'the credential store' {
  switch (backend) {
    case 'keychain':
      return 'Keychain';
    case 'credential_manager':
      return 'Credential Manager';
    case 'secret_service':
      return 'Secret Service';
    default:
      return 'the credential store';
  }
}

export function capitalizeStoreName(backend?: CredentialStoreProjection['backend']): string {
  const name = storeName(backend);
  return name.charAt(0).toUpperCase() + name.slice(1);
}

/** Total map over the closed code set; the validator guarantees membership, so
 * no fallback branch exists to rot. Copy is verbatim from spec §5.6 — the
 * write/action codes below reach this map through apply results, not loads. */
const DIAGNOSTIC_TEXT: Record<SettingsDiagnosticCode, string> = {
  config_missing: 'No models.json was found at any discovery location.',
  json_invalid: 'The configuration file is not valid JSON.',
  config_invalid: 'The configuration was rejected while loading.',
  agent_role_missing: 'No usable agent role is configured.',
  agent_capabilities_insufficient: 'The agent model must support chat, stream, and tool_call.',
  agent_capabilities_unverified:
    'Not every capability the agent model needs (chat, stream, tool_call) has been verified.',
  provider_endpoint_unsupported: 'This provider endpoint is not a usable URL.',
  projection_limited: 'Configuration is too large to display in full.',
  duplicate_keys: 'Duplicate JSON keys make this configuration read-only.',
  provider_required: 'At least one provider is required.',
  provider_name_invalid: 'A provider name is invalid.',
  provider_endpoint_invalid: 'A provider endpoint is invalid.',
  provider_format_invalid: 'A provider API format is invalid.',
  slot_policy_invalid: 'A provider slot policy is invalid.',
  model_invalid: 'A model entry is invalid.',
  think_invalid: 'A thinking configuration is invalid.',
  provider_not_found: 'A model references a provider that does not exist.',
  defaults_invalid: 'A default route is invalid.',
  key_reference_malformed: 'An API-key environment reference is malformed.',
  key_reference_unavailable: 'An API-key environment variable is unavailable.',
  key_reference_refused:
    "A models.json in Firn's working directory cannot use API-key environment references; set GO_LLM_CONFIG to its path to use them.",
  selector_conflict: 'Models sharing a provider/model selector disagree.',
  identifier_not_editable:
    'An identifier is empty or contains unsafe control characters; edit the file externally.',
  invalid_argument: 'A staged change is invalid.',
  role_not_found: 'That model route no longer exists.',
  provider_exists: 'A provider with that name already exists.',
  provider_in_use: 'This provider is still used by a model.',
  eligibility_ineligible: 'This model does not meet every affected use-case requirement.',
  eligibility_unknown: 'Model eligibility is still unverified.',
  key_value_invalid: `API keys must be non-empty and at most ${MAX_KEY_VALUE_BYTES} bytes.`,
  profile_source_unavailable: 'The selected profile could not be loaded.',
  consent_store_failed: 'Destination approval may have been saved; configuration was not applied.',
  config_save_failed: 'Configuration could not be saved.',
  key_store_limit: `This API key is longer than the credential store allows (${MAX_STORE_KEY_BYTES} bytes).`,
  key_destination_changed:
    'Credential store availability changed before Apply, so nothing was saved. Enter any API key you typed again, then Apply.',
  key_working_directory_refused:
    "Keys can't be added to a models.json in Firn's working directory; set GO_LLM_CONFIG to its path instead.",
  // Not "could not save or delete": a delete can succeed and its verifying read time out.
  credential_store_failed: 'Firn could not complete or confirm the key change for this provider.',
  key_migration_conflict:
    'The credential store already holds a different key for this provider and endpoint. Both keys were kept. Undo the move to keep using the file key.',
  key_set_conflict:
    'The credential store already holds a different key for this provider and endpoint, which another configuration may use, so Firn kept it. To replace it, undo the change to this provider, Apply the provider with no API key so that it uses the stored one, then enter the new key.',
};

/**
 * A provider's key_destination_changed is a move or stored-key delete that the
 * store's loss stopped; retyping a key cannot help there, unlike the
 * request-wide refusal.
 */
const PROVIDER_KEY_DESTINATION_CHANGED =
  "The credential store is no longer available, so this provider's stored key cannot be moved or deleted. Undo that change, or Apply again once the store is back.";

const SUBJECT_KIND_LABEL: Record<Exclude<DiagnosticSubjectKind, ''>, string> = {
  role: 'role',
  model: 'model',
  provider: 'provider',
  use_case: 'use case',
};

export interface FormattedSettingsDiagnostic {
  /** The bounded, code-derived sentence. */
  text: string;
  /** `''` when the diagnostic names no subject, else `<kind> <name>`. */
  subject: string;
}

/**
 * Renders one diagnostic as its fixed sentence plus a kind-prefixed subject.
 * An unkinded subject keeps its bare name — the backend only omits the kind
 * when the diagnostic is about the document as a whole.
 */
export function formatSettingsDiagnostic(
  code: SettingsDiagnosticCode,
  subjectKind: DiagnosticSubjectKind,
  subjectName: string
): FormattedSettingsDiagnostic {
  return {
    text:
      code === 'key_destination_changed' && subjectKind === 'provider'
        ? PROVIDER_KEY_DESTINATION_CHANGED
        : DIAGNOSTIC_TEXT[code],
    subject:
      subjectName === ''
        ? ''
        : subjectKind === ''
          ? subjectName
          : `${SUBJECT_KIND_LABEL[subjectKind]} ${subjectName}`,
  };
}

/**
 * §5.6 total profile-domain copy map — one bounded sentence per closed code.
 * Slice C surfaces (the Save flow especially) depend on the distinct
 * sentences, so the earlier collapse onto shared settings copy is gone.
 */
const PROFILE_TEXT: Record<ProfileDiagnostic['code'], string> = {
  invalid_id: 'That profile name is invalid.',
  not_found: 'That profile no longer exists.',
  curated_read_only: 'Curated profiles cannot be replaced.',
  store_unsafe: 'The profile store has unsafe permissions.',
  io: 'The profile could not be read or saved.',
  config_invalid: 'The profile configuration is invalid.',
  active_config_invalid: 'The applied configuration is unavailable.',
  profile_limit: 'Too many profiles exist to create another.',
};

/** One bounded sentence for the first profile diagnostic an operation reported. */
export const formatProfileDiagnostic = (diagnostic: ProfileDiagnostic): string =>
  PROFILE_TEXT[diagnostic.code];
