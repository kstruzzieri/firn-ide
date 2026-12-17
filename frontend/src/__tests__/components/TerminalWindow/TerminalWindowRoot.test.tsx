/**
 * The undocked terminal window's page (#606). The modules of the IDE are
 * replaced with ones that throw, so this file also holds the window to loading
 * none of them.
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { EventsOn } from '../../../wails/runtime';
import { isMac } from '../../../utils/platform';

const FORBIDDEN = [
  '../../../App',
  '../../../stores/ideStore',
  '../../../stores/gitStore',
  '../../../stores/golemStore',
  '../../../stores/lspStore',
  '../../../hooks/useKeyboardShortcuts',
  '../../../hooks/useWorkspacePersistence',
  '../../../terminalWindow/mainHost',
  '../../../terminalWindow/mainPage',
  '../../../utils/commands',
] as const;
for (const path of FORBIDDEN) {
  jest.mock(path, () => {
    throw new Error(`the terminal window must not reach ${path}`);
  });
}

const mockAttach = jest.fn();
const mockDock = jest.fn();
const mockPost = jest.fn();
const mockCreate = jest.fn();
const mockFetch = jest.fn();
jest.mock('../../../wails/bindings', () => ({
  AttachTerminalWindow: () => mockAttach(),
  DockTerminalWindow: (force: boolean) => mockDock(force),
  PostTerminalWindowMessage: (message: object) => mockPost(message),
  CreateTerminal: (...args: unknown[]) => mockCreate(...args),
  FetchTerminalWindowPayload: (number: number) => mockFetch(number),
  CloseTerminal: jest.fn(() => Promise.resolve()),
  GetTerminalWindowState: jest.fn(() => Promise.resolve({})),
  ResizeTerminal: jest.fn(() => Promise.resolve()),
  WriteTerminal: jest.fn(() => Promise.resolve()),
}));
jest.mock('../../../utils/platform', () => ({
  ...jest.requireActual('../../../utils/platform'),
  isMac: jest.fn(() => true),
}));

import { TerminalWindowRoot } from '../../../components/TerminalWindow/TerminalWindowRoot';
import { useTerminalStore } from '../../../stores/terminalStore';

const state = (phase: string, revision: number, more = {}) => ({
  phase,
  move: 1,
  revision,
  restorePending: false,
  restored: false,
  lost: false,
  stuck: false,
  reason: '',
  ...more,
});
const send = (event: string, payload: object) =>
  act(async () => {
    for (const [name, listener] of jest.mocked(EventsOn).mock.calls) {
      if (name === event) (listener as (data: object) => void)(payload);
    }
  });

// The page starts once for as long as it lives, so these tests are one visit.
beforeAll(() => {
  mockAttach.mockResolvedValue({ state: state('moving', 2), workspace: '/repo' });
  mockDock.mockResolvedValue(undefined);
  mockPost.mockResolvedValue(undefined);
  mockCreate.mockResolvedValue('term-1');
  mockFetch.mockImplementation(async (number: number) =>
    number === 1 ? { sessions: [], activeId: null, closing: [] } : {}
  );
  jest.spyOn(document, 'hasFocus').mockReturnValue(true);
});

const posted = (kind: string) => mockPost.mock.calls.filter(([message]) => message.kind === kind);

it('takes the terminals, shows them, and lets them go again', async () => {
  render(<TerminalWindowRoot />);
  expect(document.title).toBe('Firn — Terminal');
  expect(mockAttach).toHaveBeenCalledTimes(1);
  // Nothing to use until the terminals are here.
  expect(screen.queryByRole('button', { name: 'New terminal session' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Dock in main window' })).toHaveAttribute(
    'aria-disabled',
    'true'
  );

  await act(async () => {}); // attached
  await send('terminal:window-message', { kind: 'list', move: 1, payload: 1 });
  await waitFor(() => expect(posted('installed')).toHaveLength(1));
  await send('terminal:window-state', state('undocked', 3));
  const region = screen.getAllByRole('status')[0];
  expect(region).toHaveTextContent('Terminal moved to its own window');
  // With no terminal to type in, New is where to go on.
  const create = screen.getByRole('button', { name: 'New terminal session' });
  expect(create).toHaveFocus();
  await send('terminal:window-message', { kind: 'rest', move: 1, payload: 2 });

  fireEvent.click(create);
  const tab = await screen.findByRole('tab', { name: 'Terminal 1' });
  expect(mockCreate.mock.calls[0][0]).toBe('/repo');
  expect(posted('sessions').at(-1)![0].payload.sessions).toEqual([
    { id: 'term-1', title: 'Terminal 1' },
  ]);
  // The line with the keys that leave a terminal is in this window too (#429).
  const input = document.querySelector('.xterm-helper-textarea')!;
  expect(input).toHaveAccessibleDescription(
    'Control+Tab or Control+Shift+Tab to leave the terminal'
  );
  act(() => (input as HTMLElement).focus());
  fireEvent.keyDown(input, { key: 'Tab', ctrlKey: true, shiftKey: true });
  expect(document.activeElement).not.toBe(input);
  expect(document.activeElement).not.toBe(document.body);
  expect(posted('left')).not.toHaveLength(0);
  expect(tab).toBeInTheDocument();
});

it('docks with its button, the shortcut, and the way a window is closed on macOS', async () => {
  render(<TerminalWindowRoot />);
  const press = (init: KeyboardEventInit) => {
    mockDock.mockClear();
    const event = new KeyboardEvent('keydown', { ...init, bubbles: true, cancelable: true });
    act(() => void document.body.dispatchEvent(event));
    return { docked: mockDock.mock.calls.length, stopped: event.defaultPrevented };
  };
  mockDock.mockClear();
  fireEvent.click(screen.getByRole('button', { name: 'Dock in main window' }));
  expect(mockDock).toHaveBeenCalledWith(false);

  expect(press({ key: 'T', metaKey: true, shiftKey: true })).toEqual({ docked: 1, stopped: true });
  expect(press({ key: 'w', metaKey: true })).toEqual({ docked: 1, stopped: true });
  // A reload would lose the terminals' history.
  expect(press({ key: 'r', metaKey: true })).toEqual({ docked: 0, stopped: true });
  expect(press({ key: 'F5' })).toEqual({ docked: 0, stopped: true });

  jest.mocked(isMac).mockReturnValue(false);
  expect(press({ key: 'T', ctrlKey: true, shiftKey: true })).toEqual({ docked: 1, stopped: true });
  // The shell's: delete the word before the cursor.
  expect(press({ key: 'w', ctrlKey: true })).toEqual({ docked: 0, stopped: false });
  jest.mocked(isMac).mockReturnValue(true);
});

it('shows a failure itself, until it is dismissed', async () => {
  render(<TerminalWindowRoot />);
  const region = screen.getByRole('alert');
  expect(region).toBeEmptyDOMElement();
  act(() => useTerminalStore.setState({ notice: 'Terminal 1 could not be resized: bad ioctl' }));
  expect(region).toHaveTextContent('could not be resized');
  fireEvent.click(within(region).getByRole('button', { name: 'Dismiss' }));
  expect(region).toBeEmptyDOMElement();
});
