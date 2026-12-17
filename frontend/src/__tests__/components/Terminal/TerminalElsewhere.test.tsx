import { act, fireEvent, render, screen } from '@testing-library/react';
import { Terminal } from '../../../components/Terminal';
import { useIDEStore } from '../../../stores/ideStore';
import { useTerminalStore, type TerminalWindowState } from '../../../stores/terminalStore';

const mockOpen = jest.fn(() => Promise.resolve());
const mockDock = jest.fn((_force: boolean) => Promise.resolve());
const mockFocus = jest.fn(() => Promise.resolve());
jest.mock('../../../wails/bindings', () => ({
  ...jest.requireActual('../../../wails/bindings'),
  OpenTerminalWindow: () => mockOpen(),
  DockTerminalWindow: (force: boolean) => mockDock(force),
  FocusTerminalWindow: () => mockFocus(),
}));

const initial = useTerminalStore.getInitialState();
const enter = (state: Partial<TerminalWindowState>) =>
  act(() =>
    useTerminalStore.setState({ windowState: { ...initial.windowState, revision: 1, ...state } })
  );

beforeEach(() => {
  jest.clearAllMocks();
  useTerminalStore.setState(initial, true);
  useIDEStore.setState({ activeTerminalTab: 'terminal' });
});

it('undocks from the panel, once', () => {
  render(<Terminal />);
  const undock = screen.getByRole('button', { name: 'Undock the terminal into a window' });
  fireEvent.click(undock);
  expect(mockOpen).toHaveBeenCalledTimes(1);

  enter({ phase: 'moving' });
  expect(undock).toHaveAttribute('aria-disabled', 'true');
  fireEvent.click(undock);
  expect(mockOpen).toHaveBeenCalledTimes(1);
});

it('says where the terminal is, and keeps Output and Problems', () => {
  render(<Terminal />);
  enter({ phase: 'undocked' });
  expect(screen.getByRole('tabpanel')).toHaveTextContent('The terminal is in its own window.');
  expect(screen.queryByRole('button', { name: 'New terminal session' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Show window' }));
  expect(mockFocus).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: 'Dock' }));
  expect(mockDock).toHaveBeenLastCalledWith(false);

  enter({ phase: 'docking' });
  expect(screen.getByRole('tabpanel')).toHaveTextContent('The terminal is moving back here.');
  mockDock.mockClear();
  const dock = screen.getByRole('button', { name: 'Dock' });
  expect(dock).toHaveAttribute('aria-disabled', 'true');
  fireEvent.click(dock);
  expect(mockDock).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole('tab', { name: 'Problems' }));
  expect(screen.getByText('No problems detected')).toBeInTheDocument();
});

it('does not say again how a shell ended when its terminal comes back', () => {
  render(<Terminal />);
  const ended = { id: 'term-1', title: 'Terminal 1', ended: { exitCode: 3, signal: '' } };
  act(() =>
    useTerminalStore.setState({ terminalSessions: [ended], activeTerminalSessionId: 'term-1' })
  );
  act(() => useTerminalStore.setState({ lastEndedTerminalSessionId: 'term-1' }));
  expect(screen.getByRole('status')).toHaveTextContent('The shell exited with code 3');

  act(() => useTerminalStore.setState({ terminalSessions: [], activeTerminalSessionId: null }));
  act(() =>
    useTerminalStore.setState({ terminalSessions: [ended], activeTerminalSessionId: 'term-1' })
  );
  expect(screen.getByRole('status')).toBeEmptyDOMElement();
});

it('offers to dock without a window that does not answer, and says what that costs', () => {
  render(<Terminal />);
  enter({ phase: 'undocked', stuck: true });
  expect(screen.getByRole('tabpanel')).toHaveTextContent(
    'The terminal window is not answering. Docking it anyway loses the earlier output. The shells keep running.'
  );
  fireEvent.click(screen.getByRole('button', { name: 'Dock anyway' }));
  expect(mockDock).toHaveBeenCalledWith(true);
});
