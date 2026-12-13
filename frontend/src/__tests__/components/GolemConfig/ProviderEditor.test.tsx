import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  ProvidersCard,
  type ProvidersCardProps,
} from '../../../components/GolemConfig/ProvidersCard';
import * as ProviderEditorModule from '../../../components/GolemConfig/ProviderEditor';
import { providerChanges } from '../../../components/GolemConfig/providerChanges';
import {
  CUSTOM_PRESET_ID,
  PROVIDER_PRESETS,
} from '../../../components/GolemConfig/providerPresets';
import * as RoutingCardModule from '../../../components/GolemConfig/RoutingCard';
import { GolemConfigWorkspace } from '../../../components/GolemConfig/GolemConfigWorkspace';
import { KeyVault, parseSettingsApplyRequest, type Change } from '../../../types/golemConfig';
import type { ProviderProjection } from '../../../types/golem';
import { expectIdentifierInput } from '../../helpers/identifierInput';

jest.mock('../../../wails/bindings', () => ({
  ReloadGolemSettings: jest.fn(),
  RetryGolemCredentials: jest.fn(),
}));
import { ReloadGolemSettings } from '../../../wails/bindings';

const testRevision = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
/** A second, later document: any other 64-hex CAS token. */
const movedRevision = 'f'.repeat(64);

const provider = (over: Partial<ProviderProjection> = {}): ProviderProjection => ({
  name: 'llama-swap',
  endpoint: 'http://127.0.0.1:9292/v1',
  classification: 'local',
  apiFormat: 'openai-compat',
  credentialState: 'none',
  credentialSource: 'none',
  keyMigratable: false,
  ...over,
});

const hosted = provider({
  name: 'hosted',
  endpoint: 'https://api.example.com/v1',
  classification: 'remote',
  apiFormat: 'openai-compat',
  credentialState: 'available',
  credentialSource: 'file',
});

function renderCard(over: Partial<ProvidersCardProps> = {}) {
  const keys = new Map<string, string>();
  const onStage = jest.fn();
  const onUnstagedChange = jest.fn();
  const props: ProvidersCardProps = {
    providers: [provider()],
    usage: new Map(),
    usedProviders: [],
    changes: [],
    rows: new Map(),
    diagnostics: [],
    vault: new KeyVault(keys),
    editable: true,
    sourceOrigin: 'user_config',
    onStage,
    onUnstagedChange,
    ...over,
  };
  const view = render(<ProvidersCard {...props} />);
  return { ...view, keys, onStage, onUnstagedChange, props };
}

// jsdom ships <dialog> without its modal methods, and the workspace's §4.6a
// confirmation is a real one.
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

const openEditor = async (name = 'llama-swap') =>
  await userEvent.click(screen.getByRole('button', { name: `Edit provider ${name}` }));

const stage = async () => await userEvent.click(screen.getByRole('button', { name: 'Done' }));

const PLAINTEXT_HINT =
  'No credential store is available. This key will be written to models.json in plaintext.';

/**
 * Records exactly what an editor hands to `onStage`, by delegating to the real
 * component with a wrapped callback. Nothing else can see the change a row
 * produced once the workspace owns the draft.
 */
function captureStagedChanges(): Change[][] {
  const seen: Change[][] = [];
  const real = ProviderEditorModule.ProviderEditor;
  jest.spyOn(ProviderEditorModule, 'ProviderEditor').mockImplementation((props) =>
    real({
      ...props,
      onStage: (changes, drop) => {
        seen.push(changes);
        props.onStage(changes, drop);
      },
    })
  );
  return seen;
}

// ---------------------------------------------------------------------------
// The change builder: what Apply actually receives.
// ---------------------------------------------------------------------------

describe('providerChanges', () => {
  const fields = {
    name: 'llama-swap',
    endpoint: 'http://127.0.0.1:9292/v1',
    apiFormat: 'openai-compat' as const,
    keyValue: '',
    clearKey: false,
  };

  it('sends only the endpoint when only the endpoint changed', () => {
    expect(
      providerChanges(provider(), { ...fields, endpoint: 'http://127.0.0.1:8080/v1' })
    ).toEqual({
      changes: [
        { kind: 'provider-update', name: 'llama-swap', endpoint: 'http://127.0.0.1:8080/v1' },
      ],
      drop: ['provider-key:llama-swap'],
    });
  });

  it('sends only the API format when only the format changed', () => {
    expect(providerChanges(provider(), { ...fields, apiFormat: 'ollama' })).toEqual({
      changes: [{ kind: 'provider-update', name: 'llama-swap', apiFormat: 'ollama' }],
      drop: ['provider-key:llama-swap'],
    });
  });

  it('stages nothing and drops both identities when no field changed', () => {
    expect(providerChanges(provider(), fields)).toEqual({
      changes: [],
      drop: ['provider:llama-swap', 'provider-key:llama-swap'],
    });
  });

  it('keeps a key-set staged for the endpoint still shown: the field is empty after every stage', () => {
    const stagedKey = { kind: 'provider-key-set', name: 'llama-swap' } as const;
    expect(
      providerChanges(provider(), { ...fields, apiFormat: 'ollama' }, stagedKey, fields.endpoint)
    ).toEqual({
      changes: [{ kind: 'provider-update', name: 'llama-swap', apiFormat: 'ollama' }],
      drop: [],
    });
  });

  it('drops a key-set staged for another endpoint, so the key never follows an endpoint edit', () => {
    const stagedKey = { kind: 'provider-key-set', name: 'llama-swap' } as const;
    expect(
      providerChanges(
        provider(),
        { ...fields, endpoint: 'http://127.0.0.1:8080/v1' },
        stagedKey,
        fields.endpoint
      )
    ).toEqual({
      changes: [
        { kind: 'provider-update', name: 'llama-swap', endpoint: 'http://127.0.0.1:8080/v1' },
      ],
      drop: ['provider-key:llama-swap'],
    });
  });

  it('drops the key-set staged with a new provider when its endpoint changes', () => {
    expect(
      providerChanges(
        null,
        { ...fields, name: 'fresh', endpoint: 'https://b.example.com/v1' },
        { kind: 'provider-key-set', name: 'fresh' },
        'https://a.example.com/v1'
      )
    ).toEqual({
      changes: [
        {
          kind: 'provider-add',
          name: 'fresh',
          endpoint: 'https://b.example.com/v1',
          apiFormat: 'openai-compat',
        },
      ],
      drop: ['provider-key:fresh'],
    });
  });

  it('does drop a staged key-clear once the box is unchecked — that IS the revert', () => {
    expect(
      providerChanges(provider(), fields, { kind: 'provider-key-clear', name: 'llama-swap' })
    ).toEqual({
      changes: [],
      drop: ['provider:llama-swap', 'provider-key:llama-swap'],
    });
  });

  it('orders provider-add before its key-set', () => {
    expect(
      providerChanges(null, {
        name: 'hosted',
        endpoint: 'https://api.example.com/v1',
        apiFormat: 'openai-compat',
        keyValue: 'sk-live-value',
        clearKey: false,
      })
    ).toEqual({
      changes: [
        {
          kind: 'provider-add',
          name: 'hosted',
          endpoint: 'https://api.example.com/v1',
          apiFormat: 'openai-compat',
        },
        { kind: 'provider-key-set', name: 'hosted' },
      ],
      drop: [],
    });
  });

  it('keeps the key identity independent of the provider identity', () => {
    expect(providerChanges(provider(), { ...fields, keyValue: 'sk-live-value' })).toEqual({
      changes: [{ kind: 'provider-key-set', name: 'llama-swap' }],
      drop: ['provider:llama-swap'],
    });
  });

  it('stages a key clear on its own identity', () => {
    expect(
      providerChanges(hosted, {
        ...fields,
        name: 'hosted',
        endpoint: hosted.endpoint,
        clearKey: true,
      })
    ).toEqual({
      changes: [{ kind: 'provider-key-clear', name: 'hosted' }],
      drop: ['provider:hosted'],
    });
  });
});

// ---------------------------------------------------------------------------
// The editor surface.
// ---------------------------------------------------------------------------

describe('ProviderEditor', () => {
  it('expands the row into a labelled editor and keeps an existing name immutable', async () => {
    renderCard();
    const edit = screen.getByRole('button', { name: 'Edit provider llama-swap' });
    expect(edit).toHaveAttribute('aria-expanded', 'false');

    await userEvent.click(edit);
    // [C6] Re-query: expanding wrapped the row in a rowgroup keyed differently,
    // so the node captured above is detached.
    expect(screen.getByRole('button', { name: 'Edit provider llama-swap' })).toHaveAttribute(
      'aria-expanded',
      'true'
    );
    const editor = screen.getByRole('group', { name: 'Edit provider llama-swap' });
    expect(within(editor).queryByLabelText('Provider name')).not.toBeInTheDocument();
    expect(within(editor).getByText(/name cannot be changed/i)).toBeInTheDocument();
    expect(within(editor).getByLabelText('Endpoint')).toHaveValue('http://127.0.0.1:9292/v1');
    expect(within(editor).getByLabelText('API format')).toHaveValue('openai-compat');
    expect(within(editor).getByLabelText('New API key')).toHaveAttribute('type', 'password');
  });

  it('stages an update carrying only the field the user changed', async () => {
    const { onStage } = renderCard();
    await openEditor();

    const endpoint = screen.getByLabelText('Endpoint');
    await userEvent.clear(endpoint);
    await userEvent.type(endpoint, 'http://127.0.0.1:8080/v1');
    await stage();

    expect(onStage).toHaveBeenCalledWith(
      [{ kind: 'provider-update', name: 'llama-swap', endpoint: 'http://127.0.0.1:8080/v1' }],
      ['provider-key:llama-swap']
    );
  });

  it('transfers the key into the vault and clears the input', async () => {
    const { onStage, keys } = renderCard();
    await openEditor();

    await userEvent.type(screen.getByLabelText('New API key'), 'sk-live-value');
    await stage();

    expect(keys.get('llama-swap')).toBe('sk-live-value');
    expect(screen.queryByLabelText('New API key')).not.toBeInTheDocument();
    expect(onStage).toHaveBeenCalledWith(
      [{ kind: 'provider-key-set', name: 'llama-swap' }],
      ['provider:llama-swap']
    );
  });

  it('never rehydrates a staged key when the row is collapsed and reopened', async () => {
    const { keys } = renderCard();
    await openEditor();
    await userEvent.type(screen.getByLabelText('New API key'), 'sk-live-value');
    await stage();
    expect(screen.queryByLabelText('New API key')).not.toBeInTheDocument();
    await openEditor();
    expect(screen.getByLabelText('New API key')).toHaveValue('');
    expect(keys.get('llama-swap')).toBe('sk-live-value');
  });

  it('accepts ${OPENAI_KEY} and "Bearer ${T}"; refuses ${OPENAI-KEY} and unclosed ${OPENAI_KEY}', async () => {
    const { onStage, keys } = renderCard({
      credentialStore: { backend: 'keychain', state: 'available' },
    });
    await openEditor();

    const key = screen.getByLabelText('New API key');
    // Malformed name -> refused before vault is touched.
    await userEvent.click(key);
    await userEvent.paste('${OPENAI-KEY}');
    await stage();
    expect(key).toHaveAttribute('aria-invalid', 'true');
    expect(keys.size).toBe(0);
    expect(onStage).not.toHaveBeenCalled();

    // Unclosed ${ -> refused before vault is touched.
    await userEvent.clear(key);
    await userEvent.click(key);
    await userEvent.paste('${OPENAI_KEY');
    await stage();
    expect(key).toHaveAttribute('aria-invalid', 'true');
    expect(keys.size).toBe(0);

    // Valid ${OPENAI_KEY} -> accepted.
    await userEvent.clear(key);
    await userEvent.click(key);
    await userEvent.paste('${OPENAI_KEY}');
    await stage();
    expect(keys.get('llama-swap')).toBe('${OPENAI_KEY}');
    expect(onStage).toHaveBeenCalledWith(
      [{ kind: 'provider-key-set', name: 'llama-swap' }],
      ['provider:llama-swap']
    );

    // Valid mixed Bearer ${T} -> accepted. Done closed the editor; reopen it.
    await openEditor();
    await userEvent.click(screen.getByLabelText('New API key'));
    await userEvent.paste('Bearer ${T}');
    await stage();
    expect(keys.get('llama-swap')).toBe('Bearer ${T}');
  });

  it('refuses a literal over 2560 bytes when destination is store, allows up to 4096 when file', async () => {
    const { onStage, keys } = renderCard({
      credentialStore: { backend: 'keychain', state: 'available' },
    });
    await openEditor();

    const key = screen.getByLabelText('New API key');
    await userEvent.click(key);
    await userEvent.paste('k'.repeat(2561));
    await stage();
    expect(key).toHaveAttribute('aria-invalid', 'true');
    expect(keys.size).toBe(0);
    expect(onStage).not.toHaveBeenCalled();
  });

  it('allows a 2561-byte literal when destination is file and refuses 4097 bytes', async () => {
    const { onStage, keys } = renderCard({
      credentialStore: { backend: 'secret_service', state: 'unavailable' },
    });
    await openEditor();

    const key = screen.getByLabelText('New API key');
    await userEvent.click(key);
    await userEvent.paste('k'.repeat(4097));
    await stage();
    expect(key).toHaveAttribute('aria-invalid', 'true');
    expect(keys.size).toBe(0);
    expect(onStage).not.toHaveBeenCalled();

    await userEvent.clear(key);
    await userEvent.click(key);
    await userEvent.paste('k'.repeat(2561));
    await stage();
    expect(keys.get('llama-swap')).toBe('k'.repeat(2561));
  });

  it('keeps a key typed before its first endpoint', async () => {
    const { keys, onStage } = renderCard();
    await userEvent.click(screen.getByRole('button', { name: 'Add provider' }));
    await userEvent.type(screen.getByLabelText('Provider name'), 'new-provider');
    const key = screen.getByLabelText('New API key');
    await userEvent.type(key, 'first-key');
    await userEvent.type(screen.getByLabelText('Endpoint'), 'https://first.example/v1');
    expect(key).toHaveValue('first-key');
    await stage();
    expect(keys.get('new-provider')).toBe('first-key');
    expect(onStage.mock.lastCall?.[0]).toContainEqual({
      kind: 'provider-key-set',
      name: 'new-provider',
    });
  });

  it('clears the key if that first endpoint is replaced without leaving the field', async () => {
    renderCard();
    await userEvent.click(screen.getByRole('button', { name: 'Add provider' }));
    const key = screen.getByLabelText('New API key');
    const endpoint = screen.getByLabelText('Endpoint');
    await userEvent.type(key, 'first-key');
    await userEvent.type(endpoint, 'https://first.example/v1');
    expect(key).toHaveValue('first-key');
    await userEvent.clear(endpoint);
    await userEvent.type(endpoint, 'https://second.example/v1');
    expect(key).toHaveValue('');
    expect(endpoint).toHaveAccessibleDescription(/Type the API key again for this endpoint/);
  });

  it('binds a first endpoint pasted in one action before further edits', async () => {
    renderCard();
    await userEvent.click(screen.getByRole('button', { name: 'Add provider' }));
    const key = screen.getByLabelText('New API key');
    const endpoint = screen.getByLabelText('Endpoint');
    await userEvent.type(key, 'first-key');
    await userEvent.click(endpoint);
    await userEvent.paste('https://first.example');
    expect(key).toHaveValue('first-key');
    await userEvent.keyboard('.other.example');
    expect(key).toHaveValue('');
  });

  it('stages an endpoint edit without the key it cleared when Done follows directly', async () => {
    const { onStage, keys } = renderCard();
    await openEditor();
    await userEvent.type(screen.getByLabelText('New API key'), 'first-key');
    const endpoint = screen.getByLabelText('Endpoint');
    await userEvent.clear(endpoint);
    await userEvent.type(endpoint, 'https://second.example/v1');
    await stage();

    expect(keys.size).toBe(0);
    expect(onStage.mock.lastCall?.[0]).toEqual([
      { kind: 'provider-update', name: 'llama-swap', endpoint: 'https://second.example/v1' },
    ]);
  });

  it('clears a key typed before an endpoint edit and accepts a replacement for the new endpoint', async () => {
    const { onStage, keys } = renderCard();
    await openEditor();
    const key = screen.getByLabelText('New API key');
    const endpoint = screen.getByLabelText('Endpoint');
    await userEvent.type(key, 'first-key');
    await userEvent.clear(endpoint);
    await userEvent.type(endpoint, 'https://second.example/v1');

    expect(key).toHaveValue('');
    expect(endpoint).toHaveAccessibleDescription(/Type the API key again for this endpoint/);

    await userEvent.type(key, 'second-key');
    await stage();
    // Only the replacement reaches the vault; the first key was never handed over.
    expect([...keys]).toEqual([['llama-swap', 'second-key']]);
    expect(onStage.mock.lastCall?.[0]).toEqual([
      { kind: 'provider-update', name: 'llama-swap', endpoint: 'https://second.example/v1' },
      { kind: 'provider-key-set', name: 'llama-swap' },
    ]);
  });

  it('leaves an empty key field as no key operation at all', async () => {
    const { onStage, keys } = renderCard();
    await openEditor();

    const endpoint = screen.getByLabelText('Endpoint');
    await userEvent.clear(endpoint);
    await userEvent.type(endpoint, 'http://127.0.0.1:8080/v1');
    await stage();

    expect(keys.size).toBe(0);
    expect(onStage.mock.calls[0][0]).toEqual([
      { kind: 'provider-update', name: 'llama-swap', endpoint: 'http://127.0.0.1:8080/v1' },
    ]);
  });

  it('pre-checks the endpoint scheme, leaving the rest to the backend', async () => {
    const { onStage } = renderCard();
    await openEditor();

    const endpoint = screen.getByLabelText('Endpoint');
    await userEvent.clear(endpoint);
    await userEvent.type(endpoint, 'ftp://127.0.0.1/v1');
    await stage();

    expect(endpoint).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByText(/A provider endpoint is invalid\./)).toBeInTheDocument();
    expect(onStage).not.toHaveBeenCalled();
  });

  it('pre-checks the endpoint for non-ASCII runes', async () => {
    const { onStage } = renderCard();
    await openEditor();

    const endpoint = screen.getByLabelText('Endpoint');
    await userEvent.clear(endpoint);
    await userEvent.type(endpoint, 'https://прим.example/v1');
    await stage();

    expect(endpoint).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByText(/punycode/)).toBeInTheDocument();
    expect(onStage).not.toHaveBeenCalled();
  });

  it('keeps the provider name and endpoint exactly as typed (#642)', async () => {
    renderCard();
    await userEvent.click(screen.getByRole('button', { name: 'Add provider' }));
    expectIdentifierInput(screen.getByLabelText('Provider name'));
    expectIdentifierInput(screen.getByLabelText('Endpoint'));
  });

  it('refuses a colliding provider name with the provider_exists copy', async () => {
    const { onStage } = renderCard({
      changes: [{ kind: 'provider-add', name: 'staged-one', endpoint: 'https://a.example/v1' }],
    });
    await userEvent.click(screen.getByRole('button', { name: 'Add provider' }));

    const name = screen.getByLabelText('Provider name');
    await userEvent.type(name, 'staged-one');
    await userEvent.type(screen.getByLabelText('Endpoint'), 'https://b.example/v1');
    await stage();

    expect(name).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByText('A provider with that name already exists.')).toBeInTheDocument();
    expect(onStage).not.toHaveBeenCalled();

    await userEvent.clear(name);
    await userEvent.type(name, 'llama-swap');
    await stage();
    expect(onStage).not.toHaveBeenCalled();
  });

  it('refuses a provider name that is not a safe identifier', async () => {
    const { onStage } = renderCard();
    await userEvent.click(screen.getByRole('button', { name: 'Add provider' }));

    const name = screen.getByLabelText('Provider name');
    await userEvent.type(name, 'a‮b');
    await userEvent.type(screen.getByLabelText('Endpoint'), 'https://b.example/v1');
    await stage();

    expect(name).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByText('A provider name is invalid.')).toBeInTheDocument();
    expect(onStage).not.toHaveBeenCalled();
  });

  it('refuses removal while a model still uses the provider', async () => {
    const { onStage } = renderCard({ usedProviders: ['llama-swap'] });
    await openEditor();
    // The packaged app recorded this refusal's region mounting together with
    // its text, which WebKit reports as created and VoiceOver does not speak.
    // jsdom has no accessibility tree, so this pins the cause: the alert region
    // is in the editor, empty, before the press, and the refusal arrives in it.
    const region = screen.getByRole('alert');
    expect(region).toBeEmptyDOMElement();

    await userEvent.click(screen.getByRole('button', { name: 'Remove provider' }));
    expect(screen.getByRole('alert')).toBe(region);
    expect(region).toHaveTextContent('This provider is still used by a model.');
    expect(onStage).not.toHaveBeenCalled();
  });

  it('stages a removal for a provider no model uses', async () => {
    const { onStage } = renderCard({ usedProviders: ['other'] });
    await openEditor();

    await userEvent.click(screen.getByRole('button', { name: 'Remove provider' }));
    expect(onStage).toHaveBeenCalledWith(
      [{ kind: 'provider-remove', name: 'llama-swap' }],
      ['provider-key:llama-swap']
    );
  });

  it('disables key entry for a provider already staged for removal', async () => {
    renderCard({
      providers: [provider({ credentialState: 'available', credentialSource: 'file' })],
      changes: [{ kind: 'provider-remove', name: 'llama-swap' }],
      rows: new Map([
        ['llama-swap', { modified: true, keyStaged: false, needsReview: false, affected: false }],
      ]),
    });
    await openEditor();

    expect(screen.getByLabelText('New API key')).toBeDisabled();
    expect(screen.getByLabelText('Clear the stored API key')).toBeDisabled();
    expect(screen.getByText(/staged for removal/i)).toBeInTheDocument();
  });

  it('reverts unstaged fields on Cancel and releases the Apply gate', async () => {
    const { onStage, onUnstagedChange } = renderCard();
    await openEditor();

    await userEvent.type(screen.getByLabelText('Endpoint'), '-typo');
    expect(onUnstagedChange).toHaveBeenLastCalledWith('llama-swap', true);

    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onUnstagedChange).toHaveBeenLastCalledWith('llama-swap', false);
    expect(onStage).not.toHaveBeenCalled();

    await openEditor();
    expect(screen.getByLabelText('Endpoint')).toHaveValue('http://127.0.0.1:9292/v1');
  });

  it('reopens an editor on the values already staged, not the applied ones', async () => {
    renderCard({
      changes: [
        { kind: 'provider-update', name: 'llama-swap', endpoint: 'http://127.0.0.1:8080/v1' },
      ],
    });
    await openEditor();
    expect(screen.getByLabelText('Endpoint')).toHaveValue('http://127.0.0.1:8080/v1');
  });

  it('renders a row-owned diagnostic inside the strip that owns it', async () => {
    renderCard({
      providers: [provider(), hosted],
      diagnostics: [
        { code: 'provider_in_use', subjectKind: 'provider', subjectName: 'hosted', blocking: true },
      ],
    });

    // [C6] The row-owned diagnostic is a sibling `detailRow` in the row's rowgroup.
    const row = screen.getByTestId('provider-row-hosted');
    expect(
      within(row.parentElement!).getByText('This provider is still used by a model.')
    ).toBeInTheDocument();
    expect(
      within(screen.getByTestId('provider-row-llama-swap')).queryByText(
        'This provider is still used by a model.'
      )
    ).not.toBeInTheDocument();
  });

  it('shows the staged row markers beside the row', async () => {
    renderCard({
      rows: new Map([
        ['llama-swap', { modified: true, keyStaged: true, needsReview: false, affected: false }],
      ]),
    });
    const row = screen.getByTestId('provider-row-llama-swap');
    expect(within(row).getByText('Modified')).toBeInTheDocument();
    expect(within(row).getByText('Key staged')).toBeInTheDocument();
  });

  // Same rule as the route editor: the row strip is the header, so the
  // fieldset's name is present for assistive tech and out of the border line.
  it('keeps the fieldset name out of the border line', async () => {
    renderCard();
    await openEditor();
    const editor = screen.getByRole('group', { name: 'Edit provider llama-swap' });
    const legend = editor.querySelector('legend');
    expect(legend).toHaveTextContent('Edit provider llama-swap');
    expect(legend).toHaveClass('srOnly');
  });

  it('offers no editing controls while the configuration is not editable', () => {
    renderCard({ editable: false });
    expect(screen.queryByRole('button', { name: 'Add provider' })).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Edit provider llama-swap' })
    ).not.toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// The workspace wiring: draft, vault, and the Apply gate.
// ---------------------------------------------------------------------------

describe('GolemConfigWorkspace provider editing', () => {
  const readyProjection = {
    state: 'ready',
    sourceOrigin: 'user_config',
    revision: testRevision,
    readOnly: false,
    editable: true,
    routes: [],
    models: [],
    // The transport orders providers by name; the parser refuses anything else.
    providers: [hosted, provider()],
    diagnostics: [],
  };

  beforeEach(() => {
    jest.clearAllMocks();
    (ReloadGolemSettings as jest.Mock).mockResolvedValue({
      busy: false,
      projection: readyProjection,
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('counts staged changes and blocks Apply while an editor has unstaged fields', async () => {
    render(<GolemConfigWorkspace onClose={() => {}} />);
    await screen.findByTestId('provider-row-llama-swap');

    await openEditor();
    await userEvent.type(screen.getByLabelText('New API key'), 'sk-live-value');
    await stage();
    expect(screen.getByText('1 staged change')).toBeInTheDocument();
    expect(screen.queryByText(/unstaged/i)).not.toBeInTheDocument();

    await openEditor();
    await userEvent.type(screen.getByLabelText('Endpoint'), '-more');
    expect(
      screen.getByText(/Apply is unavailable while an editor has unstaged changes/)
    ).toBeVisible();

    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(
      screen.queryByText(/Apply is unavailable while an editor has unstaged changes/)
    ).not.toBeInTheDocument();
    expect(screen.getByText('1 staged change')).toBeInTheDocument();
  });

  it('keeps a staged key when the editor is reopened to stage another field', async () => {
    const editor = jest.spyOn(ProviderEditorModule, 'ProviderEditor');
    render(<GolemConfigWorkspace onClose={() => {}} />);
    await screen.findByTestId('provider-row-llama-swap');

    await openEditor();
    await userEvent.type(screen.getByLabelText('New API key'), 'sk-live-value');
    await stage();
    const vault = editor.mock.calls[0][0].vault;
    expect(vault.has('llama-swap')).toBe(true);

    // The reopened password field is empty — which must not read as "revert it".
    // (An endpoint edit does drop it: the key belongs to the endpoint it was typed for.)
    await openEditor();
    await userEvent.selectOptions(screen.getByLabelText('API format'), 'ollama');
    await stage();

    expect(vault.has('llama-swap')).toBe(true);
    expect(screen.getByText('2 staged changes')).toBeInTheDocument();
    expect(
      within(screen.getByTestId('provider-row-llama-swap')).getByText('Key staged')
    ).toBeInTheDocument();
  });

  it('re-derives an open editor when Refresh moves the document', async () => {
    const stagedByEditor = captureStagedChanges();
    render(<GolemConfigWorkspace onClose={() => {}} />);
    await screen.findByTestId('provider-row-llama-swap');

    await openEditor();
    await userEvent.type(screen.getByLabelText('Endpoint'), '-stale');

    (ReloadGolemSettings as jest.Mock).mockResolvedValue({
      busy: false,
      projection: {
        ...readyProjection,
        revision: movedRevision,
        providers: [hosted, provider({ endpoint: 'http://127.0.0.1:7000/v1' })],
      },
    });
    // The open editor holds unstaged fields, so Refresh is a destructive
    // transition and asks first (§4.6a).
    await userEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await userEvent.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', {
        name: 'Discard & reload',
      })
    );
    await screen.findByText('http://127.0.0.1:7000/v1');

    // The editor mounted against the old document is gone, and so is the
    // unstaged value it was holding.
    expect(screen.queryByLabelText('Endpoint')).not.toBeInTheDocument();

    await openEditor();
    expect(screen.getByLabelText('Endpoint')).toHaveValue('http://127.0.0.1:7000/v1');

    await userEvent.selectOptions(screen.getByLabelText('API format'), 'ollama');
    await stage();
    expect(stagedByEditor).toEqual([
      [{ kind: 'provider-update', name: 'llama-swap', apiFormat: 'ollama' }],
    ]);
  });

  it('marks the row and drops every staged key through the terminal path on Discard', async () => {
    const editor = jest.spyOn(ProviderEditorModule, 'ProviderEditor');
    render(<GolemConfigWorkspace onClose={() => {}} />);
    await screen.findByTestId('provider-row-llama-swap');

    await openEditor();
    await userEvent.type(screen.getByLabelText('New API key'), 'sk-live-value');
    await stage();

    const vault = editor.mock.calls[0][0].vault;
    expect(vault.has('llama-swap')).toBe(true);
    expect(
      within(screen.getByTestId('provider-row-llama-swap')).getByText('Key staged')
    ).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expect(vault.has('llama-swap')).toBe(false);
    expect(screen.queryByText('1 staged change')).not.toBeInTheDocument();
    // §3.3: a discarded draft also resets the editors it was staged from.
    expect(screen.queryByLabelText('New API key')).not.toBeInTheDocument();
    expect(
      within(screen.getByTestId('provider-row-llama-swap')).queryByText('Key staged')
    ).not.toBeInTheDocument();
  });

  it('re-renders nothing outside the editor while the API key is typed', async () => {
    const editor = jest.spyOn(ProviderEditorModule, 'ProviderEditor');
    const routing = jest.spyOn(RoutingCardModule, 'RoutingCard');
    render(<GolemConfigWorkspace onClose={() => {}} />);
    await screen.findByTestId('provider-row-llama-swap');

    await openEditor('llama-swap');
    await openEditor('hosted');
    // The first unstaged keystroke legitimately reaches the root: it is what
    // closes the global Apply gate (§4.2). Everything after it must not.
    // [C6] The editor is a sibling detail row in the row's rowgroup, not a child
    // of the row: the rowgroup is the scope that owns both.
    await userEvent.type(
      within(screen.getByTestId('provider-row-llama-swap').parentElement!).getByLabelText(
        'Endpoint'
      ),
      'x'
    );

    const rendersOf = (name: string) =>
      editor.mock.calls.filter(([props]) => props.provider?.name === name).length;
    const before = {
      edited: rendersOf('llama-swap'),
      sibling: rendersOf('hosted'),
      routing: routing.mock.calls.length,
    };

    await userEvent.type(
      within(screen.getByTestId('provider-row-llama-swap').parentElement!).getByLabelText(
        'New API key'
      ),
      'sk-live'
    );

    expect(rendersOf('llama-swap')).toBeGreaterThan(before.edited);
    expect(rendersOf('hosted')).toBe(before.sibling);
    expect(routing.mock.calls.length).toBe(before.routing);
  });

  it('routes a provider-scoped diagnostic onto its row and leaves the rest on the page', async () => {
    (ReloadGolemSettings as jest.Mock).mockResolvedValue({
      busy: false,
      projection: {
        ...readyProjection,
        diagnostics: [
          {
            code: 'provider_endpoint_unsupported',
            subjectKind: 'provider',
            subjectName: 'ghost',
            blocking: true,
          },
          {
            code: 'provider_endpoint_unsupported',
            subjectKind: 'provider',
            subjectName: 'hosted',
            blocking: true,
          },
        ],
      },
    });
    render(<GolemConfigWorkspace onClose={() => {}} />);

    const row = await screen.findByTestId('provider-row-hosted');
    expect(
      within(row.parentElement!).getByText('This provider endpoint is not a usable URL.')
    ).toBeInTheDocument();
    const page = screen.getByRole('list', { name: 'Configuration diagnostics' });
    expect(within(page).getAllByRole('listitem')).toHaveLength(1);
    expect(within(page).getByText('provider ghost')).toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// #322: presets in the Add provider form, and what the key field says.
// ---------------------------------------------------------------------------

describe('Add provider presets (#322)', () => {
  const presetById = (id: string) => PROVIDER_PRESETS.find((preset) => preset.id === id)!;

  const openAddForm = async (over: Partial<ProvidersCardProps> = {}) => {
    const view = renderCard({ providers: [], ...over });
    await userEvent.click(screen.getByRole('button', { name: 'Add provider' }));
    return { ...view, editor: screen.getByRole('group', { name: 'Add a provider' }) };
  };

  const pick = async (editor: HTMLElement, id: string) =>
    await userEvent.selectOptions(within(editor).getByLabelText('Preset'), id);

  const optIn = () => screen.getByRole('checkbox', { name: 'List models after Apply' });

  it('counts requests and stages one explicit instruction only on the add', async () => {
    const { editor, onStage } = await openAddForm();
    await pick(editor, 'commandcode');
    expect(optIn()).not.toBeChecked();
    expect(optIn()).toHaveAccessibleDescription('One request. No tokens.');
    await userEvent.type(within(editor).getByLabelText('New API key'), 'example-key');
    expect(optIn()).not.toBeChecked();
    await userEvent.click(optIn());
    await userEvent.type(within(editor).getByLabelText('Provider name'), '-alias');
    expect(optIn()).toBeChecked();
    expect(optIn()).toHaveAccessibleDescription(
      'api.commandcode.ai is remote. Apply asks for Golem approval if needed, then requests the model list once. No tokens.'
    );
    await stage();
    expect(onStage).toHaveBeenCalledWith(
      [
        {
          kind: 'provider-add',
          name: 'commandcode-alias',
          apiFormat: 'openai-compat',
          endpoint: presetById('commandcode').endpoint,
          listAfterApply: true,
        },
        { kind: 'provider-key-set', name: 'commandcode-alias' },
      ],
      []
    );
  });

  it('clears on format, endpoint or preset changes and names the actual host', async () => {
    const { editor } = await openAddForm();
    await pick(editor, 'commandcode');
    await userEvent.click(optIn());
    await userEvent.selectOptions(within(editor).getByLabelText('API format'), 'ollama');
    expect(optIn()).not.toBeChecked();
    expect(optIn()).toHaveAccessibleDescription(
      'Requests /api/tags once, then /api/show once per model. Nothing is generated.'
    );
    await userEvent.click(optIn());
    const endpoint = within(editor).getByLabelText('Endpoint');
    await userEvent.clear(endpoint);
    await userEvent.type(endpoint, 'http://new.example:9090/path');
    expect(optIn()).not.toBeChecked();
    await userEvent.click(optIn());
    expect(optIn()).toHaveAccessibleDescription(
      /new.example:9090.*Remote destinations need approval for Golem\./
    );
    await pick(editor, 'ollama');
    expect(optIn()).not.toBeChecked();
  });

  it('keeps the opt-in when reopening and treats removing it as a real field change', async () => {
    const add: Change = {
      kind: 'provider-add',
      name: hosted.name,
      apiFormat: hosted.apiFormat,
      endpoint: hosted.endpoint,
      listAfterApply: true,
    };
    const { onStage } = renderCard({ providers: [], stagedProviders: [hosted], changes: [add] });
    await openEditor(hosted.name);
    expect(optIn()).toBeChecked();
    expect(screen.getByRole('button', { name: 'Done' })).toBeDisabled();
    await userEvent.click(optIn());
    await stage();
    expect(onStage).toHaveBeenCalledWith(
      [
        {
          kind: 'provider-add',
          name: hosted.name,
          apiFormat: hosted.apiFormat,
          endpoint: hosted.endpoint,
        },
      ],
      []
    );
  });

  it('offers no opt-in on an applied row', async () => {
    renderCard();
    await openEditor();
    expect(
      screen.queryByRole('checkbox', { name: 'List models after Apply' })
    ).not.toBeInTheDocument();
  });

  it('explains a catalog even for a custom address', async () => {
    const { editor } = await openAddForm();
    await userEvent.type(
      within(editor).getByLabelText('Endpoint'),
      presetById('openrouter').endpoint
    );
    expect(optIn()).toHaveAccessibleDescription(/Some models may be outside your plan\./);
  });

  it('suppresses a no-list target and refuses a forged opt-in', async () => {
    const preset = presetById('openai');
    const property = jest.replaceProperty(preset, 'listing', 'none');
    try {
      const { editor } = await openAddForm();
      await pick(editor, preset.id);
      expect(
        screen.queryByRole('checkbox', { name: 'List models after Apply' })
      ).not.toBeInTheDocument();
      const add = {
        kind: 'provider-add',
        name: preset.name,
        endpoint: preset.endpoint,
        apiFormat: preset.apiFormat,
      };
      const request = {
        targetRevision: testRevision,
        source: { kind: 'applied' },
        changes: [add],
        keys: {},
      };
      expect(() => parseSettingsApplyRequest(request, 'apply')).not.toThrow();
      expect(() =>
        parseSettingsApplyRequest(
          { ...request, changes: [{ ...add, listAfterApply: true }] },
          'apply'
        )
      ).toThrow();
    } finally {
      property.restore();
    }
  });

  it('makes Preset the first field and starts on Custom with a blank form', async () => {
    const { editor } = await openAddForm();
    const preset = within(editor).getByLabelText('Preset');

    expect(editor.querySelector('input, select')).toBe(preset);
    expect(preset).toHaveValue(CUSTOM_PRESET_ID);
    expect(within(editor).getByLabelText('Provider name')).toHaveValue('');
    expect(within(editor).getByLabelText('Endpoint')).toHaveValue('');
    expect(within(editor).queryByText('from preset')).not.toBeInTheDocument();
  });

  it('offers no preset when editing a provider that already exists', async () => {
    renderCard();
    await openEditor();
    expect(screen.queryByLabelText('Preset')).not.toBeInTheDocument();
  });

  it('lists every disabled preset with its reason as visible text', async () => {
    const { editor } = await openAddForm();
    const disabled = PROVIDER_PRESETS.filter((preset) => preset.disabledReason !== undefined);
    expect(disabled.map((preset) => preset.id)).toContain('gemini');

    for (const preset of disabled) {
      expect(
        within(editor).getByRole('option', { name: `${preset.label} (${preset.disabledReason})` })
      ).toBeDisabled();
    }
  });

  it('fills Command Code’s name, format and endpoint, marks them, and leaves the key empty', async () => {
    const { editor } = await openAddForm();
    await pick(editor, 'commandcode');

    const name = within(editor).getByLabelText('Provider name');
    const format = within(editor).getByLabelText('API format');
    const endpoint = within(editor).getByLabelText('Endpoint');
    expect(name).toHaveValue('commandcode');
    expect(format).toHaveValue('openai-compat');
    expect(endpoint).toHaveValue('https://api.commandcode.ai/provider');
    for (const field of [name, format, endpoint]) {
      expect(field).toHaveAccessibleDescription(/from preset/);
    }
    expect(within(editor).getAllByText('from preset')).toHaveLength(3);
    expect(within(editor).getByLabelText('New API key')).toHaveValue('');
  });

  it('shows the listing line and the key line of the picked preset', async () => {
    const { editor } = await openAddForm();
    await pick(editor, 'commandcode');

    const listing = 'Not yet known whether it lists models, or which ones.';
    const key = `Needs an API key. ${presetById('commandcode').keyHint}`;
    expect(within(editor).getByText(listing)).toBeVisible();
    expect(within(editor).getByText(key)).toBeVisible();
    const literal = (text: string) => new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    expect(within(editor).getByLabelText('Preset')).toHaveAccessibleDescription(literal(listing));
    expect(within(editor).getByLabelText('Preset')).toHaveAccessibleDescription(literal(key));
    // Announced when it changes, without moving focus off the dropdown.
    expect(within(editor).getByText(listing).closest('[aria-live]')).toHaveAttribute(
      'aria-live',
      'polite'
    );

    await pick(editor, 'ollama');
    expect(within(editor).getByText('Lists the models the server serves.')).toBeVisible();
    expect(within(editor).getByText('Needs no API key.')).toBeVisible();
    expect(within(editor).queryByText(listing)).not.toBeInTheDocument();
  });

  it('shows the Anthropic preset’s three facts as visible text', async () => {
    const { editor } = await openAddForm();
    await pick(editor, 'anthropic');

    expect(within(editor).getByLabelText('Endpoint')).toHaveValue('https://api.anthropic.com');
    for (const fact of [
      'Uses Anthropic’s OpenAI compatibility layer, not its native API.',
      'Needs a key scoped to a workspace: Golem cannot send the workspace header.',
      'No prompt caching, and no thinking output.',
    ]) {
      expect(within(editor).getByText(fact)).toBeVisible();
    }
  });

  it('keeps OpenRouter listed but disabled until its live check runs', async () => {
    const { editor } = await openAddForm();
    expect(
      within(editor).getByRole('option', { name: 'OpenRouter (not yet checked with Golem)' })
    ).toBeDisabled();
  });

  it('drops a field’s from-preset mark once the user edits it', async () => {
    const { editor } = await openAddForm();
    await pick(editor, 'commandcode');

    const endpoint = within(editor).getByLabelText('Endpoint');
    await userEvent.type(endpoint, '/eu');
    expect(endpoint).not.toHaveAccessibleDescription(/from preset/);
    await userEvent.selectOptions(within(editor).getByLabelText('API format'), 'ollama');
    expect(within(editor).getByLabelText('API format')).not.toHaveAccessibleDescription(
      /from preset/
    );

    expect(within(editor).getByLabelText('Provider name')).toHaveAccessibleDescription(
      /from preset/
    );
    expect(within(editor).getAllByText('from preset')).toHaveLength(1);
  });

  it('clears the filled name and endpoint when Custom is picked again', async () => {
    const { editor } = await openAddForm();
    await pick(editor, 'openai');
    await pick(editor, CUSTOM_PRESET_ID);

    expect(within(editor).getByLabelText('Provider name')).toHaveValue('');
    expect(within(editor).getByLabelText('Endpoint')).toHaveValue('');
    expect(within(editor).queryByText('from preset')).not.toBeInTheDocument();
  });

  it('never carries a typed key across to another preset’s provider', async () => {
    const { editor, onStage, keys } = await openAddForm();
    await pick(editor, 'commandcode');
    await userEvent.type(within(editor).getByLabelText('New API key'), 'sk-commandcode');
    await pick(editor, 'openai');

    expect(within(editor).getByLabelText('New API key')).toHaveValue('');
    await stage();
    expect(keys.size).toBe(0);
    expect(onStage).toHaveBeenCalledWith(
      [
        {
          kind: 'provider-add',
          name: 'openai',
          endpoint: presetById('openai').endpoint,
          apiFormat: 'openai-compat',
        },
      ],
      []
    );
  });

  it('stages the preset’s values as one provider add', async () => {
    const { editor, onStage } = await openAddForm();
    await pick(editor, 'ollama');
    await stage();

    expect(onStage).toHaveBeenCalledWith(
      [
        {
          kind: 'provider-add',
          name: 'ollama',
          endpoint: presetById('ollama').endpoint,
          apiFormat: 'ollama',
        },
      ],
      []
    );
  });

  it('makes no network request when a preset is picked', async () => {
    (ReloadGolemSettings as jest.Mock).mockClear();
    const fetchSpy = jest.fn();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = fetchSpy;
    const open = jest.spyOn(XMLHttpRequest.prototype, 'open');
    try {
      const { editor } = await openAddForm();
      for (const preset of PROVIDER_PRESETS) {
        if (preset.disabledReason === undefined) await pick(editor, preset.id);
      }
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(open).not.toHaveBeenCalled();
      expect(ReloadGolemSettings).not.toHaveBeenCalled();
    } finally {
      globalThis.fetch = originalFetch;
      open.mockRestore();
    }
  });
});

describe('the key field’s wording (#322)', () => {
  it.each(['none', 'env', 'user_config', 'legacy'] as const)(
    'says the key is saved as plain text, with no commit warning, for a %s source',
    async (sourceOrigin) => {
      renderCard({ sourceOrigin });
      await openEditor();

      const key = screen.getByLabelText('New API key');
      expect(key).toHaveAccessibleDescription(
        /Saved in the credential store, not in models\.json\./
      );
      expect(key).not.toHaveAccessibleDescription(/commit/);
      expect(screen.queryByText(/literal value/)).not.toBeInTheDocument();
    }
  );

  it('refuses any key in a working-directory config with GO_LLM_CONFIG copy and removes KEY_COMMIT_WARNING', async () => {
    const { onStage, keys } = renderCard({
      sourceOrigin: 'working_directory',
      credentialStore: { backend: 'keychain', state: 'available' },
    });
    await openEditor();

    const copy =
      "Keys can't be added to a models.json found in the working directory. Point GO_LLM_CONFIG at it to store keys in Keychain.";
    expect(screen.getByText(copy)).toBeVisible();
    expect(screen.queryByText(/a commit can include this key/)).not.toBeInTheDocument();

    const key = screen.getByLabelText('New API key');
    await userEvent.click(key);
    await userEvent.paste('sk-blocked');
    await stage();
    expect(key).toHaveAttribute('aria-invalid', 'true');
    expect(keys.size).toBe(0);
    expect(onStage).not.toHaveBeenCalled();
  });

  it('carries the working-directory refusal copy into the Add provider form', async () => {
    renderCard({ providers: [], sourceOrigin: 'working_directory' });
    await userEvent.click(screen.getByRole('button', { name: 'Add provider' }));
    expect(screen.getByLabelText('New API key')).toHaveAccessibleDescription(
      /Point GO_LLM_CONFIG at it/
    );
  });

  it('takes the source from the loaded configuration', async () => {
    (ReloadGolemSettings as jest.Mock).mockResolvedValue({
      busy: false,
      projection: {
        state: 'ready',
        sourceOrigin: 'working_directory',
        revision: testRevision,
        readOnly: false,
        editable: true,
        routes: [],
        models: [],
        providers: [provider()],
        diagnostics: [],
      },
    });
    render(<GolemConfigWorkspace onClose={() => {}} />);
    await screen.findByTestId('provider-row-llama-swap');
    await openEditor();

    expect(screen.getByLabelText('New API key')).toHaveAccessibleDescription(
      /Point GO_LLM_CONFIG at it/
    );
  });

  it('shows destination copy for available, locked, and unavailable plus golem CLI note when store', async () => {
    const { unmount } = renderCard({
      credentialStore: { backend: 'keychain', state: 'available' },
    });
    await openEditor();
    expect(screen.getByText('Saved in Keychain, not in models.json.')).toBeVisible();
    expect(
      screen.getByText(
        'The golem command-line tool reads keys stored here once it supports the credential store (go-llm#690); file and environment keys work there today.'
      )
    ).toBeVisible();
    unmount();

    const r2 = renderCard({
      credentialStore: { backend: 'secret_service', state: 'locked' },
    });
    await openEditor();
    expect(
      screen.getByText('Saved in Secret Service. Your system may ask you to unlock it.')
    ).toBeVisible();
    r2.unmount();

    renderCard({
      credentialStore: { backend: 'secret_service', state: 'unavailable' },
    });
    await openEditor();
    expect(
      screen.getByText(
        'No credential store is available. This key will be written to models.json in plaintext.'
      )
    ).toBeVisible();
    expect(screen.queryByText(/go-llm#690/)).not.toBeInTheDocument();
  });

  it('shows reference copy and store precedence copy for ${...}, plus endpoint-change and inline clear confirmation copies', async () => {
    const storeProvider = provider({
      name: 'hosted',
      endpoint: 'https://api.example.com/v1',
      classification: 'remote',
      credentialState: 'available',
      credentialSource: 'store',
    });
    const { unmount } = renderCard({
      providers: [storeProvider],
      credentialStore: { backend: 'keychain', state: 'available' },
    });
    await openEditor('hosted');

    // Type ${...} on a store-backed provider.
    const key = screen.getByLabelText('New API key');
    await userEvent.click(key);
    await userEvent.paste('${OPENAI_API_KEY}');
    expect(
      screen.getByText(
        "A ${NAME} reference is read from Firn's environment. Opened from the Dock, Finder, the Start menu or an app launcher rather than a terminal, Firn may not see a variable your terminal has, and then Golem cannot load its configuration."
      )
    ).toBeVisible();
    expect(
      screen.getByText('The reference takes precedence; the key stored in Keychain is not deleted.')
    ).toBeVisible();

    // Edit endpoint on a store-backed provider.
    const ep = screen.getByLabelText('Endpoint');
    await userEvent.clear(ep);
    await userEvent.type(ep, 'https://api2.example.com/v1');
    expect(
      screen.getByText(
        'A stored key belongs to one endpoint. Add the key again for the new endpoint.'
      )
    ).toBeVisible();

    // Check Clear on store-backed provider -> inline stored-key confirmation copy.
    await userEvent.click(screen.getByLabelText('Clear the stored API key'));
    expect(
      screen.getByText(
        'This deletes the key from Keychain. Any configuration using this provider at https://api.example.com/v1 loses it.'
      )
    ).toBeVisible();
    unmount();

    // Check Clear on file-backed provider -> inline file-key confirmation copy.
    renderCard({
      providers: [hosted],
      credentialStore: { backend: 'keychain', state: 'available' },
    });
    await openEditor('hosted');
    await userEvent.click(screen.getByLabelText('Clear the stored API key'));
    expect(
      screen.getByText(
        'This removes the key from models.json. If Keychain holds a key for this provider and endpoint, Golem uses it afterwards; clear again to delete it.'
      )
    ).toBeVisible();
  });

  it('remove of a store-backed provider shows the unchecked delete checkbox and stages deleteStoredKey: true when checked', async () => {
    const storeProvider = provider({
      name: 'hosted',
      endpoint: 'https://api.example.com/v1',
      classification: 'remote',
      credentialState: 'available',
      credentialSource: 'store',
    });
    const { onStage } = renderCard({
      providers: [storeProvider],
      credentialStore: { backend: 'keychain', state: 'available' },
    });
    await openEditor('hosted');

    const checkbox = screen.getByRole('checkbox', {
      name: /Also delete the stored key from Keychain/i,
    });
    expect(checkbox).not.toBeChecked();
    await userEvent.click(checkbox);
    await userEvent.click(screen.getByRole('button', { name: 'Remove provider' }));

    expect(onStage).toHaveBeenCalledWith(
      [{ kind: 'provider-remove', name: 'hosted', deleteStoredKey: true }],
      ['provider-key:hosted']
    );
  });
});

describe('#435 key field: destination, notes and their descriptions', () => {
  const stored = provider({
    name: 'hosted',
    endpoint: 'https://api.example.com/v1',
    classification: 'remote',
    credentialState: 'available',
    credentialSource: 'store',
  });
  /** A Clear whose stored key the current state no longer proves. */
  const CONDITIONAL_CLEAR =
    'If Keychain holds a key for this provider and endpoint, this deletes it, and any configuration using this provider and endpoint loses it.';
  const typeKey = async (value: string) => {
    const key = screen.getByLabelText('New API key');
    await userEvent.click(key);
    await userEvent.paste(value);
    return key;
  };

  it('names the applied account in the deletion warnings while the endpoint is being edited', async () => {
    renderCard({
      providers: [stored],
      credentialStore: { backend: 'keychain', state: 'available' },
    });
    await openEditor('hosted');
    const endpoint = screen.getByLabelText('Endpoint');
    await userEvent.clear(endpoint);
    await userEvent.type(endpoint, 'https://other.example/v1');
    const clear = screen.getByLabelText('Clear the stored API key');
    await userEvent.click(clear);
    expect(clear).toHaveAccessibleDescription(expect.stringContaining(stored.endpoint));
    expect(
      screen.getByRole('checkbox', { name: /Also delete the stored key/ })
    ).toHaveAccessibleName(expect.stringContaining(stored.endpoint));
  });

  it('confirms clearing a key in a locked store with the stored-key copy, as the checkbox description', async () => {
    // A key found before the store re-locked keeps source store; Apply deletes it after an unlock prompt.
    renderCard({
      providers: [
        provider({ ...stored, credentialState: 'store_locked', credentialSource: 'store' }),
      ],
      credentialStore: { backend: 'keychain', state: 'locked' },
    });
    await openEditor('hosted');
    const clear = screen.getByLabelText('Clear the stored API key');
    await userEvent.click(clear);
    const copy =
      'This deletes the key from Keychain. Any configuration using this provider and endpoint loses it.';
    expect(screen.getByText(copy)).toBeVisible();
    expect(clear).toHaveAccessibleDescription(copy);
  });

  it.each([
    ['available' as const, 'Saved in Keychain, not in models.json.'],
    [
      'unavailable' as const,
      'No credential store is available. This key will be written to models.json in plaintext.',
    ],
  ])('drops the %s destination line while a ${NAME} reference is typed', async (state, line) => {
    renderCard({ providers: [hosted], credentialStore: { backend: 'keychain', state } });
    await openEditor('hosted');
    expect(screen.getByText(line)).toBeVisible();

    const key = await typeKey('${OPENAI_API_KEY}');
    expect(screen.queryByText(line)).toBeNull();
    expect(screen.queryByText(/go-llm#690/)).toBeNull();
    expect(key).toHaveAccessibleDescription(
      /^A \$\{NAME\} reference is read from Firn's environment\./
    );
  });

  it('describes the key input with the reference and precedence notes', async () => {
    renderCard({
      providers: [stored],
      credentialStore: { backend: 'keychain', state: 'available' },
    });
    await openEditor('hosted');
    const key = await typeKey('${OPENAI_API_KEY}');
    expect(key).toHaveAccessibleDescription(/Firn may not see a variable your terminal has/);
    expect(key).toHaveAccessibleDescription(
      /The reference takes precedence; the key stored in Keychain is not deleted\./
    );
  });

  it('describes the endpoint input with the stored-key caution', async () => {
    renderCard({
      providers: [stored],
      credentialStore: { backend: 'keychain', state: 'available' },
    });
    await openEditor('hosted');
    const endpoint = screen.getByLabelText('Endpoint');
    await userEvent.clear(endpoint);
    await userEvent.type(endpoint, 'https://api2.example.com/v1');
    expect(endpoint).toHaveAccessibleDescription(
      /A stored key belongs to one endpoint\. Add the key again for the new endpoint\./
    );
  });

  it('says an endpoint edit cancels a staged move to the store', async () => {
    const { onStage } = renderCard({
      providers: [provider({ ...hosted, keyMigratable: true })],
      changes: [{ kind: 'provider-key-migrate', name: 'hosted' }],
      credentialStore: { backend: 'keychain', state: 'available' },
    });
    await openEditor('hosted');
    const hint = 'Changing the endpoint cancels the move to Keychain.';
    expect(screen.queryByText(hint)).toBeNull();

    const endpoint = screen.getByLabelText('Endpoint');
    await userEvent.clear(endpoint);
    await userEvent.type(endpoint, 'https://api2.example.com/v1');
    expect(screen.getByText(hint)).toBeVisible();
    expect(endpoint).toHaveAccessibleDescription(new RegExp(hint.replace(/\./g, '\\.')));

    await stage();
    expect(onStage).toHaveBeenCalledWith(
      [{ kind: 'provider-update', name: 'hosted', endpoint: 'https://api2.example.com/v1' }],
      ['provider-key:hosted']
    );
  });

  it('counts bytes, not characters: a 2562-byte multibyte key is refused for the store and kept for the file', async () => {
    const value = 'é'.repeat(1281); // 1281 characters, 2562 UTF-8 bytes
    const storeRender = renderCard({
      credentialStore: { backend: 'keychain', state: 'available' },
    });
    await openEditor();
    const key = await typeKey(value);
    await stage();
    expect(key).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByText('This key is longer than Keychain allows (2560 bytes).')).toBeVisible();
    expect(storeRender.keys.size).toBe(0);
    storeRender.unmount();

    const fileRender = renderCard({
      credentialStore: { backend: 'keychain', state: 'unavailable' },
    });
    await openEditor();
    await typeKey(value);
    await stage();
    expect(fileRender.keys.get('llama-swap')).toBe(value);
  });

  it('refuses a ${NAME} reference in a working-directory config too', async () => {
    const { onStage, keys } = renderCard({
      sourceOrigin: 'working_directory',
      credentialStore: { backend: 'keychain', state: 'available' },
    });
    await openEditor();
    const key = await typeKey('${OPENAI_API_KEY}');
    await stage();
    expect(key).toHaveAttribute('aria-invalid', 'true');
    expect(keys.size).toBe(0);
    expect(onStage).not.toHaveBeenCalled();
  });

  it('cautions that the text outside a ${NAME} reference is saved in plaintext', async () => {
    renderCard({
      providers: [hosted],
      credentialStore: { backend: 'keychain', state: 'available' },
    });
    await openEditor('hosted');
    const caution = 'The text outside ${NAME} is saved in models.json in plaintext.';

    const key = await typeKey('sk-abc${SUFFIX}');
    expect(screen.getByText(caution)).toBeVisible();
    expect(key).toHaveAccessibleDescription(
      /The text outside \$\{NAME\} is saved in models\.json in plaintext\./
    );

    await userEvent.clear(key);
    await typeKey('${A}${B}');
    expect(screen.queryByText(caution)).toBeNull();
    expect(key).not.toHaveAccessibleDescription(/The text outside/);
  });

  it('keeps a staged stored-key delete visible while the store is unavailable, so it can be unchecked', async () => {
    const { onStage, rerender, props } = renderCard({
      providers: [stored],
      changes: [{ kind: 'provider-remove', name: 'hosted', deleteStoredKey: true }],
      credentialStore: { backend: 'keychain', state: 'unavailable' },
    });
    await openEditor('hosted');
    const box = screen.getByRole('checkbox', { name: /Also delete the stored key from Keychain/ });
    expect(box).toBeChecked();

    await userEvent.click(box);
    expect(onStage).toHaveBeenLastCalledWith(
      [{ kind: 'provider-remove', name: 'hosted' }],
      ['provider-key:hosted']
    );
    // The draft now holds the removal without the delete.
    rerender(<ProvidersCard {...props} changes={[{ kind: 'provider-remove', name: 'hosted' }]} />);
    expect(screen.getByRole('checkbox', { name: /Also delete the stored key from Keychain/ })).toBe(
      box
    );
    expect(box).toHaveFocus();
    expect(box).not.toBeChecked();
  });

  it('offers no stored-key delete on a removal while the store is unavailable', async () => {
    const { onStage } = renderCard({
      providers: [stored],
      credentialStore: { backend: 'keychain', state: 'unavailable' },
    });
    await openEditor('hosted');
    expect(screen.queryByRole('checkbox', { name: /Also delete the stored key/ })).toBeNull();

    await userEvent.click(screen.getByRole('button', { name: 'Remove provider' }));
    expect(onStage).toHaveBeenLastCalledWith(
      [{ kind: 'provider-remove', name: 'hosted' }],
      ['provider-key:hosted']
    );
  });

  it('re-stages a staged removal as soon as its delete box changes', async () => {
    const { onStage } = renderCard({
      providers: [stored],
      changes: [{ kind: 'provider-remove', name: 'hosted', deleteStoredKey: true }],
      credentialStore: { backend: 'keychain', state: 'available' },
    });
    await openEditor('hosted');
    const box = screen.getByRole('checkbox', { name: /Also delete the stored key from Keychain/ });
    expect(box).toBeChecked();

    await userEvent.click(box);
    expect(onStage).toHaveBeenLastCalledWith(
      [{ kind: 'provider-remove', name: 'hosted' }],
      ['provider-key:hosted']
    );
    await userEvent.click(box);
    expect(onStage).toHaveBeenLastCalledWith(
      [{ kind: 'provider-remove', name: 'hosted', deleteStoredKey: true }],
      ['provider-key:hosted']
    );
  });

  it('says nothing about a dropped key while Clear is checked', async () => {
    renderCard({
      providers: [hosted],
      changes: [{ kind: 'provider-key-set', name: 'hosted' }],
      credentialStore: { backend: 'keychain', state: 'available' },
    });
    await openEditor('hosted');
    const endpoint = screen.getByLabelText('Endpoint');
    await userEvent.clear(endpoint);
    await userEvent.type(endpoint, 'https://api2.example.com/v1');
    const caution =
      'Changing the endpoint drops the key you typed. Type it again for the new endpoint.';
    expect(screen.getByText(caution)).toBeVisible();

    await userEvent.click(screen.getByLabelText('Clear the stored API key'));
    expect(screen.queryByText(caution)).toBeNull();
    expect(endpoint).not.toHaveAccessibleDescription(/drops the key you typed/);
  });

  it.each([
    ['in the store', { credentialState: 'available', credentialSource: 'store' }, 'available'],
    ['in a locked store', { credentialState: 'store_locked', credentialSource: 'store' }, 'locked'],
  ] as const)(
    'offers Clear for a key known to be %s, with the stored-key confirmation',
    async (_where, credential, state) => {
      const { onStage } = renderCard({
        providers: [provider({ ...stored, ...credential })],
        credentialStore: { backend: 'keychain', state },
      });
      await openEditor('hosted');
      const clear = screen.getByLabelText('Clear the stored API key');
      await userEvent.click(clear);
      expect(clear).toHaveAccessibleDescription(
        'This deletes the key from Keychain. Any configuration using this provider and endpoint loses it.'
      );
      await stage();
      expect(onStage).toHaveBeenLastCalledWith(
        [{ kind: 'provider-key-clear', name: 'hosted' }],
        ['provider:hosted']
      );
    }
  );

  it.each([
    ['the store is unavailable', { credentialState: 'store_unavailable' }, 'unavailable'],
    ['no key was found', { credentialState: 'none' }, 'available'],
    // A locked store is projected from a probe, without a read: no key is known.
    ['the store is locked and no key was read', { credentialState: 'store_locked' }, 'locked'],
  ] as const)(
    'offers no Clear for a provider with no file or reference key when %s',
    async (_when, credential, state) => {
      renderCard({
        providers: [provider({ ...stored, credentialSource: 'none', ...credential })],
        credentialStore: { backend: 'keychain', state },
      });
      await openEditor('hosted');
      expect(screen.queryByLabelText('Clear the stored API key')).toBeNull();
    }
  );

  it('keeps a staged Clear reachable on a provider whose key is no longer known', async () => {
    renderCard({
      providers: [provider({ ...stored, credentialSource: 'none', credentialState: 'none' })],
      changes: [{ kind: 'provider-key-clear', name: 'hosted' }],
      credentialStore: { backend: 'keychain', state: 'available' },
    });
    await openEditor('hosted');
    expect(screen.getByLabelText('Clear the stored API key')).toBeChecked();
  });

  it('keeps a staged Clear reachable on a locked store with no key read, with no stored-key claim', async () => {
    const { onStage } = renderCard({
      providers: [
        provider({ ...stored, credentialSource: 'none', credentialState: 'store_locked' }),
      ],
      changes: [{ kind: 'provider-key-clear', name: 'hosted' }],
      credentialStore: { backend: 'keychain', state: 'locked' },
    });
    await openEditor('hosted');
    const clear = screen.getByLabelText('Clear the stored API key');
    expect(clear).toBeChecked();
    expect(clear).not.toHaveAccessibleDescription(/deletes the key from Keychain/);
    expect(clear).toHaveAccessibleDescription(CONDITIONAL_CLEAR);

    await userEvent.click(clear);
    await stage();
    expect(onStage).toHaveBeenLastCalledWith([], ['provider:hosted', 'provider-key:hosted']);
  });

  it('keeps a checked, focused Clear across a repaint that no longer finds the key, and Done sends it', async () => {
    const { onStage, rerender, props } = renderCard({
      providers: [stored],
      credentialStore: { backend: 'keychain', state: 'available' },
    });
    await openEditor('hosted');
    const clear = screen.getByLabelText('Clear the stored API key');
    await userEvent.click(clear);

    // A credential-column refresh: the store now reads unavailable.
    rerender(
      <ProvidersCard
        {...props}
        providers={[
          provider({ ...stored, credentialSource: 'none', credentialState: 'store_unavailable' }),
        ]}
        credentialStore={{ backend: 'keychain', state: 'unavailable' }}
      />
    );
    expect(screen.getByLabelText('Clear the stored API key')).toBe(clear);
    expect(clear).toHaveFocus();
    expect(clear).toBeChecked();

    await stage();
    expect(onStage).toHaveBeenLastCalledWith(
      [{ kind: 'provider-key-clear', name: 'hosted' }],
      ['provider:hosted']
    );
  });

  it('warns, conditionally, on a latched Clear checked after a repaint no longer proves a stored key', async () => {
    const { rerender, props } = renderCard({
      providers: [stored],
      credentialStore: { backend: 'keychain', state: 'available' },
    });
    await openEditor('hosted');
    rerender(
      <ProvidersCard
        {...props}
        providers={[
          provider({ ...stored, credentialSource: 'none', credentialState: 'store_unavailable' }),
        ]}
        credentialStore={{ backend: 'keychain', state: 'unavailable' }}
      />
    );
    const clear = screen.getByLabelText('Clear the stored API key');
    await userEvent.click(clear);
    expect(screen.getByText(CONDITIONAL_CLEAR)).toBeVisible();
    expect(clear).toHaveAccessibleDescription(CONDITIONAL_CLEAR);
  });

  it('keeps a ticked stored-key delete across a repaint that reads the store unavailable, and Remove sends it', async () => {
    const { onStage, rerender, props } = renderCard({
      providers: [stored],
      credentialStore: { backend: 'keychain', state: 'available' },
    });
    await openEditor('hosted');
    const box = screen.getByRole('checkbox', { name: /Also delete the stored key from Keychain/ });
    await userEvent.click(box);

    rerender(
      <ProvidersCard
        {...props}
        providers={[
          provider({ ...stored, credentialSource: 'none', credentialState: 'store_unavailable' }),
        ]}
        credentialStore={{ backend: 'keychain', state: 'unavailable' }}
      />
    );
    expect(screen.getByRole('checkbox', { name: /Also delete the stored key from Keychain/ })).toBe(
      box
    );
    expect(box).toHaveFocus();
    expect(box).toBeChecked();

    await userEvent.click(screen.getByRole('button', { name: 'Remove provider' }));
    expect(onStage).toHaveBeenLastCalledWith(
      [{ kind: 'provider-remove', name: 'hosted', deleteStoredKey: true }],
      ['provider-key:hosted']
    );
  });

  it('confirms clearing a key from a working-directory models.json without naming the store as a fallback', async () => {
    renderCard({
      providers: [hosted],
      sourceOrigin: 'working_directory',
      credentialStore: { backend: 'keychain', state: 'available' },
    });
    await openEditor('hosted');
    const clear = screen.getByLabelText('Clear the stored API key');
    await userEvent.click(clear);
    expect(clear).toHaveAccessibleDescription(
      'This removes the key from models.json. A models.json in the folder Firn was started from never uses Keychain, so this provider has no key afterwards.'
    );
  });

  it.each([
    ['locked' as const, 'store'],
    // Unchecked shows the store as the destination, so Apply asks for the store.
    ['unchecked' as const, 'store'],
    ['unavailable' as const, 'file'],
  ])(
    'records the destination shown when a literal is staged while the store is %s',
    async (state, destination) => {
      const vault = new KeyVault(new Map());
      renderCard({ vault, credentialStore: { backend: 'keychain', state } });
      await openEditor();
      await typeKey('sk-literal');
      await stage();
      expect(vault.literalDestinations()).toEqual(new Map([['llama-swap', destination]]));
    }
  );

  it('keeps a key typed under the plaintext warning going to the file, and says so, when the store returns before Done', async () => {
    const vault = new KeyVault(new Map());
    const { rerender, props } = renderCard({
      vault,
      credentialStore: { backend: 'keychain', state: 'unavailable' },
    });
    await openEditor();
    await typeKey('sk-literal');
    rerender(
      <ProvidersCard {...props} credentialStore={{ backend: 'keychain', state: 'available' }} />
    );
    const copy =
      'Firn no longer finds Keychain unavailable. This key still goes to models.json in plaintext, as shown when you typed it: unless Keychain is unavailable again when you Apply, Apply stops without saving anything, and you enter this key again. To save it in Keychain instead, clear this field and type it again.';
    expect(screen.getByLabelText('New API key')).toHaveAccessibleDescription(copy);
    await stage();
    expect(vault.literalDestinations()).toEqual(new Map([['llama-swap', 'file']]));
  });

  it('gives a literal pasted over a reference the destination shown then, not the one shown when the reference was typed', async () => {
    const vault = new KeyVault(new Map());
    const { rerender, props } = renderCard({
      vault,
      credentialStore: { backend: 'keychain', state: 'locked' },
    });
    await openEditor();
    const field = await typeKey('${MY_KEY}');
    rerender(
      <ProvidersCard {...props} credentialStore={{ backend: 'keychain', state: 'unavailable' }} />
    );
    await userEvent.tripleClick(field);
    await userEvent.paste('sk-literal');
    expect(field).toHaveValue('sk-literal');
    expect(field).toHaveAccessibleDescription(PLAINTEXT_HINT);
    await stage();
    expect(vault.literalDestinations()).toEqual(new Map([['llama-swap', 'file']]));
  });

  it('drops the destination a lone `$` took once the reference is typed out, character by character', async () => {
    const vault = new KeyVault(new Map());
    const { rerender, props } = renderCard({
      vault,
      credentialStore: { backend: 'keychain', state: 'locked' },
    });
    await openEditor();
    const field = screen.getByLabelText('New API key');
    // `$` alone is a literal, shown going to Keychain; `${` makes it a reference.
    await userEvent.type(field, '${{MY_KEY}');
    expect(field).toHaveValue('${MY_KEY}');
    rerender(
      <ProvidersCard {...props} credentialStore={{ backend: 'keychain', state: 'unavailable' }} />
    );
    await userEvent.tripleClick(field);
    await userEvent.paste('sk-literal');
    expect(field).toHaveAccessibleDescription(PLAINTEXT_HINT);
    await stage();
    expect(vault.literalDestinations()).toEqual(new Map([['llama-swap', 'file']]));
  });

  it('announces where a literal goes when it replaces a reference, from a region mounted throughout', async () => {
    renderCard({ credentialStore: { backend: 'keychain', state: 'unavailable' } });
    await openEditor();
    const field = screen.getByLabelText('New API key');
    const hintId = field.getAttribute('aria-describedby')?.split(' ')[0] ?? '';
    const hint = document.getElementById(hintId);
    expect(hint).toHaveAttribute('aria-live', 'polite');
    expect(hint).toHaveTextContent(PLAINTEXT_HINT);

    await userEvent.click(field);
    await userEvent.paste('${MY_KEY}');
    // Hidden while the reference stands, but the same live node stays mounted.
    expect(hint).toBeInTheDocument();
    expect(hint).toBeEmptyDOMElement();
    expect(field).not.toHaveAccessibleDescription(expect.stringContaining('plaintext'));

    await userEvent.tripleClick(field);
    await userEvent.paste('sk-literal');
    expect(document.getElementById(hintId)).toBe(hint);
    expect(hint).toHaveTextContent(PLAINTEXT_HINT);
  });

  it('says what Apply does with a key typed before Firn has checked the store', async () => {
    renderCard({
      providers: [
        provider({ ...stored, credentialState: 'store_unchecked', credentialSource: 'none' }),
      ],
      credentialStore: { backend: 'secret_service', state: 'unchecked' },
    });
    await openEditor('hosted');
    const copy =
      'Firn has not checked Secret Service yet. If it is not available when you Apply, Apply stops without saving anything, and you enter this key again.';
    expect(screen.getByText(copy)).toBeVisible();
    const escaped = copy.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    expect(screen.getByLabelText('New API key')).toHaveAccessibleDescription(
      new RegExp(`^${escaped}`)
    );
  });

  it('offers no Clear and claims no stored key for a provider whose stored key Firn has not looked up', async () => {
    renderCard({
      providers: [
        provider({ ...stored, credentialState: 'store_unchecked', credentialSource: 'none' }),
      ],
      credentialStore: { backend: 'keychain', state: 'unchecked' },
    });
    await openEditor('hosted');
    expect(screen.queryByLabelText('Clear the stored API key')).toBeNull();
    expect(screen.queryByRole('checkbox', { name: /Also delete the stored key/ })).toBeNull();

    const endpoint = screen.getByLabelText('Endpoint');
    await userEvent.type(endpoint, '-moved');
    await typeKey('${OPENAI_API_KEY}');
    expect(screen.queryByText(/stored key belongs to one endpoint/)).toBeNull();
    expect(screen.queryByText(/key stored in Keychain/)).toBeNull();
  });
});
