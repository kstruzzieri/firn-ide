import { useGitStore } from '../../stores/gitStore';
import { useIDEStore } from '../../stores/ideStore';
import type { GitFileChange } from '../../types/git';
import {
  beginEditorIntent,
  currentEditorTicket,
  filesRevealedSince,
  isEditorIntentCurrent,
} from '../../utils/editorIntent';
import {
  GitConflictState,
  GitFileAtRev,
  GitFileHunks,
  ReadFile,
  WriteFile,
} from '../../wails/bindings';
import { flushWorkingTreeEdit, queueWorkingTreeEdit } from '../../utils/fileWrites';
import { CancellablePromise } from '../../wails/runtime';

jest.mock('../../wails/bindings', () => ({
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
  GitConflictState: jest.fn(),
  GitWriteConflictResult: jest.fn(),
  GitStageConflictResult: jest.fn(),
  GitApplyConflictSide: jest.fn(),
  ReadFile: jest.fn(),
  WriteFile: jest.fn(),
}));

const mockFileAtRev = GitFileAtRev as jest.MockedFunction<typeof GitFileAtRev>;
const mockFileHunks = GitFileHunks as jest.MockedFunction<typeof GitFileHunks>;
const mockConflictState = GitConflictState as jest.MockedFunction<typeof GitConflictState>;
const mockReadFile = ReadFile as jest.MockedFunction<typeof ReadFile>;

const change: GitFileChange = { path: 'src/a.ts', index: ' ', worktree: 'M' };

const heads = {
  operation: 'merge',
  ours: { label: 'current', hash: 'abc', subject: '' },
  theirs: { label: 'incoming', hash: 'def', subject: '' },
};

beforeEach(() => {
  jest.clearAllMocks();
  useIDEStore.setState(useIDEStore.getInitialState());
  useGitStore.setState({
    ...useGitStore.getInitialState(),
    root: '/repo',
    status: { isRepo: true, repoRoot: '/repo', files: [] } as never,
  });
  mockFileAtRev.mockResolvedValue({ content: 'old', binary: false, truncated: false } as never);
  mockFileHunks.mockResolvedValue({ hunks: [] } as never);
  mockReadFile.mockResolvedValue({
    content: 'new',
    encoding: 'utf-8',
    lineEndings: 'LF',
    isBinary: false,
  } as never);
});

/** Files railed by preference: what a reveal has to undo. */
const railFiles = () => useIDEStore.getState().setFilesPanelCollapsed(true);
const filesCollapsed = () => useIDEStore.getState().isFilesPanelCollapsed;

describe('openDiff reveal (#271 §6.3)', () => {
  it('reveals Files on a focused open, and again for the same path', async () => {
    await useGitStore.getState().openDiff(change, 'unstaged');
    expect(useGitStore.getState().diffFocused).toBe(true);

    railFiles();
    await useGitStore.getState().openDiff(change, 'unstaged');
    expect(filesCollapsed()).toBe(false);
    expect(useIDEStore.getState().centerReveal).toBe('files');
  });

  it('asks the editor to reveal its tab on a focused open, not on a background refresh (#406)', async () => {
    const nonce = () => useIDEStore.getState().editorTabRevealNonce;
    const start = nonce();

    await useGitStore.getState().openDiff(change, 'unstaged');
    await useGitStore.getState().openDiff(change, 'unstaged');
    expect(nonce()).toBe(start + 2);

    await useGitStore.getState().openDiff(change, 'unstaged', { focus: false });
    expect(nonce()).toBe(start + 2);
  });

  it('leaves a railed Files column alone for a background refresh', async () => {
    railFiles();
    await useGitStore.getState().openDiff(change, 'unstaged', { focus: false });
    expect(useGitStore.getState().diffSession).not.toBeNull();
    expect(filesCollapsed()).toBe(true);
  });

  it('does not reveal when the read fails', async () => {
    railFiles();
    mockFileAtRev.mockRejectedValue(new Error('boom'));
    await useGitStore.getState().openDiff(change, 'unstaged');
    expect(useGitStore.getState().diffSession).toBeNull();
    expect(filesCollapsed()).toBe(true);
  });

  it('does not reveal when the workspace changed under the request', async () => {
    railFiles();
    mockFileAtRev.mockImplementation((async () => {
      useGitStore.setState({ epoch: useGitStore.getState().epoch + 1 });
      return { content: 'old', binary: false, truncated: false };
    }) as never);

    await useGitStore.getState().openDiff(change, 'unstaged');

    expect(useGitStore.getState().diffSession).toBeNull();
    expect(filesCollapsed()).toBe(true);
  });

  // #772: the user picked something else while the diff read its sides. A file
  // is in front: with nothing in front, the diff would be on screen, and is
  // dropped (see the Editor suite).
  it('a diff that loads after a newer intent stays in the background', async () => {
    useIDEStore.setState({
      openFiles: [{ id: '/repo/src/f.ts', name: 'f.ts', path: '/repo/src/f.ts' }] as never,
      activeFileId: '/repo/src/f.ts',
    });
    railFiles();
    let finishRead!: (value: unknown) => void;
    mockReadFile.mockReturnValueOnce(
      new CancellablePromise((resolve) => {
        finishRead = resolve;
      }) as never
    );

    const open = useGitStore.getState().openDiff(change, 'unstaged');
    beginEditorIntent();
    finishRead({ content: 'new', encoding: 'utf-8', lineEndings: 'LF', isBinary: false });
    await open;

    expect(useGitStore.getState().diffSession?.path).toBe('src/a.ts');
    expect(useGitStore.getState().diffFocused).toBe(false);
    expect(filesCollapsed()).toBe(true);
  });

  describe('an overtaken open while another diff is shown (#772)', () => {
    const shown = { path: 'src/y.ts', context: 'unstaged' } as never;
    const otherFile = { id: '/repo/src/f.ts', name: 'f.ts', path: '/repo/src/f.ts' } as never;

    /** Opens src/a.ts, then the user acts (picks a tab) before its read lands. */
    async function overtakenOpen() {
      let finishRead!: (value: unknown) => void;
      mockReadFile.mockReturnValueOnce(
        new CancellablePromise((resolve) => {
          finishRead = resolve;
        }) as never
      );
      const open = useGitStore.getState().openDiff(change, 'unstaged');
      beginEditorIntent();
      finishRead({ content: 'new', encoding: 'utf-8', lineEndings: 'LF', isBinary: false });
      await open;
    }

    it('keeps the focused diff in front', async () => {
      useGitStore.setState({ diffSession: shown, diffFocused: true });

      await overtakenOpen();

      expect(useGitStore.getState().diffSession).toBe(shown);
      expect(useGitStore.getState().diffFocused).toBe(true);
    });

    it('keeps the diff the editor shows when no file is open', async () => {
      useGitStore.setState({ diffSession: shown, diffFocused: false });

      await overtakenOpen();

      expect(useGitStore.getState().diffSession).toBe(shown);
    });

    it('still loads behind a file tab', async () => {
      useIDEStore.setState({ openFiles: [otherFile], activeFileId: '/repo/src/f.ts' });
      useGitStore.setState({ diffSession: shown, diffFocused: false });

      await overtakenOpen();

      expect(useGitStore.getState().diffSession?.path).toBe('src/a.ts');
      expect(useGitStore.getState().diffFocused).toBe(false);
    });

    it('lets a background refresh keep updating', async () => {
      // A dropped open must leave the in-flight count balanced, or every
      // later refresh would yield to a click that is long gone.
      useGitStore.setState({ diffSession: shown, diffFocused: true });
      await overtakenOpen();
      useGitStore.setState({
        status: { isRepo: true, repoRoot: '/repo', files: [change] } as never,
        diffSession: { path: 'src/a.ts', context: 'unstaged' } as never,
      });
      mockReadFile.mockResolvedValue({
        content: 'refreshed',
        encoding: 'utf-8',
        lineEndings: 'LF',
        isBinary: false,
      } as never);

      await useGitStore.getState().refreshOpenDiff();

      expect(useGitStore.getState().diffSession?.right.content).toBe('refreshed');
    });
  });

  // Typing in the diff's working-tree pane replaces the whole file with what the
  // pane holds, so a pane left on older text erases what was saved since.
  describe('a refresh that stepped aside for a click', () => {
    const abs = '/repo/src/a.ts';
    const save = (content: string) =>
      useIDEStore.setState({
        openFiles: [{ id: abs, name: 'a.ts', path: abs, content }] as never,
        activeFileId: abs,
      });
    const shownText = () => useGitStore.getState().diffSession?.right.content;

    /** The diff is open behind the file, which is then edited and saved. */
    async function openThenSave() {
      save('abc\n');
      await useGitStore.getState().openDiff(change, 'unstaged');
      useGitStore.getState().setEditorFocus('file');
      save('important new line\nabc\n');
    }

    /** Clicks row, and picks the diff tab while git is still reading. */
    async function clickThenPickDiffTab(row: GitFileChange, finish: 'loads' | 'fails') {
      let settle!: () => void;
      mockFileAtRev.mockReturnValueOnce(
        new Promise((resolve, reject) => {
          settle = () =>
            finish === 'loads'
              ? resolve({ content: 'old', binary: false, truncated: false })
              : reject(new Error('git failed'));
        }) as never
      );
      const open = useGitStore.getState().openDiff(row, 'unstaged');
      beginEditorIntent();
      useGitStore.getState().setEditorFocus('diff');
      await useGitStore.getState().refreshOpenDiff();
      settle();
      await open;
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    it('runs once the dropped click is done', async () => {
      await openThenSave();
      await clickThenPickDiffTab(change, 'loads');
      expect(shownText()).toBe('important new line\nabc\n');
      expect(useGitStore.getState().diffFocused).toBe(true);
    });

    it('runs when the click was on another file', async () => {
      await openThenSave();
      await clickThenPickDiffTab({ ...change, path: 'src/b.ts' }, 'loads');
      expect(useGitStore.getState().diffSession?.path).toBe('src/a.ts');
      expect(shownText()).toBe('important new line\nabc\n');
    });

    it('runs when the click fails', async () => {
      await openThenSave();
      await clickThenPickDiffTab(change, 'fails');
      expect(shownText()).toBe('important new line\nabc\n');
    });

    it('reads an edit made in the diff that is not on disk yet', async () => {
      (WriteFile as jest.Mock).mockResolvedValue(undefined);
      await useGitStore.getState().openDiff(change, 'unstaged');
      queueWorkingTreeEdit({
        absPath: abs,
        displayPath: 'src/a.ts',
        content: 'typed',
        encoding: 'utf-8',
        lineEndings: 'LF',
      });
      await clickThenPickDiffTab({ ...change, path: 'src/b.ts' }, 'loads');
      expect(shownText()).toBe('typed');
      await flushWorkingTreeEdit(abs);
    });

    it('runs again when a second click cut it off', async () => {
      await openThenSave();
      useGitStore.getState().setEditorFocus('diff');
      const reads: Array<() => void> = [];
      const slowRead = () =>
        mockFileAtRev.mockReturnValueOnce(
          new Promise((resolve) => {
            reads.push(() => resolve({ content: 'old', binary: false, truncated: false }));
          }) as never
        );
      slowRead();
      const refresh = useGitStore.getState().refreshOpenDiff();
      slowRead();
      const click = useGitStore.getState().openDiff({ ...change, path: 'src/c.ts' }, 'unstaged');
      // The diff stays in view, so picking its tab again asks for no refresh.
      beginEditorIntent();
      reads.forEach((finish) => finish());
      await Promise.all([refresh, click]);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(useGitStore.getState().diffSession?.path).toBe('src/a.ts');
      expect(shownText()).toBe('important new line\nabc\n');
    });

    it('does not read again when no refresh stepped aside', async () => {
      await useGitStore.getState().openDiff(change, 'unstaged');
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(mockFileAtRev).toHaveBeenCalledTimes(1);
    });
  });

  it('a user reveal during a restore shows Files', async () => {
    railFiles();
    const restoreTicket = currentEditorTicket();
    useIDEStore.getState().setRestoringWorkspace(true);

    await useGitStore.getState().openDiff(change, 'unstaged');

    expect(filesCollapsed()).toBe(false);
    // The restore checks this to put the user's reveal back over the saved layout.
    expect(filesRevealedSince(restoreTicket)).toBe(true);
  });
});

describe('openMergeResolution reveal (#271 §6.3)', () => {
  const sidesState = { stages: { ours: 'a', theirs: 'b' }, heads, sourceVersion: 'v1' };
  const textState = {
    ...sidesState,
    snapshot: {
      content: '<<<<<<< current\nleft\n=======\nright\n>>>>>>> incoming\n',
      encoding: 'utf-8',
      lineEndings: 'lf',
      regions: [{ index: 0, startLine: 1, endLine: 5, ours: ['left'], theirs: ['right'] }],
    },
  };

  it('reveals Files for a sides session', async () => {
    railFiles();
    mockConflictState.mockResolvedValue(sidesState as never);

    expect(await useGitStore.getState().openMergeResolution('clash.go', ['clash.go'])).toBe(true);
    expect(useGitStore.getState().mergeSession?.kind).toBe('sides');
    expect(filesCollapsed()).toBe(false);
  });

  it('reveals Files for a text session, and again when the same file is refocused', async () => {
    mockConflictState.mockResolvedValue(textState as never);
    expect(await useGitStore.getState().openMergeResolution('clash.go', ['clash.go'])).toBe(true);
    expect(useGitStore.getState().mergeSession?.kind).toBe('text');

    railFiles();
    expect(await useGitStore.getState().openMergeResolution('clash.go', ['clash.go'])).toBe(true);
    expect(filesCollapsed()).toBe(false);
    expect(useIDEStore.getState().centerReveal).toBe('files');
  });

  it('does not reveal when the file is not conflicted or the read fails', async () => {
    railFiles();
    mockConflictState.mockResolvedValue({ stages: {}, heads, sourceVersion: 'v1' } as never);
    expect(await useGitStore.getState().openMergeResolution('clean.go', ['clean.go'])).toBe(false);
    expect(filesCollapsed()).toBe(true);

    mockConflictState.mockRejectedValue(new Error('boom'));
    expect(await useGitStore.getState().openMergeResolution('clash.go', ['clash.go'])).toBe(false);
    expect(filesCollapsed()).toBe(true);
  });

  // #772: the user picked something else while the conflict state was read.
  it.each([
    ['sides', sidesState],
    ['text', textState],
  ])('a %s merge that loads after a newer intent stays in the background', async (kind, state) => {
    railFiles();
    let finishRead!: (value: unknown) => void;
    mockConflictState.mockReturnValueOnce(
      new CancellablePromise((resolve) => {
        finishRead = resolve;
      }) as never
    );

    const open = useGitStore.getState().openMergeResolution('clash.go', ['clash.go']);
    beginEditorIntent();
    finishRead(state);

    expect(await open).toBe(true);
    expect(useGitStore.getState().mergeSession?.kind).toBe(kind);
    expect(useGitStore.getState().mergeFocused).toBe(false);
    expect(filesCollapsed()).toBe(true);
  });
});

// #772: a refused open changes nothing on screen, so whatever the user did
// before it is still their newest action.
describe('opens refused for want of a repository', () => {
  beforeEach(() => {
    useGitStore.setState({ root: null, status: null });
  });

  it('a diff open takes no ticket', async () => {
    const earlier = beginEditorIntent();

    await useGitStore.getState().openDiff(change, 'unstaged');

    expect(isEditorIntentCurrent(earlier)).toBe(true);
  });

  it('a merge open takes no ticket', async () => {
    const earlier = beginEditorIntent();

    expect(await useGitStore.getState().openMergeResolution('clash.go', ['clash.go'])).toBe(false);

    expect(isEditorIntentCurrent(earlier)).toBe(true);
  });
});
