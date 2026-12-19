import { EditorView } from '@codemirror/view';
import type { EditorNavigationRequest } from '../../stores/ideStore';
import { editorIntentMayTakeFocus, isEditorIntentCurrent } from '../../utils/editorIntent';

/**
 * False once a newer user action exists than the one that asked for the jump:
 * that jump is dropped rather than applied late. A request with no intent is
 * always current.
 */
export function isNavigationCurrent(nav: EditorNavigationRequest): boolean {
  return !nav.intent || isEditorIntentCurrent(nav.intent);
}

/**
 * Move the cursor to a navigation target and scroll it into view.
 * Returns a function to cancel pending scroll retries. onSettled runs once
 * when retries end, including cancellation, or immediately for a line below 1.
 *
 * Lives in its own module (rather than inside CodeMirrorEditor) so it can be
 * unit tested without the component's heavy CodeMirror mock, and so the
 * component file only exports React components (fast-refresh friendly).
 */
export function applyNavigation(
  view: EditorView,
  nav: EditorNavigationRequest,
  onSettled?: () => void
): () => void {
  const doc = view.state.doc;
  const lineNum = Math.min(nav.line, doc.lines);
  if (lineNum < 1) {
    onSettled?.();
    return () => undefined;
  }
  const line = doc.line(lineNum);
  const col = Math.min((nav.column ?? 1) - 1, line.length);
  const pos = line.from + col;

  view.dispatch({
    selection: { anchor: pos },
    scrollIntoView: true,
  });
  // The cursor and scroll still land, but focus the user moved elsewhere
  // since asking stays where they put it.
  if (!nav.intent || editorIntentMayTakeFocus(nav.intent)) view.focus();

  return scheduleScrollAssert(view, pos, doc, MAX_SCROLL_ASSERT_FRAMES, nav, onSettled);
}

/**
 * How many animation frames the scroll may be re-asserted for. A jump far into
 * a large document needs more than one: CodeMirror only measures the lines it
 * has rendered and estimates the rest, so the first scroll lands on an estimate,
 * and only once that new region is rendered and measured does the real offset
 * become known. Each frame narrows the error, so a handful of frames converges
 * even for a line thousands of rows down. Bounded so a target that can never be
 * reached (or a user who scrolls away) cannot spin.
 */
const MAX_SCROLL_ASSERT_FRAMES = 8;

/**
 * True when `pos` is rendered and its line starts inside the scroller viewport.
 *
 * Deliberately tests only the TOP edge. Line wrapping is enabled, so a long
 * match (search results routinely hit long lines) can wrap taller than the
 * viewport in a narrow editor; requiring the whole line to fit would then be
 * unsatisfiable and burn every retry frame on a target that is already as
 * visible as it can be. "Scrolled to the line" means its start is on screen.
 */
function isPosInView(view: EditorView, pos: number): boolean {
  try {
    const coords = view.coordsAtPos(pos);
    if (!coords) return false;
    const box = view.scrollDOM.getBoundingClientRect();
    return coords.top >= box.top && coords.top <= box.bottom;
  } catch {
    // Unmeasured view (or a test double without geometry): treat as not yet in
    // view so the scroll is asserted rather than skipped.
    return false;
  }
}

/**
 * Re-assert the scroll until the target line is genuinely on screen.
 *
 * `scrollIntoView: true` on the initial dispatch resolves against whatever
 * geometry CodeMirror has at its next measure. Right after a file switch the new
 * document is unmeasured, so a distant target resolves against estimated line
 * heights and the viewport lands short — the cursor is correct but the line is
 * off-screen. Re-asserting on each frame lets the estimate converge as newly
 * rendered lines get measured, and we stop as soon as the line is actually
 * visible.
 *
 * Guards: bail if the view was torn down, if a file switch replaced the
 * document, if follow-up navigation moved the selection off `pos`, or if a
 * newer user action overtook the jump (#772), so we never yank a view the user
 * has moved on to. Wheel and pointer input cancel the sequence immediately so
 * an explicit user interaction also wins.
 */
function scheduleScrollAssert(
  view: EditorView,
  pos: number,
  doc: EditorView['state']['doc'],
  attemptsLeft: number,
  nav: EditorNavigationRequest,
  onSettled?: () => void
): () => void {
  let frameId: number | null = null;
  let finished = false;

  const cleanup = () => {
    if (finished) return;
    finished = true;
    if (frameId !== null) {
      cancelAnimationFrame(frameId);
      frameId = null;
    }
    view.scrollDOM.removeEventListener('wheel', cleanup);
    view.scrollDOM.removeEventListener('pointerdown', cleanup);
    onSettled?.();
  };

  const schedule = (remainingAttempts: number) => {
    frameId = requestAnimationFrame(() => {
      if (finished) return;
      frameId = null;
      if (
        !view.dom.isConnected ||
        view.state.doc !== doc ||
        view.state.selection.main.head !== pos ||
        !isNavigationCurrent(nav) ||
        isPosInView(view, pos)
      ) {
        cleanup();
        return;
      }

      view.dispatch({ effects: EditorView.scrollIntoView(pos) });

      if (remainingAttempts > 1) {
        schedule(remainingAttempts - 1);
      } else {
        cleanup();
      }
    });
  };

  view.scrollDOM.addEventListener('wheel', cleanup);
  view.scrollDOM.addEventListener('pointerdown', cleanup);
  schedule(attemptsLeft);
  return cleanup;
}
