import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ModelCheckPrompt } from '../../../components/GolemConfig/ModelCheckPrompt';
import {
  ModelDiscoveryContext,
  type CheckRunResult,
} from '../../../components/GolemConfig/modelDiscovery';
import { CapabilityContext } from '../../../components/GolemConfig/capabilityContext';
import type { ModelProjection } from '../../../types/golem';
import { derivedFacts, listedFacts } from '../../helpers/capabilityFacts';

const mockDiscovery = {
  pending: new Set<string>(),
  busy: false,
  epoch: 0,
  loading: false,
  choices: [],
  addName: jest.fn(),
  plan: jest.fn(),
  run: jest.fn(),
  cancel: jest.fn().mockResolvedValue(true),
  announce: jest.fn(),
};

const model: ModelProjection = {
  provider: 'custom',
  modelName: 'acme/m',
  type: 'dense',
  role: '',
  capabilityFacts: derivedFacts(['chat', 'stream']),
  exposedCapabilities: ['chat', 'stream'],
  effectiveCapabilities: ['chat', 'stream'],
  thinkMode: '',
  routedUseCases: [],
  hasSlots: false,
  hasThinkTags: false,
  hasQualityCtxCeiling: false,
  hasPrice: false,
  removable: false,
};
const plan = {
  token: 'one-shot',
  method: 'chat-stream-tools',
  host: 'api.commandcode.ai',
  usualRequests: 2,
  maxRequests: 3,
  maxOutputTokensPerRequest: 4096,
  modelLoads: 0,
  billingPlan: 'Command Code',
  store: 'file',
};
const onStart = jest.fn();
const onUse = jest.fn();
const onReturn = jest.fn();
const reviewAccess = jest.fn();
function prompt(eligible = false, open = true) {
  return (
    <ModelDiscoveryContext.Provider value={{ ...mockDiscovery }}>
      <CapabilityContext.Provider value={{ changes: [], reviewAccess }}>
        <ModelCheckPrompt
          editor="test"
          model={model}
          useCase="agent"
          eligible={eligible}
          onStart={onStart}
          onUse={onUse}
          onReturn={onReturn}
          prompt={open}
        />
      </CapabilityContext.Provider>
    </ModelDiscoveryContext.Provider>
  );
}
beforeEach(() => {
  jest.resetAllMocks();
  mockDiscovery.plan.mockResolvedValue({ status: 'ready', plan });
  mockDiscovery.epoch = 0;
  mockDiscovery.busy = false;
  mockDiscovery.pending.clear();
});

it('focuses the heading, describes one sealed plan and returns on Escape without running it', async () => {
  const user = userEvent.setup();
  render(prompt());
  const heading = await screen.findByRole('heading', { name: /Check acme\/m/ });
  expect(heading).toHaveFocus();
  expect(mockDiscovery.plan).toHaveBeenCalledWith({
    provider: 'custom',
    model: 'acme/m',
    force: false,
    useCase: 'agent',
  });
  expect(
    screen.getByText(/Usually 2 requests to api.commandcode.ai, at most 3.*4,096 output tokens/)
  ).toBeVisible();
  expect(screen.getByText(/Billed to your Command Code plan/)).toBeVisible();
  expect(screen.getByText(/saved for Firn and the golem CLI/)).toBeVisible();
  expect(screen.queryByRole('dialog')).toBeNull();
  await user.keyboard('{Escape}');
  expect(mockDiscovery.cancel).toHaveBeenCalledWith(plan.token);
  expect(onReturn).toHaveBeenCalledTimes(1);
  expect(mockDiscovery.run).not.toHaveBeenCalled();
});

it.each([
  ['embedding', model, /cannot check the required capabilities/],
  [
    'agent',
    { ...model, capabilityFacts: listedFacts(['chat', 'stream']) },
    /configuration sets this model’s capabilities/,
  ],
] as const)('avoids offering a check that cannot answer for %s', (useCase, choice, reason) => {
  render(
    <ModelDiscoveryContext.Provider value={mockDiscovery}>
      <ModelCheckPrompt
        editor="test"
        model={choice}
        useCase={useCase}
        apiFormat="openai-compat"
        prompt={false}
        eligible={false}
        onStart={onStart}
        onUse={onUse}
        onReturn={onReturn}
      />
    </ModelDiscoveryContext.Provider>
  );
  expect(screen.getByText(reason)).toBeVisible();
  expect(screen.queryByRole('button')).toBeNull();
  expect(mockDiscovery.plan).not.toHaveBeenCalled();
});

it('uses only after an eligible committed check and a new eligible projection', async () => {
  mockDiscovery.run.mockResolvedValue({ status: 'completed', eligible: true });
  const view = render(prompt());
  await userEvent.click(await screen.findByRole('button', { name: 'Check and use' }));
  expect(mockDiscovery.run).toHaveBeenCalledWith(
    plan.token,
    expect.objectContaining({ editor: 'test', force: false })
  );
  expect(onUse).not.toHaveBeenCalled();
  view.rerender(prompt(true));
  expect(onUse).toHaveBeenCalledTimes(1);
  expect(mockDiscovery.announce).toHaveBeenCalledWith('custom', 'acme/m can run Golem.');
  view.rerender(prompt(true));
  expect(onUse).toHaveBeenCalledTimes(1);
});

it('separates destination approval from the one-model confirmation, and Cancel discards the plan', async () => {
  const user = userEvent.setup();
  mockDiscovery.plan.mockResolvedValueOnce({
    status: 'consent_required',
    token: 'destination',
    endpoint: 'https://api.example.test/base',
  });
  render(prompt());
  expect(
    await screen.findByRole('heading', { name: 'Approve destination for Golem' })
  ).toHaveFocus();
  expect(
    screen.getByText(/https:\/\/api.example.test\/base.*Covers every model at this endpoint/)
  ).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Check and use' })).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Approve for Golem' }));
  expect(mockDiscovery.plan).toHaveBeenLastCalledWith(
    expect.objectContaining({ challengeToken: 'destination' })
  );
  expect(await screen.findByRole('heading', { name: 'Check acme/m' })).toHaveFocus();
  await user.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(mockDiscovery.cancel).toHaveBeenCalledWith(plan.token);
  expect(onReturn).toHaveBeenCalledTimes(1);
  expect(mockDiscovery.run).not.toHaveBeenCalled();
});

it.each([
  [
    { status: 'completed', eligible: true },
    'The check finished before it could be stopped. The model was not changed.',
  ],
  [{ status: 'cancelled' }, 'Check stopped.'],
  [
    { status: 'unavailable' },
    'Could not confirm the result. Review the saved answers before checking again.',
  ],
] as const)(
  'leaves Stop focused on Escape and reports the actual result after Stop (%j)',
  async (reply, message) => {
    mockDiscovery.cancel.mockResolvedValue(true);
    let finish!: (out: CheckRunResult) => void;
    mockDiscovery.run.mockReturnValue(
      new Promise<CheckRunResult>((resolve) => {
        finish = resolve;
      })
    );
    const view = render(prompt());
    await userEvent.click(await screen.findByRole('button', { name: 'Check and use' }));
    const stop = screen.getByRole('button', { name: 'Stop' });
    expect(stop).toHaveFocus();
    await userEvent.keyboard('{Escape}');
    expect(mockDiscovery.cancel).not.toHaveBeenCalled();
    await userEvent.click(stop);
    fireEvent.click(stop);
    expect(mockDiscovery.cancel).toHaveBeenCalledTimes(1);
    expect(mockDiscovery.cancel).toHaveBeenCalledWith(plan.token);
    await act(async () => finish(reply));
    view.rerender(prompt(true));
    expect(onUse).not.toHaveBeenCalled();
    expect(mockDiscovery.announce).toHaveBeenCalledWith('custom', message);
  }
);

it('replans stale consent once and asks again instead of replaying the request', async () => {
  mockDiscovery.run.mockResolvedValue({ status: 'plan_stale' });
  mockDiscovery.plan.mockResolvedValueOnce({ status: 'ready', plan }).mockResolvedValueOnce({
    status: 'ready',
    plan: { ...plan, token: 'new', host: 'second.test' },
  });
  render(prompt());
  await userEvent.click(await screen.findByRole('button', { name: 'Check and use' }));
  expect(await screen.findByText(/Usually .*second.test/)).toBeVisible();
  expect(mockDiscovery.run).toHaveBeenCalledTimes(1);
  expect(screen.getByRole('heading', { name: 'Check acme/m' })).toHaveFocus();
  expect(onUse).not.toHaveBeenCalled();
});

it('forces a re-check from the closed strip without assigning the model', async () => {
  mockDiscovery.plan.mockResolvedValue({
    status: 'ready',
    plan: { ...plan, method: 'ollama-show', host: 'localhost:11434', store: 'memory-only' },
  });
  mockDiscovery.run.mockResolvedValue({ status: 'completed', eligible: true, memoryOnly: true });
  render(prompt(true, false));
  expect(mockDiscovery.plan).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole('button', { name: 'Re-check this model…' }));
  expect(mockDiscovery.plan).toHaveBeenCalledWith(
    expect.objectContaining({ model: 'acme/m', force: true })
  );
  expect(await screen.findByText(/Ollama at localhost:11434. Nothing is generated/)).toBeVisible();
  expect(screen.queryByText(/tokens|Billed|golem CLI/)).toBeNull();
  await userEvent.click(screen.getByRole('button', { name: 'Check again' }));
  expect(mockDiscovery.run).toHaveBeenCalledTimes(1);
  expect(screen.getByText(/Checked for this session only/)).toBeVisible();
  expect(mockDiscovery.announce).toHaveBeenCalledWith(
    'custom',
    expect.stringMatching(/Checked for this session only/)
  );
  expect(onUse).not.toHaveBeenCalled();
});

it.each([
  ['refused', 'Provider refused'],
  ['auth_failed', 'API key refused'],
  ['model_refused', 'Provider refused'],
])('directs %s to access review for the same provider without staging', async (code, reason) => {
  mockDiscovery.run.mockResolvedValue({ status: 'failed', code });
  render(prompt());
  await userEvent.click(await screen.findByRole('button', { name: 'Check and use' }));
  expect(screen.getByText(reason)).toBeVisible();
  await userEvent.click(screen.getByRole('button', { name: 'Review access for custom' }));
  expect(reviewAccess).toHaveBeenCalledWith('custom');
  expect(onUse).not.toHaveBeenCalled();
});

it.each([
  [
    { status: 'completed', detail: 'tool_ignored' },
    'Test returned no tool call · Check again or choose another model',
  ],
  [
    { status: 'completed', detail: 'cut_off' },
    'Test reply was cut off at 4,096 tokens · Choose another model',
  ],
  [
    { status: 'completed', detail: 'request_rejected' },
    'Provider refused the test request · Choose another model',
  ],
  [{ status: 'failed', code: 'rate_limited' }, 'Could not check: rate limited · Try later'],
  [
    { status: 'failed', code: 'no_result' },
    'Could not confirm the result. Review the saved answers before checking again.',
  ],
  [
    { status: 'failed', code: 'timeout' },
    'Could not check: no usable answer from api.commandcode.ai · Check again',
  ],
  [
    { status: 'save_failed' },
    'Not saved, so Firn cannot use it yet. Check again when the store is available.',
  ],
] as const)(
  'keeps the choice unchanged after %o, even with an older positive answer',
  async (outcome, text) => {
    mockDiscovery.run.mockResolvedValue({ ...outcome, eligible: true });
    const view = render(prompt());
    await userEvent.click(await screen.findByRole('button', { name: 'Check and use' }));
    view.rerender(prompt(true));
    expect(screen.getByText(text)).toBeVisible();
    expect(mockDiscovery.announce).toHaveBeenCalledWith('custom', text);
    expect(onUse).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Check again…' })).toHaveFocus();
  }
);

it('drops a late plan when the provider becomes masked and cancels it once', async () => {
  let finish!: (out: unknown) => void;
  mockDiscovery.plan.mockReturnValue(
    new Promise((resolve) => {
      finish = resolve;
    })
  );
  const view = render(prompt());
  await act(async () => {});
  mockDiscovery.pending.add('custom');
  view.rerender(prompt());
  await act(async () => finish({ status: 'ready', plan }));
  expect(screen.queryByText(/Command Code/)).toBeNull();
  expect(mockDiscovery.cancel).toHaveBeenCalledWith(plan.token);
  expect(mockDiscovery.announce).not.toHaveBeenCalled();
});

it('drops a late paid reply and never assigns or announces it under a replacement credential', async () => {
  let finish!: (out: CheckRunResult) => void;
  mockDiscovery.run.mockReturnValue(
    new Promise<CheckRunResult>((resolve) => {
      finish = resolve;
    })
  );
  const view = render(prompt());
  await userEvent.click(await screen.findByRole('button', { name: 'Check and use' }));
  mockDiscovery.epoch++;
  view.rerender(prompt(true, false));
  await act(async () => finish({ status: 'completed', eligible: true }));
  expect(mockDiscovery.cancel).toHaveBeenCalledWith(plan.token);
  expect(mockDiscovery.run).toHaveBeenCalledTimes(1);
  expect(mockDiscovery.announce).not.toHaveBeenCalled();
  expect(onUse).not.toHaveBeenCalled();
});

it('does not repeat a check after losing its reply', async () => {
  mockDiscovery.run.mockRejectedValue(new Error('secret host text'));
  render(prompt());
  await userEvent.click(await screen.findByRole('button', { name: 'Check and use' }));
  expect(screen.getByText(/Could not confirm the result/)).toBeVisible();
  expect(screen.queryByText(/secret host text/)).toBeNull();
  expect(mockDiscovery.run).toHaveBeenCalledTimes(1);
  expect(mockDiscovery.plan).toHaveBeenCalledTimes(1);
  expect(onUse).not.toHaveBeenCalled();
});

it.each([
  ['fresh', 'The saved answers are current. No check was sent.'],
  ['explicit', 'The configuration sets this model’s capabilities. A check cannot change them.'],
  ['unsupported', 'This provider cannot check the required capabilities.'],
])('explains an empty %s plan without asking to send a request', async (status, text) => {
  mockDiscovery.plan.mockResolvedValue({ status });
  render(prompt());
  expect(await screen.findByText(text)).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Check and use' })).toBeNull();
  if (status !== 'fresh') expect(screen.queryByRole('button', { name: 'Check again…' })).toBeNull();
  expect(mockDiscovery.run).not.toHaveBeenCalled();
});

it('does not move focus back into a prompt when another editor starts work', async () => {
  const view = render(
    <>
      <button>Other editor</button>
      {prompt()}
    </>
  );
  await screen.findByRole('button', { name: 'Check and use' });
  const other = screen.getByRole('button', { name: 'Other editor' });
  other.focus();
  mockDiscovery.busy = true;
  view.rerender(
    <>
      <button>Other editor</button>
      {prompt()}
    </>
  );
  expect(other).toHaveFocus();
});

it('keeps an unconfirmed Stop distinct from a cancelled run', async () => {
  mockDiscovery.cancel.mockResolvedValueOnce(false);
  let finish!: (out: CheckRunResult) => void;
  mockDiscovery.run.mockReturnValue(
    new Promise<CheckRunResult>((resolve) => {
      finish = resolve;
    })
  );
  render(prompt());
  await userEvent.click(await screen.findByRole('button', { name: 'Check and use' }));
  await userEvent.click(screen.getByRole('button', { name: 'Stop' }));
  expect(await screen.findByText(/Could not confirm Stop/)).toBeVisible();
  await act(async () => finish({ status: 'cancelled' }));
  expect(screen.getByText('Check stopped.')).toBeVisible();
  expect(onUse).not.toHaveBeenCalled();
});
