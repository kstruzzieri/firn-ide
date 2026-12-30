import { StrictMode } from 'react';
import {
  act,
  createEvent,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { StatusBar } from '../../components/StatusBar';
import { Terminal } from '../../components/Terminal';
import { useConflictProjectionSync } from '../../hooks/useProblemsProjection';
import { useIDEStore } from '../../stores/ideStore';
import { useTerminalStore } from '../../stores/terminalStore';
import { useGitStore, type MergeSession } from '../../stores/gitStore';
import { useLSPStore, type LSPDiagnostic } from '../../stores/lspStore';
import { git, ResizeTerminal, runhistory } from '../../wails/bindings';
import { EventsOn } from '../../wails/runtime';
import { Terminal as XTerm } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { MONO_FALLBACK_STACK, MONO_FONT_STACK } from '../../utils/fonts';

const mockCreateTerminal = jest.fn();
const mockCloseTerminal = jest.fn();
const mockGetRunHistoryRecord = jest.fn();
const mockGitConflictState = jest.fn();

jest.mock('../../wails/bindings', () => {
  const actual = jest.requireActual('../../wails/bindings');
  return {
    ...actual,
    CreateTerminal: (...args: unknown[]) => mockCreateTerminal(...args),
    WriteTerminal: jest.fn(),
    WriteTerminalBinary: jest.fn(),
    CloseTerminal: (...args: unknown[]) => mockCloseTerminal(...args),
    ResizeTerminal: jest.fn(),
    GetRunHistoryRecord: (...args: unknown[]) => mockGetRunHistoryRecord(...args),
    GitConflictState: (...args: unknown[]) => mockGitConflictState(...args),
  };
});

jest.mock('../../wails/runtime', () => ({
  EventsOn: jest.fn(() => jest.fn()),
}));

function conflictRegion(index: number, hasBase = false) {
  return {
    index,
    startLine: index * 8 + 1,
    endLine: index * 8 + (hasBase ? 8 : 6),
    ours: ['ours'],
    base: hasBase ? ['base'] : [],
    theirs: ['theirs'],
    hasBase,
    oursLabel: 'HEAD',
    theirLabel: 'feature',
    baseEndsWithNewline: true,
    oursEndsWithNewline: true,
    theirsEndsWithNewline: true,
  };
}

function conflictState(path: string, regions: ReturnType<typeof conflictRegion>[]) {
  const stage = { hash: 'abc123', mode: '100644', size: 12 };
  return {
    stages: { path, base: stage, ours: stage, theirs: stage, binary: false },
    snapshot: {
      content: '<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> feature\n',
      encoding: 'utf-8',
      lineEndings: 'lf',
      regions,
    },
    heads: {
      operation: 'merge',
      ours: { label: 'main', hash: 'abc123', subject: 'main change' },
      theirs: { label: 'feature', hash: 'def456', subject: 'feature change' },
    },
    sourceVersion: `version:${path}`,
  };
}

function setGitStatus(
  repoRoot: string,
  files: Array<{ path: string; index: string; worktree: string; unmerged: boolean }>,
  statusRevision = 1
) {
  useGitStore.setState({
    root: repoRoot,
    epoch: 1,
    statusRevision,
    status: new git.RepoStatus({
      isRepo: true,
      repoRoot,
      branch: 'main',
      upstream: 'origin/main',
      ahead: 0,
      behind: 0,
      files,
    }),
  });
}

function diagnostic(message: string, source = 'gopls'): LSPDiagnostic {
  return {
    range: { start: { line: 2, character: 0 }, end: { line: 2, character: 7 } },
    severity: 1,
    source,
    message,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** The conflict-read effect lives at App level, always mounted; mirror that here. */
function TerminalWithConflictSync() {
  useConflictProjectionSync();
  return <Terminal />;
}

describe('Terminal component', () => {
  beforeEach(() => {
    mockCreateTerminal.mockReset();
    mockCloseTerminal.mockReset();
    mockGetRunHistoryRecord.mockReset();
    mockCloseTerminal.mockResolvedValue(undefined);
    mockCreateTerminal.mockResolvedValueOnce('term-1').mockResolvedValueOnce('term-2');
    mockGetRunHistoryRecord.mockResolvedValue({
      version: 1,
      historyId: '018f0000-0000-7000-8000-000000000001',
      kind: runhistory.RecordKind.RecordKindOrdinary,
      profileId: 'p1',
      profileName: 'Build',
      state: 'success',
      exitCode: 0,
      startedAt: 1,
      completedAt: 2,
      outputAvailable: true,
      entries: [],
    });
    useIDEStore.setState({
      activeTerminalTab: 'terminal',
      runOutputs: {},
      runInstanceIdsByProfile: {},
      latestRunInstanceIdByProfile: {},
      runCompounds: {},
      compoundIdByRunInstance: {},
      activeRunOutputId: null,
      toast: null,
    });
    useTerminalStore.setState({
      terminalSessions: [],
      activeTerminalSessionId: null,
    });
  });

  it('does not auto-create a session; the panel waits for an explicit +', () => {
    render(<Terminal />);

    // No PTY is spawned on mount — a shell only starts when the user asks.
    expect(mockCreateTerminal).not.toHaveBeenCalled();
    expect(screen.queryByText('Terminal 1')).not.toBeInTheDocument();
    expect(screen.getByLabelText('New terminal session')).toBeInTheDocument();
  });

  it('creates a session on demand, starting the shell in the loaded workspace root', async () => {
    useIDEStore.setState({
      workspace: { name: 'flux-ml', path: '/repo/flux-ml' } as ReturnType<
        typeof useIDEStore.getState
      >['workspace'],
    });

    render(<Terminal />);
    fireEvent.click(screen.getByLabelText('New terminal session'));

    expect(await screen.findByText('Terminal 1')).toBeInTheDocument();
    // The PTY must spawn in the workspace, not the app process's cwd (which
    // under wails dev is the firn checkout itself).
    // jsdom lays nothing out, so the size is the one xterm starts with.
    expect(mockCreateTerminal).toHaveBeenCalledWith('/repo/flux-ml', 24, 80);
  });

  it('routes a terminal:output event only to the xterm session matching its termId', async () => {
    render(<Terminal />);
    fireEvent.click(screen.getByLabelText('New terminal session'));
    expect(await screen.findByText('Terminal 1')).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText('New terminal session'));
    expect(await screen.findByText('Terminal 2')).toBeInTheDocument();

    // The single-payload contract (#273 Task 4): the backend now emits one
    // { termId, data } object per "terminal:output" event instead of two
    // positional (id, data) arguments.
    const registration = jest
      .mocked(EventsOn)
      .mock.calls.find(([event]) => event === 'terminal:output');
    expect(registration).toBeDefined();
    const handler = registration![1] as (evt: { termId: string; data: string }) => void;

    const writeSpy = jest.spyOn(XTerm.prototype, 'write');
    writeSpy.mockClear();

    act(() => {
      handler({ termId: 'term-1', data: 'hello from term-1' });
    });

    // With two live sessions mounted, a mis-routed event would write into
    // both xterm instances instead of just the matching one.
    expect(writeSpy).toHaveBeenCalledTimes(1);
    expect(writeSpy).toHaveBeenCalledWith('hello from term-1');

    writeSpy.mockRestore();
  });

  it('leaves the terminal panel empty after closing the last session and resets the next default title', async () => {
    render(<Terminal />);
    fireEvent.click(screen.getByLabelText('New terminal session'));

    expect(await screen.findByText('Terminal 1')).toBeInTheDocument();
    expect(mockCreateTerminal).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByLabelText('Close Terminal 1'));

    await waitFor(() => {
      expect(screen.queryByText('Terminal 1')).not.toBeInTheDocument();
    });
    expect(mockCloseTerminal).toHaveBeenCalledWith('term-1');
    expect(mockCreateTerminal).toHaveBeenCalledTimes(1);
    expect(screen.getByLabelText('New terminal session')).toBeInTheDocument();

    fireEvent.click(screen.getByLabelText('New terminal session'));

    expect(await screen.findByText('Terminal 1')).toBeInTheDocument();
    expect(screen.queryByText('Terminal 2')).not.toBeInTheDocument();
    expect(mockCreateTerminal).toHaveBeenCalledTimes(2);
  });

  it('retains no output a closed session emits while its shell exits', async () => {
    // The backend reuses no IDs, so a buffer kept for a closed one is never
    // drained. Reusing 'term-1' here makes any retained bytes observable: the
    // next session to attach under that ID would replay them.
    mockCreateTerminal.mockReset();
    mockCreateTerminal.mockResolvedValue('term-1');

    render(<Terminal />);
    fireEvent.click(screen.getByLabelText('New terminal session'));
    expect(await screen.findByText('Terminal 1')).toBeInTheDocument();

    const registration = jest
      .mocked(EventsOn)
      .mock.calls.find(([event]) => event === 'terminal:output');
    const handler = registration![1] as (evt: { termId: string; data: string }) => void;

    fireEvent.click(screen.getByLabelText('Close Terminal 1'));
    await waitFor(() => {
      expect(screen.queryByText('Terminal 1')).not.toBeInTheDocument();
    });

    // The shell's final bytes land after the frontend dropped its session.
    act(() => {
      handler({ termId: 'term-1', data: 'logout\r\n' });
    });

    const writeSpy = jest.spyOn(XTerm.prototype, 'write');
    writeSpy.mockClear();

    fireEvent.click(screen.getByLabelText('New terminal session'));
    expect(await screen.findByText('Terminal 1')).toBeInTheDocument();

    expect(writeSpy).not.toHaveBeenCalledWith('logout\r\n');
    writeSpy.mockRestore();
  });

  it('replays output a new shell emits before its session reaches the store', async () => {
    // The PTY can print its first prompt before CreateTerminal resolves. A
    // fresh ID: the output registry is module state shared across this file.
    const spawn = deferred<string>();
    mockCreateTerminal.mockReset();
    mockCreateTerminal.mockReturnValueOnce(spawn.promise);

    render(<Terminal />);
    fireEvent.click(screen.getByLabelText('New terminal session'));

    const registration = jest
      .mocked(EventsOn)
      .mock.calls.find(([event]) => event === 'terminal:output');
    const handler = registration![1] as (evt: { termId: string; data: string }) => void;
    act(() => {
      handler({ termId: 'term-early', data: 'first prompt $ ' });
    });

    const writeSpy = jest.spyOn(XTerm.prototype, 'write');
    writeSpy.mockClear();

    await act(async () => {
      spawn.resolve('term-early');
    });
    expect(await screen.findByText('Terminal 1')).toBeInTheDocument();

    expect(writeSpy).toHaveBeenCalledWith('first prompt $ ');
    writeSpy.mockRestore();
  });

  it('surfaces a failed spawn and lets the user retry with +', async () => {
    mockCreateTerminal.mockReset();
    mockCreateTerminal.mockRejectedValueOnce(new Error('pty unavailable'));
    mockCreateTerminal.mockResolvedValueOnce('term-1');

    render(<Terminal />);
    fireEvent.click(screen.getByLabelText('New terminal session'));

    await waitFor(() => {
      expect(useIDEStore.getState().toast?.message).toContain('pty unavailable');
    });
    expect(mockCreateTerminal).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByLabelText('New terminal session'));

    expect(await screen.findByText('Terminal 1')).toBeInTheDocument();
    expect(mockCreateTerminal).toHaveBeenCalledTimes(2);
  });

  it('uses manual keyboard navigation within the panel tablist', () => {
    render(<Terminal />);

    const panelTabs = within(screen.getByRole('tablist', { name: 'Terminal panels' }));
    const output = panelTabs.getByRole('tab', { name: 'Output' });
    const problems = panelTabs.getByRole('tab', { name: 'Problems' });
    const terminal = panelTabs.getByRole('tab', { name: 'Terminal' });
    expect([output.tabIndex, problems.tabIndex, terminal.tabIndex]).toEqual([-1, -1, 0]);

    terminal.focus();
    fireEvent.keyDown(terminal, { key: 'ArrowLeft' });
    expect(problems).toHaveFocus();
    expect(useIDEStore.getState().activeTerminalTab).toBe('terminal');

    fireEvent.keyDown(problems, { key: 'Home' });
    expect(output).toHaveFocus();
    fireEvent.keyDown(output, { key: 'ArrowLeft' });
    expect(terminal).toHaveFocus();
    fireEvent.keyDown(terminal, { key: 'End' });
    expect(terminal).toHaveFocus();
  });

  it('associates every panel tab with the named Terminal panel', () => {
    render(<Terminal />);

    const tablist = screen.getByRole('tablist', { name: 'Terminal panels' });
    const tabs = within(tablist).getAllByRole('tab');
    const panel = screen.getByRole('tabpanel');
    expect(panel).toHaveAttribute('id', 'terminal-panel-content');
    for (const tab of tabs) expect(tab).toHaveAttribute('aria-controls', panel.id);
    expect(panel).toHaveAttribute(
      'aria-labelledby',
      within(tablist).getByRole('tab', { name: 'Terminal' }).id
    );
  });

  it('renders retained output tabs without treating two runs of one profile as All Profiles', () => {
    useIDEStore.setState({
      activeTerminalTab: 'output',
      runProfiles: [{ id: 'p1', name: 'Build', type: 'single', source: 'user' }],
      runOutputs: {
        r1: {
          runInstanceId: 'r1',
          profileId: 'p1',
          state: 'success',
          exitCode: 0,
          entries: [],
        },
        r2: {
          runInstanceId: 'r2',
          profileId: 'p1',
          state: 'running',
          exitCode: 0,
          entries: [],
        },
      },
      runInstanceIdsByProfile: { p1: ['r1', 'r2'] },
      latestRunInstanceIdByProfile: { p1: 'r2' },
      activeRunOutputId: 'r2',
    });

    render(<Terminal />);

    expect(screen.getAllByText('Build (previous)').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Build').length).toBeGreaterThan(0);
    expect(screen.queryByTitle('All Profiles Timeline')).not.toBeInTheDocument();
  });

  it.each([
    ['idle', 'Idle', 'polygon'],
    ['stopped', 'Stopped', 'rect'],
  ])('shows a distinct %s mark and saved name in both tab rows (#700)', (state, name, shape) => {
    const historyId = '018f0000-0000-7000-8000-000000000001';
    useIDEStore.setState({
      activeTerminalTab: 'output',
      runHistorySummaries: {
        [historyId]: {
          historyId,
          kind: runhistory.RecordKind.RecordKindOrdinary,
          profileId: 'build',
          profileName: 'Build',
          state,
          exitCode: 0,
          startedAt: 1,
          completedAt: 2,
          outputAvailable: true,
        },
      },
    });
    render(<Terminal />);
    const tabs = screen.getAllByRole('button', { name: `${name} Build (saved)` });
    expect(tabs).toHaveLength(2);
    for (const tab of tabs) {
      expect(within(tab).getByRole('img').querySelector(shape)).toBeInTheDocument();
    }
  });

  it('keeps archive-only output navigable from the outer Output tab row', async () => {
    const historyId = '018f0000-0000-7000-8000-000000000001';
    const archived = {
      historyId,
      kind: runhistory.RecordKind.RecordKindOrdinary,
      profileId: 'p1',
      profileName: 'Build',
      state: 'success',
      exitCode: 0,
      startedAt: 1,
      completedAt: 2,
      outputAvailable: true,
    };
    useIDEStore.setState({
      activeTerminalTab: 'output',
      runProfiles: [{ id: 'p1', name: 'Build', type: 'single', source: 'user' }],
      runOutputs: {},
      runInstanceIdsByProfile: {},
      runHistorySummaries: { [historyId]: archived },
      runHistoryRecords: { [historyId]: archived },
      activeRunOutputId: null,
    });

    render(<Terminal />);

    const archiveTab = screen
      .getAllByRole('button', { name: 'Passed Build (saved)' })
      .find((tab) => tab.classList.contains('sessionTab'));
    expect(archiveTab).toBeInTheDocument();
    fireEvent.click(archiveTab as HTMLElement);
    expect(useIDEStore.getState().activeRunOutputId).toBe(`history:${historyId}`);
    await waitFor(() => expect(mockGetRunHistoryRecord).toHaveBeenCalledWith(historyId));
  });

  it('gives one live run and one saved archive unique names in both output tab rows', () => {
    const historyId = '018f0000-0000-7000-8000-000000000010';
    const archived = {
      historyId,
      kind: runhistory.RecordKind.RecordKindOrdinary,
      profileId: 'p1',
      profileName: 'Build',
      state: 'success',
      exitCode: 0,
      startedAt: 1,
      completedAt: 2,
      outputAvailable: true,
    };
    useIDEStore.setState({
      activeTerminalTab: 'output',
      runProfiles: [{ id: 'p1', name: 'Build', type: 'single', source: 'user' }],
      runOutputs: {
        live: {
          runInstanceId: 'live',
          profileId: 'p1',
          state: 'running',
          exitCode: 0,
          entries: [],
        },
      },
      runInstanceIdsByProfile: { p1: ['live'] },
      latestRunInstanceIdByProfile: { p1: 'live' },
      runHistorySummaries: { [historyId]: archived },
      runHistoryRecords: { [historyId]: archived },
      activeRunOutputId: 'live',
    });

    render(<Terminal />);

    expect(screen.getAllByRole('button', { name: 'Running Build' })).toHaveLength(2);
    expect(screen.getAllByRole('button', { name: 'Passed Build (saved)' })).toHaveLength(2);
  });

  it('gives two saved archives unique ordinal names in both output tab rows', () => {
    const olderId = '018f0000-0000-7000-8000-000000000011';
    const newerId = '018f0000-0000-7000-8000-000000000012';
    const older = {
      historyId: olderId,
      kind: runhistory.RecordKind.RecordKindOrdinary,
      profileId: 'p1',
      profileName: 'Build',
      state: 'success',
      exitCode: 0,
      startedAt: 1,
      completedAt: 2,
      outputAvailable: true,
    };
    const newer = { ...older, historyId: newerId, startedAt: 3, completedAt: 4 };
    useIDEStore.setState({
      activeTerminalTab: 'output',
      runProfiles: [{ id: 'p1', name: 'Build', type: 'single', source: 'user' }],
      runOutputs: {},
      runInstanceIdsByProfile: {},
      runHistorySummaries: { [newerId]: newer, [olderId]: older },
      runHistoryRecords: { [newerId]: newer, [olderId]: older },
      activeRunOutputId: null,
    });

    render(<Terminal />);

    const olderTabs = screen.getAllByRole('button', { name: 'Passed Build (saved 1 of 2)' });
    const newerTabs = screen.getAllByRole('button', { name: 'Passed Build (saved 2 of 2)' });
    expect(olderTabs).toHaveLength(2);
    expect(newerTabs).toHaveLength(2);
    for (const tab of [...olderTabs, ...newerTabs]) {
      expect(tab).not.toHaveAttribute('title', expect.stringContaining('018f'));
    }
  });

  it('shows outer All for distinct ordinary profiles across live and archive namespaces', async () => {
    const historyId = '018f0000-0000-7000-8000-000000000002';
    const archived = {
      historyId,
      kind: runhistory.RecordKind.RecordKindOrdinary,
      profileId: 'p2',
      profileName: 'Test',
      state: 'success',
      exitCode: 0,
      startedAt: 1,
      completedAt: 2,
      outputAvailable: true,
    };
    useIDEStore.setState({
      activeTerminalTab: 'output',
      runProfiles: [
        { id: 'p1', name: 'Build', type: 'single', source: 'user' },
        { id: 'p2', name: 'Test', type: 'single', source: 'user' },
      ],
      runOutputs: {
        live: {
          runInstanceId: 'live',
          profileId: 'p1',
          state: 'success',
          exitCode: 0,
          entries: [],
        },
      },
      runInstanceIdsByProfile: { p1: ['live'] },
      latestRunInstanceIdByProfile: { p1: 'live' },
      runHistorySummaries: { [historyId]: archived },
      runHistoryRecords: { [historyId]: archived },
      activeRunOutputId: 'live',
    });

    render(<Terminal />);

    expect(screen.getByTitle('All Profiles Timeline')).toBeInTheDocument();

    // Only timeline mode renders the All Profiles comparison; every other view
    // mode resolves __all__ to no active output and falls through to the empty
    // state. setActiveRunOutput owns that coupling, so selecting the tab from
    // any other mode must land in timeline.
    useIDEStore.setState({ runOutputViewMode: 'merged' });
    await userEvent.click(screen.getByTitle('All Profiles Timeline'));

    expect(useIDEStore.getState().activeRunOutputId).toBe('__all__');
    expect(useIDEStore.getState().runOutputViewMode).toBe('timeline');
  });

  it('renders launch-ordered live labels, RID lifecycle state, and All from retained identities', () => {
    useIDEStore.setState({
      activeTerminalTab: 'output',
      runProfiles: [
        { id: 'p1', name: 'Build', type: 'single', source: 'user' },
        { id: 'p2', name: 'Test', type: 'single', source: 'user' },
      ],
      runOutputs: {
        first: {
          runInstanceId: 'first',
          profileId: 'p1',
          state: 'running',
          exitCode: 0,
          entries: [],
          launchSeq: 10,
        },
        second: {
          runInstanceId: 'second',
          profileId: 'p1',
          state: 'running',
          exitCode: 0,
          entries: [],
          launchSeq: 20,
        },
        'test-live': {
          runInstanceId: 'test-live',
          profileId: 'p2',
          state: 'running',
          exitCode: 0,
          entries: [],
          launchSeq: 30,
        },
      },
      runInstanceIdsByProfile: { p1: ['first', 'second'], p2: ['test-live'] },
      latestRunInstanceIdByProfile: { p1: 'second', p2: 'cleared-terminal' },
      runLaunchSeqByInstance: { first: 10, second: 20, 'test-live': 30 },
      stoppingProfileIds: ['p1'],
      stoppingRunInstanceIds: ['first'],
      activeRunOutputId: 'second',
    });

    render(<Terminal />);

    expect(screen.getAllByText('Build, Run 1').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Build, Run 2').length).toBeGreaterThan(0);
    expect(screen.getByTitle('All Profiles Timeline')).toBeInTheDocument();

    const firstOuterTab = screen
      .getAllByTitle('first')
      .find((tab) => tab.classList.contains('sessionTab'));
    const secondOuterTab = screen
      .getAllByTitle('second')
      .find((tab) => tab.classList.contains('sessionTab'));
    // Still, named glyphs in place of the pulsing dots (#697).
    expect(within(firstOuterTab as HTMLElement).getByRole('img')).toHaveAccessibleName('Stopping');
    expect(
      firstOuterTab?.querySelector('svg path[d="M5 3h14v3L5 18v3h14v-3L5 6Z"]')
    ).toBeInTheDocument();
    expect(within(secondOuterTab as HTMLElement).getByRole('img')).toHaveAccessibleName('Running');
  });

  it('keeps session tabs in a separate manual-activation tablist', () => {
    useTerminalStore.setState({
      terminalSessions: [
        { id: 'term-1', title: 'Terminal 1' },
        { id: 'term-2', title: 'Terminal 2' },
      ],
      activeTerminalSessionId: 'term-1',
    });

    render(<Terminal />);

    const sessionList = screen.getByRole('tablist', { name: 'Terminal sessions' });
    const terminalOne = within(sessionList).getByRole('tab', { name: /Terminal 1/ });
    const terminalTwo = within(sessionList).getByRole('tab', { name: /Terminal 2/ });
    expect([terminalOne.tabIndex, terminalTwo.tabIndex]).toEqual([0, -1]);

    terminalOne.focus();
    fireEvent.keyDown(terminalOne, { key: 'ArrowRight' });
    expect(terminalTwo).toHaveFocus();
    expect(useTerminalStore.getState().activeTerminalSessionId).toBe('term-1');

    fireEvent.keyDown(terminalTwo, { key: 'Home' });
    expect(terminalOne).toHaveFocus();
    fireEvent.keyDown(terminalOne, { key: 'ArrowLeft' });
    expect(terminalTwo).toHaveFocus();
    fireEvent.keyDown(terminalTwo, { key: 'Enter' });
    expect(useTerminalStore.getState().activeTerminalSessionId).toBe('term-2');
  });

  it('draws the drop caret on the side the dragged tab will land (#697)', () => {
    useTerminalStore.setState({
      terminalSessions: [
        { id: 'term-1', title: 'Terminal 1' },
        { id: 'term-2', title: 'Terminal 2' },
        { id: 'term-3', title: 'Terminal 3' },
      ],
      activeTerminalSessionId: 'term-1',
    });

    render(<Terminal />);

    const list = screen.getByRole('tablist', { name: 'Terminal sessions' });
    const outer = (name: RegExp) =>
      within(list).getByRole('tab', { name }).closest('.sessionTab') as HTMLElement;
    const dataTransfer = { setData: jest.fn(), getData: jest.fn(), dropEffect: '' };

    // Forward: the store removes the dragged tab, then inserts at the target's
    // index, so Terminal 1 dropped on Terminal 3 lands after it.
    fireEvent.dragStart(outer(/Terminal 1/), { dataTransfer });
    fireEvent.dragOver(outer(/Terminal 3/), { dataTransfer });
    expect(outer(/Terminal 3/)).toHaveClass('dragOver', 'dragOverAfter');
    fireEvent.dragEnd(outer(/Terminal 1/), { dataTransfer });

    // Backward: Terminal 3 dropped on Terminal 1 lands before it.
    fireEvent.dragStart(outer(/Terminal 3/), { dataTransfer });
    fireEvent.dragOver(outer(/Terminal 1/), { dataTransfer });
    expect(outer(/Terminal 1/)).toHaveClass('dragOver');
    expect(outer(/Terminal 1/)).not.toHaveClass('dragOverAfter');
  });

  it('associates each session tab with its terminal panel', () => {
    useTerminalStore.setState({
      terminalSessions: [
        { id: 'term-1', title: 'Terminal 1' },
        { id: 'term-2', title: 'Terminal 2' },
      ],
      activeTerminalSessionId: 'term-1',
    });

    render(<Terminal />);

    const sessionList = screen.getByRole('tablist', { name: 'Terminal sessions' });
    for (const tab of within(sessionList).getAllByRole('tab')) {
      const panel = document.getElementById(tab.getAttribute('aria-controls') ?? '');
      expect(panel).not.toBeNull();
      expect(panel).toHaveAttribute('role', 'tabpanel');
      expect(panel).toHaveAttribute('aria-labelledby', tab.id);
    }
  });

  it('keeps rename and close controls outside session-tab semantics', () => {
    useTerminalStore.setState({
      terminalSessions: [{ id: 'term-1', title: 'Terminal 1' }],
      activeTerminalSessionId: 'term-1',
    });

    render(<Terminal />);

    const tab = within(screen.getByRole('tablist', { name: 'Terminal sessions' })).getByRole(
      'tab',
      { name: /Terminal 1/ }
    );
    const close = screen.getByRole('button', { name: 'Close Terminal 1' });
    expect(close.closest('[role="tab"]')).toBeNull();

    fireEvent.doubleClick(tab);
    expect(
      screen.getByRole('textbox', { name: 'Rename Terminal 1' }).closest('[role="tab"]')
    ).toBeNull();
  });

  it('keeps the entire visual session tab interactive', () => {
    useTerminalStore.setState({
      terminalSessions: [
        { id: 'term-1', title: 'Terminal 1' },
        { id: 'term-2', title: 'Terminal 2' },
      ],
      activeTerminalSessionId: 'term-1',
    });

    render(<Terminal />);

    const tab = within(screen.getByRole('tablist', { name: 'Terminal sessions' })).getByRole(
      'tab',
      { name: /Terminal 2/ }
    );
    const visualTab = tab.parentElement as HTMLElement;

    fireEvent.click(visualTab);
    expect(useTerminalStore.getState().activeTerminalSessionId).toBe('term-2');

    fireEvent.contextMenu(visualTab, { clientX: 10, clientY: 20 });
    const menu = screen.getByRole('menu', { name: 'Actions for Terminal 2' });
    fireEvent.keyDown(within(menu).getByRole('menuitem', { name: 'Rename' }), { key: 'Escape' });

    fireEvent.doubleClick(visualTab);
    expect(screen.getByRole('textbox', { name: 'Rename Terminal 2' })).toBeInTheDocument();
  });

  it('does not route a close-button context menu to the session tab', () => {
    useTerminalStore.setState({
      terminalSessions: [{ id: 'term-1', title: 'Terminal 1' }],
      activeTerminalSessionId: 'term-1',
    });

    render(<Terminal />);

    const event = createEvent.contextMenu(screen.getByRole('button', { name: 'Close Terminal 1' }));
    fireEvent(screen.getByRole('button', { name: 'Close Terminal 1' }), event);

    expect(event.defaultPrevented).toBe(false);
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });

  it('leaves rename inputs and close buttons in control of their own keys', async () => {
    useTerminalStore.setState({
      terminalSessions: [{ id: 'term-1', title: 'Terminal 1' }],
      activeTerminalSessionId: 'term-1',
    });

    render(<Terminal />);

    const sessionList = screen.getByRole('tablist', { name: 'Terminal sessions' });
    const tab = within(sessionList).getByRole('tab', { name: /Terminal 1/ });
    const close = screen.getByRole('button', { name: 'Close Terminal 1' });
    const closeSpace = createEvent.keyDown(close, { key: ' ' });
    fireEvent(close, closeSpace);
    expect(closeSpace.defaultPrevented).toBe(false);

    fireEvent.doubleClick(tab);
    const input = screen.getByRole('textbox', { name: /^Rename / });
    fireEvent.change(input, { target: { value: 'Renamed session' } });
    fireEvent.doubleClick(input);
    expect(input).toHaveValue('Renamed session');

    const inputContextMenu = createEvent.contextMenu(input);
    fireEvent(input, inputContextMenu);
    expect(inputContextMenu.defaultPrevented).toBe(false);
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();

    const inputSpace = createEvent.keyDown(input, { key: ' ' });
    fireEvent(input, inputSpace);
    expect(inputSpace.defaultPrevented).toBe(false);

    fireEvent.keyDown(input, { key: 'Escape' });
    await waitFor(() => expect(tab).toHaveFocus());
    expect(screen.queryByRole('textbox', { name: /^Rename / })).not.toBeInTheDocument();
    expect(useTerminalStore.getState().terminalSessions[0].title).toBe('Terminal 1');
  });

  it('returns focus to the session tab after committing a rename with Enter', async () => {
    useTerminalStore.setState({
      terminalSessions: [{ id: 'term-1', title: 'Terminal 1' }],
      activeTerminalSessionId: 'term-1',
    });

    render(<Terminal />);

    const tab = within(screen.getByRole('tablist', { name: 'Terminal sessions' })).getByRole(
      'tab',
      { name: /Terminal 1/ }
    );
    fireEvent.doubleClick(tab);
    const input = screen.getByRole('textbox', { name: /^Rename / });
    fireEvent.change(input, { target: { value: 'Committed session' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(useTerminalStore.getState().terminalSessions[0].title).toBe('Committed session');
    await waitFor(() => expect(tab).toHaveFocus());
  });

  it.each([
    ['ContextMenu', false],
    ['F10', true],
  ])('opens an accessible session menu with %s', (key, shiftKey) => {
    useTerminalStore.setState({
      terminalSessions: [{ id: 'term-1', title: 'Terminal 1' }],
      activeTerminalSessionId: 'term-1',
    });

    render(<Terminal />);

    const tab = within(screen.getByRole('tablist', { name: 'Terminal sessions' })).getByRole(
      'tab',
      { name: /Terminal 1/ }
    );
    expect(tab).toHaveAttribute('aria-haspopup', 'menu');
    // aria-expanded is deliberately absent: on a role="tab" it would describe the
    // tabpanel state and contradict aria-selected. Menu state is conveyed by focus.
    expect(tab).not.toHaveAttribute('aria-expanded');

    tab.focus();
    fireEvent.keyDown(tab, { key, shiftKey });

    const menu = screen.getByRole('menu', { name: 'Actions for Terminal 1' });
    const rename = within(menu).getByRole('menuitem', { name: 'Rename' });
    const close = within(menu).getByRole('menuitem', { name: 'Close Terminal' });
    expect([rename.tabIndex, close.tabIndex]).toEqual([-1, -1]);
    expect(rename).toHaveFocus();

    fireEvent.keyDown(rename, { key: 'ArrowDown' });
    expect(close).toHaveFocus();
    fireEvent.keyDown(close, { key: 'ArrowDown' });
    expect(rename).toHaveFocus();
    fireEvent.keyDown(rename, { key: 'ArrowUp' });
    expect(close).toHaveFocus();
    fireEvent.keyDown(close, { key: 'Home' });
    expect(rename).toHaveFocus();
    fireEvent.keyDown(rename, { key: 'End' });
    expect(close).toHaveFocus();

    fireEvent.keyDown(close, { key: 'Escape' });
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(tab).toHaveFocus();
  });

  it.each([
    ['Tab', false, () => screen.getByRole('button', { name: 'Close Terminal 1' })],
    ['Shift+Tab', true, () => screen.getByRole('tab', { name: 'Terminal' })],
  ])(
    'leaves the session menu on %s as if from the tab it was opened on',
    async (_label, shift, destination) => {
      const user = userEvent.setup();
      render(<Terminal />);
      // Opened with +, so both sessions have an xterm that focus could land in.
      fireEvent.click(screen.getByLabelText('New terminal session'));
      expect(await screen.findByText('Terminal 1')).toBeInTheDocument();
      fireEvent.click(screen.getByLabelText('New terminal session'));
      expect(await screen.findByText('Terminal 2')).toBeInTheDocument();

      const tab = screen.getByRole('tab', { name: 'Terminal 1' });
      fireEvent.click(tab);
      fireEvent.keyDown(tab, { key: 'ContextMenu' });
      expect(screen.getByRole('menuitem', { name: 'Rename' })).toHaveFocus();

      await user.tab({ shift });

      expect(screen.queryByRole('menu')).not.toBeInTheDocument();
      expect(destination()).toHaveFocus();
    }
  );

  // The panel can be switched from elsewhere while the menu is open.
  it('keeps focus in the panel when Tab leaves a session menu whose tab is gone', async () => {
    const user = userEvent.setup();
    useTerminalStore.setState({
      terminalSessions: [{ id: 'term-1', title: 'Terminal 1' }],
      activeTerminalSessionId: 'term-1',
    });
    render(<Terminal />);
    fireEvent.keyDown(screen.getByRole('tab', { name: 'Terminal 1' }), { key: 'ContextMenu' });
    act(() => useIDEStore.getState().setTerminalTab('problems'));
    expect(screen.getByRole('menuitem', { name: 'Rename' })).toHaveFocus();

    await user.tab();

    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(screen.getByRole('tabpanel', { name: 'Problems' })).toHaveFocus();
  });

  it('does not steal focus when the session menu is dismissed with the pointer', async () => {
    const user = userEvent.setup();
    useTerminalStore.setState({
      terminalSessions: [{ id: 'term-1', title: 'Terminal 1' }],
      activeTerminalSessionId: 'term-1',
    });

    render(<Terminal />);

    const tab = within(screen.getByRole('tablist', { name: 'Terminal sessions' })).getByRole(
      'tab',
      { name: /Terminal 1/ }
    );
    fireEvent.contextMenu(tab, { clientX: 10, clientY: 20 });
    const menu = screen.getByRole('menu');
    const overlay = menu.previousElementSibling as HTMLElement;
    const newSession = screen.getByRole('button', { name: 'New terminal session' });
    newSession.focus();

    await user.click(overlay);

    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(newSession).toHaveFocus();
  });

  it('restores the invoking tab when overlay dismissal has no new focus destination', async () => {
    const user = userEvent.setup();
    useTerminalStore.setState({
      terminalSessions: [{ id: 'term-1', title: 'Terminal 1' }],
      activeTerminalSessionId: 'term-1',
    });

    render(<Terminal />);

    const tab = within(screen.getByRole('tablist', { name: 'Terminal sessions' })).getByRole(
      'tab',
      { name: /Terminal 1/ }
    );
    fireEvent.contextMenu(tab, { clientX: 10, clientY: 20 });
    const menu = screen.getByRole('menu');
    expect(within(menu).getByRole('menuitem', { name: 'Rename' })).toHaveFocus();

    await user.click(menu.previousElementSibling as HTMLElement);

    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(tab).toHaveFocus();
  });

  it('restores focus after cancelling rename and closing sessions from the menu', async () => {
    useTerminalStore.setState({
      terminalSessions: [
        { id: 'term-1', title: 'Terminal 1' },
        { id: 'term-2', title: 'Terminal 2' },
      ],
      activeTerminalSessionId: 'term-1',
    });

    render(<Terminal />);

    let sessionList = screen.getByRole('tablist', { name: 'Terminal sessions' });
    const first = within(sessionList).getByRole('tab', { name: /Terminal 1/ });
    fireEvent.keyDown(first, { key: 'F10', shiftKey: true });
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }));
    const input = screen.getByRole('textbox', { name: /^Rename / });
    fireEvent.change(input, { target: { value: 'Discard me' } });
    fireEvent.keyDown(input, { key: 'Escape' });
    await waitFor(() => expect(first).toHaveFocus());
    expect(useTerminalStore.getState().terminalSessions[0].title).toBe('Terminal 1');

    fireEvent.keyDown(first, { key: 'ContextMenu' });
    fireEvent.click(screen.getByRole('menuitem', { name: 'Close Terminal' }));
    await waitFor(() => {
      sessionList = screen.getByRole('tablist', { name: 'Terminal sessions' });
      expect(within(sessionList).getByRole('tab', { name: /Terminal 2/ })).toHaveFocus();
    });

    const second = within(sessionList).getByRole('tab', { name: /Terminal 2/ });
    fireEvent.keyDown(second, { key: 'ContextMenu' });
    fireEvent.click(screen.getByRole('menuitem', { name: 'Close Terminal' }));
    await waitFor(() => {
      expect(screen.queryByRole('tablist', { name: 'Terminal sessions' })).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'New terminal session' })).toHaveFocus();
    });
  });
});

describe('Terminal — conflicted Problems projection', () => {
  beforeEach(() => {
    mockGitConflictState.mockReset();
    useIDEStore.setState(useIDEStore.getInitialState(), true);
    useIDEStore.setState({ activeTerminalTab: 'problems', toast: null });
    useGitStore.setState(useGitStore.getInitialState(), true);
    useLSPStore.setState(useLSPStore.getInitialState(), true);
  });

  afterEach(() => {
    act(() => {
      useIDEStore.setState(useIDEStore.getInitialState(), true);
      useGitStore.setState(useGitStore.getInitialState(), true);
      useLSPStore.setState(useLSPStore.getInitialState(), true);
    });
  });

  it('renders one warning row but counts exact conflict regions in the badge', async () => {
    const regions = [
      conflictRegion(0),
      conflictRegion(1, true),
      conflictRegion(2),
      conflictRegion(3),
    ];
    mockGitConflictState.mockResolvedValue(conflictState('conflict.go', regions));
    const openMergeResolution = jest.fn().mockResolvedValue(true);
    setGitStatus('/repo', [{ path: 'conflict.go', index: 'U', worktree: 'U', unmerged: true }]);
    useGitStore.setState({ openMergeResolution });
    const rawDiagnostics = [diagnostic('expected declaration'), diagnostic('expected semicolon')];
    useLSPStore.getState().setDiagnostics('file:///repo/conflict.go', rawDiagnostics);

    render(<TerminalWithConflictSync />);

    const message = await screen.findByText(
      '4 unresolved conflict regions — language diagnostics are suspended (13 conflict marker lines).'
    );
    const row = message.parentElement as HTMLElement;
    expect(within(row).getByText('W')).toBeInTheDocument();
    expect(screen.queryByText('expected declaration')).not.toBeInTheDocument();
    expect(screen.queryByText('expected semicolon')).not.toBeInTheDocument();
    expect(
      within(screen.getByRole('tab', { name: /Problems/ })).getByText('4')
    ).toBeInTheDocument();
    expect(useLSPStore.getState().diagnostics.get('file:///repo/conflict.go')).toBe(rawDiagnostics);

    await userEvent.click(within(row).getByRole('button', { name: 'Resolve conflict.go' }));

    expect(openMergeResolution).toHaveBeenCalledWith('conflict.go', ['conflict.go']);
  });

  it('opens Resolve with the current ordered conflict queue', async () => {
    mockGitConflictState.mockImplementation((_repoRoot: string, path: string) =>
      Promise.resolve(conflictState(path, [conflictRegion(0)]))
    );
    const openMergeResolution = jest.fn().mockResolvedValue(true);
    setGitStatus('/repo', [
      { path: 'first.py', index: 'U', worktree: 'U', unmerged: true },
      { path: 'second.go', index: 'U', worktree: 'U', unmerged: true },
    ]);
    useGitStore.setState({ openMergeResolution });

    render(<TerminalWithConflictSync />);

    await userEvent.click(await screen.findByRole('button', { name: 'Resolve second.go' }));

    expect(openMergeResolution).toHaveBeenCalledWith('second.go', ['first.py', 'second.go']);
  });

  it('removes a conflict warning immediately when accepted status marks the file clean', async () => {
    mockGitConflictState.mockResolvedValue(conflictState('app.py', [conflictRegion(0)]));
    setGitStatus('/repo', [{ path: 'app.py', index: 'U', worktree: 'U', unmerged: true }]);
    useLSPStore
      .getState()
      .setDiagnostics('file:///repo/app.py', [diagnostic('Unexpected indentation', 'pyright')]);
    render(<TerminalWithConflictSync />);
    expect(await screen.findByText(/language diagnostics are suspended/)).toBeInTheDocument();

    act(() => {
      const status = useGitStore.getState().status!;
      useGitStore.setState((state) => ({
        status: new git.RepoStatus({
          ...status,
          files: [{ path: 'app.py', index: 'M', worktree: '.', unmerged: false }],
        }),
        statusRevision: state.statusRevision + 1,
      }));
    });

    expect(screen.queryByText(/language diagnostics are suspended/)).not.toBeInTheDocument();
    expect(screen.getByText('Unexpected indentation')).toBeInTheDocument();
  });

  it('keeps the collapsed warning across a status refresh while the re-read is in flight', async () => {
    const second = deferred<ReturnType<typeof conflictState>>();
    mockGitConflictState
      .mockResolvedValueOnce(conflictState('app.go', [conflictRegion(0)]))
      .mockReturnValueOnce(second.promise);
    setGitStatus('/repo', [{ path: 'app.go', index: 'U', worktree: 'U', unmerged: true }]);
    useLSPStore
      .getState()
      .setDiagnostics('file:///repo/app.go', [diagnostic('expected declaration')]);

    render(<TerminalWithConflictSync />);
    expect(await screen.findByText(/language diagnostics are suspended/)).toBeInTheDocument();

    act(() => {
      setGitStatus('/repo', [{ path: 'app.go', index: 'U', worktree: 'U', unmerged: true }], 2);
    });

    expect(screen.getByText(/language diagnostics are suspended/)).toBeInTheDocument();
    expect(screen.queryByText('expected declaration')).not.toBeInTheDocument();

    await act(async () => {
      second.resolve(conflictState('app.go', [conflictRegion(0)]));
      await second.promise;
    });

    expect(screen.getByText(/language diagnostics are suspended/)).toBeInTheDocument();
  });

  it('does not repeat an identical conflict read failure toast on every refresh', async () => {
    mockGitConflictState.mockRejectedValue(new Error('disk denied'));
    setGitStatus('/repo', [{ path: 'app.py', index: 'U', worktree: 'U', unmerged: true }]);
    render(<TerminalWithConflictSync />);
    await waitFor(() =>
      expect(useIDEStore.getState().toast?.message).toBe(
        'Could not read conflict state for app.py: disk denied'
      )
    );

    act(() => {
      useIDEStore.setState({ toast: null });
    });
    act(() => {
      setGitStatus('/repo', [{ path: 'app.py', index: 'U', worktree: 'U', unmerged: true }], 2);
    });
    await waitFor(() => expect(mockGitConflictState).toHaveBeenCalledTimes(2));
    await act(async () => {
      await Promise.resolve();
    });
    expect(useIDEStore.getState().toast).toBeNull();

    mockGitConflictState.mockResolvedValue(conflictState('app.py', [conflictRegion(0)]));
    act(() => {
      setGitStatus('/repo', [{ path: 'app.py', index: 'U', worktree: 'U', unmerged: true }], 3);
    });
    expect(await screen.findByText(/language diagnostics are suspended/)).toBeInTheDocument();

    mockGitConflictState.mockRejectedValue(new Error('disk denied'));
    act(() => {
      setGitStatus('/repo', [{ path: 'app.py', index: 'U', worktree: 'U', unmerged: true }], 4);
    });
    await waitFor(() =>
      expect(useIDEStore.getState().toast?.message).toBe(
        'Could not read conflict state for app.py: disk denied'
      )
    );
  });

  it('surfaces the same conflict read failure after switching repositories', async () => {
    mockGitConflictState.mockRejectedValue(new Error('disk denied'));
    setGitStatus('/repo-old', [{ path: 'app.py', index: 'U', worktree: 'U', unmerged: true }]);
    render(<TerminalWithConflictSync />);
    await waitFor(() =>
      expect(useIDEStore.getState().toast?.message).toBe(
        'Could not read conflict state for app.py: disk denied'
      )
    );

    act(() => {
      useIDEStore.setState({ toast: null });
      useGitStore.getState().resetForWorkspace('/repo-new');
      useGitStore.setState({
        statusRevision: 1,
        status: new git.RepoStatus({
          isRepo: true,
          repoRoot: '/repo-new',
          branch: 'main',
          upstream: 'origin/main',
          ahead: 0,
          behind: 0,
          files: [{ path: 'app.py', index: 'U', worktree: 'U', unmerged: true }],
        }),
      });
    });

    await waitFor(() => expect(mockGitConflictState).toHaveBeenCalledWith('/repo-new', 'app.py'));
    await waitFor(() =>
      expect(useIDEStore.getState().toast?.message).toBe(
        'Could not read conflict state for app.py: disk denied'
      )
    );
  });

  it('surfaces the same conflict read failure after a conflict-free interval', async () => {
    mockGitConflictState.mockRejectedValue(new Error('disk denied'));
    setGitStatus('/repo', [{ path: 'app.py', index: 'U', worktree: 'U', unmerged: true }]);
    render(<TerminalWithConflictSync />);
    await waitFor(() =>
      expect(useIDEStore.getState().toast?.message).toBe(
        'Could not read conflict state for app.py: disk denied'
      )
    );

    act(() => {
      useIDEStore.setState({ toast: null });
      setGitStatus('/repo', [], 2);
    });
    act(() => {
      setGitStatus('/repo', [{ path: 'app.py', index: 'U', worktree: 'U', unmerged: true }], 3);
    });

    await waitFor(() => expect(mockGitConflictState).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(useIDEStore.getState().toast?.message).toBe(
        'Could not read conflict state for app.py: disk denied'
      )
    );
  });

  it('retains real diagnostics when a snapshot arrives without parsed regions', async () => {
    const read = deferred<unknown>();
    mockGitConflictState.mockReturnValue(read.promise);
    const state = conflictState('odd.ts', [conflictRegion(0)]);
    setGitStatus('/repo', [{ path: 'odd.ts', index: 'U', worktree: 'U', unmerged: true }]);
    useLSPStore.getState().setDiagnostics('file:///repo/odd.ts', [diagnostic('real error')]);

    render(<TerminalWithConflictSync />);
    await waitFor(() => expect(mockGitConflictState).toHaveBeenCalledWith('/repo', 'odd.ts'));
    await act(async () => {
      read.resolve({ ...state, snapshot: { ...state.snapshot, regions: undefined } });
      await read.promise;
    });

    expect(screen.getByText('real error')).toBeInTheDocument();
    expect(screen.queryByText(/language diagnostics are suspended/)).not.toBeInTheDocument();
    expect(useIDEStore.getState().toast).toBeNull();
  });

  it('does not install a stale conflict read after clean status replaces it', async () => {
    const pending = deferred<ReturnType<typeof conflictState>>();
    mockGitConflictState.mockReturnValue(pending.promise);
    setGitStatus('/repo', [{ path: 'stale.go', index: 'U', worktree: 'U', unmerged: true }]);
    useLSPStore
      .getState()
      .setDiagnostics('file:///repo/stale.go', [diagnostic('real parser error')]);
    render(<TerminalWithConflictSync />);
    await waitFor(() => expect(mockGitConflictState).toHaveBeenCalledWith('/repo', 'stale.go'));

    act(() => {
      const status = useGitStore.getState().status!;
      useGitStore.setState((state) => ({
        status: new git.RepoStatus({ ...status, files: [] }),
        statusRevision: state.statusRevision + 1,
      }));
    });
    await act(async () => {
      pending.resolve(conflictState('stale.go', [conflictRegion(0), conflictRegion(1)]));
      await pending.promise;
    });

    expect(screen.queryByText(/language diagnostics are suspended/)).not.toBeInTheDocument();
    expect(screen.getByText('real parser error')).toBeInTheDocument();
  });

  it('drops an old repository read after switching to a different repository', async () => {
    const oldRead = deferred<ReturnType<typeof conflictState>>();
    mockGitConflictState.mockImplementation((repoRoot: string, path: string) =>
      repoRoot === '/repo-old'
        ? oldRead.promise
        : Promise.resolve(conflictState(path, [conflictRegion(0)]))
    );
    setGitStatus('/repo-old', [{ path: 'old.go', index: 'U', worktree: 'U', unmerged: true }]);
    useLSPStore.getState().setDiagnostics('file:///repo/old.go', [diagnostic('old diagnostic')]);
    render(<TerminalWithConflictSync />);
    await waitFor(() => expect(mockGitConflictState).toHaveBeenCalledWith('/repo-old', 'old.go'));

    act(() => {
      useGitStore.getState().resetForWorkspace('/repo-new');
      useGitStore.setState({
        statusRevision: 1,
        status: new git.RepoStatus({
          isRepo: true,
          repoRoot: '/repo-new',
          branch: 'main',
          upstream: 'origin/main',
          ahead: 0,
          behind: 0,
          files: [{ path: 'new.py', index: 'U', worktree: 'U', unmerged: true }],
        }),
      });
    });
    expect(
      await screen.findByText(
        '1 unresolved conflict region — language diagnostics are suspended (3 conflict marker lines).'
      )
    ).toBeInTheDocument();

    await act(async () => {
      oldRead.resolve(
        conflictState('old.go', [
          conflictRegion(0),
          conflictRegion(1),
          conflictRegion(2),
          conflictRegion(3),
        ])
      );
      await oldRead.promise;
    });

    expect(screen.queryByText(/^4 unresolved conflict regions/)).not.toBeInTheDocument();
    expect(screen.getByText('old diagnostic')).toBeInTheDocument();
  });

  it('retains real diagnostics and surfaces an exact conflict read failure', async () => {
    mockGitConflictState.mockRejectedValue(new Error('disk denied'));
    setGitStatus('/repo', [{ path: 'app.py', index: 'U', worktree: 'U', unmerged: true }]);
    useLSPStore
      .getState()
      .setDiagnostics('file:///repo/app.py', [diagnostic('Unexpected indentation', 'pyright')]);

    render(<TerminalWithConflictSync />);

    await waitFor(() =>
      expect(useIDEStore.getState().toast?.message).toBe(
        'Could not read conflict state for app.py: disk denied'
      )
    );
    expect(screen.getByText('Unexpected indentation')).toBeInTheDocument();
    expect(screen.queryByText(/language diagnostics are suspended/)).not.toBeInTheDocument();
    expect(
      within(screen.getByRole('tab', { name: /Problems/ })).getByText('1')
    ).toBeInTheDocument();
  });

  it('retains real diagnostics without an error when the conflict has no text snapshot', async () => {
    const read = deferred<unknown>();
    mockGitConflictState.mockReturnValue(read.promise);
    const state = conflictState('binary.dat', []);
    setGitStatus('/repo', [{ path: 'binary.dat', index: 'U', worktree: 'U', unmerged: true }]);
    useLSPStore
      .getState()
      .setDiagnostics('file:///repo/binary.dat', [diagnostic('Binary file diagnostic')]);

    render(<TerminalWithConflictSync />);
    await waitFor(() => expect(mockGitConflictState).toHaveBeenCalledWith('/repo', 'binary.dat'));
    await act(async () => {
      read.resolve({ ...state, stages: { ...state.stages, binary: true }, snapshot: undefined });
      await read.promise;
    });

    expect(screen.getByText('Binary file diagnostic')).toBeInTheDocument();
    expect(screen.queryByText(/language diagnostics are suspended/)).not.toBeInTheDocument();
    expect(useIDEStore.getState().toast).toBeNull();
  });

  it('retains real diagnostics when the exact snapshot has no unresolved regions', async () => {
    const read = deferred<ReturnType<typeof conflictState>>();
    mockGitConflictState.mockReturnValue(read.promise);
    setGitStatus('/repo', [{ path: 'resolved.ts', index: 'U', worktree: 'U', unmerged: true }]);
    useLSPStore
      .getState()
      .setDiagnostics('file:///repo/resolved.ts', [diagnostic('Valid post-resolution diagnostic')]);

    render(<TerminalWithConflictSync />);
    await waitFor(() => expect(mockGitConflictState).toHaveBeenCalledWith('/repo', 'resolved.ts'));
    await act(async () => {
      read.resolve(conflictState('resolved.ts', []));
      await read.promise;
    });

    expect(screen.getByText('Valid post-resolution diagnostic')).toBeInTheDocument();
    expect(screen.queryByText(/language diagnostics are suspended/)).not.toBeInTheDocument();
    expect(
      within(screen.getByRole('tab', { name: /Problems/ })).getByText('1')
    ).toBeInTheDocument();
  });
});

describe('Terminal — git signal on focus exit', () => {
  const mergeSession = {
    kind: 'text',
    path: 'conflict.ts',
    absPath: '/repo/conflict.ts',
    repoRoot: '/repo',
    labels: {
      operation: 'merge',
      ours: { label: 'main', hash: 'a', subject: '' },
      theirs: { label: 'feature', hash: 'b', subject: '' },
    },
    fileQueue: ['conflict.ts'],
    requestRevision: 1,
    epoch: 1,
    fileWriteRevision: 1,
    sourceVersion: 'v1:x',
    stages: { path: 'conflict.ts', binary: false },
    dirty: false,
    reloadPending: false,
    closeRequested: false,
    content: '',
    encoding: 'utf-8',
    lineEndings: 'lf',
    regions: [],
    decisions: {},
    readOnly: false,
  } as unknown as MergeSession;

  const openPanel = async () => {
    render(<Terminal />);
    await userEvent.click(screen.getByRole('button', { name: /new terminal/i }));
    const panel = document.getElementById('terminal-panel-content');
    if (!panel) throw new Error('terminal panel not rendered');
    return panel;
  };

  beforeEach(() => {
    useGitStore.getState().resetForWorkspace('/repo');
  });

  it('schedules a git refresh when focus leaves the terminal while a merge session is open', async () => {
    const scheduleRefresh = jest.fn();
    useGitStore.setState({ mergeSession, scheduleRefresh });
    const panel = await openPanel();

    fireEvent.focusOut(panel, { relatedTarget: document.body });

    // `git add` in the embedded terminal touches no watched file and .git is
    // not watched, so leaving the terminal is the signal that a status read is
    // worth doing.
    expect(scheduleRefresh).toHaveBeenCalledTimes(1);
  });

  it('adds no refresh when no merge session is open', async () => {
    const scheduleRefresh = jest.fn();
    useGitStore.setState({ mergeSession: null, scheduleRefresh });
    const panel = await openPanel();

    fireEvent.focusOut(panel, { relatedTarget: document.body });

    expect(scheduleRefresh).not.toHaveBeenCalled();
  });

  it('ignores focus moves that stay inside the terminal', async () => {
    const scheduleRefresh = jest.fn();
    useGitStore.setState({ mergeSession, scheduleRefresh });
    const panel = await openPanel();
    const inside = document.createElement('textarea');
    panel.appendChild(inside);

    fireEvent.focusOut(panel, { relatedTarget: inside });

    expect(scheduleRefresh).not.toHaveBeenCalled();
  });
});

describe('Terminal — a session outlives the bottom panel (#275)', () => {
  beforeEach(() => {
    mockCreateTerminal.mockReset();
    mockCloseTerminal.mockReset();
    mockCloseTerminal.mockResolvedValue(undefined);
    mockCreateTerminal.mockResolvedValueOnce('term-1');
    jest.mocked(ResizeTerminal).mockClear();
    useIDEStore.setState({
      activeTerminalTab: 'terminal',
      toast: null,
    });
    useTerminalStore.setState({
      terminalSessions: [],
      activeTerminalSessionId: null,
    });
  });

  const realResizeObserver = global.ResizeObserver;
  afterEach(() => {
    global.ResizeObserver = realResizeObserver;
    jest.restoreAllMocks();
  });

  const outputHandler = () => {
    const registration = jest
      .mocked(EventsOn)
      .mock.calls.find(([event]) => event === 'terminal:output');
    if (!registration) throw new Error('terminal:output listener not registered');
    return registration[1] as (evt: { termId: string; data: string }) => void;
  };

  it('reuses the xterm, routes detached output and re-attaches its element on expand', async () => {
    const open = jest.spyOn(XTerm.prototype, 'open');
    const dispose = jest.spyOn(XTerm.prototype, 'dispose');
    const write = jest.spyOn(XTerm.prototype, 'write');

    // IDEShell renders no <Terminal /> at all while the bottom panel is collapsed.
    const expanded = render(<Terminal />);
    fireEvent.click(screen.getByLabelText('New terminal session'));
    expect(await screen.findByText('Terminal 1')).toBeInTheDocument();
    const term = open.mock.contexts[0] as XTerm;
    const xtermElement = term.element;
    expect(xtermElement).toBeDefined();

    expanded.unmount();
    act(() => outputHandler()({ termId: 'term-1', data: 'printed while collapsed' }));
    render(<Terminal />);

    expect(dispose).not.toHaveBeenCalled();
    expect(open).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenLastCalledWith('printed while collapsed');
    expect(write.mock.contexts.at(-1)).toBe(term);
    expect(document.getElementById('terminal-session-panel-term-1')).toContainElement(
      xtermElement as HTMLElement
    );
  });

  it('disposes the xterm when its session is closed', async () => {
    const open = jest.spyOn(XTerm.prototype, 'open');
    const dispose = jest.spyOn(XTerm.prototype, 'dispose');
    render(<Terminal />);
    fireEvent.click(screen.getByLabelText('New terminal session'));
    expect(await screen.findByText('Terminal 1')).toBeInTheDocument();

    fireEvent.click(screen.getByLabelText('Close Terminal 1'));

    await waitFor(() => expect(dispose).toHaveBeenCalledTimes(1));
    expect(dispose.mock.contexts[0]).toBe(open.mock.contexts[0]);
  });

  it('neither fits nor resizes the PTY while the session container has no size', async () => {
    const observed: Array<{ target: Element; callback: () => void }> = [];
    global.ResizeObserver = jest.fn(
      (callback: ResizeObserverCallback) =>
        ({
          observe: (target: Element) =>
            observed.push({ target, callback: () => callback([], {} as ResizeObserver) }),
          unobserve: jest.fn(),
          disconnect: jest.fn(),
        }) as unknown as ResizeObserver
    ) as unknown as typeof ResizeObserver;
    const fit = jest.spyOn(FitAddon.prototype, 'fit');
    render(<Terminal />);
    fireEvent.click(screen.getByLabelText('New terminal session'));
    expect(await screen.findByText('Terminal 1')).toBeInTheDocument();
    const panel = document.getElementById('terminal-session-panel-term-1')!;
    const observer = observed.find(({ target }) => target === panel);
    expect(observer).toBeDefined();
    fit.mockClear();
    jest.mocked(ResizeTerminal).mockClear();

    // jsdom lays nothing out, so the panel measures 0x0 — as it does under display: none.
    observer!.callback();

    expect(fit).not.toHaveBeenCalled();
    expect(ResizeTerminal).not.toHaveBeenCalled();

    Object.defineProperty(panel, 'clientWidth', { configurable: true, value: 640 });
    Object.defineProperty(panel, 'clientHeight', { configurable: true, value: 320 });
    observer!.callback();

    expect(fit).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(ResizeTerminal).toHaveBeenCalledWith('term-1', 24, 80));
  });
});

describe('Terminal — a session the user opens takes keyboard focus (#276)', () => {
  beforeEach(() => {
    // jsdom cannot model OS window focus, including WebKit's unfocused button clicks.
    jest.spyOn(document, 'hasFocus').mockReturnValue(true);
    mockCreateTerminal.mockReset();
    mockCloseTerminal.mockReset();
    mockCloseTerminal.mockResolvedValue(undefined);
    mockCreateTerminal.mockResolvedValueOnce('term-1').mockResolvedValueOnce('term-2');
    useIDEStore.setState({
      activeTerminalTab: 'terminal',
      toast: null,
    });
    useTerminalStore.setState({
      terminalSessions: [],
      activeTerminalSessionId: null,
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const shellInput = (sessionId: string) =>
    document.querySelector(`#terminal-session-panel-${sessionId} .xterm-helper-textarea`);

  it.each([
    ['the + button', () => screen.getByLabelText('New terminal session')],
    ['the empty-state prompt', () => screen.getByRole('button', { name: /No terminal sessions/ })],
  ])('focuses the shell of a session opened from %s', async (_, trigger) => {
    const user = userEvent.setup();
    // The app mounts under StrictMode, which replays the panel's mount effect.
    render(
      <StrictMode>
        <Terminal />
      </StrictMode>
    );

    await user.click(trigger());

    expect(await screen.findByText('Terminal 1')).toBeInTheDocument();
    expect(shellInput('term-1')).toHaveFocus();
  });

  // WebKit does not focus a button on click, so focus stays where it was;
  // fireEvent.click models that.
  it('does not focus a shell whose panel collapsed while it was starting', async () => {
    const spawn = deferred<string>();
    mockCreateTerminal.mockReset().mockReturnValueOnce(spawn.promise);
    const expanded = render(<Terminal />);
    fireEvent.click(screen.getByLabelText('New terminal session'));
    expanded.unmount();

    await act(async () => spawn.resolve('term-1'));
    render(<Terminal />);

    expect(shellInput('term-1')).not.toBeNull();
    expect(shellInput('term-1')).not.toHaveFocus();
  });

  it('does not take focus back from where the user moved it while the shell started', async () => {
    const spawn = deferred<string>();
    mockCreateTerminal.mockReset().mockReturnValueOnce(spawn.promise);
    const editor = document.createElement('button');
    document.body.appendChild(editor);
    render(<Terminal />);
    fireEvent.click(screen.getByLabelText('New terminal session'));
    editor.focus();

    await act(async () => spawn.resolve('term-1'));

    expect(await screen.findByText('Terminal 1')).toBeInTheDocument();
    expect(editor).toHaveFocus();
    editor.remove();
  });

  it('does not focus a shell while the app window is unfocused', async () => {
    const spawn = deferred<string>();
    mockCreateTerminal.mockReset().mockReturnValueOnce(spawn.promise);
    const user = userEvent.setup();
    render(<Terminal />);
    const trigger = screen.getByLabelText('New terminal session');
    await user.click(trigger);
    expect(trigger).toHaveFocus();

    // Switching apps leaves activeElement intact.
    jest.mocked(document.hasFocus).mockReturnValue(false);
    await act(async () => spawn.resolve('term-1'));

    expect(shellInput('term-1')).not.toBeNull();
    expect(shellInput('term-1')).not.toHaveFocus();
    expect(trigger).toHaveFocus();

    jest.mocked(document.hasFocus).mockReturnValue(true);
    fireEvent.focus(window);
    expect(trigger).toHaveFocus();
  });

  it('leaves focus alone when a session tab is activated or the panel remounts', async () => {
    const user = userEvent.setup();
    const editor = document.createElement('button');
    document.body.appendChild(editor);
    const expanded = render(<Terminal />);
    await user.click(screen.getByLabelText('New terminal session'));
    expect(await screen.findByText('Terminal 1')).toBeInTheDocument();
    await user.click(screen.getByLabelText('New terminal session'));
    expect(await screen.findByText('Terminal 2')).toBeInTheDocument();

    // The session tablist activates manually; focus stays on the tab.
    const tabOne = screen.getByRole('tab', { name: /Terminal 1/ });
    await user.click(tabOne);
    expect(useTerminalStore.getState().activeTerminalSessionId).toBe('term-1');
    expect(tabOne).toHaveFocus();

    // Re-expanding the bottom panel while the user works elsewhere.
    editor.focus();
    expanded.unmount();
    render(<Terminal />);
    expect(editor).toHaveFocus();
    editor.remove();
  });
});

describe('Terminal — xterm measures the bundled mono face (#656)', () => {
  const realFonts = Object.getOwnPropertyDescriptor(document, 'fonts');

  beforeEach(() => {
    mockCreateTerminal.mockReset();
    mockCloseTerminal.mockReset();
    mockCloseTerminal.mockResolvedValue(undefined);
    mockCreateTerminal.mockResolvedValueOnce('term-1');
    useIDEStore.setState({
      activeTerminalTab: 'terminal',
      toast: null,
    });
    useTerminalStore.setState({
      terminalSessions: [],
      activeTerminalSessionId: null,
    });
  });

  afterEach(() => {
    if (realFonts) Object.defineProperty(document, 'fonts', realFonts);
    else delete (document as { fonts?: unknown }).fonts;
    jest.restoreAllMocks();
  });

  function stubFonts(loaded: boolean, load: () => Promise<unknown>) {
    const fonts = { check: jest.fn(() => loaded), load: jest.fn(load) };
    Object.defineProperty(document, 'fonts', { configurable: true, value: fonts });
    return fonts;
  }

  async function openSession() {
    const open = jest.spyOn(XTerm.prototype, 'open');
    render(<Terminal />);
    fireEvent.click(screen.getByLabelText('New terminal session'));
    expect(await screen.findByText('Terminal 1')).toBeInTheDocument();
    return open.mock.contexts[0] as XTerm;
  }

  it('opens on the bundled face when it has already loaded', async () => {
    const fonts = stubFonts(true, () => Promise.resolve([]));
    const term = await openSession();
    expect(term.options.fontFamily).toBe(MONO_FONT_STACK);
    expect(fonts.load).not.toHaveBeenCalled();
  });

  it('opens on the fallback, then re-measures on the bundled face once it loads', async () => {
    let finish!: () => void;
    const fonts = stubFonts(false, () => new Promise<void>((resolve) => (finish = resolve)));
    const term = await openSession();
    expect(term.options.fontFamily).toBe(MONO_FALLBACK_STACK);
    expect(fonts.load).toHaveBeenCalledWith('500 13.5px "JetBrains Mono Variable"');

    await act(async () => finish());
    expect(term.options.fontFamily).toBe(MONO_FONT_STACK);
  });

  it('stays on the fallback and warns when the face fails to load', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    stubFonts(false, () => Promise.reject(new Error('offline')));
    const term = await openSession();
    await act(async () => {});
    expect(term.options.fontFamily).toBe(MONO_FALLBACK_STACK);
    expect(warn).toHaveBeenCalledWith(
      'Terminal font failed to load:',
      'JetBrains Mono Variable',
      expect.any(Error)
    );
  });
});

describe('Terminal — a shell has a size from the start and an end that shows (#562)', () => {
  beforeEach(() => {
    mockCreateTerminal.mockReset();
    mockCloseTerminal.mockReset();
    mockCloseTerminal.mockResolvedValue(undefined);
    mockCreateTerminal.mockResolvedValueOnce('term-1').mockResolvedValueOnce('term-2');
    useIDEStore.setState({
      activeTerminalTab: 'terminal',
      toast: null,
    });
    useTerminalStore.setState({
      terminalSessions: [],
      activeTerminalSessionId: null,
      lastEndedTerminalSessionId: null,
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  async function openSessions(count: number) {
    for (let n = 1; n <= count; n += 1) {
      fireEvent.click(screen.getByLabelText('New terminal session'));
      expect(await screen.findByText(`Terminal ${n}`)).toBeInTheDocument();
    }
  }

  function endShell(termId: string, exitCode: number, signal = '') {
    const registration = jest
      .mocked(EventsOn)
      .mock.calls.find(([event]) => event === 'terminal:exit');
    if (!registration) throw new Error('terminal:exit listener not registered');
    act(() => (registration[1] as (evt: object) => void)({ termId, exitCode, signal }));
  }

  it('starts the shell at the size its xterm fits to', async () => {
    jest.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(960);
    jest.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(480);
    jest.spyOn(FitAddon.prototype, 'fit').mockImplementation(function (this: FitAddon) {
      const term = open.mock.contexts.at(-1) as unknown as { rows: number; cols: number };
      term.rows = 31;
      term.cols = 133;
    });
    const open = jest.spyOn(XTerm.prototype, 'open');
    render(<Terminal />);
    await openSessions(1);

    expect(mockCreateTerminal).toHaveBeenCalledWith(expect.any(String), 31, 133);
    // The xterm that was measured is the one that is shown.
    expect(open).toHaveBeenCalledTimes(1);
    expect(document.getElementById('terminal-session-panel-term-1')).toContainElement(
      (open.mock.contexts[0] as XTerm).element as HTMLElement
    );
  });

  it('disposes the xterm of a shell that did not start', async () => {
    mockCreateTerminal.mockReset().mockRejectedValueOnce(new Error('pty unavailable'));
    const dispose = jest.spyOn(XTerm.prototype, 'dispose');
    render(<Terminal />);
    fireEvent.click(screen.getByLabelText('New terminal session'));

    await waitFor(() => expect(dispose).toHaveBeenCalledTimes(1));
    expect(useIDEStore.getState().toast?.message).toContain('pty unavailable');
    expect(document.querySelector('.xterm')).toBeNull();
  });

  it('says on the tab, in words, how the shell ended, and leaves the tab open', async () => {
    render(<Terminal />);
    await openSessions(2);
    endShell('term-2', 3);

    const ended = screen.getByRole('tab', {
      name: 'Terminal 2. The shell exited with code 3.',
    });
    expect(ended).toHaveTextContent('Terminal 2exit 3');
    expect(ended.parentElement).toHaveAttribute(
      'title',
      'Terminal 2. The shell exited with code 3.'
    );
    expect(screen.getByRole('tab', { name: 'Terminal 1' })).toHaveTextContent(/^Terminal 1$/);

    // Closing it still closes the backend's session.
    fireEvent.click(screen.getByLabelText('Close Terminal 2'));
    expect(mockCloseTerminal).toHaveBeenCalledWith('term-2');
    expect(screen.queryByText('Terminal 2')).not.toBeInTheDocument();
    expect(screen.getByText('Terminal 1')).toBeInTheDocument();
  });

  it('labels and announces an unavailable exit status when the wait failed', async () => {
    render(<Terminal />);
    await openSessions(1);
    endShell('term-1', -1);

    const name = 'Terminal 1. The shell ended. Its exit status is unavailable.';
    const tab = screen.getByRole('tab', { name });
    expect(tab).toHaveTextContent('Terminal 1status unknown');
    expect(tab.parentElement).toHaveAttribute('title', name);
    expect(screen.getByRole('status')).toHaveTextContent(name);
  });

  it('announces each end, also when the one before it is still open', async () => {
    render(<Terminal />);
    const region = screen.getByRole('status');
    expect(region).toBeEmptyDOMElement();
    await openSessions(2);

    endShell('term-2', -1, 'killed');
    expect(region).toHaveTextContent('Terminal 2. The shell was ended by a signal: killed.');
    endShell('term-1', 0);
    expect(region).toHaveTextContent('Terminal 1. The shell exited.');

    fireEvent.click(screen.getByLabelText('Close Terminal 1'));
    expect(region).toBeEmptyDOMElement();
  });

  it('announces two ends that read the same as two', async () => {
    render(<Terminal />);
    await openSessions(2);
    act(() => {
      useTerminalStore.getState().renameTerminalSession('term-1', 'build');
      useTerminalStore.getState().renameTerminalSession('term-2', 'build');
    });
    endShell('term-1', 0);
    const first = screen.getByRole('status').firstElementChild;
    endShell('term-2', 0);
    expect(screen.getByRole('status')).toHaveTextContent('build. The shell exited.');
    expect(screen.getByRole('status').firstElementChild).not.toBe(first);
  });

  it('does not announce an end again when its terminal is renamed', async () => {
    render(<Terminal />);
    await openSessions(1);
    endShell('term-1', 0);
    act(() => useTerminalStore.getState().renameTerminalSession('term-1', 'build'));

    expect(screen.getByRole('tab', { name: 'build. The shell exited.' })).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Terminal 1. The shell exited.');
  });

  it.each(['before', 'while'])(
    'says nothing on reopening of an end that came %s the panel was collapsed',
    async (when) => {
      const expanded = render(<Terminal />);
      await openSessions(1);
      if (when === 'before') endShell('term-1', 0);
      expanded.unmount();
      if (when === 'while') endShell('term-1', 0);
      render(<Terminal />);
      expect(
        screen.getByRole('tab', { name: 'Terminal 1. The shell exited.' })
      ).toBeInTheDocument();
      expect(screen.getByRole('status')).toBeEmptyDOMElement();
    }
  );
});

describe('Terminal — a keyboard way out of the terminal (#429)', () => {
  beforeEach(() => {
    // jsdom cannot model OS window focus.
    jest.spyOn(document, 'hasFocus').mockReturnValue(true);
    mockCreateTerminal.mockReset().mockResolvedValueOnce('term-1').mockResolvedValueOnce('term-2');
    useIDEStore.setState({
      activeTerminalTab: 'terminal',
      toast: null,
    });
    useTerminalStore.setState({
      terminalSessions: [],
      activeTerminalSessionId: null,
      lastEndedTerminalSessionId: null,
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  // Firn's panels after the terminal, the first of them collapsed.
  async function openShell() {
    render(
      <>
        <Terminal />
        <div style={{ display: 'none' }}>
          <button type="button">In a collapsed panel</button>
        </div>
        <button type="button">After the terminal</button>
        <StatusBar />
      </>
    );
    fireEvent.click(screen.getByLabelText('New terminal session'));
    expect(await screen.findByText('Terminal 1')).toBeInTheDocument();
    const input = document.querySelector<HTMLElement>('.xterm-helper-textarea')!;
    expect(input).toHaveFocus();
    const reachedXterm = jest.fn();
    input.addEventListener('keydown', reachedXterm);
    return { input, reachedXterm };
  }

  // WebKitGTK names Shift+Tab "Unidentified"; its keyCode is still Tab's.
  it.each([
    ['Ctrl+Tab', { key: 'Tab' }, 'After the terminal'],
    ['Ctrl+Shift+Tab', { key: 'Tab', shiftKey: true }, 'Undock the terminal into a window'],
    [
      'Ctrl+Shift+Tab on Linux',
      { key: 'Unidentified', shiftKey: true },
      'Undock the terminal into a window',
    ],
  ])('leaves a running terminal on %s', async (_label, init, destination) => {
    const { input, reachedXterm } = await openShell();

    // False: the browser must not move focus a second time.
    expect(fireEvent.keyDown(input, { keyCode: 9, ctrlKey: true, ...init })).toBe(false);

    expect(screen.getByRole('button', { name: destination })).toHaveFocus();
    expect(reachedXterm).not.toHaveBeenCalled();
  });

  it.each([
    ['Tab', {}],
    ['Shift+Tab', { shiftKey: true }],
    ['Ctrl+Alt+Tab', { ctrlKey: true, altKey: true }],
    ['Ctrl+Meta+Tab', { ctrlKey: true, metaKey: true }],
    ['Ctrl+Tab while an input method composes', { ctrlKey: true, isComposing: true }],
    ['Ctrl+Tab an input method took', { ctrlKey: true, keyCode: 229 }],
    ['Ctrl+E', { key: 'e', keyCode: 69, ctrlKey: true }],
  ])('leaves %s to the shell', async (_label, init) => {
    const { input, reachedXterm } = await openShell();

    expect(fireEvent.keyDown(input, { key: 'Tab', keyCode: 9, ...init })).toBe(true);

    expect(reachedXterm).toHaveBeenCalledTimes(1);
    expect(input).toHaveFocus();
  });

  it('names the input after its session and says how to leave, from its first focus', async () => {
    const heard: Array<string | null | undefined> = [];
    const onFocus = ({ target }: FocusEvent) => {
      const input = target as HTMLElement;
      heard.push(
        input.getAttribute('aria-label'),
        document.getElementById(input.getAttribute('aria-describedby') ?? '')?.textContent
      );
    };
    document.addEventListener('focusin', onFocus);
    const { input } = await openShell();
    document.removeEventListener('focusin', onFocus);
    expect(heard).toEqual([
      'Terminal 1 input',
      'Control+Tab or Control+Shift+Tab to leave the terminal',
    ]);

    act(() => useTerminalStore.getState().renameTerminalSession('term-1', 'build'));
    expect(input).toHaveAccessibleName('build input');
  });

  // The shell, or the prompt to open one, is the stop on the Terminal tab.
  it.each([
    ['terminal', -1],
    ['output', 0],
    ['problems', 0],
  ] as const)('on the %s tab the panel around the content has tabIndex %i', (tab, tabIndex) => {
    useIDEStore.setState({ activeTerminalTab: tab });
    render(<Terminal />);
    expect(document.getElementById('terminal-panel-content')!.tabIndex).toBe(tabIndex);
  });
});
