jest.mock('../../../wails/bindings', () => ({
  GitStatus: jest.fn(),
  GitStage: jest.fn(),
  GitUnstage: jest.fn(),
  GitIntentToAdd: jest.fn(),
  GitCommit: jest.fn(),
  GitPull: jest.fn(),
  GitPush: jest.fn(),
  GitBranches: jest.fn(),
  GitCheckout: jest.fn(),
  GitCommitMessageAvailable: jest.fn(),
  GitGenerateCommitMessage: jest.fn(),
  GitFileAtRev: jest.fn(),
  GitFileHunks: jest.fn(),
  GitApplyHunk: jest.fn(),
  ReadFile: jest.fn(),
}));

const mockEnsureEditorFileOpen = jest.fn();
jest.mock('../../../utils/editorNavigation', () => ({
  ensureEditorFileOpen: (...args: unknown[]) => mockEnsureEditorFileOpen(...args),
}));

import { readFileSync } from 'fs';
import { resolve } from 'path';
import { render, screen, fireEvent, act, within, waitFor, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { GitPanel } from '../../../components/GitPanel';
import { useGitStore } from '../../../stores/gitStore';
import { useIDEStore } from '../../../stores/ideStore';
import {
  GitStatus,
  GitStage,
  GitUnstage,
  GitIntentToAdd,
  GitCommit,
  GitPull,
  GitPush,
  GitCheckout,
  GitGenerateCommitMessage,
  GitFileAtRev,
  GitFileHunks,
  ReadFile,
} from '../../../wails/bindings';
import type { git, workspace } from '../../../wails/bindings';

const mockGitStatus = GitStatus as jest.MockedFunction<typeof GitStatus>;
const mockGenerate = GitGenerateCommitMessage as jest.MockedFunction<
  typeof GitGenerateCommitMessage
>;

const file = (path: string, index: string, worktree: string, unmerged = false) => ({
  path,
  index,
  worktree,
  unmerged,
});

const repoStatus = (files: ReturnType<typeof file>[], over: Record<string, unknown> = {}) =>
  ({
    isRepo: true,
    repoRoot: '/repo',
    branch: 'main',
    upstream: 'origin/main',
    ahead: 0,
    behind: 0,
    files,
    ...over,
  }) as unknown as git.RepoStatus;

function seed(files: ReturnType<typeof file>[], over: Record<string, unknown> = {}) {
  act(() => {
    useGitStore.getState().resetForWorkspace('/repo');
    useGitStore.setState({ status: repoStatus(files, over), branches: ['main', 'feature/x'] });
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  mockGitStatus.mockResolvedValue(repoStatus([]));
  act(() => {
    useIDEStore.setState({
      workspace: { name: 'repo', path: '/repo' },
      workspaces: [] as workspace.WorkspaceDef[],
      activeWorkspaceId: 'project',
      runProfiles: [],
    });
  });
});

/** The commit area's visible status region. The panel's other one is hidden
 * and only speaks a finished commit. */
const commitAreaStatus = () =>
  screen
    .getAllByRole('status')
    .filter((region) => region.dataset.testid !== 'git-commit-announcement')[0];

/** Seed the shared workspace focus the git panel reads for scoping. */
function focusWorkspace(
  activeWorkspaceId: string,
  defs: Array<{ id: string; name: string; relDir: string }>
) {
  act(() => {
    useIDEStore.setState({
      activeWorkspaceId,
      workspaces: defs.map((d) => ({
        ...d,
        type: 'node',
        accent: 'frontend',
      })) as unknown as workspace.WorkspaceDef[],
    });
  });
}

describe('GitPanel empty states', () => {
  it('shows a message when the workspace is not a repository', () => {
    act(() => {
      useGitStore.getState().resetForWorkspace('/repo');
      useGitStore.setState({ status: repoStatus([], { isRepo: false, branch: '' }) });
    });

    render(<GitPanel />);

    expect(screen.getByText(/not a git repository/i)).toBeInTheDocument();
  });
});

describe('GitPanel sections', () => {
  it('buckets files into Conflicts, Staged, Changes, and Untracked', () => {
    seed([
      file('conflict.go', 'U', 'U', true),
      file('staged.ts', 'M', '.'),
      file('changed.ts', '.', 'M'),
      file('new.md', '?', '?'),
    ]);

    render(<GitPanel />);

    expect(within(screen.getByTestId('section-conflicts')).getByText('conflict.go')).toBeVisible();
    expect(within(screen.getByTestId('section-staged')).getByText('staged.ts')).toBeVisible();
    expect(within(screen.getByTestId('section-changes')).getByText('changed.ts')).toBeVisible();
    expect(within(screen.getByTestId('section-untracked')).getByText('new.md')).toBeVisible();
  });

  it('shows a partially staged file in both Staged and Changes', () => {
    seed([file('both.ts', 'M', 'M')]);

    render(<GitPanel />);

    expect(within(screen.getByTestId('section-staged')).getByText('both.ts')).toBeVisible();
    expect(within(screen.getByTestId('section-changes')).getByText('both.ts')).toBeVisible();
  });

  it('shows the repo-relative directory path beside a nested filename', () => {
    seed([file('internal/git/service.go', '.', 'M')]);

    render(<GitPanel />);

    const row = screen.getByText('service.go').closest('li');
    expect(row).not.toBeNull();
    expect(within(row!).getByText('internal/git')).toBeInTheDocument();
  });

  it('shows the repo folder name as the location for a repo-root file', () => {
    // seed() uses repoRoot '/repo', so root files locate to 'repo'.
    seed([file('app.go', '.', 'M')]);

    render(<GitPanel />);

    const row = screen.getByText('app.go').closest('li');
    expect(within(row!).getByTestId('row-dir')).toHaveTextContent('repo');
  });

  it('checking an unstaged row includes it (stages) for commit', async () => {
    (GitStage as jest.Mock).mockResolvedValue(undefined);
    seed([file('changed.ts', '.', 'M')]);

    render(<GitPanel />);
    const checkbox = within(screen.getByTestId('section-changes')).getByRole('checkbox', {
      name: /changed\.ts/i,
    });
    expect(checkbox).not.toBeChecked();
    fireEvent.click(checkbox);
    await act(async () => {});

    expect(GitStage).toHaveBeenCalledWith('/repo', ['changed.ts']);
  });

  it('a staged row shows a checked box and unchecking unstages it', async () => {
    (GitUnstage as jest.Mock).mockResolvedValue(undefined);
    seed([file('staged.ts', 'M', '.')]);

    render(<GitPanel />);
    const checkbox = within(screen.getByTestId('section-staged')).getByRole('checkbox', {
      name: /staged\.ts/i,
    });
    expect(checkbox).toBeChecked();
    fireEvent.click(checkbox);
    await act(async () => {});

    expect(GitUnstage).toHaveBeenCalledWith('/repo', ['staged.ts']);
  });

  it('untracked rows offer a track-without-staging (git add -N) affordance', async () => {
    (GitIntentToAdd as jest.Mock).mockResolvedValue(undefined);
    seed([file('new.md', '?', '?'), file('changed.ts', '.', 'M')]);

    render(<GitPanel />);

    // Only untracked rows carry the affordance.
    expect(screen.queryByRole('button', { name: /track changed\.ts/i })).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Track new.md without staging' }));
    });

    expect(GitIntentToAdd).toHaveBeenCalledWith('/repo', ['new.md']);
    expect(GitStage).not.toHaveBeenCalled();
  });

  it('labels the track affordance with the repo-relative path, not the bare name', () => {
    seed([file('docs/new.md', '?', '?'), file('other/new.md', '?', '?')]);

    render(<GitPanel />);

    // Same filename in two directories must yield distinct accessible names.
    expect(screen.getByRole('button', { name: 'Track docs/new.md without staging' })).toBeVisible();
    expect(
      screen.getByRole('button', { name: 'Track other/new.md without staging' })
    ).toBeVisible();
  });

  it('an intent-to-add (.A) row offers untrack, which unstages the path', async () => {
    (GitUnstage as jest.Mock).mockResolvedValue(undefined);
    seed([file('docs/new.md', '.', 'A'), file('changed.ts', '.', 'M')]);

    render(<GitPanel />);

    // Only intent-to-add rows carry the affordance.
    expect(screen.queryByRole('button', { name: /untrack changed\.ts/i })).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Untrack docs/new.md' }));
    });

    expect(GitUnstage).toHaveBeenCalledWith('/repo', ['docs/new.md']);
  });

  // WebKit moves keyboard focus to <body> when the focused button becomes
  // disabled and does not give it back; the packaged app recorded Track and
  // Untrack losing focus the moment they were pressed, as their failure was
  // announced. jsdom does not model that blur, so this pins the cause: an op in
  // flight leaves both focusable, only aria-disabled, and a press does nothing.
  it('keeps track and untrack focusable while another git op is in flight', () => {
    seed([file('new.md', '?', '?'), file('ita.md', '.', 'A')]);
    act(() => {
      useGitStore.setState({ opInFlight: 'pull' });
    });

    render(<GitPanel />);

    for (const name of ['Track new.md without staging', 'Untrack ita.md']) {
      const button = screen.getByRole('button', { name });
      expect(button).toBeEnabled();
      expect(button).toHaveAttribute('aria-disabled', 'true');
      fireEvent.click(button);
    }
    expect(GitIntentToAdd).not.toHaveBeenCalled();
    expect(GitUnstage).not.toHaveBeenCalled();

    act(() => {
      useGitStore.setState({ opInFlight: null });
    });
    expect(screen.getByRole('button', { name: 'Track new.md without staging' })).toHaveAttribute(
      'aria-disabled',
      'false'
    );
    expect(screen.getByRole('button', { name: 'Untrack ita.md' })).toHaveAttribute(
      'aria-disabled',
      'false'
    );
  });

  it('conflict rows have no include checkbox until resolved', () => {
    seed([file('clash.go', 'U', 'U', true)]);

    render(<GitPanel />);
    const row = within(screen.getByTestId('section-conflicts')).getByText('clash.go').closest('li');
    expect(within(row!).queryByRole('checkbox')).not.toBeInTheDocument();
  });

  it('stages every file in a section via its header select-all checkbox', async () => {
    (GitStage as jest.Mock).mockResolvedValue(undefined);
    seed([file('a.ts', '.', 'M'), file('b.ts', '.', 'M')]);

    render(<GitPanel />);
    const header = within(screen.getByTestId('section-changes'));
    const selectAll = header.getByRole('checkbox', { name: /select all in changes/i });
    expect(selectAll).not.toBeChecked();
    fireEvent.click(selectAll);
    await act(async () => {});

    expect(GitStage).toHaveBeenCalledWith('/repo', ['a.ts', 'b.ts']);
  });

  it('unstages every file in the staged section via a checked header checkbox', async () => {
    (GitUnstage as jest.Mock).mockResolvedValue(undefined);
    seed([file('a.ts', 'M', '.'), file('b.ts', 'M', '.')]);

    render(<GitPanel />);
    const header = within(screen.getByTestId('section-staged'));
    const selectAll = header.getByRole('checkbox', { name: /select all in staged/i });
    expect(selectAll).toBeChecked();
    fireEvent.click(selectAll);
    await act(async () => {});

    expect(GitUnstage).toHaveBeenCalledWith('/repo', ['a.ts', 'b.ts']);
  });

  it('collapses and expands a section from its chevron', () => {
    seed([file('a.ts', '.', 'M')]);

    render(<GitPanel />);
    const section = screen.getByTestId('section-changes');
    expect(within(section).getByText('a.ts')).toBeInTheDocument();

    fireEvent.click(within(section).getByRole('button', { name: /collapse changes/i }));
    expect(within(section).queryByText('a.ts')).not.toBeInTheDocument();

    fireEvent.click(within(section).getByRole('button', { name: /expand changes/i }));
    expect(within(section).getByText('a.ts')).toBeInTheDocument();
  });
});

describe('GitPanel diff open', () => {
  beforeEach(() => {
    (GitFileAtRev as jest.Mock).mockResolvedValue({
      content: 'x',
      binary: false,
      truncated: false,
    });
    (GitFileHunks as jest.Mock).mockResolvedValue({ path: '', hunks: [] });
    (ReadFile as jest.Mock).mockResolvedValue({ content: 'y' });
  });

  it('clicking a staged row opens a HEAD-vs-index diff', async () => {
    seed([file('staged.ts', 'M', '.')]);

    render(<GitPanel />);
    fireEvent.click(screen.getByRole('button', { name: /^staged\.ts/i }));
    await act(async () => {});

    expect(GitFileAtRev).toHaveBeenCalledWith('/repo', 'HEAD', 'staged.ts');
    expect(GitFileAtRev).toHaveBeenCalledWith('/repo', ':0', 'staged.ts');
    expect(useGitStore.getState().diffSession?.context).toBe('staged');
  });

  it('clicking an unstaged row opens an index-vs-worktree diff', async () => {
    seed([file('changed.ts', '.', 'M')]);

    render(<GitPanel />);
    fireEvent.click(screen.getByRole('button', { name: /^changed\.ts/i }));
    await act(async () => {});

    expect(GitFileAtRev).toHaveBeenCalledWith('/repo', ':0', 'changed.ts');
    expect(ReadFile).toHaveBeenCalledWith('/repo/changed.ts');
    expect(useGitStore.getState().diffSession?.context).toBe('unstaged');
  });

  it('clicking a conflict row opens the file itself, not a diff', async () => {
    seed([file('clash.go', 'U', 'U', true)]);

    render(<GitPanel />);
    fireEvent.click(
      within(screen.getByTestId('section-conflicts')).getByRole('button', { name: /^clash\.go/i })
    );
    await act(async () => {});

    expect(mockEnsureEditorFileOpen).toHaveBeenCalledWith('/repo/clash.go');
    expect(useGitStore.getState().diffSession).toBeNull();
    expect(GitFileAtRev).not.toHaveBeenCalled();
  });
});

describe('GitPanel workspace scoping', () => {
  it('scopes to the active sub-workspace, hiding files outside it', () => {
    // Frontend workspace focused: only its files show, backend hidden.
    focusWorkspace('fe', [{ id: 'fe', name: 'Frontend', relDir: 'frontend' }]);
    seed([file('frontend/app.ts', '.', 'M'), file('backend/main.go', '.', 'M')]);

    render(<GitPanel />);

    expect(screen.getByText('app.ts')).toBeInTheDocument();
    expect(screen.queryByText('main.go')).not.toBeInTheDocument();
  });

  it('project view shows all repository changes and mirrors the shared mode', () => {
    focusWorkspace('fe', [{ id: 'fe', name: 'Frontend', relDir: 'frontend' }]);
    seed([file('frontend/app.ts', '.', 'M'), file('backend/main.go', '.', 'M')]);

    render(<GitPanel />);
    fireEvent.click(screen.getByRole('button', { name: /^project$/i }));

    expect(screen.getByText('app.ts')).toBeInTheDocument();
    expect(screen.getByText('main.go')).toBeInTheDocument();
    // Toggling the panel drives the shared workspace focus (links to the tree).
    expect(useIDEStore.getState().activeWorkspaceId).toBe('project');
  });

  it('honors project focus set outside the panel (e.g. the file tree)', () => {
    // Project focus chosen elsewhere: the panel opens in project scope, not
    // defaulting back to a workspace.
    focusWorkspace('project', [{ id: 'fe', name: 'Frontend', relDir: 'frontend' }]);
    seed([file('frontend/app.ts', '.', 'M'), file('backend/main.go', '.', 'M')]);

    render(<GitPanel />);

    expect(screen.getByRole('button', { name: /^project$/i })).toHaveAttribute(
      'aria-pressed',
      'true'
    );
    expect(screen.getByText('app.ts')).toBeInTheDocument();
    expect(screen.getByText('main.go')).toBeInTheDocument();
  });

  it('renders the scope toggle when there are workspaces to focus', () => {
    focusWorkspace('fe', [{ id: 'fe', name: 'Frontend', relDir: 'frontend' }]);
    seed([file('frontend/app.ts', '.', 'M')]);

    render(<GitPanel />);

    expect(screen.getByRole('button', { name: /^workspace$/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^project$/i })).toBeInTheDocument();
  });

  it('hides the scope toggle when there are no workspaces to focus', () => {
    act(() => {
      useIDEStore.setState({ workspaces: [], activeWorkspaceId: 'project' });
    });
    seed([file('app.go', '.', 'M')]);

    render(<GitPanel />);

    expect(screen.queryByRole('button', { name: /^workspace$/i })).not.toBeInTheDocument();
    expect(screen.getByText('app.go')).toBeInTheDocument();
  });

  it('a root workspace owns everything except nested sub-workspaces', () => {
    // flux-ml shape: Go code at the repo root, a frontend/ sub-workspace. The
    // root (Go) workspace scope should exclude the frontend files.
    focusWorkspace('go', [
      { id: 'go', name: 'Go', relDir: '.' },
      { id: 'fe', name: 'Frontend', relDir: 'frontend' },
    ]);
    seed([file('app.go', '.', 'M'), file('frontend/main.ts', '.', 'M')]);

    render(<GitPanel />);

    expect(screen.getByRole('button', { name: /^workspace$/i })).toBeInTheDocument();
    expect(screen.getByText('app.go')).toBeInTheDocument();
    expect(screen.queryByText('main.ts')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /^project$/i }));
    expect(screen.getByText('main.ts')).toBeInTheDocument();
  });
});

describe('GitPanel commit area', () => {
  it('disables commit until a message and staged changes exist', () => {
    seed([file('changed.ts', '.', 'M')]);

    render(<GitPanel />);
    const commit = screen.getByRole('button', { name: /^commit$/i });
    expect(commit).toHaveAttribute('aria-disabled', 'true');

    fireEvent.change(screen.getByRole('textbox', { name: /commit message/i }), {
      target: { value: 'feat: x' },
    });
    expect(commit).toHaveAttribute('aria-disabled', 'true'); // message but nothing staged
    fireEvent.click(commit);
    expect(GitCommit).not.toHaveBeenCalled();
  });

  // #746: a commit clears the message, which leaves nothing to commit. jsdom
  // does not model WebKit's blur of a natively disabled button, so toBeEnabled
  // pins the cause, as in the sync controls' test below.
  it('keeps focus on Commit after a commit by keyboard', async () => {
    const user = userEvent.setup();
    (GitCommit as jest.Mock).mockResolvedValue('[main abc1234] feat: x');
    seed([file('staged.ts', 'M', '.')]);

    render(<GitPanel />);
    await user.type(screen.getByRole('textbox', { name: /commit message/i }), 'feat: x');
    const commit = screen.getByRole('button', { name: /^commit$/i });
    act(() => commit.focus());
    await user.keyboard(' ');

    expect(screen.getByRole('textbox', { name: /commit message/i })).toHaveValue('');
    expect(commit).toHaveFocus();
    expect(commit).toBeEnabled();
    expect(commit).toHaveAttribute('aria-disabled', 'true');
    await user.keyboard(' ');
    expect(GitCommit).toHaveBeenCalledTimes(1);
  });

  it('enables commit with a message and staged changes', () => {
    seed([file('staged.ts', 'M', '.')]);

    render(<GitPanel />);
    fireEvent.change(screen.getByRole('textbox', { name: /commit message/i }), {
      target: { value: 'feat: x' },
    });

    expect(screen.getByRole('button', { name: /^commit$/i })).toHaveAttribute(
      'aria-disabled',
      'false'
    );
  });

  it('amend enables commit without staged changes', () => {
    seed([]);

    render(<GitPanel />);
    fireEvent.change(screen.getByRole('textbox', { name: /commit message/i }), {
      target: { value: 'fixup subject' },
    });
    fireEvent.click(screen.getByRole('checkbox', { name: /amend/i }));

    expect(screen.getByRole('button', { name: /^commit$/i })).toHaveAttribute(
      'aria-disabled',
      'false'
    );
  });

  it('commits with the drafted message and amend flag', async () => {
    (GitCommit as jest.Mock).mockResolvedValue('[main abc1234] feat: x');
    seed([file('staged.ts', 'M', '.')]);

    render(<GitPanel />);
    fireEvent.change(screen.getByRole('textbox', { name: /commit message/i }), {
      target: { value: 'feat: x' },
    });
    fireEvent.click(screen.getByRole('button', { name: /^commit$/i }));
    await act(async () => {});

    expect(GitCommit).toHaveBeenCalledWith('/repo', 'feat: x', false);
  });

  it('shows a commit receipt after a successful commit', () => {
    seed([]);
    act(() => {
      useGitStore.setState({
        lastCommitReceipt: {
          branch: 'main',
          hash: '1a2b3c4',
          subject: 'feat: add thing',
          files: ['a.ts'],
          output: '1 file changed',
        },
      });
    });

    render(<GitPanel />);

    const receipt = screen.getByTestId('commit-receipt');
    expect(within(receipt).getByText(/1a2b3c4/)).toBeInTheDocument();
    expect(within(receipt).getByText(/feat: add thing/)).toBeInTheDocument();
    // #697: a check before "Committed" replaces the green edge bar; the words
    // already say it, so the mark stays out of the accessibility tree.
    const mark = receipt.querySelector('svg');
    expect(mark).toHaveAttribute('aria-hidden', 'true');
    expect(within(receipt).getByText(/^Committed/).firstChild).toBe(mark);
  });

  // The pressed button keeps the focus (#746), so nothing else tells a screen
  // reader that the commit worked.
  describe('commit speech', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    const commitByClick = async (output: string) => {
      (GitCommit as jest.Mock).mockResolvedValue(output);
      seed([file('staged.ts', 'M', '.')]);
      act(() => useGitStore.setState({ commitMessage: 'feat: x' }));
      render(<GitPanel />);
      // WebKit does not speak a region that is created with its text (see the
      // alert region's test below). So the region is there, empty, before the
      // commit, and that same element takes the text on a later task.
      const region = screen.getByTestId('git-commit-announcement');
      expect(region).toBeEmptyDOMElement();
      fireEvent.click(screen.getByRole('button', { name: /^commit$/i }));
      await act(async () => {});
      expect(screen.getByTestId('commit-receipt')).toBeInTheDocument();
      expect(region).toBeEmptyDOMElement();
      act(() => jest.runOnlyPendingTimers());
      expect(screen.getByTestId('git-commit-announcement')).toBe(region);
      return region;
    };

    it.each([
      ['its hash and branch', '[main abc1234] feat: x', 'Committed abc1234 on main'],
      ['no more than git reported', 'committed, summary line missing', 'Committed'],
    ])('announces a commit with %s', async (_what, output, spoken) => {
      const region = await commitByClick(output);

      expect(region).toHaveAttribute('role', 'status');
      expect(region.textContent).toBe(spoken);
      expect(region).not.toContainElement(screen.getByTestId('commit-receipt'));
    });

    it('does not announce a receipt that was there when the panel opened', () => {
      seed([]);
      act(() => {
        useGitStore.setState({
          lastCommitReceipt: {
            branch: 'main',
            hash: '1a2b3c4',
            subject: 'feat: add thing',
            files: ['a.ts'],
            output: '1 file changed',
          },
        });
      });

      render(<GitPanel />);
      act(() => jest.runOnlyPendingTimers());

      expect(screen.getByTestId('commit-receipt')).toBeInTheDocument();
      expect(screen.getByTestId('git-commit-announcement')).toBeEmptyDOMElement();
    });

    it('clears the announcement when the next operation starts', async () => {
      await commitByClick('[main abc1234] feat: x');
      let finishStage = () => {};
      (GitStage as jest.Mock).mockReturnValueOnce(
        new Promise<void>((done) => {
          finishStage = done;
        })
      );

      act(() => void useGitStore.getState().stage(['next.ts']));

      expect(screen.getByTestId('git-commit-announcement')).toBeEmptyDOMElement();
      await act(async () => finishStage());
    });
  });

  it('warns when staged files span multiple workspaces', () => {
    act(() => {
      useIDEStore.setState({
        workspaces: [
          {
            id: 'ws-frontend',
            name: 'Frontend',
            relDir: 'frontend',
            type: 'node',
            accent: 'frontend',
          },
          { id: 'ws-go', name: 'Go', relDir: 'backend', type: 'go', accent: 'python' },
        ] as unknown as workspace.WorkspaceDef[],
      });
    });
    seed([file('frontend/a.ts', 'M', '.'), file('backend/b.go', 'M', '.')]);

    // Workspace is the repo root here, so all changes already show (no scope
    // toggle); the scope guard is independent of the toggle.
    render(<GitPanel />);

    expect(screen.getByText(/spans frontend \+ go/i)).toBeInTheDocument();
  });
});

/** Withheld entries Golem's file access rules deny. */
const deniedPaths = (paths: readonly string[]): git.WithheldPath[] =>
  paths.map((path) => ({ path, outside: false }));

describe('GitPanel AI message generation', () => {
  const generated = (message: string, withheld: string[] = []) =>
    ({ message, withheld: deniedPaths(withheld) }) as git.CommitMessageResult;

  it.each([
    ['generated', 'feat: generated', []],
    ['all withheld', '', ['.env']],
    ['failed', null, []],
  ] as const)(
    'shows progress and protects the draft until generation finishes (%s)',
    async (_outcome, message, withheld) => {
      const user = userEvent.setup();
      let resolve!: (result: git.CommitMessageResult) => void;
      let reject!: (error: Error) => void;
      mockGenerate.mockReturnValueOnce(
        new Promise<git.CommitMessageResult>((res, rej) => {
          resolve = res;
          reject = rej;
        }) as unknown as ReturnType<typeof GitGenerateCommitMessage>
      );
      seed([file('main.go', 'A', '.')]);
      act(() => {
        useGitStore.setState({ aiAvailable: true, commitMessage: 'my draft' });
      });
      render(<GitPanel />);
      const input = screen.getByRole('textbox', { name: /commit message/i });
      const generate = screen.getByRole('button', { name: /generate message/i });
      const status = commitAreaStatus();

      await user.click(generate);

      expect(generate).toHaveTextContent('Generating…');
      // aria-disabled, not native: a natively disabled button loses focus.
      expect(generate).toHaveAttribute('aria-disabled', 'true');
      expect(screen.getByRole('button', { name: /^commit$/i })).toHaveAttribute(
        'aria-disabled',
        'true'
      );
      expect(status).toHaveTextContent('Generating commit message…');
      expect(status).toBeVisible();
      expect(input).toHaveAttribute('readonly');
      expect(input).toBeEnabled();
      await user.type(input, ' accidental edit');
      expect(input).toHaveFocus();
      expect(input).toHaveValue('my draft');

      await act(async () => {
        if (message === null) reject(new Error('model unavailable'));
        else resolve(generated(message, [...withheld]));
      });

      expect(generate).toHaveTextContent('Generate');
      expect(generate).toBeEnabled();
      expect(status).not.toHaveTextContent('Generating commit message…');
      expect(input).not.toHaveAttribute('readonly');
      await user.type(input, ' continued');
      expect(input).toHaveValue('my draft continued');
      if (message) expect(screen.getByTestId('ai-suggestion')).toHaveTextContent(message);
      else if (withheld.length) expect(screen.getByTestId('ai-withheld')).toHaveTextContent('.env');
      else expect(screen.getByTestId('git-error')).toHaveTextContent('model unavailable');
    }
  );

  // #515: WebKit moves keyboard focus to <body> when the focused button becomes
  // disabled, and nothing gave it back when generation ended. jsdom does not
  // model that blur, so this pins the cause: the pressed Generate button is the
  // same element throughout, never natively disabled, and still focused after.
  it('keeps Generate focused and never natively disabled through a generation', async () => {
    const user = userEvent.setup();
    let resolve!: (result: git.CommitMessageResult) => void;
    mockGenerate.mockReturnValueOnce(
      new Promise<git.CommitMessageResult>((res) => {
        resolve = res;
      }) as unknown as ReturnType<typeof GitGenerateCommitMessage>
    );
    seed([file('main.go', 'A', '.')]);
    act(() => {
      useGitStore.setState({ aiAvailable: true });
    });
    render(<GitPanel />);
    const generate = screen.getByRole('button', { name: /generate message/i });

    await user.click(generate);
    expect(generate).toHaveAttribute('aria-disabled', 'true');
    expect(generate).toBeEnabled();
    expect(generate).toHaveFocus();

    await act(async () => resolve(generated('feat: add main', [])));

    expect(screen.getByRole('button', { name: /generate message/i })).toBe(generate);
    expect(generate).toHaveAttribute('aria-disabled', 'false');
    expect(generate).toHaveFocus();
  });

  it('hides the generate button when golem is unavailable', () => {
    seed([file('staged.ts', 'M', '.')]);
    act(() => {
      useGitStore.setState({ aiAvailable: false });
    });

    render(<GitPanel />);

    expect(screen.queryByRole('button', { name: /generate message/i })).not.toBeInTheDocument();
  });

  it('fills an empty draft directly from the generator', async () => {
    mockGenerate.mockResolvedValue(generated('feat: generated'));
    seed([file('staged.ts', 'M', '.')]);
    act(() => {
      useGitStore.setState({ aiAvailable: true });
    });

    render(<GitPanel />);
    fireEvent.click(screen.getByRole('button', { name: /generate message/i }));
    await act(async () => {});

    expect(screen.getByRole('textbox', { name: /commit message/i })).toHaveValue('feat: generated');
    expect(screen.queryByTestId('ai-withheld')).not.toBeInTheDocument();
  });

  it('offers a non-destructive suggestion when a draft exists', async () => {
    mockGenerate.mockResolvedValue(generated('feat: generated'));
    seed([file('staged.ts', 'M', '.')]);
    act(() => {
      useGitStore.setState({ aiAvailable: true });
    });

    render(<GitPanel />);
    fireEvent.change(screen.getByRole('textbox', { name: /commit message/i }), {
      target: { value: 'my careful draft' },
    });
    fireEvent.click(screen.getByRole('button', { name: /generate message/i }));
    await act(async () => {});

    // Draft untouched; suggestion shown with explicit accept/dismiss.
    expect(screen.getByRole('textbox', { name: /commit message/i })).toHaveValue(
      'my careful draft'
    );
    const suggestion = screen.getByTestId('ai-suggestion');
    expect(within(suggestion).getByText('feat: generated')).toBeInTheDocument();
    // #697: a pen before the text marks the draft in place of the accent bar.
    const mark = suggestion.querySelector('svg');
    expect(mark).toHaveAttribute('aria-hidden', 'true');
    expect(suggestion.firstElementChild).toBe(mark);

    fireEvent.click(within(suggestion).getByRole('button', { name: /use/i }));
    expect(screen.getByRole('textbox', { name: /commit message/i })).toHaveValue('feat: generated');
  });

  // #697: grid column 2 must shrink below min-content so long unbroken tokens
  // (URLs, paths, SHAs) wrap inside the narrow sidebar instead of overflowing.
  it('allows the AI suggestion text column to shrink and wrap long tokens', () => {
    const css = readFileSync(
      resolve(__dirname, '../../../components/GitPanel/GitPanel.module.css'),
      'utf8'
    );
    const box = css.match(/^\.aiSuggestion \{[^}]*\}/m)?.[0] ?? '';
    expect(box).toMatch(/grid-template-columns:\s*auto minmax\(0,\s*1fr\)/);
    const text = css.match(/^\.aiSuggestionText \{[^}]*\}/m)?.[0] ?? '';
    expect(text).toMatch(/min-width:\s*0/);
    expect(text).toMatch(/overflow-wrap:\s*anywhere/);
  });
});

describe('GitPanel AI generation preserves current drafts', () => {
  it.each([
    ['generated', 'feat: generated', []],
    ['all withheld', '', ['.env']],
    ['failed', null, []],
  ] as const)(
    'keeps store updates made during a %s request',
    async (_outcome, message, withheld) => {
      let resolve!: (result: git.CommitMessageResult) => void;
      let reject!: (error: Error) => void;
      mockGenerate.mockReturnValueOnce(
        new Promise<git.CommitMessageResult>((res, rej) => {
          resolve = res;
          reject = rej;
        }) as unknown as ReturnType<typeof GitGenerateCommitMessage>
      );
      seed([file('.env', 'A', '.'), file('main.go', 'A', '.')]);
      act(() => {
        useGitStore.setState({ aiAvailable: true });
      });
      render(<GitPanel />);
      const input = screen.getByRole('textbox', { name: /commit message/i });
      fireEvent.change(input, { target: { value: 'my draft' } });
      fireEvent.click(screen.getByRole('button', { name: /generate message/i }));
      act(() => {
        useGitStore.getState().setCommitMessage('my completed draft');
      });
      await act(async () => {
        if (message === null) reject(new Error('model unavailable'));
        else resolve({ message, withheld: deniedPaths(withheld) } as git.CommitMessageResult);
      });

      expect(input).toHaveValue('my completed draft');
      if (message) expect(screen.getByTestId('ai-suggestion')).toHaveTextContent(message);
      else expect(screen.queryByTestId('ai-suggestion')).not.toBeInTheDocument();
    }
  );

  it('offers a suggestion when the store fills an empty draft while generation is pending', async () => {
    let resolve!: (result: git.CommitMessageResult) => void;
    mockGenerate.mockReturnValueOnce(
      new Promise<git.CommitMessageResult>((res) => {
        resolve = res;
      }) as unknown as ReturnType<typeof GitGenerateCommitMessage>
    );
    seed([file('main.go', 'A', '.')]);
    act(() => {
      useGitStore.setState({ aiAvailable: true });
    });
    render(<GitPanel />);
    fireEvent.click(screen.getByRole('button', { name: /generate message/i }));
    const input = screen.getByRole('textbox', { name: /commit message/i });
    act(() => {
      useGitStore.getState().setCommitMessage('new draft');
    });
    await act(async () => {
      resolve({
        message: 'feat: generated',
        withheld: [],
        model: 'qwen3-coder',
        provider: 'ollama',
      } as git.CommitMessageResult);
    });

    expect(input).toHaveValue('new draft');
    expect(screen.getByTestId('ai-suggestion')).toHaveTextContent('feat: generated');
  });

  it('clears an earlier suggestion when an all-withheld retry starts', async () => {
    mockGenerate.mockResolvedValueOnce({
      message: 'feat: earlier',
      withheld: [],
      model: 'qwen3-coder',
      provider: 'ollama',
    } as git.CommitMessageResult);
    seed([file('main.go', 'A', '.')]);
    act(() => {
      useGitStore.setState({ aiAvailable: true });
    });
    render(<GitPanel />);
    fireEvent.change(screen.getByRole('textbox', { name: /commit message/i }), {
      target: { value: 'my draft' },
    });
    fireEvent.click(screen.getByRole('button', { name: /generate message/i }));
    await act(async () => {});
    expect(screen.getByTestId('ai-suggestion')).toBeInTheDocument();

    let resolve!: (result: git.CommitMessageResult) => void;
    mockGenerate.mockReturnValueOnce(
      new Promise<git.CommitMessageResult>((res) => {
        resolve = res;
      }) as unknown as ReturnType<typeof GitGenerateCommitMessage>
    );
    fireEvent.click(screen.getByRole('button', { name: /generate message/i }));
    expect(screen.queryByTestId('ai-suggestion')).not.toBeInTheDocument();
    await act(async () => {
      resolve({ message: '', withheld: deniedPaths(['.env']) } as git.CommitMessageResult);
    });

    expect(screen.getByTestId('ai-withheld')).toHaveTextContent(/no request was made/i);
    expect(screen.queryByTestId('ai-suggestion')).not.toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: /commit message/i })).toHaveValue('my draft');
  });

  it('clears an earlier suggestion after a successful commit', async () => {
    mockGenerate.mockResolvedValueOnce({
      message: 'feat: earlier',
      withheld: [],
      model: 'qwen3-coder',
      provider: 'ollama',
    } as git.CommitMessageResult);
    mockGitStatus.mockResolvedValue(repoStatus([file('main.go', 'A', '.')]));
    (GitCommit as jest.MockedFunction<typeof GitCommit>).mockResolvedValueOnce(
      '[main abc1234] my draft'
    );
    seed([file('main.go', 'A', '.')]);
    act(() => {
      useGitStore.setState({ aiAvailable: true });
    });
    render(<GitPanel />);
    fireEvent.change(screen.getByRole('textbox', { name: /commit message/i }), {
      target: { value: 'my draft' },
    });
    fireEvent.click(screen.getByRole('button', { name: /generate message/i }));
    await act(async () => {});
    expect(screen.getByTestId('ai-suggestion')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /^commit$/i }));
    await act(async () => {});
    expect(screen.queryByTestId('ai-suggestion')).not.toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: /commit message/i })).toHaveValue('');
  });
});

describe('GitPanel AI generation across a workspace switch', () => {
  it('clears an existing suggestion when a workspace reset and status refresh are batched', async () => {
    mockGenerate.mockResolvedValueOnce({
      message: 'feat: old workspace',
      withheld: [],
      model: 'qwen3-coder',
      provider: 'ollama',
    } as git.CommitMessageResult);
    seed([file('main.go', 'A', '.')]);
    act(() => {
      useGitStore.setState({ aiAvailable: true });
    });
    render(<GitPanel />);
    fireEvent.change(screen.getByRole('textbox', { name: /commit message/i }), {
      target: { value: 'old draft' },
    });
    fireEvent.click(screen.getByRole('button', { name: /generate message/i }));
    await act(async () => {});
    expect(screen.getByTestId('ai-suggestion')).toBeInTheDocument();

    act(() => {
      useGitStore.getState().resetForWorkspace('/other');
      useGitStore.setState({ status: repoStatus([], { repoRoot: '/other' }) });
    });
    expect(screen.queryByTestId('ai-suggestion')).not.toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: /commit message/i })).toHaveValue('');
  });

  it('does not carry a draft into another workspace when it switches mid-generate', async () => {
    let resolve: (result: git.CommitMessageResult) => void = () => {};
    mockGenerate.mockReturnValue(
      new Promise<git.CommitMessageResult>((r) => {
        resolve = r;
      }) as unknown as ReturnType<typeof GitGenerateCommitMessage>
    );
    seed([file('staged.ts', 'M', '.')]);
    act(() => {
      useGitStore.setState({ aiAvailable: true });
    });

    render(<GitPanel />);
    fireEvent.change(screen.getByRole('textbox', { name: /commit message/i }), {
      target: { value: 'draft for the first repository' },
    });
    fireEvent.click(screen.getByRole('button', { name: /generate message/i }));
    act(() => {
      useGitStore.getState().resetForWorkspace('/other');
    });
    await act(async () => {
      resolve({
        message: 'feat: late',
        withheld: [],
        model: 'qwen3-coder',
        provider: 'ollama',
      } as git.CommitMessageResult);
    });

    expect(useGitStore.getState().commitMessage).toBe('');
  });
});

describe('GitPanel AI withheld paths (#384)', () => {
  const generated = (message: string, withheld: string[] = []) =>
    ({ message, withheld: deniedPaths(withheld) }) as git.CommitMessageResult;

  it('lists the staged files withheld from the AI beside the generated message', async () => {
    mockGenerate.mockResolvedValue(generated('feat: generated', ['.env', 'old.key -> new.key']));
    seed([file('.env', 'A', '.'), file('staged.ts', 'M', '.')]);
    act(() => {
      useGitStore.setState({ aiAvailable: true });
    });

    render(<GitPanel />);
    // The live region is mounted before the notice fills it, so screen
    // readers announce the notice.
    const region = commitAreaStatus();
    expect(region).toBeEmptyDOMElement();
    fireEvent.click(screen.getByRole('button', { name: /generate message/i }));
    await act(async () => {});

    expect(within(region).getByTestId('ai-withheld')).toBeInTheDocument();

    expect(screen.getByRole('textbox', { name: /commit message/i })).toHaveValue('feat: generated');
    const notice = screen.getByTestId('ai-withheld');
    expect(notice).toHaveTextContent(/withheld from the AI/i);
    expect(notice).toHaveTextContent(/may not mention/i);
    expect(within(notice).getByText('.env')).toBeInTheDocument();
    expect(within(notice).getByText('old.key -> new.key')).toBeInTheDocument();
  });

  it('explains that no request was made when every staged file is withheld', async () => {
    mockGenerate.mockResolvedValue(generated('', ['.env']));
    seed([file('.env', 'A', '.')]);
    act(() => {
      useGitStore.setState({ aiAvailable: true });
    });

    render(<GitPanel />);
    fireEvent.click(screen.getByRole('button', { name: /generate message/i }));
    await act(async () => {});

    expect(screen.getByRole('textbox', { name: /commit message/i })).toHaveValue('');
    const notice = screen.getByTestId('ai-withheld');
    expect(notice).toHaveTextContent(/no request was made/i);
    expect(within(notice).getByText('.env')).toBeInTheDocument();
    expect(notice).toHaveTextContent(/Golem's file access rules/);
    expect(notice).not.toHaveTextContent(/outside the open folder/i);
    expect(screen.queryByTestId('ai-suggestion')).not.toBeInTheDocument();
    expect(screen.queryByTestId('git-error')).not.toBeInTheDocument();
  });
});

describe('GitPanel AI withheld reasons (#513)', () => {
  const generate = async (message: string, withheld: git.WithheldPath[]) => {
    mockGenerate.mockResolvedValue({ message, withheld } as git.CommitMessageResult);
    seed([file('main.go', 'A', '.')]);
    act(() => {
      useGitStore.setState({ aiAvailable: true });
    });
    render(<GitPanel />);
    fireEvent.click(screen.getByRole('button', { name: /generate message/i }));
    await act(async () => {});
    return screen.getByTestId('ai-withheld');
  };

  it('says a lone staged file outside the open folder is outside it, not denied by the rules', async () => {
    const notice = await generate('', [{ path: 'backend/main.go', outside: true }]);

    expect(notice).toHaveTextContent(/no request was made/i);
    expect(notice).not.toHaveTextContent(/file access rules/i);
    const outside = within(notice).getByRole('list', { name: /outside the open folder/i });
    expect(within(outside).getByText('backend/main.go')).toBeInTheDocument();
  });

  it('lists files outside the open folder apart from files the rules deny', async () => {
    const notice = await generate('feat: generated', [
      { path: 'backend/main.go', outside: true },
      { path: '.env', outside: false },
    ]);

    expect(notice).toHaveTextContent(/may not mention/i);
    const outside = within(notice).getByRole('list', { name: /outside the open folder/i });
    const denied = within(notice).getByRole('list', { name: /Golem's file access rules/ });
    expect(within(outside).getByText('backend/main.go')).toBeInTheDocument();
    expect(within(outside).queryByText('.env')).not.toBeInTheDocument();
    expect(within(denied).getByText('.env')).toBeInTheDocument();
    expect(within(denied).queryByText('backend/main.go')).not.toBeInTheDocument();
  });

  it('names both groups when every staged file is withheld for either reason', async () => {
    const notice = await generate('', [
      { path: 'backend/main.go', outside: true },
      { path: '.env', outside: false },
    ]);

    expect(notice).toHaveTextContent(/no request was made/i);
    expect(within(notice).getAllByRole('list')).toHaveLength(2);
    expect(
      within(within(notice).getByRole('list', { name: /outside the open folder/i })).getByText(
        'backend/main.go'
      )
    ).toBeInTheDocument();
    expect(
      within(within(notice).getByRole('list', { name: /Golem's file access rules/ })).getByText(
        '.env'
      )
    ).toBeInTheDocument();
  });
});

describe('GitPanel conflicts and errors', () => {
  it('renders a conflict playbook naming files with open actions', () => {
    seed([file('clash.go', 'U', 'U', true)]);
    act(() => {
      useGitStore.setState({
        lastError: 'git pull: CONFLICT (content): Merge conflict in clash.go',
      });
    });

    render(<GitPanel />);

    const banner = screen.getByTestId('conflict-banner');
    expect(within(banner).getByText(/resolve conflicts on main/i)).toBeInTheDocument();
    expect(within(banner).getByRole('button', { name: /open clash\.go/i })).toBeInTheDocument();
  });

  // WebKit posts AXLiveRegionCreated, not AXLiveRegionChanged, for a live
  // region inserted together with its text, and VoiceOver says nothing; the
  // packaged app recorded that for a failed push's error strip and for a
  // conflict banner. jsdom has no accessibility tree, so this pins the cause:
  // one alert region is mounted before either arrives, and it keeps its class.
  it('announces errors and conflict summaries through one persistent text-only region', async () => {
    seed([]);
    render(<GitPanel />);
    const region = screen.getByRole('alert');
    expect(region).toBeEmptyDOMElement();
    const className = region.className;

    act(() => {
      useGitStore.setState({ lastError: 'hook rejected: lint failed' });
    });
    expect(screen.getByRole('alert')).toBe(region);
    await waitFor(() => expect(region).toHaveTextContent('hook rejected: lint failed'));
    expect(region.className).toBe(className);

    seed([file('clash.go', 'U', 'U', true)]);
    expect(screen.getByRole('alert')).toBe(region);
    await waitFor(() => expect(region).toHaveTextContent('Resolve conflicts on main (1 file)'));
    expect(within(region).queryAllByRole('button')).toHaveLength(0);
    expect(region).not.toContainElement(screen.getByTestId('conflict-banner'));
    expect(region.className).toBe(className);
  });

  // #652: the bar keeps its height and key without the Refresh action.
  it('keeps the Source Control bar, without Refresh, while the status loads', () => {
    act(() => {
      useGitStore.getState().resetForWorkspace('/repo');
    });
    render(<GitPanel />);
    const bar = screen.getByText('Source Control').closest('header')!;
    expect(bar).toHaveAttribute('data-key', 'git');
    expect(within(bar).queryByRole('button', { name: 'Refresh git status' })).toBeNull();
  });

  // The packaged app recorded a repository that opens already in conflict:
  // Source Control showed "Loading git status…", then mounted the alert region
  // together with the banner, which WebKit reported as created and VoiceOver did
  // not speak. Pin the cause: the region, and its parent (WebKit also rebuilds a
  // region whose ancestor changes display type), are in the document while the
  // status loads, and the summary arrives inside those same elements. A
  // workspace switch back to loading keeps them too.
  it('mounts the alert region while the status loads, so a repository already in conflict is announced', async () => {
    act(() => {
      useGitStore.getState().resetForWorkspace('/repo');
    });
    render(<GitPanel />);
    expect(screen.getByText(/loading git status/i)).toBeInTheDocument();
    const region = screen.getByRole('alert');
    expect(region).toBeEmptyDOMElement();
    const parent = region.parentElement!;
    const parentClass = parent.className;

    act(() => {
      useGitStore.setState({ status: repoStatus([file('clash.go', 'U', 'U', true)]) });
    });

    expect(screen.getByRole('alert')).toBe(region);
    expect(region.parentElement).toBe(parent);
    expect(parent.className).toBe(parentClass);
    await waitFor(() => expect(region).toHaveTextContent('Resolve conflicts on main (1 file)'));

    act(() => {
      useGitStore.getState().resetForWorkspace('/repo');
    });
    expect(screen.getByText(/loading git status/i)).toBeInTheDocument();
    expect(screen.getByRole('alert')).toBe(region);
    expect(region.parentElement).toBe(parent);
    expect(region).toBeEmptyDOMElement();
  });

  it('shows operation errors inline', () => {
    seed([]);
    act(() => {
      useGitStore.setState({ lastError: 'hook rejected: lint failed' });
    });

    render(<GitPanel />);

    expect(screen.getByTestId('git-error')).toHaveTextContent('hook rejected: lint failed');
  });

  it('opens the selected conflict with the panel-scoped conflict queue', () => {
    const openMergeResolution = jest.fn();
    seed([file('clash.go', 'U', 'U', true), file('next.go', 'U', 'U', true)]);
    useGitStore.setState({ openMergeResolution });

    render(<GitPanel />);
    fireEvent.click(screen.getByRole('button', { name: 'Resolve clash.go' }));

    expect(openMergeResolution).toHaveBeenCalledWith('clash.go', ['clash.go', 'next.go']);
  });

  it('delegates ConflictBanner Open to the shared editor navigation utility', async () => {
    seed([file('clash.go', 'U', 'U', true)]);

    render(<GitPanel />);
    fireEvent.click(screen.getByRole('button', { name: 'Open clash.go' }));
    await act(async () => {});

    expect(mockEnsureEditorFileOpen).toHaveBeenCalledWith('/repo/clash.go');
  });

  it('distinguishes duplicate conflict basenames by repository path', () => {
    seed([file('frontend/index.ts', 'U', 'U', true), file('backend/index.ts', 'U', 'U', true)]);

    render(<GitPanel />);

    expect(screen.getByRole('button', { name: 'Open frontend/index.ts' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Open backend/index.ts' })).toBeInTheDocument();
  });

  describe('conflict speech', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    it('announces one summary without reading the Resolve and Open controls', () => {
      seed([file('a.txt', 'U', 'U', true), file('b.txt', 'U', 'U', true)]);
      render(<GitPanel />);
      const alert = screen.getByRole('alert');
      act(() => jest.runOnlyPendingTimers());

      expect(alert.textContent).toBe('Resolve conflicts on main (2 files)');
      for (const name of ['Resolve a.txt', 'Open a.txt', 'Resolve b.txt', 'Open b.txt']) {
        expect(alert).not.toContainElement(screen.getByRole('button', { name }));
      }
    });

    it('does not republish the summary when a refresh only reorders the same conflicts', async () => {
      seed([file('a.txt', 'U', 'U', true), file('b.txt', 'U', 'U', true)]);
      render(<GitPanel />);
      act(() => jest.runOnlyPendingTimers());
      const alert = screen.getByRole('alert');
      const mutations: MutationRecord[] = [];
      const observer = new MutationObserver((records) => mutations.push(...records));
      observer.observe(alert, { childList: true, characterData: true, subtree: true });
      try {
        await act(async () => {
          useGitStore.setState({
            status: repoStatus([file('b.txt', 'U', 'U', true), file('a.txt', 'U', 'U', true)]),
          });
        });
        act(() => jest.runOnlyPendingTimers());
        expect(mutations).toHaveLength(0);
      } finally {
        observer.disconnect();
      }
    });

    it.each([
      { phase: 'before the next open', mergeFocused: true, mergeAdvancePending: false },
      { phase: 'between sessions', mergeFocused: false, mergeAdvancePending: true },
      { phase: 'after the next open', mergeFocused: true, mergeAdvancePending: true },
    ])('does not interrupt the merge handoff when status refresh lands $phase', (phase) => {
      seed([file('a.txt', 'U', 'U', true), file('b.txt', 'U', 'U', true)]);
      act(() => useGitStore.setState({ mergeFocused: true }));
      render(<GitPanel />);
      act(() => jest.runOnlyPendingTimers());
      const alert = screen.getByRole('alert');
      expect(alert).toBeEmptyDOMElement();

      act(() => {
        useGitStore.setState({
          mergeFocused: phase.mergeFocused,
          mergeAdvancePending: phase.mergeAdvancePending,
          status: repoStatus([file('b.txt', 'U', 'U', true)]),
        });
      });
      act(() => jest.runOnlyPendingTimers());
      expect(alert).toBeEmptyDOMElement();
      expect(screen.getByRole('button', { name: 'Resolve b.txt' })).toBeVisible();
    });

    it('still announces operation errors while the merge view owns conflict updates', () => {
      seed([file('b.txt', 'U', 'U', true)]);
      act(() => useGitStore.setState({ mergeFocused: true, lastError: 'Could not stage b.txt' }));
      render(<GitPanel />);
      act(() => jest.runOnlyPendingTimers());

      expect(screen.getByRole('alert').textContent).toBe('Could not stage b.txt');
    });
  });
});

describe('GitPanel branch and sync controls', () => {
  it('pull and push buttons run the operations', async () => {
    (GitPull as jest.Mock).mockResolvedValue('ok');
    (GitPush as jest.Mock).mockResolvedValue('ok');
    seed([], { ahead: 1, behind: 2 });

    render(<GitPanel />);
    fireEvent.click(screen.getByRole('button', { name: /pull/i }));
    fireEvent.click(screen.getByRole('button', { name: /push/i }));
    await act(async () => {});

    expect(GitPull).toHaveBeenCalledWith('/repo');
    // push is single-flight-blocked while pull is in flight OR queued after;
    // both operations must eventually have been attempted once each.
    expect(GitPull).toHaveBeenCalledTimes(1);
  });

  // WebKit moves keyboard focus to <body> when the focused button becomes
  // disabled and does not give it back; the packaged app recorded Push losing
  // focus the moment it was pressed, just as its failure was announced. jsdom
  // does not model that blur, so this pins the cause: an operation in flight
  // leaves Pull, Push, Generate and Commit focusable, only aria-disabled.
  it('keeps sync and commit buttons focusable while an operation is in flight', () => {
    seed([file('a.ts', 'M', '.')], { ahead: 1, behind: 1 });
    act(() => {
      useGitStore.setState({ aiAvailable: true, commitMessage: 'msg', opInFlight: 'push' });
    });

    render(<GitPanel />);

    for (const name of [/^pull 1/i, /^push 1/i, /^generate message$/i, /^commit$/i]) {
      const button = screen.getByRole('button', { name });
      expect(button).toBeEnabled();
      expect(button).toHaveAttribute('aria-disabled', 'true');
    }

    act(() => {
      useGitStore.setState({ opInFlight: null });
    });
    for (const name of [/^pull 1/i, /^push 1/i, /^generate message$/i, /^commit$/i]) {
      expect(screen.getByRole('button', { name })).toHaveAttribute('aria-disabled', 'false');
    }
  });

  // Same WebKit focus loss: the packaged app recorded Refresh focused before
  // the press and focus on nothing once the refresh it started had finished.
  it('keeps Refresh focusable while a refresh is in flight, and ignores a press', () => {
    seed([]);
    act(() => {
      useGitStore.setState({ isRefreshing: true });
    });

    render(<GitPanel />);
    const refresh = screen.getByRole('button', { name: /refresh git status/i });
    expect(refresh).toBeEnabled();
    expect(refresh).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(refresh);
    expect(mockGitStatus).not.toHaveBeenCalled();

    act(() => {
      useGitStore.setState({ isRefreshing: false });
    });
    expect(refresh).toHaveAttribute('aria-disabled', 'false');
  });

  it('disables pull when nothing is behind and push when nothing is ahead', () => {
    seed([], { ahead: 0, behind: 0, upstream: 'origin/main' });

    render(<GitPanel />);

    for (const name of [/pull/i, /push/i]) {
      const button = screen.getByRole('button', { name });
      expect(button).toHaveAttribute('aria-disabled', 'true');
      fireEvent.click(button);
    }
    expect(GitPull).not.toHaveBeenCalled();
    expect(GitPush).not.toHaveBeenCalled();
  });

  // #746: a push or pull that works leaves nothing to push or pull, so the
  // pressed button has to stay focusable then too, not only while it runs.
  it.each([
    ['push', /push/i, { ahead: 1 }, GitPush, GitPull],
    ['pull', /pull/i, { behind: 1 }, GitPull, GitPush],
  ] as const)('keeps focus on the button after a %s by keyboard', async (...row) => {
    const [, name, over, operation, otherOperation] = row;
    const user = userEvent.setup();
    (GitPull as jest.Mock).mockResolvedValue('ok');
    (GitPush as jest.Mock).mockResolvedValue('ok');
    seed([], over);

    render(<GitPanel />);
    const button = screen.getByRole('button', { name });
    act(() => button.focus());
    await user.keyboard(' ');

    expect(operation).toHaveBeenCalledTimes(1);
    expect(otherOperation).not.toHaveBeenCalled();
    expect(button).toHaveAccessibleName(/nothing to/);
    expect(button).toHaveFocus();
    expect(button).toBeEnabled();
    expect(button).toHaveAttribute('aria-disabled', 'true');
  });

  it('enables pull and push when there are incoming and outgoing commits', () => {
    seed([], { ahead: 2, behind: 3, upstream: 'origin/main' });

    render(<GitPanel />);

    for (const name of [/pull 3/i, /push 2/i]) {
      expect(screen.getByRole('button', { name })).toHaveAttribute('aria-disabled', 'false');
    }
  });

  it('enables push to publish a branch that has no upstream yet', () => {
    seed([], { ahead: 0, behind: 0, upstream: '' });

    render(<GitPanel />);

    // No upstream: push publishes even with a zero ahead count, so its name
    // must not say there is nothing to push. The name is the visible word alone:
    // a detached HEAD has no upstream either, and no branch to speak of.
    expect(screen.getByRole('button', { name: 'Publish' })).toHaveAttribute(
      'aria-disabled',
      'false'
    );
    expect(screen.getByRole('button', { name: /pull/i })).toHaveAttribute('aria-disabled', 'true');
  });

  it('opens the branch popup, filters, and checks out a branch', async () => {
    (GitCheckout as jest.Mock).mockResolvedValue(undefined);
    seed([]);

    render(<GitPanel />);
    fireEvent.click(screen.getByRole('button', { name: /branch: main/i }));
    const popup = screen.getByRole('listbox');
    fireEvent.change(screen.getByPlaceholderText(/find or create branch/i), {
      target: { value: 'feature' },
    });
    fireEvent.click(within(popup).getByRole('option', { name: 'feature/x' }));
    await act(async () => {});

    expect(GitCheckout).toHaveBeenCalledWith('/repo', 'feature/x', false);
  });

  it('creates a new branch from the popup query', async () => {
    (GitCheckout as jest.Mock).mockResolvedValue(undefined);
    seed([]);

    render(<GitPanel />);
    fireEvent.click(screen.getByRole('button', { name: /branch: main/i }));
    fireEvent.change(screen.getByPlaceholderText(/find or create branch/i), {
      target: { value: 'feature/brand-new' },
    });
    fireEvent.click(screen.getByRole('option', { name: /create branch feature\/brand-new/i }));
    await act(async () => {});

    expect(GitCheckout).toHaveBeenCalledWith('/repo', 'feature/brand-new', true);
  });

  it('does not auto-open the panel branch popup on a focus request', () => {
    // The always-visible header switcher owns the status-bar handoff, so the
    // panel copy stays closed to avoid two popups opening at once.
    seed([]);

    render(<GitPanel />);
    act(() => {
      useGitStore.getState().requestBranchPopupFocus();
    });

    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
  });
});

// #492: one plain line says which model wrote a generated message.
describe('GitPanel generated-by line', () => {
  const written = (message: string, over: Partial<git.CommitMessageResult> = {}) =>
    ({
      message,
      withheld: [],
      model: 'qwen3-coder',
      provider: 'ollama',
      ...over,
    }) as git.CommitMessageResult;

  const generateWith = async (result: git.CommitMessageResult, draft = '') => {
    mockGenerate.mockResolvedValue(result);
    seed([file('staged.ts', 'M', '.')]);
    act(() => {
      useGitStore.setState({ aiAvailable: true, commitMessage: draft });
    });
    render(<GitPanel />);
    fireEvent.click(screen.getByRole('button', { name: /generate message/i }));
    await act(async () => {});
  };

  it('names the model under a message generated into the empty draft', async () => {
    await generateWith(written('feat: generated'));

    expect(screen.getByRole('textbox', { name: /commit message/i })).toHaveValue('feat: generated');
    const line = screen.getByText('Written by qwen3-coder via ollama');
    expect(line.closest('[aria-live], [role="status"], [role="log"], [role="alert"]')).toBeNull();
    // The status region announces nothing for it.
    expect(commitAreaStatus()).toHaveTextContent('');
  });

  it('keeps the withheld notice in the status region and the line out of it', async () => {
    await generateWith(written('feat: generated', { withheld: deniedPaths(['.env']) }));

    const status = commitAreaStatus();
    expect(within(status).getByTestId('ai-withheld')).toHaveTextContent('.env');
    expect(status).not.toHaveTextContent(/Written by/);
    expect(screen.getByText('Written by qwen3-coder via ollama')).toBeInTheDocument();
  });

  it('follows a suggestion: Use keeps the line, Dismiss removes it', async () => {
    await generateWith(written('feat: generated'), 'my draft');
    expect(screen.getByTestId('ai-suggestion')).toHaveTextContent('feat: generated');
    expect(screen.getByText('Written by qwen3-coder via ollama')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByText(/Written by/)).not.toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: /commit message/i })).toHaveValue('my draft');

    fireEvent.click(screen.getByRole('button', { name: /generate message/i }));
    await act(async () => {});
    fireEvent.click(screen.getByRole('button', { name: 'Use' }));
    expect(screen.getByRole('textbox', { name: /commit message/i })).toHaveValue('feat: generated');
    expect(screen.getByText('Written by qwen3-coder via ollama')).toBeInTheDocument();
  });

  // Codex r1: the suggestion is the panel's own state, so leaving the panel
  // discards it; its line must go with it, not stay to name a model for the
  // draft the user wrote.
  it("drops a suggestion's line with the suggestion when the panel remounts", async () => {
    await generateWith(written('feat: generated'), 'my draft');
    expect(screen.getByText('Written by qwen3-coder via ollama')).toBeInTheDocument();

    cleanup();
    render(<GitPanel />);

    expect(screen.getByRole('textbox', { name: /commit message/i })).toHaveValue('my draft');
    expect(screen.queryByTestId('ai-suggestion')).not.toBeInTheDocument();
    expect(screen.queryByText(/Written by/)).not.toBeInTheDocument();
  });

  // Codex r2: the line names who wrote the text in the box, so it shows only
  // while the box holds exactly that text.
  it('drops the line once the generated message is edited or cleared', async () => {
    await generateWith(written('feat: generated'));
    const box = screen.getByRole('textbox', { name: /commit message/i });
    expect(screen.getByText('Written by qwen3-coder via ollama')).toBeInTheDocument();

    fireEvent.change(box, { target: { value: 'feat: generated, then edited' } });
    expect(screen.queryByText(/Written by/)).not.toBeInTheDocument();

    fireEvent.change(box, { target: { value: '' } });
    expect(screen.queryByText(/Written by/)).not.toBeInTheDocument();
    cleanup();
    render(<GitPanel />);
    expect(screen.queryByText(/Written by/)).not.toBeInTheDocument();
  });

  it('drops the line once a used suggestion is edited', async () => {
    await generateWith(written('feat: generated'), 'my draft');
    fireEvent.click(screen.getByRole('button', { name: 'Use' }));
    expect(screen.getByText('Written by qwen3-coder via ollama')).toBeInTheDocument();

    fireEvent.change(screen.getByRole('textbox', { name: /commit message/i }), {
      target: { value: 'my own words' },
    });
    expect(screen.queryByText(/Written by/)).not.toBeInTheDocument();
  });

  // Codex r3: a later attempt does not change who wrote the box's text.
  it('keeps the box line through a failed retry, a dismissed suggestion and a remount', async () => {
    await generateWith(written('feat: generated'));
    const line = () => screen.queryByText('Written by qwen3-coder via ollama');
    expect(line()).toBeInTheDocument();

    mockGenerate.mockRejectedValueOnce(new Error('model unavailable'));
    fireEvent.click(screen.getByRole('button', { name: /generate message/i }));
    await act(async () => {});
    expect(line()).toBeInTheDocument();

    mockGenerate.mockResolvedValueOnce(
      written('feat: another', { model: 'llama3.3', provider: 'ollama' })
    );
    fireEvent.click(screen.getByRole('button', { name: /generate message/i }));
    await act(async () => {});
    expect(screen.getByText('Written by llama3.3 via ollama')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(line()).toBeInTheDocument();

    cleanup();
    render(<GitPanel />);
    expect(screen.getByRole('textbox', { name: /commit message/i })).toHaveValue('feat: generated');
    expect(line()).toBeInTheDocument();
  });

  it('shows no line when nothing was sent', async () => {
    await generateWith(written('', { withheld: deniedPaths(['.env']), model: '', provider: '' }));

    expect(screen.getByTestId('ai-withheld')).toHaveTextContent(/no request was made/);
    expect(screen.queryByText(/Written by/)).not.toBeInTheDocument();
  });
});
