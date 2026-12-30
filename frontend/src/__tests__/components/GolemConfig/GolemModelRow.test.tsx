/**
 * #490: the Golem model row, its picker and the Shared configuration card,
 * driven through the real workspace over the projection Firn emits for the
 * design's hybrid-cc profile (internal/ai/testdata/golem_model_row, pinned by
 * golem_model_row_test.go). The request Use model sends is pinned in the same
 * directory, and the Go test proves the planner writes the expected document
 * for it.
 */

import fs from 'fs';
import path from 'path';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { GolemConfigWorkspace } from '../../../components/GolemConfig/GolemConfigWorkspace';
import * as golemModel from '../../../components/GolemConfig/golemModel';
import type { ModelProjection, ProviderProjection } from '../../../types/golem';
import { useGolemStore } from '../../../stores/golemStore';
import { derivedFacts } from '../../helpers/capabilityFacts';

jest.mock('../../../wails/bindings', () => ({
  ReloadGolemSettings: jest.fn(),
  PlanGolemModelCheck: jest.fn().mockResolvedValue({ status: 'unavailable' }),
  RefreshGolemProviderModels: jest.fn(),
  RetryGolemCredentials: jest.fn(),
  ApplyGolemSettings: jest.fn(),
  CreateGolemSettings: jest.fn(),
  ConfirmGolemSettingsApply: jest.fn(),
  CancelGolemSettingsApply: jest.fn(),
  ConfirmGolemDestinationGrants: jest.fn(),
  PrepareGolemDestinationGrants: jest.fn(),
  ListGolemProfiles: jest.fn(),
  LoadGolemProfile: jest.fn(),
}));
import {
  ApplyGolemSettings,
  ConfirmGolemSettingsApply,
  ListGolemProfiles,
  PrepareGolemDestinationGrants,
  ReloadGolemSettings,
  RefreshGolemProviderModels,
  RetryGolemCredentials,
} from '../../../wails/bindings';

const fixtureDir = path.resolve(__dirname, '../../../../../internal/ai/testdata/golem_model_row');
const readFixture = <T,>(name: string): T =>
  JSON.parse(fs.readFileSync(path.join(fixtureDir, name), 'utf8')) as T;

interface Reload {
  busy: boolean;
  projection: Record<string, unknown> & { revision: string };
}
const hybrid = (): Reload => readFixture<Reload>('hybrid-cc.reload.json');
// A projection without live listing still supports declaration in Shared configuration.
const withoutDiscovery = (): Reload => {
  const reload = hybrid();
  for (const provider of reload.projection.providers as Array<Record<string, unknown>>)
    delete provider.listingState;
  delete reload.projection.capabilityStore;
  return reload;
};
const pinnedRequest = () =>
  readFixture<{ changes: Record<string, unknown>[] }>('hybrid-cc.use-glm.request.json');

/** Roles hybrid-cc authors whose names are not also use-case names. */
const ROLE_ONLY_NAMES = [
  'general',
  'judge',
  'fast',
  'coding',
  'lightweight',
  'cc-agent',
  'cc-coder',
  'cc-pro',
  'cc-review',
  'cc-grok',
  'cc-luna',
  'cc-flash',
  'cc-mimo',
];

const lastApply = () => (ApplyGolemSettings as jest.Mock).mock.calls.at(-1)?.[0];

async function mount(reload: Reload = hybrid()): Promise<void> {
  (ReloadGolemSettings as jest.Mock).mockResolvedValue(reload);
  render(<GolemConfigWorkspace onClose={() => {}} />);
  await screen.findByTestId('provider-row-llamacpp');
}

function inspectFailedModel() {
  act(() =>
    useGolemStore.setState({
      pickerRequest: {
        runId: 'refused',
        mode: 'settings',
        destination: { provider: 'llamacpp', model: 'qwen3.6:35b-a3b' },
      },
    })
  );
}

afterEach(() => {
  useGolemStore.setState({ pickerRequest: undefined });
});

const changeButton = () => screen.getByRole('button', { name: 'Change Golem model' });
const sharedToggle = () => screen.getByRole('button', { name: /^Shared configuration/ });
const picker = () => document.getElementById('golem-model-picker')!;
const golemCard = () => screen.getByRole('region', { name: 'Golem model' });

async function openPicker(): Promise<HTMLElement> {
  await userEvent.click(changeButton());
  return picker();
}

/** The option whose model name node reads `name`. */
function optionNamed(list: HTMLElement, name: string): HTMLElement {
  const option = within(list)
    .getAllByRole('option')
    .find((candidate) => within(candidate).queryByText(name) !== null);
  if (option === undefined) throw new Error(`no option named ${name}`);
  return option;
}

const optionNames = (list: HTMLElement): string[] =>
  within(list)
    .getAllByRole('option')
    .map((option) => option.querySelector('[data-model-name]')?.textContent ?? '');

async function tickApplyAnywayIfAsked(scope: HTMLElement): Promise<void> {
  const box = within(scope).queryByRole('checkbox', { name: 'Apply anyway' });
  if (box !== null) await userEvent.click(box);
}

beforeAll(() => {
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
    configurable: true,
    value(this: HTMLDialogElement) {
      this.setAttribute('open', '');
    },
  });
  Object.defineProperty(HTMLDialogElement.prototype, 'close', {
    configurable: true,
    value(this: HTMLDialogElement) {
      this.removeAttribute('open');
    },
  });
});

beforeEach(() => {
  jest.clearAllMocks();
  window.localStorage.clear();
  (ListGolemProfiles as jest.Mock).mockResolvedValue({ status: 'loaded', profiles: [] });
});

describe('the Golem model row', () => {
  it('opens on the model Golem runs, with no role named outside Shared configuration', async () => {
    await mount();
    const card = golemCard();
    expect(within(card).getByTestId('golem-model-current').textContent).toBe(
      'qwen3.6:35b-a3b via llamacpp'
    );
    expect(within(card).getByText('Local')).toBeInTheDocument();
    expect(within(card).getByText('Runs Golem chat and commit messages.')).toBeInTheDocument();

    expect(sharedToggle()).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByText('7 routes in this configuration; Firn uses 1')).toBeInTheDocument();
    const body = document.getElementById(sharedToggle().getAttribute('aria-controls')!)!;
    expect(body).not.toBeVisible();

    // Golem Configuration opens on the row, above Providers; Shared
    // configuration follows Providers.
    const providers = screen.getByRole('region', { name: /Providers/ });
    expect(card.compareDocumentPosition(providers) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(
      providers.compareDocumentPosition(sharedToggle()) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();

    const outside = document.body.cloneNode(true) as HTMLElement;
    outside.querySelector(`#${body.id}`)?.remove();
    for (const role of ROLE_ONLY_NAMES)
      expect(outside.textContent).not.toMatch(new RegExp(`(^|[^\\w-])${role}([^\\w-]|$)`));
  });

  it('is a disclosure: Change reads its state, keeps focus and folds a mounted picker', async () => {
    await mount();
    const change = changeButton();
    expect(change).toHaveAttribute('type', 'button');
    expect(change).toHaveAttribute('aria-expanded', 'false');
    expect(change).toHaveAttribute('aria-controls', 'golem-model-picker');
    expect(picker()).not.toBeVisible();

    await userEvent.click(change);
    expect(change).toHaveAttribute('aria-expanded', 'true');
    expect(document.activeElement).toBe(change);
    expect(picker()).toBeVisible();
    // The fold follows its toggle, so Tab reaches it next.
    expect(
      change.compareDocumentPosition(picker()) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();

    await userEvent.click(change);
    expect(change).toHaveAttribute('aria-expanded', 'false');
    expect(picker()).toBeInTheDocument();
    expect(picker()).not.toBeVisible();
  });
});

describe('#459 evidence in Golem Configuration', () => {
  function current(reload: Reload) {
    return (reload.projection.models as ModelProjection[]).find((m) => m.role === 'fast')!;
  }

  it('keeps access separate from eligibility and jumps to the right provider key without writing', async () => {
    const reload = hybrid();
    current(reload).access = { state: 'refused', status: 403, at: '2026-10-25T16:00:00Z' };
    await mount(reload);
    expect(within(golemCard()).getByText('Can run Golem')).toBeVisible();
    expect(golemCard()).toHaveTextContent(/Provider refused.*403/);
    await userEvent.click(screen.getByRole('button', { name: /Review access/ }));
    const key = screen.getByLabelText('New API key');
    expect(key).toHaveFocus();
    expect(screen.getByRole('button', { name: 'Edit provider llamacpp' })).toHaveAttribute(
      'aria-expanded',
      'true'
    );
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByRole('button', { name: 'Edit provider llamacpp' })).toHaveFocus();

    await userEvent.click(screen.getByRole('button', { name: /Review access/ }));
    const reopenedKey = screen.getByLabelText('New API key');
    expect(reopenedKey).toHaveFocus();
    await userEvent.type(reopenedKey, 'new-test-value');
    await userEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(golemCard()).not.toHaveTextContent('Provider refused');
    expect(ApplyGolemSettings).not.toHaveBeenCalled();
  });

  it('masks access and the listing during Clear key, then preserves both on an unchanged migration', async () => {
    const reload = hybrid();
    reload.projection.credentialStore = { backend: 'keychain', state: 'available' };
    current(reload).access = { state: 'refused', status: 403, at: '2026-10-25T16:00:00Z' };
    const provider = (reload.projection.providers as ProviderProjection[]).find(
      (entry) => entry.name === 'llamacpp'
    )!;
    provider.keyMigratable = true;
    provider.listingState = 'ready';
    provider.listing = {
      total: 1,
      models: ['org/one'],
      truncated: 0,
      listedAt: new Date(2026, 9, 20, 12).toISOString().replace('.000Z', 'Z'),
    };
    provider.credentialSource = 'file';
    provider.credentialState = 'available';
    await mount(reload);

    await userEvent.click(screen.getByRole('button', { name: 'Edit provider llamacpp' }));
    await userEvent.click(screen.getByLabelText(/Clear/));
    expect(screen.getByLabelText('New API key')).toBeDisabled();
    expect(golemCard()).not.toHaveTextContent('Provider refused');
    expect(screen.queryByRole('button', { name: /Review access/ })).toBeNull();
    expect(screen.queryByText('1 model listed on 2026-10-20')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(golemCard()).toHaveTextContent(/Provider refused.*403/);

    await userEvent.click(screen.getByRole('button', { name: /Move to Keychain/i }));
    expect(golemCard()).toHaveTextContent(/Provider refused.*403/);
    expect(screen.getByText('1 model listed on 2026-10-20')).toBeVisible();
  });

  it('keeps the previewed card open when clicking non-button text inside the detail strip', async () => {
    const reload = hybrid();
    await mount(reload);
    const fold = await openPicker();
    const options = within(fold)
      .getAllByRole('option')
      .filter((option) => option.closest('[role="listbox"]'));
    const other = options.findIndex((option) => within(option).queryByText('commandcode'));
    expect(other).toBeGreaterThanOrEqual(0);
    act(() => options[0].focus());
    await userEvent.keyboard('{Home}' + '{ArrowRight}'.repeat(other));
    const detail = within(fold).getByTestId('model-detail');
    expect(detail).toHaveTextContent('from commandcode');
    await userEvent.click(within(detail).getByTestId('golem-summary'));
    expect(detail).toHaveTextContent('from commandcode');
  });

  it.each(['Tab', 'click'])('keeps the preview provider for Review access by %s', async (how) => {
    const reload = hybrid();
    for (const m of reload.projection.models as ModelProjection[])
      m.access = { state: 'refused', status: 403 };
    await mount(reload);
    const fold = await openPicker();
    const options = within(fold)
      .getAllByRole('option')
      .filter((option) => option.closest('[role="listbox"]'));
    const other = options.findIndex((option) => within(option).queryByText('commandcode'));
    expect(other).toBeGreaterThanOrEqual(0);
    act(() => options[0].focus());
    await userEvent.keyboard('{Home}' + '{ArrowRight}'.repeat(other));
    const review = within(fold).getByRole('button', { name: 'Review access for commandcode' });
    if (how === 'Tab') {
      await userEvent.tab();
      expect(review).toHaveFocus();
      await userEvent.keyboard('{Enter}');
    } else {
      await userEvent.click(review);
    }
    expect(screen.getByRole('button', { name: 'Edit provider commandcode' })).toHaveAttribute(
      'aria-expanded',
      'true'
    );
    expect(screen.getByLabelText('New API key')).toHaveFocus();
    expect(screen.getByTestId('golem-model-current')).toHaveTextContent('via llamacpp');
  });

  it('does not apply an old test or flag to a staged endpoint', async () => {
    const reload = hybrid();
    const card = current(reload);
    delete card.capabilityOverride;
    delete card.unlistedFacts;
    card.capabilityFacts = derivedFacts(['chat', 'stream']);
    card.capabilityFacts.evidence[4] = {
      capability: 'tool_call',
      state: 'inconclusive',
      source: 'probe',
      detail: 'request_rejected',
      flag: { cause: 'run_refused', status: 400 },
    };
    await mount(reload);
    expect(golemCard()).toHaveTextContent('Provider refused the test request');
    await userEvent.click(screen.getByRole('button', { name: 'Edit provider llamacpp' }));
    const endpoint = screen.getByLabelText('Endpoint');
    await userEvent.clear(endpoint);
    await userEvent.type(endpoint, 'http://127.0.0.1:8091');
    await userEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(golemCard()).not.toHaveTextContent(/refused/);
    expect(golemCard()).toHaveTextContent('Tool support not verified');
    const fold = await openPicker();
    expect(within(fold).getByTestId('golem-summary')).not.toHaveTextContent(/refused/);
    await userEvent.click(within(fold).getByRole('button', { name: /Details of qwen3.6/ }));
    expect(within(fold).getByText('Saved answers before staged changes')).toBeVisible();
  });

  it('shows a saved answer in the popup and Details, with relative age and accessible date', async () => {
    const reload = hybrid();
    const model = current(reload);
    const when = new Date();
    when.setDate(when.getDate() - 3);
    const at = when.toISOString().slice(0, 19) + 'Z';
    model.access = { state: 'answered', at };
    model.capabilityFacts.evidence[4] = {
      capability: 'tool_call',
      state: 'yes',
      source: 'probe',
      method: 'chat-stream-tools',
      checkedAt: at,
      flag: { cause: 'run_refused', status: 400, at },
    };
    await mount(reload);
    expect(golemCard()).toHaveTextContent('Last succeeded here 3 days ago');
    const fold = await openPicker();
    expect(within(fold).getByTestId('golem-summary').textContent).toMatch(
      /^tool_call: .*refused.*400/
    );
    const option = optionNamed(within(fold).getByRole('listbox'), model.modelName);
    act(() => option.focus());
    const popup = screen.getByRole('tooltip');
    expect(popup).toHaveTextContent('Details');
    expect(within(popup).getAllByRole('listitem')).toHaveLength(7);
    const detailButton = within(fold).getByRole('button', { name: /Details of qwen3.6/ });
    const table = document.getElementById(detailButton.getAttribute('aria-controls')!)!;
    await userEvent.click(detailButton);
    for (const node of [popup, table]) {
      expect(node).toHaveTextContent(
        /tool_call: yes, checked 3 days ago.*with a streamed test request/
      );
      const time = node.querySelector('time')!;
      expect(time).toHaveAttribute('datetime', at);
      expect(time.querySelector('[aria-hidden="true"]')).toHaveTextContent('3 days ago');
      expect(time).toHaveTextContent(/on \d{4}-\d{2}-\d{2}/);
    }
  });

  it('explains another adapter on an unverified model without counting it', async () => {
    const reload = hybrid();
    const model = (reload.projection.models as ModelProjection[]).find(
      (m) => m.modelName === 'xai/grok-4.6'
    )!;
    model.capabilityFacts.evidence[4].otherAdapter = {
      adapter: 'ollama',
      state: 'yes',
      method: 'ollama-show',
    };
    await mount(reload);
    const fold = await openPicker();
    const option = within(fold).getByRole('option', { name: /xai\/grok/ });
    await userEvent.click(option);
    const details = within(fold).getByRole('button', { name: /Details of xai\/grok/ });
    const panel = document.getElementById(details.getAttribute('aria-controls')!)!;
    expect(panel).not.toBeVisible();
    await userEvent.click(details);
    expect(panel).toBeVisible();
    expect(details.closest('[role=option]')).toBeNull();
    expect(panel).toHaveTextContent(
      /Tool support not verified.*Not counted: yes, reported by Ollama's own API, not tested through this endpoint/
    );
    expect(option).toHaveAttribute('aria-selected', 'false');
  });

  it.each(['unreadable', 'disabled'])('explains a %s store inside Details only', async (status) => {
    const reload = hybrid();
    reload.projection.capabilityStore = status;
    await mount(reload);
    expect(screen.queryByText(/Firn could not read its capability store/)).toBeNull();
    const fold = await openPicker();
    await userEvent.click(within(fold).getByRole('button', { name: /Details of qwen3.6/ }));
    expect(
      within(fold).getByText(
        /Firn could not read its capability store.*configuration.*model catalog/
      )
    ).toBeVisible();
    expect(golemCard()).not.toHaveTextContent(/Last succeeded here|Review access/);
  });
});

describe('the picker', () => {
  it('keeps current on the model Golem runs and marks a pending pick selected', async () => {
    await mount();
    const fold = await openPicker();
    const can = within(fold).getByRole('group', { name: 'Can run Golem' });
    const strip = () => within(fold).getByTestId('model-detail');
    expect(strip()).toHaveAttribute('data-state', 'current');

    await userEvent.click(optionNamed(can, 'gemma4:31b'));
    const current = optionNamed(can, 'qwen3.6:35b-a3b');
    const pick = optionNamed(can, 'gemma4:31b');
    expect(within(current).getByText('current')).toBeVisible();
    expect(current).toHaveAttribute('aria-selected', 'false');
    expect(pick).toHaveAttribute('aria-selected', 'true');
    expect(within(pick).getByText('selected')).toBeVisible();
    expect(within(pick).getByText('selected')).toHaveAttribute('aria-hidden', 'true');
    expect(within(strip()).getByText('selected')).toBeVisible();
    expect(strip()).toHaveAttribute('data-state', 'selected');
  });

  it('lists every authored model once: who can run Golem first, then unverified choices with their reasons', async () => {
    await mount();
    const fold = await openPicker();
    const can = within(fold).getByRole('group', { name: 'Can run Golem' });
    // [#459] go-llm's catalog says yes to tool calls for the two qwen3 models
    // with no list; an explicit list answers for the rest.
    expect(optionNames(can).sort()).toEqual(
      [
        'gemma4:31b',
        'moonshotai/Kimi-K2.7-Code',
        'qwen3-coder-next:latest',
        'qwen3.5:9b-mtp',
        'qwen3.6:35b-a3b',
        'zai-org/GLM-5.2',
      ].sort()
    );
    // The current model is marked.
    expect(within(optionNamed(can, 'qwen3.6:35b-a3b')).getByText('current')).toBeInTheDocument();
    // Each card names its provider; the provider select starts on All providers.
    expect(
      within(optionNamed(can, 'zai-org/GLM-5.2')).getByText('commandcode')
    ).toBeInTheDocument();
    expect(within(fold).getByLabelText('Provider')).toHaveValue('');
    expect(
      within(within(fold).getByLabelText('Provider')).getByRole('option', { name: 'All providers' })
    ).toBeInTheDocument();

    const unverified = within(fold).getByRole('group', { name: 'Not verified' });
    const items = within(unverified).getAllByRole('option');
    for (const item of items) expect(item.querySelector('a,button,input,select')).toBeNull();
    expect(items).toHaveLength(7);
    const reasonOf = (name: string) =>
      items
        .find((item) => item.querySelector('[data-model-name]')?.textContent === name)
        ?.querySelector('[data-reason]')?.textContent;
    // [#459] Its type answers embed only; nothing has said no to chat.
    expect(reasonOf('qwen3-embedding:8b')).toBe(
      'Embedding model: chat not verified · Check and use'
    );
    for (const name of [
      'deepseek/deepseek-v4-pro',
      'deepseek/deepseek-v4-flash',
      'moonshotai/Kimi-K3',
      'xai/grok-4.6',
      'gpt-5.6-luna',
      'xiaomi/mimo-v2.5-pro',
    ])
      expect(reasonOf(name)).toBe('Tool support not verified · Check and use');

    // 6 + 7: thirteen models, each once.
    const all = [
      ...optionNames(can),
      ...items.map((item) => item.querySelector('[data-model-name]')?.textContent),
    ];
    expect(new Set(all).size).toBe(13);
    expect(all).toHaveLength(13);
  });

  it('narrows both groups with the name filter', async () => {
    await mount();
    const fold = await openPicker();
    await userEvent.type(within(fold).getByLabelText('Filter models'), 'kimi');
    expect(optionNames(within(fold).getByRole('group', { name: 'Can run Golem' }))).toEqual([
      'moonshotai/Kimi-K2.7-Code',
    ]);
    expect(optionNames(within(fold).getByRole('group', { name: 'Not verified' }))).toEqual([
      'moonshotai/Kimi-K3',
    ]);
  });

  it('files gemma4:31b by the card the staged change carries, and Details shows each card', async () => {
    await mount();
    const fold = await openPicker();
    const can = within(fold).getByRole('listbox', { name: 'Golem models' });
    // gemma4:31b backs three cards; one lists tool_call, and go-llm answers
    // for the whole model from that list (#459), so every card agrees.
    await userEvent.click(optionNamed(can, 'gemma4:31b'));
    const details = within(fold).getByRole('button', { name: 'Details of gemma4:31b' });
    await userEvent.click(details);
    const table = document.getElementById(details.getAttribute('aria-controls')!)!;
    expect(table).toBeVisible();
    expect(
      within(table)
        .getAllByRole('listitem')
        .map((item) => item.textContent)
    ).toContain('tool_call: yes, listed in the configuration');

    (ApplyGolemSettings as jest.Mock).mockResolvedValue({
      status: 'diagnostics',
      diagnostics: [],
      consentOutcome: 'unchanged',
    });
    await tickApplyAnywayIfAsked(fold);
    await userEvent.click(within(fold).getByRole('button', { name: 'Use model' }));
    await waitFor(() => expect(ApplyGolemSettings).toHaveBeenCalledTimes(1));
    const [change] = lastApply().changes;
    expect(change.modelFacts.model).toBe('gemma4:31b');
    expect(change.capabilityFacts.caps).toContain('tool_call');
  });

  it('keeps Details closed until the user opens it; the summary names no source', async () => {
    await mount();
    const fold = await openPicker();
    expect(within(fold).getByTestId('golem-summary').textContent).toBe(
      'chat, stream, tool_call: yes'
    );
    const details = within(fold).getByRole('button', { name: 'Details of qwen3.6:35b-a3b' });
    expect(details).toHaveAttribute('aria-expanded', 'false');
    const table = document.getElementById(details.getAttribute('aria-controls')!)!;
    expect(table).not.toBeVisible();

    await userEvent.click(
      optionNamed(within(fold).getByRole('listbox', { name: 'Golem models' }), 'zai-org/GLM-5.2')
    );
    const glmDetails = within(fold).getByRole('button', { name: 'Details of zai-org/GLM-5.2' });
    expect(glmDetails).toHaveAttribute('aria-expanded', 'false');
    await userEvent.click(glmDetails);
    expect(glmDetails).toHaveAttribute('aria-expanded', 'true');
    expect(document.activeElement).toBe(glmDetails);
    expect(
      within(document.getElementById(glmDetails.getAttribute('aria-controls')!)!).getAllByText(
        /listed in the configuration/
      ).length
    ).toBeGreaterThan(0);
  });

  it('[#506] says in Details when the model has no context window, and how to set one', async () => {
    await mount();
    const fold = await openPicker();
    const details = within(fold).getByRole('button', { name: 'Details of qwen3.6:35b-a3b' });
    const region = document.getElementById(details.getAttribute('aria-controls')!)!;
    const line = within(region).getByText(
      'Context window not set. Golem chat on this model uses an 8,192-token input budget. To set it, add context_window to this model in the configuration file.'
    );
    expect(line).not.toBeVisible();
    await userEvent.click(details);
    expect(line).toBeVisible();
    // Plain text, read when Details is read: no live region announces it.
    expect(line.closest('[aria-live], [role="status"], [role="alert"], [role="log"]')).toBeNull();
  });

  it('[#506] says nothing about the window in Details when the model has one', async () => {
    const reload = hybrid();
    const models = reload.projection.models as Array<Record<string, unknown>>;
    reload.projection = {
      ...reload.projection,
      models: models.map((model) =>
        model.role === 'fast' ? { ...model, contextWindow: 32768 } : model
      ),
    };
    await mount(reload);
    const fold = await openPicker();
    const details = within(fold).getByRole('button', { name: 'Details of qwen3.6:35b-a3b' });
    await userEvent.click(details);
    const region = document.getElementById(details.getAttribute('aria-controls')!)!;
    expect(within(region).getAllByRole('listitem').length).toBeGreaterThan(0);
    expect(within(region).queryByText(/Context window not set/)).not.toBeInTheDocument();
  });

  it('offers no type or Kind select', async () => {
    await mount();
    const fold = await openPicker();
    expect(within(fold).queryByLabelText('Type')).toBeNull();
    expect(within(fold).queryByLabelText(/Kind/)).toBeNull();
    expect(within(fold).getAllByRole('combobox')).toHaveLength(1); // the provider select
  });

  it('says what picking zai-org/GLM-5.2 does, in words, naming no role and no fallback', async () => {
    await mount();
    const fold = await openPicker();
    await userEvent.click(
      optionNamed(within(fold).getByRole('listbox', { name: 'Golem models' }), 'zai-org/GLM-5.2')
    );
    const message = within(fold).getByTestId('golem-impact');
    expect(
      within(message)
        .getAllByRole('listitem')
        .map((item) => item.textContent)
    ).toEqual([
      'Golem chat and commit messages will use zai-org/GLM-5.2 via commandcode.',
      'The golem CLI uses this setting too when it loads the same configuration.',
      'Its fallbacks are under Shared configuration.',
    ]);
    // Not a live region.
    expect(message.closest('[aria-live]')).toBeNull();
    expect(within(fold).queryByLabelText('Note')).toBeNull();
    for (const name of [...ROLE_ONLY_NAMES, 'agent-m'])
      expect(message.textContent).not.toMatch(new RegExp(`(^|[^\\w-])${name}([^\\w-]|$)`));
  });

  it('[#480] says a hand-written price and quality ceiling are not copied to the pick, and asks nothing', async () => {
    const reload = hybrid();
    const models = reload.projection.models as Array<Record<string, unknown>>;
    reload.projection = {
      ...reload.projection,
      models: models.map((model) =>
        model.role === 'fast' ? { ...model, hasPrice: true, hasQualityCtxCeiling: true } : model
      ),
    };
    await mount(reload);
    const fold = await openPicker();
    await userEvent.click(
      optionNamed(within(fold).getByRole('listbox', { name: 'Golem models' }), 'zai-org/GLM-5.2')
    );
    expect(
      within(within(fold).getByTestId('golem-impact'))
        .getAllByRole('listitem')
        .map((item) => item.textContent)
    ).toContain(
      'The current model has a price and a quality context ceiling set up by hand. This change will not copy them to the model you pick.'
    );
    expect(within(fold).queryByRole('checkbox')).toBeNull();

    // Use model applies at once, and the request is the one without them.
    (ApplyGolemSettings as jest.Mock).mockResolvedValue({
      status: 'conflict',
      conflict: 'target',
      consentOutcome: 'unchanged',
    });
    await userEvent.click(within(fold).getByRole('button', { name: 'Use model' }));
    await waitFor(() => expect(ApplyGolemSettings).toHaveBeenCalledTimes(1));
    expect(lastApply().changes).toEqual(pinnedRequest().changes);
  });
});

describe('Use model', () => {
  const consentRequired = () => ({
    status: 'consent_required',
    challenge: {
      token: 'challenge-token-1',
      expiresAt: Date.now() + 600_000,
      destinations: [
        {
          provider: 'commandcode',
          model: 'zai-org/GLM-5.2',
          endpoint: 'https://api.commandcode.ai/provider',
          classification: 'remote',
          provenance: ['agent'],
        },
      ],
    },
  });

  it('applies the picked model in one step, with the challenge in the picker, then returns focus to Change', async () => {
    const reload = hybrid();
    await mount(reload);
    const fold = await openPicker();
    await userEvent.click(
      optionNamed(within(fold).getByRole('listbox', { name: 'Golem models' }), 'zai-org/GLM-5.2')
    );
    (ApplyGolemSettings as jest.Mock).mockResolvedValue(consentRequired());
    // #493: the pick forks fast for agent; completion, which also reaches
    // fast, keeps its chain, so nothing is asked.
    expect(within(fold).queryByRole('checkbox', { name: 'Apply anyway' })).not.toBeInTheDocument();
    await userEvent.click(within(fold).getByRole('button', { name: 'Use model' }));

    await waitFor(() => expect(ApplyGolemSettings).toHaveBeenCalledTimes(1));
    const request = lastApply();
    // Only the picker's change, exactly what the route editor and Apply send.
    expect(request.changes).toEqual(pinnedRequest().changes);
    expect(request.changes[0]).not.toHaveProperty('confirmUnknownUseCases');
    expect(request.targetRevision).toBe(reload.projection.revision);

    // The challenge shows in the picker; nothing is written until it passes.
    const confirm = await within(picker()).findByRole('button', { name: 'Confirm destination' });
    expect(picker()).toBeVisible();
    expect(ConfirmGolemSettingsApply).not.toHaveBeenCalled();

    const applied = hybrid().projection;
    (ConfirmGolemSettingsApply as jest.Mock).mockResolvedValue({
      status: 'applied',
      projection: { ...applied, revision: 'e'.repeat(64) },
    });
    await userEvent.click(confirm);
    await waitFor(() => expect(changeButton()).toHaveAttribute('aria-expanded', 'false'));
    expect(picker()).not.toBeVisible();
    await waitFor(() => expect(document.activeElement).toBe(changeButton()));
  });

  it('shows a refusal in the picker', async () => {
    await mount();
    const fold = await openPicker();
    await userEvent.click(
      optionNamed(within(fold).getByRole('listbox', { name: 'Golem models' }), 'zai-org/GLM-5.2')
    );
    (ApplyGolemSettings as jest.Mock).mockResolvedValue({
      status: 'conflict',
      conflict: 'target',
      consentOutcome: 'unchanged',
    });
    await tickApplyAnywayIfAsked(fold);
    // A conflict settles the draft, which remounts this card: an alert region
    // inside it would be created together with the conflict, which WebKit
    // reports as created and VoiceOver does not speak. Pin the cause: the
    // region announcing it is waiting, empty, outside the card, and stays the
    // same element.
    const region = screen.getByTestId('golem-conflict-alert');
    expect(region).toHaveAttribute('role', 'alert');
    expect(region).toBeEmptyDOMElement();
    expect(picker()).not.toContainElement(region);
    await userEvent.click(within(fold).getByRole('button', { name: 'Use model' }));
    expect(
      await within(picker()).findByText(
        /The configuration or a model capability answer changed while this draft was open/
      )
    ).toBeInTheDocument();
    expect(screen.getByTestId('golem-conflict-alert')).toBe(region);
    await waitFor(() =>
      expect(region).toHaveTextContent(
        /The configuration or a model capability answer changed while this draft was open/
      )
    );
  });

  it.each([
    ['recovers focus lost with the card', false],
    ['preserves focus the user moved elsewhere', true],
  ])('announces a Use model conflict after it %s', async (_, moveFocus) => {
    let finish!: (result: unknown) => void;
    (ApplyGolemSettings as jest.Mock).mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      })
    );
    await mount();
    const fold = await openPicker();
    await userEvent.click(
      optionNamed(within(fold).getByRole('listbox', { name: 'Golem models' }), 'zai-org/GLM-5.2')
    );
    const region = screen.getByTestId('golem-conflict-alert');
    await userEvent.click(within(fold).getByRole('button', { name: 'Use model' }));
    const oldChange = changeButton();
    expect(oldChange).toHaveFocus();
    const title = screen.getByRole('heading', { name: 'Golem Configuration' });
    if (moveFocus) act(() => title.focus());

    const textAtFocus: (string | null)[] = [];
    const recordFocus = (event: FocusEvent) => {
      if (event.target === changeButton()) textAtFocus.push(region.textContent);
    };
    document.addEventListener('focusin', recordFocus);
    const published: { text: string | null; focus: Element | null }[] = [];
    const observer = new MutationObserver(() => {
      if (region.textContent !== '')
        published.push({ text: region.textContent, focus: document.activeElement });
    });
    observer.observe(region, { childList: true, subtree: true, characterData: true });
    jest.useFakeTimers();
    try {
      await act(async () => {
        finish({ status: 'conflict', conflict: 'target', consentOutcome: 'unchanged' });
      });
      expect(changeButton()).not.toBe(oldChange);
      expect(textAtFocus).toEqual(moveFocus ? [] : ['']);
      expect(moveFocus ? title : changeButton()).toHaveFocus();
      // DOM focus alone did not prevent VoiceOver swallowing the next-task alert.
      await act(async () => jest.advanceTimersByTime(399));
      expect(region).toBeEmptyDOMElement();
      expect(published).toHaveLength(0);
      await act(async () => jest.advanceTimersByTime(1));
      expect(published).toHaveLength(1);
      expect(published[0].focus).toBe(moveFocus ? title : changeButton());
      expect(published[0].text).toContain(
        'The configuration or a model capability answer changed while this draft was open'
      );
      expect(screen.getByTestId('golem-conflict-alert')).toBe(region);
      expect(within(picker()).getByRole('button', { name: 'Reload & review draft' })).toBeEnabled();

      await userEvent.setup({ advanceTimers: jest.advanceTimersByTime }).tab();
      expect(published).toHaveLength(1);
    } finally {
      observer.disconnect();
      document.removeEventListener('focusin', recordFocus);
      jest.useRealTimers();
    }
  });

  it('keeps a later destination check out of the picker', async () => {
    await mount();
    const fold = await openPicker();
    await userEvent.click(
      optionNamed(within(fold).getByRole('listbox', { name: 'Golem models' }), 'zai-org/GLM-5.2')
    );
    (ApplyGolemSettings as jest.Mock).mockResolvedValue({
      status: 'diagnostics',
      diagnostics: [
        {
          code: 'eligibility_ineligible',
          subjectKind: 'use_case',
          subjectName: 'agent',
          blocking: true,
        },
      ],
      consentOutcome: 'unchanged',
    });
    await tickApplyAnywayIfAsked(fold);
    await userEvent.click(within(fold).getByRole('button', { name: 'Use model' }));
    // The refusal's diagnostic shows in the picker, not folded away in a row.
    expect(
      await within(picker()).findByRole('list', { name: 'Why the model was not applied' })
    ).toBeInTheDocument();

    // Check destinations… is the page's own flow, not the picker's write.
    (PrepareGolemDestinationGrants as jest.Mock).mockResolvedValue(consentRequired());
    await userEvent.click(await screen.findByRole('button', { name: 'Check destinations…' }));
    const approve = await screen.findByRole('button', { name: 'Approve 1 destination' });
    expect(picker()).not.toContainElement(approve);
  });

  it('reads Done beside another staged change, and stages without writing', async () => {
    await mount();
    // Stage something else on the page first.
    await userEvent.click(screen.getByRole('button', { name: 'Edit provider llamacpp' }));
    const endpoint = screen.getByLabelText('Endpoint');
    await userEvent.clear(endpoint);
    await userEvent.type(endpoint, 'http://127.0.0.1:8091');
    await userEvent.click(screen.getByRole('button', { name: 'Done' }));

    const fold = await openPicker();
    await userEvent.click(
      optionNamed(within(fold).getByRole('listbox', { name: 'Golem models' }), 'zai-org/GLM-5.2')
    );
    await tickApplyAnywayIfAsked(fold);
    expect(within(fold).queryByRole('button', { name: 'Use model' })).toBeNull();
    await userEvent.click(within(fold).getByRole('button', { name: 'Done' }));
    expect(ApplyGolemSettings).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Apply' })).toBeInTheDocument();
    expect(screen.getByText(/2 staged changes/)).toBeInTheDocument();
  });
});

describe('Codex round 1', () => {
  it('reads Done when the agent route already holds an edit made in Shared configuration', async () => {
    await mount();
    await userEvent.click(sharedToggle());
    await userEvent.click(screen.getByRole('button', { name: 'Edit route agent' }));
    const editor = screen.getByRole('group', { name: 'Route agent' });
    await userEvent.click(within(editor).getByLabelText(/^thinking/));
    await tickApplyAnywayIfAsked(editor);
    await userEvent.click(within(editor).getByRole('button', { name: 'Done' }));

    const fold = await openPicker();
    const can = () => within(fold).getByRole('listbox', { name: 'Golem models' });
    await userEvent.click(optionNamed(can(), 'zai-org/GLM-5.2'));
    expect(within(fold).queryByRole('button', { name: 'Use model' })).toBeNull();
    await userEvent.click(optionNamed(can(), 'qwen3.6:35b-a3b'));
    expect(within(fold).queryByRole('button', { name: 'Use model' })).toBeNull();
    expect(ApplyGolemSettings).not.toHaveBeenCalled();
  });

  it('keeps a hand declaration staged in Shared configuration out of the picker', async () => {
    await mount(withoutDiscovery());
    await userEvent.click(sharedToggle());
    await userEvent.click(screen.getByRole('button', { name: 'Edit route agent' }));
    const editor = screen.getByRole('group', { name: 'Route agent' });
    await userEvent.selectOptions(within(editor).getByLabelText('Provider'), 'commandcode');
    await userEvent.type(within(editor).getByLabelText('Filter models'), 'gpt-9');
    await userEvent.click(within(editor).getByRole('option', { name: /Declare "gpt-9"/ }));
    await userEvent.selectOptions(within(editor).getByLabelText('Type'), 'dense');
    await tickApplyAnywayIfAsked(editor);
    await userEvent.click(within(editor).getByRole('button', { name: 'Done' }));
    expect(screen.getByTestId('golem-model-current').textContent).toContain('gpt-9');

    const fold = await openPicker();
    expect(within(fold).queryByLabelText('Model name')).toBeNull();
    expect(within(fold).queryByLabelText('Type')).toBeNull();
    expect(within(fold).getByTestId('model-detail').textContent).toMatch(
      /gpt-9.*declared in Shared configuration/
    );
    expect(within(fold).queryByRole('button', { name: /Use model|Done/ })).toBeNull();

    inspectFailedModel();
    expect(within(fold).getByRole('button', { name: /Details of qwen3.6/ })).toHaveAttribute(
      'aria-expanded',
      'true'
    );
    expect(screen.getByTestId('golem-model-current')).toHaveTextContent('gpt-9');
    expect(ApplyGolemSettings).not.toHaveBeenCalled();
  });

  it.each([
    ['', true],
    ['262144', false],
  ])(
    '[#506] says a staged hand declaration with window %p has none set: %p',
    async (typed, unset) => {
      await mount(withoutDiscovery());
      await userEvent.click(sharedToggle());
      await userEvent.click(screen.getByRole('button', { name: 'Edit route agent' }));
      const editor = screen.getByRole('group', { name: 'Route agent' });
      await userEvent.selectOptions(within(editor).getByLabelText('Provider'), 'commandcode');
      await userEvent.type(within(editor).getByLabelText('Filter models'), 'gpt-9');
      await userEvent.click(within(editor).getByRole('option', { name: /Declare "gpt-9"/ }));
      await userEvent.selectOptions(within(editor).getByLabelText('Type'), 'dense');
      if (typed !== '')
        await userEvent.type(within(editor).getByLabelText('Context window'), typed);
      await tickApplyAnywayIfAsked(editor);
      await userEvent.click(within(editor).getByRole('button', { name: 'Done' }));

      const strip = within(await openPicker()).getByTestId('model-detail');
      // Not in the file yet, so the line names no file edit.
      const line = within(strip).queryByText(
        'Context window not set. Golem chat on this model uses an 8,192-token input budget.'
      );
      if (unset) expect(line).toBeVisible();
      else expect(line).toBeNull();
      expect(strip.textContent).not.toMatch(/add context_window/);
    }
  );

  it('hands every pointer request to the agent route editor, open or not', async () => {
    await mount(withoutDiscovery());
    const fold = await openPicker();
    const filter = within(fold).getByLabelText('Filter models');
    await userEvent.type(filter, 'gpt-9');
    await userEvent.click(
      within(fold).getByRole('button', { name: 'Add it in Shared configuration' })
    );
    const agentFilter = () =>
      within(screen.getByRole('group', { name: 'Route agent' })).getByLabelText('Filter models');
    expect(agentFilter()).toHaveValue('gpt-9');

    await userEvent.clear(filter);
    await userEvent.type(filter, 'gpt-10');
    await userEvent.click(
      within(fold).getByRole('button', { name: 'Add it in Shared configuration' })
    );
    await waitFor(() => expect(agentFilter()).toHaveValue('gpt-10'));
    await waitFor(() => expect(document.activeElement).toBe(agentFilter()));
  });

  it('lists a model once even when its cards carry different facts', async () => {
    const reload = hybrid();
    const models = reload.projection.models as Array<Record<string, unknown>>;
    reload.projection = {
      ...reload.projection,
      models: models.map((model) =>
        model.role === 'judge' ? { ...model, contextWindow: 8192 } : model
      ),
    };
    await mount(reload);
    const fold = await openPicker();
    const can = within(fold).getByRole('listbox', { name: 'Golem models' });
    expect(optionNames(can).filter((name) => name === 'gemma4:31b')).toHaveLength(1);
    await userEvent.click(optionNamed(can, 'gemma4:31b'));
    await userEvent.click(within(fold).getByRole('button', { name: 'Details of gemma4:31b' }));
    expect(
      within(fold)
        .getAllByRole('listitem')
        .map((item) => item.textContent)
    ).toContain('tool_call: yes, listed in the configuration');
  });
});

describe('Codex round 2: the picker and the agent route editor stay in step', () => {
  const editAgent = async () => {
    if (sharedToggle().getAttribute('aria-expanded') !== 'true')
      await userEvent.click(sharedToggle());
    if (screen.queryByRole('group', { name: 'Route agent' }) === null)
      await userEvent.click(screen.getByRole('button', { name: 'Edit route agent' }));
    return screen.getByRole('group', { name: 'Route agent' });
  };
  const can = () => within(picker()).getByRole('listbox', { name: 'Golem models' });

  it('never sends a Shared configuration edit the user withdrew', async () => {
    await mount();
    await openPicker();
    // Stage thinking and Think `always` on the current model in Shared configuration.
    let editor = await editAgent();
    await userEvent.click(within(editor).getByLabelText(/^thinking/));
    await userEvent.selectOptions(within(editor).getByLabelText('Think mode'), 'always');
    await userEvent.click(within(editor).getByRole('radio', { name: /^Change / }));
    await tickApplyAnywayIfAsked(editor);
    await userEvent.click(within(editor).getByRole('button', { name: 'Done' }));
    expect(screen.getByText('1 staged change')).toBeInTheDocument();
    // Walk the picker away and back.
    await userEvent.click(optionNamed(can(), 'zai-org/GLM-5.2'));
    await userEvent.click(optionNamed(can(), 'qwen3.6:35b-a3b'));
    // Withdraw the edit in Shared configuration. [#350] The staged edit only
    // widens what chat and completion receive, so nothing was acknowledged:
    // the walk ends on the staged values with no unfinished choice, and the
    // route editor withdraws the edit at once.
    editor = await editAgent();
    await userEvent.click(within(editor).getByLabelText(/^thinking/));
    await userEvent.click(within(editor).getByRole('button', { name: 'Done' }));
    expect(screen.queryByRole('group', { name: 'Route agent' })).toBeNull();
    expect(screen.queryByText(/staged change/)).toBeNull();

    // The picker holds nothing the user did not pick there.
    expect(within(picker()).queryByRole('button', { name: 'Use model' })).toBeNull();
    await userEvent.click(optionNamed(can(), 'zai-org/GLM-5.2'));
    (ApplyGolemSettings as jest.Mock).mockResolvedValue({
      status: 'diagnostics',
      diagnostics: [],
      consentOutcome: 'unchanged',
    });
    await tickApplyAnywayIfAsked(picker());
    await userEvent.click(within(picker()).getByRole('button', { name: 'Use model' }));
    await waitFor(() => expect(ApplyGolemSettings).toHaveBeenCalledTimes(1));
    expect(lastApply().changes).toEqual(pinnedRequest().changes);
  });

  it('lets the picker restore the model a Shared configuration edit replaced', async () => {
    await mount();
    await openPicker();
    const editor = await editAgent();
    await userEvent.selectOptions(within(editor).getByLabelText('Provider'), 'commandcode');
    await userEvent.click(optionNamed(within(editor).getByRole('listbox'), 'zai-org/GLM-5.2'));
    await tickApplyAnywayIfAsked(editor);
    await userEvent.click(within(editor).getByRole('button', { name: 'Done' }));
    expect(screen.getByText('1 staged change')).toBeInTheDocument();

    // The picker reads the staged pick and can put the applied model back.
    expect(optionNamed(can(), 'zai-org/GLM-5.2')).toHaveAttribute('aria-selected', 'true');
    await userEvent.click(optionNamed(can(), 'qwen3.6:35b-a3b'));
    await userEvent.click(within(picker()).getByRole('button', { name: 'Done' }));
    expect(screen.queryByText('1 staged change')).toBeNull();
    expect(screen.getByTestId('golem-model-current').textContent).toBe(
      'qwen3.6:35b-a3b via llamacpp'
    );
  });

  it('lets the agent route editor restore the model the picker replaced', async () => {
    await mount();
    // Something else staged, so the picker reads Done and only stages.
    await userEvent.click(screen.getByRole('button', { name: 'Edit provider llamacpp' }));
    const endpoint = screen.getByLabelText('Endpoint');
    await userEvent.clear(endpoint);
    await userEvent.type(endpoint, 'http://127.0.0.1:8091');
    await userEvent.click(screen.getByRole('button', { name: 'Done' }));
    let editor = await editAgent();

    await openPicker();
    await userEvent.click(optionNamed(can(), 'zai-org/GLM-5.2'));
    await tickApplyAnywayIfAsked(picker());
    await userEvent.click(within(picker()).getByRole('button', { name: 'Done' }));
    expect(screen.getByText('2 staged changes')).toBeInTheDocument();

    // The open route editor now reads the staged pick and can put qwen back.
    editor = screen.getByRole('group', { name: 'Route agent' });
    await userEvent.selectOptions(within(editor).getByLabelText('Provider'), 'llamacpp');
    await userEvent.click(optionNamed(within(editor).getByRole('listbox'), 'qwen3.6:35b-a3b'));
    await userEvent.click(within(editor).getByRole('button', { name: 'Done' }));
    expect(screen.getByText('1 staged change')).toBeInTheDocument();
  });
});

describe('Codex round 3', () => {
  const can = () => within(picker()).getByRole('listbox', { name: 'Golem models' });
  const openAgentEditor = async () => {
    await userEvent.click(sharedToggle());
    await userEvent.click(screen.getByRole('button', { name: 'Edit route agent' }));
    return screen.getByRole('group', { name: 'Route agent' });
  };

  it('will not replace an unfinished Shared configuration edit from the picker', async () => {
    await mount();
    const editor = await openAgentEditor();
    await userEvent.selectOptions(within(editor).getByLabelText('Provider'), 'commandcode');
    const selected = optionNamed(within(editor).getByRole('listbox'), 'zai-org/GLM-5.2');
    await userEvent.click(selected);

    await openPicker();
    await userEvent.click(optionNamed(can(), 'zai-org/GLM-5.2'));
    await tickApplyAnywayIfAsked(picker());
    await userEvent.click(within(picker()).getByRole('button', { name: /^(Done|Use model)$/ }));
    expect(
      await within(picker()).findByText(
        /unfinished changes to this route in Shared configuration/,
        { selector: 'p' }
      )
    ).toBeInTheDocument();
    expect(screen.queryByText(/staged change/)).toBeNull();
    expect(selected).toHaveAttribute('aria-selected', 'true');
  });

  it('will not replace an unfinished picker choice from Shared configuration', async () => {
    await mount();
    await openPicker();
    await userEvent.click(optionNamed(can(), 'zai-org/GLM-5.2'));

    const editor = await openAgentEditor();
    await userEvent.selectOptions(within(editor).getByLabelText('Provider'), 'commandcode');
    await userEvent.click(
      optionNamed(within(editor).getByRole('listbox'), 'moonshotai/Kimi-K2.7-Code')
    );
    await tickApplyAnywayIfAsked(editor);
    await userEvent.click(within(editor).getByRole('button', { name: 'Done' }));
    expect(
      await within(editor).findByText(/Golem model picker has a model chosen but not used/, {
        selector: 'p',
      })
    ).toBeInTheDocument();
    expect(screen.queryByText(/staged change/)).toBeNull();
    // The picker's choice is still there.
    expect(optionNamed(can(), 'zai-org/GLM-5.2')).toHaveAttribute('aria-selected', 'true');
  });

  it('shows the fallbacks a staged model keeps under Shared configuration', async () => {
    await mount();
    await userEvent.click(screen.getByRole('button', { name: 'Edit provider llamacpp' }));
    const endpoint = screen.getByLabelText('Endpoint');
    await userEvent.clear(endpoint);
    await userEvent.type(endpoint, 'http://127.0.0.1:8091');
    await userEvent.click(screen.getByRole('button', { name: 'Done' }));
    await openPicker();
    await userEvent.click(optionNamed(can(), 'zai-org/GLM-5.2'));
    await tickApplyAnywayIfAsked(picker());
    await userEvent.click(within(picker()).getByRole('button', { name: 'Done' }));

    await userEvent.click(sharedToggle());
    const agentRow = screen.getByTestId('route-row-agent');
    expect(within(agentRow).getByTestId('route-chain').textContent).toBe(
      'Falls back to lightweight, cc-coder, cc-pro, cc-flash, cc-mimo'
    );
    expect(
      within(agentRow).getByText('Firn sends only to the first; the golem CLI uses the rest')
    ).toBeInTheDocument();
  });

  it('[#459] asks no one in the picker to mark a capability: it has no checklist', async () => {
    // The agent's model holds no list and no source has answered tool_call.
    const reload = hybrid();
    const models = reload.projection.models as Array<Record<string, unknown>>;
    for (const row of models.filter((m) => m.modelName === 'qwen3.6:35b-a3b')) {
      delete row.capabilityOverride;
      delete row.unlistedFacts;
      row.effectiveCapabilities = ['chat', 'generate', 'stream'];
      row.exposedCapabilities = ['chat', 'generate', 'stream'];
      row.capabilityFacts = derivedFacts(['chat', 'generate', 'stream']);
    }
    await mount(reload);
    await openPicker();
    expect(screen.getByText(/is not verified for/)).toHaveTextContent(
      'qwen3.6:35b-a3b is not verified for tool_call: agent needs tool_call. Pick a model that is.'
    );
  });

  it('groups the picker by golemModelVerdict', async () => {
    const verdict = jest
      .spyOn(golemModel, 'golemModelVerdict')
      .mockImplementation((model, short) =>
        model.modelName === 'qwen3.6:35b-a3b'
          ? { eligible: false, reason: 'Held back by the verdict' }
          : short.length === 0
            ? { eligible: true }
            : { eligible: false, reason: 'Tool support not verified' }
      );
    try {
      await mount();
      const fold = await openPicker();
      expect(optionNames(can())).not.toContain('qwen3.6:35b-a3b');
      await userEvent.click(within(fold).getByRole('button', { name: "1 can't run Golem" }));
      expect(within(fold).getByText('Held back by the verdict')).toBeInTheDocument();
    } finally {
      verdict.mockRestore();
    }
  });
});

describe('Codex round 4: drop confirmation', () => {
  const can = () => within(picker()).getByRole('listbox', { name: 'Golem models' });
  const dropsRequired = () =>
    (ApplyGolemSettings as jest.Mock).mockResolvedValue({
      status: 'drop_confirmation_required',
      drops: [{ changeId: 'route:agent', fields: ['think_tags'] }],
    });
  /** Use model on GLM, answered with a drop set for the agent route. */
  async function reachDropPanel() {
    await mount();
    await openPicker();
    await userEvent.click(optionNamed(can(), 'zai-org/GLM-5.2'));
    dropsRequired();
    await tickApplyAnywayIfAsked(picker());
    await userEvent.click(within(picker()).getByRole('button', { name: 'Use model' }));
    return await screen.findByRole('button', { name: 'Confirm and restage' });
  }

  it('waits for an unfinished picker choice before restaging the drop set', async () => {
    let confirm = await reachDropPanel();
    await userEvent.click(optionNamed(can(), 'moonshotai/Kimi-K2.7-Code'));
    confirm = screen.getByRole('button', { name: 'Confirm and restage' });
    expect(confirm).toBeDisabled();
    expect(document.getElementById(confirm.getAttribute('aria-describedby')!)!.textContent).toMatch(
      /Golem model picker has a model chosen but not used/
    );
    await userEvent.click(confirm);
    expect(optionNamed(can(), 'moonshotai/Kimi-K2.7-Code')).toHaveAttribute(
      'aria-selected',
      'true'
    );
  });

  it('waits for an unfinished agent route edit before restaging the drop set', async () => {
    await reachDropPanel();
    await userEvent.click(sharedToggle());
    await userEvent.click(screen.getByRole('button', { name: 'Edit route agent' }));
    const editor = screen.getByRole('group', { name: 'Route agent' });
    const selected = optionNamed(within(editor).getByRole('listbox'), 'moonshotai/Kimi-K2.7-Code');
    await userEvent.click(selected);

    const confirm = screen.getByRole('button', { name: 'Confirm and restage' });
    expect(confirm).toBeDisabled();
    expect(document.getElementById(confirm.getAttribute('aria-describedby')!)!.textContent).toMatch(
      /unfinished changes to this route in Shared configuration/
    );
    await userEvent.click(confirm);
    expect(selected).toHaveAttribute('aria-selected', 'true');
  });

  it('restages once nothing is unfinished', async () => {
    const confirm = await reachDropPanel();
    expect(confirm).toBeEnabled();
    await userEvent.click(confirm);
    expect(screen.queryByRole('button', { name: 'Confirm and restage' })).toBeNull();
    expect(screen.getByText('1 staged change')).toBeInTheDocument();
  });
});

describe('a model the picker does not list', () => {
  it('points to Shared configuration and opens the agent route editor on that name', async () => {
    await mount(withoutDiscovery());
    const fold = await openPicker();
    await userEvent.type(within(fold).getByLabelText('Filter models'), 'gpt-9');
    expect(within(fold).getByText(/Not listed\?/)).toBeInTheDocument();
    await userEvent.click(
      within(fold).getByRole('button', { name: 'Add it in Shared configuration' })
    );
    expect(sharedToggle()).toHaveAttribute('aria-expanded', 'true');
    const agentEditor = screen.getByRole('group', { name: 'Route agent' });
    const filter = within(agentEditor).getByLabelText('Filter models');
    expect(filter).toHaveValue('gpt-9');
    await waitFor(() => expect(document.activeElement).toBe(filter));
  });
});

describe('Shared configuration', () => {
  it('is a folded disclosure holding the routing table in two groups', async () => {
    await mount();
    const toggle = sharedToggle();
    expect(toggle).toHaveAttribute('type', 'button');
    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(document.activeElement).toBe(toggle);

    const used = screen.getByRole('table', { name: 'Used by Firn' });
    const agentRow = within(used).getByTestId('route-row-agent');
    expect(within(agentRow).getByText('Golem chat and commit messages')).toBeInTheDocument();
    expect(within(agentRow).getByTestId('route-role').textContent).toBe('role fast');
    expect(
      within(agentRow).getByText('Firn sends only to the first; the golem CLI uses the rest')
    ).toBeInTheDocument();
    expect(within(agentRow).getByTestId('route-chain').textContent).toBe(
      'Falls back to lightweight, cc-coder, cc-pro, cc-flash, cc-mimo'
    );

    const others = screen.getByRole('table', { name: 'Other configured routes' });
    expect(within(others).queryByTestId('route-row-agent')).toBeNull();
    // An unknown key reads as its key, with no invented consumer.
    const review = within(others).getByTestId('route-row-code-review');
    expect(review.textContent).toContain('code-review');
    expect(review.textContent).not.toMatch(/CLI feature/);
    expect(within(review).getByTestId('route-chain').textContent).toBe(
      'Falls back to cc-grok, cc-luna'
    );
  });

  it.each(['', 'Tool routing'])(
    "sends the picker's fork with Note %j through the route editor to Apply",
    async (note) => {
      const reload = hybrid();
      await mount(reload);
      await userEvent.click(sharedToggle());
      await userEvent.click(screen.getByRole('button', { name: 'Edit route agent' }));
      const editor = screen.getByRole('group', { name: 'Route agent' });
      await userEvent.selectOptions(within(editor).getByLabelText('Provider'), 'commandcode');
      await userEvent.click(optionNamed(within(editor).getByRole('listbox'), 'zai-org/GLM-5.2'));
      const pending = within(editor).getByTestId('editor-changes');
      expect(
        within(pending)
          .getAllByRole('listitem')
          .map((item) => item.textContent)
      ).toEqual([
        'fast is shared, so agent gets its own role, agent-m.',
        'agent-m will run zai-org/GLM-5.2 from commandcode.',
        'It falls back to lightweight (qwen3.5:9b-mtp, local), then cc-coder (moonshotai/Kimi-K2.7-Code, commandcode), then cc-pro (deepseek/deepseek-v4-pro, commandcode), then cc-flash (deepseek/deepseek-v4-flash, commandcode), then cc-mimo (xiaomi/mimo-v2.5-pro, commandcode).',
        'chat and completion keep their routes.',
      ]);
      if (note) {
        await userEvent.click(within(editor).getByRole('button', { name: 'Change…' }));
        await userEvent.type(within(editor).getByLabelText('Note'), note);
      }
      await tickApplyAnywayIfAsked(editor);
      await userEvent.click(within(editor).getByRole('button', { name: 'Done' }));
      (ApplyGolemSettings as jest.Mock).mockResolvedValue({
        status: 'diagnostics',
        diagnostics: [],
        consentOutcome: 'unchanged',
      });
      await userEvent.click(screen.getByRole('button', { name: 'Apply' }));
      await waitFor(() => expect(ApplyGolemSettings).toHaveBeenCalledTimes(1));
      expect(lastApply().changes).toEqual([
        {
          ...pinnedRequest().changes[0],
          forkFrom: 'fast',
          newRole: 'agent-m',
          ...(note && { note }),
        },
      ]);
    }
  );
});

describe('a read-only configuration', () => {
  it('disables Change and every Shared configuration edit, with the reason as text', async () => {
    const reload = hybrid();
    const model = (reload.projection.models as ModelProjection[]).find((m) => m.role === 'fast')!;
    model.access = { state: 'refused', status: 403 };
    reload.projection = {
      ...reload.projection,
      state: 'limited',
      capabilityStore: 'unreadable',
      readOnly: true,
      diagnostics: [
        {
          code: 'duplicate_keys',
          subjectKind: 'provider',
          subjectName: 'llamacpp',
          blocking: false,
        },
      ],
    };
    await mount(reload);
    const change = changeButton();
    expect(change).toHaveAttribute('aria-disabled', 'true');
    const reason = document.getElementById(change.getAttribute('aria-describedby')!)!;
    expect(reason).toBeVisible();
    expect(reason.textContent).toMatch(/read-only/);
    expect(golemCard()).toHaveTextContent('Provider refused (403)');
    const details = within(golemCard()).getByRole('button', { name: /Details of qwen3.6/ });
    expect(details).toHaveAttribute('aria-expanded', 'false');
    const panel = document.getElementById(details.getAttribute('aria-controls')!)!;
    expect(panel).not.toBeVisible();
    await userEvent.click(details);
    expect(details).toHaveAttribute('aria-expanded', 'true');
    expect(panel).toBeVisible();
    expect(within(panel).getByText(/Firn could not read its capability store/)).toBeVisible();
    expect(within(golemCard()).queryByRole('button', { name: /Review access/ })).toBeNull();
    await userEvent.click(change);
    expect(change).toHaveAttribute('aria-expanded', 'false');

    await userEvent.click(sharedToggle());
    expect(screen.queryByRole('button', { name: /Edit route/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Assign/ })).toBeNull();

    await userEvent.click(details);
    inspectFailedModel();
    expect(details).toHaveAttribute('aria-expanded', 'true');
    expect(details).toHaveFocus();
    expect(change).toHaveAttribute('aria-disabled', 'true');
  });
});

describe('passive selector updates in the Golem picker', () => {
  it('keeps Apply available when another route changes the untouched picker’s capabilities', async () => {
    const reload = hybrid();
    const models = reload.projection.models as Array<Record<string, unknown>>;
    const fast = { ...models.find((model) => model.role === 'fast')! };
    delete fast.fallbacks;
    reload.projection.models = [
      { ...fast, routedUseCases: ['agent'] },
      { ...fast, role: 'shared-current', routedUseCases: ['chat'] },
    ];
    reload.projection.routes = [
      { useCase: 'agent', role: 'fast' },
      { useCase: 'chat', role: 'shared-current' },
    ];
    await mount(reload);
    await openPicker();
    await userEvent.click(changeButton());
    await userEvent.click(sharedToggle());
    await userEvent.click(screen.getByRole('button', { name: 'Edit route chat' }));
    const editor = screen.getByRole('group', { name: 'Route chat' });
    await userEvent.click(within(editor).getByLabelText(/^thinking/));
    await userEvent.selectOptions(within(editor).getByLabelText('Think mode'), 'always');
    await userEvent.click(within(editor).getByRole('button', { name: 'Done' }));

    expect(screen.getByText('1 staged change')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Apply' })).toBeEnabled();
    const fold = await openPicker();
    expect(within(fold).getByRole('button', { name: 'Close' })).toBeInTheDocument();
    expect(within(fold).queryByRole('button', { name: 'Done' })).toBeNull();
  });
});

describe('#435: the picker during a credential Retry', () => {
  function lockedHybrid() {
    const reload = hybrid();
    reload.projection.credentialStore = { backend: 'keychain', state: 'locked' };
    const providers = reload.projection.providers as Array<Record<string, unknown>>;
    reload.projection.providers = providers.map((provider) =>
      provider.name === 'commandcode'
        ? { ...provider, credentialSource: 'none', credentialState: 'store_locked' }
        : provider
    );
    return reload;
  }

  it('rebuilds the row, open picker, popup and Details when the same revision returns a different key', async () => {
    const before = lockedHybrid();
    const after = hybrid();
    const provider = (view: Reload) =>
      (view.projection.providers as ProviderProjection[]).find((p) => p.name === 'llamacpp')!;
    const selected = (view: Reload) =>
      (view.projection.models as ModelProjection[]).find((model) => model.role === 'fast')!;
    for (const view of [before, after]) {
      Object.assign(provider(view), {
        credentialState: 'available',
        credentialSource: 'env',
        listingState: 'ready',
      });
    }
    provider(before).listing = {
      models: ['only-before'],
      total: 1,
      truncated: 0,
      listedAt: new Date(2026, 9, 20, 12).toISOString().replace('.000Z', 'Z'),
    };
    provider(before).listingFailure = 'timeout';
    selected(before).access = { state: 'refused', status: 403 };
    selected(before).capabilityFacts.evidence[4] = {
      capability: 'tool_call',
      state: 'yes',
      source: 'probe',
      method: 'chat-stream-tools',
      checkedAt: '2026-10-20T16:00:00Z',
    };
    let finish!: (value: unknown) => void;
    (RetryGolemCredentials as jest.Mock).mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      })
    );
    await mount(before);
    expect(golemCard()).toHaveTextContent('Provider refused');
    expect(screen.getByTestId('provider-row-llamacpp')).toHaveTextContent(
      'Showing the list from 2026-10-20.'
    );
    await userEvent.click(
      screen.getByRole('button', { name: 'Retry stored key for provider commandcode' })
    );
    const fold = await openPicker();
    const toggle = within(fold).getByRole('button', { name: /Details of qwen3.6/ });
    await userEvent.click(toggle);
    const panel = document.getElementById(toggle.getAttribute('aria-controls')!)!;
    const option = optionNamed(within(fold).getByRole('listbox'), selected(before).modelName);
    act(() => option.focus());
    expect(panel).toHaveTextContent('with a streamed test request');
    expect(screen.getByRole('tooltip')).toHaveTextContent('with a streamed test request');
    await act(async () => finish(after.projection));
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(panel).not.toHaveTextContent('with a streamed test request');
    expect(screen.getByRole('tooltip')).not.toHaveTextContent('with a streamed test request');
    expect(golemCard()).not.toHaveTextContent('Provider refused');
    expect(option).toHaveFocus();
    expect(screen.getByTestId('provider-row-llamacpp')).toHaveTextContent(
      'Not listed with this key yet'
    );
    expect(screen.getByTestId('provider-row-llamacpp')).not.toHaveTextContent(
      'Showing the list from'
    );
    expect(RefreshGolemProviderModels).not.toHaveBeenCalled();
    expect(ApplyGolemSettings).not.toHaveBeenCalled();
  });

  it('[#459] refreshes an open editor and its baseline when Retry returns new evidence', async () => {
    const reload = lockedHybrid();
    const models = reload.projection.models as Array<Record<string, unknown>>;
    const agent = {
      ...models.find((model) => model.role === 'cc-luna')!,
      routedUseCases: ['agent'],
    };
    reload.projection.models = [agent];
    reload.projection.routes = [{ useCase: 'agent', role: 'cc-luna' }];
    await mount(reload);
    await userEvent.click(sharedToggle());
    await userEvent.click(screen.getByRole('button', { name: 'Edit route agent' }));
    const editor = within(screen.getByRole('group', { name: 'Route agent' }));
    expect(editor.getByText(/is not verified for/)).toHaveTextContent('tool_call');

    // A CLI check updated the shared store without changing the file revision.
    (RetryGolemCredentials as jest.Mock).mockResolvedValueOnce({
      ...reload.projection,
      models: [
        {
          ...agent,
          capabilityFacts: derivedFacts(['chat', 'generate', 'stream', 'tool_call'], 'probe'),
        },
      ],
    });
    await userEvent.click(
      screen.getByRole('button', { name: 'Retry stored key for provider commandcode' })
    );
    expect(editor.queryByText(/is not verified for/)).not.toBeInTheDocument();
    expect(editor.getByTestId('card-readout')).toHaveTextContent('tool_call');
    expect(editor.getByRole('button', { name: 'Close' })).toBeInTheDocument();
    expect(editor.queryByRole('button', { name: 'Done' })).not.toBeInTheDocument();
    const fold = await openPicker();
    expect(optionNames(within(fold).getByRole('listbox', { name: 'Golem models' }))).toContain(
      'gpt-5.6-luna'
    );
  });

  // A Retry holds the write gate, so the picker only stages: nothing is sent
  // behind it, to land after a discard or remount an editor opened meanwhile.
  it('reads Done and leaves the pick staged, before and after the Retry', async () => {
    const reload = lockedHybrid();
    let settleRetry: (value: unknown) => void = () => {};
    (RetryGolemCredentials as jest.Mock).mockReturnValueOnce(
      new Promise((resolve) => {
        settleRetry = resolve;
      })
    );
    await mount(reload);

    await userEvent.click(
      screen.getByRole('button', { name: 'Retry stored key for provider commandcode' })
    );
    const fold = await openPicker();
    await userEvent.click(
      optionNamed(within(fold).getByRole('listbox', { name: 'Golem models' }), 'gemma4:31b')
    );
    await tickApplyAnywayIfAsked(fold);
    expect(within(fold).queryByRole('button', { name: 'Use model' })).toBeNull();
    await userEvent.click(within(fold).getByRole('button', { name: 'Done' }));

    await act(async () => settleRetry(reload.projection));
    expect(ApplyGolemSettings).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Apply' })).toBeInTheDocument();
  });
});
