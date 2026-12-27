// The leave protocol: a folder switch or quit asks before it discards a touched
// merge session, and the answer only covers the session as it was when asked.

jest.mock('../wails/bindings', () => ({
  git: jest.requireActual('../wails/bindings').git,
  GitStatus: jest.fn(),
  GitConflictState: jest.fn(),
}));

import { git } from '../wails/bindings';
import { WindowRaise } from '../wails/runtime';
import { confirmMergeLeave, useGitStore, type MergeSession } from './gitStore';
import { useIDEStore } from './ideStore';

let nextRevision = 1;

function installSession(): MergeSession {
  const session: MergeSession = {
    kind: 'text',
    path: 'a.ts',
    absPath: '/w/a.ts',
    repoRoot: '/w',
    labels: new git.MergeHeads(),
    stages: new git.ConflictStages({ path: 'a.ts' }),
    fileQueue: ['a.ts'],
    epoch: useGitStore.getState().epoch,
    fileWriteRevision: 0,
    sourceVersion: 'initial',
    requestRevision: nextRevision++,
    reloadPending: false,
    readOnly: false,
    content: '<<<<<<< HEAD\nleft\n=======\nright\n>>>>>>> incoming\n',
    encoding: 'utf-8',
    lineEndings: 'lf',
    regions: [new git.ConflictRegion({ index: 0, startLine: 1, endLine: 5 })],
    dirty: false,
    decisions: {},
    closeRequested: false,
  };
  useGitStore.setState({ mergeSession: session });
  return session;
}

const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

beforeEach(() => {
  jest.mocked(WindowRaise).mockClear();
  useGitStore.getState().resetForWorkspace('/w');
  useIDEStore.setState({ toast: null });
});

describe('confirmMergeLeave', () => {
  it('answers at once, without a prompt, for an untouched session', () => {
    installSession();
    const decision = confirmMergeLeave('switch');
    expect(decision).toBeInstanceOf(Function);
    expect((decision as () => boolean)()).toBe(true);
    expect(useGitStore.getState().mergeSession?.closeRequested).toBe(false);
    expect(useIDEStore.getState().toast).toBeNull();
  });

  it('names the change that stopped a leave it had approved', () => {
    installSession();
    const edited = confirmMergeLeave('quit') as () => boolean;
    useGitStore.getState().markMergeDirty();
    expect(edited()).toBe(false);
    expect(useIDEStore.getState().toast?.message).toBe(
      'Firn did not quit because the merge changed. Try again.'
    );

    // No merge at all: a folder switch that overtakes the quit is the cause.
    useGitStore.getState().closeMergeResolution();
    const overtaken = confirmMergeLeave('quit') as () => boolean;
    useGitStore.getState().resetForWorkspace('/other');
    expect(overtaken()).toBe(false);
    expect(useIDEStore.getState().toast?.message).toBe(
      'Firn did not quit because the folder changed. Try again.'
    );
  });

  it('waits for the prompt on a touched session and refuses on Keep working', async () => {
    const session = installSession();
    useGitStore.getState().recordDecision(0, 'C');
    const decision = confirmMergeLeave('quit');
    expect(useGitStore.getState().mergeSession).toMatchObject({
      closeRequested: true,
      leave: { intent: 'quit' },
    });
    useGitStore.getState().cancelMergeClose(session.requestRevision);
    await expect(decision).resolves.toBe(false);
    expect(useGitStore.getState().mergeSession).toMatchObject({
      closeRequested: false,
      decisions: { 0: 'C' },
    });
  });

  it('keeps the session when Discard authorizes a leave', async () => {
    const session = installSession();
    useGitStore.getState().recordDecision(0, 'C');
    const decision = confirmMergeLeave('switch');
    useGitStore.getState().confirmMergeClose(session.requestRevision);
    const mayLeave = await decision;
    expect(mayLeave && mayLeave()).toBe(true);
    // The caller performs the leave; a failed one must find the work intact.
    expect(useGitStore.getState().mergeSession).toMatchObject({ decisions: { 0: 'C' } });
  });

  // A question in a minimised or covered window is never answered, and the
  // backend then quits over it. A switch is asked for inside the window.
  it('brings the window forward with a quit question only', () => {
    installSession();
    void confirmMergeLeave('quit');
    expect(WindowRaise).not.toHaveBeenCalled();

    useGitStore.getState().recordDecision(0, 'C');
    void confirmMergeLeave('switch');
    expect(useGitStore.getState().mergeSession?.leave?.intent).toBe('switch');
    expect(WindowRaise).not.toHaveBeenCalled();

    useGitStore.getState().cancelMergeClose();
    void confirmMergeLeave('quit');
    expect(useGitStore.getState().mergeSession?.leave?.intent).toBe('quit');
    expect(WindowRaise).toHaveBeenCalledTimes(1);
  });

  it('brings the window forward for a whole-file side choice as well', () => {
    const {
      content: _content,
      regions: _regions,
      decisions: _decisions,
      ...base
    } = installSession() as Extract<MergeSession, { kind: 'text' }>;
    void _content;
    void _regions;
    void _decisions;
    useGitStore.setState({
      mergeSession: { ...base, kind: 'sides' } as unknown as MergeSession,
    });
    useGitStore.getState().selectMergeSide('theirs');

    void confirmMergeLeave('quit');
    expect(useGitStore.getState().mergeSession).toMatchObject({
      closeRequested: true,
      selectedSide: 'theirs',
    });
    expect(WindowRaise).toHaveBeenCalledTimes(1);
  });

  it('marks the open prompt when another exit is tried over it, until it is answered', () => {
    const session = installSession();
    useGitStore.getState().recordDecision(0, 'C');
    useGitStore.getState().requestMergeClose();
    expect(useGitStore.getState().mergeSession?.closeReminder).toBeFalsy();

    expect(confirmMergeLeave('quit')).toBe(false);
    expect(useGitStore.getState().mergeSession).toMatchObject({
      closeRequested: true,
      closeReminder: true,
    });
    // The page behind the modal is inert: a toast there reaches nobody.
    expect(useIDEStore.getState().toast).toBeNull();

    useGitStore.getState().cancelMergeClose(session.requestRevision);
    useGitStore.getState().requestMergeClose();
    expect(useGitStore.getState().mergeSession).toMatchObject({ closeRequested: true });
    expect(useGitStore.getState().mergeSession?.closeReminder).toBeFalsy();
  });

  it('ignores an answer meant for an earlier session', async () => {
    const stale = installSession().requestRevision;
    const session = installSession();
    useGitStore.getState().recordDecision(0, 'C');
    const decision = confirmMergeLeave('switch');
    useGitStore.getState().confirmMergeClose(stale);
    useGitStore.getState().cancelMergeClose(stale);
    expect(useGitStore.getState().mergeSession?.closeRequested).toBe(true);
    useGitStore.getState().cancelMergeClose(session.requestRevision);
    await expect(decision).resolves.toBe(false);
  });
});

// A seeded random walk over everything a user or a watcher can do around the
// prompt. The model counts the user's edits and who owns the open prompt; the
// store must never let a leave run over an edit the user was not asked about,
// drop a touched session without consent, or strand a waiting leave.
describe('random sequences around the discard prompt', () => {
  function rng(seed: number) {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  interface Leave {
    state: 'pending' | 'approved' | 'refused' | 'used';
    prompted: boolean;
    mayLeave?: () => boolean;
    consentEdits?: number;
    revision?: number;
  }

  it('holds for 200 seeded walks of 50 steps', async () => {
    const failures: string[] = [];
    let leavesRun = 0;

    for (let seed = 1; seed <= 200 && failures.length === 0; seed++) {
      const random = rng(seed);
      useGitStore.getState().resetForWorkspace('/w');
      installSession();
      let edits = 0;
      let owner: 'tab' | Leave | null = null;
      const leaves: Leave[] = [];
      const walk: string[] = [];
      const fail = (message: string) =>
        failures.push(`seed ${seed}: ${message} after ${walk.slice(-10).join(' > ')}`);

      for (let step = 0; step < 50 && failures.length === 0; step++) {
        const store = useGitStore.getState();
        const before = store.mergeSession;
        const pick = Math.floor(random() * 10);
        let action = 'reopen';
        let consented = false;

        if (pick <= 1) {
          action = pick === 0 ? 'edit' : 'decide';
          if (before) {
            if (pick === 0) store.markMergeDirty();
            else store.recordDecision(0, 'C');
            edits++;
          }
        } else if (pick === 2) {
          action = 'tab close';
          if (before?.dirty && !before.closeRequested) owner = 'tab';
          if (before && !before.dirty) consented = true; // nothing to lose
          store.requestMergeClose();
        } else if (pick === 3 || pick === 4) {
          action = pick === 3 ? 'keep working' : 'discard';
          if (before?.closeRequested) {
            if (pick === 3) {
              store.cancelMergeClose(before.requestRevision);
            } else {
              if (owner === 'tab') consented = true;
              store.confirmMergeClose(before.requestRevision);
            }
            await flush();
            if (owner && owner !== 'tab' && owner.state === 'pending') {
              fail(`"${action}" left the leave waiting`);
            }
            owner = null;
          }
        } else if (pick === 5 || pick === 6) {
          action = pick === 5 ? 'switch' : 'quit';
          // Consent covers the session as it was when the question was asked,
          // not as it is when the answer arrives.
          const leave: Leave = {
            state: 'pending',
            prompted: false,
            revision: before?.requestRevision,
            consentEdits: edits,
          };
          const decision = confirmMergeLeave(pick === 5 ? 'switch' : 'quit');
          if (decision instanceof Promise) {
            if (owner) fail('a second prompt opened over the first');
            leave.prompted = true;
            owner = leave;
            void decision.then((mayLeave) => {
              leave.state = mayLeave ? 'approved' : 'refused';
              if (mayLeave) leave.mayLeave = mayLeave;
            });
          } else if (decision === false) {
            leave.state = 'refused';
          } else {
            if (before?.dirty) fail('a touched session was approved with no prompt');
            leave.state = 'approved';
            leave.mayLeave = decision;
          }
          leaves.push(leave);
        } else if (pick === 7) {
          action = 'outside change';
          if (before) {
            useGitStore.setState({
              mergeSession: {
                ...before,
                external: {
                  kind: 'changed',
                  hidden: false,
                  scope: 'worktree',
                  observedVersion: `v${step}`,
                },
              },
            });
          }
        } else if (pick === 8) {
          action = 'leave';
          const ready = leaves.find((leave) => leave.state === 'approved');
          if (ready?.mayLeave) {
            const live = useGitStore.getState().mergeSession;
            ready.state = 'used';
            if (ready.mayLeave()) {
              leavesRun++;
              if (edits !== ready.consentEdits) fail('a leave ran over an edit made after consent');
              if (live?.requestRevision !== ready.revision) fail('a leave ran for another session');
              if (live?.dirty && !ready.prompted) fail('a touched session left with no prompt');
              consented = true;
              useGitStore.getState().resetForWorkspace('/w');
              installSession();
            }
          }
        } else if (!before) {
          installSession();
        }

        await flush();
        walk.push(action);
        const after = useGitStore.getState().mergeSession;
        const waiting = leaves.filter((leave) => leave.state === 'pending').length;
        const held = after?.closeRequested && after.leave ? 1 : 0;
        if (waiting !== held)
          fail(`${waiting} leave(s) waiting, ${held} prompt(s) held by a leave`);
        if (after?.closeRequested && !after.leave && owner !== 'tab') fail('a prompt nobody owns');
        if (!after?.closeRequested) owner = null;
        if (before?.dirty && after?.requestRevision !== before.requestRevision && !consented) {
          fail(`a touched session was dropped on "${action}" without consent`);
        }
      }
    }

    expect(failures).toEqual([]);
    // The walk has to reach the interesting state often enough to mean anything.
    expect(leavesRun).toBeGreaterThan(50);
  });
});
