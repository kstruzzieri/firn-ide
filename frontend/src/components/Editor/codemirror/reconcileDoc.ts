import type { EditorView } from '@codemirror/view';
import { Annotation, EditorSelection, Transaction } from '@codemirror/state';
import { diffSequences } from '../../../utils/lineDiff';

/** Identifies authoritative external content updates so they are not persisted as user edits. */
export const externalDocUpdate = Annotation.define<boolean>();

// Keep terminators, including a final newline. Offsets are UTF-16 positions
// in this document, with one extra entry for the end of the last token.
function linesWithOffsets(text: string) {
  const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const offsets = [0];
  for (const line of lines) offsets.push(offsets[offsets.length - 1] + line.length);
  return { lines, offsets };
}

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;

/** Apply external edits together, preserving history in the unchanged gaps. */
export function reconcileDoc(view: EditorView, content: string, maxTraceBytes?: number): void {
  // The document keeps every line break as \n, so a file saved with \r\n or \r
  // would otherwise differ from it everywhere and be replaced whole.
  const nextContent = content.includes('\r') ? view.state.toText(content).toString() : content;
  const cur = view.state.doc.toString();
  if (cur === nextContent) return;

  const a = linesWithOffsets(cur);
  const b = linesWithOffsets(nextContent);
  const hunks = diffSequences(a.lines, b.lines, maxTraceBytes);
  const changes = view.state.changes(
    hunks.map(({ fromA, toA, fromB, toB }) => {
      const hunkFrom = a.offsets[fromA];
      const hunkTo = a.offsets[toA];
      let from = hunkFrom;
      let to = hunkTo;
      let start = b.offsets[fromB];
      let end = b.offsets[toB];
      // Preserve selection and undo beside an edit on the same line.
      while (from < to && start < end && cur[from] === nextContent[start]) {
        from++;
        start++;
      }
      // Do not split a UTF-16 surrogate pair when two code points share a high surrogate.
      if (from > hunkFrom && isHighSurrogate(cur.charCodeAt(from - 1))) {
        from--;
        start--;
      }
      while (to > from && end > start && cur[to - 1] === nextContent[end - 1]) {
        to--;
        end--;
      }
      // Do not split a UTF-16 surrogate pair when two code points share a low surrogate.
      if (to < hunkTo && isLowSurrogate(cur.charCodeAt(to))) {
        to++;
        end++;
      }
      return { from, to, insert: nextContent.slice(start, end) };
    })
  );

  // CodeMirror maps the two ends inward. If a replacement swallows both,
  // they can cross. Leave a caret after the replacement in that case.
  const { ranges, mainIndex } = view.state.selection;
  const selection = EditorSelection.create(
    ranges.map((range) => {
      const mapped = range.map(changes);
      return mapped.from > mapped.to ? EditorSelection.cursor(mapped.from) : mapped;
    }),
    mainIndex
  );

  view.dispatch({
    changes,
    selection,
    annotations: [Transaction.addToHistory.of(false), externalDocUpdate.of(true)],
  });
}
