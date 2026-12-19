import { EditorView } from '@codemirror/view';
import type { Text } from '@codemirror/state';
import { applyEditorWordWrap, firstVisiblePos, wordWrapOf } from './codemirror';

// A live view already owns its offsets. Only a hidden edit or reflow
// needs help locating the text that used to be at the top.
export function editorPlace() {
  let visible: EditorView | null = null;
  let hiddenDoc: Text | null = null;
  let sample: { pos: number; width: number } | null = null;
  const key = {};

  function measure(view: EditorView) {
    if (visible !== view) return;
    view.requestMeasure({
      key,
      read(current) {
        if (current !== visible) return null;
        const pos = firstVisiblePos(current);
        return pos === null ? null : { pos, width: current.scrollDOM.clientWidth };
      },
      write(next, current) {
        if (next && current === visible) sample = next;
      },
    });
  }

  return {
    extensions: [
      EditorView.domEventObservers({ scroll: (_event, view) => measure(view) }),
      EditorView.updateListener.of((update) => {
        if (sample && update.docChanged) sample.pos = update.changes.mapPos(sample.pos, 1);
        if (update.geometryChanged) measure(update.view);
      }),
    ],
    hide(view: EditorView) {
      hiddenDoc = view.state.doc;
      visible = null;
    },
    show(view: EditorView, wrap: boolean, jumping: boolean) {
      const returning = hiddenDoc !== null;
      const docChanged = returning && hiddenDoc !== view.state.doc;
      hiddenDoc = null;
      visible = view;
      // Normal visible toggles take a fresh sample. A jump owns positioning.
      if (wordWrapOf(view.state) !== wrap) {
        const anchor = jumping ? null : returning ? (sample?.pos ?? null) : undefined;
        applyEditorWordWrap(view, wrap, anchor);
      } else if (
        returning &&
        !jumping &&
        sample &&
        (docChanged || sample.width !== view.scrollDOM.clientWidth)
      ) {
        view.dispatch({
          effects: EditorView.scrollIntoView(sample.pos, { y: 'start', yMargin: 0 }),
        });
      }
      measure(view);
    },
    destroy() {
      visible = null;
    },
  };
}
