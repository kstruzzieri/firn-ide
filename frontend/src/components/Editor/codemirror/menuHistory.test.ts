import { history } from '@codemirror/commands';
import { EditorView } from '@codemirror/view';
import { installMenuHistory } from '../../../utils/menuHistory';
import { focusedMenuHistory, runEditorHistory } from './menuHistory';

const handlers = new Map<string, (sentAt: number) => void>();
jest.mock('../../../wails/runtime', () => ({
  EventsOn: (name: string, cb: (sentAt: number) => void) => {
    handlers.set(name, cb);
    return () => handlers.delete(name);
  },
}));

// WebKit's own undo (the old Edit menu role, and still a text field's undo)
// replays as a beforeinput historyUndo/historyRedo on the element that took
// the typing, which can be a hidden editor (#784).
describe("WebKit's Undo and Redo go to the focused editor", () => {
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

// The macOS Edit menu's Undo and Redo are Firn's own items (#786): Go sends
// edit:undo / edit:redo to the window in front and the page routes by focus.
describe('Edit menu Undo and Redo follow focus', () => {
  let hidden: EditorView;
  let front: EditorView;
  let stop: () => void;
  const execCommand = jest.fn();
  const runMenuHistory = (kind: 'undo' | 'redo', sentAt = Date.now()) =>
    handlers.get(`edit:${kind}`)!(sentAt);

  const make = (doc: string) =>
    new EditorView({ parent: document.body, doc, extensions: [focusedMenuHistory(), history()] });
  const type = (view: EditorView, text: string) =>
    view.dispatch({
      changes: { from: view.state.doc.length, insert: text },
      userEvent: 'input.type',
    });
  const field = <K extends keyof HTMLElementTagNameMap>(
    tag: K,
    parent: HTMLElement = document.body
  ) => {
    const el = document.createElement(tag);
    parent.appendChild(el);
    return el;
  };
  const docs = () => [hidden.state.doc.toString(), front.state.doc.toString()];

  beforeAll(() => {
    // jsdom has no editing commands; WebKit's undo is what this stands for.
    Object.defineProperty(document, 'execCommand', { configurable: true, value: execCommand });
  });

  beforeEach(() => {
    execCommand.mockReset();
    stop = installMenuHistory(runEditorHistory);
    hidden = make('hidden');
    front = make('front');
    type(hidden, 'Q');
    type(front, '7');
  });

  afterEach(() => {
    stop();
    hidden.destroy();
    front.destroy();
    document.body.replaceChildren();
    jest.restoreAllMocks();
  });

  // #786's own steps: Undo in a file with nothing to undo must not spend
  // anything, so the next Undo in the file that was typed in still works.
  it('Undo in an editor with nothing to undo changes nothing, then the typed file undoes', () => {
    const blank = make('blank');
    blank.contentDOM.focus();
    runMenuHistory('undo');
    expect(execCommand).not.toHaveBeenCalled();
    expect([...docs(), blank.state.doc.toString()]).toEqual(['hiddenQ', 'front7', 'blank']);
    front.contentDOM.focus();
    runMenuHistory('undo');
    expect(docs()).toEqual(['hiddenQ', 'front']);
    runMenuHistory('redo');
    expect(docs()).toEqual(['hiddenQ', 'front7']);
    blank.destroy();
  });

  it("Undo in an editable element that is not an editor uses WebKit's undo", () => {
    const box = field('div');
    box.contentEditable = 'true';
    box.tabIndex = 0;
    // jsdom does not compute isContentEditable.
    Object.defineProperty(box, 'isContentEditable', { value: true });
    box.focus();
    runMenuHistory('undo');
    expect(execCommand.mock.calls).toEqual([['undo']]);
  });

  it('a command that arrives after focus has moved is dropped', () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000);
    front.contentDOM.focus();
    const sentAt = 2_000;
    now.mockReturnValue(3_000);
    hidden.contentDOM.focus();
    runMenuHistory('undo', sentAt);
    expect(docs()).toEqual(['hiddenQ', 'front7']);
    runMenuHistory('undo', 3_000);
    expect(docs()).toEqual(['hidden', 'front7']);
  });

  it("Undo in an editor runs its own undo, never WebKit's", () => {
    front.contentDOM.focus();
    runMenuHistory('undo');
    expect(docs()).toEqual(['hiddenQ', 'front']);
    expect(execCommand).not.toHaveBeenCalled();
  });

  it('Redo in an editor runs its own redo', () => {
    front.contentDOM.focus();
    runMenuHistory('undo');
    runMenuHistory('redo');
    expect(docs()).toEqual(['hiddenQ', 'front7']);
    expect(execCommand).not.toHaveBeenCalled();
  });

  it.each([
    ['a text input', () => field('input')],
    ['a search input', () => Object.assign(field('input'), { type: 'search' })],
    ['a textarea', () => field('textarea')],
    ['a field inside an editor (its Find box)', () => field('input', front.dom)],
  ])("Undo and Redo in %s use WebKit's undo for that field", (_name, make) => {
    make().focus();
    runMenuHistory('undo');
    runMenuHistory('redo');
    expect(execCommand.mock.calls).toEqual([['undo'], ['redo']]);
    expect(docs()).toEqual(['hiddenQ', 'front7']);
  });

  it.each([
    ['nothing', () => (document.activeElement as HTMLElement | null)?.blur()],
    ['a button', () => field('button').focus()],
    ['a checkbox', () => Object.assign(field('input'), { type: 'checkbox' }).focus()],
    ['a read-only textarea', () => Object.assign(field('textarea'), { readOnly: true }).focus()],
    ['a disabled input', () => Object.assign(field('input'), { disabled: true }).focus()],
    [
      "a terminal's hidden textarea",
      () => Object.assign(field('textarea'), { className: 'xterm-helper-textarea' }).focus(),
    ],
  ])('with focus on %s, Undo does nothing', (_name, focus) => {
    focus();
    runMenuHistory('undo');
    expect(execCommand).not.toHaveBeenCalled();
    expect(docs()).toEqual(['hiddenQ', 'front7']);
  });

  it('a satellite serves its text fields without an editor handler', () => {
    stop();
    stop = installMenuHistory();
    field('textarea').focus();
    runMenuHistory('undo');
    runMenuHistory('redo');
    expect(execCommand.mock.calls).toEqual([['undo'], ['redo']]);
  });

  it('removes both menu listeners when cleaned up', () => {
    expect(handlers.size).toBe(2);
    stop();
    expect(handlers.size).toBe(0);
  });
});
