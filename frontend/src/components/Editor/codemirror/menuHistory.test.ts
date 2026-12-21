import { history } from '@codemirror/commands';
import { EditorView } from '@codemirror/view';
import { focusedMenuHistory } from './menuHistory';

// macOS Edit > Undo is the native undo: action. WebKit replays it as a
// beforeinput historyUndo/historyRedo on the element that took the typing,
// which can be a hidden editor (#784).
describe('menu Undo and Redo go to the focused editor', () => {
  let hidden: EditorView;
  let front: EditorView;

  const make = (doc: string) =>
    new EditorView({ parent: document.body, doc, extensions: [focusedMenuHistory(), history()] });
  const type = (view: EditorView, text: string) =>
    view.dispatch({
      changes: { from: view.state.doc.length, insert: text },
      userEvent: 'input.type',
    });
  const menu = (view: EditorView, inputType: 'historyUndo' | 'historyRedo') => {
    const event = new InputEvent('beforeinput', { inputType, bubbles: true, cancelable: true });
    view.contentDOM.dispatchEvent(event);
    return event;
  };
  const focus = (view: EditorView) => view.contentDOM.focus();

  beforeEach(() => {
    hidden = make('hidden');
    front = make('front');
    type(hidden, 'Q');
    type(front, '7');
  });

  afterEach(() => {
    hidden.destroy();
    front.destroy();
    jest.restoreAllMocks();
  });

  it('an Undo aimed at a hidden editor undoes the focused one instead', () => {
    focus(front);
    const event = menu(hidden, 'historyUndo');
    expect(event.defaultPrevented).toBe(true);
    expect(hidden.state.doc.toString()).toBe('hiddenQ');
    expect(front.state.doc.toString()).toBe('front');
  });

  it('a Redo aimed at a hidden editor redoes the focused one instead', () => {
    focus(front);
    menu(front, 'historyUndo');
    expect(front.state.doc.toString()).toBe('front');
    menu(hidden, 'historyRedo');
    expect(hidden.state.doc.toString()).toBe('hiddenQ');
    expect(front.state.doc.toString()).toBe('front7');
  });

  it('with no editor focused, a menu Undo changes nothing', () => {
    const event = menu(hidden, 'historyUndo');
    expect(event.defaultPrevented).toBe(true);
    expect(hidden.state.doc.toString()).toBe('hiddenQ');
    expect(front.state.doc.toString()).toBe('front7');
  });

  it('the editor holding the cursor undoes even while the window reports no focus', () => {
    focus(front);
    jest.spyOn(document, 'hasFocus').mockReturnValue(false);
    expect(front.hasFocus).toBe(false);
    menu(front, 'historyUndo');
    expect(front.state.doc.toString()).toBe('front');
    expect(hidden.state.doc.toString()).toBe('hiddenQ');
  });

  it('with focus in a field inside an editor (its Find box), a menu Undo changes nothing', () => {
    const field = document.createElement('input');
    front.dom.appendChild(field);
    field.focus();
    menu(hidden, 'historyUndo');
    expect(hidden.state.doc.toString()).toBe('hiddenQ');
    expect(front.state.doc.toString()).toBe('front7');
  });

  it('the focused editor still undoes its own typing', () => {
    focus(front);
    menu(front, 'historyUndo');
    expect(front.state.doc.toString()).toBe('front');
    expect(hidden.state.doc.toString()).toBe('hiddenQ');
  });
});
