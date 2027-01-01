import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { RoutingCard } from '../../../components/GolemConfig/RoutingCard';
import { routeRowKey } from '../../../components/GolemConfig/routingRows';
import {
  CAPABILITY_NAMES,
  type CapabilityName,
  type ModelProjection,
  type ProviderProjection,
} from '../../../types/golem';
import {
  cleanDraft,
  projectDraft,
  stageChange,
  KeyVault,
  type Change,
  type RouteChange,
} from '../../../types/golemConfig';
import { expectSpansMatchHeaders, headerLabels } from '../../helpers/tableHeaders';
import { derivedFacts, listedFacts, assertIfEdited } from '../../helpers/capabilityFacts';

const model: ModelProjection = {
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
};

const provider: ProviderProjection = {
  name: 'hosted',
  endpoint: 'https://api.example.com/v1',
  classification: 'remote',
  apiFormat: 'openai-compat',
  credentialState: 'available',
  credentialSource: 'file',
  keyMigratable: false,
};

it('keeps an unstaged route edit mounted when Edit is clicked again', async () => {
  const onUnstagedChange = jest.fn();
  render(
    <RoutingCard
      routes={[{ useCase: 'chat', role: 'chat-role' }]}
      models={[model]}
      providers={[provider]}
      draft={cleanDraft('0'.repeat(64))}
      changes={[]}
      rows={new Map()}
      roleRows={new Map()}
      selectorUseCases={new Map()}
      routeReach={new Map()}
      reachGroups={[]}
      diagnostics={[]}
      editable
      onStage={() => {}}
      onUnstagedChange={onUnstagedChange}
    />
  );

  const edit = screen.getByRole('button', { name: 'Edit route chat' });
  await userEvent.click(edit);
  const editor = screen.getByRole('group', { name: 'Route chat' });
  await userEvent.type(screen.getByLabelText('Filter models'), 'draft-model');
  await userEvent.click(screen.getByRole('option', { name: /Declare "draft-model"/ }));
  const modelName = screen.getByLabelText('Model name');
  await userEvent.type(modelName, '-edited');
  expect(onUnstagedChange).toHaveBeenLastCalledWith(routeRowKey('chat'), true);

  // [C6] Re-query: expanding wrapped the row in a rowgroup keyed differently,
  // so the node captured above is detached.
  const reopened = screen.getByRole('button', { name: 'Edit route chat' });
  await userEvent.click(reopened);

  expect(reopened).toHaveAttribute('aria-expanded', 'true');
  expect(editor).toHaveFocus();
  expect(screen.getByLabelText('Model name')).toBe(modelName);
  expect(modelName).toHaveValue('draft-model-edited');
});

it('keeps an unstaged route assignment mounted when Assign is clicked again', async () => {
  render(
    <RoutingCard
      routes={[{ useCase: 'chat', role: 'chat-role' }]}
      models={[model]}
      providers={[provider]}
      draft={cleanDraft('0'.repeat(64))}
      changes={[]}
      rows={new Map()}
      roleRows={new Map()}
      selectorUseCases={new Map()}
      routeReach={new Map()}
      reachGroups={[]}
      diagnostics={[]}
      editable
      onStage={() => {}}
      onUnstagedChange={() => {}}
    />
  );

  const assign = screen.getByRole('button', { name: 'Assign route embedding' });
  await userEvent.click(assign);
  const editor = screen.getByRole('group', { name: 'Route embedding' });
  await userEvent.selectOptions(screen.getByLabelText('Provider'), 'hosted');
  await userEvent.type(screen.getByLabelText('Filter models'), 'draft-embedding');
  await userEvent.click(screen.getByRole('option', { name: /Declare "draft-embedding"/ }));
  const modelName = screen.getByLabelText('Model name');
  await userEvent.type(modelName, '-edited');
  expect(screen.getByRole('button', { name: 'Done' })).toHaveAttribute('data-unstaged', 'true');

  const reopened = screen.getByRole('button', { name: 'Assign route embedding' });
  await userEvent.click(reopened);

  expect(reopened).toHaveAttribute('aria-expanded', 'true');
  expect(editor).toHaveFocus();
  expect(screen.getByLabelText('Model name')).toBe(modelName);
  expect(modelName).toHaveValue('draft-embedding-edited');
});

describe('route editor Done (firn-ide#284)', () => {
  const baseProps = () => ({
    routes: [{ useCase: 'chat', role: 'chat-role' }],
    models: [model],
    providers: [provider],
    draft: cleanDraft('0'.repeat(64)),
    changes: [],
    rows: new Map(),
    roleRows: new Map(),
    selectorUseCases: new Map(),
    routeReach: new Map(),
    reachGroups: [],
    diagnostics: [],
    editable: true,
    onStage: jest.fn(),
    onUnstagedChange: jest.fn(),
  });

  /**
   * While an editor is open, ModelBand mounts its OWN `role="status"` live
   * region for the filter match count — a second `status` role that makes a
   * plain `getByRole('status')` ambiguous. The card's persistent region is
   * the one that lives outside the routing table; that structural fact,
   * not its text, is what picks it out.
   */
  const announcementRegion = () =>
    screen
      .getAllByRole('status')
      .find((region) => !screen.getAllByRole('table').some((table) => table.contains(region)));

  it.each(['explicit', 'provider'] as const)(
    '[#323] explains the %s source on an incompatible route',
    async (source) => {
      const props = baseProps();
      const facts = listedFacts(['chat', 'stream']);
      facts.evidence[4] = {
        capability: 'tool_call',
        state: 'no',
        source,
        ...(source === 'provider' ? { method: 'ollama-show' } : {}),
      };
      render(
        <RoutingCard
          {...props}
          routes={[{ useCase: 'agent', role: model.role }]}
          models={[{ ...model, modelName: 'gemma4:31b', capabilityFacts: facts }]}
        />
      );
      const status = within(screen.getByTestId('route-row-agent')).getByText('Incompatible');
      expect(status).toHaveTextContent('needs tool_call');
      await userEvent.click(screen.getByRole('button', { name: 'Edit route agent' }));
      const editor = screen.getByRole('group', { name: 'Route agent' });
      const summary = within(editor).getByTestId('route-summary');
      expect(summary).toHaveTextContent('tool_call: no');
      for (const explanation of [status, summary]) {
        if (source === 'provider') {
          expect(explanation).toHaveTextContent('reported by Ollama');
          expect(explanation).not.toHaveTextContent('Add tool_call');
        } else {
          expect(explanation).toHaveTextContent('not listed in the configuration');
          expect(explanation).toHaveTextContent(
            'Add tool_call to capabilities if the model supports it'
          );
        }
      }
    }
  );

  it('closes the editor, restores focus to Edit, and announces from a region that survives', async () => {
    const user = userEvent.setup();
    const props = baseProps();
    render(<RoutingCard {...props} />);

    await user.click(screen.getByRole('button', { name: 'Edit route chat' }));
    // A real edit: Done only appears once something differs from the row.
    await user.click(screen.getByRole('checkbox', { name: /^tool_call/ }));
    await user.click(screen.getByRole('button', { name: 'Done' }));

    expect(props.onStage).toHaveBeenCalledTimes(1);
    // The editor unmounted on success…
    expect(screen.queryByRole('group', { name: 'Route chat' })).not.toBeInTheDocument();
    // …focus landed back on the strip's Edit control…
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Edit route chat' })).toHaveFocus()
    );
    // …and the announcement lives in a region that survived the unmount.
    expect(announcementRegion()).toHaveTextContent('chat model staged: gpt-5-mini');
  });

  it('announces again when the same model is staged twice', async () => {
    const user = userEvent.setup();
    const props = baseProps();
    render(<RoutingCard {...props} />);

    await user.click(screen.getByRole('button', { name: 'Edit route chat' }));
    await user.click(screen.getByRole('checkbox', { name: /^tool_call/ }));
    await user.click(screen.getByRole('button', { name: 'Done' }));
    expect(announcementRegion()).toHaveTextContent('chat model staged: gpt-5-mini');

    // Re-opening the editor EMPTIES the persistent region, so a second staging
    // of the same model is a fresh write the live region actually announces —
    // identical consecutive text is silent to AT (§4.7). (`onStage` is a mock
    // and the draft stays clean, so the reopened editor seeds from the applied
    // model and the same tick is made again.)
    await user.click(screen.getByRole('button', { name: 'Edit route chat' }));
    expect(announcementRegion()).toHaveTextContent('');
    await user.click(screen.getByRole('checkbox', { name: /^tool_call/ }));
    await user.click(screen.getByRole('button', { name: 'Done' }));
    expect(props.onStage).toHaveBeenCalledTimes(2);
    expect(announcementRegion()).toHaveTextContent('chat model staged: gpt-5-mini');
  });

  it('announces again when the editor reopens through an Apply-bar chip (focusRequest)', async () => {
    const user = userEvent.setup();
    const props = baseProps();
    const view = render(<RoutingCard {...props} />);

    await user.click(screen.getByRole('button', { name: 'Edit route chat' }));
    await user.click(screen.getByRole('checkbox', { name: /^tool_call/ }));
    await user.click(screen.getByRole('button', { name: 'Done' }));
    expect(announcementRegion()).toHaveTextContent('chat model staged: gpt-5-mini');

    // The Apply-bar chip path: the WORKSPACE reopens the editor by PROP
    // (focusRequest), never through the Edit button — the live-region reset
    // must fire on this opening path too, or a repeated Done writes identical
    // text the region never announces.
    view.rerender(<RoutingCard {...props} focusRequest={{ changeId: 'route:chat', nonce: 1 }} />);
    expect(announcementRegion()).toHaveTextContent('');
    await user.click(screen.getByRole('checkbox', { name: /^tool_call/ }));
    await user.click(screen.getByRole('button', { name: 'Done' }));
    expect(props.onStage).toHaveBeenCalledTimes(2);
    expect(announcementRegion()).toHaveTextContent('chat model staged: gpt-5-mini');
  });

  it('stripes a changed row and names the applied value it replaces', () => {
    const staged: Change = {
      kind: 'route',
      useCase: 'chat',
      // [C7] `type` is a ModelType ('dense' | 'moe' | 'embedding' | …), never 'chat'.
      modelFacts: { provider: provider.name, model: 'gpt-5', type: model.type },
      capabilityFacts: { caps: ['chat', 'stream'], knownCaps: ['chat', 'stream'] },
      exposedCaps: ['chat', 'stream'],
      thinkMode: '',
      confirmUnknown: false,
    };
    render(
      <RoutingCard
        {...baseProps()}
        draft={{ ...cleanDraft('0'.repeat(64)), changes: [staged] }}
        changes={[staged]}
        rows={
          new Map([
            ['chat', { modified: true, keyStaged: false, needsReview: false, affected: false }],
          ])
        }
      />
    );
    const row = screen.getByTestId('route-row-chat');
    expect(row).toHaveAttribute('data-changed', 'true');
    expect(within(row).getByText('gpt-5')).toBeInTheDocument();
    expect(within(row).getByText(/^was$/i).parentElement).toHaveTextContent(
      `was ${model.modelName}`
    );
    // The provider did not change, so there is exactly ONE was line.
    expect(within(row).getAllByText(/^was$/i)).toHaveLength(1);
  });

  it('stripes a think-only change without inventing a was line', () => {
    // [C23] The stripe follows the projected row marker; WAS lines follow applied-value
    // differences.
    const staged: Change = {
      kind: 'route',
      useCase: 'chat',
      modelFacts: { provider: provider.name, model: model.modelName, type: model.type },
      capabilityFacts: model.capabilityFacts,
      exposedCaps: model.exposedCapabilities,
      // [C7] `'on'` is not a ThinkMode ('' | 'none' | 'always' | 'toggle' | 'auto').
      thinkMode: 'always',
      confirmUnknown: false,
    };
    render(
      <RoutingCard
        {...baseProps()}
        draft={{ ...cleanDraft('0'.repeat(64)), changes: [staged] }}
        changes={[staged]}
        rows={
          new Map([
            ['chat', { modified: true, keyStaged: false, needsReview: false, affected: false }],
          ])
        }
      />
    );
    const row = screen.getByTestId('route-row-chat');
    expect(row).toHaveAttribute('data-changed', 'true');
    expect(within(row).getAllByText(/^was$/i)).toHaveLength(1);
    expect(within(row).getByText(/^was$/i).parentElement).toHaveTextContent(
      `was ${model.thinkMode === '' ? '—' : model.thinkMode}`
    );
  });

  it('a chip jump opens the editor and focuses the Model field', async () => {
    const { rerender } = render(<RoutingCard {...baseProps()} focusRequest={null} />);
    rerender(<RoutingCard {...baseProps()} focusRequest={{ changeId: 'route:chat', nonce: 1 }} />);
    expect(await screen.findByLabelText('Filter models')).toHaveFocus();
    expect(screen.getByTestId('route-row-chat')).toHaveAttribute('data-flash');
  });

  it('re-flashes the same row when the chip is clicked again', async () => {
    // [K4] A second jump inside the 1.4s window set the SAME flash value, React bailed
    // out of the render, and the row the user asked for twice flashed once. The
    // request's nonce rides along so the landing is a new value every time.
    const { rerender } = render(<RoutingCard {...baseProps()} focusRequest={null} />);
    rerender(<RoutingCard {...baseProps()} focusRequest={{ changeId: 'route:chat', nonce: 1 }} />);
    const first = screen.getByTestId('route-row-chat').getAttribute('data-flash');
    expect(first).not.toBeNull();
    rerender(<RoutingCard {...baseProps()} focusRequest={{ changeId: 'route:chat', nonce: 2 }} />);
    expect(screen.getByTestId('route-row-chat').getAttribute('data-flash')).not.toBe(first);
  });

  it('stripes and flashes a defined-model row a role chip jumps to', async () => {
    // [X11] A `role-remove` chip is the ONLY handle a staged role removal has; the row
    // it lands on must carry the same staged-change stripe and landing flash every
    // other jump target does.
    const unrouted = { ...model, role: 'spare', routedUseCases: [], removable: true };
    const props = () => ({
      ...baseProps(),
      models: [model, unrouted],
      roleRows: new Map([
        ['spare', { modified: true, keyStaged: false, needsReview: false, affected: false }],
      ]),
    });
    const { rerender } = render(<RoutingCard {...props()} focusRequest={null} />);
    const row = screen.getByTestId('defined-model-row-spare');
    expect(row).toHaveAttribute('data-changed', 'true');
    expect(row).not.toHaveAttribute('data-flash');

    rerender(<RoutingCard {...props()} focusRequest={{ changeId: 'role:spare', nonce: 1 }} />);
    await waitFor(() =>
      expect(screen.getByTestId('defined-model-row-spare')).toHaveAttribute('data-flash')
    );
    expect(screen.getByTestId('defined-model-row-spare')).toHaveFocus();
    // The route rows keep their own namespace: a `role:` jump never flashes `route:chat`.
    expect(screen.getByTestId('route-row-chat')).not.toHaveAttribute('data-flash');
  });

  it('leaves a jump inert while the card cannot be edited', () => {
    // [A1] The shared boundary: a standing request must never open editable controls.
    const { rerender } = render(
      <RoutingCard {...baseProps()} editable={false} focusRequest={null} />
    );
    rerender(
      <RoutingCard
        {...baseProps()}
        editable={false}
        focusRequest={{ changeId: 'route:chat', nonce: 1 }}
      />
    );
    expect(screen.queryByRole('group', { name: 'Route chat' })).toBeNull();
  });

  it('keeps a refused Done expanded with its refusal', async () => {
    const user = userEvent.setup();
    const props = baseProps();
    // An unbound use case with nothing chosen: Done must refuse and stay open.
    // `embedding` is a known use case (routeUseCases unions Firn's known use
    // cases with the authored ones) that this fixture leaves OUT of `routes`,
    // so RoutingCard's `byUseCase.get('embedding') ?? null` resolves to null
    // and the row renders the Assign control rather than Edit.
    props.routes = [{ useCase: 'chat', role: 'chat-role' }];
    render(<RoutingCard {...props} />);

    await user.click(screen.getByRole('button', { name: /assign route embedding/i }));
    // Done appears once something differs (a provider chosen, no model yet).
    await user.selectOptions(screen.getByLabelText('Provider'), 'hosted');
    await user.click(screen.getByRole('button', { name: 'Done' }));

    expect(props.onStage).not.toHaveBeenCalled();
    expect(screen.getByRole('group', { name: 'Route embedding' })).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(/choose a model/i);
  });
});

// ---------------------------------------------------------------------------
// Wave 4b (firn-ide#315) → wave 6: a selector-wide change reaches its sibling
// rows, and each reached row says HOW (edited / same model / fallback).
// ---------------------------------------------------------------------------

// Shared by the sibling-reach and #344 role-line suites below.
const thinking = (over: Partial<ModelProjection> = {}): ModelProjection => ({
  ...model,
  effectiveCapabilities: ['chat', 'stream', 'thinking'],
  capabilityFacts: listedFacts(['chat', 'stream', 'thinking']),
  exposedCapabilities: ['chat', 'stream', 'thinking'],
  thinkMode: 'auto',
  ...over,
});
const change = (over: Partial<RouteChange> = {}): RouteChange =>
  assertIfEdited(
    {
      kind: 'route',
      useCase: 'chat',
      modelFacts: { provider: 'hosted', model: 'gpt-5-mini', type: 'dense' },
      capabilityFacts: { caps: ['chat', 'stream', 'thinking'], knownCaps: [...CAPABILITY_NAMES] },
      exposedCaps: ['chat', 'stream', 'thinking'],
      thinkMode: 'always',
      confirmUnknown: false,
      ...over,
    },
    over
  );
/** Exactly what the workspace hands over: the projection of the staged changes. */
const renderProjected = (
  routes: { useCase: string; role: string }[],
  models: ModelProjection[],
  ...staged: Change[]
) => {
  const draft = staged.reduce(
    (current, next) => stageChange(current, next, new KeyVault(new Map())),
    cleanDraft('0'.repeat(64))
  );
  const projected = projectDraft({ routes, models }, draft);
  render(
    <RoutingCard
      routes={routes}
      models={models}
      providers={[provider]}
      draft={draft}
      changes={projected.changes}
      rows={projected.routeRows}
      roleRows={projected.roleRows}
      selectorUseCases={projected.selectorUseCases}
      routeReach={projected.routeReach}
      reachGroups={projected.reachGroups}
      diagnostics={[]}
      editable
      onStage={() => {}}
      onUnstagedChange={() => {}}
    />
  );
};

describe('selector-wide siblings (firn-ide#315, wave 6 reach)', () => {
  // Two roles on ONE provider+model: one selector, so an override reaches both.
  const twoRoles = [
    { useCase: 'chat', role: 'chat-role' },
    { useCase: 'summarize', role: 'summarize-role' },
  ];
  const twoRoleModels = [
    thinking({ routedUseCases: ['chat'] }),
    thinking({ role: 'summarize-role', routedUseCases: ['summarize'] }),
  ];
  const sentence = (row: HTMLElement) => within(row).queryByTestId('reach-sentence');
  const statusOf = (row: HTMLElement, label: string) =>
    within(row).getByText(label).closest('[data-tone]');

  it('paints a selector-wide think change on the sibling row as the same model, with its own was line', () => {
    renderProjected(twoRoles, twoRoleModels, change());
    const sibling = screen.getByTestId('route-row-summarize');
    expect(sibling).toHaveAttribute('data-changed', 'true');
    expect(sibling).toHaveAttribute('data-mark', 'same-model');
    // The incoming value is staged, not applied: amber italic.
    expect(within(sibling).getByText('always').tagName).toBe('EM');
    expect(within(sibling).getByText(/^was$/i).parentElement).toHaveTextContent('was auto');
    expect(statusOf(sibling, 'Modified')).toHaveAttribute('data-tone', 'warn');
    expect(statusOf(sibling, 'Modified')).toHaveTextContent('model changes');
    // The model did not change — it is the same selector — so there is exactly one was line…
    expect(within(sibling).getAllByText(/^was$/i)).toHaveLength(1);
    // …the row says why it changes, in words, without a capabilities row (no caps delta)…
    expect(sentence(sibling)).toHaveTextContent('Same model as chat — Think becomes always.');
    expect(within(sibling).queryByText('Capabilities')).not.toBeInTheDocument();
    // …and the edited row names what its model also serves.
    const edited = screen.getByTestId('route-row-chat');
    expect(edited).toHaveAttribute('data-mark', 'edited');
    expect(sentence(edited)).toHaveTextContent(
      'You edited this route. The model also serves summarize.'
    );
    expect(within(edited).queryByText(/also affects/)).not.toBeInTheDocument();
    expect(statusOf(edited, 'Modified')).toHaveTextContent('edited here');
    expect(within(edited).getByText(/^was$/i).parentElement).toHaveTextContent('was auto');
  });

  it('reads the sibling as Incompatible and strikes the capability it loses', () => {
    // summarize's override narrows the selector to chat + thinking: chat loses stream.
    renderProjected(
      twoRoles,
      twoRoleModels,
      change({ useCase: 'summarize', exposedCaps: ['chat', 'thinking'] })
    );
    const sibling = screen.getByTestId('route-row-chat');
    expect(sibling).toHaveAttribute('data-mark', 'same-model');
    expect(within(sibling).getByText('Incompatible')).toBeInTheDocument();
    // Applied caps plain, the removed one struck: chat · − stream · thinking.
    const pills = within(sibling).getByRole('list', { name: 'Capabilities' });
    expect(
      within(pills)
        .getAllByRole('listitem')
        .map((pill) => pill.textContent)
    ).toEqual(['chat', '− stream', 'thinking']);
    expect(within(pills).getByText('− stream').tagName).toBe('DEL');
    // A removal is staged too: it wears the legend's amber italic, as `+` does (#345).
    expect(within(pills).getByText('− stream')).toHaveClass('stagedValue');
    // The eyebrow is a visual echo; the list is named for AT by its own label.
    expect(within(sibling).getByText('Capabilities')).toHaveAttribute('aria-hidden', 'true');
    // An override writes Think selector-wide too: both deltas, one sentence.
    expect(sentence(sibling)).toHaveTextContent(
      'Same model as summarize — capabilities belong to the model, so it loses stream, and Think becomes always.'
    );
  });

  it('paints a joining change onto the sibling for the status verdict but not for think', () => {
    // summarize retargets onto chat's selector (summarize-role serves only summarize,
    // so it is a retarget, not an override): the capability override becomes the
    // selector's truth, but think is written to summarize's role alone — chat keeps
    // its own (empty) think.
    const models = [
      thinking({ modelName: 'gpt-5', thinkMode: '' }),
      thinking({ role: 'summarize-role', routedUseCases: ['summarize'] }),
    ];
    renderProjected(
      twoRoles,
      models,
      change({
        useCase: 'summarize',
        modelFacts: { provider: 'hosted', model: 'gpt-5', type: 'dense' },
        exposedCaps: ['chat', 'thinking'],
        thinkMode: 'always',
      })
    );
    const sibling = screen.getByTestId('route-row-chat');
    expect(sibling).toHaveAttribute('data-changed', 'true');
    expect(sibling).toHaveAttribute('data-mark', 'same-model');
    // The capability override reaches the selector: chat loses stream.
    expect(within(sibling).getByText('Incompatible')).toBeInTheDocument();
    // Think does not: no `always`, no was line, and the sentence says caps only.
    expect(within(sibling).queryByText('always')).not.toBeInTheDocument();
    expect(within(sibling).queryByText(/^was$/i)).not.toBeInTheDocument();
    expect(sentence(sibling)).toHaveTextContent(
      'Same model as summarize — capabilities belong to the model, so it loses stream.'
    );
    // The joining row paints its staged model as a staged value; its two WAS lines
    // are the model it leaves and the Think it changes.
    const edited = screen.getByTestId('route-row-summarize');
    expect(within(edited).getByText('gpt-5').tagName).toBe('EM');
    expect(
      within(edited)
        .getAllByText(/^was$/i)
        .map((was) => was.parentElement?.textContent)
    ).toEqual(['was gpt-5-mini', 'was auto']);
  });

  it('does not treat a same-name, different-facts change as an override', () => {
    // Same provider+model as chat's role but different parameters: the backend
    // classifies that as a retarget (sameModelFacts is the full tuple), so no
    // SetRoleOverrides runs and summarize keeps its own (empty) think.
    const models = [
      thinking({ parameters: '7b' }),
      thinking({ role: 'summarize-role', routedUseCases: ['summarize'], thinkMode: '' }),
    ];
    renderProjected(twoRoles, models, change());
    const sibling = screen.getByTestId('route-row-summarize');
    // [W6] The join asserts the exposure the selector already has and its Think
    // lands on its own role: nothing changes for summarize, so it is not marked.
    expect(sibling).not.toHaveAttribute('data-changed');
    expect(sibling).not.toHaveAttribute('data-mark');
    expect(sentence(sibling)).toBeNull();
    expect(within(sibling).queryByText('always')).not.toBeInTheDocument();
    expect(within(sibling).queryByText(/^was$/i)).not.toBeInTheDocument();
    expect(within(sibling).getByText('Ready')).toBeInTheDocument();
    // Contrast: the edited row is marked.
    expect(screen.getByTestId('route-row-chat')).toHaveAttribute('data-mark', 'edited');
  });

  it('leaves a fork sibling on its applied values, unmarked', () => {
    // chat and summarize share ONE role; retargeting chat forks it (spec 5.2b) and
    // summarize keeps gpt-5-mini — confirmation-only, so no mark at all.
    const sharedRole = [
      { useCase: 'chat', role: 'chat-role' },
      { useCase: 'summarize', role: 'chat-role' },
    ];
    const models = [
      thinking({ routedUseCases: ['chat', 'summarize'] }),
      thinking({ role: 'other-role', modelName: 'gpt-5', routedUseCases: [], thinkMode: '' }),
    ];
    renderProjected(
      sharedRole,
      models,
      change({ modelFacts: { provider: 'hosted', model: 'gpt-5', type: 'dense' } })
    );
    const sibling = screen.getByTestId('route-row-summarize');
    expect(within(sibling).getByText('gpt-5-mini')).toBeInTheDocument();
    expect(within(sibling).getByText('auto')).toBeInTheDocument();
    expect(within(sibling).queryByText(/^was$/i)).not.toBeInTheDocument();
    expect(sibling).not.toHaveAttribute('data-changed');
    expect(sibling).not.toHaveAttribute('data-mark');
    expect(sentence(sibling)).toBeNull();
    // The edited row: staged model as a staged value, and nothing else is reached
    // (other-role already exposes what the change asserts).
    const edited = screen.getByTestId('route-row-chat');
    expect(edited).toHaveAttribute('data-mark', 'edited');
    expect(within(edited).getByText('gpt-5').tagName).toBe('EM');
    expect(sentence(edited)).toHaveTextContent(/^You edited this route\.$/);
    expect(within(edited).queryByText(/also affects/)).not.toBeInTheDocument();
  });

  it('marks a route reached only through its fallback chain as Affected, on its own values', () => {
    // completion resolves to gpt-coder and falls back to chat-role (chat-role lists it).
    // chat's override adds tool_call: completion's own row keeps every value.
    const routes = [
      { useCase: 'chat', role: 'chat-role' },
      { useCase: 'completion', role: 'coder-role' },
    ];
    const models = [
      thinking({ routedUseCases: ['chat', 'completion'] }),
      thinking({ role: 'coder-role', modelName: 'gpt-coder', routedUseCases: ['completion'] }),
    ];
    renderProjected(
      routes,
      models,
      change({ exposedCaps: ['chat', 'stream', 'thinking', 'tool_call'], thinkMode: 'auto' })
    );
    const reached = screen.getByTestId('route-row-completion');
    expect(reached).toHaveAttribute('data-mark', 'fallback');
    expect(reached).not.toHaveAttribute('data-changed');
    expect(within(reached).getByText('gpt-coder')).toBeInTheDocument();
    expect(within(reached).queryByText(/^was$/i)).not.toBeInTheDocument();
    expect(within(reached).queryByRole('list', { name: 'Capabilities' })).not.toBeInTheDocument();
    expect(statusOf(reached, 'Affected')).toHaveAttribute('data-tone', 'info');
    expect(statusOf(reached, 'Affected')).toHaveTextContent('fallback changes');
    expect(sentence(reached)).toHaveTextContent(
      "gpt-5-mini is in this route's fallback chain — it will now have tool_call."
    );
    // The edited row: the added capability is a staged value; the sentence names the fallback.
    const edited = screen.getByTestId('route-row-chat');
    const pills = within(edited).getByRole('list', { name: 'Capabilities' });
    // Canonical capability order, added pill in place: tool_call precedes thinking.
    expect(
      within(pills)
        .getAllByRole('listitem')
        .map((pill) => pill.textContent)
    ).toEqual(['chat', 'stream', '+ tool_call', 'thinking']);
    expect(within(pills).getByText('+ tool_call').tagName).toBe('EM');
    expect(sentence(edited)).toHaveTextContent(
      'You edited this route. The model is the fallback for completion.'
    );
  });

  it('keeps a staged unassignment on its stripe with no reach mark', () => {
    renderProjected(twoRoles, twoRoleModels, { kind: 'route-unassign', useCase: 'chat' });
    const row = screen.getByTestId('route-row-chat');
    expect(row).toHaveAttribute('data-changed', 'true');
    expect(row).not.toHaveAttribute('data-mark');
    expect(sentence(row)).toBeNull();
    expect(within(row).getByText(/^was$/i).parentElement).toHaveTextContent('was gpt-5-mini');
    // §3.3: No model outranks Modified; the stripe and the WAS line carry the staging.
    expect(within(row).getByText('No model')).toBeInTheDocument();
  });

  it('names what an unchanged model also serves, and yields to the staged model', () => {
    const sharedRole = [
      { useCase: 'chat', role: 'chat-role' },
      { useCase: 'completion', role: 'chat-role' },
      { useCase: 'summarize', role: 'chat-role' },
    ];
    const models = [thinking({ routedUseCases: ['chat', 'completion', 'summarize'] })];
    renderProjected(
      sharedRole,
      models,
      change({
        useCase: 'summarize',
        modelFacts: { provider: 'hosted', model: 'gpt-5', type: 'dense' },
      })
    );
    // Names visible, no count, no hover: chat's applied model also serves completion.
    // summarize is staged AWAY from it, so naming it would describe a routing Apply
    // undoes.
    expect(
      within(screen.getByTestId('route-row-chat')).getByText('Model also serves completion')
    ).toBeInTheDocument();
    expect(screen.queryByText(/shared with/)).not.toBeInTheDocument();
    // The row staged onto another model paints THAT model: the old coupling is suppressed.
    expect(
      within(screen.getByTestId('route-row-summarize')).queryByText(/Model also serves/)
    ).not.toBeInTheDocument();
  });

  it('keeps the coupling fact where the reach sentence does not name it: edited and same-model rows', () => {
    // chat-role serves chat, completion and summarize. chat re-asserts the selector's own
    // exposure: nothing else changes, the sentence has no siblings to name — but the
    // model still serves the others, and the editor asked for consent about them.
    const sharedRole = [
      { useCase: 'chat', role: 'chat-role' },
      { useCase: 'completion', role: 'chat-role' },
      { useCase: 'summarize', role: 'chat-role' },
    ];
    renderProjected(
      sharedRole,
      [thinking({ routedUseCases: ['chat', 'completion', 'summarize'] })],
      change({ thinkMode: 'auto' })
    );
    const edited = screen.getByTestId('route-row-chat');
    expect(sentence(edited)).toHaveTextContent(/^You edited this route\.$/);
    expect(
      within(edited).getByText('Model also serves completion and summarize')
    ).toBeInTheDocument();
    // With a real Think change the siblings are same-model rows: the edited row's
    // sentence names them (no marker), and a same-model row's sentence names the
    // edited route, so ITS marker names only the rest.
    cleanup();
    renderProjected(
      sharedRole,
      [thinking({ routedUseCases: ['chat', 'completion', 'summarize'] })],
      change()
    );
    const chat = screen.getByTestId('route-row-chat');
    expect(sentence(chat)).toHaveTextContent('The model also serves completion and summarize.');
    expect(within(chat).queryByText(/Model also serves/)).not.toBeInTheDocument();
    const sibling = screen.getByTestId('route-row-summarize');
    expect(sentence(sibling)).toHaveTextContent('Same model as chat — Think becomes always.');
    expect(within(sibling).getByText('Model also serves completion')).toBeInTheDocument();
  });

  it('keeps the review detail on a reached row and drops it under a replaced source', () => {
    const routes = [
      { useCase: 'chat', role: 'chat-role' },
      { useCase: 'completion', role: 'coder-role' },
    ];
    const models = [
      thinking({ routedUseCases: ['chat', 'completion'] }),
      thinking({ role: 'coder-role', modelName: 'gpt-coder', routedUseCases: ['completion'] }),
    ];
    const staged = change({ exposedCaps: ['chat', 'stream', 'thinking', 'tool_call'] });
    const draft = stageChange(cleanDraft('0'.repeat(64)), staged, new KeyVault(new Map()));
    const reviewed = { ...draft, needsReview: ['route:chat'] };
    const projected = projectDraft({ routes, models }, reviewed);
    const props = {
      routes,
      models,
      providers: [provider],
      changes: projected.changes,
      rows: projected.routeRows,
      roleRows: projected.roleRows,
      selectorUseCases: projected.selectorUseCases,
      routeReach: projected.routeReach,
      reachGroups: projected.reachGroups,
      diagnostics: [],
      editable: true,
      onStage: () => {},
      onUnstagedChange: () => {},
    };
    const { unmount } = render(<RoutingCard {...props} draft={reviewed} />);
    // Needs review outranks Affected, but the row still says how it is reached.
    expect(statusOf(screen.getByTestId('route-row-completion'), 'Needs review')).toHaveTextContent(
      'fallback changes'
    );
    unmount();
    // A blank source paints every populated row Modified; a fallback row must not then
    // contradict itself with `fallback changes`. (No review this time.)
    const blank = { ...draft, source: { kind: 'blank' as const } };
    const plain = projectDraft({ routes, models }, blank);
    render(
      <RoutingCard
        {...props}
        draft={blank}
        rows={plain.routeRows}
        roleRows={plain.roleRows}
        routeReach={plain.routeReach}
        reachGroups={plain.reachGroups}
      />
    );
    const reached = screen.getByTestId('route-row-completion');
    expect(statusOf(reached, 'Modified')).not.toHaveTextContent('fallback changes');
    expect(within(reached).queryByText('Affected')).not.toBeInTheDocument();
  });

  it("tells a fallback row only what ITS chain's role changes, and marks an unrouted role", () => {
    // chat-role (chat; completion falls back to it) gains tool_call. spare-role, a defined
    // model nothing routes on the same selector, shares the selector's exposure (one
    // explicit override, folded) but Thinks '' — so it gains tool_call AND its Think
    // flips to auto. completion's chain meets chat-role only: no Think clause.
    const routes = [
      { useCase: 'chat', role: 'chat-role' },
      { useCase: 'completion', role: 'coder-role' },
    ];
    const models = [
      thinking({ routedUseCases: ['chat', 'completion'] }),
      thinking({ role: 'coder-role', modelName: 'gpt-coder', routedUseCases: ['completion'] }),
      thinking({ role: 'spare-role', routedUseCases: [], removable: true, thinkMode: '' }),
    ];
    renderProjected(
      routes,
      models,
      change({ exposedCaps: ['chat', 'stream', 'thinking', 'tool_call'], thinkMode: 'auto' })
    );
    expect(sentence(screen.getByTestId('route-row-completion'))).toHaveTextContent(
      "gpt-5-mini is in this route's fallback chain — it will now have tool_call."
    );
    // Its OWN values change, so it reads Modified — Affected is reserved for rows
    // whose values stay — with the same sub-line a same-model route row carries.
    const spare = screen.getByTestId('defined-model-row-spare-role');
    expect(statusOf(spare, 'Modified')).toHaveAttribute('data-tone', 'warn');
    expect(statusOf(spare, 'Modified')).toHaveTextContent('model changes');
    expect(within(spare).queryByText('Affected')).not.toBeInTheDocument();
    // …with the same stripe and tint a same-model route row carries.
    expect(spare).toHaveAttribute('data-changed', 'true');
    expect(spare).toHaveAttribute('data-mark', 'same-model');
  });

  it('keeps the model-changes sub-line on a role row that is also staged for removal', () => {
    const routes = [{ useCase: 'chat', role: 'chat-role' }];
    const models = [
      thinking({ routedUseCases: ['chat'] }),
      thinking({ role: 'spare-role', routedUseCases: [], removable: true, thinkMode: '' }),
    ];
    renderProjected(
      routes,
      models,
      change({ exposedCaps: ['chat', 'stream', 'thinking', 'tool_call'], thinkMode: 'auto' }),
      { kind: 'role-remove', role: 'spare-role' }
    );
    const spare = screen.getByTestId('defined-model-row-spare-role');
    expect(statusOf(spare, 'Modified')).toHaveTextContent('model changes');
    expect(screen.getByRole('button', { name: /Unstage removal/ })).toBeInTheDocument();
    // The removal is the stronger fact: its stripe stays at full strength, so the
    // same-model mark (which dims the stripe) is not applied alongside it.
    expect(spare).toHaveAttribute('data-changed', 'true');
    expect(spare).not.toHaveAttribute('data-mark');
  });

  it('keeps the model-changes sub-line on a role row under review', () => {
    const routes = [{ useCase: 'chat', role: 'chat-role' }];
    const models = [
      thinking({ routedUseCases: ['chat'] }),
      thinking({ role: 'spare-role', routedUseCases: [], removable: true, thinkMode: '' }),
    ];
    const staged = change({ exposedCaps: ['chat', 'stream', 'thinking', 'tool_call'] });
    const draft = stageChange(cleanDraft('0'.repeat(64)), staged, new KeyVault(new Map()));
    const reviewed = { ...draft, needsReview: ['route:chat'] };
    const projected = projectDraft({ routes, models }, reviewed);
    render(
      <RoutingCard
        routes={routes}
        models={models}
        providers={[provider]}
        draft={reviewed}
        changes={projected.changes}
        rows={projected.routeRows}
        roleRows={projected.roleRows}
        selectorUseCases={projected.selectorUseCases}
        routeReach={projected.routeReach}
        reachGroups={projected.reachGroups}
        diagnostics={[]}
        editable
        onStage={() => {}}
        onUnstagedChange={() => {}}
      />
    );
    const spare = screen.getByTestId('defined-model-row-spare-role');
    expect(statusOf(spare, 'Needs review')).toHaveTextContent('model changes');
  });

  it('keeps naming a fallback-reached sibling staged elsewhere, and drops an unassigned one', () => {
    // completion is routed to coder-role and falls back to chat-role. Staging it onto
    // gpt-6 retargets coder-role, which KEEPS its fallbacks: chat's model still serves
    // completion after Apply, so chat's marker keeps naming it.
    const routes = [
      { useCase: 'chat', role: 'chat-role' },
      { useCase: 'completion', role: 'coder-role' },
    ];
    const models = [
      thinking({ routedUseCases: ['chat', 'completion'] }),
      thinking({ role: 'coder-role', modelName: 'gpt-coder', routedUseCases: ['completion'] }),
    ];
    renderProjected(
      routes,
      models,
      change({
        useCase: 'completion',
        modelFacts: { provider: 'hosted', model: 'gpt-6', type: 'dense' },
      })
    );
    expect(
      within(screen.getByTestId('route-row-chat')).getByText('Model also serves completion')
    ).toBeInTheDocument();
    // Contrast: an unassigned sibling leaves every chain.
    cleanup();
    renderProjected(routes, models, { kind: 'route-unassign', useCase: 'completion' });
    expect(
      within(screen.getByTestId('route-row-chat')).queryByText(/Model also serves/)
    ).not.toBeInTheDocument();
  });

  it('shows the legend for a reached row, and not for a lone unassign', () => {
    // A staged unassign marks a row without any reach: nothing the legend explains is
    // on screen.
    renderProjected(twoRoles, twoRoleModels, { kind: 'route-unassign', useCase: 'chat' });
    expect(screen.queryByText(/staged, not applied/)).not.toBeInTheDocument();
    cleanup();
    renderProjected(twoRoles, twoRoleModels, change());
    const legend = screen.getByText(/staged, not applied/);
    expect(legend).toHaveTextContent('Modified');
    expect(legend).toHaveTextContent('Affected');
  });

  it('shows the legend under a replaced source, where every row reads Modified', () => {
    render(
      <RoutingCard
        routes={twoRoles}
        models={twoRoleModels}
        providers={[provider]}
        draft={{ ...cleanDraft('0'.repeat(64)), source: { kind: 'blank' } }}
        changes={[]}
        rows={new Map()}
        roleRows={new Map()}
        selectorUseCases={new Map()}
        routeReach={new Map()}
        reachGroups={[]}
        diagnostics={[]}
        editable
        onStage={() => {}}
        onUnstagedChange={() => {}}
      />
    );
    expect(screen.getByText(/staged, not applied/)).toBeInTheDocument();
  });
});

describe('a join that writes no capability list (#512)', () => {
  // embedding runs on shared-model through an embedding-typed role, chat on a
  // model of its own; neither role holds an explicit list.
  const routes = [
    { useCase: 'chat', role: 'chat-role' },
    { useCase: 'embedding', role: 'embed-role' },
  ];
  const derivedDense: CapabilityName[] = ['chat', 'generate', 'stream'];
  const models: ModelProjection[] = [
    {
      ...model,
      modelName: 'chat-model',
      effectiveCapabilities: derivedDense,
      capabilityFacts: listedFacts(derivedDense),
      exposedCapabilities: derivedDense,
    },
    {
      ...model,
      role: 'embed-role',
      modelName: 'shared-model',
      type: 'embedding',
      effectiveCapabilities: ['embed'],
      capabilityFacts: listedFacts(['embed']),
      exposedCapabilities: ['embed'],
      routedUseCases: ['embedding'],
    },
  ];
  /** chat moves onto shared-model, declared Dense with `exposedCaps`. */
  const join = (exposedCaps: CapabilityName[]) =>
    change({
      modelFacts: { provider: 'hosted', model: 'shared-model', type: 'dense' },
      capabilityFacts: { caps: exposedCaps, knownCaps: [...CAPABILITY_NAMES] },
      exposedCaps,
      thinkMode: '',
    });

  it('leaves the unchanged route on the shared model with its own capabilities', () => {
    // The exposure is what Dense derives and nothing on the selector holds a
    // list, so Apply sends no override: embedding keeps embed.
    renderProjected(routes, models, join(derivedDense));
    const row = screen.getByTestId('route-row-embedding');
    expect(within(row).queryByText('Incompatible')).not.toBeInTheDocument();
    expect(within(row).getByText('Ready')).toBeInTheDocument();
  });

  it('still reads the route Incompatible when the join asserts a list', () => {
    // An exposure Dense does not derive is sent as a selector-wide list.
    renderProjected(routes, models, join(['chat', 'stream']));
    const row = screen.getByTestId('route-row-embedding');
    expect(within(row).getByText('Incompatible')).toBeInTheDocument();
    expect(row).toHaveTextContent('needs embed');
  });

  it('[#459] reads a hand-declared dense join on an embedding model by the type it brings', () => {
    // #512's shared join: chat joins embed-model as dense with exactly what
    // dense derives, writing no list. go-llm's type answers are the union over
    // the roles, dense included, so chat is answered: never "Not verified".
    const embedder: ModelProjection = {
      ...model,
      role: 'embed-role',
      modelName: 'embed-model',
      type: 'embedding',
      effectiveCapabilities: ['embed'],
      capabilityFacts: derivedFacts(['embed']),
      exposedCapabilities: ['embed'],
      routedUseCases: ['embedding'],
    };
    renderProjected(
      [
        { useCase: 'embedding', role: 'embed-role' },
        { useCase: 'chat', role: 'chat-role' },
      ],
      [embedder, { ...model, routedUseCases: ['chat'] }],
      change({
        useCase: 'chat',
        modelFacts: { provider: 'hosted', model: 'embed-model', type: 'dense' },
        capabilityFacts: { caps: derivedDense, knownCaps: derivedDense },
        exposedCaps: derivedDense,
        assertCapabilities: undefined,
        thinkMode: '',
      })
    );
    const row = screen.getByTestId('route-row-chat');
    expect(within(row).queryByText('Not verified')).not.toBeInTheDocument();
    expect(within(row).getByText('Modified')).toBeInTheDocument();
  });

  it('[#459] reads a staged route Ready again once the departure that took its list is withdrawn', () => {
    // planning was staged onto shared-model while agent's departure took the
    // list (so it carries the unlisted facts); the departure is withdrawn.
    // The list answers again: the row reads it, not the facts it was staged with.
    const agentList: CapabilityName[] = ['chat', 'stream', 'tool_call'];
    const open = { caps: derivedDense, knownCaps: derivedDense };
    const owner: ModelProjection = {
      ...model,
      role: 'agent-role',
      modelName: 'shared-model',
      effectiveCapabilities: agentList,
      capabilityFacts: listedFacts(agentList),
      unlistedFacts: open,
      exposedCapabilities: agentList,
      capabilityOverride: agentList,
      routedUseCases: ['agent'],
    };
    const planner: ModelProjection = {
      ...model,
      role: 'plan-role',
      modelName: 'plan-model',
      routedUseCases: ['planning'],
    };
    renderProjected(
      [
        { useCase: 'agent', role: 'agent-role' },
        { useCase: 'planning', role: 'plan-role' },
      ],
      [owner, planner],
      change({
        useCase: 'planning',
        modelFacts: { provider: 'hosted', model: 'shared-model', type: 'dense' },
        capabilityFacts: { caps: [...derivedDense], knownCaps: [...derivedDense] },
        exposedCaps: derivedDense,
        assertCapabilities: undefined,
        thinkMode: '',
      })
    );
    const row = screen.getByTestId('route-row-planning');
    expect(within(row).queryByText('Not verified')).not.toBeInTheDocument();
  });

  it('[#459] reads a staged route Not verified once a later departure takes its list away', () => {
    // planning was staged onto shared-model while agent-role's list (tool_call
    // yes) was there; agent is staged away after. The staged row reads what
    // the model answers without the list, not the facts it was staged with.
    const agentList: CapabilityName[] = ['chat', 'stream', 'tool_call'];
    const open = { caps: derivedDense, knownCaps: derivedDense };
    const owner: ModelProjection = {
      ...model,
      role: 'agent-role',
      modelName: 'shared-model',
      effectiveCapabilities: agentList,
      capabilityFacts: listedFacts(agentList),
      unlistedFacts: open,
      exposedCapabilities: agentList,
      capabilityOverride: agentList,
      routedUseCases: ['agent'],
    };
    const planner: ModelProjection = {
      ...model,
      role: 'plan-role',
      modelName: 'plan-model',
      routedUseCases: ['planning'],
    };
    renderProjected(
      [
        { useCase: 'agent', role: 'agent-role' },
        { useCase: 'planning', role: 'plan-role' },
      ],
      [owner, planner],
      change({
        useCase: 'planning',
        modelFacts: { provider: 'hosted', model: 'shared-model', type: 'dense' },
        capabilityFacts: { caps: agentList, knownCaps: [...CAPABILITY_NAMES] },
        exposedCaps: agentList,
        assertCapabilities: undefined,
        thinkMode: '',
      }),
      change({
        useCase: 'agent',
        modelFacts: { provider: 'hosted', model: 'agent-model', type: 'dense' },
        capabilityFacts: { caps: agentList, knownCaps: [...CAPABILITY_NAMES] },
        exposedCaps: agentList,
        thinkMode: '',
      })
    );
    const row = screen.getByTestId('route-row-planning');
    expect(within(row).getByText('Not verified')).toBeInTheDocument();
  });

  it.each(['primary', 'fallback'])(
    '[#459] marks a %s that loses verification even when the exposed ticks stay the same',
    (position) => {
      const shared: ModelProjection = {
        ...model,
        modelName: 'shared-model',
        effectiveCapabilities: derivedDense,
        exposedCapabilities: derivedDense,
        capabilityFacts: listedFacts(derivedDense),
        unlistedFacts: { caps: [], knownCaps: [] },
      };
      const owner = {
        ...shared,
        role: 'analysis-role',
        capabilityOverride: derivedDense,
        routedUseCases: ['analysis'],
      };
      const primary = { ...model, role: 'primary', fallbacks: [shared.role] };
      renderProjected(
        [
          { useCase: 'analysis', role: owner.role },
          { useCase: 'chat', role: position === 'primary' ? shared.role : primary.role },
        ],
        position === 'primary' ? [shared, owner] : [shared, owner, primary],
        change({
          useCase: 'analysis',
          modelFacts: { provider: 'hosted', model: 'other-model', type: 'dense' },
          capabilityFacts: { caps: derivedDense, knownCaps: derivedDense },
          exposedCaps: derivedDense,
          assertCapabilities: undefined,
          thinkMode: '',
        })
      );
      const row = screen.getByTestId('route-row-chat');
      const status = within(row).getByText('Not verified');
      expect(status).toHaveAttribute('data-tone', 'bad');
      expect(status).toHaveTextContent(
        position === 'primary' ? 'needs chat, stream' : 'fallback chat-role needs chat, stream'
      );
    }
  );

  it('[#459] keeps a definite agent failure visible when its fallback loses verification', () => {
    const list: CapabilityName[] = ['chat', 'stream', 'tool_call'];
    const fallback = {
      ...model,
      role: 'backup',
      modelName: 'shared-model',
      capabilityFacts: listedFacts(list),
      exposedCapabilities: list,
      unlistedFacts: { caps: [], knownCaps: [] },
      routedUseCases: ['agent'],
    };
    renderProjected(
      [
        { useCase: 'agent', role: 'primary' },
        { useCase: 'analysis', role: 'owner' },
      ],
      [
        { ...model, role: 'primary', routedUseCases: ['agent'], fallbacks: ['backup'] },
        fallback,
        { ...fallback, role: 'owner', capabilityOverride: list, routedUseCases: ['analysis'] },
      ],
      change({
        useCase: 'analysis',
        modelFacts: { provider: 'hosted', model: 'other-model', type: 'dense' },
      })
    );
    const row = screen.getByTestId('route-row-agent');
    expect(within(row).getByText('Incompatible')).toHaveTextContent('needs tool_call');
  });

  it('[#459] prioritizes a definite no over an earlier unverified fallback after list loss', () => {
    const fallback = (role: string, knownCaps: CapabilityName[]): ModelProjection => ({
      ...model,
      role,
      modelName: role,
      effectiveCapabilities: derivedDense,
      exposedCapabilities: derivedDense,
      capabilityFacts: listedFacts(derivedDense),
      unlistedFacts: { caps: [], knownCaps },
    });
    const first = fallback('unknown', []);
    const second = fallback('refused', ['stream']);
    const owner = (m: ModelProjection, useCase: string) => ({
      ...m,
      role: useCase,
      capabilityOverride: derivedDense,
      routedUseCases: [useCase],
    });
    const move = (useCase: string) =>
      change({
        useCase,
        modelFacts: { provider: 'hosted', model: `new-${useCase}`, type: 'dense' },
        capabilityFacts: { caps: derivedDense, knownCaps: derivedDense },
        exposedCaps: derivedDense,
        assertCapabilities: undefined,
        thinkMode: '',
      });
    renderProjected(
      [
        { useCase: 'chat', role: model.role },
        { useCase: 'analysis', role: 'analysis' },
        { useCase: 'summarize', role: 'summarize' },
      ],
      [
        { ...model, fallbacks: [first.role, second.role] },
        first,
        second,
        owner(first, 'analysis'),
        owner(second, 'summarize'),
      ],
      move('analysis'),
      move('summarize')
    );
    const row = screen.getByTestId('route-row-chat');
    expect(within(row).getByText('Incompatible')).toHaveTextContent(
      'fallback refused needs chat, stream'
    );
  });

  it('[#459] reads a route Not verified once the selector loses the only list it ran on', () => {
    // agent's role holds shared-model's only list; planning's role derives and
    // shows that list. agent moving to its own model takes the list along, so
    // what the list answered is open again: tool_call has no other answer.
    const agentList: CapabilityName[] = ['chat', 'stream', 'tool_call'];
    const onShared = (role: string, useCase: string, list?: CapabilityName[]): ModelProjection => ({
      ...model,
      role,
      modelName: 'shared-model',
      effectiveCapabilities: list ?? derivedDense,
      capabilityFacts: listedFacts(agentList),
      exposedCapabilities: agentList,
      ...(list === undefined ? {} : { capabilityOverride: list }),
      routedUseCases: [useCase],
    });
    renderProjected(
      [
        { useCase: 'agent', role: 'agent-role' },
        { useCase: 'planning', role: 'plan-role' },
      ],
      [onShared('agent-role', 'agent', agentList), onShared('plan-role', 'planning')],
      change({
        useCase: 'agent',
        modelFacts: { provider: 'hosted', model: 'agent-model', type: 'dense' },
        capabilityFacts: { caps: agentList, knownCaps: [...CAPABILITY_NAMES] },
        exposedCaps: agentList,
        thinkMode: '',
      })
    );
    const row = screen.getByTestId('route-row-planning');
    expect(within(row).getByText('Not verified')).toBeInTheDocument();
    expect(within(row).queryByText('Incompatible')).not.toBeInTheDocument();
    expect(row).toHaveTextContent('tool_call');
  });
});

// ---------------------------------------------------------------------------
// Wave 4d: a defined model can be routed from its own row.
// ---------------------------------------------------------------------------

describe('Defined models — Assign (wave 4d)', () => {
  const spare: ModelProjection = {
    ...model,
    role: 'spare',
    modelName: 'spare-m',
    routedUseCases: [],
    removable: true,
  };
  const props = () => ({
    routes: [{ useCase: 'chat', role: 'chat-role' }],
    models: [model, spare],
    providers: [provider],
    draft: cleanDraft('0'.repeat(64)),
    changes: [],
    rows: new Map(),
    roleRows: new Map(),
    selectorUseCases: new Map(),
    routeReach: new Map(),
    reachGroups: [],
    diagnostics: [],
    editable: true,
    onStage: jest.fn(),
    onUnstagedChange: jest.fn(),
  });
  // Assign opens the route editor preselected by role identity.
  const assign = () => screen.getByRole('button', { name: 'Assign… model spare-m, role spare' });
  const list = () => screen.getByRole('listbox', { name: 'Assign spare-m to' });
  let reveal: jest.SpyInstance | undefined;
  afterEach(() => {
    reveal?.mockRestore();
    reveal = undefined;
  });
  const optionNamed = (useCase: string) => {
    const option = within(list())
      .getAllByRole('option')
      .find((candidate) => within(candidate).queryByText(useCase) !== null);
    if (option === undefined) throw new Error(`no option ${useCase}`);
    return option;
  };

  it.each([true, false])(
    'judges Assign eligibility from staged exposure (eligible: %s)',
    async (eligible) => {
      const narrow = ['chat', 'stream'] as const;
      const wide = ['chat', 'stream', 'tool_call'] as const;
      const p = props();
      const target = { ...spare, exposedCapabilities: [...(eligible ? narrow : wide)] };
      const change: RouteChange = {
        kind: 'route',
        useCase: 'chat',
        modelFacts: { provider: 'hosted', model: spare.modelName, type: 'dense' },
        capabilityFacts: spare.capabilityFacts,
        exposedCaps: [...(eligible ? wide : narrow)],
        // [#459] The other route's checklist was edited: it asserts this set.
        assertCapabilities: [...(eligible ? wide : narrow)],
        thinkMode: '',
        confirmUnknown: false,
      };
      const draft = stageChange(p.draft, change, new KeyVault(new Map()));
      const models = [model, target];
      const projected = projectDraft({ routes: p.routes, models }, draft);
      render(
        <RoutingCard
          {...p}
          models={models}
          draft={draft}
          changes={projected.changes}
          rows={projected.routeRows}
          selectorUseCases={projected.selectorUseCases}
          routeReach={projected.routeReach}
          reachGroups={projected.reachGroups}
        />
      );
      await userEvent.click(assign());
      const option = optionNamed('agent');
      if (eligible) {
        expect(option).not.toHaveAttribute('aria-disabled');
        await userEvent.click(option);
        expect(screen.getByRole('checkbox', { name: /^tool_call/ })).toBeChecked();
        await userEvent.click(screen.getByRole('button', { name: 'Done' }));
        expect(p.onStage).toHaveBeenCalledTimes(1);
        expect(p.onStage.mock.calls[0][0][0].exposedCaps).toEqual(wide);
      } else {
        expect(option).toHaveAttribute('aria-disabled', 'true');
        expect(option).toHaveTextContent('agent needs tool_call');
        await userEvent.click(option);
        expect(screen.queryByRole('group', { name: 'Route agent' })).not.toBeInTheDocument();
      }
    }
  );

  it('[#459] judges Assign on what the model answers once the draft takes its list away', async () => {
    // chat-role holds spare-m's only list (tool_call yes) and routes chat;
    // chat is staged away, so spare-m answers what it says without a list:
    // no tool_call. agent is not offered, as the picker would not offer it.
    const p = props();
    const list: CapabilityName[] = ['chat', 'stream', 'tool_call'];
    const open = {
      caps: ['chat', 'generate', 'stream'] as CapabilityName[],
      knownCaps: ['chat', 'generate', 'stream'] as CapabilityName[],
    };
    const owner: ModelProjection = {
      ...model,
      modelName: 'spare-m',
      effectiveCapabilities: list,
      capabilityFacts: listedFacts(list),
      unlistedFacts: open,
      exposedCapabilities: list,
      capabilityOverride: list,
      routedUseCases: ['chat'],
    };
    const target: ModelProjection = {
      ...spare,
      effectiveCapabilities: ['chat', 'generate', 'stream'],
      capabilityFacts: listedFacts(list),
      unlistedFacts: open,
      exposedCapabilities: list,
    };
    const away: RouteChange = {
      kind: 'route',
      useCase: 'chat',
      modelFacts: { provider: 'hosted', model: 'elsewhere', type: 'dense' },
      capabilityFacts: { caps: ['chat', 'stream'], knownCaps: [...CAPABILITY_NAMES] },
      exposedCaps: ['chat', 'stream'],
      thinkMode: '',
      confirmUnknown: false,
    };
    const draft = stageChange(p.draft, away, new KeyVault(new Map()));
    const models = [owner, target];
    const projected = projectDraft({ routes: p.routes, models }, draft);
    render(
      <RoutingCard
        {...p}
        models={models}
        draft={draft}
        changes={projected.changes}
        rows={projected.routeRows}
        selectorUseCases={projected.selectorUseCases}
        routeReach={projected.routeReach}
        reachGroups={projected.reachGroups}
      />
    );
    await userEvent.click(assign());
    expect(optionNamed('agent')).toHaveAttribute('aria-disabled', 'true');
    expect(optionNamed('agent')).toHaveTextContent('agent needs tool_call');
  });

  it('[#459] keeps an untouched open editor on what the model holds as the draft moves', async () => {
    // Assign opens analysis on spare-m while agent-role still owns its list;
    // agent is staged away while that editor stays open. Done, untouched,
    // must follow the draft: no assertion of the list that left.
    const p = { ...props(), routes: [{ useCase: 'agent', role: 'chat-role' }] };
    const list: CapabilityName[] = ['chat', 'stream', 'tool_call'];
    const derived: CapabilityName[] = ['chat', 'generate', 'stream'];
    const open = { caps: derived, knownCaps: derived };
    const owner: ModelProjection = {
      ...model,
      modelName: 'spare-m',
      effectiveCapabilities: list,
      capabilityFacts: listedFacts(list),
      unlistedFacts: open,
      exposedCapabilities: list,
      capabilityOverride: list,
      routedUseCases: ['agent'],
    };
    const target: ModelProjection = {
      ...spare,
      effectiveCapabilities: derived,
      capabilityFacts: listedFacts(list),
      unlistedFacts: open,
      exposedCapabilities: list,
    };
    const models = [owner, target];
    const away: RouteChange = {
      kind: 'route',
      useCase: 'agent',
      modelFacts: { provider: 'hosted', model: 'elsewhere', type: 'dense' },
      capabilityFacts: { caps: list, knownCaps: [...CAPABILITY_NAMES] },
      exposedCaps: list,
      thinkMode: '',
      confirmUnknown: false,
    };
    const card = (draft: ReturnType<typeof cleanDraft>) => {
      const projected = projectDraft({ routes: p.routes, models }, draft);
      return (
        <RoutingCard
          {...p}
          models={models}
          draft={draft}
          changes={projected.changes}
          rows={projected.routeRows}
          selectorUseCases={projected.selectorUseCases}
          routeReach={projected.routeReach}
          reachGroups={projected.reachGroups}
        />
      );
    };
    const { rerender } = render(card(p.draft));
    await userEvent.click(assign());
    await userEvent.click(optionNamed('analysis'));
    expect(screen.getByLabelText(/^tool_call/)).toBeChecked();
    rerender(card(stageChange(p.draft, away, new KeyVault(new Map()))));
    expect(screen.getByLabelText(/^tool_call/)).not.toBeChecked();
    await userEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(p.onStage).toHaveBeenCalledTimes(1);
    const sent = p.onStage.mock.calls[0][0][0] as RouteChange;
    expect(sent.exposedCaps).toEqual(derived);
    expect(sent.assertCapabilities).toBeUndefined();
  });

  it('[#459] asserts nothing for an untouched Assign onto a model whose list leaves', async () => {
    // chat-role holds spare-m's only list and agent is staged away. Assigning
    // analysis to spare-m opens its editor on what spare-m holds after the
    // draft (what it derives), so Done stages no list: the departed owner's
    // set is never asserted on the user's behalf. (agent leaves before the
    // analysis join in stable-id order, so no lock.)
    const p = { ...props(), routes: [{ useCase: 'agent', role: 'chat-role' }] };
    const list: CapabilityName[] = ['chat', 'stream', 'tool_call'];
    const derived: CapabilityName[] = ['chat', 'generate', 'stream'];
    const open = { caps: derived, knownCaps: derived };
    const owner: ModelProjection = {
      ...model,
      modelName: 'spare-m',
      effectiveCapabilities: list,
      capabilityFacts: listedFacts(list),
      unlistedFacts: open,
      exposedCapabilities: list,
      capabilityOverride: list,
      routedUseCases: ['agent'],
    };
    const target: ModelProjection = {
      ...spare,
      effectiveCapabilities: derived,
      capabilityFacts: listedFacts(list),
      unlistedFacts: open,
      exposedCapabilities: list,
    };
    const away: RouteChange = {
      kind: 'route',
      useCase: 'agent',
      modelFacts: { provider: 'hosted', model: 'elsewhere', type: 'dense' },
      capabilityFacts: { caps: ['chat', 'stream'], knownCaps: [...CAPABILITY_NAMES] },
      exposedCaps: ['chat', 'stream'],
      thinkMode: '',
      confirmUnknown: false,
    };
    const draft = stageChange(p.draft, away, new KeyVault(new Map()));
    const models = [owner, target];
    const projected = projectDraft({ routes: p.routes, models }, draft);
    render(
      <RoutingCard
        {...p}
        models={models}
        draft={draft}
        changes={projected.changes}
        rows={projected.routeRows}
        selectorUseCases={projected.selectorUseCases}
        routeReach={projected.routeReach}
        reachGroups={projected.reachGroups}
      />
    );
    await userEvent.click(assign());
    await userEvent.click(optionNamed('analysis'));
    await userEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(p.onStage).toHaveBeenCalledTimes(1);
    const sent = p.onStage.mock.calls[0][0][0] as RouteChange;
    expect(sent.exposedCaps).toEqual(derived);
    expect(sent.assertCapabilities).toBeUndefined();
  });

  // #348: the band's description joins it through `.subgroup + .empty`, an
  // adjacency the stylesheet cannot see. Anything rendered between the two
  // would leave the description outside the band, silently.
  it('renders the Defined models description as the heading’s next sibling', () => {
    render(<RoutingCard {...props()} />);
    const heading = screen.getByRole('heading', { name: 'Defined models' });
    expect(heading).toHaveClass('subgroup');
    expect(heading.nextElementSibling).toHaveClass('empty');
    expect(heading.nextElementSibling?.textContent).toMatch(/^A role names a model/);
  });

  it('labels the role cell in the record form, so a role and a use case never read alike', () => {
    render(<RoutingCard {...props()} />);
    const row = screen.getByTestId('defined-model-row-spare');
    expect(within(row).getByText('Role')).toHaveAttribute('aria-hidden', 'true');
    expect(within(row).getByText('spare')).toBeInTheDocument();
  });

  it('lists every use case with the same verdict the picker gives, and focuses the list', async () => {
    const user = userEvent.setup();
    render(<RoutingCard {...props()} />);
    // An inline disclosure, not a popup: expanded + controls say everything.
    expect(assign()).not.toHaveAttribute('aria-haspopup');
    expect(assign()).toHaveAttribute('aria-expanded', 'false');

    await user.click(assign());
    expect(assign()).toHaveAttribute('aria-expanded', 'true');
    expect(assign()).toHaveAttribute('aria-controls', list().id);
    expect(list()).toHaveFocus();
    expect(within(list()).getAllByRole('option')).toHaveLength(5);
    // spare-m declares chat + stream: agent and planning need tool_call, embedding
    // needs embed — the same clause the picker's blocked card carries.
    expect(optionNamed('agent')).toHaveAttribute('aria-disabled', 'true');
    expect(within(optionNamed('agent')).getByText('agent needs tool_call')).toBeInTheDocument();
    expect(within(optionNamed('embedding')).getByText('embedding needs embed')).toBeInTheDocument();
    expect(
      within(optionNamed('planning')).getByText('planning needs tool_call')
    ).toBeInTheDocument();
    expect(optionNamed('chat')).not.toHaveAttribute('aria-disabled');
    // #493: analysis has chat's floor, which spare-m meets.
    expect(optionNamed('analysis')).not.toHaveAttribute('aria-disabled');
    // The open row and its list are one outlined group, keyed apart from the bare row (C6).
    expect(screen.getByTestId('defined-model-row-spare').parentElement).toHaveAttribute(
      'role',
      'rowgroup'
    );
  });

  it('opens the chosen use case editor on this model, as an unstaged edit', async () => {
    const user = userEvent.setup();
    const p = props();
    render(<RoutingCard {...p} />);
    await user.click(assign());
    await user.click(optionNamed('chat'));

    // The list closed and chat's editor opened on spare-m…
    expect(screen.queryByRole('listbox', { name: 'Assign spare-m to' })).not.toBeInTheDocument();
    expect(assign()).toHaveAttribute('aria-expanded', 'false');
    const editor = screen.getByRole('group', { name: 'Route chat' });
    await waitFor(() => expect(editor).toHaveFocus());
    expect(screen.getByTestId('model-detail')).toHaveAttribute('data-state', 'selected');
    expect(screen.getByTestId('model-detail')).toHaveTextContent('spare-m');
    // [#293] The route still runs its applied model until Apply, and says so.
    const grid = within(within(editor).getByRole('listbox', { name: 'Models for chat' }));
    expect(grid.getByRole('option', { selected: true })).toHaveTextContent('spare-m');
    expect(grid.getByText('assigned').closest('[role="option"]')).toHaveAttribute(
      'aria-selected',
      'false'
    );
    // …as an edit waiting for Done, not a committed state.
    expect(screen.getByRole('button', { name: 'Done' })).toHaveAttribute('data-unstaged', 'true');
    expect(p.onUnstagedChange).toHaveBeenLastCalledWith(routeRowKey('chat'), true);

    await user.click(screen.getByRole('button', { name: 'Done' }));
    expect(p.onStage).toHaveBeenCalledTimes(1);
    expect(p.onStage.mock.calls[0][0][0].role).toBe('spare');
    expect(p.onStage.mock.calls[0][0][0].modelFacts.model).toBe('spare-m');
    expect(p.onStage.mock.calls[0][0][0].useCase).toBe('chat');
  });

  it('rejoins the staged role, its chain and the displaced unused role', () => {
    const p = props();
    const mine = { ...spare, description: 'spare note', fallbacks: ['secondary'] };
    const secondary = { ...model, role: 'secondary', modelName: 'second', routedUseCases: [] };
    const draft = stageChange(
      p.draft,
      {
        kind: 'route',
        useCase: 'chat',
        role: 'spare',
        modelFacts: { provider: mine.provider, model: mine.modelName, type: mine.type },
        capabilityFacts: mine.capabilityFacts,
        exposedCaps: mine.exposedCapabilities,
        thinkMode: mine.thinkMode,
        confirmUnknown: false,
      },
      new KeyVault(new Map())
    );
    const models = [model, mine, secondary];
    const projected = projectDraft({ ...p, models }, draft);
    render(
      <RoutingCard
        {...p}
        models={models}
        draft={draft}
        changes={projected.changes}
        rows={projected.routeRows}
        routeReach={projected.routeReach}
      />
    );
    const row = within(screen.getByTestId('route-row-chat'));
    expect(row.getByTestId('route-role')).toHaveTextContent(/role spare.*was chat-role/);
    expect(row.getByTestId('route-chain')).toHaveTextContent('Falls back to secondary');
    expect(screen.getByTestId('defined-model-row-chat-role')).toHaveAccessibleName(
      /Routed from chat until Apply · Remove becomes available after Apply/
    );
    expect(screen.queryByTestId('defined-model-row-spare')).toBeNull();
    expect(screen.queryByTestId('defined-model-row-secondary')).toBeNull();
  });

  it('walks the list with the arrows, closes on Escape and returns focus to Assign', async () => {
    const user = userEvent.setup();
    // jsdom has no layout: the reveal is asserted through a spy on the setup
    // file's no-op, restored after the test so later suites keep the no-op.
    reveal = jest.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(() => {});
    render(<RoutingCard {...props()} />);
    await user.click(assign());
    const options = within(list()).getAllByRole('option');
    // The first ENABLED use case (analysis) is active on open; agent is index 0 and disabled.
    expect(list()).toHaveAttribute('aria-activedescendant', options[1].id);
    await user.keyboard('{ArrowDown}');
    expect(list()).toHaveAttribute('aria-activedescendant', options[2].id);
    // The cursor is revealed on mount and on every move (the list scrolls past 320px).
    expect(reveal).toHaveBeenCalledTimes(2);
    expect(reveal).toHaveBeenLastCalledWith({ block: 'nearest' });
    await user.keyboard('{End}');
    expect(list()).toHaveAttribute('aria-activedescendant', options[4].id);
    await user.keyboard('{Home}');
    expect(list()).toHaveAttribute('aria-activedescendant', options[0].id);
    // Enter on a disabled use case is a no-op: the list stays.
    await user.keyboard('{Enter}');
    expect(list()).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('listbox', { name: 'Assign spare-m to' })).not.toBeInTheDocument();
    await waitFor(() => expect(assign()).toHaveFocus());
  });

  it('chooses the active use case with Enter', async () => {
    const user = userEvent.setup();
    render(<RoutingCard {...props()} />);
    await user.click(assign());
    await user.keyboard('{Enter}'); // analysis is active on open
    expect(screen.getByRole('group', { name: 'Route analysis' })).toBeInTheDocument();
    expect(screen.getByTestId('model-detail')).toHaveTextContent('spare-m');
  });

  it('disables a use case whose editor is already open', async () => {
    const user = userEvent.setup();
    render(<RoutingCard {...props()} />);
    await user.click(screen.getByRole('button', { name: 'Edit route chat' }));
    await user.click(assign());
    expect(optionNamed('chat')).toHaveAttribute('aria-disabled', 'true');
    expect(within(optionNamed('chat')).getByText('editor open')).toBeInTheDocument();
  });

  it('offers no Assign while the configuration is not editable', () => {
    render(<RoutingCard {...props()} editable={false} />);
    expect(screen.queryByRole('button', { name: /Assign… model/ })).not.toBeInTheDocument();
  });

  it('offers no Assign while the row is staged for removal', () => {
    const removal = { modified: true, keyStaged: false, needsReview: false, affected: false };
    const { rerender } = render(
      <RoutingCard {...props()} roleRows={new Map([['spare', removal]])} />
    );
    expect(
      screen.queryByRole('button', { name: 'Assign… model spare-m, role spare' })
    ).not.toBeInTheDocument();
    rerender(<RoutingCard {...props()} />);
    expect(assign()).toBeInTheDocument();
  });

  it('leaves a list closed by Remove closed once the removal is unstaged', async () => {
    const user = userEvent.setup();
    const p = props();
    const removal = { modified: true, keyStaged: false, needsReview: false, affected: false };
    const { rerender } = render(<RoutingCard {...p} />);
    await user.click(assign());
    expect(list()).toHaveFocus();

    await user.click(screen.getByRole('button', { name: 'Remove model role spare' }));
    expect(p.onStage).toHaveBeenLastCalledWith([{ kind: 'role-remove', role: 'spare' }], []);
    rerender(<RoutingCard {...p} roleRows={new Map([['spare', removal]])} />);
    expect(screen.queryByRole('listbox', { name: 'Assign spare-m to' })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Unstage removal of model role spare' }));
    expect(p.onStage).toHaveBeenLastCalledWith([], ['role:spare']);
    rerender(<RoutingCard {...p} />);
    // The row is assignable again, but the list the removal closed stays closed:
    // a remount would take focus from the control the user just pressed.
    expect(screen.queryByRole('listbox', { name: 'Assign spare-m to' })).not.toBeInTheDocument();
    expect(assign()).toHaveAttribute('aria-expanded', 'false');
    expect(document.activeElement?.closest('[role="listbox"]')).toBeNull();
  });

  it('drops the preselect with the editor: after Cancel, Edit reopens on the row itself', async () => {
    const user = userEvent.setup();
    const p = props();
    render(<RoutingCard {...p} />);
    await user.click(assign());
    await user.click(optionNamed('chat'));
    expect(screen.getByTestId('model-detail')).toHaveTextContent('spare-m');

    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await user.click(screen.getByRole('button', { name: 'Edit route chat' }));
    expect(screen.getByTestId('model-detail')).toHaveTextContent('gpt-5-mini');
    // Nothing differs from the row: Close alone, no Done.
    expect(screen.queryByRole('button', { name: 'Done' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument();
    expect(p.onStage).not.toHaveBeenCalled();
  });

  it('keeps a preselect an unstaged edit over a row that already holds a staged change', async () => {
    const user = userEvent.setup();
    const p = props();
    const staged: RouteChange = {
      kind: 'route',
      useCase: 'chat',
      modelFacts: { provider: 'hosted', model: 'gpt-5', type: 'dense' },
      capabilityFacts: { caps: ['chat', 'stream'], knownCaps: [...CAPABILITY_NAMES] },
      exposedCaps: ['chat', 'stream'],
      thinkMode: '',
      confirmUnknown: false,
    };
    const draft = stageChange(p.draft, staged, new KeyVault(new Map()));
    const projected = projectDraft({ routes: p.routes, models: p.models }, draft);
    render(
      <RoutingCard
        {...p}
        draft={draft}
        changes={projected.changes}
        rows={projected.routeRows}
        selectorUseCases={projected.selectorUseCases}
        routeReach={projected.routeReach}
        reachGroups={projected.reachGroups}
      />
    );
    await user.click(assign());
    await user.click(optionNamed('chat'));
    // The editor opens on spare-m, but the row's baseline is the STAGED change:
    // the preselect reads as unstaged until Done, and Cancel leaves the staging alone.
    expect(screen.getByTestId('model-detail')).toHaveTextContent('spare-m');
    expect(screen.getByRole('button', { name: 'Done' })).toHaveAttribute('data-unstaged', 'true');
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(p.onStage).not.toHaveBeenCalled();
    expect(within(screen.getByTestId('route-row-chat')).getByText('gpt-5')).toBeInTheDocument();
  });

  it('spans the open Assign list across every header column (#318)', async () => {
    render(<RoutingCard {...props()} />);
    await userEvent.click(assign());
    expect(expectSpansMatchHeaders()).toBe(1);
  });

  it('names each table’s columns, Actions for assistive technology only (#318)', () => {
    render(<RoutingCard {...props()} />);
    const route = ['Use case', 'Provider', 'Model', 'Think', 'Status', '(Actions)'];
    expect(headerLabels()).toEqual([route, route, ['Role', 'Provider', 'Model', '(Actions)']]);
  });
});

// #344: a routing row names the role it runs through, so a profile whose role
// shares a use case's name (the live-gate sandbox: use case `agent` runs through
// role `fast`, while a role NAMED `agent` sits unrouted in Defined models) no
// longer reads as a contradiction between the two tables.
describe('the role a routing row runs through (#344)', () => {
  const fast: ModelProjection = {
    ...model,
    role: 'fast',
    modelName: 'qwen3.6:35b-a3b',
    routedUseCases: ['agent'],
  };
  const unroutedAgent: ModelProjection = {
    ...model,
    role: 'agent',
    modelName: 'gemma4:31b',
    routedUseCases: [],
    removable: true,
  };
  /** The row's role line, found by its label: `<small><b>role</b> {name}</small>`. */
  const roleLine = (row: HTMLElement) => within(row).queryByText('role')?.parentElement ?? null;

  it('names the role beneath the use case, apart from a role that shares the use case name', () => {
    renderProjected([{ useCase: 'agent', role: 'fast' }], [fast, unroutedAgent]);
    const row = screen.getByTestId('route-row-agent');
    const line = roleLine(row);
    expect(line?.tagName).toBe('SMALL');
    // Un-normalised: the label, ONE space and the name are the line's only text.
    // The space is a text node, not margin: a screen reader reads text, and a
    // margin alone would run the two together ("rolefast").
    expect(line?.textContent).toBe('role fast');
    // It sits in the use-case cell, under the use case it qualifies: #490
    // labels agent by the consumer Firn has, its key beneath.
    const cell = line?.closest('[role="cell"]');
    expect(cell?.firstChild?.textContent).toBe('Golem chat and commit messages');
    expect(cell?.childNodes[1]?.textContent).toBe('agent');
    // The role named like the use case is still the Defined models row it was.
    expect(
      within(screen.getByTestId('defined-model-row-agent')).getByText('agent')
    ).toBeInTheDocument();
  });

  it('keeps the role line on an open row', async () => {
    renderProjected([{ useCase: 'agent', role: 'fast' }], [fast]);
    await userEvent.click(screen.getByRole('button', { name: 'Edit route agent' }));
    expect(roleLine(screen.getByTestId('route-row-agent'))?.textContent).toBe('role fast');
  });

  it('prints no role line where the row shows no model', () => {
    // A route naming a role with no model entry: the model cell already names
    // the role ("role ghost has no model"), so a second line would repeat it.
    // An unrouted use case has no role at all.
    renderProjected([{ useCase: 'chat', role: 'ghost' }], [fast]);
    expect(roleLine(screen.getByTestId('route-row-chat'))).toBeNull();
    expect(
      within(screen.getByTestId('route-row-chat')).getByText(/role ghost has no model/)
    ).toBeInTheDocument();
    expect(roleLine(screen.getByTestId('route-row-embedding'))).toBeNull();
  });

  it('keeps the role for an override on the same model', () => {
    renderProjected([{ useCase: 'chat', role: 'chat-role' }], [thinking()], change());
    expect(roleLine(screen.getByTestId('route-row-chat'))?.textContent).toBe('role chat-role');
  });

  it('keeps the role on a sibling a same-model override paints', () => {
    // chat and summarize run through two roles on ONE provider+model. An
    // override staged on chat is selector-wide (SetRoleOverrides), so it paints
    // summarize too, through governingChange, while summarize's own staged
    // change is undefined. Neither role is renamed or rebound.
    renderProjected(
      [
        { useCase: 'chat', role: 'chat-role' },
        { useCase: 'summarize', role: 'summarize-role' },
      ],
      [
        thinking({ routedUseCases: ['chat'] }),
        thinking({ role: 'summarize-role', routedUseCases: ['summarize'] }),
      ],
      change()
    );
    const sibling = screen.getByTestId('route-row-summarize');
    // The override does reach it: the sibling paints the incoming Think.
    expect(within(sibling).getByText('always')).toBeInTheDocument();
    expect(roleLine(sibling)?.textContent).toBe('role summarize-role');
  });

  it('keeps the role on a row reached only through its fallback chain', () => {
    // completion runs through coder-role, whose chain reaches chat-role; chat's
    // override changes what completion falls back to, never its own role.
    renderProjected(
      [
        { useCase: 'chat', role: 'chat-role' },
        { useCase: 'completion', role: 'coder-role' },
      ],
      [
        thinking({ routedUseCases: ['chat', 'completion'] }),
        thinking({ role: 'coder-role', modelName: 'gpt-coder', routedUseCases: ['completion'] }),
      ],
      change({ exposedCaps: ['chat', 'stream', 'thinking', 'tool_call'], thinkMode: 'auto' })
    );
    const reached = screen.getByTestId('route-row-completion');
    expect(reached).toHaveAttribute('data-mark', 'fallback');
    expect(roleLine(reached)?.textContent).toBe('role coder-role');
  });

  it('names the roles of a replaced source, the ones Apply will write', () => {
    // A blank (or loaded) source replaces the applied document: the card is
    // handed THAT source's routes, so its roles are the ones that apply.
    render(
      <RoutingCard
        routes={[{ useCase: 'agent', role: 'fast' }]}
        models={[fast]}
        providers={[provider]}
        draft={{ ...cleanDraft('0'.repeat(64)), source: { kind: 'blank' } }}
        changes={[]}
        rows={new Map()}
        roleRows={new Map()}
        selectorUseCases={new Map()}
        routeReach={new Map()}
        reachGroups={[]}
        diagnostics={[]}
        editable
        onStage={() => {}}
        onUnstagedChange={() => {}}
      />
    );
    expect(roleLine(screen.getByTestId('route-row-agent'))?.textContent).toBe('role fast');
  });

  it('prints no role line on an assignment staged into an empty row', () => {
    // Nothing is bound yet: Apply creates the role (`<useCase>-m`), so there
    // is no applied name to show.
    renderProjected(
      [{ useCase: 'chat', role: 'chat-role' }],
      [model],
      change({ useCase: 'embedding' })
    );
    const row = screen.getByTestId('route-row-embedding');
    expect(within(row).getByText('gpt-5-mini')).toBeInTheDocument();
    expect(roleLine(row)).toBeNull();
  });

  it('drops the role line when the staged model shares the name but not the facts', () => {
    // Same provider and model name, different parameters: the backend's
    // sameModelFacts compares the whole tuple, so this is no override.
    // chat-role is shared with summarize, so Apply forks it into a new role;
    // the applied name would be wrong on this row.
    renderProjected(
      [
        { useCase: 'chat', role: 'chat-role' },
        { useCase: 'summarize', role: 'chat-role' },
      ],
      [thinking({ routedUseCases: ['chat', 'summarize'] })],
      change({
        modelFacts: { provider: 'hosted', model: 'gpt-5-mini', type: 'dense', parameters: '7b' },
      })
    );
    expect(roleLine(screen.getByTestId('route-row-chat'))).toBeNull();
    // The sibling keeps its applied model and the role it runs through.
    expect(roleLine(screen.getByTestId('route-row-summarize'))?.textContent).toBe('role chat-role');
  });

  it('drops the role line while a staged change paints another model', () => {
    // Apply decides the role: a retarget keeps the name, a fork mints
    // `<useCase>-m`, and the projection cannot tell which (it carries no
    // fallback references). Printing the applied name beside the staged model
    // would claim that role changes model.
    renderProjected(
      [{ useCase: 'chat', role: 'chat-role' }],
      [thinking()],
      change({ modelFacts: { provider: 'hosted', model: 'gpt-5', type: 'dense' } })
    );
    expect(roleLine(screen.getByTestId('route-row-chat'))).toBeNull();
  });

  it('drops the role line while an unassignment is staged', () => {
    renderProjected([{ useCase: 'chat', role: 'chat-role' }], [model], {
      kind: 'route-unassign',
      useCase: 'chat',
    });
    expect(roleLine(screen.getByTestId('route-row-chat'))).toBeNull();
  });
});

it('spans a route diagnostic and an open route editor across every header column (#318)', async () => {
  render(
    <RoutingCard
      routes={[{ useCase: 'chat', role: 'chat-role' }]}
      models={[model]}
      providers={[provider]}
      draft={cleanDraft('0'.repeat(64))}
      changes={[]}
      rows={new Map()}
      roleRows={new Map()}
      selectorUseCases={new Map()}
      routeReach={new Map()}
      reachGroups={[]}
      diagnostics={[
        { code: 'duplicate_keys', subjectKind: 'use_case', subjectName: 'chat', blocking: false },
      ]}
      editable
      onStage={() => {}}
      onUnstagedChange={() => {}}
    />
  );
  await userEvent.click(screen.getByRole('button', { name: 'Edit route chat' }));
  expect(expectSpansMatchHeaders()).toBe(2);
});

// As in ProvidersCard.test.tsx (#748), for both route tables and the defined
// models: a route's new provider name moves the columns every row shares.
it('has the rows of every table measured again when a route changes', () => {
  const card = (name: string) => (
    <RoutingCard
      routes={[{ useCase: 'chat', role: 'chat-role' }]}
      models={[
        { ...model, provider: name },
        { ...model, role: 'spare', routedUseCases: [] },
      ]}
      providers={[{ ...provider, name }]}
      draft={cleanDraft('0'.repeat(64))}
      changes={[]}
      rows={new Map()}
      roleRows={new Map()}
      selectorUseCases={new Map()}
      routeReach={new Map()}
      reachGroups={[]}
      diagnostics={[]}
      editable
      onStage={() => {}}
      onUnstagedChange={() => {}}
    />
  );
  const { rerender } = render(card('hosted'));
  const templates = () => screen.getAllByRole('table').map((table) => table.style.gridTemplateRows);
  const before = templates();
  rerender(card('hosted-in-europe'));
  const after = templates();

  expect(before).toHaveLength(3);
  after.forEach((rows, index) => {
    expect(rows).toMatch(/ max-content$/);
    expect(rows).not.toBe(before[index]);
  });
});
