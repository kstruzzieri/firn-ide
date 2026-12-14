import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { readCheckPlan, readCheckRun } from '../../../components/GolemConfig/modelCheckWire';
import { GolemConfigWorkspace } from '../../../components/GolemConfig/GolemConfigWorkspace';
import { derivedFacts } from '../../helpers/capabilityFacts';
import * as bindings from '../../../wails/bindings';
import hybrid from '../../../../../internal/ai/testdata/golem_model_row/hybrid-cc.reload.json';

jest.mock('../../../wails/bindings', () => ({
  ReloadGolemSettings: jest.fn(),
  ListGolemProfiles: jest.fn(),
  GetGolemSettings: jest.fn(),
  ApplyGolemSettings: jest.fn(),
  PlanGolemModelCheck: jest.fn(),
  RunGolemModelCheck: jest.fn(),
  CancelGolemModelCheck: jest.fn(),
  ReadGolemListingPage: jest.fn(),
  AddGolemNamedModel: jest.fn(),
  RefreshGolemProviderModels: jest.fn(),
  RetryGolemCredentials: jest.fn(),
}));
const api = jest.mocked(bindings);
const model = 'org/new-coder';
const provider = 'commandcode';
const plan = {
  token: 'check-once',
  host: 'api.commandcode.ai',
  method: 'chat-stream-tools',
  usualRequests: 1,
  maxRequests: 2,
  maxOutputTokensPerRequest: 2048,
  modelLoads: 0,
  store: 'file',
  billingPlan: 'Command Code',
};
const choice = (name: string, verified = false) => ({
  model: name,
  capabilityFacts: derivedFacts(verified ? ['chat', 'stream', 'tool_call'] : [], 'probe'),
});
function projected(listing: object) {
  const projection = hybrid.projection;
  return {
    ...projection,
    capabilityStore: 'file',
    providers: projection.providers.map((p) =>
      p.name === provider ? { ...p, listingState: 'ready', listing } : p
    ),
  };
}
const settings = (verified = false) =>
  projected({ models: [model], choices: [choice(model, verified)], total: 1, truncated: 0 });
const picker = () => within(document.getElementById('golem-model-picker')!);
async function mount(projection: object = settings()) {
  api.ReloadGolemSettings.mockResolvedValue({ projection, busy: false });
  render(<GolemConfigWorkspace onClose={() => {}} />);
  await userEvent.click(await screen.findByRole('button', { name: 'Change Golem model' }));
}
beforeEach(() => {
  jest.resetAllMocks();
  window.localStorage.clear();
  api.ListGolemProfiles.mockResolvedValue({ status: 'loaded', profiles: [] });
  api.PlanGolemModelCheck.mockResolvedValue({ status: 'ready', plan });
  api.CancelGolemModelCheck.mockResolvedValue({ status: 'cancelled' });
  api.RunGolemModelCheck.mockResolvedValue({
    status: 'completed',
    projection: settings(true),
    eligible: true,
  });
  api.ApplyGolemSettings.mockResolvedValue({ status: 'applied', projection: settings(true) });
});
it('plans offline and applies one committed choice without writing capability assertions', async () => {
  await mount();
  await userEvent.click(picker().getByRole('option', { name: /org\/new-coder/ }));
  const confirm = await picker().findByRole('button', { name: 'Check and use' });
  expect(api.PlanGolemModelCheck).toHaveBeenCalledWith({
    provider,
    model,
    useCase: 'agent',
    revision: hybrid.projection.revision,
    force: false,
  });
  expect(api.RunGolemModelCheck).not.toHaveBeenCalled();
  expect(api.ApplyGolemSettings).not.toHaveBeenCalled();
  await userEvent.click(confirm);
  expect(api.RunGolemModelCheck).toHaveBeenCalledWith('check-once');
  await waitFor(() => expect(api.ApplyGolemSettings).toHaveBeenCalledTimes(1));
  const request = api.ApplyGolemSettings.mock.calls[0][0];
  expect(request.changes).toHaveLength(1);
  expect(request.changes[0]).toMatchObject({
    kind: 'route',
    useCase: 'agent',
    modelFacts: { provider, model, type: 'dense' },
  });
  expect(request.changes[0]).not.toHaveProperty('assertCapabilities');
  expect(api.RefreshGolemProviderModels).not.toHaveBeenCalled();
});
it('shares a single-use continuation across editor reopen and finds models 300 and 501', async () => {
  const models = Array.from(
    { length: 500 },
    (_, i) => 'catalog/m' + String(i + 1).padStart(3, '0')
  );
  const next = 'catalog/m501';
  api.ReadGolemListingPage.mockResolvedValue({
    status: 'ok',
    models: [next],
    choices: [choice(next)],
  });
  await mount(
    projected({
      models,
      choices: models.map((m) => choice(m)),
      total: 501,
      truncated: 0,
      next: 'more',
    })
  );
  const filter = picker().getByLabelText('Filter models');
  fireEvent.change(filter, { target: { value: 'm300' } });
  expect(picker().getByText('catalog/m300')).toBeVisible();
  fireEvent.change(filter, { target: { value: 'm501' } });
  expect(await picker().findByText(next)).toBeVisible();
  const toggle = screen.getByRole('button', { name: 'Change Golem model' });
  await userEvent.click(toggle);
  await userEvent.click(toggle);
  fireEvent.change(picker().getByLabelText('Filter models'), { target: { value: 'm501' } });
  expect(picker().getByText(next)).toBeVisible();
  expect(api.ReadGolemListingPage).toHaveBeenCalledTimes(1);
  expect(api.PlanGolemModelCheck).not.toHaveBeenCalled();
  expect(api.RunGolemModelCheck).not.toHaveBeenCalled();
}, 20000);
it('does not replay a lost check or apply from a recovered yes', async () => {
  api.RunGolemModelCheck.mockRejectedValue(new Error('lost'));
  api.GetGolemSettings.mockResolvedValue(settings(true));
  await mount();
  await userEvent.click(picker().getByRole('option', { name: /org\/new-coder/ }));
  await userEvent.click(await picker().findByRole('button', { name: 'Check and use' }));
  await waitFor(() => expect(api.GetGolemSettings).toHaveBeenCalledTimes(1));
  await act(async () => {});
  expect(await screen.findByText(/Could not confirm the check result/)).toBeInTheDocument();
  expect(api.RunGolemModelCheck).toHaveBeenCalledTimes(1);
  expect(api.ApplyGolemSettings).not.toHaveBeenCalled();
});

it('stages a checked choice alongside an unrelated edit until page Apply', async () => {
  await mount();
  await userEvent.click(screen.getByRole('button', { name: 'Change Golem model' }));
  await userEvent.click(screen.getByRole('button', { name: 'Edit provider llamacpp' }));
  const url = screen.getByLabelText('Endpoint');
  await userEvent.clear(url);
  await userEvent.type(url, 'http://127.0.0.1:8091');
  await userEvent.click(screen.getByRole('button', { name: 'Done' }));
  await userEvent.click(screen.getByRole('button', { name: 'Change Golem model' }));
  await userEvent.click(picker().getByRole('option', { name: /org\/new-coder/ }));
  await userEvent.click(await picker().findByRole('button', { name: 'Check and use' }));
  expect(await screen.findByText(/2 staged changes/)).toBeInTheDocument();
  expect(api.ApplyGolemSettings).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole('button', { name: 'Apply' }));
  await waitFor(() => expect(api.ApplyGolemSettings).toHaveBeenCalledTimes(1));
  expect(api.ApplyGolemSettings.mock.calls[0][0].changes).toHaveLength(2);
  expect(api.RunGolemModelCheck).toHaveBeenCalledTimes(1);
});
it('discards a conflicting page and rereads offline without replaying the cursor', async () => {
  api.ReadGolemListingPage.mockResolvedValue({ status: 'conflict' });
  api.GetGolemSettings.mockResolvedValue(settings());
  const models = Array.from({ length: 500 }, (_, i) => 'old/account-' + i);
  await mount(projected({ models, total: 501, truncated: 0, next: 'old' }));
  expect(await picker().findByText(model)).toBeVisible();
  expect(picker().queryByText('old/account-0')).toBeNull();
  expect(api.ReadGolemListingPage).toHaveBeenCalledTimes(1);
  expect(api.GetGolemSettings).toHaveBeenCalledTimes(1);
  expect(api.RefreshGolemProviderModels).not.toHaveBeenCalled();
  expect(api.RunGolemModelCheck).not.toHaveBeenCalled();
}, 20000);
it('rejects untrusted plan fields and contradictory result flags', () => {
  for (const fields of [
    { apiKey: 'secret' },
    { host: 'api.commandcode.ai/sub' },
    { host: 'other.test' },
    { maxRequests: 0 },
    { method: 'ollama-show' },
    { token: null },
  ]) {
    expect(() => readCheckPlan({ status: 'ready', plan: { ...plan, ...fields } })).toThrow();
  }
  const projection = settings(true);
  for (const result of [
    { status: 'completed', eligible: true, detail: 'no_tool_call' },
    { status: 'failed', code: 'model_refused', eligible: true },
    { status: 'failed', code: 'unknown' },
    { status: 'completed', memoryOnly: true },
    { status: 'completed', eligible: false },
  ]) {
    expect(() => readCheckRun({ ...result, projection })).toThrow();
  }
});

it.each([true, false])(
  'retires a stale check and only replans a still-admitted model (present=%s)',
  async (present) => {
    api.RunGolemModelCheck.mockResolvedValue({ status: 'plan_stale' });
    api.GetGolemSettings.mockResolvedValue(
      present
        ? settings()
        : projected({
            models: ['org/replacement'],
            choices: [choice('org/replacement')],
            total: 1,
            truncated: 0,
          })
    );
    await mount();
    const filter = picker().getByLabelText('Filter models');
    fireEvent.change(filter, { target: { value: 'org/new' } });
    await userEvent.click(picker().getByRole('option', { name: /org\/new-coder/ }));
    await userEvent.click(await picker().findByRole('button', { name: 'Check and use' }));
    await waitFor(() => expect(filter).toHaveValue(''));
    if (present) {
      expect(await picker().findByRole('heading', { name: 'Check org/new-coder' })).toHaveFocus();
    } else {
      expect(picker().getByText('org/replacement')).toBeVisible();
      expect(picker().queryByText(model)).toBeNull();
    }
    expect(api.PlanGolemModelCheck).toHaveBeenCalledTimes(present ? 2 : 1);
    expect(api.RunGolemModelCheck).toHaveBeenCalledTimes(1);
    expect(api.ApplyGolemSettings).not.toHaveBeenCalled();
  }
);

it('shares an unfinished page through a check that returns busy', async () => {
  const models = [model, ...Array.from({ length: 499 }, (_, i) => 'item-' + i)];
  let finish!: (reply: unknown) => void;
  (api.ReadGolemListingPage as jest.Mock).mockReturnValue(
    new Promise((resolve) => {
      finish = resolve;
    })
  );
  api.RunGolemModelCheck.mockResolvedValue({ status: 'busy' });
  await mount(projected({ models, total: 501, truncated: 0, next: 'delayed' }));
  const filter = picker().getByLabelText('Filter models');
  fireEvent.change(filter, { target: { value: 'org/new' } });
  await userEvent.click(picker().getByRole('option', { name: /org\/new-coder/ }));
  await userEvent.click(await picker().findByRole('button', { name: 'Check and use' }));
  await act(async () => finish({ status: 'ok', models: ['org/last'] }));
  fireEvent.change(filter, { target: { value: 'org/last' } });
  expect(await picker().findByText('org/last')).toBeVisible();
  expect(api.ReadGolemListingPage).toHaveBeenCalledTimes(1);
}, 15000);
it.each([
  ['save_failed', /could not save this model name/i],
  ['conflict', /settings changed/i],
])('gives recovery instructions when Add returns %s', async (status, hint) => {
  api.AddGolemNamedModel.mockResolvedValue({ status });
  await mount();
  await userEvent.selectOptions(picker().getByLabelText('Provider'), provider);
  fireEvent.change(picker().getByLabelText('Filter models'), { target: { value: 'org/another' } });
  await userEvent.click(picker().getByRole('option', { name: /by its exact name/ }));
  expect(await picker().findByText(hint)).toBeVisible();
  expect(api.RunGolemModelCheck).not.toHaveBeenCalled();
});

it('assigns model 501 as embedding in Shared configuration using the picker’s cached page', async () => {
  const models = Array.from(
    { length: 500 },
    (_, i) => 'catalog/m' + String(i + 1).padStart(3, '0')
  );
  const embedding = 'org/embed501';
  api.ReadGolemListingPage.mockResolvedValue({
    status: 'ok',
    models: [embedding],
    choices: [{ model: embedding, capabilityFacts: derivedFacts(['embed'], 'probe') }],
  });
  await mount(projected({ models, total: 501, truncated: 0, next: 'last' }));
  await userEvent.click(screen.getByRole('button', { name: 'Change Golem model' }));
  await userEvent.click(screen.getByRole('button', { name: /^Shared configuration/ }));
  await userEvent.click(screen.getByRole('button', { name: 'Edit route embedding' }));
  const editor = within(screen.getByRole('group', { name: 'Route embedding' }));
  await userEvent.selectOptions(editor.getByLabelText('Provider'), 'commandcode');
  fireEvent.change(editor.getByLabelText('Filter models'), { target: { value: embedding } });
  await userEvent.click(await editor.findByRole('option', { name: /embed501/ }));
  expect(editor.queryByLabelText('Type')).toBeNull();
  await userEvent.click(editor.getByRole('button', { name: 'Done' }));
  await userEvent.click(screen.getByRole('button', { name: 'Apply' }));
  await waitFor(() => expect(api.ApplyGolemSettings).toHaveBeenCalledTimes(1));
  expect(api.ApplyGolemSettings.mock.calls[0][0].changes[0].modelFacts).toMatchObject({
    provider: 'commandcode',
    model: embedding,
    type: 'embedding',
  });
  expect(api.ReadGolemListingPage).toHaveBeenCalledTimes(1);
  expect(api.RunGolemModelCheck).not.toHaveBeenCalled();
}, 15000);

it('uses a model checked from the strip after walking onto its card', async () => {
  // resetAllMocks drops the setup file's ResizeObserver, and a focused card opens its popup.
  window.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  const listed = ['org/aaa', 'org/zzz'];
  const listing = (verified?: string) =>
    projected({
      models: listed,
      choices: listed.map((name) => choice(name, name === verified)),
      total: 2,
      truncated: 0,
    });
  api.RunGolemModelCheck.mockResolvedValue({
    status: 'completed',
    projection: listing('org/zzz'),
    eligible: true,
  });
  api.ApplyGolemSettings.mockResolvedValue({ status: 'applied', projection: listing('org/zzz') });
  await mount(listing());
  const active = () =>
    document.querySelector<HTMLElement>('#golem-model-picker div[role=option][data-active]')!;
  act(() => active().focus());
  // The check moves org/zzz into the first group, so its index changes.
  for (let i = 0; i < 30 && !active().textContent?.includes('org/zzz'); i++) {
    fireEvent.keyDown(active(), { key: 'ArrowRight' });
    await act(async () => {});
  }
  expect(active()).toHaveTextContent('org/zzz');
  await userEvent.click(picker().getByRole('button', { name: 'Check and use…' }));
  await userEvent.click(await picker().findByRole('button', { name: 'Check and use' }));
  await waitFor(() => expect(api.ApplyGolemSettings).toHaveBeenCalledTimes(1));
  expect(api.ApplyGolemSettings.mock.calls[0][0].changes[0].modelFacts).toMatchObject({
    provider,
    model: 'org/zzz',
  });
  expect(api.CancelGolemModelCheck).not.toHaveBeenCalled();
});
