import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { GolemConfigWorkspace } from '../../../components/GolemConfig/GolemConfigWorkspace';
import {
  ApplyGolemSettings,
  CancelGolemSettingsApply,
  ConfirmGolemSettingsApply,
  GetGolemSettings,
  ListGolemProfiles,
  LoadGolemProfile,
  RefreshGolemProviderModels,
  ReloadGolemSettings,
} from '../../../wails/bindings';

jest.mock('../../../wails/bindings', () => ({
  ApplyGolemSettings: jest.fn(),
  ConfirmGolemSettingsApply: jest.fn(),
  ReloadGolemSettings: jest.fn(),
  RefreshGolemProviderModels: jest.fn(),
  CancelGolemSettingsApply: jest.fn(),
  GetGolemSettings: jest.fn(),
  ListGolemProfiles: jest.fn(),
  LoadGolemProfile: jest.fn(),
}));

const revision = 'a'.repeat(64);
const provider = {
  name: 'hosted',
  endpoint: 'https://api.example.com/v1',
  classification: 'remote',
  apiFormat: 'openai-compat',
  credentialState: 'available',
  credentialSource: 'file',
  keyMigratable: false,
  listingState: 'ready',
};
const listing = {
  listedAt: new Date(2026, 9, 20, 12).toISOString().replace('.000Z', 'Z'),
  models: ['one'],
  total: 1,
  truncated: 0,
};
const settings = (extra = {}) => ({
  state: 'ready',
  sourceOrigin: 'user_config',
  revision,
  readOnly: false,
  editable: true,
  routes: [],
  models: [],
  providers: [{ ...provider, ...extra }],
  diagnostics: [],
});
const completed = (extra: object = { listing }, outcome = 'listed') => ({
  status: 'completed',
  projection: settings(extra),
  listingOutcomes: [{ provider: 'hosted', outcome }],
});
const refresh = RefreshGolemProviderModels as jest.Mock;
const button = () => screen.getByRole('button', { name: 'Refresh models for hosted' });
const region = () => screen.getByTestId('golem-config-notice-announcement');
const row = () => within(screen.getByTestId('provider-row-hosted'));
async function mount(extra = {}, projection = {}) {
  (ReloadGolemSettings as jest.Mock).mockResolvedValue({
    busy: false,
    projection: { ...settings(extra), ...projection },
  });
  const view = render(<GolemConfigWorkspace onClose={() => {}} />);
  await screen.findByTestId('provider-row-hosted');
  return view;
}
beforeEach(() => {
  jest.resetAllMocks();
  window.localStorage.clear();
  (ListGolemProfiles as jest.Mock).mockResolvedValue({ status: 'loaded', profiles: [] });
  (CancelGolemSettingsApply as jest.Mock).mockResolvedValue({ status: 'cancelled' });
});
afterEach(() => {
  jest.useRealTimers();
});

it('only refreshes by explicit action, retaining the list and the focused button during the call', async () => {
  let finish!: (value: unknown) => void;
  refresh.mockReturnValue(
    new Promise((resolve) => {
      finish = resolve;
    })
  );
  await mount({ listing });
  expect(refresh).not.toHaveBeenCalled();
  expect(row().getByText('1 model listed on 2026-10-20')).toBeInTheDocument();
  const trigger = button();
  trigger.focus();
  fireEvent.click(trigger);
  expect(button()).toHaveFocus();
  expect(button()).toHaveAttribute('aria-disabled', 'true');
  expect(action('Close configuration')).toBeDisabled();
  expect(action('Close configuration')).toHaveAttribute(
    'title',
    'Wait for the current operation to finish.'
  );
  expect(button()).toHaveAccessibleDescription(
    /1 model listed on 2026-10-20.*One request. No tokens/
  );
  expect(row().getByText('Listing models…')).toBeInTheDocument();
  expect(row().getByText('1 model listed on 2026-10-20')).toBeInTheDocument();
  fireEvent.click(trigger);
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(refresh).toHaveBeenCalledWith({ provider: 'hosted', revision });
  await act(async () => finish(completed()));
  expect(action('Close configuration')).not.toBeDisabled();
  expect(button()).toBe(trigger);
  expect(trigger).toHaveFocus();
  expect(await screen.findByText('Listed 1 model from hosted.')).toBe(region().firstChild);
  expect(row().queryByRole('status')).toBeNull();
  expect(GetGolemSettings).not.toHaveBeenCalled();
});

const noList = 'This provider does not list its models. Add one by its exact name.';
const action = (name: string) => screen.getByRole('button', { name });
async function click(control: HTMLElement) {
  control.focus();
  await act(async () => {
    fireEvent.click(control);
  });
}
const challenge = () => ({
  status: 'consent_required',
  challenge: {
    token: 'listing-token',
    expiresAt: Date.now() + 600_000,
    destinations: [
      {
        provider: 'hosted',
        model: '',
        classification: 'remote',
        endpoint: provider.endpoint,
        provenance: ['listing/openai-compat'],
      },
    ],
  },
});
const approve = 'Approve for Golem and refresh models';
const advance = (ms: number) =>
  act(() => {
    jest.advanceTimersByTime(ms);
  });

it.each([
  ['invalid_target', 'Review the provider endpoint.'],
  ['key_unavailable', 'Could not read the key. Review access.'],
  ['store_unavailable', 'Could not read the model list. Check the capability store.'],
])('explains the blocked %s action', async (listingState, text) => {
  await mount({ listingState });
  expect(row().getByText(text)).toBeVisible();
  expect(button()).toHaveAttribute('aria-disabled', 'true');
  await click(button());
  expect(refresh).not.toHaveBeenCalled();
});

it('omits Refresh for a known no-list destination', async () => {
  await mount({ listingState: 'no_list' });
  expect(row().getByText(noList)).toBeVisible();
  expect(row().queryByRole('button', { name: /Refresh models/ })).toBeNull();
});

it.each([
  [{ credentialState: 'none', credentialSource: 'none' }, 'Not listed yet'],
  [{ credentialState: 'store_unavailable', credentialSource: 'none' }, 'Not listed yet'],
  [{ credentialState: 'store_skipped', credentialSource: 'none' }, 'Not listed yet'],
  [{}, 'Not listed with this key yet'],
  [{ listingFailure: 'listing_unsupported' }, noList],
  [
    { listingFailure: 'listing_unsupported', listing },
    noList + ' Showing the list from 2026-10-20.',
  ],
  [
    { listingFailure: 'rate_limited', listing },
    'Could not list models: the provider is rate limiting requests. Showing the list from 2026-10-20.',
  ],
  [
    { listingFailure: 'timeout' },
    'Could not list models: the request timed out. No previous list for this key.',
  ],
  [
    { listing: { models: [], total: 0, truncated: 0 } },
    '0 models listed. Listing date unavailable',
  ],
])('distinguishes saved evidence and failure states %j', async (extra, text) => {
  await mount(extra);
  expect(row().getByText(text)).toBeVisible();
  expect(button()).toHaveAttribute('aria-disabled', 'false');
  expect(region()).toBeEmptyDOMElement();
  expect(refresh).not.toHaveBeenCalled();
});

it('uses the local calendar, withholds names separately and announces neither a reload nor rerender', async () => {
  jest.useFakeTimers().setSystemTime(new Date(2026, 10, 20, 0, 5));
  const listedAt = new Date(2026, 10, 20, 0, 1).toISOString().replace('.000Z', 'Z');
  const view = await mount(
    { apiFormat: 'ollama', listing: { listedAt, total: 2, models: ['org/one'], truncated: 1 } },
    { capabilityStore: 'memory-only' }
  );
  expect(row().getByText('2 models listed today')).toHaveTextContent('2026-11-20');
  expect(row().getByText('1 model name withheld.')).toBeVisible();
  expect(row().getByText('For this session only.')).toBeVisible();
  expect(row().getByText(/Ollama receives no API key/)).toBeVisible();
  expect(row().getByText(/Requests \/api\/tags once/)).toBeVisible();
  view.rerender(<GolemConfigWorkspace onClose={() => {}} />);
  advance(3000);
  expect(region()).toBeEmptyDOMElement();
  expect(refresh).not.toHaveBeenCalled();
});

it('sends only the provider, applied revision and one-time token on approval and keeps a busy token retryable', async () => {
  refresh
    .mockResolvedValueOnce(challenge())
    .mockResolvedValueOnce({ status: 'busy' })
    .mockResolvedValueOnce(completed());
  await mount();
  const trigger = button();
  await click(trigger);
  expect(screen.getByRole('heading', { name: 'Approve model listing' })).toHaveFocus();
  const prompt = within(screen.getByTestId('golem-grant-alert'));
  expect(prompt.getByText(provider.endpoint)).toBeVisible();
  expect(prompt.getByText('Covers every model at this endpoint.')).toBeVisible();
  expect(prompt.getByText('List models')).toBeVisible();
  expect(prompt.getByText('One request. No tokens.')).toBeVisible();
  expect(prompt.queryByText(/Only the Golem/)).toBeNull();
  await click(action(approve));
  expect(action(approve)).toHaveFocus();
  await click(action(approve));
  expect(refresh.mock.calls).toEqual([
    [{ provider: 'hosted', revision }],
    [{ provider: 'hosted', revision, challengeToken: 'listing-token' }],
    [{ provider: 'hosted', revision, challengeToken: 'listing-token' }],
  ]);
  expect(trigger).toHaveFocus();
  expect(ConfirmGolemSettingsApply).not.toHaveBeenCalled();
  expect(ApplyGolemSettings).not.toHaveBeenCalled();
});

it('cancels approval and returns to Refresh without disturbing an unrelated open editor', async () => {
  refresh.mockResolvedValueOnce(challenge());
  await mount();
  await click(action('Add provider'));
  const input = screen.getByLabelText('Provider name');
  fireEvent.change(input, { target: { value: 'fresh' } });
  const trigger = button();
  await click(trigger);
  await click(
    within(screen.getByTestId('golem-grant-alert')).getByRole('button', { name: 'Cancel' })
  );
  expect(CancelGolemSettingsApply).toHaveBeenCalledWith('listing-token');
  expect(trigger).toHaveFocus();
  expect(input).toBeInTheDocument();
  expect(input).toHaveValue('fresh');
  expect(refresh).toHaveBeenCalledTimes(1);
});

it('does not take focus from a user who moved away while waiting for approval', async () => {
  let finish!: (r: unknown) => void;
  refresh.mockResolvedValueOnce(challenge()).mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    })
  );
  await mount();
  await click(button());
  await click(action(approve));
  const heading = screen.getByRole('heading', { name: 'Providers' });
  heading.focus();
  await act(async () => finish(completed()));
  expect(heading).toHaveFocus();
});

it('restores the Providers heading if the trigger disappears', async () => {
  jest.useFakeTimers();
  refresh
    .mockResolvedValueOnce(challenge())
    .mockResolvedValueOnce(completed({ listingState: 'no_list' }, 'skipped'));
  await mount();
  await click(button());
  await click(action(approve));
  expect(screen.getByRole('heading', { name: 'Providers' })).toHaveFocus();
  advance(400);
  expect(region().textContent).toBe('Skipped listing models from hosted.');
});

it('masks listing and failure as soon as the key is edited, restores them on Cancel and masks again on stage', async () => {
  await mount({ listing, listingFailure: 'rate_limited' });
  const previous = () => row().queryByText(/Showing the list from/);
  for (const done of ['Cancel', 'Done']) {
    await click(action('Edit provider hosted'));
    fireEvent.change(screen.getByLabelText('New API key'), {
      target: { value: 'example-new-key' },
    });
    expect(previous()).toBeNull();
    expect(row().getByText('Apply or undo the change first.')).toBeVisible();
    await click(button());
    await click(action(done));
    if (done === 'Cancel') expect(previous()).toBeVisible();
  }
  expect(button()).toHaveAttribute('aria-disabled', 'true');
  expect(previous()).toBeNull();
  expect(refresh).not.toHaveBeenCalled();
});

it('drops obsolete pending outcomes even when editing leaves the file revision unchanged', async () => {
  jest.useFakeTimers();
  refresh.mockResolvedValue(completed());
  await mount();
  await click(button());
  await click(action('Edit provider hosted'));
  fireEvent.change(screen.getByLabelText('Endpoint'), {
    target: { value: 'https://example.test/v2' },
  });
  advance(1000);
  expect(region()).toBeEmptyDOMElement();
  await click(action('Cancel'));
  advance(1000);
  expect(region()).toBeEmptyDOMElement();
  expect(row().getByText('1 model listed on 2026-10-20')).toBeVisible();
});

it('keeps an inconclusive result distinct from an empty history if the recovery read fails', async () => {
  refresh.mockRejectedValueOnce(new Error('private'));
  (GetGolemSettings as jest.Mock).mockRejectedValueOnce(new Error('private'));
  await mount({ listing });
  await click(button());
  expect(button()).toHaveAccessibleDescription(/Could not confirm the model list/);
  expect(row().queryByText(/Not listed/)).toBeNull();
  expect(button()).toHaveAttribute('aria-disabled', 'false');
});

it('ignores a lost reply and a late offline read superseded by a new Refresh on the same revision', async () => {
  let finish!: (r: unknown) => void;
  (GetGolemSettings as jest.Mock).mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    })
  );
  refresh
    .mockRejectedValueOnce(new Error('private'))
    .mockResolvedValueOnce(completed({ listing: { ...listing, total: 0, models: [] } }));
  await mount({ listing, listingFailure: 'rate_limited' });
  await click(button());
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(GetGolemSettings).toHaveBeenCalledTimes(1);
  expect(row().queryByText(/Showing the list from/)).toBeNull();
  expect(screen.queryByText(/private/)).toBeNull();
  await click(button());
  await act(async () => finish(settings({ listing })));
  expect(row().getByText('0 models listed on 2026-10-20')).toBeVisible();
  expect(refresh).toHaveBeenCalledTimes(2);
});

it('publishes repeated outcomes once in the permanent status region and keeps focus through failure and unsupported', async () => {
  jest.useFakeTimers();
  refresh
    .mockResolvedValueOnce(completed())
    .mockResolvedValueOnce(completed())
    .mockResolvedValueOnce(completed({ listingFailure: 'timeout', listing }, 'failed'))
    .mockResolvedValueOnce(completed({ listingFailure: 'listing_unsupported' }, 'unsupported'));
  await mount();
  const status = region();
  expect(status).toHaveAttribute('role', 'status');
  expect(status).toHaveAttribute('aria-live', 'polite');
  expect(status).toHaveAttribute('aria-atomic', 'true');
  const trigger = button();
  for (let i = 0; i < 4; i++) {
    await click(trigger);
    expect(trigger).toHaveFocus();
  }
  for (const text of [
    'Listed 1 model from hosted.',
    'Listed 1 model from hosted.',
    'Could not list models from hosted. Showing the list from 2026-10-20.',
    'hosted does not list its models. Add one by its exact name.',
  ]) {
    expect(status).toBeEmptyDOMElement();
    advance(400);
    expect(status).toHaveTextContent(text);
    advance(1000);
    expect(status).toHaveTextContent(text);
    advance(100);
  }
  advance(3000);
  expect(status).toBeEmptyDOMElement();
  expect(trigger).toHaveFocus();
});

async function stageAdd(preset: string, optIn = true) {
  await click(action('Add provider'));
  fireEvent.change(screen.getByLabelText('Preset'), { target: { value: preset } });
  if (preset === 'commandcode')
    fireEvent.change(screen.getByLabelText('New API key'), { target: { value: 'synthetic' } });
  if (optIn) await click(screen.getByRole('checkbox', { name: 'List models after Apply' }));
  await click(action('Done'));
}

it('declares the destination, scope and cost at Apply and delivers opted-in outcomes after Apply in dispatch order', async () => {
  jest.useFakeTimers();
  const hosted = {
    ...provider,
    name: 'commandcode',
    endpoint: 'https://api.commandcode.ai/provider',
  };
  const local = {
    ...provider,
    name: 'ollama',
    endpoint: 'http://127.0.0.1:11434',
    apiFormat: 'ollama',
    credentialState: 'none',
    credentialSource: 'none',
    classification: 'local',
  };
  const pending = challenge();
  pending.challenge.destinations[0].provider = hosted.name;
  pending.challenge.destinations[0].endpoint = hosted.endpoint;
  (ApplyGolemSettings as jest.Mock).mockResolvedValueOnce(pending);
  (ConfirmGolemSettingsApply as jest.Mock).mockResolvedValueOnce({
    status: 'applied',
    projection: {
      ...settings(),
      revision: 'f'.repeat(64),
      providers: [{ ...hosted, listing }, provider, { ...local, listingFailure: 'timeout' }],
    },
    listingOutcomes: [
      { provider: hosted.name, outcome: 'listed' },
      { provider: local.name, outcome: 'failed' },
    ],
  });
  await mount({}, { credentialStore: { backend: 'keychain', state: 'available' } });
  await stageAdd('ollama');
  await stageAdd('commandcode');
  for (const name of [hosted.name, local.name]) {
    const added = within(screen.getByTestId(`provider-row-${name}`));
    expect(added.getByText('List models after Apply')).toBeVisible();
    expect(added.queryByRole('button', { name: /Refresh models/ })).toBeNull();
  }
  expect(ApplyGolemSettings).not.toHaveBeenCalled();
  expect(refresh).not.toHaveBeenCalled();
  await click(action('Apply'));
  expect(ApplyGolemSettings).toHaveBeenCalledTimes(1);
  const prompt = within(screen.getByTestId('golem-grant-alert'));
  expect(
    prompt.getByText(
      'Approve this remote destination for Golem before Apply. Requested model lists are fetched after the configuration is saved. This is a settings approval, separate from run approval.'
    )
  ).toBeVisible();
  expect(prompt.getByText(hosted.endpoint)).toBeVisible();
  expect(prompt.getByText('List models')).toBeVisible();
  expect(prompt.getByText('One request. No tokens.')).toBeVisible();
  expect(prompt.queryByText(/Only the Golem/)).toBeNull();
  expect(ConfirmGolemSettingsApply).not.toHaveBeenCalled();
  await click(action('Confirm destination'));
  expect(ConfirmGolemSettingsApply).toHaveBeenCalledWith({
    request: (ApplyGolemSettings as jest.Mock).mock.calls[0][0],
    challengeToken: 'listing-token',
  });
  expect(refresh).not.toHaveBeenCalled();
  expect(screen.getByText('1 model listed on 2026-10-20')).toBeVisible();
  for (const text of [
    'Configuration applied.',
    'Listed 1 model from commandcode.',
    'Could not list models from ollama. The request timed out. No previous list.',
  ]) {
    expect(region()).toBeEmptyDOMElement();
    advance(400);
    expect(region()).toHaveTextContent(text);
    advance(1100);
  }
  advance(5000);
  expect(region()).toBeEmptyDOMElement();
});

it('has no listing action on a plain add or preset selection', async () => {
  await mount();
  await stageAdd('commandcode', false);
  const added = within(screen.getByTestId('provider-row-commandcode'));
  expect(added.queryByText('List models after Apply')).toBeNull();
  (ApplyGolemSettings as jest.Mock).mockResolvedValue({
    status: 'applied',
    projection: settings(),
  });
  await click(action('Apply'));
  const { changes } = (ApplyGolemSettings as jest.Mock).mock.calls[0][0];
  expect(changes.find(({ kind }: { kind: string }) => kind === 'provider-add')).not.toHaveProperty(
    'listAfterApply'
  );
  expect(refresh).not.toHaveBeenCalled();
});

it('expires a listing challenge outside the write timer and cancels it without sending a second request', async () => {
  jest.useFakeTimers();
  refresh.mockResolvedValue(challenge());
  await mount();
  await click(button());
  advance(601_000);
  await click(action(approve));
  expect(CancelGolemSettingsApply).toHaveBeenCalledWith('listing-token');
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(ConfirmGolemSettingsApply).not.toHaveBeenCalled();
  expect(button()).toHaveFocus();
});

it.each([
  ['cancelled', 'Stopped listing models from hosted.'],
  ['skipped', 'Skipped listing models from hosted. Refresh models to try again.'],
])('announces %s without inventing a session failure', async (outcome, text) => {
  jest.useFakeTimers();
  await mount();
  refresh.mockResolvedValue(completed({}, outcome));
  await click(button());
  advance(400);
  expect(region()).toHaveTextContent(text);
  expect(row().getByText('Not listed with this key yet')).toBeVisible();
});

it('describes a listing wait only during the requested write, never during approval cancellation', async () => {
  await mount();
  await stageAdd('commandcode');
  let finishApply!: (r: unknown) => void;
  let finishCancel!: (r: unknown) => void;
  (ApplyGolemSettings as jest.Mock).mockReturnValueOnce(
    new Promise((resolve) => {
      finishApply = resolve;
    })
  );
  (CancelGolemSettingsApply as jest.Mock).mockReturnValueOnce(
    new Promise((resolve) => {
      finishCancel = resolve;
    })
  );
  await click(action('Apply'));
  const progress = () => screen.queryByText('Applying and requesting model lists…');
  expect(progress()).toBeVisible();
  await act(async () => finishApply(challenge()));
  expect(progress()).toBeNull();
  await click(action('Cancel approval'));
  expect(progress()).toBeNull();
  await act(async () => finishCancel({ status: 'cancelled' }));
  expect(refresh).not.toHaveBeenCalled();
});

it('recovers an unknown applied result with one offline read and never automatically replays a request', async () => {
  await mount({ listing });
  await stageAdd('commandcode');
  (ApplyGolemSettings as jest.Mock).mockRejectedValueOnce(new Error('private payload'));
  (GetGolemSettings as jest.Mock).mockResolvedValueOnce({
    ...settings(),
    revision: 'b'.repeat(64),
  });
  await click(action('Apply'));
  expect(ApplyGolemSettings).toHaveBeenCalledTimes(1);
  expect(GetGolemSettings).toHaveBeenCalledTimes(1);
  expect(ReloadGolemSettings).toHaveBeenCalledTimes(1);
  expect(screen.queryByText(/private payload/)).toBeNull();
  expect(refresh).not.toHaveBeenCalled();
});

it.each(['partial', 'uncertain'])(
  'clears stale facts during a store operation with %s outcome before the offline answer arrives',
  async (credentialOutcome) => {
    const store = { credentialStore: { backend: 'keychain', state: 'available' } };
    await mount({ listing, keyMigratable: true }, store);
    await click(screen.getByRole('button', { name: /Move to Keychain/i }));
    expect(row().getByText('1 model listed on 2026-10-20')).toBeVisible();
    (ApplyGolemSettings as jest.Mock).mockResolvedValueOnce({
      status: 'diagnostics',
      consentOutcome: 'unchanged',
      credentialOutcome,
      diagnostics: [
        {
          code: 'credential_store_failed',
          subjectKind: 'provider',
          subjectName: 'hosted',
          blocking: true,
        },
      ],
    });
    let finish!: (r: unknown) => void;
    (GetGolemSettings as jest.Mock).mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      })
    );
    await click(action('Apply'));
    expect(GetGolemSettings).toHaveBeenCalledTimes(1);
    expect(row().queryByText('1 model listed on 2026-10-20')).toBeNull();
    await act(async () =>
      finish({
        ...settings({ credentialSource: 'store', listing: { ...listing, total: 0, models: [] } }),
        ...store,
      })
    );
    expect(row().getByText('0 models listed on 2026-10-20')).toBeVisible();
    expect(refresh).not.toHaveBeenCalled();
  }
);

it('refuses to confirm if the provider is edited while its approval request is in flight', async () => {
  let finish!: (r: unknown) => void;
  refresh.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    })
  );
  await mount();
  await click(button());
  await click(action('Edit provider hosted'));
  fireEvent.change(screen.getByLabelText('New API key'), { target: { value: 'synthetic' } });
  await act(async () => finish(challenge()));
  expect(action(approve)).toHaveAttribute('aria-disabled', 'true');
  await click(action(approve));
  expect(refresh).toHaveBeenCalledTimes(1);
  await click(
    within(screen.getByTestId('golem-grant-alert')).getByRole('button', { name: 'Cancel' })
  );
  expect(screen.getByLabelText('New API key')).toHaveValue('synthetic');
});

it('keeps applied lists out of a profile preview and invalidates them if the replacement reply is lost', async () => {
  (ListGolemProfiles as jest.Mock).mockResolvedValue({
    status: 'loaded',
    profiles: [{ id: 'curated/local', description: 'Local', curated: true }],
  });
  const { name, endpoint, apiFormat, classification } = provider;
  (LoadGolemProfile as jest.Mock).mockResolvedValue({
    status: 'loaded',
    profileId: 'curated/local',
    sourceRevision: 'c'.repeat(64),
    projection: {
      state: 'ready',
      editable: true,
      readOnly: false,
      models: [],
      routes: [],
      diagnostics: [],
      providers: [
        {
          name,
          endpoint,
          apiFormat,
          classification,
          keyMigratable: false,
          credentialState: 'none',
          credentialSource: 'none',
        },
      ],
    },
  });
  await mount({ listing });
  await click(action('Source'));
  await click(await screen.findByRole('option', { name: /Curated local/ }));
  expect(LoadGolemProfile).toHaveBeenCalledTimes(1);
  expect(row().queryByText(/model listed/)).toBeNull();
  expect(row().queryByRole('button', { name: /Refresh models/ })).toBeNull();
  (ApplyGolemSettings as jest.Mock).mockRejectedValueOnce(new Error('lost'));
  (GetGolemSettings as jest.Mock).mockResolvedValueOnce({
    ...settings(),
    revision: 'd'.repeat(64),
  });
  await click(action('Apply'));
  expect(GetGolemSettings).toHaveBeenCalledTimes(1);
  expect(row().queryByText(/model listed/)).toBeNull();
  expect(refresh).not.toHaveBeenCalled();
});

it('drops a pending count when another refresh discovers that credential has changed', async () => {
  jest.useFakeTimers();
  const other = { ...provider, name: 'other' };
  await mount({}, { providers: [provider, other] });
  refresh
    .mockResolvedValueOnce({
      ...completed(),
      projection: { ...settings(), providers: [{ ...provider, listing }, other] },
    })
    .mockResolvedValueOnce({
      ...completed(),
      projection: { ...settings(), providers: [provider, { ...other, listing }] },
      listingOutcomes: [{ provider: 'other', outcome: 'listed' }],
    });
  await click(button());
  await click(action('Refresh models for other'));
  advance(400);
  expect(region()).toHaveTextContent('Listed 1 model from other.');
});

it('uses plural wording when Apply requests approval for multiple remote listing destinations', async () => {
  const multi = challenge();
  multi.challenge.destinations = [
    {
      provider: 'commandcode',
      model: '',
      classification: 'remote',
      endpoint: 'https://api.commandcode.ai/provider',
      provenance: ['listing/openai-compat'],
    },
    {
      provider: 'other',
      model: '',
      classification: 'remote',
      endpoint: 'https://other.example.com/v1',
      provenance: ['listing/openai-compat'],
    },
  ];
  (ApplyGolemSettings as jest.Mock).mockResolvedValueOnce(multi);
  await mount();
  await stageAdd('commandcode');
  await click(action('Apply'));
  const prompt = within(screen.getByTestId('golem-grant-alert'));
  expect(
    prompt.getByText(
      'Approve these 2 remote destinations for Golem before Apply. Requested model lists are fetched after the configuration is saved. This is a settings approval, separate from run approval.'
    )
  ).toBeVisible();
});
