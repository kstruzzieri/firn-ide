import type { APIFormat } from '../../types/golem';
import type { ProviderPreset } from '../../types/providerPresets';

export * from '../../types/providerPresets';

export function listingCost(apiFormat: APIFormat): string {
  return apiFormat === 'ollama'
    ? 'Requests /api/tags once, then /api/show once per model. Nothing is generated.'
    : 'One request. No tokens.';
}

/** The listing line (design §5.5); a keyless local server has no key to scope it. */
export function listingLine(preset: ProviderPreset): string {
  switch (preset.listing) {
    case 'account':
      return preset.keyRequired
        ? 'Lists the models your key can see.'
        : 'Lists the models the server serves.';
    case 'catalog':
      return 'Lists its whole catalog; some may not be on your plan.';
    case 'none':
      return 'Has no model list; you add models by name.';
    case 'unknown':
      return 'Not yet known whether it lists models, or which ones.';
  }
}

export function keyLine(preset: ProviderPreset): string {
  return preset.keyRequired ? `Needs an API key. ${preset.keyHint}` : 'Needs no API key.';
}
