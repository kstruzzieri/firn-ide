import { act, fireEvent, render, screen } from '@testing-library/react';
import { RunProfileRow } from '../../../components/RunProfiles/RunProfileRow';
import type { RunProfile } from '../../../types/runProfile';

const mockStart = jest.fn<Promise<void>, [string]>(() => Promise.resolve());
const mockStop = jest.fn<Promise<void>, [string]>(() => Promise.resolve());
const mockRestart = jest.fn<Promise<void>, [string]>(() => Promise.resolve());
const mockSetActiveVariant = jest.fn<Promise<void>, [string, string]>(() => Promise.resolve());
const mockBrowserOpenURL = jest.fn();
const mockNavigate = jest.fn<Promise<void>, [string, number, number]>(() => Promise.resolve());

jest.mock('../../../wails/bindings', () => ({
  StartRunProfile: (id: string) => mockStart(id),
  StopRunProfile: (id: string) => mockStop(id),
  RestartRunProfile: (id: string) => mockRestart(id),
  SetActiveVariant: (id: string, variant: string) => mockSetActiveVariant(id, variant),
}));

jest.mock('../../../wails/runtime', () => ({
  BrowserOpenURL: (url: string) => mockBrowserOpenURL(url),
}));

jest.mock('../../../utils/editorNavigation', () => ({
  navigateToEditorLocation: (path: string, line: number, col: number) =>
    mockNavigate(path, line, col),
}));

const baseProfile: RunProfile = {
  id: 'p-dev',
  name: 'wails dev',
  type: 'single',
  source: 'user',
  command: 'wails dev -tags dev',
  workingDir: 'frontend',
  envVariants: [
    { name: 'local', envFile: '.env.local' },
    { name: 'staging', envFile: '.env.staging' },
  ],
  activeVariant: 'local',
};

describe('RunProfileRow', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it.each([
    ['success', 'Run wails dev, last run passed', mockStart],
    ['stopped', 'Restart stopped profile: wails dev', mockRestart],
    ['failed', 'Restart failed profile: wails dev', mockRestart],
  ] as const)(
    'names %s on the focused row and its action once each (#700)',
    async (state, label, invoke) => {
      const props = {
        profile: baseProfile,
        runOutput: undefined,
        compoundRun: undefined,
        runHistory: [],
        isDormant: false,
        isDuplicate: false,
        isSelectedTarget: true,
        onSelect: jest.fn(),
        onInspect: jest.fn(),
      };
      const { rerender } = render(<RunProfileRow {...props} visualState="running" />);
      const row = screen.getByRole('option', { name: 'Stop wails dev' });
      row.focus();
      if (state === 'stopped') {
        rerender(<RunProfileRow {...props} visualState="stopping" />);
        expect(row).toHaveAccessibleName('Stopping wails dev');
        expect(row).toHaveFocus();
      }
      rerender(<RunProfileRow {...props} visualState={state} />);
      expect(row).toHaveFocus();
      expect(row).toHaveAccessibleName(label);
      expect(screen.queryByRole('img')).toBeNull();
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: label }));
      });
      expect(invoke).toHaveBeenCalledWith('p-dev');
      expect(props.onSelect).not.toHaveBeenCalled();
    }
  );

  it('surfaces a clickable loopback URL while running and opens it via BrowserOpenURL', () => {
    render(
      <RunProfileRow
        profile={baseProfile}
        visualState="running"
        runOutput={{
          profileId: 'p-dev',
          runInstanceId: 'r1',
          state: 'running',
          exitCode: 0,
          entries: [
            { stream: 'stdout', text: 'listening on http://127.0.0.1:34115', timestamp: 1 },
          ],
        }}
        compoundRun={undefined}
        runHistory={[]}
        isDormant={false}
        isDuplicate={false}
        isSelectedTarget={true}
        onSelect={jest.fn()}
        onInspect={jest.fn()}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: /listening :34115/i }));
    expect(mockBrowserOpenURL).toHaveBeenCalledWith('http://127.0.0.1:34115');
  });

  it('jumps directly to a failing file:line reference in the editor', () => {
    render(
      <RunProfileRow
        profile={baseProfile}
        visualState="failed"
        runOutput={{
          profileId: 'p-dev',
          runInstanceId: 'r1',
          state: 'failed',
          exitCode: 1,
          entries: [
            {
              stream: 'stderr',
              text: 'provider/admission_test.go:148: expected canceled',
              timestamp: 1,
            },
          ],
        }}
        compoundRun={undefined}
        runHistory={[]}
        isDormant={false}
        isDuplicate={false}
        isSelectedTarget={false}
        workspacePath="/repo"
        onSelect={jest.fn()}
        onInspect={jest.fn()}
      />
    );

    expect(screen.getByText('exit 1')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'provider/admission_test.go:148' }));
    expect(mockNavigate).toHaveBeenCalledWith('/repo/frontend/provider/admission_test.go', 148, 1);
  });

  it('switches .env variants without selecting the row', () => {
    const onSelect = jest.fn();
    render(
      <RunProfileRow
        profile={baseProfile}
        visualState="idle"
        runOutput={undefined}
        compoundRun={undefined}
        runHistory={[]}
        isDormant={true}
        isDuplicate={false}
        isSelectedTarget={false}
        onSelect={onSelect}
        onInspect={jest.fn()}
      />
    );

    fireEvent.change(screen.getByLabelText('wails dev environment variant'), {
      target: { value: 'staging' },
    });
    expect(mockSetActiveVariant).toHaveBeenCalledWith('p-dev', 'staging');
    expect(onSelect).not.toHaveBeenCalled();
  });
});
