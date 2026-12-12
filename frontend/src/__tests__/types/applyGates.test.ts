/**
 * #493: the frontend half of the shared gate fixture
 * (internal/ai/testdata/apply_gates). apply_gates_test.go runs the same cases
 * through Apply; here the same projections run through what the editor and
 * the Golem model picker read, so the picker never offers a model Apply would
 * refuse and both ends ask about the same use cases.
 */

import fs from 'fs';
import path from 'path';
import {
  CAPABILITY_NAMES,
  parseSettingsProjection,
  type CapabilityName,
  type ModelProjection,
  type ModelType,
} from '../../types/golem';
import {
  KeyVault,
  USE_CASE_FLOORS,
  affectedUseCases,
  cleanDraft,
  exposureAfter,
  answersOf,
  floorShortfalls,
  routeFactsOf,
  governedUseCasesOf,
  projectDraft,
  stageChange,
  touchedUseCasesOf,
  type DraftBaseProjection,
  type RouteChange,
} from '../../types/golemConfig';
import { golemModelVerdict } from '../../components/GolemConfig/golemModel';

const fixtureDir = path.resolve(__dirname, '../../../../internal/ai/testdata/apply_gates');
const read = <T>(name: string): T =>
  JSON.parse(fs.readFileSync(path.join(fixtureDir, name), 'utf8')) as T;

interface GateCase {
  name: string;
  base: string;
  useCase: string;
  card: { provider: string; model: string; type: ModelType; exposedCaps: CapabilityName[] };
  /** [#459] Whether the change carries the user's assertion, as the editor decides it. */
  asserts: boolean;
  touched: string[];
  asks: string[];
  refused: string[];
  picker: string[];
  refusedForEveryCard?: string;
  /** #512: use case → the capabilities its route runs with once the change is applied. */
  exposed?: Record<string, CapabilityName[]>;
}

const { cases } = read<{ cases: GateCase[] }>('cases.json');
const projections = read<Record<string, unknown>>('projections.json');

const baseOf = (name: string): DraftBaseProjection => {
  const { routes, models } = parseSettingsProjection(projections[name]);
  return { routes, models };
};

/** What a model type derives (go-llm's type floor, openai-compat). */
const derivedOf = (type: ModelType): CapabilityName[] =>
  type === 'embedding' ? ['embed'] : ['chat', 'generate', 'stream'];

/**
 * The change the editor stages for the card, before any acknowledgement, as
 * apply_gates_test.go stages it (#459): the card's projected evidence when the
 * base holds the model, else what its type gives offline (yes only, nothing
 * else known); it carries the user's assertion exactly where the case says
 * so (`asserts`), never inferred from the type.
 */
const changeOf = (
  { useCase, card, asserts, base: baseName }: GateCase,
  base: DraftBaseProjection
): RouteChange => {
  if (typeof asserts !== 'boolean') throw new Error(`case for ${useCase}: asserts is required`);
  const exposedCaps = CAPABILITY_NAMES.filter((cap) => card.exposedCaps.includes(cap));
  const projected = base.models.find(
    (model) => model.provider === card.provider && model.modelName === card.model
  );
  const derived = derivedOf(card.type);
  return {
    kind: 'route',
    useCase,
    modelFacts: { provider: card.provider, model: card.model, type: card.type },
    capabilityFacts:
      projected === undefined
        ? { caps: derived, knownCaps: derived }
        : routeFactsOf(
            projected,
            card.type,
            parseSettingsProjection(projections[baseName]).providers.find(
              (row) => row.name === card.provider
            )?.apiFormat
          ),
    exposedCaps,
    ...(asserts ? { assertCapabilities: exposedCaps } : {}),
    thinkMode: '',
    confirmUnknown: false,
  };
};

const sorted = (values: Iterable<string>): string[] => [...values].sort();

describe('the shared gate fixture', () => {
  it.each(cases.map((gate) => [gate.name, gate] as const))('%s', (_name, gate) => {
    const base = baseOf(gate.base);
    const draft = cleanDraft();
    const change = changeOf(gate, base);

    expect(sorted(touchedUseCasesOf(base, [change]))).toEqual(gate.touched);

    // The acknowledgement the editor asks for, and the one Apply sends.
    const asks = affectedUseCases(base, draft, change).filter(
      (useCase) => !USE_CASE_FLOORS.has(useCase)
    );
    expect(sorted(asks)).toEqual(gate.asks);
    const [sent] = projectDraft(base, stageChange(draft, change, new KeyVault(new Map())))
      .changes as RouteChange[];
    expect(sent.confirmUnknownUseCases).toEqual(gate.asks.length > 0 ? gate.asks : undefined);

    // The picker's verdict for the card.
    const short = floorShortfalls(answersOf(change), governedUseCasesOf(base, draft, change));
    expect(sorted(new Set(short.flatMap(({ useCases }) => useCases)))).toEqual(gate.picker);
    const card = { type: gate.card.type } as ModelProjection;
    expect(golemModelVerdict(card, short).eligible).toBe(gate.picker.length === 0);
    if (gate.refusedForEveryCard === undefined) expect(gate.picker).toEqual(gate.refused);

    // #512: what each routing row shows — its own staged change's exposure,
    // else its applied role's after the draft — is what Apply writes.
    if (gate.exposed !== undefined) {
      const { changes } = projectDraft(base, stageChange(draft, change, new KeyVault(new Map())));
      for (const [useCase, want] of Object.entries(gate.exposed)) {
        const own = changes.find(
          (staged): staged is RouteChange => staged.kind === 'route' && staged.useCase === useCase
        );
        const role = base.routes.find((route) => route.useCase === useCase)?.role;
        const applied = base.models.find((model) => model.role === role);
        const shown =
          own?.exposedCaps ?? (applied === undefined ? [] : exposureAfter(base, changes, applied));
        expect({ useCase, exposed: [...shown] }).toEqual({ useCase, exposed: want });
      }
    }
  });
});
