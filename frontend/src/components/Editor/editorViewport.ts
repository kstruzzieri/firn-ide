import {
  EditorSelection,
  type SelectionRange,
  type Text,
  type Transaction,
} from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import {
  useIDEStore,
  type EditorNavigationRequest,
  type EditorScrollPlace,
} from '../../stores/ideStore';
import { applyNavigation, isNavigationCurrent } from './applyNavigation';
import { firstVisiblePos } from './codemirror';

/** Both offsets, and the first visible character when the scroller has a box. */
function placeOf(view: EditorView): EditorScrollPlace {
  const place: EditorScrollPlace = {
    scrollTop: Math.round(view.scrollDOM.scrollTop),
    scrollLeft: Math.round(view.scrollDOM.scrollLeft),
  };
  const pos = firstVisiblePos(view);
  if (pos !== null) {
    const line = view.state.doc.lineAt(pos);
    place.topLine = line.number;
    place.topColumn = pos - line.from + 1;
  }
  return place;
}

function samePlace(a: EditorScrollPlace, b: EditorScrollPlace) {
  return (
    a.scrollTop === b.scrollTop &&
    (a.scrollLeft ?? 0) === (b.scrollLeft ?? 0) &&
    a.topLine === b.topLine &&
    a.topColumn === b.topColumn
  );
}

/** The saved first visible character, clamped to the text there now. */
function topOf(doc: Text, topLine: number, topColumn = 1) {
  const line = doc.line(Math.max(1, Math.min(topLine, doc.lines)));
  return line.from + Math.max(0, Math.min(topColumn - 1, line.length));
}

/** One file's pending work. Switching back never re-applies the saved place. */
export function editorViewport(
  view: EditorView,
  fileId: string,
  report: (place: EditorScrollPlace) => void
) {
  let shown = false;
  let restorePending = false;
  let restoreFrame: number | undefined;
  // Set from placing the saved character until its sideways offset is restored.
  let pinning = false;
  // The pin CodeMirror has not applied yet, mapped through edits as it maps
  // its own target. CodeMirror keeps a target until its next measure, and a
  // scroll event measures at once, so a pin the user overtook, or one queued
  // before the file was hidden, is dropped when it comes up.
  let pin: SelectionRange | undefined;
  let dropPin = false;
  let reportOnReturn = false;
  let reportFrame: number | undefined;
  let cancelJump: (() => void) | undefined;
  let pendingJump: EditorNavigationRequest | undefined;
  let last: EditorScrollPlace = useIDEStore.getState().scrollPositions[fileId] ?? {
    scrollTop: 0,
  };

  function reportScroll() {
    reportFrame = undefined;
    if (!shown || restorePending || restoreFrame !== undefined) return;
    const place = placeOf(view);
    if (!samePlace(place, last)) {
      last = place;
      report(place);
    }
  }

  function scheduleReport() {
    if (shown && reportFrame === undefined) reportFrame = requestAnimationFrame(reportScroll);
  }

  function cancelRestoreFrame() {
    if (restoreFrame !== undefined) cancelAnimationFrame(restoreFrame);
    restoreFrame = undefined;
    pinning = false;
  }

  function finishRestore(apply: () => void) {
    restoreFrame = undefined;
    pinning = false;
    if (!shown || !restorePending) return;
    restorePending = false;
    apply();
    reportScroll();
  }

  function scheduleRestore() {
    if (!shown || !restorePending || restoreFrame !== undefined) return;
    restoreFrame = requestAnimationFrame(() => {
      // Read when it runs: the place follows edits made meanwhile.
      const { scrollTop, topLine, topColumn, scrollLeft = 0 } = last;
      if (topLine === undefined) {
        // Saved before the first visible character was: pixels, once.
        finishRestore(() => (view.scrollDOM.scrollTop = scrollTop));
        return;
      }
      restoreFrame = undefined;
      if (!shown || !restorePending) return;
      // CodeMirror draws the lines around the character, then puts it at the
      // top. The sideways offset can reach only as far as the lines drawn, so
      // it follows a frame later, after that measure.
      pin = EditorSelection.cursor(topOf(view.state.doc, topLine, topColumn), 1);
      dropPin = false;
      view.dispatch({ effects: EditorView.scrollIntoView(pin, { y: 'start', yMargin: 0 }) });
      pinning = true;
      restoreFrame = requestAnimationFrame(() =>
        finishRestore(() => (view.scrollDOM.scrollLeft = scrollLeft))
      );
    });
  }

  function retireRestore() {
    if (!restorePending && restoreFrame === undefined) return;
    if (pin) dropPin = true;
    restorePending = false;
    cancelRestoreFrame();
    scheduleReport();
  }

  function onScroll() {
    // Placing the saved character scrolls: that is the restore's own work.
    // The user's own scrolling starts with a wheel, pointer or key event.
    if (!shown || pinning) return;
    retireRestore();
    scheduleReport();
  }

  function jump(nav: EditorNavigationRequest) {
    if (!shown || !isNavigationCurrent(nav)) return;
    retireRestore();
    cancelJump?.();
    pendingJump = nav;
    const cancel = applyNavigation(view, nav, () => {
      if (pendingJump !== nav) return;
      pendingJump = undefined;
      cancelJump = undefined;
      scheduleReport();
    });
    // The request may already have settled synchronously.
    if (pendingJump === nav) cancelJump = cancel;
  }

  function hide() {
    // Never sample a hidden scroller. If the frame lost the race with
    // a switch, re-read the retained offset on the next visible frame.
    // A saved-scroll restore that never ran stays pending for return.
    reportOnReturn ||= reportFrame !== undefined || pendingJump !== undefined;
    shown = false;
    cancelJump?.();
    if (pin) dropPin = true;
    cancelRestoreFrame();
    if (reportFrame !== undefined) cancelAnimationFrame(reportFrame);
    reportFrame = undefined;
  }

  view.scrollDOM.addEventListener('scroll', onScroll);
  for (const event of ['wheel', 'pointerdown', 'keydown']) {
    view.scrollDOM.addEventListener(event, retireRestore, true);
  }
  return {
    jump,
    hide,
    retireRestore,
    show() {
      shown = true;
      if (restorePending) {
        const nav = useIDEStore.getState().pendingEditorNavigation;
        if (nav?.fileId === fileId && isNavigationCurrent(nav)) {
          restorePending = false;
        } else {
          scheduleRestore();
        }
      }
      if (reportOnReturn) {
        reportOnReturn = false;
        scheduleReport();
      }
    },
    restore() {
      const nav = useIDEStore.getState().pendingEditorNavigation;
      // The start of the file, not scrolled sideways, has nothing to restore.
      // Pixels decide only for a place saved without its first character.
      const moved =
        last.topLine === undefined
          ? last.scrollTop > 0
          : last.topLine > 1 || (last.topColumn ?? 1) > 1 || (last.scrollLeft ?? 0) > 0;
      if (!moved || (nav?.fileId === fileId && isNavigationCurrent(nav))) return;
      restorePending = true;
      scheduleRestore();
    },
    pending() {
      return { nav: pendingJump, savedScrollPending: restorePending };
    },
    /** CodeMirror is applying a scroll: true to skip it, a pin that was dropped. */
    claimScroll(range: SelectionRange, y: string | undefined) {
      if (!pin) return false;
      // CodeMirror keeps one target, so this is the pin or what replaced it.
      const ours = range.head === pin.head && range.assoc === pin.assoc && y === 'start';
      const drop = ours && dropPin;
      pin = undefined;
      dropPin = false;
      return drop;
    },
    /**
     * Follows edits one transaction at a time, as CodeMirror maps its own
     * target: the pending pin, and the saved place while nothing on screen
     * reports it (the file is hidden, or its restore has not run yet).
     */
    mapThrough(transactions: readonly Transaction[], before: Text) {
      for (const tr of transactions) if (pin) pin = pin.map(tr.changes);
      if ((shown && !restorePending) || last.topLine === undefined) return;
      let pos = topOf(before, last.topLine, last.topColumn);
      for (const tr of transactions) pos = tr.changes.mapPos(pos, 1);
      const line = view.state.doc.lineAt(pos);
      const next = { ...last, topLine: line.number, topColumn: pos - line.from + 1 };
      if (samePlace(next, last)) return;
      last = next;
      report(next);
    },
    /** Wrapped text reflows without a scroll event; what is at the top may change. */
    reflowed: scheduleReport,
    destroy() {
      hide();
      restorePending = false;
      view.scrollDOM.removeEventListener('scroll', onScroll);
      for (const event of ['wheel', 'pointerdown', 'keydown']) {
        view.scrollDOM.removeEventListener(event, retireRestore, true);
      }
    },
  };
}

/** Lets the view's own scroll and layout events reach its file's viewport. */
export function viewportHooks(current: () => ReturnType<typeof editorViewport> | null) {
  return [
    EditorView.scrollHandler.of(
      (_view, range, options) => current()?.claimScroll(range, options.y) ?? false
    ),
    EditorView.updateListener.of((update) => {
      if (update.docChanged) current()?.mapThrough(update.transactions, update.startState.doc);
      if (update.geometryChanged) current()?.reflowed();
    }),
  ];
}
