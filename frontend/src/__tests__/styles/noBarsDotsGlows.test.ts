/**
 * #697: one guard for every stylesheet and the editor theme, so the three
 * treatments retired as generic do not come back:
 *
 * - a CURVED left-edge bar: a one-sided coloured border, an inset edge shadow,
 *   or a narrow coloured ::before/::after stripe, on an element with rounded
 *   corners, which is what bends the bar. A straight bar on a square element
 *   is allowed (stderr gutters, merge sides, tree rails, drop carets).
 * - a status dot: a small round element.
 * - a coloured glow: a `0 0 <blur>` box shadow or drop shadow.
 *
 * jsdom resolves no CSS, so this reads the files and checks declarations. A
 * bar's corners can come from the element's base rule (`.tab.dragOver` sets no
 * radius of its own), so the radius is read from the base class too.
 *
 * Ceiling: rules nested with CSS nesting syntax, and values built in JS other
 * than `Editor/codemirror/theme.ts`, are not seen. A `{` or `}` inside a string
 * or url() would confuse the brace walk; the stylesheets carry none today.
 */
import { readdirSync, readFileSync } from 'fs';
import { join, relative, resolve } from 'path';

const SRC = resolve(__dirname, '../..');

interface Rule {
  file: string;
  line: number;
  /** One selector from the rule's comma list. */
  selector: string;
  /** Enclosing at-rules, outermost first (`@keyframes failedPulse`). */
  at: string[];
  decls: Map<string, string>;
}

/**
 * Kept on purpose, each by the owner on the #697 canvas. A key is
 * `<file relative to src> <selector>`, or `<file> @keyframes <name>`.
 */
const KEPT = new Map<string, string>([
  ['components/Editor/Editor.module.css .tabDot', "unsaved file tab: every editor's convention"],
  [
    "components/layout/PanelRail.module.css .rail[data-panel='golem']",
    'Golem rail haze, raised 3x in #697',
  ],
  [
    "components/layout/PanelRail.module.css .rail[data-panel='golem'] .glyph img",
    'Golem rail icon glow, raised 3x in #697',
  ],
  ['components/layout/IDEShell.module.css .golemPanel', 'Golem panel haze, raised 3x in #697'],
  [
    "components/layout/PanelCommandBar.module.css .bar[data-panel='golem'] .tile",
    'Golem tile halo, kept in #696',
  ],
  ['components/Editor/Editor.module.css .welcomeLogo', 'welcome logo glow: the brand moment'],
  [
    'components/RunProfiles/RunProfileCard.module.css @keyframes failedPulse',
    'run card state effects: left to the Run Profiles revamp',
  ],
]);

function cssFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : cssFiles(path);
    return entry.name.endsWith('.css') ? [path] : [];
  });
}

function parseDecls(body: string): Map<string, string> {
  const decls = new Map<string, string>();
  for (const part of body.split(';')) {
    const colon = part.indexOf(':');
    if (colon < 0) continue;
    const prop = part.slice(0, colon).trim().toLowerCase();
    if (prop) decls.set(prop, part.slice(colon + 1).trim());
  }
  return decls;
}

/** Leaf rules of a stylesheet, one per comma-separated selector. */
function parseCss(source: string, file: string): Rule[] {
  // Blank comments out but keep their newlines, so line numbers stay true.
  const text = source.replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, ' '));
  const rules: Rule[] = [];
  const stack: { head: string; bodyStart: number }[] = [];
  let headStart = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '{') {
      // A statement such as `@import ...;` before the selector is not part of it.
      const head = text.slice(headStart, i).split(';').pop()!.trim();
      stack.push({ head, bodyStart: i + 1 });
      headStart = i + 1;
    } else if (ch === '}') {
      const open = stack.pop();
      if (!open) continue;
      const body = text.slice(open.bodyStart, i);
      if (!body.includes('{') && !open.head.startsWith('@')) {
        const line = text.slice(0, open.bodyStart).split('\n').length;
        const at = stack.map((s) => s.head).filter((h) => h.startsWith('@'));
        const decls = parseDecls(body);
        for (const selector of open.head.split(',')) {
          rules.push({ file, line, selector: selector.trim().replace(/\s+/g, ' '), at, decls });
        }
      }
      headStart = i + 1;
    }
  }
  return rules;
}

/**
 * The editor theme is a JS object: `'.selector': { prop: value, ... }`. Only a
 * block's own declarations count, not its nested blocks', so a parent's radius
 * is never read as a child's.
 */
function parseTheme(source: string, file: string): Rule[] {
  const lines = source.split('\n');
  const rules: Rule[] = [];
  lines.forEach((text, index) => {
    const open = text.match(/^(\s*)(['"`])(.+?)\2:\s*\{\s*$/);
    if (!open) return;
    const indent = open[1].length;
    const decls = new Map<string, string>();
    let depth = 0;
    for (let j = index + 1; j < lines.length; j++) {
      const line = lines[j];
      const lead = line.length - line.trimStart().length;
      if (depth === 0 && lead === indent && /^\s*\}/.test(line)) break;
      if (/\{\s*$/.test(line)) depth++;
      if (/^\s*\}/.test(line) && depth > 0) {
        depth--;
        continue;
      }
      if (depth > 0) continue;
      const decl = line.match(/^\s*(\w+):\s*(.+?),?\s*$/);
      if (!decl) continue;
      // camelCase → kebab-case, and drop the quotes round the value.
      const prop = decl[1].replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
      decls.set(prop, decl[2].replace(/^['"`]|['"`]$/g, ''));
    }
    rules.push({ file, line: index + 1, selector: open[3], at: [], decls });
  });
  return rules;
}

const px = (value: string | undefined): number | null => {
  const m = value?.match(/^(-?\d*\.?\d+)px$/);
  return m ? Number(m[1]) : null;
};

const isTransparent = (color: string) => /^(transparent|none|inherit|initial|unset)$/.test(color);

/** True for any radius but `0` / `0px` in every corner. */
const isRounded = (radius: string | undefined) =>
  radius !== undefined && radius.split(/\s+/).some((r) => !/^0(px|%)?$/.test(r));

/** `.sessionTab.dragOver::before` → `.sessionTab`: the element's own base rule. */
function baseClass(selector: string): string | null {
  const last = selector.split(/\s*[\s>+~]\s*/).pop() ?? '';
  return last.match(/^\.[\w-]+/)?.[0] ?? null;
}

function radiusOf(rule: Rule, all: Rule[]): string | undefined {
  const own = rule.decls.get('border-radius');
  if (own !== undefined) return own;
  const base = baseClass(rule.selector);
  if (!base) return undefined;
  return all.find((r) => r.file === rule.file && r.selector === base)?.decls.get('border-radius');
}

/** Top-level comma split: `a, rgba(0, 0, 0, 0.2)` keeps the rgba whole. */
function splitTop(value: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < value.length; i++) {
    if (value[i] === '(') depth++;
    else if (value[i] === ')') depth--;
    else if (value[i] === ',' && depth === 0) {
      parts.push(value.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(value.slice(start).trim());
  return parts;
}

const isShade = (color: string) =>
  /rgba?\(\s*0\s*,\s*0\s*,\s*0\b|#000\b|#000000\b|\bblack\b/i.test(color);

/**
 * A glow: no offset, a blur wider than a 1px soft edge (a menu's hairline
 * outline is not a glow), and a colour that is not a black shade.
 */
function glows(shadow: string): boolean {
  if (/\binset\b/.test(shadow)) return false;
  const m = shadow.match(/^0(?:px)?\s+0(?:px)?\s+(\d*\.?\d+)px\b(.*)$/);
  if (!m || Number(m[1]) <= 1) return false;
  return !isShade(m[2]) && !isTransparent(m[2].trim());
}

function edgeBar(rule: Rule, all: Rule[]): string | null {
  const d = rule.decls;
  const left = d.get('border-left')?.match(/^(\d*\.?\d+)px\s+\S+\s+(.+)$/);
  if (left && Number(left[1]) >= 2 && !isTransparent(left[2])) return `border-left: ${left[0]}`;
  const leftColor = d.get('border-left-color');
  if (leftColor && !isTransparent(leftColor)) {
    const base = baseClass(rule.selector);
    const width =
      px(d.get('border-left-width')) ??
      px(
        all
          .find((r) => r.file === rule.file && r.selector === base)
          ?.decls.get('border-left')
          ?.split(/\s+/)[0]
      );
    if (width !== null && width >= 2) return `border-left-color: ${leftColor}`;
  }
  const inset = splitTop(d.get('box-shadow') ?? '').find((s) =>
    /^inset\s+-?\d*\.?\d+px\s+0(px)?\s+0(px)?\s+\S/.test(s)
  );
  if (inset && !/^inset\s+0(px)?\s/.test(inset)) return `box-shadow: ${inset}`;
  if (/::?(before|after)\b/.test(rule.selector)) {
    const width = px(d.get('width'));
    const tall = (d.has('top') && d.has('bottom')) || /%$/.test(d.get('height') ?? '');
    const fill = d.get('background') ?? d.get('background-color');
    if (width !== null && width > 0 && width <= 4 && tall && fill && !isTransparent(fill)) {
      return `${width}px stripe`;
    }
  }
  return null;
}

function violations(rules: Rule[]): string[] {
  const found: string[] = [];
  for (const rule of rules) {
    const keyframes = rule.at.find((a) => a.startsWith('@keyframes'));
    const key = `${rule.file} ${keyframes ?? rule.selector}`;
    if (KEPT.has(key)) continue;
    const where = `${rule.file}:${rule.line} ${rule.selector}`;
    const d = rule.decls;

    const bar = keyframes ? null : edgeBar(rule, rules);
    if (bar) {
      // A pseudo-element stripe is straight unless it is rounded itself; a
      // border or inset shadow takes the element's corners.
      const pseudo = /::?(before|after)\b/.test(rule.selector);
      const radius = pseudo ? d.get('border-radius') : radiusOf(rule, rules);
      if (isRounded(radius)) found.push(`curved bar  ${where} (${bar}; radius ${radius})`);
    }

    const w = px(d.get('width'));
    const h = px(d.get('height'));
    if (/^50%$|^999+px$/.test(d.get('border-radius') ?? '') && w !== null && h !== null) {
      if (w <= 10 && h <= 10) found.push(`status dot  ${where} (${w}x${h}px round)`);
    }

    const shadow = splitTop(d.get('box-shadow') ?? '').find(glows);
    if (shadow) found.push(`glow        ${where} (box-shadow: ${shadow})`);
    const drop = d.get('filter')?.match(/drop-shadow\(([^()]*(?:\([^()]*\)[^()]*)*)\)/);
    if (drop && glows(drop[1].trim())) found.push(`glow        ${where} (drop-shadow(${drop[1]}))`);
  }
  return found;
}

const stylesheets = cssFiles(SRC).flatMap((path) =>
  parseCss(readFileSync(path, 'utf8'), relative(SRC, path))
);
const themePath = join(SRC, 'components/Editor/codemirror/theme.ts');
const theme = parseTheme(readFileSync(themePath, 'utf8'), relative(SRC, themePath));

describe('#697 no curved edge bars, status dots or glows', () => {
  it('reads every stylesheet and the editor theme', () => {
    // A vacuous scan would pass anything: prove the walk found real rules.
    expect(new Set(stylesheets.map((r) => r.file)).size).toBeGreaterThan(40);
    expect(theme.length).toBeGreaterThan(50);
  });

  it('finds none outside the kept list', () => {
    expect(violations([...stylesheets, ...theme])).toEqual([]);
  });

  it('lists only kept entries that still exist', () => {
    // A stale entry would silently allow whatever later takes its name.
    const keys = new Set(
      stylesheets.map(
        (r) => `${r.file} ${r.at.find((a) => a.startsWith('@keyframes')) ?? r.selector}`
      )
    );
    expect([...KEPT.keys()].filter((key) => !keys.has(key))).toEqual([]);
  });

  describe('the detectors', () => {
    const scan = (css: string) => violations(parseCss(css, 'x.css'));

    it('flags a bar on a rounded element, from its own rule or its base rule', () => {
      expect(scan('.a { border-left: 3px solid var(--accent); border-radius: 4px; }')).toHaveLength(
        1
      );
      expect(
        scan('.t { border-radius: 4px; }\n.t.on { box-shadow: inset 2px 0 0 red; }')
      ).toHaveLength(1);
      expect(
        scan(
          '.r::before { position: absolute; top: 0; bottom: 0; width: 3px; background: red; border-radius: 0 2px 2px 0; }'
        )
      ).toHaveLength(1);
    });

    it('allows a straight bar, a hairline and a focus ring', () => {
      expect(scan('.a { border-left: 2px solid red; }')).toEqual([]);
      expect(scan('.a { border-left: 1px solid red; border-radius: 4px; }')).toEqual([]);
      expect(scan('.a { box-shadow: inset 0 0 0 1px red; border-radius: 4px; }')).toEqual([]);
      expect(
        scan(
          '.t { border-radius: 4px; }\n.t.on::before { position: absolute; top: 3px; bottom: 3px; width: 2px; background: red; }'
        )
      ).toEqual([]);
    });

    it('flags a small round element but not a spinner-sized one', () => {
      expect(scan('.d { width: 6px; height: 6px; border-radius: 50%; }')).toHaveLength(1);
      expect(scan('.s { width: 12px; height: 12px; border-radius: 50%; }')).toEqual([]);
    });

    it('flags a coloured glow but not a drop shadow or a ring', () => {
      expect(scan('.g { box-shadow: 0 0 8px var(--accent-glow); }')).toHaveLength(1);
      expect(scan('.g { filter: drop-shadow(0 0 5px rgba(56, 189, 248, 0.4)); }')).toHaveLength(1);
      expect(scan('.g { box-shadow: 0 2px 8px rgba(0, 0, 0, 0.3); }')).toEqual([]);
      expect(scan('.g { box-shadow: 0 0 12px rgba(0, 0, 0, 0.5); }')).toEqual([]);
      expect(scan('.g { box-shadow: 0 0 0 2px var(--focus-ring); }')).toEqual([]);
      expect(scan('.g { box-shadow: 0 0 1px var(--accent); }')).toEqual([]);
    });

    it('reads the editor theme block by block', () => {
      const rules = parseTheme(
        [
          'const t = {',
          "    '.tip': {",
          "      borderRadius: '7px',",
          "      '& > li': {",
          "        borderLeft: '3px solid red',",
          '      },',
          '    },',
          "    '.bad': {",
          "      borderLeft: '3px solid red',",
          "      borderRadius: '4px',",
          '    },',
          '};',
        ].join('\n'),
        'theme.ts'
      );
      expect(violations(rules)).toEqual([expect.stringContaining('.bad')]);
    });
  });
});
