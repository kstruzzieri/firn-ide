import fs from 'fs';
import path from 'path';
import listingReasons from '../../../../internal/ai/testdata/listing_reasons.json';
import {
  LISTING_FAILURE_REASONS,
  MAX_LISTING_MODELS,
  parseSettingsProjection,
  parseSettingsReloadResult,
  GolemContractError,
  type SettingsProjection,
  FORBIDDEN_IDENTIFIER_RUNES,
  FORBIDDEN_PROSE_RUNES,
} from '../../types/golem';

const validProjection = (): Record<string, unknown> => ({
  state: 'ready',
  sourceOrigin: 'user_config',
  revision: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
  readOnly: false,
  editable: true,
  routes: [
    { useCase: 'agent', role: 'agent-m' },
    { useCase: 'chat', role: 'agent-m' },
  ],
  models: [
    {
      role: 'agent-m',
      modelName: 'wire-model',
      provider: 'hosted',
      type: 'dense',
      parameters: '7b',
      contextWindow: 32768,
      dimensions: 1536,
      effectiveCapabilities: ['chat', 'stream', 'tool_call'],
      capabilityFacts: {
        caps: ['chat', 'stream', 'tool_call'],
        knownCaps: ['chat', 'generate', 'stream', 'embed', 'tool_call', 'thinking', 'insert'],
        evidence: [
          { capability: 'chat', state: 'yes', source: 'explicit' },
          { capability: 'generate', state: 'no', source: 'explicit' },
          { capability: 'stream', state: 'yes', source: 'explicit' },
          { capability: 'embed', state: 'no', source: 'explicit' },
          { capability: 'tool_call', state: 'yes', source: 'explicit' },
          { capability: 'thinking', state: 'no', source: 'explicit' },
          { capability: 'insert', state: 'no', source: 'explicit' },
        ],
      },
      exposedCapabilities: ['chat', 'stream', 'tool_call'],
      thinkMode: '',
      routedUseCases: ['agent', 'chat'],
      hasThinkTags: false,
      hasSlots: false,
      hasPrice: false,
      hasQualityCtxCeiling: false,
      removable: false,
    },
  ],
  providers: [
    {
      name: 'hosted',
      endpoint: 'https://api.example.com:8443/v1',
      classification: 'remote',
      apiFormat: 'openai-compat',
      credentialState: 'available',
      credentialSource: 'file',
      keyMigratable: false,
    },
  ],
  diagnostics: [],
});

type SettingsDiagnosticMappingCase = {
  input: string;
  output: string;
  keepSubject: boolean;
  blocking: boolean;
};

const settingsDiagnosticMappingCases = JSON.parse(
  fs.readFileSync(
    path.resolve(__dirname, '../../../../internal/ai/testdata/settings_diagnostic_mapping.json'),
    'utf8'
  )
) as SettingsDiagnosticMappingCase[];

// The prose scrub is the identifier scrub with exactly one rune let through.
describe('FORBIDDEN_PROSE_RUNES', () => {
  it('lets the zero width joiner through and nothing else the identifier rule forbids', () => {
    expect(FORBIDDEN_PROSE_RUNES.test('Pair \u{1F469}\u200D\u{1F4BB} ready.')).toBe(false);
    expect(FORBIDDEN_IDENTIFIER_RUNES.test('\u200D')).toBe(true);
    for (const rune of ['\u202E', '\u0085', '\u200B', '\u200C', '\u{E007F}']) {
      expect(FORBIDDEN_PROSE_RUNES.test(`a${rune}b`)).toBe(true);
    }
    // A joiner beside a forbidden rune hides nothing.
    expect(FORBIDDEN_PROSE_RUNES.test('\u200D\u202E')).toBe(true);
  });
});

describe('parseSettingsProjection', () => {
  it('accepts a full valid projection', () => {
    const p: SettingsProjection = parseSettingsProjection(validProjection());
    expect(p.state).toBe('ready');
    expect(p.providers[0].classification).toBe('remote');
  });

  it('reads a capability override back, and an absent one as none', () => {
    // #335: the projection names the role's EXPLICIT override beside the
    // folded exposure, so the editor can tell an owner from a deriving sibling.
    expect(parseSettingsProjection(validProjection()).models[0].capabilityOverride).toBe(undefined);
    const value = validProjection();
    (value.models as Record<string, unknown>[])[0].capabilityOverride = [
      'chat',
      'stream',
      'tool_call',
    ];
    expect(parseSettingsProjection(value).models[0].capabilityOverride).toEqual([
      'chat',
      'stream',
      'tool_call',
    ]);
  });

  it('reads a fallback chain back, and an absent one as none', () => {
    // #311: the role's own authored chain, in order, so the editor can name how
    // a use case reaches a model it never routes to directly.
    expect(parseSettingsProjection(validProjection()).models[0].fallbacks).toBe(undefined);
    const value = validProjection();
    (value.models as Record<string, unknown>[])[0].fallbacks = ['pro-m', 'mimo-m'];
    expect(parseSettingsProjection(value).models[0].fallbacks).toEqual(['pro-m', 'mimo-m']);
  });

  it('accepts only sorted, unique, safe fallback parents when present', () => {
    const value = validProjection();
    const role = (value.models as Record<string, unknown>[])[0];
    role.fallbackFor = ['agent', 'judge'];
    expect(parseSettingsProjection(value).models[0].fallbackFor).toEqual(['agent', 'judge']);
    for (const invalid of [null, [], ['judge', 'agent'], ['agent', 'agent'], ['a\u202Eb']]) {
      role.fallbackFor = invalid;
      expect(() => parseSettingsProjection(value)).toThrow(GolemContractError);
    }
  });

  it('reads the price and quality ceiling facts back, each on its own', () => {
    // #480: go-llm clears both when a model change moves the role, so the
    // route editor reads them; a swapped pair must not pass.
    for (const [hasPrice, hasQualityCtxCeiling] of [
      [true, false],
      [false, true],
    ]) {
      const value = validProjection();
      Object.assign((value.models as Record<string, unknown>[])[0], {
        hasPrice,
        hasQualityCtxCeiling,
      });
      const model = parseSettingsProjection(value).models[0];
      expect([model.hasPrice, model.hasQualityCtxCeiling]).toEqual([
        hasPrice,
        hasQualityCtxCeiling,
      ]);
    }
  });

  it('accepts a store Firn has not checked yet, and a provider whose stored key it has not looked up', () => {
    // #435: the Go side projects these before its first store probe.
    const value = validProjection();
    value.credentialStore = { backend: 'secret_service', state: 'unchecked' };
    const row = (value.providers as Record<string, unknown>[])[0];
    row.credentialState = 'store_unchecked';
    row.credentialSource = 'none';
    const p = parseSettingsProjection(value);
    expect(p.credentialStore).toEqual({ backend: 'secret_service', state: 'unchecked' });
    expect(p.providers[0].credentialState).toBe('store_unchecked');
  });

  it.each([
    [
      'unknown state',
      (v: Record<string, unknown>) => {
        v.state = 'weird';
      },
    ],
    [
      'unknown sourceOrigin',
      (v: Record<string, unknown>) => {
        v.sourceOrigin = 'somewhere';
      },
    ],
    [
      'null collections',
      (v: Record<string, unknown>) => {
        v.routes = null;
      },
    ],
    [
      'missing collections',
      (v: Record<string, unknown>) => {
        delete v.diagnostics;
      },
    ],
    [
      'null nested capabilities',
      (v: Record<string, unknown>) => {
        (v.models as Record<string, unknown>[])[0].effectiveCapabilities = null;
      },
    ],
    [
      'missing nested key',
      (v: Record<string, unknown>) => {
        delete (v.routes as Record<string, unknown>[])[0].useCase;
      },
    ],
    [
      'unknown classification',
      (v: Record<string, unknown>) => {
        (v.providers as Record<string, unknown>[])[0].classification = 'lan';
      },
    ],
    [
      'unknown credentialState',
      (v: Record<string, unknown>) => {
        (v.providers as Record<string, unknown>[])[0].credentialState = 'maybe';
      },
    ],
    [
      'unknown capability',
      (v: Record<string, unknown>) => {
        (v.models as Record<string, unknown>[])[0].effectiveCapabilities = ['chat', 'telepathy'];
      },
    ],
    [
      'eight capabilities',
      (v: Record<string, unknown>) => {
        (v.models as Record<string, unknown>[])[0].effectiveCapabilities = [
          'chat',
          'chat',
          'chat',
          'chat',
          'chat',
          'chat',
          'chat',
          'chat',
        ];
      },
    ],
    [
      'unknown diagnostic code',
      (v: Record<string, unknown>) => {
        v.diagnostics = [{ code: 'future_code', subjectKind: '', subjectName: '', blocking: true }];
      },
    ],
    [
      'empty provider name',
      (v: Record<string, unknown>) => {
        (v.providers as Record<string, unknown>[])[0].name = '';
      },
    ],
    [
      'oversized routes',
      (v: Record<string, unknown>) => {
        v.routes = Array.from({ length: 257 }, (_, i) => ({ useCase: `u${i}`, role: 'r' }));
      },
    ],
    [
      'oversized endpoint',
      (v: Record<string, unknown>) => {
        (v.providers as Record<string, unknown>[])[0].endpoint = `http://h/${'a'.repeat(1024)}`;
      },
    ],
    [
      'non-ASCII endpoint host',
      (v: Record<string, unknown>) => {
        (v.providers as Record<string, unknown>[])[0].endpoint = 'http://ex\u0430mple.com';
      },
    ],
    [
      'identifier over byte bound via multibyte',
      (v: Record<string, unknown>) => {
        (v.routes as Record<string, unknown>[])[0].role = 'é'.repeat(129); // 258 UTF-8 bytes
      },
    ],
    [
      'unknown top-level key',
      (v: Record<string, unknown>) => {
        v.extra = 1;
      },
    ],
    [
      'unknown provider key',
      (v: Record<string, unknown>) => {
        (v.providers as Record<string, unknown>[])[0].timeout = 5;
      },
    ],
    [
      'a missing hidden-fact flag',
      (v: Record<string, unknown>) => {
        delete (v.models as Record<string, unknown>[])[0].hasThinkTags;
      },
    ],
    [
      'a non-boolean hidden-fact flag',
      (v: Record<string, unknown>) => {
        (v.models as Record<string, unknown>[])[0].hasSlots = 'true';
      },
    ],
    [
      // #480: what a backend from before the price fact sends.
      'a projection without hasPrice',
      (v: Record<string, unknown>) => {
        delete (v.models as Record<string, unknown>[])[0].hasPrice;
      },
    ],
    [
      'a projection without hasQualityCtxCeiling',
      (v: Record<string, unknown>) => {
        delete (v.models as Record<string, unknown>[])[0].hasQualityCtxCeiling;
      },
    ],
    [
      'a non-boolean hasPrice',
      (v: Record<string, unknown>) => {
        (v.models as Record<string, unknown>[])[0].hasPrice = 'true';
      },
    ],
    [
      'a null hasQualityCtxCeiling',
      (v: Record<string, unknown>) => {
        (v.models as Record<string, unknown>[])[0].hasQualityCtxCeiling = null;
      },
    ],
    [
      // [#459] caps and knownCaps are exactly the evidence's saved answers.
      'caps that disagree with the evidence',
      (v: Record<string, unknown>) => {
        const facts = (v.models as Record<string, unknown>[])[0].capabilityFacts as Record<
          string,
          unknown
        >;
        (facts.evidence as Record<string, unknown>[])[4] = {
          capability: 'tool_call',
          state: 'no',
          source: 'explicit',
        };
      },
    ],
    [
      'evidence one entry short',
      (v: Record<string, unknown>) => {
        const facts = (v.models as Record<string, unknown>[])[0].capabilityFacts as Record<
          string,
          unknown
        >;
        facts.evidence = (facts.evidence as unknown[]).slice(0, 6);
      },
    ],
    [
      'evidence out of canonical order',
      (v: Record<string, unknown>) => {
        const facts = (v.models as Record<string, unknown>[])[0].capabilityFacts as Record<
          string,
          unknown
        >;
        const evidence = facts.evidence as unknown[];
        [evidence[0], evidence[1]] = [evidence[1], evidence[0]];
      },
    ],
    [
      'an unreviewed evidence source',
      (v: Record<string, unknown>) => {
        const facts = (v.models as Record<string, unknown>[])[0].capabilityFacts as Record<
          string,
          unknown
        >;
        (facts.evidence as Record<string, unknown>[])[1] = {
          capability: 'generate',
          state: 'no',
          source: 'oracle',
        };
      },
    ],
    [
      'an evidence time that is not RFC 3339 UTC',
      (v: Record<string, unknown>) => {
        const facts = (v.models as Record<string, unknown>[])[0].capabilityFacts as Record<
          string,
          unknown
        >;
        (facts.evidence as Record<string, unknown>[])[0] = {
          capability: 'chat',
          state: 'yes',
          source: 'explicit',
          checkedAt: 'yesterday',
        };
      },
    ],
    [
      'caps that count a yes whose save failed',
      (v: Record<string, unknown>) => {
        const facts = (v.models as Record<string, unknown>[])[0].capabilityFacts as Record<
          string,
          unknown
        >;
        (facts.evidence as Record<string, unknown>[])[4] = {
          capability: 'tool_call',
          state: 'yes',
          source: 'probe',
          unsaved: true,
        };
      },
    ],
    [
      'an explicit false a producer omits',
      (v: Record<string, unknown>) => {
        const facts = (v.models as Record<string, unknown>[])[0].capabilityFacts as Record<
          string,
          unknown
        >;
        (facts.evidence as Record<string, unknown>[])[0] = {
          capability: 'chat',
          state: 'yes',
          source: 'explicit',
          stale: false,
        };
      },
    ],
    [
      'an evidence method nope',
      (v: Record<string, unknown>) => {
        const facts = (v.models as Record<string, unknown>[])[0].capabilityFacts as Record<
          string,
          unknown
        >;
        (facts.evidence as Record<string, unknown>[])[0] = {
          capability: 'chat',
          state: 'yes',
          source: 'explicit',
          method: 'nope',
        };
      },
    ],
    [
      'an evidence method catalog:',
      (v: Record<string, unknown>) => {
        const facts = (v.models as Record<string, unknown>[])[0].capabilityFacts as Record<
          string,
          unknown
        >;
        (facts.evidence as Record<string, unknown>[])[0] = {
          capability: 'chat',
          state: 'yes',
          source: 'explicit',
          method: 'catalog:',
        };
      },
    ],
    [
      'an evidence method type:',
      (v: Record<string, unknown>) => {
        const facts = (v.models as Record<string, unknown>[])[0].capabilityFacts as Record<
          string,
          unknown
        >;
        (facts.evidence as Record<string, unknown>[])[0] = {
          capability: 'chat',
          state: 'yes',
          source: 'explicit',
          method: 'type:',
        };
      },
    ],
    [
      'a flag status outside 400 and 422',
      (v: Record<string, unknown>) => {
        const facts = (v.models as Record<string, unknown>[])[0].capabilityFacts as Record<
          string,
          unknown
        >;
        (facts.evidence as Record<string, unknown>[])[0] = {
          capability: 'chat',
          state: 'yes',
          source: 'explicit',
          flag: { cause: 'run_refused', status: 500 },
        };
      },
    ],
    [
      'an other-adapter answer with a detail',
      (v: Record<string, unknown>) => {
        const facts = (v.models as Record<string, unknown>[])[0].capabilityFacts as Record<
          string,
          unknown
        >;
        (facts.evidence as Record<string, unknown>[])[0] = {
          capability: 'chat',
          state: 'yes',
          source: 'explicit',
          otherAdapter: { adapter: 'ollama', state: 'yes', detail: 'tool_called' },
        };
      },
    ],
    [
      'a history with no provider',
      (v: Record<string, unknown>) => {
        const facts = (v.models as Record<string, unknown>[])[0].capabilityFacts as Record<
          string,
          unknown
        >;
        (facts.evidence as Record<string, unknown>[])[4] = {
          capability: 'tool_call',
          state: 'unknown',
          source: 'history',
          history: { provider: '', state: 'yes' },
        };
        facts.caps = ['chat', 'stream'];
        facts.knownCaps = ['chat', 'generate', 'stream', 'embed', 'thinking', 'insert'];
      },
    ],
    [
      'an access status outside 4xx',
      (v: Record<string, unknown>) => {
        (v.models as Record<string, unknown>[])[0].access = { state: 'refused', status: 500 };
      },
    ],
    [
      'unlisted facts with a yes they do not count as answered',
      (v: Record<string, unknown>) => {
        (v.models as Record<string, unknown>[])[0].unlistedFacts = {
          caps: ['chat', 'tool_call'],
          knownCaps: ['chat'],
        };
      },
    ],
    [
      'unlisted facts out of canonical order',
      (v: Record<string, unknown>) => {
        (v.models as Record<string, unknown>[])[0].unlistedFacts = {
          caps: ['stream', 'chat'],
          knownCaps: ['stream', 'chat'],
        };
      },
    ],
    [
      'unlisted facts with a key the producer never sends',
      (v: Record<string, unknown>) => {
        (v.models as Record<string, unknown>[])[0].unlistedFacts = {
          caps: [],
          knownCaps: [],
          evidence: [],
        };
      },
    ],
    [
      'a listing showing more models than it counts',
      (v: Record<string, unknown>) => {
        (v.providers as Record<string, unknown>[])[0].listing = { models: ['a', 'b'], total: 1 };
      },
    ],
    [
      'an unknown capability store status',
      (v: Record<string, unknown>) => {
        v.capabilityStore = 'cloud';
      },
    ],
    [
      // The producer folds an override into exposedCapabilities, so a
      // projection whose two disagree was not produced by it.
      'a capability override that is not the exposed set',
      (v: Record<string, unknown>) => {
        (v.models as Record<string, unknown>[])[0].capabilityOverride = ['chat', 'stream'];
      },
    ],
    [
      // An owner resolves to its explicit set: an override beside a different
      // effective set is a role that owns nothing dressed as one.
      'a capability override that is not the effective set',
      (v: Record<string, unknown>) => {
        const model = (v.models as Record<string, unknown>[])[0];
        model.effectiveCapabilities = ['chat', 'stream'];
        model.capabilityFacts = {
          caps: ['chat', 'stream'],
          knownCaps: ['chat', 'generate', 'stream', 'embed', 'tool_call', 'thinking', 'insert'],
        };
        model.capabilityOverride = ['chat', 'stream', 'tool_call'];
      },
    ],
    [
      'an empty capability override',
      (v: Record<string, unknown>) => {
        (v.models as Record<string, unknown>[])[0].capabilityOverride = [];
      },
    ],
    [
      'a non-canonical capability override',
      (v: Record<string, unknown>) => {
        (v.models as Record<string, unknown>[])[0].capabilityOverride = [
          'stream',
          'chat',
          'tool_call',
        ];
      },
    ],
    [
      'a null capability override',
      (v: Record<string, unknown>) => {
        (v.models as Record<string, unknown>[])[0].capabilityOverride = null;
      },
    ],
    [
      'a fallback that is not a safe identifier',
      (v: Record<string, unknown>) => {
        (v.models as Record<string, unknown>[])[0].fallbacks = ['pro\u202Em'];
      },
    ],
    [
      'an empty fallback list',
      (v: Record<string, unknown>) => {
        (v.models as Record<string, unknown>[])[0].fallbacks = [];
      },
    ],
    [
      'a null fallback list',
      (v: Record<string, unknown>) => {
        (v.models as Record<string, unknown>[])[0].fallbacks = null;
      },
    ],
    [
      'bidi override in an identifier',
      (v: Record<string, unknown>) => {
        (v.routes as Record<string, unknown>[])[0].role = 'agent\u202Em'; // RLO
      },
    ],
    [
      'control character in an identifier',
      (v: Record<string, unknown>) => {
        (v.providers as Record<string, unknown>[])[0].name = 'lo\u0007cal'; // BEL
      },
    ],
  ])('rejects %s', (_name, mutate) => {
    const value = validProjection();
    mutate(value);
    expect(() => parseSettingsProjection(value)).toThrow(GolemContractError);
  });

  it('rejects empty route and model identities', () => {
    const value = validProjection();
    (value.routes as Record<string, unknown>[])[0].useCase = '';
    (value.routes as Record<string, unknown>[])[0].role = '';
    (value.models as Record<string, unknown>[])[0].role = '';
    expect(() => parseSettingsProjection(value)).toThrow(GolemContractError);
  });

  it('accepts an identifier at exactly 256 bytes, multibyte included', () => {
    const value = validProjection();
    (value.routes as Record<string, unknown>[])[0].role = 'é'.repeat(128); // 256 UTF-8 bytes
    expect(() => parseSettingsProjection(value)).not.toThrow();
  });

  it('accepts 257 unique diagnostics and rejects 258', () => {
    const makeDiagnostics = (count: number) =>
      Array.from({ length: count }, (_, index) => ({
        code: 'provider_endpoint_unsupported',
        subjectKind: 'provider',
        subjectName: `p${index.toString().padStart(3, '0')}`,
        blocking: false,
      }));
    const at = validProjection();
    at.diagnostics = makeDiagnostics(257);
    expect(() => parseSettingsProjection(at)).not.toThrow();
    const over = validProjection();
    over.diagnostics = makeDiagnostics(258);
    expect(() => parseSettingsProjection(over)).toThrow(GolemContractError);
  });

  it('[#459] reads a model whose exposure goes beyond what any source has answered', () => {
    const value = validProjection();
    const model = (value.models as Record<string, unknown>[])[0];
    model.capabilityFacts = {
      caps: ['chat', 'stream'],
      knownCaps: ['chat', 'stream'],
      evidence: ['chat', 'generate', 'stream', 'embed', 'tool_call', 'thinking', 'insert'].map(
        (capability) =>
          capability === 'chat' || capability === 'stream'
            ? { capability, state: 'yes', source: 'type', method: 'type:dense' }
            : { capability, state: 'unknown', source: 'none' }
      ),
    };
    const p = parseSettingsProjection(value);
    expect(p.models[0].capabilityFacts.knownCaps).toEqual(['chat', 'stream']);
    expect(p.models[0].exposedCapabilities).toContain('tool_call');
  });

  it('[#459] reads a type answer from several role types, as go-llm names it', () => {
    // go-llm joins the distinct types of the roles on a model with "+".
    const value = validProjection();
    const facts = (value.models as Record<string, unknown>[])[0].capabilityFacts as {
      evidence: Record<string, unknown>[];
    };
    facts.evidence[0] = { ...facts.evidence[0], method: 'type:dense+embedding' };
    expect(() => parseSettingsProjection(value)).not.toThrow();
  });

  it('accepts bounded requested token counts only on cut-off records', () => {
    const value = validProjection();
    const facts = (value.models as Record<string, unknown>[])[0].capabilityFacts as {
      evidence: Record<string, unknown>[];
    };
    const attempt = {
      state: 'inconclusive',
      detail: 'cut_off',
      method: 'chat-stream-tools',
      requestedTokens: 2048,
    };
    facts.evidence[0].lastAttempt = attempt;
    expect(
      parseSettingsProjection(value).models[0].capabilityFacts.evidence[0].lastAttempt
    ).toEqual(attempt);
    attempt.requestedTokens = -1;
    expect(() => parseSettingsProjection(value)).toThrow();
    facts.evidence[0].lastAttempt = { ...attempt, requestedTokens: 20, detail: 'check_failed' };
    expect(() => parseSettingsProjection(value)).toThrow();
  });

  it('[#459] reads access, unlisted facts, listing and the store status back', () => {
    const value = validProjection();
    value.capabilityStore = 'memory-only';
    (value.models as Record<string, unknown>[])[0].access = {
      state: 'refused',
      at: '2026-10-29T12:00:00Z',
      status: 403,
    };
    (value.providers as Record<string, unknown>[])[0].listingState = 'ready';
    (value.providers as Record<string, unknown>[])[0].listing = {
      listedAt: '2026-12-01T09:30:00Z',
      models: ['zai-org/GLM-5.2'],
      total: 812,
      truncated: 811,
    };
    (value.models as Record<string, unknown>[])[0].unlistedFacts = {
      caps: ['chat', 'stream'],
      knownCaps: ['chat', 'stream', 'tool_call'],
    };
    const p = parseSettingsProjection(value);
    expect(p.capabilityStore).toBe('memory-only');
    expect(p.models[0].unlistedFacts).toEqual({
      caps: ['chat', 'stream'],
      knownCaps: ['chat', 'stream', 'tool_call'],
    });
    expect(p.models[0].access).toEqual({
      state: 'refused',
      at: '2026-10-29T12:00:00Z',
      status: 403,
    });
    expect(p.providers[0].listing).toEqual({
      listedAt: '2026-12-01T09:30:00Z',
      models: ['zai-org/GLM-5.2'],
      total: 812,
      truncated: 811,
    });
  });

  it('treats empty collections as empty arrays', () => {
    const value = { ...validProjection(), routes: [], models: [], providers: [], diagnostics: [] };
    expect(parseSettingsProjection(value).routes).toEqual([]);
  });
});

describe('settings diagnostic mapping contract', () => {
  it('contains 35 pinned upstream codes plus the unknown-future case', () => {
    expect(settingsDiagnosticMappingCases).toHaveLength(36);
    expect(settingsDiagnosticMappingCases.at(-1)?.input).toBe('certified_future_code');
    expect(new Set(settingsDiagnosticMappingCases.map(({ input }) => input)).size).toBe(36);
    // Role and credential actions fail closed onto config_invalid at load.
    for (const code of [
      'role_exists',
      'role_in_use',
      'use_case_not_found',
      'drop_confirmation_required',
      'credential_not_found',
      'credential_store_unavailable',
      'credential_access_denied',
    ]) {
      expect(settingsDiagnosticMappingCases.find((row) => row.input === code)?.output).toBe(
        'config_invalid'
      );
    }
  });

  it.each(settingsDiagnosticMappingCases)(
    '$input maps to a parseable $output diagnostic',
    ({ output, keepSubject, blocking }) => {
      const projection = validProjection();
      projection.diagnostics = [
        {
          code: output,
          subjectKind: keepSubject ? 'provider' : '',
          subjectName: keepSubject ? 'p1' : '',
          blocking,
        },
      ];
      expect(() => parseSettingsProjection(projection)).not.toThrow();
    }
  );

  it('accepts use_case and the Firn-owned identifier notice', () => {
    const projection = validProjection();
    projection.diagnostics = [
      { code: 'defaults_invalid', subjectKind: 'use_case', subjectName: 'agent', blocking: true },
      { code: 'identifier_not_editable', subjectKind: '', subjectName: '', blocking: false },
    ];
    expect(() => parseSettingsProjection(projection)).not.toThrow();
  });
});

describe('parseSettingsReloadResult', () => {
  it('accepts busy + projection', () => {
    const r = parseSettingsReloadResult({ busy: true, projection: validProjection() });
    expect(r.busy).toBe(true);
  });
  it('rejects a missing projection', () => {
    expect(() => parseSettingsReloadResult({ busy: false })).toThrow(GolemContractError);
  });
  it('rejects a non-boolean busy', () => {
    expect(() => parseSettingsReloadResult({ busy: 'yes', projection: validProjection() })).toThrow(
      GolemContractError
    );
  });
  it('rejects an unknown key', () => {
    expect(() =>
      parseSettingsReloadResult({ busy: false, projection: validProjection(), extra: true })
    ).toThrow(GolemContractError);
  });
});

describe('cross-language contract corpus', () => {
  const corpusDir = path.resolve(__dirname, '../../../../internal/ai/testdata/settings_contract');
  const files = fs.readdirSync(corpusDir).filter((f) => f.endsWith('.json'));
  it('corpus exists', () => {
    expect(files.length).toBeGreaterThanOrEqual(100);
  });
  it.each(files)('%s parses to its recorded verdict', (file) => {
    const entry = JSON.parse(fs.readFileSync(path.join(corpusDir, file), 'utf8')) as {
      verdict: string;
      projection: unknown;
    };
    if (entry.verdict !== 'accept' && entry.verdict !== 'reject') {
      throw new Error(`${file}: unknown verdict ${JSON.stringify(entry.verdict)}`);
    }
    if (entry.verdict === 'accept') {
      expect(() => parseSettingsProjection(entry.projection)).not.toThrow();
    } else {
      expect(() => parseSettingsProjection(entry.projection)).toThrow(GolemContractError);
    }
  });
});

describe('readable listing evidence', () => {
  const read = (fields: Record<string, unknown>) => {
    const v = validProjection();
    Object.assign((v.providers as Record<string, unknown>[])[0], fields);
    return parseSettingsProjection(v).providers[0];
  };
  const empty = { total: 0, truncated: 0, models: [] };
  const ready = { listingState: 'ready' };
  const models = Array.from({ length: MAX_LISTING_MODELS }, (_, i) => 'org/name:' + i);

  it('shares the closed failure vocabulary and copy with the producer', () => {
    expect(LISTING_FAILURE_REASONS).toEqual(listingReasons);
    for (const reason of Object.keys(listingReasons)) {
      expect(read({ ...ready, listingFailure: reason }).listingFailure).toBe(reason);
    }
    for (const reason of [null, '', 'toString', 'remote error']) {
      expect(() => read({ ...ready, listingFailure: reason })).toThrow(GolemContractError);
    }
  });

  it('preserves absence, a committed empty list, omissions and offline continuation separately', () => {
    expect(read(ready).listing).toBeUndefined();
    expect(read({ ...ready, listing: empty }).listing).toEqual(empty);
    const full = { total: 501, truncated: 1, models };
    expect(read({ ...ready, listing: full }).listing).toEqual(full);
    const more = { ...full, total: 502, next: 'opaque' };
    expect(read({ ...ready, listing: more, listingFailure: 'timeout' }).listing).toEqual(more);
    for (const listing of [
      { ...full, next: 'wrong' },
      { ...more, next: '' },
      { ...more, next: 'a'.repeat(257) },
      { ...more, next: undefined },
      { ...empty, total: 1 },
      { ...empty, truncated: -1 },
      { ...empty, truncated: null },
      { ...empty, total: 1.5 },
      { ...empty, owner: 'unexpected' },
      { ...empty, total: 2, models: ['dup', 'dup'] },
    ])
      expect(() => read({ ...ready, listing })).toThrow(GolemContractError);
  });

  it.each(['key_unavailable', 'store_unavailable', 'no_list', 'invalid_target'])(
    'hides account fields for %s',
    (listingState) => {
      expect(read({ listingState }).listingState).toBe(listingState);
      expect(() => read({ listingState, listing: empty })).toThrow(GolemContractError);
      expect(() => read({ listingState, listingFailure: 'rejected' })).toThrow(GolemContractError);
    }
  );

  it('refuses a missing or unrecognised state on a listing', () => {
    for (const listingState of [undefined, null, 'unknown']) {
      expect(() => read({ listingState, listing: empty })).toThrow(GolemContractError);
    }
  });

  it.each([
    '../private',
    'a//b',
    '/a',
    'a/.',
    '~/.config',
    'C:/x',
    'a\\b',
    'https://x',
    'a%2fb',
    'a%5Cb',
    'a%252fb',
    'a/%2e%2e/b',
    'a%00b',
    'org/sk-example',
    'org/token=echo',
    'ghp_sample',
    'github_pat_example',
    'Bearer:example',
    'new model',
    'a\u200bb',
    '\ud800',
    'é'.repeat(129),
  ])('rejects unsafe IDs intact (%p)', (model) => {
    expect(() => read({ ...ready, listing: { total: 1, truncated: 0, models: [model] } })).toThrow(
      GolemContractError
    );
  });
});
