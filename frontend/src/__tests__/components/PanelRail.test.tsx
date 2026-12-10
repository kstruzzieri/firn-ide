import { act, fireEvent, render, screen } from '@testing-library/react';
import type { ComponentType, SVGProps } from 'react';
import { AlertTriangleIcon, LoaderIcon } from '../../components/icons';
import { GolemUndockedRail } from '../../components/layout/GolemUndockedRail';
import { PanelRail } from '../../components/layout/PanelRail';
import { __resetGolemStore, useGolemStore } from '../../stores/golemStore';
import { useIDEStore } from '../../stores/ideStore';
import * as platform from '../../utils/platform';
import type { PendingConsentTurn } from '../../types/golem';

// The undocked rail's two actions are bound calls; only its marks are under test here.
jest.mock('../../golem/windowRelay', () => ({
  dockGolem: () => Promise.resolve(),
  focusGolemWindow: () => Promise.resolve(),
  reportGolemWindowError: jest.fn(),
}));

beforeEach(() => {
  __resetGolemStore();
  useIDEStore.setState(useIDEStore.getInitialState());
});
afterEach(() => jest.restoreAllMocks());

it('renders a single button named for its panel and expands on click', () => {
  const onExpand = jest.fn();
  render(<PanelRail panel="files" onExpand={onExpand} />);
  const button = screen.getByRole('button', { name: 'Expand Files panel' });
  fireEvent.click(button);
  expect(onExpand).toHaveBeenCalledTimes(1);
  expect(button).toHaveAttribute('data-panel', 'files');
});

it('names the Golem attention state in the accessible label, never colour alone', () => {
  render(<PanelRail panel="golem" onExpand={jest.fn()} />);
  expect(screen.getByRole('button', { name: 'Expand Golem panel' })).not.toHaveAttribute(
    'data-attention'
  );

  act(() =>
    useGolemStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        c1: {
          identity: { repoEpoch: 1, workspaceId: 'project', conversationId: 'c1' },
          workspaceLabel: 'repo',
          available: true,
          needsConsent: false,
          warnings: [],
          initError: null,
          destination: null,
          rawEvents: [],
          transcript: [],
          runs: {},
          activeRunId: 'r1',
          draft: '',
          queuedTurns: [],
          pendingConsentTurn: null,
          lastFailedTurn: null,
          title: null,
          lastActivityAt: 0,
          folderLabel: '',
          repoKey: '',
        },
      },
    }))
  );
  const button = screen.getByRole('button', { name: 'Expand Golem panel — running' });
  expect(button).toHaveAttribute('data-attention', 'running');

  // Amber outranks the running state: a waiting consent challenge is the only
  // one that needs the user (spec §2.4).
  act(() =>
    useGolemStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        c1: {
          ...state.conversations.c1,
          // The rail reads the presence of a challenge, never its contents.
          pendingConsentTurn: {
            draft: { message: 'go', contextRefs: [] },
          } as unknown as PendingConsentTurn,
        },
      },
    }))
  );
  expect(
    screen.getByRole('button', { name: 'Expand Golem panel — approval needed' })
  ).toHaveAttribute('data-attention', 'approval');
});

it('reorders on the platform chord while collapsed, and ignores a plain arrow', () => {
  jest.spyOn(platform, 'isMac').mockReturnValue(true);
  render(<PanelRail panel="golem" onExpand={jest.fn()} />);
  const button = screen.getByRole('button', { name: 'Expand Golem panel' });
  expect(button).toHaveAttribute('data-side', 'right');

  fireEvent.keyDown(button, { key: 'ArrowLeft' });
  expect(useIDEStore.getState().centerOrder).toBe('files-first');

  fireEvent.keyDown(button, { key: 'ArrowLeft', metaKey: true, shiftKey: true });
  expect(useIDEStore.getState().centerOrder).toBe('golem-first');
  expect(button).toHaveAttribute('data-side', 'left');
});

/** Puts one conversation in the given attention state, as a live run does. */
function attend(attention: 'running' | 'approval') {
  act(() =>
    useGolemStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        c1: {
          identity: { repoEpoch: 1, workspaceId: 'project', conversationId: 'c1' },
          workspaceLabel: 'repo',
          available: true,
          needsConsent: false,
          warnings: [],
          initError: null,
          destination: null,
          rawEvents: [],
          transcript: [],
          runs: {},
          activeRunId: 'r1',
          draft: '',
          queuedTurns: [],
          pendingConsentTurn:
            attention === 'approval'
              ? ({ draft: { message: 'go', contextRefs: [] } } as unknown as PendingConsentTurn)
              : null,
          lastFailedTurn: null,
          title: null,
          lastActivityAt: 0,
          folderLabel: '',
          repoKey: '',
        },
      },
    }))
  );
}

/** What an icon draws, to tell one glyph from another. */
function drawing(Icon: ComponentType<SVGProps<SVGSVGElement>>): string {
  const { container } = render(<Icon />, { container: document.createElement('div') });
  return container.firstElementChild!.innerHTML;
}

// #697: a still glyph replaces the glowing dot. Each rail already says the
// state in words (the button's name, the group's note), so the glyph is hidden.
it.each([
  ['running', LoaderIcon, 'running'],
  ['approval', AlertTriangleIcon, 'approval needed'],
] as const)('marks %s attention with a hidden glyph on both rails', (attention, Icon, words) => {
  attend(attention);
  const { container } = render(
    <>
      <PanelRail panel="golem" onExpand={jest.fn()} />
      <GolemUndockedRail />
    </>
  );

  const marks = container.querySelectorAll('.attention');
  expect(marks).toHaveLength(2);
  for (const mark of marks) {
    expect(mark).toHaveAttribute('aria-hidden', 'true');
    expect(mark.innerHTML).toBe(drawing(Icon));
  }
  expect(container.querySelector('.dot')).toBeNull();
  expect(screen.getByRole('group', { name: 'Golem window' })).toHaveTextContent(words);
});

it('shows no attention mark while Golem is idle', () => {
  const { container } = render(
    <>
      <PanelRail panel="golem" onExpand={jest.fn()} />
      <GolemUndockedRail />
    </>
  );
  expect(container.querySelector('.attention')).toBeNull();
});
