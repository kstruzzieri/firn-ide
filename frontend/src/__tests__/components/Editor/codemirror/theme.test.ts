import { tags as t } from '@lezer/highlight';
import { EditorView } from '@codemirror/view';
import { HighlightStyle } from '@codemirror/language';
import {
  buildHighlightSpec,
  buildHighlightStyle,
  firnGlacierHighlightStyle,
  buildChromeRules,
  buildTheme,
  defaultEditorTheme,
  firnGlacier,
  firnGlacierTheme,
} from '../../../../components/Editor/codemirror/theme';
import { SYNTAX_THEMES, getSyntaxPalette } from '../../../../components/Editor/codemirror/palettes';

describe('highlight-style builders', () => {
  it('maps token roles to the supplied palette colors', () => {
    const palette = getSyntaxPalette('abyssal');
    const spec = buildHighlightSpec(palette);
    const colorFor = (tag: unknown) => spec.find((s) => s.tag === tag)?.color;

    expect(colorFor(t.keyword)).toBe(palette.keyword);
    expect(colorFor(t.comment)).toBe(palette.comment);
    expect(colorFor(t.string)).toBe(palette.string);
    expect(colorFor(t.number)).toBe(palette.number);
    expect(colorFor(t.typeName)).toBe(palette.type);
    expect(colorFor(t.regexp)).toBe(palette.regexp);
    // Compound tag (most likely to be mis-nested) — function(variableName).
    expect(colorFor(t.function(t.variableName))).toBe(palette.function);
    // Decorator marker (@) — t.meta — must map to the decorator color.
    expect(colorFor(t.meta)).toBe(palette.decorator);
  });

  it('builds a defined HighlightStyle for every palette', () => {
    for (const id of [
      'glacier',
      'solar',
      'reef',
      'nebula',
      'bifrost',
      'aurora',
      'abyssal',
    ] as const) {
      expect(buildHighlightStyle(getSyntaxPalette(id))).toBeInstanceOf(HighlightStyle);
    }
  });

  it('keeps the legacy firnGlacierHighlightStyle export', () => {
    expect(firnGlacierHighlightStyle).toBeInstanceOf(HighlightStyle);
  });
});

describe('buildChromeRules', () => {
  it('uses the palette background for canvas and gutters', () => {
    const rules = buildChromeRules(getSyntaxPalette('abyssal'));
    expect((rules['&'] as Record<string, string>).backgroundColor).toBe('#08111C');
    expect((rules['.cm-gutters'] as Record<string, string>).backgroundColor).toBe('#08111C');
    // Guard against accidental truncation of the chrome rule set.
    expect(Object.keys(rules).length).toBeGreaterThan(20);
  });

  it('colours the python overlay token classes from the palette', () => {
    const palette = getSyntaxPalette('abyssal');
    const rules = buildChromeRules(palette);
    expect((rules['.firn-tok-self'] as Record<string, string>).color).toContain(palette.keyword);
    expect((rules['.firn-tok-builtin'] as Record<string, string>).color).toContain(palette.type);
    expect((rules['.firn-tok-decorator'] as Record<string, string>).color).toContain(
      palette.decorator
    );
    expect((rules['.firn-tok-param'] as Record<string, string>).color).toContain(palette.param);
    // Overlay must win the cascade against syntax highlighting.
    expect((rules['.firn-tok-self'] as Record<string, string>).color).toContain('!important');
  });
});

describe('buildTheme', () => {
  it('returns a defined extension for every theme id', () => {
    for (const id of [
      'glacier',
      'solar',
      'reef',
      'nebula',
      'bifrost',
      'aurora',
      'abyssal',
    ] as const) {
      expect(buildTheme(id)).toBeDefined();
    }
  });

  it('keeps legacy theme exports defined', () => {
    expect(defaultEditorTheme).toBeDefined();
    expect(firnGlacier).toBeDefined();
    expect(firnGlacierTheme).toBeDefined();
  });
});

describe('#113 diagnostic tooltip surface', () => {
  const rules = buildChromeRules(getSyntaxPalette('glacier'));

  it('gives the lint tooltip an opaque surface', () => {
    const lint = rules['.cm-tooltip-lint'] as Record<string, string>;
    expect(lint).toBeDefined();
    expect(lint.backgroundColor).toBeDefined();
    expect(lint.backgroundColor).not.toBe('transparent');
    expect(lint.backgroundColor).toBe('#1E293B'); // colors.surface
    expect(lint.border).toBeDefined();
    expect(lint.boxShadow).toBeDefined();
    expect(lint.padding).toBeDefined();
  });

  // #697 retired the per-severity left bars; a named icon from diagnostics.ts
  // carries error and warning instead, and info and hint have no mark.
  it('marks severity with an icon, not a bar', () => {
    // CodeMirror's base theme draws a 5px bar per severity; this cancels it.
    expect((rules['.cm-diagnostic'] as Record<string, string>).borderLeft).toBe('none');
    const severityRules = Object.entries(rules).filter(([selector]) =>
      selector.includes('.cm-diagnostic-')
    );
    expect(severityRules.length).toBeGreaterThan(0);
    for (const [, body] of severityRules) {
      expect(body).not.toHaveProperty('borderLeft');
      expect(body).not.toHaveProperty('boxShadow');
    }
    const color = (selector: keyof typeof rules) =>
      (rules[selector] as Record<string, string>).color;
    expect(color('.cm-diagnostic-error .firn-diagnostic-severity')).toBe('#EF4444');
    expect(color('.cm-diagnostic-warning .firn-diagnostic-severity')).toBe('#F59E0B');
  });
});

describe('#697 lint row alignment', () => {
  const rules = buildChromeRules(getSyntaxPalette('glacier')) as Record<string, unknown>;

  it('gives every row of an iconed tooltip the gutter, so mixed severities line up', () => {
    const gutter = Object.keys(rules).find((selector) =>
      selector.includes('.cm-tooltip-lint:has(.firn-diagnostic-severity) .cm-diagnostic')
    );
    expect(gutter).toBeDefined();
    expect((rules[gutter!] as Record<string, string>).paddingLeft).toBe('20px');
  });

  it('lets the icon follow the selected row only while the panel has focus', () => {
    expect(Object.keys(rules)).toContain(
      '.cm-panel-lint ul:focus [aria-selected] .firn-diagnostic-severity'
    );
    expect(Object.keys(rules)).not.toContain(
      '.cm-panel-lint [aria-selected] .firn-diagnostic-severity'
    );
  });

  it('paints the unfocused selected row dark, not the plugin grey under light text', () => {
    const row = rules['.cm-panel.cm-panel-lint ul [aria-selected]'] as Record<string, string>;
    expect(row.backgroundColor).toBe('#243147');
  });
});

describe('#623 diagnostic tooltip code colors', () => {
  const TOKEN_ROLES = [
    'keyword',
    'function',
    'variable',
    'constant',
    'type',
    'string',
    'punctuation',
  ];

  function luminance(hex: string): number {
    const lin = [1, 3, 5]
      .map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
      .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
  }
  const contrast = (a: string, b: string) => {
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  };

  function colorFor(rules: Record<string, unknown>, selector: string): string | undefined {
    const key = Object.keys(rules).find((k) =>
      k.split(',').some((part) => part.trim() === selector)
    );
    return key ? (rules[key] as Record<string, string>).color : undefined;
  }

  it.each(SYNTAX_THEMES.map((theme) => theme.id))(
    'keeps every code token at 4.5:1 or better on the lint tooltip surface (%s)',
    (id) => {
      const rules = buildChromeRules(getSyntaxPalette(id));
      const surface = (rules['.cm-tooltip-lint'] as Record<string, string>).backgroundColor;
      for (const role of TOKEN_ROLES) {
        const color = colorFor(rules, `.cm-tooltip-lint .firn-diagnostic-code .firn-hover-${role}`);
        expect(color).toMatch(/^#[0-9A-F]{6}$/i);
        expect(contrast(color!, surface)).toBeGreaterThanOrEqual(4.5);
      }
    }
  );

  it('leaves diagnostic code uncolored outside the tooltip', () => {
    // CodeMirror's lint panel renders the same message; its selected row uses
    // the system Highlight colors, which fixed token colors would fight.
    const rules = buildChromeRules(getSyntaxPalette('glacier'));
    const unscoped = Object.keys(rules)
      .flatMap((key) => key.split(',').map((part) => part.trim()))
      .filter((part) => part.includes('firn-diagnostic-code'))
      .filter((part) => !part.startsWith('.cm-tooltip-lint '));
    expect(unscoped).toEqual([]);
  });

  it('uses the same colors as hover code', () => {
    const rules = buildChromeRules(getSyntaxPalette('glacier'));
    for (const role of TOKEN_ROLES) {
      expect(colorFor(rules, `.cm-tooltip-lint .firn-diagnostic-code .firn-hover-${role}`)).toBe(
        colorFor(rules, `.firn-hover-code .firn-hover-${role}`)
      );
    }
  });
});

describe('#656 editor text font', () => {
  it('gives the scroller, which holds the text, the bundled mono stack', () => {
    // CodeMirror's base theme sets `font-family: monospace` on .cm-scroller,
    // and a rule on the element beats the family the root inherits down, so a
    // font set only on `&` never reaches the text: macOS drew it in Menlo.
    const parent = document.createElement('div');
    document.body.appendChild(parent);
    const view = new EditorView({ parent, extensions: buildTheme('abyssal') });
    try {
      expect(getComputedStyle(view.scrollDOM).fontFamily).toBe('var(--font-mono)');
    } finally {
      view.destroy();
      parent.remove();
    }
  });
});
