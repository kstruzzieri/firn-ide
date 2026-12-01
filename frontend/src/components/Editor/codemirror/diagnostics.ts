/**
 * CodeMirror Diagnostics Integration
 *
 * Converts LSP diagnostics into CodeMirror lint diagnostics and provides
 * a reconfigurable compartment for the editor extension stack.
 */

import { Compartment } from '@codemirror/state';
import { type Diagnostic, lintGutter, setDiagnostics as cmSetDiagnostics } from '@codemirror/lint';
import type { EditorView } from '@codemirror/view';
import type { LSPDiagnostic } from '../../../stores/lspStore';
import { appendSpan, highlightSignatureParts } from './hover';
import { getLanguageDescription, getLoadedLanguageSupport } from './languages';

/** Compartment for the lint gutter extension. */
export const diagnosticsCompartment = new Compartment();

/**
 * Creates the initial diagnostics extensions for the editor.
 * Returns the lint gutter (empty until diagnostics are pushed).
 */
export function diagnosticsExtensions() {
  return [diagnosticsCompartment.of(lintGutter())];
}

/**
 * Maps LSP severity to CodeMirror lint severity.
 * LSP: 1=Error, 2=Warning, 3=Information, 4=Hint
 */
function mapSeverity(lspSeverity?: number): 'error' | 'warning' | 'info' {
  switch (lspSeverity) {
    case 1:
      return 'error';
    case 2:
      return 'warning';
    default:
      return 'info';
  }
}

/**
 * The quote each language's server wraps around code in its messages, checked
 * against real output: pyright/basedpyright use double quotes, tsserver single
 * quotes, rustc backticks. gopls has no delimiter (its double quotes are Go
 * string literals inside bare code), so Go and unlisted languages stay plain.
 */
const CODE_QUOTE: Record<string, string> = {
  Python: '"',
  JavaScript: "'",
  JSX: "'",
  TypeScript: "'",
  TSX: "'",
  Rust: '`',
};

// Unicode-aware: an apostrophe after `é` in prose is no more an opener than one after `e`.
const WORD_CHAR = /[\p{L}\p{N}_]/u;

/**
 * Returns the [from, to) content ranges of quoted code in `text`. A quote opens
 * a span only when no word character precedes it, and closes one only when no
 * word character follows, so apostrophes ("doesn't", `it's` inside a type)
 * never pair up. Spans stay on one line; an unmatched quote stays prose.
 *
 * ponytail: boundary heuristic, not a grammar. A quote inside a quoted type that
 * is followed by a non-word char (pyright `Literal['a" b']`) ends the span early;
 * the text is still unchanged, only the coloring splits.
 */
function findCodeSpans(text: string, quote: string): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  let open = text.indexOf(quote);
  while (open !== -1) {
    let close = -1;
    if (!WORD_CHAR.test(text[open - 1] ?? '')) {
      const lineEnd = text.indexOf('\n', open);
      for (let j = text.indexOf(quote, open + 1); j !== -1; j = text.indexOf(quote, j + 1)) {
        if (lineEnd !== -1 && j > lineEnd) break;
        if (!WORD_CHAR.test(text[j + 1] ?? '')) {
          close = j;
          break;
        }
      }
    }
    if (close === -1) {
      open = text.indexOf(quote, open + 1);
    } else {
      if (close > open + 1) spans.push([open + 1, close]);
      open = text.indexOf(quote, close + 1);
    }
  }
  return spans;
}

/**
 * Renders `message` with each code span colored by the file's own language
 * parser, the way the hover tooltip colors code. Prose, the quote delimiters
 * and `suffix` stay plain text; the visible text always equals message+suffix.
 */
function renderCodeMessage(
  message: string,
  spans: Array<[number, number]>,
  suffix: string,
  filePath: string
): Node {
  // The language module loads lazily; until it has, show the text unchanged.
  if (!getLoadedLanguageSupport(filePath)) return document.createTextNode(message + suffix);

  const fragment = document.createDocumentFragment();
  let last = 0;
  for (const [from, to] of spans) {
    fragment.append(message.slice(last, from));
    const code = document.createElement('span');
    code.className = 'firn-diagnostic-code';
    for (const part of highlightSignatureParts(message.slice(from, to), filePath)) {
      appendSpan(code, part.text, part.className);
    }
    fragment.append(code);
    last = to;
  }
  fragment.append(message.slice(last) + suffix);
  return fragment;
}

/**
 * Converts LSP diagnostics into CodeMirror Diagnostic objects for the given document.
 * Clamps positions to valid document bounds. `message` stays the plain string
 * (the lint panel and screen readers read it); messages that quote code also
 * get a `renderMessage` that colors that code for the hover tooltip.
 */
export function lspToCMDiagnostics(
  lspDiagnostics: LSPDiagnostic[],
  doc: { length: number; line: (n: number) => { from: number; to: number }; lines: number },
  filePath: string
): Diagnostic[] {
  const quote = CODE_QUOTE[getLanguageDescription(filePath)?.name ?? ''];
  const result: Diagnostic[] = [];

  for (const diag of lspDiagnostics) {
    // LSP lines are 0-based, CodeMirror doc.line() is 1-based
    const startLine = Math.min(diag.range.start.line + 1, doc.lines);
    const endLine = Math.min(diag.range.end.line + 1, doc.lines);

    const startLineInfo = doc.line(startLine);
    const endLineInfo = doc.line(endLine);

    const from = Math.min(startLineInfo.from + diag.range.start.character, startLineInfo.to);
    const to = Math.min(endLineInfo.from + diag.range.end.character, endLineInfo.to);

    // Build message with optional source/code
    const label = [diag.source, diag.code !== undefined ? String(diag.code) : null]
      .filter(Boolean)
      .join(' ');
    const suffix = label ? ` [${label}]` : '';
    const spans = quote ? findCodeSpans(diag.message, quote) : [];

    result.push({
      from: Math.max(0, from),
      to: Math.max(from, Math.min(to, doc.length)),
      severity: mapSeverity(diag.severity),
      message: diag.message + suffix,
      ...(spans.length > 0 && {
        renderMessage: () => renderCodeMessage(diag.message, spans, suffix, filePath),
      }),
    });
  }

  return result;
}

/**
 * Pushes LSP diagnostics into a CodeMirror EditorView via the lint system.
 * This replaces all current diagnostics for the document.
 */
export function updateEditorDiagnostics(
  view: EditorView,
  lspDiagnostics: LSPDiagnostic[],
  filePath: string
): void {
  const cmDiags = lspToCMDiagnostics(lspDiagnostics, view.state.doc, filePath);
  view.dispatch(cmSetDiagnostics(view.state, cmDiags));
}
