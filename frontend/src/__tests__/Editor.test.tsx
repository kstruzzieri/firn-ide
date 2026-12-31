import fs from 'fs';
import path from 'path';
import { StrictMode } from 'react';
import { render, renderHook, screen, fireEvent, act, waitFor } from '@testing-library/react';
import { cssRule } from './helpers/cssRule';
import { useIDEStore } from '../stores/ideStore';
import { useLSPStore } from '../stores/lspStore';
import { useGitStore, type DiffSession, type MergeSession } from '../stores/gitStore';
import { __resetGolemStore, useGolemStore } from '../stores/golemStore';
import { showGolemConfiguration } from '../utils/commands';
import { focusConfigTab, focusEditorSurface } from '../utils/editorSurface';
import { ensureEditorFileOpen } from '../utils/editorNavigation';
import { beginEditorIntent } from '../utils/editorIntent';
import { registerConfigCloseHandler } from '../components/GolemConfig/configCloseGuard';
import {
  ListWorkspaceFiles,
  GitConflictState,
  GitFileAtRev,
  GitFileHunks,
  LoadWorkspaceState,
  ReadFile,
} from '../wails/bindings';

jest.mock('../wails/bindings', () => ({
  ReadFile: jest.fn(),
  ListWorkspaceFiles: jest.fn(),
  LSPDoctor: jest.fn(() => Promise.resolve({ candidates: ['/repo/a/.venv/bin/python'] })),
  GitConflictState: jest.fn(),
  GitFileAtRev: jest.fn(),
  GitFileHunks: jest.fn(),
  // The restore tests run the real workspace restore beside the editor.
  LoadWorkspaceState: jest.fn(() => Promise.resolve(null)),
  SaveWorkspaceState: jest.fn(() => Promise.resolve()),
  OpenFolderDialog: jest.fn(),
  ListRecentWorkspaces: jest.fn(() => Promise.resolve([])),
  CancelGolemRun: jest.fn(),
  RunGolemTurn: jest.fn(),
}));

const mockWindowSetTitle = jest.fn();
jest.mock('../wails/runtime', () => ({
  // Indirected, not referenced: `utils/commands` now reaches the runtime
  // adapter through the #271 window relay, so this factory runs during the
  // imports above — while `mockWindowSetTitle` is still in its temporal dead
  // zone. Every other suite in this repo already spells its mocks this way.
  WindowSetTitle: (...args: unknown[]) => mockWindowSetTitle(...args),
  // useKeyboardShortcuts listens for the native navigate:back/forward menu events.
  EventsOn: jest.fn(() => jest.fn()),
}));

// Stand in for each mounted view, including reports from a hidden file.
jest.mock('../components/Editor/CodeMirrorEditor', () => {
  const mockReact = require('react');
  return {
    CodeMirrorEditor: ({
      fileId,
      onCursorChange,
      onScrollChange,
    }: {
      fileId: string;
      onCursorChange: (id: string, line: number, column: number) => void;
      onScrollChange: (id: string, place: { scrollTop: number; topLine: number }) => void;
    }) =>
      mockReact.createElement('div', {
        'data-testid': 'codemirror-mock',
        onClick: () => onCursorChange(fileId, 4, 2),
        onScroll: () => onScrollChange(fileId, { scrollTop: 120, topLine: 7 }),
      }),
  };
});

// The surfaces themselves are unit-tested in their own suites; here they would
// only drag CodeMirror and the Golem settings transport into a tab-behaviour
// test.
jest.mock('../components/Editor/GitDiffView', () => {
  const mockReact = require('react');
  return { GitDiffView: () => mockReact.createElement('div', { 'data-testid': 'diff-mock' }) };
});
jest.mock('../components/Editor/MergeResolutionView', () => {
  const mockReact = require('react');
  return {
    MergeResolutionView: () => mockReact.createElement('div', { 'data-testid': 'merge-mock' }),
  };
});
jest.mock('../components/GolemConfig/GolemConfigWorkspace', () => {
  const mockReact = require('react');
  return {
    GolemConfigWorkspace: ({ onClose }: { onClose: () => void }) =>
      mockReact.createElement(
        'div',
        { 'data-testid': 'golem-config-mock' },
        mockReact.createElement(
          'button',
          { type: 'button', onClick: onClose },
          'Close configuration'
        )
      ),
  };
});

import { Editor } from '../components/Editor';
import { FilePicker } from '../components/CommandPalette';
import { useKeyboardShortcuts } from '../hooks/useKeyboardShortcuts';
import { useWorkspacePersistence } from '../hooks/useWorkspacePersistence';
import * as platform from '../utils/platform';

beforeEach(() => {
  jest.clearAllMocks();
  useIDEStore.setState({
    workspace: null,
    workspaces: [],
    activeWorkspaceId: 'project',
    openFiles: [],
    activeFileId: null,
    recentWorkspaces: [],
  });
  useGitStore.setState({
    diffSession: null,
    diffFocused: false,
    mergeSession: null,
    mergeFocused: false,
    mergeAdvancePending: false,
  });
  useLSPStore.setState({ serverStatuses: new Map() });
  __resetGolemStore();
});

function openFile(id: string, name: string) {
  return {
    id,
    name,
    path: `/repo/src/${name}`,
    content: '',
    isModified: false,
    language: 'typescript',
    encoding: 'UTF-8',
    lineEndings: 'LF' as const,
  };
}

const diffSession = {
  path: 'src/a.ts',
  absPath: '/repo/src/a.ts',
  context: 'unstaged',
  left: { label: 'Index', content: 'old' },
  right: { label: 'Working Tree', content: 'new' },
  binary: false,
  truncated: false,
  hunks: [],
} as unknown as DiffSession;

const otherDiffSession = { ...diffSession, path: 'src/b.ts', absPath: '/repo/src/b.ts' };

const mergeSession = {
  kind: 'sides',
  path: 'clash.go',
  absPath: '/repo/clash.go',
  repoRoot: '/repo',
  labels: {
    operation: 'merge',
    ours: { label: 'current', hash: 'abc', subject: '' },
    theirs: { label: 'incoming', hash: 'def', subject: '' },
  },
  fileQueue: ['clash.go'],
  requestRevision: 1,
  epoch: 1,
  fileWriteRevision: 1,
  stages: { path: 'clash.go', binary: true },
} as unknown as MergeSession;

const otherMergeSession = {
  ...mergeSession,
  path: 'other.go',
  absPath: '/repo/other.go',
} as unknown as MergeSession;

const configTab = () => screen.getByRole('tab', { name: 'Golem Configuration' });

describe('Editor file panes', () => {
  const a = { ...openFile('/repo/a/app.py', 'app.py'), path: '/repo/a/app.py' };
  const b = { ...openFile('/repo/b/main.py', 'main.py'), path: '/repo/b/main.py' };

  beforeEach(() => {
    useIDEStore.setState({ cursorPositions: {}, scrollPositions: {} });
  });

  it('waits for Files to be visible before mounting an editor and retains it through a collapse', () => {
    useIDEStore.setState({ openFiles: [a, b], activeFileId: a.id });
    const { rerender } = render(<Editor filesVisible={false} />);
    expect(screen.queryByTestId('codemirror-mock')).toBeNull();

    rerender(<Editor filesVisible />);
    const first = screen.getByTestId('codemirror-mock');
    expect(first).toBeVisible();

    rerender(<Editor filesVisible={false} />);
    act(() => useIDEStore.getState().setActiveFile(b.id));
    expect(screen.getByTestId('codemirror-mock')).toBe(first);
    expect(first).not.toBeVisible();

    rerender(<Editor filesVisible />);
    expect(screen.getAllByTestId('codemirror-mock')).toHaveLength(2);
    expect(first).not.toBeVisible();
    act(() => useIDEStore.getState().setActiveFile(a.id));
    expect(first).toBeVisible();
  });

  it('keeps mounted file panes in stable DOM order across repeated switches', () => {
    useIDEStore.setState({ openFiles: [a, b], activeFileId: a.id });
    render(<Editor />);
    act(() => useIDEStore.getState().setActiveFile(b.id));

    const panes = screen.getAllByTestId('file-editor');
    expect(panes.map((el) => el.dataset.fileId)).toEqual([a.id, b.id]);
    const host = panes[0].parentElement!;
    const insertBefore = jest.spyOn(host, 'insertBefore');
    const appendChild = jest.spyOn(host, 'appendChild');

    act(() => useIDEStore.getState().setActiveFile(a.id));
    act(() => useIDEStore.getState().setActiveFile(b.id));
    act(() => useIDEStore.getState().setActiveFile(a.id));

    expect(insertBefore).not.toHaveBeenCalled();
    expect(appendChild).not.toHaveBeenCalled();
    expect(screen.getAllByTestId('file-editor').map((el) => el.dataset.fileId)).toEqual([
      a.id,
      b.id,
    ]);
  });

  it('cursor reports from a hidden file go to that file only', () => {
    useIDEStore.setState({ openFiles: [a, b], activeFileId: a.id });
    render(<Editor />);
    const first = screen.getByTestId('codemirror-mock');
    act(() => useIDEStore.getState().setActiveFile(b.id));
    const current = { line: 2, column: 1 };
    act(() => useIDEStore.getState().setCursorPosition(current));

    fireEvent.click(first);
    fireEvent.scroll(first);
    expect(useIDEStore.getState().cursorPositions).toEqual({ [a.id]: { line: 4, column: 2 } });
    expect(useIDEStore.getState().scrollPositions).toEqual({
      [a.id]: { scrollTop: 120, topLine: 7 },
    });
    expect(useIDEStore.getState().cursorPosition).toEqual(current);

    act(() => useIDEStore.getState().setActiveFile(a.id));
    fireEvent.click(first);
    expect(useIDEStore.getState().cursorPosition).toEqual({ line: 4, column: 2 });
  });

  const setupCard = () => {
    const queue = screen.getByTestId('merge-queue-announcement');
    const cards = screen.getAllByRole('status', { hidden: true }).filter((node) => node !== queue);
    expect(cards).toHaveLength(1);
    return cards[0];
  };

  it('one setup card, fed by the shown file', async () => {
    useIDEStore.setState({ openFiles: [a, b], activeFileId: a.id });
    render(<Editor />);
    act(() => {
      useLSPStore.getState().setServerStatus({
        family: 'python',
        workspace: '/repo/a',
        state: 'ready',
        setupState: 'missing_interpreter',
        action: 'create_venv',
      });
      useLSPStore.getState().setServerStatus({
        family: 'python',
        workspace: '/repo/b',
        state: 'ready',
        setupState: 'misconfigured_env',
      });
    });
    expect(setupCard()).toHaveTextContent(/no python interpreter/i);
    await screen.findByRole('option', { name: '/repo/a/.venv/bin/python' });

    act(() => useIDEStore.getState().setActiveFile(b.id));
    expect(setupCard()).toHaveTextContent(/python environment looks incomplete/i);
    act(() => useGitStore.setState({ diffSession, diffFocused: true }));
    expect(setupCard()).toBeEmptyDOMElement();
  });

  it('opening the first file does not mount the card with its text', () => {
    useLSPStore.getState().setServerStatus({
      family: 'python',
      workspace: '/repo/a',
      state: 'ready',
      setupState: 'missing_interpreter',
    });
    render(<Editor />);
    const card = setupCard();
    expect(card).toBeEmptyDOMElement();

    act(() => useIDEStore.getState().openFile(a));
    expect(setupCard()).toBe(card);
    expect(card).toHaveTextContent(/no python interpreter/i);
  });
});

describe('Editor Welcome Screen', () => {
  it('should show keyboard shortcuts when no files are open', () => {
    render(<Editor />);
    expect(screen.getByText('Open Folder')).toBeInTheDocument();
    expect(screen.getByText('Command Palette')).toBeInTheDocument();
    expect(screen.getByText('Search in Workspace')).toBeInTheDocument();
  });

  // The hints are literal text beside the global handler, so read each one off
  // the screen, press it, and check the handler both takes it and does what the
  // label says (#454: a Cmd+K hint stood for a feature that never existed).
  it('hints only shortcuts the global handler takes, each doing what its label says', () => {
    const openFolder = jest.fn();
    const openCommandPalette = jest.fn();
    useIDEStore.setState({ activeSidebarView: 'explorer' });
    const { container } = render(<Editor />);
    renderHook(() => useKeyboardShortcuts(openFolder, openCommandPalette, jest.fn(), false));

    const effects: Record<string, () => void> = {
      'Open Folder': () => expect(openFolder).toHaveBeenCalledTimes(1),
      'Command Palette': () => expect(openCommandPalette).toHaveBeenCalledTimes(1),
      'Search in Workspace': () => expect(useIDEStore.getState().activeSidebarView).toBe('search'),
    };
    const hints = Array.from(container.querySelectorAll('kbd')).map((kbd) => ({
      label: kbd.previousElementSibling?.textContent ?? '',
      shortcut: kbd.textContent ?? '',
    }));
    expect(hints.map((h) => h.label).sort()).toEqual(Object.keys(effects).sort());

    const mac = platform.isMac();
    for (const { label, shortcut } of hints) {
      // formatShortcut renders "⌘⇧F" on macOS and "Ctrl+Shift+F" elsewhere.
      // Every modifier comes from the hint itself, so a hint that drops one
      // presses a different chord and goes unhandled.
      const primary = mac ? shortcut.includes('⌘') : shortcut.includes('Ctrl+');
      const shift = /⇧|Shift\+/.test(shortcut);
      const key = shortcut.replace(/⌘|⇧|⌥|Ctrl\+|Shift\+|Alt\+/g, '');
      expect(key).toHaveLength(1);
      const event = new KeyboardEvent('keydown', {
        key: shift ? key.toUpperCase() : key.toLowerCase(),
        metaKey: mac && primary,
        ctrlKey: !mac && primary,
        shiftKey: shift,
        altKey: /⌥|Alt\+/.test(shortcut),
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        window.dispatchEvent(event);
      });
      expect({ label, handled: event.defaultPrevented }).toEqual({ label, handled: true });
      effects[label]();
    }
  });

  it('should show recent projects section when recent workspaces exist', () => {
    useIDEStore.setState({
      recentWorkspaces: [
        { name: 'project-a', path: '/Users/test/project-a', lastOpened: '2026-01-01T00:00:00Z' },
        { name: 'project-b', path: '/Users/test/project-b', lastOpened: '2025-12-31T00:00:00Z' },
      ],
    });

    render(<Editor />);
    expect(screen.getByText('Recent Projects')).toBeInTheDocument();
    expect(screen.getByText('project-a')).toBeInTheDocument();
    expect(screen.getByText('project-b')).toBeInTheDocument();
  });

  it('should not show recent projects section when list is empty', () => {
    render(<Editor />);
    expect(screen.queryByText('Recent Projects')).not.toBeInTheDocument();
  });

  it('should filter out the current workspace from recent projects', () => {
    useIDEStore.setState({
      workspace: { name: 'current', path: '/Users/test/current' },
      recentWorkspaces: [
        { name: 'current', path: '/Users/test/current', lastOpened: '2026-01-02T00:00:00Z' },
        { name: 'other', path: '/Users/test/other', lastOpened: '2026-01-01T00:00:00Z' },
      ],
    });

    render(<Editor />);
    expect(screen.getByText('other')).toBeInTheDocument();
    // "current" should only appear once (in the store, not in the list)
    const currentElements = screen.queryAllByText('current');
    expect(currentElements).toHaveLength(0);
  });

  it('should open a workspace when a recent project is clicked', () => {
    useIDEStore.setState({
      recentWorkspaces: [
        { name: 'my-project', path: '/Users/test/my-project', lastOpened: '2026-01-01T00:00:00Z' },
      ],
    });

    render(<Editor />);

    fireEvent.click(screen.getByText('my-project'));

    const state = useIDEStore.getState();
    expect(state.workspace).toEqual({
      name: 'my-project',
      path: '/Users/test/my-project',
    });
    expect(mockWindowSetTitle).toHaveBeenCalledWith('my-project \u2014 Firn');
  });

  it('should shorten displayed paths with ~ for home directories', () => {
    useIDEStore.setState({
      recentWorkspaces: [
        {
          name: 'my-project',
          path: '/Users/testuser/projects/my-project',
          lastOpened: '2026-01-01T00:00:00Z',
        },
      ],
    });

    render(<Editor />);
    expect(screen.getByText('~/projects/my-project')).toBeInTheDocument();
  });

  it('suppresses the browser native find dialog when no files are open', () => {
    const isMacSpy = jest.spyOn(platform, 'isMac').mockReturnValue(true);
    try {
      render(<Editor />);

      const event = new KeyboardEvent('keydown', {
        key: 'f',
        metaKey: true,
        bubbles: true,
        cancelable: true,
      });

      window.dispatchEvent(event);

      expect(event.defaultPrevented).toBe(true);
    } finally {
      isMacSpy.mockRestore();
    }
  });

  it('leaves Cmd+Shift+F untouched so it can be claimed by project search', () => {
    render(<Editor />);

    const event = new KeyboardEvent('keydown', {
      key: 'F',
      ctrlKey: true,
      metaKey: true,
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });

    window.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(false);
  });

  it('does not suppress unmodified F keystrokes when no files are open', () => {
    render(<Editor />);

    const event = new KeyboardEvent('keydown', {
      key: 'f',
      bubbles: true,
      cancelable: true,
    });

    window.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(false);
  });

  it('keeps suppressing native find when files are open but the editor is unfocused', () => {
    useIDEStore.setState({
      openFiles: [
        {
          id: 'file-1',
          name: 'a.ts',
          path: '/ws/a.ts',
          language: 'typescript',
          encoding: 'utf-8',
          lineEndings: 'lf',
          content: '',
          isModified: false,
        },
      ],
      activeFileId: 'file-1',
    });

    const isMacSpy = jest.spyOn(platform, 'isMac').mockReturnValue(false);
    try {
      render(<Editor />);

      const event = new KeyboardEvent('keydown', {
        key: 'f',
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      });

      window.dispatchEvent(event);

      expect(event.defaultPrevented).toBe(true);
    } finally {
      isMacSpy.mockRestore();
    }
  });

  it('suppresses plain Cmd+F on macOS', () => {
    const isMacSpy = jest.spyOn(platform, 'isMac').mockReturnValue(true);
    try {
      render(<Editor />);

      const event = new KeyboardEvent('keydown', {
        key: 'f',
        metaKey: true,
        bubbles: true,
        cancelable: true,
      });

      window.dispatchEvent(event);

      expect(event.defaultPrevented).toBe(true);
    } finally {
      isMacSpy.mockRestore();
    }
  });

  it('shows the welcome screen only while no editor surface — configuration included — is open', () => {
    render(<Editor />);
    expect(screen.getByText('Open Folder')).toBeInTheDocument();

    act(() => {
      focusConfigTab();
    });

    expect(screen.queryByText('Open Folder')).not.toBeInTheDocument();
    expect(screen.getByTestId('golem-config-mock')).toBeVisible();
  });

  it('does not swallow Ctrl+Cmd+F, the macOS toggle-fullscreen shortcut', () => {
    const isMacSpy = jest.spyOn(platform, 'isMac').mockReturnValue(true);
    try {
      render(<Editor />);

      const event = new KeyboardEvent('keydown', {
        key: 'f',
        ctrlKey: true,
        metaKey: true,
        bubbles: true,
        cancelable: true,
      });

      window.dispatchEvent(event);

      expect(event.defaultPrevented).toBe(false);
    } finally {
      isMacSpy.mockRestore();
    }
  });
});

describe('Golem configuration tab (#263 Slice B)', () => {
  it('is one app-global tab: reopening focuses the existing instance', () => {
    useIDEStore.setState({ openFiles: [openFile('f1', 'a.ts')], activeFileId: 'f1' });
    render(<Editor />);

    act(() => {
      focusConfigTab();
    });
    act(() => {
      // A file tab takes focus back, then the palette/dock re-opens.
      fireEvent.click(screen.getByRole('tab', { name: /a\.ts/i }));
    });
    act(() => {
      focusConfigTab();
    });

    expect(screen.getAllByRole('tab', { name: 'Golem Configuration' })).toHaveLength(1);
    expect(screen.getAllByTestId('golem-config-mock')).toHaveLength(1);
    expect(configTab()).toHaveAttribute('aria-selected', 'true');
  });

  it('carries the specified tab id, label, and tablist name', () => {
    render(<Editor />);
    act(() => {
      focusConfigTab();
    });

    expect(configTab()).toHaveAttribute('id', 'tab-golem-config');
    expect(screen.getByRole('tablist', { name: 'Open editors' })).toBeInTheDocument();
    expect(screen.getByRole('tabpanel')).toHaveAttribute('aria-labelledby', 'tab-golem-config');
  });

  it('joins the roving tab order and activates from the keyboard', () => {
    useIDEStore.setState({ openFiles: [openFile('f1', 'a.ts')], activeFileId: 'f1' });
    render(<Editor />);
    act(() => {
      focusConfigTab();
    });

    const fileTab = screen.getByRole('tab', { name: /a\.ts/i });
    expect([fileTab.tabIndex, configTab().tabIndex]).toEqual([-1, 0]);

    configTab().focus();
    fireEvent.keyDown(configTab(), { key: 'ArrowLeft' });
    expect(fileTab).toHaveFocus();

    fireEvent.keyDown(fileTab, { key: 'End' });
    expect(configTab()).toHaveFocus();

    // Focus alone must not switch surfaces; Enter is what selects.
    fireEvent.click(fileTab);
    expect(screen.getByTestId('golem-config-mock')).not.toBeVisible();
    configTab().focus();
    fireEvent.keyDown(configTab(), { key: 'Enter' });
    expect(screen.getByTestId('golem-config-mock')).toBeVisible();
  });

  it('switches between the configuration tab and file, diff, and merge surfaces', () => {
    useIDEStore.setState({ openFiles: [openFile('f1', 'a.ts')], activeFileId: 'f1' });
    render(<Editor />);
    act(() => {
      focusConfigTab();
    });
    expect(screen.getByTestId('codemirror-mock')).not.toBeVisible();

    fireEvent.click(screen.getByRole('tab', { name: /a\.ts/i }));
    expect(screen.getByTestId('codemirror-mock')).toBeVisible();
    expect(screen.getByTestId('golem-config-mock')).not.toBeVisible();

    // A diff opened from the Git panel while the configuration tab is selected
    // has to become visible, not open behind it.
    fireEvent.click(configTab());
    act(() => {
      useGitStore.setState({ diffSession, diffFocused: true });
    });
    expect(screen.getByTestId('diff-mock')).toBeVisible();
    expect(screen.getByTestId('golem-config-mock')).not.toBeVisible();

    fireEvent.click(configTab());
    expect(screen.getByTestId('golem-config-mock')).toBeVisible();
    expect(screen.getByTestId('diff-mock')).not.toBeVisible();

    act(() => {
      useGitStore.setState({ mergeSession, mergeFocused: true, diffFocused: false });
    });
    expect(screen.getByTestId('merge-mock')).toBeVisible();
    expect(screen.getByTestId('golem-config-mock')).not.toBeVisible();

    fireEvent.click(configTab());
    expect(screen.getByTestId('golem-config-mock')).toBeVisible();
  });

  // §6.3: the dialog the guard raises lives inside the configuration pane, and
  // a pane inside a railed Files column cannot show one.
  it('reveals a railed Files column when the dirty configuration tab is asked to close', async () => {
    useIDEStore.setState({ openFiles: [openFile('f1', 'a.ts')], activeFileId: 'f1' });
    render(<Editor />);
    act(() => {
      focusConfigTab();
    });

    const confirm = jest.fn().mockResolvedValue(false);
    registerConfigCloseHandler({ hasUnsavedWork: () => true, confirm });
    try {
      act(() => useIDEStore.getState().setFilesPanelCollapsed(true));

      fireEvent.click(screen.getByRole('button', { name: 'Close Golem Configuration' }));

      expect(useIDEStore.getState().isFilesPanelCollapsed).toBe(false);
      await waitFor(() => expect(confirm).toHaveBeenCalledWith('close'));
      // Refused: the tab stays, still selected on the revealed column.
      expect(configTab()).toHaveAttribute('aria-selected', 'true');
    } finally {
      registerConfigCloseHandler(null);
    }
  });

  it('closes cleanly from the tab and from the surface, restoring focus', async () => {
    useIDEStore.setState({ openFiles: [openFile('f1', 'a.ts')], activeFileId: 'f1' });
    render(<Editor />);
    act(() => {
      focusConfigTab();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Close Golem Configuration' }));

    // Closing now asks the surface first (§4.6a). Nothing is mounted to answer
    // here, so the guard resolves clean — one microtask later, not synchronously.
    await waitFor(() =>
      expect(screen.queryByRole('tab', { name: 'Golem Configuration' })).not.toBeInTheDocument()
    );
    expect(screen.queryByTestId('golem-config-mock')).not.toBeInTheDocument();
    expect(useGolemStore.getState().configTabOpen).toBe(false);
    await waitFor(() => expect(screen.getByRole('tab', { name: /a\.ts/i })).toHaveFocus());

    // The surface's own Close is the same clean teardown.
    act(() => {
      focusConfigTab();
    });
    fireEvent.click(screen.getByRole('button', { name: 'Close configuration' }));
    await waitFor(() => expect(screen.queryByTestId('golem-config-mock')).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByRole('tab', { name: /a\.ts/i })).toHaveFocus());
  });

  // gitStore.openDiff only ever RAISES diffFocused (`focus ? true : state.…`),
  // so a second diff opened while the flag is already true is no rising edge at
  // all. Without the configuration tab also parking the git-side focus, the
  // session swaps behind this surface and the Git-panel click is dead.
  it('reveals a diff opened from the Git panel while a diff was already focused', () => {
    useIDEStore.setState({ openFiles: [openFile('f1', 'a.ts')], activeFileId: 'f1' });
    render(<Editor />);

    act(() => {
      useGitStore.setState({ diffSession, diffFocused: true });
    });
    expect(screen.getByTestId('diff-mock')).toBeVisible();

    act(() => {
      showGolemConfiguration(); // the palette command, not the raw store action
    });
    expect(screen.getByTestId('golem-config-mock')).toBeVisible();

    act(() => {
      // Another file's diff row: openDiff swaps the session and re-raises the
      // already-true focus flag.
      useGitStore.setState({ diffSession: otherDiffSession, diffFocused: true });
    });

    expect(screen.getByTestId('diff-mock')).toBeVisible();
    expect(screen.getByTestId('golem-config-mock')).not.toBeVisible();
    expect(configTab()).toHaveAttribute('aria-selected', 'false');
  });

  it('reveals a merge re-opened while a merge was already focused', () => {
    useIDEStore.setState({ openFiles: [openFile('f1', 'a.ts')], activeFileId: 'f1' });
    render(<Editor />);

    act(() => {
      useGitStore.setState({ mergeSession, mergeFocused: true });
    });
    expect(screen.getByTestId('merge-mock')).toBeVisible();

    act(() => {
      focusConfigTab();
    });
    expect(screen.getByTestId('golem-config-mock')).toBeVisible();

    act(() => {
      // The conflict queue advancing: openMergeResolution replaces the session
      // and re-asserts mergeFocused: true.
      useGitStore.setState({ mergeSession: otherMergeSession, mergeFocused: true });
    });

    expect(screen.getByTestId('merge-mock')).toBeVisible();
    expect(screen.getByTestId('golem-config-mock')).not.toBeVisible();
    expect(configTab()).toHaveAttribute('aria-selected', 'false');
  });

  it('stays open and mounted across a workspace switch, selection following the restored file', () => {
    useIDEStore.setState({ openFiles: [openFile('f1', 'a.ts')], activeFileId: 'f1' });
    render(<Editor />);
    act(() => {
      focusConfigTab();
    });

    act(() => {
      // Opening another project retires that workspace's editors...
      useIDEStore.setState({
        workspace: { name: 'other', path: '/other' },
        openFiles: [],
        activeFileId: null,
      });
    });
    // ...and the app-global surface survives, showing while nothing else can.
    expect(screen.getByTestId('golem-config-mock')).toBeVisible();

    act(() => {
      // Then the new workspace restores its own layout, which activates a file
      // and so runs the real focusEditorSurface('file') path.
      useIDEStore.setState({ openFiles: [openFile('f2', 'b.ts')] });
      useIDEStore.getState().setActiveFile('f2');
    });

    // The contract is open + mounted (spec §3.1/§4.6a); selection legitimately
    // follows the restored file.
    expect(useGolemStore.getState().configTabOpen).toBe(true);
    expect(configTab()).toBeInTheDocument();
    expect(screen.getByTestId('golem-config-mock')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /b\.ts/i })).toHaveAttribute('aria-selected', 'true');
    expect(configTab()).toHaveAttribute('aria-selected', 'false');
  });
});

// #406: the strip scrolls with its scrollbar hidden (#118), so overflow needs a
// visible, mouse-operable control, and every activation must bring its tab into
// view. jsdom has no layout, so each test states the geometry it needs.
describe('Editor tab strip overflow (#406)', () => {
  const CONTROL = 28;
  const strip = () => screen.getByRole('tablist', { name: 'Open editors' });
  const leftControl = () => screen.queryByRole('button', { name: 'Scroll tabs left' });
  const rightControl = () => screen.queryByRole('button', { name: 'Scroll tabs right' });
  const tabBox = (name: RegExp | string) => screen.getByRole('tab', { name }).parentElement!;
  const closeButton = (name: string) => screen.getByRole('button', { name: `Close ${name}` });

  function setStripMetrics(scrollWidth: number, clientWidth: number, scrollLeft = 0) {
    const el = strip();
    Object.defineProperty(el, 'scrollWidth', { configurable: true, value: scrollWidth });
    Object.defineProperty(el, 'clientWidth', { configurable: true, value: clientWidth });
    el.scrollLeft = scrollLeft;
  }

  function scrollStripTo(scrollLeft: number) {
    strip().scrollLeft = scrollLeft;
    fireEvent.scroll(strip());
  }

  type ObserverMock = { observe: jest.Mock };
  const observerMock = () => global.ResizeObserver as unknown as jest.Mock;
  /** Elements the editor's resize observers watch. */
  const observedElements = () =>
    observerMock().mock.results.flatMap((result) =>
      (result.value as ObserverMock).observe.mock.calls.map(([target]) => target as Element)
    );
  /** Deliver a resize to every observer, as the browser would after a layout change. */
  function fireResize() {
    act(() => {
      for (const [callback] of observerMock().mock.calls) callback([], {});
    });
  }

  // Horizontal geometry by element; anything not placed has an empty box.
  const boxes = new Map<Element, [number, number]>();
  function place(el: Element, left: number, right: number) {
    boxes.set(el, [left, right]);
  }
  /** The strip spans 0–300 with 28px controls, leaving 28–272 clear of them. */
  function layOutStrip() {
    strip().style.setProperty('--tab-scroll-control-width', `${CONTROL}px`);
    place(strip(), 0, 300);
  }

  let scrollTo: jest.Mock;
  let scrollBy: jest.Mock;
  beforeEach(() => {
    boxes.clear();
    jest.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: Element
    ) {
      const [left, right] = boxes.get(this) ?? [0, 0];
      return { left, right, width: right - left } as DOMRect;
    });
    // setupTests stubs element scrolling, which jsdom does not implement.
    scrollTo = jest.spyOn(Element.prototype, 'scrollTo') as unknown as jest.Mock;
    scrollBy = jest.spyOn(Element.prototype, 'scrollBy') as unknown as jest.Mock;
  });
  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });
  /** Where the strip was last asked to scroll, if it was. */
  const stripScrolledTo = () =>
    scrollTo.mock.contexts.includes(strip()) ? scrollTo.mock.calls.at(-1)?.[0].left : undefined;

  function renderWithFiles(count: number) {
    const files = Array.from({ length: count }, (_, i) => openFile(`f${i}`, `file${i}.ts`));
    useIDEStore.setState({ openFiles: files, activeFileId: 'f0' });
    return render(<Editor />);
  }

  // A workspace restore publishes its tabs before it activates one (#772); a
  // read that hangs must not leave the strip out of keyboard reach.
  it("with tabs open and none active, the first tab is the strip's tab stop", () => {
    useIDEStore.setState({
      openFiles: [openFile('f0', 'file0.ts'), openFile('f1', 'file1.ts')],
      activeFileId: null,
    });
    render(
      <StrictMode>
        <Editor />
      </StrictMode>
    );

    const tabs = screen.getAllByRole('tab');
    expect(tabs.map((tab) => tab.getAttribute('tabindex'))).toEqual(['0', '-1']);
    expect(tabs[0]).toHaveAttribute('aria-selected', 'false');
  });

  it('shows no scroll control while every tab fits', () => {
    renderWithFiles(3);
    setStripMetrics(300, 300);
    fireResize();

    expect(leftControl()).toBeNull();
    expect(rightControl()).toBeNull();
  });

  it('shows a control on each side that hides tabs, and drops it once that side is fully scrolled', () => {
    renderWithFiles(8);
    setStripMetrics(900, 300);
    fireResize();
    expect(leftControl()).toBeNull();
    expect(rightControl()).toBeInTheDocument();

    scrollStripTo(300);
    expect(leftControl()).toBeInTheDocument();
    expect(rightControl()).toBeInTheDocument();

    scrollStripTo(600);
    expect(leftControl()).toBeInTheDocument();
    expect(rightControl()).toBeNull();
  });

  it('re-measures when the panel narrows and when tabs are added or removed', () => {
    renderWithFiles(2);
    setStripMetrics(200, 300);
    fireResize();
    expect(rightControl()).toBeNull();

    // A narrower panel resizes the strip itself.
    setStripMetrics(200, 150);
    fireResize();
    expect(rightControl()).toBeInTheDocument();

    // A tab added or removed resizes the row that holds the tabs, not the
    // strip, so that row has to be observed too.
    const firstTab = screen.getAllByRole('tab')[0];
    expect(observedElements()).toContain(strip());
    expect(observedElements().some((el) => el !== strip() && el.contains(firstTab))).toBe(true);

    act(() => {
      useIDEStore.getState().closeFile('f1');
    });
    setStripMetrics(100, 150);
    fireResize();
    expect(rightControl()).toBeNull();
  });

  it('scrolls the strip a page per click, without taking focus or joining the tablist', () => {
    renderWithFiles(8);
    setStripMetrics(900, 300);
    fireResize();

    const right = rightControl()!;
    Object.defineProperty(right, 'offsetWidth', { configurable: true, value: CONTROL });
    // A mouse press would otherwise move focus out of the editor and onto a
    // control that may vanish under it.
    expect(fireEvent.mouseDown(right)).toBe(false);
    fireEvent.click(right);
    // A page is the strip less both controls.
    expect(scrollBy).toHaveBeenLastCalledWith({ left: 300 - 2 * CONTROL });

    scrollStripTo(300);
    const left = leftControl()!;
    Object.defineProperty(left, 'offsetWidth', { configurable: true, value: CONTROL });
    fireEvent.click(left);
    expect(scrollBy).toHaveBeenLastCalledWith({ left: -(300 - 2 * CONTROL) });

    // Keyboard reach stays the tablist's arrow keys: the controls are neither
    // tabs nor tab stops.
    expect(strip()).not.toContainElement(right);
    expect(right).toHaveAttribute('tabindex', '-1');
    expect(left).toHaveAttribute('tabindex', '-1');
  });

  it('hides a close button cut off by the strip edge or covered by a control', () => {
    renderWithFiles(3);
    layOutStrip();
    setStripMetrics(600, 300);
    place(closeButton('file0.ts'), 110, 126);
    place(closeButton('file1.ts'), 260, 276); // under the right control
    place(closeButton('file2.ts'), 400, 416); // past the edge

    fireEvent.scroll(strip());
    expect(closeButton('file0.ts')).not.toHaveAttribute('data-clipped');
    expect(closeButton('file1.ts')).toHaveAttribute('data-clipped');
    expect(closeButton('file2.ts')).toHaveAttribute('data-clipped');

    // Scrolled on: the first tab's start is now hidden under the left control,
    // but its close button is clear of it, so it stays.
    place(closeButton('file0.ts'), 60, 76);
    place(closeButton('file1.ts'), 210, 226);
    place(closeButton('file2.ts'), 350, 366);
    scrollStripTo(50);
    expect(closeButton('file0.ts')).not.toHaveAttribute('data-clipped');
    expect(closeButton('file1.ts')).not.toHaveAttribute('data-clipped');
    expect(closeButton('file2.ts')).toHaveAttribute('data-clipped');
  });

  it('styles a clipped close button out of sight while keeping it a tab stop', () => {
    const css = fs.readFileSync(
      path.resolve(__dirname, '../components/Editor/Editor.module.css'),
      'utf8'
    );
    const clipped = cssRule(css, '.tab .tabClose[data-clipped]');
    expect(clipped).toMatch(/opacity:\s*0;/);
    expect(clipped).toMatch(/pointer-events:\s*none;/);
    // No fade: a fading half-`×` is the glyph this hides.
    expect(clipped).toMatch(/transition:\s*none;/);
    // visibility or display would drop it from the Tab order.
    expect(clipped).not.toMatch(/visibility|display/);
    // Equal specificity with the hover and active rules, so it must come later.
    expect(css.indexOf('.tab .tabClose[data-clipped]')).toBeGreaterThan(
      css.indexOf('.tab.active .tabClose')
    );
  });

  describe('active-tab reveal', () => {
    /** Tab i spans 8+150i to 158+150i, so file2's tab ends 186px past the clear area. */
    function layOutTabs() {
      layOutStrip();
      screen
        .getAllByRole('tab')
        .forEach((tab, i) => place(tab.parentElement!, 8 + 150 * i, 158 + 150 * i));
    }

    it('reveals a file tab activated from outside the strip, close button included', () => {
      renderWithFiles(3);
      layOutTabs();

      // The explorer, search results and the command palette all open through
      // ensureEditorFileOpen, which is exactly this pair of calls.
      act(() => {
        useIDEStore.getState().setActiveFile('f2');
        focusEditorSurface('file');
      });

      // The tab's whole box (it holds the close button) ends at 458; the clear
      // area ends at 300 - 28.
      expect(tabBox('file2.ts')).toContainElement(closeButton('file2.ts'));
      expect(stripScrolledTo()).toBe(458 - (300 - CONTROL));
    });

    it('Go to File reveals a clipped, dirty tab without rereading or duplicating it', async () => {
      HTMLDialogElement.prototype.showModal = function () {
        this.open = true;
      };
      HTMLDialogElement.prototype.close = function () {
        this.open = false;
      };
      const files = [0, 1, 2].map((i) => openFile(`/repo/src/file${i}.ts`, `file${i}.ts`));
      files[2].isModified = true;
      files[2].content = 'draft';
      useIDEStore.setState({
        workspace: { name: 'repo', path: '/repo' },
        openFiles: files,
        activeFileId: files[0].id,
      });
      (ListWorkspaceFiles as jest.Mock).mockResolvedValueOnce(['src/file2.ts']);
      render(
        <>
          <Editor />
          <FilePicker open onClose={jest.fn()} />
        </>
      );
      layOutTabs();
      await screen.findByRole('option', { name: 'src/file2.ts' });
      fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Enter' });
      await waitFor(() => expect(useIDEStore.getState().activeFileId).toBe(files[2].id));
      expect(ReadFile).not.toHaveBeenCalled();
      expect(useIDEStore.getState().openFiles).toEqual(files);
      expect(stripScrolledTo()).toBe(458 - (300 - CONTROL));
    });

    it('reveals the already-active tab again when it is re-activated', () => {
      useIDEStore.setState({
        openFiles: [0, 1, 2].map((i) => openFile(`f${i}`, `file${i}.ts`)),
        activeFileId: 'f2',
      });
      render(<Editor />);
      layOutTabs();
      scrollTo.mockClear();

      act(() => {
        useIDEStore.getState().setActiveFile('f2');
        focusEditorSurface('file');
      });

      expect(stripScrolledTo()).toBe(458 - (300 - CONTROL));
    });

    it('reveals a clicked tab, and a diff tab opened from the Git panel', () => {
      renderWithFiles(2);
      layOutTabs();

      fireEvent.click(screen.getByRole('tab', { name: /file1\.ts/ }));
      expect(stripScrolledTo()).toBe(308 - (300 - CONTROL));

      act(() => {
        useGitStore.setState({ diffSession });
      });
      place(tabBox(/\(diff\)/), 308, 520);
      act(() => {
        useGitStore.setState({ diffFocused: true });
      });
      expect(stripScrolledTo()).toBe(520 - (300 - CONTROL));
    });

    it('reveals the Golem Configuration tab on activation and again on a click (#309)', () => {
      renderWithFiles(2);
      layOutTabs();
      act(() => {
        useGolemStore.getState().openConfigTab();
      });
      place(tabBox('Golem Configuration'), 308, 480);

      act(() => {
        focusConfigTab();
      });
      expect(configTab()).toHaveAttribute('aria-selected', 'true');
      expect(stripScrolledTo()).toBe(480 - (300 - CONTROL));

      scrollTo.mockClear();
      fireEvent.click(configTab());
      expect(stripScrolledTo()).toBe(480 - (300 - CONTROL));
    });

    it('reveals the tab that becomes active when the active one closes', () => {
      renderWithFiles(3);
      layOutTabs();
      act(() => {
        useIDEStore.getState().setActiveFile('f1');
      });
      scrollTo.mockClear();

      act(() => {
        useIDEStore.getState().closeFile('f1');
      });

      expect(stripScrolledTo()).toBe(458 - (300 - CONTROL));
    });

    it('reveals a tab that keyboard focus moves to, and a close button tabbed to', () => {
      renderWithFiles(3);
      layOutTabs();
      scrollTo.mockClear();

      fireEvent.keyDown(screen.getByRole('tab', { name: /file0\.ts/ }), { key: 'End' });
      expect(screen.getByRole('tab', { name: /file2\.ts/ })).toHaveFocus();
      expect(stripScrolledTo()).toBe(458 - (300 - CONTROL));

      // A clipped close button stays a tab stop: focusing it reveals its tab.
      scrollTo.mockClear();
      place(tabBox('file1.ts'), -150, 0);
      act(() => {
        closeButton('file1.ts').focus();
      });
      expect(stripScrolledTo()).toBe(-150 - CONTROL);
    });

    it('leaves the strip still while a mouse press focuses a close button', () => {
      renderWithFiles(3);
      layOutTabs();
      // file1's start is hidden but its close button is in view.
      place(tabBox('file1.ts'), -100, 50);
      const close = closeButton('file1.ts');
      scrollTo.mockClear();

      // A press focuses the button; scrolling then would move it out from
      // under the pointer before mouseup, and the click would miss it. A tap
      // is the hard case: pointerup comes before the compatibility mousedown
      // that focuses.
      fireEvent.pointerDown(close);
      fireEvent.pointerUp(close);
      fireEvent.mouseDown(close);
      act(() => {
        close.focus();
      });
      expect(scrollTo).not.toHaveBeenCalled();
      fireEvent.mouseUp(close);
      fireEvent.click(close);
      expect(useIDEStore.getState().openFiles.map((f) => f.id)).toEqual(['f0', 'f2']);
    });

    it('shields only the focus a press causes, even when its mouseup never arrives', () => {
      jest.useFakeTimers();
      renderWithFiles(3);
      layOutTabs();
      const first = screen.getByRole('tab', { name: /file0\.ts/ });
      // A context menu or a drag can swallow the mouseup.
      fireEvent.mouseDown(first);
      act(() => {
        jest.runOnlyPendingTimers();
      });
      scrollTo.mockClear();

      fireEvent.keyDown(first, { key: 'End' });

      expect(stripScrolledTo()).toBe(458 - (300 - CONTROL));
    });

    it('shows the start of a tab wider than the room between the controls', () => {
      renderWithFiles(2);
      layOutTabs();
      place(tabBox('file1.ts'), 100, 500);

      fireEvent.click(screen.getByRole('tab', { name: /file1\.ts/ }));

      expect(stripScrolledTo()).toBe(100 - CONTROL);
    });

    it('reveals the selected tab when the strip first mounts', () => {
      render(<Editor />);
      // Geometry the strip has from its first layout, before any activation.
      (Element.prototype.getBoundingClientRect as jest.Mock).mockImplementation(function (
        this: Element
      ) {
        if (this.getAttribute('role') === 'tablist') return { left: 0, right: 300 } as DOMRect;
        if (this.firstElementChild?.id === 'tab-file-f2')
          return { left: 308, right: 458 } as DOMRect;
        return { left: 0, right: 0 } as DOMRect;
      });

      // Leaving the welcome screen mounts the strip with an offscreen tab selected.
      act(() => {
        useIDEStore.setState({
          openFiles: [0, 1, 2].map((i) => openFile(`f${i}`, `file${i}.ts`)),
          activeFileId: 'f2',
        });
      });

      expect(stripScrolledTo()).toBe(458 - 300);
    });

    it('stops an earlier smooth scroll when the tab activated next is already in view', () => {
      renderWithFiles(3);
      layOutTabs();
      act(() => {
        useIDEStore.getState().setActiveFile('f2');
        focusEditorSurface('file');
      });
      expect(stripScrolledTo()).toBe(458 - (300 - CONTROL));

      // Mid-animation, file1 sits inside the clear area: no movement is needed,
      // but a new scroll request is what cancels the one in flight.
      place(tabBox('file1.ts'), 100, 250);
      scrollTo.mockClear();
      act(() => {
        useIDEStore.getState().setActiveFile('f1');
        focusEditorSurface('file');
      });
      expect(stripScrolledTo()).toBe(0);
    });

    it('holds still while a merge queue hands off to its next file', () => {
      useIDEStore.setState({ openFiles: [openFile('f0', 'file0.ts')], activeFileId: 'f0' });
      useGitStore.setState({ mergeSession, mergeFocused: true });
      render(<Editor />);
      layOutTabs();
      place(tabBox('file0.ts'), -200, -50);
      scrollTo.mockClear();

      // Between files the session is briefly null, which selects the file tab.
      act(() => {
        useGitStore.setState({ mergeSession: null, mergeAdvancePending: true });
      });
      expect(scrollTo).not.toHaveBeenCalled();

      act(() => {
        useGitStore.setState({ mergeSession, mergeAdvancePending: false });
      });
      place(tabBox(/\(merge\)/), 200, 420);
      act(() => {
        useIDEStore.getState().requestEditorTabReveal();
      });
      expect(stripScrolledTo()).toBe(420 - (300 - CONTROL));
    });
  });
});

// #772: every tab pick, and a close that changes the tab in front, is the
// user's newest action, so an open still reading its file must not pull its
// tab to the front once it lands.
describe('tab picks overtake a pending open (#772)', () => {
  const A = '/repo/src/a.ts';
  const B = '/repo/src/b.ts';
  const C = '/repo/src/c.ts';

  afterEach(() => {
    jest.useRealTimers();
  });

  function renderAWithB() {
    useIDEStore.setState({
      openFiles: [openFile(A, 'a.ts'), openFile(B, 'b.ts')],
      activeFileId: A,
    });
    return render(<Editor />);
  }

  /** Starts opening C with its read held until the returned call. */
  async function startSlowOpenOfC() {
    let resolveRead!: (value: unknown) => void;
    jest.mocked(ReadFile).mockReturnValue(
      new Promise((resolve) => {
        resolveRead = resolve;
      }) as never
    );
    const opening = ensureEditorFileOpen(C);
    await waitFor(() => expect(ReadFile).toHaveBeenCalled());
    return async () => {
      await act(async () => {
        resolveRead({
          content: 'c',
          encoding: 'utf-8',
          lineEndings: 'LF',
          size: 1,
          isBinary: false,
        });
        await opening;
      });
    };
  }

  const openIds = () => useIDEStore.getState().openFiles.map((f) => f.id);

  it.each([
    ['click', (tab: HTMLElement) => fireEvent.click(tab)],
    ['Enter', (tab: HTMLElement) => fireEvent.keyDown(tab, { key: 'Enter' })],
  ])('a tab %s supersedes a pending open', async (_how, pick) => {
    renderAWithB();
    const finishOpen = await startSlowOpenOfC();

    pick(screen.getByRole('tab', { name: /b\.ts/ }));
    await finishOpen();

    expect(useIDEStore.getState().activeFileId).toBe(B);
    expect(openIds()).toEqual([A, B, C]);
  });

  it('closing the active tab supersedes a pending open', async () => {
    renderAWithB();
    const finishOpen = await startSlowOpenOfC();

    fireEvent.click(screen.getByRole('button', { name: 'Close a.ts' }));
    await finishOpen();

    expect(useIDEStore.getState().activeFileId).toBe(B);
    expect(openIds()).toEqual([B, C]);
  });

  it('closing a background tab does not', async () => {
    renderAWithB();
    const finishOpen = await startSlowOpenOfC();

    fireEvent.click(screen.getByRole('button', { name: 'Close b.ts' }));
    await finishOpen();

    expect(useIDEStore.getState().activeFileId).toBe(C);
  });

  // The active file behind a diff is not in front, but closing it still puts
  // the next file in front of the diff, so that close is the newest action.
  it('closing the active file behind a diff supersedes a pending open', async () => {
    act(() => useGitStore.setState({ diffSession, diffFocused: true }));
    renderAWithB();
    const finishOpen = await startSlowOpenOfC();

    fireEvent.click(screen.getByRole('button', { name: 'Close a.ts' }));
    await finishOpen();

    expect(useIDEStore.getState().activeFileId).toBe(B);
    expect(screen.getByRole('tab', { name: /^b\.ts$/ })).toHaveAttribute('aria-selected', 'true');
  });

  it('closing the last file behind a diff does not', async () => {
    act(() => useGitStore.setState({ diffSession, diffFocused: true }));
    useIDEStore.setState({ openFiles: [openFile(A, 'a.ts')], activeFileId: A });
    render(<Editor />);
    const finishOpen = await startSlowOpenOfC();

    fireEvent.click(screen.getByRole('button', { name: 'Close a.ts' }));
    await finishOpen();

    expect(useIDEStore.getState().activeFileId).toBe(C);
    expect(screen.getByRole('tab', { name: /^c\.ts$/ })).toHaveAttribute('aria-selected', 'true');
  });

  // Closing the diff, merge or configuration tab in front changes what is
  // shown, so it is the newest action too; closing one behind the file is not.
  it.each([
    ['diff', 'Close diff', () => useGitStore.setState({ diffSession, diffFocused: true })],
    [
      'merge',
      'Close merge resolution',
      () => useGitStore.setState({ mergeSession, mergeFocused: true }),
    ],
    [
      'configuration',
      'Close Golem Configuration',
      () => useGolemStore.setState({ configTabOpen: true, configTabFocused: true }),
    ],
    [
      'configuration (from its pane)',
      'Close configuration',
      () => useGolemStore.setState({ configTabOpen: true, configTabFocused: true }),
    ],
  ])('closing the %s tab in front supersedes a pending open', async (_tab, close, show) => {
    act(show);
    renderAWithB();
    const finishOpen = await startSlowOpenOfC();

    fireEvent.click(screen.getByRole('button', { name: close }));
    await finishOpen();

    expect(useIDEStore.getState().activeFileId).toBe(A);
    expect(openIds()).toEqual([A, B, C]);
  });

  it.each([
    ['diff', 'Close diff', () => useGitStore.setState({ diffSession })],
    ['merge', 'Close merge resolution', () => useGitStore.setState({ mergeSession })],
    [
      'configuration',
      'Close Golem Configuration',
      () => useGolemStore.setState({ configTabOpen: true }),
    ],
  ])('closing the %s tab behind the file does not', async (_tab, close, open) => {
    act(open);
    renderAWithB();
    const finishOpen = await startSlowOpenOfC();

    fireEvent.click(screen.getByRole('button', { name: close }));
    await finishOpen();

    expect(useIDEStore.getState().activeFileId).toBe(C);
  });

  it('the close-time focus restore yields to a newer intent', () => {
    jest.useFakeTimers();
    renderAWithB();

    fireEvent.click(screen.getByRole('button', { name: 'Close a.ts' }));
    // The user acts elsewhere before the restore's zero-delay timer runs.
    beginEditorIntent();
    act(() => {
      jest.runOnlyPendingTimers();
    });

    expect(screen.getByRole('tab', { name: /b\.ts/ })).not.toHaveFocus();
  });

  it('the focus restore after a merge closes yields to a newer intent too', () => {
    jest.useFakeTimers();
    useGitStore.setState({ mergeSession, mergeFocused: true });
    renderAWithB();

    act(() => {
      useGitStore.setState({ mergeSession: null, mergeFocused: false });
    });
    beginEditorIntent();
    act(() => {
      jest.runOnlyPendingTimers();
    });

    expect(screen.getByRole('tab', { name: /a\.ts/ })).not.toHaveFocus();
  });

  it.each([
    ['diff', 'tab-git-diff', (tab: HTMLElement) => fireEvent.click(tab)],
    [
      'merge',
      'tab-merge-resolution',
      (tab: HTMLElement) => fireEvent.keyDown(tab, { key: 'Enter' }),
    ],
  ])('picking the %s tab supersedes a pending open', async (surface, tabId, pick) => {
    useGitStore.setState({ diffSession, mergeSession });
    const { container } = renderAWithB();
    const finishOpen = await startSlowOpenOfC();

    pick(container.querySelector<HTMLElement>(`#${tabId}`)!);
    await finishOpen();

    expect(container.querySelector(`#${tabId}`)).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId(`${surface}-mock`)).toBeVisible();
  });

  it('focusConfigTab supersedes a pending open', async () => {
    renderAWithB();
    const finishOpen = await startSlowOpenOfC();

    act(() => {
      focusConfigTab();
    });
    await finishOpen();

    expect(configTab()).toHaveAttribute('aria-selected', 'true');
  });
});

// #772: a diff open the user overtook still joins as a tab, but never where
// the editor's fallback would show it with nothing else in front.
describe('an overtaken diff open and the fallback (#772)', () => {
  let answerRead!: (rev: unknown) => void;

  beforeEach(() => {
    (GitFileAtRev as jest.Mock).mockReturnValueOnce(
      new Promise((resolve) => {
        answerRead = resolve;
      })
    );
    (GitFileHunks as jest.Mock).mockResolvedValue({ hunks: [] });
    (ReadFile as jest.Mock).mockResolvedValue({
      content: 'new',
      encoding: 'utf-8',
      lineEndings: 'LF',
      isBinary: false,
    });
    useGitStore.setState({
      root: '/repo',
      status: { isRepo: true, repoRoot: '/repo', files: [] } as never,
    });
  });

  afterEach(() => {
    act(() => useGitStore.setState({ root: null, status: null }));
  });

  /** A Source Control row click whose index read waits for the returned call. */
  const startSlowDiff = (path: string) => {
    let opening!: Promise<void>;
    act(() => {
      opening = useGitStore.getState().openDiff({ path, index: '.', worktree: 'M' }, 'unstaged');
    });
    return () =>
      act(async () => {
        answerRead({ content: 'old', binary: false, truncated: false });
        await opening;
      });
  };

  it('a click on the diff row does not bring the diff back after it is closed', async () => {
    useGitStore.setState({ diffSession, diffFocused: true });
    render(<Editor />);
    const finishRead = startSlowDiff('src/a.ts');

    fireEvent.click(screen.getByRole('button', { name: 'Close diff' }));
    await finishRead();

    expect(useGitStore.getState().diffSession).toBeNull();
    expect(screen.queryByRole('tab')).not.toBeInTheDocument();
  });

  it('a slower diff does not replace the configuration tab a close left in front', async () => {
    useGolemStore.setState({ configTabOpen: true, configTabFocused: false });
    useGitStore.setState({ diffSession, diffFocused: true });
    render(<Editor />);
    const finishRead = startSlowDiff('src/b.ts');

    fireEvent.click(screen.getByRole('button', { name: 'Close diff' }));
    expect(configTab()).toHaveAttribute('aria-selected', 'true');
    await finishRead();

    expect(configTab()).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByRole('tab', { name: /b\.ts.*diff/i })).not.toBeInTheDocument();
  });

  it('a slower diff still joins behind a configuration tab the user picked', async () => {
    useGolemStore.setState({ configTabOpen: true, configTabFocused: true });
    render(<Editor />);
    const finishRead = startSlowDiff('src/b.ts');

    act(() => {
      beginEditorIntent();
    });
    await finishRead();

    expect(configTab()).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tab', { name: /b\.ts.*diff/i })).toHaveAttribute(
      'aria-selected',
      'false'
    );
  });
});

describe('an overtaken merge after closing the last file (#772)', () => {
  let answerRead!: (state: unknown) => void;
  let opening: Promise<boolean>;

  beforeEach(async () => {
    (GitConflictState as jest.Mock).mockReturnValueOnce(
      new Promise((resolve) => {
        answerRead = resolve;
      })
    );
    useGitStore.setState({ root: '/repo' });
    useIDEStore.setState({ openFiles: [openFile('f1', 'other.ts')], activeFileId: 'f1' });
    opening = useGitStore.getState().openMergeResolution('clash.go', ['clash.go']);
    await waitFor(() => expect(GitConflictState).toHaveBeenCalled());
  });

  afterEach(() => {
    act(() => useGitStore.setState({ root: null }));
  });

  const finishRead = () =>
    act(async () => {
      answerRead({
        stages: { path: 'clash.go', ours: { hash: 'abc' }, theirs: { hash: 'def' }, binary: true },
        heads: mergeSession.labels,
        sourceVersion: 'v1',
      });
      await opening;
    });

  it('keeps the configuration tab selected and adds the merge behind it', async () => {
    useGolemStore.setState({ configTabOpen: true, configTabFocused: false });
    render(<Editor />);

    fireEvent.click(screen.getByRole('button', { name: 'Close other.ts' }));
    expect(configTab()).toHaveAttribute('aria-selected', 'true');
    await finishRead();

    expect(configTab()).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tab', { name: /clash\.go.*merge/i })).toHaveAttribute(
      'aria-selected',
      'false'
    );
  });

  it('leaves the welcome screen in place when there is no tab to wait behind', async () => {
    render(<Editor />);

    fireEvent.click(screen.getByRole('button', { name: 'Close other.ts' }));
    expect(screen.getByText('Open Folder')).toBeVisible();
    await finishRead();

    expect(screen.getByText('Open Folder')).toBeVisible();
    expect(useGitStore.getState().mergeSession).toBeNull();
  });
});

// #772: the restore activates its saved tab in the background. A diff, merge
// or configuration tab the user picked while it ran stays in front; with no
// action since it began, the restored tab comes to the front as before. These
// run the real restore, which activates the tab and clears its restoring flag
// in the same tick.
describe('a workspace restore and the tab in front (#772)', () => {
  const A = '/repo/src/a.ts';
  // The diff of src/a.ts is a tab too, named after the same file.
  const fileTab = () => screen.getByRole('tab', { name: /^a\.ts$/ });
  let answerLoad!: (state: unknown) => void;

  function startRestore() {
    jest.mocked(LoadWorkspaceState).mockReturnValue(
      new Promise((resolve) => {
        answerLoad = resolve;
      }) as never
    );
    jest.mocked(ReadFile).mockResolvedValue({
      content: 'a',
      encoding: 'utf-8',
      lineEndings: 'LF',
      size: 1,
      isBinary: false,
    } as never);
    useIDEStore.setState({ workspace: { name: 'repo', path: '/repo' } });
    const rendered = render(<Editor />);
    renderHook(() => useWorkspacePersistence());
    return rendered;
  }

  async function finishRestore() {
    await waitFor(() => expect(LoadWorkspaceState).toHaveBeenCalledWith('/repo'));
    await act(async () =>
      answerLoad({
        workspacePath: '/repo',
        workspaceName: 'repo',
        layout: null,
        editor: {
          activeFilePath: A,
          openFiles: [{ path: A, scrollTop: 0, cursorLine: 0, cursorColumn: 0 }],
        },
      })
    );
    await waitFor(() => expect(useIDEStore.getState().isRestoringWorkspace).toBe(false));
  }

  afterEach(() => {
    // Back to the mock factory's answer: mockReset would leave it returning
    // undefined, and mockClear would keep this describe's last restore.
    jest.mocked(LoadWorkspaceState).mockImplementation(() => Promise.resolve(null) as never);
    useIDEStore.setState({ isRestoringWorkspace: false });
  });

  it.each([
    ['diff', 'tab-git-diff', () => useGitStore.setState({ diffSession })],
    ['merge', 'tab-merge-resolution', () => useGitStore.setState({ mergeSession })],
    ['configuration', 'tab-golem-config', () => useGolemStore.setState({ configTabOpen: true })],
  ])(
    'keeps the %s tab the user picked during the restore in front',
    async (_surface, tabId, open) => {
      act(open);
      const { container } = startRestore();
      await waitFor(() => expect(LoadWorkspaceState).toHaveBeenCalledWith('/repo'));

      fireEvent.click(container.querySelector<HTMLElement>(`#${tabId}`)!);
      await finishRestore();

      expect(useIDEStore.getState().activeFileId).toBe(A);
      expect(container.querySelector(`#${tabId}`)).toHaveAttribute('aria-selected', 'true');
      expect(fileTab()).toHaveAttribute('aria-selected', 'false');
    }
  );

  it.each([
    ['configuration', 'tab-golem-config', () => focusConfigTab()],
    ['diff', 'tab-git-diff', () => useGitStore.setState({ diffSession, diffFocused: true })],
  ])(
    'brings the restored tab in front of a %s tab left from before the restore',
    async (_surface, tabId, focusBefore) => {
      act(focusBefore);
      const { container } = startRestore();

      await finishRestore();

      expect(fileTab()).toHaveAttribute('aria-selected', 'true');
      expect(container.querySelector(`#${tabId}`)).toHaveAttribute('aria-selected', 'false');
    }
  );
});
