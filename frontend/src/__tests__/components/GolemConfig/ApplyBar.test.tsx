import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ApplyBar, changeChipLabel } from '../../../components/GolemConfig/ApplyBar';
import { CAPABILITY_NAMES, type CapabilityName, type ModelProjection } from '../../../types/golem';
import {
  KeyVault,
  cleanDraft,
  projectDraft,
  stageChange,
  type Change,
  type DraftBaseProjection,
  type RouteChange,
} from '../../../types/golemConfig';
import { listedFacts, assertIfEdited } from '../../helpers/capabilityFacts';

// ---------------------------------------------------------------------------
// Wave 6: the bar groups route changes by the model they land on and says
// what each group reaches — edited, same model, fallback — with K counted once.
// ---------------------------------------------------------------------------

const GPT5: CapabilityName[] = ['chat', 'stream', 'tool_call', 'thinking'];
const modelRow = (over: Partial<ModelProjection> = {}): ModelProjection => ({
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
const caps = (list: CapabilityName[]) => ({
  effectiveCapabilities: list,
  capabilityFacts: listedFacts(list),
  exposedCapabilities: list,
});
// agent-role and analysis-role share gpt-5; completion reaches gpt-5 only through
// analysis-role's chain; chat-role serves chat and summarize on gpt-5-mini.
const base: DraftBaseProjection = {
  routes: [
    { useCase: 'agent', role: 'agent-role' },
    { useCase: 'analysis', role: 'analysis-role' },
    { useCase: 'chat', role: 'chat-role' },
    { useCase: 'completion', role: 'coding-role' },
    { useCase: 'summarize', role: 'chat-role' },
  ],
  models: [
    modelRow({ role: 'agent-role', modelName: 'gpt-5', ...caps(GPT5), routedUseCases: ['agent'] }),
    modelRow({
      role: 'analysis-role',
      modelName: 'gpt-5',
      ...caps(GPT5),
      thinkMode: 'auto',
      routedUseCases: ['analysis', 'completion'],
    }),
    modelRow({ routedUseCases: ['chat', 'summarize'] }),
    modelRow({ role: 'coding-role', modelName: 'gpt-coder', routedUseCases: ['completion'] }),
  ],
};
const route = (over: Partial<RouteChange> = {}): RouteChange =>
  assertIfEdited(
    {
      kind: 'route',
      useCase: 'agent',
      modelFacts: { provider: 'hosted', model: 'gpt-5', type: 'dense' },
      capabilityFacts: { caps: GPT5, knownCaps: [...CAPABILITY_NAMES] },
      exposedCaps: [...GPT5, 'generate'],
      thinkMode: 'auto',
      confirmUnknown: false,
      ...over,
    },
    over
  );
const toGpt6 = (useCase: string): RouteChange =>
  route({
    useCase,
    modelFacts: { provider: 'hosted', model: 'gpt-6', type: 'dense' },
    capabilityFacts: { caps: ['chat', 'stream'], knownCaps: [...CAPABILITY_NAMES] },
    exposedCaps: ['chat', 'stream'],
    thinkMode: 'auto',
  });

function renderBar(...changes: Change[]) {
  return renderBarOn(base, ...changes);
}

function renderBarOn(projection: DraftBaseProjection, ...changes: Change[]) {
  const draft = changes.reduce(
    (current, change) => stageChange(current, change, new KeyVault(new Map())),
    cleanDraft('0'.repeat(64))
  );
  const projected = projectDraft(projection, draft);
  const onOpenChange = jest.fn();
  render(
    <ApplyBar
      source={draft.source}
      changes={projected.changes}
      reach={projected.reachGroups}
      count={changes.length}
      blocked={null}
      locked={false}
      discardLocked={false}
      onApply={() => {}}
      onDiscard={() => {}}
      onOpenChange={onOpenChange}
      onOpenSource={() => {}}
    />
  );
  return { onOpenChange, bar: screen.getByTestId('golem-config-draft') };
}

const group = (model: string, provider = 'hosted') =>
  screen.getByTestId(`reach-group-${provider}/${model}`);
const badgeNames = (model: string, provider = 'hosted') =>
  within(group(model, provider))
    .getAllByRole('button')
    .slice(1) // the header is the first button
    .map((badge) => badge.textContent);

describe('Apply bar reach groups (wave 6)', () => {
  it('groups route changes by model: header with the delta, badges in a fixed order, WAS on a retarget', () => {
    const { bar } = renderBar(route(), toGpt6('chat'));
    expect(within(bar).getByText('2 staged changes')).toBeInTheDocument();
    // agent (edited), analysis (same model), completion (fallback), chat (edited): 4 routes.
    expect(within(bar).getByText('2 models · 4 routes affected')).toBeInTheDocument();

    const gpt5 = group('gpt-5');
    const header = within(gpt5).getAllByRole('button')[0];
    expect(header).toHaveTextContent('gpt-5');
    expect(header).toHaveTextContent('hosted');
    expect(header).toHaveTextContent('capabilities + generate');
    // No Think delta: analysis-role already Thinks auto; agent-role's '' → auto is a delta…
    // …so the header names it. (Per-role baselines; the override writes Think selector-wide.)
    expect(header).toHaveTextContent('Think auto');
    expect(badgeNames('gpt-5')).toEqual([
      'agent edited',
      'analysis same model',
      'completion fallback',
    ]);
    expect(within(gpt5).getByRole('button', { name: /^completion/ })).toHaveAttribute(
      'data-kind',
      'fallback'
    );
    // A divider sits between the same-model badges and the fallback ones.
    expect(within(gpt5).getByTestId('reach-divider')).toBeInTheDocument();

    // The empty selector describes what the new route sets, not a delta.
    const gpt6 = group('gpt-6');
    expect(within(gpt6).getAllByRole('button')[0]).toHaveTextContent(
      'routes chat · capabilities chat, stream · Think auto'
    );
    // #356: un-normalised, the header's name separates model, provider and
    // delta with text; the flex gap alone would read "gpt-6hostedroutes chat".
    expect(within(gpt6).getAllByRole('button')[0].textContent).toBe(
      'gpt-6 hosted routes chat · capabilities chat, stream · Think auto'
    );
    expect(within(gpt6).getByRole('button', { name: /^chat/ })).toHaveTextContent(
      'chat was gpt-5-mini edited'
    );
    expect(within(gpt6).queryByTestId('reach-divider')).not.toBeInTheDocument();
  });

  // #697: the badge's dot is gone, so "same model" and "fallback" print as
  // words. "edited" stays screen-reader only. The leading space stays inside
  // the kind's text, so the names above do not change.
  it('prints how a route is reached as a word, except edited', () => {
    renderBar(route());
    const gpt5 = group('gpt-5');
    const kind = (name: RegExp) =>
      within(gpt5).getByRole('button', { name }).querySelector('span:last-child');
    expect(kind(/^analysis/)).toHaveClass('badgeKind');
    expect(kind(/^analysis/)).not.toHaveClass('srOnly');
    expect(kind(/^analysis/)?.textContent).toBe(' same model');
    expect(kind(/^completion/)).toHaveClass('badgeKind');
    expect(kind(/^completion/)?.textContent).toBe(' fallback');
    expect(kind(/^agent/)).toHaveClass('srOnly');
    expect(kind(/^agent/)?.textContent).toBe(' edited');
  });

  it('opens the right row from a header, a same-model badge and a fallback badge', async () => {
    const { onOpenChange } = renderBar(route());
    const gpt5 = group('gpt-5');
    await userEvent.click(within(gpt5).getAllByRole('button')[0]);
    expect(onOpenChange).toHaveBeenLastCalledWith('route:agent');
    await userEvent.click(within(gpt5).getByRole('button', { name: /^analysis/ }));
    expect(onOpenChange).toHaveBeenLastCalledWith('route:analysis');
    await userEvent.click(within(gpt5).getByRole('button', { name: /^completion/ }));
    expect(onOpenChange).toHaveBeenLastCalledWith('route:completion');
  });

  it('counts a route reached by two groups once, and keeps an unassign outside K', () => {
    // completion is edited on gpt-6 AND a fallback member of gpt-5 (its role keeps its chain).
    const { bar } = renderBar(route(), toGpt6('completion'), {
      kind: 'route-unassign',
      useCase: 'summarize',
    });
    expect(within(bar).getByText('3 staged changes')).toBeInTheDocument();
    expect(within(bar).getByText('2 models · 3 routes affected')).toBeInTheDocument();
    expect(badgeNames('gpt-5')).toEqual([
      'agent edited',
      'analysis same model',
      'completion fallback',
    ]);
    expect(badgeNames('gpt-6')).toEqual(['completion was gpt-coder edited']);
    // Non-route chips keep their grammar and follow the groups.
    const chip = within(bar).getByRole('button', { name: 'summarize · unassigned' });
    expect(
      group('gpt-6').compareDocumentPosition(chip) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
  });

  it('names a removal-only delta and a cleared Think', () => {
    renderBar(route({ exposedCaps: ['chat', 'stream', 'tool_call'], thinkMode: '' }));
    const header = within(group('gpt-5')).getAllByRole('button')[0];
    // One capabilities clause carries both signs, so a removal keeps its noun.
    expect(header).toHaveTextContent('capabilities − thinking · Think cleared');
  });

  it('separates the two signs of a mixed capabilities delta', () => {
    renderBar(route({ exposedCaps: ['chat', 'stream', 'tool_call', 'generate'] }));
    const header = within(group('gpt-5')).getAllByRole('button')[0];
    // The signs delimit themselves; `·` means "next part" only.
    expect(header).toHaveTextContent('capabilities + generate − thinking');
  });

  it('names the facts a same-name change declares when nothing else is visible, comma-joined', () => {
    // Same provider+model, different parameters: not an override (the facts differ),
    // not a join (the role is already there), no exposure or Think delta. The one
    // thing the user changed is what the header says.
    renderBar(
      route({
        useCase: 'chat',
        modelFacts: { provider: 'hosted', model: 'gpt-5-mini', type: 'dense', parameters: '7b' },
        capabilityFacts: { caps: ['chat', 'stream'], knownCaps: [...CAPABILITY_NAMES] },
        exposedCaps: ['chat', 'stream'],
        thinkMode: '',
      })
    );
    const header = within(group('gpt-5-mini')).getAllByRole('button')[0];
    expect(header).toHaveTextContent('declares parameters 7b');
    expect(header).not.toHaveTextContent('re-asserts');
    // Several facts are comma-joined inside the one `declares` part (sorted).
    cleanup();
    renderBar(
      route({
        useCase: 'chat',
        modelFacts: {
          provider: 'hosted',
          model: 'gpt-5-mini',
          type: 'dense',
          parameters: '7b',
          contextWindow: 32000,
        },
        capabilityFacts: { caps: ['chat', 'stream'], knownCaps: [...CAPABILITY_NAMES] },
        exposedCaps: ['chat', 'stream'],
        thinkMode: '',
      })
    );
    expect(within(group('gpt-5-mini')).getAllByRole('button')[0]).toHaveTextContent(
      'declares context window 32000, parameters 7b'
    );
  });

  it('names the provider a fork leaves when only the provider changes', () => {
    // Two providers serving one model name is ordinary; a WAS that repeats the group
    // header's model would read as "nothing changed".
    renderBar(
      route({
        useCase: 'chat',
        modelFacts: { provider: 'local', model: 'gpt-5-mini', type: 'dense' },
        capabilityFacts: { caps: ['chat', 'stream'], knownCaps: [...CAPABILITY_NAMES] },
        exposedCaps: ['chat', 'stream'],
        thinkMode: '',
      })
    );
    expect(badgeNames('gpt-5-mini', 'local')).toEqual(['chat was hosted · gpt-5-mini edited']);
  });

  it('says what a no-op override re-asserts, with its Think when set, instead of a placeholder', () => {
    // Done on an untouched editor stages an override identical to the applied
    // configuration: nothing on the model changes, and the header must still say
    // something derived from the change.
    const { bar } = renderBar(
      route({
        useCase: 'chat',
        modelFacts: { provider: 'hosted', model: 'gpt-5-mini', type: 'dense' },
        capabilityFacts: { caps: ['chat', 'stream'], knownCaps: [...CAPABILITY_NAMES] },
        exposedCaps: ['chat', 'stream'],
        thinkMode: '',
      })
    );
    const header = within(group('gpt-5-mini')).getAllByRole('button')[0];
    expect(header).toHaveTextContent('re-asserts capabilities chat, stream');
    expect(header).not.toHaveTextContent('Think');
    expect(header).not.toHaveTextContent('staged');
    expect(within(bar).getByText('1 model · 1 route affected')).toBeInTheDocument();
    // With a Think already set, the re-assertion names it too.
    cleanup();
    renderBarOn(
      {
        ...base,
        models: base.models.map((m) => (m.role === 'chat-role' ? { ...m, thinkMode: 'auto' } : m)),
      },
      route({
        useCase: 'chat',
        modelFacts: { provider: 'hosted', model: 'gpt-5-mini', type: 'dense' },
        capabilityFacts: { caps: ['chat', 'stream'], knownCaps: [...CAPABILITY_NAMES] },
        exposedCaps: ['chat', 'stream'],
        thinkMode: 'auto',
      })
    );
    expect(within(group('gpt-5-mini')).getAllByRole('button')[0]).toHaveTextContent(
      're-asserts capabilities chat, stream · Think auto'
    );
  });

  it('prints no reach line and no group when only non-route changes are staged', () => {
    const { bar } = renderBar({ kind: 'provider-key-set', name: 'hosted' });
    expect(within(bar).getByText('1 staged change')).toBeInTheDocument();
    expect(within(bar).queryByText(/routes affected/)).not.toBeInTheDocument();
    expect(screen.queryByTestId(/^reach-group-/)).not.toBeInTheDocument();
    expect(within(bar).getByRole('button', { name: 'hosted · API key' })).toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// #345: the bar's deltas wear the legend's glyph — amber italic, staged not
// applied — exactly where the routing rows wear it: on the values, not the labels.
// ---------------------------------------------------------------------------

const headerButton = (model: string) => within(group(model)).getAllByRole('button')[0];
// Every carrier of the glyph inside the header, so a label or an ancestor wearing
// the class shows up as an extra token; only an `<em>` (a value) or a `<del>` (a
// removal, as on the rows' pills) may carry it, and never the button itself
// (`querySelectorAll` does not see its root).
const stagedTokens = (model: string) => {
  const button = headerButton(model);
  expect(button).not.toHaveClass('stagedValue');
  return Array.from(button.querySelectorAll('.stagedValue')).map((el) => {
    expect(el.tagName).toBe(el.textContent?.startsWith('−') ? 'DEL' : 'EM');
    return el.textContent;
  });
};
// The changed capabilities, one pill each, as the rows print them — inside the
// rows' `.capPills` group, which is what spaces and wraps them; a bare pill
// outside it is not a pill.
const capPills = (model: string) =>
  Array.from(headerButton(model).querySelectorAll('.capPills > .capPill')).map(
    (pill) => pill.textContent
  );
// The delta line's exact text: `toHaveTextContent` normalises whitespace, and the
// separators (` · `, the one space between two pills) are the contract here.
const deltaText = (model: string) => headerButton(model).querySelector('.reachDelta')?.textContent;

describe('Apply bar staged emphasis (#345)', () => {
  it('emphasises each capability sign and the Think value, leaving the labels plain', () => {
    renderBar(route({ exposedCaps: ['chat', 'stream', 'tool_call', 'generate'] }));
    expect(stagedTokens('gpt-5')).toEqual(['+ generate', '− thinking', 'auto']);
    expect(capPills('gpt-5')).toEqual(['+ generate', '− thinking']);
    expect(deltaText('gpt-5')).toBe('capabilities + generate − thinking · Think auto');
  });

  it('prints one pill per removed capability, each with its own sign', () => {
    renderBar(route({ exposedCaps: ['chat', 'stream'], thinkMode: 'auto' }));
    expect(capPills('gpt-5')).toEqual(['− tool_call', '− thinking']);
    expect(stagedTokens('gpt-5')).toEqual(['− tool_call', '− thinking', 'auto']);
    expect(deltaText('gpt-5')).toBe('capabilities − tool_call − thinking · Think auto');
  });

  it('prints one pill per added capability too, additions before removals', () => {
    renderBar(route({ exposedCaps: ['chat', 'stream', 'generate', 'embed'] }));
    expect(capPills('gpt-5')).toEqual(['+ generate', '+ embed', '− tool_call', '− thinking']);
    expect(deltaText('gpt-5')).toBe(
      'capabilities + generate + embed − tool_call − thinking · Think auto'
    );
  });

  it('emphasises a cleared Think as the word that replaces its value', () => {
    renderBar(route({ exposedCaps: ['chat', 'stream', 'tool_call'], thinkMode: '' }));
    expect(stagedTokens('gpt-5')).toEqual(['− thinking', 'cleared']);
    expect(capPills('gpt-5')).toEqual(['− thinking']);
    expect(deltaText('gpt-5')).toBe('capabilities − thinking · Think cleared');
  });

  it('prints a new selector plain: its configuration is a set, not a delta', () => {
    renderBar(toGpt6('chat'));
    // Nothing on a selector nothing sat on differs from an applied value —
    // not the capabilities (so no pills) and not the Think.
    expect(stagedTokens('gpt-6')).toEqual([]);
    expect(capPills('gpt-6')).toEqual([]);
    expect(deltaText('gpt-6')).toBe('routes chat · capabilities chat, stream · Think auto');
  });

  it('emphasises nothing a no-op override re-asserts', () => {
    renderBarOn(
      {
        ...base,
        models: base.models.map((m) => (m.role === 'chat-role' ? { ...m, thinkMode: 'auto' } : m)),
      },
      route({
        useCase: 'chat',
        modelFacts: { provider: 'hosted', model: 'gpt-5-mini', type: 'dense' },
        capabilityFacts: { caps: ['chat', 'stream'], knownCaps: [...CAPABILITY_NAMES] },
        exposedCaps: ['chat', 'stream'],
        thinkMode: 'auto',
      })
    );
    expect(stagedTokens('gpt-5-mini')).toEqual([]);
    expect(deltaText('gpt-5-mini')).toBe('re-asserts capabilities chat, stream · Think auto');
  });

  it('prints a new selector without a Think as two parts and emphasises nothing', () => {
    renderBar({ ...toGpt6('chat'), thinkMode: '' });
    expect(stagedTokens('gpt-6')).toEqual([]);
    expect(deltaText('gpt-6')).toBe('routes chat · capabilities chat, stream');
  });

  it('emphasises nothing in a declares-only delta', () => {
    renderBar(
      route({
        useCase: 'chat',
        modelFacts: { provider: 'hosted', model: 'gpt-5-mini', type: 'dense', parameters: '7b' },
        capabilityFacts: { caps: ['chat', 'stream'], knownCaps: [...CAPABILITY_NAMES] },
        exposedCaps: ['chat', 'stream'],
        thinkMode: '',
      })
    );
    expect(stagedTokens('gpt-5-mini')).toEqual([]);
    expect(deltaText('gpt-5-mini')).toBe('declares parameters 7b');
  });
});

describe('changeChipLabel for provider key changes', () => {
  it('says a removal also deletes the stored key when Apply will send that', () => {
    expect(changeChipLabel({ kind: 'provider-remove', name: 'hosted' })).toBe('hosted · removed');
    expect(
      changeChipLabel({ kind: 'provider-remove', name: 'hosted', deleteStoredKey: true })
    ).toBe('hosted · removed, stored key deleted');
  });

  it('names a move of the API key', () => {
    expect(changeChipLabel({ kind: 'provider-key-migrate', name: 'hosted' })).toBe(
      'hosted · move API key'
    );
  });
});

it('keeps opted-in providers visible and names the wait when Apply requests lists', () => {
  const add: Change = {
    kind: 'provider-add',
    name: 'hosted',
    endpoint: 'https://example.test',
    apiFormat: 'openai-compat',
    listAfterApply: true,
  };
  render(
    <ApplyBar
      source={{ kind: 'applied' }}
      changes={[add]}
      reach={[]}
      count={1}
      blocked={null}
      locked
      discardLocked
      busy
      listing
      onApply={jest.fn()}
      onDiscard={jest.fn()}
      onOpenChange={jest.fn()}
      onOpenSource={jest.fn()}
    />
  );
  expect(
    screen.getByRole('button', { name: 'hosted · new provider · List models after Apply' })
  ).toBeDisabled();
  expect(screen.getByText('Applying and requesting model lists…')).toBeVisible();
});

it('names a bind by role in the delta even if the selector is unchanged', () => {
  renderBar({ ...route(), role: 'analysis-role', assertCapabilities: undefined });
  expect(deltaText('gpt-5')).toContain('agent → analysis-role');
});
