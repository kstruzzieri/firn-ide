import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { RouteEditor, type RouteEditorProps } from '../../../components/GolemConfig/RouteEditor';
import {
  ModelDiscoveryContext,
  type ModelDiscovery,
} from '../../../components/GolemConfig/modelDiscovery';
import { RoutingCard, type RoutingCardProps } from '../../../components/GolemConfig/RoutingCard';
import { routeRowKey, routeUseCases } from '../../../components/GolemConfig/routingRows';
import { GolemConfigWorkspace } from '../../../components/GolemConfig/GolemConfigWorkspace';
import { openSharedConfiguration } from '../../helpers/sharedConfiguration';
import {
  buildApplyRequest,
  cleanDraft,
  probeRouteChange,
  projectDraft,
  stageChange,
  KeyVault,
  type Change,
  type RouteChange,
} from '../../../types/golemConfig';
import {
  CAPABILITY_NAMES,
  type CapabilityFacts,
  type CapabilityName,
  type ModelProjection,
  type ProviderProjection,
} from '../../../types/golem';

jest.mock('../../../wails/bindings', () => ({
  ReloadGolemSettings: jest.fn(),
  RetryGolemCredentials: jest.fn(),
}));
import { ReloadGolemSettings } from '../../../wails/bindings';
import { derivedFacts, listedFacts } from '../../helpers/capabilityFacts';

const testRevision = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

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

/** A second model on the same provider, so a retarget has somewhere to go. */
const other = model({
  role: 'other-role',
  modelName: 'gpt-5',
  effectiveCapabilities: ['chat', 'stream', 'tool_call', 'thinking'],
  capabilityFacts: listedFacts(['chat', 'stream', 'tool_call', 'thinking']),
  exposedCapabilities: ['chat', 'stream', 'tool_call', 'thinking'],
  routedUseCases: [],
  removable: true,
});

const providerRow = (over: Partial<ProviderProjection> = {}): ProviderProjection => ({
  name: 'hosted',
  endpoint: 'https://api.example.com/v1',
  classification: 'remote',
  apiFormat: 'openai-compat',
  credentialState: 'available',
  credentialSource: 'file',
  keyMigratable: false,
  ...over,
});

const vault = () => new KeyVault(new Map());
const draftWith = (...changes: Change[]) =>
  changes.reduce((draft, change) => stageChange(draft, change, vault()), cleanDraft(testRevision));

function renderRouting(over: Partial<RoutingCardProps> = {}) {
  const onStage = jest.fn();
  const onUnstagedChange = jest.fn();
  const routes = over.routes ?? [{ useCase: 'chat', role: 'chat-role' }];
  const models = over.models ?? [model(), other];
  const draft = over.draft ?? cleanDraft(testRevision);
  const projection = projectDraft({ routes, models }, draft);
  const props: RoutingCardProps = {
    routes,
    models,
    providers: [providerRow()],
    draft,
    // Exactly what the workspace hands over: the COALESCED changes, so every
    // test below exercises the same values Apply would send.
    changes: projection.changes,
    rows: new Map(),
    roleRows: new Map(),
    selectorUseCases: projection.selectorUseCases,
    routeReach: projection.routeReach,
    reachGroups: projection.reachGroups,
    diagnostics: [],
    editable: true,
    onStage,
    onUnstagedChange,
    ...over,
  };
  const view = render(<RoutingCard {...props} />);
  return { ...view, onStage, onUnstagedChange };
}

const openRoute = async (useCase: string, label = 'Edit') =>
  await userEvent.click(screen.getByRole('button', { name: `${label} route ${useCase}` }));

const stage = async () => await userEvent.click(screen.getByRole('button', { name: 'Done' }));

/** The footer's Pending summary without its eyebrow. */
const summary = () =>
  Array.from(screen.getByTestId('editor-changes').querySelectorAll('[data-facet]'), (li) =>
    li.textContent?.slice(0, -1)
  ).join(' · ');

/** Choose a model card in the band. Card text is name + type + facts, so the
 *  card is found by its NAME node rather than its whole accessible name. */
async function pickModel(name: string) {
  const card = within(screen.getByRole('listbox', { name: /Models/ }))
    .getAllByRole('option')
    .find((option) => within(option).queryByText(name) !== null);
  if (card === undefined) throw new Error(`no model card named ${name}`);
  await userEvent.click(card);
}

/** The declare path: type a name nothing matches, then take the declare card. */
async function declareModel(name: string) {
  await userEvent.clear(screen.getByLabelText('Filter models'));
  await userEvent.type(screen.getByLabelText('Filter models'), name);
  await userEvent.click(screen.getByRole('option', { name: new RegExp(`Declare "${name}"`) }));
}

const routeCells = (useCase: string) => screen.getByTestId(`route-row-${useCase}`);

it.each([true, false])(
  'judges picker eligibility from staged exposure (eligible: %s)',
  async (eligible) => {
    const narrow = ['chat', 'stream'] as const;
    const wide = ['chat', 'stream', 'tool_call'] as const;
    const target = model({
      ...other,
      exposedCapabilities: [...(eligible ? narrow : wide)],
    });
    const peer: RouteChange = {
      kind: 'route',
      useCase: 'chat',
      modelFacts: { provider: 'hosted', model: target.modelName, type: 'dense' },
      capabilityFacts: target.capabilityFacts,
      exposedCaps: [...(eligible ? wide : narrow)],
      // [#459] The other route's checklist was edited: it asserts this set.
      assertCapabilities: [...(eligible ? wide : narrow)],
      thinkMode: '',
      confirmUnknown: false,
    };
    const { onStage } = renderRouting({ models: [model(), target], draft: draftWith(peer) });
    await openRoute('agent', 'Assign');
    await userEvent.selectOptions(screen.getByLabelText('Provider'), 'hosted');
    if (!eligible) {
      await userEvent.click(screen.getByRole('button', { name: /\d+ cannot serve/ }));
    }
    const card = within(screen.getByRole('listbox', { name: 'Models for agent' }))
      .queryAllByRole('option')
      .find((option) => within(option).queryByText(target.modelName) !== null);
    expect(card).toBeDefined();
    if (card === undefined) throw new Error('eligible model was hidden');
    if (eligible) {
      expect(card).not.toHaveAttribute('aria-disabled');
      await userEvent.click(card);
      expect(screen.getByRole('checkbox', { name: /^tool_call/ })).toBeChecked();
      await stage();
      expect(onStage).toHaveBeenCalledTimes(1);
      expect(onStage.mock.calls[0][0][0].exposedCaps).toEqual(wide);
    } else {
      expect(card).toHaveAttribute('aria-disabled', 'true');
      expect(card).toHaveTextContent('agent needs tool_call');
      await userEvent.click(card);
      expect(screen.getByRole('checkbox', { name: /^tool_call/ })).toBeDisabled();
      expect(onStage).not.toHaveBeenCalled();
    }
  }
);

// ---------------------------------------------------------------------------
// The rows themselves.
// ---------------------------------------------------------------------------

describe('RoutingCard rows', () => {
  it('renders one row per known-or-authored use case', () => {
    expect(routeUseCases([{ useCase: 'summarize', role: 'chat-role' }])).toEqual([
      'agent',
      'analysis',
      'chat',
      'embedding',
      'planning',
      'summarize',
    ]);

    renderRouting({
      routes: [
        { useCase: 'chat', role: 'chat-role' },
        { useCase: 'summarize', role: 'chat-role' },
      ],
      models: [model({ routedUseCases: ['chat', 'summarize'] })],
    });

    for (const useCase of ['agent', 'analysis', 'chat', 'embedding', 'planning', 'summarize']) {
      expect(routeCells(useCase)).toBeInTheDocument();
    }
    // A known use case with no route is an offer, not a defect.
    expect(within(routeCells('agent')).getByText('No model')).toBeInTheDocument();
    expect(within(routeCells('chat')).getByText('Ready')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Assign route embedding' })).toBeInTheDocument();
  });

  it('reads an applied model that misses its floor as Incompatible', () => {
    renderRouting({
      routes: [{ useCase: 'agent', role: 'chat-role' }],
      models: [model({ routedUseCases: ['agent'] })],
    });
    expect(within(routeCells('agent')).getByText('Incompatible')).toBeInTheDocument();
  });

  // #493: a route the draft leaves alone may already fall short. Apply no
  // longer refuses an unrelated edit for it, so the row warns, naming what
  // is missing as visible text; a route the draft changes onto a model that
  // falls short is what Apply refuses.
  it('warns on an untouched route that already falls short, naming what it lacks', () => {
    renderRouting({
      routes: [
        { useCase: 'agent', role: 'agent-role' },
        { useCase: 'embedding', role: 'chat-role' },
      ],
      models: [
        { ...other, role: 'agent-role', routedUseCases: ['agent'] },
        model({ routedUseCases: ['embedding'] }),
      ],
    });
    const status = within(routeCells('embedding')).getByText('Incompatible').closest('[data-tone]');
    expect(status).toHaveAttribute('data-tone', 'warn');
    expect(status).toHaveTextContent('Incompatibleneeds embed');
  });

  it('reads a staged route that falls short as Incompatible, the refusal tone', () => {
    renderRouting({
      routes: [{ useCase: 'chat', role: 'chat-role' }],
      draft: draftWith({
        kind: 'route',
        useCase: 'chat',
        modelFacts: { provider: 'hosted', model: 'gpt-5', type: 'dense' },
        capabilityFacts: other.capabilityFacts,
        exposedCaps: ['chat'],
        assertCapabilities: ['chat'], // [#459] the narrowed checklist is asserted
        thinkMode: '',
        confirmUnknown: false,
      }),
    });
    const status = within(routeCells('chat')).getByText('Incompatible').closest('[data-tone]');
    expect(status).toHaveAttribute('data-tone', 'bad');
    expect(status).toHaveTextContent('needs stream');
  });

  it('shows the staged model and marks the row Modified before Apply', () => {
    renderRouting({
      draft: draftWith({
        kind: 'route',
        useCase: 'chat',
        modelFacts: { provider: 'hosted', model: 'gpt-5', type: 'dense' },
        capabilityFacts: { caps: ['chat', 'stream'], knownCaps: [...CAPABILITY_NAMES] },
        exposedCaps: ['chat', 'stream'],
        thinkMode: '',
        confirmUnknown: false,
      }),
      rows: new Map([
        ['chat', { modified: true, keyStaged: false, needsReview: false, affected: false }],
      ]),
    });

    const row = routeCells('chat');
    expect(within(row).getByText('gpt-5')).toBeInTheDocument();
    expect(within(row).getByText('Modified')).toBeInTheDocument();
  });

  it('marks every populated row Modified while the source is not the applied document', () => {
    renderRouting({ draft: { ...cleanDraft(testRevision), source: { kind: 'blank' } } });
    expect(within(routeCells('chat')).getByText('Modified')).toBeInTheDocument();
    // No model still takes precedence over the source-derived Modified.
    expect(within(routeCells('agent')).getByText('No model')).toBeInTheDocument();
  });

  it('prefers Needs review over Modified', () => {
    renderRouting({
      rows: new Map([
        ['chat', { modified: true, keyStaged: false, needsReview: true, affected: false }],
      ]),
    });
    expect(within(routeCells('chat')).getByText('Needs review')).toBeInTheDocument();
  });

  it('renders a use-case diagnostic inside the row that owns it', () => {
    renderRouting({
      diagnostics: [
        {
          code: 'eligibility_ineligible',
          subjectKind: 'use_case',
          subjectName: 'chat',
          blocking: true,
        },
      ],
    });
    const text = 'This model does not meet every affected use-case requirement.';
    // [C6] A row-owned diagnostic is a sibling detail row in the row's rowgroup.
    expect(within(routeCells('chat').parentElement!).getByText(text)).toBeInTheDocument();
    expect(within(routeCells('agent')).queryByText(text)).not.toBeInTheDocument();
  });

  it('offers no editing controls while the configuration is not editable', () => {
    renderRouting({ editable: false });
    expect(screen.queryByRole('button', { name: /route chat/ })).not.toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// Defined models: fallback-aware routedUseCases and removable.
// ---------------------------------------------------------------------------

describe('RoutingCard defined models', () => {
  it('lists only unrouted models and offers Remove only for removable ones', () => {
    renderRouting({
      models: [
        model(),
        // Reached only through another role's fallback chain: routed, so it is
        // not a defined-model row at all.
        model({ role: 'fallback-role', modelName: 'fallback-m', routedUseCases: ['chat'] }),
        // Unrouted but still referenced as a fallback target: not removable.
        model({ role: 'orphan-role', modelName: 'orphan-m', routedUseCases: [], removable: false }),
        other,
      ],
    });

    expect(screen.queryByTestId('defined-model-row-fallback-role')).not.toBeInTheDocument();
    expect(screen.getByTestId('defined-model-row-orphan-role')).toBeInTheDocument();
    // Every defined row can be assigned; only a removable one offers Remove.
    const orphan = screen.getByTestId('defined-model-row-orphan-role');
    expect(
      within(orphan).getByRole('button', { name: 'Assign… model orphan-m, role orphan-role' })
    ).toBeInTheDocument();
    expect(within(orphan).queryByRole('button', { name: /Remove/ })).not.toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'Remove model role other-role' })
    ).toBeInTheDocument();
  });

  it('stages a guarded role removal', async () => {
    const { onStage } = renderRouting();
    await userEvent.click(screen.getByRole('button', { name: 'Remove model role other-role' }));
    expect(onStage).toHaveBeenCalledWith([{ kind: 'role-remove', role: 'other-role' }], []);
  });

  it('marks a role staged for removal Modified', () => {
    renderRouting({
      roleRows: new Map([
        ['other-role', { modified: true, keyStaged: false, needsReview: false, affected: false }],
      ]),
    });
    expect(
      within(screen.getByTestId('defined-model-row-other-role')).getByText('Modified')
    ).toBeInTheDocument();
  });

  // The same reading order the dock's Models cards and the picker use: provider
  // groups in the providers list's order, role-alpha within each.
  it('groups the defined models by provider, role-alpha within', () => {
    const unrouted = (role: string, provider: string) =>
      model({ role, provider, routedUseCases: [], removable: false });
    renderRouting({
      routes: [],
      // Transport order: ascending by role, so the providers interleave.
      models: [
        unrouted('a-hosted', 'hosted'),
        unrouted('a-local', 'zeta-local'),
        unrouted('b-hosted', 'hosted'),
        unrouted('b-local', 'zeta-local'),
      ],
      providers: [providerRow(), providerRow({ name: 'zeta-local' })],
    });

    const defined = screen.getByRole('table', { name: 'Defined models' });
    expect(
      within(defined)
        .getAllByRole('row')
        .slice(1)
        .map((row) => row.getAttribute('data-testid'))
    ).toEqual([
      'defined-model-row-a-hosted',
      'defined-model-row-b-hosted',
      'defined-model-row-a-local',
      'defined-model-row-b-local',
    ]);
  });

  // Re-pressing Remove would only re-stage the identity it already holds, so a
  // staged removal swaps the control for its undo.
  it('offers the staged removal an undo instead of a re-stage', async () => {
    const { onStage } = renderRouting({
      roleRows: new Map([
        ['other-role', { modified: true, keyStaged: false, needsReview: false, affected: false }],
      ]),
    });
    expect(
      screen.queryByRole('button', { name: 'Remove model role other-role' })
    ).not.toBeInTheDocument();

    await userEvent.click(
      screen.getByRole('button', { name: 'Unstage removal of model role other-role' })
    );
    expect(onStage).toHaveBeenCalledWith([], ['role:other-role']);
  });
});

// ---------------------------------------------------------------------------
// The route editor.
// ---------------------------------------------------------------------------

describe('RouteEditor', () => {
  it('expands the row into a native fieldset seeded from the applied route', async () => {
    renderRouting();
    const edit = screen.getByRole('button', { name: 'Edit route chat' });
    expect(edit).toHaveAttribute('aria-expanded', 'false');
    await userEvent.click(edit);
    // [C6] Re-query: expanding wrapped the row in a rowgroup keyed differently,
    // so the node captured above is detached.
    expect(screen.getByRole('button', { name: 'Edit route chat' })).toHaveAttribute(
      'aria-expanded',
      'true'
    );

    const editor = screen.getByRole('group', { name: 'Route chat' });
    expect(within(editor).getByLabelText('Provider')).toHaveValue('hosted');
    expect(
      within(editor)
        .getByRole('listbox', { name: /Models/ })
        .querySelector('[aria-selected="true"]')
    ).toHaveTextContent('gpt-5-mini');
    const caps = within(editor).getByRole('group', {
      name: 'Capabilities exposed to chat — from gpt-5-mini',
    });
    // A locked chip names WHY it is locked (its accessible name carries it).
    const chatChip = within(caps).getByRole('checkbox', { name: 'chat, required' });
    expect(chatChip).toBeChecked();
    expect(chatChip).toBeDisabled();
    expect(within(caps).getByLabelText('insert')).not.toBeChecked();
  });

  it('stages a retarget of a role no other use case shares', async () => {
    const { onStage } = renderRouting();
    await openRoute('chat');
    expect(screen.queryByText(/also governs/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/keeps? using the current model/i)).not.toBeInTheDocument();

    await pickModel('gpt-5');
    await stage();

    // `other` exposes exactly what it declares — no selector override exists —
    // so this is §4.5's "declared caps arrive checked" case, and the seed is
    // the full declared set.
    expect(onStage).toHaveBeenCalledWith(
      [
        {
          kind: 'route',
          useCase: 'chat',
          modelFacts: { provider: 'hosted', model: 'gpt-5', type: 'dense' },
          capabilityFacts: {
            caps: ['chat', 'stream', 'tool_call', 'thinking'],
            knownCaps: [...CAPABILITY_NAMES],
          },
          exposedCaps: ['chat', 'stream', 'tool_call', 'thinking'],
          thinkMode: '',
          confirmUnknown: false,
        },
      ],
      []
    );
  });

  it('offers Done to keep a retained route marked Needs review, staging nothing', async () => {
    // A conflict or transport rejection keeps the draft but marks every change
    // Needs review, and Apply stays refused until each is kept or discarded.
    // Reopened, the editor seeds from the staged change, so nothing differs
    // from the row: Done must still be offered, and it only clears the review
    // marker. Rebuilding the change from the editor would lose facts the
    // refreshed catalog no longer carries (no card matches this 7B, 32k
    // retained model, so the editor seeds a manual model without them), and an
    // editor opened before a sibling's Done would write its stale
    // selector-wide values back over the group.
    const retained: RouteChange = {
      kind: 'route',
      useCase: 'chat',
      modelFacts: {
        provider: 'hosted',
        model: 'gpt-5',
        type: 'dense',
        parameters: '7B',
        contextWindow: 32768,
      },
      capabilityFacts: {
        caps: ['chat', 'stream', 'tool_call', 'thinking'],
        knownCaps: [...CAPABILITY_NAMES],
      },
      exposedCaps: ['chat', 'stream', 'tool_call', 'thinking'],
      thinkMode: '',
      confirmUnknown: false,
    };
    const draft = { ...draftWith(retained), needsReview: ['route:chat'] };
    const { onStage } = renderRouting({ draft });
    await openRoute('chat');

    const done = screen.getByRole('button', { name: 'Done' });
    // No Pending line renders when nothing differs, so Done must not point at it.
    expect(done).not.toHaveAttribute('aria-describedby');
    await stage();

    expect(onStage).toHaveBeenCalledTimes(1);
    expect(onStage).toHaveBeenCalledWith([], [], [retained]);
    // Kept, so the editor closes like any other Done.
    expect(screen.queryByRole('button', { name: 'Done' })).not.toBeInTheDocument();
  });

  it('drops a retained drop confirmation the refreshed rows no longer ask for', async () => {
    // Apply refuses a confirmation when nothing is dropped any more, which is
    // where a retained retarget lands once the applied model lost those fields
    // (or the write landed and only its response was lost). The editor asks no
    // question, so keeping the change must not keep the stale answer.
    const answered: RouteChange = {
      kind: 'route',
      useCase: 'chat',
      modelFacts: { provider: 'hosted', model: 'gpt-5', type: 'dense' },
      capabilityFacts: {
        caps: ['chat', 'stream', 'tool_call', 'thinking'],
        knownCaps: [...CAPABILITY_NAMES],
      },
      exposedCaps: ['chat', 'stream', 'tool_call', 'thinking'],
      thinkMode: '',
      confirmUnknown: false,
    };
    const retained: RouteChange = { ...answered, confirmDrops: ['think_tags'] };
    const draft = { ...draftWith(retained), needsReview: ['route:chat'] };
    const { onStage } = renderRouting({ draft });
    await openRoute('chat');
    expect(screen.queryByLabelText('Remove them and continue')).not.toBeInTheDocument();

    await stage();

    expect(onStage).toHaveBeenCalledWith([], [], [answered]);
  });

  it('offers only Close on a reopened staged route that needs no review', async () => {
    const staged: RouteChange = {
      kind: 'route',
      useCase: 'chat',
      modelFacts: { provider: 'hosted', model: 'gpt-5', type: 'dense' },
      capabilityFacts: {
        caps: ['chat', 'stream', 'tool_call', 'thinking'],
        knownCaps: [...CAPABILITY_NAMES],
      },
      exposedCaps: ['chat', 'stream', 'tool_call', 'thinking'],
      thinkMode: '',
      confirmUnknown: false,
    };
    renderRouting({ draft: draftWith(staged) });
    await openRoute('chat');

    expect(screen.queryByRole('button', { name: 'Done' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument();
  });

  it('paints the row and seeds the editor from the coalesced change, not the raw staging', async () => {
    const routes = [
      { useCase: 'chat', role: 'chat-role' },
      { useCase: 'summarize', role: 'summarize-role' },
    ];
    const models = [
      model(),
      model({
        role: 'summarize-role',
        modelName: 'gpt-5',
        effectiveCapabilities: ['chat', 'stream', 'thinking'],
        capabilityFacts: listedFacts(['chat', 'stream', 'thinking']),
        exposedCapabilities: ['chat', 'stream', 'thinking'],
        thinkMode: 'auto',
        routedUseCases: ['summarize'],
      }),
    ];
    const modelFacts = { provider: 'hosted', model: 'gpt-5', type: 'dense' as const };
    const capabilityFacts = {
      caps: ['chat', 'stream', 'thinking'] as const,
      knownCaps: [...CAPABILITY_NAMES],
    };
    // Two use cases staged onto ONE selector with differing selector-scoped
    // fields. §3.3 rebuilds the group from its LAST authority, so `chat`'s own
    // staging is not what Apply sends.
    const draft = draftWith(
      {
        kind: 'route',
        useCase: 'chat',
        modelFacts,
        capabilityFacts: { ...capabilityFacts, caps: [...capabilityFacts.caps] },
        exposedCaps: ['chat', 'stream', 'thinking'],
        thinkMode: 'auto',
        confirmUnknown: true,
      },
      {
        kind: 'route',
        useCase: 'summarize',
        modelFacts,
        capabilityFacts: { ...capabilityFacts, caps: [...capabilityFacts.caps] },
        exposedCaps: ['chat', 'stream'],
        thinkMode: '',
        confirmUnknown: true,
      }
    );

    renderRouting({ routes, models, draft });

    // The row paints the authority's think mode, not the one chat was staged with.
    const row = routeCells('chat');
    expect(within(row).getByText('gpt-5')).toBeInTheDocument();
    expect(within(row).queryByText('auto')).not.toBeInTheDocument();
    expect(within(row).getByText('—')).toBeInTheDocument();

    // The reopened editor agrees with the row.
    await openRoute('chat');
    const caps = screen.getByRole('group', {
      name: 'Capabilities exposed to chat — from gpt-5',
    });
    expect(within(caps).getByLabelText('thinking')).not.toBeChecked();
    expect(screen.queryByLabelText('Think mode')).not.toBeInTheDocument();

    // …and so does the request.
    const request = buildApplyRequest({ routes, models }, draft, vault(), 'apply', 'store');
    const staged = request.changes.find(
      (change): change is RouteChange => change.kind === 'route' && change.useCase === 'chat'
    );
    expect(staged?.exposedCaps).toEqual(['chat', 'stream']);
    expect(staged?.thinkMode).toBe('');
  });

  it('seeds a retarget from the selector persisted exposure, not the declared set', async () => {
    const { onStage } = renderRouting({
      routes: [
        { useCase: 'chat', role: 'chat-role' },
        { useCase: 'summarize', role: 'summarize-role' },
      ],
      models: [
        model(),
        model({
          role: 'summarize-role',
          modelName: 'gpt-5',
          // Declares four capabilities…
          effectiveCapabilities: ['chat', 'stream', 'tool_call', 'thinking'],
          capabilityFacts: listedFacts(['chat', 'stream', 'tool_call', 'thinking']),
          // …but the selector override `summarize` authored exposes two.
          exposedCapabilities: ['chat', 'stream'],
          routedUseCases: ['summarize'],
        }),
      ],
    });
    await openRoute('chat');
    await pickModel('gpt-5');

    const caps = screen.getByRole('group', {
      name: 'Capabilities exposed to chat — from gpt-5',
    });
    const chatChip = within(caps).getByRole('checkbox', { name: 'chat, required' });
    expect(chatChip).toBeChecked();
    expect(chatChip).toBeDisabled();
    expect(within(caps).getByLabelText('tool_call')).not.toBeChecked();
    expect(within(caps).getByLabelText('thinking')).not.toBeChecked();

    // [#493] The join shows summarize what it already shows: nothing to ask.
    expect(screen.queryByLabelText('Apply anyway')).not.toBeInTheDocument();
    await stage();
    // Staging must not re-widen what `summarize` narrowed: the override is
    // selector-wide, so a wider set here would rewrite the sibling's contract.
    expect(onStage.mock.calls[0][0][0].exposedCaps).toEqual(['chat', 'stream']);
  });

  it('discloses that a shared role forks and leaves its siblings alone', async () => {
    renderRouting({
      routes: [
        { useCase: 'chat', role: 'chat-role' },
        { useCase: 'summarize', role: 'chat-role' },
      ],
      models: [model({ routedUseCases: ['chat', 'summarize'] }), other],
    });
    await openRoute('chat');
    const fork = screen.getByText(/run on/);
    expect(fork).toHaveTextContent(
      'chat and summarize run on gpt-5-mini. Picking a different model here changes chat only; summarize keeps gpt-5-mini.'
    );
    // The names carry the weight: every route named is emphasised, the grammar is not.
    expect([...fork.querySelectorAll('strong')].map((node) => node.textContent)).toEqual([
      'chat',
      'summarize',
      'chat only',
    ]);
    // A pure fork governs chat alone: summarize stays on its role, so nothing
    // here reaches it and no caution claims otherwise — the notice stays a
    // single sentence.
    await pickModel('gpt-5');
    expect(fork.closest('div')?.querySelectorAll('p')).toHaveLength(1);
  });

  // The verb has to agree with the list, or a careful notice reads as machine
  // output: "chat also uses" but "chat and completion also use".
  it('agrees the disclosure verbs with more than one sibling', async () => {
    renderRouting({
      routes: [
        { useCase: 'chat', role: 'chat-role' },
        { useCase: 'summarize', role: 'chat-role' },
        { useCase: 'completion', role: 'chat-role' },
      ],
      models: [model({ routedUseCases: ['chat', 'completion', 'summarize'] }), other],
    });
    await openRoute('chat');

    expect(screen.getByText(/run on/)).toHaveTextContent(
      'chat, completion and summarize run on gpt-5-mini. Picking a different model here changes chat only; completion and summarize keep gpt-5-mini.'
    );
  });

  // `routedUseCases` is fallback-inclusive (a route whose chain reaches the
  // model is listed too), but "run on" and "keep" are claims about assignment:
  // the fork sentence reads the applied routes directly, like "used by".
  it('names only the routes assigned to the shared model, not the ones that fall back to it', async () => {
    renderRouting({
      routes: [
        { useCase: 'chat', role: 'chat-role' },
        { useCase: 'summarize', role: 'chat-role' },
        { useCase: 'completion', role: 'coding-role' },
      ],
      // Chains coding-role -> chat-role -> other-role (acyclic: go-llm rejects a
      // circular fallback), so summarize, assigned to chat-role, is in
      // other-role's routed set too and completion in every set: only the
      // routes table tells assigned from fallback, and subtracting the other
      // models' sets cannot pass.
      models: [
        model({ routedUseCases: ['chat', 'completion', 'summarize'] }),
        model({ role: 'coding-role', modelName: 'gpt-5-codex', routedUseCases: ['completion'] }),
        { ...other, routedUseCases: ['chat', 'completion', 'summarize'], removable: false },
      ],
    });
    await openRoute('chat');

    expect(screen.getByText(/run on/)).toHaveTextContent(
      'chat and summarize run on gpt-5-mini. Picking a different model here changes chat only; summarize keeps gpt-5-mini.'
    );
  });

  it('says nothing about a fork when every other route only falls back to the model', async () => {
    renderRouting({
      routes: [
        { useCase: 'chat', role: 'chat-role' },
        { useCase: 'summarize', role: 'summarize-role' },
      ],
      models: [
        model({ routedUseCases: ['chat', 'summarize'] }),
        model({ role: 'summarize-role', modelName: 'gpt-5', routedUseCases: ['summarize'] }),
      ],
    });
    await openRoute('chat');

    expect(screen.queryByText(/run on/)).not.toBeInTheDocument();
  });

  // The coupling surfaces BEFORE the editor opens: a neutral strip marker
  // read from the fallback-inclusive `routedUseCases` ("also serves" is true
  // of a fallback route); the in-editor fork notice names assigned routes
  // only, and the two are never on screen together for one row.
  it('marks a strip whose model also serves other routes, naming them', () => {
    renderRouting({
      routes: [
        { useCase: 'chat', role: 'chat-role' },
        { useCase: 'summarize', role: 'chat-role' },
        { useCase: 'completion', role: 'chat-role' },
      ],
      models: [model({ routedUseCases: ['chat', 'completion', 'summarize'] }), other],
    });

    // [W6] The names are visible, not a count one hover away.
    expect(
      within(routeCells('chat')).getByText('Model also serves completion and summarize')
    ).toBeInTheDocument();
    // The sibling rows carry their own markers, each naming its own others.
    expect(
      within(routeCells('summarize')).getByText('Model also serves chat and completion')
    ).toBeInTheDocument();
  });

  it('names a single sibling and marks nothing when unshared', () => {
    renderRouting({
      routes: [
        { useCase: 'chat', role: 'chat-role' },
        { useCase: 'summarize', role: 'chat-role' },
      ],
      models: [model({ routedUseCases: ['chat', 'summarize'] }), other],
    });
    expect(within(routeCells('chat')).getByText('Model also serves summarize')).toBeInTheDocument();
    // agent resolves to nothing here, and nothing else is shared.
    expect(within(routeCells('agent')).queryByText(/Model also serves/)).not.toBeInTheDocument();
  });

  it('yields the marker to the editor notice while the row is open', async () => {
    renderRouting({
      routes: [
        { useCase: 'chat', role: 'chat-role' },
        { useCase: 'summarize', role: 'chat-role' },
      ],
      models: [model({ routedUseCases: ['chat', 'summarize'] }), other],
    });
    expect(within(routeCells('chat')).getByText('Model also serves summarize')).toBeInTheDocument();

    await openRoute('chat');
    // One coupling, told once: the marker hides and the caution notice names
    // the same sibling the marker named.
    expect(within(routeCells('chat')).queryByText(/Model also serves/)).not.toBeInTheDocument();
    expect(screen.getByText(/run on/)).toHaveTextContent(
      'chat and summarize run on gpt-5-mini. Picking a different model here changes chat only; summarize keeps gpt-5-mini.'
    );
  });

  it('suppresses the marker while a staged retarget paints a different model', () => {
    // chat and summarize share chat-role; chat is staged onto gpt-5. The
    // collapsed chat row paints the STAGED model, and the coupling belongs to
    // the model being replaced — describing gpt-5 with the old model's marker
    // would lie. The unstaged sibling keeps its marker.
    renderRouting({
      routes: [
        { useCase: 'chat', role: 'chat-role' },
        { useCase: 'summarize', role: 'chat-role' },
      ],
      models: [model({ routedUseCases: ['chat', 'summarize'] }), other],
      draft: draftWith({
        kind: 'route',
        useCase: 'chat',
        modelFacts: { provider: 'hosted', model: 'gpt-5', type: 'dense' },
        capabilityFacts: {
          caps: ['chat', 'stream', 'tool_call', 'thinking'],
          knownCaps: [...CAPABILITY_NAMES],
        },
        exposedCaps: ['chat', 'stream'],
        thinkMode: '',
        confirmUnknown: true,
      }),
    });

    const row = routeCells('chat');
    expect(within(row).getByText('gpt-5')).toBeInTheDocument();
    expect(within(row).queryByText(/Model also serves/)).not.toBeInTheDocument();
    // [W6] summarize's model will no longer serve chat once the retarget lands, so its
    // marker names nobody: it describes what Apply leaves, never what it undoes.
    expect(
      within(routeCells('summarize')).queryByText(/Model also serves/)
    ).not.toBeInTheDocument();
  });

  it('discloses the selector-wide reach of the change from the projected draft', async () => {
    renderRouting({
      routes: [
        { useCase: 'chat', role: 'chat-role' },
        { useCase: 'agent', role: 'agent-role' },
      ],
      models: [
        model(),
        model({
          role: 'agent-role',
          modelName: 'gpt-5',
          effectiveCapabilities: ['chat', 'stream', 'tool_call', 'thinking'],
          capabilityFacts: listedFacts(['chat', 'stream', 'tool_call', 'thinking']),
          exposedCapabilities: ['chat', 'stream', 'tool_call', 'thinking'],
          routedUseCases: ['agent'],
        }),
      ],
    });
    await openRoute('chat');
    // Staging chat onto the agent's selector with the exposure agent already
    // has is checked against agent's floor but changes nothing for it [#307];
    // once the edit changes the model, it changes it for agent too — but chat
    // JOINS that selector, and only an override writes Think selector-wide,
    // so the notice says Think stays on this route.
    await pickModel('gpt-5');
    expect(screen.queryByText(/belong to/)).not.toBeInTheDocument();
    await userEvent.click(screen.getByLabelText(/^generate/));
    expect(screen.getByText(/belong to/)).toHaveTextContent(
      'agent also uses gpt-5. The abilities above belong to the model, so the change reaches them too; Think applies to this route only.'
    );
  });

  it('says Think reaches the selector when the draft already holds an override on it', async () => {
    // agent sits on gpt-5 with no Think, and the draft already stages an OVERRIDE
    // of that route (same facts) that sets one. The reducer coalesces the whole
    // selector group onto its latest change and the backend runs the group's
    // override selector-wide (SetRoleOverrides), so a route JOINING gpt-5 now sets
    // Think for agent too — the notice must say so, not "this route only".
    const agentModel = model({
      role: 'agent-role',
      modelName: 'gpt-5',
      effectiveCapabilities: ['chat', 'stream', 'tool_call', 'thinking'],
      capabilityFacts: listedFacts(['chat', 'stream', 'tool_call', 'thinking']),
      exposedCapabilities: ['chat', 'stream', 'tool_call', 'thinking'],
      routedUseCases: ['agent'],
    });
    const override: RouteChange = {
      kind: 'route',
      useCase: 'agent',
      modelFacts: { provider: 'hosted', model: 'gpt-5', type: 'dense' },
      capabilityFacts: agentModel.capabilityFacts,
      exposedCaps: ['chat', 'stream', 'tool_call', 'thinking'],
      thinkMode: 'always',
      confirmUnknown: false,
    };
    const routes = [
      { useCase: 'chat', role: 'chat-role' },
      { useCase: 'agent', role: 'agent-role' },
    ];
    const models = [model(), agentModel];
    const { onStage } = renderRouting({ routes, models, draft: draftWith(override) });
    await openRoute('chat');
    await pickModel('gpt-5');
    // [#307] The pick arrives with the override's values, so agent is left as
    // the draft already shows it; a Think of chat's own reaches agent too.
    expect(screen.queryByText(/belong to/)).not.toBeInTheDocument();
    await userEvent.selectOptions(screen.getByLabelText('Think mode'), 'auto');
    expect(screen.getByText(/belong to/)).toHaveTextContent(
      'agent also uses gpt-5. The abilities and Think mode above belong to the model, so the change reaches them too.'
    );
    await stage();
    const staged = onStage.mock.calls[0][0][0];
    // What Apply sends: the join is the group's latest change, so its Think is
    // the override's Think too.
    const projected = projectDraft({ routes, models }, draftWith(override, staged));
    expect(
      projected.changes.map((change) => (change.kind === 'route' ? change.thinkMode : change.kind))
    ).toEqual(['auto', 'auto']);
  });

  it('does not count its own earlier staging as the override a reopen replaces', async () => {
    // chat staged an OVERRIDE of its model (same full facts) that sets Think.
    // Reopened, the editor picks the same provider/model under DIFFERENT facts —
    // a retarget, which Done stages in place of the override (`stageChange`
    // replaces the identity). No override is left on the selector then, so
    // Think stays on this route: the notice must not read the replaced change.
    const shared: Pick<
      ModelProjection,
      'effectiveCapabilities' | 'capabilityFacts' | 'exposedCapabilities'
    > = {
      effectiveCapabilities: ['chat', 'stream', 'tool_call', 'thinking'],
      capabilityFacts: listedFacts(['chat', 'stream', 'tool_call', 'thinking']),
      exposedCapabilities: ['chat', 'stream', 'tool_call', 'thinking'],
    };
    const routes = [
      { useCase: 'chat', role: 'chat-role' },
      { useCase: 'agent', role: 'agent-role' },
    ];
    const models = [
      model({ ...shared, contextWindow: 32768 }),
      model({ ...shared, role: 'agent-role', parameters: '7B', routedUseCases: ['agent'] }),
    ];
    const override: RouteChange = {
      kind: 'route',
      useCase: 'chat',
      modelFacts: { provider: 'hosted', model: 'gpt-5-mini', type: 'dense', contextWindow: 32768 },
      capabilityFacts: shared.capabilityFacts,
      exposedCaps: ['chat', 'stream', 'tool_call', 'thinking'],
      thinkMode: 'always',
      confirmUnknown: false,
    };
    renderRouting({ routes, models, draft: draftWith(override) });
    await openRoute('chat');
    // Two cards share the name; the 7B facts line tells the agent's apart.
    const card = within(screen.getByRole('listbox', { name: /Models/ }))
      .getAllByRole('option')
      .find((option) => within(option).queryByText(/7B/) !== null);
    if (card === undefined) throw new Error('no 7B card');
    await userEvent.click(card);
    // [#307] The reach sentence waits for a change to the model's values.
    await userEvent.click(screen.getByLabelText(/^generate/));
    expect(screen.getByText(/belong to/)).toHaveTextContent(
      'agent also uses gpt-5-mini. The abilities above belong to the model, so the change reaches them too; Think applies to this route only.'
    );
  });

  it('says Think reaches every other staged route on the selector, override or not', async () => {
    // planning is already staged onto gpt-5 with Think always; summarize is
    // applied there. The reducer coalesces every staged route on a selector
    // onto the LATEST change, so a chat join makes its Think planning's Think
    // too — while summarize, applied and unstaged, keeps its own without an
    // override. The notice names exactly that split.
    const routes = [
      { useCase: 'chat', role: 'chat-role' },
      { useCase: 'planning', role: 'planning-role' },
      { useCase: 'analysis', role: 'analysis-role' },
      { useCase: 'summarize', role: 'other-role' },
    ];
    const models = [
      model(),
      model({ role: 'planning-role', modelName: 'gpt-4', routedUseCases: ['planning'] }),
      model({ role: 'analysis-role', modelName: 'gpt-4', routedUseCases: ['analysis'] }),
      { ...other, routedUseCases: ['summarize'] },
    ];
    const join = (useCase: string): RouteChange => ({
      kind: 'route',
      useCase,
      modelFacts: { provider: 'hosted', model: 'gpt-5', type: 'dense' },
      capabilityFacts: other.capabilityFacts,
      exposedCaps: ['chat', 'stream', 'tool_call', 'thinking'],
      thinkMode: 'always',
      confirmUnknown: false,
    });
    const { onStage } = renderRouting({
      routes,
      models,
      draft: draftWith(join('planning'), join('analysis')),
    });
    await openRoute('chat');
    await pickModel('gpt-5');
    // [#307] summarize is reached once the edit changes the model's values.
    await userEvent.click(screen.getByLabelText(/^generate/));
    // Two peers: the clause lists them after this route, one conjunction.
    expect(screen.getByText(/belong to/)).toHaveTextContent(
      'analysis, planning and summarize also use gpt-5. The abilities above belong to the model, so the change reaches them too; Think applies to this route, analysis and planning.'
    );

    await userEvent.selectOptions(screen.getByLabelText('Think mode'), 'auto');
    // [#350] summarize only gains generate, and the rest have floors: nothing to ask.
    expect(screen.queryByLabelText('Apply anyway')).not.toBeInTheDocument();
    await stage();
    const staged = onStage.mock.calls[0][0][0];
    const projected = projectDraft(
      { routes, models },
      draftWith(join('planning'), join('analysis'), staged)
    );
    expect(
      projected.changes.map((change) => (change.kind === 'route' ? change.thinkMode : change.kind))
    ).toEqual(['auto', 'auto', 'auto']);
  });

  it('names the floor before the empty set when both clauses stand', async () => {
    // A floored route on a model that never met it: unticking the last cap
    // leaves both refusals standing, and Done answers with the one naming what
    // chat is missing — the backend's own clause — not the generic one.
    const { onStage } = renderRouting({
      models: [
        model({
          effectiveCapabilities: ['generate'],
          capabilityFacts: listedFacts(['generate']),
          exposedCapabilities: ['generate'],
        }),
      ],
    });
    await openRoute('chat');
    await userEvent.click(screen.getByLabelText('generate'));
    await stage();
    expect(onStage).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent(/chat needs chat/);
    expect(screen.getByRole('alert')).not.toHaveTextContent(/Mark at least one/);
  });

  it('toggles an exposure off from the keyboard: Tab into the block, Space on generate, Pending and Done follow', async () => {
    // generate is optional for chat (the floor is only chat + stream), so it
    // stays an enabled chip while chat/stream lock as required-and-on. The
    // native checkbox does the work here — no keydown handler to test.
    renderRouting({
      models: [
        model({
          effectiveCapabilities: ['chat', 'generate', 'stream'],
          capabilityFacts: listedFacts(['chat', 'generate', 'stream']),
          exposedCapabilities: ['chat', 'generate', 'stream'],
        }),
        other,
      ],
    });
    await openRoute('chat');
    const generateCheckbox = screen.getByRole('checkbox', { name: /^generate/ });
    expect(generateCheckbox).toBeChecked();
    expect(screen.queryByRole('button', { name: 'Done' })).not.toBeInTheDocument();
    // The precondition the Tab walk relies on: chat/stream are locked
    // required-and-on, so they are disabled and Tab skips straight past them.
    expect(screen.getByRole('checkbox', { name: 'chat, required' })).toBeDisabled();
    expect(screen.getByRole('checkbox', { name: 'stream, required' })).toBeDisabled();

    // Tab from wherever opening the editor left focus, into the exposure
    // block: a bounded walk rather than one hop, because the model grid's
    // roving-tabindex card (and the Task-5 popup it opens on focus) sits
    // ahead of the chips in DOM order. The popup is not an error; only the
    // exposure block, the Pending line and Done are asserted below.
    let stops = 0;
    while (document.activeElement !== generateCheckbox) {
      stops += 1;
      if (stops > 40) throw new Error('Tab never reached the generate chip within 40 stops');
      await userEvent.tab();
    }

    await userEvent.keyboard(' ');
    expect(generateCheckbox).not.toBeChecked();
    expect(summary()).toBe('Capabilities: \u2212 generate');
    expect(screen.getByRole('button', { name: 'Done' })).toBeInTheDocument();
  });

  it('opens a join on the Think and exposure its selector already carries in the draft', async () => {
    // agent's staged override sets Think always on gpt-5. A chat join coalesces
    // onto whatever Done stages here, so the editor opens on always — a Done
    // that leaves Think alone keeps the override's value instead of wiping it
    // to the applied ''.
    const agentModel = model({
      role: 'agent-role',
      modelName: 'gpt-5',
      effectiveCapabilities: ['chat', 'generate', 'stream', 'tool_call', 'thinking'],
      capabilityFacts: listedFacts(['chat', 'generate', 'stream', 'tool_call', 'thinking']),
      exposedCapabilities: ['chat', 'generate', 'stream', 'tool_call', 'thinking'],
      routedUseCases: ['agent'],
    });
    // The override narrowed the exposure (no generate): the join must open on
    // THAT set, not on the applied five.
    const override: RouteChange = {
      kind: 'route',
      useCase: 'agent',
      modelFacts: { provider: 'hosted', model: 'gpt-5', type: 'dense' },
      capabilityFacts: agentModel.capabilityFacts,
      exposedCaps: ['chat', 'stream', 'tool_call', 'thinking'],
      assertCapabilities: ['chat', 'stream', 'tool_call', 'thinking'],
      thinkMode: 'always',
      confirmUnknown: false,
    };
    const routes = [
      { useCase: 'chat', role: 'chat-role' },
      { useCase: 'agent', role: 'agent-role' },
    ];
    const { onStage } = renderRouting({
      routes,
      models: [model(), agentModel],
      draft: draftWith(override),
    });
    await openRoute('chat');
    await pickModel('gpt-5');
    expect(screen.getByLabelText('Think mode')).toHaveValue('always');
    await stage();
    const staged = onStage.mock.calls[0][0][0];
    expect(staged.thinkMode).toBe('always');
    expect(staged.exposedCaps).toEqual(['chat', 'stream', 'tool_call', 'thinking']);
  });

  it('opens an applied route on the Think a staged join already gives its selector', async () => {
    // chat staged a join onto gpt-5 — agent's applied model — with Think auto.
    // Opening agent starts from auto: an untouched Done would otherwise stage
    // agent's applied '' as the group's authority and wipe the join's Think.
    const agentModel = model({
      role: 'agent-role',
      modelName: 'gpt-5',
      effectiveCapabilities: ['chat', 'stream', 'tool_call', 'thinking'],
      capabilityFacts: listedFacts(['chat', 'stream', 'tool_call', 'thinking']),
      exposedCapabilities: ['chat', 'stream', 'tool_call', 'thinking'],
      routedUseCases: ['agent'],
    });
    const join: RouteChange = {
      kind: 'route',
      useCase: 'chat',
      modelFacts: { provider: 'hosted', model: 'gpt-5', type: 'dense' },
      capabilityFacts: agentModel.capabilityFacts,
      exposedCaps: ['chat', 'stream', 'tool_call', 'thinking'],
      thinkMode: 'auto',
      confirmUnknown: false,
    };
    const { onUnstagedChange } = renderRouting({
      routes: [
        { useCase: 'chat', role: 'chat-role' },
        { useCase: 'agent', role: 'agent-role' },
      ],
      models: [model(), agentModel],
      draft: draftWith(join),
    });
    await openRoute('agent');
    expect(screen.getByLabelText('Think mode')).toHaveValue('auto');
    // A join writes no Think onto its neighbour, so agent's ROW still shows
    // its applied Default; the editor opens on the group's auto and says what
    // Done would make of it — the Apply gate is held from the first render.
    expect(summary()).toBe('Think mode: Auto (was Default)');
    expect(onUnstagedChange).toHaveBeenLastCalledWith(routeRowKey('agent'), true);
  });

  it('opens an applied route clean when the staged group already overrides its selector', async () => {
    // chat staged an OVERRIDE (its own applied model) with Think auto; agent
    // shares the selector, so its row already shows auto: nothing to say.
    const shared = model({
      role: 'agent-role',
      routedUseCases: ['agent'],
      exposedCapabilities: ['chat', 'stream', 'thinking'],
      capabilityFacts: listedFacts(['chat', 'stream', 'thinking']),
      effectiveCapabilities: ['chat', 'stream', 'thinking'],
    });
    const override: RouteChange = {
      kind: 'route',
      useCase: 'chat',
      modelFacts: { provider: 'hosted', model: 'gpt-5-mini', type: 'dense' },
      capabilityFacts: shared.capabilityFacts,
      exposedCaps: ['chat', 'stream', 'thinking'],
      thinkMode: 'auto',
      confirmUnknown: false,
    };
    const { onUnstagedChange } = renderRouting({
      routes: [
        { useCase: 'chat', role: 'chat-role' },
        { useCase: 'agent', role: 'agent-role' },
      ],
      models: [model({ ...shared, role: 'chat-role', routedUseCases: ['chat'] }), shared],
      draft: draftWith(override),
    });
    await openRoute('agent');
    expect(screen.getByLabelText('Think mode')).toHaveValue('auto');
    expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument();
    expect(onUnstagedChange).toHaveBeenLastCalledWith(routeRowKey('agent'), false);
  });

  it('opens a route a join leaves alone on its own capabilities, clean (#512)', async () => {
    // chat joins shared-model declared Dense with what Dense derives; nothing
    // on the selector holds a list, so Apply sends no override and embedding's
    // role keeps deriving embed. Its editor says so and stages nothing.
    const derivedDense: CapabilityName[] = ['chat', 'generate', 'stream'];
    const embedModel = model({
      role: 'embed-role',
      modelName: 'shared-model',
      type: 'embedding',
      effectiveCapabilities: ['embed'],
      capabilityFacts: listedFacts(['embed']),
      exposedCapabilities: ['embed'],
      routedUseCases: ['embedding'],
    });
    const join: RouteChange = {
      kind: 'route',
      useCase: 'chat',
      modelFacts: { provider: 'hosted', model: 'shared-model', type: 'dense' },
      capabilityFacts: { caps: derivedDense, knownCaps: [...CAPABILITY_NAMES] },
      exposedCaps: derivedDense,
      thinkMode: '',
      confirmUnknown: false,
    };
    const { onUnstagedChange } = renderRouting({
      routes: [
        { useCase: 'chat', role: 'chat-role' },
        { useCase: 'embedding', role: 'embed-role' },
      ],
      models: [
        model({
          modelName: 'chat-model',
          effectiveCapabilities: derivedDense,
          capabilityFacts: listedFacts(derivedDense),
          exposedCapabilities: derivedDense,
        }),
        embedModel,
        model({ ...embedModel, role: 'spare-role', modelName: 'spare-embed', routedUseCases: [] }),
      ],
      draft: draftWith(join),
    });
    await openRoute('embedding');
    expect(screen.getByRole('checkbox', { name: /^embed/ })).toBeChecked();
    expect(screen.queryByText(/does not declare/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument();
    expect(onUnstagedChange).toHaveBeenLastCalledWith(routeRowKey('embedding'), false);
    // The band judges its own model by the same values: eligible, not hidden.
    const band = within(screen.getByRole('listbox', { name: 'Models for embedding' }));
    expect(band.getByRole('option', { name: /shared-model/ })).toBeInTheDocument();

    // Choosing another model and then its own back re-seeds the same way.
    await pickModel('spare-embed');
    expect(onUnstagedChange).toHaveBeenLastCalledWith(routeRowKey('embedding'), true);
    await pickModel('shared-model');
    expect(screen.getByRole('checkbox', { name: /^embed/ })).toBeChecked();
    expect(screen.queryByText(/does not declare/)).not.toBeInTheDocument();
    expect(onUnstagedChange).toHaveBeenLastCalledWith(routeRowKey('embedding'), false);
  });

  it.each([
    ['hosted', 'fresh-model', true],
    ['other-provider', 'fresh-model', false],
    ['hosted', 'different-model', false],
  ] as const)(
    'seeds a manual join from its exact staged selector (%s/%s)',
    async (provider, name, sharesSelector) => {
      const peer: RouteChange = {
        kind: 'route',
        useCase: 'chat',
        modelFacts: { provider: 'hosted', model: 'fresh-model', type: 'dense' },
        capabilityFacts: {
          caps: ['chat', 'generate', 'stream', 'tool_call', 'thinking'],
          knownCaps: [...CAPABILITY_NAMES],
        },
        exposedCaps: ['chat', 'stream', 'tool_call', 'thinking'],
        // [#459] A hand declaration asserts what it exposes.
        assertCapabilities: ['chat', 'stream', 'tool_call', 'thinking'],
        thinkMode: 'always',
        confirmUnknown: false,
      };
      const draft = draftWith(peer);
      const base = { routes: [{ useCase: 'chat', role: 'chat-role' }], models: [model()] };
      const { onStage } = renderRouting({
        ...base,
        draft,
        providers: [providerRow(), providerRow({ name: 'other-provider' })],
      });
      await openRoute('agent', 'Assign');
      await userEvent.selectOptions(screen.getByLabelText('Provider'), provider);
      await declareModel(name);
      await userEvent.selectOptions(screen.getByLabelText('Type'), 'dense');
      if (sharesSelector) {
        expect(screen.getByLabelText('Think mode')).toHaveValue('always');
        const declared = screen.getByRole('group', { name: 'Capabilities this model supports' });
        const exposure = screen.getByRole('group', {
          name: 'What agent may use — from fresh-model',
        });
        expect(within(declared).getByLabelText('generate')).toBeChecked();
        expect(within(exposure).getByLabelText('generate')).not.toBeChecked();
      } else {
        expect(screen.queryByLabelText('Think mode')).not.toBeInTheDocument();
      }
      await stage();
      expect(onStage).toHaveBeenCalledTimes(1);
      const joined = onStage.mock.calls[0][0][0] as RouteChange;
      expect(joined.exposedCaps).toEqual(
        sharesSelector ? peer.exposedCaps : ['chat', 'stream', 'tool_call']
      );
      expect(joined.thinkMode).toBe(sharesSelector ? 'always' : '');
      if (sharesSelector) expect(joined.capabilityFacts).toEqual(peer.capabilityFacts);
      const request = buildApplyRequest(
        base,
        stageChange(draft, joined, vault()),
        vault(),
        'apply',
        'store'
      );
      expect(
        request.changes.find((change) => change.kind === 'route' && change.useCase === 'chat')
      ).toEqual(peer);
    }
  );

  it.each(['fresh-model', 'fresh-model-custom'])(
    'adopts only the completed manual name when Done blurs it (%s)',
    async (name) => {
      const peer: RouteChange = {
        kind: 'route',
        useCase: 'chat',
        modelFacts: { provider: 'hosted', model: 'fresh-model', type: 'dense' },
        capabilityFacts: {
          caps: ['chat', 'stream', 'tool_call', 'thinking'],
          knownCaps: [...CAPABILITY_NAMES],
        },
        exposedCaps: ['chat', 'stream', 'tool_call', 'thinking'],
        thinkMode: 'always',
        confirmUnknown: false,
      };
      const { onStage } = renderRouting({ models: [model()], draft: draftWith(peer) });
      await openRoute('agent', 'Assign');
      await userEvent.selectOptions(screen.getByLabelText('Provider'), 'hosted');
      await declareModel('scratch');
      await userEvent.selectOptions(screen.getByLabelText('Type'), 'dense');
      const input = screen.getByLabelText('Model name');
      await userEvent.clear(input);
      await userEvent.type(input, name);
      // A staged name can be only the prefix of the one still being typed.
      expect(screen.queryByLabelText('Think mode')).not.toBeInTheDocument();
      await stage();
      expect(onStage).toHaveBeenCalledTimes(1);
      const joined = onStage.mock.calls[0][0][0] as RouteChange;
      const caps = name === 'fresh-model' ? peer.exposedCaps : ['chat', 'stream', 'tool_call'];
      expect(joined.modelFacts.model).toBe(name);
      expect(joined.capabilityFacts.caps).toEqual(caps);
      expect(joined.exposedCaps).toEqual(caps);
      expect(joined.thinkMode).toBe(name === 'fresh-model' ? 'always' : '');
    }
  );

  it('keeps explicit manual exposure and Think edits after adopting staged values', async () => {
    const peer: RouteChange = {
      kind: 'route',
      useCase: 'chat',
      modelFacts: { provider: 'hosted', model: 'fresh-model', type: 'dense' },
      capabilityFacts: {
        caps: ['chat', 'generate', 'stream', 'tool_call', 'thinking'],
        knownCaps: [...CAPABILITY_NAMES],
      },
      exposedCaps: ['chat', 'generate', 'stream', 'tool_call', 'thinking'],
      thinkMode: 'always',
      confirmUnknown: false,
    };
    const { onStage } = renderRouting({ models: [model()], draft: draftWith(peer) });
    await openRoute('agent', 'Assign');
    await userEvent.selectOptions(screen.getByLabelText('Provider'), 'hosted');
    await declareModel('fresh-model');
    await userEvent.selectOptions(screen.getByLabelText('Type'), 'dense');
    const exposure = screen.getByRole('group', {
      name: 'What agent may use — from fresh-model',
    });
    await userEvent.click(within(exposure).getByLabelText('generate'));
    await userEvent.selectOptions(screen.getByLabelText('Think mode'), 'toggle');
    // Returning to an unchanged name must not reapply its original seed.
    await userEvent.click(screen.getByLabelText('Model name'));
    await userEvent.tab();
    expect(screen.getByLabelText('Think mode')).toHaveValue('toggle');
    expect(within(exposure).getByLabelText('generate')).not.toBeChecked();
    // Half-typed names and non-selector facts must not re-seed over explicit edits.
    await userEvent.type(screen.getByLabelText('Model name'), '-custom');
    await userEvent.selectOptions(screen.getByLabelText('Type'), 'moe');
    expect(screen.getByLabelText('Think mode')).toHaveValue('toggle');
    await stage();
    const joined = onStage.mock.calls[0][0][0] as RouteChange;
    expect(joined.exposedCaps).toEqual(['chat', 'stream', 'tool_call', 'thinking']);
    expect(joined.thinkMode).toBe('toggle');
    expect(joined.capabilityFacts.caps).toEqual(peer.capabilityFacts.caps);
  });

  it('keeps a Think a staged selector holds behind unexposed thinking when a hand declaration adopts it', async () => {
    // [#311] The adopted checklist arrives with the staged exposure, not the
    // declared set: thinking is declared but not exposed, so the Think behind
    // it stays until thinking is actually unticked.
    const peer: RouteChange = {
      kind: 'route',
      useCase: 'chat',
      modelFacts: { provider: 'hosted', model: 'fresh-model', type: 'dense' },
      capabilityFacts: {
        caps: ['chat', 'stream', 'tool_call', 'thinking'],
        knownCaps: [...CAPABILITY_NAMES],
      },
      exposedCaps: ['chat', 'stream', 'tool_call'],
      thinkMode: 'auto',
      confirmUnknown: false,
    };
    const { onStage } = renderRouting({ models: [model()], draft: draftWith(peer) });
    await openRoute('agent', 'Assign');
    await userEvent.selectOptions(screen.getByLabelText('Provider'), 'hosted');
    await declareModel('fresh-model');
    await userEvent.selectOptions(screen.getByLabelText('Type'), 'dense');
    // thinking is unexposed, so the Think select is not shown; the staged
    // change carries the Think the selector holds.
    await stage();
    const joined = onStage.mock.calls[0][0][0] as RouteChange;
    expect(joined.exposedCaps).toEqual(['chat', 'stream', 'tool_call']);
    expect(joined.thinkMode).toBe('auto');
  });

  it('reopens an adopted hand-declared model with its hidden Think intact', async () => {
    // [#311] The staged join declares thinking but exposes none and keeps
    // thinkMode auto. Reopened untouched, nothing is cleared and nothing is
    // there to stage: the checklist and the arrival are seeded from one
    // exposure, never from the declaration.
    const peer: RouteChange = {
      kind: 'route',
      useCase: 'chat',
      modelFacts: { provider: 'hosted', model: 'fresh-model', type: 'dense' },
      capabilityFacts: {
        caps: ['chat', 'stream', 'tool_call', 'thinking'],
        knownCaps: [...CAPABILITY_NAMES],
      },
      exposedCaps: ['chat', 'stream', 'tool_call'],
      thinkMode: 'auto',
      confirmUnknown: false,
    };
    const adopted: RouteChange = { ...peer, useCase: 'agent' };
    const { onStage } = renderRouting({ models: [model()], draft: draftWith(peer, adopted) });
    // Unrouted in the applied document, so the row still offers Assign.
    await openRoute('agent', 'Assign');
    expect(screen.queryByText(/cleared/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Done' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument();
    expect(onStage).not.toHaveBeenCalled();
  });

  it('re-seeds from its own coalesced staging when a pick returns to that model', async () => {
    // chat staged an override on its model that narrows the exposure and sets
    // Think. Reopened, the user picks another model, then the original again:
    // the checklist and Think come back from the staged change — the group's
    // current values — not from the model's raw declared exposure, which
    // would silently widen the override and drop its Think.
    const current = model({
      effectiveCapabilities: ['chat', 'stream', 'tool_call', 'thinking'],
      capabilityFacts: listedFacts(['chat', 'stream', 'tool_call', 'thinking']),
      exposedCapabilities: ['chat', 'stream', 'tool_call', 'thinking'],
    });
    const override: RouteChange = {
      kind: 'route',
      useCase: 'chat',
      modelFacts: { provider: 'hosted', model: 'gpt-5-mini', type: 'dense' },
      capabilityFacts: current.capabilityFacts,
      exposedCaps: ['chat', 'stream', 'thinking'],
      assertCapabilities: ['chat', 'stream', 'thinking'],
      thinkMode: 'toggle',
      confirmUnknown: false,
    };
    renderRouting({ models: [current, other], draft: draftWith(override) });
    await openRoute('chat');
    expect(screen.getByLabelText('Think mode')).toHaveValue('toggle');
    expect(screen.getByLabelText('tool_call')).not.toBeChecked();

    await pickModel('gpt-5');
    expect(screen.getByLabelText('Think mode')).toHaveValue('');
    expect(screen.getByLabelText('tool_call')).toBeChecked();

    await pickModel('gpt-5-mini');
    expect(screen.getByLabelText('Think mode')).toHaveValue('toggle');
    expect(screen.getByLabelText('tool_call')).not.toBeChecked();
    expect(screen.getByLabelText('thinking')).toBeChecked();
  });

  it('refuses a join whose Think differs from what a sibling already sets on the model', async () => {
    const { onStage } = renderRouting({
      routes: [
        { useCase: 'chat', role: 'chat-role' },
        { useCase: 'agent', role: 'agent-role' },
      ],
      models: [
        model(),
        model({
          role: 'agent-role',
          modelName: 'gpt-5',
          effectiveCapabilities: ['chat', 'stream', 'tool_call', 'thinking'],
          capabilityFacts: listedFacts(['chat', 'stream', 'tool_call', 'thinking']),
          exposedCapabilities: ['chat', 'stream', 'tool_call', 'thinking'],
          thinkMode: 'auto',
          routedUseCases: ['agent'],
        }),
      ],
    });
    await openRoute('chat');
    await pickModel('gpt-5');
    expect(screen.getByLabelText('Think mode')).toHaveValue('auto');

    // go-llm refuses the finished document when two roles on one selector set
    // different non-empty think modes (selectorPairConflict): say so before Apply.
    await userEvent.selectOptions(screen.getByLabelText('Think mode'), 'always');
    const conflict = screen.getByText(/already sets Think/);
    expect(conflict).toHaveTextContent(
      'agent already sets Think to auto on this model; a route joining it cannot set a different Think mode.'
    );
    expect(conflict.closest('div')).toHaveAttribute('data-tone', 'blocking');
    await stage();
    expect(onStage).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent(/already sets Think to auto/);

    await userEvent.selectOptions(screen.getByLabelText('Think mode'), 'auto');
    expect(screen.queryByText(/already sets Think/)).not.toBeInTheDocument();
    await stage();
    expect(onStage).toHaveBeenCalledTimes(1);
    expect(onStage.mock.calls[0][0][0].thinkMode).toBe('auto');
  });

  /** gpt-5 as a sibling role that sets Think, so a join has something to conflict with. */
  const thinkingGpt5 = (over: Partial<ModelProjection>): ModelProjection =>
    model({
      modelName: 'gpt-5',
      effectiveCapabilities: ['chat', 'stream', 'tool_call', 'thinking'],
      capabilityFacts: listedFacts(['chat', 'stream', 'tool_call', 'thinking']),
      exposedCapabilities: ['chat', 'stream', 'tool_call', 'thinking'],
      thinkMode: 'auto',
      ...over,
    });

  it('ignores a Think-setting sibling the draft already moves off the model', async () => {
    // [W4-10] agent-role sets Think to auto on gpt-5, but the draft already
    // routes agent elsewhere: once applied, nothing of agent-role is left on
    // the selector for chat to conflict with.
    const { onStage } = renderRouting({
      routes: [
        { useCase: 'chat', role: 'chat-role' },
        { useCase: 'agent', role: 'agent-role' },
      ],
      models: [model(), thinkingGpt5({ role: 'agent-role', routedUseCases: ['agent'] })],
      draft: draftWith({
        kind: 'route',
        useCase: 'agent',
        modelFacts: { provider: 'hosted', model: 'claude', type: 'dense' },
        capabilityFacts: {
          caps: ['chat', 'stream', 'tool_call'],
          knownCaps: [...CAPABILITY_NAMES],
        },
        exposedCaps: ['chat', 'stream', 'tool_call'],
        thinkMode: '',
        confirmUnknown: false,
      }),
    });
    await openRoute('chat');
    await pickModel('gpt-5');
    await userEvent.selectOptions(screen.getByLabelText('Think mode'), 'always');
    expect(screen.queryByText(/already sets Think/)).not.toBeInTheDocument();
    await stage();
    expect(onStage).toHaveBeenCalledTimes(1);
    expect(onStage.mock.calls[0][0][0].thinkMode).toBe('always');
  });

  /** A staged route of `useCase` onto claude — a selector nothing else is on. */
  const routedAway = (useCase: string): Change => ({
    kind: 'route',
    useCase,
    modelFacts: { provider: 'hosted', model: 'claude', type: 'dense' },
    capabilityFacts: { caps: ['chat', 'stream', 'tool_call'], knownCaps: [...CAPABILITY_NAMES] },
    exposedCaps: ['chat', 'stream', 'tool_call'],
    thinkMode: '',
    confirmUnknown: false,
  });

  it('still names a sibling role whose only route the draft unassigns', async () => {
    // Unassigns run after every route plan: plan-role is still bound, with its
    // Think, when chat joins. With no route left to name, the role is named.
    const { onStage } = renderRouting({
      routes: [
        { useCase: 'chat', role: 'chat-role' },
        { useCase: 'planning', role: 'plan-role' },
      ],
      models: [model(), thinkingGpt5({ role: 'plan-role', routedUseCases: ['planning'] })],
      draft: draftWith({ kind: 'route-unassign', useCase: 'planning' }),
    });
    await openRoute('chat');
    await pickModel('gpt-5');
    await userEvent.selectOptions(screen.getByLabelText('Think mode'), 'always');
    expect(screen.getByText(/already sets Think/)).toHaveTextContent(
      'role plan-role already sets Think to auto on this model; a route joining it cannot set a different Think mode.'
    );
    await stage();
    expect(onStage).not.toHaveBeenCalled();
  });

  it('keeps the conflict when the leaving sibling is retargeted after this join', async () => {
    // Route plans run in stable-id order: `route:agent` joins gpt-5 before
    // `route:chat` moves chat-role off it, so the backend meets the conflict
    // and refuses. A transient conflict is still a refusal; say so.
    const { onStage } = renderRouting({
      routes: [
        { useCase: 'agent', role: 'agent-role' },
        { useCase: 'chat', role: 'chat-role' },
      ],
      models: [
        model({ role: 'agent-role', routedUseCases: ['agent'] }),
        thinkingGpt5({ role: 'chat-role', routedUseCases: ['chat'] }),
      ],
      draft: draftWith(routedAway('chat')),
    });
    await openRoute('agent');
    await pickModel('gpt-5');
    await userEvent.selectOptions(screen.getByLabelText('Think mode'), 'always');
    expect(screen.getByText(/already sets Think/)).toHaveTextContent(
      'role chat-role (its chat route leaves after this join) already sets Think to auto on this model; a route joining it cannot set a different Think mode.'
    );
    await stage();
    expect(onStage).not.toHaveBeenCalled();
  });

  it('names what a fork source keeps serving when one of its routes leaves', async () => {
    // pair-role serves chat and summarize; the draft moves chat elsewhere. A
    // fork leaves the source role on gpt-5 with summarize and its Think.
    const { onStage } = renderRouting({
      routes: [
        { useCase: 'agent', role: 'agent-role' },
        { useCase: 'chat', role: 'pair-role' },
        { useCase: 'summarize', role: 'pair-role' },
      ],
      models: [
        model({ role: 'agent-role', routedUseCases: ['agent'] }),
        thinkingGpt5({ role: 'pair-role', routedUseCases: ['chat', 'summarize'] }),
      ],
      draft: draftWith(routedAway('chat')),
    });
    await openRoute('agent');
    await pickModel('gpt-5');
    await userEvent.selectOptions(screen.getByLabelText('Think mode'), 'always');
    expect(screen.getByText(/already sets Think/)).toHaveTextContent(
      'summarize already sets Think to auto on this model; a route joining it cannot set a different Think mode.'
    );
    await stage();
    expect(onStage).not.toHaveBeenCalled();
  });

  it('names a route once in the Think conflict, however many sibling roles reach it', async () => {
    // routedUseCases is fallback-inclusive: judge-role is reached only through
    // agent-role's chain, so both roles name agent. The notice says it once.
    renderRouting({
      routes: [
        { useCase: 'chat', role: 'chat-role' },
        { useCase: 'agent', role: 'agent-role' },
      ],
      models: [
        model(),
        thinkingGpt5({ role: 'agent-role', routedUseCases: ['agent'] }),
        thinkingGpt5({ role: 'judge-role', routedUseCases: ['agent'] }),
      ],
    });
    await openRoute('chat');
    await pickModel('gpt-5');
    await userEvent.selectOptions(screen.getByLabelText('Think mode'), 'always');
    expect(screen.getByText(/already sets? Think/)).toHaveTextContent(
      /^agent already sets Think to auto on this model; a route joining it cannot set a different Think mode\.$/
    );
  });

  /**
   * gpt-5 as the projection would report it: an OWNER role declares the set
   * explicitly, so its effective, exposed and `capabilityOverride` sets are
   * one and the same; a DERIVING dense role resolves to the type defaults
   * (chat, generate, stream) and owns nothing, while `exposed` still shows the
   * selector's folded override when a sibling owns one.
   */
  const OWNED: CapabilityName[] = ['chat', 'stream', 'tool_call'];
  const DERIVED: CapabilityName[] = ['chat', 'generate', 'stream'];
  // [#459] What gpt-5 answers once no role on it holds a list, as the backend
  // projects it for a listed selector: the type floor, and tool_call from
  // go-llm's catalog.
  const GPT5_UNLISTED: CapabilityFacts = {
    caps: ['chat', 'generate', 'stream', 'tool_call'],
    knownCaps: ['chat', 'generate', 'stream', 'tool_call'],
  };
  const gpt5Owner = (over: Partial<ModelProjection>): ModelProjection =>
    model({
      modelName: 'gpt-5',
      effectiveCapabilities: OWNED,
      capabilityFacts: listedFacts(OWNED),
      unlistedFacts: GPT5_UNLISTED,
      exposedCapabilities: OWNED,
      capabilityOverride: OWNED,
      ...over,
    });
  const gpt5Deriving = (
    exposed: CapabilityName[],
    over: Partial<ModelProjection>
  ): ModelProjection =>
    model({
      modelName: 'gpt-5',
      effectiveCapabilities: DERIVED,
      capabilityFacts: listedFacts(DERIVED),
      unlistedFacts: GPT5_UNLISTED,
      exposedCapabilities: exposed,
      ...over,
    });

  it('[#459] asks no one to mark a capability already ticked that no source has verified', async () => {
    // An Ollama card with no list: its type ticks chat and stream, but no
    // source has answered them. Ticking cannot assert what is ticked, so the
    // refusal offers only another model; tool_call, unticked, stays markable.
    const listless = model({
      provider: 'local',
      modelName: 'acme-local:8b',
      effectiveCapabilities: ['chat', 'generate', 'stream'],
      capabilityFacts: derivedFacts([]),
      exposedCapabilities: ['chat', 'generate', 'stream'],
      routedUseCases: ['chat'],
    });
    const local = providerRow({
      name: 'local',
      endpoint: 'http://127.0.0.1:11434',
      classification: 'local',
      apiFormat: 'ollama',
    });
    const first = renderRouting({ models: [listless], providers: [local] });
    await openRoute('chat');
    const notice = screen.getByText(/is not verified for/);
    expect(notice).toHaveTextContent(
      'acme-local:8b is not verified for chat, stream: chat needs chat; chat needs stream. Pick a model that is.'
    );
    first.unmount();

    renderRouting({
      routes: [{ useCase: 'agent', role: 'chat-role' }],
      models: [{ ...listless, routedUseCases: ['agent'] }],
      providers: [local],
    });
    await openRoute('agent');
    expect(screen.getByText(/is not verified for/)).toHaveTextContent(
      'acme-local:8b is not verified for chat, stream, tool_call: agent needs chat; agent needs stream; agent needs tool_call. Pick a model that is, or mark tool_call here to state that it can.'
    );
  });

  it('[#459] judges its own pick on the draft as it will be staged, withdrawal included', async () => {
    // agent-role holds gpt-5's only list and agent is staged away; without
    // it no source answers for gpt-5. analysis joined gpt-5 asserting OWNED.
    // chat picks gpt-5 (seeded on OWNED) and edits back to what gpt-5 holds
    // untouched: that withdraws the group's assertion, the list is gone, and
    // gpt-5 is not verified for chat or stream.
    // (Stable-id order: agent leaves before either join, so no lock.)
    const none: CapabilityFacts = { caps: [], knownCaps: [] };
    const analysisJoin: RouteChange = {
      kind: 'route',
      useCase: 'analysis',
      modelFacts: { provider: 'hosted', model: 'gpt-5', type: 'dense' },
      capabilityFacts: { caps: OWNED, knownCaps: [...CAPABILITY_NAMES] },
      exposedCaps: OWNED,
      assertCapabilities: OWNED,
      thinkMode: '',
      confirmUnknown: false,
    };
    const { onStage } = renderRouting({
      routes: [
        { useCase: 'agent', role: 'agent-role' },
        { useCase: 'analysis', role: 'analysis-role' },
        { useCase: 'chat', role: 'chat-role' },
      ],
      models: [
        gpt5Owner({ role: 'agent-role', routedUseCases: ['agent'], unlistedFacts: none }),
        model({ role: 'analysis-role', modelName: 'gpt-5-a', routedUseCases: ['analysis'] }),
        model({ routedUseCases: ['chat'] }),
      ],
      draft: draftWith(routedAway('agent'), analysisJoin),
    });
    await openRoute('chat');
    await pickModel('gpt-5');
    expect(screen.getByLabelText(/^tool_call/)).toBeChecked();
    await userEvent.click(screen.getByLabelText(/^tool_call/));
    await userEvent.click(screen.getByLabelText(/^generate/));
    expect(screen.getByLabelText(/^tool_call/)).not.toBeChecked();
    expect(screen.getByText(/is not verified for/)).toHaveTextContent('chat, stream');
    await stage();
    expect(onStage).not.toHaveBeenCalled();
  });

  it('[#459] judges a card on what its model answers once the draft takes its list away', async () => {
    // chat-role holds gpt-5's only list (tool_call yes) and routes chat;
    // chat is staged away, so gpt-5 answers what it says without a list,
    // with no tool_call answer. planning needs tool_call: the gpt-5 card no
    // longer fits, though its applied list says yes.
    const open: CapabilityFacts = {
      caps: ['chat', 'generate', 'stream'],
      knownCaps: ['chat', 'generate', 'stream'],
    };
    const routes = [
      { useCase: 'chat', role: 'chat-role' },
      { useCase: 'planning', role: 'plan-role' },
    ];
    const models = [
      gpt5Owner({ role: 'chat-role', routedUseCases: ['chat'], unlistedFacts: open }),
      model({ role: 'plan-role', modelName: 'gpt-5-plan', routedUseCases: ['planning'] }),
    ];
    const offersGpt5 = () => {
      const available = within(screen.getByRole('listbox', { name: /Models/ })).queryByRole(
        'group',
        { name: 'Can serve planning' }
      );
      return available !== null && within(available).queryByText('gpt-5') !== null;
    };

    const kept = renderRouting({ routes, models });
    await openRoute('planning');
    expect(offersGpt5()).toBe(true);
    kept.unmount();

    renderRouting({ routes, models, draft: draftWith(routedAway('chat')) });
    await openRoute('planning');
    expect(offersGpt5()).toBe(false);
    expect(
      within(screen.getByRole('group', { name: 'Not verified' })).getByText('gpt-5')
    ).toBeVisible();
  });

  it("[#459] restores the route's own staged list when a pick returns to its staged model", async () => {
    // chat is staged onto gpt-5 asserting P (with thinking). Reopened, the
    // user picks gpt-5-mini, then gpt-5 again: the checklist comes back on P,
    // as Think comes back from the same staging, not on gpt-5's own set.
    const P: CapabilityName[] = [...OWNED, 'thinking'];
    const onGpt5: RouteChange = {
      kind: 'route',
      useCase: 'chat',
      modelFacts: { provider: 'hosted', model: 'gpt-5', type: 'dense' },
      capabilityFacts: { caps: OWNED, knownCaps: [...CAPABILITY_NAMES] },
      exposedCaps: P,
      assertCapabilities: P,
      thinkMode: 'auto',
      confirmUnknown: false,
    };
    renderRouting({
      routes: [
        { useCase: 'chat', role: 'chat-role' },
        { useCase: 'agent', role: 'agent-role' },
      ],
      models: [
        model({ routedUseCases: ['chat'] }),
        gpt5Deriving(OWNED, { role: 'agent-role', routedUseCases: ['agent'] }),
      ],
      draft: draftWith(onGpt5),
    });
    await openRoute('chat');
    expect(screen.getByLabelText(/^thinking/)).toBeChecked();
    await pickModel('gpt-5-mini');
    await pickModel('gpt-5');
    expect(screen.getByLabelText('Think mode')).toHaveValue('auto');
    expect(screen.getByLabelText(/^thinking/)).toBeChecked();
  });

  it('refuses a join whose exposure differs from the override a sibling owns on the model', async () => {
    // #335: agent-role sets gpt-5's capabilities explicitly. A role joining the
    // selector writes its own explicit set, and go-llm refuses the finished
    // document when two explicit sets on one selector differ
    // (selectorPairConflict → selector_conflict). Say so before Apply, the way
    // the Think conflict is said.
    const { onStage } = renderRouting({
      routes: [
        { useCase: 'chat', role: 'chat-role' },
        { useCase: 'agent', role: 'agent-role' },
      ],
      models: [model(), gpt5Owner({ role: 'agent-role', routedUseCases: ['agent'] })],
    });
    await openRoute('chat');
    await pickModel('gpt-5');
    // The checklist opens on the selector's override: nothing conflicts yet.
    expect(screen.queryByText(/already exposes/)).not.toBeInTheDocument();

    // Asserting a capability the card does not list is allowed (the label
    // then carries the footnote), and it makes the join's set differ.
    await userEvent.click(screen.getByLabelText(/^thinking/));
    const conflict = screen.getByText(/already exposes/);
    expect(conflict).toHaveTextContent(
      'agent already exposes chat, stream, tool_call on this model; a route joining it cannot expose a different set.'
    );
    expect(conflict.closest('div')).toHaveAttribute('data-tone', 'blocking');
    await stage();
    expect(onStage).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent(/already exposes chat, stream, tool_call/);

    await userEvent.click(screen.getByLabelText(/^thinking/));
    expect(screen.queryByText(/already exposes/)).not.toBeInTheDocument();
    await stage();
    expect(onStage).toHaveBeenCalledTimes(1);
    expect(onStage.mock.calls[0][0][0].exposedCaps).toEqual(OWNED);
  });

  it('lets a join widen a selector no sibling overrides explicitly', async () => {
    // spare-role derives its set from its type (and routes nothing, so no
    // floor of its own is in play): go-llm compares explicit sets only, so
    // the join's own set conflicts with nothing.
    const { onStage } = renderRouting({
      routes: [{ useCase: 'chat', role: 'chat-role' }],
      models: [
        model(),
        gpt5Deriving(DERIVED, { role: 'spare-role', routedUseCases: [], removable: true }),
      ],
    });
    await openRoute('chat');
    await pickModel('gpt-5');
    await userEvent.click(screen.getByLabelText(/^tool_call/));
    expect(screen.queryByText(/already exposes/)).not.toBeInTheDocument();
    await stage();
    expect(onStage).toHaveBeenCalledTimes(1);
    expect(onStage.mock.calls[0][0][0].exposedCaps).toEqual([
      'chat',
      'generate',
      'stream',
      'tool_call',
    ]);
  });

  it('does not hold the current model to its own selector override', async () => {
    // Keeping chat's model is an OVERRIDE — SetRoleOverrides rewrites every
    // role on the selector, spare-role included — not a join: changing the
    // exposure here is the selector-wide edit the override exists for. The
    // spare is itself an owner of the same set (owners on a selector agree),
    // so only the override gate keeps it from locking this edit.
    const { onStage } = renderRouting({
      routes: [{ useCase: 'chat', role: 'chat-role' }],
      models: [
        gpt5Owner({ role: 'chat-role', modelName: 'gpt-5-mini', routedUseCases: ['chat'] }),
        gpt5Owner({
          role: 'spare-role',
          modelName: 'gpt-5-mini',
          routedUseCases: [],
          removable: true,
        }),
      ],
    });
    await openRoute('chat');
    await userEvent.click(screen.getByLabelText(/^tool_call/));
    expect(screen.queryByText(/already exposes/)).not.toBeInTheDocument();
    await stage();
    expect(onStage).toHaveBeenCalledTimes(1);
    expect(onStage.mock.calls[0][0][0].exposedCaps).toEqual(['chat', 'stream']);
  });

  it('ignores an override-owning sibling the draft already moves off the model', async () => {
    // [W4-10] as for Think: agent-role owns gpt-5's set, but the draft routes
    // agent elsewhere first, so nothing of agent-role is left on the selector.
    const { onStage } = renderRouting({
      routes: [
        { useCase: 'chat', role: 'chat-role' },
        { useCase: 'agent', role: 'agent-role' },
      ],
      models: [model(), gpt5Owner({ role: 'agent-role', routedUseCases: ['agent'] })],
      draft: draftWith(routedAway('agent')),
    });
    await openRoute('chat');
    await pickModel('gpt-5');
    await userEvent.click(screen.getByLabelText(/^thinking/));
    expect(screen.queryByText(/already exposes/)).not.toBeInTheDocument();
    await stage();
    expect(onStage).toHaveBeenCalledTimes(1);
  });

  it('[#459] lets an untouched pick join before the only list owner leaves', async () => {
    // Agent joins before chat leaves. The checklist already shows what the
    // model will expose without the list, but the join writes no competing list.
    const { onStage } = renderRouting({
      routes: [
        { useCase: 'agent', role: 'agent-role' },
        { useCase: 'chat', role: 'chat-role' },
      ],
      models: [
        model({ role: 'agent-role', routedUseCases: ['agent'] }),
        gpt5Owner({ role: 'chat-role', routedUseCases: ['chat'] }),
      ],
      draft: draftWith(routedAway('chat')),
    });
    await openRoute('agent');
    await pickModel('gpt-5');
    expect(screen.queryByText(/already exposes/)).not.toBeInTheDocument();
    await stage();
    expect(onStage).toHaveBeenCalledTimes(1);
    const sent = onStage.mock.calls[0][0][0] as RouteChange;
    expect(sent.exposedCaps).toEqual(DERIVED);
    expect(sent.assertCapabilities).toBeUndefined();
  });

  it('names an owner by role when its route leaves only after this join', async () => {
    // Route plans run in stable-id order: `route:agent` joins gpt-5 before
    // `route:chat` moves chat-role off it, so the owner is still there — with
    // nothing routed left to name — when the join is gated. Same rule, same
    // wording, as the Think conflict.
    const { onStage } = renderRouting({
      routes: [
        { useCase: 'agent', role: 'agent-role' },
        { useCase: 'chat', role: 'chat-role' },
      ],
      models: [
        model({ role: 'agent-role', routedUseCases: ['agent'] }),
        gpt5Owner({ role: 'chat-role', routedUseCases: ['chat'] }),
      ],
      draft: draftWith(routedAway('chat')),
    });
    await openRoute('agent');
    await pickModel('gpt-5');
    await userEvent.click(screen.getByLabelText(/^thinking/));
    expect(screen.getByText(/already exposes/)).toHaveTextContent(
      'role chat-role (its chat route leaves after this join) already exposes chat, stream, tool_call on this model; a route joining it cannot expose a different set.'
    );
    await stage();
    expect(onStage).not.toHaveBeenCalled();
  });

  it('uses the rewritten override after an earlier same-selector retarget', async () => {
    const routes = [
      { useCase: 'chat', role: 'chat-role' },
      { useCase: 'agent', role: 'agent-role' },
    ];
    const models = [model(), gpt5Owner({ role: 'agent-role', routedUseCases: ['agent'] })];
    const first = renderRouting({ routes, models });
    await openRoute('agent');
    await declareModel('gpt-5-new');
    await userEvent.clear(screen.getByLabelText('Model name'));
    await userEvent.type(screen.getByLabelText('Model name'), 'gpt-5');
    await userEvent.selectOptions(screen.getByLabelText('Type'), 'moe');
    await userEvent.click(
      within(
        screen.getByRole('group', { name: 'Capabilities this model supports' })
      ).getByLabelText('thinking')
    );
    await stage();
    expect(first.onStage).toHaveBeenCalledTimes(1);
    const retarget = first.onStage.mock.calls[0][0][0] as RouteChange;
    expect(retarget.modelFacts).toEqual({ provider: 'hosted', model: 'gpt-5', type: 'moe' });
    expect(retarget.exposedCaps).toEqual([...OWNED, 'thinking']);
    first.unmount();

    const second = renderRouting({ routes, models, draft: draftWith(retarget) });
    await openRoute('chat');
    await pickModel('gpt-5');
    expect(screen.getByLabelText(/^thinking/)).toBeChecked();
    expect(screen.queryByText(/already exposes/)).not.toBeInTheDocument();
    await stage();
    expect(second.onStage).toHaveBeenCalledTimes(1);
  });

  it.each([
    { scenario: 'a later retarget', ownerUseCases: ['chat'], joinUseCase: 'agent', type: 'moe' },
    {
      scenario: 'a shared-role fork',
      ownerUseCases: ['agent', 'planning'],
      joinUseCase: 'chat',
      type: 'moe',
    },
    {
      scenario: 'an unchanged-facts override',
      ownerUseCases: ['agent'],
      joinUseCase: 'chat',
      type: 'dense',
    },
  ] as const)(
    'keeps the applied lock for $scenario on the same selector',
    async ({ ownerUseCases, joinUseCase, type }) => {
      const owner = gpt5Owner({ role: 'owner-role', routedUseCases: [...ownerUseCases] });
      const joining = gpt5Owner({
        role: 'join-role',
        modelName: 'gpt-5-mini',
        routedUseCases: [joinUseCase],
      });
      const rewrite: RouteChange = {
        kind: 'route',
        useCase: ownerUseCases[0],
        modelFacts: { provider: owner.provider, model: owner.modelName, type },
        capabilityFacts: { caps: [...OWNED, 'thinking'], knownCaps: [...CAPABILITY_NAMES] },
        exposedCaps: [...OWNED, 'thinking'],
        assertCapabilities: [...OWNED, 'thinking'],
        thinkMode: '',
        confirmUnknown: false,
      };
      const { onStage } = renderRouting({
        routes: [
          { useCase: joinUseCase, role: joining.role },
          ...ownerUseCases.map((useCase) => ({ useCase, role: owner.role })),
        ],
        models: [joining, owner],
        draft: draftWith(rewrite),
      });
      await openRoute(joinUseCase);
      await pickModel('gpt-5');
      expect(screen.getByLabelText(/^thinking/)).toBeChecked();
      expect(screen.getByText(/already exposes?/)).toHaveTextContent('chat, stream, tool_call');
      await stage();
      expect(onStage).not.toHaveBeenCalled();
      expect(screen.getByRole('alert')).toHaveTextContent(/already exposes?/);
    }
  );

  it('keeps the applied lock when an earlier join in the group meets it before the rewrite', async () => {
    // chat-role owns set A on gpt-5. Staged: agent joins gpt-5 (route:agent),
    // chat is retargeted on the same selector (route:chat). The planning
    // join edited here adds thinking, and coalescing gives every change in
    // the group that set. Plans run in stable-id order — agent, chat,
    // planning — so the agent join writes the widened set while chat-role
    // still holds A: selector_conflict. The rewrite replaces the lock only
    // for mutations that run after it.
    const agentJoin: RouteChange = {
      kind: 'route',
      useCase: 'agent',
      modelFacts: { provider: 'hosted', model: 'gpt-5', type: 'dense' },
      capabilityFacts: { caps: OWNED, knownCaps: [...CAPABILITY_NAMES] },
      exposedCaps: OWNED,
      thinkMode: '',
      confirmUnknown: false,
    };
    const chatRewrite: RouteChange = {
      ...agentJoin,
      useCase: 'chat',
      modelFacts: { provider: 'hosted', model: 'gpt-5', type: 'moe' },
    };
    const { onStage } = renderRouting({
      routes: [
        { useCase: 'agent', role: 'agent-role' },
        { useCase: 'chat', role: 'chat-role' },
        { useCase: 'planning', role: 'plan-role' },
      ],
      models: [
        model({ role: 'agent-role', modelName: 'gpt-5-mini', routedUseCases: ['agent'] }),
        gpt5Owner({ role: 'chat-role', routedUseCases: ['chat'] }),
        model({ role: 'plan-role', modelName: 'gpt-5-plan', routedUseCases: ['planning'] }),
      ],
      draft: draftWith(agentJoin, chatRewrite),
    });
    await openRoute('planning');
    await pickModel('gpt-5');
    await userEvent.click(screen.getByLabelText(/^thinking/));
    expect(screen.getByText(/already exposes/)).toHaveTextContent(
      'chat already exposes chat, stream, tool_call on this model; a route joining it cannot expose a different set.'
    );
    await stage();
    expect(onStage).not.toHaveBeenCalled();
  });

  it('keeps the second owner lock when two owners are rewritten before the join', async () => {
    // agent-role and analysis-role both own set A on gpt-5; both are
    // retargeted on the same selector before chat joins (route:agent <
    // route:analysis < route:chat). The first rewrite writes the widened set
    // onto agent-role while analysis-role still holds A, so analysis's lock
    // is met, not replaced.
    const rewrite = (useCase: string): RouteChange => ({
      kind: 'route',
      useCase,
      modelFacts: { provider: 'hosted', model: 'gpt-5', type: 'moe' },
      capabilityFacts: { caps: [...OWNED, 'thinking'], knownCaps: [...CAPABILITY_NAMES] },
      exposedCaps: [...OWNED, 'thinking'],
      assertCapabilities: [...OWNED, 'thinking'],
      thinkMode: '',
      confirmUnknown: true,
    });
    const { onStage } = renderRouting({
      routes: [
        { useCase: 'agent', role: 'agent-role' },
        { useCase: 'analysis', role: 'analysis-role' },
        { useCase: 'chat', role: 'chat-role' },
      ],
      models: [
        model(),
        gpt5Owner({ role: 'agent-role', routedUseCases: ['agent'] }),
        gpt5Owner({ role: 'analysis-role', routedUseCases: ['analysis'] }),
      ],
      draft: draftWith(rewrite('agent'), rewrite('analysis')),
    });
    await openRoute('chat');
    await pickModel('gpt-5');
    expect(screen.getByLabelText(/^thinking/)).toBeChecked();
    expect(screen.getByText(/already exposes/)).toHaveTextContent(
      'analysis already exposes chat, stream, tool_call on this model; a route joining it cannot expose a different set.'
    );
    await stage();
    expect(onStage).not.toHaveBeenCalled();
  });

  it('keeps the edited owner lock when an earlier join meets it before this rewrite', async () => {
    // chat-role is the sole owner of set A on gpt-5 and routes chat alone.
    // agent is already staged onto gpt-5 with A (route:agent). Editing chat as
    // a same-selector dense -> moe retarget that adds thinking rewrites the
    // owner — but only at route:chat; the agent join runs first with the
    // coalesced widened set and meets A. The edited role's own exemption
    // must respect the group's order too.
    const agentJoin: RouteChange = {
      kind: 'route',
      useCase: 'agent',
      modelFacts: { provider: 'hosted', model: 'gpt-5', type: 'dense' },
      capabilityFacts: { caps: OWNED, knownCaps: [...CAPABILITY_NAMES] },
      exposedCaps: OWNED,
      thinkMode: '',
      confirmUnknown: false,
    };
    const { onStage } = renderRouting({
      routes: [
        { useCase: 'agent', role: 'agent-role' },
        { useCase: 'chat', role: 'chat-role' },
      ],
      models: [
        model({ role: 'agent-role', modelName: 'gpt-5-mini', routedUseCases: ['agent'] }),
        gpt5Owner({ role: 'chat-role', routedUseCases: ['chat'] }),
      ],
      draft: draftWith(agentJoin),
    });
    await openRoute('chat');
    await declareModel('gpt-5-new');
    await userEvent.clear(screen.getByLabelText('Model name'));
    await userEvent.type(screen.getByLabelText('Model name'), 'gpt-5');
    await userEvent.selectOptions(screen.getByLabelText('Type'), 'moe');
    await userEvent.click(
      within(
        screen.getByRole('group', { name: 'Capabilities this model supports' })
      ).getByLabelText('thinking')
    );
    expect(screen.getByText(/already exposes/)).toHaveTextContent(
      'role chat-role (rewritten after an earlier change in this group) already exposes chat, stream, tool_call on this model; a route joining it cannot expose a different set.'
    );
    await stage();
    expect(onStage).not.toHaveBeenCalled();
  });

  it('keeps the edited owner Think when an earlier join meets it before this rewrite', async () => {
    // The Think half of the same case: chat-role holds Think auto with
    // thinking exposed; agent is staged onto gpt-5 with the same values.
    // Rewriting chat on the same selector to Think always lands after the
    // agent join, which meets auto.
    const withThinking: CapabilityName[] = [...OWNED, 'thinking'];
    const agentJoin: RouteChange = {
      kind: 'route',
      useCase: 'agent',
      modelFacts: { provider: 'hosted', model: 'gpt-5', type: 'dense' },
      capabilityFacts: { caps: withThinking, knownCaps: [...CAPABILITY_NAMES] },
      exposedCaps: withThinking,
      thinkMode: 'auto',
      confirmUnknown: false,
    };
    const { onStage } = renderRouting({
      routes: [
        { useCase: 'agent', role: 'agent-role' },
        { useCase: 'chat', role: 'chat-role' },
      ],
      models: [
        model({ role: 'agent-role', modelName: 'gpt-5-mini', routedUseCases: ['agent'] }),
        gpt5Owner({
          role: 'chat-role',
          routedUseCases: ['chat'],
          effectiveCapabilities: withThinking,
          capabilityFacts: listedFacts(withThinking),
          exposedCapabilities: withThinking,
          capabilityOverride: withThinking,
          thinkMode: 'auto',
        }),
      ],
      draft: draftWith(agentJoin),
    });
    await openRoute('chat');
    await declareModel('gpt-5-new');
    await userEvent.clear(screen.getByLabelText('Model name'));
    await userEvent.type(screen.getByLabelText('Model name'), 'gpt-5');
    await userEvent.selectOptions(screen.getByLabelText('Type'), 'moe');
    expect(screen.getByLabelText('Think mode')).toHaveValue('auto');
    await userEvent.selectOptions(screen.getByLabelText('Think mode'), 'always');
    expect(screen.getByText(/already sets Think/)).toHaveTextContent(
      'role chat-role (rewritten after an earlier change in this group) already sets Think to auto on this model; a route joining it cannot set a different Think mode.'
    );
    await stage();
    expect(onStage).not.toHaveBeenCalled();
  });

  it('names a shared edited role without the rewrite note: a fork keeps it', async () => {
    // chat-role routes chat and summarize; summarize is staged away, so the
    // sibling has no route left to name. Editing chat as a same-selector
    // declaration FORKS chat-role (plans are classified against the document
    // before any mutation, where it still routes summarize) rather than
    // rewriting it, so its lock simply holds — no "rewritten
    // after an earlier change" note, which is for an unshared role overtaken
    // by an earlier mutation of its group.
    const { onStage } = renderRouting({
      routes: [
        { useCase: 'chat', role: 'chat-role' },
        { useCase: 'summarize', role: 'chat-role' },
      ],
      models: [gpt5Owner({ role: 'chat-role', routedUseCases: ['chat', 'summarize'] })],
      draft: draftWith(routedAway('summarize')),
    });
    await openRoute('chat');
    await declareModel('gpt-5-new');
    await userEvent.clear(screen.getByLabelText('Model name'));
    await userEvent.type(screen.getByLabelText('Model name'), 'gpt-5');
    await userEvent.selectOptions(screen.getByLabelText('Type'), 'moe');
    await userEvent.click(
      within(
        screen.getByRole('group', { name: 'Capabilities this model supports' })
      ).getByLabelText('thinking')
    );
    expect(screen.getByText(/already exposes/)).toHaveTextContent(
      /^role chat-role already exposes chat, stream, tool_call on this model; a route joining it cannot expose a different set\.$/
    );
    await stage();
    expect(onStage).not.toHaveBeenCalled();
  });

  it('names no departure when a reopened row replaces its staged departure with a same-selector rewrite', async () => {
    // chat was staged away to claude; agent is staged onto gpt-5 with A.
    // Reopening chat and declaring gpt-5 (moe, + thinking) replaces the
    // departure with a same-selector rewrite. The agent join still runs first
    // and meets chat-role's lock — but the note must not say chat "leaves":
    // the departure Done replaces is this row's own staging, not a sibling's.
    const agentJoin: RouteChange = {
      kind: 'route',
      useCase: 'agent',
      modelFacts: { provider: 'hosted', model: 'gpt-5', type: 'dense' },
      capabilityFacts: { caps: OWNED, knownCaps: [...CAPABILITY_NAMES] },
      exposedCaps: OWNED,
      thinkMode: '',
      confirmUnknown: false,
    };
    const { onStage } = renderRouting({
      routes: [
        { useCase: 'agent', role: 'agent-role' },
        { useCase: 'chat', role: 'chat-role' },
      ],
      models: [
        model({ role: 'agent-role', modelName: 'gpt-5-mini', routedUseCases: ['agent'] }),
        gpt5Owner({ role: 'chat-role', routedUseCases: ['chat'] }),
      ],
      draft: draftWith(agentJoin, routedAway('chat')),
    });
    await openRoute('chat');
    await userEvent.clear(screen.getByLabelText('Model name'));
    await userEvent.type(screen.getByLabelText('Model name'), 'gpt-5');
    await userEvent.selectOptions(screen.getByLabelText('Type'), 'moe');
    await userEvent.click(
      within(
        screen.getByRole('group', { name: 'Capabilities this model supports' })
      ).getByLabelText('thinking')
    );
    // The edited role's own rewrite is overtaken by the agent join: said as
    // such, never as a departure.
    expect(screen.getByText(/already exposes/)).toHaveTextContent(
      /^role chat-role \(rewritten after an earlier change in this group\) already exposes chat, stream, tool_call on this model; a route joining it cannot expose a different set\.$/
    );
    await stage();
    expect(onStage).not.toHaveBeenCalled();
  });

  it.each([
    { half: 'capability', line: /already exposes/ },
    { half: 'Think', line: /already sets Think/ },
  ])(
    'names the earlier change a departure follows when a third plan joins after it ($half)',
    async ({ half, line }) => {
      // Stable-id order: agent join, chat departure (to claude), planning
      // join. The planning join's latest-staged values reach the agent join,
      // which runs before chat-role leaves and meets its lock; the note says
      // which change the departure follows.
      const think = half === 'Think';
      const set: CapabilityName[] = think ? [...OWNED, 'thinking'] : OWNED;
      const agentJoin: RouteChange = {
        kind: 'route',
        useCase: 'agent',
        modelFacts: { provider: 'hosted', model: 'gpt-5', type: 'dense' },
        capabilityFacts: { caps: set, knownCaps: [...CAPABILITY_NAMES] },
        exposedCaps: set,
        assertCapabilities: set,
        thinkMode: think ? 'auto' : '',
        confirmUnknown: false,
      };
      const { onStage } = renderRouting({
        routes: [
          { useCase: 'agent', role: 'agent-role' },
          { useCase: 'chat', role: 'chat-role' },
          { useCase: 'planning', role: 'plan-role' },
        ],
        models: [
          model({ role: 'agent-role', modelName: 'gpt-5-mini', routedUseCases: ['agent'] }),
          gpt5Owner({
            role: 'chat-role',
            routedUseCases: ['chat'],
            effectiveCapabilities: set,
            capabilityFacts: listedFacts(set),
            exposedCapabilities: set,
            capabilityOverride: set,
            thinkMode: think ? 'auto' : '',
          }),
          model({ role: 'plan-role', modelName: 'gpt-5-plan', routedUseCases: ['planning'] }),
        ],
        draft: draftWith(agentJoin, routedAway('chat')),
      });
      await openRoute('planning');
      await pickModel('gpt-5');
      if (think) await userEvent.selectOptions(screen.getByLabelText('Think mode'), 'always');
      else await userEvent.click(screen.getByLabelText(/^thinking/));
      expect(screen.getByText(line)).toHaveTextContent(
        think
          ? 'role chat-role (its chat route leaves after an earlier change in this group) already sets Think to auto on this model; a route joining it cannot set a different Think mode.'
          : 'role chat-role (its chat route leaves after an earlier change in this group) already exposes chat, stream, tool_call on this model; a route joining it cannot expose a different set.'
      );
      await stage();
      expect(onStage).not.toHaveBeenCalled();
    }
  );

  it('lets a join through when the departure runs before every mutation of its group', async () => {
    // Only chat's departure (route:chat) sorts before the planning join:
    // chat-role is gone when planning joins, so nothing locks the selector.
    const { onStage } = renderRouting({
      routes: [
        { useCase: 'chat', role: 'chat-role' },
        { useCase: 'planning', role: 'plan-role' },
      ],
      models: [
        gpt5Owner({ role: 'chat-role', routedUseCases: ['chat'] }),
        model({ role: 'plan-role', modelName: 'gpt-5-plan', routedUseCases: ['planning'] }),
      ],
      draft: draftWith(routedAway('chat')),
    });
    await openRoute('planning');
    await pickModel('gpt-5');
    // [#459] chat-role's list leaves with it: the pick seeds what gpt-5
    // derives. Ticking thinking asserts a list, which answers no for all it
    // leaves out, so it must name tool_call for planning's floor.
    await userEvent.click(screen.getByLabelText(/^thinking/));
    await userEvent.click(screen.getByLabelText(/^tool_call/));
    expect(screen.queryByText(/already exposes/)).not.toBeInTheDocument();
    await stage();
    expect(onStage).toHaveBeenCalledTimes(1);
  });

  it('keeps the applied lock when the earlier same-selector retarget forks a fallback-referenced owner', async () => {
    // Like "uses the rewritten override after an earlier same-selector
    // retarget", but idle-role (routed by nothing) lists owner-role as a
    // fallback: the backend FORKS owner-role (fallbacks[role]) instead of
    // rewriting it, so its explicit set stays on the selector and the join
    // still meets it. The projection's `fallbacks` make that visible.
    const owner = gpt5Owner({ role: 'owner-role', routedUseCases: ['analysis'] });
    const idle = model({
      role: 'idle-role',
      modelName: 'idle-model',
      routedUseCases: [],
      removable: true,
      fallbacks: ['owner-role'],
    });
    const rewrite: RouteChange = {
      kind: 'route',
      useCase: 'analysis',
      modelFacts: { provider: owner.provider, model: owner.modelName, type: 'moe' },
      capabilityFacts: { caps: [...OWNED, 'thinking'], knownCaps: [...CAPABILITY_NAMES] },
      exposedCaps: [...OWNED, 'thinking'],
      assertCapabilities: [...OWNED, 'thinking'],
      thinkMode: '',
      confirmUnknown: true,
    };
    const { onStage } = renderRouting({
      routes: [
        { useCase: 'analysis', role: 'owner-role' },
        { useCase: 'chat', role: 'chat-role' },
      ],
      models: [model(), owner, idle],
      draft: draftWith(rewrite),
    });
    await openRoute('chat');
    await pickModel('gpt-5');
    expect(screen.getByLabelText(/^thinking/)).toBeChecked();
    expect(screen.getByText(/already exposes/)).toHaveTextContent(
      'analysis already exposes chat, stream, tool_call on this model; a route joining it cannot expose a different set.'
    );
    await stage();
    expect(onStage).not.toHaveBeenCalled();
  });

  it("keeps the edited role's own lock when an unrouted role lists it as a fallback: the backend forks it", async () => {
    // The case above for the EDITED role: agent-role is idle-role's fallback,
    // so declaring gpt-5 by hand with a wider set forks agent-role
    // (fallbacks[role]) instead of rewriting it — its explicit set stays on
    // the selector, and the new role's set would conflict with it.
    const owner = gpt5Owner({ role: 'agent-role', routedUseCases: ['agent'] });
    const idle = model({
      role: 'idle-role',
      modelName: 'idle-model',
      routedUseCases: [],
      removable: true,
      fallbacks: ['agent-role'],
    });
    const { onStage } = renderRouting({
      routes: [
        { useCase: 'agent', role: 'agent-role' },
        { useCase: 'chat', role: 'chat-role' },
      ],
      models: [model(), owner, idle],
    });
    await openRoute('agent');
    await declareModel('gpt-5x');
    const name = screen.getByLabelText('Model name');
    await userEvent.clear(name);
    await userEvent.type(name, 'gpt-5');
    await userEvent.selectOptions(screen.getByLabelText('Type'), 'moe');
    const exposure = screen.getByRole('group', { name: 'What agent may use — from gpt-5' });
    const toolCall = within(exposure).getByRole('checkbox', { name: /^tool_call/ });
    if (!(toolCall as HTMLInputElement).checked) await userEvent.click(toolCall);
    await userEvent.click(within(exposure).getByLabelText(/^thinking/));
    expect(screen.getByText(/already exposes/)).toHaveTextContent(
      'role agent-role already exposes chat, stream, tool_call on this model; a route joining it cannot expose a different set.'
    );
    await stage();
    expect(onStage).not.toHaveBeenCalled();
  });

  it('reads an unticked capability the row arrived with as a removal, whatever its own role derives', async () => {
    // [#311] chat-role derives chat, generate, stream, but on gpt-5 it is
    // shown — and arrives in the editor — with agent-role's folded set.
    // Unticking tool_call takes it from the whole selector: the removal
    // copy, not "does not declare".
    const { onStage } = renderRouting({
      routes: [
        { useCase: 'chat', role: 'chat-role' },
        { useCase: 'agent', role: 'agent-role' },
      ],
      models: [
        gpt5Deriving(OWNED, { role: 'chat-role', routedUseCases: ['chat'] }),
        gpt5Owner({ role: 'agent-role', routedUseCases: ['agent'] }),
      ],
    });
    await openRoute('chat');
    await userEvent.click(screen.getByLabelText(/^tool_call/));
    expect(screen.getByText(/takes it from/)).toHaveTextContent(
      'Unticking tool_call takes it from every route on gpt-5: agent needs tool_call.'
    );
    expect(screen.queryByText(/does not declare/)).not.toBeInTheDocument();
    await stage();
    expect(onStage).not.toHaveBeenCalled();
  });

  it('unlocks the selector when its only owner leaves, though a deriving sibling stays', async () => {
    // The owner (agent-role) is retargeted away before this join; spare-role
    // stays but only DERIVES its set — its exposure still shows the folded
    // override, yet it owns no lock. go-llm accepts the join, so the editor
    // must too: ownership, not the folded exposure, is what the rule reads.
    const { onStage } = renderRouting({
      routes: [
        { useCase: 'chat', role: 'chat-role' },
        { useCase: 'agent', role: 'agent-role' },
      ],
      models: [
        model(),
        gpt5Owner({ role: 'agent-role', routedUseCases: ['agent'] }),
        gpt5Deriving(OWNED, { role: 'spare-role', routedUseCases: [], removable: true }),
      ],
      draft: draftWith(routedAway('agent')),
    });
    await openRoute('chat');
    await pickModel('gpt-5');
    await userEvent.click(screen.getByLabelText(/^thinking/));
    expect(screen.queryByText(/already exposes/)).not.toBeInTheDocument();
    await stage();
    expect(onStage).toHaveBeenCalledTimes(1);
    // [#459] The owner's list leaves with it: the pick seeds what gpt-5 derives.
    expect(onStage.mock.calls[0][0][0].exposedCaps).toEqual([
      'chat',
      'generate',
      'stream',
      'thinking',
    ]);
  });

  it('[#459] reseeds the checklist when the pick moves between two cards of one model', async () => {
    // y-model has a dense role and an embedding role, neither with a list:
    // each card seeds what its own role holds. Moving from the dense card to
    // the embedding card without touching the checklist asserts nothing.
    const onY = (role: string, type: 'dense' | 'embedding', caps: CapabilityName[]) =>
      model({
        role,
        modelName: 'y-model',
        type,
        effectiveCapabilities: caps,
        capabilityFacts: derivedFacts(caps),
        exposedCapabilities: caps,
        routedUseCases: [],
        removable: true,
      });
    const { onStage } = renderRouting({
      routes: [
        { useCase: 'chat', role: 'chat-role' },
        { useCase: 'summarize', role: 'summarize-role' },
      ],
      models: [
        model(),
        model({ role: 'summarize-role', modelName: 'gpt-5', routedUseCases: ['summarize'] }),
        onY('y-dense', 'dense', ['chat', 'generate', 'stream']),
        onY('y-embed', 'embedding', ['embed']),
      ],
    });
    await openRoute('summarize');
    const cardOfType = (type: string) => {
      const card = within(screen.getByRole('listbox', { name: /Models/ }))
        .getAllByRole('option')
        .find(
          (option) =>
            within(option).queryByText('y-model') !== null &&
            within(option).queryByText(new RegExp(`^${type}$`, 'i')) !== null
        );
      if (card === undefined) throw new Error(`no y-model card of type ${type}`);
      return card;
    };
    await userEvent.click(cardOfType('DENSE'));
    await userEvent.click(cardOfType('EMBEDDING'));
    expect(screen.getByLabelText(/^embed/)).toBeChecked();
    expect(screen.getByLabelText(/^chat/)).not.toBeChecked();
    await userEvent.click(screen.getByLabelText('Apply anyway'));
    await stage();
    const sent = onStage.mock.calls[0][0][0] as RouteChange;
    expect(sent.modelFacts.type).toBe('embedding');
    expect(sent.exposedCaps).toEqual(['embed']);
    expect(sent.assertCapabilities).toBeUndefined();
  });

  it('requires the unknown-requirement acknowledgement and sets confirmUnknown', async () => {
    const { onStage } = renderRouting({
      routes: [
        { useCase: 'chat', role: 'chat-role' },
        { useCase: 'summarize', role: 'summarize-role' },
      ],
      models: [
        model(),
        model({ role: 'summarize-role', modelName: 'gpt-5', routedUseCases: ['summarize'] }),
      ],
    });
    // [#493] summarize, which has no floor, is the route the edit moves.
    await openRoute('summarize');
    await pickModel('gpt-5-mini');

    // #337: what changes, then why the acknowledgement is needed.
    expect(screen.getByText(/^This change/)).toHaveTextContent(
      'This change moves summarize to gpt-5-mini.'
    );
    expect(screen.getByText(/Firn has/)).toHaveTextContent(
      'Firn has no requirements on record for summarize, so it cannot tell whether it still has what it needs. Mark Apply anyway to accept that.'
    );
    await stage();
    expect(onStage).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent(/requirements are unknown/i);

    await userEvent.click(screen.getByLabelText('Apply anyway'));
    await stage();
    const staged = onStage.mock.calls[0][0][0];
    expect(staged.confirmUnknown).toBe(true);
    // The reducer owns the exact set; the editor supplies the acknowledgement
    // and [#350] a record of what it was given for.
    expect(staged.confirmUnknownUseCases).toEqual(['summarize']);
  });

  // #350: the question is asked only when the change can narrow what a
  // route receives, and it names what the change takes from each one.
  it('asks only when a change narrows a floorless route, naming what it takes', async () => {
    const ALL: CapabilityName[] = ['chat', 'stream', 'tool_call'];
    renderRouting({
      routes: [
        { useCase: 'completion', role: 'fast-role' },
        { useCase: 'summarize', role: 'fast-role' },
      ],
      models: [
        model({
          role: 'fast-role',
          modelName: 'fast',
          effectiveCapabilities: ALL,
          capabilityFacts: listedFacts(ALL),
          exposedCapabilities: ALL,
          capabilityOverride: ALL,
          routedUseCases: ['completion', 'summarize'],
        }),
      ],
    });
    await openRoute('completion');
    await userEvent.click(screen.getByLabelText(/^generate/));
    expect(screen.queryByLabelText('Apply anyway')).not.toBeInTheDocument();

    await userEvent.click(screen.getByLabelText(/^generate/));
    await userEvent.click(screen.getByLabelText(/^tool_call/));
    await userEvent.click(screen.getByRole('radio', { name: /^Change / }));
    expect(screen.getByText(/^This change/)).toHaveTextContent(
      'This change takes tool_call from completion and summarize.'
    );
    expect(screen.getByText(/Firn has/)).toHaveTextContent(
      'Firn has no requirements on record for completion and summarize, so it cannot tell whether they still have what they need. Mark Apply anyway to accept that.'
    );
    expect(screen.getByLabelText('Apply anyway')).toBeInTheDocument();
  });

  // #350: an acknowledgement covers the question it was given for, not one a
  // later edit grows.
  it('unticks Apply anyway once the question names a route it was not given for', async () => {
    const ALL: CapabilityName[] = ['chat', 'stream', 'tool_call'];
    renderRouting({
      routes: [
        { useCase: 'completion', role: 'comp-role' },
        { useCase: 'summarize', role: 'sum-role' },
      ],
      models: [
        model({ role: 'comp-role', modelName: 'comp', routedUseCases: ['completion'] }),
        model({
          role: 'sum-role',
          modelName: 'shared',
          effectiveCapabilities: ALL,
          capabilityFacts: listedFacts(ALL),
          exposedCapabilities: ALL,
          capabilityOverride: ALL,
          routedUseCases: ['summarize'],
        }),
      ],
    });
    await openRoute('completion');
    await pickModel('shared');
    expect(screen.getByText(/^This change/)).toHaveTextContent(
      'This change moves completion to shared.'
    );
    await userEvent.click(screen.getByLabelText('Apply anyway'));
    expect(screen.getByLabelText('Apply anyway')).toBeChecked();

    await userEvent.click(screen.getByLabelText(/^tool_call/));
    expect(screen.getByText(/Firn has/)).toHaveTextContent(
      'no requirements on record for completion and summarize'
    );
    expect(screen.getByLabelText('Apply anyway')).not.toBeChecked();
  });

  // #350 (Codex round 3): the question grows while the editor is open, here
  // because completion's unassignment is withdrawn elsewhere. Ticking the box
  // again is a change Done must still offer to stage.
  it('offers Done for an acknowledgement renewed after the question grew', async () => {
    const ALL: CapabilityName[] = ['chat', 'stream', 'tool_call'];
    const listed = (role: string, useCase: string) =>
      model({
        role,
        modelName: 'shared',
        effectiveCapabilities: ALL,
        capabilityFacts: listedFacts(ALL),
        exposedCapabilities: ALL,
        capabilityOverride: ALL,
        routedUseCases: [useCase],
      });
    const routes = [
      { useCase: 'completion', role: 'comp-role' },
      { useCase: 'summarize', role: 'sum-role' },
    ];
    const models = [listed('comp-role', 'completion'), listed('sum-role', 'summarize')];
    const narrow: RouteChange = {
      kind: 'route',
      useCase: 'summarize',
      modelFacts: { provider: 'hosted', model: 'shared', type: 'dense' },
      capabilityFacts: { caps: ALL, knownCaps: [...CAPABILITY_NAMES] },
      exposedCaps: ['chat', 'stream'],
      assertCapabilities: ['chat', 'stream'],
      thinkMode: '',
      confirmUnknown: true,
      confirmUnknownUseCases: ['summarize'],
    };
    const propsFor = (draft: ReturnType<typeof draftWith>): Partial<RoutingCardProps> => {
      const projection = projectDraft({ routes, models }, draft);
      return {
        routes,
        models,
        draft,
        changes: projection.changes,
        selectorUseCases: projection.selectorUseCases,
        routeReach: projection.routeReach,
        reachGroups: projection.reachGroups,
      };
    };
    const { rerender, onStage, onUnstagedChange } = renderRouting(
      propsFor(draftWith({ kind: 'route-unassign', useCase: 'completion' }, narrow))
    );
    await openRoute('summarize');
    expect(screen.getByLabelText('Apply anyway')).toBeChecked();

    rerender(
      <RoutingCard
        {...({
          providers: [providerRow()],
          rows: new Map(),
          roleRows: new Map(),
          diagnostics: [],
          editable: true,
          onStage,
          onUnstagedChange,
          ...propsFor(draftWith(narrow)),
        } as RoutingCardProps)}
      />
    );
    expect(screen.getByText(/Firn has/)).toHaveTextContent(
      'no requirements on record for summarize and completion'
    );
    expect(screen.getByLabelText('Apply anyway')).not.toBeChecked();
    await userEvent.click(screen.getByLabelText('Apply anyway'));
    await stage();
    expect(onStage).toHaveBeenCalledTimes(1);
    expect(onStage.mock.calls[0][0][0].confirmUnknownUseCases).toEqual(['completion', 'summarize']);
  });

  // Done is what refuses, so the refusal answers beside it: after the Pending
  // line, directly above the footer — not at the top of an editor whose
  // acknowledgement sits forty rows down.
  it('clears and republishes repeated keyboard Done refusals while keeping the visible message and focus', async () => {
    renderRouting({
      routes: [
        { useCase: 'chat', role: 'chat-role' },
        { useCase: 'summarize', role: 'summarize-role' },
      ],
      models: [
        model(),
        model({ role: 'summarize-role', modelName: 'gpt-5', routedUseCases: ['summarize'] }),
      ],
    });
    await openRoute('summarize');
    const announcement = screen.getByRole('alert');
    expect(announcement).toBeEmptyDOMElement();
    expect(announcement).toHaveAttribute('aria-atomic', 'true');
    expect(announcement).not.toHaveFocus();
    await pickModel('gpt-5-mini');
    const done = screen.getByRole('button', { name: 'Done' });
    act(() => done.focus());
    await userEvent.keyboard('{Enter}');

    await waitFor(() => expect(announcement).toHaveTextContent(/requirements are unknown/i));
    expect(done).toHaveFocus();
    const message = announcement.textContent;
    const visibleRefusal = screen.getByTestId('editor-changes').nextElementSibling;
    const updates: { live: string | null; visible: string | null; focus: Element | null }[] = [];
    const observer = new MutationObserver(() => {
      updates.push({
        live: announcement.textContent,
        visible: visibleRefusal?.textContent ?? null,
        focus: document.activeElement,
      });
    });
    observer.observe(announcement, { childList: true, subtree: true, characterData: true });
    try {
      await userEvent.keyboard('{Enter}');
      // Replacing a node with identical text was silent in native VoiceOver.
      // Verify a real empty update before publishing the same message again.
      await waitFor(() => expect(updates.map(({ live }) => live)).toEqual(['', message]));
      expect(updates.every(({ visible, focus }) => visible === message && focus === done)).toBe(
        true
      );
      expect(screen.getAllByRole('alert')).toEqual([announcement]);
      expect(visibleRefusal).not.toHaveAttribute('role');
      expect(visibleRefusal?.nextElementSibling).toContainElement(done);
      expect(done).toHaveFocus();
    } finally {
      observer.disconnect();
    }
  });

  it.each(['edited', 'closed'] as const)(
    'cancels a pending refusal announcement when the editor is %s',
    async (action) => {
      renderRouting({
        routes: [
          { useCase: 'chat', role: 'chat-role' },
          { useCase: 'summarize', role: 'summarize-role' },
        ],
        models: [
          model(),
          model({ role: 'summarize-role', modelName: 'gpt-5', routedUseCases: ['summarize'] }),
        ],
      });
      await openRoute('summarize');
      await pickModel('gpt-5-mini');
      const announcement = screen.getByRole('alert');
      jest.useFakeTimers();
      try {
        fireEvent.click(screen.getByRole('button', { name: 'Done' }));
        act(() => jest.advanceTimersByTime(0));
        expect(announcement).toHaveTextContent(/requirements are unknown/i);
        fireEvent.click(screen.getByRole('button', { name: 'Done' }));
        expect(announcement).toBeEmptyDOMElement();
        expect(screen.getByText(/requirements are unknown/i, { selector: 'p' })).toBeVisible();
        expect(jest.getTimerCount()).toBe(1);

        if (action === 'edited') fireEvent.click(screen.getByLabelText('Apply anyway'));
        else fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

        expect(jest.getTimerCount()).toBe(0);
        act(() => jest.runOnlyPendingTimers());
        expect(announcement).toBeEmptyDOMElement();
        expect(screen.queryByText(/requirements are unknown/i)).not.toBeInTheDocument();
      } finally {
        jest.useRealTimers();
      }
    }
  );

  it.each([false, true])(
    'keeps repeated refusal empty through WebKit settling (cleared by edit: %s)',
    async (clearByEdit) => {
      renderRouting({
        routes: [
          { useCase: 'chat', role: 'chat-role' },
          { useCase: 'summarize', role: 'summarize-role' },
        ],
        models: [
          model(),
          model({ role: 'summarize-role', modelName: 'gpt-5', routedUseCases: ['summarize'] }),
        ],
      });
      await openRoute('summarize');
      await pickModel('gpt-5-mini');
      const announcement = screen.getByRole('alert');
      const done = screen.getByRole('button', { name: 'Done' });
      act(() => done.focus());
      jest.useFakeTimers();
      try {
        fireEvent.click(done);
        act(() => jest.advanceTimersByTime(0));
        expect(announcement).toHaveTextContent(/requirements are unknown/i);
        const message = announcement.textContent;

        if (clearByEdit) {
          fireEvent.click(screen.getByLabelText('Apply anyway'));
          fireEvent.click(screen.getByLabelText('Apply anyway'));
          expect(announcement).toBeEmptyDOMElement();
        }
        fireEvent.click(done);
        expect(announcement).toBeEmptyDOMElement();
        const visibleRefusal = screen.getByTestId('editor-changes').nextElementSibling;
        act(() => jest.advanceTimersByTime(399));
        expect(announcement).toBeEmptyDOMElement();
        expect(visibleRefusal?.textContent).toBe(message);
        expect(done).toHaveFocus();
        act(() => jest.advanceTimersByTime(1));
        expect(announcement.textContent).toBe(message);
        expect(jest.getTimerCount()).toBe(0);

        // Different feedback needs no settling gap.
        fireEvent.change(screen.getByLabelText('Provider'), { target: { value: '' } });
        fireEvent.click(done);
        act(() => jest.advanceTimersByTime(0));
        expect(announcement).toHaveTextContent('Choose a provider first');
      } finally {
        jest.useRealTimers();
      }
    }
  );

  it('stages a capability and think-mode override, hiding Think until thinking is exposed', async () => {
    const { onStage } = renderRouting({
      models: [
        model({
          effectiveCapabilities: ['chat', 'stream', 'thinking'],
          capabilityFacts: listedFacts(['chat', 'stream', 'thinking']),
          exposedCapabilities: ['chat', 'stream', 'thinking'],
          thinkMode: 'auto',
        }),
      ],
    });
    await openRoute('chat');

    expect(screen.getByLabelText('Think mode')).toHaveValue('auto');
    await userEvent.click(screen.getByLabelText('thinking'));
    expect(screen.queryByLabelText('Think mode')).not.toBeInTheDocument();

    await userEvent.click(screen.getByLabelText('thinking'));
    await userEvent.selectOptions(screen.getByLabelText('Think mode'), 'toggle');
    await stage();

    const staged = onStage.mock.calls[0][0][0];
    expect(staged.exposedCaps).toEqual(['chat', 'stream', 'thinking']);
    expect(staged.thinkMode).toBe('toggle');
  });

  it('drops the think mode with the capability that justified it', async () => {
    const { onStage } = renderRouting({
      models: [
        model({
          effectiveCapabilities: ['chat', 'stream', 'thinking'],
          capabilityFacts: listedFacts(['chat', 'stream', 'thinking']),
          exposedCapabilities: ['chat', 'stream', 'thinking'],
          thinkMode: 'auto',
        }),
      ],
    });
    await openRoute('chat');
    await userEvent.click(screen.getByLabelText('thinking'));
    await stage();

    const staged = onStage.mock.calls[0][0][0];
    expect(staged.exposedCaps).toEqual(['chat', 'stream']);
    expect(staged.thinkMode).toBe('');
  });

  it('refuses an empty exposure, which would fall back to the type defaults rather than to nothing', async () => {
    // A floorless route: no shortfall stands in the way, only the acknowledgement.
    // go-llm reads an empty override as "clear it": the model's capabilities
    // derive from its type again (dense → chat, generate, stream), so an
    // all-unticked checklist would persist MORE than it shows.
    const { onStage } = renderRouting({
      routes: [{ useCase: 'summarize', role: 'summarize-role' }],
      models: [
        model({
          role: 'summarize-role',
          effectiveCapabilities: ['chat'],
          capabilityFacts: listedFacts(['chat']),
          exposedCapabilities: ['chat'],
          routedUseCases: ['summarize'],
        }),
      ],
    });
    await openRoute('summarize');
    await userEvent.click(screen.getByLabelText('chat'));
    // Disclosed as soon as the last cap goes, like every other blocking clause.
    expect(screen.getByText(/Mark at least one capability/).closest('div')).toHaveAttribute(
      'data-tone',
      'blocking'
    );
    await userEvent.click(screen.getByLabelText('Apply anyway'));
    await stage();
    expect(onStage).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent(
      "Mark at least one capability before staging this route; an empty set falls back to the model type's defaults, not to nothing."
    );

    // Ticking it back restores exactly what the document holds: nothing to
    // stage, so the acknowledgement question and Done go with the refusal
    // ([#311]: an acknowledgement alone never stages an override).
    await userEvent.click(screen.getByLabelText('chat'));
    expect(screen.getByRole('alert')).toBeEmptyDOMElement();
    expect(screen.queryByText(/Mark at least one capability/)).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Apply anyway')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Done' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument();
    expect(onStage).not.toHaveBeenCalled();
  });

  it('refuses a hand-declared model with nothing ticked on a floorless route', async () => {
    // A floorless route seeds no caps into a fresh declaration (§4.4), so the
    // checklist opens empty — and go-llm would derive the type's defaults for
    // that join exactly as for an override. Said before Done, refused on Done.
    const { onStage } = renderRouting({
      routes: [{ useCase: 'summarize', role: 'summarize-role' }],
      models: [model({ role: 'summarize-role', routedUseCases: ['summarize'] })],
    });
    await openRoute('summarize');
    await declareModel('fresh-model');
    await userEvent.selectOptions(screen.getByLabelText('Type'), 'dense');
    expect(
      screen
        .getByText(
          "Mark at least one capability before staging this route; an empty set falls back to the model type's defaults, not to nothing."
        )
        .closest('div')
    ).toHaveAttribute('data-tone', 'blocking');
    await userEvent.click(screen.getByLabelText('Apply anyway'));
    await stage();
    expect(onStage).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent(/Mark at least one capability/);
  });

  it('offers Unassign for an optional route and never for the agent', async () => {
    const { onStage } = renderRouting({
      routes: [
        { useCase: 'agent', role: 'agent-role' },
        { useCase: 'chat', role: 'chat-role' },
      ],
      models: [
        model(),
        model({
          role: 'agent-role',
          modelName: 'gpt-5',
          effectiveCapabilities: ['chat', 'stream', 'tool_call'],
          capabilityFacts: listedFacts(['chat', 'stream', 'tool_call']),
          exposedCapabilities: ['chat', 'stream', 'tool_call'],
          routedUseCases: ['agent'],
        }),
      ],
    });

    await openRoute('agent');
    expect(screen.queryByRole('button', { name: 'Unassign' })).not.toBeInTheDocument();
    await openRoute('agent'); // collapse

    await openRoute('chat');
    await userEvent.click(screen.getByRole('button', { name: 'Unassign' }));
    expect(onStage).toHaveBeenCalledWith([{ kind: 'route-unassign', useCase: 'chat' }], []);
  });

  it('offers no Unassign for a use case that is not bound yet', async () => {
    renderRouting();
    await openRoute('embedding', 'Assign');
    expect(screen.queryByRole('button', { name: 'Unassign' })).not.toBeInTheDocument();
  });

  // v9's editor header is the row strip itself. A visible legend would sit in
  // the fieldset's border line, cutting it and reserving a gap across the top;
  // the accessible name still has to be there, so it is visually hidden.
  // The native box is drawn by the browser and desaturates the accent, so the
  // real input is transparent and a span is drawn in its place. The input has
  // to stay in the DOM, checkable and labelled.
  it('draws its own capability indicator over a real, labelled input', async () => {
    renderRouting();
    await openRoute('chat');
    const box = screen.getByRole('checkbox', { name: 'chat, required' });

    expect(box).toBeChecked();
    expect(box).toHaveClass('abilityChipInput');
    // The name and its reason are carried by the accessible name; the visible
    // face is decorative, so a wrapped grid never lets a reason read as the
    // next chip's name.
    const face = box.nextElementSibling;
    expect(face).toHaveClass('abilityChipFace');
    expect(face).toHaveAttribute('aria-hidden', 'true');
    expect(face?.querySelector('.abilityChipName')).toHaveTextContent('chat');
    // The chip sits in the REQUIRED group, under the columns wrapper.
    const group = box.closest('.abilityGroup');
    expect(group).toHaveAccessibleName('Required by chat');
    expect(box.closest('.abilityColumns')).not.toBeNull();
    // `closest('fieldset')` now resolves to the inner group; the OUTER block
    // is a direct child of the strip body — block flow, no flex wrapper
    // (the `.detailBody > * + *` rule says why).
    expect(box.closest('.capabilities')?.parentElement).toHaveClass('detailBody');
  });

  it("derives a preview card's floor from the card, not the candidate", async () => {
    // `agent` already sits on gpt-5's selector, so assigning chat to that card
    // would govern agent too: the PREVIEW's floor is the union the CARD would
    // meet — tool_call included — never the candidate's own chat floor. A card
    // no other use case sits on previews against chat alone.
    renderRouting({
      routes: [
        { useCase: 'chat', role: 'chat-role' },
        { useCase: 'agent', role: 'agent-role' },
      ],
      models: [
        model(),
        model({
          role: 'agent-role',
          modelName: 'gpt-5',
          effectiveCapabilities: ['chat', 'stream', 'tool_call'],
          capabilityFacts: listedFacts(['chat', 'stream', 'tool_call']),
          exposedCapabilities: ['chat', 'stream', 'tool_call'],
          routedUseCases: ['agent'],
        }),
        model({ role: 'lone-role', modelName: 'gpt-5-lone', routedUseCases: [] }),
      ],
    });
    await openRoute('chat');
    const strip = () => screen.getByTestId('model-detail');
    act(() =>
      within(screen.getByRole('listbox', { name: /Models/ }))
        .getByRole('option', { selected: true })
        .focus()
    );

    // [#459] Previewing gpt-5, the card agent sits on: a pick asserts no
    // list, so only chat's floor applies and tool_call is not required.
    await userEvent.keyboard('{Home}');
    expect(strip()).toHaveAttribute('data-state', 'previewing');
    const shared = within(strip()).getByRole('group', { name: 'Required by chat' });
    expect(within(shared).queryByRole('checkbox', { name: 'tool_call, required' })).toBeNull();

    await userEvent.keyboard('{End}'); // gpt-5-lone — no siblings
    const lone = within(strip()).getByRole('group', { name: 'Required by chat' });
    expect(within(lone).queryByRole('checkbox', { name: /tool_call/ })).toBeNull();
  });

  it('keeps the fieldset name out of the border line', async () => {
    renderRouting();
    await openRoute('chat');
    const editor = screen.getByRole('group', { name: 'Route chat' });
    const legend = editor.querySelector('legend');
    expect(legend).toHaveTextContent('Route chat');
    expect(legend).toHaveClass('srOnly');
  });

  it('[#459] lets Apply judge a hand-declared Ollama model its type alone does not answer', async () => {
    // nomic-embed-text on Ollama: no type floor offline, but go-llm's catalog
    // answers embed, which the page cannot see. The declaration, ticks equal
    // to its type, stages without a list and carries its ticks; Apply decides.
    const local = providerRow({
      name: 'local',
      endpoint: 'http://127.0.0.1:11434',
      classification: 'local',
      apiFormat: 'ollama',
    });
    const { onStage } = renderRouting({ providers: [local] });
    await openRoute('embedding', 'Assign');
    await userEvent.selectOptions(screen.getByLabelText('Provider'), 'local');
    await declareModel('nomic-embed-text');
    await userEvent.selectOptions(screen.getByLabelText('Type'), 'embedding');
    expect(screen.queryByText(/is not verified for/)).not.toBeInTheDocument();
    await stage();
    const sent = onStage.mock.calls[0][0][0] as RouteChange;
    expect(sent.assertCapabilities).toBeUndefined();
    expect(sent.capabilityFacts).toEqual({ caps: ['embed'], knownCaps: ['embed'] });
  });

  it('[#459] keeps an untouched editor on a sibling override staged while it is open', async () => {
    // chat and analysis share chat-role. analysis's editor is open and
    // untouched when chat stages an override adding thinking with Think
    // Always: analysis follows it, checklist and Think, and reads as no
    // change of its own, so its Done neither blocks nor undoes chat's Think.
    const routes = [
      { useCase: 'chat', role: 'chat-role' },
      { useCase: 'analysis', role: 'chat-role' },
    ];
    const models = [model({ routedUseCases: ['analysis', 'chat'] })];
    const onStage = jest.fn();
    const onUnstagedChange = jest.fn();
    const card = (draft: ReturnType<typeof cleanDraft>) => {
      const projection = projectDraft({ routes, models }, draft);
      return (
        <RoutingCard
          routes={routes}
          models={models}
          providers={[providerRow()]}
          draft={draft}
          changes={projection.changes}
          rows={new Map()}
          roleRows={new Map()}
          selectorUseCases={projection.selectorUseCases}
          routeReach={projection.routeReach}
          reachGroups={projection.reachGroups}
          diagnostics={[]}
          editable
          onStage={onStage}
          onUnstagedChange={onUnstagedChange}
        />
      );
    };
    const { rerender } = render(card(cleanDraft(testRevision)));
    await openRoute('analysis');
    const widened: CapabilityName[] = ['chat', 'stream', 'thinking'];
    rerender(
      card(
        draftWith({
          kind: 'route',
          useCase: 'chat',
          modelFacts: { provider: 'hosted', model: 'gpt-5-mini', type: 'dense' },
          capabilityFacts: { caps: ['chat', 'stream'], knownCaps: [...CAPABILITY_NAMES] },
          exposedCaps: widened,
          assertCapabilities: widened,
          thinkMode: 'always',
          confirmUnknown: false,
        })
      )
    );
    expect(screen.getByLabelText(/^thinking/)).toBeChecked();
    expect(screen.getByLabelText('Think mode')).toHaveValue('always');
    expect(screen.queryByRole('button', { name: 'Done' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument();
  });

  it('[#459] asserts a hand declaration only for ticks beyond its declared type', async () => {
    const { onStage } = renderRouting({ providers: [providerRow()] });
    await openRoute('embedding', 'Assign');
    await userEvent.selectOptions(screen.getByLabelText('Provider'), 'hosted');
    await declareModel('nomic-embed');
    await userEvent.selectOptions(screen.getByLabelText('Type'), 'embedding');
    // A tick the embedding type does not derive is the user's statement.
    await userEvent.click(
      within(
        screen.getByRole('group', { name: 'Capabilities this model supports' })
      ).getByLabelText('thinking')
    );
    await stage();
    const sent = onStage.mock.calls[0][0][0] as RouteChange;
    expect(sent.exposedCaps).toEqual(['embed', 'thinking']);
    expect(sent.assertCapabilities).toEqual(['embed', 'thinking']);
    expect(sent.capabilityFacts).toEqual({
      caps: ['embed', 'thinking'],
      knownCaps: [...CAPABILITY_NAMES],
    });
  });

  it('assigns a new role from complete manual facts and requires the type', async () => {
    const { onStage } = renderRouting({ providers: [providerRow(), providerRow({ name: 'lan' })] });
    await openRoute('embedding', 'Assign');

    // Nothing is chosen yet, so there is nothing to stage — and no Done to press.
    expect(screen.queryByRole('button', { name: 'Done' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument();

    await userEvent.selectOptions(screen.getByLabelText('Provider'), 'hosted');
    // The declare card carries the typed name into the facts editor.
    await declareModel('nomic-embed');
    await stage();
    expect(screen.getByRole('alert')).toHaveTextContent(/model type is required/i);
    expect(onStage).not.toHaveBeenCalled();

    await userEvent.selectOptions(screen.getByLabelText('Type'), 'embedding');
    await stage();

    expect(onStage).toHaveBeenCalledWith(
      [
        {
          kind: 'route',
          useCase: 'embedding',
          newRole: 'embedding-m',
          modelFacts: { provider: 'hosted', model: 'nomic-embed', type: 'embedding' },
          // [#459] Ticks that equal what the embedding type derives assert
          // nothing and write no list; the request carries what go-llm
          // answers offline for it on an openai-compat provider: its type.
          capabilityFacts: { caps: ['embed'], knownCaps: ['embed'] },
          exposedCaps: ['embed'],
          thinkMode: '',
          confirmUnknown: false,
        },
      ],
      []
    );
  });

  it('refuses a manual model name that is not a safe identifier', async () => {
    const { onStage } = renderRouting();
    await openRoute('embedding', 'Assign');
    await userEvent.selectOptions(screen.getByLabelText('Provider'), 'hosted');
    await declareModel('hand-rolled');
    await userEvent.type(screen.getByLabelText('Model name'), 'a‮b');
    await userEvent.selectOptions(screen.getByLabelText('Type'), 'dense');
    await stage();

    expect(screen.getByRole('alert')).toHaveTextContent('A model entry is invalid.');
    expect(onStage).not.toHaveBeenCalled();
  });

  it('drops the dangling dash from the declare form legend while the model name is blank', async () => {
    renderRouting();
    await openRoute('chat');
    const editor = screen.getByRole('group', { name: 'Route chat' });
    await declareModel('temp');
    await userEvent.clear(screen.getByLabelText('Model name'));

    expect(within(editor).getByRole('group', { name: 'What chat may use' })).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: /— from $/ })).not.toBeInTheDocument();

    await userEvent.type(screen.getByLabelText('Model name'), 'temp-model');
    expect(
      within(editor).getByRole('group', { name: 'What chat may use — from temp-model' })
    ).toBeInTheDocument();
  });

  // Keith's wave-6 live gate: Done/Cancel gave no signal about whether anything
  // differed from what the row holds, so an edit undone by hand still looked
  // pending. The footer now says so: Close alone while the editor matches its
  // baseline; Done, Cancel and a summary of what changes once something differs.
  it('offers Close while nothing differs, Done and Cancel with a summary once it does, and Close again when undone', async () => {
    renderRouting();
    await openRoute('chat');
    expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Done' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument();
    expect(screen.queryByTestId('editor-changes')).not.toBeInTheDocument();

    const quiet = screen.getByRole('button', { name: 'Close' });
    const toolCall = screen.getByRole('checkbox', { name: /^tool_call/ });
    await userEvent.click(toolCall);
    expect(screen.getByRole('button', { name: 'Done' })).toHaveAccessibleDescription(
      'Pending chat will use chat-role with gpt-5-mini from hosted. Capabilities: + tool_call. No fallbacks.'
    );
    // The quiet button is the same element relabelled, so focus on it survives the flip.
    expect(screen.getByRole('button', { name: 'Cancel' })).toBe(quiet);
    expect(screen.queryByRole('button', { name: 'Close' })).not.toBeInTheDocument();
    expect(summary()).toBe('Capabilities: + tool_call');
    // The changed control carries the staged-value mark.
    expect(toolCall.closest('label')).toHaveAttribute('data-changed', 'true');
    expect(
      screen.getByRole('checkbox', { name: 'chat, required' }).closest('label')
    ).not.toHaveAttribute('data-changed');

    await userEvent.click(toolCall);
    expect(screen.getByRole('button', { name: 'Close' })).toBe(quiet);
    expect(screen.queryByRole('button', { name: 'Done' })).not.toBeInTheDocument();
    expect(screen.queryByTestId('editor-changes')).not.toBeInTheDocument();
    expect(toolCall.closest('label')).not.toHaveAttribute('data-changed');
  });

  it('summarises a model pick and its whole exposure delta before Done', async () => {
    renderRouting({ models: [model({ thinkMode: 'auto' }), other] });
    await openRoute('chat');
    await pickModel('gpt-5');
    // The WHOLE summary: gpt-5 exposes tool_call and thinking, which chat's
    // baseline did not, and re-seeds Think to its own Default — while the row
    // held `auto` (behind an unexposed thinking, but held: Done clears it).
    expect(summary()).toBe(
      'Model: gpt-5 (was gpt-5-mini) · Capabilities: + tool_call, thinking · Think mode: Default (was Auto)'
    );
    expect(screen.getByRole('button', { name: 'Done' })).toBeInTheDocument();
  });

  it('marks and summarises a Think change', async () => {
    renderRouting({
      models: [
        model({
          effectiveCapabilities: ['chat', 'stream', 'thinking'],
          capabilityFacts: listedFacts(['chat', 'stream', 'thinking']),
          exposedCapabilities: ['chat', 'stream', 'thinking'],
          thinkMode: 'auto',
        }),
        other,
      ],
    });
    await openRoute('chat');
    expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument();
    await userEvent.selectOptions(screen.getByLabelText('Think mode'), 'always');
    expect(summary()).toBe('Think mode: Always (was Auto)');
    expect(screen.getByLabelText('Think mode').parentElement).toHaveAttribute(
      'data-changed',
      'true'
    );
    await userEvent.selectOptions(screen.getByLabelText('Think mode'), 'auto');
    expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument();
  });

  // Review of the footer (Codex, 2026-09-15): `unstaged` and the summary read
  // ONE derivation (routeEdit.ts), so every state that keeps Done on screen has
  // a clause, and states Done would stage identically read as clean.
  it('keeps naming a declaration an exposure tick made, after the tick is undone', async () => {
    // A hand-declared model reopens from its staged facts: no tool_call.
    const handmade: RouteChange = {
      kind: 'route',
      useCase: 'chat',
      modelFacts: { provider: 'hosted', model: 'handmade', type: 'dense' },
      capabilityFacts: { caps: ['chat', 'stream'], knownCaps: [...CAPABILITY_NAMES] },
      exposedCaps: ['chat', 'stream'],
      thinkMode: '',
      confirmUnknown: false,
    };
    renderRouting({ draft: draftWith(handmade) });
    await openRoute('chat');
    expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument();

    const exposure = screen.getByRole('group', {
      name: 'What chat may use — from handmade',
    });
    const toolCall = within(exposure).getByLabelText('tool_call');
    // Ticking exposes tool_call AND declares it (a hand-declared model cannot
    // expose what it does not declare); unticking only withdraws the exposure.
    await userEvent.click(toolCall);
    expect(summary()).toBe('Declares: + tool_call · Capabilities: + tool_call');
    await userEvent.click(toolCall);
    expect(summary()).toBe('Declares: + tool_call');
    expect(screen.getByRole('button', { name: 'Done' })).toBeInTheDocument();
    expect(toolCall.closest('label')).not.toHaveAttribute('data-changed');
    expect(
      within(
        screen.getByRole('group', { name: 'Capabilities this model supports' })
      ).getByLabelText('tool_call')
    ).toBeChecked();
  });

  it('counts Think only while thinking is exposed: unticking clears it, re-ticking finds it', async () => {
    renderRouting({
      models: [
        model({
          effectiveCapabilities: ['chat', 'stream', 'thinking'],
          capabilityFacts: listedFacts(['chat', 'stream', 'thinking']),
          exposedCapabilities: ['chat', 'stream', 'thinking'],
          thinkMode: 'auto',
        }),
        other,
      ],
    });
    await openRoute('chat');
    const thinking = screen.getByRole('checkbox', { name: /^thinking/ });
    // The Think field follows the checklist fieldset as its sibling in block flow.
    const thinkField = screen.getByLabelText('Think mode').closest('.field');
    // The readout span now sits between the chips and Think.
    const readout = thinkField?.previousElementSibling;
    expect(readout).toHaveAttribute('data-testid', 'card-readout');
    expect(readout?.previousElementSibling?.tagName).toBe('FIELDSET');
    expect(thinkField?.parentElement).toHaveClass('detailBody');

    // Unticking alone clears the mode Done stages; the summary says so.
    await userEvent.click(thinking);
    expect(screen.queryByLabelText('Think mode')).not.toBeInTheDocument();
    expect(summary()).toBe('Capabilities: − thinking · Think mode: cleared (was Auto)');
    await userEvent.click(thinking);
    expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument();
    expect(screen.getByLabelText('Think mode')).toHaveValue('auto');

    // A value chosen and then hidden behind an untick is not something Done
    // would stage: the summary reads the cleared mode, not the hidden select.
    await userEvent.selectOptions(screen.getByLabelText('Think mode'), 'always');
    expect(summary()).toBe('Think mode: Always (was Auto)');
    await userEvent.click(thinking);
    expect(summary()).toBe('Capabilities: − thinking · Think mode: cleared (was Auto)');
    await userEvent.click(thinking);
    expect(summary()).toBe('Think mode: Always (was Auto)');
    expect(screen.getByLabelText('Think mode').parentElement).toHaveAttribute(
      'data-changed',
      'true'
    );
  });

  it('reads as clean when the picker hands back the same model under another role', async () => {
    // Two roles on one selector are one picker card; the card carries the
    // FIRST projection, which is not chat's own.
    const completion = model({ role: 'completion-role', routedUseCases: ['completion'] });
    renderRouting({
      routes: [
        { useCase: 'completion', role: 'completion-role' },
        { useCase: 'chat', role: 'chat-role' },
      ],
      models: [completion, model(), other],
    });
    await openRoute('chat');
    expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument();
    await pickModel('gpt-5-mini');
    expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument();
    expect(screen.queryByTestId('editor-changes')).not.toBeInTheDocument();
  });

  it('reads a hand declaration that repeats the row model as clean, until its declaration differs', async () => {
    renderRouting();
    await openRoute('chat');
    // The picker refuses to declare an exact list match, but the declare form's
    // name field does not: declare something else, then type the name back.
    await declareModel('temp-model');
    expect(summary()).toBe('Model: temp-model (was gpt-5-mini)');
    // The same exposure block, mounted under the declare form, in block flow too.
    expect(screen.getByRole('group', { name: /^What \w+ may use/ }).parentElement).toHaveClass(
      'detailDeclaredExposure'
    );
    await userEvent.clear(screen.getByLabelText('Model name'));
    await userEvent.type(screen.getByLabelText('Model name'), 'gpt-5-mini');
    // The same name with no type chosen yet: the Type clause reads the placeholder.
    expect(summary()).toBe('Type: — (was Dense)');
    await userEvent.selectOptions(screen.getByLabelText('Type'), 'dense');
    // Same provider, name, type, declared capabilities and exposure as the
    // list model: Done would stage the same payload, so there is no Done.
    expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument();
    expect(screen.queryByTestId('editor-changes')).not.toBeInTheDocument();

    await userEvent.click(
      within(
        screen.getByRole('group', { name: 'Capabilities this model supports' })
      ).getByLabelText('tool_call')
    );
    expect(summary()).toBe('Declares: + tool_call · Capabilities: + tool_call');
    expect(screen.getByRole('button', { name: 'Done' })).toBeInTheDocument();
  });

  it('reopens clean when the unknown use case its acknowledgement answered has since left the model', async () => {
    // summarize (no floor on record) was staged onto the unrouted gpt-5; chat
    // then staged onto gpt-5 and acknowledged the unknown member; summarize was
    // restaged onto gpt-5-nano. Coalescing copies the authority's flag, and chat
    // is the authority once summarize leaves: its `confirmUnknown` stays on its
    // record though the question is gone.
    const routeTo = (useCase: string, modelName: string, confirmUnknown = false): RouteChange => ({
      kind: 'route',
      useCase,
      modelFacts: { provider: 'hosted', model: modelName, type: 'dense' },
      capabilityFacts: model().capabilityFacts,
      exposedCaps: ['chat', 'stream'],
      thinkMode: '',
      confirmUnknown,
    });
    renderRouting({
      routes: [
        { useCase: 'chat', role: 'chat-role' },
        { useCase: 'summarize', role: 'summarize-role' },
      ],
      models: [
        model(),
        model({ role: 'summarize-role', modelName: 'gpt-4', routedUseCases: ['summarize'] }),
        model({ role: 'b-role', modelName: 'gpt-5', routedUseCases: [] }),
        model({ role: 'c-role', modelName: 'gpt-5-nano', routedUseCases: [] }),
      ],
      draft: draftWith(
        routeTo('summarize', 'gpt-5'),
        routeTo('chat', 'gpt-5', true),
        routeTo('summarize', 'gpt-5-nano')
      ),
    });
    await openRoute('chat');
    expect(screen.getByTestId('model-detail')).toHaveTextContent('gpt-5');
    expect(screen.queryByLabelText('Apply anyway')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument();
    expect(screen.queryByTestId('editor-changes')).not.toBeInTheDocument();
  });

  it('keeps a Think mode the row holds behind an unexposed thinking until thinking is actually removed', async () => {
    // go-llm ties think_mode to no capability, so a row can hold `auto` with
    // thinking unexposed. [#311] An untouched editor is untouched: the held
    // mode is preserved, nothing is pending and nothing gates (before, the
    // candidate normalised it to '' at open, read as an override of the whole
    // selector, and a chain sibling could refuse the row's own model).
    renderRouting({ models: [model({ thinkMode: 'auto' }), other] });
    await openRoute('chat');
    expect(screen.queryByTestId('editor-changes')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Done' })).not.toBeInTheDocument();
    // Exposing thinking lets the held `auto` stage as it is: nothing to say about Think.
    await userEvent.click(screen.getByRole('checkbox', { name: /^thinking/ }));
    expect(summary()).toBe('Capabilities: + thinking');
    expect(screen.getByLabelText('Think mode')).toHaveValue('auto');
    expect(screen.getByLabelText('Think mode').parentElement).not.toHaveAttribute('data-changed');
    // Unticking it again is back to the row: no removal happened.
    await userEvent.click(screen.getByRole('checkbox', { name: /^thinking/ }));
    expect(screen.queryByRole('button', { name: 'Done' })).not.toBeInTheDocument();
  });

  it('opens clean on a chain-reached model whose Think sits behind an unexposed thinking', async () => {
    // [#311] analysis on pro-role (Think auto, thinking unexposed), reached by
    // agent through its fallback. Untouched means untouched: no refusal, no
    // Done, the card is offered, and re-picking it stages nothing.
    const { onStage } = renderRouting({
      routes: [
        { useCase: 'agent', role: 'agent-role' },
        { useCase: 'analysis', role: 'pro-role' },
      ],
      models: [
        model({
          role: 'agent-role',
          modelName: 'gpt-5',
          effectiveCapabilities: ['chat', 'stream', 'tool_call'],
          capabilityFacts: listedFacts(['chat', 'stream', 'tool_call']),
          exposedCapabilities: ['chat', 'stream', 'tool_call'],
          routedUseCases: ['agent'],
          fallbacks: ['pro-role'],
        }),
        model({
          role: 'pro-role',
          modelName: 'deepseek',
          effectiveCapabilities: ['chat', 'generate', 'stream'],
          capabilityFacts: listedFacts(['chat', 'generate', 'stream']),
          exposedCapabilities: ['chat', 'generate', 'stream'],
          thinkMode: 'auto',
          routedUseCases: ['agent', 'analysis'],
        }),
      ],
    });
    await openRoute('analysis');
    expect(screen.queryByText(/does not declare|takes it from/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Done' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /\d+ cannot serve/ })).not.toBeInTheDocument();
    await pickModel('gpt-5');
    await pickModel('deepseek');
    expect(screen.queryByRole('button', { name: 'Done' })).not.toBeInTheDocument();
    expect(onStage).not.toHaveBeenCalled();
  });

  it('restores the applied model over a staged change that exposed thinking, dropping the change', async () => {
    // [#311] analysis is staged onto gpt-5 with thinking exposed; its applied
    // model deepseek holds Think auto behind an unexposed thinking and is
    // reached by agent. Picking deepseek back removes nothing from deepseek:
    // its held mode is kept, nothing gates agent, and Done drops the staged
    // change instead of staging an override the backend would refuse.
    const toGpt5: RouteChange = {
      kind: 'route',
      useCase: 'analysis',
      modelFacts: { provider: 'hosted', model: 'gpt-5', type: 'dense' },
      capabilityFacts: other.capabilityFacts,
      exposedCaps: ['chat', 'stream', 'tool_call', 'thinking'],
      thinkMode: 'auto',
      confirmUnknown: true,
    };
    const { onStage } = renderRouting({
      routes: [
        { useCase: 'agent', role: 'agent-role' },
        { useCase: 'analysis', role: 'pro-role' },
      ],
      models: [
        model({
          role: 'agent-role',
          modelName: 'gpt-5',
          effectiveCapabilities: ['chat', 'stream', 'tool_call'],
          capabilityFacts: listedFacts(['chat', 'stream', 'tool_call']),
          exposedCapabilities: ['chat', 'stream', 'tool_call'],
          routedUseCases: ['agent'],
          fallbacks: ['pro-role'],
        }),
        model({
          role: 'pro-role',
          modelName: 'deepseek',
          effectiveCapabilities: ['chat', 'generate', 'stream'],
          capabilityFacts: listedFacts(['chat', 'generate', 'stream']),
          exposedCapabilities: ['chat', 'generate', 'stream'],
          thinkMode: 'auto',
          routedUseCases: ['agent', 'analysis'],
        }),
        other,
      ],
      draft: draftWith(toGpt5),
    });
    await openRoute('analysis');
    expect(screen.getByLabelText(/^thinking/)).toBeChecked();
    await pickModel('deepseek');
    expect(screen.queryByText(/does not declare|takes it from/)).not.toBeInTheDocument();
    await stage();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(onStage).toHaveBeenCalledTimes(1);
    expect(onStage.mock.calls[0][0]).toEqual([]);
    expect(onStage.mock.calls[0][1]).toEqual(['route:analysis']);
  });

  it('re-picks the applied model by the edited role, not by the card representative', async () => {
    // Two roles with identical facts collapse into one card whose
    // representative (a-role, Think '') is not the edited role (pro-role,
    // Think auto). The applied card must stay eligible and re-picking it must
    // stage nothing — the card stands for THIS row's role here.
    const { onStage } = renderRouting({
      routes: [
        { useCase: 'agent', role: 'agent-role' },
        { useCase: 'analysis', role: 'pro-role' },
      ],
      models: [
        model({
          role: 'a-role',
          modelName: 'deepseek',
          effectiveCapabilities: ['chat', 'stream', 'thinking'],
          capabilityFacts: listedFacts(['chat', 'stream', 'thinking']),
          exposedCapabilities: ['chat', 'stream', 'thinking'],
          thinkMode: '',
          routedUseCases: ['agent'],
        }),
        model({
          role: 'agent-role',
          modelName: 'gpt-5',
          effectiveCapabilities: ['chat', 'stream', 'tool_call'],
          capabilityFacts: listedFacts(['chat', 'stream', 'tool_call']),
          exposedCapabilities: ['chat', 'stream', 'tool_call'],
          routedUseCases: ['agent'],
          fallbacks: ['a-role'],
        }),
        model({
          role: 'pro-role',
          modelName: 'deepseek',
          effectiveCapabilities: ['chat', 'stream', 'thinking'],
          capabilityFacts: listedFacts(['chat', 'stream', 'thinking']),
          exposedCapabilities: ['chat', 'stream', 'thinking'],
          thinkMode: 'auto',
          routedUseCases: ['analysis'],
        }),
      ],
    });
    await openRoute('analysis');
    expect(screen.queryByText(/does not declare|takes it from/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /\d+ cannot serve/ })).not.toBeInTheDocument();
    expect(screen.getByLabelText('Think mode')).toHaveValue('auto');
    await pickModel('gpt-5');
    // The keyboard preview of the applied card reads the same verdict: no
    // sibling floor, no unchecked required tool_call.
    const strip = () => screen.getByTestId('model-detail');
    act(() =>
      within(screen.getByRole('listbox', { name: /Models/ }))
        .getByRole('option', { selected: true })
        .focus()
    );
    await userEvent.keyboard('{Home}'); // deepseek — first card in role order
    expect(strip()).toHaveAttribute('data-state', 'previewing');
    expect(within(strip()).queryByRole('group', { name: /agent/ })).toBeNull();
    expect(within(strip()).queryByRole('checkbox', { name: 'tool_call, required' })).toBeNull();
    await pickModel('deepseek');
    expect(screen.getByLabelText('Think mode')).toHaveValue('auto');
    expect(screen.queryByRole('button', { name: 'Done' })).not.toBeInTheDocument();
    expect(onStage).not.toHaveBeenCalled();
  });

  it('reopens a staged assertion on its list card, facts kept', async () => {
    // [#459] What the user stated by hand rides on the change as its
    // assertion; the card reads the model's own evidence. Reopening shows the
    // card, exposes what is staged, and Done re-sends the assertion with the
    // card's own context window.
    const listed = model({ contextWindow: 262144 });
    const widened: RouteChange = {
      kind: 'route',
      useCase: 'chat',
      modelFacts: { provider: 'hosted', model: 'gpt-5-mini', type: 'dense', contextWindow: 262144 },
      capabilityFacts: { caps: ['chat', 'stream'], knownCaps: [...CAPABILITY_NAMES] },
      exposedCaps: ['chat', 'stream', 'tool_call'],
      assertCapabilities: ['chat', 'stream', 'tool_call'],
      thinkMode: '',
      confirmUnknown: false,
    };
    const { onStage } = renderRouting({ models: [listed, other], draft: draftWith(widened) });
    await openRoute('chat');
    expect(screen.queryByLabelText('Model name')).not.toBeInTheDocument();
    expect(
      within(screen.getByRole('listbox', { name: /Models/ })).getByRole('option', {
        selected: true,
      })
    ).toHaveTextContent('gpt-5-mini');

    const caps = screen.getByRole('group', {
      name: 'Capabilities exposed to chat — from gpt-5-mini',
    });
    // Anchored: the readout is the model's evidence, not the assertion.
    expect(screen.getByTestId('card-readout')).toHaveTextContent(
      /^gpt-5-mini answers yes for: chat stream$/
    );
    const toolCall = within(caps).getByRole('checkbox', { name: /^tool_call/ });
    expect(toolCall).toBeChecked();
    expect(toolCall.closest('label')).toHaveAttribute('data-asserted');

    await userEvent.click(screen.getByRole('checkbox', { name: /^generate/ }));
    await stage();
    const sent = onStage.mock.calls[0][0][0] as RouteChange;
    expect(sent.assertCapabilities).toEqual(['chat', 'generate', 'stream', 'tool_call']);
    expect(sent.capabilityFacts.caps).toEqual(['chat', 'stream']);
    expect(sent.modelFacts).toEqual({
      provider: 'hosted',
      model: 'gpt-5-mini',
      type: 'dense',
      contextWindow: 262144,
    });
  });

  it('[#459] withdraws a group assertion though another staged route on the model carries it', async () => {
    // chat and summarize both moved onto gpt-5-mini asserting P. Reopening
    // chat and unticking back to gpt-5-mini's own exposure sends no assertion.
    const P: CapabilityName[] = ['chat', 'stream', 'tool_call'];
    const onto = (useCase: string): RouteChange => ({
      kind: 'route',
      useCase,
      modelFacts: { provider: 'hosted', model: 'gpt-5-mini', type: 'dense' },
      capabilityFacts: { caps: ['chat', 'stream'], knownCaps: [...CAPABILITY_NAMES] },
      exposedCaps: P,
      assertCapabilities: P,
      thinkMode: '',
      confirmUnknown: false,
    });
    const { onStage } = renderRouting({
      routes: [
        { useCase: 'chat', role: 'chat-role' },
        { useCase: 'summarize', role: 'sum-role' },
      ],
      models: [
        { ...other, role: 'chat-role', routedUseCases: ['chat'] },
        model({ role: 'sum-role', routedUseCases: ['summarize'] }),
      ],
      draft: draftWith(onto('chat'), onto('summarize')),
    });
    await openRoute('chat');
    await userEvent.click(screen.getByRole('checkbox', { name: /^tool_call/ }));
    await stage();
    const sent = onStage.mock.calls.at(-1)?.[0]?.[0] as RouteChange | undefined;
    expect(sent?.exposedCaps).toEqual(['chat', 'stream']);
    expect(sent?.assertCapabilities).toBeUndefined();
  });

  it("withdraws a staged assertion when the checklist returns to the model's own exposure", async () => {
    // [#459] Unticking back to what the card exposes asserts nothing, so Apply
    // writes no list and the model's evidence keeps deciding.
    const widened: RouteChange = {
      kind: 'route',
      useCase: 'chat',
      modelFacts: { provider: 'hosted', model: 'gpt-5-mini', type: 'dense' },
      capabilityFacts: { caps: ['chat', 'stream'], knownCaps: [...CAPABILITY_NAMES] },
      exposedCaps: ['chat', 'stream', 'tool_call'],
      assertCapabilities: ['chat', 'stream', 'tool_call'],
      thinkMode: '',
      confirmUnknown: false,
    };
    const { onStage } = renderRouting({ draft: draftWith(widened) });
    await openRoute('chat');
    await userEvent.click(screen.getByRole('checkbox', { name: /^tool_call/ }));
    await stage();
    // Back to the applied route: nothing staged carries an assertion (the
    // route is unstaged outright, or staged with none).
    const staged = (onStage.mock.calls.at(-1)?.[0] ?? []) as RouteChange[];
    expect(staged.filter((change) => change.assertCapabilities !== undefined)).toEqual([]);
  });

  it('names the Think an unassigned row would get back with its model', async () => {
    renderRouting({
      models: [
        model({
          effectiveCapabilities: ['chat', 'stream', 'thinking'],
          capabilityFacts: listedFacts(['chat', 'stream', 'thinking']),
          exposedCapabilities: ['chat', 'stream', 'thinking'],
          thinkMode: 'auto',
        }),
        other,
      ],
      draft: draftWith({ kind: 'route-unassign', useCase: 'chat' }),
    });
    await userEvent.click(screen.getByRole('button', { name: /route chat$/ }));
    // The wiring (empty baseline through `heldSeed`); the wording and order
    // are the pure module's, pinned in routeEdit.test.ts.
    expect(summary()).toContain('Think mode: Auto (was —)');
  });

  it('holds nothing for a staged unassignment: restoring the model is an edit', async () => {
    renderRouting({ draft: draftWith({ kind: 'route-unassign', useCase: 'chat' }) });
    await userEvent.click(screen.getByRole('button', { name: /route chat$/ }));
    // The editor opens on the applied model (one Done restores it) and says so.
    expect(summary()).toBe(
      'Provider: hosted (was —) · Model: gpt-5-mini (was —) · Capabilities: + chat, stream'
    );
    expect(screen.getByRole('button', { name: 'Done' })).toBeInTheDocument();
  });

  it('drops a removal acknowledgement with the question it answered', async () => {
    // Declaring another model on a row with hidden slot fields asks to confirm
    // their removal; declaring the row's own model back is an override that
    // removes nothing, and the tick left behind must not read as an edit.
    renderRouting({ models: [model({ hasSlots: true }), other] });
    await openRoute('chat');
    await declareModel('elsewhere');
    await userEvent.selectOptions(screen.getByLabelText('Type'), 'dense');
    const remove = screen.getByLabelText('Remove them and continue');
    await userEvent.click(remove);
    expect(remove.closest('label')).toHaveAttribute('data-changed', 'true');
    expect(summary()).toBe('Model: elsewhere (was gpt-5-mini) · Removal: acknowledged');

    await userEvent.clear(screen.getByLabelText('Model name'));
    await userEvent.type(screen.getByLabelText('Model name'), 'gpt-5-mini');
    expect(screen.queryByLabelText('Remove them and continue')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument();
    expect(screen.queryByTestId('editor-changes')).not.toBeInTheDocument();
  });

  it('still refuses Done without a provider: the blank option is an edit', async () => {
    const { onStage } = renderRouting();
    await openRoute('chat');
    await userEvent.selectOptions(screen.getByLabelText('Provider'), '');
    expect(summary()).toBe(
      'Provider: — (was hosted) · Model: — (was gpt-5-mini) · Capabilities: − chat, stream'
    );
    await stage();
    expect(screen.getByRole('alert')).toHaveTextContent(/Choose a provider first/);
    expect(onStage).not.toHaveBeenCalled();
  });

  it('drops a staged removal acknowledgement when the applied model is picked back', async () => {
    // A staged retarget carried confirmDrops; picking the row's own model back
    // is an override that removes nothing, so the baseline's acknowledgement
    // is as gone as the question — no "Removal: not acknowledged" clause to read.
    const retarget: RouteChange = {
      kind: 'route',
      useCase: 'chat',
      modelFacts: { provider: 'hosted', model: 'gpt-5', type: 'dense' },
      capabilityFacts: other.capabilityFacts,
      exposedCaps: ['chat', 'stream'],
      thinkMode: '',
      confirmUnknown: false,
      confirmDrops: ['slots'],
    };
    renderRouting({ models: [model({ hasSlots: true }), other], draft: draftWith(retarget) });
    await openRoute('chat');
    expect(screen.getByLabelText('Remove them and continue')).toBeChecked();
    expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument();
    await pickModel('gpt-5-mini');
    expect(screen.queryByLabelText('Remove them and continue')).not.toBeInTheDocument();
    expect(summary()).toBe('Model: gpt-5-mini (was gpt-5)');
  });

  it('reverts unstaged fields on Cancel and releases the Apply gate', async () => {
    const { onStage, onUnstagedChange } = renderRouting();
    await openRoute('chat');
    await pickModel('gpt-5');
    expect(onUnstagedChange).toHaveBeenLastCalledWith(routeRowKey('chat'), true);

    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onUnstagedChange).toHaveBeenLastCalledWith(routeRowKey('chat'), false);
    expect(onStage).not.toHaveBeenCalled();

    await openRoute('chat');
    expect(
      within(screen.getByRole('listbox', { name: /Models/ })).getByRole('option', {
        selected: true,
      })
    ).toHaveTextContent('gpt-5-mini');
  });

  // Notices stack under this editor and they mean different things. A shared
  // neutral outline made them indistinguishable; each now carries its own
  // semantic tone, and no two intents share one look — the fork and reach
  // facts about the shared model now share ONE caution notice (Step 3).
  it('tones each disclosure by what it actually means', async () => {
    const shared = model({ routedUseCases: ['chat', 'summarize'], hasThinkTags: true });
    renderRouting({
      routes: [
        { useCase: 'chat', role: 'chat-role' },
        { useCase: 'summarize', role: 'chat-role' },
        { useCase: 'completion', role: 'completion-role' },
      ],
      // completion is already on gpt-5: a change to that model's values
      // reaches completion, so the reach sentence joins the notice, and
      // completion, which has no floor, is asked about [#493]; the fork of
      // chat-role never reaches summarize.
      models: [shared, { ...other, role: 'completion-role', routedUseCases: ['completion'] }],
    });
    await openRoute('chat');

    // A fact about the fork: nothing is asked of the reader. [#311] Before any
    // edit the candidate mirrors the applied model exactly and would stage
    // nothing, so it reaches nothing yet: the notice carries the fork
    // sentence alone. Locate the ONE container by its `data-tone` attribute,
    // once, so a wrongly toned or wrongly placed reach notice cannot pass
    // unnoticed.
    const merged = screen.getByText(/run on/).closest('[data-tone]') as HTMLElement;
    expect(merged).toHaveAttribute('data-tone', 'caution');
    expect(within(merged).getByText(/run on/)).toHaveTextContent(
      'chat and summarize run on gpt-5-mini. Picking a different model here changes chat only; summarize keeps gpt-5-mini.'
    );
    expect(within(merged).queryByText(/belong to/)).not.toBeInTheDocument();
    expect(merged.querySelectorAll('p')).toHaveLength(1);

    // The first real change to the exposure is an override of the whole
    // selector: the reach sentence (naming summarize) joins the fork one,
    // both under the one caution tone (Step 3's merge).
    await userEvent.click(screen.getByLabelText(/^thinking/));
    expect(screen.getByText(/run on/).closest('[data-tone]')).toBe(merged);
    expect(within(merged).getByText(/belong to/)).toHaveTextContent(
      'summarize also uses gpt-5-mini. The abilities and Think mode above belong to the model, so the change reaches them too.'
    );
    expect(merged.querySelectorAll('p')).toHaveLength(2);
    await userEvent.click(screen.getByLabelText(/^thinking/));

    // Retargeting needs the summarize acknowledgement and drops authored
    // fields; once it changes the model, it reaches the selector sibling.
    await pickModel('gpt-5');
    expect(screen.getByText(/run on/).closest('[data-tone]')).toBe(merged);
    expect(merged).toHaveAttribute('data-tone', 'caution');
    expect(merged.querySelectorAll('p')).toHaveLength(1);
    // [#350] Unticking tool_call takes it from completion too: that narrowing
    // is what the acknowledgement below asks about.
    await userEvent.click(screen.getByLabelText(/^generate/));
    await userEvent.click(screen.getByLabelText(/^tool_call/));
    expect(within(merged).getByText(/belong to/)).toHaveTextContent(
      'completion also uses gpt-5. The abilities above belong to the model, so the change reaches them too; Think applies to this route only.'
    );
    expect(merged.querySelectorAll('p')).toHaveLength(2);
    expect(screen.getByText(/Firn has/).closest('div')).toHaveAttribute('data-tone', 'caution');
    expect(screen.getByText(/set up by hand/).closest('div')).toHaveAttribute(
      'data-tone',
      'blocking'
    );

    // The acknowledgements inside those notices use the drawn indicator too.
    const ack = screen.getByLabelText('Apply anyway');
    expect(ack).toHaveClass('checkboxInput');
    expect(ack.nextElementSibling).toHaveClass('checkboxBox');
  });

  it('reopens on the values already staged, not the applied ones', async () => {
    renderRouting({
      draft: draftWith({
        kind: 'route',
        useCase: 'chat',
        modelFacts: { provider: 'hosted', model: 'gpt-5', type: 'dense' },
        // A card pick carries the card's own declared set (a narrower set would
        // be a hand declaration, and read back as one).
        capabilityFacts: other.capabilityFacts,
        exposedCaps: ['chat', 'stream'],
        thinkMode: '',
        confirmUnknown: false,
      }),
    });
    await openRoute('chat');
    expect(
      within(screen.getByRole('listbox', { name: /Models/ })).getByRole('option', {
        selected: true,
      })
    ).toHaveTextContent('gpt-5');
  });
});

// ---------------------------------------------------------------------------
// Amendment 13: the inline hidden-field drop acknowledgement.
// ---------------------------------------------------------------------------

describe('RouteEditor drop acknowledgement', () => {
  const withHiddenFields = {
    models: [model({ hasThinkTags: true, hasSlots: true }), other],
  };

  it('pre-sets the drop confirmations from the acknowledgement', async () => {
    const { onStage } = renderRouting(withHiddenFields);
    await openRoute('chat');
    expect(screen.queryByText(/set up by hand/)).not.toBeInTheDocument();

    await pickModel('gpt-5');
    expect(
      screen.getByText(/custom think tags and slot configuration set up by hand/)
    ).toBeInTheDocument();

    await stage();
    expect(onStage).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent(/confirm what this change removes/i);

    await userEvent.click(screen.getByLabelText('Remove them and continue'));
    await stage();
    expect(onStage.mock.calls[0][0][0].confirmDrops).toEqual(['slots', 'think_tags']);
  });

  it('names think tags alone when that is the only hidden fact', async () => {
    const { onStage } = renderRouting({ models: [model({ hasThinkTags: true }), other] });
    await openRoute('chat');
    await pickModel('gpt-5');
    expect(screen.getByText(/custom think tags set up by hand/)).toBeInTheDocument();

    await userEvent.click(screen.getByLabelText('Remove them and continue'));
    await stage();
    expect(onStage.mock.calls[0][0][0].confirmDrops).toEqual(['think_tags']);
  });

  it('names slots alone when that is the only hidden fact', async () => {
    const { onStage } = renderRouting({ models: [model({ hasSlots: true }), other] });
    await openRoute('chat');
    await pickModel('gpt-5');
    expect(screen.getByText(/slot configuration set up by hand/)).toBeInTheDocument();

    await userEvent.click(screen.getByLabelText('Remove them and continue'));
    await stage();
    expect(onStage.mock.calls[0][0][0].confirmDrops).toEqual(['slots']);
  });

  it('shows no notice when both hidden-field facts are false', async () => {
    const { onStage } = renderRouting();
    await openRoute('chat');
    await pickModel('gpt-5');

    expect(screen.queryByText(/set up by hand/)).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Remove them and continue')).not.toBeInTheDocument();

    await stage();
    // Nothing is dropped, so a stale confirmation must not be sent at all.
    expect(onStage.mock.calls[0][0][0].confirmDrops).toBeUndefined();
  });

  it('shows no notice while the selector is unchanged, because nothing is dropped', async () => {
    renderRouting(withHiddenFields);
    await openRoute('chat');
    // Re-selecting the same model is a selector override, not a retarget.
    await pickModel('gpt-5-mini');
    await userEvent.click(screen.getByLabelText('generate'));
    expect(screen.queryByText(/set up by hand/)).not.toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// #480: go-llm v0.8.0 clears a hand-written price and quality context ceiling
// when the role moves to another provider or model, and asks nothing; a
// shared role forks instead, and the new entry starts without them. Said,
// never confirmed: the confirm set stays slots and think_tags.
// ---------------------------------------------------------------------------

describe('RouteEditor price and quality ceiling notice', () => {
  const priced = model({ hasPrice: true, hasQualityCtxCeiling: true });
  const BOTH =
    'The current model has a price and a quality context ceiling set up by hand. This change will not copy them to the model you pick.';
  const notice = () => screen.queryByText(/a price|a quality context ceiling/);

  it('names both when the model changes, with no checkbox and nothing held back', async () => {
    const { onStage } = renderRouting({ models: [priced, other] });
    await openRoute('chat');
    expect(notice()).toBeNull();

    await pickModel('gpt-5');
    const text = notice();
    expect(text).toHaveTextContent(BOTH);
    const box = text?.closest('[data-tone]');
    expect(box).toHaveAttribute('data-tone', 'caution');
    expect(within(box as HTMLElement).queryByRole('checkbox')).toBeNull();
    expect(screen.queryByLabelText('Remove them and continue')).not.toBeInTheDocument();
    // Read in place, like the drop notice: no live region speaks it.
    expect(text?.closest('[aria-live], [role="alert"], [role="status"]')).toBeNull();

    await stage();
    expect(onStage).toHaveBeenCalledTimes(1);
    expect(onStage.mock.calls[0][0][0].confirmDrops).toBeUndefined();
  });

  it.each([
    [
      { hasPrice: true },
      'The current model has a price set up by hand. This change will not copy it to the model you pick.',
    ],
    [
      { hasQualityCtxCeiling: true },
      'The current model has a quality context ceiling set up by hand. This change will not copy it to the model you pick.',
    ],
  ])('names %p alone', async (facts, sentence) => {
    renderRouting({ models: [model(facts), other] });
    await openRoute('chat');
    await pickModel('gpt-5');
    expect(notice()).toHaveTextContent(sentence);
  });

  it('still says nothing is copied when another entry on the pick has its own ceiling', async () => {
    // go-llm resolves the ceiling across every entry on a provider and model,
    // so gpt-5 already has one from other-role. The sentence claims only that
    // this change copies nothing across, which stays true.
    renderRouting({
      models: [
        model({ hasQualityCtxCeiling: true }),
        model({ ...other, hasQualityCtxCeiling: true }),
      ],
    });
    await openRoute('chat');
    await pickModel('gpt-5');
    expect(notice()).toHaveTextContent(
      'The current model has a quality context ceiling set up by hand. This change will not copy it to the model you pick.'
    );
  });

  it('says the same, and nothing about removing them, when a shared role forks', async () => {
    // summarize keeps the original entry, price and ceiling included; only
    // the new entry for chat starts without them.
    renderRouting({
      routes: [
        { useCase: 'chat', role: 'chat-role' },
        { useCase: 'summarize', role: 'chat-role' },
      ],
      models: [model({ ...priced, routedUseCases: ['chat', 'summarize'] }), other],
    });
    await openRoute('chat');
    await pickModel('gpt-5');
    expect(screen.getByText(/run on/)).toHaveTextContent(/summarize keeps gpt-5-mini/);
    expect(notice()).toHaveTextContent(BOTH);
    expect(notice()).not.toHaveTextContent(/remove/i);
  });

  it('says nothing for an edit that keeps the provider and model', async () => {
    // A new context window on the same model is a real retarget, and go-llm
    // keeps the price and ceiling through it.
    const { onStage } = renderRouting({ models: [priced, other] });
    await openRoute('chat');
    await declareModel('scratch');
    const name = screen.getByLabelText('Model name');
    await userEvent.clear(name);
    await userEvent.type(name, 'gpt-5-mini');
    await userEvent.tab();
    await userEvent.selectOptions(screen.getByLabelText('Type'), 'dense');
    await userEvent.type(screen.getByLabelText('Context window'), '65536');
    expect(notice()).toBeNull();

    await stage();
    expect((onStage.mock.calls[0][0][0] as RouteChange).modelFacts).toStrictEqual({
      provider: 'hosted',
      model: 'gpt-5-mini',
      type: 'dense',
      contextWindow: 65536,
    });
  });

  it('names them when only the provider changes', async () => {
    const elsewhere = model({
      role: 'backup-role',
      provider: 'backup',
      routedUseCases: [],
      removable: true,
    });
    renderRouting({
      models: [priced, elsewhere, other],
      providers: [
        providerRow(),
        providerRow({ name: 'backup', endpoint: 'https://backup.example.com/v1' }),
      ],
    });
    await openRoute('chat');
    await userEvent.selectOptions(screen.getByLabelText('Provider'), 'backup');
    await pickModel('gpt-5-mini');
    expect(notice()).toHaveTextContent(BOTH);
  });

  it('leaves the slot confirmation exactly as it was beside it', async () => {
    const { onStage } = renderRouting({
      models: [model({ hasSlots: true, hasPrice: true }), other],
    });
    await openRoute('chat');
    await pickModel('gpt-5');
    expect(screen.getByText(/slot configuration set up by hand/).closest('div')).toHaveAttribute(
      'data-tone',
      'blocking'
    );
    expect(notice()).toHaveTextContent(
      'The current model has a price set up by hand. This change will not copy it to the model you pick.'
    );

    await stage();
    expect(onStage).not.toHaveBeenCalled();
    await userEvent.click(screen.getByLabelText('Remove them and continue'));
    await stage();
    expect(onStage.mock.calls[0][0][0].confirmDrops).toEqual(['slots']);
  });
});

// ---------------------------------------------------------------------------
// [#293] "assigned" stays on the model the route runs until Apply. The pick
// made in the editor reads "selected".
// ---------------------------------------------------------------------------

describe('RouteEditor assigned and selected marks (#293)', () => {
  const grid = () => within(screen.getByRole('listbox', { name: 'Models for chat' }));
  const card = (name: string) => {
    const found = grid()
      .getAllByRole('option')
      .find((option) => within(option).queryByText(name) !== null);
    if (found === undefined) throw new Error(`no model card named ${name}`);
    return found;
  };
  const strip = () => screen.getByTestId('model-detail');
  const staged: RouteChange = {
    kind: 'route',
    useCase: 'chat',
    modelFacts: { provider: 'hosted', model: 'gpt-5', type: 'dense' },
    capabilityFacts: {
      caps: ['chat', 'stream', 'tool_call', 'thinking'],
      knownCaps: [...CAPABILITY_NAMES],
    },
    exposedCaps: ['chat', 'stream', 'tool_call', 'thinking'],
    thinkMode: '',
    confirmUnknown: false,
  };

  it('keeps the assigned badge on the applied model while a different model is pending', async () => {
    const { onStage } = renderRouting();
    await openRoute('chat');
    const applied = grid().getByRole('option', { selected: true });
    expect(within(applied).getByText('assigned')).toBeVisible();
    expect(strip()).toHaveAttribute('data-state', 'assigned');

    await pickModel('gpt-5');
    const pending = grid().getByRole('option', { selected: true });
    expect(applied).toHaveAttribute('aria-selected', 'false');
    expect(within(applied).getByText('assigned')).toBeVisible();
    // Only the pending badge is hidden from the name: aria-selected says it.
    expect(within(applied).getByText('assigned')).not.toHaveAttribute('aria-hidden');
    expect(within(pending).getByText('selected')).toBeVisible();
    expect(within(pending).getByText('selected')).toHaveAttribute('aria-hidden', 'true');
    expect(pending).toHaveAccessibleName(/^gpt-5 dense/);
    expect(within(strip()).getByText('selected')).toBeVisible();
    expect(strip()).toHaveAttribute('data-state', 'selected');
    expect(screen.getByTestId('editor-changes')).toHaveTextContent('Pending');
    expect(onStage).not.toHaveBeenCalled();
  });

  it('reopens a staged route with assigned on the applied model and selected on the staged one', async () => {
    renderRouting({ draft: draftWith(staged) });
    await openRoute('chat');

    expect(within(card('gpt-5-mini')).getByText('assigned')).toBeVisible();
    expect(card('gpt-5-mini')).toHaveAttribute('aria-selected', 'false');
    expect(card('gpt-5')).toHaveAttribute('aria-selected', 'true');
    expect(within(card('gpt-5')).getByText('selected')).toBeVisible();
    // The strip reads the staged pick, not the model the route still runs.
    expect(within(strip()).getByText('gpt-5')).toBeVisible();
    expect(within(strip()).getByText('selected')).toBeVisible();
    expect(within(strip()).queryByText('assigned')).not.toBeInTheDocument();
  });

  it('says no model is selected, not that none is assigned, once the provider list is changed', async () => {
    renderRouting({
      models: [
        model(),
        other,
        model({
          role: 'far-role',
          modelName: 'far-model',
          provider: 'second',
          routedUseCases: [],
          removable: true,
        }),
      ],
      providers: [providerRow(), providerRow({ name: 'second' })],
    });
    await openRoute('chat');
    const provider = screen.getByLabelText('Provider');

    await userEvent.selectOptions(provider, 'second');
    expect(strip()).toHaveTextContent(/^No model selected\./);

    await userEvent.selectOptions(provider, 'hosted');
    // The route still runs its applied model, and its card still says so.
    expect(within(card('gpt-5-mini')).getByText('assigned')).toBeVisible();
    expect(card('gpt-5-mini')).toHaveAttribute('aria-selected', 'false');
    expect(strip()).toHaveAttribute('data-state', 'empty');
    expect(strip()).toHaveTextContent(/^No model selected\./);
    expect(strip()).not.toHaveTextContent(/No model assigned/);
  });

  it('marks the applied model in the strip while it is only previewed', async () => {
    renderRouting();
    await openRoute('chat');
    await pickModel('gpt-5');
    act(() => card('gpt-5').focus());
    await userEvent.keyboard('{Home}');

    expect(card('gpt-5-mini')).toHaveFocus();
    expect(strip()).toHaveAttribute('data-state', 'previewing');
    expect(within(strip()).getByText('assigned')).toBeVisible();
    expect(within(strip()).getByText('press Enter to choose')).toBeVisible();
    expect(card('gpt-5')).toHaveAttribute('aria-selected', 'true');
  });
});

// ---------------------------------------------------------------------------
// The workspace wiring.
// ---------------------------------------------------------------------------

describe('GolemConfigWorkspace route editing', () => {
  const readyProjection = {
    state: 'ready',
    sourceOrigin: 'user_config',
    revision: testRevision,
    readOnly: false,
    editable: true,
    routes: [{ useCase: 'chat', role: 'chat-role' }],
    models: [model(), other],
    providers: [providerRow()],
    diagnostics: [],
  };

  beforeEach(() => {
    jest.clearAllMocks();
    (ReloadGolemSettings as jest.Mock).mockResolvedValue({
      busy: false,
      projection: readyProjection,
    });
  });

  it('counts a staged route and marks its row, holding Apply while fields are unstaged', async () => {
    render(<GolemConfigWorkspace onClose={() => {}} />);
    await openSharedConfiguration();
    await screen.findByTestId('route-row-chat');

    await openRoute('chat');
    await pickModel('gpt-5');
    await stage();
    expect(screen.getByText('1 staged change')).toBeInTheDocument();
    expect(
      screen.queryByText(/Apply is unavailable while an editor has unstaged changes/)
    ).not.toBeInTheDocument();

    // #284: Done on success now closes the editor, so making a further edit
    // on the same route means reopening it first.
    await openRoute('chat');
    // An edit made after staging is what closes the global Apply gate (§4.2).
    await userEvent.click(screen.getByLabelText('insert'));
    expect(
      screen.getByText(/Apply is unavailable while an editor has unstaged changes/)
    ).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    // §4.2: an open row reports only that it is being edited; the collapsed row
    // is where the staged state shows.
    expect(within(screen.getByTestId('route-row-chat')).getByText('Modified')).toBeInTheDocument();
    expect(screen.getByText('1 staged change')).toBeInTheDocument();
  });

  it('marks every selector sibling Modified from the projected draft', async () => {
    (ReloadGolemSettings as jest.Mock).mockResolvedValue({
      busy: false,
      projection: {
        ...readyProjection,
        routes: [
          { useCase: 'chat', role: 'chat-role' },
          { useCase: 'summarize', role: 'chat-role' },
        ],
        models: [model({ routedUseCases: ['chat', 'summarize'] }), other],
      },
    });
    render(<GolemConfigWorkspace onClose={() => {}} />);
    await openSharedConfiguration();
    await screen.findByTestId('route-row-chat');

    await openRoute('chat');
    await userEvent.click(screen.getByLabelText('generate'));
    // The override reaches `summarize`, which has no Firn floor; [#350] it
    // only gains generate, so nothing is asked.
    expect(screen.queryByLabelText('Apply anyway')).not.toBeInTheDocument();
    // #284: a successful Done closes the editor itself now — no Cancel
    // needed to collapse it back to its row.
    await userEvent.click(screen.getByRole('radio', { name: /^Change / }));
    await stage();

    expect(within(screen.getByTestId('route-row-chat')).getByText('Modified')).toBeInTheDocument();
    expect(
      within(screen.getByTestId('route-row-summarize')).getByText('Modified')
    ).toBeInTheDocument();
  });

  it('repaints a sibling row when a later staging becomes the selector authority', async () => {
    const shared = model({
      role: 'summarize-role',
      modelName: 'gpt-5',
      effectiveCapabilities: ['chat', 'stream', 'thinking'],
      capabilityFacts: listedFacts(['chat', 'stream', 'thinking']),
      exposedCapabilities: ['chat', 'stream', 'thinking'],
      thinkMode: 'auto',
      routedUseCases: ['summarize'],
    });
    (ReloadGolemSettings as jest.Mock).mockResolvedValue({
      busy: false,
      projection: {
        ...readyProjection,
        routes: [
          { useCase: 'chat', role: 'chat-role' },
          { useCase: 'summarize', role: 'summarize-role' },
        ],
        models: [model(), shared],
      },
    });
    render(<GolemConfigWorkspace onClose={() => {}} />);
    await openSharedConfiguration();
    await screen.findByTestId('route-row-chat');

    // Stage chat onto the summarize selector, keeping `thinking` and Auto.
    // #284: a successful Done closes the editor itself now — no Cancel
    // needed to collapse it back to its row.
    await openRoute('chat');
    await pickModel('gpt-5');
    // [#493] summarize keeps what it shows: nothing to ask.
    expect(screen.queryByLabelText('Apply anyway')).not.toBeInTheDocument();
    await stage();
    expect(within(screen.getByTestId('route-row-chat')).getByText('auto')).toBeInTheDocument();

    // Now narrow the SAME selector from the summarize row. That staging becomes
    // the group's authority, so chat's row must follow it rather than keep
    // showing the values it was staged with.
    await openRoute('summarize');
    await userEvent.click(screen.getByLabelText('thinking'));
    await userEvent.click(screen.getByLabelText('Apply anyway'));
    await stage();

    expect(
      within(screen.getByTestId('route-row-chat')).queryByText('auto')
    ).not.toBeInTheDocument();
    expect(screen.getByText('2 staged changes')).toBeInTheDocument();
  });

  // A Done that only renames or annotates the new role replaces the staged
  // change where it stands: what a sibling staged for the same model since is
  // neither undone nor made this route's own.
  it.each(['Note', 'New role name'])(
    "keeps a sibling's staged Think when only a staged fork's %s changes",
    async (field) => {
      (ReloadGolemSettings as jest.Mock).mockResolvedValue({
        busy: false,
        projection: {
          ...readyProjection,
          routes: [
            { useCase: 'analysis', role: other.role },
            { useCase: 'chat', role: 'fast' },
            { useCase: 'summarize', role: 'fast' },
          ],
          models: [
            model({ role: 'fast', routedUseCases: ['chat', 'summarize'] }),
            model({ ...other, routedUseCases: ['analysis'], removable: false }),
          ],
        },
      });
      render(<GolemConfigWorkspace onClose={() => {}} />);
      await openSharedConfiguration();
      await screen.findByTestId('route-row-chat');

      await openRoute('chat');
      await pickModel('gpt-5');
      await stage();
      await openRoute('chat');
      await openRoute('analysis');
      const analysis = screen.getByRole('group', { name: 'Route analysis' });
      await userEvent.selectOptions(within(analysis).getByLabelText('Think mode'), 'always');
      await userEvent.click(within(analysis).getByRole('button', { name: 'Done' }));
      expect(
        within(screen.getByTestId('route-row-analysis')).getByText('always')
      ).toBeInTheDocument();

      const chat = screen.getByRole('group', { name: 'Route chat' });
      await userEvent.click(within(chat).getByRole('button', { name: 'Change…' }));
      await userEvent.type(within(chat).getByLabelText(field), 'x');
      // Done will not stage this editor's Think, so it must not warn that it will.
      expect(chat).not.toHaveTextContent('reaches them too');
      await userEvent.click(within(chat).getByRole('button', { name: 'Done' }));

      expect(within(screen.getByTestId('route-row-chat')).getByText('always')).toBeInTheDocument();
      expect(
        within(screen.getByTestId('route-row-analysis')).getByText('always')
      ).toBeInTheDocument();
      expect(screen.getByText('2 staged changes')).toBeInTheDocument();
      // The edit itself was staged.
      await openRoute('chat');
      await userEvent.click(screen.getByRole('button', { name: 'Change…' }));
      expect(screen.getByLabelText(field)).toHaveValue(field === 'Note' ? 'x' : 'chat-mx');
      // And it kept its own Think: with the sibling gone, chat is back on Default.
      await openRoute('analysis');
      await userEvent.click(
        within(screen.getByRole('group', { name: 'Route analysis' })).getByRole('button', {
          name: 'Unassign',
        })
      );
      expect(
        within(screen.getByTestId('route-row-chat')).queryByText('always')
      ).not.toBeInTheDocument();
    }
  );

  // An open editor holds only what the user changed in it. Everything else
  // follows the draft, so a Done never puts back what another route has staged
  // for the model since: not the values, and not without Pending naming them.
  describe('an editor open while another route stages the same model', () => {
    const editor = (useCase: string) =>
      within(screen.getByRole('group', { name: `Route ${useCase}` }));
    const done = async (useCase: string) =>
      await userEvent.click(editor(useCase).getByRole('button', { name: 'Done' }));
    /** The exposure checklist's chip, not the declare form's box of the same name. */
    const cap = (useCase: string, name: string) =>
      within(
        editor(useCase).getByRole('group', { name: /^(Capabilities exposed to|What) / })
      ).getByRole('checkbox', { name: new RegExp(`^${name}`) });
    const rowThink = (useCase: string, mode: string) =>
      within(screen.getByTestId(`route-row-${useCase}`)).queryByText(mode);
    const facets = (useCase: string) =>
      Array.from(
        editor(useCase).getByTestId('editor-changes').querySelectorAll('[data-facet]'),
        (li) => li.textContent
      );

    /** chat shares fast; analysis runs gpt-5, the model chat is moved to. */
    const open = async (fast: Partial<ModelProjection> = {}) => {
      (ReloadGolemSettings as jest.Mock).mockResolvedValue({
        busy: false,
        projection: {
          ...readyProjection,
          routes: [
            { useCase: 'analysis', role: other.role },
            { useCase: 'chat', role: 'fast' },
            { useCase: 'summarize', role: 'fast' },
          ],
          models: [
            model({ ...fast, role: 'fast', routedUseCases: ['chat', 'summarize'] }),
            model({ ...other, routedUseCases: ['analysis'], removable: false }),
          ],
        },
      });
      render(<GolemConfigWorkspace onClose={() => {}} />);
      await openSharedConfiguration();
      await screen.findByTestId('route-row-chat');
    };
    const stageThink = async (useCase: string, mode: string) => {
      await userEvent.selectOptions(editor(useCase).getByLabelText('Think mode'), mode);
      await done(useCase);
    };
    const chooseRole = async (useCase: string, role: string) => {
      await userEvent.click(editor(useCase).getByRole('button', { name: /^Role / }));
      await userEvent.click(
        within(screen.getByRole('listbox', { name: 'Role' })).getByRole('option', {
          name: new RegExp(`^${role} `),
        })
      );
    };
    /** The declare form's box, which declares; `cap` is the chip that exposes. */
    const declares = (useCase: string, name: string) =>
      within(
        editor(useCase).getByRole('group', { name: 'Capabilities this model supports' })
      ).getByLabelText(name);
    const declare = async (useCase: string, name = 'custom-x') => {
      const filter = editor(useCase).getByLabelText('Filter models');
      await userEvent.clear(filter);
      await userEvent.type(filter, name);
      await userEvent.click(
        editor(useCase).getByRole('option', { name: new RegExp(`Declare "${name}"`) })
      );
      await userEvent.selectOptions(editor(useCase).getByLabelText('Type'), 'dense');
    };
    const declareBoth = async () => {
      for (const useCase of ['chat', 'analysis']) {
        await openRoute(useCase);
        await declare(useCase);
      }
    };

    it("keeps the sibling's Think when a reopened editor stages a capability", async () => {
      await open();
      await openRoute('chat');
      await pickModel('gpt-5');
      await stage();
      await openRoute('chat');
      await openRoute('analysis');
      await stageThink('analysis', 'always');

      // The open editor reads as the row does, with nothing of its own to stage.
      expect(editor('chat').getByLabelText('Think mode')).toHaveValue('always');
      expect(editor('chat').queryByRole('button', { name: 'Done' })).not.toBeInTheDocument();

      await userEvent.click(cap('chat', 'tool_call'));
      expect(facets('chat')).toEqual(['Capabilities: − tool_call.']);
      await done('chat');
      expect(rowThink('chat', 'always')).toBeInTheDocument();
      expect(rowThink('analysis', 'always')).toBeInTheDocument();
    });

    it("keeps the sibling's Think when the capability was edited before it was staged", async () => {
      await open();
      await openRoute('chat');
      await pickModel('gpt-5');
      await userEvent.click(cap('chat', 'tool_call'));
      await openRoute('analysis');
      await stageThink('analysis', 'always');

      expect(cap('chat', 'tool_call')).not.toBeChecked();
      expect(editor('chat').getByLabelText('Think mode')).toHaveValue('always');
      await done('chat');
      expect(rowThink('chat', 'always')).toBeInTheDocument();
      expect(rowThink('analysis', 'always')).toBeInTheDocument();
    });

    it("keeps the sibling's capability edit when a reopened editor stages a Think", async () => {
      await open();
      await openRoute('chat');
      await pickModel('gpt-5');
      await stage();
      await openRoute('chat');
      await openRoute('analysis');
      await userEvent.click(cap('analysis', 'insert'));
      await done('analysis');

      expect(cap('chat', 'insert')).toBeChecked();
      await userEvent.selectOptions(editor('chat').getByLabelText('Think mode'), 'always');
      expect(facets('chat')).toEqual(['Think mode: Always (was Default).']);
      await done('chat');
      await openRoute('analysis');
      expect(cap('analysis', 'insert')).toBeChecked();
      expect(editor('analysis').getByLabelText('Think mode')).toHaveValue('always');
    });

    it("keeps the user's own capability and Think edits beside the sibling's", async () => {
      await open();
      await openRoute('chat');
      await pickModel('gpt-5');
      await userEvent.click(cap('chat', 'tool_call'));
      await userEvent.selectOptions(editor('chat').getByLabelText('Think mode'), 'always');
      await openRoute('analysis');
      await userEvent.click(cap('analysis', 'insert'));
      await done('analysis');
      expect(editor('chat').getByLabelText('Think mode')).toHaveValue('always');
      await done('chat');

      await openRoute('analysis');
      expect(cap('analysis', 'insert')).toBeChecked();
      expect(cap('analysis', 'tool_call')).not.toBeChecked();
      expect(editor('analysis').getByLabelText('Think mode')).toHaveValue('always');
    });

    it('clears a Think that came with the sibling when its thinking is unticked', async () => {
      await open();
      await openRoute('chat');
      await pickModel('gpt-5');
      await userEvent.click(cap('chat', 'thinking'));
      await stage();
      await openRoute('chat');
      await openRoute('analysis');
      await userEvent.click(cap('analysis', 'thinking'));
      await stageThink('analysis', 'always');

      await userEvent.click(cap('chat', 'thinking'));
      expect(facets('chat')).toEqual([
        'Capabilities: − thinking.',
        'Think mode: cleared (was Always).',
      ]);
    });

    it("reads a role chosen on the staged model by that role's own Think", async () => {
      await open();
      await openRoute('chat');
      await pickModel('gpt-5');
      await stageThink('chat', 'always');
      await openRoute('chat');
      await chooseRole('chat', other.role);
      expect(editor('chat').getByLabelText('Think mode')).toHaveValue('');
      expect(editor('chat').getByTestId('editor-changes')).toHaveTextContent(
        `chat will use ${other.role} with gpt-5 from hosted.`
      );

      // Chosen, not edited: a later change to that role's model still shows here.
      await openRoute('analysis');
      await stageThink('analysis', 'auto');
      expect(editor('chat').getByLabelText('Think mode')).toHaveValue('auto');
    });

    it("stays clean when the sibling's change acknowledges a question this one never asked", async () => {
      // Taking thinking from summarize, which has no floor on record, is asked
      // about; analysis answers for the model, chat's staged change did not.
      (ReloadGolemSettings as jest.Mock).mockResolvedValue({
        busy: false,
        projection: {
          ...readyProjection,
          routes: [
            { useCase: 'analysis', role: other.role },
            { useCase: 'chat', role: 'chat-role' },
            { useCase: 'summarize', role: 'sum-role' },
          ],
          models: [
            model(),
            model({ ...other, routedUseCases: ['analysis'], removable: false }),
            model({
              ...other,
              role: 'sum-role',
              routedUseCases: ['summarize'],
              removable: false,
            }),
          ],
        },
      });
      render(<GolemConfigWorkspace onClose={() => {}} />);
      await openSharedConfiguration();
      await screen.findByTestId('route-row-chat');
      await openRoute('chat');
      await pickModel('gpt-5');
      await stage();
      await openRoute('chat');
      await openRoute('analysis');
      await userEvent.click(cap('analysis', 'thinking'));
      await userEvent.click(editor('analysis').getByLabelText('Apply anyway'));
      await done('analysis');

      expect(cap('chat', 'thinking')).not.toBeChecked();
      expect(editor('chat').queryByRole('button', { name: 'Done' })).not.toBeInTheDocument();
    });

    it('follows the draft again once an edit is undone', async () => {
      await open();
      await openRoute('chat');
      await pickModel('gpt-5');
      await stage();
      await openRoute('chat');
      await userEvent.click(cap('chat', 'insert'));
      await userEvent.click(cap('chat', 'insert'));
      await openRoute('analysis');
      await stageThink('analysis', 'always');

      expect(editor('chat').getByLabelText('Think mode')).toHaveValue('always');
      expect(editor('chat').queryByRole('button', { name: 'Done' })).not.toBeInTheDocument();
    });

    it('drops a Think edit once the sibling takes thinking away', async () => {
      await open();
      await openRoute('chat');
      await pickModel('gpt-5');
      await stage();
      await openRoute('chat');
      await userEvent.selectOptions(editor('chat').getByLabelText('Think mode'), 'always');
      await openRoute('analysis');
      await userEvent.click(cap('analysis', 'thinking'));
      await done('analysis');

      // Nothing on screen could change the mode back, so none is staged.
      expect(cap('chat', 'thinking')).not.toBeChecked();
      expect(editor('chat').queryByLabelText('Think mode')).not.toBeInTheDocument();
      expect(editor('chat').queryByRole('button', { name: 'Done' })).not.toBeInTheDocument();
    });

    it('binds to the source role of a staged fork once that role is chosen again', async () => {
      // The fork was made from other-role, with a Think of its own.
      await open();
      await openRoute('chat');
      await chooseRole('chat', other.role);
      await stageThink('chat', 'always');
      await openRoute('chat');
      expect(editor('chat').getByLabelText('Think mode')).toHaveValue('always');
      await chooseRole('chat', 'fast');
      await chooseRole('chat', other.role);
      expect(editor('chat').getByLabelText('Think mode')).toHaveValue('');
      expect(editor('chat').getByTestId('editor-changes')).toHaveTextContent(
        `chat will use ${other.role} with gpt-5 from hosted.`
      );
    });

    it('keeps a staged fork a fork when a sibling gives its source the same values', async () => {
      // One model under two roles, so analysis's Think reaches fast as well.
      await open({ ...other, routedUseCases: [] });
      await openRoute('chat');
      await userEvent.selectOptions(editor('chat').getByLabelText('Think mode'), 'always');
      await userEvent.click(editor('chat').getByRole('button', { name: 'Change…' }));
      await userEvent.type(editor('chat').getByLabelText('Note'), 'Kept');
      await done('chat');
      await openRoute('chat');
      await openRoute('analysis');
      await stageThink('analysis', 'auto');

      const chat = editor('chat');
      expect(chat.getByLabelText('Think mode')).toHaveValue('auto');
      expect(chat.getByTestId('editor-changes')).toHaveTextContent(/^Staged/);
      expect(chat.queryByRole('button', { name: 'Done' })).not.toBeInTheDocument();
      await userEvent.click(chat.getByRole('button', { name: 'Change…' }));
      expect(chat.getByLabelText('Note')).toHaveValue('Kept');
      await userEvent.type(chat.getByLabelText('Note'), ' too');
      await done('chat');
      expect(screen.getByText('2 staged changes')).toBeInTheDocument();
      await openRoute('chat');
      expect(editor('chat').getByTestId('editor-changes')).toHaveTextContent('Note: “Kept too”.');
    });

    it('keeps a staged change to another role when a sibling gives that role the same values', async () => {
      const spare = model({ ...other, role: 'spare-role' });
      const routes = [
        { useCase: 'analysis', role: other.role },
        { useCase: 'chat', role: 'chat-role' },
      ];
      const own: RouteChange = {
        ...probeRouteChange('chat', spare),
        changeRole: 'spare-role',
        thinkMode: 'always',
      };
      renderRouting({
        routes,
        models: [model(), model({ ...other, routedUseCases: ['analysis'] }), spare],
        draft: draftWith(own, { ...probeRouteChange('analysis', other), thinkMode: 'auto' }),
      });
      await openRoute('chat');
      expect(editor('chat').getByLabelText('Think mode')).toHaveValue('auto');
      expect(editor('chat').queryByRole('button', { name: 'Done' })).not.toBeInTheDocument();
    });

    it("takes the model's staged Think with a role once its checklist is edited", async () => {
      // Binding to a role writes nothing; an edited one writes for every route.
      renderRouting({
        routes: [
          { useCase: 'analysis', role: 'an-role' },
          { useCase: 'chat', role: 'chat-role' },
        ],
        models: [
          model(),
          model({ role: 'an-role', modelName: 'gpt-4', routedUseCases: ['analysis'] }),
          other,
        ],
        draft: draftWith({ ...probeRouteChange('analysis', other), thinkMode: 'always' }),
      });
      await openRoute('chat');
      await chooseRole('chat', other.role);
      expect(editor('chat').getByLabelText('Think mode')).toHaveValue('');
      await userEvent.click(cap('chat', 'insert'));
      expect(editor('chat').getByLabelText('Think mode')).toHaveValue('always');
      expect(facets('chat')).toContain('Think mode: Always (was Default).');
      await userEvent.click(cap('chat', 'insert'));
      expect(editor('chat').getByLabelText('Think mode')).toHaveValue('');
    });

    it("takes the model's staged Think when a reopened binding is edited", async () => {
      renderRouting({
        routes: [
          { useCase: 'analysis', role: 'an-role' },
          { useCase: 'chat', role: 'chat-role' },
        ],
        models: [
          model(),
          model({ role: 'an-role', modelName: 'gpt-4', routedUseCases: ['analysis'] }),
          other,
        ],
        draft: draftWith(
          { ...probeRouteChange('chat', other), role: other.role },
          { ...probeRouteChange('analysis', other), thinkMode: 'always' }
        ),
      });
      await openRoute('chat');
      expect(editor('chat').getByLabelText('Think mode')).toHaveValue('');
      expect(editor('chat').queryByRole('button', { name: 'Done' })).not.toBeInTheDocument();
      await userEvent.click(cap('chat', 'insert'));
      expect(editor('chat').getByLabelText('Think mode')).toHaveValue('always');
      expect(facets('chat')).toContain('Think mode: Always (was Default).');
    });

    it('keeps the staged Think when the Golem picker turns a binding into a model change', async () => {
      // Slots on the applied model ask for a confirmation, which is an edit.
      const agent = model({ role: 'agent-role', routedUseCases: ['agent'], hasSlots: true });
      const base = {
        routes: [
          { useCase: 'agent', role: 'agent-role' },
          { useCase: 'analysis', role: 'an-role' },
        ],
        models: [
          agent,
          model({ role: 'an-role', modelName: 'gpt-4', routedUseCases: ['analysis'] }),
          other,
        ],
      };
      const draft = draftWith(
        { ...probeRouteChange('agent', other), role: other.role },
        { ...probeRouteChange('analysis', other), thinkMode: 'always' }
      );
      const onStage = jest.fn();
      render(
        <RouteEditor
          id="picker"
          rowKey="picker"
          useCase="agent"
          role="agent-role"
          current={agent}
          providers={[providerRow()]}
          models={base.models}
          base={base}
          draft={draft}
          staged={projectDraft(base, draft).changes[0]}
          onStage={onStage}
          onStaged={jest.fn()}
          onClose={jest.fn()}
          onUnstagedChange={jest.fn()}
          golem={{ applies: false, onNotListed: jest.fn() }}
        />
      );
      await userEvent.click(screen.getByLabelText('Remove them and continue'));
      await stage();
      expect(onStage.mock.calls[0][0][0]).toMatchObject({ useCase: 'agent', thinkMode: 'always' });
    });

    it("keeps the sibling's stated list on a declaration of the same model", async () => {
      // chat states a list that happens to be what the type derives. Staged
      // without it, this route would withdraw it and Apply keep the old one;
      // with it, the join meets the list chat's role still holds.
      const derived: CapabilityName[] = ['chat', 'generate', 'stream'];
      const wide: CapabilityName[] = [...derived, 'tool_call'];
      const chatModel = model({
        capabilityOverride: wide,
        exposedCapabilities: wide,
        effectiveCapabilities: wide,
        capabilityFacts: listedFacts(wide),
      });
      const { onStage } = renderRouting({
        routes: [
          { useCase: 'analysis', role: other.role },
          { useCase: 'chat', role: 'chat-role' },
        ],
        models: [chatModel, model({ ...other, routedUseCases: ['analysis'] })],
        draft: draftWith({
          ...probeRouteChange('chat', chatModel),
          exposedCaps: derived,
          assertCapabilities: derived,
        }),
      });
      await openRoute('analysis');
      await declare('analysis', 'gpt-5-min');
      await userEvent.type(editor('analysis').getByLabelText('Model name'), 'i');
      await userEvent.tab();
      expect(cap('analysis', 'tool_call')).not.toBeChecked();
      expect(cap('analysis', 'generate')).toBeChecked();
      await done('analysis');
      expect(onStage).not.toHaveBeenCalled();
      expect(screen.getByRole('alert')).toHaveTextContent(
        /^chat already exposes chat, generate, stream, tool_call on this model/
      );
    });

    it.each([
      ['another model', async () => await pickModel('gpt-5')],
      ['another role', async () => await chooseRole('chat', other.role)],
      ['the same role again', async () => await chooseRole('chat', 'fast')],
      ['a declared model', async () => await declare('chat')],
    ])('leaves a chosen Think behind when %s is chosen', async (_name, choose) => {
      await open({ ...other, modelName: 'gpt-5-think', routedUseCases: [] });
      await openRoute('chat');
      await userEvent.selectOptions(editor('chat').getByLabelText('Think mode'), 'always');
      await choose();
      if (!(cap('chat', 'thinking') as HTMLInputElement).checked)
        await userEvent.click(cap('chat', 'thinking'));
      expect(editor('chat').getByLabelText('Think mode')).toHaveValue('');
    });

    it('keeps the Think on screen when a staged declaration is renamed', async () => {
      await open();
      await declareBoth();
      await userEvent.click(cap('chat', 'thinking'));
      await stageThink('chat', 'always');
      await openRoute('chat');
      await userEvent.type(editor('chat').getByLabelText('Model name'), '-2');
      await userEvent.tab();
      expect(editor('chat').getByLabelText('Think mode')).toHaveValue('always');
    });

    it("judges a reopened declaration's own list against its type again", async () => {
      const derived: CapabilityName[] = ['chat', 'generate', 'stream'];
      const { onStage } = renderRouting({
        draft: draftWith({
          kind: 'route',
          useCase: 'chat',
          modelFacts: { provider: 'hosted', model: 'handmade', type: 'embedding' },
          capabilityFacts: { caps: derived, knownCaps: [...CAPABILITY_NAMES] },
          exposedCaps: derived,
          assertCapabilities: derived,
          thinkMode: '',
          confirmUnknown: false,
        }),
      });
      await openRoute('chat');
      await userEvent.selectOptions(editor('chat').getByLabelText('Type'), 'dense');
      await done('chat');
      expect(onStage.mock.calls[0][0][0]).toMatchObject({ exposedCaps: derived });
      expect(onStage.mock.calls[0][0][0].assertCapabilities).toBeUndefined();
    });

    it.each(['insert', 'thinking'])(
      'keeps a chosen Think when %s is toggled twice',
      async (name) => {
        renderRouting({
          routes: [
            { useCase: 'analysis', role: 'an-role' },
            { useCase: 'chat', role: 'chat-role' },
          ],
          models: [
            model(),
            model({ role: 'an-role', modelName: 'gpt-4', routedUseCases: ['analysis'] }),
            other,
          ],
          draft: draftWith({ ...probeRouteChange('analysis', other), thinkMode: 'always' }),
        });
        await openRoute('chat');
        await chooseRole('chat', other.role);
        await userEvent.selectOptions(editor('chat').getByLabelText('Think mode'), 'always');
        await userEvent.click(cap('chat', name));
        await userEvent.click(cap('chat', name));
        expect(editor('chat').getByLabelText('Think mode')).toHaveValue('always');
      }
    );

    it('keeps a chosen Think after a sibling stages the same one and then another', async () => {
      await open();
      await openRoute('chat');
      await pickModel('gpt-5');
      await userEvent.selectOptions(editor('chat').getByLabelText('Think mode'), 'always');
      await openRoute('analysis');
      await stageThink('analysis', 'always');
      await openRoute('analysis');
      await stageThink('analysis', 'auto');
      expect(editor('chat').getByLabelText('Think mode')).toHaveValue('always');

      // Set back to what the draft holds, it is no edit and follows again.
      await userEvent.selectOptions(editor('chat').getByLabelText('Think mode'), 'auto');
      await openRoute('analysis');
      await stageThink('analysis', 'none');
      expect(editor('chat').getByLabelText('Think mode')).toHaveValue('none');
    });

    it("reads a role chosen over a narrowed fork by the role's own capabilities", async () => {
      await open();
      await openRoute('chat');
      await pickModel('gpt-5');
      await userEvent.click(cap('chat', 'tool_call'));
      await stage();
      await openRoute('chat');
      expect(cap('chat', 'tool_call')).not.toBeChecked();
      await chooseRole('chat', other.role);
      expect(cap('chat', 'tool_call')).toBeChecked();
      expect(editor('chat').getByTestId('editor-changes')).toHaveTextContent(
        `chat will use ${other.role} with gpt-5 from hosted.`
      );
    });

    it('keeps an edit through a renamed declaration', async () => {
      await open();
      await declareBoth();
      await userEvent.click(cap('analysis', 'insert'));
      const name = editor('analysis').getByLabelText('Model name');
      await userEvent.clear(name);
      await userEvent.type(name, 'custom-y');
      await userEvent.tab();
      await declare('chat', 'custom-y');
      await userEvent.click(cap('chat', 'thinking'));
      await done('chat');
      expect(cap('analysis', 'insert')).toBeChecked();
      expect(cap('analysis', 'thinking')).toBeChecked();
    });

    it("returns to the applied role's own values when that role is chosen over its fork", async () => {
      await open({ ...other, routedUseCases: [] });
      await openRoute('chat');
      await stageThink('chat', 'always');
      await openRoute('chat');
      await chooseRole('chat', 'fast');
      expect(editor('chat').getByLabelText('Think mode')).toHaveValue('');
      await done('chat');
      expect(screen.queryByText(/staged change/)).not.toBeInTheDocument();
    });

    it("gives a staged fork up when the user sets its source role's own values", async () => {
      await open({ ...other, routedUseCases: [] });
      await openRoute('chat');
      await stageThink('chat', 'always');
      await openRoute('chat');
      expect(editor('chat').getByTestId('editor-changes')).toHaveTextContent('gets its own role');
      await userEvent.selectOptions(editor('chat').getByLabelText('Think mode'), '');
      expect(editor('chat').getByTestId('editor-changes')).not.toHaveTextContent(
        'gets its own role'
      );
      await done('chat');
      expect(screen.queryByText(/staged change/)).not.toBeInTheDocument();
    });

    it("opens a role assigned to the route on that role's own values, not the staged ones", async () => {
      // chat's private fork and spare-role run one model; only the fork is Always.
      renderRouting({
        routes: [
          { useCase: 'chat', role: 'fast' },
          { useCase: 'summarize', role: 'fast' },
        ],
        models: [model({ role: 'fast', routedUseCases: ['chat', 'summarize'] }), other],
        draft: draftWith({
          ...probeRouteChange('chat', other),
          thinkMode: 'always',
          forkFrom: 'fast',
          newRole: 'chat-m',
        }),
      });
      await userEvent.click(
        screen.getByRole('button', { name: `Assign… model gpt-5, role ${other.role}` })
      );
      await userEvent.click(
        within(screen.getByRole('listbox', { name: 'Assign gpt-5 to' })).getByRole('option', {
          name: 'chat',
        })
      );
      expect(editor('chat').getByLabelText('Think mode')).toHaveValue('');
    });

    it('follows a sibling onto a model both declared by hand', async () => {
      await open();
      await declareBoth();
      await userEvent.click(cap('chat', 'thinking'));
      await stageThink('chat', 'always');

      // One more declared capability keeps the Think chat staged for the model.
      expect(cap('analysis', 'thinking')).toBeChecked();
      await userEvent.click(declares('analysis', 'insert'));
      await done('analysis');
      expect(rowThink('chat', 'always')).toBeInTheDocument();

      // Reopened, a declaration still follows what the other route stages.
      await openRoute('chat');
      await openRoute('analysis');
      await userEvent.click(cap('analysis', 'tool_call'));
      await done('analysis');
      for (const name of ['thinking', 'insert', 'tool_call'])
        expect(cap('chat', name)).toBeChecked();
      expect(editor('chat').queryByRole('button', { name: 'Done' })).not.toBeInTheDocument();
    });

    it('starts from what is staged when the same name is declared again', async () => {
      await open();
      await declareBoth();
      await userEvent.click(cap('chat', 'thinking'));
      await stageThink('chat', 'always');
      await declare('analysis');
      expect(cap('analysis', 'thinking')).toBeChecked();
      await done('analysis');
      expect(rowThink('chat', 'always')).toBeInTheDocument();
    });

    it("keeps apart what each route declares without exposing, the user's and the sibling's", async () => {
      await open();
      await declareBoth();
      await userEvent.click(cap('chat', 'thinking'));
      await done('chat');
      await done('analysis');
      await openRoute('chat');
      await openRoute('analysis');

      // Ticked and unticked: insert stays declared by analysis, exposed by neither.
      await userEvent.click(cap('analysis', 'insert'));
      await userEvent.click(cap('analysis', 'insert'));
      await done('analysis');
      expect(declares('chat', 'insert')).toBeChecked();
      expect(editor('chat').queryByRole('button', { name: 'Done' })).not.toBeInTheDocument();

      // chat's own declaration survives what analysis stages next.
      await userEvent.click(cap('chat', 'tool_call'));
      await userEvent.click(cap('chat', 'tool_call'));
      expect(facets('chat')).toEqual(['Declares: + tool_call.']);
      await openRoute('analysis');
      await stageThink('analysis', 'always');
      expect(facets('chat')).toEqual(['Declares: + tool_call.']);
      expect(editor('chat').getByLabelText('Think mode')).toHaveValue('always');
    });

    it('keeps a capability declared while the user exposes it, though the sibling drops it', async () => {
      await open();
      await declareBoth();
      // Declared, not exposed; analysis, still open, declares it with chat.
      await userEvent.click(cap('chat', 'insert'));
      await userEvent.click(cap('chat', 'insert'));
      await done('chat');
      expect(declares('analysis', 'insert')).toBeChecked();
      await openRoute('chat');
      await userEvent.click(cap('chat', 'insert'));
      await userEvent.click(declares('analysis', 'insert'));
      await done('analysis');

      expect(cap('chat', 'insert')).toBeChecked();
      expect(declares('chat', 'insert')).toBeChecked();
    });

    it('keeps an edit made after switching to another declared model', async () => {
      await open();
      await declareBoth();
      await userEvent.click(cap('analysis', 'insert'));
      await done('analysis');
      await openRoute('analysis');
      // insert came with custom-x; on custom-y it is the user's own tick.
      await declare('analysis', 'custom-y');
      expect(cap('analysis', 'insert')).not.toBeChecked();
      await userEvent.click(cap('analysis', 'insert'));
      await declare('chat', 'custom-y');
      await userEvent.click(cap('chat', 'thinking'));
      await done('chat');
      expect(cap('analysis', 'insert')).toBeChecked();
      expect(declares('analysis', 'insert')).toBeChecked();
      expect(cap('analysis', 'thinking')).toBeChecked();
    });

    it('never exposes what the user stopped declaring', async () => {
      await open();
      await declareBoth();
      await userEvent.click(cap('chat', 'insert'));
      await userEvent.click(cap('chat', 'insert'));
      await done('chat');
      await done('analysis');
      await openRoute('chat');
      await userEvent.click(declares('chat', 'insert'));
      await openRoute('analysis');
      await userEvent.click(cap('analysis', 'insert'));
      await done('analysis');
      expect(declares('chat', 'insert')).not.toBeChecked();
      expect(cap('chat', 'insert')).not.toBeChecked();
    });

    it('declares one more capability without exposing one that is declared but hidden', async () => {
      await open();
      await declareBoth();
      await userEvent.click(cap('chat', 'insert'));
      await userEvent.click(cap('chat', 'insert'));
      await done('chat');
      await openRoute('chat');
      await userEvent.click(declares('chat', 'tool_call'));
      expect(cap('chat', 'tool_call')).toBeChecked();
      expect(cap('chat', 'insert')).not.toBeChecked();
      expect(facets('chat')).toEqual(['Declares: + tool_call.', 'Capabilities: + tool_call.']);
    });

    it('keeps a chosen Think while another capability is declared, and clears it with thinking', async () => {
      await open();
      await declareBoth();
      await userEvent.click(cap('chat', 'thinking'));
      await stageThink('chat', 'always');
      await openRoute('chat');
      await userEvent.selectOptions(editor('chat').getByLabelText('Think mode'), 'auto');
      await userEvent.click(declares('chat', 'insert'));
      expect(editor('chat').getByLabelText('Think mode')).toHaveValue('auto');

      await userEvent.click(declares('chat', 'thinking'));
      expect(editor('chat').queryByLabelText('Think mode')).not.toBeInTheDocument();
      expect(facets('chat')).toContain('Think mode: Default (was Always).');
      await done('chat');
      expect(rowThink('chat', 'always')).not.toBeInTheDocument();
    });

    it("follows a sibling's staged Think after declaring a non-thinking capability first", async () => {
      await open();
      await declareBoth();
      await userEvent.click(declares('analysis', 'insert'));
      await userEvent.click(cap('chat', 'thinking'));
      await stageThink('chat', 'always');

      expect(editor('analysis').getByLabelText('Think mode')).toHaveValue('always');
      await done('analysis');
      expect(rowThink('chat', 'always')).toBeInTheDocument();
      expect(rowThink('analysis', 'always')).toBeInTheDocument();
    });

    it("follows a sibling's staged Think after withdrawing an unconfigured thinking declaration", async () => {
      await open();
      await declareBoth();
      await userEvent.click(declares('analysis', 'thinking'));
      await userEvent.click(declares('analysis', 'thinking'));
      await userEvent.click(cap('chat', 'thinking'));
      await stageThink('chat', 'always');

      expect(cap('analysis', 'thinking')).toBeChecked();
      expect(editor('analysis').getByLabelText('Think mode')).toHaveValue('always');
    });

    it("reads a role chosen after switching away from a narrowed fork by the role's own capabilities", async () => {
      await open();
      await openRoute('chat');
      await pickModel('gpt-5');
      await userEvent.click(cap('chat', 'tool_call'));
      await stage();
      await openRoute('chat');
      await chooseRole('chat', 'fast');
      await chooseRole('chat', other.role);

      expect(cap('chat', 'tool_call')).toBeChecked();
      expect(editor('chat').getByTestId('editor-changes')).toHaveTextContent(
        `chat will use ${other.role} with gpt-5 from hosted.`
      );
    });

    it("keeps a sibling's stated list when a reopened second declaration stages an edit", async () => {
      const derived: CapabilityName[] = ['chat', 'generate', 'stream'];
      const chatDeclared: RouteChange = {
        kind: 'route',
        useCase: 'chat',
        modelFacts: { provider: 'hosted', model: 'handmade', type: 'dense' },
        capabilityFacts: { caps: derived, knownCaps: [...CAPABILITY_NAMES] },
        exposedCaps: derived,
        assertCapabilities: derived,
        thinkMode: '',
        confirmUnknown: false,
      };
      const analysisDeclared: RouteChange = {
        ...chatDeclared,
        useCase: 'analysis',
      };
      const { onStage } = renderRouting({
        routes: [
          { useCase: 'analysis', role: other.role },
          { useCase: 'chat', role: 'chat-role' },
        ],
        models: [model(), model({ ...other, routedUseCases: ['analysis'] })],
        draft: draftWith(chatDeclared, analysisDeclared),
      });
      await openRoute('analysis');
      await userEvent.type(editor('analysis').getByLabelText('Context window'), '32768');
      await done('analysis');

      expect(onStage.mock.calls[0][0][0]).toMatchObject({
        useCase: 'analysis',
        assertCapabilities: derived,
      });
    });
  });

  it('keeps a route diagnostic on its row and the rest on the page', async () => {
    (ReloadGolemSettings as jest.Mock).mockResolvedValue({
      busy: false,
      projection: {
        ...readyProjection,
        diagnostics: [
          {
            code: 'eligibility_unknown',
            subjectKind: 'use_case',
            subjectName: 'chat',
            blocking: false,
          },
          {
            code: 'eligibility_unknown',
            subjectKind: 'use_case',
            subjectName: 'ghost',
            blocking: false,
          },
        ],
      },
    });
    render(<GolemConfigWorkspace onClose={() => {}} />);
    await openSharedConfiguration();
    const row = await screen.findByTestId('route-row-chat');

    // [C6] The row-owned diagnostic is a sibling `detailRow` in the row's rowgroup.
    expect(
      within(row.parentElement!).getByText('Model eligibility is still unverified.')
    ).toBeInTheDocument();
    const page = screen.getByRole('list', { name: 'Configuration diagnostics' });
    expect(within(page).getAllByRole('listitem')).toHaveLength(1);
    expect(within(page).getByText('use case ghost')).toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// Wave 4c: the picker's floor is every use case a card would govern.
// ---------------------------------------------------------------------------

describe('RouteEditor union floor (wave 4c)', () => {
  const agentModel = model({
    role: 'agent-role',
    modelName: 'gpt-5',
    effectiveCapabilities: ['chat', 'stream', 'tool_call'],
    capabilityFacts: listedFacts(['chat', 'stream', 'tool_call']),
    exposedCapabilities: ['chat', 'stream', 'tool_call'],
    routedUseCases: ['agent'],
  });
  const grid = () => within(screen.getByRole('listbox', { name: /Models/ }));
  const names = () =>
    grid()
      .getAllByRole('option')
      .map((card) => within(card).getByText(/gpt/).textContent);
  const cardNamed = (name: string) => {
    const card = grid()
      .getAllByRole('option')
      .find((option) => within(option).queryByText(name) !== null);
    if (card === undefined) throw new Error(`no card named ${name}`);
    return card;
  };

  it('offers the current model with no notice, and names the chain when a removal breaks a sibling', async () => {
    // [#311] chat-role reaches agent through a fallback chain. KEEPING
    // gpt-5-mini stages nothing, so nothing is gated: the editor opens with no
    // refusal, the card is eligible, and picking it back leaves nothing to
    // stage. A real removal is an override of the whole selector and agent's
    // floor governs it — refused naming agent and the chain that reaches it.
    const { onStage } = renderRouting({
      routes: [
        { useCase: 'chat', role: 'chat-role' },
        { useCase: 'agent', role: 'agent-role' },
      ],
      models: [
        model({
          effectiveCapabilities: ['chat', 'stream', 'tool_call'],
          capabilityFacts: listedFacts(['chat', 'stream', 'tool_call']),
          exposedCapabilities: ['chat', 'stream', 'tool_call'],
          capabilityOverride: ['chat', 'stream', 'tool_call'],
          routedUseCases: ['agent', 'chat'],
        }),
        { ...agentModel, fallbacks: ['chat-role'] },
      ],
    });
    await openRoute('chat');
    expect(screen.queryByText(/does not declare|takes it from/)).not.toBeInTheDocument();
    expect(screen.getByRole('alert')).toBeEmptyDOMElement();
    expect(screen.getByText('Can serve chat')).toBeInTheDocument();
    expect(names().sort()).toEqual(['gpt-5', 'gpt-5-mini']);
    expect(screen.queryByRole('button', { name: /\d+ cannot serve/ })).not.toBeInTheDocument();

    // Another card, then the assigned one again: nothing to stage.
    await pickModel('gpt-5');
    expect(screen.getByRole('button', { name: 'Done' })).toBeInTheDocument();
    await pickModel('gpt-5-mini');
    expect(screen.queryByRole('button', { name: 'Done' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument();
    expect(onStage).not.toHaveBeenCalled();

    // A real removal: tool_call is declared and exposed, and agent needs it.
    await userEvent.click(screen.getByLabelText(/^tool_call/));
    const notice = screen.getByText(/takes it from/);
    expect(notice).toHaveTextContent(
      'Unticking tool_call takes it from every route on gpt-5-mini: agent (via agent-role → chat-role) needs tool_call.'
    );
    expect(notice.closest('[data-tone]')).toHaveAttribute('data-tone', 'blocking');
    await stage();
    expect(onStage).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent(
      'This model does not meet every affected use-case requirement. agent (via agent-role → chat-role) needs tool_call.'
    );
  });

  it('says on the failing row what a refused override removes and how the row reaches it', async () => {
    // [#338] The backend refuses on the use case whose floor fails. Its row
    // carries the fixed sentence plus the clause the editor's own pre-check
    // uses, from the staged group that reaches the row — one code path.
    const narrowed: RouteChange = {
      kind: 'route',
      useCase: 'chat',
      modelFacts: { provider: 'hosted', model: 'gpt-5-mini', type: 'dense' },
      capabilityFacts: { caps: ['chat', 'stream', 'tool_call'], knownCaps: [...CAPABILITY_NAMES] },
      exposedCaps: ['chat', 'stream'],
      // [#459] The user narrowed the checklist: an assertion.
      assertCapabilities: ['chat', 'stream'],
      thinkMode: '',
      confirmUnknown: false,
    };
    renderRouting({
      routes: [
        { useCase: 'chat', role: 'chat-role' },
        { useCase: 'agent', role: 'agent-role' },
      ],
      models: [
        model({
          effectiveCapabilities: ['chat', 'stream', 'tool_call'],
          capabilityFacts: listedFacts(['chat', 'stream', 'tool_call']),
          exposedCapabilities: ['chat', 'stream', 'tool_call'],
          capabilityOverride: ['chat', 'stream', 'tool_call'],
          routedUseCases: ['agent', 'chat'],
        }),
        { ...agentModel, fallbacks: ['chat-role'] },
      ],
      draft: draftWith(narrowed),
      diagnostics: [
        {
          code: 'eligibility_ineligible',
          subjectKind: 'use_case',
          subjectName: 'agent',
          blocking: true,
        },
      ],
    });
    const row = routeCells('agent');
    expect(within(row.parentElement!).getByText(/does not meet/)).toHaveTextContent(
      'This model does not meet every affected use-case requirement. agent (via agent-role → chat-role) needs tool_call.'
    );
  });

  it('never stages an acknowledgement alone on a route that keeps its model', async () => {
    // [#311] completion is floorless, so its editor carries the "Apply anyway"
    // acknowledgement. Ticking it with nothing else changed must not make a
    // change to stage: an override staged that way would go through
    // SetRoleOverrides and be gated on agent, which reaches the model through
    // its chain. With nothing to apply there is no question to answer.
    const { onStage } = renderRouting({
      routes: [
        { useCase: 'agent', role: 'agent-role' },
        { useCase: 'completion', role: 'pro-role' },
      ],
      models: [
        { ...agentModel, fallbacks: ['pro-role'] },
        model({ role: 'pro-role', modelName: 'deepseek', routedUseCases: ['agent', 'completion'] }),
      ],
    });
    await openRoute('completion');
    expect(screen.queryByRole('checkbox', { name: 'Apply anyway' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Done' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument();
    // The first real change that can narrow completion — [#350] moving it to
    // another model — brings the question (and the gate) back.
    await pickModel('gpt-5');
    expect(screen.getByRole('checkbox', { name: 'Apply anyway' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Done' })).toBeInTheDocument();
    expect(onStage).not.toHaveBeenCalled();
    // Acknowledging, then undoing the only change: nothing to stage again,
    // and the acknowledgement does not survive as a change of its own.
    await userEvent.click(screen.getByRole('checkbox', { name: 'Apply anyway' }));
    await pickModel('deepseek');
    expect(screen.queryByRole('checkbox', { name: 'Apply anyway' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Done' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument();
    expect(onStage).not.toHaveBeenCalled();
  });

  it('stages a real selector edit that happens to match the applied exposure', async () => {
    // summarize already stages +thinking on gpt-5-mini, which chat shares.
    // Opening chat seeds that staged exposure; unticking thinking returns to
    // the APPLIED set, but the selector would still hold thinking through
    // summarize's change — so this is an edit to stage (and it becomes the
    // group's authority), never a "kept" no-op that drops nothing.
    const summarizeAdds: RouteChange = {
      kind: 'route',
      useCase: 'summarize',
      modelFacts: { provider: 'hosted', model: 'gpt-5-mini', type: 'dense' },
      capabilityFacts: { caps: ['chat', 'stream'], knownCaps: [...CAPABILITY_NAMES] },
      exposedCaps: ['chat', 'stream', 'thinking'],
      assertCapabilities: ['chat', 'stream', 'thinking'],
      thinkMode: 'auto',
      confirmUnknown: true,
    };
    const { onStage } = renderRouting({
      routes: [
        { useCase: 'chat', role: 'chat-role' },
        { useCase: 'summarize', role: 'chat-role' },
      ],
      models: [model({ routedUseCases: ['chat', 'summarize'] })],
      draft: draftWith(summarizeAdds),
    });
    await openRoute('chat');
    expect(screen.getByLabelText(/^thinking/)).toBeChecked();
    await userEvent.click(screen.getByLabelText(/^thinking/));
    // [#493] The group then gives summarize what it has today: nothing to ask.
    expect(screen.queryByRole('checkbox', { name: 'Apply anyway' })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('radio', { name: /^Change / }));
    await stage();
    expect(onStage).toHaveBeenCalledTimes(1);
    const [staged, dropped] = onStage.mock.calls[0];
    expect(dropped).toEqual([]);
    expect(staged[0].useCase).toBe('chat');
    expect(staged[0].exposedCaps).toEqual(['chat', 'stream']);
  });

  it('explains a refusal on a row the staged group gates without changing what it shows', async () => {
    // summarize joins gpt-5-mini, an owned selector, with exactly the owner's
    // exposure: nothing displayed changes anywhere, yet the explicit list is
    // sent and agent — reaching gpt-5-mini through its chain — is gated and
    // fails. The row's explanation follows the gate, not the displayed change.
    const join: RouteChange = {
      kind: 'route',
      useCase: 'summarize',
      modelFacts: { provider: 'hosted', model: 'gpt-5-mini', type: 'dense' },
      capabilityFacts: { caps: ['chat', 'stream'], knownCaps: [...CAPABILITY_NAMES] },
      exposedCaps: ['chat', 'stream'],
      // [#459] The join asserts its list, so Apply writes it on the selector.
      assertCapabilities: ['chat', 'stream'],
      thinkMode: '',
      confirmUnknown: true,
    };
    renderRouting({
      routes: [
        { useCase: 'chat', role: 'chat-role' },
        { useCase: 'agent', role: 'agent-role' },
        { useCase: 'summarize', role: 'sum-role' },
      ],
      models: [
        model({ capabilityOverride: ['chat', 'stream'], routedUseCases: ['agent', 'chat'] }),
        { ...agentModel, fallbacks: ['chat-role'] },
        model({ role: 'sum-role', modelName: 'gpt-5-sum', routedUseCases: ['summarize'] }),
      ],
      draft: draftWith(join),
      diagnostics: [
        {
          code: 'eligibility_ineligible',
          subjectKind: 'use_case',
          subjectName: 'agent',
          blocking: true,
        },
      ],
    });
    const row = routeCells('agent');
    expect(within(row.parentElement!).getByText(/does not meet/)).toHaveTextContent(
      'This model does not meet every affected use-case requirement. agent (via agent-role → chat-role) needs tool_call.'
    );
  });

  it('explains a refusal only from the groups that gate the row', async () => {
    // As above, plus planning joining an empty selector with the derived
    // set: that group misses agent's floor too, but gates only itself, so
    // agent's row carries no clause from it.
    const join: RouteChange = {
      kind: 'route',
      useCase: 'summarize',
      modelFacts: { provider: 'hosted', model: 'gpt-5-mini', type: 'dense' },
      capabilityFacts: { caps: ['chat', 'stream'], knownCaps: [...CAPABILITY_NAMES] },
      exposedCaps: ['chat', 'stream'],
      // [#459] The join asserts its list, so Apply writes it on the selector.
      assertCapabilities: ['chat', 'stream'],
      thinkMode: '',
      confirmUnknown: true,
    };
    const aside: RouteChange = {
      kind: 'route',
      useCase: 'planning',
      modelFacts: { provider: 'hosted', model: 'spare-model', type: 'dense' },
      capabilityFacts: { caps: ['chat', 'generate', 'stream'], knownCaps: [...CAPABILITY_NAMES] },
      exposedCaps: ['chat', 'generate', 'stream'],
      thinkMode: '',
      confirmUnknown: true,
    };
    renderRouting({
      routes: [
        { useCase: 'chat', role: 'chat-role' },
        { useCase: 'agent', role: 'agent-role' },
        { useCase: 'summarize', role: 'sum-role' },
        { useCase: 'planning', role: 'plan-role' },
      ],
      models: [
        model({ capabilityOverride: ['chat', 'stream'], routedUseCases: ['agent', 'chat'] }),
        { ...agentModel, fallbacks: ['chat-role'] },
        model({ role: 'sum-role', modelName: 'gpt-5-sum', routedUseCases: ['summarize'] }),
        model({ role: 'plan-role', modelName: 'plan-model', routedUseCases: ['planning'] }),
      ],
      draft: draftWith(join, aside),
      diagnostics: [
        {
          code: 'eligibility_ineligible',
          subjectKind: 'use_case',
          subjectName: 'agent',
          blocking: true,
        },
      ],
    });
    const row = routeCells('agent');
    expect(within(row.parentElement!).getByText(/does not meet/).textContent).toBe(
      'This model does not meet every affected use-case requirement. agent (via agent-role → chat-role) needs tool_call.'
    );
  });

  it('explains a refusal on a row from the staged group that fails, not the one that edits it', async () => {
    // agent is retargeted (an edited group that meets its floor) while chat's
    // override removes tool_call from gpt-5-mini, which agent-role still falls
    // back to. The refusal on agent's row must read the failing group.
    const agentAway: RouteChange = {
      kind: 'route',
      useCase: 'agent',
      modelFacts: { provider: 'hosted', model: 'claude', type: 'dense' },
      capabilityFacts: { caps: ['chat', 'stream', 'tool_call'], knownCaps: [...CAPABILITY_NAMES] },
      exposedCaps: ['chat', 'stream', 'tool_call'],
      thinkMode: '',
      confirmUnknown: false,
    };
    const narrowed: RouteChange = {
      kind: 'route',
      useCase: 'chat',
      modelFacts: { provider: 'hosted', model: 'gpt-5-mini', type: 'dense' },
      capabilityFacts: { caps: ['chat', 'stream', 'tool_call'], knownCaps: [...CAPABILITY_NAMES] },
      exposedCaps: ['chat', 'stream'],
      // [#459] The user narrowed the checklist: an assertion.
      assertCapabilities: ['chat', 'stream'],
      thinkMode: '',
      confirmUnknown: false,
    };
    renderRouting({
      routes: [
        { useCase: 'chat', role: 'chat-role' },
        { useCase: 'agent', role: 'agent-role' },
      ],
      models: [
        model({
          effectiveCapabilities: ['chat', 'stream', 'tool_call'],
          capabilityFacts: listedFacts(['chat', 'stream', 'tool_call']),
          exposedCapabilities: ['chat', 'stream', 'tool_call'],
          capabilityOverride: ['chat', 'stream', 'tool_call'],
          routedUseCases: ['agent', 'chat'],
        }),
        { ...agentModel, fallbacks: ['chat-role'] },
      ],
      draft: draftWith(agentAway, narrowed),
      diagnostics: [
        {
          code: 'eligibility_ineligible',
          subjectKind: 'use_case',
          subjectName: 'agent',
          blocking: true,
        },
      ],
    });
    const row = routeCells('agent');
    expect(within(row.parentElement!).getByText(/does not meet/)).toHaveTextContent(
      'This model does not meet every affected use-case requirement. agent (via agent-role → chat-role) needs tool_call.'
    );
  });

  it.each([
    ['holding no list', undefined],
    [
      'holding the derived list an earlier Firn wrote',
      ['chat', 'generate', 'stream'] as CapabilityName[],
    ],
  ])(
    'offers a model a chain sibling reaches when the exposure is what its type derives (%s)',
    async (_, writtenList) => {
      // [#311] Keith's reproduction: analysis runs on pro-role; agent reaches
      // pro-role through coder-role and, behind it, mimo-role. Moving analysis
      // onto mimo-model exposing exactly the derived set asserts no override, so
      // the backend gates the new role alone: the card is offered and Done
      // stages it. [#493] analysis has a floor, which the derived set meets:
      // nothing to acknowledge.
      const derived: CapabilityName[] = ['chat', 'generate', 'stream'];
      const deriving = (over: Partial<ModelProjection>): ModelProjection =>
        model({
          effectiveCapabilities: derived,
          capabilityFacts: listedFacts(derived),
          exposedCapabilities: derived,
          ...over,
        });
      const { onStage } = renderRouting({
        routes: [
          { useCase: 'agent', role: 'agent-role' },
          { useCase: 'analysis', role: 'pro-role' },
        ],
        models: [
          { ...agentModel, fallbacks: ['coder-role'] },
          model({
            role: 'coder-role',
            modelName: 'coder-model',
            effectiveCapabilities: ['chat', 'stream', 'tool_call'],
            capabilityFacts: listedFacts(['chat', 'stream', 'tool_call']),
            exposedCapabilities: ['chat', 'stream', 'tool_call'],
            routedUseCases: ['agent'],
            fallbacks: ['pro-role'],
          }),
          deriving({
            role: 'pro-role',
            modelName: 'deepseek',
            routedUseCases: ['agent', 'analysis'],
            fallbacks: ['mimo-role'],
          }),
          deriving({
            role: 'mimo-role',
            modelName: 'mimo',
            type: 'moe',
            routedUseCases: ['agent'],
            capabilityOverride: writtenList,
          }),
        ],
      });
      await openRoute('analysis');
      expect(screen.queryByRole('button', { name: /\d+ cannot serve/ })).not.toBeInTheDocument();
      await pickModel('mimo');
      expect(screen.queryByText(/does not declare|takes it from/)).not.toBeInTheDocument();
      expect(screen.queryByRole('checkbox', { name: 'Apply anyway' })).not.toBeInTheDocument();
      await stage();
      expect(onStage).toHaveBeenCalledTimes(1);
      expect(onStage.mock.calls[0][0][0].exposedCaps).toEqual(derived);
    }
  );

  it('[#459] offers a card whose selector siblings fall short: picking it asserts nothing', async () => {
    // Picking gpt-5-mid for chat writes no list there, so agent (on the same
    // model, short of tool_call) is not this change's to gate.
    const mid = model({ role: 'agent-role', modelName: 'gpt-5-mid', routedUseCases: ['agent'] });
    renderRouting({
      routes: [
        { useCase: 'chat', role: 'chat-role' },
        { useCase: 'agent', role: 'agent-role' },
      ],
      models: [model(), mid, other],
    });
    await openRoute('chat');
    expect(screen.getByText('Can serve chat')).toBeInTheDocument();
    expect(names().sort()).toEqual(['gpt-5', 'gpt-5-mid', 'gpt-5-mini']);
    expect(screen.queryByRole('button', { name: /\d+ cannot serve/ })).not.toBeInTheDocument();
  });
  it('names no chain for the edited use case itself when it would move onto its fallback model', async () => {
    // [#311] agent runs on front-role and falls back to pro-role on deepseek.
    // Promoting deepseek to agent's own model routes agent there directly,
    // so the card's verdict is agent's own floor with no chain attached.
    const front = model({
      role: 'front-role',
      modelName: 'front',
      routedUseCases: ['agent'],
      fallbacks: ['pro-role'],
    });
    const pro = model({ role: 'pro-role', modelName: 'deepseek', routedUseCases: ['agent'] });
    renderRouting({
      routes: [
        { useCase: 'chat', role: 'chat-role' },
        { useCase: 'agent', role: 'front-role' },
      ],
      models: [model(), front, pro],
    });
    await openRoute('agent');
    await userEvent.click(screen.getByRole('button', { name: /\d+ cannot serve/ }));
    expect(within(cardNamed('deepseek')).getByText('agent needs tool_call')).toBeInTheDocument();
    expect(screen.queryByText(/\(via /)).not.toBeInTheDocument();
  });

  it('names no chain for a staged route that joins the model directly', async () => {
    // [#311] agent is staged onto deepseek, its fallback model, so after
    // Apply it runs there directly. Unticking tool_call on analysis, also on
    // deepseek, names agent without the chain it has today.
    const front = model({
      role: 'front-role',
      modelName: 'front',
      routedUseCases: ['agent'],
      fallbacks: ['pro-role'],
    });
    const pro = model({
      role: 'pro-role',
      modelName: 'deepseek',
      effectiveCapabilities: ['chat', 'stream', 'tool_call'],
      capabilityFacts: listedFacts(['chat', 'stream', 'tool_call']),
      exposedCapabilities: ['chat', 'stream', 'tool_call'],
      routedUseCases: ['agent', 'analysis'],
    });
    const join: RouteChange = {
      kind: 'route',
      useCase: 'agent',
      modelFacts: { provider: 'hosted', model: 'deepseek', type: 'dense' },
      capabilityFacts: pro.capabilityFacts,
      exposedCaps: ['chat', 'stream', 'tool_call'],
      thinkMode: '',
      confirmUnknown: false,
    };
    renderRouting({
      routes: [
        { useCase: 'agent', role: 'front-role' },
        { useCase: 'analysis', role: 'pro-role' },
      ],
      models: [model(), front, pro],
      draft: draftWith(join),
    });
    await openRoute('analysis');
    await userEvent.click(screen.getByLabelText(/^tool_call/));
    expect(screen.getByText(/takes it from/)).toHaveTextContent(
      'Unticking tool_call takes it from every route on deepseek: agent needs tool_call.'
    );
  });

  it('[#459] leaves a sibling floor free in the exposure checklist when the pick asserts nothing', async () => {
    const { onStage } = renderRouting({
      routes: [
        { useCase: 'chat', role: 'chat-role' },
        { useCase: 'agent', role: 'agent-role' },
      ],
      models: [model(), agentModel],
    });
    await openRoute('chat');
    await pickModel('gpt-5');

    // [#459] The pick asserts nothing, so agent's floor is not this change's:
    // tool_call arrives checked and stays free, and Done sends no assertion.
    const caps = screen.getByRole('group', { name: 'Capabilities exposed to chat — from gpt-5' });
    const toolCall = within(caps).getByRole('checkbox', { name: /^tool_call/ });
    expect(toolCall).toBeChecked();
    expect(toolCall).toBeEnabled();
    expect(within(caps).getByRole('group', { name: 'Required by chat' })).toBeInTheDocument();
    await stage();
    expect(onStage.mock.calls[0][0][0].exposedCaps).toEqual(['chat', 'stream', 'tool_call']);
    expect(onStage.mock.calls[0][0][0].assertCapabilities).toBeUndefined();
  });

  it('[#459] lets the user withdraw a required tick already verified by the catalog', async () => {
    const exposed: CapabilityName[] = ['chat', 'generate', 'stream'];
    const catalogued = model({
      role: 'agent-role',
      modelName: 'qwen3:8b',
      routedUseCases: ['agent'],
      effectiveCapabilities: exposed,
      exposedCapabilities: exposed,
      capabilityFacts: derivedFacts([...exposed, 'tool_call'], 'catalog'),
    });
    renderRouting({
      routes: [{ useCase: 'agent', role: 'agent-role' }],
      models: [catalogued],
    });
    await openRoute('agent');
    const toolCall = screen.getByLabelText(/^tool_call/);
    expect(toolCall).not.toBeChecked();
    await userEvent.click(toolCall);
    expect(toolCall).toBeChecked();
    expect(toolCall).toBeEnabled();
    expect(toolCall).not.toHaveAttribute('aria-describedby');
    await userEvent.click(toolCall);
    expect(toolCall).not.toBeChecked();
    expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Done' })).not.toBeInTheDocument();
  });

  it('footnotes an exposure the card does not list and describes the chip with it', async () => {
    // [#459] A tick beyond what the model answers yes to and what the route
    // arrived exposing is the user's own assertion.
    const sandbox = model({
      modelName: 'sandbox',
      effectiveCapabilities: ['chat', 'generate', 'stream'],
      capabilityFacts: listedFacts(['chat', 'generate', 'stream']),
      exposedCapabilities: ['chat', 'generate', 'stream'],
      routedUseCases: ['chat'],
    });
    renderRouting({ routes: [{ useCase: 'chat', role: 'chat-role' }], models: [sandbox] });
    await openRoute('chat');

    const caps = screen.getByRole('group', { name: 'Capabilities exposed to chat — from sandbox' });
    await userEvent.click(within(caps).getByRole('checkbox', { name: /^tool_call/ }));
    const toolCall = within(caps).getByRole('checkbox', {
      name: "tool_call, not on the model's card",
    });
    expect(toolCall).toBeChecked();
    expect(toolCall).toBeEnabled();
    const footnoteId = toolCall.getAttribute('aria-describedby');
    expect(footnoteId).toBeTruthy();
    expect(document.getElementById(footnoteId as string)).toHaveTextContent(
      "* Turned on by hand, not on sandbox's card: tool_call. Golem does not check; if the model cannot really do it, the routes that need it fail when they try."
    );
  });
  it('never asserts a floor cap the applied model lacks: it names the shortfall and refuses', async () => {
    // agent on gpt-5-mini (the Incompatible row): tool_call is required but NOT
    // declared, so nothing ticks it for the user. Ticking it is an explicit
    // assertion go-llm takes as truth; until then Done refuses with the clause
    // the backend would.
    const { onStage } = renderRouting({
      routes: [{ useCase: 'agent', role: 'chat-role' }],
      models: [model({ routedUseCases: ['agent'] })],
    });
    await openRoute('agent');
    const caps = screen.getByRole('group', {
      name: 'Capabilities exposed to agent — from gpt-5-mini',
    });
    expect(within(caps).getByLabelText('tool_call')).not.toBeChecked();
    expect(within(caps).getByLabelText('tool_call')).toBeEnabled();
    const notice = screen.getByText(/answers no for/);
    expect(notice).toHaveTextContent(
      'gpt-5-mini answers no for tool_call: agent needs tool_call. Pick a model that does, or mark it here to state that it can.'
    );
    expect(notice.closest('[data-tone]')).toHaveAttribute('data-tone', 'blocking');
    // Nothing differs from the row yet, so there is no Done to refuse: the
    // blocking notice above is the refusal.
    expect(screen.queryByRole('button', { name: 'Done' })).not.toBeInTheDocument();
    expect(onStage).not.toHaveBeenCalled();

    await userEvent.click(within(caps).getByLabelText('tool_call'));
    expect(screen.queryByText(/answers no for/)).not.toBeInTheDocument();
    // Ticking it asserts it: the model still does not declare it, so the chip
    // is footnoted (not on the model's card) and stays enabled — an assertion
    // the user may take back; unticking it brings the refusal straight back.
    const toolCall = within(caps).getByRole('checkbox', {
      name: "tool_call, not on the model's card",
    });
    expect(toolCall).toBeChecked();
    expect(toolCall).toBeEnabled();
    await userEvent.click(toolCall);
    expect(toolCall).not.toBeChecked();
    expect(screen.getByText(/answers no for/)).toBeInTheDocument();
    await userEvent.click(toolCall);
    await stage();
    expect(onStage.mock.calls[0][0][0].exposedCaps).toEqual(['chat', 'stream', 'tool_call']);
  });

  it('locks a sibling floor in the declare form when a declared name joins that selector', async () => {
    // A hand-declared name is a fresh selector — until it is edited into an
    // existing model's name, at which point its siblings' floors apply and the
    // checked set must be what is sent (spec 4.4).
    const { onStage } = renderRouting({
      routes: [
        { useCase: 'chat', role: 'chat-role' },
        { useCase: 'agent', role: 'agent-role' },
      ],
      models: [model(), agentModel],
    });
    await openRoute('chat');
    await declareModel('gpt-5x');
    const declared = () => screen.getByRole('group', { name: 'Capabilities this model supports' });
    expect(within(declared()).getByLabelText('tool_call')).not.toBeChecked();
    expect(within(declared()).getByLabelText('tool_call')).toBeEnabled();

    const name = screen.getByLabelText('Model name');
    await userEvent.clear(name);
    await userEvent.type(name, 'gpt-5');
    await userEvent.selectOptions(screen.getByLabelText('Type'), 'dense');
    // Joining agent-role's selector makes tool_call required — but a declaration
    // is what the user asserts, so nothing ticks it for them; the notice names
    // the sibling and Done refuses until they do.
    // The chip is `tool_call` while it is off and `tool_call, required` once the
    // tick locks it, so the walk reads it by its capability alone.
    const toolCall = () => within(declared()).getByRole('checkbox', { name: /^tool_call/ });
    expect(toolCall()).not.toBeChecked();
    expect(toolCall()).toBeEnabled();
    expect(screen.getByText(/does not declare/)).toHaveTextContent(
      'gpt-5 does not declare tool_call: agent needs tool_call.'
    );
    await stage();
    expect(onStage).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent(/agent needs tool_call/);

    await userEvent.click(toolCall());
    expect(toolCall()).toBeChecked();
    expect(toolCall()).toBeDisabled();
    expect(screen.queryByText(/does not declare/)).not.toBeInTheDocument();
    const exposed = screen.getByRole('group', {
      name: 'What chat may use — from gpt-5',
    });
    expect(within(exposed).getByRole('checkbox', { name: 'tool_call, required' })).toBeDisabled();

    await stage();
    const staged = onStage.mock.calls[0][0][0];
    expect(staged.capabilityFacts.caps).toEqual(['chat', 'stream', 'tool_call']);
    expect(staged.exposedCaps).toEqual(['chat', 'stream', 'tool_call']);
  });

  /** chat declared onto gpt-5 by hand, beside agent-role's gpt-5: tool_call is required, not declared. */
  const declareOntoAgentSelector = async () => {
    const view = renderRouting({
      routes: [
        { useCase: 'chat', role: 'chat-role' },
        { useCase: 'agent', role: 'agent-role' },
      ],
      models: [model(), agentModel],
    });
    await openRoute('chat');
    await declareModel('gpt-5x');
    const name = screen.getByLabelText('Model name');
    await userEvent.clear(name);
    await userEvent.type(name, 'gpt-5');
    await userEvent.selectOptions(screen.getByLabelText('Type'), 'dense');
    return view;
  };
  const declared = () => screen.getByRole('group', { name: 'Capabilities this model supports' });
  const exposed = () => screen.getByRole('group', { name: 'What chat may use — from gpt-5' });

  it('declares a cap ticked in the exposure checklist of a hand-declared model', async () => {
    // A route cannot expose what its model does not declare: the tick in the
    // exposure checklist is the same assertion as the tick in the declare form.
    const { onStage } = await declareOntoAgentSelector();
    expect(within(declared()).getByRole('checkbox', { name: 'tool_call' })).not.toBeChecked();

    await userEvent.click(within(exposed()).getByLabelText('tool_call'));
    const declaredToolCall = within(declared()).getByRole('checkbox', {
      name: 'tool_call, required',
    });
    expect(declaredToolCall).toBeChecked();
    expect(declaredToolCall).toBeDisabled();
    expect(screen.queryByText(/does not declare/)).not.toBeInTheDocument();
    await stage();
    const staged = onStage.mock.calls[0][0][0];
    expect(staged.capabilityFacts.caps).toEqual(['chat', 'stream', 'tool_call']);
    expect(staged.exposedCaps).toEqual(['chat', 'stream', 'tool_call']);
  });

  it('never withdraws a declared cap when the exposure unticks it', async () => {
    await declareOntoAgentSelector();
    await userEvent.click(within(exposed()).getByLabelText('thinking'));
    expect(within(declared()).getByLabelText('thinking')).toBeChecked();
    await userEvent.click(within(exposed()).getByLabelText('thinking'));
    expect(within(exposed()).getByLabelText('thinking')).not.toBeChecked();
    expect(within(declared()).getByLabelText('thinking')).toBeChecked();
  });

  it('keeps Think and the other exposure edits when an exposure tick declares a cap', async () => {
    // The write-through changes the declaration, and a changed declaration
    // normally re-seeds the exposure and Think from it. This tick IS the
    // exposure edit, so nothing else the user set may be thrown away.
    const { onStage } = await declareOntoAgentSelector();
    await userEvent.click(within(declared()).getByLabelText('thinking'));
    await userEvent.selectOptions(screen.getByLabelText('Think mode'), 'always');
    await userEvent.click(within(exposed()).getByLabelText('thinking'));
    expect(screen.queryByLabelText('Think mode')).not.toBeInTheDocument();

    await userEvent.click(within(exposed()).getByLabelText('tool_call'));
    const declaredToolCall = within(declared()).getByRole('checkbox', {
      name: 'tool_call, required',
    });
    expect(declaredToolCall).toBeChecked();
    expect(declaredToolCall).toBeDisabled();
    expect(within(exposed()).getByLabelText('thinking')).not.toBeChecked();
    // Think is only visible while thinking is exposed; re-expose it to read it.
    await userEvent.click(within(exposed()).getByLabelText('thinking'));
    expect(screen.getByLabelText('Think mode')).toHaveValue('always');

    await stage();
    const staged = onStage.mock.calls[0][0][0];
    expect(staged.thinkMode).toBe('always');
    expect(staged.capabilityFacts.caps).toEqual(['chat', 'stream', 'tool_call', 'thinking']);
    expect(staged.exposedCaps).toEqual(['chat', 'stream', 'tool_call', 'thinking']);
  });
});

describe('RouteEditor reach sentence (#307, #349)', () => {
  const caps = (list: CapabilityName[]) => ({
    effectiveCapabilities: list,
    capabilityFacts: listedFacts(list),
    exposedCapabilities: list,
  });
  /** The open editor's sentence about the chosen model (a routing row may say "belong to" too). */
  const reachSentence = (useCase: string) =>
    within(screen.getByRole('group', { name: `Route ${useCase}` })).queryByText(/belong to/);

  it('says the routes reaching the chosen model through a fallback fall back to it, by name', async () => {
    // The #307 reproduction: five use cases run on cloud-pro, whose chain
    // reaches cloud-mimo through cloud-flash. Editing analysis onto
    // mimo-v2.5 forks cloud-pro, so the other four keep deepseek-v4-pro; they
    // still FALL BACK to mimo-v2.5, so a change to mimo-v2.5 reaches them.
    const DERIVED: CapabilityName[] = ['chat', 'generate', 'stream'];
    const reached = ['agent', 'analysis', 'chat', 'completion', 'reasoning'];
    const chainRow = (role: string, modelName: string, over: Partial<ModelProjection> = {}) =>
      model({
        role,
        modelName,
        provider: 'opencode',
        type: 'moe',
        ...caps(DERIVED),
        routedUseCases: reached,
        ...over,
      });
    renderRouting({
      providers: [providerRow({ name: 'opencode' })],
      routes: reached.map((useCase) => ({ useCase, role: 'cloud-pro' })),
      models: [
        chainRow('cloud-pro', 'deepseek-v4-pro', { fallbacks: ['cloud-flash'] }),
        chainRow('cloud-flash', 'deepseek-v4-flash', { fallbacks: ['cloud-mimo'] }),
        chainRow('cloud-mimo', 'mimo-v2.5', { capabilityOverride: DERIVED }),
      ],
    });
    await openRoute('analysis');
    await pickModel('mimo-v2.5');
    expect(screen.getByText(/run on/)).toHaveTextContent(
      'analysis, agent, chat, completion and reasoning run on deepseek-v4-pro. Picking a different model here changes analysis only; agent, chat, completion and reasoning keep deepseek-v4-pro.'
    );
    // Picking the model changes nothing on it, so nothing else is reached.
    expect(reachSentence('analysis')).not.toBeInTheDocument();

    await userEvent.click(screen.getByLabelText(/^tool_call/));
    expect(reachSentence('analysis')).toHaveTextContent(
      'agent, chat, completion and reasoning fall back to mimo-v2.5. The abilities above belong to the model, so the change reaches them too; Think applies to this route only.'
    );
  });

  it('names who uses the chosen model, who falls back to it and what is defined on it, once something changes for them', async () => {
    // agent runs on gpt-5, planning reaches it through planning-role's
    // fallback, and spare-role is defined on it routing nothing. chat joining
    // gpt-5 with the exposure agent already has is checked against both
    // floors but changes neither route nor the role.
    renderRouting({
      routes: [
        { useCase: 'chat', role: 'chat-role' },
        { useCase: 'agent', role: 'agent-role' },
        { useCase: 'planning', role: 'planning-role' },
      ],
      models: [
        model(),
        model({
          role: 'agent-role',
          modelName: 'gpt-5',
          ...caps(['chat', 'stream', 'tool_call', 'thinking']),
          routedUseCases: ['agent', 'planning'],
        }),
        model({
          role: 'spare-role',
          modelName: 'gpt-5',
          ...caps(['chat', 'stream', 'tool_call', 'thinking']),
          routedUseCases: [],
        }),
        model({
          role: 'planning-role',
          modelName: 'gpt-4',
          ...caps(['chat', 'stream', 'tool_call']),
          routedUseCases: ['planning'],
          fallbacks: ['agent-role'],
        }),
      ],
    });
    await openRoute('chat');
    await pickModel('gpt-5');
    expect(reachSentence('chat')).not.toBeInTheDocument();

    await userEvent.click(screen.getByLabelText(/^generate/));
    expect(reachSentence('chat')).toHaveTextContent(
      'agent also uses gpt-5, planning falls back to it, and it is defined as spare-role. The abilities above belong to the model, so the change reaches them too; Think applies to this route only.'
    );
  });

  it('keeps Think on this route when a join reaches only a role defined on the model', async () => {
    // spare-role routes nothing. A join writes Think to its own role alone,
    // so the sentence must not say Think changes for spare-role.
    renderRouting({
      models: [
        model(),
        model({
          role: 'spare-role',
          modelName: 'gpt-5',
          ...caps(['chat', 'stream', 'tool_call', 'thinking']),
          routedUseCases: [],
        }),
      ],
    });
    await openRoute('chat');
    await pickModel('gpt-5');
    await userEvent.click(screen.getByLabelText(/^generate/));
    expect(reachSentence('chat')).toHaveTextContent(
      'gpt-5 is also defined as spare-role. The abilities above belong to the model, so the change reaches them too; Think applies to this route only.'
    );
  });

  it('names the defined roles on the model that an override rewrites (#349)', async () => {
    // chat runs on general (gemma4:31b); agent and judge are defined on the
    // same model and route nothing. An override is selector-wide
    // (SetRoleOverrides), so it rewrites both, which the Defined models list
    // then marks: the notice says so before Done.
    const gemma = (role: string, routedUseCases: string[]) =>
      model({
        role,
        modelName: 'gemma4:31b',
        ...caps(['chat', 'stream', 'thinking']),
        routedUseCases,
      });
    const routes = [{ useCase: 'chat', role: 'general' }];
    const models = [gemma('general', ['chat']), gemma('agent', []), gemma('judge', [])];
    const { onStage } = renderRouting({ routes, models });
    await openRoute('chat');
    expect(screen.queryByText(/defined as/)).not.toBeInTheDocument();

    await userEvent.selectOptions(screen.getByLabelText('Think mode'), 'auto');
    expect(reachSentence('chat')).toHaveTextContent(
      'gemma4:31b is also defined as agent and judge. The abilities and Think mode above belong to the model, so the change reaches them too.'
    );

    // The roles named are the ones the Defined models list marks.
    await stage();
    const projected = projectDraft({ routes, models }, draftWith(onStage.mock.calls[0][0][0]));
    expect([...projected.roleRows.keys()].sort()).toEqual(['agent', 'judge']);
  });
});

// ---------------------------------------------------------------------------
// [#506] The Declare form's Context window. A blank field is omitted, never
// zero; a number carries through staging, reopening and the footer; and a
// declared name joining a selector that holds another window is refused here,
// before go-llm's selector_conflict refuses the whole Apply.
// ---------------------------------------------------------------------------

describe('[#506] the Declare form context window', () => {
  const windowField = () => screen.getByLabelText('Context window');
  const CONFLICT =
    'chat already sets the context window to 32,768 on this model; a route joining it cannot declare a different one. Enter 32,768 in Context window, or leave it blank.';

  /** Declare `name` for analysis on hosted, as a dense model. */
  async function declareForAnalysis(name: string) {
    await openRoute('analysis', 'Assign');
    await userEvent.selectOptions(screen.getByLabelText('Provider'), 'hosted');
    await declareModel('scratch');
    const input = screen.getByLabelText('Model name');
    await userEvent.clear(input);
    await userEvent.type(input, name);
    await userEvent.tab();
    await userEvent.selectOptions(screen.getByLabelText('Type'), 'dense');
  }

  it.each(['65536', '65,536'])(
    'stages a declared window of %p as a numeric model fact',
    async (text) => {
      const { onStage } = renderRouting();
      await declareForAnalysis('fresh-model');
      await userEvent.type(windowField(), text);
      expect(windowField()).toHaveValue(text);
      await stage();
      expect(onStage).toHaveBeenCalledTimes(1);
      expect((onStage.mock.calls[0][0][0] as RouteChange).modelFacts).toStrictEqual({
        provider: 'hosted',
        model: 'fresh-model',
        type: 'dense',
        contextWindow: 65536,
      });
    }
  );

  it('omits a blank window from the change and the request, never zero', async () => {
    const { onStage } = renderRouting();
    await declareForAnalysis('fresh-model');
    await userEvent.type(windowField(), '   ');
    await stage();
    const staged = onStage.mock.calls[0][0][0] as RouteChange;
    expect(staged.modelFacts).toStrictEqual({
      provider: 'hosted',
      model: 'fresh-model',
      type: 'dense',
    });
    const request = buildApplyRequest(
      { routes: [{ useCase: 'chat', role: 'chat-role' }], models: [model(), other] },
      draftWith(staged),
      vault(),
      'apply',
      'store'
    );
    expect(JSON.stringify(request)).not.toContain('contextWindow');
  });

  it.each(['32k', '0', '2147483648', '32,76'])(
    'refuses a window of %p before staging',
    async (text) => {
      const { onStage } = renderRouting();
      await declareForAnalysis('fresh-model');
      await userEvent.type(windowField(), text);
      await stage();
      expect(screen.getByRole('alert')).toHaveTextContent(
        'Enter the context window as a whole number of tokens, from 1 to 2,147,483,647, or leave it blank.'
      );
      expect(onStage).not.toHaveBeenCalled();
    }
  );

  it('reopens a staged declaration with its window, nothing pending', async () => {
    const staged: RouteChange = {
      kind: 'route',
      useCase: 'analysis',
      modelFacts: { provider: 'hosted', model: 'fresh-model', type: 'dense', contextWindow: 65536 },
      capabilityFacts: { caps: ['chat', 'stream'], knownCaps: [...CAPABILITY_NAMES] },
      exposedCaps: ['chat', 'stream'],
      thinkMode: '',
      confirmUnknown: false,
    };
    renderRouting({ draft: draftWith(staged) });
    await openRoute('analysis', 'Assign');
    expect(windowField()).toHaveValue('65,536');
    expect(screen.queryByRole('button', { name: 'Done' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument();

    // Editing it is a change the footer names for its field.
    await userEvent.clear(windowField());
    await userEvent.type(windowField(), '131072');
    expect(summary()).toBe('Context window: 131,072 (was 65,536)');
  });

  it('refuses a window that differs from the one its selector holds in the file', async () => {
    const sized = model({ contextWindow: 32768 });
    const { onStage } = renderRouting({ models: [sized, other] });
    await declareForAnalysis('gpt-5-mini');
    // Joining does not inherit the window: the field stays as typed.
    expect(windowField()).toHaveValue('');
    expect(screen.queryByText(/already sets the context window/)).not.toBeInTheDocument();

    await userEvent.type(windowField(), '65536');
    const notice = screen.getByText(/already sets the context window/).closest('div');
    expect(notice).toHaveTextContent(CONFLICT);
    expect(notice).toHaveAttribute('data-tone', 'blocking');
    await stage();
    expect(screen.getByRole('alert')).toHaveTextContent(CONFLICT);
    expect(onStage).not.toHaveBeenCalled();

    // The same window joins it.
    await userEvent.clear(windowField());
    await userEvent.type(windowField(), '32768');
    expect(screen.queryByText(/already sets the context window/)).not.toBeInTheDocument();
    await stage();
    expect(onStage).toHaveBeenCalledTimes(1);
    expect((onStage.mock.calls[0][0][0] as RouteChange).modelFacts).toStrictEqual({
      provider: 'hosted',
      model: 'gpt-5-mini',
      type: 'dense',
      contextWindow: 32768,
    });
  });

  it('lets a blank window join a selector that holds one', async () => {
    const { onStage } = renderRouting({ models: [model({ contextWindow: 32768 }), other] });
    await declareForAnalysis('gpt-5-mini');
    await stage();
    expect(onStage).toHaveBeenCalledTimes(1);
    expect((onStage.mock.calls[0][0][0] as RouteChange).modelFacts).toStrictEqual({
      provider: 'hosted',
      model: 'gpt-5-mini',
      type: 'dense',
    });
  });

  it('reads a window holder that leaves before this join as gone, even after an earlier blank join', async () => {
    // Codex review: Apply runs route plans in stable-id order. analysis joins
    // with no window (no conflict), chat leaves, then planning joins: chat's
    // window is gone by then. A window is per change, never coalesced, so an
    // earlier join of the group does not keep chat's window in place the way
    // it keeps a selector-wide Think or capability set.
    const toolCaps = ['chat', 'stream', 'tool_call'] as CapabilityName[];
    const sized = model({
      contextWindow: 32768,
      effectiveCapabilities: toolCaps,
      capabilityFacts: listedFacts(toolCaps),
      exposedCapabilities: toolCaps,
    });
    const leaves: RouteChange = {
      kind: 'route',
      useCase: 'chat',
      modelFacts: { provider: 'hosted', model: 'gpt-5', type: 'dense' },
      capabilityFacts: other.capabilityFacts,
      exposedCaps: ['chat', 'stream'],
      thinkMode: '',
      confirmUnknown: false,
    };
    const blankJoin: RouteChange = {
      kind: 'route',
      useCase: 'analysis',
      modelFacts: { provider: 'hosted', model: 'gpt-5-mini', type: 'dense' },
      capabilityFacts: { caps: toolCaps, knownCaps: [...CAPABILITY_NAMES] },
      exposedCaps: toolCaps,
      thinkMode: '',
      confirmUnknown: false,
    };
    const { onStage } = renderRouting({
      models: [sized, other],
      draft: draftWith(leaves, blankJoin),
    });
    await openRoute('planning', 'Assign');
    await userEvent.selectOptions(screen.getByLabelText('Provider'), 'hosted');
    await declareModel('scratch');
    const input = screen.getByLabelText('Model name');
    await userEvent.clear(input);
    await userEvent.type(input, 'gpt-5-mini');
    await userEvent.tab();
    await userEvent.selectOptions(screen.getByLabelText('Type'), 'dense');
    await userEvent.type(windowField(), '65536');
    expect(screen.queryByText(/already sets the context window/)).not.toBeInTheDocument();
    await stage();
    expect(onStage).toHaveBeenCalledTimes(1);
    expect((onStage.mock.calls[0][0][0] as RouteChange).modelFacts.contextWindow).toBe(65536);
  });

  it('refuses restoring a model whose window a route staged onto it differs from', async () => {
    // Codex review: agent leaves sized-model, so chat may join it with another
    // window. Picking agent's own model back drops agent's departure, which
    // would leave both windows on one selector.
    const toolCaps = ['chat', 'stream', 'tool_call'] as CapabilityName[];
    const sized = model({
      role: 'agent-role',
      modelName: 'sized-model',
      routedUseCases: ['agent'],
      contextWindow: 32768,
      effectiveCapabilities: toolCaps,
      capabilityFacts: listedFacts(toolCaps),
      exposedCapabilities: toolCaps,
    });
    const departs: RouteChange = {
      kind: 'route',
      useCase: 'agent',
      modelFacts: { provider: 'hosted', model: 'gpt-5', type: 'dense' },
      capabilityFacts: other.capabilityFacts,
      exposedCaps: toolCaps,
      thinkMode: '',
      confirmUnknown: false,
    };
    const joins: RouteChange = {
      kind: 'route',
      useCase: 'chat',
      modelFacts: { provider: 'hosted', model: 'sized-model', type: 'dense', contextWindow: 65536 },
      capabilityFacts: { caps: toolCaps, knownCaps: [...CAPABILITY_NAMES] },
      exposedCaps: toolCaps,
      thinkMode: '',
      confirmUnknown: false,
    };
    const { onStage } = renderRouting({
      routes: [{ useCase: 'agent', role: 'agent-role' }],
      models: [sized, other],
      draft: draftWith(departs, joins),
    });
    await openRoute('agent');
    await pickModel('sized-model');
    const restore =
      'chat already sets the context window to 65,536 on this model; a route joining it cannot declare a different one.';
    expect(screen.getByText(/already sets the context window/).closest('div')).toHaveTextContent(
      restore
    );
    await stage();
    expect(screen.getByRole('alert')).toHaveTextContent(restore);
    expect(onStage).not.toHaveBeenCalled();
  });

  it('refuses a window that differs from a route staged onto the same model', async () => {
    const peer: RouteChange = {
      kind: 'route',
      useCase: 'chat',
      modelFacts: { provider: 'hosted', model: 'fresh-model', type: 'dense', contextWindow: 32768 },
      capabilityFacts: { caps: ['chat', 'stream'], knownCaps: [...CAPABILITY_NAMES] },
      exposedCaps: ['chat', 'stream'],
      thinkMode: '',
      confirmUnknown: false,
    };
    const { onStage } = renderRouting({ draft: draftWith(peer) });
    await declareForAnalysis('fresh-model');
    // Adopting the staged selector's capabilities brings no window with it.
    expect(windowField()).toHaveValue('');

    await userEvent.type(windowField(), '65536');
    await stage();
    expect(screen.getByRole('alert')).toHaveTextContent(CONFLICT);
    expect(onStage).not.toHaveBeenCalled();

    await userEvent.clear(windowField());
    await userEvent.type(windowField(), '32768');
    await stage();
    expect(onStage).toHaveBeenCalledTimes(1);
    expect((onStage.mock.calls[0][0][0] as RouteChange).modelFacts.contextWindow).toBe(32768);
  });

  it('says in the strip that the assigned model has no window', async () => {
    renderRouting();
    await openRoute('chat');
    expect(
      within(screen.getByTestId('model-detail')).getByText(
        'Context window not set. Golem chat on this model uses an 8,192-token input budget. To set it, add context_window to this model in the configuration file.'
      )
    ).toBeVisible();
  });
});

it('stays clean when the listing of a staged model comes back while the editor is open', async () => {
  // Its provider's listing was hidden when the route was reopened, so the
  // staged model reads as declared by hand; the card that returns answers fewer.
  const current = model({ ...other, routedUseCases: ['agent'] });
  const listed = model({
    role: '',
    modelName: 'org/ready',
    routedUseCases: [],
    capabilityFacts: derivedFacts(['chat', 'stream', 'tool_call'], 'probe'),
    exposedCapabilities: ['chat', 'stream', 'tool_call'],
  });
  const staged: RouteChange = {
    ...probeRouteChange('agent', listed),
    capabilityFacts: {
      caps: ['chat', 'generate', 'stream', 'tool_call'],
      knownCaps: ['chat', 'generate', 'stream', 'tool_call'],
    },
  };
  const view = (choices: ModelProjection[]) => (
    <ModelDiscoveryContext.Provider
      value={
        {
          choices,
          pending: new Set(),
          busy: false,
          loading: false,
          epoch: 1,
        } as unknown as ModelDiscovery
      }
    >
      <RouteEditor
        id="test-relisted"
        rowKey="agent"
        useCase="agent"
        role={current.role}
        current={current}
        providers={[providerRow({ listingState: 'ready' })]}
        models={[current]}
        base={{ routes: [{ useCase: 'agent', role: current.role }], models: [current] }}
        draft={draftWith(staged)}
        staged={staged}
        onStage={jest.fn()}
        onStaged={jest.fn()}
        onClose={jest.fn()}
        onUnstagedChange={jest.fn()}
      />
    </ModelDiscoveryContext.Provider>
  );
  const { rerender } = render(view([]));
  expect(screen.queryByRole('button', { name: 'Done' })).not.toBeInTheDocument();
  rerender(view([listed]));
  expect(screen.queryByRole('button', { name: 'Done' })).not.toBeInTheDocument();
});

describe('#496 shared model band', () => {
  const editor = (picker: boolean) => {
    const current = model({ ...other, routedUseCases: ['agent'] });
    const chosen = model({
      role: '',
      modelName: 'org/ready',
      routedUseCases: [],
      capabilityFacts: derivedFacts(['chat', 'stream', 'tool_call'], 'probe'),
    });
    const unchecked = model({
      ...chosen,
      modelName: 'org/unchecked',
      capabilityFacts: derivedFacts(['chat', 'stream']),
    });
    const onStage = jest.fn();
    const onStaged = jest.fn();
    const draft = cleanDraft(testRevision);
    const props: RouteEditorProps = {
      id: 'test-band',
      rowKey: 'agent',
      useCase: 'agent',
      role: current.role,
      current,
      providers: [providerRow({ listingState: 'ready' })],
      models: [current],
      base: { routes: [{ useCase: 'agent', role: current.role }], models: [current] },
      draft,
      onStage,
      onStaged,
      onClose: jest.fn(),
      onUnstagedChange: jest.fn(),
      golem: picker ? { applies: true, onNotListed: jest.fn() } : undefined,
    };
    const addName = jest.fn().mockResolvedValue('completed');
    const discovery: ModelDiscovery = {
      choices: [unchecked, chosen],
      pending: new Set(),
      busy: false,
      loading: false,
      epoch: 1,
      addName,
      plan: jest.fn().mockResolvedValue({
        status: 'ready',
        plan: {
          host: 'api.example.com',
          method: 'chat-stream-tools',
          usualRequests: 1,
          maxRequests: 2,
          maxOutputTokensPerRequest: 2048,
          modelLoads: 0,
          store: 'file',
          token: 'model-plan',
        },
      }),
      run: jest.fn(),
      cancel: jest.fn(),
      announce: jest.fn(),
    };
    const view = (live: ModelDiscovery) => (
      <ModelDiscoveryContext.Provider value={live}>
        <RouteEditor {...props} />
      </ModelDiscoveryContext.Provider>
    );
    const { rerender } = render(view(discovery));
    return {
      discovery,
      addName,
      onStage,
      onStaged,
      chosen,
      unchecked,
      update: (patch: Partial<ModelDiscovery>) => rerender(view({ ...discovery, ...patch })),
    };
  };

  it.each([true, false])(
    'keeps a choice by selector, applies its evidence and never invents an assertion (picker=%s)',
    async (picker) => {
      const { onStage, discovery } = editor(picker);
      const grid = within(screen.getByRole('listbox'));
      expect(grid.getByRole('group', { name: 'Not verified' })).toHaveTextContent('org/unchecked');
      const can = grid.getByRole('group', { name: picker ? 'Can run Golem' : 'Can serve agent' });
      expect(can).toHaveTextContent('org/ready');
      const details = screen.getByRole('button', { name: 'Details of gpt-5' });
      expect(details).toHaveAttribute('aria-expanded', 'false');
      await userEvent.click(details);
      await userEvent.click(grid.getByRole('option', { name: /org\/ready/ }));
      expect(screen.getByRole('button', { name: 'Details of org/ready' })).toHaveAttribute(
        'aria-expanded',
        'true'
      );
      expect(screen.queryByLabelText('Type')).toBeNull();
      await userEvent.click(screen.getByRole('button', { name: picker ? 'Use model' : 'Done' }));
      const change = onStage.mock.calls[0][0][0];
      expect(change.modelFacts).toEqual({ model: 'org/ready', provider: 'hosted', type: 'dense' });
      expect(change.capabilityFacts.caps).toContain('tool_call');
      expect(change.assertCapabilities).toBeUndefined();
      expect(discovery.plan).not.toHaveBeenCalled();
      expect(discovery.run).not.toHaveBeenCalled();
    }
  );

  it.each([true, false])(
    'adds an exact name only to the chosen provider and never stages on add (picker=%s)',
    async (picker) => {
      const { addName, onStage, discovery } = editor(picker);
      if (picker) await userEvent.selectOptions(screen.getByLabelText('Provider'), 'hosted');
      await userEvent.type(screen.getByLabelText('Filter models'), 'acme/new');
      await userEvent.click(
        screen.getByRole('option', { name: /Add "acme\/new" by its exact name/ })
      );
      expect(addName).toHaveBeenCalledWith('hosted', 'acme/new');
      expect(onStage).not.toHaveBeenCalled();
      expect(discovery.run).not.toHaveBeenCalled();
      expect(screen.queryByLabelText('Type')).toBeNull();
    }
  );

  it.each([true, false])(
    'returns to the chosen option on Escape and uses only its published answer (picker=%s)',
    async (picker) => {
      const { discovery, onStage, update, chosen, unchecked } = editor(picker);
      const option = screen.getByRole('option', { name: /org\/unchecked/ });
      await userEvent.click(option);
      expect(await screen.findByRole('heading', { name: 'Check org/unchecked' })).toHaveFocus();
      await userEvent.keyboard('{Escape}');
      expect(option).toHaveFocus();
      expect(discovery.run).not.toHaveBeenCalled();
      (discovery.run as jest.Mock).mockResolvedValueOnce({
        status: 'completed',
        eligible: true,
        detail: 'tool_called',
      });
      await userEvent.keyboard('{Enter}');
      await userEvent.click(await screen.findByRole('button', { name: 'Check and use' }));
      expect(discovery.run).toHaveBeenCalledTimes(1);
      expect(onStage).not.toHaveBeenCalled();
      update({ choices: [chosen, { ...unchecked, capabilityFacts: chosen.capabilityFacts }] });
      await waitFor(() => expect(onStage).toHaveBeenCalledTimes(1));
      const change = onStage.mock.calls[0][0][0];
      expect(change.modelFacts.model).toBe('org/unchecked');
      expect(change.capabilityFacts.caps).toContain('tool_call');
      expect(change.assertCapabilities).toBeUndefined();
    }
  );

  it('does not give available cards the cannot-serve edge while a check runs', () => {
    const { update } = editor(false);
    update({ checking: true });
    const options = within(screen.getByRole('listbox', { name: /Models/ })).getAllByRole('option');
    expect(options.length).toBeGreaterThan(0);
    for (const option of options) {
      expect(option).toHaveAttribute('aria-disabled', 'true');
      // [#293] Dashed belongs to a card that cannot serve the route.
      expect(option).not.toHaveClass('modelCardBlocked');
    }
  });
  it('folds case for search but permits an exact name with different case', async () => {
    const { addName } = editor(true);
    await userEvent.selectOptions(screen.getByLabelText('Provider'), 'hosted');
    await userEvent.type(screen.getByLabelText('Filter models'), 'Org/Ready');
    expect(screen.getByRole('option', { name: /org\/ready/ })).toBeVisible();
    await userEvent.click(screen.getByRole('option', { name: /by its exact name/ }));
    expect(addName).toHaveBeenCalledWith('hosted', 'Org/Ready');
  });

  it('requires an explicit provider, validates exact names and reports a failed add', async () => {
    const { addName, discovery } = editor(true);
    const filter = screen.getByLabelText('Filter models');
    await userEvent.type(filter, 'test/new');
    await userEvent.click(screen.getByRole('option', { name: /Choose a provider first/ }));
    expect(screen.getByLabelText('Provider')).toHaveFocus();
    expect(addName).not.toHaveBeenCalled();
    await userEvent.selectOptions(screen.getByLabelText('Provider'), 'hosted');
    await userEvent.clear(filter);
    await userEvent.type(filter, '../bad');
    expect(screen.queryByRole('option', { name: /by its exact name/ })).toBeNull();
    expect(screen.getByText(/Enter a valid model name/)).toBeVisible();
    await userEvent.clear(filter);
    await userEvent.type(filter, 'test/new');
    addName.mockResolvedValueOnce('invalid');
    await userEvent.click(screen.getByRole('option', { name: /by its exact name/ }));
    expect(await screen.findByText(/Could not add this model/)).toBeVisible();
    expect(discovery.plan).not.toHaveBeenCalled();
    expect(discovery.run).not.toHaveBeenCalled();
  });

  it('keeps the discovered selector pinned through a keyboard preview, then drops it after re-binding', async () => {
    const { update, discovery } = editor(true);
    const filter = screen.getByLabelText('Filter models');
    await userEvent.type(filter, 'org/');
    await userEvent.tab();
    await userEvent.keyboard('{End}');
    expect(screen.getByRole('option', { name: /org\/unchecked/ })).toHaveFocus();
    expect(screen.getByRole('button', { name: 'Details of org/unchecked' })).toBeVisible();
    expect(discovery.plan).not.toHaveBeenCalled();
    expect(discovery.run).not.toHaveBeenCalled();
    await userEvent.keyboard('{Home}{Enter}');
    expect(screen.getByRole('button', { name: 'Use model' })).toBeVisible();
    expect(screen.getByRole('tooltip')).toBeVisible();
    update({ epoch: 2 });
    expect(screen.queryByRole('tooltip')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Use model' })).toBeNull();
    expect(filter).toHaveValue('');
  });

  it('clears stale options, filter and selection on a same-revision rotation', async () => {
    const { update } = editor(true);
    await userEvent.type(screen.getByLabelText('Filter models'), 'org/ready');
    await userEvent.click(screen.getByRole('option', { name: /org\/ready/ }));
    expect(screen.getByRole('button', { name: 'Use model' })).toBeVisible();
    update({ epoch: 2, choices: [] });
    expect(screen.getByLabelText('Filter models')).toHaveValue('');
    expect(screen.queryByText(/org\/ready/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Use model' })).toBeNull();
  });
});

it('binds the chosen role by identity even when its model matches and leaves slots alone', async () => {
  const fast = model({ hasSlots: true });
  const judge = model({
    role: 'judge',
    description: 'Judge answers',
    routedUseCases: [],
    removable: true,
  });
  const { onStage } = renderRouting({ models: [fast, judge] });
  await openRoute('chat');
  const trigger = screen.getByRole('button', { name: /Role.*chat-role/ });
  await userEvent.click(trigger);
  const list = screen.getByRole('listbox', { name: 'Role' });
  expect(list).toHaveFocus();
  expect(list).toHaveTextContent('Judge answers');
  await userEvent.keyboard('{End}{ArrowUp}{Enter}');
  expect(trigger).toHaveFocus();
  expect(screen.getByTestId('editor-changes')).toHaveTextContent('judge');
  await stage();
  const change = onStage.mock.calls[0][0][0];
  expect(
    buildApplyRequest(
      { models: [fast, judge], routes: [{ useCase: 'chat', role: fast.role }] },
      draftWith(change),
      vault(),
      'apply',
      'file'
    ).changes
  ).toEqual([{ kind: 'route', useCase: 'chat', role: 'judge' }]);
});

describe('role selection in Shared configuration', () => {
  const fast = model({
    role: 'fast',
    routedUseCases: ['analysis', 'chat', 'agent'],
    description: 'Old model',
    fallbackFor: ['deep'],
    fallbacks: ['first', 'last'],
  });
  const setup = (...changes: Change[]) => setupDraft(draftWith(...changes));
  const setupDraft = (draft: RoutingCardProps['draft']) =>
    renderRouting({
      draft,
      models: [
        fast,
        other,
        model({
          role: 'first',
          modelName: 'first-m',
          fallbacks: ['last'],
          fallbackFor: ['fast'],
          routedUseCases: fast.routedUseCases,
        }),
        model({
          role: 'last',
          modelName: 'last-m',
          fallbackFor: ['fast', 'first'],
          routedUseCases: fast.routedUseCases,
        }),
        model({
          role: 'deep',
          modelName: 'deep-m',
          fallbacks: ['fast'],
          routedUseCases: ['analysis'],
        }),
      ],
      routes: [
        { useCase: 'chat', role: 'fast' },
        { useCase: 'agent', role: 'fast' },
        { useCase: 'analysis', role: 'deep' },
      ],
    });
  it('keeps the new role folded, describes it once, and restores focus after Done', async () => {
    const { onStage } = setup();
    await openRoute('chat');
    await pickModel('gpt-5');
    const change = screen.getByRole('button', { name: 'Change…' });
    const fieldset = document.getElementById(change.getAttribute('aria-controls')!)!;
    expect(fieldset).toHaveAttribute('hidden');
    expect(change).toHaveAttribute('aria-expanded', 'false');
    const pending = screen.getByTestId('editor-changes');
    expect(within(pending).getByRole('list')).toHaveTextContent(
      'fast is shared, so chat gets its own role, chat-m.'
    );
    expect(pending).toHaveTextContent('chat-m will run gpt-5 from hosted.');
    expect(pending.textContent?.match(/gets its own role/g)).toHaveLength(1);
    expect(pending.textContent?.match(/last-m/g)).toHaveLength(1);
    expect(pending.closest('[aria-live]')).toBeNull();
    await userEvent.click(change);
    expect(change).toHaveFocus();
    expect(fieldset).toBeVisible();
    expect(screen.getByRole('radio', { name: /New role for/ })).toBeChecked();
    const name = screen.getByLabelText('New role name');
    expect(name).toHaveValue('chat-m');
    await userEvent.clear(name);
    await userEvent.type(name, 'fast');
    await stage();
    expect(onStage).not.toHaveBeenCalled();
    expect(name).toHaveAttribute('aria-invalid', 'true');
    await userEvent.clear(name);
    await userEvent.type(name, 'mine');
    await stage();
    expect(onStage.mock.calls[0][0][0]).toMatchObject({ newRole: 'mine', forkFrom: 'fast' });
    expect(screen.getByRole('button', { name: 'Edit route chat' })).toHaveFocus();
    expect(screen.getByText('chat role staged: mine')).toBeInTheDocument();
  });
  it('keeps the optional Note across keyboard collapse and scope changes, and stages it with a fork', async () => {
    const { onStage } = setup();
    await openRoute('chat');
    await pickModel('gpt-5');
    const toggle = screen.getByRole('button', { name: 'Change…' });
    act(() => toggle.focus());
    await userEvent.keyboard('{Enter}');
    expect(toggle).toHaveFocus();
    await userEvent.tab();
    await userEvent.tab();
    await userEvent.tab();
    const note = screen.getByRole('textbox', { name: 'Note' });
    expect(note).toHaveFocus();
    expect(note).toHaveValue('');
    expect(note).toHaveAttribute('placeholder', 'What this role is for');
    expect(note).toHaveAccessibleDescription(
      "fast's note describes gpt-5-mini, so it is not copied."
    );
    await userEvent.type(note, 'New purpose');
    await userEvent.click(toggle);
    expect(note).not.toBeVisible();
    await userEvent.keyboard('{Enter}');
    expect(note).toHaveValue('New purpose');
    await userEvent.click(screen.getByRole('radio', { name: /Change fast/ }));
    expect(screen.queryByLabelText('Note')).toBeNull();
    await userEvent.click(screen.getByRole('radio', { name: /New role for/ }));
    await stage();
    expect(onStage.mock.calls[0][0][0]).toMatchObject({ forkFrom: 'fast', note: 'New purpose' });
  });

  it('allows a note-only change on reopening a staged fork and rejects an oversized note', async () => {
    const held = { ...probeRouteChange('chat', other), forkFrom: 'fast', newRole: 'mine' };
    const { onStage } = setup({ ...held, note: 'Original' });
    await openRoute('chat');
    await userEvent.click(screen.getByRole('button', { name: 'Change…' }));
    const note = screen.getByLabelText('Note');
    expect(note).toHaveValue('Original');
    expect(screen.queryByRole('button', { name: 'Done' })).toBeNull();
    fireEvent.change(note, { target: { value: 'é'.repeat(513) } });
    await stage();
    expect(onStage).not.toHaveBeenCalled();
    expect(note).toHaveAttribute('aria-invalid', 'true');
    await userEvent.clear(note);
    await stage();
    // Only the note changed, so the staged change is replaced where it stands:
    // nothing staged, nothing dropped, the same change without its note.
    expect(onStage.mock.calls).toEqual([[[], [], [held]]]);
    expect(onStage.mock.calls[0][2][0]).not.toHaveProperty('note');
  });

  it('names the field in a note error, keeps the fold open while it is fixed and sends no note with a shared change', async () => {
    const { onStage } = setup();
    await openRoute('chat');
    await pickModel('gpt-5');
    const toggle = screen.getByRole('button', { name: 'Change…' });
    await userEvent.click(toggle);
    const note = screen.getByLabelText('Note');
    fireEvent.change(note, { target: { value: 'é'.repeat(513) } });
    // The error now holds the fold open, whatever the toggle says.
    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    // A note that failed validation is not repeated in the summary.
    expect(screen.getByTestId('editor-changes')).not.toHaveTextContent('Note:');
    expect(note).toHaveAccessibleDescription(
      "Enter a note of up to 1024 bytes on one line, without control or format characters. fast's note describes gpt-5-mini, so it is not copied."
    );
    await stage();
    expect(onStage).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent(/^Enter a note of up to 1024 bytes/);
    // Correcting the note must not close the fold behind the field.
    await userEvent.clear(note);
    await userEvent.type(note, 'For the new role');
    expect(note).toBeVisible();
    expect(note).toHaveFocus();
    await userEvent.click(screen.getByRole('radio', { name: /Change fast/ }));
    await stage();
    expect(onStage.mock.calls[0][0][0]).toMatchObject({ changeRole: 'fast' });
    expect(onStage.mock.calls[0][0][0]).not.toHaveProperty('note');
  });

  it('names the note in the summary with what a staged note was, and stages the replacement', async () => {
    const held = {
      ...probeRouteChange('chat', other),
      forkFrom: 'fast',
      newRole: 'mine',
      note: 'Original',
    };
    const { onStage, onUnstagedChange } = setup(held);
    await openRoute('chat');
    const pending = screen.getByTestId('editor-changes');
    expect(pending).toHaveTextContent('Note: “Original”.');
    await userEvent.click(screen.getByRole('button', { name: 'Change…' }));
    const note = screen.getByLabelText('Note');
    await userEvent.clear(note);
    expect(pending).toHaveTextContent('Note: none (was “Original”).');
    await userEvent.type(note, 'Changed');
    expect(pending).toHaveTextContent('Note: “Changed” (was “Original”).');
    expect(onUnstagedChange).toHaveBeenLastCalledWith(routeRowKey('chat'), true);
    await stage();
    expect(onStage.mock.calls).toEqual([[[], [], [{ ...held, note: 'Changed' }]]]);
    expect(held.note).toBe('Original');
    expect(onUnstagedChange).toHaveBeenLastCalledWith(routeRowKey('chat'), false);
  });

  it('clears the note when another role is chosen', async () => {
    setup();
    await openRoute('chat');
    await pickModel('gpt-5');
    await userEvent.click(screen.getByRole('button', { name: 'Change…' }));
    await userEvent.type(screen.getByLabelText('Note'), 'For the first choice');
    // Straight to another shared role: New role… is not the only choice that clears it.
    await userEvent.click(screen.getByRole('button', { name: /Role fast/ }));
    await userEvent.click(
      within(screen.getByRole('listbox', { name: 'Role' })).getByRole('option', { name: /^first/ })
    );
    await pickModel('gpt-5');
    await userEvent.click(screen.getByRole('button', { name: 'Change…' }));
    expect(screen.getByLabelText('Note')).toHaveValue('');
  });

  it('shows a fork the Golem picker staged as staged, and keeps its note field while a note is corrected', async () => {
    // The Golem picker stages a route change that names no role.
    const held = probeRouteChange('chat', other);
    const { onStage } = setup(held);
    await openRoute('chat');
    const staged = screen.getByTestId('editor-changes');
    expect(staged).toHaveTextContent('Staged');
    expect(staged).toHaveTextContent('fast is shared, so chat gets its own role, chat-m.');
    expect(screen.queryByRole('button', { name: 'Done' })).toBeNull();
    // Another model, a note that is too long, then back to the staged model:
    // the note is the only difference left, and clearing it removes that too.
    await pickModel('first-m');
    await userEvent.click(screen.getByRole('button', { name: 'Change…' }));
    const note = screen.getByLabelText('Note');
    fireEvent.change(note, { target: { value: 'é'.repeat(513) } });
    await pickModel('gpt-5');
    expect(note).toHaveAttribute('aria-invalid', 'true');
    await userEvent.clear(note);
    expect(note).toBeVisible();
    expect(note).toHaveFocus();
    expect(screen.getByTestId('editor-changes')).toHaveTextContent('Staged');
    expect(screen.queryByRole('button', { name: 'Done' })).toBeNull();
    // A note alone names the role the picker left for Apply to name.
    await userEvent.type(note, 'Tool routing');
    await stage();
    expect(onStage.mock.calls).toEqual([
      [[], [], [{ ...held, forkFrom: 'fast', newRole: 'chat-m', note: 'Tool routing' }]],
    ]);
  });

  it('shows no fork for a change that names no role and keeps the shared model', async () => {
    // As the Golem picker stages it after adopting a sibling's Think. Apply
    // overrides the shared role for every route on it; it does not fork it.
    const thinker = model({
      role: 'fast',
      routedUseCases: ['agent', 'chat'],
      effectiveCapabilities: ['chat', 'stream', 'thinking'],
      capabilityFacts: listedFacts(['chat', 'stream', 'thinking']),
      exposedCapabilities: ['chat', 'stream', 'thinking'],
    });
    renderRouting({
      models: [thinker, other],
      routes: [
        { useCase: 'chat', role: 'fast' },
        { useCase: 'agent', role: 'fast' },
      ],
      draft: draftWith({ ...probeRouteChange('chat', thinker), thinkMode: 'always' }),
    });
    await openRoute('chat');
    expect(screen.queryByTestId('editor-changes')).toBeNull();
  });

  it('leaves a route with a staged change of its own out of the routes a fork keeps', async () => {
    // The Golem picker stages a route change that names no role.
    setup(probeRouteChange('agent', other));
    await openRoute('chat');
    // Nor does the notice above the summary say the departing route keeps the model.
    const editor = screen.getByRole('group', { name: 'Route chat' });
    expect(editor).not.toHaveTextContent(/agent\s*(and analysis )?keeps?/);
    await pickModel('gpt-5');
    const pending = screen.getByTestId('editor-changes');
    expect(pending).toHaveTextContent('analysis keeps its route.');
    expect(editor).not.toHaveTextContent(/agent\s*(and analysis )?keeps?/);
  });

  it('names only the routes that stay on the model in the notice above the summary', async () => {
    renderRouting({
      models: [model({ routedUseCases: ['analysis', 'chat', 'summarize'] }), other],
      routes: [
        { useCase: 'chat', role: 'chat-role' },
        { useCase: 'summarize', role: 'chat-role' },
        { useCase: 'analysis', role: 'chat-role' },
      ],
      // summarize leaves. analysis has a staged change too, one that keeps the model.
      draft: draftWith(
        { kind: 'route-unassign', useCase: 'summarize' },
        { ...probeRouteChange('analysis', model()), exposedCaps: ['chat'] }
      ),
    });
    await openRoute('chat');
    expect(screen.getByRole('group', { name: 'Route chat' })).toHaveTextContent(
      'chat and analysis run on gpt-5-mini. Picking a different model here changes chat only; analysis keeps gpt-5-mini.'
    );
  });

  it('names no route as keeping the model once the draft changes the shared role itself', async () => {
    renderRouting({
      models: [model({ routedUseCases: ['analysis', 'chat', 'summarize'] }), other],
      routes: [
        { useCase: 'chat', role: 'chat-role' },
        { useCase: 'summarize', role: 'chat-role' },
        { useCase: 'analysis', role: 'chat-role' },
      ],
      // summarize changes chat-role for every route on it, analysis included.
      draft: draftWith({ ...probeRouteChange('summarize', other), changeRole: 'chat-role' }),
    });
    await openRoute('chat');
    expect(screen.getByRole('group', { name: 'Route chat' })).not.toHaveTextContent(
      /keeps? gpt-5-mini/
    );
  });

  it.each([
    [[], 'No fallbacks.'],
    [['small'], 'It falls back only to small (tiny, local).'],
  ] as const)('describes a fork with fallbacks %j', async (fallbacks, expected) => {
    renderRouting({
      models: [
        model({ routedUseCases: ['agent', 'chat'], fallbacks: [...fallbacks] }),
        model({ role: 'small', modelName: 'tiny', provider: 'loopback' }),
        other,
      ],
      providers: [providerRow(), providerRow({ name: 'loopback', classification: 'local' })],
      routes: [
        { useCase: 'chat', role: 'chat-role' },
        { useCase: 'agent', role: 'chat-role' },
      ],
    });
    await openRoute('chat');
    await pickModel('gpt-5');
    const pending = screen.getByTestId('editor-changes');
    expect(pending).toHaveTextContent(expected);
    expect(pending).toHaveTextContent('agent keeps its route.');
    expect(pending).not.toHaveTextContent(/sampling options|note describes/);
  });

  it('names each copied fallback even when it shares the new primary model', async () => {
    setup();
    await openRoute('chat');
    await pickModel('first-m');
    const pending = screen.getByTestId('editor-changes');
    expect(pending).toHaveTextContent(
      'It falls back to first (first-m, hosted), then last (last-m, hosted).'
    );
    expect(pending.textContent?.match(/last-m/g)).toHaveLength(1);
  });

  it('previews the model a sibling edit stages for a copied fallback', async () => {
    setup({ ...probeRouteChange('analysis', other), changeRole: 'first' });
    await openRoute('chat');
    await pickModel('gpt-5');
    expect(screen.getByTestId('editor-changes')).toHaveTextContent('first (gpt-5, hosted)');
  });

  it('lets a staged copy be renamed without changing the model or dirtying it on open', async () => {
    const held = {
      ...probeRouteChange('chat', other),
      forkFrom: 'fast',
      newRole: 'mine',
      note: 'Kept',
    };
    const { onStage, onUnstagedChange } = setup(held);
    await openRoute('chat');
    expect(screen.getByTestId('editor-changes')).toHaveTextContent('Staged');
    expect(screen.queryByRole('button', { name: 'Done' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Change…' }));
    expect(onUnstagedChange).toHaveBeenLastCalledWith(routeRowKey('chat'), false);
    const name = screen.getByLabelText('New role name');
    expect(name).toHaveValue('mine');
    await userEvent.type(name, '-edited');
    expect(screen.getByTestId('editor-changes')).toHaveTextContent('Pending');
    expect(onUnstagedChange).toHaveBeenLastCalledWith(routeRowKey('chat'), true);
    await stage();
    // Only the name changed, so the staged change is replaced where it stands.
    expect(onStage.mock.calls).toEqual([[[], [], [{ ...held, newRole: 'mine-edited' }]]]);
    // The draft's own change is replaced, never edited.
    expect(held.newRole).toBe('mine');
  });

  it('renames a staged new role in place', async () => {
    const held = { ...probeRouteChange('chat', other), newRole: 'fresh' };
    const { onStage } = setup(held);
    await openRoute('chat');
    await userEvent.type(screen.getByLabelText('New role name'), '-x');
    await stage();
    expect(onStage.mock.calls).toEqual([[[], [], [{ ...held, newRole: 'fresh-x' }]]]);
    expect(held.newRole).toBe('fresh');
  });

  it('carries the removal confirmed now, not the one staged, when renaming a staged fork', async () => {
    // Confirmed when the shared role had think tags; it has slots instead now.
    const held = {
      ...probeRouteChange('chat', other),
      forkFrom: 'chat-role',
      newRole: 'mine',
      confirmDrops: ['think_tags' as const],
    };
    const { onStage } = renderRouting({
      models: [model({ routedUseCases: ['agent', 'chat'], hasSlots: true }), other],
      routes: [
        { useCase: 'chat', role: 'chat-role' },
        { useCase: 'agent', role: 'chat-role' },
      ],
      draft: draftWith(held),
    });
    await openRoute('chat');
    await userEvent.click(screen.getByRole('button', { name: 'Change…' }));
    await userEvent.type(screen.getByLabelText('New role name'), '-edited');
    await stage();
    expect(onStage.mock.calls).toEqual([
      [[], [], [{ ...held, newRole: 'mine-edited', confirmDrops: ['slots'] }]],
    ]);
  });

  it('asks for a removal the source role now needs confirmed before renaming a staged fork', async () => {
    // Staged when the shared role had no slots; it has them now.
    const { onStage } = renderRouting({
      models: [model({ routedUseCases: ['agent', 'chat'], hasSlots: true }), other],
      routes: [
        { useCase: 'chat', role: 'chat-role' },
        { useCase: 'agent', role: 'chat-role' },
      ],
      draft: draftWith({
        ...probeRouteChange('chat', other),
        forkFrom: 'chat-role',
        newRole: 'mine',
      }),
    });
    await openRoute('chat');
    await userEvent.click(screen.getByRole('button', { name: 'Change…' }));
    await userEvent.type(screen.getByLabelText('New role name'), '-edited');
    await stage();
    expect(onStage).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent(/Confirm what this change removes/);
    await userEvent.click(screen.getByLabelText('Remove them and continue'));
    await stage();
    expect(onStage.mock.calls[0][0]).toEqual([
      expect.objectContaining({ newRole: 'mine-edited', confirmDrops: ['slots'] }),
    ]);
  });

  it('stages a staged fork again when its exposure changes with its name', async () => {
    const { onStage } = setup({
      ...probeRouteChange('chat', other),
      forkFrom: 'fast',
      newRole: 'mine',
    });
    await openRoute('chat');
    await userEvent.click(screen.getByLabelText('thinking'));
    await userEvent.click(screen.getByRole('button', { name: 'Change…' }));
    await userEvent.type(screen.getByLabelText('New role name'), '-edited');
    await stage();
    expect(onStage.mock.calls[0][0]).toEqual([
      expect.objectContaining({
        forkFrom: 'fast',
        newRole: 'mine-edited',
        exposedCaps: ['chat', 'stream', 'tool_call'],
      }),
    ]);
    expect(onStage.mock.calls[0][2]).toBeUndefined();
  });

  it('shows no fork for a change that names no role on a role only the draft shares', async () => {
    // Apply reads sharing from the applied document, where chat-role has one route.
    renderRouting({
      models: [
        model(),
        other,
        model({ role: 'deep', modelName: 'deep-m', routedUseCases: ['analysis'] }),
      ],
      routes: [
        { useCase: 'chat', role: 'chat-role' },
        { useCase: 'analysis', role: 'deep' },
      ],
      draft: draftWith(probeRouteChange('chat', other), {
        ...probeRouteChange('analysis', model()),
        role: 'chat-role',
      }),
    });
    await openRoute('chat');
    expect(screen.getByRole('group', { name: 'Route chat' })).not.toHaveTextContent(
      'gets its own role'
    );
  });

  it('stages a renamed fork again in full while it awaits review', async () => {
    const held = { ...probeRouteChange('chat', other), forkFrom: 'fast', newRole: 'mine' };
    // A rejected Apply left the change for review: Done asks every question afresh.
    const { onStage } = setupDraft({ ...draftWith(held), needsReview: ['route:chat'] });
    await openRoute('chat');
    await userEvent.click(screen.getByRole('button', { name: 'Change…' }));
    await userEvent.type(screen.getByLabelText('New role name'), '-edited');
    await stage();
    expect(onStage.mock.calls[0][0]).toEqual([
      expect.objectContaining({ forkFrom: 'fast', newRole: 'mine-edited' }),
    ]);
    expect(onStage.mock.calls[0][2]).toBeUndefined();
  });

  it('stages a renamed fork again in full when the chosen card no longer has the staged facts', async () => {
    const picked = probeRouteChange('chat', other);
    const { onStage } = setup({
      ...picked,
      modelFacts: { ...picked.modelFacts, parameters: '7B' },
      forkFrom: 'fast',
      newRole: 'mine',
    });
    await openRoute('chat');
    await pickModel('gpt-5');
    await userEvent.click(screen.getByRole('button', { name: 'Change…' }));
    await userEvent.type(screen.getByLabelText('New role name'), '-edited');
    await stage();
    expect(onStage.mock.calls[0][0]).toEqual([
      expect.objectContaining({ forkFrom: 'fast', newRole: 'mine-edited' }),
    ]);
    expect(onStage.mock.calls[0][0][0].modelFacts).not.toHaveProperty('parameters');
  });

  it('stages a staged fork again when its model changes with its name', async () => {
    const { onStage } = setup({
      ...probeRouteChange('chat', other),
      forkFrom: 'fast',
      newRole: 'mine',
    });
    await openRoute('chat');
    await pickModel('first-m');
    await userEvent.click(screen.getByRole('button', { name: 'Change…' }));
    await userEvent.type(screen.getByLabelText('New role name'), '-edited');
    await stage();
    expect(onStage.mock.calls[0][0]).toEqual([
      expect.objectContaining({
        forkFrom: 'fast',
        newRole: 'mine-edited',
        modelFacts: expect.objectContaining({ model: 'first-m' }),
      }),
    ]);
    expect(onStage.mock.calls[0][2]).toBeUndefined();
  });

  it('lets a staged shared change be switched back to a private copy', async () => {
    const { onStage } = setup({ ...probeRouteChange('chat', other), changeRole: 'fast' });
    await openRoute('chat');
    await userEvent.click(screen.getByRole('button', { name: 'Change…' }));
    expect(screen.getByRole('radio', { name: /Change fast/ })).toBeChecked();
    await userEvent.click(screen.getByRole('radio', { name: /New role for/ }));
    await stage();
    expect(onStage.mock.calls[0][0][0]).toMatchObject({ forkFrom: 'fast', newRole: 'chat-m' });
  });

  it('names direct and fallback routes before an explicit shared change', async () => {
    const { onStage } = setup();
    await openRoute('chat');
    await pickModel('gpt-5');
    await userEvent.click(screen.getByRole('button', { name: 'Change…' }));
    await userEvent.click(screen.getByRole('radio', { name: /Change fast/ }));
    expect(screen.getByRole('button', { name: 'Done' })).toHaveAccessibleDescription(
      /Change fast for chat\s*, agent and analysis/
    );
    await stage();
    expect(onStage.mock.calls[0][0][0]).toMatchObject({ changeRole: 'fast' });
    expect(onStage.mock.calls[0][0][0]).not.toHaveProperty('newRole');
  });
  it('reveals disabled roles and reasons, navigates groups and returns focus on Escape', async () => {
    setup();
    await openRoute('agent');
    const trigger = screen.getByRole('button', { name: /Role fast/ });
    await userEvent.click(trigger);
    const list = screen.getByRole('listbox', { name: 'Role' });
    expect(within(list).queryByRole('option', { name: /first-m/ })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: /roles cannot serve/ }));
    expect(within(list).getByRole('group', { name: 'Fallback only' })).toHaveTextContent(
      'Fallback for fast'
    );
    await userEvent.keyboard('{Home}{Enter}');
    expect(list).toHaveFocus();
    const active = document.getElementById(list.getAttribute('aria-activedescendant')!)!;
    expect(active).toHaveAttribute('aria-disabled', 'true');
    expect(active).toHaveTextContent('lacks tool_call');
    await userEvent.keyboard('{Escape}');
    expect(trigger).toHaveFocus();
    expect(list).not.toBeInTheDocument();
  });
  it('moves a displaced role to Fallback only when its new route still reaches it', async () => {
    const parent = model({ role: 'parent', fallbacks: ['chat-role'], routedUseCases: [] });
    renderRouting({
      models: [
        model({ fallbackFor: ['parent'] }),
        parent,
        model({ ...other, routedUseCases: ['analysis'] }),
      ],
      routes: [
        { useCase: 'chat', role: 'chat-role' },
        { useCase: 'analysis', role: other.role },
      ],
      draft: draftWith({
        kind: 'route',
        useCase: 'chat',
        role: 'parent',
        modelFacts: { provider: parent.provider, model: parent.modelName, type: parent.type },
        capabilityFacts: listedFacts(['chat', 'stream']),
        exposedCaps: ['chat', 'stream'],
        thinkMode: '',
        confirmUnknown: false,
      }),
    });
    await openRoute('analysis');
    await userEvent.click(screen.getByRole('button', { name: /Role other-role/ }));
    const list = within(screen.getByRole('listbox', { name: 'Role' }));
    expect(list.getByRole('group', { name: 'Fallback only' })).toHaveTextContent(
      'Fallback for parent'
    );
    expect(list.getByRole('group', { name: 'Routed' })).not.toHaveTextContent('chat-role');
  });
  it('creates a fresh role with a deduplicated name and no inherited chain', async () => {
    const { onStage } = renderRouting({
      models: [model({ hasSlots: true }), model({ ...other, role: 'chat-m' })],
    });
    await openRoute('chat');
    await userEvent.click(screen.getByRole('button', { name: /Role chat-role/ }));
    await userEvent.keyboard('{End}{Enter}');
    expect(screen.getByLabelText('New role name')).toHaveValue('chat-m-2');
    await stage();
    expect(onStage.mock.calls[0][0][0]).toMatchObject({ newRole: 'chat-m-2' });
    expect(onStage.mock.calls[0][0][0]).not.toHaveProperty('forkFrom');
  });
});
