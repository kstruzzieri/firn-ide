import type { EditorView } from '@codemirror/view';
import { useIDEStore, type EditorNavigationRequest } from '../../stores/ideStore';
import { applyNavigation, isNavigationCurrent } from './applyNavigation';

/** One file's pending work. Switching back never re-applies the saved pixels. */
export function editorViewport(view: EditorView, fileId: string, report: (top: number) => void) {
  let shown = false;
  let restoreFrame: number | undefined;
  let reportOnReturn = false;
  let reportFrame: number | undefined;
  let cancelJump: (() => void) | undefined;
  let pendingJump: EditorNavigationRequest | undefined;
  let lastTop = useIDEStore.getState().scrollPositions[fileId] ?? 0;

  function reportScroll() {
    reportFrame = undefined;
    if (!shown || restoreFrame !== undefined) return;
    const top = view.scrollDOM.scrollTop;
    if (top !== lastTop) {
      lastTop = top;
      report(top);
    }
  }

  function scheduleReport() {
    if (shown && reportFrame === undefined) reportFrame = requestAnimationFrame(reportScroll);
  }

  function retireRestore() {
    if (restoreFrame === undefined) return;
    cancelAnimationFrame(restoreFrame);
    restoreFrame = undefined;
    scheduleReport();
  }

  function onScroll() {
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
    reportOnReturn ||= reportFrame !== undefined || pendingJump !== undefined;
    shown = false;
    cancelJump?.();
    retireRestore();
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
      if (reportOnReturn) {
        reportOnReturn = false;
        scheduleReport();
      }
    },
    restore() {
      const nav = useIDEStore.getState().pendingEditorNavigation;
      if (lastTop <= 0 || (nav?.fileId === fileId && isNavigationCurrent(nav))) return;
      restoreFrame = requestAnimationFrame(() => {
        restoreFrame = undefined;
        if (!shown) return;
        view.scrollDOM.scrollTop = lastTop;
        reportScroll();
      });
    },
    pending() {
      return { nav: pendingJump, savedScrollPending: restoreFrame !== undefined };
    },
    destroy() {
      hide();
      view.scrollDOM.removeEventListener('scroll', onScroll);
      for (const event of ['wheel', 'pointerdown', 'keydown']) {
        view.scrollDOM.removeEventListener(event, retireRestore, true);
      }
    },
  };
}
