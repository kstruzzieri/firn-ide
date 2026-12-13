import fs from 'fs';
import path from 'path';
import {
  evidenceDate,
  golemModelVerdict,
  golemSummary,
  GOLEM_FLOOR,
} from '../../../components/GolemConfig/golemModel';
import { roleChain } from '../../../components/GolemConfig/routingRows';
import { type ModelProjection } from '../../../types/golem';
import { cssRule } from '../../helpers/cssRule';
import { derivedFacts, listedFacts } from '../../helpers/capabilityFacts';

const model = (over: Partial<ModelProjection> = {}): ModelProjection => ({
  role: 'r',
  modelName: 'm',
  provider: 'p',
  type: 'dense',
  effectiveCapabilities: ['chat', 'generate', 'stream'],
  capabilityFacts: listedFacts(['chat', 'generate', 'stream']),
  exposedCapabilities: ['chat', 'generate', 'stream'],
  thinkMode: '',
  routedUseCases: [],
  hasThinkTags: false,
  hasSlots: false,
  hasPrice: false,
  hasQualityCtxCeiling: false,
  removable: false,
  ...over,
});

describe('golemModelVerdict', () => {
  it("states agent's floor", () => {
    expect(GOLEM_FLOOR).toEqual(['chat', 'stream', 'tool_call']);
  });

  it('lets a model with no shortfall run Golem', () => {
    expect(golemModelVerdict(model(), [])).toEqual({ eligible: true });
  });

  it('[#459] says an unanswered tool_call is not verified, never that the model lacks it', () => {
    expect(
      golemModelVerdict(model(), [{ cap: 'tool_call', useCases: ['agent'], unverified: true }])
    ).toEqual({ eligible: false, reason: 'Tool support not verified' });
  });

  it('[#459] names a definite no as one', () => {
    expect(golemModelVerdict(model(), [{ cap: 'tool_call', useCases: ['agent'] }])).toEqual({
      eligible: false,
      reason: 'No tool support',
    });
  });

  it('names an embedding model by its type', () => {
    const embedding = model({
      type: 'embedding',
      capabilityFacts: listedFacts(['embed']),
      exposedCapabilities: ['embed'],
    });
    const short = (['chat', 'stream', 'tool_call'] as const).map((cap) => ({
      cap,
      useCases: ['agent'],
    }));
    expect(golemModelVerdict(embedding, short)).toEqual({
      eligible: false,
      reason: "Embedding model: can't chat",
    });
  });

  it("[#459] says an embedding model's chat is not verified, not that it cannot chat, when nothing answered", () => {
    const embedding = model({
      type: 'embedding',
      capabilityFacts: { caps: [], knownCaps: [], evidence: [] },
      exposedCapabilities: ['embed'],
    });
    const short = (['chat', 'stream', 'tool_call'] as const).map((cap) => ({
      cap,
      useCases: ['agent'],
      unverified: true as const,
    }));
    expect(golemModelVerdict(embedding, short)).toEqual({
      eligible: false,
      reason: 'Embedding model: chat not verified',
    });
  });

  it('keeps a definite no when an embedding model has no answer for chat', () => {
    const verdict = golemModelVerdict(model({ type: 'embedding' }), [
      { cap: 'chat', useCases: ['agent'], unverified: true },
      { cap: 'tool_call', useCases: ['agent'] },
    ]);
    expect(verdict).toEqual({ eligible: false, reason: 'Chat not verified · No tool support' });
  });

  it('names every other missing capability in canonical order', () => {
    expect(
      golemModelVerdict(model(), [
        { cap: 'chat', useCases: ['agent'] },
        { cap: 'stream', useCases: ['agent'], unverified: true },
        { cap: 'tool_call', useCases: ['agent'], unverified: true },
      ])
    ).toEqual({
      eligible: false,
      reason: "Can't chat · Streaming not verified · Tool support not verified",
    });
  });
});

describe('golemSummary', () => {
  it('groups the required answers and leads with actionable facts', () => {
    const facts = derivedFacts(['chat', 'stream', 'tool_call']);
    const at = new Date();
    at.setDate(at.getDate() - 41);
    facts.evidence[4] = {
      capability: 'tool_call',
      state: 'yes',
      source: 'probe',
      checkedAt: at.toISOString(),
      stale: true,
    };
    expect(golemSummary(facts, facts.evidence)).toBe(
      'tool_call: yes, checked 41 days ago, may have changed · Check again · chat, stream: yes'
    );
    expect(golemSummary(facts, facts.evidence, ['chat', 'stream'])).toBe('chat, stream: yes');
    facts.evidence[4] = {
      capability: 'tool_call',
      state: 'yes',
      source: 'probe',
      flag: { cause: 'run_refused', status: 400, at: new Date(2026, 9, 29, 12).toISOString() },
    };
    expect(golemSummary(facts, facts.evidence)).toBe(
      'tool_call: yes, but a run on 10-29 was refused (400) · chat, stream: yes'
    );
  });

  it('names the source of a missing capability and gives a hint only for a configuration omission', () => {
    const facts = listedFacts(['chat', 'stream']);
    expect(golemSummary(facts, facts.evidence)).toMatch(
      /tool_call: no, not listed in the configuration.*Add tool_call to capabilities if the model supports it/
    );
    facts.evidence[4] = {
      capability: 'tool_call',
      state: 'no',
      source: 'provider',
      method: 'ollama-show',
    };
    expect(golemSummary(facts, facts.evidence)).toBe(
      'tool_call: no, reported by Ollama · chat, stream: yes'
    );
  });
  it('[#459] leads with what is not a plain yes, and never calls a missing answer no', () => {
    const facts = derivedFacts(['chat', 'stream']);
    expect(golemSummary(facts)).toBe('Tool support not verified · chat, stream: yes');
    expect(golemSummary(listedFacts(['chat', 'stream']))).toBe('tool_call: no · chat, stream: yes');
  });

  it('[#459] names the capability on inconclusive, unsaved, and stale floor answers', () => {
    const staleFacts = derivedFacts(['chat', 'stream', 'tool_call']);
    staleFacts.evidence[4] = {
      capability: 'tool_call',
      state: 'yes',
      source: 'probe',
      stale: true,
    };
    expect(golemSummary(staleFacts, staleFacts.evidence)).toBe(
      'tool_call: yes, may have changed · chat, stream: yes'
    );

    const inconclusiveFacts = derivedFacts(['chat', 'tool_call']);
    inconclusiveFacts.evidence[2] = {
      capability: 'stream',
      state: 'inconclusive',
      source: 'probe',
      detail: 'check_failed',
    };
    expect(golemSummary(inconclusiveFacts, inconclusiveFacts.evidence)).toBe(
      'stream: Last check got no usable answer · Check again · chat, tool_call: yes'
    );
  });
});

describe('evidenceDate', () => {
  const now = new Date(2026, 11, 12, 12);
  it.each([
    [1440, 'just now'],
    [1, 'just now'],
    [0, 'just now'],
    [-1, '1 minute ago'],
    [-2, '2 minutes ago'],
    [-60, 'today'],
    [-1440, 'yesterday'],
    [-41 * 1440, '41 days ago'],
  ])('formats an offset of %i minutes', (offset, expected) => {
    const at = new Date(now.getTime() + offset * 60_000);
    expect(evidenceDate(at.toISOString(), now)?.age).toBe(expected);
  });

  it('uses the local calendar for the visible day and accessible date', () => {
    expect(
      evidenceDate(new Date(2026, 11, 11, 23, 45).toISOString(), new Date(2026, 11, 12, 1))
    ).toEqual({ age: 'yesterday', date: '2026-12-11' });
    // Spring-forward DST boundary: 23 wall-clock hours still counts as 1 calendar day.
    expect(
      evidenceDate(new Date(2026, 2, 7, 12, 0).toISOString(), new Date(2026, 2, 8, 12, 0))
    ).toEqual({ age: 'yesterday', date: '2026-03-07' });
    // Two-digit years are preserved instead of coerced to 1900 + year.
    expect(evidenceDate('0050-06-15T12:00:00Z', now)?.date).toBe('0050-06-15');
    expect(evidenceDate('invalid', now)).toBeNull();
  });
});

describe('roleChain', () => {
  const role = (name: string, fallbacks?: string[]) =>
    model({ role: name, modelName: `${name}-model`, ...(fallbacks ? { fallbacks } : {}) });

  it('walks fallbacks depth first in declared order and names each role once', () => {
    // The mockup fixture's diamond: general reaches lightweight directly and
    // through fast; RoleChain keeps its first place.
    const models = [
      role('general', ['fast', 'lightweight', 'cc-pro']),
      role('fast', ['lightweight', 'cc-coder']),
      role('lightweight'),
      role('cc-coder', ['cc-pro']),
      role('cc-pro', ['cc-flash']),
      role('cc-flash'),
    ];
    expect(roleChain('general', models)).toEqual([
      'fast',
      'lightweight',
      'cc-coder',
      'cc-pro',
      'cc-flash',
    ]);
  });

  it('reads an empty chain for a role with no fallbacks or an unknown role', () => {
    expect(roleChain('solo', [role('solo')])).toEqual([]);
    expect(roleChain('missing', [])).toEqual([]);
  });

  it('skips a role whose model is already in the chain, as the resolver does, but walks its fallbacks', () => {
    // go-llm RoleChain dedupes provider/model selectors, not role names.
    const models = [
      model({ role: 'main', modelName: 'same', fallbacks: ['alias'] }),
      model({ role: 'alias', modelName: 'same', fallbacks: ['backup'] }),
      model({ role: 'backup', modelName: 'other' }),
    ];
    expect(roleChain('main', models)).toEqual(['backup']);
  });

  it("starts from a staged model when one replaces the role's own", () => {
    const models = [
      model({ role: 'fast', modelName: 'qwen', fallbacks: ['light', 'coder'] }),
      model({ role: 'light', modelName: 'glm' }),
      model({ role: 'coder', modelName: 'kimi' }),
    ];
    // Staged onto glm, the role keeps its fallbacks; light's glm is already first.
    expect(roleChain('fast', models, { provider: 'p', model: 'glm' })).toEqual(['coder']);
    expect(roleChain('fast', models)).toEqual(['light', 'coder']);
  });

  it('never revisits the role it starts from', () => {
    expect(roleChain('a', [role('a', ['b']), role('b', ['a'])])).toEqual(['b']);
  });
});

describe('the folds #490 hides with the hidden attribute', () => {
  // jsdom loads no stylesheet, so a fold whose class sets `display` would
  // read as hidden in a test and still show in the WebView: the author
  // `display` beats the user agent's `[hidden] { display: none }`.
  const css = fs.readFileSync(
    path.resolve(__dirname, '../../../components/GolemConfig/GolemConfig.module.css'),
    'utf8'
  );
  it.each(['.cardBody', '.golemPicker', '.modelGroup', '.answers'])(
    '%s[hidden] is display: none',
    (selector) => {
      expect(cssRule(css, `${selector}[hidden]`)).toMatch(/display:\s*none/);
    }
  );
});
