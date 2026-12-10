import { readFileSync } from 'fs';
import { resolve } from 'path';
import { EditorState } from '@codemirror/state';
import type { Diagnostic } from '@codemirror/lint';
import type { EditorView } from '@codemirror/view';
import { lspToCMDiagnostics } from '../../../../components/Editor/codemirror/diagnostics';
import { loadLanguageSupport } from '../../../../components/Editor/codemirror/languages';
import type { LSPDiagnostic } from '../../../../stores/lspStore';

const PY = '/proj/a.py';
const TS = '/proj/a.ts';
const RS = '/proj/src/main.rs';
const GO = '/proj/a.go';
// TSX is deliberately never loaded here: it stands in for a file whose
// language module has not finished loading when the tooltip opens.
const UNLOADED_TSX = '/proj/a.tsx';

// Messages captured on deliberately broken files with pyright 1.1.410 (CLI
// JSON; the same text its language server publishes), tsc 6.0.2 --strict, and
// gopls v0.22.0 `check`. The rustc fixture is rustc 1.96's E0308 message plus
// its primary span label, joined with a newline the way rust-analyzer's
// flycheck_to_proto.rs publishes it; RA_NATIVE is rust-analyzer 1.96's own
// diagnostic text. Pyright indents follow-on lines with U+00A0, which must
// survive untouched.
const PYRIGHT_ASSIGN =
  'Type "Literal[\'not an int\']" is not assignable to declared type "int"\n' +
  '  "Literal[\'not an int\']" is not assignable to "int"';
const PYRIGHT_ESCAPED_LITERAL =
  "Type \"Literal['x']\" is not assignable to declared type \"Literal['it\\'s']\"\n" +
  "\u00a0\u00a0\"Literal['x']\" is not assignable to type \"Literal['it\\'s']\"";
const TSC_TEMPLATE = "Type '\"no\"' is not assignable to type '`it's ${string}`'.";
const TSC_PROPERTY = "Property 'nope' does not exist on type '{ a: number; }'.";
const RUSTC_MISMATCH = 'mismatched types\nexpected `i32`, found `&str`';
const RA_NATIVE = "expected i32, found &'static str";
// Pyright echoes source text with its own quotes, so a code span can contain
// the delimiter itself.
const PYRIGHT_REVEAL = 'Type of "os.environ["HOME"]" is "str"';
const PYRIGHT_INNER_DQ =
  'Type "Literal[\'zz\']" is not assignable to declared type "Literal[\'a" b\']"\n' +
  '\u00a0\u00a0"Literal[\'zz\']" is not assignable to type "Literal[\'a" b\']"';
// tsc quotes types that hold the delimiter, apostrophes and newlines.
const TSC_INDEX =
  "Element implicitly has an 'any' type because expression of type '\"a' b \"' can't be used to index type '{ a: number; }'.\n" +
  "  Property 'a' b ' does not exist on type '{ a: number; }'.";
// tsc keeps a property name's own single quotes, so a double quote inside it
// is content, not a nested string.
const TSC_QUOTED_KEY =
  "Type '{ 'a\" b': number; }' is not assignable to type '{ 'a\" b': string; }'.\n" +
  "  Types of property ''a\" b'' are incompatible.\n" +
  "    Type 'number' is not assignable to type 'string'.";
const TSC_QUOTED_KEY_SPACE =
  "Type '{ 'a \"b': number; }' is not assignable to type '{ 'a \"b': string; }'.\n" +
  "  Types of property ''a \"b'' are incompatible.\n" +
  "    Type 'number' is not assignable to type 'string'.";
const TSC_ESCAPED_INDEX =
  "Element implicitly has an 'any' type because expression of type '\"x\\\"y\"' can't be used to index type '{ a: number; }'.\n" +
  "  Property 'x\"y' does not exist on type '{ a: number; }'.";
const TSC_APOSTROPHE_LITERAL = "Type '\"a' b '\"' is not assignable to type '\"ok\"'.";
const TSC_KEY_THEN_LITERAL = "Type '{ 'a \"b': number; }' is not assignable to type '\"ok\"'.";
const TSC_MULTILINE_TEMPLATE = "Type '\"no\"' is not assignable to type '`one\ntwo ${string}`'.";
const GOPLS_CONVERT =
  'cannot use "not an int" (untyped string constant) as int value in variable declaration';

const doc = EditorState.create({ doc: 'x: int = "not an int"\n' }).doc;

function toCM(message: string, filePath: string, extra: Partial<LSPDiagnostic> = {}): Diagnostic {
  const lsp: LSPDiagnostic = {
    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
    severity: 1,
    message,
    ...extra,
  };
  const [diagnostic] = lspToCMDiagnostics([lsp], doc, filePath);
  return diagnostic;
}

function render(diagnostic: Diagnostic): HTMLElement {
  const host = document.createElement('span');
  host.appendChild(diagnostic.renderMessage!({} as EditorView));
  return host;
}

function codeSpans(host: HTMLElement): string[] {
  return Array.from(host.querySelectorAll('.firn-diagnostic-code')).map((el) => el.textContent!);
}

beforeAll(async () => {
  for (const file of [PY, TS, RS, GO]) {
    await expect(loadLanguageSupport(file)).resolves.not.toBeNull();
  }
});

describe('lspToCMDiagnostics code highlighting (#623)', () => {
  it('colors pyright double-quoted types as Python and keeps the suffix plain', () => {
    const diagnostic = toCM(PYRIGHT_ASSIGN, PY, {
      source: 'basedpyright',
      code: 'reportAssignmentType',
    });

    // CodeMirror's plain message string is unchanged.
    expect(diagnostic.message).toBe(`${PYRIGHT_ASSIGN} [basedpyright reportAssignmentType]`);

    const host = render(diagnostic);
    expect(host.textContent).toBe(diagnostic.message);
    expect(codeSpans(host)).toEqual([
      "Literal['not an int']",
      'int',
      "Literal['not an int']",
      'int',
    ]);
    // Quote delimiters stay outside the colored span, as plain prose.
    expect(host.querySelector('.firn-diagnostic-code')!.previousSibling!.textContent).toBe(
      'Type "'
    );
    // Real Python parse: the inner literal is a string token.
    const strings = Array.from(host.querySelectorAll('.firn-diagnostic-code .firn-hover-string'));
    expect(strings.map((el) => el.textContent)).toEqual(["'not an int'", "'not an int'"]);
    expect(host.querySelector('.firn-diagnostic-code .firn-hover-variable')?.textContent).toBe(
      'Literal'
    );
    // The source/code suffix is never parsed as code.
    expect(host.lastChild!.nodeType).toBe(Node.TEXT_NODE);
    expect(host.lastChild!.textContent).toContain('[basedpyright reportAssignmentType]');
  });

  it('leaves a message with no quoted code plain', () => {
    const diagnostic = toCM('Expression value is unused', PY, { source: 'basedpyright' });
    expect(diagnostic.message).toBe('Expression value is unused [basedpyright]');
    const host = render(diagnostic);
    expect(host.textContent).toBe(diagnostic.message);
    expect(codeSpans(host)).toEqual([]);
  });

  it('treats an unbalanced quote as prose without throwing', () => {
    const message = 'Expected expression "foo';
    expect(() => toCM(message, PY)).not.toThrow();
    expect(codeSpans(render(toCM(message, PY)))).toEqual([]);
  });

  it('keeps a delimiter inside pyright-echoed code from coloring the prose after it', () => {
    const host = render(toCM(PYRIGHT_REVEAL, PY));
    expect(host.textContent).toBe(PYRIGHT_REVEAL);
    expect(codeSpans(host)).toEqual(['os.environ["HOME"]', 'str']);
  });

  it('keeps a delimiter inside a nested Python string within the span', () => {
    const host = render(toCM(PYRIGHT_INNER_DQ, PY));
    expect(host.textContent).toBe(PYRIGHT_INNER_DQ);
    expect(codeSpans(host)).toEqual([
      "Literal['zz']",
      "Literal['a\" b']",
      "Literal['zz']",
      "Literal['a\" b']",
    ]);
  });

  it('never colors tsc prose around a quoted key that holds the delimiter', () => {
    const host = render(toCM(TSC_INDEX, TS));
    expect(host.textContent).toBe(TSC_INDEX);
    // `'a' b '` is ambiguous: its first quote pair is taken as code, and the
    // quote after `b ` opens nothing because a span never starts with a space.
    expect(codeSpans(host)).toEqual(['any', '"a\' b "', '{ a: number; }', 'a', '{ a: number; }']);
  });

  it('treats a double quote inside a quoted property name as content', () => {
    const host = render(toCM(TSC_QUOTED_KEY, TS));
    expect(host.textContent).toBe(TSC_QUOTED_KEY);
    // The key's own quote ends each type early (ceiling), but no prose is code.
    expect(codeSpans(host)).toEqual(['{ \'a" b', '{ \'a" b', "'a\" b'", 'number', 'string']);
  });

  it('drops a nested string that would run from one quoted type into the next', () => {
    const host = render(toCM(TSC_QUOTED_KEY_SPACE, TS));
    expect(host.textContent).toBe(TSC_QUOTED_KEY_SPACE);
    expect(codeSpans(host)).toEqual(['number', 'string']);
  });

  it('keeps a string literal whose apostrophes look like a close and reopen', () => {
    const host = render(toCM(TSC_APOSTROPHE_LITERAL, TS));
    expect(host.textContent).toBe(TSC_APOSTROPHE_LITERAL);
    expect(codeSpans(host)).toEqual(['"a\' b \'"', '"ok"']);
  });

  it("does not take the next type's opening double quote as a nested close", () => {
    const host = render(toCM(TSC_KEY_THEN_LITERAL, TS));
    expect(host.textContent).toBe(TSC_KEY_THEN_LITERAL);
    expect(codeSpans(host)).toEqual(['"ok"']);
  });

  it('honors an escaped quote inside a nested tsc string', () => {
    const host = render(toCM(TSC_ESCAPED_INDEX, TS));
    expect(host.textContent).toBe(TSC_ESCAPED_INDEX);
    expect(codeSpans(host)).toEqual(['any', '"x\\"y"', '{ a: number; }', 'x"y', '{ a: number; }']);
  });

  it('lets a nested template string carry its newline', () => {
    const host = render(toCM(TSC_MULTILINE_TEMPLATE, TS));
    expect(host.textContent).toBe(TSC_MULTILINE_TEMPLATE);
    expect(codeSpans(host)).toEqual(['"no"', '`one\ntwo ${string}`']);
  });

  it('only colors the balanced spans when a stray quote is present', () => {
    const message = 'Expected "x" but "y';
    const host = render(toCM(message, PY));
    expect(host.textContent).toBe(message);
    expect(codeSpans(host)).toEqual(['x']);
  });

  it('keeps escaped quotes inside a pyright literal', () => {
    const host = render(toCM(PYRIGHT_ESCAPED_LITERAL, PY));
    expect(host.textContent).toBe(PYRIGHT_ESCAPED_LITERAL);
    expect(codeSpans(host)).toEqual([
      "Literal['x']",
      "Literal['it\\'s']",
      "Literal['x']",
      "Literal['it\\'s']",
    ]);
  });

  it('treats TypeScript single quotes as code, skipping apostrophes inside a type', () => {
    const template = render(toCM(TSC_TEMPLATE, TS));
    expect(template.textContent).toBe(TSC_TEMPLATE);
    expect(codeSpans(template)).toEqual(['"no"', "`it's ${string}`"]);

    const property = render(toCM(TSC_PROPERTY, TS));
    expect(codeSpans(property)).toEqual(['nope', '{ a: number; }']);
    expect(property.querySelector('.firn-hover-type, .firn-hover-variable')).not.toBeNull();
  });

  it('ignores apostrophes that sit inside words', () => {
    const message = "Cannot find name 'x'. The module's export 'y' doesn't exist.";
    const host = render(toCM(message, TS));
    expect(host.textContent).toBe(message);
    expect(codeSpans(host)).toEqual(['x', 'y']);
  });

  it('ignores apostrophes after non-ASCII letters', () => {
    const message = "The café's export 'y' is unused.";
    const host = render(toCM(message, TS));
    expect(host.textContent).toBe(message);
    expect(codeSpans(host)).toEqual(['y']);
  });

  it('colors rustc backtick spans and leaves bare rust-analyzer text plain', () => {
    const host = render(toCM(RUSTC_MISMATCH, RS, { source: 'rustc', code: 'E0308' }));
    expect(host.textContent).toBe(`${RUSTC_MISMATCH} [rustc E0308]`);
    expect(codeSpans(host)).toEqual(['i32', '&str']);

    expect(codeSpans(render(toCM(RA_NATIVE, RS)))).toEqual([]);
  });

  // An info diagnostic gets a renderer only for quoted code, so its presence
  // shows what was found even where the language module is not loaded.
  it.each(['/proj/a.js', '/proj/a.jsx', '/proj/a.ts', '/proj/a.tsx'])(
    'finds single-quoted code in tsserver messages for %s',
    (file) => {
      expect(toCM("Cannot find name 'x'.", file, { severity: 3 }).renderMessage).toBeDefined();
      expect(toCM('Cannot find name "x".', file, { severity: 3 }).renderMessage).toBeUndefined();
    }
  );

  it('leaves gopls messages plain', () => {
    expect(codeSpans(render(toCM(GOPLS_CONVERT, GO)))).toEqual([]);
  });

  it('shows the text unchanged when the file language is not loaded', () => {
    const message = "Type 'string' is not assignable to type 'number'.";
    const host = render(toCM(message, UNLOADED_TSX));
    expect(host.textContent).toBe(message);
    expect(host.querySelector('[class*="firn-hover-"]')).toBeNull();
  });

  it('never alters the visible text of any captured server message', () => {
    const cases: Array<[string, string]> = [
      [PYRIGHT_ASSIGN, PY],
      [PYRIGHT_ESCAPED_LITERAL, PY],
      [TSC_TEMPLATE, TS],
      [TSC_PROPERTY, TS],
      [RUSTC_MISMATCH, RS],
      [RA_NATIVE, RS],
      [PYRIGHT_REVEAL, PY],
      [PYRIGHT_INNER_DQ, PY],
      [TSC_INDEX, TS],
      [TSC_MULTILINE_TEMPLATE, TS],
      [TSC_QUOTED_KEY, TS],
      [TSC_QUOTED_KEY_SPACE, TS],
      [TSC_ESCAPED_INDEX, TS],
      [TSC_APOSTROPHE_LITERAL, TS],
      [TSC_KEY_THEN_LITERAL, TS],
      [GOPLS_CONVERT, GO],
    ];
    for (const [message, file] of cases) {
      const diagnostic = toCM(message, file);
      const visible = diagnostic.renderMessage
        ? render(diagnostic).textContent
        : diagnostic.message;
      expect(visible).toBe(message);
    }
  });
});

// Colour was the tooltip's only severity cue before #697 retired its bars. The
// icon is named and holds no text node, so the rendered text still equals the
// message, and the lint panel (Cmd+Shift+M), which uses the same renderer,
// gets the same icon.
describe('lspToCMDiagnostics severity icon (#697)', () => {
  function icon(host: HTMLElement) {
    return host.querySelector('svg.firn-diagnostic-severity');
  }

  it.each([
    [1, 'Error'],
    [2, 'Warning'],
  ])('names severity %i "%s" with an icon before the message', (severity, label) => {
    const plain = render(toCM('Expression value is unused', PY, { severity }));
    expect(plain.firstChild).toBe(icon(plain));
    expect(icon(plain)).toHaveAttribute('role', 'img');
    expect(icon(plain)).toHaveAttribute('aria-label', label);
    expect(icon(plain)!.textContent).toBe('');
    expect(plain.textContent).toBe('Expression value is unused');

    const coded = render(toCM(PYRIGHT_ASSIGN, PY, { severity }));
    expect(icon(coded)).toHaveAttribute('aria-label', label);
    expect(coded.textContent).toBe(PYRIGHT_ASSIGN);
    expect(codeSpans(coded)).toHaveLength(4);
  });

  it.each([3, 4, undefined])('gives severity %s no icon', (severity) => {
    // No quoted code: CodeMirror's plain renderer, as before.
    expect(toCM('Expression value is unused', PY, { severity }).renderMessage).toBeUndefined();

    const coded = render(toCM(PYRIGHT_ASSIGN, PY, { severity }));
    expect(icon(coded)).toBeNull();
    expect(coded.textContent).toBe(PYRIGHT_ASSIGN);
  });

  it('keeps the icon while the language module is still loading', () => {
    const message = "Type 'string' is not assignable to type 'number'.";
    const host = render(toCM(message, UNLOADED_TSX, { severity: 2 }));
    expect(icon(host)).toHaveAttribute('aria-label', 'Warning');
    expect(host.textContent).toBe(message);
  });

  // Keep raw-DOM severity icons aligned with icons/index.tsx (AlertCircleIcon
  // and AlertTriangleIcon) so the tooltip/lint panel never drifts from React.
  it('draws the same Feather geometry as AlertCircleIcon and AlertTriangleIcon', () => {
    const iconsSource = readFileSync(
      resolve(__dirname, '../../../../components/icons/index.tsx'),
      'utf8'
    );
    const trianglePath = iconsSource.match(
      /function AlertTriangleIcon[\s\S]*?<path d="([^"]+)"/
    )?.[1];
    expect(trianglePath).toBeDefined();

    const errSvg = icon(render(toCM('err', PY, { severity: 1 })))!;
    const warnSvg = icon(render(toCM('warn', PY, { severity: 2 })))!;
    for (const svg of [errSvg, warnSvg]) {
      expect(svg).toHaveAttribute('viewBox', '0 0 24 24');
      expect(svg).toHaveAttribute('stroke-linecap', 'round');
      expect(svg).toHaveAttribute('stroke-linejoin', 'round');
    }
    expect(warnSvg.querySelector('path')?.getAttribute('d')).toContain(trianglePath!);
    expect(errSvg.querySelector('path')?.getAttribute('d')).toContain('M12 8v4M12 16h.01');
  });
});
