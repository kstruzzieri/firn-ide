jest.mock('../../../../wails/bindings', () => ({
  LSPComplete: jest.fn(),
  LSPResolveCompletionItem: jest.fn(),
  LSPDefinition: jest.fn(),
  LSPHover: jest.fn(),
}));
jest.mock('../../../../utils/lspDocumentSync', () => ({
  flushLSPDocumentChange: jest.fn(() => Promise.resolve(false)),
}));

import { EditorState } from '@codemirror/state';
import { EditorView, runScopeHandlers } from '@codemirror/view';
import { undo, undoDepth } from '@codemirror/commands';
import {
  createEditorExtensions,
  applyEditorTheme,
  applyEditorWordWrap,
  editorKeybindings,
  languageCompartment,
  wordWrapOf,
} from '../../../../components/Editor/codemirror/extensions';
import * as pythonHighlight from '../../../../components/Editor/codemirror/pythonHighlight';
import { useIDEStore } from '../../../../stores/ideStore';

describe('editor theme wiring', () => {
  it('createEditorExtensions accepts a syntaxThemeId', () => {
    const ext = createEditorExtensions({
      filename: 'a.ts',
      filePath: '/a.ts',
      syntaxThemeId: 'abyssal',
    });
    expect(Array.isArray(ext)).toBe(true);
    expect(ext.length).toBeGreaterThan(0);
  });

  it('starts without a language until the async loader resolves', () => {
    const state = EditorState.create({
      doc: 'const x = 1',
      extensions: createEditorExtensions({
        filename: 'a.ts',
        filePath: '/a.ts',
      }),
    });

    expect(languageCompartment.get(state)).toEqual([]);
  });

  it('applyEditorTheme reconfigures a live view without throwing', () => {
    const view = new EditorView({
      state: EditorState.create({
        doc: 'const x = 1',
        extensions: createEditorExtensions({
          filename: 'a.ts',
          filePath: '/a.ts',
          syntaxThemeId: 'glacier',
        }),
      }),
    });
    expect(() => applyEditorTheme(view, 'reef')).not.toThrow();
    view.destroy();
  });
});

// #619: wrapping sits in a compartment so the setting can change under an open
// file without rebuilding its state.
describe('word wrap compartment', () => {
  const makeView = (doc: string, wordWrap?: boolean) =>
    new EditorView({
      state: EditorState.create({
        doc,
        extensions: createEditorExtensions({ filename: 'a.ts', filePath: '/a.ts', wordWrap }),
      }),
    });
  const wraps = (view: EditorView) => view.contentDOM.classList.contains('cm-lineWrapping');

  afterEach(() => {
    useIDEStore.setState({ editorWordWrap: true });
    localStorage.clear();
  });

  it('wraps by default and leaves wrapping out when asked', () => {
    const on = makeView('x');
    const off = makeView('x', false);
    expect(wraps(on)).toBe(true);
    expect(wordWrapOf(on.state)).toBe(true);
    expect(wraps(off)).toBe(false);
    expect(wordWrapOf(off.state)).toBe(false);
    on.destroy();
    off.destroy();
  });

  it('reconfigures in place, keeping the document, selection and undo history', () => {
    const view = makeView('alpha beta');
    view.dispatch({ changes: { from: 10, insert: ' gamma' }, userEvent: 'input.type' });
    view.dispatch({ selection: { anchor: 2, head: 7 } });
    const before = view.state;

    applyEditorWordWrap(view, false);
    expect(wraps(view)).toBe(false);
    expect(wordWrapOf(view.state)).toBe(false);
    expect(view.state.doc).toBe(before.doc);
    expect(view.state.selection.eq(before.selection)).toBe(true);
    expect(undoDepth(view.state)).toBe(undoDepth(before));

    applyEditorWordWrap(view, true);
    expect(wraps(view)).toBe(true);
    expect(undo(view)).toBe(true);
    expect(view.state.doc.toString()).toBe('alpha beta');
    view.destroy();
  });

  it('toggles the setting from Alt+Z, which is Cmd+Option+Z on macOS', () => {
    // Option+Z types a character on Mac layouts (Ω, or ż on Polish Pro), so the
    // Mac chord adds Cmd and leaves Option+Z to type.
    expect(editorKeybindings).toContainEqual(
      expect.objectContaining({ key: 'Alt-z', mac: 'Mod-Alt-z' })
    );
    const view = makeView('x');
    const handled = runScopeHandlers(
      view,
      new KeyboardEvent('keydown', { key: 'z', code: 'KeyZ', keyCode: 90, altKey: true }),
      'editor'
    );
    expect(handled).toBe(true);
    expect(useIDEStore.getState().editorWordWrap).toBe(false);
    view.destroy();
  });
});

describe('Python highlight overlay', () => {
  afterEach(() => jest.restoreAllMocks());

  it.each([
    ['tool.py', true],
    ['Buffers.pyt', true],
    ['BUFFERS.PYT', true],
    ['types.pyi', true],
    ['a.ts', false],
  ])('%s gets the overlay: %s', (filename, expected) => {
    const overlay = jest.spyOn(pythonHighlight, 'pythonHighlightExtensions');

    createEditorExtensions({ filename, filePath: `/${filename}` });

    expect(overlay).toHaveBeenCalledTimes(expected ? 1 : 0);
  });
});
