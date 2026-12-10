/**
 * #697: one guard for every stylesheet and the editor theme, so the three
 * treatments retired as generic do not come back:
 *
 * - a CURVED left-edge bar: a one-sided coloured border, an inset edge shadow,
 *   or a narrow coloured ::before/::after stripe, on an element whose left
 *   corners are rounded, which is what bends the bar. A straight bar on a
 *   square element is allowed (stderr gutters, merge sides, tree rails, drop
 *   carets).
 * - a status dot: a small circle.
 * - a coloured glow: a `0 0 <blur>` box, text or drop shadow.
 *
 * jsdom resolves no CSS, so this reads the files and checks declarations. A
 * bar's corners can come from elsewhere: the element's base rule
 * (`.tab.dragOver` sets no radius of its own) or a class the component
 * composes with it (`styles.card` and `styles.justRan` on one element), so
 * both are read. A stripe's shape and fill can sit in separate rules for the
 * same pseudo-element, so those are merged. The editor theme is read from the
 * object CodeMirror receives.
 *
 * Ceiling: CSS nesting syntax is not read, and a `{` or `}` inside a string or
 * url() would confuse the brace walk (the stylesheets carry none today). Class
 * composition is read from `className={...}` expressions, `const`/`let`
 * assignments (excluding object lookup maps), array literals and template
 * literals.
 */
import { readdirSync, readFileSync } from 'fs';
import { join, relative, resolve, sep } from 'path';
import { buildChromeRules } from '../../components/Editor/codemirror/theme';
import { getSyntaxPalette } from '../../components/Editor/codemirror/palettes';

const SRC = resolve(__dirname, '../..');

type Check = 'curved bar' | 'status dot' | 'glow';

interface Rule {
  file: string;
  line: number;
  /** One selector from the rule's comma list. */
  selector: string;
  /** Enclosing at-rules, outermost first (`@keyframes failedPulse`). */
  at: string[];
  decls: Map<string, string>;
}

/** Per stylesheet: class → the classes a component applies with it. */
type Composition = Map<string, Map<string, Set<string>>>;

interface Kept {
  check: Check;
  file: string;
  /** A selector, or `@keyframes <name>`. */
  where: string;
  why: string;
}

/** Kept on purpose, each decided on the #697 canvas. One entry exempts one treatment. */
const KEPT: Kept[] = [
  {
    check: 'status dot',
    file: 'components/Editor/Editor.module.css',
    where: '.tabDot',
    why: 'the unsaved file tab: every editor shows it',
  },
  {
    check: 'glow',
    file: 'components/layout/PanelRail.module.css',
    where: ".rail[data-panel='golem']",
    why: 'Golem rail haze, raised 3x',
  },
  {
    check: 'glow',
    file: 'components/layout/PanelRail.module.css',
    where: ".rail[data-panel='golem'] .glyph img",
    why: 'Golem rail icon glow, raised 3x',
  },
  {
    check: 'glow',
    file: 'components/layout/IDEShell.module.css',
    where: '.golemPanel',
    why: 'Golem panel haze, raised 3x',
  },
  {
    check: 'glow',
    file: 'components/layout/PanelCommandBar.module.css',
    where: ".bar[data-panel='golem'] .tile",
    why: 'Golem tile halo, kept in #696',
  },
  {
    check: 'glow',
    file: 'components/layout/PanelCommandBar.module.css',
    where: ".bar[data-panel='golem'] .name",
    why: 'GOLEM wordmark, Golem chrome like the tile halo',
  },
  {
    check: 'glow',
    file: 'components/Editor/Editor.module.css',
    where: '.welcomeLogo',
    why: 'the welcome logo: the brand moment',
  },
  {
    check: 'glow',
    file: 'components/RunProfiles/RunProfileCard.module.css',
    where: '@keyframes failedPulse',
    why: 'run card state effects: left to the Run Profiles revamp',
  },
];

const toPosix = (path: string) => path.split(sep).join('/');

function walk(dir: string, keep: (name: string) => boolean): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : walk(path, keep);
    return keep(entry.name) ? [path] : [];
  });
}

/** Split at top-level `by`: `rgba(0, 0, 0, 0.2)` and `:is(.a, .b)` stay whole. */
function splitTop(value: string, by = ','): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < value.length; i++) {
    if (value[i] === '(') depth++;
    else if (value[i] === ')') depth--;
    else if (value[i] === by && depth === 0) {
      parts.push(value.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(value.slice(start).trim());
  return parts.filter(Boolean);
}

/** Space-separated tokens, keeping `fn(...)` whole. */
const tokens = (value: string) => splitTop(value.trim().replace(/\s+/g, ' '), ' ');

function parseDecls(body: string): Map<string, string> {
  const decls = new Map<string, string>();
  for (const part of body.split(';')) {
    const colon = part.indexOf(':');
    if (colon < 0) continue;
    const prop = part.slice(0, colon).trim().toLowerCase();
    if (prop) {
      const value = part
        .slice(colon + 1)
        .replace(/\s*!important\s*$/i, '')
        .trim();
      decls.set(prop, value);
    }
  }
  return decls;
}

/** Leaf rules of a stylesheet, one per top-level selector. */
function parseCss(source: string, file: string): Rule[] {
  // Blank comments out but keep their newlines, so line numbers stay true.
  const text = source.replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, ' '));
  const rules: Rule[] = [];
  const stack: { head: string; bodyStart: number }[] = [];
  let headStart = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '{') {
      // A statement such as `@import ...;` before the selector is not part of it.
      const head = text.slice(headStart, i).split(';').pop()!.trim();
      stack.push({ head, bodyStart: i + 1 });
      headStart = i + 1;
    } else if (text[i] === '}') {
      const open = stack.pop();
      if (!open) continue;
      const body = text.slice(open.bodyStart, i);
      if (!body.includes('{') && !open.head.startsWith('@')) {
        const line = text.slice(0, open.bodyStart).split('\n').length;
        const at = stack.map((s) => s.head).filter((h) => h.startsWith('@'));
        const decls = parseDecls(body);
        for (const selector of splitTop(open.head)) {
          rules.push({ file, line, selector: selector.replace(/\s+/g, ' '), at, decls });
        }
      }
      headStart = i + 1;
    }
  }
  return rules;
}

/** The chrome object CodeMirror receives, flattened: `&` nests under its parent. */
function themeRules(file: string): Rule[] {
  const rules: Rule[] = [];
  const visit = (selector: string, spec: Record<string, unknown>) => {
    const decls = new Map<string, string>();
    for (const [key, value] of Object.entries(spec)) {
      if (value !== null && typeof value === 'object') {
        for (const child of splitTop(key)) {
          const nested = child.includes('&')
            ? child.replace(/&/g, selector)
            : `${selector} ${child}`;
          visit(nested, value as Record<string, unknown>);
        }
      } else {
        decls.set(
          key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`),
          String(value)
        );
      }
    }
    if (decls.size > 0) rules.push({ file, line: 0, selector, at: [], decls });
  };
  for (const [key, spec] of Object.entries(buildChromeRules(getSyntaxPalette('glacier')))) {
    for (const selector of splitTop(key)) visit(selector, spec as Record<string, unknown>);
  }
  return rules;
}

/** Every `className={...}` expression, braces balanced, so concatenation counts. */
function classNameSpans(source: string): string[] {
  const spans: string[] = [];
  for (const m of source.matchAll(/className=\{/g)) {
    let depth = 1;
    let i = m.index + m[0].length;
    for (; i < source.length && depth > 0; i++) {
      if (source[i] === '{') depth++;
      else if (source[i] === '}') depth--;
    }
    spans.push(source.slice(m.index, i));
  }
  return spans;
}

/**
 * A `const`/`let` assignment's right side, to its top-level `;`, so a class list
 * built by concatenation (`styles.row + (on ? ' ' + styles.active : '')`) counts.
 * Functions are skipped: a component body's classes are not one element's.
 */
function assignmentSpans(source: string): string[] {
  const spans: string[] = [];
  for (const m of source.matchAll(/\b(?:const|let)\s+\w+(?:\s*:\s*[^=]+)?\s*=/g)) {
    let depth = 0;
    let i = m.index + m[0].length;
    for (; i < source.length; i++) {
      const c = source[i];
      if ('([{'.includes(c)) depth++;
      else if (')]}'.includes(c)) depth--;
      else if (c === ';' && depth === 0) break;
      if (depth < 0) break;
    }
    const rhs = source.slice(m.index + m[0].length, i).trim();
    // Skip object lookup maps ({ a: styles.a, b: styles.b }): mutually exclusive values.
    if (rhs.startsWith('{')) continue;
    const span = source.slice(m.index, i);
    if (!span.includes('=>') && !/\bfunction\b/.test(span)) spans.push(span);
  }
  return spans;
}

/** Classes each component applies together: `className` expressions, arrays, templates. */
function compositions(): Composition {
  const found: Composition = new Map();
  for (const path of walk(SRC, (n) => /\.tsx?$/.test(n) && !/\.test\./.test(n))) {
    const source = readFileSync(path, 'utf8');
    for (const [, name, spec] of source.matchAll(/import (\w+) from '(\.[^']+\.module\.css)'/g)) {
      const css = toPosix(relative(SRC, resolve(path, '..', spec)));
      const byClass = found.get(css) ?? new Map<string, Set<string>>();
      const ref = new RegExp(`\\b${name}\\.(\\w+)`, 'g');
      const literals = [...source.matchAll(/`[^`]*`|\[[^[\]]*\]/g)].map((m) => m[0]);
      for (const span of [...literals, ...classNameSpans(source), ...assignmentSpans(source)]) {
        const classes = [...span.matchAll(ref)].map((m) => `.${m[1]}`);
        for (const a of classes) {
          for (const b of classes) {
            if (a !== b) byClass.set(a, (byClass.get(a) ?? new Set()).add(b));
          }
        }
      }
      found.set(css, byClass);
    }
  }
  return found;
}

/** A length in px, or a unitless 0. */
const px = (value: string | undefined): number | null => {
  const m = value?.trim().match(/^(-?\d*\.?\d+)(px)?$/);
  return m && (m[2] || Number(m[1]) === 0) ? Number(m[1]) : null;
};

const isTransparent = (color: string) =>
  /^(transparent|none|inherit|initial|unset|currentcolor)?$/i.test(color.trim());

const BORDER_STYLES = /^(none|hidden|dotted|dashed|solid|double|groove|ridge|inset|outset)$/;

/** `3px solid red`, in any order → its width and colour. */
function parseBorder(value: string | undefined): { width: number; color: string } | null {
  if (!value) return null;
  let width: number | null = null;
  const rest: string[] = [];
  for (const token of tokens(value)) {
    const w = px(token);
    if (w !== null && width === null) width = w;
    else if (!BORDER_STYLES.test(token)) rest.push(token);
  }
  return width === null ? null : { width, color: rest.join(' ') };
}

/** The radius, when the top-left or bottom-left corner is rounded. */
function leftCornersRounded(decls: Map<string, string>): string | null {
  const corners: string[] = [];
  const short = decls.get('border-radius')?.split('/')[0];
  if (short) {
    // 1 value: all; 2: tl/br, tr/bl; 3: tl, tr/bl, br; 4: tl, tr, br, bl.
    const v = tokens(short);
    corners.push(v[0], v[3] ?? v[1] ?? v[0]);
  }
  for (const prop of ['border-top-left-radius', 'border-bottom-left-radius']) {
    const v = decls.get(prop);
    if (v) corners.push(tokens(v)[0]);
  }
  const rounded = corners.some((c) => c !== undefined && px(c) !== 0 && c !== '0%');
  return rounded ? (decls.get('border-radius') ?? corners.join(' ')) : null;
}

/** The radius, when the top-right or bottom-right corner is rounded. */
function rightCornersRounded(decls: Map<string, string>): string | null {
  const corners: string[] = [];
  const short = decls.get('border-radius')?.split('/')[0];
  if (short) {
    // 1 value: all; 2: tl/br, tr/bl; 3: tl, tr/bl, br; 4: tl, tr, br, bl.
    const v = tokens(short);
    corners.push(v[1] ?? v[0], v[2] ?? v[0]);
  }
  for (const prop of ['border-top-right-radius', 'border-bottom-right-radius']) {
    const v = decls.get(prop);
    if (v) corners.push(tokens(v)[0]);
  }
  const rounded = corners.some((c) => c !== undefined && px(c) !== 0 && c !== '0%');
  return rounded ? (decls.get('border-radius') ?? corners.join(' ')) : null;
}

/** True when a square element of side `size` is rounded into a circle/dot. */
function isRoundDot(decls: Map<string, string>, size: number): boolean {
  const raw = decls.get('border-radius')?.split('/')[0]?.trim();
  if (!raw) return false;
  const parts = tokens(raw);
  if (parts.length === 0) return false;
  return parts.every((part) => {
    const pct = part.match(/^(\d*\.?\d+)%$/);
    if (pct) return Number(pct[1]) >= 50;
    const len = px(part);
    return len !== null && len > 0 && len >= size / 2;
  });
}

/** The radius, when any corner is rounded: a stripe rounded anywhere is itself curved. */
function anyCornerRounded(decls: Map<string, string>): string | null {
  const radius = [
    decls.get('border-radius')?.split('/')[0],
    ...['top-left', 'top-right', 'bottom-right', 'bottom-left'].map((c) =>
      decls.get(`border-${c}-radius`)
    ),
  ].filter((v): v is string => v !== undefined);
  const rounded = radius.some((v) => tokens(v).some((c) => px(c) !== 0 && c !== '0%'));
  return rounded ? radius.join(' ') : null;
}

/** The selector's last compound, with a CSS Modules `:global(...)` wrapper removed. */
const subjectOf = (selector: string) =>
  (splitTop(selector, ' ').pop() ?? '').replace(/^:global\(([^)]*)\)/, '$1');

/** `.sessionTab.dragOver::before` → `.sessionTab`: the element's own base class. */
function baseClass(selector: string): string | null {
  return subjectOf(selector).match(/^\.[\w-]+/)?.[0] ?? null;
}

const pseudoOf = (selector: string) => selector.match(/::?(before|after)\b/)?.[1] ?? null;

/** `.horizontal .dragZone::after` → `.horizontal`: the context a rule applies in. */
const contextOf = (selector: string) => splitTop(selector, ' ').slice(0, -1).join(' ');

/**
 * The declarations the cascade layers under a rule. A pseudo-element merges
 * every rule for the same base class and pseudo; an element takes its base
 * rule and the classes composed with it.
 */
function effective(rule: Rule, rules: Rule[], partners: Set<string>): Map<string, string> {
  const base = baseClass(rule.selector);
  const pseudo = pseudoOf(rule.selector);
  const merged = new Map<string, string>();
  const context = contextOf(rule.selector);
  for (const other of rules) {
    if (other.file !== rule.file || other === rule || other.at.length > 0) continue;
    // A context-free rule applies everywhere; another context is another element.
    const sameContext = [context, ''].includes(contextOf(other.selector));
    const layered = pseudo
      ? base !== null &&
        baseClass(other.selector) === base &&
        pseudoOf(other.selector) === pseudo &&
        sameContext
      : sameContext &&
        (subjectOf(other.selector) === base || partners.has(subjectOf(other.selector)));
    if (layered) for (const [k, v] of other.decls) merged.set(k, v);
  }
  for (const [k, v] of rule.decls) merged.set(k, v);
  return merged;
}

/** A coloured edge bar of at least 2px that the opposite edge does not share. */
function edgeBar(
  d: Map<string, string>,
  pseudo: boolean
): { detail: string; side: 'left' | 'right' | 'any' } | null {
  const all = parseBorder(d.get('border'));
  const left = parseBorder(d.get('border-left') ?? d.get('border-inline-start')) ?? all;
  const leftWidth = px(d.get('border-left-width')) ?? left?.width ?? 0;
  const leftColor = d.get('border-left-color') ?? left?.color ?? '';
  if (leftWidth >= 2 && !isTransparent(leftColor)) {
    const rightBorder = parseBorder(d.get('border-right') ?? d.get('border-inline-end')) ?? all;
    const rightWidth = px(d.get('border-right-width')) ?? rightBorder?.width ?? 0;
    const rightColor = d.get('border-right-color') ?? rightBorder?.color ?? '';
    const rightMatches = rightWidth === leftWidth && !isTransparent(rightColor);
    if (!rightMatches) return { detail: `border-left ${leftWidth}px ${leftColor}`, side: 'left' };
  }
  for (const shadow of splitTop(d.get('box-shadow') ?? '')) {
    const t = tokens(shadow);
    if (!t.includes('inset')) continue;
    const rest = t.filter((tok) => tok !== 'inset');
    const lengths = rest.map(px);
    const [x, y, blur] = lengths.filter((l): l is number => l !== null);
    const color = rest.filter((_, i) => lengths[i] === null).join(' ');
    if (
      x !== undefined &&
      Math.abs(x) >= 2 &&
      y === 0 &&
      (blur ?? 0) === 0 &&
      !isTransparent(color)
    ) {
      return { detail: `box-shadow: ${shadow}`, side: x > 0 ? 'left' : 'right' };
    }
  }
  if (pseudo) {
    const width = px(d.get('width'));
    const inset = d.has('inset') ? tokens(d.get('inset')!) : [];
    const insetTop = inset[0];
    const insetBottom = inset[2] ?? inset[0];
    const tall =
      (d.has('top') && d.has('bottom')) ||
      /%$/.test(d.get('height') ?? '') ||
      (insetTop !== undefined && insetTop !== 'auto' && insetBottom !== 'auto');
    // At the left edge: a centred grip line (`left: 50%`) is not an edge bar.
    const left = d.get('left') ?? (inset.length > 0 ? (inset[3] ?? inset[1] ?? inset[0]) : 'auto');
    const atLeft = left === 'auto' || (px(left) ?? Infinity) <= 2;
    // Any visible layer fills it: a gradient over a transparent colour still draws.
    const fill = ['background', 'background-color', 'background-image']
      .map((prop) => d.get(prop))
      .find((value) => value !== undefined && !isTransparent(value));
    if (width !== null && width >= 2 && width <= 4 && tall && atLeft && fill) {
      return { detail: `${width}px stripe`, side: 'any' };
    }
  }
  return null;
}

/** Only a colour that is black as a whole: `var(--a, #000)` or a mix is not. */
const isShade = (color: string) =>
  isTransparent(color) ||
  /^(black|#000([0-9a-f]|000([0-9a-f]{2})?)?|rgba?\(\s*0[\s,]+0[\s,]+0\s*([,/][^()]*)?\))$/i.test(
    color.trim()
  );

/** A glow: no offset, a blur wider than a 1px soft edge, and not a black shade. */
function glows(shadow: string): boolean {
  const t = tokens(shadow);
  if (t.includes('inset')) return false;
  const lengths = t.map(px);
  const [x, y, blur] = lengths.filter((l): l is number => l !== null);
  if (x !== 0 || y !== 0 || blur === undefined || blur <= 1) return false;
  return !isShade(t.filter((_, i) => lengths[i] === null).join(' '));
}

/** Every `drop-shadow(...)` argument in a filter, nested functions intact. */
const dropShadows = (filter: string) =>
  tokens(filter)
    .filter((f) => f.startsWith('drop-shadow('))
    .map((f) => f.slice('drop-shadow('.length, -1));

interface Hit {
  check: Check;
  file: string;
  where: string;
  text: string;
}

function scan(rules: Rule[], composition: Composition, kept: Kept[] = KEPT): Hit[] {
  const isKept = (check: Check, file: string, where: string) =>
    kept.some((k) => k.check === check && k.file === file && k.where === where);
  const hits: Hit[] = [];
  const stripes = new Set<string>();
  const bars = new Set<string>();
  const dots = new Set<string>();
  for (const rule of rules) {
    const where = rule.at.find((a) => a.startsWith('@keyframes')) ?? rule.selector;
    const report = (check: Check, detail: string) => {
      if (isKept(check, rule.file, where)) return;
      const text = `${check}  ${rule.file}:${rule.line} ${where} (${detail})`;
      hits.push({ check, file: rule.file, where, text });
    };
    const d = rule.decls;

    const glow = [
      ...splitTop(d.get('box-shadow') ?? ''),
      ...splitTop(d.get('text-shadow') ?? ''),
      ...dropShadows(d.get('filter') ?? ''),
    ].find(glows);
    if (glow) report('glow', glow);
    if (where !== rule.selector) continue; // keyframes: only glows apply

    const pseudo = pseudoOf(rule.selector);
    const base = baseClass(rule.selector);
    const partners = composition.get(rule.file)?.get(base ?? '') ?? new Set<string>();
    const layered = effective(rule, rules, partners);
    const ctx = contextOf(rule.selector);
    if (pseudo) {
      // One report per stripe, from whichever rule completes it.
      const group = `${rule.file} ${ctx} ${base}::${pseudo}`;
      const bar = edgeBar(layered, true);
      const radius = bar ? anyCornerRounded(layered) : null;
      if (bar && radius && !stripes.has(group)) {
        stripes.add(group);
        report('curved bar', `${bar.detail}; radius ${radius}`);
      }
    } else if (
      [...d.keys()].some((k) =>
        /^(border|border-(left|inline-start)(-\w+)?|border-((top|bottom)-(left|right)-)?radius|box-shadow)$/.test(
          k
        )
      )
    ) {
      // Any rule that touches the edge or corners is judged on the layered
      // cascade so split border/radius rules and transparent base borders count.
      const bar = edgeBar(layered, false);
      const radius =
        bar === null
          ? null
          : bar.side === 'right'
            ? rightCornersRounded(layered)
            : leftCornersRounded(layered);
      const barGroup = bar ? `${rule.file} ${ctx} ${bar.detail}` : '';
      if (bar && radius && !bars.has(barGroup)) {
        bars.add(barGroup);
        report('curved bar', `${bar.detail}; radius ${radius}`);
      }
    }

    if ([...d.keys()].some((k) => /^(width|height|border-radius)$/.test(k))) {
      const w = px(layered.get('width'));
      const h = px(layered.get('height'));
      const dotGroup = `${rule.file} ${ctx} ${base ?? rule.selector}::${pseudo ?? ''}`;
      if (
        w !== null &&
        w === h &&
        w >= 3 &&
        w <= 11 &&
        isRoundDot(layered, w) &&
        !dots.has(dotGroup)
      ) {
        dots.add(dotGroup);
        report('status dot', `${w}px circle`);
      }
    }
  }
  return hits;
}

const cssPaths = walk(SRC, (n) => n.endsWith('.css'));
const stylesheets = cssPaths.flatMap((path) =>
  parseCss(readFileSync(path, 'utf8'), toPosix(relative(SRC, path)))
);
const theme = themeRules('components/Editor/codemirror/theme.ts');
const composition = compositions();
const everything = [...stylesheets, ...theme];

describe('#697 no curved edge bars, status dots or glows', () => {
  it('reads every stylesheet, the editor theme and the class compositions', () => {
    // A vacuous scan would pass anything: every sheet must yield rules.
    const parsed = new Set(stylesheets.map((r) => r.file));
    const unread = cssPaths.map((p) => toPosix(relative(SRC, p))).filter((f) => !parsed.has(f));
    expect(unread).toEqual([]);
    expect(theme.length).toBeGreaterThan(100);
    expect(
      composition.get('components/RunProfiles/RunProfileCard.module.css')?.get('.justRan')
    ).toContain('.card');
    // Concatenated className expressions count too.
    expect(
      composition.get('components/FileExplorer/TreeRow.module.css')?.get('.row')?.size
    ).toBeGreaterThan(0);
  });

  it('finds none outside the kept list', () => {
    expect(scan(everything, composition).map((h) => h.text)).toEqual([]);
  });

  it('keeps only entries that still exempt a real hit', () => {
    // A dead entry would silently allow whatever later takes its name.
    const hits = scan(everything, composition, []);
    const dead = KEPT.filter(
      (k) => !hits.some((h) => h.check === k.check && h.file === k.file && h.where === k.where)
    );
    expect(dead).toEqual([]);
  });

  describe('the detectors', () => {
    const check = (css: string, compose: Record<string, string[]> = {}) => {
      const byClass = new Map(Object.entries(compose).map(([k, v]) => [k, new Set(v)]));
      return scan(parseCss(css, 'x.css'), new Map([['x.css', byClass]]), []).map((h) => h.check);
    };

    it('flags a bar on a rounded element: own rule, base rule or composed class', () => {
      expect(check('.a { border-left: 3px solid var(--accent); border-radius: 4px; }')).toEqual([
        'curved bar',
      ]);
      expect(check('.t { border-radius: 4px; }\n.t.on { box-shadow: inset 2px 0 0 red; }')).toEqual(
        ['curved bar']
      );
      expect(check('.t { border-radius: 4px; }\n.t.on { box-shadow: inset 3px 0 red; }')).toEqual([
        'curved bar',
      ]);
      expect(check('.a { border-left: solid 3px red; border-radius: 4px; }')).toEqual([
        'curved bar',
      ]);
      expect(check('.a { border-inline-start: 3px solid red; border-radius: 4px; }')).toEqual([
        'curved bar',
      ]);
      expect(
        check('.card { border-radius: 10px; }\n.justRan { border-left: 2px solid red; }', {
          '.justRan': ['.card'],
        })
      ).toEqual(['curved bar']);
      // Alternative inset box-shadow token orders, directional right-edge bars,
      // transparent full base borders, and modifier rules adding border-radius.
      expect(check('.t { border-radius: 4px; }\n.t.on { box-shadow: 3px 0 0 red inset; }')).toEqual(
        ['curved bar']
      );
      expect(check('.t { border-radius: 4px; }\n.t.on { box-shadow: inset red 3px 0 0; }')).toEqual(
        ['curved bar']
      );
      expect(
        check('.t { border-radius: 0 6px 6px 0; }\n.t.on { box-shadow: inset -3px 0 0 red; }')
      ).toEqual(['curved bar']);
      expect(
        check(
          '.a { border: 2px solid transparent; border-radius: 8px; }\n.a.on { border-left-color: red; }'
        )
      ).toEqual(['curved bar']);
      expect(
        check('.bar { border-left: 3px solid red; }\n.bar.round { border-radius: 6px; }')
      ).toEqual(['curved bar']);
    });

    it('flags a bar on a :global() element and over a transparent base border', () => {
      expect(
        check(
          ".h :global(.act) { border-radius: 4px; }\n.h :global(.act[data-d='C']) { border-left: 3px solid red; }"
        )
      ).toEqual(['curved bar']);
      expect(
        check(
          '.j { border-left: 2px solid transparent; border-radius: 6px; }\n.j.on { border-left-color: red; }'
        )
      ).toEqual(['curved bar']);
    });

    it('flags a rounded stripe, also split across rules or filled by an image', () => {
      expect(
        check(
          '.r::before { position: absolute; top: 0; bottom: 0; width: 3px; background: red; border-radius: 0 2px 2px 0; }'
        )
      ).toEqual(['curved bar']);
      expect(
        check(
          '.r::before { position: absolute; inset: 0 auto 0 0; width: 3px; border-radius: 2px; }\n' +
            '.r.on::before { background-image: repeating-linear-gradient(red 0 4px, transparent 4px 7px); }'
        )
      ).toEqual(['curved bar']);
      expect(
        check(
          '.r::before { position: absolute; top: 0; bottom: 0; width: 3px; border-radius: 2px; background-color: transparent; background-image: linear-gradient(red, red); }'
        )
      ).toEqual(['curved bar']);
    });

    it('allows straight bars, hairlines, full borders and focus rings', () => {
      expect(check('.a { border-left: 2px solid red; }')).toEqual([]);
      expect(check('.a { border-left: 1px solid red; border-radius: 4px; }')).toEqual([]);
      expect(check('.a { box-shadow: inset 1px 0 0 red; border-radius: 4px; }')).toEqual([]);
      expect(check('.a { box-shadow: inset 0 0 0 1px red; border-radius: 4px; }')).toEqual([]);
      expect(check('.a { border: 2px solid red; border-radius: 4px; }')).toEqual([]);
      // A second rule repeating one side of a full border (the Golem settings spinner).
      expect(
        check(
          '.s { border: 2px solid grey; border-radius: 50%; }\n.s { border-left: 2px solid grey; }'
        )
      ).toEqual([]);
      // Two unrelated attribute pseudo-elements must not merge into a stripe.
      expect(
        check(
          '[data-a]::after { border-radius: 2px; }\n[data-b]::after { position: absolute; top: 0; bottom: 0; width: 3px; background: red; }'
        )
      ).toEqual([]);
      expect(
        check('.a { border-left: 2px solid red; border-right: 2px solid red; border-radius: 4px; }')
      ).toEqual([]);
      expect(check('.a { border-left: 3px solid red; border-radius: 0 6px 6px 0; }')).toEqual([]);
      // Straight right-edge inset bar (only left corners are rounded).
      expect(check('.a { box-shadow: inset -3px 0 0 red; border-radius: 6px 0 0 6px; }')).toEqual(
        []
      );
      expect(
        check(
          '.t { border-radius: 4px; }\n' +
            '.t.on::before { position: absolute; top: 3px; bottom: 3px; width: 2px; background: red; }'
        )
      ).toEqual([]);
      // Two grips in two contexts: the shape of one must not borrow the other's.
      expect(
        check(
          '.h .z::after { top: 0; bottom: 0; left: 50%; width: 2px; }\n' +
            '.v .z::after { left: 0; right: 0; top: 50%; height: 2px; }\n' +
            '.z::after { position: absolute; border-radius: 1px; background: red; }'
        )
      ).toEqual([]);
      // A resize grip: a rounded 2px line, but centred, not on the left edge.
      expect(
        check(
          '.z::after { position: absolute; top: 0; bottom: 0; left: 50%; width: 2px; border-radius: 1px; background: red; }'
        )
      ).toEqual([]);
      // The tree rail: a square stripe on a rounded row, shape and fill in separate rules.
      expect(
        check(
          '.row { border-radius: 4px; }\n' +
            '.row:is(.a, .b)::before { position: absolute; top: 0; bottom: 0; width: 3px; }\n' +
            '.row.a::before { background: red; }'
        )
      ).toEqual([]);
    });

    it('flags a small circle (own, layered, 100%, half-width px, !important) but not a spinner or capsule', () => {
      expect(check('.d { width: 6px; height: 6px; border-radius: 50%; }')).toEqual(['status dot']);
      expect(check('.d { width: 11px; height: 11px; border-radius: 50%; }')).toEqual([
        'status dot',
      ]);
      expect(check('.d { width: 8px; height: 8px; border-radius: 100%; }')).toEqual(['status dot']);
      expect(check('.d { width: 8px; height: 8px; border-radius: 4px; }')).toEqual(['status dot']);
      expect(check('.d { width: 8px; height: 8px; border-radius: 50% !important; }')).toEqual([
        'status dot',
      ]);
      expect(check('.d { width: 8px; height: 8px; }\n.d.on { border-radius: 50%; }')).toEqual([
        'status dot',
      ]);
      expect(check('.s { width: 12px; height: 12px; border-radius: 50%; }')).toEqual([]);
      expect(check('.c { width: 8px; height: 2px; border-radius: 999px; }')).toEqual([]);
    });

    it('flags a coloured glow in any shadow, nested functions included', () => {
      expect(check('.g { box-shadow: 0 0 8px var(--accent-glow); }')).toEqual(['glow']);
      expect(check('.g { text-shadow: 0 0 10px red; }')).toEqual(['glow']);
      expect(
        check('.g { filter: drop-shadow(0 0 5px color-mix(in srgb, var(--a) 45%, transparent)); }')
      ).toEqual(['glow']);
      expect(check('@keyframes p { 50% { box-shadow: 0 0 16px 4px red; } }')).toEqual(['glow']);
      expect(check('.g { filter: drop-shadow(0 0 8px var(--accent, #000)); }')).toEqual(['glow']);
    });

    it('allows shade shadows, soft edges and rings', () => {
      expect(check('.g { box-shadow: 0 2px 8px rgba(0, 0, 0, 0.3); }')).toEqual([]);
      expect(check('.g { box-shadow: 0 0 12px rgba(0, 0, 0, 0.5); }')).toEqual([]);
      expect(check('.g { box-shadow: 0 0 6px rgb(0 0 0 / 0.5); }')).toEqual([]);
      expect(check('.g { box-shadow: 0 0 6px #0008; }')).toEqual([]);
      expect(check('.g { box-shadow: 0 0 0 2px var(--focus-ring); }')).toEqual([]);
      expect(check('.g { box-shadow: 0 0 1px var(--accent); }')).toEqual([]);
    });
  });
});
