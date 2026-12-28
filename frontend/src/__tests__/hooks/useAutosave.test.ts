import { renderHook, act } from '@testing-library/react';
import { useIDEStore } from '../../stores/ideStore';

// Mock Wails WriteFile
const mockWriteFile = jest.fn().mockResolvedValue(undefined);
const mockSaveEditorFile = jest.fn();
jest.mock('../../wails/bindings', () => ({
  WriteFile: (...args: unknown[]) => mockWriteFile(...args),
  SaveEditorFile: (...args: unknown[]) => mockSaveEditorFile(...args),
}));

// Import after mocks
import { useAutosave } from '../../hooks/useAutosave';
import { openWorkspaceByPath } from '../../utils/workspace';

beforeEach(() => {
  jest.useFakeTimers();
  mockWriteFile.mockReset().mockResolvedValue(undefined);
  mockSaveEditorFile.mockReset().mockResolvedValue({ version: 'written' });
  useIDEStore.setState({
    openFiles: [],
    activeFileId: null,
    toast: null,
  });
});

afterEach(() => {
  jest.useRealTimers();
});

function openTestFile(overrides = {}) {
  useIDEStore.getState().openFile({
    id: '/test/file.ts',
    name: 'file.ts',
    path: '/test/file.ts',
    language: 'typescript',
    encoding: 'utf-8',
    lineEndings: 'LF',
    content: 'original',
    diskVersion: 'original',
    isModified: false,
    ...overrides,
  });
  useIDEStore.setState({ activeFileId: '/test/file.ts' });
}

describe('useAutosave', () => {
  it.each(['debounce', 'backoff', 'Save', 'switch', 'blur', 'close'])(
    'preserves an equal-size outside change without a watcher event on %s',
    async (trigger) => {
      let disk = 'original';
      mockSaveEditorFile.mockImplementation(async (_path, content, _encoding, _eol, expected) => {
        if (expected !== disk) {
          return {
            conflict: { content: disk, version: disk, encoding: 'utf-8', lineEndings: 'lf' },
          };
        }
        disk = content;
        return { version: disk };
      });
      openTestFile();
      renderHook(() => useAutosave());
      const store = useIDEStore.getState();
      act(() => store.updateFileContent('/test/file.ts', 'my draft'));
      if (trigger === 'backoff') {
        mockSaveEditorFile.mockRejectedValueOnce(new Error('busy'));
        await act(async () => jest.advanceTimersByTimeAsync(1500));
      }
      disk = 'external';
      await act(async () => {
        if (trigger === 'Save') {
          window.dispatchEvent(
            new KeyboardEvent('keydown', { key: 's', metaKey: true, ctrlKey: true })
          );
        } else if (trigger === 'switch') store.setActiveFile(null);
        else if (trigger === 'blur') window.dispatchEvent(new Event('blur'));
        else if (trigger === 'close') store.closeFile('/test/file.ts');
        else await jest.advanceTimersByTimeAsync(1500);
      });
      expect(disk).toBe('external');
      expect(useIDEStore.getState().openFiles[0]).toMatchObject({
        content: 'my draft',
        isModified: true,
        diskConflict: { version: 'external' },
      });
      await act(async () => jest.advanceTimersByTimeAsync(60000));
      expect(mockSaveEditorFile).toHaveBeenCalledTimes(trigger === 'backoff' ? 2 : 1);
      expect(mockWriteFile).not.toHaveBeenCalled();
    }
  );

  it('keeps the original folder and dirty tab while switch is pending and after a veto', async () => {
    const workspace = { name: 'test', path: '/test' };
    useIDEStore.setState({ workspace });
    openTestFile({ isModified: true, content: 'my draft' });
    let finish!: (value: unknown) => void;
    mockSaveEditorFile.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        })
    );
    const switching = openWorkspaceByPath('/other');
    await act(async () => Promise.resolve());
    expect(useIDEStore.getState().workspace).toBe(workspace);
    finish({ conflict: { version: 'outside', content: 'external' } });
    await switching;
    expect(useIDEStore.getState().workspace).toBe(workspace);
    expect(useIDEStore.getState().openFiles[0]).toMatchObject({
      content: 'my draft',
      isModified: true,
    });
  });

  it('keeps a pending close mounted and cancels it after write failure', async () => {
    let fail!: (err: Error) => void;
    mockSaveEditorFile.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          fail = reject;
        })
    );
    openTestFile({ isModified: true });
    renderHook(() => useAutosave());
    act(() => useIDEStore.getState().closeFile('/test/file.ts'));
    expect(useIDEStore.getState().openFiles[0]).toMatchObject({ closeRequested: true });
    await act(async () => fail(new Error('disk full')));
    expect(useIDEStore.getState().openFiles[0]).toMatchObject({
      isModified: true,
      closeRequested: false,
    });
    await act(async () => jest.advanceTimersByTimeAsync(1600));
    expect(useIDEStore.getState().openFiles[0]).toMatchObject({ isModified: false });
  });

  it('retries uncertain publication only against the version verified by the backend', async () => {
    mockSaveEditorFile
      .mockResolvedValueOnce({ version: 'visible', warning: 'directory sync failed' })
      .mockResolvedValueOnce({ conflict: { version: 'later', content: 'outside' } });
    openTestFile();
    renderHook(() => useAutosave());
    act(() => useIDEStore.getState().updateFileContent('/test/file.ts', 'draft'));
    await act(async () => jest.advanceTimersByTimeAsync(1500));
    expect(useIDEStore.getState().openFiles[0]).toMatchObject({
      isModified: true,
      diskVersion: 'visible',
    });
    await act(async () => jest.advanceTimersByTimeAsync(60000));
    expect(mockSaveEditorFile.mock.calls.map((args) => args[4])).toEqual(['original', 'visible']);
    expect(useIDEStore.getState().openFiles[0]).toMatchObject({
      content: 'draft',
      isModified: true,
      diskConflict: { version: 'later' },
    });
  });

  it('should save file after idle timeout', async () => {
    openTestFile();
    renderHook(() => useAutosave());

    // Simulate content change
    act(() => {
      useIDEStore.getState().updateFileContent('/test/file.ts', 'modified');
    });

    // Advance past debounce
    act(() => {
      jest.advanceTimersByTime(1600);
    });

    // Wait for async WriteFile
    await act(async () => {
      await Promise.resolve();
    });

    expect(mockSaveEditorFile).toHaveBeenCalledWith(
      '/test/file.ts',
      'modified',
      'utf-8',
      'LF',
      'original'
    );
  });

  it('should clear modified flag after successful save', async () => {
    openTestFile();
    renderHook(() => useAutosave());

    act(() => {
      useIDEStore.getState().updateFileContent('/test/file.ts', 'modified');
    });

    act(() => {
      jest.advanceTimersByTime(1600);
    });

    await act(async () => {
      await Promise.resolve();
    });

    const file = useIDEStore.getState().openFiles[0];
    expect(file.isModified).toBe(false);
  });

  it('writes a newer buffer revision that arrives while a save is in flight', async () => {
    let resolveFirst!: (value: { version: string }) => void;
    mockSaveEditorFile
      .mockImplementationOnce(
        () =>
          new Promise<{ version: string }>((resolve) => {
            resolveFirst = resolve;
          })
      )
      .mockResolvedValueOnce({ version: 'second' });
    openTestFile();
    renderHook(() => useAutosave());

    act(() => useIDEStore.getState().updateFileContent('/test/file.ts', 'first edit'));
    act(() => jest.advanceTimersByTime(1600));
    await act(async () => Promise.resolve());
    expect(mockSaveEditorFile).toHaveBeenCalledTimes(1);

    act(() => useIDEStore.getState().updateFileContent('/test/file.ts', 'second edit'));
    await act(async () => {
      resolveFirst({ version: 'first' });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockSaveEditorFile).toHaveBeenCalledTimes(2);
    expect(mockSaveEditorFile.mock.calls[1][1]).toBe('second edit');
    expect(mockSaveEditorFile.mock.calls[1][4]).toBe('first');
    expect(useIDEStore.getState().openFiles[0].isModified).toBe(false);
  });

  it('should show toast on save failure', async () => {
    mockSaveEditorFile.mockRejectedValueOnce(new Error('Permission denied'));
    openTestFile();
    renderHook(() => useAutosave());

    act(() => {
      useIDEStore.getState().updateFileContent('/test/file.ts', 'modified');
    });

    act(() => {
      jest.advanceTimersByTime(1600);
    });

    await act(async () => {
      await Promise.resolve();
    });

    const toast = useIDEStore.getState().toast;
    expect(toast).not.toBeNull();
    expect(toast?.type).toBe('error');
    expect(toast?.message).toContain('Permission denied');
    expect(useIDEStore.getState().openFiles[0]).toMatchObject({
      content: 'modified',
      isModified: true,
    });
  });

  it('re-arms the debounce after a failed save so autosave keeps trying', async () => {
    // A transient failure (file locked, disk full) must not permanently
    // disable autosave: scheduling is transition-based (isModified false ->
    // true), and a failed save leaves the flag true, so without a re-arm no
    // later keystroke would ever schedule another save.
    mockSaveEditorFile.mockRejectedValueOnce(new Error('EBUSY'));
    openTestFile();
    renderHook(() => useAutosave());

    act(() => {
      useIDEStore.getState().updateFileContent('/test/file.ts', 'modified');
    });
    act(() => {
      jest.advanceTimersByTime(1600);
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(mockSaveEditorFile).toHaveBeenCalledTimes(1);

    // No further edits: the retry must fire on its own.
    act(() => {
      jest.advanceTimersByTime(1600);
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(mockSaveEditorFile).toHaveBeenCalledTimes(2);
    expect(useIDEStore.getState().openFiles[0].isModified).toBe(false);
  });

  it('should not save unmodified files', () => {
    openTestFile();
    renderHook(() => useAutosave());

    // No content change, just advance time
    act(() => {
      jest.advanceTimersByTime(5000);
    });

    expect(mockSaveEditorFile).not.toHaveBeenCalled();
  });

  it('should save dirty file when tab is closed before debounce fires', async () => {
    openTestFile();
    renderHook(() => useAutosave());

    // Modify file content (triggers debounce timer)
    act(() => {
      useIDEStore.getState().updateFileContent('/test/file.ts', 'unsaved changes');
    });

    // Close the tab before the debounce fires
    act(() => {
      useIDEStore.getState().closeFile('/test/file.ts');
    });

    // The save should happen immediately before removing the tab
    await act(async () => {
      await Promise.resolve();
    });

    expect(mockSaveEditorFile).toHaveBeenCalledWith(
      '/test/file.ts',
      'unsaved changes',
      'utf-8',
      'LF',
      'original'
    );
    expect(useIDEStore.getState().openFiles).toHaveLength(0);
  });
});
