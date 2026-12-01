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

/** How one language server marks code inside its messages. */
interface CodeQuoting {
  /** The quote the server wraps code in. */
  quote: string;
  /** The language's own string quotes, which can appear inside that code. */
  nested: string;
}

const TSSERVER: CodeQuoting = { quote: "'", nested: '"`' };

/**
 * Per-language quoting, checked against real output: pyright/basedpyright wrap
 * code in double quotes, tsserver in single quotes, rustc backticks. gopls has
 * no consistent marker (most of its double quotes are Go string literals inside
 * bare code), so Go and unlisted languages stay plain.
 */
const CODE_QUOTING: Record<string, CodeQuoting> = {
  Python: { quote: '"', nested: "'" },
  JavaScript: TSSERVER,
  JSX: TSSERVER,
  TypeScript: TSSERVER,
  TSX: TSSERVER,
  Rust: { quote: '`', nested: '' },
};

// What may sit just outside a code span. A quote after anything else (a
// letter in "doesn't", a `]` in `d["k"]`) never opens one; a quote before
// anything else (`it's`, `["HOME"]`) never closes one. `\s` covers the U+00A0
// pyright indents follow-on lines with; `]` is left out of the closers so a
// subscript inside echoed code doesn't end its span.
const BEFORE_OPEN = /[\s(]/;
const AFTER_CLOSE = /[\s.,;:!?)]/;
const EDGE_SPACE = /^\s|\s$/;
const WORD_CHAR = /[\p{L}\p{N}_]/u;

const closesAt = (text: string, i: number) =>
  i + 1 === text.length || AFTER_CLOSE.test(text[i + 1]);

/**
 * Index of the quote closing the span opened at `open`, or -1. Quotes inside a
 * nested string (pyright `Literal['a" b']`, tsc `'"a' b "'`) are skipped. A
 * nested quote opens a string only when the character before it is not a
 * letter, digit or underscore, so the `"` in tsc's quoted key `'a" b'` is
 * content. An LF ends the search unless it is inside a template string or
 * escaped inside a nested string. A nested "string" that runs past a close
 * into what looks like the next span's open (`}' is not assignable to type
 * '{`) was likely never one, so the span is dropped.
 */
function findClose(text: string, open: number, { quote, nested }: CodeQuoting): number {
  let inString = '';
  let passedClose = false;
  for (let i = open + 1; i < text.length; i++) {
    const c = text[i];
    if (c === '\n' && inString !== '`') return -1;
    if (inString) {
      if (c === '\\') {
        i++;
      } else if (c === inString) {
        inString = '';
      } else if (c === quote) {
        // `'"a' b '"'`: a quote right before the nested string's close, which the
        // span's own close follows, is content rather than the next span opening.
        const endsNested =
          text[i + 1] === inString && text[i + 2] === quote && closesAt(text, i + 2);
        if (passedClose && BEFORE_OPEN.test(text[i - 1]) && !endsNested) return -1;
        if (closesAt(text, i)) passedClose = true;
      }
    } else if (nested.includes(c) && !WORD_CHAR.test(text[i - 1])) {
      inString = c;
      passedClose = false;
    } else if (c === quote && closesAt(text, i)) {
      return i;
    }
  }
  return -1;
}

/**
 * Returns the [from, to) content ranges of quoted code in `text`. A span never
 * starts or ends with whitespace, so the quote after `b ` in tsc's `'a' b '`
 * opens nothing; an unmatched quote stays prose.
 *
 * ponytail: best-effort boundary heuristic, not a grammar. It handles the
 * shapes servers print for code. Text from the user's code that a message
 * repeats (a name, path, string value, lib name or note that holds the
 * delimiter, such as tsc's `'a' b '` key) can end a span early, shrink it, or
 * color nearby words. The visible text and the plain source/code suffix never
 * change, only the coloring; doing better needs structured type data that LSP
 * diagnostics don't carry.
 */
function findCodeSpans(text: string, quoting: CodeQuoting): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  let open = text.indexOf(quoting.quote);
  while (open !== -1) {
    const close =
      open === 0 || BEFORE_OPEN.test(text[open - 1]) ? findClose(text, open, quoting) : -1;
    if (close === -1 || EDGE_SPACE.test(text.slice(open + 1, close))) {
      open = text.indexOf(quoting.quote, open + 1);
      continue;
    }
    if (close > open + 1) spans.push([open + 1, close]);
    open = text.indexOf(quoting.quote, close + 1);
  }
  return spans;
}

/**
 * Renders `message` with each code span colored by the file's own language
 * parser, the way the hover tooltip colors code. Text outside the spans,
 * including the quote delimiters, and `suffix` stay plain text; the visible
 * text always equals message+suffix.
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
 * Clamps positions to valid document bounds. `message` stays the plain string,
 * and messages that quote code also get a `renderMessage` that marks that code.
 * CodeMirror renders it in both the hover tooltip and its lint panel (Cmd+Shift+M);
 * theme.ts colors the marked code in the tooltip only, so panel rows, including
 * the system-highlighted selected row, keep their inherited text color.
 */
export function lspToCMDiagnostics(
  lspDiagnostics: LSPDiagnostic[],
  doc: { length: number; line: (n: number) => { from: number; to: number }; lines: number },
  filePath: string
): Diagnostic[] {
  const quoting = CODE_QUOTING[getLanguageDescription(filePath)?.name ?? ''];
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
    const spans = quoting ? findCodeSpans(diag.message, quoting) : [];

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
