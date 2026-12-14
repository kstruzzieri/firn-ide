import { act, renderHook } from '@testing-library/react';
import { useActionAnnouncements } from '../../../components/GolemConfig/useActionAnnouncements';

const APPLIED = 'Configuration applied.';
const OUTCOME = 'Test returned no tool call · Check again or choose another model';
const none: ReadonlySet<string> = new Set();
const mount = (first: { text: string }) =>
  renderHook(({ ordinary }) => useActionAnnouncements(ordinary, none), {
    initialProps: { ordinary: first },
  });
const wait = (ms: number) =>
  act(() => {
    jest.advanceTimersByTime(ms);
  });
// The queued message publishes after the focus gap, then holds its slot.
const readQueued = () => {
  wait(400);
  wait(1100);
  wait(400);
};

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

it('does not repeat a notice already announced after a queued outcome', () => {
  const { result } = mount({ text: APPLIED });
  wait(0);
  expect(result.current.liveAnnouncement).toBe(APPLIED);
  act(() => result.current.enqueue([{ text: OUTCOME }]));
  wait(400);
  expect(result.current.liveAnnouncement).toBe(OUTCOME);
  wait(1100);
  wait(400);
  expect(result.current.liveAnnouncement).toBe('');
});

it('announces a notice that arrives while a queued outcome is read', () => {
  const { result, rerender } = mount({ text: '' });
  act(() => result.current.enqueue([{ text: 'org/new can run Golem.' }]));
  rerender({ ordinary: { text: APPLIED } });
  readQueued();
  expect(result.current.liveAnnouncement).toBe(APPLIED);
});

it('announces a notice the queued outcome overtook before it was read', () => {
  const { result } = mount({ text: 'Could not confirm the check result.' });
  act(() => result.current.enqueue([{ text: 'Check stopped.' }]));
  readQueued();
  expect(result.current.liveAnnouncement).toBe('Could not confirm the check result.');
});
