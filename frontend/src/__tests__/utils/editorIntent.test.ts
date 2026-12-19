import {
  beginEditorIntent,
  currentEditorTicket,
  editorIntentMayTakeFocus,
  filePickSince,
  filesRevealedSince,
  isEditorIntentCurrent,
  isEditorIntentSessionCurrent,
  markBackgroundActivation,
  noteFilesCollapse,
  noteFilesReveal,
  recordFilePick,
  startWorkspaceSession,
  takeBackgroundActivation,
} from '../../utils/editorIntent';

describe('editorIntent', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('a newer intent supersedes an older one', () => {
    const a = beginEditorIntent();
    const b = beginEditorIntent();
    expect(isEditorIntentCurrent(a)).toBe(false);
    expect(isEditorIntentCurrent(b)).toBe(true);
  });

  it('a new workspace session supersedes every intent', () => {
    const a = beginEditorIntent();
    startWorkspaceSession();
    expect(isEditorIntentCurrent(a)).toBe(false);
    expect(isEditorIntentSessionCurrent(a)).toBe(false);
  });

  it('an overtaken intent stays in its session', () => {
    const a = beginEditorIntent();
    beginEditorIntent();
    expect(isEditorIntentSessionCurrent(a)).toBe(true);
  });

  it('focus: allowed while focus stays at the origin or on body', () => {
    const button = document.createElement('button');
    const input = document.createElement('input');
    document.body.append(button, input);
    button.focus();
    const a = beginEditorIntent();
    expect(editorIntentMayTakeFocus(a)).toBe(true);
    button.blur();
    expect(editorIntentMayTakeFocus(a)).toBe(true);
    input.focus();
    expect(editorIntentMayTakeFocus(a)).toBe(false);
  });

  it('focus: an overtaken intent may not take focus', () => {
    const a = beginEditorIntent();
    beginEditorIntent();
    expect(editorIntentMayTakeFocus(a)).toBe(false);
  });

  it('file picks since a ticket', () => {
    const t = currentEditorTicket();
    expect(filePickSince(t)).toBeNull();
    const a = beginEditorIntent();
    recordFilePick(a, 'X');
    expect(filePickSince(t)).toBe('X');
    expect(filePickSince(a.ticket)).toBeNull();
  });

  it('Files reveals since a ticket', () => {
    const t = currentEditorTicket();
    expect(filesRevealedSince(t)).toBe(false);
    const a = beginEditorIntent();
    noteFilesReveal();
    expect(filesRevealedSince(t)).toBe(true);
    expect(filesRevealedSince(a.ticket)).toBe(false);
  });

  it('a Files collapse newer than the reveal cancels it, and a newer reveal wins again', () => {
    const t = currentEditorTicket();
    beginEditorIntent();
    noteFilesReveal();
    expect(filesRevealedSince(t)).toBe(true);
    beginEditorIntent();
    noteFilesCollapse();
    expect(filesRevealedSince(t)).toBe(false);
    beginEditorIntent();
    noteFilesReveal();
    expect(filesRevealedSince(t)).toBe(true);
  });

  it('a background activation is taken once', () => {
    markBackgroundActivation('A');
    expect(takeBackgroundActivation('A')).toBe(true);
    expect(takeBackgroundActivation('A')).toBe(false);
  });

  it('a newer intent voids a background activation', () => {
    markBackgroundActivation('A');
    beginEditorIntent();
    expect(takeBackgroundActivation('A')).toBe(false);
  });

  it('a background activation is for the file it was marked for', () => {
    markBackgroundActivation('A');
    expect(takeBackgroundActivation('B')).toBe(false);
  });

  it('a new workspace session voids a background activation', () => {
    markBackgroundActivation('A');
    startWorkspaceSession();
    expect(takeBackgroundActivation('A')).toBe(false);
  });
});
