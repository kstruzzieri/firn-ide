import { renderHook } from '@testing-library/react';
import { loadInitialEditorWordWrap, useEditorWordWrap, useIDEStore } from '../../stores/ideStore';

// #619: the editor's word wrap applies to every file and survives a restart,
// like the editor syntax theme. On unless the user turned it off.
const KEY = 'firn.editorWordWrap';

describe('editorWordWrap store slice', () => {
  beforeEach(() => {
    localStorage.clear();
    useIDEStore.setState({ editorWordWrap: true });
  });

  afterEach(() => {
    jest.restoreAllMocks();
    localStorage.clear();
  });

  it('toggles, persists each change and exposes it through the selector hook', () => {
    useIDEStore.getState().toggleEditorWordWrap();
    expect(useIDEStore.getState().editorWordWrap).toBe(false);
    expect(localStorage.getItem(KEY)).toBe('false');
    const { result, unmount } = renderHook(() => useEditorWordWrap());
    expect(result.current).toBe(false);
    unmount();

    useIDEStore.getState().toggleEditorWordWrap();
    expect(useIDEStore.getState().editorWordWrap).toBe(true);
    expect(localStorage.getItem(KEY)).toBe('true');
  });

  it('still toggles when storage refuses the write', () => {
    jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota');
    });
    useIDEStore.getState().toggleEditorWordWrap();
    expect(useIDEStore.getState().editorWordWrap).toBe(false);
  });
});

describe('loadInitialEditorWordWrap', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    localStorage.clear();
  });

  it('defaults to on when nothing is stored', () => {
    expect(loadInitialEditorWordWrap()).toBe(true);
  });

  it('reads a stored choice', () => {
    localStorage.setItem(KEY, 'false');
    expect(loadInitialEditorWordWrap()).toBe(false);
    localStorage.setItem(KEY, 'true');
    expect(loadInitialEditorWordWrap()).toBe(true);
  });

  it('falls back to on when storage throws', () => {
    jest.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('denied');
    });
    expect(loadInitialEditorWordWrap()).toBe(true);
  });
});

// A restart builds the store afresh, and it starts from the stored choice.
describe('a fresh store', () => {
  afterEach(() => localStorage.clear());

  it('starts with the stored choice', () => {
    localStorage.setItem(KEY, 'false');
    jest.isolateModules(() => {
      const fresh = require('../../stores/ideStore') as typeof import('../../stores/ideStore');
      expect(fresh.useIDEStore.getState().editorWordWrap).toBe(false);
    });
  });
});
