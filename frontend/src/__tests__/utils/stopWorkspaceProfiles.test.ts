import { useIDEStore } from '../../stores/ideStore';
import { stopWorkspaceProfiles } from '../../utils/profileActions';
import { StopRunInstance, StopRunProfile } from '../../wails/bindings';

jest.mock('../../wails/bindings', () => ({
  StopRunInstance: jest.fn(() => Promise.resolve()),
  StopRunProfile: jest.fn(() => Promise.resolve()),
}));

function launch(profileId: string, runInstanceId: string, launchSeq: number) {
  useIDEStore.getState().handleRunStatus({
    profileId,
    runInstanceId,
    launchSeq,
    state: 'running',
    exitCode: 0,
    stepIdx: 0,
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  useIDEStore.setState({
    ...useIDEStore.getInitialState(),
    runProfiles: [
      { id: 'dev', workspaceId: 'web', name: 'Server', type: 'single', source: 'user' },
      { id: 'lint', workspaceId: 'web', name: 'Lint', type: 'single', source: 'detected' },
      {
        id: 'ci',
        workspaceId: 'web',
        name: 'CI',
        type: 'compound',
        source: 'user',
        steps: ['lint'],
      },
      { id: 'api', workspaceId: 'backend', name: 'Server', type: 'single', source: 'user' },
    ],
    hiddenProfileIds: ['lint'],
  });
});

test('stops every live instance including hidden profiles and cancels each pipeline once', () => {
  launch('dev', 'first', 1);
  launch('dev', 'second', 2);
  launch('lint', 'hidden', 3);
  launch('ci', 'aggregate', 4);
  launch('api', 'elsewhere', 5);

  stopWorkspaceProfiles('web');

  expect(jest.mocked(StopRunInstance).mock.calls).toEqual([['first'], ['second'], ['hidden']]);
  expect(jest.mocked(StopRunProfile).mock.calls).toEqual([['ci']]);
  expect(useIDEStore.getState().stoppingRunInstanceIds).toEqual(['first', 'second', 'hidden']);
  expect(useIDEStore.getState().stoppingProfileIds).toEqual(['ci']);
});

test('ignores retained terminal runs and does not stop an already-stopping run twice', () => {
  launch('dev', 'first', 1);
  launch('dev', 'second', 2);
  launch('ci', 'aggregate', 3);
  useIDEStore.getState().handleRunStatus({
    profileId: 'dev',
    runInstanceId: 'second',
    launchSeq: 2,
    state: 'success',
    exitCode: 0,
    stepIdx: 0,
  });

  stopWorkspaceProfiles('web');
  stopWorkspaceProfiles('web');

  expect(jest.mocked(StopRunInstance).mock.calls).toEqual([['first']]);
  expect(jest.mocked(StopRunProfile).mock.calls).toEqual([['ci']]);
});

test('does not dispatch stops while changing workspaces', () => {
  launch('dev', 'first', 1);
  launch('ci', 'aggregate', 2);
  useIDEStore.getState().pauseRunEvents();
  stopWorkspaceProfiles('web');
  expect(StopRunInstance).not.toHaveBeenCalled();
  expect(StopRunProfile).not.toHaveBeenCalled();
});

test('targets each instance by its launch workspace when a profile moves before status arrives', () => {
  const store = useIDEStore.getState();
  store.setRunProfilesSnapshot(
    [{ id: 'dev', workspaceId: 'backend', name: 'Renamed', type: 'single', source: 'user' }],
    {},
    undefined,
    undefined,
    []
  );
  store.handleRunStatus({
    profileId: 'dev',
    runInstanceId: 'first',
    launchSeq: 1,
    state: 'running',
    exitCode: 0,
    stepIdx: 0,
    owner: { workspaceId: 'web', name: 'Server', type: 'single' },
  });
  launch('dev', 'second', 2);
  store.setRunProfilesSnapshot([], {}, undefined, undefined, []);

  stopWorkspaceProfiles('web');
  expect(jest.mocked(StopRunInstance).mock.calls).toEqual([['first']]);
  stopWorkspaceProfiles('backend');
  expect(jest.mocked(StopRunInstance).mock.calls).toEqual([['first'], ['second']]);
});

test('stops an already removed pipeline by profile even after a compound snapshot', () => {
  const store = useIDEStore.getState();
  store.setRunProfilesSnapshot([], {}, undefined, undefined, []);
  store.handleRunStatus({
    profileId: 'ci',
    runInstanceId: 'aggregate',
    launchSeq: 1,
    state: 'running',
    exitCode: 0,
    stepIdx: 0,
    owner: { workspaceId: 'web', name: 'CI', type: 'compound' },
  });
  store.handleCompoundRun({
    compoundId: 'ci',
    runInstanceId: 'aggregate',
    name: 'CI',
    state: 'running',
    currentStep: 0,
    steps: [],
  });

  stopWorkspaceProfiles('web');
  expect(jest.mocked(StopRunProfile).mock.calls).toEqual([['ci']]);
  expect(StopRunInstance).not.toHaveBeenCalled();
});
