import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { GolemPanel } from '../../../components/Golem';
import { GolemWindowRoot } from '../../../components/GolemWindow/GolemWindowRoot';
import { PanelRail } from '../../../components/layout/PanelRail';
import { GolemUndockedRail } from '../../../components/layout/GolemUndockedRail';
import { StatusBar } from '../../../components/StatusBar/StatusBar';
import { ApprovalProvider, type ApprovalTransport } from '../../../golem/ApprovalProvider';
import type { ApprovalSnapshot } from '../../../golem/approvals';
import { ApprovalSession } from '../../../golem/approvalSession';
import { useIDEStore } from '../../../stores/ideStore';
import { buildGolemView } from '../../../golem/projection';
import { useViewStore } from '../../../golem/viewStore';
import { __resetGolemStore, useGolemStore } from '../../../stores/golemStore';

jest.mock('../../../golem/windowSatellite', () => ({
  startGolemSatellite: () => () => {},
  satelliteActions: () => ({ heard: jest.fn() }),
}));

const identity = { repoEpoch: 1, workspaceId: 'ws', conversationId: 'chat', runId: 'run' };
const pending = {
  identity,
  id: 'req-1',
  deadline: Date.now() + 240000,
  canGrant: true,
  evidence: {
    operation: 'create' as const,
    path: '"one  two.txt"',
    detail: 'Result is 11 bytes (ends with LF).',
    warning: 'Check this change.',
    diff: '+ "<a>old</a>\\n"',
  },
};
const initial: ApprovalSnapshot = { revision: 1, granted: false, pending, outcomes: [] };
function broker() {
  let current = initial;
  const listeners = new Set<() => void>();
  const claimed = new Set<string>();
  const transport = {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    snapshot: jest.fn(
      async (): Promise<unknown> => ({
        ...current,
        pending: current.pending && {
          ...current.pending,
          heard: claimed.has('request' + current.pending.id),
        },
      })
    ),
    checkEvidence: jest.fn(async (revision: number, request: typeof initial.pending) => {
      if (revision !== current.revision) return 'stale' as const;
      return JSON.stringify(request?.evidence) === JSON.stringify(current.pending?.evidence)
        ? ('current' as const)
        : ('invalid' as const);
    }),
    decide: jest.fn(async () => true),
    revoke: jest.fn(async () => true),
    visibility: jest.fn(async () => {}),
    lost: jest.fn(async () => {}),
    claim: jest.fn(async (id: string, kind: string) => {
      if (claimed.has(kind + id)) return false;
      claimed.add(kind + id);
      return true;
    }),
  } satisfies ApprovalTransport;
  return {
    transport,
    publish(value: ApprovalSnapshot) {
      current = value;
      return act(async () => listeners.forEach((listener) => listener()));
    },
  };
}

beforeEach(() => {
  __resetGolemStore();
  useGolemStore.getState().hydrateStatus({
    identity: { repoEpoch: 1, workspaceId: 'ws', conversationId: 'chat' },
    workspaceLabel: 'Fixture',
    available: true,
    needsConsent: false,
    activeRuns: [{ identity, state: 'running', workspaceLabel: 'Fixture' }],
  });
  useGolemStore.setState({ sandbox: 'seatbelt', permissions: 'loading' });
  useViewStore.setState({
    view: buildGolemView(useGolemStore.getState()),
    state: {
      phase: 'ready',
      mode: 'undocked',
      instance: 1,
      stateRevision: 2,
      handoff: 1,
      restorePending: false,
    },
    frozen: false,
  });
});

it('keeps a failed visibility change retired across later invalidations', async () => {
  const { transport, publish } = broker();
  transport.visibility.mockRejectedValueOnce(new Error('unreachable'));
  render(
    <ApprovalProvider transport={transport}>
      <GolemPanel visible />
    </ApprovalProvider>
  );
  await screen.findByText(/File review unavailable/);
  expect(screen.queryByText(/smaller/i)).toBeNull();
  expect(transport.lost).toHaveBeenCalledTimes(1);
  expect(transport.visibility).toHaveBeenCalledTimes(1);
  expect(transport.snapshot).not.toHaveBeenCalled();
  expect(screen.queryByRole('button', { name: /Review file change/ })).toBeNull();
  await publish({ ...initial, revision: 3, pending: { ...pending, id: 'fresh' } });
  expect(transport.visibility).toHaveBeenCalledTimes(1);
  expect(transport.snapshot).not.toHaveBeenCalled();
  expect(screen.queryByRole('button', { name: /Review file change/ })).toBeNull();
  expect(transport.decide).not.toHaveBeenCalled();
});

it('reports an unreadable presentation once and retires the actual page without treating unmount as loss', async () => {
  const { transport, publish } = broker();
  const { unmount } = render(
    <ApprovalProvider transport={transport}>
      <GolemPanel visible />
    </ApprovalProvider>
  );
  await screen.findByRole('button', { name: /Review file change/ });
  transport.snapshot
    .mockResolvedValueOnce({ revision: 'wrong' })
    .mockRejectedValueOnce(new Error('offline'));
  await publish(initial);
  await publish(initial);
  expect(transport.lost).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole('button', { name: /Review file change/ })).toBeNull();
  await publish({ ...initial, revision: 4, pending: { ...pending, id: 'fresh' } });
  expect(screen.getByRole('button', { name: /Review file change/ })).toBeVisible();
  act(() => {
    window.dispatchEvent(new Event('pagehide'));
  });
  expect(screen.queryByRole('button', { name: /Review file change/ })).toBeNull();
  expect(transport.lost).toHaveBeenCalledTimes(2);
  unmount();
  expect(transport.lost).toHaveBeenCalledTimes(2);
});

it('acknowledges only published announcements once while the acknowledgement is in flight', async () => {
  const { transport, publish } = broker();
  let resolve!: (result: boolean) => void;
  let wasMounted = false;
  transport.claim.mockImplementationOnce(() => {
    wasMounted = !!screen.queryByText(/Approval needed/);
    return new Promise<boolean>((done) => {
      resolve = done;
    });
  });
  render(
    <ApprovalProvider transport={transport}>
      <GolemPanel visible />
    </ApprovalProvider>
  );
  await screen.findByRole('button', { name: /Review file change/ });
  const original = await screen.findByText(/Approval needed/);
  expect(wasMounted).toBe(true);
  await publish({ ...initial, revision: 2 });
  await act(async () => resolve(true));
  expect(screen.getByText(/Approval needed/)).toBe(original);
  expect(transport.claim).toHaveBeenCalledTimes(1);
  await publish({ ...initial, revision: 3, pending: { ...pending, id: 'second' } });
  await waitFor(() => expect(transport.claim).toHaveBeenCalledTimes(2));
  expect(screen.getByText(/Approval needed/)).not.toBe(original);
});

it('publishes one complete update for rapid decisions and the next pending file', async () => {
  jest.useFakeTimers();
  try {
    const { transport, publish } = broker();
    await act(async () => {
      render(
        <ApprovalProvider transport={transport}>
          <GolemPanel visible />
        </ApprovalProvider>
      );
    });
    act(() => jest.advanceTimersByTime(101));
    const live = screen.getByText(/Approval needed/);
    const first = {
      number: 1,
      id: pending.id,
      operation: 'create',
      outcome: 'granted',
      identity,
    } as const;
    await publish({
      revision: 2,
      granted: true,
      grantIdentity: identity,
      outcomes: [{ ...first, execution: 'running' }],
    });
    await publish({
      revision: 3,
      granted: true,
      grantIdentity: identity,
      pending: { ...pending, id: 'third', canGrant: false },
      outcomes: [
        { ...first, execution: 'completed' },
        {
          number: 2,
          id: 'second',
          identity,
          operation: 'edit',
          outcome: 'reused',
          execution: 'completed',
        },
      ],
    });
    expect(transport.claim).toHaveBeenCalledTimes(1);
    act(() => jest.advanceTimersByTime(101));
    expect(screen.getByText(/Approval needed/)).toBe(live);
    expect(live).toHaveTextContent(
      'Create file. Allowed for this chat. Completed. Edit file. Allowed by chat grant. Completed. Approval needed.'
    );
    expect(transport.claim).toHaveBeenCalledTimes(6);
  } finally {
    jest.useRealTimers();
  }
});

it('clears working text on each new file decision and resumes only after the wait ends', async () => {
  jest.useFakeTimers();
  try {
    const { transport, publish } = broker();
    await publish({ revision: 0, granted: false, outcomes: [] });
    await act(async () => {
      render(
        <ApprovalProvider transport={transport}>
          <GolemPanel visible />
        </ApprovalProvider>
      );
    });
    act(() => jest.advanceTimersByTime(501));
    expect(screen.getByText('Golem is working.')).toBeInTheDocument();
    await publish(initial);
    expect(screen.queryByText('Golem is working.')).toBeNull();
    await publish({ revision: 2, granted: false, outcomes: [] });
    act(() => jest.advanceTimersByTime(501));
    expect(screen.getByText('Golem is working.')).toBeInTheDocument();
    await publish({ ...initial, revision: 3, pending: { ...pending, id: 'second' } });
    expect(screen.queryByText('Golem is working.')).toBeNull();
  } finally {
    jest.useRealTimers();
  }
});

it('reconciles a lost reply once, ignoring stale views, conflicting clicks and forged grants', async () => {
  const { transport, publish } = broker();
  const session = new ApprovalSession(transport);
  const disconnect = session.connect();
  await session.refresh();
  const old = session.get().snapshot!;
  const protectedFile = { ...pending, canGrant: false };
  await publish({ ...initial, revision: 2, pending: protectedFile });
  const current = session.get().snapshot!;
  await session.answer(old, 'once');
  await session.answer(current, 'grant');
  expect(transport.decide).not.toHaveBeenCalled();
  transport.decide.mockRejectedValueOnce(new Error('lost'));
  await Promise.all([session.answer(current, 'once'), session.answer(current, 'deny')]);
  expect(transport.decide).toHaveBeenCalledTimes(1);
  expect(transport.decide).toHaveBeenCalledWith({
    revision: 2,
    id: pending.id,
    identity,
    choice: 'once',
  });
  expect(session.get().problem).toMatch(/Outcome unavailable/);
  await publish(initial);
  expect(session.get().snapshot?.revision).toBe(2);
  await publish({
    revision: 3,
    granted: false,
    outcomes: [{ number: 1, id: pending.id, operation: 'create', outcome: 'allowed', identity }],
  });
  expect(session.get().problem).toBe('');
  expect(transport.decide).toHaveBeenCalledTimes(1);
  disconnect();
});

it('returns focus on settlement, records reuse and keeps revocation available after a turn', async () => {
  const { transport, publish } = broker();
  render(
    <ApprovalProvider transport={transport}>
      <GolemPanel visible />
    </ApprovalProvider>
  );
  fireEvent.click(await screen.findByRole('button', { name: /Review file change/ }));
  screen.getByRole('button', { name: /Allow once/ }).focus();
  await publish({
    revision: 2,
    granted: true,
    grantIdentity: identity,
    outcomes: [
      { number: 1, id: pending.id, operation: 'create', outcome: 'granted', identity },
      {
        number: 2,
        id: 'next',
        operation: 'edit',
        outcome: 'reused',
        execution: 'completed',
        identity,
      },
    ],
  });
  expect(screen.getByRole('textbox', { name: /message golem/i })).toHaveFocus();
  expect(screen.getByRole('list', { name: 'File decisions' })).toHaveTextContent(
    'Allowed by chat grant. Completed.'
  );
  await act(async () => {
    useGolemStore.setState((state) => ({
      conversations: { chat: { ...state.conversations.chat, activeRunId: null, runs: {} } },
    }));
  });
  const revoke = screen.getByRole('button', { name: /Stop allowing writes/ });
  fireEvent.click(revoke);
  expect(transport.revoke).not.toHaveBeenCalled();
  await publish({ revision: 3, granted: false, outcomes: [] });
  expect(revoke).not.toBeInTheDocument();
});

it.each(['docked', 'detached'])(
  'keeps focus until deliberate review in the %s host',
  async (host) => {
    const user = userEvent.setup();
    const { transport } = broker();
    render(
      <ApprovalProvider transport={transport}>
        {host === 'docked' ? <GolemPanel visible /> : <GolemWindowRoot />}
      </ApprovalProvider>
    );
    const composer = screen.getByRole('textbox', { name: /message golem/i });
    composer.focus();
    const review = await screen.findByRole('button', { name: /Review file change/ });
    expect(composer).toHaveFocus();
    expect(screen.queryByRole('button', { name: /Allow once/ })).toBeNull();
    expect(await screen.findByText(/Approval needed/)).not.toHaveTextContent('two.txt');
    review.focus();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('heading', { name: /Create file/ })).toHaveFocus();
    const evidence = screen.getByRole('region', { name: /File change details/ });
    await user.tab();
    expect(evidence).toHaveFocus();
    expect(evidence.querySelector('bdi[dir="ltr"]')?.textContent).toBe(pending.evidence.path);
    expect(evidence).toHaveTextContent(pending.evidence.diff);
    expect(within(evidence).queryByRole('link')).toBeNull();
    expect(evidence.querySelector('a')).toBeNull();
    expect(evidence).toHaveTextContent(/other eligible files/);
    for (const name of [/Deny/, /Allow once/, /Allow eligible writes in this chat/, /Cancel run/]) {
      await user.tab();
      expect(screen.getByRole('button', { name })).toHaveFocus();
    }
    await user.tab({ shift: true });
    const grant = screen.getByRole('button', { name: /Allow eligible writes in this chat/ });
    expect(grant).toHaveFocus();
    fireEvent.click(grant);
    expect(transport.decide).not.toHaveBeenCalled();
    await user.keyboard('{Escape}');
    expect(review).toHaveFocus();
    expect(grant).not.toBeInTheDocument();
    expect(transport.visibility).toHaveBeenCalledTimes(host === 'docked' ? 1 : 0);
  }
);

it.each(['docked', 'detached'])(
  'warns about an uncertain installation in the %s host',
  async (host) => {
    const { transport, publish } = broker();
    await publish({
      revision: 2,
      granted: false,
      outcomes: [
        {
          identity,
          id: 'promoted',
          number: 1,
          operation: 'promote',
          outcome: 'allowed',
          execution: 'indeterminate',
        },
      ],
    });
    render(
      <ApprovalProvider transport={transport}>
        {host === 'docked' ? <GolemPanel visible /> : <GolemWindowRoot />}
      </ApprovalProvider>
    );
    const decisions = await screen.findByRole('list', { name: 'File decisions' });
    expect(decisions).toHaveTextContent(
      'Promote file. Allowed once. The file may have changed. Check the destination before retrying.'
    );
    expect(screen.queryByRole('button', { name: /Allow once/ })).toBeNull();
  }
);

it.each(['docked', 'detached'])(
  'shows a create-only promotion just in the isolated %s host',
  async (host) => {
    const { transport, publish } = broker();
    const fingerprint = '5891b5b522d5df086d0ff0b110fbd9d21bb4fc7163af34d08286a2e846f6be03';
    const evidence = {
      operation: 'promote' as const,
      path: '"out/change.txt"',
      detail: 'Result is 6 bytes (ends with LF).',
      promotion: {
        id: 'scr-0123456789abcdef0123456789abcdef',
        parent: '"out"',
        createOnly: true as const,
        size: 6,
        mode: '0600',
        hash: fingerprint,
        diffBytes: '+ "hello\\n"'.length,
      },
      warning: '',
      diff: '+ "hello\\n"',
    };
    await publish({ ...initial, pending: { ...pending, evidence, canGrant: false } });
    const tree =
      host === 'docked' ? (
        <>
          <GolemPanel visible />
          <StatusBar />
        </>
      ) : (
        <GolemWindowRoot />
      );
    const { rerender } = render(tree);
    expect(
      screen.queryByRole('button', {
        name: /Review file change|Allow once|Deny|Stop allowing writes|file approval needed/i,
      })
    ).toBeNull();
    expect(screen.queryByText(/Waiting for approval|File approval needed/)).toBeNull();
    rerender(<ApprovalProvider transport={transport}>{tree}</ApprovalProvider>);
    fireEvent.click(await screen.findByRole('button', { name: 'Review file change' }));
    const review = screen.getByRole('group', { name: 'Promote file' });
    for (const fact of [
      evidence.path,
      evidence.diff,
      evidence.detail,
      'Create only',
      evidence.promotion.id,
      'parent "out"',
      'Mode 0600',
      fingerprint,
    ]) {
      expect(review).toHaveTextContent(fact);
    }
    expect(within(review).getByRole('button', { name: /Allow once/ })).toBeEnabled();
    expect(within(review).queryByRole('button', { name: /Allow eligible writes/ })).toBeNull();
    expect(transport.decide).not.toHaveBeenCalled();
    // Same byte count and unchanged fingerprint, but a different addition.
    transport.snapshot.mockResolvedValueOnce({
      ...initial,
      pending: { ...pending, canGrant: false, evidence: { ...evidence, diff: '+ "jello\\n"' } },
    });
    await publish({ ...initial, pending: { ...pending, evidence, canGrant: false } });
    await screen.findByText(/File review unavailable/);
    expect(screen.queryByRole('button', { name: /Review file change|Allow once/ })).toBeNull();
    expect(transport.lost).toHaveBeenCalledTimes(1);

    // Exercise a missing selection independently on a fresh host.
    const fresh = broker();
    await fresh.publish({
      ...initial,
      revision: 2,
      pending: { ...pending, evidence: { ...evidence, promotion: undefined }, canGrant: false },
    });
    rerender(
      <ApprovalProvider key="fresh" transport={fresh.transport}>
        {tree}
      </ApprovalProvider>
    );
    await screen.findByText(/File review unavailable/);
    expect(screen.queryByRole('button', { name: /Review file change/ })).toBeNull();
    expect(fresh.transport.checkEvidence).not.toHaveBeenCalled();
    expect(fresh.transport.lost).toHaveBeenCalledTimes(1);
  }
);

it('keeps a keyboard route to a waiting file decision across collapse and a host transfer', async () => {
  const { transport, publish } = broker();
  const expand = jest.fn(() => useGolemStore.getState().requestComposerFocus());
  const main = (visible: boolean, detached = false) => (
    <ApprovalProvider transport={transport}>
      <GolemPanel visible={visible} />
      <StatusBar />
      {!visible &&
        (detached ? <GolemUndockedRail /> : <PanelRail panel="golem" onExpand={expand} />)}
    </ApprovalProvider>
  );
  const { rerender, unmount } = render(main(true));
  const open = await screen.findByRole('button', { name: /Review file change/ });
  await screen.findByText(/Approval needed/);
  fireEvent.click(open);
  const old = screen.getByRole('button', { name: /Allow once/ });
  await act(async () => rerender(main(false)));
  expect(old).not.toBeInTheDocument();
  expect(transport.visibility).toHaveBeenLastCalledWith(false, identity);
  expect(screen.getByRole('button', { name: /Golem: File approval needed/i })).toBeVisible();
  const rail = screen.getByRole('button', { name: /Expand Golem panel.*file approval/i });
  rail.focus();
  await userEvent.keyboard('{Enter}');
  expect(expand).toHaveBeenCalledTimes(1);
  await publish({ ...initial, revision: 2 });
  await act(async () => rerender(main(true)));
  const restored = screen.getByRole('button', { name: /Review file change/ });
  expect(restored).toHaveFocus();
  await publish({ ...initial, revision: 3 });
  expect(restored).toHaveFocus();
  expect(screen.queryByRole('button', { name: /Allow once/ })).toBeNull();
  await act(async () => rerender(main(false, true)));
  expect(screen.getByRole('button', { name: /Focus Golem window.*file approval/i })).toBeVisible();
  unmount();
  expect(transport.lost).not.toHaveBeenCalled();
  await act(async () => {
    render(
      <ApprovalProvider transport={transport}>
        <GolemWindowRoot />
      </ApprovalProvider>
    );
  });
  expect(screen.getByRole('button', { name: /Review file change/ })).toBeVisible();
  expect(screen.queryByText(/Approval needed/)).toBeNull();
  expect(screen.queryByRole('button', { name: /Allow once/ })).toBeNull();
  expect(transport.decide).not.toHaveBeenCalled();
});

it('retires a superseded failed departure before a quick return to the same chat', async () => {
  const { transport, publish } = broker();
  const session = new ApprovalSession(transport);
  session.visibility(true, identity);
  const off = session.connect();
  await waitFor(() => expect(session.get().snapshot?.pending).toBeDefined());
  const old = session.get().snapshot!;
  let reject!: () => void;
  transport.visibility.mockImplementationOnce(
    () =>
      new Promise<void>((_, fail) => {
        reject = () => fail(new Error('departure was never delivered'));
      })
  );
  session.visibility(false, null);
  await Promise.resolve();
  session.visibility(true, identity);
  reject();
  await waitFor(() => expect(transport.lost).toHaveBeenCalledTimes(1));
  await publish({ ...initial, granted: true, grantIdentity: identity });
  await session.answer(old, 'once');
  expect(session.get().snapshot).toBeNull();
  expect(transport.decide).not.toHaveBeenCalled();
  off();
});

it.each(['docked', 'detached'])(
  'retires the %s review on committed workspace changes only',
  async (host) => {
    const { transport, publish } = broker();
    const { activeWorkspaceId, workspace } = useIDEStore.getState();
    transport.lost.mockImplementation(async () => {
      await publish({ revision: 2, granted: false, outcomes: [] });
    });
    const view = render(
      <ApprovalProvider transport={transport}>
        <GolemPanel visible={host === 'docked'} />
        {host === 'detached' && (
          <ApprovalProvider transport={transport}>
            <GolemWindowRoot />
          </ApprovalProvider>
        )}
      </ApprovalProvider>
    );
    try {
      const review = await screen.findByRole('button', { name: /Review file change/ });
      act(() => useIDEStore.setState({ activeWorkspaceId, workspace }));
      expect(transport.lost).not.toHaveBeenCalled();
      expect(review).toBeVisible();
      await act(async () => {
        if (host === 'docked') useIDEStore.setState({ activeWorkspaceId: 'other' });
        else useIDEStore.getState().setWorkspace({ name: 'other', path: '/fixture/other' });
      });
      expect(transport.lost).toHaveBeenCalledTimes(1);
      await waitFor(() => expect(review).not.toBeInTheDocument());
    } finally {
      view.unmount();
      useIDEStore.setState({
        activeWorkspaceId,
        workspace,
        workingDirectory: workspace?.path ?? '',
      });
    }
  }
);

it.each(['docked', 'detached'])(
  'withholds %s controls on a damaged but well-framed display copy',
  async (host) => {
    const { transport, publish } = broker();
    const evidence = { ...pending.evidence, diff: '+ "short\\n"\n+ "more\\n"' };
    await publish({ ...initial, pending: { ...pending, evidence } });
    transport.snapshot.mockResolvedValueOnce({
      ...initial,
      pending: { ...pending, evidence: { ...evidence, diff: '+ "short\\n"' } },
    });
    render(
      <ApprovalProvider transport={transport}>
        {host === 'docked' ? <GolemPanel visible /> : <GolemWindowRoot />}
      </ApprovalProvider>
    );
    await screen.findByText(/File review unavailable/);
    expect(transport.checkEvidence).toHaveBeenCalled();
    expect(transport.lost).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: /Review file change|Allow once/ })).toBeNull();
  }
);

it.each([
  ['deny', 'denied'],
  ['cancel', 'canceled'],
] as const)('submits %s once and reconciles its terminal receipt', async (choice, outcome) => {
  const { transport } = broker();
  const session = new ApprovalSession(transport);
  const disconnect = session.connect();
  await session.refresh();
  const current = session.get().snapshot!;
  transport.snapshot.mockResolvedValueOnce({
    revision: 2,
    granted: false,
    outcomes: [{ number: 1, id: pending.id, operation: 'create', outcome, identity }],
  });
  await session.answer(current, choice);
  await session.answer(current, choice);
  expect(transport.decide).toHaveBeenCalledTimes(1);
  expect(transport.decide).toHaveBeenCalledWith({ revision: 1, id: pending.id, identity, choice });
  expect(session.get().snapshot?.outcomes[0].outcome).toBe(outcome);
  expect(session.get().problem).toBe('');
  disconnect();
});

it('refreshes at the deadline, removes controls and keeps expiry in the transcript across a move', async () => {
  jest.useFakeTimers();
  try {
    const { transport, publish } = broker();
    await publish({ ...initial, pending: { ...pending, deadline: Date.now() + 1000 } });
    const item = {
      id: pending.id,
      number: 8,
      operation: 'create',
      outcome: 'expired',
      identity,
    } as const;
    const panel = (detached: boolean) => (
      <ApprovalProvider transport={transport}>
        {detached ? <GolemWindowRoot /> : <GolemPanel visible />}
      </ApprovalProvider>
    );
    const view = render(panel(false));
    fireEvent.click(await screen.findByRole('button', { name: 'Review file change' }));
    screen.getByRole('button', { name: /Deny/ }).focus();
    transport.snapshot.mockResolvedValueOnce({ revision: 2, granted: false, outcomes: [item] });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(1101);
    });
    expect(screen.queryByRole('button', { name: /Review file change|Allow once/ })).toBeNull();
    expect(screen.getByRole('textbox', { name: /Message Golem/i })).toHaveFocus();
    expect(transport.decide).not.toHaveBeenCalled();
    expect(transport.claim).toHaveBeenCalledWith(item.id, 'outcome', 2);
    await publish({ revision: 3, granted: false, outcomes: [], history: [item] });
    await act(async () => view.rerender(panel(true)));
    const transcript = screen.getByRole('region', { name: 'Golem transcript' });
    const decisions = within(transcript).getByRole('list', { name: 'File decisions' });
    expect(within(decisions).getByRole('listitem')).toHaveAttribute('value', '8');
    expect(decisions).toHaveTextContent('Create file. Expired. Action did not run.');
    expect(decisions).not.toHaveTextContent('two.txt');
    expect(screen.getAllByText(/Expired. Action did not run/)).toHaveLength(1);
    expect(transport.claim.mock.calls.filter(([, kind]) => kind === 'outcome')).toHaveLength(1);
  } finally {
    jest.useRealTimers();
  }
});

it.each([
  ['denied', 'Declined. No file was changed by this request.'],
  ['canceled', 'Canceled. Action did not run.'],
  ['unavailable', 'Review unavailable. The change did not run.'],
] as const)(
  'shows the %s decision in the transcript without repeating evidence',
  async (outcome, message) => {
    const { transport, publish } = broker();
    render(
      <ApprovalProvider transport={transport}>
        <GolemPanel visible />
      </ApprovalProvider>
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Review file change' }));
    screen.getByRole('button', { name: /Deny/ }).focus();
    await publish({
      revision: 2,
      granted: false,
      outcomes: [{ id: pending.id, number: 1, identity, operation: 'create', outcome }],
    });
    const transcript = screen.getByRole('region', { name: 'Golem transcript' });
    expect(within(transcript).getByRole('listitem')).toHaveTextContent(message);
    expect(transcript).not.toHaveTextContent('two.txt');
    expect(screen.getByRole('textbox', { name: /Message Golem/i })).toHaveFocus();
    expect(screen.queryByRole('button', { name: /Review file change/ })).toBeNull();
  }
);
