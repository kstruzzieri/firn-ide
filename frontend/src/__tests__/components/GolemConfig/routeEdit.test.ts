import {
  abilitiesLine,
  assertedOf,
  declaredWindow,
  generateRoleName,
  fallbackPreview,
  editReachOf,
  noteOf,
  pendingOf,
  snapshotOf,
  type Seed,
  usedByOf,
} from '../../../components/GolemConfig/routeEdit';
import { CAPABILITY_NAMES, type CapabilityName, type ModelProjection } from '../../../types/golem';
import {
  cleanDraft,
  KeyVault,
  editReachFor,
  stageChange,
  type DraftBaseProjection,
  type RouteChange,
} from '../../../types/golemConfig';
import { listedFacts } from '../../helpers/capabilityFacts';

const model = (over: Partial<ModelProjection> = {}): ModelProjection => ({
  role: 'chat-role',
  modelName: 'gpt-5-mini',
  provider: 'hosted',
  type: 'dense',
  effectiveCapabilities: ['chat', 'stream'],
  capabilityFacts: listedFacts(['chat', 'stream']),
  exposedCapabilities: ['chat', 'stream'],
  thinkMode: '',
  routedUseCases: ['chat'],
  hasThinkTags: false,
  hasSlots: false,
  hasPrice: false,
  hasQualityCtxCeiling: false,
  removable: false,
  ...over,
});

const seed = (over: Partial<Seed> = {}): Seed => ({
  provider: 'hosted',
  defined: model(),
  manual: null,
  exposed: ['chat', 'stream'],
  think: '',
  ackUnknown: false,
  ackDrops: false,
  ...over,
});

/**
 * One seed per facet `snapshotOf` compares, each differing from `base` in
 * exactly that facet, plus the two states that must NOT count as edits (a
 * second role on the same selector; a Think value left behind an unticked
 * `thinking`).
 */
const base = seed();
const variants: Record<string, Seed> = {
  base,
  otherRoleSameFacts: seed({ defined: model({ role: 'completion-role', routedUseCases: [] }) }),
  // The picker's one card for a selector may carry another role's resolved set.
  otherRoleOtherCaps: seed({
    defined: model({
      role: 'completion-role',
      routedUseCases: [],
      capabilityFacts: listedFacts(['chat', 'stream', 'tool_call']),
    }),
  }),
  inactiveThink: seed({ think: 'auto' }),
  provider: seed({ provider: 'lan', defined: model({ provider: 'lan' }) }),
  otherModel: seed({ defined: model({ role: 'other-role', modelName: 'gpt-5' }) }),
  sameNameTwin: seed({ defined: model({ role: 'twin-role', parameters: '7B' }) }),
  // 256000 and 262144 both format as "256K ctx": the picker keeps two cards.
  ctxDecimal: seed({ defined: model({ role: 'dec-role', contextWindow: 256000 }) }),
  ctxBinary: seed({ defined: model({ role: 'bin-role', contextWindow: 262144 }) }),
  // Two embedding twins differing in dimensions only.
  dims768: seed({ defined: model({ role: 'd768', type: 'embedding', dimensions: 768 }) }),
  dims1024: seed({ defined: model({ role: 'd1024', type: 'embedding', dimensions: 1024 }) }),
  // The same name on another provider is another model: the Provider clause says so.
  otherProviderSameName: seed({
    provider: 'lan',
    defined: model({ role: 'lan-role', provider: 'lan', parameters: '7B' }),
  }),
  declaredSameName: seed({
    defined: null,
    manual: { model: 'gpt-5-mini', type: 'dense', caps: ['chat', 'stream'] },
  }),
  declaredOtherType: seed({
    defined: null,
    manual: { model: 'gpt-5-mini', type: 'moe', caps: ['chat', 'stream'] },
  }),
  declaredNoType: seed({
    defined: null,
    manual: { model: 'gpt-5-mini', type: '', caps: ['chat', 'stream'] },
  }),
  declaredMoreCaps: seed({
    defined: null,
    manual: { model: 'gpt-5-mini', type: 'dense', caps: ['chat', 'stream', 'tool_call'] },
  }),
  // [#506] The declare form's Context window: a number, another number, text
  // that is no number, and the list card the first one repeats.
  declaredWindow: seed({
    defined: null,
    manual: {
      model: 'gpt-5-mini',
      type: 'dense',
      caps: ['chat', 'stream'],
      contextWindow: '32768',
    },
  }),
  declaredOtherWindow: seed({
    defined: null,
    manual: {
      model: 'gpt-5-mini',
      type: 'dense',
      caps: ['chat', 'stream'],
      contextWindow: '65536',
    },
  }),
  declaredBadWindow: seed({
    defined: null,
    manual: { model: 'gpt-5-mini', type: 'dense', caps: ['chat', 'stream'], contextWindow: '32k' },
  }),
  listedWindow: seed({ defined: model({ role: 'sized-role', contextWindow: 32768 }) }),
  exposure: seed({ exposed: ['chat', 'stream', 'tool_call'] }),
  thinkOn: seed({ exposed: ['chat', 'stream', 'thinking'], think: 'auto' }),
  thinkOnDefault: seed({ exposed: ['chat', 'stream', 'thinking'] }),
  ackUnknown: seed({ ackUnknown: true }),
  ackDrops: seed({ ackDrops: true }),
  nothing: seed({ provider: '', defined: null, exposed: [] }),
  providerOnly: seed({ defined: null, exposed: [] }),
  // Assign on a floor-less use case, no provider: declare a name, then clear it.
  declaredNoName: seed({
    provider: '',
    defined: null,
    manual: { model: '', type: '', caps: [] },
    exposed: [],
  }),
};

describe('routeEdit', () => {
  it('names a pending change exactly when the snapshots differ, for every pair of states', () => {
    const names = Object.keys(variants);
    for (const a of names) {
      for (const b of names) {
        const now = variants[a];
        const was = variants[b];
        const differs = snapshotOf(now, 'stage') !== snapshotOf(was, 'row');
        const named = pendingOf(now, was).length > 0;
        expect({ now: a, was: b, named }).toEqual({ now: a, was: b, named: differs });
      }
    }
  });

  it('compares model facts, never the role: a second role on the same selector is no edit', () => {
    expect(snapshotOf(variants.otherRoleSameFacts, 'stage')).toBe(snapshotOf(base, 'row'));
    expect(pendingOf(variants.otherRoleSameFacts, base)).toEqual([]);
    // …unless the card carries another role's resolved capabilities.
    expect(pendingOf(variants.otherRoleOtherCaps, base)).toEqual(['Declares: + tool_call']);
  });

  it('keeps a Think behind an unexposed thinking unless thinking was actually removed', () => {
    // [#311] go-llm ties think_mode to no capability, so a row can hold `auto`
    // behind an unexposed thinking. Untouched is untouched: nothing pending.
    expect(pendingOf(variants.inactiveThink, variants.inactiveThink)).toEqual([]);
    expect(snapshotOf(variants.inactiveThink, 'stage', variants.inactiveThink)).toBe(
      snapshotOf(variants.inactiveThink, 'row')
    );
    // Neither side exposes thinking, so a differing mode is kept and NAMED (a
    // model chosen above brings its own authored mode), never read as cleared.
    expect(pendingOf(variants.inactiveThink, base)).toEqual(['Think mode: Auto (was Default)']);
    expect(pendingOf(base, variants.inactiveThink)).toEqual(['Think mode: Default (was Auto)']);
  });

  it('says what Done clears when thinking is unticked, and what the select reads while it is on', () => {
    expect(pendingOf(base, variants.thinkOn)).toEqual([
      'Capabilities: − thinking',
      'Think mode: cleared (was Auto)',
    ]);
    expect(pendingOf(variants.thinkOnDefault, variants.thinkOn)).toEqual([
      'Think mode: Default (was Auto)',
    ]);
    expect(pendingOf(variants.thinkOn, variants.thinkOnDefault)).toEqual([
      'Think mode: Auto (was Default)',
    ]);
  });

  it('tells two same-named list models apart by their facts, raw when the lines read alike', () => {
    expect(pendingOf(variants.sameNameTwin, base)).toEqual(['Model: gpt-5-mini 7B (was —)']);
    expect(pendingOf(base, variants.sameNameTwin)).toEqual(['Model: gpt-5-mini — (was 7B)']);
    expect(pendingOf(variants.ctxDecimal, base)).toEqual(['Model: gpt-5-mini 256K ctx (was —)']);
    expect(snapshotOf(variants.ctxBinary, 'stage')).not.toBe(
      snapshotOf(variants.ctxDecimal, 'row')
    );
    expect(pendingOf(variants.ctxBinary, variants.ctxDecimal)).toEqual([
      'Model: gpt-5-mini 262,144 ctx (was 256,000 ctx)',
    ]);
    expect(pendingOf(variants.dims1024, variants.dims768)).toEqual([
      'Model: gpt-5-mini 1024 dim (was 768 dim)',
    ]);
    // Another provider's same-named model: one clause, the model implied — its
    // facts, declaration and type included.
    expect(pendingOf(variants.otherProviderSameName, base)).toEqual(['Provider: lan (was hosted)']);
    expect(pendingOf(variants.provider, variants.otherRoleOtherCaps)).toEqual([
      'Provider: lan (was hosted)',
    ]);
    expect(pendingOf(variants.provider, variants.declaredOtherType)).toEqual([
      'Provider: lan (was hosted)',
    ]);
  });

  it('reads a hand declaration that repeats a list model as clean: Done would stage the same', () => {
    expect(snapshotOf(variants.declaredSameName, 'stage')).toBe(snapshotOf(base, 'row'));
    expect(pendingOf(variants.declaredSameName, base)).toEqual([]);
    expect(pendingOf(variants.declaredOtherType, base)).toEqual([
      'Type: Mixture of experts (was Dense)',
    ]);
    expect(pendingOf(variants.declaredNoType, base)).toEqual(['Type: — (was Dense)']);
    expect(pendingOf(variants.declaredMoreCaps, base)).toEqual(['Declares: + tool_call']);
    expect(pendingOf(variants.declaredSameName, variants.declaredMoreCaps)).toEqual([
      'Declares: − tool_call',
    ]);
    // Provenance words the clause once the facts differ.
    expect(pendingOf(variants.declaredSameName, variants.sameNameTwin)).toEqual([
      'Model: gpt-5-mini declared by hand (was 7B)',
    ]);
    expect(pendingOf(variants.sameNameTwin, variants.declaredSameName)).toEqual([
      'Model: gpt-5-mini 7B (was declared by hand)',
    ]);
  });

  it('[#506] reads a declared context window as a model fact, named for its own field', () => {
    // A declaration repeating a list card's window stages the same facts.
    expect(snapshotOf(variants.declaredWindow, 'stage')).toBe(
      snapshotOf(variants.listedWindow, 'row')
    );
    expect(pendingOf(variants.declaredWindow, variants.listedWindow)).toEqual([]);
    // Between two declarations of one model, the field is the only fact.
    expect(pendingOf(variants.declaredWindow, variants.declaredSameName)).toEqual([
      'Context window: 32,768 (was —)',
    ]);
    expect(pendingOf(variants.declaredSameName, variants.declaredWindow)).toEqual([
      'Context window: — (was 32,768)',
    ]);
    expect(pendingOf(variants.declaredOtherWindow, variants.declaredWindow)).toEqual([
      'Context window: 65,536 (was 32,768)',
    ]);
    // Text that is no window is still an edit, so Done is offered and refuses it.
    expect(pendingOf(variants.declaredBadWindow, variants.declaredSameName)).toEqual([
      'Context window: 32k (was —)',
    ]);
    // The window does not hide what else the declaration changes.
    const wider = seed({
      defined: null,
      manual: {
        model: 'gpt-5-mini',
        type: 'dense',
        caps: ['chat', 'stream', 'tool_call'],
        contextWindow: '32768',
      },
    });
    expect(pendingOf(wider, variants.declaredSameName)).toEqual([
      'Context window: 32,768 (was —)',
      'Declares: + tool_call',
    ]);
    // Against a list card, the Model clause carries the declared window.
    expect(pendingOf(variants.declaredWindow, base)).toEqual([
      'Model: gpt-5-mini declared by hand · 32K ctx (was —)',
    ]);
    expect(pendingOf(variants.declaredOtherWindow, variants.listedWindow)).toEqual([
      'Model: gpt-5-mini declared by hand · 64K ctx (was 32K ctx)',
    ]);
    // A blank field is no window: the same as a declaration without the field.
    const blank = seed({
      defined: null,
      manual: { model: 'gpt-5-mini', type: 'dense', caps: ['chat', 'stream'], contextWindow: '  ' },
    });
    expect(pendingOf(blank, variants.declaredSameName)).toEqual([]);
  });

  it('lets the Model clause carry another model’s facts and type: no Declares or Type clause for a pick', () => {
    expect(pendingOf(variants.otherModel, base)).toEqual(['Model: gpt-5 (was gpt-5-mini)']);
    expect(pendingOf(variants.declaredMoreCaps, variants.otherModel)).toEqual([
      'Model: gpt-5-mini (was gpt-5)',
    ]);
    expect(
      pendingOf(seed({ defined: model({ role: 'moe-role', modelName: 'mix', type: 'moe' }) }), base)
    ).toEqual(['Model: mix (was gpt-5-mini)']);
  });

  it('reads the placeholders for an empty editor', () => {
    expect(pendingOf(variants.nothing, base)).toEqual([
      'Provider: — (was hosted)',
      'Model: — (was gpt-5-mini)',
      'Capabilities: − chat, stream',
    ]);
    expect(pendingOf(variants.providerOnly, variants.nothing)).toEqual([
      'Provider: hosted (was —)',
    ]);
    // Assigning a thinking model onto an unbound row: the row showed no Think.
    expect(pendingOf(variants.thinkOn, variants.nothing)).toEqual([
      'Provider: hosted (was —)',
      'Model: gpt-5-mini (was —)',
      'Capabilities: + chat, stream, thinking',
      'Think mode: Auto (was —)',
    ]);
    // An empty declare form with nothing chosen stages nothing either: clean.
    expect(snapshotOf(variants.declaredNoName, 'stage')).toBe(snapshotOf(variants.nothing, 'row'));
    expect(pendingOf(variants.declaredNoName, variants.nothing)).toEqual([]);
  });

  it('names each side a checklist gains or loses, and the Think a hidden select would clear', () => {
    expect(pendingOf(variants.exposure, variants.thinkOn)).toEqual([
      'Capabilities: + tool_call',
      'Capabilities: − thinking',
      'Think mode: cleared (was Auto)',
    ]);
  });

  it('names the acknowledgements both ways', () => {
    expect(pendingOf(variants.ackUnknown, base)).toEqual(['Apply anyway: acknowledged']);
    expect(pendingOf(base, variants.ackUnknown)).toEqual(['Apply anyway: not acknowledged']);
    expect(pendingOf(variants.ackDrops, base)).toEqual(['Removal: acknowledged']);
    expect(pendingOf(base, variants.ackDrops)).toEqual(['Removal: not acknowledged']);
  });
});

describe('declaredWindow', () => {
  it.each([
    [undefined, undefined],
    ['', undefined],
    ['   ', undefined],
    ['32768', 32768],
    [' 32768 ', 32768],
    ['32,768', 32768],
    [' 1,048,576 ', 1048576],
    ['2,147,483,647', 2147483647],
    ['1', 1],
    ['2147483647', 2147483647],
  ])('reads %p as %p', (text, want) => {
    expect(declaredWindow(text)).toBe(want);
  });

  // The range the backend accepts (internal/ai/settings_apply.go: 1 to
  // maxModelFactNumber), with no unit, sign, point, exponent or malformed grouping.
  it.each([
    '0',
    '-1',
    '2.5',
    '2147483648',
    '2,147,483,648',
    '32k',
    '32,76',
    '1,,000',
    ',123',
    '123,',
    '1234,567',
    '1e5',
    '+5',
    '0x10',
  ])('refuses %p', (text) => {
    expect(declaredWindow(text)).toBeNull();
  });
});

describe('card helpers', () => {
  it('assertedOf is exposed minus declared, canonical', () => {
    expect(assertedOf(['thinking', 'chat', 'tool_call'], ['chat', 'stream'])).toEqual([
      'tool_call',
      'thinking',
    ]);
    expect(assertedOf(['chat'], ['chat'])).toEqual([]);
  });
  it('usedByOf lists the use cases routed to any of the roles, sorted and unique', () => {
    const routes = [
      { useCase: 'reasoning', role: 'cloud-pro' },
      { useCase: 'analysis', role: 'cloud-pro' },
      { useCase: 'chat', role: 'general' },
      { useCase: 'analysis', role: 'cloud-pro' },
    ];
    expect(usedByOf(routes, ['cloud-pro'])).toEqual(['analysis', 'reasoning']);
    expect(usedByOf(routes, ['general', 'cloud-pro'])).toEqual(['analysis', 'chat', 'reasoning']);
    expect(usedByOf(routes, ['judge'])).toEqual([]);
    // UTF-8 byte order: 'xＡ' (U+FF21, EF BC A1) sorts before 'x😀' (U+1F600, F0 9F 98 80)
    // in UTF-8, but after in UTF-16 (surrogate D83D < FF21)
    const routes2 = [
      { useCase: 'x\u{1F600}', role: 'r' },
      { useCase: 'xＡ', role: 'r' },
    ];
    expect(usedByOf(routes2, ['r'])).toEqual(['xＡ', 'x\u{1F600}']);
  });
  it('editReachOf splits who else an edit reaches into users, fallbacks and defined roles (#307, #349)', () => {
    // On gpt-5: agent-role routes agent (and planning, through planning-role's
    // fallback) and spare-role routes nothing. analysis is already staged onto
    // gpt-5; chat joins it with an exposure both roles lack, which the
    // coalesced group writes to every role on the selector.
    const GPT5: CapabilityName[] = ['chat', 'stream', 'tool_call'];
    const onGpt5 = (role: string, routedUseCases: string[]) =>
      model({ role, modelName: 'gpt-5', routedUseCases });
    const base: DraftBaseProjection = {
      routes: [
        { useCase: 'agent', role: 'agent-role' },
        { useCase: 'analysis', role: 'analysis-role' },
        { useCase: 'chat', role: 'chat-role' },
        { useCase: 'planning', role: 'planning-role' },
      ],
      models: [
        onGpt5('agent-role', ['agent', 'planning']),
        onGpt5('spare-role', []),
        model({ role: 'analysis-role', modelName: 'gpt-4o', routedUseCases: ['analysis'] }),
        model(),
        model({
          role: 'planning-role',
          modelName: 'gpt-4',
          routedUseCases: ['planning'],
          fallbacks: ['agent-role'],
        }),
      ],
    };
    const join = (useCase: string): RouteChange => ({
      kind: 'route',
      useCase,
      modelFacts: { provider: 'hosted', model: 'gpt-5', type: 'dense' },
      capabilityFacts: { caps: GPT5, knownCaps: [...CAPABILITY_NAMES] },
      exposedCaps: GPT5,
      assertCapabilities: GPT5, // [#459] an exposure the roles lack: the user's edit
      thinkMode: '',
      confirmUnknown: false,
    });
    const clean = cleanDraft('0'.repeat(64));
    // Alone on gpt-5, chat's join writes its list to both roles.
    expect(editReachOf(editReachFor(base, clean, join('chat')), 'chat')).toEqual({
      model: 'gpt-5',
      uses: ['agent'],
      fallsBack: ['planning'],
      definedAs: ['spare-role'],
    });
    // analysis staged onto gpt-5 first with another exposure: chat's values
    // become the group's, so analysis changes with it and is named.
    const peer = { ...join('analysis'), exposedCaps: ['chat', 'stream'] as CapabilityName[] };
    const draft = stageChange(clean, peer, new KeyVault(new Map()));
    expect(editReachOf(editReachFor(base, draft, join('chat')), 'chat')).toEqual({
      model: 'gpt-5',
      uses: ['agent', 'analysis'],
      fallsBack: ['planning'],
      definedAs: ['spare-role'],
    });
    // The same values as the peer's change nothing the draft does not already show.
    const same = stageChange(clean, join('analysis'), new KeyVault(new Map()));
    expect(editReachOf(editReachFor(base, same, join('chat')), 'chat')).toBeUndefined();
    // Nothing projected, nothing reached.
    expect(editReachOf(undefined, 'chat')).toBeUndefined();
  });
  it('abilitiesLine joins with spaces and never reads empty', () => {
    expect(abilitiesLine(['tool_call', 'chat', 'stream'])).toBe('tool_call chat stream');
    expect(abilitiesLine([])).toBe('—');
  });
  it('noteOf takes the first note in the order given', () => {
    expect(
      noteOf([
        { role: 'general', description: 'G' },
        { role: 'agent', description: 'A' },
      ])
    ).toBe('G');
    expect(noteOf([])).toBeUndefined();
  });
});

it('deduplicates without splitting a UTF-8 character', () => {
  const use = 'é'.repeat(127) + 'a';
  expect(generateRoleName(use, new Set(['é'.repeat(127) + '-m']))).toBe('é'.repeat(126) + '-m-2');
});
it('distinguishes cycles, missing roles, and incompatible fallback kinds', () => {
  const first = model({ role: 'a', fallbacks: ['b'] });
  const last = model({ role: 'b', fallbacks: ['a'] });
  expect(fallbackPreview(first, [first, last], 'dense').error).toMatch(/cycle/);
  expect(fallbackPreview(first, [first], 'dense').error).toMatch(/Unknown/);
  expect(fallbackPreview(first, [first, last], 'embedding').error).toMatch(/Incompatible/);
});

it('keeps independent exposure changes when the fork summary already names the destination', () => {
  const next = seed({
    provider: 'remote',
    defined: model({ provider: 'remote', modelName: 'another' }),
    exposed: ['chat', 'stream', 'tool_call'],
  });
  expect(pendingOf(next, base, base, true)).toEqual(['Capabilities: + tool_call']);
});

it('previews each fallback role once in depth-first order, including shared selectors', () => {
  const source = model({ fallbacks: ['first', 'second', 'deep'] });
  const first = model({ role: 'first', fallbacks: ['deep'] });
  const second = model({ role: 'second' });
  const deep = model({ role: 'deep' });
  expect(fallbackPreview(source, [source, first, second, deep], 'dense')).toEqual({
    chain: [first, deep, second],
    error: '',
  });
});
