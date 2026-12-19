jest.mock('../../../../wails/bindings', () => ({
  LSPComplete: jest.fn(),
  LSPResolveCompletionItem: jest.fn(),
  LSPDefinition: jest.fn(),
  LSPHover: jest.fn(),
}));
jest.mock('../../../../utils/lspDocumentSync', () => ({
  flushLSPDocumentChange: jest.fn(() => Promise.resolve(false)),
}));

import { EditorState, StateField } from '@codemirror/state';
import { EditorView, runScopeHandlers, showTooltip, type Tooltip } from '@codemirror/view';
import { undo, undoDepth } from '@codemirror/commands';
import {
  createEditorExtensions,
  applyEditorTheme,
  applyEditorWordWrap,
  editorKeybindings,
  languageCompartment,
  withWordWrap,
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

describe('editor tooltips', () => {
  const tooltip = StateField.define<Tooltip>({
    create: () => ({ pos: 0, create: () => ({ dom: document.createElement('div') }) }),
    update: (value) => value,
    provide: (field) => showTooltip.from(field),
  });
  const makeView = (tooltipParent?: HTMLElement) =>
    new EditorView({
      parent: document.body,
      extensions: [
        createEditorExtensions({ filename: 'a.ts', filePath: '/a.ts', tooltipParent }),
        tooltip,
      ],
    });

  it('tooltips mount in the given parent', () => {
    const host = document.body.appendChild(document.createElement('div'));
    const view = makeView(host);
    try {
      expect(host.contains(document.querySelector('.cm-tooltip'))).toBe(true);
    } finally {
      view.destroy();
      host.remove();
    }
  });

  it('without a parent they mount in document.body outside the editor', () => {
    const view = makeView();
    try {
      const popup = document.querySelector('.cm-tooltip');
      expect(document.body.contains(popup)).toBe(true);
      expect(view.dom.contains(popup)).toBe(false);
    } finally {
      view.destroy();
    }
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
    jest.restoreAllMocks();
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

  // CodeMirror's own anchor keeps a pixel offset into the top line. When the
  // view starts inside a long wrapped line that then collapses to one row, that
  // offset lands many lines further down, so the first visible character is
  // pinned instead.
  const onScreen = (view: EditorView, contentTop: number) => {
    jest
      .spyOn(view.scrollDOM, 'getBoundingClientRect')
      .mockReturnValue(new DOMRect(0, 100, 600, 400));
    jest
      .spyOn(view.contentDOM, 'getBoundingClientRect')
      .mockReturnValue(new DOMRect(40, contentTop, 560, 4000));
    return jest.spyOn(view, 'posAtCoords').mockReturnValue(900);
  };

  it('keeps the first visible character at the top', () => {
    const view = makeView('x'.repeat(2000) + '\nshort');
    const posAtCoords = onScreen(view, -300);
    const scrollIntoView = jest.spyOn(EditorView, 'scrollIntoView');
    const dispatch = jest.spyOn(view, 'dispatch');

    applyEditorWordWrap(view, false);
    expect(posAtCoords).toHaveBeenCalledWith({ x: 41, y: 101 }, false);
    expect(scrollIntoView).toHaveBeenCalledWith(900, { y: 'start', x: 'start', yMargin: 0 });
    const pin = scrollIntoView.mock.results[0].value;
    expect(dispatch).toHaveBeenCalledWith({ effects: expect.arrayContaining([pin]) });
    expect(wraps(view)).toBe(false);
    view.destroy();
  });

  // Scrolled to the very top, the scroller's first pixels are the content's top
  // padding, where CodeMirror answers position 0 whatever the sideways scroll:
  // the sample is taken on the first row of text instead.
  it('samples below the top padding when scrolled to the top', () => {
    const view = makeView('x'.repeat(2000), false);
    const posAtCoords = onScreen(view, 108);
    applyEditorWordWrap(view, true);
    expect(posAtCoords).toHaveBeenCalledWith({ x: 41, y: 109 }, false);
    view.destroy();
  });

  // A tab cached under the other setting gets the current one before it is shown,
  // with no scroll of its own: its remembered position belongs to it.
  it('gives a stored state the other setting, keeping its document and history', () => {
    const state = EditorState.create({
      doc: 'a',
      extensions: createEditorExtensions({ filename: 'a.ts', filePath: '/a.ts' }),
    });
    const edited = state.update({
      changes: { from: 1, insert: 'b' },
      userEvent: 'input.type',
    }).state;
    const off = withWordWrap(edited, false);
    expect(wordWrapOf(off)).toBe(false);
    expect(off.doc).toBe(edited.doc);
    expect(off.selection.eq(edited.selection)).toBe(true);
    expect(undoDepth(off)).toBe(undoDepth(edited));
  });

  it('leaves the scroll alone while the editor is hidden behind a diff', () => {
    const view = makeView('x');
    const scrollIntoView = jest.spyOn(EditorView, 'scrollIntoView');
    applyEditorWordWrap(view, false);
    expect(wraps(view)).toBe(false);
    expect(scrollIntoView).not.toHaveBeenCalled();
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

// The macOS chord through CodeMirror's own key handling: CodeMirror reads the
// platform when it loads, so it is loaded afresh as a Mac. Option+Z arrives as
// the character it types, and must still type it.
describe('word wrap shortcut on macOS', () => {
  const platform = Object.getOwnPropertyDescriptor(Navigator.prototype, 'platform');

  afterEach(() => {
    if (platform) Object.defineProperty(Navigator.prototype, 'platform', platform);
    localStorage.clear();
  });

  it('toggles on Cmd+Option+Z and leaves Option+Z to type', () => {
    Object.defineProperty(Navigator.prototype, 'platform', {
      configurable: true,
      get: () => 'MacIntel',
    });
    jest.isolateModules(() => {
      const cmState = require('@codemirror/state') as typeof import('@codemirror/state');
      const cmView = require('@codemirror/view') as typeof import('@codemirror/view');
      const ext =
        require('../../../../components/Editor/codemirror/extensions') as typeof import('../../../../components/Editor/codemirror/extensions');
      const store =
        require('../../../../stores/ideStore') as typeof import('../../../../stores/ideStore');
      store.useIDEStore.setState({ editorWordWrap: true });
      const view = new cmView.EditorView({
        state: cmState.EditorState.create({
          doc: 'x',
          extensions: ext.createEditorExtensions({ filename: 'a.ts', filePath: '/a.ts' }),
        }),
      });
      const press = (init: KeyboardEventInit) =>
        cmView.runScopeHandlers(
          view,
          new KeyboardEvent('keydown', { key: 'Ω', code: 'KeyZ', keyCode: 90, ...init }),
          'editor'
        );

      expect(press({ altKey: true })).toBe(false);
      expect(store.useIDEStore.getState().editorWordWrap).toBe(true);
      expect(press({ altKey: true, metaKey: true })).toBe(true);
      expect(store.useIDEStore.getState().editorWordWrap).toBe(false);
      view.destroy();
    });
  });
});
