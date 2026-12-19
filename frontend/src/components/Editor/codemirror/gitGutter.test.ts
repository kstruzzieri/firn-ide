import { EditorView } from '@codemirror/view';
import { screen } from '@testing-library/react';
import { closeEditorPopups } from './extensions';
import { gitGutterExtension, setGitBaseline } from './gitGutter';

describe('Git hunk popup', () => {
  let view: EditorView;
  const baseline = 'old one\nold two';
  const popup = () => document.querySelector('.firn-git-hunk');

  beforeEach(() => {
    view = new EditorView({
      parent: document.body,
      doc: 'new one\nnew two',
      extensions: gitGutterExtension(),
    });
    view.dispatch({ effects: setGitBaseline.of(baseline) });
    // jsdom maps the gutter click to line 1. Both lines belong to the same hunk.
    const marker = view.dom.querySelector('.cm-gitGutterMarker')!;
    marker.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    expect(popup()).toBeInTheDocument();
  });

  afterEach(() => view.destroy());

  it('a baseline change closes the hunk popup', () => {
    view.dispatch({ effects: setGitBaseline.of('other') });
    expect(popup()).toBeNull();
  });

  it('closeEditorPopups closes the hunk popup', () => {
    closeEditorPopups(view);
    expect(popup()).toBeNull();
  });

  function expectIgnored(button: HTMLElement) {
    const before = view.state.doc;
    const onError = jest.fn((event: ErrorEvent) => event.preventDefault());
    window.addEventListener('error', onError);
    try {
      button.click();
      expect(onError).not.toHaveBeenCalled();
      expect(view.state.doc).toBe(before);
    } finally {
      window.removeEventListener('error', onError);
    }
  }

  describe.each([
    ['Revert', baseline],
    ['Revert Line', 'old one\nnew two'],
  ])('%s', (name, expected) => {
    it('applies the displayed change', () => {
      screen.getByRole('button', { name }).click();
      expect(view.state.doc.toString()).toBe(expected);
    });

    it('refuses a popup built from an older baseline', () => {
      const button = screen.getByRole('button', { name });
      view.dispatch({ effects: setGitBaseline.of('other') });
      expectIgnored(button);
    });

    it('refuses after the document got shorter', () => {
      const button = screen.getByRole('button', { name });
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: 'just one' } });
      expectIgnored(button);
    });
  });
});
