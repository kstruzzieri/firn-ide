import {
  CAPABILITY_NAMES,
  type CapabilityEvidence,
  type CapabilityName,
  type ModelCapabilityFacts,
} from '../../types/golem';
import { TYPE_DERIVED_CAPABILITIES, type RouteChange } from '../../types/golemConfig';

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

/**
 * [#459] A route change whose exposure differs from what its model type
 * derives, staged as the user's assertion (the checklist was edited), as
 * apply_gates_test.go's assertIfEdited stages it. An explicit
 * `assertCapabilities` key in `over`, undefined included, is left as given.
 */
export function assertIfEdited<T extends RouteChange>(change: T, over: object = {}): T {
  if ('assertCapabilities' in over) return change;
  const derived = TYPE_DERIVED_CAPABILITIES[change.modelFacts.type];
  const edited =
    change.exposedCaps.length !== derived.length ||
    change.exposedCaps.some((cap) => !derived.includes(cap));
  return edited ? { ...change, assertCapabilities: [...change.exposedCaps] } : change;
}
