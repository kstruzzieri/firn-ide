/**
 * End-to-end Golem settings apply flows (#263 Slice B, spec §4.6/§4.6a/§5.6).
 *
 * Every result variant and every transport rejection is driven through the real
 * workspace, because the thing under test is the TRANSITION: which draft
 * survives, which key refs survive, and which action the surface then offers.
 *
 * Key refs are deliberately unreachable from a test, so retention is asserted
 * the only honest way — by what the NEXT request carries. A retained key
 * reappears in `keys`; a dropped one leaves `keys` empty and its row back on the
 * applied credential state.
 */

import { StrictMode } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useGolemStore } from '../../../stores/golemStore';
import { useIDEStore } from '../../../stores/ideStore';
import { WindowRaise } from '../../../wails/runtime';
import userEvent from '@testing-library/user-event';
import { GolemConfigWorkspace } from '../../../components/GolemConfig/GolemConfigWorkspace';
import { openSharedConfiguration } from '../../helpers/sharedConfiguration';
import {
  confirmConfigClose,
  hasUnsavedConfigWork,
} from '../../../components/GolemConfig/configCloseGuard';
import * as golemConfig from '../../../types/golemConfig';
import { ACTIVE_PROFILE_KEY } from '../../../types/golemConfig';
import { GolemContractError } from '../../../types/golem';
import type { CapabilityName, ModelProjection, ProviderProjection } from '../../../types/golem';

jest.mock('../../../wails/bindings', () => ({
  ReloadGolemSettings: jest.fn(),
  RetryGolemCredentials: jest.fn(),
  ApplyGolemSettings: jest.fn(),
  CreateGolemSettings: jest.fn(),
  ConfirmGolemSettingsApply: jest.fn(),
  CancelGolemSettingsApply: jest.fn(),
  ConfirmGolemDestinationGrants: jest.fn(),
  PrepareGolemDestinationGrants: jest.fn(),
  GetGolemSettings: jest.fn(),
  ListGolemProfiles: jest.fn(),
  LoadGolemProfile: jest.fn(),
}));
import {
  ApplyGolemSettings,
  CancelGolemSettingsApply,
  ConfirmGolemDestinationGrants,
  ConfirmGolemSettingsApply,
  CreateGolemSettings,
  GetGolemSettings,
  ListGolemProfiles,
  LoadGolemProfile,
  PrepareGolemDestinationGrants,
  ReloadGolemSettings,
  RetryGolemCredentials,
} from '../../../wails/bindings';
import { listedFacts } from '../../helpers/capabilityFacts';

const testRevision = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const movedRevision = 'f'.repeat(64);
const profileRevision = 'a'.repeat(64);

const KEY = 'sk-live-value';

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
  hasThinkTags: true,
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
  effectiveCapabilities: ['chat', 'stream', 'tool_call'],
  capabilityFacts: listedFacts(['chat', 'stream', 'tool_call']),
  exposedCapabilities: ['chat', 'stream', 'tool_call'],
  routedUseCases: [],
  hasThinkTags: false,
  removable: true,
});

const hosted = (over: Partial<ProviderProjection> = {}): ProviderProjection => ({
  name: 'hosted',
  endpoint: 'https://api.example.com/v1',
  classification: 'remote',
  apiFormat: 'openai-compat',
  credentialState: 'available',
  credentialSource: 'file',
  keyMigratable: false,
  ...over,
});

const readyProjection = {
  state: 'ready',
  sourceOrigin: 'user_config',
  revision: testRevision,
  readOnly: false,
  editable: true,
  routes: [{ useCase: 'chat', role: 'chat-role' }],
  models: [model(), other],
  providers: [hosted()],
  diagnostics: [],
};

const missingProjection = {
  state: 'missing',
  sourceOrigin: 'none',
  readOnly: false,
  editable: false,
  routes: [],
  models: [],
  providers: [],
  diagnostics: [{ code: 'config_missing', subjectKind: '', subjectName: '', blocking: true }],
};

const loadedProfile = {
  status: 'loaded',
  profileId: 'curated/local',
  sourceRevision: profileRevision,
  projection: {
    state: 'ready',
    readOnly: false,
    editable: true,
    routes: [{ useCase: 'chat', role: 'chat-role' }],
    models: [model({ hasThinkTags: false })],
    providers: [hosted({ credentialState: 'none', credentialSource: 'none' })],
    diagnostics: [],
  },
};

/**
 * §4.8: the picker's START FROM group lists whatever the live list projection
 * carries, so it has no curated rows at all without a list result — this is
 * what makes `startCuratedViaMenu` below reach `curated/local`.
 */
const profileListResult = () => ({
  status: 'loaded',
  profiles: [
    { id: 'curated/local', description: 'Vetted local lineup', curated: true },
    { id: 'user/mine', curated: false },
  ],
});

const destination = (over: Record<string, unknown> = {}) => ({
  provider: 'hosted',
  model: 'gpt-5-mini',
  endpoint: 'https://api.example.com/v1',
  classification: 'remote',
  provenance: ['agent'],
  ...over,
});

const challenge = (over: Record<string, unknown> = {}) => ({
  token: 'challenge-token-1',
  expiresAt: Date.now() + 600_000,
  destinations: [destination()],
  ...over,
});

const reload = (projection: unknown = readyProjection, busy = false) =>
  (ReloadGolemSettings as jest.Mock).mockResolvedValue({ busy, projection });

const applyReturns = (result: unknown) =>
  (ApplyGolemSettings as jest.Mock).mockResolvedValue(result);

const lastApply = () => (ApplyGolemSettings as jest.Mock).mock.calls.at(-1)?.[0];
const lastConfirm = () => (ConfirmGolemSettingsApply as jest.Mock).mock.calls.at(-1)?.[0];

const openProvider = async (name = 'hosted') =>
  await userEvent.click(screen.getByRole('button', { name: `Edit provider ${name}` }));
const openRoute = async (useCase: string, label = 'Edit') => {
  await openSharedConfiguration();
  await userEvent.click(screen.getByRole('button', { name: `${label} route ${useCase}` }));
};
const stage = async () => await userEvent.click(screen.getByRole('button', { name: 'Done' }));
const cancelEditor = async () =>
  await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
/** Choose a model card in the band (the option is found by its NAME node). */
async function pickModel(name: string) {
  const card = within(screen.getByRole('listbox', { name: /Models/ }))
    .getAllByRole('option')
    .find((option) => within(option).queryByText(name) !== null);
  if (card === undefined) throw new Error(`no model card named ${name}`);
  await userEvent.click(card);
}

/** The declare path: type a name nothing matches, then take the declare card. */
async function declareModel(name: string) {
  const filter = screen.getByLabelText('Filter models');
  await userEvent.clear(filter);
  await userEvent.type(filter, name);
  await userEvent.click(screen.getByRole('option', { name: new RegExp(`Declare "${name}"`) }));
}

const clickApply = async () => await userEvent.click(screen.getByRole('button', { name: 'Apply' }));

/** #312: the picker replaced the native select. [C3] Query the trigger by ROLE — while the
 *  list is open the listbox answers to the label "Source" too. This file drives interactions
 *  through the static `userEvent` export (not a `.setup()` session), so the helper does too. */
const sourceTrigger = () => screen.getByRole('button', { name: 'Source' });

/**
 * §4.8 bootstraps through the Source picker's own START FROM group now — the
 * Configuration menu's `Start from curated` / `Start blank` items are gone
 * (#312 reduced that menu to the one Save write action, `SaveProfileButton`).
 * Every former Start interaction routes through these instead; the picker
 * closes behind the choice, so each helper is a complete open-choose cycle.
 */
const startBlankViaMenu = async () => {
  await userEvent.click(sourceTrigger());
  await userEvent.click(await screen.findByRole('option', { name: /Blank draft/ }));
};
const startCuratedViaMenu = async () => {
  await userEvent.click(sourceTrigger());
  await userEvent.click(await screen.findByRole('option', { name: /Curated local/ }));
};
/** Choose an option by name, optionally inside a group; closes the list afterwards even when
 *  the option was disabled (a disabled click leaves the list open). */
const pickSource = async (name: string | RegExp, group?: string) => {
  await userEvent.click(sourceTrigger());
  const list = await screen.findByRole('listbox', { name: 'Source' });
  const scope =
    group === undefined ? within(list) : within(within(list).getByRole('group', { name: group }));
  await userEvent.click(scope.getByRole('option', { name }));
  if (screen.queryByRole('listbox', { name: 'Source' }) !== null)
    await userEvent.keyboard('{Escape}');
};
const sourceValue = () => sourceTrigger().getAttribute('data-value');

/** Stages one provider-key-set on `hosted`, the change every key assertion uses. */
async function stageKey(): Promise<void> {
  await openProvider();
  await userEvent.type(screen.getByLabelText('New API key'), KEY);
  await stage();
}

/** Stages one non-key change, so a terminal path has something to retain. */
async function stageEndpoint(url = 'https://api.example.com/v2'): Promise<void> {
  await openProvider();
  const endpoint = screen.getByLabelText('Endpoint');
  await userEvent.clear(endpoint);
  await userEvent.type(endpoint, url);
  await stage();
}

async function mountWorkspace(): Promise<void> {
  render(<GolemConfigWorkspace onClose={() => {}} />);
  await screen.findByTestId('provider-row-hosted');
  await openSharedConfiguration();
}

// jsdom ships <dialog> without its modal methods; the merge surface's tests
// stand it up the same way.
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
  reload();
  (ListGolemProfiles as jest.Mock).mockResolvedValue(profileListResult());
  (CancelGolemSettingsApply as jest.Mock).mockResolvedValue({ status: 'cancelled' });
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// The bar itself
// ---------------------------------------------------------------------------

describe('Apply bar', () => {
  it('appears only when the draft is dirty and names each change as a chip', async () => {
    await mountWorkspace();
    expect(screen.queryByTestId('golem-config-draft')).not.toBeInTheDocument();
    expect(
      within(screen.getByTestId('golem-config-masthead')).queryByText('Modified')
    ).not.toBeInTheDocument();

    await stageKey();
    // §4.2: the masthead keeps the document's verdict and overlays the draft's.
    const masthead = screen.getByTestId('golem-config-masthead');
    expect(within(masthead).getByText('Ready')).toBeInTheDocument();
    expect(within(masthead).getByText('Modified')).toBeInTheDocument();

    const bar = screen.getByTestId('golem-config-draft');
    expect(within(bar).getByText('1 staged change')).toBeInTheDocument();
    expect(within(bar).getByRole('button', { name: 'hosted · API key' })).toBeEnabled();
    expect(within(bar).getByRole('button', { name: 'Apply' })).toBeEnabled();
    expect(within(bar).getByRole('button', { name: 'Discard' })).toBeEnabled();
  });

  it('tells a cleared key apart from a set one on the chip', async () => {
    // [F7] Both key changes once read `name · API key`, so the bar could not say which
    // of two opposite intents Apply would send.
    await mountWorkspace();
    await openProvider();
    await userEvent.click(screen.getByLabelText('Clear the stored API key'));
    await stage();

    const bar = screen.getByTestId('golem-config-draft');
    expect(within(bar).getByRole('button', { name: 'hosted · API key cleared' })).toBeEnabled();
    expect(within(bar).queryByRole('button', { name: 'hosted · API key' })).toBeNull();
  });

  it('says a model role was removed, not just "removed"', async () => {
    // [C6] A provider and a model role may carry the SAME name, and both chips read
    // `<name> · removed` — two different removals, one indistinguishable label.
    await mountWorkspace();
    await userEvent.click(screen.getByRole('button', { name: 'Remove model role other-role' }));
    const bar = screen.getByTestId('golem-config-draft');
    expect(within(bar).getByRole('button', { name: 'other-role · model removed' })).toBeEnabled();
  });

  it('explains hybrid fallback roles until Apply removes the last parent', async () => {
    const parents = ['agent', 'coding', 'general', 'judge'];
    const fast = { ...other, role: 'fast', fallbacks: ['lightweight'] };
    const light = { ...other, role: 'lightweight', removable: false };
    reload({
      ...readyProjection,
      models: [
        { ...other, role: 'agent', fallbacks: ['fast', 'lightweight'] },
        model(),
        { ...other, role: 'coding', fallbacks: ['fast', 'lightweight'] },
        { ...fast, removable: false, fallbackFor: parents },
        { ...other, role: 'general', fallbacks: ['fast', 'lightweight'] },
        { ...other, role: 'judge', fallbacks: ['fast', 'lightweight'] },
        { ...light, fallbackFor: ['agent', 'coding', 'fast', 'general', 'judge'] },
      ],
    });
    applyReturns({
      status: 'applied',
      projection: {
        ...readyProjection,
        revision: movedRevision,
        models: [model(), fast, { ...light, fallbackFor: ['fast'] }],
      },
    });
    await mountWorkspace();
    const row = (role: string) => screen.getByTestId('defined-model-row-' + role);
    const remove = (role: string) =>
      within(row(role)).getByRole('button', { name: 'Remove model role ' + role });
    const expectReason = (role: string, reason: string) => {
      const cells = within(row(role));
      expect(cells.getByText(reason)).toBeVisible();
      expect(row(role)).toHaveAccessibleName(expect.stringContaining(reason));
      expect(
        cells.getByRole('button', { name: 'Assign… model gpt-5, role ' + role })
      ).toHaveAccessibleDescription(reason);
      expect(cells.queryByRole('button', { name: /^Remove/ })).toBeNull();
    };
    const all = 'Fallback for agent, coding, general, judge';
    expectReason('fast', all);
    expectReason('lightweight', 'Fallback for agent, coding, fast, general, judge');
    for (const role of parents) {
      expect(remove(role)).toBeEnabled();
      expect(row(role)).not.toHaveTextContent('Fallback for');
    }

    remove('agent').focus();
    await userEvent.keyboard('{Enter}');
    expectReason('fast', 'Fallback for coding, general, judge');
    await userEvent.click(
      screen.getByRole('button', { name: 'Unstage removal of model role agent' })
    );
    expectReason('fast', all);
    for (const role of parents) await userEvent.click(remove(role));
    expectReason('fast', 'Remove becomes available after Apply');
    expectReason('lightweight', 'Fallback for fast');

    await clickApply();
    await screen.findByText('Configuration applied.', { selector: 'p' });
    expect(lastApply().changes).toEqual(parents.map((role) => ({ kind: 'role-remove', role })));
    await openSharedConfiguration();
    expectReason('lightweight', 'Fallback for fast');
    await userEvent.click(remove('fast'));
    expectReason('lightweight', 'Remove becomes available after Apply');
    await userEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expectReason('lightweight', 'Fallback for fast');
  });

  it('opens and focuses the editor its chip names', async () => {
    await mountWorkspace();
    await stageKey();
    expect(screen.queryByLabelText('Endpoint')).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'hosted · API key' }));
    expect(screen.getByLabelText('Endpoint')).toBeInTheDocument();
    expect(screen.getByRole('group', { name: 'Edit provider hosted' })).toHaveFocus();
  });

  // A chip click is a one-shot request. Every draft reset remounts the cards,
  // and a request left standing would be replayed by that fresh mount.
  it('does not replay a chip click when the draft resets', async () => {
    applyReturns({
      status: 'applied',
      projection: { ...readyProjection, revision: movedRevision },
    });
    await mountWorkspace();
    await stageKey();
    await userEvent.click(screen.getByRole('button', { name: 'hosted · API key' }));
    expect(screen.getByLabelText('Endpoint')).toBeInTheDocument();

    await clickApply();
    expect(await screen.findByText('Configuration applied.', { selector: 'p' })).toBeVisible();
    expect(screen.queryByLabelText('Endpoint')).not.toBeInTheDocument();
    expect(sourceTrigger()).toHaveFocus();
  });

  it('blocks Apply while an editor holds unstaged fields', async () => {
    await mountWorkspace();
    await stageKey();
    await openProvider();
    await userEvent.type(screen.getByLabelText('Endpoint'), '-more');

    expect(screen.getByRole('button', { name: 'Apply' })).toBeDisabled();
    expect(
      screen.getByText(/Apply is unavailable while an editor has unstaged changes/)
    ).toBeVisible();
  });

  it('discards the draft and its key refs', async () => {
    await mountWorkspace();
    await stageKey();
    await userEvent.click(screen.getByRole('button', { name: 'Discard' }));

    expect(screen.queryByTestId('golem-config-draft')).not.toBeInTheDocument();
    expect(within(screen.getByTestId('provider-row-hosted')).getByText('File')).toBeVisible();
  });

  it('refuses locally when the draft cannot form a valid request', async () => {
    jest.spyOn(golemConfig, 'buildApplyRequest').mockImplementation(() => {
      throw new GolemContractError();
    });
    await mountWorkspace();
    await stageKey();
    await clickApply();

    expect(ApplyGolemSettings).not.toHaveBeenCalled();
    expect(await screen.findByText(/A staged change is invalid/, { selector: 'p' })).toBeVisible();
  });
});

// ---------------------------------------------------------------------------
// Terminal results
// ---------------------------------------------------------------------------

describe('terminal apply results', () => {
  // On a real configuration the cards are screens tall and Apply sits at the
  // bottom of the scroll container, so an outcome rendered ABOVE them lands out
  // of view and the click reads as doing nothing. The result has to be adjacent
  // to the control that caused it. jsdom has no layout, so the provable form of
  // that is DOM order: every result surface follows both cards.
  it('renders the outcome after the cards, beside the control that caused it', async () => {
    applyReturns({ status: 'busy' });
    await mountWorkspace();
    await stageKey();
    await clickApply();

    const notice = await screen.findByText(/Nothing was written; retry when idle/, {
      selector: 'p',
    });
    const page = notice.closest(`[class*='body']`) as HTMLElement;
    const order = (el: Element | null) =>
      [...page.children].findIndex((child) => child === el || child.contains(el as Node));

    const routing = screen.getByRole('table', { name: 'Other configured routes' });
    expect(order(notice)).toBeGreaterThan(order(routing));
    expect(order(screen.getByRole('button', { name: 'Retry' }))).toBeGreaterThan(order(routing));
    // And the bar it belongs to is last.
    expect(order(screen.getByTestId('golem-config-draft'))).toBeGreaterThan(order(notice));
  });

  it('sends the whole request and clears the draft and keys once applied', async () => {
    applyReturns({
      status: 'applied',
      projection: { ...readyProjection, revision: movedRevision },
    });
    await mountWorkspace();
    await stageKey();
    await clickApply();

    await waitFor(() => expect(ApplyGolemSettings).toHaveBeenCalledTimes(1));
    expect(lastApply()).toEqual({
      targetRevision: testRevision,
      source: { kind: 'applied' },
      changes: [{ kind: 'provider-key-set', name: 'hosted' }],
      keys: { hosted: KEY },
      keyDestination: 'store',
    });

    expect(await screen.findByText('Configuration applied.', { selector: 'p' })).toBeVisible();
    expect(screen.queryByTestId('golem-config-draft')).not.toBeInTheDocument();
    expect(screen.getByText(`rev ${movedRevision.slice(0, 12)}`)).toBeInTheDocument();
  });

  it('warns when an applied write is not known to be durable', async () => {
    applyReturns({
      status: 'applied',
      projection: { ...readyProjection, revision: movedRevision },
      warning: 'durability_uncertain',
    });
    await mountWorkspace();
    await stageKey();
    await clickApply();

    expect(
      await screen.findByText(/could not confirm the write reached disk/, { selector: 'p' })
    ).toBeVisible();
  });

  it('keeps every non-key change for review after a conflict and drops the keys', async () => {
    applyReturns({ status: 'conflict', conflict: 'target', consentOutcome: 'recorded' });
    await mountWorkspace();
    await stageEndpoint();
    await stageKey();
    await clickApply();

    expect(
      await screen.findByText('Destination approval saved; configuration not applied.', {
        selector: 'p',
      })
    ).toBeVisible();
    const row = screen.getByTestId('provider-row-hosted');
    expect(within(row).getByText('Needs review')).toBeInTheDocument();
    expect(within(row).queryByText('Key staged')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Apply' })).toBeDisabled();

    // The reload adopts the fresh revision; the retained row still waits.
    reload({ ...readyProjection, revision: movedRevision });
    applyReturns({ status: 'busy' });
    await userEvent.click(screen.getByRole('button', { name: 'Reload & review draft' }));
    await screen.findByText(`rev ${movedRevision.slice(0, 12)}`);

    await stageEndpoint('https://api.example.com/v3');
    await clickApply();
    await waitFor(() => expect(ApplyGolemSettings).toHaveBeenCalledTimes(2));
    expect(lastApply()).toEqual({
      targetRevision: movedRevision,
      source: { kind: 'applied' },
      changes: [
        { kind: 'provider-update', name: 'hosted', endpoint: 'https://api.example.com/v3' },
      ],
      keys: {},
    });
  });

  it('keeps a retained route exactly as staged when its review Done changes nothing', async () => {
    const sized = { ...other, parameters: '7B', contextWindow: 32768 };
    reload({ ...readyProjection, models: [model(), sized] });
    applyReturns({ status: 'conflict', conflict: 'target', consentOutcome: 'unchanged' });
    await mountWorkspace();
    await openRoute('chat');
    await pickModel('gpt-5');
    await userEvent.click(screen.getByLabelText('Remove them and continue'));
    await stage();
    await clickApply();
    await screen.findByRole('button', { name: 'Reload & review draft' });
    const retained = lastApply().changes.find(
      (change: { kind: string; useCase?: string }) =>
        change.kind === 'route' && change.useCase === 'chat'
    );
    expect(retained.modelFacts).toMatchObject({ parameters: '7B', contextWindow: 32768 });

    // The document moved and the model's declared window changed with it, so
    // the retained facts no longer match any card the editor could seed from.
    reload({
      ...readyProjection,
      revision: movedRevision,
      models: [model(), { ...sized, contextWindow: 65536 }],
    });
    await userEvent.click(screen.getByRole('button', { name: 'Reload & review draft' }));
    await screen.findByText(`rev ${movedRevision.slice(0, 12)}`);
    expect(screen.getByRole('button', { name: 'Apply' })).toBeDisabled();

    await openRoute('chat');
    await stage();
    applyReturns({ status: 'busy' });
    await clickApply();
    await waitFor(() => expect(ApplyGolemSettings).toHaveBeenCalledTimes(2));
    expect(lastApply().changes).toContainEqual(retained);
  });

  it('drops a stale drop confirmation when a kept route no longer drops anything', async () => {
    // The retarget confirmed dropping think_tags. After the conflict the
    // applied chat model no longer has them (another writer, or this write
    // landing with its response lost), so Apply would refuse the confirmation.
    applyReturns({ status: 'conflict', conflict: 'target', consentOutcome: 'unchanged' });
    await mountWorkspace();
    await openRoute('chat');
    await pickModel('gpt-5');
    await userEvent.click(screen.getByLabelText('Remove them and continue'));
    await stage();
    await clickApply();
    await screen.findByRole('button', { name: 'Reload & review draft' });
    const retained = lastApply().changes.find(
      (change: { kind: string; useCase?: string }) =>
        change.kind === 'route' && change.useCase === 'chat'
    );
    expect(retained.confirmDrops).toEqual(['think_tags']);

    reload({
      ...readyProjection,
      revision: movedRevision,
      models: [model({ hasThinkTags: false }), other],
    });
    await userEvent.click(screen.getByRole('button', { name: 'Reload & review draft' }));
    await screen.findByText(`rev ${movedRevision.slice(0, 12)}`);

    await openRoute('chat');
    await stage();
    applyReturns({ status: 'busy' });
    await clickApply();
    await waitFor(() => expect(ApplyGolemSettings).toHaveBeenCalledTimes(2));
    const answered = { ...retained };
    delete answered.confirmDrops;
    expect(lastApply().changes).toContainEqual(answered);
  });

  it('confirms a drop set where the change stands in the staging order', async () => {
    // Staging order decides a selector group's authority, so Confirm and
    // restage must answer the backend's drop set without moving the change.
    applyReturns({
      status: 'drop_confirmation_required',
      drops: [{ changeId: 'route:chat', fields: ['think_tags'] }],
    });
    await mountWorkspace();
    await openRoute('chat');
    await pickModel('gpt-5');
    await userEvent.click(screen.getByLabelText('Remove them and continue'));
    await stage();
    await stageEndpoint();
    await clickApply();
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm and restage' }));

    applyReturns({ status: 'busy' });
    await clickApply();
    await waitFor(() => expect(ApplyGolemSettings).toHaveBeenCalledTimes(2));
    expect(lastApply().changes.map((change: { kind: string }) => change.kind)).toEqual([
      'route',
      'provider-update',
    ]);
  });

  it('keeps retained routes in their staging order, so a selector keeps its authority', async () => {
    // chat and summarize share one selector. summarize's Think is staged last,
    // so it is the group's authority. Keeping summarize first and chat second
    // must leave that order alone: appending a kept change would hand the
    // group chat's older Think.
    const siblings = {
      ...readyProjection,
      routes: [
        { useCase: 'chat', role: 'chat-role' },
        { useCase: 'summarize', role: 'chat-role' },
      ],
      models: [
        model({
          effectiveCapabilities: ['chat', 'stream', 'thinking'],
          capabilityFacts: listedFacts(['chat', 'stream', 'thinking']),
          exposedCapabilities: ['chat', 'stream', 'thinking'],
          thinkMode: 'auto',
          hasThinkTags: false,
          routedUseCases: ['chat', 'summarize'],
        }),
        other,
      ],
    };
    reload(siblings);
    applyReturns({ status: 'conflict', conflict: 'target', consentOutcome: 'unchanged' });
    await mountWorkspace();
    const setThink = async (useCase: string, mode: string) => {
      await openRoute(useCase);
      await userEvent.selectOptions(screen.getByLabelText('Think mode'), mode);
      // The source already sets Think. A copy cannot disagree on the same model.
      expect(screen.getByRole('button', { name: 'Change…' })).toHaveAttribute(
        'aria-expanded',
        'true'
      );
      await userEvent.click(screen.getByRole('radio', { name: /Change chat-role for/ }));
      const ack = screen.queryByLabelText('Apply anyway');
      if (ack !== null) await userEvent.click(ack);
      await stage();
    };
    await setThink('chat', 'always');
    await setThink('summarize', 'none');
    await clickApply();
    await screen.findByRole('button', { name: 'Reload & review draft' });

    reload({ ...siblings, revision: movedRevision });
    await userEvent.click(screen.getByRole('button', { name: 'Reload & review draft' }));
    await screen.findByText(`rev ${movedRevision.slice(0, 12)}`);
    await openRoute('summarize');
    await stage();
    await openRoute('chat');
    await stage();

    applyReturns({ status: 'busy' });
    await clickApply();
    await waitFor(() => expect(ApplyGolemSettings).toHaveBeenCalledTimes(2));
    const routes = lastApply().changes.filter(
      (change: { kind: string }) => change.kind === 'route'
    );
    expect(routes.map((change: { useCase: string }) => change.useCase)).toEqual([
      'chat',
      'summarize',
    ]);
    expect(routes.map((change: { thinkMode: string }) => change.thinkMode)).toEqual([
      'none',
      'none',
    ]);
  });

  // The conflict panel is the only way back from a conflict, so a reload that
  // did not land must not take it away — that would strand the draft with
  // `Needs review` rows and no action at all.
  it('keeps the conflict panel when the review reload comes back busy', async () => {
    applyReturns({ status: 'conflict', conflict: 'target', consentOutcome: 'unchanged' });
    await mountWorkspace();
    await stageEndpoint();
    await clickApply();
    await screen.findByRole('button', { name: 'Reload & review draft' });

    reload(readyProjection, true);
    await userEvent.click(screen.getByRole('button', { name: 'Reload & review draft' }));
    expect(await screen.findByRole('button', { name: 'Reload & review draft' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Discard draft' })).toBeInTheDocument();

    reload({ ...readyProjection, revision: movedRevision });
    await userEvent.click(screen.getByRole('button', { name: 'Reload & review draft' }));
    await waitFor(() =>
      expect(
        screen.queryByRole('button', { name: 'Reload & review draft' })
      ).not.toBeInTheDocument()
    );
    expect(screen.getByText(`rev ${movedRevision.slice(0, 12)}`)).toBeInTheDocument();
  });

  // A challenge conflict is not a moved document: the approval simply stopped
  // matching the request. There is nothing to reload, so the panel says so and
  // its action hands the retained rows back for re-staging.
  it('names a challenge conflict for what it is and returns to the draft', async () => {
    applyReturns({ status: 'conflict', conflict: 'challenge', consentOutcome: 'unchanged' });
    await mountWorkspace();
    await stageEndpoint();
    await clickApply();

    expect(
      await screen.findByText(/destination approval no longer matches this request/, {
        selector: 'p',
      })
    ).toBeVisible();
    expect(screen.queryByText(/The configuration moved/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Reload & review draft' })).not.toBeInTheDocument();

    const reloads = (ReloadGolemSettings as jest.Mock).mock.calls.length;
    await userEvent.click(screen.getByRole('button', { name: 'Return to draft' }));
    await waitFor(() =>
      expect(screen.queryByText(/destination approval no longer matches/)).not.toBeInTheDocument()
    );
    // Nothing to reload: the panel dismissed and the draft is back under review.
    expect(ReloadGolemSettings).toHaveBeenCalledTimes(reloads);
    expect(
      within(screen.getByTestId('provider-row-hosted')).getByText('Needs review')
    ).toBeInTheDocument();
  });

  it('reloads cleanly when a conflict is discarded', async () => {
    applyReturns({ status: 'conflict', conflict: 'target', consentOutcome: 'unchanged' });
    await mountWorkspace();
    await stageKey();
    await clickApply();
    await screen.findByRole('button', { name: 'Discard draft' });

    reload({ ...readyProjection, revision: movedRevision });
    await userEvent.click(screen.getByRole('button', { name: 'Discard draft' }));

    await waitFor(() => expect(screen.queryByTestId('golem-config-draft')).not.toBeInTheDocument());
    expect(await screen.findByText(`rev ${movedRevision.slice(0, 12)}`)).toBeInTheDocument();
  });

  it('routes a diagnostic result onto the row it names and keeps the rows staged', async () => {
    applyReturns({
      status: 'diagnostics',
      diagnostics: [
        { code: 'provider_in_use', subjectKind: 'provider', subjectName: 'hosted', blocking: true },
      ],
      consentOutcome: 'uncertain',
    });
    await mountWorkspace();
    await stageEndpoint();
    await stageKey();
    await clickApply();

    const row = await screen.findByTestId('provider-row-hosted');
    // [C6] The row-owned diagnostic is a sibling `detailRow` in the row's rowgroup.
    expect(
      within(row.parentElement!).getByText('This provider is still used by a model.')
    ).toBeVisible();
    expect(
      screen.getByText('Destination approval may have been saved; configuration was not applied.', {
        selector: 'p',
      })
    ).toBeVisible();
    // Nothing was written: the endpoint stays staged, the key does not.
    expect(within(row).getByText('Modified')).toBeInTheDocument();
    expect(within(row).queryByText('Key staged')).not.toBeInTheDocument();

    applyReturns({ status: 'busy' });
    await clickApply();
    await waitFor(() => expect(ApplyGolemSettings).toHaveBeenCalledTimes(2));
    expect(lastApply().keys).toEqual({});
  });

  it('keeps a diagnostic naming no row on the page', async () => {
    applyReturns({
      status: 'diagnostics',
      diagnostics: [
        { code: 'provider_in_use', subjectKind: 'provider', subjectName: 'ghost', blocking: true },
      ],
      consentOutcome: 'unchanged',
    });
    await mountWorkspace();
    await stageKey();
    await clickApply();

    const page = await screen.findByRole('list', { name: 'Configuration diagnostics' });
    expect(within(page).getByText('provider ghost')).toBeVisible();
  });

  it('treats a limited result as terminal for keys', async () => {
    applyReturns({
      status: 'limited',
      diagnostics: [
        {
          code: 'identifier_not_editable',
          subjectKind: 'provider',
          subjectName: 'hosted',
          blocking: false,
        },
      ],
    });
    await mountWorkspace();
    await stageEndpoint();
    await stageKey();
    await clickApply();

    expect(
      await screen.findByText(/This configuration cannot be written/, { selector: 'p' })
    ).toBeVisible();
    const row = screen.getByTestId('provider-row-hosted');
    expect(within(row).queryByText('Key staged')).not.toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// Nonterminal results: the only three that keep key refs alive
// ---------------------------------------------------------------------------

describe('nonterminal apply results', () => {
  it('names the destination and resends the whole request with its keys on Confirm', async () => {
    applyReturns({ status: 'consent_required', challenge: challenge() });
    (ConfirmGolemSettingsApply as jest.Mock).mockResolvedValue({
      status: 'applied',
      projection: { ...readyProjection, revision: movedRevision },
    });
    await mountWorkspace();
    await stageKey();
    await clickApply();

    const consent = screen.getByTestId('golem-grant-alert');
    await waitFor(() => expect(consent).not.toBeEmptyDOMElement());
    expect(within(consent).getByText(/hosted/)).toBeVisible();
    expect(within(consent).getByText('gpt-5-mini')).toBeVisible();
    expect(within(consent).getByText(/https:\/\/api\.example\.com\/v1/)).toBeVisible();
    // [#355] The scope the grant really has: consent is keyed by provider and
    // endpoint, so the row says it covers every model there, not the one it
    // names, and the lead says only the Golem model was checked. The singular
    // lead and the word "remote" stay: this is a consent to egress.
    expect(
      within(consent).getByText('Covers every model at this endpoint, not just gpt-5-mini.')
    ).toBeVisible();
    expect(within(consent).queryByText(/Reached by/)).not.toBeInTheDocument();
    expect(within(consent).getByText(/Approve this remote destination before/)).toHaveTextContent(
      "Only the Golem model's destination is checked; a destination that only other use cases use is not part of this approval."
    );

    await userEvent.click(screen.getByRole('button', { name: 'Confirm destination' }));
    await waitFor(() => expect(ConfirmGolemSettingsApply).toHaveBeenCalledTimes(1));
    expect(lastConfirm()).toEqual({
      challengeToken: 'challenge-token-1',
      request: {
        targetRevision: testRevision,
        source: { kind: 'applied' },
        changes: [{ kind: 'provider-key-set', name: 'hosted' }],
        keys: { hosted: KEY },
        keyDestination: 'store',
      },
    });
    expect(await screen.findByText('Configuration applied.', { selector: 'p' })).toBeVisible();
  });

  // §5.2: Busy is the only nonterminal confirmation result, and it "leaves the
  // token and key refs retryable". Losing the challenge here would send the
  // user back through Call 1 to re-approve a destination already approved.
  it('keeps the challenge when a Confirm comes back busy and retries the same token', async () => {
    applyReturns({ status: 'consent_required', challenge: challenge() });
    (ConfirmGolemSettingsApply as jest.Mock).mockResolvedValueOnce({ status: 'busy' });
    await mountWorkspace();
    await stageKey();
    await clickApply();
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm destination' }));

    expect(
      await screen.findByText(/Nothing was written; retry when idle/, { selector: 'p' })
    ).toBeVisible();
    // The consent panel is still standing on the same destination.
    expect(screen.getByRole('button', { name: 'Confirm destination' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Cancel approval' })).toBeEnabled();

    (ConfirmGolemSettingsApply as jest.Mock).mockResolvedValueOnce({
      status: 'applied',
      projection: { ...readyProjection, revision: movedRevision },
    });
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(ConfirmGolemSettingsApply).toHaveBeenCalledTimes(2));
    expect(lastConfirm().challengeToken).toBe('challenge-token-1');
    // Retry went back through Call 2, never Call 1.
    expect(ApplyGolemSettings).toHaveBeenCalledTimes(1);
  });

  it('expires a challenge cleanly when Confirm returns Busy after its deadline', async () => {
    jest.useFakeTimers();
    const user = userEvent.setup({ advanceTimers: jest.advanceTimersByTime });
    let settleConfirm!: (value: unknown) => void;
    applyReturns({
      status: 'consent_required',
      challenge: challenge({ expiresAt: Date.now() + 1000 }),
    });
    (ConfirmGolemSettingsApply as jest.Mock).mockImplementationOnce(
      () =>
        new Promise((resolveConfirm) => {
          settleConfirm = resolveConfirm;
        })
    );
    await mountWorkspace();
    await user.click(screen.getByRole('button', { name: 'Edit provider hosted' }));
    await user.type(screen.getByLabelText('New API key'), KEY);
    await user.click(screen.getByRole('button', { name: 'Done' }));
    await user.click(screen.getByRole('button', { name: 'Apply' }));
    await user.click(await screen.findByRole('button', { name: 'Confirm destination' }));

    await act(async () => {
      jest.advanceTimersByTime(1001);
    });
    await act(async () => {
      settleConfirm({ status: 'busy' });
      await Promise.resolve();
    });

    expect(screen.getByText(/approval request expired/, { selector: 'p' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Confirm destination' })).not.toBeInTheDocument();
  });

  // The retained request is what Retry resends, so it must stay immutable: an
  // edit made beside the Retry button would be invisible to the resend and then
  // erased by the settle of a write that never carried it.
  it('freezes the draft while a busy request is still retryable', async () => {
    applyReturns({ status: 'busy' });
    await mountWorkspace();
    await stageKey();
    await clickApply();
    await screen.findByRole('button', { name: 'Retry' });

    expect(screen.getByRole('button', { name: 'Apply' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'hosted · API key' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Edit provider hosted' })).not.toBeInTheDocument();
    // The ways out stay open.
    expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Discard' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Refresh' })).toBeEnabled();

    // Retry resends exactly what was retained, and the draft unlocks only when
    // that request settles.
    applyReturns({
      status: 'applied',
      projection: { ...readyProjection, revision: movedRevision },
    });
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Configuration applied.', { selector: 'p' })).toBeVisible();
    expect(lastApply()).toEqual((ApplyGolemSettings as jest.Mock).mock.calls[0][0]);
    expect(screen.getByRole('button', { name: 'Edit provider hosted' })).toBeEnabled();
  });

  it('retries a busy result with the same request and keys', async () => {
    applyReturns({ status: 'busy' });
    await mountWorkspace();
    await stageKey();
    await clickApply();

    expect(
      await screen.findByText(/Nothing was written; retry when idle/, { selector: 'p' })
    ).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(ApplyGolemSettings).toHaveBeenCalledTimes(2));
    expect(lastApply()).toEqual((ApplyGolemSettings as jest.Mock).mock.calls[0][0]);
    expect(lastApply().keys).toEqual({ hosted: KEY });
  });

  it('restages the exact backend drop set and keeps the keys', async () => {
    applyReturns({
      status: 'drop_confirmation_required',
      drops: [{ changeId: 'route:chat', fields: ['slots', 'think_tags'] }],
    });
    await mountWorkspace();
    await stageKey();

    // A real retarget: a different model on the same provider.
    await openRoute('chat');
    await pickModel('gpt-5');
    await userEvent.click(screen.getByLabelText('Remove them and continue'));
    // #284: Done on success closes the route editor itself now.
    await stage();
    await clickApply();

    expect(await screen.findByText(/slots/)).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: 'Confirm and restage' }));

    applyReturns({ status: 'busy' });
    await clickApply();
    await waitFor(() => expect(ApplyGolemSettings).toHaveBeenCalledTimes(2));
    const request = lastApply();
    expect(request.keys).toEqual({ hosted: KEY });
    expect(request.changes).toContainEqual(
      expect.objectContaining({
        kind: 'route',
        useCase: 'chat',
        confirmDrops: ['slots', 'think_tags'],
      })
    );
  });

  it('drops the keys but keeps the rows when the challenge expires', async () => {
    applyReturns({
      status: 'consent_required',
      challenge: challenge({ expiresAt: Date.now() - 1000 }),
    });
    await mountWorkspace();
    await stageEndpoint();
    await stageKey();
    await clickApply();

    expect(await screen.findByText(/approval request expired/, { selector: 'p' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Confirm destination' })).not.toBeInTheDocument();
    const row = screen.getByTestId('provider-row-hosted');
    expect(within(row).getByText('Modified')).toBeInTheDocument();
    expect(within(row).queryByText('Key staged')).not.toBeInTheDocument();

    applyReturns({ status: 'busy' });
    await clickApply();
    await waitFor(() => expect(ApplyGolemSettings).toHaveBeenCalledTimes(2));
    expect(lastApply().keys).toEqual({});
  });

  it('cancels the challenge and drops the keys while keeping the rows', async () => {
    applyReturns({ status: 'consent_required', challenge: challenge() });
    await mountWorkspace();
    await stageEndpoint();
    await stageKey();
    await clickApply();
    await screen.findByRole('button', { name: 'Cancel approval' });

    await userEvent.click(screen.getByRole('button', { name: 'Cancel approval' }));
    await waitFor(() => expect(CancelGolemSettingsApply).toHaveBeenCalledWith('challenge-token-1'));
    expect(
      await screen.findByText(/approval request was cancelled/, { selector: 'p' })
    ).toBeVisible();
    const row = screen.getByTestId('provider-row-hosted');
    expect(within(row).getByText('Modified')).toBeInTheDocument();
    expect(within(row).queryByText('Key staged')).not.toBeInTheDocument();
  });

  it('locks every challenge action while Discard is cancelling its token', async () => {
    let settleCancel!: (value: unknown) => void;
    applyReturns({ status: 'consent_required', challenge: challenge() });
    (CancelGolemSettingsApply as jest.Mock).mockImplementationOnce(
      () =>
        new Promise((resolveCancel) => {
          settleCancel = resolveCancel;
        })
    );
    await mountWorkspace();
    await stageKey();
    await clickApply();
    await screen.findByRole('button', { name: 'Confirm destination' });

    await userEvent.click(screen.getByRole('button', { name: 'Discard' }));
    await waitFor(() => expect(CancelGolemSettingsApply).toHaveBeenCalledTimes(1));

    // Busy, so aria-disabled rather than disabled: a focused button keeps focus (#550).
    for (const name of ['Confirm destination', 'Cancel approval', 'Refresh']) {
      expect(screen.getByRole('button', { name })).toHaveAttribute('aria-disabled', 'true');
    }
    expect(screen.getByRole('button', { name: 'Discard' })).toBeDisabled();

    settleCancel({ status: 'cancelled' });
    await waitFor(() => expect(screen.queryByTestId('golem-config-draft')).not.toBeInTheDocument());
  });

  // §4.6a: while challenged, the only enabled draft actions are Confirm,
  // Cancel, and the cancel-then-transition paths. Everything the request is
  // made of is frozen, because the token is bound to that exact request.
  it('freezes every editing action while a challenge is pending', async () => {
    applyReturns({ status: 'consent_required', challenge: challenge() });
    await mountWorkspace();
    await stageKey();
    await clickApply();
    await screen.findByRole('button', { name: 'Confirm destination' });

    expect(screen.getByRole('button', { name: 'Apply' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'hosted · API key' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Edit provider hosted' })).not.toBeInTheDocument();
    // The panel's own actions, and the cancel-then-transition paths, stay live.
    expect(screen.getByRole('button', { name: 'Confirm destination' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Cancel approval' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Refresh' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Discard' })).toBeEnabled();
  });

  // §3.3: Discard "invalidates a pending settings challenge" — it must never
  // abandon a token the backend still honours.
  it('cancels the pending challenge before Discard clears the draft', async () => {
    applyReturns({ status: 'consent_required', challenge: challenge() });
    await mountWorkspace();
    await stageKey();
    await clickApply();
    await screen.findByRole('button', { name: 'Confirm destination' });

    await userEvent.click(screen.getByRole('button', { name: 'Discard' }));
    await waitFor(() => expect(CancelGolemSettingsApply).toHaveBeenCalledWith('challenge-token-1'));
    await waitFor(() => expect(screen.queryByTestId('golem-config-draft')).not.toBeInTheDocument());
    expect(screen.queryByRole('button', { name: 'Confirm destination' })).not.toBeInTheDocument();
  });

  it('keeps the draft and the challenge when Discard cannot cancel the token', async () => {
    applyReturns({ status: 'consent_required', challenge: challenge() });
    (CancelGolemSettingsApply as jest.Mock).mockRejectedValue('gone');
    await mountWorkspace();
    await stageKey();
    await clickApply();
    await screen.findByRole('button', { name: 'Confirm destination' });

    await userEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expect(await screen.findByText(/could not be cancelled/, { selector: 'p' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Confirm destination' })).toBeInTheDocument();
    expect(screen.getByTestId('golem-config-draft')).toBeInTheDocument();
  });

  it('keeps the challenge when its cancellation fails', async () => {
    applyReturns({ status: 'consent_required', challenge: challenge() });
    (CancelGolemSettingsApply as jest.Mock).mockRejectedValue('gone');
    await mountWorkspace();
    await stageKey();
    await clickApply();
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel approval' }));

    expect(await screen.findByText(/could not be cancelled/, { selector: 'p' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Confirm destination' })).toBeInTheDocument();
    // #314: the failure is announced, not only shown.
    await waitFor(() =>
      expect(screen.getByTestId('golem-config-notice-announcement')).toHaveTextContent(
        /could not be cancelled/
      )
    );
  });
});

// ---------------------------------------------------------------------------
// Grant-only destination approval (spec D13, I15; F17, F20)
//
// The action approves destinations for the ACTIVE configuration and writes no
// document, so the invariant under test in most of these is a NEGATIVE one:
// the staged draft and every key ref it holds come through Confirm, Cancel and
// a lapsed prompt untouched. Retention is asserted the same honest way the rest
// of this file asserts it — by the row markers and by what the next Apply
// carries.
// ---------------------------------------------------------------------------

/** A two-destination batch: one routed hop and one recommendation entry. */
const grantChallenge = (over: Record<string, unknown> = {}) => ({
  token: 'grant-token-1',
  expiresAt: Date.now() + 600_000,
  destinations: [
    destination(),
    destination({
      provider: 'hosted-mirror',
      model: '',
      endpoint: 'https://mirror.example.com/v1',
      provenance: ['agent (recommendation)'],
    }),
  ],
  ...over,
});

const prepareReturns = (result: unknown) =>
  (PrepareGolemDestinationGrants as jest.Mock).mockResolvedValue(result);

const approve = async () =>
  await userEvent.click(screen.getByRole('button', { name: 'Check destinations…' }));

describe('grant-only destination approval', () => {
  it('preserves unstaged provider fields until they are staged before approval', async () => {
    prepareReturns({ status: 'consent_required', challenge: grantChallenge() });
    await mountWorkspace();
    await openProvider();
    await userEvent.type(screen.getByLabelText('Endpoint'), '-edited');
    await userEvent.type(screen.getByLabelText('New API key'), KEY);

    const action = screen.getByRole('button', { name: 'Check destinations…' });
    expect(action).toBeDisabled();
    await userEvent.click(action);
    expect(PrepareGolemDestinationGrants).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Endpoint')).toHaveValue('https://api.example.com/v1-edited');
    expect(screen.getByLabelText('New API key')).toHaveValue(KEY);

    await stage();
    expect(action).toBeEnabled();
  });

  it('ticks the countdown outside the alert, so the region never changes while it stands', async () => {
    jest.useFakeTimers();
    const user = userEvent.setup({ advanceTimers: jest.advanceTimersByTime });
    prepareReturns({
      status: 'consent_required',
      challenge: grantChallenge({ expiresAt: Date.now() + 125_000 }),
    });
    await mountWorkspace();
    const consent = screen.getByTestId('golem-grant-alert');
    await user.click(screen.getByRole('button', { name: 'Check destinations…' }));
    await waitFor(() => expect(consent).not.toBeEmptyDOMElement());

    // WebKit posts AXLiveRegionChanged on the region for any DOM change under it,
    // aria-hidden or not, and VoiceOver is handed the whole assertive prompt again.
    // The packaged app recorded that once a second (#591).
    const countdown = screen.getByText(/^expires in \d+:\d{2}$/);
    expect(consent).not.toContainElement(countdown);
    expect(countdown).toHaveAttribute('aria-hidden', 'true');
    expect(within(consent).getByText(/^Expires at /)).toBeInTheDocument();

    const before = countdown.textContent;
    const mutations: MutationRecord[] = [];
    const observer = new MutationObserver((records) => mutations.push(...records));
    observer.observe(consent, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
    });
    try {
      await act(async () => {
        jest.advanceTimersByTime(3000);
        await Promise.resolve();
      });
      // Still ticking for sighted readers, and nothing under the region moved.
      expect(countdown.textContent).not.toBe(before);
      expect([...mutations, ...observer.takeRecords()]).toEqual([]);
    } finally {
      observer.disconnect();
    }
  });

  it('lists the whole batch and records it on Confirm', async () => {
    prepareReturns({ status: 'consent_required', challenge: grantChallenge() });
    (ConfirmGolemDestinationGrants as jest.Mock).mockResolvedValue({ status: 'granted' });
    await mountWorkspace();
    // The packaged app recorded this prompt's alert region mounting together
    // with the prompt (WebKit: created, which VoiceOver does not speak). Pin
    // the cause: the region is waiting, empty, before the destination check.
    const waiting = screen.getByTestId('golem-grant-alert');
    expect(waiting).toHaveAttribute('role', 'alert');
    expect(waiting).toBeEmptyDOMElement();
    await approve();

    const consent = screen.getByTestId('golem-grant-alert');
    expect(consent).toBe(waiting);
    await waitFor(() => expect(consent).not.toBeEmptyDOMElement());
    // The grant-only explainer (no write is pending) and the destination-check
    // rationale — not the old "Approve these N remote destinations" lead.
    // [X13] Visible, not merely present: this explainer replaced one that was asserted
    // visible, and the whole point of the panel is that the reader can SEE what they
    // are approving.
    expect(
      within(consent).getByText(
        /Remote destinations your agent route can reach that have no approval yet/
      )
    ).toBeVisible();
    // [C13] The alert announces the expiry once, statically; the ticking countdown
    // lives outside it (#591, pinned below).
    expect(within(consent).getByText(/^Expires at /)).toBeVisible();
    expect(within(consent).getAllByText('remote')).toHaveLength(2);
    // One line per destination: endpoint, provider, and the model only when the
    // entry names one.
    expect(within(consent).getByText('https://api.example.com/v1')).toBeVisible();
    expect(within(consent).getByText('gpt-5-mini')).toBeVisible();
    expect(within(consent).getByText('https://mirror.example.com/v1')).toBeVisible();
    expect(within(consent).getByText('hosted-mirror')).toBeVisible();
    // [#355] Each row says the grant covers its whole endpoint; a row that
    // names no model says so without a "not just".
    expect(
      within(consent).getByText('Covers every model at this endpoint, not just gpt-5-mini.')
    ).toBeVisible();
    expect(within(consent).getByText('Covers every model at this endpoint.')).toBeVisible();
    expect(within(consent).queryByText(/Reached by/)).not.toBeInTheDocument();
    expect(
      within(consent).getByText(/Remote destinations your agent route can reach/)
    ).toHaveTextContent(
      "Only the Golem model's destination is checked; a destination that only other use cases use is not part of this approval."
    );

    await userEvent.click(screen.getByRole('button', { name: 'Approve 2 destinations' }));
    await waitFor(() =>
      expect(ConfirmGolemDestinationGrants).toHaveBeenCalledWith('grant-token-1')
    );
    expect(await screen.findByText(/Destinations approved/, { selector: 'p' })).toBeVisible();
    expect(
      screen.queryByRole('button', { name: 'Approve 2 destinations' })
    ).not.toBeInTheDocument();
    // Nothing about the configuration was written, and Call 1 ran exactly once.
    expect(ApplyGolemSettings).not.toHaveBeenCalled();
    expect(ConfirmGolemSettingsApply).not.toHaveBeenCalled();
    expect(PrepareGolemDestinationGrants).toHaveBeenCalledTimes(1);
  });

  // F17. The settings-apply cancel keeps clearing the vault — that is
  // "cancels the challenge and drops the keys while keeping the rows" above,
  // and it still passes unchanged.
  it('leaves the draft and its key refs standing through confirm, cancel, and a lapse', async () => {
    prepareReturns({ status: 'consent_required', challenge: grantChallenge() });
    (ConfirmGolemDestinationGrants as jest.Mock).mockResolvedValue({ status: 'granted' });
    await mountWorkspace();
    await stageEndpoint();
    await stageKey();

    const staged = () => {
      const row = screen.getByTestId('provider-row-hosted');
      expect(within(row).getByText('Modified')).toBeInTheDocument();
      expect(within(row).getByText('Key staged')).toBeInTheDocument();
    };
    staged();

    await approve();
    await userEvent.click(await screen.findByRole('button', { name: 'Approve 2 destinations' }));
    expect(await screen.findByText(/Destinations approved/, { selector: 'p' })).toBeVisible();
    staged();

    await approve();
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(CancelGolemSettingsApply).toHaveBeenCalledWith('grant-token-1'));
    expect(
      await screen.findByText(/approval request was cancelled/, { selector: 'p' })
    ).toBeVisible();
    staged();

    // A prompt left standing past its deadline: no timer fires (nothing to
    // settle), and the next interaction is a Cancel.
    (PrepareGolemDestinationGrants as jest.Mock).mockResolvedValueOnce({
      status: 'consent_required',
      challenge: grantChallenge({ expiresAt: Date.now() - 1 }),
    });
    await approve();
    await userEvent.click(await screen.findByRole('button', { name: 'Approve 2 destinations' }));
    expect(await screen.findByText(/approval request expired/, { selector: 'p' })).toBeVisible();
    expect(ConfirmGolemDestinationGrants).toHaveBeenCalledTimes(1); // never the lapsed token
    staged();

    // The honest proof: the very next Apply still carries the staged row AND
    // the key value the vault has been holding the whole time.
    applyReturns({
      status: 'applied',
      projection: { ...readyProjection, revision: movedRevision },
    });
    await clickApply();
    await waitFor(() => expect(ApplyGolemSettings).toHaveBeenCalledTimes(1));
    expect(lastApply().keys).toEqual({ hosted: KEY });
    expect(lastApply().changes).toEqual([
      { kind: 'provider-update', name: 'hosted', endpoint: 'https://api.example.com/v2' },
      { kind: 'provider-key-set', name: 'hosted' },
    ]);
  });

  // F20. Cancel revokes the token rather than letting it sit out its TTL, and
  // the draft is none of its business either.
  it('revokes the token on Cancel and keeps the draft', async () => {
    prepareReturns({ status: 'consent_required', challenge: grantChallenge() });
    await mountWorkspace();
    await stageKey();
    await approve();
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel' }));

    await waitFor(() => expect(CancelGolemSettingsApply).toHaveBeenCalledTimes(1));
    expect(CancelGolemSettingsApply).toHaveBeenCalledWith('grant-token-1');
    expect(ConfirmGolemDestinationGrants).not.toHaveBeenCalled();
    expect(await screen.findByText(/Nothing was approved/, { selector: 'p' })).toBeVisible();
    expect(
      within(screen.getByTestId('provider-row-hosted')).getByText('Key staged')
    ).toBeInTheDocument();
  });

  // Fix round 1, finding 1. A settings-apply disclosure — the drop-
  // confirmation panel here — is the ONLY copy of `outcome.drops`
  // (`restageDrops` reads it back). A fresh Prepare replaces the whole
  // outcome, so the action must stay off until the user has resolved it,
  // rather than silently destroying a disclosure they are still looking at.
  it('disables the action while a drop disclosure is on screen, and the drops survive', async () => {
    applyReturns({
      status: 'drop_confirmation_required',
      drops: [{ changeId: 'route:chat', fields: ['slots', 'think_tags'] }],
    });
    await mountWorkspace();
    await stageKey();
    await openRoute('chat');
    await pickModel('gpt-5');
    await userEvent.click(screen.getByLabelText('Remove them and continue'));
    // #284: Done on success closes the route editor itself now.
    await stage();
    await clickApply();

    expect(await screen.findByText(/slots/)).toBeVisible();
    const action = screen.getByRole('button', { name: 'Check destinations…' });
    expect(action).toBeDisabled();

    // A disabled control fires nothing: Prepare never runs, and the
    // disclosure survives the click attempt intact.
    await userEvent.click(action);
    expect(PrepareGolemDestinationGrants).not.toHaveBeenCalled();
    expect(screen.getByText(/slots/)).toBeVisible();
  });

  it('names a changed configuration on conflict and offers the action again', async () => {
    prepareReturns({ status: 'consent_required', challenge: grantChallenge() });
    (ConfirmGolemDestinationGrants as jest.Mock).mockResolvedValue({ status: 'conflict' });
    await mountWorkspace();
    await approve();
    await userEvent.click(await screen.findByRole('button', { name: 'Approve 2 destinations' }));

    expect(
      await screen.findByText(/a model capability answer changed, or it expired/, {
        selector: 'p',
      })
    ).toBeVisible();
    expect(
      screen.queryByRole('button', { name: 'Approve 2 destinations' })
    ).not.toBeInTheDocument();
    const action = screen.getByRole('button', { name: 'Check destinations…' });
    expect(action).toBeEnabled();

    // And it prepares afresh rather than reusing the spent challenge.
    prepareReturns({ status: 'none' });
    await userEvent.click(action);
    expect(await screen.findByText(/Nothing to approve/, { selector: 'p' })).toBeVisible();
    expect(PrepareGolemDestinationGrants).toHaveBeenCalledTimes(2);
  });

  // Every closed status that answers with a line rather than a prompt. The
  // config_invalid line must never read as "nothing to approve" (R3).
  const inlineOutcomes: Array<[string, RegExp]> = [
    ['none', /^Nothing to approve\./],
    ['unavailable', /fix or remove .*restart Firn.*then approve again/],
    ['busy', /Nothing was written; retry when idle/],
    ['config_invalid', /Configuration failed to load — fix the diagnostics above first/],
    ['uncertain', /could not confirm whether the approval was saved/],
  ];

  it.each(inlineOutcomes)('answers %s inline with no prompt', async (status, copy) => {
    prepareReturns({ status });
    await mountWorkspace();
    await approve();

    expect(await screen.findByText(copy, { selector: 'p' })).toBeVisible();
    expect(
      screen.queryByRole('button', { name: 'Approve 2 destinations' })
    ).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Check destinations…' })).toBeEnabled();
    if (status === 'config_invalid') {
      expect(screen.queryByText(/Nothing to approve/)).not.toBeInTheDocument();
    }
  });

  it('says what failed when the grant call is refused', async () => {
    (PrepareGolemDestinationGrants as jest.Mock).mockRejectedValue('service unavailable');
    await mountWorkspace();
    await approve();

    expect(await screen.findByTestId('golem-grant-notice')).toBeVisible();
    expect(
      screen.queryByRole('button', { name: 'Approve 2 destinations' })
    ).not.toBeInTheDocument();
  });

  it.each(['rejected', 'malformed'])(
    'cancels a %s confirmation without losing staged keys',
    async (response) => {
      prepareReturns({ status: 'consent_required', challenge: grantChallenge() });
      if (response === 'rejected') {
        (ConfirmGolemDestinationGrants as jest.Mock).mockRejectedValue('connection lost');
      } else {
        (ConfirmGolemDestinationGrants as jest.Mock).mockResolvedValue({ status: 'unexpected' });
      }
      (CancelGolemSettingsApply as jest.Mock).mockRejectedValue('also unavailable');
      await mountWorkspace();
      await stageKey();
      await approve();
      await userEvent.click(await screen.findByRole('button', { name: 'Approve 2 destinations' }));

      await waitFor(() => expect(CancelGolemSettingsApply).toHaveBeenCalledWith('grant-token-1'));
      expect(CancelGolemSettingsApply).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('golem-grant-notice')).toBeVisible();
      expect(
        screen.queryByRole('button', { name: 'Approve 2 destinations' })
      ).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Check destinations…' })).toBeEnabled();

      applyReturns({ status: 'applied', projection: readyProjection });
      await clickApply();
      await waitFor(() => expect(ApplyGolemSettings).toHaveBeenCalledTimes(1));
      expect(lastApply().keys).toEqual({ hosted: KEY });
    }
  );

  it('does not replay a chip click when a grant round trip remounts the cards', async () => {
    // [K5] The grant landing flips the surface lock, which remounts both cards — and a
    // fresh card replays whatever focusRequest still stands, reopening an editor the
    // user had left behind a whole round trip ago.
    prepareReturns({ status: 'granted' });
    await mountWorkspace();
    await stageKey();
    await userEvent.click(screen.getByRole('button', { name: 'hosted · API key' }));
    expect(screen.getByLabelText('Endpoint')).toBeInTheDocument();
    await cancelEditor();
    expect(screen.queryByLabelText('Endpoint')).not.toBeInTheDocument();

    await approve();
    expect(await screen.findByTestId('golem-grant-notice')).toBeVisible();
    expect(screen.queryByLabelText('Endpoint')).not.toBeInTheDocument();
  });

  it('does not replay a chip click when an Apply lands a drop disclosure', async () => {
    // [N4] The twin of the grant path above, on the settings path the clear was MISSING
    // from. `drop_confirmation_required` RETAINS the keys, so its settle skips
    // `resetCards` — and the landing releases `sending`, which remounts both cards with
    // editing available again. A `focusRequest` left standing reopened the editor the
    // user had closed a round trip ago. The clear now happens once, in `beginOperation`,
    // for every lock cycle.
    applyReturns({
      status: 'drop_confirmation_required',
      drops: [{ changeId: 'route:chat', fields: ['slots', 'think_tags'] }],
    });
    await mountWorkspace();
    await stageKey();
    await userEvent.click(screen.getByRole('button', { name: 'hosted · API key' }));
    expect(screen.getByLabelText('Endpoint')).toBeInTheDocument();
    await cancelEditor();
    expect(screen.queryByLabelText('Endpoint')).not.toBeInTheDocument();

    await clickApply();
    expect(await screen.findByText(/slots/)).toBeVisible();
    // Editing is available again beside the disclosure — and nothing reopened on its own.
    expect(screen.getByRole('button', { name: 'Edit provider hosted' })).toBeEnabled();
    expect(screen.queryByLabelText('Endpoint')).not.toBeInTheDocument();
  });

  // The grant-only notice never reaches `settle` on its own, so a later
  // settings apply must clear it explicitly — otherwise "Destinations
  // approved. Your configuration was not changed." would still be on screen
  // beside a fresh "Configuration applied." notice, contradicting it.
  it('clears the grant-only notice once a later Apply lands', async () => {
    prepareReturns({ status: 'consent_required', challenge: grantChallenge() });
    (ConfirmGolemDestinationGrants as jest.Mock).mockResolvedValue({ status: 'granted' });
    await mountWorkspace();
    await approve();
    await userEvent.click(await screen.findByRole('button', { name: 'Approve 2 destinations' }));
    expect(await screen.findByTestId('golem-grant-notice')).toHaveTextContent(
      'Destinations approved. Your configuration was not changed.'
    );

    await stageEndpoint();
    applyReturns({
      status: 'applied',
      projection: { ...readyProjection, revision: movedRevision },
    });
    await clickApply();

    expect(await screen.findByText('Configuration applied.', { selector: 'p' })).toBeVisible();
    expect(screen.queryByTestId('golem-grant-notice')).not.toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// Outcome-unknown recovery
// ---------------------------------------------------------------------------

describe('notice announcements (#314)', () => {
  // A live region announces text that arrives after it exists. Each visible
  // notice mounts together with its text, so one region that is always there
  // carries the announcement.
  const announcement = () => screen.getByTestId('golem-config-notice-announcement');

  it('announces an Apply outcome through the region that was already there', async () => {
    applyReturns({
      status: 'applied',
      projection: { ...readyProjection, revision: movedRevision },
    });
    await mountWorkspace();
    const region = announcement();
    expect(region).toHaveAttribute('role', 'status');
    expect(region).toBeEmptyDOMElement();

    await stageKey();
    await clickApply();

    await waitFor(() => expect(region).toHaveTextContent('Configuration applied.'));
    expect(sourceTrigger()).toHaveFocus();
    expect(screen.getByText('Configuration applied.', { selector: 'p' })).not.toHaveAttribute(
      'role'
    );
  });

  it('recovers focus before publishing Apply completion, without repeating on navigation', async () => {
    let finish!: (result: unknown) => void;
    (ApplyGolemSettings as jest.Mock).mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      })
    );
    await mountWorkspace();
    await stageKey();
    const region = announcement();
    await clickApply();
    expect(region).toBeEmptyDOMElement();
    const statusAtFocus: (string | null)[] = [];
    sourceTrigger().addEventListener('focus', () => statusAtFocus.push(region.textContent), {
      once: true,
    });

    // Capture the actual live-region mutation, rather than only its final text.
    const published: { text: string | null; focus: Element | null }[] = [];
    const observer = new MutationObserver(() => {
      if (region.textContent !== '')
        published.push({ text: region.textContent, focus: document.activeElement });
    });
    observer.observe(region, { childList: true, subtree: true, characterData: true });
    try {
      await act(async () => {
        finish({
          status: 'applied',
          projection: { ...readyProjection, revision: movedRevision },
        });
      });
      await waitFor(() => expect(published).toHaveLength(1));
      expect(statusAtFocus).toEqual(['']);
      expect(published[0]).toEqual({ text: 'Configuration applied.', focus: sourceTrigger() });
      expect(screen.queryByRole('button', { name: 'Apply' })).not.toBeInTheDocument();

      await userEvent.tab();
      await userEvent.tab();
      await userEvent.tab();
      expect(published).toHaveLength(1);
    } finally {
      observer.disconnect();
    }
  });

  it('keeps a user-selected focus target when Apply finishes', async () => {
    let finish!: (result: unknown) => void;
    (ApplyGolemSettings as jest.Mock).mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      })
    );
    await mountWorkspace();
    await stageKey();
    await clickApply();
    const title = screen.getByRole('heading', { name: 'Golem Configuration' });
    act(() => title.focus());
    await act(async () => {
      finish({ status: 'applied', projection: { ...readyProjection, revision: movedRevision } });
    });
    await waitFor(() => expect(announcement()).toHaveTextContent('Configuration applied.'));
    expect(title).toHaveFocus();
  });

  it('speaks a second successful Apply after an empty settling interval', async () => {
    applyReturns({
      status: 'applied',
      projection: { ...readyProjection, revision: movedRevision },
    });
    await mountWorkspace();
    await stageKey();
    const region = announcement();
    await clickApply();
    await waitFor(() => expect(region).toHaveTextContent('Configuration applied.'));

    // A next-task refill of identical text stays silent in WebKit, so the empty
    // interval has to outlast its settling delay.
    const updates: { text: string | null; at: number }[] = [];
    const observer = new MutationObserver(() => {
      updates.push({ text: region.textContent, at: performance.now() });
    });
    observer.observe(region, { childList: true, subtree: true, characterData: true });
    try {
      await stageKey();
      await clickApply();
      await waitFor(() =>
        expect(updates.map(({ text }) => text)).toEqual(['', 'Configuration applied.'])
      );
      expect(updates[1].at - updates[0].at).toBeGreaterThanOrEqual(350);
    } finally {
      observer.disconnect();
    }
  });

  it('announces a grant notice through the same region', async () => {
    (PrepareGolemDestinationGrants as jest.Mock).mockRejectedValue('service unavailable');
    await mountWorkspace();
    const region = announcement();
    expect(region).toBeEmptyDOMElement();

    await approve();

    const notice = await screen.findByTestId('golem-grant-notice');
    expect(notice).not.toHaveAttribute('role');
    await waitFor(() => expect(region).toHaveTextContent(notice.textContent ?? ''));
  });

  it('announces a repeated busy result again', async () => {
    applyReturns({ status: 'busy' });
    await mountWorkspace();
    await stageKey();
    await clickApply();
    const region = announcement();
    await waitFor(() => expect(region).toHaveTextContent(/Nothing was written; retry when idle/));
    const first = region.firstElementChild;

    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));

    // Cleared and published again, not the old text left in place.
    await waitFor(() => expect(region.firstElementChild).not.toBe(first));
    await waitFor(() => expect(region).toHaveTextContent(/Nothing was written; retry when idle/));
  });

  it('announces a repeated local refusal again', async () => {
    jest.spyOn(golemConfig, 'buildApplyRequest').mockImplementation(() => {
      throw new GolemContractError();
    });
    await mountWorkspace();
    await stageKey();
    await clickApply();
    const region = announcement();
    await waitFor(() => expect(region).toHaveTextContent(/A staged change is invalid/));
    const first = region.firstElementChild;

    await clickApply();

    await waitFor(() => expect(region.firstElementChild).not.toBe(first));
    await waitFor(() => expect(region).toHaveTextContent(/A staged change is invalid/));
  });

  it('does not announce an old outcome again when a failed reload recovers', async () => {
    applyReturns({
      status: 'applied',
      projection: { ...readyProjection, revision: movedRevision },
    });
    await mountWorkspace();
    await stageKey();
    await clickApply();
    const region = announcement();
    await waitFor(() => expect(region).toHaveTextContent('Configuration applied.'));

    (ReloadGolemSettings as jest.Mock).mockRejectedValueOnce('no service');
    await userEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    const retry = await screen.findByRole('button', { name: 'Retry' });
    expect(region).toBeEmptyDOMElement();

    reload({ ...readyProjection, revision: movedRevision });
    await userEvent.click(retry);
    await screen.findByText('Configuration applied.', { selector: 'p' });

    // The notice is back on screen, but no new Apply ran, so nothing is announced.
    expect(region).toBeEmptyDOMElement();
  });

  it('does not announce a standing outcome again when a later Refresh lands', async () => {
    applyReturns({
      status: 'applied',
      projection: { ...readyProjection, revision: movedRevision },
    });
    await mountWorkspace();
    await stageKey();
    await clickApply();
    const region = announcement();
    await waitFor(() => expect(region).toHaveTextContent('Configuration applied.'));
    const applied = region.firstElementChild;

    reload({ ...readyProjection, revision: movedRevision });
    await userEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Refresh' })).toBeEnabled());

    expect(screen.getByText('Configuration applied.', { selector: 'p' })).toBeVisible();
    expect(region.firstElementChild).toBe(applied);
  });
});

// WebKit posts AXLiveRegionCreated, not AXLiveRegionChanged, for a live region
// inserted together with its text, and VoiceOver says nothing; the packaged app
// recorded that for this view's conflict panel. An unknown outcome is reachable
// only while the Golem service shuts down, so the app could not record it. jsdom
// has no accessibility tree, so these pin the cause: each alert region is in the
// document, empty, before its message, and the message arrives in that same element.
describe('alert regions mounted before their messages', () => {
  it('announces a conflict in the alert region that was waiting for it', async () => {
    applyReturns({ status: 'conflict', conflict: 'target', consentOutcome: 'recorded' });
    await mountWorkspace();
    await stageEndpoint();
    const region = screen.getByTestId('golem-conflict-alert');
    expect(region).toHaveAttribute('role', 'alert');
    expect(region).toBeEmptyDOMElement();

    await clickApply();

    await waitFor(() =>
      expect(region).toHaveTextContent(
        'The configuration or a model capability answer changed while this draft was open, so models.json was not written.'
      )
    );
    expect(screen.getByTestId('golem-conflict-alert')).toBe(region);
  });

  it('announces an unknown Apply outcome in the alert region that was waiting for it', async () => {
    (ApplyGolemSettings as jest.Mock).mockRejectedValue('connection lost');
    await mountWorkspace();
    await stageEndpoint();
    const region = screen.getByTestId('golem-config-blocking-alert');
    expect(region).toHaveAttribute('role', 'alert');
    expect(region).toBeEmptyDOMElement();

    await clickApply();

    await waitFor(() =>
      expect(region).toHaveTextContent(
        'The Apply result is unknown. Refresh before making more changes.'
      )
    );
    expect(screen.getByTestId('golem-config-blocking-alert')).toBe(region);
  });
});

describe('outcome-unknown recovery', () => {
  it('disables every write and offers only Recover state after a lost Apply', async () => {
    window.localStorage.setItem(
      ACTIVE_PROFILE_KEY,
      JSON.stringify({ version: 1, profileId: 'curated/local', appliedRevision: testRevision })
    );
    (ApplyGolemSettings as jest.Mock).mockRejectedValue('connection lost');
    await mountWorkspace();
    await stageEndpoint();
    await stageKey();
    await clickApply();

    expect(
      await screen.findByText('The Apply result is unknown. Refresh before making more changes.')
    ).toBeVisible();
    expect(window.localStorage.getItem(ACTIVE_PROFILE_KEY)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Apply' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Refresh' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Edit provider hosted' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Recover state' })).toBeEnabled();

    // The retained non-key operation waits for an explicit re-stage.
    expect(
      within(screen.getByTestId('provider-row-hosted')).getByText('Needs review')
    ).toBeInTheDocument();

    // #435: the lost Apply may have saved the retained change, so quitting
    // cannot claim it was never written; only that discarding writes nothing.
    const pending = confirmConfigClose('quit');
    const dialog = await screen.findByRole('alertdialog');
    expect(
      within(dialog).getByText(
        'The staged changes and any API key you entered are dropped, and models.json does not change.'
      )
    ).toBeVisible();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Keep editing' }));
    await expect(pending).resolves.toBe(false);
  });

  it('keeps the recovery state while the reload is busy', async () => {
    (ApplyGolemSettings as jest.Mock).mockRejectedValue('connection lost');
    await mountWorkspace();
    await stageKey();
    await clickApply();
    await screen.findByRole('button', { name: 'Recover state' });

    reload(readyProjection, true);
    await userEvent.click(screen.getByRole('button', { name: 'Recover state' }));
    expect(await screen.findByRole('button', { name: 'Recover state' })).toBeInTheDocument();

    reload({ ...readyProjection, revision: movedRevision });
    await userEvent.click(screen.getByRole('button', { name: 'Recover state' }));
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Recover state' })).not.toBeInTheDocument()
    );
    expect(screen.getByRole('button', { name: 'Refresh' })).toBeEnabled();
  });

  it('sends one best-effort cancel after a lost Confirm', async () => {
    applyReturns({ status: 'consent_required', challenge: challenge() });
    (ConfirmGolemSettingsApply as jest.Mock).mockRejectedValue('connection lost');
    (CancelGolemSettingsApply as jest.Mock).mockRejectedValue('also gone');
    await mountWorkspace();
    await stageKey();
    await clickApply();
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm destination' }));

    expect(await screen.findByText(/The Apply result is unknown/)).toBeVisible();
    await waitFor(() => expect(CancelGolemSettingsApply).toHaveBeenCalledWith('challenge-token-1'));
    expect(CancelGolemSettingsApply).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// Unsaved-work transitions (§4.6a)
// ---------------------------------------------------------------------------

describe('unsaved-work transitions', () => {
  it('reloads immediately when Refresh finds nothing staged', async () => {
    await mountWorkspace();
    await userEvent.click(screen.getByRole('button', { name: 'Refresh' }));

    await waitFor(() => expect(ReloadGolemSettings).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
  });

  it('confirms before Refresh discards a dirty draft', async () => {
    await mountWorkspace();
    await stageKey();

    await userEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByRole('button', { name: 'Keep editing' })).toHaveFocus();

    await userEvent.click(within(dialog).getByRole('button', { name: 'Keep editing' }));
    expect(ReloadGolemSettings).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('golem-config-draft')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await userEvent.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', {
        name: 'Discard & reload',
      })
    );
    await waitFor(() => expect(ReloadGolemSettings).toHaveBeenCalledTimes(2));
    expect(screen.queryByTestId('golem-config-draft')).not.toBeInTheDocument();
  });

  it('confirms before Refresh discards unstaged editor fields', async () => {
    await mountWorkspace();
    await openProvider();
    await userEvent.type(screen.getByLabelText('Endpoint'), '-stale');

    await userEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByRole('alertdialog')).toBeVisible();
  });

  it('locks a retained draft while its conflict reload is pending', async () => {
    let settleReload!: (value: unknown) => void;
    applyReturns({ status: 'conflict', conflict: 'target', consentOutcome: 'unchanged' });
    await mountWorkspace();
    await stageEndpoint();
    await clickApply();
    await screen.findByRole('button', { name: 'Reload & review draft' });
    await userEvent.click(screen.getByRole('button', { name: 'hosted · endpoint' }));
    expect(screen.getByLabelText('Endpoint')).toBeEnabled();
    (ReloadGolemSettings as jest.Mock).mockImplementationOnce(
      () =>
        new Promise((resolveReload) => {
          settleReload = resolveReload;
        })
    );

    await userEvent.click(screen.getByRole('button', { name: 'Reload & review draft' }));

    await waitFor(() => expect(screen.queryByLabelText('Endpoint')).not.toBeInTheDocument());
    expect(screen.getByRole('button', { name: 'hosted · endpoint' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Apply' })).toBeDisabled();

    settleReload({
      busy: false,
      projection: { ...readyProjection, revision: movedRevision },
    });
    await screen.findByText(`rev ${movedRevision.slice(0, 12)}`);
    expect(screen.getByRole('button', { name: 'hosted · endpoint' })).toBeEnabled();
  });

  it('acknowledges a clean shutdown without mounting a dialog', async () => {
    await mountWorkspace();
    expect(hasUnsavedConfigWork()).toBe(false);
    await expect(confirmConfigClose('quit')).resolves.toBe(true);
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
  });

  // #435: the close waits out an in-flight Apply, then decides from the draft
  // that Apply's result left, not the one React has yet to re-render.
  it('closes without a dialog once an in-flight Apply saved the draft', async () => {
    let settleApply!: (value: unknown) => void;
    (ApplyGolemSettings as jest.Mock).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          settleApply = resolve;
        })
    );
    await mountWorkspace();
    await stageEndpoint();
    await clickApply();
    expect(hasUnsavedConfigWork()).toBe(true);

    const pending = confirmConfigClose('quit');
    // Outside act: React renders on its own schedule, as it does in the app,
    // after the close handler's continuation has already run.
    settleApply({ status: 'applied', projection: { ...readyProjection, revision: movedRevision } });
    await waitFor(() => expect(hasUnsavedConfigWork()).toBe(false));
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    await expect(pending).resolves.toBe(true);
  });

  it('lets a waiting close finish when the surface unmounts before the write settles', async () => {
    let settleApply!: (value: unknown) => void;
    (ApplyGolemSettings as jest.Mock).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          settleApply = resolve;
        })
    );
    const { unmount } = render(<GolemConfigWorkspace onClose={() => {}} />);
    await screen.findByTestId('provider-row-hosted');
    await stageEndpoint();
    await clickApply();

    const pending = confirmConfigClose('quit');
    unmount(); // a tab close took the surface while the quit waited
    settleApply({ status: 'applied', projection: { ...readyProjection, revision: movedRevision } });
    await expect(pending).resolves.toBe(true);
  });

  it('lets a waiting close finish when the surface unmounts before its result commits', async () => {
    let settleApply!: (value: unknown) => void;
    (ApplyGolemSettings as jest.Mock).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          settleApply = resolve;
        })
    );
    const { unmount } = render(<GolemConfigWorkspace onClose={() => {}} />);
    await screen.findByTestId('provider-row-hosted');
    await stageEndpoint();
    await clickApply();

    const pending = confirmConfigClose('quit');
    settleApply({ status: 'applied', projection: { ...readyProjection, revision: movedRevision } });
    // The result is set and the write waits for its commit; React has not rendered.
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
    unmount();
    await expect(pending).resolves.toBe(true);
  });

  it('says the store may have changed when an in-flight Apply ended uncertain', async () => {
    let settleApply!: (value: unknown) => void;
    (ApplyGolemSettings as jest.Mock).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          settleApply = resolve;
        })
    );
    await mountWorkspace();
    await stageKey();
    await clickApply();

    const pending = confirmConfigClose('quit');
    settleApply({
      status: 'diagnostics',
      consentOutcome: 'unchanged',
      credentialOutcome: 'uncertain',
      diagnostics: [
        {
          code: 'credential_store_failed',
          subjectKind: 'provider',
          subjectName: 'hosted',
          blocking: true,
        },
      ],
    });
    const dialog = await screen.findByRole('alertdialog');
    expect(
      within(dialog).getByText(/Key changes the credential store already made stay\./)
    ).toBeVisible();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Keep editing' }));
    await expect(pending).resolves.toBe(false);
  });

  it('asks before a dirty shutdown and lands focus on Keep editing', async () => {
    await mountWorkspace();
    await stageKey();
    expect(hasUnsavedConfigWork()).toBe(true);

    const pending = confirmConfigClose('quit');
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByRole('button', { name: 'Keep editing' })).toHaveFocus();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Keep editing' }));
    await expect(pending).resolves.toBe(false);

    const second = confirmConfigClose('quit');
    await userEvent.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Discard & quit' })
    );
    await expect(second).resolves.toBe(true);
  });

  // [W2] WKWebView with Full Keyboard Access off skips buttons on Tab, so the
  // dialog owns its own keys: every move key hands focus to the other button,
  // which makes Tab, Shift+Tab and the arrows wrap between exactly two choices.
  it('moves focus between its two buttons on Tab and the arrows', async () => {
    await mountWorkspace();
    await stageKey();
    const pending = confirmConfigClose('quit');
    const dialog = await screen.findByRole('alertdialog');
    const keep = within(dialog).getByRole('button', { name: 'Keep editing' });
    const discard = within(dialog).getByRole('button', { name: 'Discard & quit' });
    expect(keep).toHaveFocus();

    fireEvent.keyDown(dialog, { key: 'Tab' });
    expect(discard).toHaveFocus();
    fireEvent.keyDown(dialog, { key: 'ArrowRight' });
    expect(keep).toHaveFocus();
    fireEvent.keyDown(dialog, { key: 'Tab', shiftKey: true });
    expect(discard).toHaveFocus();
    fireEvent.keyDown(dialog, { key: 'ArrowUp' });
    expect(keep).toHaveFocus();

    await userEvent.click(keep);
    await expect(pending).resolves.toBe(false);
  });

  // The question must be seen whatever hides the settings pane: another editor
  // tab, the Files column collapsing, the undocked Golem window asking for
  // another surface. A top-layer dialog inside a hidden pane is not rendered.
  it('asks a tab-close question where it can be seen while its pane is hidden', async () => {
    const { container } = render(
      <div>
        <GolemConfigWorkspace onClose={() => {}} />
      </div>
    );
    await screen.findByTestId('provider-row-hosted');
    await openSharedConfiguration();
    await stageKey();
    (container.firstElementChild as HTMLElement).style.display = 'none';
    jest.mocked(WindowRaise).mockClear();
    const workspace = (accent: string) => ({ id: 'api', name: 'api', relDir: 'api', accent });
    const before = useIDEStore.getState();
    act(() =>
      useIDEStore.setState({ workspaces: [workspace('rust')] as never, activeWorkspaceId: 'api' })
    );

    try {
      const closing = confirmConfigClose('close');
      const dialog = await screen.findByRole('alertdialog');
      expect(dialog).toBeVisible();
      // Outside the shell, the dialog names the workspace accent itself, and
      // follows it as the shell does.
      expect(dialog).toHaveAttribute('data-accent', 'rust');
      act(() => useIDEStore.setState({ workspaces: [workspace('node')] as never }));
      expect(dialog).toHaveAttribute('data-accent', 'node');
      expect(WindowRaise).not.toHaveBeenCalled();

      fireEvent(dialog, new Event('cancel', { cancelable: true }));
      await expect(closing).resolves.toBe(false);
    } finally {
      act(() =>
        useIDEStore.setState({
          workspaces: before.workspaces,
          activeWorkspaceId: before.activeWorkspaceId,
        })
      );
    }
  });

  // A clean surface when the caller looked, so nobody revealed it; the check
  // still in flight then leaves an approval to ask about only afterwards.
  it('asks a quit question that arises while it waits, in a hidden pane, and raises the window', async () => {
    const prepare = pending();
    (PrepareGolemDestinationGrants as jest.Mock).mockReturnValueOnce(prepare.promise);
    const { container } = render(
      <div>
        <GolemConfigWorkspace onClose={() => {}} />
      </div>
    );
    await screen.findByTestId('provider-row-hosted');
    await openSharedConfiguration();
    pressKeepingFocus(screen.getByRole('button', { name: 'Check destinations…' }));
    (container.firstElementChild as HTMLElement).style.display = 'none';
    // The user has since picked another editor tab.
    act(() => useGolemStore.setState({ configTabOpen: true, configTabFocused: false }));
    jest.mocked(WindowRaise).mockClear();
    expect(hasUnsavedConfigWork()).toBe(false);

    const closing = confirmConfigClose('quit');
    await act(async () =>
      prepare.settle({ status: 'consent_required', challenge: grantChallenge() })
    );
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toBeVisible();
    expect(WindowRaise).toHaveBeenCalledTimes(1);
    // The late question is shown over the tab the user chose; it does not
    // take the selection back.
    expect(useGolemStore.getState().configTabFocused).toBe(false);

    fireEvent(dialog, new Event('cancel', { cancelable: true }));
    await expect(closing).resolves.toBe(false);
  });

  // StrictMode replays mount effects; the replay must not record the dialog's
  // own button as the control to return focus to.
  it('returns focus to the invoker under StrictMode', async () => {
    render(
      <StrictMode>
        <GolemConfigWorkspace onClose={() => {}} />
      </StrictMode>
    );
    await screen.findByTestId('provider-row-hosted');
    await openSharedConfiguration();
    await stageKey();
    const refresh = screen.getByRole('button', { name: 'Refresh' });
    refresh.focus();

    const pending = confirmConfigClose('quit');
    const dialog = await screen.findByRole('alertdialog');
    fireEvent(dialog, new Event('cancel', { cancelable: true }));
    await expect(pending).resolves.toBe(false);
    expect(refresh).toHaveFocus();
  });

  it('closes the modal before restoring focus and falls back to the heading when the invoker was hidden', async () => {
    await mountWorkspace();
    await stageKey();

    // First: a visible invoker cannot receive focus in real WebKit while the
    // native modal <dialog> is still open (inert background).
    const refresh = screen.getByRole('button', { name: 'Refresh' });
    refresh.focus();
    const pendingVisible = confirmConfigClose('quit');
    const firstDialog = (await screen.findByRole('alertdialog')) as HTMLDialogElement;
    let dialogOpenDuringFocus: boolean | undefined;
    const origFocus = refresh.focus.bind(refresh);
    jest.spyOn(refresh, 'focus').mockImplementation((options) => {
      dialogOpenDuringFocus = firstDialog.open;
      origFocus(options);
    });
    fireEvent(firstDialog, new Event('cancel', { cancelable: true }));
    await expect(pendingVisible).resolves.toBe(false);
    expect(dialogOpenDuringFocus).toBe(false);
    expect(refresh).toHaveFocus();

    // Second: when App's quit guard revealed Golem Configuration over another
    // tab (hiding the previous invoker under display: none), canceling lands
    // focus on the configuration heading instead of stranding it on <body>.
    const hiddenPane = document.createElement('div');
    const hiddenInvoker = document.createElement('button');
    hiddenPane.appendChild(hiddenInvoker);
    document.body.appendChild(hiddenPane);
    try {
      hiddenInvoker.focus();
      hiddenPane.style.display = 'none';
      const pendingHidden = confirmConfigClose('quit');
      const secondDialog = await screen.findByRole('alertdialog');
      fireEvent(secondDialog, new Event('cancel', { cancelable: true }));
      await expect(pendingHidden).resolves.toBe(false);
      expect(screen.getByRole('heading', { name: 'Golem Configuration' })).toHaveFocus();
    } finally {
      hiddenPane.remove();
    }
  });

  it('cancels a pending challenge before it lets the app close', async () => {
    applyReturns({ status: 'consent_required', challenge: challenge() });
    await mountWorkspace();
    await stageKey();
    await clickApply();
    await screen.findByRole('button', { name: 'Cancel approval' });

    const pending = confirmConfigClose('close');
    await userEvent.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', {
        name: 'Discard & close',
      })
    );
    await expect(pending).resolves.toBe(true);
    expect(CancelGolemSettingsApply).toHaveBeenCalledWith('challenge-token-1');
  });

  // Fix round 1, finding 3. A grant-only prompt is the one case `unsaved` is
  // true for a reason that has nothing to do with a staged change or a key —
  // a CLEAN draft with only an open approval. The dialog must describe THAT,
  // not claim staged changes and an API key are being dropped. It still runs
  // the same cancel-then-teardown path (harmless here: nothing is staged, so
  // `settleDraft`/`vault.clear()` have nothing to drop).
  it('shows grant-aware copy and revokes the token when a clean surface closes on an open approval', async () => {
    prepareReturns({ status: 'consent_required', challenge: grantChallenge() });
    await mountWorkspace();
    expect(screen.queryByTestId('golem-config-draft')).not.toBeInTheDocument();
    await approve();
    await screen.findByRole('button', { name: 'Approve 2 destinations' });
    expect(hasUnsavedConfigWork()).toBe(true);

    const pending = confirmConfigClose('close');
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText('Cancel the pending approval?')).toBeVisible();
    expect(
      within(dialog).getByText('The destination approval is cancelled. Nothing staged is dropped.')
    ).toBeVisible();

    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel approval' }));
    await expect(pending).resolves.toBe(true);
    expect(CancelGolemSettingsApply).toHaveBeenCalledWith('grant-token-1');
    expect(screen.queryByTestId('golem-config-draft')).not.toBeInTheDocument();
  });

  it('keeps the surface open when the challenge cannot be cancelled', async () => {
    applyReturns({ status: 'consent_required', challenge: challenge() });
    (CancelGolemSettingsApply as jest.Mock).mockRejectedValue('gone');
    await mountWorkspace();
    await stageKey();
    await clickApply();
    await screen.findByRole('button', { name: 'Cancel approval' });

    const pending = confirmConfigClose('close');
    await userEvent.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', {
        name: 'Discard & close',
      })
    );
    await expect(pending).resolves.toBe(false);
    expect(await screen.findByText(/could not be cancelled/, { selector: 'p' })).toBeVisible();
  });

  it('reports no unsaved work once the surface is gone', async () => {
    const { unmount } = render(<GolemConfigWorkspace onClose={() => {}} />);
    await screen.findByTestId('provider-row-hosted');
    unmount();

    expect(hasUnsavedConfigWork()).toBe(false);
    await expect(confirmConfigClose('quit')).resolves.toBe(true);
  });
});

// ---------------------------------------------------------------------------
// The blank draft's source panel says what Apply will do to the file
// ---------------------------------------------------------------------------

describe('blank draft source panel', () => {
  const openBlankSourcePanel = async () => {
    await startBlankViaMenu();
    await userEvent.click(
      await screen.findByRole('button', { name: 'source → blank configuration' })
    );
  };

  it('says Apply replaces the active configuration when one exists', async () => {
    reload({ ...readyProjection, credentialStore: { backend: 'keychain', state: 'available' } });
    await mountWorkspace();
    await openBlankSourcePanel();

    // #435: a recreated provider with the same name and endpoint still finds its stored key.
    expect(
      screen.getByText(
        'This draft builds a new configuration from nothing. Applying it replaces the active configuration: its providers, routes and the API keys saved in models.json are not kept. A provider with the same name and endpoint can still use a key Keychain holds. The rows below are all pending.'
      )
    ).toBeInTheDocument();
    expect(screen.queryByText(/Applying it creates the file/)).not.toBeInTheDocument();
  });

  it('says a profile drops the keys saved in models.json, not a key the store holds', async () => {
    reload({ ...readyProjection, credentialStore: { backend: 'keychain', state: 'available' } });
    (LoadGolemProfile as jest.Mock).mockResolvedValueOnce(loadedProfile);
    await mountWorkspace();
    await pickSource('local', 'Curated');
    await userEvent.click(await screen.findByRole('button', { name: 'source → curated/local' }));

    expect(
      screen.getByText(
        `This draft comes from profile curated/local at revision ${profileRevision.slice(0, 12)}. Applying it replaces the active configuration, and the API keys saved in models.json are not kept. A provider with the same name and endpoint can still use a key Keychain holds.`
      )
    ).toBeInTheDocument();
  });

  it('names no stored key where no credential store is in use', async () => {
    reload({ ...readyProjection, credentialStore: { backend: 'none', state: 'unavailable' } });
    await mountWorkspace();
    await openBlankSourcePanel();

    expect(
      screen.getByText(
        'This draft builds a new configuration from nothing. Applying it replaces the active configuration: its providers, routes and the API keys saved in models.json are not kept. The rows below are all pending.'
      )
    ).toBeInTheDocument();
  });

  it('says Apply creates the file when no configuration exists', async () => {
    reload(missingProjection);
    render(<GolemConfigWorkspace onClose={() => {}} />);
    await screen.findByText(/nothing is written until you Apply/);
    await openBlankSourcePanel();

    expect(screen.getByText(/Applying it creates the file/)).toBeInTheDocument();
    expect(
      screen.queryByText(/Applying it replaces the active configuration/)
    ).not.toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// The masthead names where a missing configuration will be created
// ---------------------------------------------------------------------------

describe('masthead source origin while Missing', () => {
  it('names an environment target that does not exist yet', async () => {
    // $GO_LLM_CONFIG names a file that is not there: the backend still reports
    // the env origin, because Create will write to that target.
    reload({ ...missingProjection, sourceOrigin: 'env' });
    render(<GolemConfigWorkspace onClose={() => {}} />);
    const masthead = await screen.findByTestId('golem-config-masthead');
    await screen.findByText(/nothing is written until you Apply/);

    expect(within(masthead).getByText('Environment override')).toBeInTheDocument();
  });

  it('adds no origin when discovery found nothing', async () => {
    reload(missingProjection);
    render(<GolemConfigWorkspace onClose={() => {}} />);
    const masthead = await screen.findByTestId('golem-config-masthead');
    await screen.findByText(/nothing is written until you Apply/);

    expect(within(masthead).queryByText('No configuration found')).not.toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// Bootstrap (state = missing)
// ---------------------------------------------------------------------------

describe('bootstrap through the Source picker', () => {
  beforeEach(() => {
    reload(missingProjection);
    (LoadGolemProfile as jest.Mock).mockResolvedValue(loadedProfile);
  });

  // The `no profile picker` clause this test used to carry is gone on purpose:
  // Slice C ships the masthead source select, so asserting its absence would
  // now be a lie. Task 8 (ruling 4) then replaced the two empty cards with a
  // dedicated bootstrap empty state, so the Start actions this test drives
  // now live there instead of the picker's own START FROM group. What the
  // test still pins is the §4.8 rule that holds regardless of surface — Save
  // refuses without a Ready applied configuration, while a Start action
  // bootstraps one. (The select's own Missing-state shape is pinned by
  // GolemConfigProfiles.test.tsx.)
  it('offers both starting points and refuses Save while Missing', async () => {
    render(<GolemConfigWorkspace onClose={() => {}} />);
    const masthead = screen.getByTestId('golem-config-masthead');
    const empty = await screen.findByRole('region', { name: 'No applied configuration' });
    expect(within(empty).getByRole('button', { name: 'Start blank' })).toBeEnabled();
    expect(within(empty).getByRole('button', { name: 'Start from curated local' })).toBeEnabled();

    const save = within(masthead).getByRole('button', { name: 'Save as profile…' });
    expect(save).toBeDisabled();
    expect(save).toHaveAttribute('title', 'Nothing to save until a configuration is applied.');

    await userEvent.click(within(empty).getByRole('button', { name: 'Start from curated local' }));
    await waitFor(() => expect(LoadGolemProfile).toHaveBeenCalledWith('curated/local'));
    expect(await screen.findByRole('table', { name: 'Providers' })).toBeInTheDocument();

    expect(within(masthead).getByRole('button', { name: 'Save as profile…' })).toBeDisabled();
    expect(within(masthead).getByRole('button', { name: 'Save as profile…' })).toHaveAttribute(
      'title',
      'Nothing to save until a configuration is applied.'
    );
  });

  it('loads the curated profile as the draft source and paints its rows as pending', async () => {
    render(<GolemConfigWorkspace onClose={() => {}} />);
    await screen.findByText(/nothing is written until you Apply/);
    await startCuratedViaMenu();
    await waitFor(() => expect(LoadGolemProfile).toHaveBeenCalledWith('curated/local'));

    expect(await screen.findByTestId('provider-row-hosted')).toBeInTheDocument();
    expect(within(screen.getByTestId('route-row-chat')).getByText('Modified')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'source → curated/local' })).toBeInTheDocument();
  });

  it('locks source choices and Refresh while a profile load is pending', async () => {
    let settleProfile!: (value: unknown) => void;
    (LoadGolemProfile as jest.Mock).mockImplementationOnce(
      () =>
        new Promise((resolveProfile) => {
          settleProfile = resolveProfile;
        })
    );
    render(<GolemConfigWorkspace onClose={() => {}} />);
    await screen.findByText(/nothing is written until you Apply/);
    await startCuratedViaMenu();

    // The picker closed behind the choice, and the pending load locks the
    // whole surface — so nothing can be reopened at all, which subsumes the
    // two former CTAs' own disabled attributes.
    expect(screen.getByRole('button', { name: 'Save as profile…' })).toBeDisabled();
    expect(sourceTrigger()).toBeDisabled();
    // Busy, so aria-disabled rather than disabled: a focused button keeps focus (#550).
    expect(screen.getByRole('button', { name: 'Refresh' })).toHaveAttribute(
      'aria-disabled',
      'true'
    );

    settleProfile(loadedProfile);
    expect(await screen.findByRole('button', { name: 'source → curated/local' })).toBeVisible();
  });

  it('does not let an older profile response overwrite a later blank source', async () => {
    let settleProfile!: (value: unknown) => void;
    (LoadGolemProfile as jest.Mock).mockImplementationOnce(
      () =>
        new Promise((resolveProfile) => {
          settleProfile = resolveProfile;
        })
    );
    render(<GolemConfigWorkspace onClose={() => {}} />);
    await screen.findByText(/nothing is written until you Apply/);
    await userEvent.click(sourceTrigger());
    const profile = await screen.findByRole('option', { name: /Curated local/ });
    const blank = screen.getByRole('option', { name: /Blank draft/ });

    // Both handlers run against the SAME render — the picker's own close and
    // the source lock both land only on the next one — so this is exactly the
    // double-dispatch the two fixed CTAs could produce.
    act(() => {
      fireEvent.click(profile);
      fireEvent.click(blank);
    });
    expect(
      await screen.findByRole('button', { name: 'source → blank configuration' })
    ).toBeVisible();

    await act(async () => {
      settleProfile(loadedProfile);
      await Promise.resolve();
    });
    expect(screen.getByRole('button', { name: 'source → blank configuration' })).toBeVisible();
    expect(
      screen.queryByRole('button', { name: 'source → curated/local' })
    ).not.toBeInTheDocument();
  });

  // §4.8 freezes the Save-as-profile BUTTON while a consent challenge holds
  // the visible request — Save has no business reaching a request it never
  // wrote. The picker keeps the narrower source lock, because a source switch
  // is a §4.6a cancel-then-transition path, so that is where "reachable
  // during consent" is now proved.
  it('keeps a source switch reachable during consent and locks it during cancellation', async () => {
    let settleCancel!: (value: unknown) => void;
    (CreateGolemSettings as jest.Mock).mockResolvedValueOnce({
      status: 'consent_required',
      challenge: challenge(),
    });
    (CancelGolemSettingsApply as jest.Mock).mockImplementationOnce(
      () =>
        new Promise((resolveCancel) => {
          settleCancel = resolveCancel;
        })
    );
    render(<GolemConfigWorkspace onClose={() => {}} />);
    await screen.findByText(/nothing is written until you Apply/);
    await startCuratedViaMenu();
    await screen.findByRole('button', { name: 'source → curated/local' });
    await clickApply();
    await screen.findByRole('button', { name: 'Confirm destination' });

    expect(screen.getByRole('button', { name: 'Save as profile…' })).toBeDisabled();
    expect(sourceTrigger()).toBeEnabled();

    // This bootstrap never reaches Ready, so the applied entry reads "No
    // applied configuration" rather than "Applied" — match either.
    await pickSource(/applied/i);
    await userEvent.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', {
        name: 'Discard & switch',
      })
    );
    await waitFor(() => expect(CancelGolemSettingsApply).toHaveBeenCalledTimes(1));

    expect(sourceTrigger()).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Save as profile…' })).toBeDisabled();
    // Busy, so aria-disabled rather than disabled: a focused button keeps focus (#550).
    for (const name of ['Confirm destination', 'Cancel approval']) {
      expect(screen.getByRole('button', { name })).toHaveAttribute('aria-disabled', 'true');
    }

    settleCancel({ status: 'cancelled' });
    await waitFor(() => expect(screen.queryByTestId('golem-config-draft')).not.toBeInTheDocument());
    expect(sourceValue()).toBe('applied');
  });

  // The one test in this describe that starts from a LOADED document. The
  // switch that cancels the consent has to come through the picker (Save is
  // frozen while a challenge stands), and the picker only lists profiles
  // when the document is Ready — while Missing it shows the applied-absent
  // state alone (§4.8). The profile source itself is still adopted through
  // the picker's START FROM group, so the bootstrap path is the one under
  // test either way.
  it('clears cancelled consent before a replacement profile load can fail', async () => {
    reload(readyProjection);
    let rejectProfile!: (reason: unknown) => void;
    (LoadGolemProfile as jest.Mock)
      .mockResolvedValueOnce(loadedProfile)
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectProfile = reject;
          })
      )
      .mockResolvedValueOnce(loadedProfile);
    applyReturns({ status: 'consent_required', challenge: challenge() });
    await mountWorkspace();
    await startCuratedViaMenu();
    await screen.findByRole('button', { name: 'source → curated/local' });
    await stageKey();
    await clickApply();
    await screen.findByRole('button', { name: 'Confirm destination' });

    await pickSource(/mine/, 'Yours');
    await userEvent.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', {
        name: 'Discard & switch',
      })
    );
    await waitFor(() => expect(LoadGolemProfile).toHaveBeenCalledTimes(2));

    expect(screen.queryByRole('button', { name: 'Confirm destination' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Cancel approval' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();

    await act(async () => {
      rejectProfile('Profile source is unavailable.');
      await Promise.resolve();
    });
    expect(await screen.findByText('Profile source is unavailable.')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Confirm destination' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Cancel approval' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();

    // §4.8: the failed load above restored the PRIOR source — still
    // curated/local — with its clean preview. A profile source is inherently
    // unsaved (draftChangeCount counts a non-applied source as one change), so
    // the guard intercepts this next switch too, and the third load resolves
    // onto curated/local again.
    await pickSource(/mine/, 'Yours');
    await userEvent.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', {
        name: 'Discard & switch',
      })
    );
    await screen.findByRole('button', { name: 'source → curated/local' });
    applyReturns({ status: 'busy' });
    await clickApply();
    await screen.findByRole('button', { name: 'Retry' });
    expect(lastApply().keys).toEqual({});
  });

  // The curated bootstrap end to end. The loaded, scrubbed profile document IS
  // the change, so zero staged mutations is a complete write — no gate, no
  // "stage something first".
  it('applies a curated profile with no staged changes and records its provenance', async () => {
    (CreateGolemSettings as jest.Mock).mockResolvedValue({
      status: 'applied',
      projection: { ...readyProjection, revision: movedRevision },
    });
    render(<GolemConfigWorkspace onClose={() => {}} />);
    await screen.findByText(/nothing is written until you Apply/);
    await startCuratedViaMenu();
    await screen.findByRole('button', { name: 'source → curated/local' });

    expect(screen.getByText('1 staged change')).toBeInTheDocument();
    const applyButton = screen.getByRole('button', { name: 'Apply' });
    expect(applyButton).toBeEnabled();
    expect(screen.queryByText(/Stage at least one change/)).not.toBeInTheDocument();

    await userEvent.click(applyButton);
    await waitFor(() => expect(CreateGolemSettings).toHaveBeenCalledTimes(1));
    expect((CreateGolemSettings as jest.Mock).mock.calls[0][0]).toEqual({
      source: {
        kind: 'profile',
        profileId: 'curated/local',
        sourceRevision: profileRevision,
      },
      changes: [],
      keys: {},
    });

    expect(await screen.findByText('Configuration applied.', { selector: 'p' })).toBeVisible();
    expect(JSON.parse(window.localStorage.getItem(ACTIVE_PROFILE_KEY) ?? 'null')).toEqual({
      version: 1,
      profileId: 'curated/local',
      appliedRevision: movedRevision,
    });
  });

  // A staged provider-add has no applied row underneath it, so its own strip is
  // the whole handle: reopen it, correct it, or take it back.
  it('reopens a staged provider-add on its staged values and re-stages a correction', async () => {
    render(<GolemConfigWorkspace onClose={() => {}} />);
    await screen.findByText(/nothing is written until you Apply/);
    await startBlankViaMenu();

    await userEvent.click(await screen.findByRole('button', { name: 'Add provider' }));
    await userEvent.type(screen.getByLabelText('Provider name'), 'local');
    await userEvent.type(screen.getByLabelText('Endpoint'), 'http://127.0.0.1:11434/v1');
    await stage();

    const row = screen.getByTestId('provider-row-local');
    expect(within(row).getByText('http://127.0.0.1:11434/v1')).toBeInTheDocument();
    expect(within(row).getByText('Modified')).toBeInTheDocument();

    // Reopening seeds from the staged change. The name is that change's stable
    // identity, so it is fixed here exactly as it is on an applied row: editing
    // it in place would create a SECOND provider while the first stayed staged.
    await userEvent.click(within(row).getByRole('button', { name: 'Edit provider local' }));
    expect(screen.getByRole('group', { name: 'Staged provider local' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Provider name')).not.toBeInTheDocument();
    expect(screen.getByText(/unstage this provider and add it again/)).toBeVisible();
    const endpoint = screen.getByLabelText('Endpoint');
    expect(endpoint).toHaveValue('http://127.0.0.1:11434/v1');

    await userEvent.clear(endpoint);
    await userEvent.type(endpoint, 'http://127.0.0.1:9292/v1');
    await stage();

    // Still ONE change on the provider identity, carrying the correction, and
    // exactly one strip — no fork into a second provider.
    expect(screen.getByText('2 staged changes')).toBeInTheDocument();
    expect(
      within(screen.getByTestId('provider-row-local')).getByText('http://127.0.0.1:9292/v1')
    ).toBeInTheDocument();
    expect(
      within(screen.getByRole('table', { name: 'Providers' }))
        .getAllByRole('row')
        .slice(1)
    ).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: /· new provider$/ })).toHaveLength(1);
  });

  it('unstages a provider-add from its own strip', async () => {
    render(<GolemConfigWorkspace onClose={() => {}} />);
    await screen.findByText(/nothing is written until you Apply/);
    await startBlankViaMenu();

    await userEvent.click(await screen.findByRole('button', { name: 'Add provider' }));
    await userEvent.type(screen.getByLabelText('Provider name'), 'local');
    await userEvent.type(screen.getByLabelText('Endpoint'), 'http://127.0.0.1:11434/v1');
    await userEvent.type(screen.getByLabelText('New API key'), KEY);
    await stage();
    expect(screen.getByRole('button', { name: 'local · API key' })).toBeInTheDocument();

    await userEvent.click(
      within(screen.getByTestId('provider-row-local')).getByRole('button', {
        name: 'Unstage provider local',
      })
    );

    // The provider AND the key operation it carried are both gone — no full
    // Discard required.
    expect(screen.queryByTestId('provider-row-local')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'local · new provider' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'local · API key' })).not.toBeInTheDocument();
    expect(screen.getByText('1 staged change')).toBeInTheDocument(); // the source
  });

  // Same one-shot rule as a draft reset, different trigger: a source switch
  // remounts the cards too, so a standing chip request must not ride along.
  it('does not replay a chip click across a bootstrap source switch', async () => {
    render(<GolemConfigWorkspace onClose={() => {}} />);
    await screen.findByText(/nothing is written until you Apply/);
    await startBlankViaMenu();
    await userEvent.click(await screen.findByRole('button', { name: 'Add provider' }));
    await userEvent.type(screen.getByLabelText('Provider name'), 'local');
    await userEvent.type(screen.getByLabelText('Endpoint'), 'http://127.0.0.1:11434/v1');
    // Staging hands the add to its own strip and closes the blank form.
    await stage();

    // The chip lands on that strip, which reopens on the STAGED values.
    await userEvent.click(screen.getByRole('button', { name: 'local · new provider' }));
    expect(screen.getByRole('group', { name: 'Staged provider local' })).toBeInTheDocument();

    await startCuratedViaMenu();
    await userEvent.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', {
        name: 'Discard & switch',
      })
    );

    await screen.findByRole('button', { name: 'source → curated/local' });
    expect(screen.queryByRole('group', { name: 'Staged provider local' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Endpoint')).not.toBeInTheDocument();
  });

  it('creates from a blank builder once the bootstrap inputs are complete', async () => {
    (CreateGolemSettings as jest.Mock).mockResolvedValue({ status: 'busy' });
    render(<GolemConfigWorkspace onClose={() => {}} />);
    await screen.findByText(/nothing is written until you Apply/);
    await startBlankViaMenu();
    expect(
      await screen.findByRole('button', { name: 'source → blank configuration' })
    ).toBeVisible();
    expect(screen.getByRole('button', { name: 'Apply' })).toBeDisabled();
    expect(screen.getByText(/needs one provider and an agent route/)).toBeVisible();

    await userEvent.click(screen.getByRole('button', { name: 'Add provider' }));
    await userEvent.type(screen.getByLabelText('Provider name'), 'local');
    await userEvent.type(screen.getByLabelText('Endpoint'), 'http://127.0.0.1:11434/v1');
    await stage(); // the add form closes; the staged provider now has a strip

    await openRoute('agent', 'Assign');
    await userEvent.selectOptions(screen.getByLabelText('Provider'), 'local');
    // No model exists on a brand-new provider: the declare card is the path.
    await declareModel('qwen3');
    await userEvent.selectOptions(screen.getByLabelText('Type'), 'dense');
    // #284: Done on success closes the route editor itself now.
    await stage();

    await clickApply();
    await waitFor(() => expect(CreateGolemSettings).toHaveBeenCalledTimes(1));
    const request = (CreateGolemSettings as jest.Mock).mock.calls[0][0];
    expect(request.targetRevision).toBeUndefined();
    expect(request.source).toEqual({ kind: 'blank' });
    expect(ApplyGolemSettings).not.toHaveBeenCalled();
  });

  // [A6] regression: `reviewConflict()`'s 'target' branch reloads unconditionally
  // (no unsaved guard — it calls `load(true)` directly) and keeps every retained
  // change for review, so it is the one organic way to land the bootstrap empty
  // state on top of a still-dirty draft whose source was never touched (`applied`
  // the whole time). Clicking a bootstrap button there must still run the §4.6a
  // dirty-draft guard, and answering "Keep editing" must leave focus exactly
  // where it was — the guard refused the start, so `bootstrapFrom` must not
  // move focus to the Source trigger.
  it('does not move focus off a bootstrap button when the dirty-draft guard is Kept', async () => {
    reload(readyProjection);
    applyReturns({ status: 'conflict', conflict: 'target', consentOutcome: 'unchanged' });
    await mountWorkspace();
    await stageEndpoint();
    await clickApply();
    await screen.findByRole('button', { name: 'Reload & review draft' });

    reload(missingProjection);
    await userEvent.click(screen.getByRole('button', { name: 'Reload & review draft' }));
    const empty = await screen.findByRole('region', { name: 'No applied configuration' });
    const startBlankButton = within(empty).getByRole('button', { name: 'Start blank' });

    await userEvent.click(startBlankButton);
    await userEvent.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Keep editing' })
    );

    expect(startBlankButton).toHaveFocus();
    expect(screen.getByRole('region', { name: 'No applied configuration' })).toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// Wave 4c: a card the picker offers can no longer be refused by a sibling floor.
// ---------------------------------------------------------------------------

describe('route picker floors (wave 4c)', () => {
  const agentModel = model({
    role: 'agent-role',
    modelName: 'gpt-5',
    effectiveCapabilities: ['chat', 'stream', 'tool_call'],
    capabilityFacts: listedFacts(['chat', 'stream', 'tool_call']),
    exposedCapabilities: ['chat', 'stream', 'tool_call'],
    routedUseCases: ['agent'],
    fallbacks: ['reason-role'],
    hasThinkTags: false,
  });
  // agent falls back to reason-role, so the backend lists it among deepseek's routed use cases.
  const deep = model({
    role: 'reason-role',
    modelName: 'deepseek',
    routedUseCases: ['agent', 'reasoning'],
    hasThinkTags: false,
  });
  // The projection parser requires routes sorted by use case and models by role
  // (types/golem.ts parseSettingsProjection): an unsorted fixture never mounts.
  const projection = {
    ...readyProjection,
    routes: [
      { useCase: 'agent', role: 'agent-role' },
      { useCase: 'chat', role: 'chat-role' },
      { useCase: 'reasoning', role: 'reason-role' },
    ],
    models: [agentModel, model(), deep],
  };
  const grid = () => within(screen.getByRole('listbox', { name: /Models/ }));
  const cardNamed = (name: string) => {
    const card = grid()
      .getAllByRole('option')
      .find((option) => within(option).queryByText(name) !== null);
    if (card === undefined) throw new Error(`no card named ${name}`);
    return card;
  };

  it('offers the applied model clean, and names the sibling and its chain once a change breaks it', async () => {
    reload(projection);
    await mountWorkspace();
    await openRoute('reasoning');

    // [#311] Keeping deepseek stages nothing, so agent's floor does not govern
    // it: every card is offered and nothing is refused at open. gpt-5-mini is
    // a fork of reasoning alone onto chat-role's selector — agent stays on
    // reason-role — so it is eligible as before.
    expect(screen.getByText('reasoning has no capability requirements')).toBeInTheDocument();
    expect(
      grid()
        .getAllByRole('option')
        .map((card) => within(card).getByText(/gpt|deepseek/).textContent)
    ).toEqual(['gpt-5', 'gpt-5-mini', 'deepseek']);
    expect(screen.queryByText(/does not declare|takes it from/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /cannot serve/ })).not.toBeInTheDocument();

    // Another card, then the applied one again: nothing to stage.
    await pickModel('gpt-5');
    expect(screen.getByTestId('model-detail')).toHaveTextContent('gpt-5');
    await userEvent.click(cardNamed('deepseek'));
    expect(screen.getByTestId('model-detail')).toHaveTextContent('deepseek');
    expect(screen.queryByRole('button', { name: 'Done' })).not.toBeInTheDocument();

    // A real removal: agent needs stream and reaches deepseek through its
    // fallback to reason-role, so the refusal names agent and that chain.
    await userEvent.click(screen.getByLabelText(/^stream/));
    expect(screen.getByText(/takes it from/)).toHaveTextContent(
      'Unticking stream takes it from every route on deepseek: agent (via agent-role → reason-role) needs stream.'
    );
  });
});

// ---------------------------------------------------------------------------
// Wave 4b (firn-ide#315): the sibling row shows the change before Apply, and
// Apply still sends ONE change.
// ---------------------------------------------------------------------------

describe('selector-wide siblings (firn-ide#315)', () => {
  const thinking = (over: Partial<ModelProjection>) =>
    model({
      effectiveCapabilities: ['chat', 'stream', 'thinking'],
      capabilityFacts: listedFacts(['chat', 'stream', 'thinking']),
      exposedCapabilities: ['chat', 'stream', 'thinking'],
      thinkMode: 'auto',
      hasThinkTags: false,
      ...over,
    });

  // [W6] The bar's badge for a row that has NO staged change of its own must
  // still land on that row: the card resolves any known route, staged or not.
  it('lands a same-model badge click on the sibling row, opening its editor', async () => {
    reload({
      ...readyProjection,
      routes: [
        { useCase: 'chat', role: 'chat-role' },
        { useCase: 'summarize', role: 'summarize-role' },
      ],
      models: [
        thinking({ routedUseCases: ['chat'] }),
        thinking({ role: 'summarize-role', routedUseCases: ['summarize'] }),
      ],
    });
    await mountWorkspace();
    await openRoute('chat');
    await userEvent.selectOptions(screen.getByLabelText('Think mode'), 'always');
    // [#350] Another Think mode narrows nothing: nothing to ask.
    expect(screen.queryByLabelText('Apply anyway')).not.toBeInTheDocument();
    await stage();

    const bar = screen.getByTestId('golem-config-draft');
    expect(within(bar).getByText('1 model · 2 routes affected')).toBeInTheDocument();
    const groupEl = within(bar).getByTestId('reach-group-hosted/gpt-5-mini');
    expect(within(groupEl).getAllByRole('button')[0]).toHaveTextContent('Think always');
    expect(screen.queryByRole('group', { name: 'Route summarize' })).not.toBeInTheDocument();

    await userEvent.click(within(groupEl).getByRole('button', { name: /^summarize/ }));
    expect(screen.getByRole('group', { name: 'Route summarize' })).toBeInTheDocument();
    expect(screen.getByTestId('route-row-summarize')).toHaveAttribute('data-flash');
    expect(screen.getByLabelText('Filter models')).toHaveFocus();
  });

  // [W6] Keith's screenshot (#307 defect 1): editing `reasoning` on deepseek-v4-pro
  // and ticking tool_call painted agent, analysis, chat and completion Modified
  // with no evidence on any row, and the bar showed one chip. Every row now says
  // how it is reached, the bar groups the change by the model, and Apply still
  // sends ONE change.
  it('explains every row a capability override reaches, and sends one change', async () => {
    // The projection contract: effective = the declared caps, exposed ⊆ known.
    const declares = (caps: CapabilityName[]) => ({
      effectiveCapabilities: caps,
      capabilityFacts: listedFacts(caps),
      exposedCapabilities: caps,
    });
    reload({
      ...readyProjection,
      routes: [
        { useCase: 'agent', role: 'fast' },
        { useCase: 'analysis', role: 'cloud-pro' },
        { useCase: 'chat', role: 'general' },
        { useCase: 'completion', role: 'coding' },
        { useCase: 'reasoning', role: 'cloud-pro' },
      ],
      // Role order, as the contract requires.
      models: [
        // cloud-pro serves analysis and reasoning directly; agent, chat and
        // completion reach it through their roles' fallback chains (roleUsage is
        // fallback-inclusive). An explicit chat/stream declaration, which the
        // projection folds across the selector: with one role there, exposure
        // equals it (the earlier fixture exposed less than the sole role declared).
        model({
          role: 'cloud-pro',
          modelName: 'deepseek-v4-pro',
          type: 'moe',
          ...declares(['chat', 'stream']),
          routedUseCases: ['agent', 'analysis', 'chat', 'completion', 'reasoning'],
        }),
        model({
          role: 'coding',
          modelName: 'qwen3-coder-next:latest',
          type: 'moe',
          routedUseCases: ['completion'],
        }),
        model({
          role: 'fast',
          modelName: 'qwen3.6:35b-a3b',
          type: 'moe',
          ...declares(['chat', 'stream', 'tool_call']),
          routedUseCases: ['agent'],
        }),
        model({ role: 'general', modelName: 'gemma4:31b', routedUseCases: ['chat'] }),
      ],
    });
    applyReturns({
      status: 'applied',
      projection: { ...readyProjection, revision: movedRevision },
    });
    await mountWorkspace();

    await openRoute('reasoning');
    await userEvent.click(screen.getByRole('checkbox', { name: /^tool_call/ }));
    // Exposure is selector-wide. A private copy could not isolate this change.
    expect(screen.getByRole('button', { name: 'Change…' })).toHaveAttribute(
      'aria-expanded',
      'true'
    );
    expect(screen.getByText(/Exposure applies to every role/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('radio', { name: /Change cloud-pro for/ }));
    // [#350] completion and reasoning have no floor on record, but ticking a
    // capability only widens what they receive: nothing to ask.
    expect(screen.queryByLabelText('Apply anyway')).not.toBeInTheDocument();
    await stage();

    const rowOf = (useCase: string) => screen.getByTestId(`route-row-${useCase}`);
    const sentenceOf = (useCase: string) => within(rowOf(useCase)).getByTestId('reach-sentence');
    expect(rowOf('reasoning')).toHaveAttribute('data-mark', 'edited');
    expect(sentenceOf('reasoning')).toHaveTextContent(
      'You edited this route. The model also serves analysis and is the fallback for agent, chat and completion.'
    );
    expect(rowOf('analysis')).toHaveAttribute('data-mark', 'same-model');
    expect(within(rowOf('analysis')).getByText('Modified')).toHaveTextContent('model changes');
    expect(sentenceOf('analysis')).toHaveTextContent(
      'Same model as reasoning — capabilities belong to the model, so it gets tool_call too.'
    );
    for (const useCase of ['agent', 'chat', 'completion']) {
      expect(rowOf(useCase)).toHaveAttribute('data-mark', 'fallback');
      expect(rowOf(useCase)).not.toHaveAttribute('data-changed');
      expect(within(rowOf(useCase)).getByText('Affected')).toHaveTextContent('fallback changes');
      expect(sentenceOf(useCase)).toHaveTextContent(
        "deepseek-v4-pro is in this route's fallback chain — it will now have tool_call."
      );
    }
    // Nothing else is touched: embedding and planning stay bare offers.
    expect(rowOf('embedding')).not.toHaveAttribute('data-mark');

    const bar = screen.getByTestId('golem-config-draft');
    expect(within(bar).getByText('1 staged change')).toBeInTheDocument();
    expect(within(bar).getByText('1 model · 5 routes affected')).toBeInTheDocument();
    const group = within(bar).getByTestId('reach-group-hosted/deepseek-v4-pro');
    expect(within(group).getAllByRole('button')[0]).toHaveTextContent('capabilities + tool_call');
    expect(
      within(group)
        .getAllByRole('button')
        .slice(1)
        .map((badge) => badge.textContent)
    ).toEqual([
      'reasoning edited',
      'analysis same model',
      'agent fallback',
      'chat fallback',
      'completion fallback',
    ]);

    await clickApply();
    await waitFor(() => expect(ApplyGolemSettings).toHaveBeenCalledTimes(1));
    expect(lastApply().changes).toEqual([
      expect.objectContaining({
        kind: 'route',
        useCase: 'reasoning',
        changeRole: 'cloud-pro',
        exposedCaps: ['chat', 'stream', 'tool_call'],
      }),
    ]);
  });

  it('paints a think change on the sibling row before Apply, and sends one change', async () => {
    reload({
      ...readyProjection,
      routes: [
        { useCase: 'chat', role: 'chat-role' },
        { useCase: 'summarize', role: 'summarize-role' },
      ],
      models: [
        thinking({ routedUseCases: ['chat'] }),
        thinking({ role: 'summarize-role', routedUseCases: ['summarize'] }),
      ],
    });
    applyReturns({
      status: 'applied',
      projection: { ...readyProjection, revision: movedRevision },
    });
    await mountWorkspace();

    await openRoute('chat');
    await userEvent.selectOptions(screen.getByLabelText('Think mode'), 'always');
    // summarize has no floor on record, but [#350] another Think mode
    // narrows nothing: the selector-wide change asks nothing.
    expect(screen.queryByLabelText('Apply anyway')).not.toBeInTheDocument();
    await stage();

    const sibling = screen.getByTestId('route-row-summarize');
    expect(sibling).toHaveAttribute('data-changed', 'true');
    expect(within(sibling).getByText('always')).toBeInTheDocument();
    expect(within(sibling).getByText(/^was$/i).parentElement).toHaveTextContent('was auto');
    expect(
      within(screen.getByTestId('route-row-chat')).getByTestId('reach-sentence')
    ).toHaveTextContent('You edited this route. The model also serves summarize.');
    // One change, one chip: the sibling is reached by the selector, not staged twice.
    const bar = screen.getByTestId('golem-config-draft');
    expect(within(bar).getByText('1 staged change')).toBeInTheDocument();

    await clickApply();
    await waitFor(() => expect(ApplyGolemSettings).toHaveBeenCalledTimes(1));
    expect(lastApply().changes).toEqual([
      expect.objectContaining({ kind: 'route', useCase: 'chat', thinkMode: 'always' }),
    ]);
  });
});

// ---------------------------------------------------------------------------
// Busy buttons keep keyboard focus (#550)
//
// WebKit moves keyboard focus to <body> when the focused button becomes
// disabled and does not give it back. The packaged app recorded Refresh, Check
// destinations, the approval prompt's Cancel and Apply each leaving focus on
// nothing the moment they were pressed. jsdom does not model that blur, so
// these pin the cause: the pressed button stays enabled and focused,
// aria-disabled while its operation runs, and a second press does nothing.
// Where the result makes the button impossible (an approval is open) or
// removes it (the prompt closes), focus moves to where the decision now is.
// ---------------------------------------------------------------------------

function pending<T = unknown>() {
  let settle!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    settle = resolvePromise;
  });
  return { promise, settle };
}

/** Focus and press, the way a keyboard user does: the button must keep it. */
function pressKeepingFocus(button: HTMLElement): void {
  button.focus();
  fireEvent.click(button);
  expect(button).toBeEnabled();
  expect(button).toHaveAttribute('aria-disabled', 'true');
  expect(button).toHaveFocus();
  fireEvent.click(button);
}

describe('busy buttons keep keyboard focus (#550)', () => {
  it('keeps Refresh focusable while it reloads, and ignores a second press', async () => {
    await mountWorkspace();
    const reloadCall = pending();
    (ReloadGolemSettings as jest.Mock).mockReturnValueOnce(reloadCall.promise);
    const refresh = screen.getByRole('button', { name: 'Refresh' });

    pressKeepingFocus(refresh);
    expect(ReloadGolemSettings).toHaveBeenCalledTimes(2); // the mount, then one Refresh

    await act(async () => reloadCall.settle({ busy: false, projection: readyProjection }));
    expect(refresh).toHaveAttribute('aria-disabled', 'false');
    expect(refresh).toHaveFocus();
  });

  it('keeps Check destinations focusable while it asks, then focuses the prompt it opened', async () => {
    const prepare = pending();
    (PrepareGolemDestinationGrants as jest.Mock).mockReturnValueOnce(prepare.promise);
    await mountWorkspace();
    const action = screen.getByRole('button', { name: 'Check destinations…' });

    pressKeepingFocus(action);
    expect(PrepareGolemDestinationGrants).toHaveBeenCalledTimes(1);

    await act(async () =>
      prepare.settle({ status: 'consent_required', challenge: grantChallenge() })
    );
    // An open approval makes the action impossible, so it is natively disabled
    // again; focus goes to the prompt that now holds the decision.
    expect(action).toBeDisabled();
    expect(screen.getByRole('heading', { name: 'Approve destinations' })).toHaveFocus();
  });

  it('keeps the prompt Cancel focusable while it cancels, then returns focus to Check destinations', async () => {
    prepareReturns({ status: 'consent_required', challenge: grantChallenge() });
    const cancelCall = pending();
    (CancelGolemSettingsApply as jest.Mock).mockReturnValueOnce(cancelCall.promise);
    await mountWorkspace();
    await approve();

    pressKeepingFocus(await screen.findByRole('button', { name: 'Cancel' }));
    expect(CancelGolemSettingsApply).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Approve 2 destinations' })).toHaveAttribute(
      'aria-disabled',
      'true'
    );

    await act(async () => cancelCall.settle({ status: 'cancelled' }));
    expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Check destinations…' })).toHaveFocus();
  });

  it('keeps Approve focusable while it records, then returns focus to Check destinations', async () => {
    prepareReturns({ status: 'consent_required', challenge: grantChallenge() });
    const confirmCall = pending();
    (ConfirmGolemDestinationGrants as jest.Mock).mockReturnValueOnce(confirmCall.promise);
    await mountWorkspace();
    await approve();

    pressKeepingFocus(await screen.findByRole('button', { name: 'Approve 2 destinations' }));
    expect(ConfirmGolemDestinationGrants).toHaveBeenCalledTimes(1);

    await act(async () => confirmCall.settle({ status: 'granted' }));
    expect(screen.getByRole('button', { name: 'Check destinations…' })).toHaveFocus();
  });

  // A Source switch that cancels an open approval hands focus to Source once
  // the profile lands. WebKit blurs Source while the cancellation and the load
  // disable it, so the prompt closing must not claim that empty focus for
  // Check destinations: the Source handoff only fires while nothing holds
  // focus. Giving focus back to the opener is for a prompt closed from its own
  // Cancel or Approve.
  it('leaves focus to the Source handoff when a source switch cancels the approval', async () => {
    prepareReturns({ status: 'consent_required', challenge: grantChallenge() });
    const cancelCall = pending();
    (CancelGolemSettingsApply as jest.Mock).mockReturnValueOnce(cancelCall.promise);
    (LoadGolemProfile as jest.Mock).mockResolvedValueOnce(loadedProfile);
    await mountWorkspace();
    await approve();
    await screen.findByRole('button', { name: 'Approve 2 destinations' });

    await pickSource(/mine/, 'Yours');
    await userEvent.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', {
        name: 'Cancel approval',
      })
    );
    await waitFor(() => expect(CancelGolemSettingsApply).toHaveBeenCalledTimes(1));
    // WebKit's blur of the Source trigger the cancellation disabled. jsdom keeps
    // focus on a disabled control and will not blur it, so focus leaves through
    // a stand-in that is then removed.
    expect(sourceTrigger()).toHaveFocus();
    act(() => {
      const standIn = document.body.appendChild(document.createElement('button'));
      standIn.focus();
      standIn.remove();
    });
    expect(document.activeElement).toBe(document.body);

    await act(async () => cancelCall.settle({ status: 'cancelled' }));
    await waitFor(() => expect(LoadGolemProfile).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(sourceTrigger()).toHaveFocus());
    expect(screen.getByRole('button', { name: 'Check destinations…' })).not.toHaveFocus();
  });

  it('keeps Apply focusable while it writes, focuses the approval it returns, and gets focus back on Cancel approval', async () => {
    const write = pending();
    (ApplyGolemSettings as jest.Mock).mockReturnValueOnce(write.promise);
    await mountWorkspace();
    await stageEndpoint();
    const applyButton = screen.getByRole('button', { name: 'Apply' });

    pressKeepingFocus(applyButton);
    expect(ApplyGolemSettings).toHaveBeenCalledTimes(1);

    await act(async () => write.settle({ status: 'consent_required', challenge: challenge() }));
    expect(applyButton).toBeDisabled();
    expect(screen.getByRole('heading', { name: 'Approve before writing' })).toHaveFocus();

    await userEvent.click(screen.getByRole('button', { name: 'Cancel approval' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Apply' })).toHaveFocus());
  });

  it('Retry calls RetryGolemCredentials and renders the returned projection without discarding a dirty draft', async () => {
    const lockedProjection = {
      ...readyProjection,
      credentialStore: { backend: 'keychain' as const, state: 'locked' as const },
      providers: [
        hosted({
          credentialState: 'store_locked',
          credentialSource: 'none',
          keyMigratable: false,
        }),
      ],
    };
    const unlockedProjection = {
      ...readyProjection,
      credentialStore: { backend: 'keychain' as const, state: 'available' as const },
      providers: [
        hosted({
          credentialState: 'available',
          credentialSource: 'store',
          keyMigratable: false,
        }),
      ],
    };
    (ReloadGolemSettings as jest.Mock).mockResolvedValueOnce({
      busy: false,
      projection: lockedProjection,
    });
    (RetryGolemCredentials as jest.Mock).mockResolvedValueOnce(unlockedProjection);

    render(<GolemConfigWorkspace onClose={() => {}} />);
    await screen.findByText('Keychain locked');

    // A format edit keeps this endpoint's Retry available while the draft is dirty.
    await openProvider();
    await userEvent.selectOptions(screen.getByLabelText('API format'), 'ollama');
    await stage();
    expect(screen.getByRole('button', { name: 'Apply' })).toBeEnabled();

    await userEvent.click(
      screen.getByRole('button', { name: 'Retry stored key for provider hosted' })
    );
    await waitFor(() => expect(RetryGolemCredentials).toHaveBeenCalledTimes(1));
    await screen.findByText('Keychain');
    // Dirty draft survived Retry.
    expect(screen.getByRole('button', { name: 'Apply' })).toBeEnabled();
  });

  it('Apply sends keyDestination "store" for a literal and omits it for a ${K}-only request', async () => {
    const keychainProjection = {
      ...readyProjection,
      credentialStore: { backend: 'keychain', state: 'available' },
    };
    reload(keychainProjection);
    applyReturns({
      status: 'applied',
      projection: { ...keychainProjection, revision: movedRevision },
    });
    await mountWorkspace();

    // 1. Literal key sends keyDestination: 'store'.
    await stageKey();
    await clickApply();
    await waitFor(() => expect(ApplyGolemSettings).toHaveBeenCalledTimes(1));
    expect(lastApply()).toEqual({
      targetRevision: testRevision,
      source: { kind: 'applied' },
      changes: [{ kind: 'provider-key-set', name: 'hosted' }],
      keys: { hosted: KEY },
      keyDestination: 'store',
    });

    // 2. ${K}-only request omits keyDestination.
    await openProvider('hosted');
    const keyInput = screen.getByLabelText('New API key');
    await userEvent.click(keyInput);
    await userEvent.paste('${OPENAI_API_KEY}');
    await stage();
    await clickApply();
    await waitFor(() => expect(ApplyGolemSettings).toHaveBeenCalledTimes(2));
    expect(lastApply()).toEqual({
      targetRevision: movedRevision,
      source: { kind: 'applied' },
      changes: [{ kind: 'provider-key-set', name: 'hosted' }],
      keys: { hosted: '${OPENAI_API_KEY}' },
    });
  });

  it('keeps staged key after credential_store_failed and renders all credentialOutcome notices including capitalized fallback', async () => {
    // credential_store_failed with unchanged keeps staged key in vault & draft.
    reload({
      ...readyProjection,
      credentialStore: { backend: 'keychain', state: 'available' },
    });
    applyReturns({
      status: 'diagnostics',
      consentOutcome: 'unchanged',
      credentialOutcome: 'unchanged',
      diagnostics: [
        {
          code: 'credential_store_failed',
          subjectKind: 'provider',
          subjectName: 'hosted',
          blocking: true,
        },
      ],
    });
    await mountWorkspace();
    await stageKey();
    await clickApply();
    expect(
      await screen.findByText(
        'Keychain did not make the change, and models.json was not changed; try Apply again.',
        { selector: 'p' }
      )
    ).toBeVisible();
    // Staged key is retained -> Apply button stays enabled and resends the same key.
    expect(screen.getByRole('button', { name: 'Apply' })).toBeEnabled();

    // partial notice
    applyReturns({
      status: 'diagnostics',
      consentOutcome: 'unchanged',
      credentialOutcome: 'partial',
      diagnostics: [
        {
          code: 'credential_store_failed',
          subjectKind: 'provider',
          subjectName: 'hosted',
          blocking: true,
        },
      ],
    });
    await clickApply();
    // The second request carries the very key the first one did.
    await waitFor(() => expect(ApplyGolemSettings).toHaveBeenCalledTimes(2));
    expect(lastApply()).toMatchObject({ keys: { hosted: KEY }, keyDestination: 'store' });
    // The store operations may have been saves or deletes: the copy names neither.
    expect(
      await screen.findByText(
        'Keychain made some of the key changes before it stopped; models.json was not changed. Apply again to finish.',
        { selector: 'p' }
      )
    ).toBeVisible();

    // applied-with-failed-save notice (conflict)
    applyReturns({
      status: 'conflict',
      conflict: 'target',
      consentOutcome: 'unchanged',
      credentialOutcome: 'applied',
    });
    await clickApply();
    expect(
      await screen.findByText(
        'Keychain finished the key changes, but models.json was not changed.',
        {
          selector: 'p',
        }
      )
    ).toBeVisible();
  });

  it('capitalizes fallback store name in uncertain notice and repaints the store after key_destination_changed', async () => {
    // Fallback backend (no credentialStore -> "the credential store" -> "The credential store ...")
    reload(readyProjection);
    applyReturns({
      status: 'diagnostics',
      consentOutcome: 'unchanged',
      credentialOutcome: 'uncertain',
      diagnostics: [
        {
          code: 'credential_store_failed',
          subjectKind: 'provider',
          subjectName: 'hosted',
          blocking: true,
        },
      ],
    });
    await mountWorkspace();
    const reloadsBefore = (ReloadGolemSettings as jest.Mock).mock.calls.length;
    await stageKey();
    await clickApply();
    expect(
      await screen.findByText(
        'The credential store may or may not have made the change; models.json was not changed. Apply again to finish.',
        { selector: 'p' }
      )
    ).toBeVisible();

    // key_destination_changed repaints AFTER settle: settle's invalidateLoads()
    // would discard a read started before it, leaving the stale store state.
    // It reads the settings in effect, never a reload that could adopt a newer revision.
    (GetGolemSettings as jest.Mock).mockResolvedValueOnce({
      ...readyProjection,
      credentialStore: { backend: 'keychain', state: 'unavailable' },
    });
    applyReturns({
      status: 'diagnostics',
      consentOutcome: 'unchanged',
      diagnostics: [
        {
          code: 'key_destination_changed',
          subjectKind: '',
          subjectName: '',
          blocking: true,
        },
      ],
    });
    const readsBefore = (GetGolemSettings as jest.Mock).mock.calls.length;
    await clickApply();
    await waitFor(() => expect(GetGolemSettings).toHaveBeenCalledTimes(readsBefore + 1));
    expect(ReloadGolemSettings).toHaveBeenCalledTimes(reloadsBefore);
    expect(
      await screen.findByText(
        'Credential store availability changed before Apply, so nothing was saved. Enter any API key you typed again, then Apply.',
        { selector: 'p' }
      )
    ).toBeVisible();
    await openProvider();
    expect(
      await screen.findByText(
        'No credential store is available. This key will be written to models.json in plaintext.'
      )
    ).toBeVisible();
  });
});

describe('#435 credential Retry and the key destination Apply sends', () => {
  const keychain = (state: 'available' | 'locked' | 'unavailable') => ({
    backend: 'keychain' as const,
    state,
  });
  /** `hosted` holds a stored key the locked store cannot read; `spare` keeps a Retry row. */
  const lockedProjection = (over: Record<string, unknown> = {}) => ({
    ...readyProjection,
    credentialStore: keychain('locked'),
    providers: [
      hosted({ credentialState: 'store_locked', credentialSource: 'none' }),
      hosted({
        name: 'spare',
        endpoint: 'https://spare.example.com/v1',
        credentialState: 'store_locked',
        credentialSource: 'none',
      }),
    ],
    ...over,
  });
  const retryButton = (name = 'hosted') =>
    screen.getByRole('button', { name: `Retry stored key for provider ${name}` });
  const announcement = () => screen.getByTestId('golem-config-notice-announcement');

  it('shows and announces a Retry that fails', async () => {
    reload(lockedProjection());
    (RetryGolemCredentials as jest.Mock).mockRejectedValueOnce(
      new Error('Keychain did not answer.')
    );
    await mountWorkspace();
    await userEvent.click(retryButton());

    expect(await screen.findByText('Keychain did not answer.', { selector: 'p' })).toBeVisible();
    await waitFor(() => expect(announcement()).toHaveTextContent('Keychain did not answer.'));
  });

  it('says the store is still locked after a Retry that leaves it locked, and takes that back once it opens', async () => {
    reload(lockedProjection());
    (RetryGolemCredentials as jest.Mock).mockResolvedValueOnce(lockedProjection());
    await mountWorkspace();
    await userEvent.click(retryButton());

    expect(await screen.findByText('Keychain is still locked.', { selector: 'p' })).toBeVisible();
    await waitFor(() => expect(announcement()).toHaveTextContent('Keychain is still locked.'));

    (RetryGolemCredentials as jest.Mock).mockResolvedValueOnce({
      ...readyProjection,
      credentialStore: keychain('available'),
      providers: [hosted({ credentialState: 'available', credentialSource: 'store' })],
    });
    await userEvent.click(retryButton());
    await waitFor(() =>
      expect(screen.queryByText('Keychain is still locked.', { selector: 'p' })).toBeNull()
    );
  });

  it('keeps focus on Retry and an open editor’s unstaged input while the store stays locked', async () => {
    const retry = pending();
    (RetryGolemCredentials as jest.Mock).mockReturnValueOnce(retry.promise);
    reload(lockedProjection());
    await mountWorkspace();
    await openProvider('spare');
    const endpoint = screen.getByLabelText('Endpoint');
    await userEvent.type(endpoint, '-draft');

    const button = retryButton();
    pressKeepingFocus(button);
    expect(RetryGolemCredentials).toHaveBeenCalledTimes(1);
    // [#550] In flight it is inert, never natively disabled, so focus stays.
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(button).toHaveFocus();

    await act(async () => retry.settle(lockedProjection()));
    expect(retryButton()).toBe(button);
    expect(button).toHaveFocus();
    expect(button).not.toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByLabelText('Endpoint')).toBe(endpoint);
    expect(endpoint).toHaveValue('https://spare.example.com/v1-draft');
  });

  it('lands focus on the row when Retry unlocks it', async () => {
    reload(lockedProjection());
    (RetryGolemCredentials as jest.Mock).mockResolvedValueOnce(
      lockedProjection({
        credentialStore: keychain('available'),
        providers: [
          hosted({ credentialState: 'available', credentialSource: 'store' }),
          hosted({
            name: 'spare',
            endpoint: 'https://spare.example.com/v1',
            credentialState: 'store_locked',
            credentialSource: 'none',
          }),
        ],
      })
    );
    await mountWorkspace();
    await userEvent.click(retryButton());
    await waitFor(() => expect(screen.getByTestId('provider-row-hosted')).toHaveFocus());
  });

  it('sends keyDestination "store" for a key typed under the store destination after the store goes away', async () => {
    reload(lockedProjection());
    applyReturns({
      status: 'applied',
      projection: { ...readyProjection, revision: movedRevision },
    });
    await mountWorkspace();
    await stageKey(); // typed while "Saved in Keychain" was shown
    // Retry repaints the store as gone without touching the draft.
    (RetryGolemCredentials as jest.Mock).mockResolvedValueOnce(
      lockedProjection({ credentialStore: keychain('unavailable') })
    );
    await userEvent.click(retryButton('spare'));
    await waitFor(() => expect(RetryGolemCredentials).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(retryButton('spare')).not.toHaveAttribute('aria-disabled', 'true'));

    await clickApply();
    await waitFor(() => expect(ApplyGolemSettings).toHaveBeenCalledTimes(1));
    expect(lastApply()).toMatchObject({ keys: { hosted: KEY }, keyDestination: 'store' });
  });

  it('sends keyDestination "file" for a key typed under the plaintext warning', async () => {
    reload({ ...readyProjection, credentialStore: keychain('unavailable') });
    applyReturns({
      status: 'applied',
      projection: { ...readyProjection, revision: movedRevision },
    });
    await mountWorkspace();
    await stageKey();
    await clickApply();
    await waitFor(() => expect(ApplyGolemSettings).toHaveBeenCalledTimes(1));
    expect(lastApply()).toMatchObject({ keys: { hosted: KEY }, keyDestination: 'file' });
  });
});

describe('#435 review: removal, store results, focus and staged keys', () => {
  const keychain = (state: 'available' | 'locked' | 'unavailable') => ({
    backend: 'keychain' as const,
    state,
  });
  const spare = (over: Partial<ProviderProjection> = {}) =>
    hosted({ name: 'spare', endpoint: 'https://spare.example.com/v1', ...over });
  const announcement = () => screen.getByTestId('golem-config-notice-announcement');
  const applied = () => ({
    status: 'applied',
    projection: { ...readyProjection, revision: movedRevision },
  });
  const deleteBox = () =>
    screen.getByRole('checkbox', { name: /Also delete the stored key from Keychain/ });
  const escape = (text: string) => new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));

  it.each([
    ['unchecks', true, false],
    ['checks', false, true],
  ])(
    'sends the delete choice a reopened removal %s, even when it is closed with Cancel',
    async (_verb, before, after) => {
      reload({
        ...readyProjection,
        credentialStore: keychain('available'),
        providers: [hosted(), spare({ credentialSource: 'store' })],
      });
      applyReturns(applied());
      await mountWorkspace();
      await openProvider('spare');
      if (before) await userEvent.click(deleteBox());
      await userEvent.click(screen.getByRole('button', { name: 'Remove provider' }));

      await openProvider('spare');
      expect(deleteBox()).toHaveProperty('checked', before);
      await userEvent.click(deleteBox());
      await cancelEditor();
      await clickApply();

      await waitFor(() => expect(ApplyGolemSettings).toHaveBeenCalledTimes(1));
      expect(lastApply().changes).toEqual([
        { kind: 'provider-remove', name: 'spare', ...(after ? { deleteStoredKey: true } : {}) },
      ]);
    }
  );

  it('keeps the typed key and its change after a failed save the store had already taken, and repaints only the column', async () => {
    reload({
      ...readyProjection,
      credentialStore: keychain('available'),
      providers: [hosted(), spare()],
    });
    applyReturns({
      status: 'diagnostics',
      consentOutcome: 'unchanged',
      credentialOutcome: 'applied',
      diagnostics: [
        { code: 'config_save_failed', subjectKind: '', subjectName: '', blocking: true },
      ],
    });
    (GetGolemSettings as jest.Mock).mockResolvedValueOnce({
      ...readyProjection,
      credentialStore: keychain('available'),
      providers: [hosted(), spare({ credentialSource: 'store' })],
    });
    await mountWorkspace();
    await stageEndpoint();
    await stageKey();
    await clickApply();

    const text =
      'Keychain finished the key changes, but models.json was not changed. Apply again to finish.';
    expect(await screen.findByText(text, { selector: 'p' })).toBeVisible();
    await waitFor(() => expect(announcement()).toHaveTextContent(text));
    await waitFor(() =>
      expect(within(screen.getByTestId('provider-row-spare')).getByText('Keychain')).toBeVisible()
    );
    expect(GetGolemSettings).toHaveBeenCalledTimes(1);
    // The draft is untouched: the endpoint change and the typed key still wait for Apply.
    const row = screen.getByTestId('provider-row-hosted');
    expect(within(row).getByText('https://api.example.com/v2')).toBeVisible();
    expect(within(row).getByText('Key staged')).toBeVisible();

    await clickApply();
    await waitFor(() => expect(ApplyGolemSettings).toHaveBeenCalledTimes(2));
    expect(lastApply()).toMatchObject({
      changes: [
        { kind: 'provider-update', name: 'hosted', endpoint: 'https://api.example.com/v2' },
        { kind: 'provider-key-set', name: 'hosted' },
      ],
      keys: { hosted: KEY },
      keyDestination: 'store',
    });
  });

  it('leaves the columns alone when the refreshed settings are on another revision', async () => {
    reload({ ...readyProjection, credentialStore: keychain('available') });
    applyReturns({
      status: 'diagnostics',
      consentOutcome: 'unchanged',
      credentialOutcome: 'uncertain',
      diagnostics: [
        {
          code: 'credential_store_failed',
          subjectKind: 'provider',
          subjectName: 'hosted',
          blocking: true,
        },
      ],
    });
    (GetGolemSettings as jest.Mock).mockResolvedValueOnce({
      ...readyProjection,
      revision: movedRevision,
      credentialStore: keychain('available'),
      providers: [hosted({ credentialSource: 'store' }), spare()],
    });
    await mountWorkspace();
    await stageKey();
    await clickApply();
    await waitFor(() => expect(GetGolemSettings).toHaveBeenCalledTimes(1));
    await act(async () => {});
    expect(screen.queryByTestId('provider-row-spare')).toBeNull();
  });

  it('keeps a staged Move and the Apply bar when the store’s loss stops it, and never asks for the key again', async () => {
    reload({
      ...readyProjection,
      credentialStore: keychain('available'),
      providers: [hosted({ keyMigratable: true })],
    });
    applyReturns({
      status: 'diagnostics',
      consentOutcome: 'unchanged',
      diagnostics: [
        {
          code: 'key_destination_changed',
          subjectKind: 'provider',
          subjectName: 'hosted',
          blocking: true,
        },
      ],
    });
    await mountWorkspace();
    await userEvent.click(screen.getByRole('button', { name: 'Move to Keychain provider hosted' }));
    await clickApply();
    await waitFor(() => expect(ApplyGolemSettings).toHaveBeenCalledTimes(1));
    expect(lastApply().changes).toEqual([{ kind: 'provider-key-migrate', name: 'hosted' }]);

    const row = screen.getByTestId('provider-row-hosted');
    expect(
      await within(row.parentElement!).findByText(
        "The credential store is no longer available, so this provider's stored key cannot be moved or deleted. Undo that change, or Apply again once the store is back."
      )
    ).toBeVisible();
    expect(within(row).getByText('Key staged')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Apply' })).toBeInTheDocument();
    expect(screen.queryByText(/Enter any API key you typed again/)).toBeNull();
    expect(announcement()).not.toHaveTextContent(/Enter any API key you typed again/);

    await clickApply();
    await waitFor(() => expect(ApplyGolemSettings).toHaveBeenCalledTimes(2));
    expect(lastApply().changes).toEqual([{ kind: 'provider-key-migrate', name: 'hosted' }]);
  });

  it.each(['unchanged', 'partial'])(
    'offers Undo for a conflicting migration (%s)',
    async (credentialOutcome) => {
      const projection = {
        ...readyProjection,
        credentialStore: keychain('available'),
        providers: [hosted({ keyMigratable: true })],
      };
      reload(projection);
      if (credentialOutcome === 'partial') {
        (GetGolemSettings as jest.Mock).mockResolvedValueOnce(projection);
      }
      applyReturns({
        status: 'diagnostics',
        consentOutcome: 'unchanged',
        credentialOutcome,
        diagnostics: [
          {
            code: 'key_migration_conflict',
            subjectKind: 'provider',
            subjectName: 'hosted',
            blocking: true,
          },
        ],
      });
      await mountWorkspace();
      await userEvent.click(
        screen.getByRole('button', { name: 'Move to Keychain provider hosted' })
      );
      await clickApply();
      const row = screen.getByTestId('provider-row-hosted');
      expect(
        await within(row.parentElement!).findByText(/already holds a different key/)
      ).toBeVisible();
      if (credentialOutcome === 'partial') {
        expect(announcement()).toHaveTextContent('Undo the conflicting move');
      }
      await userEvent.click(within(row).getByRole('button', { name: /^Undo/ }));
      expect(within(row).getByText('File')).toBeVisible();
      expect(screen.queryByRole('button', { name: 'Apply' })).toBeNull();
    }
  );

  it('keeps the draft on its revision when the settings move under a refused stored-key delete', async () => {
    reload({
      ...readyProjection,
      credentialStore: keychain('available'),
      providers: [hosted(), spare({ credentialSource: 'store' })],
    });
    applyReturns({
      status: 'diagnostics',
      consentOutcome: 'unchanged',
      diagnostics: [
        {
          code: 'key_destination_changed',
          subjectKind: 'provider',
          subjectName: 'spare',
          blocking: true,
        },
      ],
    });
    await mountWorkspace();
    await openProvider('spare');
    await userEvent.click(deleteBox());
    await userEvent.click(screen.getByRole('button', { name: 'Remove provider' }));

    // Another editor changes the settings while the refusal is on its way back.
    const moved = {
      ...readyProjection,
      revision: movedRevision,
      credentialStore: keychain('unavailable'),
      providers: [hosted(), spare({ credentialSource: 'none' }), hosted({ name: 'third' })],
    };
    (ReloadGolemSettings as jest.Mock).mockResolvedValue({ busy: false, projection: moved });
    (GetGolemSettings as jest.Mock).mockResolvedValue(moved);
    await clickApply();
    await waitFor(() => expect(ApplyGolemSettings).toHaveBeenCalledTimes(1));
    await act(async () => {});

    expect(screen.queryByTestId('provider-row-third')).toBeNull();
    await clickApply();
    await waitFor(() => expect(ApplyGolemSettings).toHaveBeenCalledTimes(2));
    expect(lastApply()).toMatchObject({
      targetRevision: testRevision,
      changes: [{ kind: 'provider-remove', name: 'spare', deleteStoredKey: true }],
    });
  });

  it('drops a column repaint that a later credential Retry overtook', async () => {
    const locked = (over: Record<string, unknown> = {}) => ({
      ...readyProjection,
      credentialStore: keychain('locked'),
      providers: [
        hosted({ credentialState: 'store_locked', credentialSource: 'none' }),
        spare({ credentialState: 'store_locked', credentialSource: 'none' }),
      ],
      ...over,
    });
    reload(locked());
    applyReturns({
      status: 'diagnostics',
      consentOutcome: 'unchanged',
      credentialOutcome: 'uncertain',
      diagnostics: [
        {
          code: 'credential_store_failed',
          subjectKind: 'provider',
          subjectName: 'hosted',
          blocking: true,
        },
      ],
    });
    const columns = pending();
    (GetGolemSettings as jest.Mock).mockReturnValueOnce(columns.promise);
    await mountWorkspace();
    await stageKey();
    await clickApply();
    await waitFor(() => expect(GetGolemSettings).toHaveBeenCalledTimes(1));

    (RetryGolemCredentials as jest.Mock).mockResolvedValueOnce(
      locked({
        credentialStore: keychain('available'),
        providers: [
          hosted({ credentialState: 'available', credentialSource: 'store' }),
          spare({ credentialState: 'available', credentialSource: 'store' }),
        ],
      })
    );
    await userEvent.click(
      screen.getByRole('button', { name: 'Retry stored key for provider spare' })
    );
    await waitFor(() =>
      expect(
        screen.queryByRole('button', { name: 'Retry stored key for provider spare' })
      ).toBeNull()
    );

    // The repaint the Apply result started lands last, with the older projection.
    await act(async () => columns.settle(locked()));
    expect(
      screen.queryByRole('button', { name: 'Retry stored key for provider spare' })
    ).toBeNull();
    expect(within(screen.getByTestId('provider-row-spare')).getByText('Keychain')).toBeVisible();
  });

  it.each([
    [
      'one problem with a subject',
      [{ code: 'provider_in_use', subjectKind: 'provider', subjectName: 'hosted', blocking: true }],
      'Nothing was applied. The reason is shown with provider hosted.',
    ],
    [
      'one problem without a subject',
      [{ code: 'config_save_failed', subjectKind: '', subjectName: '', blocking: true }],
      // Its own sentence: a subjectless one is listed with the page's diagnostics, not a setting.
      'Nothing was applied. Configuration could not be saved.',
    ],
    [
      'several problems',
      [
        { code: 'config_save_failed', subjectKind: '', subjectName: '', blocking: true },
        { code: 'provider_in_use', subjectKind: 'provider', subjectName: 'hosted', blocking: true },
      ],
      'Nothing was applied: 2 problems were found.',
    ],
  ])(
    'shows and announces a diagnostics result that says nothing else: %s',
    async (_case, diagnostics, text) => {
      applyReturns({ status: 'diagnostics', consentOutcome: 'unchanged', diagnostics });
      await mountWorkspace();
      await stageEndpoint();
      await clickApply();

      expect(await screen.findByText(text, { selector: 'p' })).toBeVisible();
      await waitFor(() => expect(announcement()).toHaveTextContent(text));
    }
  );

  it('shows and announces a changed key destination, and lands focus on Providers', async () => {
    reload({ ...readyProjection, credentialStore: keychain('available') });
    applyReturns({
      status: 'diagnostics',
      consentOutcome: 'unchanged',
      diagnostics: [
        { code: 'key_destination_changed', subjectKind: '', subjectName: '', blocking: true },
      ],
    });
    await mountWorkspace();
    await stageKey();
    (GetGolemSettings as jest.Mock).mockResolvedValueOnce({
      ...readyProjection,
      credentialStore: keychain('unavailable'),
    });
    await clickApply();

    const text =
      'Credential store availability changed before Apply, so nothing was saved. Enter any API key you typed again, then Apply.';
    expect(await screen.findByText(text, { selector: 'p' })).toBeVisible();
    // Said once on the page: the subjectless diagnostic is the notice, not a list item too.
    expect(screen.queryByRole('list', { name: 'Configuration diagnostics' })).toBeNull();
    await waitFor(() => expect(announcement()).toHaveTextContent(text));
    expect(screen.queryByRole('button', { name: 'Apply' })).toBeNull();
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Providers' })).toHaveFocus());
  });

  it('lands focus on the row when Move to Keychain stages and its button goes', async () => {
    reload({
      ...readyProjection,
      credentialStore: keychain('available'),
      providers: [hosted({ keyMigratable: true })],
    });
    await mountWorkspace();
    await userEvent.click(screen.getByRole('button', { name: 'Move to Keychain provider hosted' }));

    const row = screen.getByTestId('provider-row-hosted');
    expect(within(row).getByText('Key staged')).toBeVisible();
    await waitFor(() => expect(row).toHaveFocus());
  });

  it('hands focus to Reload & review draft when a conflict settles the whole draft away', async () => {
    reload({
      ...readyProjection,
      credentialStore: keychain('available'),
      providers: [hosted({ keyMigratable: true })],
    });
    // The key moved; models.json changed under the prompt, so the save conflicts.
    applyReturns({
      status: 'conflict',
      conflict: 'target',
      consentOutcome: 'unchanged',
      credentialOutcome: 'applied',
    });
    await mountWorkspace();
    await userEvent.click(screen.getByRole('button', { name: 'Move to Keychain provider hosted' }));
    screen.getByRole('button', { name: 'Apply' }).focus();
    await userEvent.keyboard('{Enter}');

    const review = await screen.findByRole('button', { name: 'Reload & review draft' });
    expect(screen.queryByRole('button', { name: 'Apply' })).toBeNull();
    await waitFor(() => expect(review).toHaveFocus());
  });

  // #435: the recovery button goes with the panel once its reload lands; the
  // Providers heading, where the moved key's row is, takes the focus it held.
  it.each(['Reload & review draft', 'Discard draft'])(
    'hands focus to Providers once %s settles the conflict',
    async (action) => {
      reload({
        ...readyProjection,
        credentialStore: keychain('available'),
        providers: [hosted({ keyMigratable: true })],
      });
      applyReturns({
        status: 'conflict',
        conflict: 'target',
        consentOutcome: 'unchanged',
        credentialOutcome: 'applied',
      });
      await mountWorkspace();
      await userEvent.click(
        screen.getByRole('button', { name: 'Move to Keychain provider hosted' })
      );
      screen.getByRole('button', { name: 'Apply' }).focus();
      await userEvent.keyboard('{Enter}');
      const recovery = await screen.findByRole('button', { name: action });
      recovery.focus();
      await userEvent.keyboard('{Enter}');

      await waitFor(() => expect(screen.queryByRole('button', { name: action })).toBeNull());
      await waitFor(() => expect(screen.getByRole('heading', { name: 'Providers' })).toHaveFocus());
    }
  );

  it('undoes only a refused key change from its row while the store is unavailable, and lands focus on the row', async () => {
    reload({
      ...readyProjection,
      credentialStore: keychain('available'),
      providers: [hosted({ keyMigratable: true })],
    });
    applyReturns({
      status: 'diagnostics',
      consentOutcome: 'unchanged',
      diagnostics: [
        {
          code: 'key_destination_changed',
          subjectKind: 'provider',
          subjectName: 'hosted',
          blocking: true,
        },
      ],
    });
    // The column repaint after the refusal: the store has gone.
    (GetGolemSettings as jest.Mock).mockResolvedValueOnce({
      ...readyProjection,
      credentialStore: keychain('unavailable'),
      providers: [hosted()],
    });
    await mountWorkspace();
    await userEvent.click(screen.getByRole('button', { name: 'Move to Keychain provider hosted' }));
    await openProvider();
    await userEvent.selectOptions(screen.getByLabelText('API format'), 'ollama');
    await stage();
    await clickApply();
    await waitFor(() => expect(GetGolemSettings).toHaveBeenCalledTimes(1));
    await screen.findByText(/Undo that change/);

    const row = screen.getByTestId('provider-row-hosted');
    await userEvent.click(
      within(row).getByRole('button', { name: 'Undo key change for provider hosted' })
    );
    expect(within(row).queryByText('Key staged')).toBeNull();
    await waitFor(() => expect(row).toHaveFocus());

    await clickApply();
    await waitFor(() => expect(ApplyGolemSettings).toHaveBeenCalledTimes(2));
    expect(lastApply().changes).toEqual([
      { kind: 'provider-update', name: 'hosted', apiFormat: 'ollama' },
    ]);
  });

  it('takes an undone Clear out of the open editor too, so Done cannot send it again', async () => {
    reload({ ...readyProjection, credentialStore: keychain('available') });
    await mountWorkspace();
    await openProvider();
    await userEvent.click(screen.getByLabelText('Clear the stored API key'));
    await stage();
    // Reopened, the editor shows the staged Clear.
    await openProvider();
    expect(screen.getByLabelText('Clear the stored API key')).toBeChecked();

    const row = screen.getByTestId('provider-row-hosted');
    await userEvent.click(
      within(row).getByRole('button', { name: 'Undo key change for provider hosted' })
    );
    expect(screen.getByLabelText('Clear the stored API key')).not.toBeChecked();
    expect(screen.getByRole('button', { name: 'Done' })).toBeDisabled();
  });

  const DISCARD_WRITES_NOTHING =
    'The staged changes and any API key you entered are dropped, and models.json does not change.';
  it.each([
    [
      'a result that changed the store',
      'unchanged',
      'applied',
      'The staged changes and any API key you entered are dropped, and models.json does not change. Key changes Keychain already made stay.',
    ],
    ['a result that did not', 'unchanged', 'unchanged', DISCARD_WRITES_NOTHING],
    // #435: Confirm saved the destination approval before the store call was
    // cancelled, so the copy cannot claim nothing has been written.
    ['a result that recorded an approval', 'recorded', 'unchanged', DISCARD_WRITES_NOTHING],
  ] as const)(
    'says what Discard keeps after %s',
    async (_case, consentOutcome, credentialOutcome, body) => {
      reload({ ...readyProjection, credentialStore: keychain('available') });
      applyReturns({
        status: 'diagnostics',
        consentOutcome,
        credentialOutcome,
        diagnostics: [
          { code: 'config_save_failed', subjectKind: '', subjectName: '', blocking: true },
        ],
      });
      await mountWorkspace();
      await stageEndpoint();
      await stageKey();
      await clickApply();
      await waitFor(() => expect(ApplyGolemSettings).toHaveBeenCalledTimes(1));
      await screen.findByText(
        /models.json was not changed|Nothing was applied|configuration not applied/,
        {
          selector: 'p',
        }
      );

      await userEvent.click(screen.getByRole('button', { name: 'Refresh' }));
      let dialog = await screen.findByRole('alertdialog');
      expect(within(dialog).getByText(body)).toBeVisible();

      // Discarded: the next draft carries no store change.
      await userEvent.click(within(dialog).getByRole('button', { name: 'Discard & reload' }));
      await waitFor(() => expect(screen.queryByTestId('golem-config-draft')).toBeNull());
      await stageEndpoint();
      await userEvent.click(screen.getByRole('button', { name: 'Refresh' }));
      dialog = await screen.findByRole('alertdialog');
      expect(within(dialog).getByText(DISCARD_WRITES_NOTHING)).toBeVisible();
    }
  );

  it('keeps an Apply notice when a Retry adds its line, and takes back only that line', async () => {
    const locked = (over: Record<string, unknown> = {}) => ({
      ...readyProjection,
      credentialStore: keychain('locked'),
      providers: [
        hosted({ credentialState: 'store_locked', credentialSource: 'none' }),
        spare({ credentialState: 'store_locked', credentialSource: 'none' }),
      ],
      ...over,
    });
    reload(locked());
    applyReturns({
      status: 'diagnostics',
      consentOutcome: 'unchanged',
      credentialOutcome: 'partial',
      diagnostics: [
        {
          code: 'credential_store_failed',
          subjectKind: 'provider',
          subjectName: 'hosted',
          blocking: true,
        },
      ],
    });
    await mountWorkspace();
    await stageKey();
    await clickApply();
    const partial =
      'Keychain made some of the key changes before it stopped; models.json was not changed. Apply again to finish.';
    expect(await screen.findByText(partial, { selector: 'p' })).toBeVisible();

    (RetryGolemCredentials as jest.Mock).mockResolvedValueOnce(locked());
    await userEvent.click(
      screen.getByRole('button', { name: 'Retry stored key for provider spare' })
    );
    expect(
      await screen.findByText(`${partial} Keychain is still locked.`, { selector: 'p' })
    ).toBeVisible();
    await waitFor(() => expect(announcement()).toHaveTextContent('Keychain is still locked.'));

    (RetryGolemCredentials as jest.Mock).mockResolvedValueOnce(
      locked({
        credentialStore: keychain('available'),
        providers: [
          hosted({ credentialState: 'available', credentialSource: 'store' }),
          spare({ credentialState: 'available', credentialSource: 'store' }),
        ],
      })
    );
    await userEvent.click(
      screen.getByRole('button', { name: 'Retry stored key for provider spare' })
    );
    await waitFor(() =>
      expect(screen.queryByText(/Keychain is still locked\./, { selector: 'p' })).toBeNull()
    );
    expect(screen.getByText(partial, { selector: 'p' })).toBeVisible();
  });

  it('asks for the store for a key typed under its copy, even when a Retry hides it before Done', async () => {
    const locked = (over: Record<string, unknown> = {}) => ({
      ...readyProjection,
      credentialStore: keychain('locked'),
      providers: [hosted(), spare({ credentialState: 'store_locked', credentialSource: 'none' })],
      ...over,
    });
    reload(locked());
    applyReturns(applied());
    await mountWorkspace();
    await openProvider();
    await userEvent.type(screen.getByLabelText('New API key'), KEY);
    expect(
      screen.getByText('Saved in Keychain. Your system may ask you to unlock it.')
    ).toBeVisible();

    (RetryGolemCredentials as jest.Mock).mockResolvedValueOnce(
      locked({ credentialStore: keychain('unavailable') })
    );
    await userEvent.click(
      screen.getByRole('button', { name: 'Retry stored key for provider spare' })
    );
    await waitFor(() => expect(RetryGolemCredentials).toHaveBeenCalledTimes(1));
    // The editor keeps saying where this key goes, not the plaintext warning.
    expect(
      await screen.findByText(
        /^Firn now finds Keychain unavailable\. This key still goes to Keychain/
      )
    ).toBeVisible();

    await stage();
    await clickApply();
    await waitFor(() => expect(ApplyGolemSettings).toHaveBeenCalledTimes(1));
    expect(lastApply()).toMatchObject({ keys: { hosted: KEY }, keyDestination: 'store' });
  });

  it('drops a staged key when the endpoint it was typed for changes', async () => {
    applyReturns(applied());
    await mountWorkspace();
    await stageKey();
    await openProvider();
    const endpoint = screen.getByLabelText('Endpoint');
    await userEvent.clear(endpoint);
    await userEvent.type(endpoint, 'https://api.example.com/v2');

    const caution =
      'Changing the endpoint drops the key you typed. Type it again for the new endpoint.';
    expect(screen.getByText(caution)).toBeVisible();
    expect(endpoint).toHaveAccessibleDescription(escape(caution));
    await stage();
    await clickApply();

    await waitFor(() => expect(ApplyGolemSettings).toHaveBeenCalledTimes(1));
    expect(lastApply()).toEqual({
      targetRevision: testRevision,
      source: { kind: 'applied' },
      changes: [
        { kind: 'provider-update', name: 'hosted', endpoint: 'https://api.example.com/v2' },
      ],
      keys: {},
    });
  });

  it('drops the key staged with a new provider when that provider’s endpoint changes', async () => {
    applyReturns(applied());
    await mountWorkspace();
    await userEvent.click(screen.getByRole('button', { name: 'Add provider' }));
    await userEvent.type(screen.getByLabelText('Provider name'), 'fresh');
    await userEvent.type(screen.getByLabelText('Endpoint'), 'https://fresh.example.com/v1');
    await userEvent.type(screen.getByLabelText('New API key'), KEY);
    await stage();

    await openProvider('fresh');
    const endpoint = screen.getByLabelText('Endpoint');
    await userEvent.clear(endpoint);
    await userEvent.type(endpoint, 'https://other.example.com/v1');
    expect(endpoint).toHaveAccessibleDescription(
      escape('Changing the endpoint drops the key you typed. Type it again for the new endpoint.')
    );
    await stage();
    await clickApply();

    await waitFor(() => expect(ApplyGolemSettings).toHaveBeenCalledTimes(1));
    expect(lastApply()).toEqual({
      targetRevision: testRevision,
      source: { kind: 'applied' },
      changes: [
        {
          kind: 'provider-add',
          name: 'fresh',
          endpoint: 'https://other.example.com/v1',
          apiFormat: 'openai-compat',
        },
      ],
      keys: {},
    });
  });
});

describe('#435 review: where a staged key goes, and Check', () => {
  const secretService = (state: 'available' | 'unavailable' | 'unchecked' | 'locked') => ({
    backend: 'secret_service' as const,
    state,
  });
  const spare = (over: Partial<ProviderProjection> = {}) =>
    hosted({ name: 'spare', endpoint: 'https://spare.example.com/v1', ...over });
  const keyless = (name: string) =>
    hosted({
      name,
      endpoint: `https://${name}.example.com/v1`,
      credentialState: 'none',
      credentialSource: 'none',
    });
  const settings = (state: 'available' | 'unavailable', spareSource: 'store' | 'none') => ({
    ...readyProjection,
    credentialStore: secretService(state),
    providers: [
      hosted(),
      spare({
        credentialSource: spareSource,
        credentialState: spareSource === 'store' ? 'available' : 'store_unavailable',
      }),
      keyless('third'),
      keyless('zeta'),
    ],
  });
  const PLAINTEXT =
    'No credential store is available. This key will be written to models.json in plaintext.';
  const STORE_SHOWN = 'Saved in Secret Service, not in models.json.';
  const MIXED =
    'Apply is unavailable: some staged API keys were entered for Secret Service, others for models.json in plaintext. Enter the API key for provider hosted again.';
  const announcement = () => screen.getByTestId('golem-config-notice-announcement');

  async function typeKeyFor(name: string, shown: string, value = KEY): Promise<void> {
    await openProvider(name);
    expect(await screen.findByText(shown)).toBeVisible();
    await userEvent.type(screen.getByLabelText('New API key'), value);
    await stage();
  }

  /**
   * spare's stored-key delete is refused while Secret Service is down; hosted's
   * key is typed under the plaintext warning and kept by the second refusal;
   * Secret Service is back before that refusal's column refresh probes.
   */
  async function typedUnderWarningThenStoreReturns(alsoUnderWarning?: string): Promise<void> {
    reload(settings('available', 'store'));
    applyReturns({
      status: 'diagnostics',
      consentOutcome: 'unchanged',
      diagnostics: [
        {
          code: 'key_destination_changed',
          subjectKind: 'provider',
          subjectName: 'spare',
          blocking: true,
        },
      ],
    });
    (GetGolemSettings as jest.Mock)
      .mockResolvedValueOnce(settings('unavailable', 'none'))
      .mockResolvedValueOnce(settings('available', 'store'));
    await mountWorkspace();
    await openProvider('spare');
    await userEvent.click(screen.getByLabelText('Clear the stored API key'));
    await stage();
    await clickApply();
    await waitFor(() => expect(GetGolemSettings).toHaveBeenCalledTimes(1));

    await typeKeyFor('hosted', PLAINTEXT);
    if (alsoUnderWarning !== undefined) await typeKeyFor(alsoUnderWarning, PLAINTEXT);
    await clickApply();
    await waitFor(() => expect(ApplyGolemSettings).toHaveBeenCalledTimes(2));
    expect(lastApply()).toMatchObject({ keys: { hosted: KEY }, keyDestination: 'file' });
    await waitFor(() => expect(GetGolemSettings).toHaveBeenCalledTimes(2));
  }

  it('sends a key typed under the plaintext warning to the file even after the store returns', async () => {
    await typedUnderWarningThenStoreReturns();
    await openProvider('hosted');
    expect(await screen.findByText(STORE_SHOWN)).toBeVisible();
    await cancelEditor();

    await clickApply();
    await waitFor(() => expect(ApplyGolemSettings).toHaveBeenCalledTimes(3));
    expect(lastApply()).toMatchObject({ keys: { hosted: KEY }, keyDestination: 'file' });
  });

  it('blocks Apply, and says so, while staged keys were shown going to different places; re-entering the changed key sends the store', async () => {
    await typedUnderWarningThenStoreReturns();
    await typeKeyFor('third', STORE_SHOWN, 'sk-third');

    expect(screen.getByText(MIXED, { selector: 'p' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Apply' })).toBeDisabled();
    await waitFor(() => expect(announcement()).toHaveTextContent(MIXED));

    await typeKeyFor('hosted', STORE_SHOWN, 'sk-again');
    expect(screen.queryByText(MIXED)).toBeNull(); // nor its announcement
    await clickApply();
    await waitFor(() => expect(ApplyGolemSettings).toHaveBeenCalledTimes(3));
    expect(lastApply()).toMatchObject({
      keys: { hosted: 'sk-again', third: 'sk-third' },
      keyDestination: 'store',
    });
  });

  // The visible gate and the cleanup of the gate it replaced change in one render.
  it('announces the gate naming the next key when one of several mixed keys is entered again', async () => {
    await typedUnderWarningThenStoreReturns('third');
    await typeKeyFor('zeta', STORE_SHOWN, 'sk-zeta');
    await waitFor(() => expect(announcement()).toHaveTextContent(/providers hosted, third again/));

    await typeKeyFor('hosted', STORE_SHOWN, 'sk-again');
    const next =
      'Apply is unavailable: some staged API keys were entered for Secret Service, others for models.json in plaintext. Enter the API key for provider third again.';
    expect(screen.getByText(next, { selector: 'p' })).toBeVisible();
    await waitFor(() => expect(announcement()).toHaveTextContent(next));
  });

  it('keeps a key typed for Secret Service going there, and size-checked for it, after Retry on another row finds it unavailable', async () => {
    reload({
      ...readyProjection,
      credentialStore: secretService('locked'),
      providers: [hosted(), spare({ credentialState: 'store_locked', credentialSource: 'none' })],
    });
    (RetryGolemCredentials as jest.Mock).mockResolvedValueOnce(settings('unavailable', 'none'));
    await mountWorkspace();
    await openProvider('hosted');
    expect(
      screen.getByText('Saved in Secret Service. Your system may ask you to unlock it.')
    ).toBeVisible();
    const field = screen.getByLabelText('New API key');
    await userEvent.click(field);
    await userEvent.paste('k'.repeat(2561));

    await userEvent.click(
      screen.getByRole('button', { name: 'Retry stored key for provider spare' })
    );
    await waitFor(() =>
      expect(
        screen.queryByRole('button', { name: 'Retry stored key for provider spare' })
      ).toBeNull()
    );
    expect(RetryGolemCredentials).toHaveBeenCalledWith('spare');
    expect(screen.queryByText(PLAINTEXT)).toBeNull();
    const pinned =
      'Firn now finds Secret Service unavailable. This key still goes to Secret Service, as shown when you typed it: if Secret Service is still unavailable when you Apply, Apply stops without saving anything, and you enter this key again. To write it to models.json in plaintext instead, clear this field and type it again.';
    expect(screen.getByText(pinned)).toBeVisible();
    expect(field.getAttribute('aria-describedby')).toContain(screen.getByText(pinned).id);
    await stage();
    expect(field).toHaveAttribute('aria-invalid', 'true');
    expect(
      screen.getByText('This key is longer than Secret Service allows (2560 bytes).')
    ).toBeVisible();

    // Typed again under the warning it now shows, the key goes to the file.
    await userEvent.clear(field);
    expect(screen.getByText(PLAINTEXT)).toBeVisible();
    await userEvent.click(field);
    await userEvent.paste('k'.repeat(2561));
    await stage();
    await clickApply();
    await waitFor(() => expect(ApplyGolemSettings).toHaveBeenCalledTimes(1));
    expect(lastApply()).toMatchObject({
      keys: { hosted: 'k'.repeat(2561) },
      keyDestination: 'file',
    });
  });

  it('runs Check through the credential Retry, repaints the row, and lands focus on it', async () => {
    reload({
      ...readyProjection,
      credentialStore: secretService('unchecked'),
      providers: [hosted({ credentialState: 'store_unchecked', credentialSource: 'none' })],
    });
    (RetryGolemCredentials as jest.Mock).mockResolvedValueOnce({
      ...readyProjection,
      credentialStore: secretService('available'),
      providers: [hosted({ credentialState: 'available', credentialSource: 'store' })],
    });
    await mountWorkspace();
    const row = screen.getByTestId('provider-row-hosted');
    expect(within(row).getByText('Not checked')).toBeVisible();

    await userEvent.click(
      within(row).getByRole('button', { name: 'Check stored key for provider hosted' })
    );
    expect(RetryGolemCredentials).toHaveBeenCalledTimes(1);
    expect(RetryGolemCredentials).toHaveBeenCalledWith('hosted');
    expect(await within(row).findByText('Secret Service')).toBeVisible();
    await waitFor(() => expect(row).toHaveFocus());
  });
});
