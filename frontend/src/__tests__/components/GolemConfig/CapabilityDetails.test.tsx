import { render, screen, within } from '@testing-library/react';
import { CapabilityDetails } from '../../../components/GolemConfig/CapabilityDetails';
import { CapabilityContext } from '../../../components/GolemConfig/capabilityContext';
import type { CapabilityEvidence, CapabilityStoreStatus } from '../../../types/golem';

function details(entry: CapabilityEvidence, store: CapabilityStoreStatus = 'file') {
  render(
    <CapabilityContext.Provider value={{ store, changes: [] }}>
      <CapabilityDetails evidence={[entry]} />
    </CapabilityContext.Provider>
  );
  return screen.getByRole('listitem');
}

it('keeps a stale checked yes and distinguishes session-only answers from configuration', () => {
  jest.useFakeTimers().setSystemTime(new Date(2026, 11, 12, 12));
  try {
    const checkedAt = new Date(2026, 10, 1, 12).toISOString();
    const item = details(
      {
        capability: 'tool_call',
        state: 'yes',
        source: 'probe',
        method: 'chat-stream-tools',
        checkedAt,
        stale: true,
        identity: 'name-only',
      },
      'memory-only'
    );
    expect(item).toHaveTextContent(
      /tool_call: yes, checked 41 days ago.*for this session only.*streamed test request.*may have changed/
    );
    expect(within(item).getByText('on 2026-11-01')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  } finally {
    jest.useRealTimers();
  }
});

it('keeps secondary checks, attempts and provider history below the winning list', () => {
  const row = details(
    {
      capability: 'tool_call',
      source: 'explicit',
      state: 'no',
      lastCheck: { state: 'yes' },
      lastAttempt: { state: 'inconclusive', detail: 'tool_ignored' },
      history: { state: 'yes', provider: 'commandcode' },
    },
    'memory-only'
  );
  expect(row).toHaveTextContent(/^tool_call: no, not listed in the configuration/);
  expect(row).toHaveTextContent('Last check: yes, for this session only');
  expect(row).toHaveTextContent('Test returned no tool call, for this session only');
  expect(row).toHaveTextContent('Not counted: yes, checked earlier under provider commandcode');
  expect(row.textContent?.match(/for this session only/g)).toHaveLength(3);
});

it.each([
  ['tool_ignored', 'Test returned no tool call · Check again or choose another model'],
  ['tool_not_called', 'Test returned no tool call · Check again or choose another model'],
  ['cut_off', 'Test reply was cut off at the token limit · Choose another model'],
  ['request_rejected', 'Provider refused the test request · Choose another model'],
  ['tool_call_invalid', 'Test returned an unusable tool call · Choose another model'],
  ['check_failed', 'Last check got no usable answer · Check again'],
] as const)('gives the fact and action for %s', (detail, text) => {
  expect(
    details({ capability: 'tool_call', source: 'probe', state: 'inconclusive', detail })
  ).toHaveTextContent(text);
});

it('names the requested output limit only when the recipe provides it', () => {
  expect(
    details({
      capability: 'tool_call',
      state: 'inconclusive',
      source: 'probe',
      detail: 'cut_off',
      method: 'chat-stream-tools',
      requestedTokens: 2048,
    })
  ).toHaveTextContent('Test reply was cut off at 2,048 tokens · Choose another model');
});

it('does not imply a test request when Ollama omitted the capability', () => {
  expect(
    details({
      capability: 'stream',
      state: 'inconclusive',
      source: 'provider',
      method: 'ollama-show',
    })
  ).toHaveTextContent('Ollama did not report this capability · Check again');
});

it('does not present failed writes as counted answers', () => {
  const row = details({ capability: 'stream', state: 'yes', source: 'observed', unsaved: true });
  expect(row).toHaveTextContent(
    'Not saved, so Firn cannot use it yet. Check again when the store is available.'
  );
  expect(row).not.toHaveTextContent('yes');
});

it.each([
  ['provider', 'reported by Ollama'],
  ['type', 'assumed from type moe'],
  ['catalog', 'in the model catalog'],
  ['observed', 'seen in a run'],
] as const)('names the %s source', (source, text) => {
  expect(
    details({
      capability: 'stream',
      state: 'yes',
      source,
      method: source === 'type' ? 'type:moe' : 'ollama-show',
    })
  ).toHaveTextContent(text);
});

it('punctuates an unsaved other-adapter answer cleanly when untested on this endpoint', () => {
  const row = details({
    capability: 'tool_call',
    state: 'unknown',
    source: 'none',
    otherAdapter: { adapter: 'ollama', state: 'yes', method: 'ollama-show', unsaved: true },
  });
  expect(row).toHaveTextContent(
    "Not counted: yes, reported by Ollama's own API, not tested through this endpoint. Not saved, so Firn cannot use it yet. Check again when the store is available."
  );
  expect(row.textContent).not.toContain('.,');
});

it('scopes the staged-changes hint to changes that affect the displayed model', () => {
  const entry: CapabilityEvidence = { capability: 'tool_call', state: 'yes', source: 'probe' };
  const { rerender } = render(
    <CapabilityContext.Provider
      value={{
        store: 'file',
        changes: [{ kind: 'provider-update', name: 'other', endpoint: 'http://127.0.0.1:9999' }],
      }}
    >
      <CapabilityDetails evidence={[entry]} provider="hosted" modelName="acme/uncatalogued-7b" />
    </CapabilityContext.Provider>
  );
  expect(screen.queryByText('Saved answers before staged changes')).toBeNull();

  rerender(
    <CapabilityContext.Provider
      value={{
        store: 'file',
        changes: [{ kind: 'provider-update', name: 'hosted', endpoint: 'http://127.0.0.1:9999' }],
      }}
    >
      <CapabilityDetails evidence={[entry]} provider="hosted" modelName="acme/uncatalogued-7b" />
    </CapabilityContext.Provider>
  );
  expect(screen.getByText('Saved answers before staged changes')).toBeVisible();
});
