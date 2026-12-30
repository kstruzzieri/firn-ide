import { useLayoutEffect } from 'react';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { LSPSetupCard } from '../../../components/Editor/LSPSetupCard';
import { describeSetup } from '../../../components/Editor/lspSetupNotice';
import { useIDEStore } from '../../../stores/ideStore';
import type { LSPServerStatus } from '../../../stores/lspStore';

const mockRetry = jest.fn().mockResolvedValue(undefined);
const mockSetInterpreter = jest.fn().mockResolvedValue(undefined);
const mockClearInterpreter = jest.fn().mockResolvedValue(undefined);
const mockDoctor = jest.fn().mockResolvedValue({ family: 'python', candidates: ['/cand'] });

jest.mock('../../../wails/bindings', () => ({
  LSPRetryProvision: (...args: unknown[]) => mockRetry(...args),
  LSPSetInterpreter: (...args: unknown[]) => mockSetInterpreter(...args),
  LSPClearInterpreter: (...args: unknown[]) => mockClearInterpreter(...args),
  LSPDoctor: (...args: unknown[]) => mockDoctor(...args),
}));

function status(overrides: Partial<LSPServerStatus>): LSPServerStatus {
  return { family: 'python', workspace: '/proj', state: 'ready', ...overrides };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function picker(projectRoot?: string) {
  return status({ setupState: 'missing_interpreter', action: 'select_interpreter', projectRoot });
}

function combobox() {
  return screen.getByRole<HTMLSelectElement>('combobox', { name: /select interpreter/i });
}

function expectNotice(region: HTMLElement, current: LSPServerStatus) {
  const notice = describeSetup(current)!;
  expect(screen.getByRole('status')).toBe(region);
  expect(region).toHaveAttribute('aria-live', 'polite');
  expect(region.textContent).toBe(notice.message + notice.hint);
  expect(within(region).queryByRole('combobox')).toBeNull();
  expect(within(region).queryByRole('button')).toBeNull();
}

async function expectSilentListUpdate(region: HTMLElement, update: () => Promise<void>) {
  const changed = jest.fn();
  const observer = new MutationObserver(changed);
  observer.observe(region, { childList: true, characterData: true, subtree: true });
  try {
    await act(update);
    expect(changed).not.toHaveBeenCalled();
  } finally {
    observer.disconnect();
  }
}

// Calls run in the layout phase of the commit that renders it: after every
// layout cleanup of that commit, before any passive effect.
function DuringCommit({ run }: { run?: () => void }) {
  useLayoutEffect(() => {
    run?.();
  }, [run]);
  return null;
}

beforeEach(() => {
  jest.clearAllMocks();
  useIDEStore.setState(useIDEStore.getInitialState());
  useIDEStore.setState({ workspace: { name: 'ws', path: '/ws' } });
  // mockReset drops once-values a test queued but never consumed.
  mockSetInterpreter.mockReset().mockResolvedValue(undefined);
  mockDoctor.mockReset().mockResolvedValue({ family: 'python', candidates: ['/cand'] });
});

describe('describeSetup', () => {
  it('returns null when ready', () => {
    expect(describeSetup(status({ setupState: 'ready' }))).toBeNull();
  });

  it('returns null when setupState is absent', () => {
    expect(describeSetup(status({}))).toBeNull();
  });

  it('describes a missing interpreter with a venv hint', () => {
    const notice = describeSetup(status({ setupState: 'missing_interpreter' }));
    expect(notice).not.toBeNull();
    expect(notice!.tone).toBe('warning');
    expect(notice!.hint.toLowerCase()).toContain('venv');
  });

  it('describes a missing server as an error', () => {
    const notice = describeSetup(status({ setupState: 'missing_server' }));
    expect(notice!.tone).toBe('error');
  });

  it('shows a 0% download hint when provisionPct is zero', () => {
    const notice = describeSetup(status({ setupState: 'provisioning', provisionPct: 0 }));
    expect(notice!.hint).toContain('(0%)');
  });

  it('describes an active manual override when ready', () => {
    const notice = describeSetup(
      status({ setupState: 'ready', configSource: 'override', interpreterPath: '/manual/python' })
    );
    expect(notice).not.toBeNull();
    expect(notice!.tone).toBe('info');
    expect(notice!.message).toContain('/manual/python');
  });

  it('still returns null when ready without an override', () => {
    expect(describeSetup(status({ setupState: 'ready', configSource: 'detected' }))).toBeNull();
  });

  it('uses ASCII ellipsis in the provisioning message', () => {
    const notice = describeSetup(status({ setupState: 'provisioning' }));
    expect(notice!.message).toContain('...');
    expect(notice!.message).not.toContain('…');
  });
});

describe('LSPSetupCard', () => {
  it('announces only the fallback message and hint while the focused picker loads', async () => {
    const user = userEvent.setup();
    const doctor = deferred<{ candidates: string[] }>();
    mockDoctor.mockReturnValueOnce(doctor.promise);
    const { rerender } = render(<LSPSetupCard status={undefined} workspacePath="" />);
    const region = screen.getByRole('status');
    expect(region).toHaveAttribute('aria-live', 'polite');
    expect(region).toBeEmptyDOMElement();

    const fallback = status({ setupState: 'config_degraded', action: 'select_interpreter' });
    rerender(<LSPSetupCard status={fallback} workspacePath="/proj" />);
    expectNotice(region, fallback);
    const select = combobox();
    await user.tab();
    expect(select).toHaveFocus();

    await expectSilentListUpdate(region, async () => {
      doctor.resolve({ candidates: ['/proj/python'] });
      await doctor.promise;
    });
    expect(within(select).getByRole('option', { name: '/proj/python' })).toBeInTheDocument();
    expect(select).toHaveFocus();
    expectNotice(region, fallback);
  });

  it('renders nothing but its empty status region when ready', () => {
    render(<LSPSetupCard status={status({ setupState: 'ready' })} workspacePath="/proj" />);
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
  });

  // WebKit posts AXLiveRegionCreated, not AXLiveRegionChanged, for a live region
  // inserted together with its text, and VoiceOver says nothing; the packaged app
  // recorded that for "Using a fallback interpreter". jsdom has no accessibility tree, so this pins the
  // cause: the region is mounted before the text arrives and keeps its class.
  // Its wrapper keeps its layout class too: a packaged build whose wrapper gained
  // that class together with the text recorded AXLiveRegionCreated beside the change.
  it('keeps its status region mounted and unstyled while there is no notice', () => {
    const { container, rerender } = render(
      <LSPSetupCard status={status({ setupState: 'ready' })} workspacePath="/proj" />
    );
    const region = screen.getByRole('status');
    const card = container.firstElementChild;
    expect(region).toBeEmptyDOMElement();
    expect(card).toHaveClass('card');
    expect(card).not.toHaveClass('visible');

    rerender(
      <LSPSetupCard status={status({ setupState: 'missing_interpreter' })} workspacePath="/proj" />
    );
    expect(screen.getByRole('status')).toBe(region);
    expect(region).toHaveTextContent(/no python interpreter/i);
    expect(region).not.toHaveAttribute('class');
    expect(container.firstElementChild).toBe(card);
    expect(card).toHaveClass('card', 'visible');
  });

  // Keep the named tone from #697 available separately from the live text.
  it.each([
    ['missing_server', 'Error'],
    ['missing_interpreter', 'Warning'],
  ] as const)('names the %s tone with an icon', (setupState, label) => {
    render(<LSPSetupCard status={status({ setupState })} workspacePath="/proj" />);
    const region = screen.getByRole('status');
    expect(region).not.toContainElement(screen.getByRole('img', { name: label }));
    expect(region).not.toHaveAttribute('class');
  });

  it('gives an info notice no icon', () => {
    render(<LSPSetupCard status={status({ setupState: 'provisioning' })} workspacePath="/proj" />);
    expect(screen.getByRole('status')).toHaveTextContent(/setting up language server/i);
    expect(screen.queryByRole('img')).toBeNull();
  });

  it('renders the message and hint for missing_interpreter', () => {
    render(
      <LSPSetupCard status={status({ setupState: 'missing_interpreter' })} workspacePath="/proj" />
    );
    expect(screen.getByRole('status')).toBeInTheDocument();
    expect(screen.getByText(/no python interpreter/i)).toBeInTheDocument();
  });

  it('offline status renders Retry wired to LSPRetryProvision with the status project root', async () => {
    const user = userEvent.setup();
    render(
      <LSPSetupCard
        status={status({
          setupState: 'offline',
          action: 'retry',
          projectRoot: '/proj/services/api',
        })}
        workspacePath="/proj"
      />
    );
    await user.click(screen.getByRole('button', { name: /retry/i }));
    expect(mockRetry).toHaveBeenCalledWith('python', '/proj/services/api');
  });

  it('keeps Retry separate from a non-Python offline notice and clears the same region', async () => {
    const user = userEvent.setup();
    const offline = status({ family: 'go', setupState: 'offline', action: 'retry' });
    const { rerender } = render(<LSPSetupCard status={offline} workspacePath="/proj" />);
    const region = screen.getByRole('status');
    expectNotice(region, offline);
    await user.tab();
    expect(screen.getByRole('button', { name: 'Retry' })).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(mockRetry).toHaveBeenCalledWith('go', '/proj');
    expect(mockDoctor).not.toHaveBeenCalled();

    rerender(<LSPSetupCard status={undefined} workspacePath="" />);
    expect(screen.getByRole('status')).toBe(region);
    expect(region).toBeEmptyDOMElement();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('reports Retry failures', async () => {
    mockRetry.mockRejectedValueOnce(new Error('network unavailable'));
    const user = userEvent.setup();
    render(
      <LSPSetupCard
        status={status({ setupState: 'offline', action: 'retry' })}
        workspacePath="/proj"
      />
    );
    await user.click(screen.getByRole('button', { name: /retry/i }));
    await waitFor(() =>
      expect(useIDEStore.getState().toast).toEqual({
        message: 'Failed to retry LSP provisioning: network unavailable',
        type: 'error',
      })
    );
  });

  it('provisioning shows progress and no Retry button', () => {
    render(
      <LSPSetupCard
        status={status({ setupState: 'provisioning', provisionPct: 25 })}
        workspacePath="/proj"
      />
    );
    expect(screen.getByText(/25%/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /retry/i })).toBeNull();
  });

  it('select_interpreter populates candidates from LSPDoctor and sets on choose', async () => {
    const user = userEvent.setup();
    render(
      <LSPSetupCard
        status={status({ setupState: 'missing_interpreter', action: 'select_interpreter' })}
        workspacePath="/proj"
      />
    );
    const option = await screen.findByRole('option', { name: '/cand' });
    expect(option).toBeInTheDocument();
    await user.selectOptions(
      screen.getByRole('combobox', { name: /select interpreter/i }),
      '/cand'
    );
    expect(mockSetInterpreter).toHaveBeenCalledWith('/ws', '/proj', '/cand');
  });

  it('ready with an active override renders Reset to auto wired to clear', async () => {
    const user = userEvent.setup();
    const manual = status({
      setupState: 'ready',
      configSource: 'override',
      interpreterPath: '/manual/python',
    });
    const { rerender } = render(<LSPSetupCard status={manual} workspacePath="/proj" />);
    const region = screen.getByRole('status');
    expectNotice(region, manual);
    await user.tab();
    expect(screen.getByRole('button', { name: 'Reset to auto' })).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(mockClearInterpreter).toHaveBeenCalledWith('/ws', '/proj');
    rerender(<LSPSetupCard status={status({ setupState: 'ready' })} workspacePath="/proj" />);
    expect(screen.getByRole('status')).toBe(region);
    expect(region).toBeEmptyDOMElement();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('reports Reset-to-auto failures', async () => {
    mockClearInterpreter.mockRejectedValueOnce(new Error('workspace write failed'));
    const user = userEvent.setup();
    render(
      <LSPSetupCard
        status={status({ setupState: 'ready', configSource: 'override' })}
        workspacePath="/proj"
      />
    );
    await user.click(screen.getByRole('button', { name: /reset to auto/i }));
    await waitFor(() =>
      expect(useIDEStore.getState().toast).toEqual({
        message: 'Failed to reset the Python interpreter: workspace write failed',
        type: 'error',
      })
    );
  });

  it('renders Reset to auto when an interpreter override is active', async () => {
    const user = userEvent.setup();
    render(
      <LSPSetupCard
        status={status({ setupState: 'config_degraded', configSource: 'override' })}
        workspacePath="/proj"
      />
    );
    await user.click(screen.getByRole('button', { name: /reset to auto/i }));
    expect(mockClearInterpreter).toHaveBeenCalledWith('/ws', '/proj');
  });

  it('refused Set shows a toast and resets the same select in place', async () => {
    mockSetInterpreter.mockRejectedValueOnce(new Error('write refused'));
    const user = userEvent.setup();
    render(<LSPSetupCard status={picker()} workspacePath="/proj" />);
    await screen.findByRole('option', { name: '/cand' });
    const before = combobox();
    await user.selectOptions(before, '/cand');
    await waitFor(() =>
      expect(useIDEStore.getState().toast).toEqual({
        message: 'Failed to set the Python interpreter: write refused',
        type: 'error',
      })
    );
    const after = combobox();
    expect(after).toBe(before);
    expect(after.value).toBe('');
    expect(after).toHaveFocus();
  });

  it('a stale rejection does not reset a newer pick', async () => {
    mockDoctor.mockResolvedValue({ family: 'python', candidates: ['/cand', '/cand2'] });
    const first = deferred<void>();
    mockSetInterpreter.mockReturnValueOnce(first.promise);
    const user = userEvent.setup();
    render(<LSPSetupCard status={picker()} workspacePath="/proj" />);
    await screen.findByRole('option', { name: '/cand2' });
    await user.selectOptions(combobox(), '/cand');
    await user.selectOptions(combobox(), '/cand2');
    await act(async () => {
      first.reject(new Error('write refused'));
      await first.promise.catch(() => {});
    });
    expect(combobox().value).toBe('/cand2');
    expect(useIDEStore.getState().toast).toBeNull();
  });

  it('a rejection after the target changed is ignored', async () => {
    const pending = deferred<void>();
    mockSetInterpreter.mockReturnValueOnce(pending.promise);
    const user = userEvent.setup();
    const { rerender } = render(<LSPSetupCard status={picker('/proj/a')} workspacePath="/proj" />);
    await screen.findByRole('option', { name: '/cand' });
    await user.selectOptions(combobox(), '/cand');
    mockDoctor.mockResolvedValue({ family: 'python', candidates: ['/b-py'] });
    rerender(<LSPSetupCard status={picker('/proj/b')} workspacePath="/proj" />);
    await screen.findByRole('option', { name: '/b-py' });
    const shown = combobox().value;
    await act(async () => {
      pending.reject(new Error('write refused'));
      await pending.promise.catch(() => {});
    });
    expect(combobox().value).toBe(shown);
    expect(useIDEStore.getState().toast).toBeNull();
  });

  // A rejection can settle after React commits the new target and before its
  // passive effects flush. A thenable whose handler the test calls from a
  // layout effect puts the rejection exactly there.
  it("a rejection settling before the new target's effects flush is ignored", async () => {
    let rejectSet: ((error: unknown) => void) | undefined;
    mockSetInterpreter.mockReturnValueOnce({
      catch: (handler: (error: unknown) => void) => {
        rejectSet = handler;
      },
    });
    const user = userEvent.setup();
    const view = (projectRoot: string, run?: () => void) => (
      <>
        <LSPSetupCard status={picker(projectRoot)} workspacePath="/proj" />
        <DuringCommit run={run} />
      </>
    );
    const { rerender } = render(view('/proj/a'));
    await screen.findByRole('option', { name: '/cand' });
    await user.selectOptions(combobox(), '/cand');
    expect(rejectSet).toBeDefined();
    rerender(view('/proj/b', () => rejectSet?.(new Error('write refused'))));
    expect(useIDEStore.getState().toast).toBeNull();
    await screen.findByRole('option', { name: '/cand' });
  });

  it('a rejection after the opened folder changed is ignored', async () => {
    const pending = deferred<void>();
    mockSetInterpreter.mockReturnValueOnce(pending.promise);
    const user = userEvent.setup();
    render(<LSPSetupCard status={picker()} workspacePath="/proj" />);
    await screen.findByRole('option', { name: '/cand' });
    await user.selectOptions(combobox(), '/cand');
    act(() => useIDEStore.setState({ workspace: { name: 'other', path: '/other' } }));
    await screen.findByRole('option', { name: '/cand' });
    const shown = combobox().value;
    await act(async () => {
      pending.reject(new Error('write refused'));
      await pending.promise.catch(() => {});
    });
    expect(combobox().value).toBe(shown);
    expect(useIDEStore.getState().toast).toBeNull();
  });

  it('a target change returns the select to the placeholder', async () => {
    mockDoctor.mockResolvedValue({ family: 'python', candidates: ['/usr/bin/python3'] });
    const user = userEvent.setup();
    const { rerender } = render(<LSPSetupCard status={picker('/proj/a')} workspacePath="/proj" />);
    await screen.findByRole('option', { name: '/usr/bin/python3' });
    await user.selectOptions(combobox(), '/usr/bin/python3');
    expect(combobox().value).toBe('/usr/bin/python3');
    const doctorB = deferred<{ family: string; candidates: string[] }>();
    mockDoctor.mockReturnValueOnce(doctorB.promise);
    rerender(<LSPSetupCard status={picker('/proj/b')} workspacePath="/proj" />);
    await act(async () => {
      doctorB.resolve({ family: 'python', candidates: ['/usr/bin/python3'] });
      await doctorB.promise;
    });
    await screen.findByRole('option', { name: '/usr/bin/python3' });
    expect(combobox().value).toBe('');
  });

  it("previous target's candidates are not offered while Doctor is pending", async () => {
    mockDoctor.mockResolvedValueOnce({ family: 'python', candidates: ['/a-py'] });
    const { rerender } = render(<LSPSetupCard status={picker('/proj/a')} workspacePath="/proj" />);
    await screen.findByRole('option', { name: '/a-py' });
    mockDoctor.mockReturnValueOnce(new Promise(() => {}));
    rerender(<LSPSetupCard status={picker('/proj/b')} workspacePath="/proj" />);
    expect(mockDoctor).toHaveBeenLastCalledWith('/proj/b');
    expect(screen.queryByRole('option', { name: '/a-py' })).toBeNull();
  });

  it('ignores a late list from the previous workspace without disturbing focus or status', async () => {
    const user = userEvent.setup();
    const oldList = deferred<{ candidates: string[] }>();
    mockDoctor.mockReturnValueOnce(oldList.promise);
    const { rerender } = render(<LSPSetupCard status={picker()} workspacePath="/proj" />);
    const region = screen.getByRole('status');

    const next = status({
      workspace: '/other',
      setupState: 'config_degraded',
      action: 'select_interpreter',
      interpreterPath: '/other/python',
    });
    rerender(<LSPSetupCard status={undefined} workspacePath="" />);
    expect(region).toBeEmptyDOMElement();
    act(() => useIDEStore.setState({ workspace: { name: 'other', path: '/other' } }));
    rerender(<LSPSetupCard status={next} workspacePath="/other" />);
    expect(mockDoctor.mock.calls).toEqual([['/proj'], ['/other']]);
    await screen.findByRole('option', { name: '/cand' });
    expectNotice(region, next);
    await user.tab();
    const select = combobox();
    expect(select).toHaveFocus();

    await expectSilentListUpdate(region, async () => {
      oldList.resolve({ candidates: ['/proj/python'] });
      await oldList.promise;
    });
    expect(screen.queryByRole('option', { name: '/proj/python' })).toBeNull();
    expect(within(select).getByRole('option', { name: '/cand' })).toBeInTheDocument();
    expect(select).toHaveFocus();
    expectNotice(region, next);
  });

  it('a folder change with the same target refetches candidates', async () => {
    render(<LSPSetupCard status={picker('/proj')} workspacePath="/proj" />);
    await screen.findByRole('option', { name: '/cand' });
    mockDoctor.mockReturnValueOnce(new Promise(() => {}));
    act(() => useIDEStore.setState({ workspace: { name: 'other', path: '/other' } }));
    expect(mockDoctor).toHaveBeenCalledTimes(2);
    expect(mockDoctor).toHaveBeenLastCalledWith('/proj');
    expect(screen.queryByRole('option', { name: '/cand' })).toBeNull();
  });

  it('all actions use projectRoot over workspacePath', async () => {
    const user = userEvent.setup();
    const sub = { setupState: 'missing_interpreter', projectRoot: '/proj/sub' } as const;
    const { rerender } = render(
      <LSPSetupCard
        status={status({ ...sub, action: 'select_interpreter', configSource: 'override' })}
        workspacePath="/proj"
      />
    );
    await screen.findByRole('option', { name: '/cand' });
    await user.selectOptions(combobox(), '/cand');
    await user.click(screen.getByRole('button', { name: /reset to auto/i }));
    rerender(<LSPSetupCard status={status({ ...sub, action: 'retry' })} workspacePath="/proj" />);
    await user.click(screen.getByRole('button', { name: /retry/i }));
    expect(mockDoctor).toHaveBeenCalledWith('/proj/sub');
    expect(mockSetInterpreter).toHaveBeenCalledWith('/ws', '/proj/sub', '/cand');
    expect(mockClearInterpreter).toHaveBeenCalledWith('/ws', '/proj/sub');
    expect(mockRetry).toHaveBeenCalledWith('python', '/proj/sub');
  });
});
