import { useState, type ComponentProps } from 'react';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ProvidersCard } from '../../../components/GolemConfig/ProvidersCard';
import type { ProviderProjection } from '../../../types/golem';
import { KeyVault, changeStableID, type Change } from '../../../types/golemConfig';
import { expectSpansMatchHeaders, headerLabels } from '../../helpers/tableHeaders';

const provider: ProviderProjection = {
  name: 'llama-swap',
  endpoint: 'http://127.0.0.1:9292/v1',
  classification: 'local',
  apiFormat: 'openai-compat',
  credentialState: 'none',
  credentialSource: 'none',
  keyMigratable: false,
};

const cardProps = (over: Partial<ComponentProps<typeof ProvidersCard>> = {}) => ({
  providers: [provider],
  usage: new Map<string, readonly string[]>(),
  usedProviders: [],
  changes: [] as Change[],
  rows: new Map(),
  diagnostics: [],
  vault: new KeyVault(new Map<string, string>()),
  editable: true,
  sourceOrigin: 'user_config' as const,
  onStage: () => {},
  onUnstagedChange: () => {},
  ...over,
});

describe('usage and change trace (ruling 7)', () => {
  it('says which routes use each provider', () => {
    render(
      <ProvidersCard {...cardProps({ usage: new Map([['llama-swap', ['agent', 'chat']]]) })} />
    );
    expect(
      within(screen.getByTestId('provider-row-llama-swap')).getByText('used by agent, chat')
    ).toBeInTheDocument();
  });

  it('marks an unrouted provider', () => {
    render(<ProvidersCard {...cardProps()} />);
    expect(
      within(screen.getByTestId('provider-row-llama-swap')).getByText('not routed')
    ).toBeInTheDocument();
  });

  it('names the applied endpoint under a staged endpoint change', () => {
    const staged: Change = {
      kind: 'provider-update',
      name: 'llama-swap',
      endpoint: 'https://new.example/v1',
    };
    render(
      <ProvidersCard
        {...cardProps({
          changes: [staged],
          rows: new Map([
            [
              'llama-swap',
              { modified: true, keyStaged: false, needsReview: false, affected: false },
            ],
          ]),
        })}
      />
    );
    const row = screen.getByTestId('provider-row-llama-swap');
    expect(row).toHaveAttribute('data-changed', 'true');
    expect(within(row).getByText('https://new.example/v1')).toBeInTheDocument();
    expect(within(row).getByText(/^was$/i).parentElement).toHaveTextContent(
      `was ${provider.endpoint}`
    );
  });

  it('shows a staged endpoint as Pending, never the stale classification', () => {
    const staged: Change = {
      kind: 'provider-update',
      name: 'llama-swap',
      endpoint: 'https://remote.example/v1',
    };
    render(
      <ProvidersCard
        {...cardProps({
          changes: [staged],
          rows: new Map([
            [
              'llama-swap',
              { modified: true, keyStaged: false, needsReview: false, affected: false },
            ],
          ]),
        })}
      />
    );
    const row = screen.getByTestId('provider-row-llama-swap');
    expect(within(row).getByText('Pending')).toBeInTheDocument();
    expect(within(row).queryByText('Local')).toBeNull();
    expect(within(row).getByText('openai-compat')).toBeInTheDocument(); // the Type sub-line survives
  });

  it.each([
    ['store', 'available', 'Checked after Apply'],
    ['none', 'store_locked', 'Checked after Apply'],
    ['none', 'store_unchecked', 'Checked after Apply'],
    ['none', 'none', 'Checked after Apply'],
    ['file', 'available', 'File'],
    ['env', 'available', 'Environment'],
    ['none', 'store_skipped', 'No key (store not used for ./models.json)'],
  ] as const)(
    'shows the key for a staged endpoint when the old source and state were %s/%s',
    (source, state, label) => {
      const onRetryCredentials = jest.fn();
      render(
        <ProvidersCard
          {...cardProps({
            providers: [{ ...provider, credentialSource: source, credentialState: state }],
            sourceOrigin: state === 'store_skipped' ? 'working_directory' : 'user_config',
            credentialStore: { backend: 'keychain', state: 'available' },
            changes: [
              { kind: 'provider-update', name: provider.name, endpoint: 'https://new.example/v1' },
            ],
            onRetryCredentials,
          })}
        />
      );
      const row = within(screen.getByTestId('provider-row-llama-swap'));
      expect(row.getByText(label)).toBeVisible();
      expect(row.queryByRole('button', { name: /Retry|Check/ })).toBeNull();
    }
  );

  it('keeps the new account pending when another account has been checked', () => {
    const checked = {
      ...provider,
      credentialSource: 'store' as const,
      credentialState: 'available' as const,
    };
    const added = {
      ...provider,
      name: 'new-provider',
      credentialSource: 'none' as const,
      credentialState: 'none' as const,
    };
    const props = cardProps({
      stagedProviders: [added],
      changes: [
        {
          kind: 'provider-add',
          name: added.name,
          endpoint: added.endpoint,
          apiFormat: 'openai-compat',
        },
      ],
      credentialStore: { backend: 'keychain', state: 'available' },
    });
    const { rerender } = render(<ProvidersCard {...props} />);
    const staged = within(screen.getByTestId('provider-row-new-provider'));
    expect(staged.getByText('Checked after Apply')).toBeVisible();
    rerender(<ProvidersCard {...props} providers={[checked]} />);
    expect(staged.getByText('Checked after Apply')).toBeVisible();
    expect(staged.queryByText('No key')).toBeNull();
    expect(
      within(screen.getByTestId('provider-row-llama-swap')).getByText('Keychain')
    ).toBeVisible();
  });

  it('leaves a jump inert while the card cannot be edited', () => {
    // [A1] The shared boundary: a standing request must never open editable controls.
    const { rerender } = render(
      <ProvidersCard {...cardProps({ editable: false, focusRequest: null })} />
    );
    rerender(
      <ProvidersCard
        {...cardProps({
          editable: false,
          focusRequest: { changeId: 'provider:llama-swap', nonce: 1 },
        })}
      />
    );
    expect(screen.queryByRole('group', { name: 'Edit provider llama-swap' })).toBeNull();
  });
});

it('keeps an unstaged provider edit mounted when Edit is clicked again', async () => {
  const onUnstagedChange = jest.fn();
  render(
    <ProvidersCard
      sourceOrigin="user_config"
      providers={[provider]}
      usedProviders={[]}
      changes={[]}
      rows={new Map()}
      usage={new Map()}
      diagnostics={[]}
      vault={new KeyVault(new Map<string, string>())}
      editable
      onStage={() => {}}
      onUnstagedChange={onUnstagedChange}
    />
  );

  const edit = screen.getByRole('button', { name: 'Edit provider llama-swap' });
  await userEvent.click(edit);
  const editor = screen.getByRole('group', { name: 'Edit provider llama-swap' });
  const endpoint = screen.getByLabelText('Endpoint');
  await userEvent.type(endpoint, '-draft');
  expect(onUnstagedChange).toHaveBeenLastCalledWith('applied:llama-swap', true);

  // [C6] Re-query: expanding wrapped the row in a rowgroup with a different React
  // key, so the node captured above is detached and clicking it reaches nothing.
  const reopened = screen.getByRole('button', { name: 'Edit provider llama-swap' });
  await userEvent.click(reopened);

  expect(reopened).toHaveAttribute('aria-expanded', 'true');
  expect(editor).toHaveFocus();
  expect(screen.getByLabelText('Endpoint')).toBe(endpoint);
  expect(endpoint).toHaveValue('http://127.0.0.1:9292/v1-draft');
});

it('returns focus to the header button when the add form is cancelled', async () => {
  // [F6] Cancel unmounts the form, so without an explicit target focus falls to <body>
  // and a keyboard user restarts from the top of the document.
  render(<ProvidersCard {...cardProps({ providers: [] })} />);
  const add = screen.getByRole('button', { name: 'Add provider' });
  expect(add).toHaveAttribute('id', 'golem-provider-add-button');
  await userEvent.click(add);
  await userEvent.click(
    within(screen.getByRole('group', { name: 'Add a provider' })).getByRole('button', {
      name: 'Cancel',
    })
  );
  expect(screen.queryByRole('group', { name: 'Add a provider' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Add provider' })).toHaveFocus();
});

it('closes the add form on Done and returns focus to the header button', async () => {
  const onStage = jest.fn();
  render(<ProvidersCard {...cardProps({ providers: [], onStage })} />);
  await userEvent.click(screen.getByRole('button', { name: 'Add provider' }));
  await userEvent.type(screen.getByLabelText('Provider name'), 'extra');
  await userEvent.type(screen.getByLabelText('Endpoint'), 'https://extra.example.com/v1');
  await userEvent.click(screen.getByRole('button', { name: 'Done' }));

  expect(onStage).toHaveBeenCalledTimes(1);
  expect(onStage.mock.calls[0][0]).toEqual([
    {
      kind: 'provider-add',
      name: 'extra',
      endpoint: 'https://extra.example.com/v1',
      apiFormat: 'openai-compat',
    },
  ]);
  expect(screen.queryByRole('group', { name: 'Add a provider' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Add provider' })).toHaveFocus();
});

it('closes the editor on Done and returns focus to its Edit button', async () => {
  // Done stages and is finished: an editor left open beside its own staged
  // change, with Done greyed, read as if nothing had happened.
  const onStage = jest.fn();
  render(<ProvidersCard {...cardProps({ onStage })} />);
  await userEvent.click(screen.getByRole('button', { name: 'Edit provider llama-swap' }));
  await userEvent.selectOptions(screen.getByLabelText('API format'), 'ollama');
  await userEvent.click(screen.getByRole('button', { name: 'Done' }));

  expect(onStage).toHaveBeenCalledWith(
    [{ kind: 'provider-update', name: 'llama-swap', apiFormat: 'ollama' }],
    expect.any(Array)
  );
  expect(screen.queryByRole('group', { name: 'Edit provider llama-swap' })).toBeNull();
  const edit = screen.getByRole('button', { name: 'Edit provider llama-swap' });
  expect(edit).toHaveAttribute('aria-expanded', 'false');
  expect(edit).toHaveFocus();
});

it('returns Done focus to the same staged add after restaging moves it in the list', async () => {
  // Staged strips take positional ids, and restaging an add moves it to the end
  // of the draft: an id resolved before the restage would name the next strip.
  const staged = (name: string): ProviderProjection => ({
    ...provider,
    name,
    endpoint: `http://${name}.local/v1`,
  });
  function Harness() {
    const [changes, setChanges] = useState<Change[]>([
      { kind: 'provider-add', name: 'alpha', endpoint: 'http://alpha.local/v1' },
      { kind: 'provider-add', name: 'beta', endpoint: 'http://beta.local/v1' },
    ]);
    const onStage = (next: Change[], drop: string[]) => {
      const replaced = new Set([...next.map(changeStableID), ...drop]);
      setChanges((current) => [
        ...current.filter((change) => !replaced.has(changeStableID(change))),
        ...next,
      ]);
    };
    const adds = changes.filter((change) => change.kind === 'provider-add');
    return (
      <ProvidersCard
        {...cardProps({
          providers: [],
          stagedProviders: adds.map((change) => staged(change.name)),
          changes,
          onStage,
        })}
      />
    );
  }
  render(<Harness />);

  await userEvent.click(screen.getByRole('button', { name: 'Edit provider alpha' }));
  await userEvent.selectOptions(screen.getByLabelText('API format'), 'ollama');
  await userEvent.click(screen.getByRole('button', { name: 'Done' }));

  expect(screen.getAllByTestId(/^provider-row-/).map((row) => row.dataset.testid)).toEqual([
    'provider-row-beta',
    'provider-row-alpha',
  ]);
  expect(screen.getByRole('button', { name: 'Edit provider alpha' })).toHaveFocus();
});

it('opens and closes an applied strip and a staged add of the same name separately', async () => {
  // A profile_source reload that keeps the draft can leave both strips under one
  // name. Keyed on the name, Edit opened both, and Done on one closed both,
  // discarding the other's unstaged edit.
  const onUnstagedChange = jest.fn();
  render(
    <ProvidersCard
      {...cardProps({
        stagedProviders: [{ ...provider, endpoint: 'http://staged.local/v1' }],
        changes: [{ kind: 'provider-add', name: 'llama-swap', endpoint: 'http://staged.local/v1' }],
        onUnstagedChange,
      })}
    />
  );
  const [appliedEdit] = screen.getAllByRole('button', { name: 'Edit provider llama-swap' });
  await userEvent.click(appliedEdit);
  expect(screen.getAllByRole('group', { name: /provider llama-swap/ })).toHaveLength(1);
  const appliedEndpoint = screen.getByLabelText('Endpoint');
  await userEvent.type(appliedEndpoint, '-draft');
  const typed = (appliedEndpoint as HTMLInputElement).value;

  await userEvent.click(screen.getAllByRole('button', { name: 'Edit provider llama-swap' })[1]);
  const staged = screen.getByRole('group', { name: 'Staged provider llama-swap' });
  await userEvent.selectOptions(within(staged).getByLabelText('API format'), 'ollama');
  await userEvent.click(within(staged).getByRole('button', { name: 'Done' }));

  expect(screen.queryByRole('group', { name: 'Staged provider llama-swap' })).toBeNull();
  expect(screen.getByRole('group', { name: 'Edit provider llama-swap' })).toBeInTheDocument();
  expect(appliedEndpoint).toBeInTheDocument();
  expect(appliedEndpoint).toHaveValue(typed);
  // The applied editor still holds the Apply gate: the staged row reports apart.
  const appliedReports = onUnstagedChange.mock.calls.filter(
    ([key]) => key === 'applied:llama-swap'
  );
  expect(appliedReports.at(-1)).toEqual(['applied:llama-swap', true]);
});

describe('an applied provider and a staged add of the same name', () => {
  const sameName = {
    stagedProviders: [{ ...provider, endpoint: 'http://staged.local/v1' }],
    changes: [
      { kind: 'provider-add', name: 'llama-swap', endpoint: 'http://staged.local/v1' },
    ] as Change[],
  };

  it('seeds the applied editor from the applied provider, never from the add', async () => {
    // Seeded from the add, a format-only Done on the applied row would stage the
    // add's endpoint as an update, even after the add is unstaged.
    render(<ProvidersCard {...cardProps(sameName)} />);
    await userEvent.click(screen.getAllByRole('button', { name: 'Edit provider llama-swap' })[0]);
    const applied = screen.getByRole('group', { name: 'Edit provider llama-swap' });
    expect(within(applied).getByLabelText('Endpoint')).toHaveValue('http://127.0.0.1:9292/v1');
  });

  it('opens the staged strip from its new-provider chip', async () => {
    render(
      <ProvidersCard
        {...cardProps({ ...sameName, focusRequest: { changeId: 'provider:llama-swap', nonce: 1 } })}
      />
    );
    expect(
      await screen.findByRole('group', { name: 'Staged provider llama-swap' })
    ).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'Edit provider llama-swap' })).toBeNull();
  });
});

it('keeps an unstaged provider addition mounted when Add provider is clicked again', async () => {
  render(
    <ProvidersCard
      providers={[]}
      usedProviders={[]}
      changes={[]}
      rows={new Map()}
      usage={new Map()}
      diagnostics={[]}
      vault={new KeyVault(new Map<string, string>())}
      editable
      sourceOrigin="user_config"
      onStage={() => {}}
      onUnstagedChange={() => {}}
    />
  );

  const add = screen.getByRole('button', { name: 'Add provider' });
  await userEvent.click(add);
  const editor = screen.getByRole('group', { name: 'Add a provider' });
  const name = screen.getByLabelText('Provider name');
  await userEvent.type(name, 'draft-provider');
  expect(screen.getByRole('button', { name: 'Done' })).toBeEnabled();

  await userEvent.click(add);

  expect(add).toHaveAttribute('aria-expanded', 'true');
  expect(editor).toHaveFocus();
  expect(screen.getByLabelText('Provider name')).toBe(name);
  expect(name).toHaveValue('draft-provider');
});

it('keeps an applied strip and a staged add of the same name apart', async () => {
  // [K6] A profile-source conflict reload keeps the draft, so a staged `provider-add`
  // can meet an applied provider of the SAME name. Keyed on the name alone, the two
  // strips collided: React reused one node for both and the second Edit reached the
  // first editor. The strip's own `editorId` is what distinguishes them.
  // React is the only witness that two siblings shared a key, and it reports it
  // through console.error — so that is what this asserts on.
  const errors = jest.spyOn(console, 'error').mockImplementation(() => {});
  render(
    <ProvidersCard
      {...cardProps({
        providers: [provider],
        stagedProviders: [{ ...provider, endpoint: 'http://127.0.0.1:9999/v1' }],
        changes: [
          { kind: 'provider-add', name: provider.name, endpoint: 'http://127.0.0.1:9999/v1' },
        ],
      })}
    />
  );
  expect(screen.getAllByTestId('provider-row-llama-swap')).toHaveLength(2);
  // Only the staged strip can be unstaged, so it is the one that owns that control.
  const [applied, staged] = screen.getAllByTestId('provider-row-llama-swap');
  expect(within(applied).queryByRole('button', { name: /Unstage/ })).toBeNull();
  expect(within(staged).getByRole('button', { name: /Unstage/ })).toBeInTheDocument();
  expect(applied).toHaveAttribute('id', 'golem-provider-editor-0-row');
  expect(staged).toHaveAttribute('id', 'golem-provider-staged-editor-0-row');

  await userEvent.click(within(staged).getByRole('button', { name: /Edit provider/ }));
  // The staged strip has no applied row underneath it, which is what makes its editor
  // the STAGED one — and proves the click did not reach the applied strip's editor.
  expect(screen.getByRole('group', { name: 'Staged provider llama-swap' })).toHaveAttribute(
    'id',
    'golem-provider-staged-editor-0'
  );
  const reported = errors.mock.calls.map((call) => call.join(' ')).join('\n');
  errors.mockRestore();
  expect(reported).not.toContain('same key');
});

it('keeps a later staged strip mounted when an earlier one is unstaged', async () => {
  // [N2] The strips were keyed on the POSITIONAL editor id, so unstaging the first
  // staged add shifted every later index — React remounted the next strip and its
  // open editor's unstaged endpoint was silently discarded (§4.6a). The key is the
  // list plus the name now, so the surviving strip keeps its identity.
  const staged = (name: string, endpoint: string): ProviderProjection => ({
    ...provider,
    name,
    endpoint,
  });
  const adds: Change[] = [
    { kind: 'provider-add', name: 'alpha', endpoint: 'http://alpha.local/v1' },
    { kind: 'provider-add', name: 'beta', endpoint: 'http://beta.local/v1' },
  ];
  const onStage = jest.fn();
  const { rerender } = render(
    <ProvidersCard
      {...cardProps({
        providers: [],
        stagedProviders: [
          staged('alpha', 'http://alpha.local/v1'),
          staged('beta', 'http://beta.local/v1'),
        ],
        changes: adds,
        onStage,
      })}
    />
  );

  await userEvent.click(
    within(screen.getByTestId('provider-row-beta')).getByRole('button', { name: /Edit provider/ })
  );
  const endpoint = screen.getByLabelText('Endpoint');
  await userEvent.type(endpoint, '-draft');
  expect(endpoint).toHaveValue('http://beta.local/v1-draft');

  await userEvent.click(
    within(screen.getByTestId('provider-row-alpha')).getByRole('button', { name: /Unstage/ })
  );
  expect(onStage).toHaveBeenCalledWith([], ['provider:alpha', 'provider-key:alpha']);
  // The parent's unstage lands as a shorter list, which is what shifted the indices.
  rerender(
    <ProvidersCard
      {...cardProps({
        providers: [],
        stagedProviders: [staged('beta', 'http://beta.local/v1')],
        changes: [adds[1]],
        onStage,
      })}
    />
  );

  expect(screen.getByRole('group', { name: 'Staged provider beta' })).toBeInTheDocument();
  expect(screen.getByLabelText('Endpoint')).toBe(endpoint);
  expect(endpoint).toHaveValue('http://beta.local/v1-draft');
});

it('spans a diagnostic and an open editor across every header column (#318)', async () => {
  render(
    <ProvidersCard
      {...cardProps({
        diagnostics: [
          {
            code: 'duplicate_keys',
            subjectKind: 'provider',
            subjectName: 'llama-swap',
            blocking: false,
          },
        ],
      })}
    />
  );
  await userEvent.click(screen.getByRole('button', { name: 'Edit provider llama-swap' }));
  expect(expectSpansMatchHeaders()).toBe(2);
});

it('names its columns, Actions for assistive technology only (#318)', () => {
  render(<ProvidersCard {...cardProps()} />);
  expect(headerLabels()).toEqual([['Provider', 'Endpoint', 'Type', 'API key', '(Actions)']]);
});

describe('#435 credential source column and Move to store', () => {
  it.each([
    ['keychain' as const, 'Keychain'],
    ['credential_manager' as const, 'Credential Manager'],
    ['secret_service' as const, 'Secret Service'],
  ])('shows %s as %s for a stored key', (backend, expectedLabel) => {
    render(
      <ProvidersCard
        {...cardProps({
          providers: [{ ...provider, credentialState: 'available', credentialSource: 'store' }],
          credentialStore: { backend, state: 'available' },
        })}
      />
    );
    expect(screen.getByText(expectedLabel)).toBeVisible();
  });

  it('offers Move to Keychain only when keyMigratable and no endpoint update is staged, and stages provider-key-migrate', async () => {
    const onStage = jest.fn();
    const migratable: ProviderProjection = {
      ...provider,
      credentialState: 'available',
      credentialSource: 'file',
      keyMigratable: true,
    };
    const { rerender } = render(
      <ProvidersCard
        {...cardProps({
          providers: [migratable],
          credentialStore: { backend: 'keychain', state: 'available' },
          onStage,
        })}
      />
    );
    const moveBtn = screen.getByRole('button', { name: /Move to Keychain/i });
    expect(moveBtn).toBeEnabled();
    await userEvent.click(moveBtn);
    expect(onStage).toHaveBeenCalledWith(
      [{ kind: 'provider-key-migrate', name: 'llama-swap' }],
      []
    );

    // When an endpoint update is staged for the same provider, Move is not offered.
    rerender(
      <ProvidersCard
        {...cardProps({
          providers: [migratable],
          changes: [
            { kind: 'provider-update', name: 'llama-swap', endpoint: 'http://127.0.0.1:9393/v1' },
          ],
          credentialStore: { backend: 'keychain', state: 'available' },
          onStage,
        })}
      />
    );
    expect(screen.queryByRole('button', { name: /Move to Keychain/i })).not.toBeInTheDocument();
  });

  it('shows a disabled Move action with oversize reason when file key exceeds 2560 bytes', () => {
    render(
      <ProvidersCard
        {...cardProps({
          providers: [
            {
              ...provider,
              credentialState: 'available',
              credentialSource: 'file',
              keyMigratable: false,
            },
          ],
          credentialStore: { backend: 'keychain', state: 'available' },
          sourceOrigin: 'user_config',
        })}
      />
    );
    const moveBtn = screen.getByRole('button', { name: /Move to Keychain/i });
    expect(moveBtn).toBeDisabled();
    expect(screen.getByText('This key is longer than Keychain allows (2560 bytes).')).toBeVisible();
    expect(moveBtn).toHaveAccessibleDescription(
      'This key is longer than Keychain allows (2560 bytes).'
    );
  });

  it.each([
    'provider_endpoint_unsupported',
    'provider_endpoint_invalid',
    'provider_name_invalid',
  ] as const)('offers no Move and no length reason for a file key whose row has %s', (code) => {
    const fileKey: ProviderProjection = {
      ...provider,
      credentialState: 'available',
      credentialSource: 'file',
      keyMigratable: false,
    };
    const { rerender } = render(
      <ProvidersCard
        {...cardProps({
          providers: [fileKey],
          diagnostics: [
            { code, subjectKind: 'provider', subjectName: 'llama-swap', blocking: false },
          ],
          credentialStore: { backend: 'keychain', state: 'available' },
        })}
      />
    );
    expect(screen.queryByRole('button', { name: /Move to Keychain/ })).toBeNull();
    expect(screen.queryByText(/longer than Keychain allows/)).toBeNull();

    // A diagnostic about another provider says nothing about this one's key.
    rerender(
      <ProvidersCard
        {...cardProps({
          providers: [fileKey],
          diagnostics: [{ code, subjectKind: 'provider', subjectName: 'other', blocking: false }],
          credentialStore: { backend: 'keychain', state: 'available' },
        })}
      />
    );
    expect(screen.getByText('This key is longer than Keychain allows (2560 bytes).')).toBeVisible();
  });

  it('names Retry and Move after their provider, as Edit and Unstage are', () => {
    render(
      <ProvidersCard
        {...cardProps({
          providers: [
            { ...provider, credentialState: 'store_locked', credentialSource: 'none' },
            {
              ...provider,
              name: 'hosted',
              credentialState: 'available',
              credentialSource: 'file',
              keyMigratable: true,
            },
          ],
          credentialStore: { backend: 'keychain', state: 'available' },
          onRetryCredentials: async () => {},
        })}
      />
    );
    expect(
      screen.getByRole('button', { name: 'Retry stored key for provider llama-swap' })
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'Move to Keychain provider hosted' })
    ).toBeInTheDocument();
  });

  it.each([
    ['store_locked' as const, 'Keychain locked', true],
    ['store_unavailable' as const, 'No key (no credential store)', false],
    ['store_skipped' as const, 'No key (store not used for ./models.json)', false],
  ])('labels a %s row "%s" and offers Retry only when locked', (state, label, retry) => {
    render(
      <ProvidersCard
        {...cardProps({
          providers: [{ ...provider, credentialState: state, credentialSource: 'none' }],
          credentialStore: { backend: 'keychain', state: 'locked' },
          onRetryCredentials: async () => {},
        })}
      />
    );
    const row = screen.getByTestId('provider-row-llama-swap');
    expect(within(row).getByText(label)).toBeVisible();
    expect(within(row).queryByRole('button', { name: /Retry/ }) !== null).toBe(retry);
  });

  it('keeps Retry focusable but inert while busy, and disables it while the surface is locked', async () => {
    const onRetryCredentials = jest.fn(async () => {});
    const locked: ProviderProjection = {
      ...provider,
      credentialState: 'store_locked',
      credentialSource: 'none',
    };
    const { rerender } = render(
      <ProvidersCard
        {...cardProps({ providers: [locked], onRetryCredentials, busy: true, locked: true })}
      />
    );
    const retry = screen.getByRole('button', { name: 'Retry stored key for provider llama-swap' });
    expect(retry).toBeEnabled();
    expect(retry).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(retry);
    expect(onRetryCredentials).not.toHaveBeenCalled();

    // An approval, a busy result or recovery holds the surface: Retry cannot run.
    rerender(
      <ProvidersCard
        {...cardProps({ providers: [locked], onRetryCredentials, busy: false, locked: true })}
      />
    );
    expect(
      screen.getByRole('button', { name: 'Retry stored key for provider llama-swap' })
    ).toBeDisabled();

    rerender(
      <ProvidersCard
        {...cardProps({ providers: [locked], onRetryCredentials, busy: false, locked: false })}
      />
    );
    await userEvent.click(
      screen.getByRole('button', { name: 'Retry stored key for provider llama-swap' })
    );
    // The row's provider is read first (#435).
    expect(onRetryCredentials).toHaveBeenCalledTimes(1);
    expect(onRetryCredentials).toHaveBeenCalledWith('llama-swap');
  });

  it('lands focus on the row when Retry unlocks it and its button goes', async () => {
    let finish!: () => void;
    const onRetryCredentials = () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      });
    const props = (credentialState: ProviderProjection['credentialState']) =>
      cardProps({
        providers: [
          {
            ...provider,
            credentialState,
            credentialSource: credentialState === 'available' ? 'store' : 'none',
          },
        ],
        credentialStore: { backend: 'keychain', state: 'available' },
        onRetryCredentials,
      });
    const { rerender } = render(<ProvidersCard {...props('store_locked')} />);
    await userEvent.click(
      screen.getByRole('button', { name: 'Retry stored key for provider llama-swap' })
    );

    // The workspace repaints the unlocked row before the retry settles.
    rerender(<ProvidersCard {...props('available')} />);
    expect(screen.queryByRole('button', { name: /Retry/ })).toBeNull();
    await act(async () => finish());
    expect(screen.getByTestId('provider-row-llama-swap')).toHaveFocus();
  });

  // The Retry started on one row; the user tabbed to another row's Retry before
  // it finished. Both rows unlock in the same repaint: the row that held focus
  // takes it, not the row the Retry started from.
  it('lands focus on the row whose Retry held focus when one Retry unlocks several rows', async () => {
    let finish!: () => void;
    const onRetryCredentials = () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      });
    const props = (credentialState: ProviderProjection['credentialState']) =>
      cardProps({
        providers: ['llama-swap', 'hosted'].map((name) => ({
          ...provider,
          name,
          credentialState,
          credentialSource: credentialState === 'available' ? 'store' : 'none',
        })),
        credentialStore: { backend: 'keychain', state: 'available' },
        onRetryCredentials,
        busy: false,
      });
    const { rerender } = render(<ProvidersCard {...props('store_locked')} />);
    const first = screen.getByRole('button', { name: 'Retry stored key for provider llama-swap' });
    act(() => first.focus());
    await userEvent.keyboard('{Enter}');
    act(() => screen.getByRole('button', { name: 'Retry stored key for provider hosted' }).focus());

    await act(async () => {
      rerender(<ProvidersCard {...props('available')} />);
      finish();
    });
    expect(screen.queryByRole('button', { name: /Retry/ })).toBeNull();
    expect(screen.getByTestId('provider-row-hosted')).toHaveFocus();
  });

  it('labels a provider whose stored key Firn has not looked up "Not checked" and offers Check', async () => {
    const onRetryCredentials = jest.fn(async () => {});
    const unchecked: ProviderProjection = {
      ...provider,
      credentialState: 'store_unchecked',
      credentialSource: 'none',
    };
    const props = (busy: boolean, locked: boolean) =>
      cardProps({
        providers: [unchecked],
        credentialStore: { backend: 'keychain', state: 'unchecked' },
        onRetryCredentials,
        busy,
        locked,
      });
    const { rerender } = render(<ProvidersCard {...props(true, true)} />);
    const row = screen.getByTestId('provider-row-llama-swap');
    expect(within(row).getByText('Not checked')).toBeVisible();
    const check = within(row).getByRole('button', {
      name: 'Check stored key for provider llama-swap',
    });
    expect(check).toHaveTextContent(/^Check/);
    // [#550] Busy: focusable but inert. Locked: disabled.
    expect(check).toBeEnabled();
    expect(check).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(check);
    expect(onRetryCredentials).not.toHaveBeenCalled();
    rerender(<ProvidersCard {...props(false, true)} />);
    expect(check).toBeDisabled();

    rerender(<ProvidersCard {...props(false, false)} />);
    await userEvent.click(check);
    expect(onRetryCredentials).toHaveBeenCalledTimes(1);
  });

  it('lands focus on the row when Check answers and its button goes', async () => {
    let finish!: () => void;
    const onRetryCredentials = () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      });
    const props = (credentialState: ProviderProjection['credentialState']) =>
      cardProps({
        providers: [
          {
            ...provider,
            credentialState,
            credentialSource: credentialState === 'available' ? 'store' : 'none',
          },
        ],
        credentialStore: {
          backend: 'keychain',
          state: credentialState === 'available' ? 'available' : 'unchecked',
        },
        onRetryCredentials,
      });
    const { rerender } = render(<ProvidersCard {...props('store_unchecked')} />);
    const check = screen.getByRole('button', { name: 'Check stored key for provider llama-swap' });
    act(() => check.focus());
    await userEvent.keyboard('{Enter}');

    await act(async () => {
      rerender(<ProvidersCard {...props('available')} />);
      finish();
    });
    expect(screen.queryByRole('button', { name: /Check/ })).toBeNull();
    expect(screen.getByTestId('provider-row-llama-swap')).toHaveFocus();
  });

  // React matched the "Key staged" cell to the credential cell by position and
  // reused the focused Undo <button> as Retry: focus stayed on a button, the
  // row handoff skipped, and the next Enter could start an OS unlock prompt.
  it('lands focus on the row, never on Retry, when Undo takes a staged key off a locked row', async () => {
    const onRetryCredentials = jest.fn(async () => {});
    function Staging() {
      const [changes, setChanges] = useState<Change[]>([
        { kind: 'provider-key-set', name: 'llama-swap' },
      ]);
      return (
        <ProvidersCard
          {...cardProps({
            providers: [{ ...provider, credentialState: 'store_locked', credentialSource: 'none' }],
            changes,
            rows: new Map(
              changes.length > 0
                ? [['llama-swap', { modified: false, keyStaged: true, needsReview: false }]]
                : []
            ),
            credentialStore: { backend: 'keychain', state: 'locked' },
            onRetryCredentials,
            onStage: (_add, drop) =>
              setChanges((current) =>
                current.filter((change) => !drop.includes(changeStableID(change)))
              ),
          })}
        />
      );
    }
    render(<Staging />);
    act(() =>
      screen.getByRole('button', { name: 'Undo key change for provider llama-swap' }).focus()
    );
    await userEvent.keyboard('{Enter}');

    expect(
      screen.getByRole('button', { name: 'Retry stored key for provider llama-swap' })
    ).not.toHaveFocus();
    expect(screen.getByTestId('provider-row-llama-swap')).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    expect(onRetryCredentials).not.toHaveBeenCalled();
  });

  // A background column refresh repaints every row: a Move it takes away from
  // under focus hands focus to its row, not to <body>.
  it('lands focus on the row when a repaint takes away its focused Move', () => {
    const props = (keyMigratable: boolean) =>
      cardProps({
        providers: [
          provider,
          {
            ...provider,
            name: 'hosted',
            credentialState: 'available',
            credentialSource: 'file',
            keyMigratable,
          },
        ],
        credentialStore: {
          backend: 'keychain',
          state: keyMigratable ? 'available' : 'unavailable',
        },
      });
    const { rerender } = render(<ProvidersCard {...props(true)} />);
    act(() => screen.getByRole('button', { name: 'Move to Keychain provider hosted' }).focus());

    rerender(<ProvidersCard {...props(false)} />);
    expect(screen.queryByRole('button', { name: /Move to Keychain/ })).toBeNull();
    expect(screen.getByTestId('provider-row-hosted')).toHaveFocus();
  });

  it('leaves focus where the user moved it when a repaint takes away a Move', () => {
    const props = (keyMigratable: boolean) =>
      cardProps({
        providers: [
          { ...provider, credentialState: 'available', credentialSource: 'file', keyMigratable },
        ],
        credentialStore: {
          backend: 'keychain',
          state: keyMigratable ? 'available' : 'unavailable',
        },
      });
    const { rerender } = render(<ProvidersCard {...props(true)} />);
    act(() => screen.getByRole('button', { name: 'Move to Keychain provider llama-swap' }).focus());
    const edit = screen.getByRole('button', { name: 'Edit provider llama-swap' });
    act(() => edit.focus());

    rerender(<ProvidersCard {...props(false)} />);
    expect(screen.queryByRole('button', { name: /Move to Keychain/ })).toBeNull();
    expect(edit).toHaveFocus();
  });

  it.each([
    [
      'a migratable file key',
      { credentialState: 'available', credentialSource: 'file', keyMigratable: true },
    ],
    [
      'an oversize file key',
      { credentialState: 'available', credentialSource: 'file', keyMigratable: false },
    ],
  ] as const)('offers no Move for %s on a row staged for removal', (_name, credential) => {
    render(
      <ProvidersCard
        {...cardProps({
          providers: [{ ...provider, ...credential }],
          changes: [{ kind: 'provider-remove', name: 'llama-swap' }],
          credentialStore: { backend: 'keychain', state: 'available' },
        })}
      />
    );
    expect(screen.queryByRole('button', { name: /Move to Keychain/ })).toBeNull();
    expect(screen.queryByText(/longer than Keychain allows/)).toBeNull();
  });
});
