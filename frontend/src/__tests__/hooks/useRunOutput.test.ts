const mockEventsOn = jest
  .fn<() => void, [string, (...args: unknown[]) => void]>()
  .mockImplementation(() => jest.fn());

jest.mock('../../wails/runtime', () => ({
  EventsOn: mockEventsOn,
}));

jest.mock('../../wails/bindings', () => ({}));

import { renderHook } from '@testing-library/react';
import { useRunOutputListener } from '../../hooks/useRunOutput';
import { useIDEStore } from '../../stores/ideStore';

beforeEach(() => {
  jest.clearAllMocks();
  useIDEStore.setState({
    runOutputs: {},
    runInstanceIdsByProfile: {},
    latestRunInstanceIdByProfile: {},
    activeRunOutputId: null,
    runOutputViewMode: 'merged',
    runOutputAutoScroll: true,
  });
});

describe('useRunOutputListener', () => {
  it('starts no timer while idle or when output arrives', () => {
    jest.useFakeTimers();
    try {
      renderHook(() => useRunOutputListener());
      expect(jest.getTimerCount()).toBe(0);

      const outputCallback = mockEventsOn.mock.calls.find(([event]) => event === 'run:output')?.[1];
      expect(outputCallback).toBeDefined();
      outputCallback!({
        runInstanceId: 'r1',
        profileId: 'p1',
        stepIdx: 0,
        stream: 'stdout',
        data: 'line\n',
        timestamp: 1,
      });

      expect(useIDEStore.getState().runOutputs.r1.entries).toHaveLength(1);
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  it('should subscribe to run:output and run:status events', () => {
    renderHook(() => useRunOutputListener());

    expect(mockEventsOn).toHaveBeenCalledWith('run:output', expect.any(Function));
    expect(mockEventsOn).toHaveBeenCalledWith('run:status', expect.any(Function));
  });

  it('should clean up event listeners on unmount', () => {
    const cleanupOutput = jest.fn();
    const cleanupStatus = jest.fn();
    mockEventsOn.mockReturnValueOnce(cleanupOutput).mockReturnValueOnce(cleanupStatus);

    const { unmount } = renderHook(() => useRunOutputListener());
    unmount();

    expect(cleanupOutput).toHaveBeenCalled();
    expect(cleanupStatus).toHaveBeenCalled();
  });

  it('should auto-select first running profile', () => {
    renderHook(() => useRunOutputListener());

    const statusCallback = mockEventsOn.mock.calls.find(([event]) => event === 'run:status')?.[1];

    expect(statusCallback).toBeDefined();
    statusCallback!({
      runInstanceId: 'r1',
      profileId: 'test-1',
      stepIdx: 0,
      state: 'running',
      exitCode: 0,
    });

    expect(useIDEStore.getState().activeRunOutputId).toBe('r1');
  });

  it('should subscribe to run:compound and route to handleCompoundRun', () => {
    const handleCompoundRun = jest.fn();
    useIDEStore.setState({ handleCompoundRun });

    renderHook(() => useRunOutputListener());

    expect(mockEventsOn).toHaveBeenCalledWith('run:compound', expect.any(Function));

    const compoundCallback = mockEventsOn.mock.calls.find(
      ([event]) => event === 'run:compound'
    )?.[1];
    expect(compoundCallback).toBeDefined();

    const event = {
      runInstanceId: 'agg-r1',
      compoundId: 'ci',
      name: 'CI',
      state: 'running',
      currentStep: 0,
      steps: [],
    };
    compoundCallback!(event);

    expect(handleCompoundRun).toHaveBeenCalledWith(event);
  });
});
