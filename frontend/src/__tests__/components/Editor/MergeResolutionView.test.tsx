import fs from 'fs';
import path from 'path';
import { cssRule } from '../../helpers/cssRule';
import { StrictMode } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { MergeResolutionState } from '../../../components/Editor/codemirror';
import type { MergeResolutionEditor } from '../../../components/Editor/codemirror';
import type { ResolutionRefusalHandler } from '../../../components/Editor/codemirror';
import type { MergeSession, TextMergeSession } from '../../../stores/gitStore';

const controller = {
  view: { requestMeasure: jest.fn(), focus: jest.fn() },
  getResult: jest.fn(() => 'resolved result'),
  getState: jest.fn(() => ({
    activeIndex: 0,
    decisions: {},
    order: 'current-first',
  })),
  undo: jest.fn(() => true),
  redo: jest.fn(() => true),
  next: jest.fn(() => true),
  activate: jest.fn(() => true),
  reopen: jest.fn(() => true),
  setFrozen: jest.fn(),
  setTheme: jest.fn(),
  destroy: jest.fn(),
} as unknown as MergeResolutionEditor;
let syntaxThemeId = 'glacier';
let onStateChange: ((state: MergeResolutionState) => void) | undefined;
let onDocumentChanged: (() => void) | undefined;
let onResolutionRefused: ResolutionRefusalHandler | undefined;
const createMergeResolutionEditor = jest.fn(
  (
    _host: HTMLElement,
    _session: unknown,
    options: {
      onStateChange?: (state: MergeResolutionState) => void;
      onDocumentChanged?: () => void;
      onResolutionRefused?: ResolutionRefusalHandler;
      syntaxThemeId?: string;
    }
  ) => {
    onStateChange = options.onStateChange;
    onDocumentChanged = options.onDocumentChanged;
    onResolutionRefused = options.onResolutionRefused;
    return controller;
  }
);
const recordDecision = jest.fn();
const reopenDecision = jest.fn();
const selectMergeSide = jest.fn();
const mergeFinalizeAndStage = jest.fn(() => Promise.resolve(true));
const markMergeDirty = jest.fn();
const mergeOverwriteAndStage = jest.fn(() => Promise.resolve(true));
const applyMergeReload = jest.fn(() => Promise.resolve());
const acknowledgeMergeExternal = jest.fn();
const requestMergeClose = jest.fn();
const cancelMergeClose = jest.fn();
const confirmMergeClose = jest.fn();
/** The session the mocked store reports; the view reads it back after awaiting
 * a store action, so tests can model what the action did. */
let storeSession: MergeSession | null = null;
let storeAdvancePending = false;

// CodeMirror is ESM-only under Jest. The view contract is tested here without
// mounting it; mergeResolution.test.ts covers the real editor behavior.
jest.mock('../../../components/Editor/codemirror', () => ({
  createMergeResolutionEditor: (
    host: HTMLElement,
    session: unknown,
    options: {
      onStateChange?: (state: MergeResolutionState) => void;
      onDocumentChanged?: () => void;
      onResolutionRefused?: ResolutionRefusalHandler;
    }
  ) => createMergeResolutionEditor(host, session, options),
}));
jest.mock('../../../stores/gitStore', () => ({
  useGitStore: {
    getState: () => ({
      recordDecision,
      reopenDecision,
      selectMergeSide,
      mergeFinalizeAndStage,
      markMergeDirty,
      mergeOverwriteAndStage,
      applyMergeReload,
      acknowledgeMergeExternal,
      requestMergeClose,
      cancelMergeClose,
      confirmMergeClose,
      mergeSession: storeSession,
      mergeAdvancePending: storeAdvancePending,
    }),
  },
}));
jest.mock('../../../stores/ideStore', () => ({
  useEditorSyntaxTheme: () => syntaxThemeId,
}));

jest.mock('../../../wails/bindings', () => ({
  ...jest.requireActual('../../../wails/bindings'),
  GitConflictStages: jest.fn(),
  GitFileAtRev: jest.fn(),
}));

import { MergeResolutionView } from '../../../components/Editor/MergeResolutionView';
import { beginEditorIntent, isEditorIntentCurrent } from '../../../utils/editorIntent';
import { GitConflictStages, GitFileAtRev } from '../../../wails/bindings';
import { CancellablePromise } from '../../../wails/runtime';

const mockedStages = GitConflictStages as jest.MockedFunction<typeof GitConflictStages>;
const mockedFileAtRev = GitFileAtRev as jest.MockedFunction<typeof GitFileAtRev>;

/** jsdom has no top layer and no inertness. Model the one consequence the
 * focus assertions depend on: while a modal dialog is open and connected,
 * focus() on anything outside it is a no-op. One modal at a time; a browser
 * would exempt the topmost of a stack, which these tests never build. */
const modalDialogs = new Set<HTMLDialogElement>();
const nativeFocus = HTMLElement.prototype.focus;

beforeAll(() => {
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
    configurable: true,
    value(this: HTMLDialogElement) {
      this.setAttribute('open', '');
      modalDialogs.add(this);
    },
  });
  Object.defineProperty(HTMLDialogElement.prototype, 'close', {
    configurable: true,
    value(this: HTMLDialogElement) {
      this.removeAttribute('open');
      modalDialogs.delete(this);
    },
  });
  HTMLElement.prototype.focus = function focus(this: HTMLElement, options?: FocusOptions) {
    for (const dialog of modalDialogs) {
      if (dialog.isConnected && dialog.hasAttribute('open') && !dialog.contains(this)) return;
    }
    nativeFocus.call(this, options);
  };
});

afterAll(() => {
  HTMLElement.prototype.focus = nativeFocus;
});

/** jsdom has no close-request algorithm. Mirror the browser's: an Escape
 * keydown bubbles out of the open dialog, and only if nothing called
 * preventDefault on it does it become the dialog's `cancel` event. */
function pressEscapeInside(target: HTMLElement): KeyboardEvent {
  const keydown = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
  fireEvent(target, keydown);
  const dialog = target.closest('dialog');
  if (dialog && !keydown.defaultPrevented) {
    fireEvent(dialog, new Event('cancel', { cancelable: true }));
  }
  return keydown;
}

const textSession = {
  kind: 'text',
  path: 'src/conflict.ts',
  absPath: '/repo/src/conflict.ts',
  repoRoot: '/repo',
  labels: {
    operation: 'merge',
    ours: { label: 'current', hash: 'abc', subject: '' },
    theirs: { label: 'incoming', hash: 'def', subject: '' },
  },
  fileQueue: ['src/conflict.ts', 'src/next.ts'],
  requestRevision: 1,
  epoch: 1,
  fileWriteRevision: 1,
  content: '<<<<<<< current\nleft\n=======\nright\n>>>>>>> incoming\n',
  encoding: 'utf-8',
  lineEndings: 'lf',
  regions: [
    {
      index: 0,
      startLine: 1,
      endLine: 5,
      ours: ['left'],
      base: [],
      theirs: ['right'],
      hasBase: false,
      oursLabel: 'current',
      theirLabel: 'incoming',
    },
  ],
  decisions: {},
  readOnly: false,
} as unknown as TextMergeSession;

const sidesSession = {
  kind: 'sides',
  path: 'logo.png',
  absPath: '/repo/logo.png',
  repoRoot: '/repo',
  labels: {
    operation: 'merge',
    ours: { label: 'current', hash: 'abc', subject: '' },
    theirs: { label: 'incoming', hash: 'def', subject: '' },
  },
  fileQueue: ['logo.png'],
  requestRevision: 2,
  epoch: 1,
  fileWriteRevision: 1,
  stages: { path: 'logo.png', ours: { hash: 'abc', size: 1 }, binary: true },
} as unknown as MergeSession;

beforeEach(() => {
  jest.clearAllMocks();
  modalDialogs.clear();
  mockedStages.mockReset();
  mockedFileAtRev.mockReset();
  syntaxThemeId = 'glacier';
  onStateChange = undefined;
  onDocumentChanged = undefined;
  onResolutionRefused = undefined;
  storeSession = null;
  storeAdvancePending = false;
  applyMergeReload.mockImplementation(() => Promise.resolve());
});

describe('MergeResolutionView', () => {
  it('announces an EOF refusal without mutating and clears it after navigation, progress, or a new request', () => {
    const navigableSession = {
      ...textSession,
      regions: [...textSession.regions, { ...textSession.regions[0], index: 1 }],
    } as MergeSession;
    const { rerender } = render(<MergeResolutionView session={navigableSession} visible />);
    // Mounted empty before any refusal: a region inserted together with its
    // text reaches VoiceOver as created, not changed, and is not spoken.
    const refusal = screen.getByTestId('merge-refusal');
    const slot = refusal.parentElement as HTMLElement;
    expect(refusal).toHaveAttribute('role', 'alert');
    expect(refusal).toBeEmptyDOMElement();
    expect(slot.querySelector('svg')).toBeNull();

    act(() => onResolutionRefused?.('B', 'ambiguous-eof'));

    expect(screen.getByTestId('merge-refusal')).toBe(refusal);
    expect(refusal.parentElement).toBe(slot);
    expect(refusal).toHaveTextContent(/Take Both.*Current or Incoming/i);
    // The icon that replaced the amber bar (#697) sits beside the region, out
    // of the accessibility tree: the refusal's text already says it.
    expect(slot.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
    expect(refusal.querySelector('svg')).toBeNull();
    expect(recordDecision).not.toHaveBeenCalled();
    expect(reopenDecision).not.toHaveBeenCalled();
    expect(markMergeDirty).not.toHaveBeenCalled();

    act(() => onStateChange?.({ activeIndex: 1, decisions: {}, order: 'current-first' }));
    expect(refusal).toBeEmptyDOMElement();

    act(() => onResolutionRefused?.('M', 'ambiguous-eof'));
    expect(refusal).toHaveTextContent(/Edit manually.*Current or Incoming/i);

    act(() =>
      onStateChange?.({ activeIndex: null, decisions: { 0: 'C' }, order: 'current-first' })
    );
    expect(refusal).toBeEmptyDOMElement();

    act(() => onResolutionRefused?.('C', 'nonterminal-eof'));
    expect(refusal).toHaveTextContent(/Current.*not at the end.*Reopen/i);

    rerender(
      <MergeResolutionView
        session={{ ...navigableSession, requestRevision: 2 } as MergeSession}
        visible
      />
    );
    expect(refusal).toBeEmptyDOMElement();
  });

  it('mounts a text Result editor, reflects its decisions, and finalizes only its live document', async () => {
    render(<MergeResolutionView session={textSession} visible />);

    expect(screen.getByText('src/conflict.ts')).toBeInTheDocument();
    expect(screen.getByText('2 conflicted files remaining')).toBeInTheDocument();
    expect(screen.getByText('1 unresolved')).toBeInTheDocument();
    const unresolvedRail = screen.getByRole('button', { name: 'Conflict 1: unresolved' });
    expect(unresolvedRail).toHaveTextContent('1');
    expect(unresolvedRail).toHaveClass('active');
    expect(unresolvedRail).toHaveAttribute('aria-current', 'true');
    expect(unresolvedRail).not.toHaveAttribute('aria-pressed');
    expect(screen.getByRole('button', { name: 'Write & stage' })).toBeDisabled();
    expect(createMergeResolutionEditor).toHaveBeenCalledWith(
      expect.any(HTMLElement),
      textSession,
      expect.objectContaining({ onStateChange: expect.any(Function) })
    );

    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next unresolved' }));
    fireEvent.click(screen.getByRole('button', { name: 'Conflict 1: unresolved' }));
    expect(controller.undo).toHaveBeenCalled();
    expect(controller.next).toHaveBeenCalledWith(1);
    expect(controller.activate).toHaveBeenCalledWith(0);

    act(() =>
      onStateChange?.({ activeIndex: null, decisions: { 0: 'I' }, order: 'current-first' })
    );
    expect(recordDecision).toHaveBeenCalledWith(0, 'I');
    const enabledFinalize = screen.getByRole('button', { name: 'Write & stage' });
    expect(enabledFinalize).toBeEnabled();
    await act(async () => {
      fireEvent.click(enabledFinalize);
      await Promise.resolve();
    });
    // Task 8 turned the advance on: no options argument at all.
    expect(mergeFinalizeAndStage).toHaveBeenCalledWith('resolved result');
  });

  it('applies the active syntax theme and updates it without remounting the editor', () => {
    const { rerender } = render(<MergeResolutionView session={textSession} visible />);

    expect(createMergeResolutionEditor).toHaveBeenCalledWith(
      expect.any(HTMLElement),
      textSession,
      expect.objectContaining({ syntaxThemeId: 'glacier' })
    );
    expect(createMergeResolutionEditor).toHaveBeenCalledTimes(1);

    jest.mocked(controller.setTheme).mockClear();
    syntaxThemeId = 'abyssal';
    rerender(<MergeResolutionView session={textSession} visible />);

    expect(controller.setTheme).toHaveBeenCalledWith('abyssal');
    expect(createMergeResolutionEditor).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['C', 'Current'],
    ['I', 'Incoming'],
    ['B', 'Both'],
    ['M', 'Manual'],
  ] as const)(
    'names resolved %s rail entries as the Reopen action with their %s status',
    (_decision, word) => {
      render(<MergeResolutionView session={textSession} visible />);
      act(() =>
        onStateChange?.({ activeIndex: 0, decisions: { 0: _decision }, order: 'current-first' })
      );

      const rail = screen.getByRole('button', {
        name: `Reopen conflict 1 (currently ${word})`,
      });
      expect(rail).toHaveTextContent(_decision);
      expect(rail).toHaveAttribute('aria-current', 'true');
      expect(rail).not.toHaveAttribute('aria-pressed');
    }
  );

  it('renders whole-file sides from stage presence and finalizes only a selected side', async () => {
    const { rerender } = render(<MergeResolutionView session={sidesSession} visible />);

    expect(
      screen.getByRole('button', { name: 'CURRENT — current keeps this file' })
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'INCOMING — incoming deletes this file' })
    ).toBeInTheDocument();
    const finalize = screen.getByRole('button', { name: 'Write & stage' });
    expect(finalize).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: 'CURRENT — current keeps this file' }));
    expect(selectMergeSide).toHaveBeenCalledWith('ours');
    rerender(
      <MergeResolutionView
        session={{ ...sidesSession, selectedSide: 'ours' } as MergeSession}
        visible
      />
    );
    const enabledFinalize = screen.getByRole('button', { name: 'Write & stage' });
    expect(enabledFinalize).toBeEnabled();
    await act(async () => {
      fireEvent.click(enabledFinalize);
      await Promise.resolve();
    });
    expect(mergeFinalizeAndStage).toHaveBeenCalledWith();
  });

  it('freezes the text controller and blocks mutating controls while finalizing, then releases after failure', async () => {
    let finish: ((result: boolean) => void) | undefined;
    mergeFinalizeAndStage.mockReturnValueOnce(
      new Promise<boolean>((resolve) => {
        finish = resolve;
      })
    );
    render(
      <MergeResolutionView
        session={{ ...textSession, decisions: { 0: 'C' } } as MergeSession}
        visible
      />
    );
    act(() =>
      onStateChange?.({ activeIndex: null, decisions: { 0: 'C' }, order: 'current-first' })
    );

    // WebKit moves keyboard focus to <body> when the focused button becomes
    // disabled and does not give it back; the packaged app recorded a failed
    // Write & stage leaving focus on nothing. jsdom does not model that blur,
    // so this pins the cause: the pressed button stays focusable and focused,
    // aria-disabled while the write runs, and a second press does nothing.
    const finalize = screen.getByRole('button', { name: 'Write & stage' });
    finalize.focus();
    fireEvent.click(finalize);
    expect(finalize).toBeEnabled();
    expect(finalize).toHaveAttribute('aria-disabled', 'true');
    expect(finalize).toHaveFocus();
    fireEvent.click(finalize);
    expect(mergeFinalizeAndStage).toHaveBeenCalledTimes(1);
    expect(controller.setFrozen).toHaveBeenCalledWith(true);
    const undo = screen.getByRole('button', { name: 'Undo' });
    const next = screen.getByRole('button', { name: 'Next unresolved' });
    const rail = screen.getByRole('button', {
      name: 'Reopen conflict 1 (currently Current)',
    });
    expect(undo).toBeDisabled();
    expect(next).toBeDisabled();
    expect(rail).toBeDisabled();
    fireEvent.click(undo);
    fireEvent.click(next);
    fireEvent.click(rail);
    expect(controller.undo).not.toHaveBeenCalled();
    expect(controller.next).not.toHaveBeenCalled();
    expect(controller.activate).not.toHaveBeenCalled();

    await act(async () => {
      finish?.(false);
      await Promise.resolve();
    });
    expect(controller.setFrozen).toHaveBeenLastCalledWith(false);
    expect(screen.getByRole('button', { name: 'Write & stage' })).toBe(finalize);
    expect(finalize).not.toHaveAttribute('aria-disabled', 'true');
    expect(finalize).toHaveFocus();
    expect(undo).toBeEnabled();
    expect(next).toBeEnabled();
    expect(rail).toBeEnabled();
  });

  it('blocks side changes while finalizing and re-enables them after failure', async () => {
    let finish: ((result: boolean) => void) | undefined;
    mergeFinalizeAndStage.mockReturnValueOnce(
      new Promise<boolean>((resolve) => {
        finish = resolve;
      })
    );
    render(
      <MergeResolutionView
        session={{ ...sidesSession, selectedSide: 'ours' } as MergeSession}
        visible
      />
    );

    const current = screen.getByRole('button', { name: 'CURRENT — current keeps this file' });
    const incoming = screen.getByRole('button', {
      name: 'INCOMING — incoming deletes this file',
    });
    const finalize = screen.getByRole('button', { name: 'Write & stage' });
    finalize.focus();
    fireEvent.click(finalize);
    expect(current).toBeDisabled();
    expect(incoming).toBeDisabled();
    // Same focus pin as the text view: aria-disabled while the write runs.
    expect(finalize).toBeEnabled();
    expect(finalize).toHaveAttribute('aria-disabled', 'true');
    expect(finalize).toHaveFocus();
    fireEvent.click(finalize);
    expect(mergeFinalizeAndStage).toHaveBeenCalledTimes(1);
    fireEvent.click(incoming);
    expect(selectMergeSide).not.toHaveBeenCalled();

    await act(async () => {
      finish?.(false);
      await Promise.resolve();
    });
    expect(finalize).not.toHaveAttribute('aria-disabled', 'true');
    expect(finalize).toHaveFocus();
    expect(incoming).toBeEnabled();
    fireEvent.click(incoming);
    expect(selectMergeSide).toHaveBeenCalledWith('theirs');
  });

  it('rebuilds the Result controller when the session identity changes', async () => {
    const { rerender } = render(<MergeResolutionView session={textSession} visible />);
    act(() =>
      onStateChange?.({ activeIndex: null, decisions: { 0: 'C' }, order: 'current-first' })
    );

    rerender(
      <MergeResolutionView
        session={{ ...textSession, requestRevision: 2, decisions: { 0: 'C' } } as MergeSession}
        visible
      />
    );

    // A new request revision means a revalidation installed a whole new
    // session: its regions are positional, so the previous snapshot's live
    // document can never be carried over.
    expect(createMergeResolutionEditor).toHaveBeenCalledTimes(2);
    // The gate now follows the REBUILT controller, whose decisions are empty
    // again — the old controller's resolved state must not keep it enabled.
    expect(screen.getByRole('button', { name: 'Write & stage' })).toBeDisabled();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Write & stage' }));
      await Promise.resolve();
    });
    expect(mergeFinalizeAndStage).not.toHaveBeenCalled();
  });

  it('keeps the live Result controller across a failed-stage baseline rebase', async () => {
    const { rerender } = render(<MergeResolutionView session={textSession} visible />);
    act(() =>
      onStateChange?.({ activeIndex: null, decisions: { 0: 'C' }, order: 'current-first' })
    );

    rerender(
      <MergeResolutionView
        session={
          {
            ...textSession,
            content: (textSession as { content: string }).content + '\nrebased baseline',
            fileWriteRevision: 2,
            decisions: { 0: 'C' },
          } as MergeSession
        }
        visible
      />
    );

    expect(createMergeResolutionEditor).toHaveBeenCalledTimes(1);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Write & stage' }));
      await Promise.resolve();
    });
    // Task 8 turned the advance on: no options argument at all.
    expect(mergeFinalizeAndStage).toHaveBeenCalledWith('resolved result');
  });

  it('rebuilds the Result controller for a new snapshot at the same path', () => {
    const { rerender } = render(<MergeResolutionView session={textSession} visible />);
    const newRegions = [...(textSession as { regions: unknown[] }).regions];
    const newLabels = { ...(textSession as { labels: object }).labels };

    rerender(
      <MergeResolutionView
        session={
          {
            ...textSession,
            regions: newRegions,
            labels: newLabels,
            // A fresh snapshot is always installed as a new session identity.
            requestRevision: 7,
          } as MergeSession
        }
        visible
      />
    );

    expect(createMergeResolutionEditor).toHaveBeenCalledTimes(2);
  });

  it('explains why a non-lossless text session is read-only', () => {
    render(
      <MergeResolutionView
        session={
          {
            ...textSession,
            encoding: 'UTF-16LE',
            lineEndings: 'CRLF',
            readOnly: true,
          } as MergeSession
        }
        visible
      />
    );

    expect(screen.getByText(/UTF-16LE.*CRLF.*losslessly/i)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Write & stage' })).toBeDisabled();
  });

  it('announces decisions and reopens through the live region', () => {
    render(<MergeResolutionView session={textSession} visible />);
    const status = screen.getByText('1 conflict unresolved.');
    expect(status).toHaveAttribute('role', 'status');

    act(() => onStateChange?.({ activeIndex: 0, decisions: { 0: 'C' }, order: 'current-first' }));
    expect(status).toHaveTextContent('Conflict 1 resolved: took current. 0 unresolved.');

    act(() => onStateChange?.({ activeIndex: 0, decisions: {}, order: 'current-first' }));
    expect(status).toHaveTextContent('Conflict 1 reopened. 1 unresolved.');
  });

  it('resets the announcement to the new file summary when the session advances', () => {
    const { rerender } = render(<MergeResolutionView session={textSession} visible />);
    const status = screen.getByText('1 conflict unresolved.');
    act(() => onStateChange?.({ activeIndex: 0, decisions: { 0: 'C' }, order: 'current-first' }));
    expect(status).toHaveTextContent('Conflict 1 resolved: took current. 0 unresolved.');

    // Advance to a different file — fresh regions/labels identities rebuild the editor.
    const nextSession = {
      ...textSession,
      path: 'src/next.ts',
      requestRevision: 99,
      regions: [...(textSession as { regions: unknown[] }).regions],
      labels: { ...(textSession as { labels: object }).labels },
    } as MergeSession;
    rerender(<MergeResolutionView session={nextSession} visible />);

    // The previous file's "resolved" message must not linger; the new file's
    // summary is announced instead.
    expect(status).toHaveTextContent('1 conflict unresolved.');
  });

  it.each([false, true])(
    'defers a reloaded count until focus settles, including an unchanged count (%s)',
    (unchangedCount) => {
      jest.useFakeTimers();
      try {
        const { rerender } = render(<MergeResolutionView session={textSession} visible />);
        const status = screen.getByText('1 conflict unresolved.');
        if (!unchangedCount) {
          act(() =>
            onStateChange?.({ activeIndex: 0, decisions: { 0: 'C' }, order: 'current-first' })
          );
        }

        rerender(<MergeResolutionView session={{ ...textSession, requestRevision: 2 }} visible />);
        expect(status).toBeEmptyDOMElement();
        act(() => jest.advanceTimersByTime(399));
        expect(status).toBeEmptyDOMElement();
        act(() => jest.advanceTimersByTime(1));
        expect(status).toHaveTextContent('1 conflict unresolved.');
      } finally {
        jest.useRealTimers();
      }
    }
  );

  it('does not let a delayed reload count overwrite a newer merge decision', () => {
    jest.useFakeTimers();
    try {
      const { rerender } = render(<MergeResolutionView session={textSession} visible />);
      const status = screen.getByText('1 conflict unresolved.');
      rerender(<MergeResolutionView session={{ ...textSession, requestRevision: 2 }} visible />);
      expect(status).toBeEmptyDOMElement();

      act(() => onStateChange?.({ activeIndex: 0, decisions: { 0: 'C' }, order: 'current-first' }));
      expect(status).toHaveTextContent('Conflict 1 resolved: took current. 0 unresolved.');
      act(() => jest.advanceTimersByTime(400));
      expect(status).toHaveTextContent('Conflict 1 resolved: took current. 0 unresolved.');
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('MergeResolutionView rail reopen', () => {
  it('reopens a resolved conflict from the rail and surfaces a jump-back button', () => {
    render(<MergeResolutionView session={textSession} visible />);
    act(() => onStateChange?.({ activeIndex: 0, decisions: { 0: 'C' }, order: 'current-first' }));
    expect(screen.queryByRole('button', { name: /go to it/i })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Reopen conflict 1 (currently Current)' }));
    expect(controller.reopen).toHaveBeenCalledWith(0);

    // The real editor would fire onStateChange after the reopen transaction; here
    // we drive it explicitly to the reopened state.
    act(() => onStateChange?.({ activeIndex: 0, decisions: {}, order: 'current-first' }));
    expect(
      screen.getByRole('button', { name: 'Conflict 1 reopened — go to it' })
    ).toBeInTheDocument();
  });

  it('jump-back activates the reopened conflict and then hides itself', () => {
    render(<MergeResolutionView session={textSession} visible />);
    act(() => onStateChange?.({ activeIndex: 0, decisions: { 0: 'C' }, order: 'current-first' }));
    fireEvent.click(screen.getByRole('button', { name: 'Reopen conflict 1 (currently Current)' }));
    act(() => onStateChange?.({ activeIndex: 0, decisions: {}, order: 'current-first' }));

    fireEvent.click(screen.getByRole('button', { name: 'Conflict 1 reopened — go to it' }));
    expect(controller.activate).toHaveBeenCalledWith(0);
    expect(screen.queryByRole('button', { name: /go to it/i })).not.toBeInTheDocument();
  });

  it('activating an unresolved rail entry does not reopen or surface the jump button', () => {
    render(<MergeResolutionView session={textSession} visible />);
    fireEvent.click(screen.getByRole('button', { name: 'Conflict 1: unresolved' }));

    expect(controller.activate).toHaveBeenCalledWith(0);
    expect(controller.reopen).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: /go to it/i })).not.toBeInTheDocument();
  });

  it('clears the jump affordance when the session advances to another file', () => {
    const { rerender } = render(<MergeResolutionView session={textSession} visible />);
    act(() => onStateChange?.({ activeIndex: 0, decisions: { 0: 'C' }, order: 'current-first' }));
    fireEvent.click(screen.getByRole('button', { name: 'Reopen conflict 1 (currently Current)' }));
    act(() => onStateChange?.({ activeIndex: 0, decisions: {}, order: 'current-first' }));
    expect(screen.getByRole('button', { name: /go to it/i })).toBeInTheDocument();

    // Advance to a different file. Fresh regions/labels identities force the
    // editor-create effect (keyed on [session.labels, session.regions]) to rebuild;
    // the stale jump target must not survive into the untouched next file.
    const nextSession = {
      ...textSession,
      path: 'src/next.ts',
      requestRevision: 99,
      regions: [...(textSession as { regions: unknown[] }).regions],
      labels: { ...(textSession as { labels: object }).labels },
    } as MergeSession;
    rerender(<MergeResolutionView session={nextSession} visible />);

    expect(screen.queryByRole('button', { name: /go to it/i })).not.toBeInTheDocument();
  });
});

describe('MergeResolutionView base strip', () => {
  it('keeps a polite live region mounted and announces loading', () => {
    mockedStages.mockReturnValue(new CancellablePromise<never>(() => undefined));

    render(<MergeResolutionView session={textSession} visible />);
    const toggle = screen.getByRole('button', { name: 'Show base (common ancestor)' });
    const liveRegion = toggle.parentElement?.querySelector('[aria-live="polite"]');

    expect(liveRegion).toBeInTheDocument();
    expect(liveRegion).toBeEmptyDOMElement();
    fireEvent.click(toggle);
    expect(liveRegion).toHaveTextContent('Loading base…');
  });

  it('toggles a focusable base region and reuses successfully loaded content', async () => {
    mockedStages.mockResolvedValue({
      path: 'src/conflict.ts',
      base: { hash: 'abc', size: 12 },
      binary: false,
    } as never);
    mockedFileAtRev.mockResolvedValue({
      content: 'ancestor\n',
      binary: false,
      truncated: false,
    } as never);

    render(<MergeResolutionView session={textSession} visible />);
    const show = screen.getByRole('button', { name: 'Show base (common ancestor)' });
    expect(show).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(show);

    const hide = await screen.findByRole('button', { name: 'Hide base (common ancestor)' });
    expect(hide).toHaveAttribute('aria-expanded', 'true');
    const baseRegion = await screen.findByRole('region', {
      name: 'Base version, read-only',
    });
    expect(baseRegion).toHaveTextContent('ancestor');
    expect(baseRegion).toHaveAttribute('tabindex', '0');
    baseRegion.focus();
    expect(baseRegion).toHaveFocus();
    expect(hide.parentElement?.querySelector('[aria-live="polite"]')).toHaveTextContent(
      'Base version loaded.'
    );
    expect(mockedFileAtRev).toHaveBeenCalledWith('/repo', ':1', 'src/conflict.ts');

    fireEvent.click(hide);
    expect(screen.getByRole('button', { name: 'Show base (common ancestor)' })).toHaveAttribute(
      'aria-expanded',
      'false'
    );
    expect(
      screen.queryByRole('region', { name: 'Base version, read-only' })
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Show base (common ancestor)' }));
    expect(
      await screen.findByRole('region', { name: 'Base version, read-only' })
    ).toHaveTextContent('ancestor');
    expect(mockedStages).toHaveBeenCalledTimes(1);
    expect(mockedFileAtRev).toHaveBeenCalledTimes(1);
  });

  it('retries a transient base error from the collapsed Show control', async () => {
    mockedStages.mockRejectedValueOnce(new Error('network unavailable')).mockResolvedValueOnce({
      path: 'src/conflict.ts',
      base: { hash: 'abc', size: 12 },
      binary: false,
    } as never);
    mockedFileAtRev.mockResolvedValue({
      content: 'ancestor\n',
      binary: false,
      truncated: false,
    } as never);

    render(<MergeResolutionView session={textSession} visible />);
    fireEvent.click(screen.getByRole('button', { name: 'Show base (common ancestor)' }));

    const error = await screen.findByText('Could not read the base version: network unavailable');
    expect(error).toHaveAttribute('aria-live', 'polite');
    const retry = screen.getByRole('button', { name: 'Show base (common ancestor)' });
    expect(retry).toHaveAttribute('aria-expanded', 'false');

    fireEvent.click(retry);
    expect(
      await screen.findByRole('region', { name: 'Base version, read-only' })
    ).toHaveTextContent('ancestor');
    expect(mockedStages).toHaveBeenCalledTimes(2);
    expect(mockedFileAtRev).toHaveBeenCalledTimes(1);
  });

  it('clears expanded base content when the session identity changes', async () => {
    mockedStages.mockResolvedValue({
      path: 'src/conflict.ts',
      base: { hash: 'abc', size: 12 },
      binary: false,
    } as never);
    mockedFileAtRev
      .mockResolvedValueOnce({
        content: 'old ancestor\n',
        binary: false,
        truncated: false,
      } as never)
      .mockResolvedValueOnce({
        content: 'fresh ancestor\n',
        binary: false,
        truncated: false,
      } as never);

    const { rerender } = render(<MergeResolutionView session={textSession} visible />);
    fireEvent.click(screen.getByRole('button', { name: 'Show base (common ancestor)' }));
    expect(
      await screen.findByRole('region', { name: 'Base version, read-only' })
    ).toHaveTextContent('old ancestor');

    rerender(
      <MergeResolutionView
        session={{ ...textSession, requestRevision: 2 } as MergeSession}
        visible
      />
    );
    expect(screen.getByRole('button', { name: 'Show base (common ancestor)' })).toHaveAttribute(
      'aria-expanded',
      'false'
    );
    expect(
      screen.queryByRole('region', { name: 'Base version, read-only' })
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Show base (common ancestor)' }));
    expect(
      await screen.findByRole('region', { name: 'Base version, read-only' })
    ).toHaveTextContent('fresh ancestor');
  });

  it('explains an absent base instead of showing an empty pane', async () => {
    mockedStages.mockResolvedValue({ path: 'src/conflict.ts', binary: false } as never);

    render(<MergeResolutionView session={textSession} visible />);
    fireEvent.click(screen.getByRole('button', { name: /show base/i }));

    await waitFor(() =>
      expect(
        screen.getByText('No common ancestor — this file was added on both sides.')
      ).toHaveAttribute('aria-live', 'polite')
    );
    expect(mockedFileAtRev).not.toHaveBeenCalled();
  });

  it('explains a base blob that exists but is empty (never an empty pane)', async () => {
    mockedStages.mockResolvedValue({
      path: 'src/conflict.ts',
      base: { hash: 'abc', size: 0 },
      binary: false,
    } as never);
    mockedFileAtRev.mockResolvedValue({ content: '', binary: false, truncated: false } as never);

    render(<MergeResolutionView session={textSession} visible />);
    fireEvent.click(screen.getByRole('button', { name: /show base/i }));

    await waitFor(() =>
      expect(
        screen.getByText('The common ancestor version of this file was empty.')
      ).toBeInTheDocument()
    );
  });

  it('explains a binary base', async () => {
    mockedStages.mockResolvedValue({
      path: 'src/conflict.ts',
      base: { hash: 'abc', size: 99 },
      binary: false,
    } as never);
    mockedFileAtRev.mockResolvedValue({ content: '', binary: true, truncated: false } as never);

    render(<MergeResolutionView session={textSession} visible />);
    fireEvent.click(screen.getByRole('button', { name: /show base/i }));

    await waitFor(() =>
      expect(screen.getByText('Base version is binary — nothing to show.')).toBeInTheDocument()
    );
  });

  it('explains a truncated base', async () => {
    mockedStages.mockResolvedValue({
      path: 'src/conflict.ts',
      base: { hash: 'abc', size: 9_000_000 },
      binary: false,
    } as never);
    mockedFileAtRev.mockResolvedValue({ content: '', binary: false, truncated: true } as never);

    render(<MergeResolutionView session={textSession} visible />);
    fireEvent.click(screen.getByRole('button', { name: /show base/i }));

    await waitFor(() =>
      expect(screen.getByText('Base version is too large to display.')).toBeInTheDocument()
    );
  });
});

describe('MergeResolutionView external-change notice', () => {
  const withExternal = (
    base: MergeSession,
    external: Record<string, unknown>,
    over: Record<string, unknown> = {}
  ) => ({ ...base, external, ...over }) as unknown as MergeSession;

  const worktreeChange = (over: Record<string, unknown> = {}) =>
    withExternal(
      textSession,
      { kind: 'changed', hidden: false, scope: 'worktree', observedVersion: 'v1:moved' },
      over
    );
  const conflictChange = () =>
    withExternal(textSession, {
      kind: 'changed',
      hidden: false,
      scope: 'conflict',
      observedVersion: 'v1:restaged',
    });
  const resolvedOutside = () =>
    withExternal(textSession, {
      kind: 'resolved-outside',
      message: 'src/conflict.ts is no longer conflicted — it was resolved outside Firn.',
    });
  const checkFailed = () =>
    withExternal(textSession, {
      kind: 'check-failed',
      message: 'Could not check src/conflict.ts for outside changes: git exploded.',
    });

  // WebKit posts AXLiveRegionCreated, not AXLiveRegionChanged, for a live
  // region inserted together with its text, and VoiceOver says nothing; the
  // packaged app recorded that for "a.txt changed outside Firn". jsdom has no
  // accessibility tree, so this pins the cause: the notice's polite and
  // assertive regions are mounted before a notice arrives and stay the same
  // elements, and the class added with a notice never sets display.
  it.each([
    ['text', textSession],
    ['sides', sidesSession],
  ])(
    'mounts the notice regions before a notice arrives, under a slot whose display is fixed (%s)',
    (_renderer, base) => {
      const { rerender } = render(<MergeResolutionView session={base} visible />);
      const notice = screen.getByTestId('merge-notice');
      const slot = notice.parentElement as HTMLElement;
      const polite = within(notice).getByRole('status');
      const assertive = within(notice).getByRole('alert');
      expect(notice.textContent).toBe('');
      expect(slot).toHaveClass('noticeSlot');
      expect(slot.querySelector('svg')).toBeNull();

      rerender(
        <MergeResolutionView
          session={withExternal(base, {
            kind: 'changed',
            hidden: false,
            scope: 'worktree',
            observedVersion: 'v1:moved',
          })}
          visible
        />
      );
      expect(screen.getByTestId('merge-notice').parentElement).toBe(slot);
      expect(within(notice).getByRole('status')).toBe(polite);
      expect(polite).toHaveTextContent('changed outside Firn');
      expect(slot).toHaveClass('noticeSlot', 'notice');
      // The icon that replaced the amber bar (#697) is the regions' sibling,
      // never their wrapper, and stays out of the accessibility tree.
      expect(slot.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
      expect(notice.querySelector('svg')).toBeNull();

      rerender(
        <MergeResolutionView
          session={withExternal(base, {
            kind: 'resolved-outside',
            message: 'src/conflict.ts is no longer conflicted — it was resolved outside Firn.',
          })}
          visible
        />
      );
      expect(within(notice).getByRole('alert')).toBe(assertive);
      expect(assertive).toHaveTextContent('resolved outside Firn');
      expect(polite.textContent).toBe('');
      expect(slot).toHaveClass('noticeSlot', 'notice');

      const css = fs.readFileSync(
        path.resolve(__dirname, '../../../components/Editor/MergeResolutionView.module.css'),
        'utf8'
      );
      expect(cssRule(css, '.noticeSlot')).toMatch(/display:\s*flex/);
      expect(cssRule(css, '.notice')).not.toMatch(/display/);
      expect(cssRule(css, '.notice')).not.toMatch(/border-left/);
    }
  );

  // WebKit moves keyboard focus to <body> when the focused button becomes
  // disabled and does not return it; the packaged app recorded Reload losing
  // focus as soon as it was pressed. jsdom does not model that blur, so this
  // pins the cause: Reload is aria-disabled while the reload runs, not disabled.
  it('keeps Reload focusable while its reload is in flight', () => {
    render(<MergeResolutionView session={worktreeChange({ reloadPending: true })} visible />);

    const reload = screen.getByRole('button', { name: /reload/i });
    expect(reload).toBeEnabled();
    expect(reload).toHaveAttribute('aria-disabled', 'true');
  });

  it('offers Reload and Keep working for a worktree-scoped change as a polite notice', () => {
    render(<MergeResolutionView session={worktreeChange()} visible />);

    const notice = screen.getByTestId('merge-notice');
    expect(within(notice).getByRole('status')).toHaveTextContent('changed outside Firn');
    // The actions are siblings of the live region, not read as part of it.
    expect(notice.querySelector('button')).toBeNull();
    expect(screen.getByRole('button', { name: /reload/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /keep working/i })).toBeInTheDocument();
  });

  it('makes a conflict-scoped change Reload-only', () => {
    render(<MergeResolutionView session={conflictChange()} visible />);

    expect(screen.getByTestId('merge-notice')).toHaveTextContent(
      'Current and Incoming no longer match what you reviewed'
    );
    expect(screen.getByRole('button', { name: /reload/i })).toBeInTheDocument();
    // Acknowledging it would hide the fact that the sides changed meaning.
    expect(screen.queryByRole('button', { name: /keep working/i })).toBeNull();
  });

  it('hides an acknowledged worktree notice without hiding the surface', () => {
    render(
      <MergeResolutionView
        session={withExternal(textSession, {
          kind: 'changed',
          hidden: true,
          scope: 'worktree',
          observedVersion: 'v1:moved',
        })}
        visible
      />
    );

    expect(screen.getByTestId('merge-notice').textContent).toBe('');
    expect(screen.getByLabelText(/merge resolution for/i)).toBeInTheDocument();
  });

  it('keeps working through the store and returns focus to the Result', () => {
    render(<MergeResolutionView session={worktreeChange()} visible />);

    fireEvent.click(screen.getByRole('button', { name: /keep working/i }));

    expect(acknowledgeMergeExternal).toHaveBeenCalledTimes(1);
    expect(controller.view.focus).toHaveBeenCalled();
  });

  it('reloads through the store and focuses the Result when the notice clears', async () => {
    storeSession = worktreeChange();
    render(<MergeResolutionView session={worktreeChange()} visible />);
    applyMergeReload.mockImplementation(() => {
      storeSession = textSession; // the swap cleared the notice
      return Promise.resolve();
    });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /reload/i }));
    });

    expect(applyMergeReload).toHaveBeenCalledTimes(1);
    expect(controller.view.focus).toHaveBeenCalled();
  });

  it.each([
    { rebuild: false, decideBeforeCompletion: false },
    { rebuild: true, decideBeforeCompletion: false },
    { rebuild: true, decideBeforeCompletion: true },
  ])(
    'settles Reload after final focus without replacing a newer decision (%j)',
    async ({ rebuild, decideBeforeCompletion }) => {
      jest.useFakeTimers();
      try {
        storeSession = worktreeChange();
        let finish!: () => void;
        applyMergeReload.mockReturnValue(new Promise<void>((resolve) => (finish = resolve)));
        const { rerender } = render(<MergeResolutionView session={storeSession} visible />);
        const status = screen.getByText('1 conflict unresolved.');
        fireEvent.click(screen.getByRole('button', { name: /reload/i }));
        // The store installs its replacement before awaiting its final read.
        storeSession = {
          ...textSession,
          requestRevision: rebuild ? 2 : textSession.requestRevision,
        };
        rerender(<MergeResolutionView session={storeSession} visible />);
        act(() => jest.advanceTimersByTime(1000));
        expect(status).toBeEmptyDOMElement();

        const decision = 'Conflict 1 resolved: took current. 0 unresolved.';
        if (decideBeforeCompletion) {
          act(() =>
            onStateChange?.({ activeIndex: 0, decisions: { 0: 'C' }, order: 'current-first' })
          );
          storeSession = { ...storeSession, decisions: { 0: 'C' } };
          expect(status).toHaveTextContent(decision);
        }

        await act(async () => finish());
        expect(controller.view.focus).toHaveBeenCalled();
        if (decideBeforeCompletion) {
          act(() => jest.advanceTimersByTime(400));
          expect(status).toHaveTextContent(decision);
          return;
        }
        expect(status).toBeEmptyDOMElement();
        act(() => jest.advanceTimersByTime(399));
        expect(status).toBeEmptyDOMElement();
        act(() => jest.advanceTimersByTime(1));
        expect(status).toHaveTextContent('1 conflict unresolved.');
      } finally {
        jest.useRealTimers();
      }
    }
  );

  it('keeps focus on the action when a reload leaves a notice behind', async () => {
    storeSession = worktreeChange();
    render(<MergeResolutionView session={worktreeChange()} visible />);
    applyMergeReload.mockImplementation(() => Promise.resolve()); // notice survives

    const reload = screen.getByRole('button', { name: /reload/i });
    await act(async () => {
      fireEvent.click(reload);
    });

    expect(reload).toHaveFocus();
    expect(controller.view.focus).not.toHaveBeenCalled();
  });

  it('announces resolved-outside as an alert and closes through the guard', () => {
    render(<MergeResolutionView session={resolvedOutside()} visible />);

    expect(screen.getByTestId('merge-notice')).toHaveTextContent('resolved outside Firn');
    fireEvent.click(screen.getByRole('button', { name: /^close$/i }));
    // Never closeMergeResolution directly: a touched session still gets its
    // discard confirmation.
    expect(requestMergeClose).toHaveBeenCalledTimes(1);
  });

  it("the resolved-outside notice's Close supersedes an earlier action (#772)", () => {
    render(<MergeResolutionView session={resolvedOutside()} visible />);
    const earlier = beginEditorIntent();

    fireEvent.click(screen.getByRole('button', { name: /^close$/i }));

    expect(isEditorIntentCurrent(earlier)).toBe(false);
  });

  it('offers Retry for a failed check and blocks finalizing', () => {
    render(<MergeResolutionView session={checkFailed()} visible />);
    act(() =>
      onStateChange?.({ activeIndex: null, decisions: { 0: 'C' }, order: 'current-first' })
    );

    expect(screen.getByTestId('merge-notice')).toHaveTextContent('Could not check');
    expect(screen.getByRole('button', { name: /retry/i })).toBeInTheDocument();
    // Every conflict is resolved, yet an unverifiable session must not write.
    expect(screen.getByRole('button', { name: 'Write & stage' })).toBeDisabled();
  });

  it('a successful same-version Retry clears the notice without rebuilding', async () => {
    storeSession = checkFailed();
    render(<MergeResolutionView session={checkFailed()} visible />);
    applyMergeReload.mockImplementation(() => {
      storeSession = textSession;
      return Promise.resolve();
    });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /retry/i }));
    });

    expect(createMergeResolutionEditor).toHaveBeenCalledTimes(1);
    expect(controller.view.focus).toHaveBeenCalled();
  });

  it('freezes the document and the controls while a reload is in flight', () => {
    render(<MergeResolutionView session={worktreeChange({ reloadPending: true })} visible />);

    expect(controller.setFrozen).toHaveBeenCalledWith(true);
    expect(screen.getByRole('button', { name: /reload/i })).toHaveAttribute(
      'aria-disabled',
      'true'
    );
    expect(screen.getByRole('button', { name: /undo/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Write & stage' })).toBeDisabled();
  });

  it('shows the notice on a sides session while leaving its side choices usable', () => {
    render(
      <MergeResolutionView
        session={withExternal(sidesSession, {
          kind: 'changed',
          hidden: false,
          scope: 'worktree',
          observedVersion: 'v1:moved',
        })}
        visible
      />
    );

    expect(screen.getByTestId('merge-notice')).toHaveTextContent('changed outside Firn');
    // Keeping working has to actually be possible: the notice blocks writing,
    // not deciding.
    expect(screen.getByRole('button', { name: /CURRENT/ })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Write & stage' })).toBeDisabled();
  });

  it('returns focus to the first side choice after keep working on a sides session', () => {
    render(
      <MergeResolutionView
        session={withExternal(sidesSession, {
          kind: 'changed',
          hidden: false,
          scope: 'worktree',
          observedVersion: 'v1:moved',
        })}
        visible
      />
    );

    fireEvent.click(screen.getByRole('button', { name: /keep working/i }));

    expect(acknowledgeMergeExternal).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: /CURRENT/ })).toHaveFocus();
  });

  it('renders no notice when the session is in sync', () => {
    render(<MergeResolutionView session={textSession} visible />);
    expect(screen.getByTestId('merge-notice').textContent).toBe('');
    expect(screen.queryByRole('button', { name: /reload|keep working|retry/i })).toBeNull();
  });
});

describe('MergeResolutionView dirty reporting and remaining work', () => {
  it('reports an accepted document change to the store', () => {
    render(<MergeResolutionView session={textSession} visible />);

    act(() => onDocumentChanged?.());

    // Including an edit outside every conflict region, which records no
    // decision at all.
    expect(markMergeDirty).toHaveBeenCalledTimes(1);
  });

  it('states remaining work as a count, not a false ordinal', () => {
    render(
      <MergeResolutionView
        session={{ ...textSession, fileQueue: ['a.ts', 'b.ts', 'c.ts'] } as MergeSession}
        visible
      />
    );
    expect(screen.getByText('3 conflicted files remaining')).toBeInTheDocument();
  });

  it('uses the singular for the last file', () => {
    render(
      <MergeResolutionView
        session={{ ...textSession, fileQueue: ['a.ts'] } as MergeSession}
        visible
      />
    );
    expect(screen.getByText('1 conflicted file remaining')).toBeInTheDocument();
  });
});

describe('MergeResolutionView discard confirmation', () => {
  const closeRequested = (base: MergeSession = textSession) =>
    ({ ...base, dirty: true, closeRequested: true }) as unknown as MergeSession;

  it('opens a modal alertdialog focused on the non-destructive choice', () => {
    render(<MergeResolutionView session={closeRequested()} visible />);

    const dialog = screen.getByRole('alertdialog');
    expect(dialog).toHaveAttribute('aria-labelledby');
    expect(dialog).toHaveAttribute('aria-describedby');
    expect(screen.getByRole('button', { name: /keep working/i })).toHaveFocus();
  });

  it('says only in-session work is discarded', () => {
    render(<MergeResolutionView session={closeRequested()} visible />);

    const dialog = screen.getByRole('alertdialog');
    // Only what discarding itself does. The file can already hold a result a
    // failed stage wrote, and a quit still saves an ordinary tab's edits to it,
    // so the dialog promises nothing about the file or its conflict markers.
    expect(dialog).toHaveTextContent('Discarding does not write or stage the merge result');
    expect(dialog).not.toHaveTextContent('file on disk');
    expect(dialog).not.toHaveTextContent('conflict markers');
  });

  // The page behind a modal is inert, so a notice there is neither seen
  // clearly nor read out: the dialog says it itself.
  it('says to answer first once another exit was tried over it', () => {
    const { rerender } = render(<MergeResolutionView session={closeRequested()} visible />);
    const status = within(screen.getByRole('alertdialog')).getByRole('status');
    expect(status).toBeEmptyDOMElement();

    rerender(
      <MergeResolutionView
        session={{ ...closeRequested(), closeReminder: true } as MergeSession}
        visible
      />
    );
    expect(within(screen.getByRole('alertdialog')).getByRole('status')).toBe(status);
    expect(status).toHaveTextContent('Answer this question first.');
    // Not part of the dialog's description: text added there changes the
    // description too, and would be announced a second time.
    expect(document.getElementById('merge-discard-description')).not.toContainElement(status);
    expect(document.getElementById('merge-discard-description')).not.toHaveTextContent(
      'Answer this question first.'
    );
  });

  it.each([
    [undefined, 'Closing discards', 'Discard and close'],
    ['switch', 'Switching folders discards', 'Discard and switch'],
    ['quit', 'Quitting discards', 'Discard and quit'],
  ] as const)('names the transition that asked (%s)', (intent, sentence, action) => {
    const leave = intent ? { intent, confirm: jest.fn() } : undefined;
    render(
      <MergeResolutionView session={{ ...closeRequested(), leave } as MergeSession} visible />
    );

    expect(screen.getByRole('alertdialog')).toHaveTextContent(sentence);
    expect(screen.getByRole('button', { name: action })).toBeInTheDocument();
  });

  // The backend closes the app on a second quit request or an unanswered one.
  it('warns only a quit that asking twice or not answering loses the decisions', () => {
    const quit = { intent: 'quit', confirm: jest.fn() } as const;
    const { unmount } = render(
      <MergeResolutionView session={{ ...closeRequested(), leave: quit } as MergeSession} visible />
    );
    expect(screen.getByRole('alertdialog')).toHaveTextContent(/quit again or leave this/i);
    unmount();

    const change = { intent: 'switch', confirm: jest.fn() } as const;
    render(
      <MergeResolutionView
        session={{ ...closeRequested(), leave: change } as MergeSession}
        visible
      />
    );
    expect(screen.getByRole('alertdialog')).not.toHaveTextContent(/quit again/i);
  });

  it('cancels through the store and restores focus to the invoker', () => {
    const { rerender } = render(<MergeResolutionView session={textSession} visible />);
    const invoker = screen.getByRole('button', { name: /next unresolved/i });
    invoker.focus();

    // The dialog appears while the invoker holds focus.
    rerender(<MergeResolutionView session={closeRequested()} visible />);
    fireEvent.click(screen.getByRole('button', { name: /keep working/i }));

    expect(cancelMergeClose).toHaveBeenCalledTimes(1);
    expect(invoker).toHaveFocus();
  });

  it('discards through the store', () => {
    render(<MergeResolutionView session={closeRequested()} visible />);

    fireEvent.click(screen.getByRole('button', { name: /discard and close/i }));

    expect(confirmMergeClose).toHaveBeenCalledTimes(1);
  });

  it('a native cancel keeps the session and only dismisses the request', () => {
    render(<MergeResolutionView session={closeRequested()} visible />);

    fireEvent(screen.getByRole('alertdialog'), new Event('cancel', { cancelable: true }));

    expect(cancelMergeClose).toHaveBeenCalledTimes(1);
    expect(confirmMergeClose).not.toHaveBeenCalled();
  });

  it('a simulated Escape keydown inside the dialog reaches the native cancel, not the surface handler', () => {
    const { rerender } = render(<MergeResolutionView session={textSession} visible />);
    const invoker = screen.getByRole('button', { name: /next unresolved/i });
    invoker.focus();
    // The dialog appears while the invoker holds focus and takes it.
    rerender(<MergeResolutionView session={closeRequested()} visible />);
    const keep = screen.getByRole('button', { name: /keep working/i });
    expect(keep).toHaveFocus();

    const keydown = pressEscapeInside(keep);

    // Preventing the keydown would suppress the browser's close request, and
    // the surface must not re-issue a close that is already pending.
    expect(keydown.defaultPrevented).toBe(false);
    expect(requestMergeClose).not.toHaveBeenCalled();
    expect(cancelMergeClose).toHaveBeenCalledTimes(1);
    expect(confirmMergeClose).not.toHaveBeenCalled();
    expect(invoker).toHaveFocus();
  });

  it('renders one confirmation for a sides session too', () => {
    render(<MergeResolutionView session={closeRequested(sidesSession)} visible />);

    expect(screen.getAllByRole('alertdialog')).toHaveLength(1);
  });

  it('moves focus between Keep working and Discard on Tab and arrow keys', () => {
    render(<MergeResolutionView session={closeRequested()} visible />);

    const dialog = screen.getByRole('alertdialog');
    const keep = screen.getByRole('button', { name: /keep working/i });
    const discard = screen.getByRole('button', { name: /discard and close/i });
    expect(keep).toHaveFocus();

    fireEvent.keyDown(dialog, { key: 'Tab' });
    expect(discard).toHaveFocus();
    fireEvent.keyDown(dialog, { key: 'ArrowRight' });
    expect(keep).toHaveFocus();
    fireEvent.keyDown(dialog, { key: 'Tab', shiftKey: true });
    expect(discard).toHaveFocus();
    fireEvent.keyDown(dialog, { key: 'ArrowUp' });
    expect(keep).toHaveFocus();
    fireEvent.keyDown(dialog, { key: 'ArrowLeft', metaKey: true });
    expect(keep).toHaveFocus();
  });
});

describe('MergeResolutionView escape', () => {
  const surface = () => screen.getByLabelText(/merge resolution for/i);
  /** A node inside the editor host, so the event has to bubble out of the
   * editor the way a real CodeMirror keypress does. */
  const inEditor = () => {
    const host = surface().querySelector(`.${'editorHost'}`) ?? surface();
    const node = document.createElement('div');
    node.tabIndex = 0;
    host.appendChild(node);
    return node;
  };

  it('closes a pristine session through the guard, writing nothing', () => {
    render(<MergeResolutionView session={textSession} visible />);

    fireEvent.keyDown(surface(), { key: 'Escape' });

    expect(requestMergeClose).toHaveBeenCalledTimes(1);
    expect(mergeFinalizeAndStage).not.toHaveBeenCalled();
    expect(confirmMergeClose).not.toHaveBeenCalled();
  });

  // #772: closing the surface in front changes what is shown, so it is the
  // user's newest action, as the tab X's close is.
  it('supersedes an earlier action when it closes the shown view', () => {
    render(<MergeResolutionView session={textSession} visible />);
    const earlier = beginEditorIntent();

    fireEvent.keyDown(surface(), { key: 'Escape' });

    expect(isEditorIntentCurrent(earlier)).toBe(false);
  });

  it('handles Escape raised inside the editor', () => {
    render(<MergeResolutionView session={textSession} visible />);

    fireEvent.keyDown(inEditor(), { key: 'Escape' });

    expect(requestMergeClose).toHaveBeenCalledTimes(1);
  });

  it('asks the store, which decides whether a touched session needs confirmation', () => {
    render(
      <MergeResolutionView session={{ ...textSession, dirty: true } as MergeSession} visible />
    );

    fireEvent.keyDown(surface(), { key: 'Escape' });

    // The view never decides: requestMergeClose owns pristine-vs-touched.
    expect(requestMergeClose).toHaveBeenCalledTimes(1);
  });

  it('ignores an Escape the editor already consumed', () => {
    render(<MergeResolutionView session={textSession} visible />);
    const node = inEditor();

    const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    event.preventDefault();
    node.dispatchEvent(event);

    expect(requestMergeClose).not.toHaveBeenCalled();
  });

  it('ignores an Escape that is closing an IME composition', () => {
    render(<MergeResolutionView session={textSession} visible />);

    fireEvent.keyDown(surface(), { key: 'Escape', isComposing: true });
    fireEvent.keyDown(surface(), { key: 'Process', keyCode: 229 });

    expect(requestMergeClose).not.toHaveBeenCalled();
  });

  it('ignores Escape while a finalize is running', async () => {
    let release = () => {};
    mergeFinalizeAndStage.mockImplementation(
      () => new Promise<boolean>((resolve) => (release = () => resolve(true)))
    );
    render(<MergeResolutionView session={textSession} visible />);
    act(() =>
      onStateChange?.({ activeIndex: null, decisions: { 0: 'C' }, order: 'current-first' })
    );
    fireEvent.click(screen.getByRole('button', { name: 'Write & stage' }));

    fireEvent.keyDown(surface(), { key: 'Escape' });
    expect(requestMergeClose).not.toHaveBeenCalled();

    await act(async () => {
      release();
    });
  });

  it('ignores Escape while a reload is in flight', () => {
    render(
      <MergeResolutionView
        session={{ ...textSession, reloadPending: true } as MergeSession}
        visible
      />
    );

    fireEvent.keyDown(surface(), { key: 'Escape' });

    expect(requestMergeClose).not.toHaveBeenCalled();
  });

  it('leaves other keys alone', () => {
    render(<MergeResolutionView session={textSession} visible />);

    fireEvent.keyDown(surface(), { key: 'Enter' });
    fireEvent.keyDown(surface(), { key: 'F7' });

    expect(requestMergeClose).not.toHaveBeenCalled();
  });
});

describe('MergeResolutionView overwrite consent', () => {
  const worktreeChanged = (base: MergeSession = textSession, over: Record<string, unknown> = {}) =>
    ({
      ...base,
      external: {
        kind: 'changed',
        hidden: false,
        scope: 'worktree',
        observedVersion: 'v1:moved',
      },
      ...over,
    }) as unknown as MergeSession;
  const conflictChanged = () =>
    ({
      ...textSession,
      external: {
        kind: 'changed',
        hidden: false,
        scope: 'conflict',
        observedVersion: 'v1:restaged',
      },
    }) as unknown as MergeSession;
  const resolveAll = () =>
    act(() =>
      onStateChange?.({ activeIndex: null, decisions: { 0: 'C' }, order: 'current-first' })
    );

  it('offers Write and stage for a worktree change, behind a destructive confirmation', async () => {
    render(<MergeResolutionView session={worktreeChanged()} visible />);
    resolveAll();

    const write = screen.getByRole('button', { name: 'Write & stage' });
    expect(write).toBeEnabled();
    fireEvent.click(write);

    // The click asks first: nothing is written until the user confirms.
    expect(mergeFinalizeAndStage).not.toHaveBeenCalled();
    expect(mergeOverwriteAndStage).not.toHaveBeenCalled();
    const dialog = screen.getByRole('alertdialog');
    expect(dialog).toHaveAttribute('aria-labelledby');
    expect(dialog).toHaveAttribute('aria-describedby');
    expect(screen.getByRole('button', { name: /^cancel$/i })).toHaveFocus();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /overwrite and stage/i }));
    });
    expect(mergeOverwriteAndStage).toHaveBeenCalledWith({
      requestRevision: textSession.requestRevision,
      observedVersion: 'v1:moved',
      result: 'resolved result',
    });
  });

  it('cancelling the overwrite writes nothing and restores focus', () => {
    render(<MergeResolutionView session={worktreeChanged()} visible />);
    resolveAll();
    const write = screen.getByRole('button', { name: 'Write & stage' });
    write.focus();
    fireEvent.click(write);

    fireEvent.click(screen.getByRole('button', { name: /^cancel$/i }));

    expect(mergeOverwriteAndStage).not.toHaveBeenCalled();
    expect(mergeFinalizeAndStage).not.toHaveBeenCalled();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(write).toHaveFocus();
  });

  it('a native cancel on the overwrite dialog is also non-destructive', () => {
    render(<MergeResolutionView session={worktreeChanged()} visible />);
    resolveAll();
    fireEvent.click(screen.getByRole('button', { name: 'Write & stage' }));

    fireEvent(screen.getByRole('alertdialog'), new Event('cancel', { cancelable: true }));

    expect(mergeOverwriteAndStage).not.toHaveBeenCalled();
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('a simulated Escape keydown inside the overwrite dialog cancels it without asking to discard', () => {
    render(<MergeResolutionView session={worktreeChanged()} visible />);
    resolveAll();
    const write = screen.getByRole('button', { name: 'Write & stage' });
    write.focus();
    fireEvent.click(write);
    const cancel = screen.getByRole('button', { name: /^cancel$/i });

    const keydown = pressEscapeInside(cancel);

    expect(keydown.defaultPrevented).toBe(false);
    expect(requestMergeClose).not.toHaveBeenCalled();
    expect(mergeOverwriteAndStage).not.toHaveBeenCalled();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(write).toHaveFocus();
  });

  it('moves focus between Cancel and Overwrite and stage on Tab and arrow keys', () => {
    render(<MergeResolutionView session={worktreeChanged()} visible />);
    resolveAll();
    fireEvent.click(screen.getByRole('button', { name: 'Write & stage' }));

    const dialog = screen.getByRole('alertdialog');
    const cancel = screen.getByRole('button', { name: /^cancel$/i });
    const overwrite = screen.getByRole('button', { name: /overwrite and stage/i });
    expect(cancel).toHaveFocus();

    fireEvent.keyDown(dialog, { key: 'Tab' });
    expect(overwrite).toHaveFocus();
    fireEvent.keyDown(dialog, { key: 'ArrowLeft' });
    expect(cancel).toHaveFocus();
    fireEvent.keyDown(dialog, { key: 'Tab', shiftKey: true });
    expect(overwrite).toHaveFocus();
    fireEvent.keyDown(dialog, { key: 'ArrowDown' });
    expect(cancel).toHaveFocus();
  });

  // Another surface can be put in front while the question is open (the
  // undocked Golem window can ask for Configuration), and a top-layer dialog
  // inside a hidden pane is not rendered.
  it('stays visible when its pane is hidden while it is open', () => {
    const { container } = render(
      <div>
        <MergeResolutionView session={worktreeChanged()} visible />
      </div>
    );
    resolveAll();
    fireEvent.click(screen.getByRole('button', { name: 'Write & stage' }));
    (container.firstElementChild as HTMLElement).style.display = 'none';

    expect(screen.getByRole('alertdialog')).toBeVisible();
    expect(screen.getByRole('button', { name: /overwrite and stage/i })).toBeVisible();
  });

  // StrictMode replays mount effects; the replay must not record the dialog's
  // own button as the control to return focus to.
  it('returns focus to the invoker under StrictMode', () => {
    render(
      <StrictMode>
        <MergeResolutionView session={worktreeChanged()} visible />
      </StrictMode>
    );
    resolveAll();
    const write = screen.getByRole('button', { name: 'Write & stage' });
    write.focus();
    fireEvent.click(write);
    fireEvent.click(screen.getByRole('button', { name: /^cancel$/i }));
    expect(write).toHaveFocus();
  });

  it('never offers an overwrite for a conflict-scoped change', () => {
    render(<MergeResolutionView session={conflictChanged()} visible />);
    resolveAll();

    expect(screen.getByRole('button', { name: 'Write & stage' })).toBeDisabled();
  });

  it('offers the overwrite on a sides session too', async () => {
    render(
      <MergeResolutionView
        session={worktreeChanged(sidesSession, { selectedSide: 'ours' })}
        visible
      />
    );

    fireEvent.click(screen.getByRole('button', { name: 'Write & stage' }));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /overwrite and stage/i }));
    });

    // A sides session has no document to submit, only the recorded side.
    expect(mergeOverwriteAndStage).toHaveBeenCalledWith({
      requestRevision: sidesSession.requestRevision,
      observedVersion: 'v1:moved',
      result: undefined,
    });
  });

  it('ignores double-confirm and cancel while an overwrite confirmation is in flight', async () => {
    let finish!: (ok: boolean) => void;
    mergeOverwriteAndStage.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolveConfirm) => {
          finish = resolveConfirm;
        })
    );
    const onFinalizingChange = jest.fn();
    render(
      <MergeResolutionView
        session={worktreeChanged()}
        visible
        onFinalizingChange={onFinalizingChange}
      />
    );
    resolveAll();
    fireEvent.click(screen.getByRole('button', { name: 'Write & stage' }));

    const confirm = screen.getByRole('button', { name: /overwrite and stage/i });
    const cancel = screen.getByRole('button', { name: /^cancel$/i });
    fireEvent.click(confirm);
    // Second click, cancel click, and Escape must not prematurely close or clear finalizing.
    fireEvent.click(confirm);
    fireEvent.click(cancel);
    fireEvent(screen.getByRole('alertdialog'), new Event('cancel', { cancelable: true }));

    expect(mergeOverwriteAndStage).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('alertdialog')).toBeInTheDocument();
    expect(cancel).toBeDisabled();
    expect(confirm).toHaveAttribute('aria-disabled', 'true');
    expect(onFinalizingChange).toHaveBeenLastCalledWith(true);

    await act(async () => {
      finish(false);
      await Promise.resolve();
    });
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(onFinalizingChange).toHaveBeenLastCalledWith(false);
  });

  it('dismisses an open overwrite dialog when the session is replaced', () => {
    const { rerender } = render(<MergeResolutionView session={worktreeChanged()} visible />);
    resolveAll();
    fireEvent.click(screen.getByRole('button', { name: 'Write & stage' }));
    expect(screen.getByRole('alertdialog')).toBeInTheDocument();

    rerender(
      <MergeResolutionView
        session={worktreeChanged(textSession, { requestRevision: 2, path: 'src/other.ts' })}
        visible
      />
    );
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('focuses the Result instead of a newly disabled Write & stage after a conflict refusal', async () => {
    const initial = worktreeChanged();
    storeSession = initial;
    render(<MergeResolutionView session={initial} visible />);
    resolveAll();
    const write = screen.getByRole('button', { name: 'Write & stage' });
    write.focus();
    fireEvent.click(write);
    (controller.view.focus as jest.Mock).mockClear();

    mergeOverwriteAndStage.mockImplementationOnce(() => {
      storeSession = conflictChanged();
      return Promise.resolve(false);
    });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /overwrite and stage/i }));
    });

    expect(controller.view.focus).toHaveBeenCalled();
  });

  it('focuses the Result after a finalize that advanced to another file', async () => {
    storeSession = textSession;
    render(<MergeResolutionView session={textSession} visible />);
    resolveAll();
    mergeFinalizeAndStage.mockImplementation(() => {
      storeSession = { ...textSession, path: 'src/next.ts' } as unknown as MergeSession;
      return Promise.resolve(true);
    });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Write & stage' }));
    });

    expect(controller.view.focus).toHaveBeenCalled();
  });

  // The packaged app recorded Write & stage advancing the queue, with no other
  // tab open, and focus ending on nothing. The hand-off passes through no
  // session, so the finalized file's view unmounts with the pressed button, and
  // the focusResult that view then calls names its own destroyed editor. Pin
  // the cause by driving the hand-off the store makes: the next file's view is
  // a new one, and it takes focus into its Result when it mounts during the
  // advance with nothing holding focus, and only then.
  async function advanceToNextFile(beforeNextMounts: () => void = () => {}) {
    let finish!: (ok: boolean) => void;
    mergeFinalizeAndStage.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolveFinalize) => {
          finish = resolveFinalize;
        })
    );
    storeSession = textSession;
    const { rerender } = render(<MergeResolutionView session={textSession} visible />);
    resolveAll();
    const finalize = screen.getByRole('button', { name: 'Write & stage' });
    finalize.focus();
    fireEvent.click(finalize);
    (controller.view.focus as jest.Mock).mockClear();

    // The store's advance: the session closes with the pending flag set...
    act(() => {
      storeAdvancePending = true;
      storeSession = null;
      rerender(<></>);
    });
    expect(finalize).not.toBeInTheDocument();
    beforeNextMounts();
    // ...the next file opens while the flag still stands...
    const next = {
      ...textSession,
      path: 'src/next.ts',
      fileQueue: ['src/next.ts'],
      requestRevision: 2,
    } as unknown as MergeSession;
    act(() => {
      storeSession = next;
      rerender(<MergeResolutionView session={next} visible />);
    });
    // ...and the flag drops before the finalize the old view awaited returns.
    await act(async () => {
      storeAdvancePending = false;
      finish(true);
      await Promise.resolve();
    });
  }

  it('focuses the next queued file in a new view once the finalized one left with the focus', async () => {
    await advanceToNextFile();
    expect(controller.view.focus).toHaveBeenCalled();
  });

  it('leaves focus where the user moved it during the hand-off', async () => {
    const elsewhere = document.createElement('button');
    document.body.appendChild(elsewhere);
    await advanceToNextFile(() => elsewhere.focus());
    expect(elsewhere).toHaveFocus();
    expect(controller.view.focus).not.toHaveBeenCalled();
    elsewhere.remove();
  });
});

describe('MergeResolutionView stylesheet', () => {
  const read = (rel: string) => fs.readFileSync(path.resolve(__dirname, rel), 'utf8');
  const dialog = () =>
    cssRule(read('../../../components/Editor/MergeResolutionView.module.css'), '.dialog');

  // The universal `* { margin: 0 }` in reset.css cancels the UA stylesheet's
  // `dialog { margin: auto }`; before this rule restated it the modal drew at
  // the window's top-left, under the transparent macOS titlebar and across the
  // traffic lights. reset.css now restores the UA margin too, and this rule
  // restates it so the module stands alone, then pins the box below the
  // header. jsdom resolves no CSS from a module, so the stylesheet itself is
  // the honest guard.
  it('centres the confirmation dialogs below the app header', () => {
    const body = dialog();
    expect(body).toMatch(/^\s*margin: auto;$/m);
    // The header offset comes from the shared token; the clearance after it
    // is a design constant the guard does not pin.
    expect(body).toMatch(/^\s*inset: var\(--header-height\) 0 0;$/m);
    expect(body).toMatch(/^\s*max-height: calc\(100% - var\(--header-height\) - \d+px\);$/m);
  });

  // Owned here rather than left to the UA modal rule: the max-height then
  // pairs with its own scroll behaviour and the geometry holds for a
  // non-modal show().
  it('owns the positioning scheme and the overflow its max-height needs', () => {
    const body = dialog();
    expect(body).toMatch(/^\s*position: fixed;$/m);
    expect(body).toMatch(/^\s*overflow: auto;$/m);
  });

  // If `--header-height` is undefined the declaration is invalid at
  // computed-value time, so `inset` falls to auto and `max-height` to none and
  // the dialog sits at the top-left again with nothing else failing. The check
  // covers every token the rule references, against the :root block only, so
  // a declaration in a comment or under a [data-accent] selector cannot
  // satisfy it. Kept alongside the repo-wide customProperties guard: that one
  // also accepts any name a script sets somewhere (`--diff-left`, say), which
  // is never in scope for this dialog, so the :root-only contract is stricter.
  it('references only tokens that tokens.css declares on :root', () => {
    const root = cssRule(read('../../../styles/tokens.css'), ':root');
    const used = [...dialog().matchAll(/var\(\s*(--[\w-]+)/g)].map((m) => m[1]);
    expect(used).toContain('--header-height');
    for (const token of used) expect(root).toMatch(new RegExp(`^\\s*${token}:`, 'm'));
  });
});
