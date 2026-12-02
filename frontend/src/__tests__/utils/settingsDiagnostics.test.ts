import { formatProfileDiagnostic, formatSettingsDiagnostic } from '../../utils/settingsDiagnostics';
import type { ProfileDiagnosticCode } from '../../types/golemConfig';

// §5.6 forbids collapsing several profile-diagnostic codes onto shared copy,
// and the save flow depends on the three sentences below being distinct.
// `Record<ProfileDiagnostic['code'], string>` only enforces TOTALITY (every
// code has an entry) -- it says nothing about DISTINCTNESS, so a future edit
// could point two codes at the same sentence and no type error would catch
// it. These tests pin both properties through the public formatter, without
// widening settingsDiagnostics.ts's exported surface just to test it.

const ALL_PROFILE_DIAGNOSTIC_CODES: ProfileDiagnosticCode[] = [
  'invalid_id',
  'not_found',
  'curated_read_only',
  'store_unsafe',
  'io',
  'config_invalid',
  'active_config_invalid',
  'profile_limit',
];

describe('formatProfileDiagnostic', () => {
  it('renders the save-flow sentences by code', () => {
    expect(formatProfileDiagnostic({ code: 'curated_read_only' })).toBe(
      'Curated profiles cannot be replaced.'
    );
    expect(formatProfileDiagnostic({ code: 'profile_limit' })).toBe(
      'Too many profiles exist to create another.'
    );
    expect(formatProfileDiagnostic({ code: 'not_found' })).toBe('That profile no longer exists.');
  });

  it('gives every one of the eight closed codes its own distinct sentence', () => {
    const sentences = ALL_PROFILE_DIAGNOSTIC_CODES.map((code) => formatProfileDiagnostic({ code }));
    expect(new Set(sentences).size).toBe(ALL_PROFILE_DIAGNOSTIC_CODES.length);
  });

  it('ignores a present profileId -- the sentence is code-derived only', () => {
    expect(formatProfileDiagnostic({ code: 'io', profileId: 'user/mine' })).toBe(
      formatProfileDiagnostic({ code: 'io' })
    );
  });
});

describe('formatSettingsDiagnostic: key_destination_changed (#435)', () => {
  it('tells a provider whose move or stored-key delete cannot run what to do, not to retype a key', () => {
    const { text, subject } = formatSettingsDiagnostic(
      'key_destination_changed',
      'provider',
      'hosted'
    );
    expect(subject).toBe('provider hosted');
    expect(text).toBe(
      'The credential store is no longer available, so this provider’s stored key cannot be moved or deleted. Undo that change, or Apply again once the store is back.'
    );
  });

  it('claims no store failure for credential_store_failed: a delete may have run but not been confirmed', () => {
    expect(formatSettingsDiagnostic('credential_store_failed', 'provider', 'hosted').text).toBe(
      'Firn could not complete or confirm the key change for this provider.'
    );
  });

  it('keeps the retype sentence for the request-wide refusal', () => {
    expect(formatSettingsDiagnostic('key_destination_changed', '', '').text).toBe(
      'Credential store availability changed before Apply, so nothing was saved. Enter any API key you typed again, then Apply.'
    );
  });
});
