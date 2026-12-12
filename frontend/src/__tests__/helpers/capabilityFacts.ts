import {
  CAPABILITY_NAMES,
  type CapabilityEvidence,
  type CapabilityName,
  type ModelCapabilityFacts,
} from '../../types/golem';

/**
 * [#459] A model's capability facts as an explicit `capabilities` list gives
 * them: every listed capability yes, every other no, all from the list.
 */
export function listedFacts(caps: readonly CapabilityName[]): ModelCapabilityFacts {
  const ordered = CAPABILITY_NAMES.filter((cap) => caps.includes(cap));
  return {
    caps: ordered,
    knownCaps: [...CAPABILITY_NAMES],
    evidence: CAPABILITY_NAMES.map(
      (capability): CapabilityEvidence => ({
        capability,
        state: ordered.includes(capability) ? 'yes' : 'no',
        source: 'explicit',
      })
    ),
  };
}

/**
 * [#459] Facts as go-llm explains a model with no list: `yes` from the type
 * (or `source`), and every other capability not verified.
 */
export function derivedFacts(
  yes: readonly CapabilityName[],
  source: CapabilityEvidence['source'] = 'type'
): ModelCapabilityFacts {
  const ordered = CAPABILITY_NAMES.filter((cap) => yes.includes(cap));
  return {
    caps: ordered,
    knownCaps: ordered,
    evidence: CAPABILITY_NAMES.map(
      (capability): CapabilityEvidence =>
        ordered.includes(capability)
          ? { capability, state: 'yes', source }
          : { capability, state: 'unknown', source: 'none' }
    ),
  };
}
