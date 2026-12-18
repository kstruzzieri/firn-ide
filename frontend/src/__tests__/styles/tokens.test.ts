import { readFileSync } from 'fs';
import { resolve } from 'path';
import { WORKSPACE_ACCENTS } from '../../utils/accent';
import { cssRule } from '../helpers/cssRule';

const css = readFileSync(resolve(__dirname, '../../styles/tokens.css'), 'utf8');

it('raises the docked Golem panel haze threefold, to match the rail (#697)', () => {
  const ideShellCss = readFileSync(
    resolve(__dirname, '../../components/layout/IDEShell.module.css'),
    'utf8'
  );
  expect(cssRule(ideShellCss, '.golemPanel')).toMatch(
    /box-shadow:\s*0 0 22px color-mix\(in srgb, var\(--accent-project\) 18%, transparent\)/
  );
});

it('draws --glyph-warning as AlertTriangleIcon does (#697)', () => {
  // One drawing for the warning mark, whether React or a CSS mask draws it.
  const token = css.match(/--glyph-warning:\s*url\("data:image\/svg\+xml,([^"]+)"\)/)?.[1];
  expect(token).toBeDefined();
  const svg = decodeURIComponent(token!);
  expect(svg).toContain(
    "d='M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z'"
  );
  expect(svg).toContain("x1='12' y1='9' x2='12' y2='13'");
  expect(svg).toContain("x1='12' y1='17' x2='12.01' y2='17'");
});
const terminalCss = readFileSync(
  resolve(__dirname, '../../components/Terminal/Terminal.module.css'),
  'utf8'
);
const treeRowCss = readFileSync(
  resolve(__dirname, '../../components/FileExplorer/TreeRow.module.css'),
  'utf8'
);
const fileExplorerCss = readFileSync(
  resolve(__dirname, '../../components/FileExplorer/FileExplorer.module.css'),
  'utf8'
);
const editorCss = readFileSync(
  resolve(__dirname, '../../components/Editor/Editor.module.css'),
  'utf8'
);
const mergeResolutionCss = readFileSync(
  resolve(__dirname, '../../components/Editor/MergeResolutionView.module.css'),
  'utf8'
);
const panelRailCss = readFileSync(
  resolve(__dirname, '../../components/layout/PanelRail.module.css'),
  'utf8'
);
const panelCommandBarCss = readFileSync(
  resolve(__dirname, '../../components/layout/PanelCommandBar.module.css'),
  'utf8'
);
const statusBarCss = readFileSync(
  resolve(__dirname, '../../components/StatusBar/StatusBar.module.css'),
  'utf8'
);
const gitPanelCss = readFileSync(
  resolve(__dirname, '../../components/GitPanel/GitPanel.module.css'),
  'utf8'
);
const runProfileFormCss = readFileSync(
  resolve(__dirname, '../../components/RunProfiles/RunProfileForm.module.css'),
  'utf8'
);
const golemConfigCss = readFileSync(
  resolve(__dirname, '../../components/GolemConfig/GolemConfig.module.css'),
  'utf8'
);
const errorBoundaryCss = readFileSync(
  resolve(__dirname, '../../components/ErrorBoundary.module.css'),
  'utf8'
);
const resizeHandleCss = readFileSync(
  resolve(__dirname, '../../components/layout/ResizeHandle.module.css'),
  'utf8'
);

type RGB = [number, number, number];

// Git and status colours are fixed points: a workspace accent that lands on one
// makes workspace identity and file state indistinguishable in the same tree.
const SEMANTIC_TOKENS = [
  'git-added',
  'git-modified',
  'git-deleted',
  'git-conflicted',
  'git-untracked',
  'status-success',
  'status-warning',
  'status-error',
] as const;

it.each([
  ['side-cur', '#38bdf8'],
  ['side-inc', '#22c55e'],
  ['side-both', '#2dd4bf'],
  ['side-man', '#a855f7'],
])('defines the merge %s token', (name, value) => {
  expect(token(name)).toBe(value);
});

it.each(WORKSPACE_ACCENTS)(
  'gives the %s accent a [data-accent] block so the derived vars switch with it',
  (accent) => {
    // --accent-dark/dim/glow only track the active workspace through these
    // blocks. A token without one still colours dots but leaves the derived
    // values stuck on whatever the previous workspace set.
    const body = cssRule(css, `[data-accent='${accent}']`);
    // Asserting the mapped token, not merely that some --accent is declared:
    // a block pointing at the wrong accent would paint the whole IDE in
    // another workspace's colour and still satisfy a presence-only check.
    expect(body).toMatch(new RegExp(`--accent:\\s*var\\(--accent-${accent}\\)`));
    expect(body).toMatch(/--accent-dark:\s*#[0-9a-f]{6}/);
    expect(body).toMatch(/--accent-dim:\s*rgba\(/);
    expect(body).toMatch(/--accent-glow:\s*rgba\(/);
    // --text-on-accent too: Terminal, GolemPanel and GolemWindow pin
    // data-accent="project" inside the live-accent .ide root, and a custom
    // property inherits through that boundary. A project block without its
    // own declaration would keep the white a docker or general workspace set
    // and paint it on the project accent at 2.14:1.
    expect(body).toMatch(/--text-on-accent:\s*(?:#[0-9a-f]{6}|var\(--[\w-]+\))/);
  }
);

/** Every workspace-accent pair, measured through `transform` at the given alpha. */
function accentPairs(transform: (rgb: RGB) => RGB) {
  return WORKSPACE_ACCENTS.flatMap((a, i) =>
    WORKSPACE_ACCENTS.slice(i + 1).map((b) => ({
      pair: `${a} vs ${b}`,
      distance: deltaE2000(
        transform(parseHex(token(`accent-${a}`))),
        transform(parseHex(token(`accent-${b}`)))
      ),
    }))
  );
}

it('keeps every pair of workspace accents perceptually distinct at full strength', () => {
  // The semantic guard below compares an accent to git/status colours. This one
  // compares accents to each other, which is what two rows of the selector menu
  // are. The rendered rail form is asserted separately below.
  const tooClose = accentPairs((rgb) => rgb)
    .filter((p) => p.distance < 10)
    .map((p) => `${p.pair} (${p.distance.toFixed(1)})`);
  expect(tooClose).toEqual([]);
});

it('keeps every renderable ownership rail distinct in its actual painted form', () => {
  // Modelling the real row, not a simplification. A Workspace-View row paints
  // two layers, and both matter:
  //
  //   background  .row.tinted.ownershipRail  -> region accent at 16% over the panel
  //   rail        .row.ownershipRail::before -> ownership accent at 50% over THAT
  //
  // The two accents are not always the same. flattenTree resolves the rail as
  // `fileAccent ?? getOwnershipAccent(entry)`, and getInfraFileAccent overrides
  // fileAccent to docker/terraform for Dockerfiles and .tf files. So a Docker
  // rail can sit on a Frontend row while a Terraform rail sits on a Go row —
  // and those two rails are what a user compares. Compositing over the bare
  // panel understates how close they get.
  const railAlpha = opacity(treeRowCss, '.row.ownershipRail::before');
  const washMix = Number(
    cssRule(treeRowCss, '.row.tinted.ownershipRail').match(
      /var\(--region-accent\)\s*([\d.]+)%,\s*transparent/
    )?.[1]
  );
  if (!Number.isFinite(washMix)) throw new Error('Missing ownership-row wash percentage');
  const panel = parseHex(token('surface-panel'));

  // `project` is excluded because it cannot reach either layer: orderedWorkspaces
  // filters out the synthetic project entry, so it never resolves as a region or
  // ownership accent.
  const RENDERABLE = WORKSPACE_ACCENTS.filter((a) => a !== 'project');
  // getInfraFileAccent can only ever override the rail to these two.
  const INFRA_RAILS = ['docker', 'terraform'] as const;

  const combos = RENDERABLE.flatMap((wash) =>
    [...new Set<string>([wash, ...INFRA_RAILS])].map((rail) => ({
      rail,
      label: `${rail} rail on ${wash} row`,
      rgb: composite(
        parseHex(token(`accent-${rail}`)),
        composite(parseHex(token(`accent-${wash}`)), panel, washMix / 100),
        railAlpha
      ),
    }))
  );

  const tooClose = combos
    .flatMap((a, i) =>
      combos.slice(i + 1).map((b) => ({ a, b, distance: deltaE2000(a.rgb, b.rgb) }))
    )
    // Same rail accent means the same ownership: those rails are supposed to
    // match, and only the row wash beneath them differs.
    .filter((p) => p.a.rail !== p.b.rail && p.distance < 10)
    .map((p) => `${p.a.label} vs ${p.b.label} (${p.distance.toFixed(1)})`);

  expect(tooClose).toEqual([]);
});

it.each(WORKSPACE_ACCENTS)(
  'keeps the %s workspace accent perceptually clear of every git and status colour',
  (accent) => {
    const accentRgb = parseHex(token(`accent-${accent}`));
    const nearest = SEMANTIC_TOKENS.map((name) => ({
      name,
      distance: deltaE2000(accentRgb, parseHex(token(name))),
    })).sort((a, b) => a.distance - b.distance)[0];

    // 10 is the floor the palette was designed to, and it is not slack: Node
    // sits at 10.2 against --git-added. Moving an accent closer needs a new
    // measurement, not a threshold change. Asserting on the pair rather than the
    // bare number so a failure names the colliding token.
    expect({ nearest: nearest.name, clear: nearest.distance >= 10 }).toEqual({
      nearest: nearest.name,
      clear: true,
    });
  }
);

it('targets the manual merge action semantically instead of by child order', () => {
  expect(mergeResolutionCss).toContain(".cm-mergeResolution-action[data-decision='M']");
  expect(mergeResolutionCss).not.toContain('.cm-mergeResolution-action:last-child');
});

it('keeps --files-key perceptually clear of every git and status colour', () => {
  // The FILES bar key duplicates --accent-go's literal on purpose (it must not
  // move with a repointed workspace accent), so it needs its own seat in the
  // semantic guard rather than riding the accent loop above.
  const key = parseHex(token('files-key'));
  const nearest = SEMANTIC_TOKENS.map((name) => ({
    name,
    distance: deltaE2000(key, parseHex(token(name))),
  })).sort((a, b) => a.distance - b.distance)[0];
  expect({ nearest: nearest.name, clear: nearest.distance >= 10 }).toEqual({
    nearest: nearest.name,
    clear: true,
  });
});

it('holds AA contrast for bar names on the tinted command-bar gradient', () => {
  // The bar paints its key at 12% over --surface-elevated and sets the name in
  // the key colour on top of that (PanelCommandBar.module.css). Every key that
  // colours a name: FILES, GOLEM and Source Control (#652). The workspace key
  // draws its name in --text-secondary instead.
  const elevated = parseHex(token('surface-elevated'));
  for (const name of ['files-key', 'accent-project', 'palette-orange'] as const) {
    const key = parseHex(token(name));
    expect(contrast(key, composite(key, elevated, 0.12))).toBeGreaterThanOrEqual(4.5);
    expect(contrast(key, elevated)).toBeGreaterThanOrEqual(4.5);
  }
});

// #381 / #291: the Golem transcript reads its own --golem-* set, declared on
// GolemPanel.module.css's `.panel` as references to tokens here. Each pair is
// one the transcript paints, resolved through the stylesheet rather than
// restated, so repointing a --golem-* name re-runs the floors #381 set:
// body text 7:1, secondary and tertiary text 4.5:1, marks and focus ring 3:1.
const golemPanelCss = readFileSync(
  resolve(__dirname, '../../components/Golem/GolemPanel.module.css'),
  'utf8'
);

/** The --golem-* set the selectors paint, later rules overriding earlier ones. */
function golemSet(...selectors: string[]): Record<string, RGB> {
  const set: Record<string, RGB> = {};
  for (const selector of selectors) {
    for (const [, name, ref] of cssRule(golemPanelCss, selector).matchAll(
      /--golem-([\w-]+):\s*var\(--([\w-]+)\)/g
    )) {
      set[name] = parseHex(token(ref));
    }
  }
  return set;
}

/** Resolves `--golem-accent` through `.panel, .hues` and the pinned `project` accent block. */
function golemAccentColor(): RGB {
  const accentRef = cssRule(golemPanelCss, '.panel,\n.hues').match(
    /--golem-accent:\s*var\(--([\w-]+)\)/
  )?.[1];
  expect(accentRef).toBe('accent');
  const projectAccentRef = cssRule(css, "[data-accent='project']").match(
    /--accent:\s*var\(--([\w-]+)\)/
  )?.[1];
  expect(projectAccentRef).toBeDefined();
  return parseHex(token(projectAccentRef!));
}

// Ink (#684) overrides some of Quiet's names on the same panel.
it.each([
  ['Quiet', ['.panel']],
  ['Ink', ['.panel', ".panel[data-surface='ink']"]],
])('holds the %s Golem transcript to its contrast floors', (_, selectors) => {
  const golem = golemSet(...selectors);
  const golemAccent = golemAccentColor();
  // Every name a pair below reads; a literal or a missing one fails here
  // rather than as a TypeError inside contrast().
  expect(Object.keys(golem)).toEqual(
    expect.arrayContaining([
      'ground',
      'raised',
      'code',
      'body',
      'heading',
      'secondary',
      'tertiary',
      'list',
      'edge',
    ])
  );
  const hover = parseHex(token('surface-hover'));
  const band = parseHex(token('surface-elevated'));
  const focusRing = parseHex(token('focus-ring'));
  const openRow = composite(parseHex(token('accent-project')), golem.list, 0.12);
  const pairs: [string, RGB, RGB, number][] = [
    ['answer text', golem.body, golem.ground, 7],
    ['your question', golem.body, golem.raised, 7],
    ['inline code, code blocks', golem.body, golem.code, 7],
    ['headings', golem.heading, golem.ground, 7],
    ['table header row', golem.heading, golem.raised, 7],
    ['links', golemAccent, golem.ground, 7],
    ['tool rows, quotes, notices, error rows', golem.secondary, golem.ground, 4.5],
    ['times, model line, link address, struck text', golem.tertiary, golem.ground, 4.5],
    ['tertiary text on raised (table header)', golem.tertiary, golem.raised, 4.5],
    ['opened tool call: labels', golem.tertiary, golem.code, 4.5],
    ['opened tool call: values', golem.secondary, golem.code, 4.5],
    ['focus ring', parseHex(token('focus-ring')), golem.ground, 3],
    ['running tool mark', golemAccent, golem.ground, 3],
    ['failed tool and error marks', parseHex(token('status-error')), golem.ground, 3],
    ['warning mark', parseHex(token('status-warning')), golem.ground, 3],
    // The chat list (#684): rows on its raised ground, the open row on the
    // tree's 12% accent fill, the hover on --surface-hover.
    ['chat names in the list', golem.body, golem.list, 7],
    ['times in the list', golem.tertiary, golem.list, 4.5],
    ['open chat', golem.heading, openRow, 7],
    ['time on the open chat', golem.secondary, openRow, 4.5],
    ['count and time when hovered', golem.secondary, hover, 4.5],
    ['list edge', golem.edge, golem.ground, 3],
    ['toggle edge on hover', golem.edge, hover, 3],
    ['focus ring on the list', focusRing, golem.list, 3],
    ['focus ring on a hovered row', focusRing, hover, 3],
    ['focus ring on the open chat', focusRing, openRow, 3],
    // Layout O (#684): the chat band on the tab-bar ground, its line against
    // the chat, and the model button with its details.
    ['open chat name in the band', golem.heading, band, 7],
    ['time in the band', golem.tertiary, band, 4.5],
    ['line under the band', golem.edge, golem.ground, 3],
    ['model button', golem.secondary, golem.list, 4.5],
    ['model name on the button', golem.heading, golem.list, 7],
    ['the word Remote', parseHex(token('status-warning')), golem.list, 4.5],
    ['the word Remote when hovered', parseHex(token('status-warning')), hover, 4.5],
    ['header place on tinted bar', golem.secondary, openRow, 4.5],
    ['connection details: labels', golem.tertiary, golem.list, 4.5],
    ['connection details: values', golem.body, golem.list, 7],
  ];
  for (const [pair, foreground, background, floor] of pairs) {
    expect({ pair, passes: contrast(foreground, background) >= floor }).toEqual({
      pair,
      passes: true,
    });
  }
});

it.each([
  ['.panel', /background-color:\s*var\(--golem-ground\)/],
  ['.entry.user .bubble', /background-color:\s*var\(--golem-raised\)/],
  ['.entry.user .bubble', /color:\s*var\(--golem-body\)/],
  ['.entry.assistant .bubble', /color:\s*var\(--golem-body\)/],
  ['.markdown th', /background-color:\s*var\(--golem-raised\)/],
  ['.markdown th', /color:\s*var\(--golem-heading\)/],
  ['.markdown code', /background-color:\s*var\(--golem-code\)/],
  ['.toolDetail', /background-color:\s*var\(--golem-code\)/],
  ['.mdLink', /color:\s*var\(--golem-accent\)/],
  ['.receipt', /color:\s*var\(--golem-tertiary\)/],
  ['.workingElapsed', /color:\s*var\(--golem-tertiary\)/],
  ['.destinationPair dt', /color:\s*var\(--golem-tertiary\)/],
  ['.destinationPair dd', /color:\s*var\(--golem-secondary\)/],
  ['.queuedInput', /background-color:\s*var\(--golem-code\)/],
  ['.queuedState', /color:\s*var\(--golem-tertiary\)/],
  [".toolIcon[data-status='running']", /color:\s*var\(--golem-accent\)/],
  [".toolIcon[data-status='failed']", /color:\s*var\(--status-error\)/],
])('pins Golem transcript %s to its surface/text token', (selector, pattern) => {
  expect(cssRule(golemPanelCss, selector)).toMatch(pattern);
});

it('pins Golem markdown table cells to --golem-body', () => {
  // `.markdown th,\n.markdown td` appears earlier for shared cell geometry, so
  // match the standalone `.markdown td` rule directly (not preceded by a comma).
  const stripped = golemPanelCss.replace(/\/\*[\s\S]*?\*\//g, '');
  const tdBody = stripped.match(/(?<!,\n)^\.markdown td\s*\{([^}]*)\}/m)?.[1];
  expect(tdBody).toMatch(/color:\s*var\(--golem-body\)/);
});

it('guards Golem table wrapping, tool row sizing, and single focus-visible declaration', () => {
  expect(cssRule(golemPanelCss, '.markdown th,\n.markdown td')).toMatch(
    /overflow-wrap:\s*break-word/
  );
  expect(cssRule(golemPanelCss, '.toolChip,\n.clusterHeader')).toMatch(/min-height:\s*24px/);
  expect(cssRule(golemPanelCss, '.toolName')).toMatch(/text-overflow:\s*ellipsis/);
  expect(cssRule(golemPanelCss, '.toolState')).toMatch(/flex:\s*none/);
  expect(cssRule(golemPanelCss, '.toolState')).toMatch(/white-space:\s*nowrap/);
  expect(cssRule(golemPanelCss, '.toolDetail')).toMatch(/max-width:\s*calc\(100%\s*-\s*20px\)/);

  const stripped = golemPanelCss.replace(/\/\*[\s\S]*?\*\//g, '');
  expect(stripped.match(/\.toolChip:focus-visible/g)).toHaveLength(1);
  expect(stripped.match(/\.clusterHeader:focus-visible/g)).toHaveLength(1);
});

it('defines the #271 layout tokens', () => {
  expect(css).toMatch(/--panel-golem-width:\s*420px/);
  expect(css).toMatch(/--panel-rail-width:\s*40px/);
  expect(css).toMatch(/--panel-bar-height:\s*38px/);
});

it('pins the golem rail and bar to the project accent instead of the live workspace accent', () => {
  // The collapsed golem rail (rendered by IDEShell as a sibling of the panel
  // island) and the golem command bar both live under the `.ide` root's
  // DYNAMIC data-accent={accent} — never inside GolemPanel's own
  // data-accent="project" pin. A `var(--accent-dim)` / `var(--accent-glow)`
  // reference there would repaint GOLEM in the rust/node/... workspace hue
  // instead of the pinned project accent, contradicting "GOLEM keys the
  // pinned project accent" (#271 review). Both files pin by mixing the alpha
  // out of --accent-project itself, so a retuned project accent carries the
  // glow and the dim with it instead of leaving copied bytes behind.
  const mix = (name: string, alpha: number) =>
    new RegExp(
      `${name}:\\s*color-mix\\(in srgb, var\\(--accent-project\\) ${alpha}%, transparent\\)`
    );
  for (const [source, label, selector, pinned] of [
    [
      panelRailCss,
      'PanelRail.module.css',
      ".rail[data-panel='golem']",
      [
        mix('--rail-key-glow', 75),
        // #697: the haze, three times stronger with the icon glow.
        /box-shadow:\s*0 0 18px color-mix\(in srgb, var\(--accent-project\) 24%, transparent\)/,
      ],
    ],
    [
      panelCommandBarCss,
      'PanelCommandBar.module.css',
      ".bar[data-panel='golem']",
      [mix('--bar-key-dim', 12), mix('--bar-key-glow', 25)],
    ],
  ] as const) {
    const body = cssRule(source, selector);
    // Assert the pinned literals are actually present FIRST. `cssRule()`
    // strips comments, so a stray `}` in one no longer truncates the body (the
    // #271 review-round-2 regression), but the body still ends at the first
    // `}` — one inside a string or url() would cut it off before these
    // declarations and let the negative check below pass for the wrong reason.
    for (const pattern of pinned) {
      expect({ file: label, body }).toEqual({
        file: label,
        body: expect.stringMatching(pattern),
      });
    }
    expect({ file: label, body }).toEqual({
      file: label,
      body: expect.not.stringMatching(/var\(--accent(-dim|-glow)?\)/),
    });
  }
});

function token(name: string): string {
  const value = css.match(new RegExp(`--${name}:\\s*(#[0-9a-f]{6})\\b`, 'i'))?.[1];
  if (!value) throw new Error(`Missing hex token --${name}`);
  return value;
}

function parseHex(hex: string): RGB {
  return [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as RGB;
}

function composite(foreground: RGB, background: RGB, alpha: number): RGB {
  return foreground.map(
    (channel, index) => channel * alpha + background[index] * (1 - alpha)
  ) as RGB;
}

function luminance(rgb: RGB): number {
  const linear = rgb
    .map((channel) => channel / 255)
    .map((channel) => (channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4));
  return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
}

function contrast(a: RGB, b: RGB): number {
  const aLuminance = luminance(a);
  const bLuminance = luminance(b);
  return (Math.max(aLuminance, bLuminance) + 0.05) / (Math.min(aLuminance, bLuminance) + 0.05);
}

function lab(rgb: RGB): [number, number, number] {
  const [r, g, b] = rgb
    .map((channel) => channel / 255)
    .map((channel) => (channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4));
  const x = (0.4124 * r + 0.3576 * g + 0.1805 * b) / 0.95047;
  const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  const z = (0.0193 * r + 0.1192 * g + 0.9505 * b) / 1.08883;
  const f = (t: number) => (t > 216 / 24389 ? Math.cbrt(t) : (841 / 108) * t + 4 / 29);
  const [fx, fy, fz] = [f(x), f(y), f(z)];
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

/**
 * CIEDE2000 colour difference. Contrast ratio answers "is this legible"; it says
 * nothing about "are these two the same colour" — two accents can share a hex and
 * still pass every contrast check in this file. This is the metric that catches that.
 */
function deltaE2000(a: RGB, b: RGB): number {
  const [l1, a1, b1] = lab(a);
  const [l2, a2, b2] = lab(b);
  const toRad = Math.PI / 180;
  const toDeg = 180 / Math.PI;

  const chroma1 = Math.hypot(a1, b1);
  const chroma2 = Math.hypot(a2, b2);
  const chromaMean = (chroma1 + chroma2) / 2;
  const g = 0.5 * (1 - Math.sqrt(chromaMean ** 7 / (chromaMean ** 7 + 25 ** 7)));
  const aPrime1 = (1 + g) * a1;
  const aPrime2 = (1 + g) * a2;
  const cPrime1 = Math.hypot(aPrime1, b1);
  const cPrime2 = Math.hypot(aPrime2, b2);

  const hue = (channelB: number, aPrime: number) => {
    if (channelB === 0 && aPrime === 0) return 0;
    const angle = Math.atan2(channelB, aPrime) * toDeg;
    return angle < 0 ? angle + 360 : angle;
  };
  const hPrime1 = hue(b1, aPrime1);
  const hPrime2 = hue(b2, aPrime2);

  const deltaL = l2 - l1;
  const deltaC = cPrime2 - cPrime1;
  let deltah = 0;
  if (cPrime1 * cPrime2 !== 0) {
    deltah = hPrime2 - hPrime1;
    if (deltah > 180) deltah -= 360;
    else if (deltah < -180) deltah += 360;
  }
  const deltaH = 2 * Math.sqrt(cPrime1 * cPrime2) * Math.sin((deltah * toRad) / 2);

  const lMean = (l1 + l2) / 2;
  const cMean = (cPrime1 + cPrime2) / 2;
  let hMean: number;
  if (cPrime1 * cPrime2 === 0) {
    hMean = hPrime1 + hPrime2;
  } else {
    hMean = (hPrime1 + hPrime2) / 2;
    if (Math.abs(hPrime1 - hPrime2) > 180) hMean += hPrime1 + hPrime2 < 360 ? 180 : -180;
  }

  const t =
    1 -
    0.17 * Math.cos((hMean - 30) * toRad) +
    0.24 * Math.cos(2 * hMean * toRad) +
    0.32 * Math.cos((3 * hMean + 6) * toRad) -
    0.2 * Math.cos((4 * hMean - 63) * toRad);
  const sl = 1 + (0.015 * (lMean - 50) ** 2) / Math.sqrt(20 + (lMean - 50) ** 2);
  const sc = 1 + 0.045 * cMean;
  const sh = 1 + 0.015 * cMean * t;
  const rt =
    -Math.sin(2 * (30 * Math.exp(-(((hMean - 275) / 25) ** 2))) * toRad) *
    (2 * Math.sqrt(cMean ** 7 / (cMean ** 7 + 25 ** 7)));

  return Math.sqrt(
    (deltaL / sl) ** 2 +
      (deltaC / sc) ** 2 +
      (deltaH / sh) ** 2 +
      rt * (deltaC / sc) * (deltaH / sh)
  );
}

function opacity(source: string, selector: string): number {
  return Number(cssRule(source, selector).match(/opacity:\s*([\d.]+)/)?.[1] ?? 1);
}

/**
 * A per-accent ink variable's colour: the [data-accent] override if declared,
 * else the :root value, following one level of var(). Reads through cssRule so
 * a commented-out declaration is absent rather than matched, and refuses any
 * value it cannot measure (a keyword such as `white`) instead of silently
 * falling back to the default and passing on the wrong colour.
 */
function textOnAccent(
  accent: (typeof WORKSPACE_ACCENTS)[number],
  variable = '--text-on-accent'
): string {
  const pattern = new RegExp(`${variable}:\\s*([^;]+);`);
  const declared = (selector: string) => cssRule(css, selector).match(pattern)?.[1].trim();
  const value = declared(`[data-accent='${accent}']`) ?? declared(':root');
  if (!value) throw new Error(`Missing ${variable} in :root`);
  const hex = value.match(/^#[0-9a-f]{6}$/i)?.[0];
  if (hex) return hex;
  const alias = value.match(/^var\(--([\w-]+)\)$/)?.[1];
  if (alias) return token(alias);
  throw new Error(`Unmeasurable ${variable} for ${accent}: ${value}`);
}

/**
 * --accent-dark for one accent, read the same way as --text-on-accent above:
 * the [data-accent] override if declared, else :root.
 */
function accentDarkFor(accent: (typeof WORKSPACE_ACCENTS)[number]): string {
  const declared = (selector: string) =>
    cssRule(css, selector)
      .match(/--accent-dark:\s*([^;]+);/)?.[1]
      .trim();
  const value = declared(`[data-accent='${accent}']`) ?? declared(':root');
  if (!value) throw new Error('Missing --accent-dark in :root');
  const hex = value.match(/^#[0-9a-f]{6}$/i)?.[0];
  if (!hex) throw new Error(`Unmeasurable --accent-dark for ${accent}: ${value}`);
  return hex;
}

function focusColor(selector: string, accent: (typeof WORKSPACE_ACCENTS)[number]): string {
  const focusVariable = cssRule(editorCss, selector).match(
    /outline(?:-color)?:[^;]*var\(--([\w-]+)\)/
  )?.[1];
  if (!focusVariable) throw new Error(`Missing focus color for ${selector}`);
  return focusVariable === 'tab-accent' || focusVariable === 'accent'
    ? token(`accent-${accent}`)
    : token(focusVariable);
}

it('uses one full-strength outer rail and one adjacent 50% ownership rail without shadows', () => {
  const outerRail = cssRule(fileExplorerCss, '.workspaceTree');
  const ownershipRail = cssRule(treeRowCss, '.row.ownershipRail::before');

  expect(outerRail).toMatch(/border-left:\s*3px solid var\(--tree-accent\)/);
  expect(ownershipRail).toMatch(/background:\s*var\(--ownership-accent\)/);
  expect(ownershipRail).toMatch(/opacity:\s*0\.5/);
  expect(`${outerRail}\n${ownershipRail}`).not.toMatch(/(?:box-shadow|filter):/);
  expect(treeRowCss).not.toMatch(/\.row\.ownershipRail::after/);
});

it('raises the Workspace row wash without changing the Project row wash', () => {
  expect(cssRule(treeRowCss, '.row.tinted')).toMatch(/var\(--region-accent\) 6%/);
  expect(cssRule(treeRowCss, '.row.tinted:hover')).toMatch(/var\(--region-accent\) 12%/);
  expect(cssRule(treeRowCss, ".row.tinted[aria-selected='true']")).toMatch(
    /var\(--region-accent\) 20%/
  );
  expect(cssRule(treeRowCss, '.row.tinted.ownershipRail')).toMatch(/var\(--region-accent\) 16%/);
  expect(
    cssRule(treeRowCss, ".row.tinted.ownershipRail:not([aria-selected='true']):hover")
  ).toMatch(/var\(--region-accent\) 20%/);
});

it.each([
  'surface-base',
  'surface-frame',
  'surface-panel',
  'surface-elevated',
  'surface-hover',
  'surface-active',
])('keeps muted text at 4.5:1 or better on --%s', (surface) => {
  expect(contrast(parseHex(token('text-muted')), parseHex(token(surface)))).toBeGreaterThanOrEqual(
    4.5
  );
});

// [W6] The routing card's hovered reach rows use
// `color-mix(in srgb, var(--surface-hover) 92%, var(--status-warning))`
// (GolemConfig.module.css). With two opaque colours that is the same linear
// blend `composite` performs, so the token guard above — which only pairs
// muted text with the raw surface — is extended to the mix it cannot see:
// 85% fell to 4.21:1, 92% holds 4.81:1.
it.each(['text-muted', 'text-secondary'])(
  'keeps --%s at 4.5:1 or better on the hovered reach-row mix',
  (text) => {
    const mix = composite(
      parseHex(token('status-warning')),
      parseHex(token('surface-hover')),
      0.08
    );
    expect(contrast(parseHex(token(text)), mix)).toBeGreaterThanOrEqual(4.5);
  }
);

// The routing card's capability pills (`.capPill`, GolemConfig.module.css)
// render only on an edited (9%) or same-model (5%) reach row, over the card's
// panel or, while the row is open in its editing group, --surface-elevated.
// Their border is --palette-cyan: a component boundary, so the floor is WCAG
// 1.4.11's 3:1, not the 4.5:1 text floor above. --surface-border-subtle,
// the border they had, sat at 1.01:1 to 1.20:1 on these four backdrops.
it.each([
  ['surface-panel', 0.09],
  ['surface-panel', 0.05],
  ['surface-elevated', 0.09],
  ['surface-elevated', 0.05],
])(
  'keeps the capability-pill border at 3:1 or better on the reach tint over --%s at %d',
  (surface, tint) => {
    const backdrop = composite(parseHex(token('status-warning')), parseHex(token(surface)), tint);
    expect(contrast(parseHex(token('palette-cyan')), backdrop)).toBeGreaterThanOrEqual(3);
  }
);

it.each([
  ['Terminal problem source', terminalCss, '.problemsSource', 'surface-panel'],
  ['hidden folder name', treeRowCss, '.row[data-hidden] .name', 'surface-panel'],
  ['hidden folder name on hover', treeRowCss, '.row[data-hidden] .name', 'surface-hover'],
] as const)('keeps the real %s consumer at 4.5:1 or better', (_name, source, selector, surface) => {
  const background = parseHex(token(surface));
  const foreground = composite(
    parseHex(token('text-muted')),
    background,
    opacity(source, selector)
  );
  expect(contrast(foreground, background)).toBeGreaterThanOrEqual(4.5);
});

it.each(WORKSPACE_ACCENTS)(
  'keeps a hidden folder name at 4.5:1 or better on the selected %s tint',
  (accent) => {
    const selectedRule = cssRule(treeRowCss, ".row.tinted[aria-selected='true']");
    const tint = Number(
      selectedRule.match(/var\(--region-accent\)\s*([\d.]+)%,\s*transparent/)?.[1]
    );
    if (!Number.isFinite(tint)) throw new Error('Missing selected tree-row tint');

    const panel = parseHex(token('surface-panel'));
    const background = composite(parseHex(token(`accent-${accent}`)), panel, tint / 100);
    const foreground = composite(
      parseHex(token('text-muted')),
      background,
      opacity(treeRowCss, '.row[data-hidden] .name')
    );
    expect(contrast(foreground, background)).toBeGreaterThanOrEqual(4.5);
  }
);

it.each(['surface-panel', 'surface-hover', 'surface-active'])(
  'keeps the unreadable marker at 3:1 or better on --%s',
  (surface) => {
    expect(cssRule(treeRowCss, '.unreadable')).toMatch(/color:\s*var\(--status-warning\)/);
    expect(
      contrast(parseHex(token('status-warning')), parseHex(token(surface)))
    ).toBeGreaterThanOrEqual(3);
  }
);

it.each(WORKSPACE_ACCENTS)(
  'keeps the unreadable marker at 3:1 or better on the selected %s tint',
  (accent) => {
    const selectedRule = cssRule(treeRowCss, ".row.tinted[aria-selected='true']");
    const tint = Number(
      selectedRule.match(/var\(--region-accent\)\s*([\d.]+)%,\s*transparent/)?.[1]
    );
    if (!Number.isFinite(tint)) throw new Error('Missing selected tree-row tint');

    const background = composite(
      parseHex(token(`accent-${accent}`)),
      parseHex(token('surface-panel')),
      tint / 100
    );
    expect(contrast(parseHex(token('status-warning')), background)).toBeGreaterThanOrEqual(3);
  }
);

it.each(WORKSPACE_ACCENTS)(
  'keeps the %s active editor-tab focus indicator at 3:1 or better',
  (accent) => {
    expect(
      contrast(
        parseHex(focusColor('.tabTarget:focus-visible', accent)),
        parseHex(token('surface-active'))
      )
    ).toBeGreaterThanOrEqual(3);
  }
);

it.each(WORKSPACE_ACCENTS)(
  'keeps the %s editor close-button focus indicator at 3:1 or better',
  (accent) => {
    expect(
      contrast(
        parseHex(focusColor('.tabClose:focus-visible', accent)),
        parseHex(token('surface-active'))
      )
    ).toBeGreaterThanOrEqual(3);
  }
);

it.each(['.tabTarget:focus-visible', '.tabClose:focus-visible'])(
  'uses the shared focus-ring token for %s',
  (selector) => {
    expect(cssRule(editorCss, selector)).toMatch(/outline:\s*2px solid var\(--focus-ring\)/);
  }
);

// #746: these buttons keep focus while dimmed, and their opacity dims the ring.
it.each(['.syncBtn', '.commitBtn'])('keeps the focus ring of a dimmed %s at 3:1', (button) => {
  const opacity = Number(
    cssRule(gitPanelCss, `${button}[aria-disabled='true']`).match(/opacity:\s*([\d.]+)/)?.[1]
  );
  const ring = gitPanelCss.match(
    /^\.syncBtn\[aria-disabled='true'\]:focus-visible,\s*\.commitBtn\[aria-disabled='true'\]:focus-visible \{\s*outline-color: var\(--([\w-]+)\);/m
  )?.[1];
  const panel = parseHex(token('surface-panel'));

  expect(
    contrast(composite(parseHex(token(ring ?? '')), panel, opacity), panel)
  ).toBeGreaterThanOrEqual(3);
});

it.each([
  ['GitPanel', '.syncCount', gitPanelCss],
  ['GitPanel', '.commitBtn', gitPanelCss],
  ['RunProfileForm', '.save', runProfileFormCss],
  ['GolemConfig', '.primary', golemConfigCss],
  ['ErrorBoundary', '.reload', errorBoundaryCss],
  ['ResizeHandle', '.collapseBtn:hover', resizeHandleCss],
])('paints %s %s text on the accent through --text-on-accent', (_, selector, source) => {
  // Every filled-accent control. Pinning the token rather than a colour is
  // the point: the guard below proves the token clears AA on every accent,
  // and it can only do that for text that actually uses it. A fixed
  // --surface-base here reads 4.27 / 4.17 on docker / general; `white` reads
  // 2.14 on project.
  expect(cssRule(source, selector)).toMatch(/color:\s*var\(--text-on-accent\)/);
});

it.each(WORKSPACE_ACCENTS)(
  'keeps --text-on-accent at 4.5:1 or better on the %s accent',
  (accent) => {
    // 11px to 14px text on a filled --accent control (the pinned selectors
    // above), so the 4.5:1 text floor applies. No single foreground
    // clears it on all nine accents: --surface-base does on seven, and pure
    // white only on docker (4.73) and general (4.83), where dark text sits at
    // 4.27 and 4.17. The token is therefore per-accent, like --accent-dark.
    expect(
      contrast(parseHex(textOnAccent(accent)), parseHex(token(`accent-${accent}`)))
    ).toBeGreaterThanOrEqual(4.5);
  }
);

it.each(WORKSPACE_ACCENTS)(
  "paints a locked ability chip's text at 4.5:1 on every accent-dark",
  (accent) => {
    // A locked chip (.abilityChipInput:checked:disabled) fills with
    // --accent-dark, one step back from the live --accent, so --text-on-accent
    // (tuned against the live accent) is not guaranteed to clear the floor
    // here — --text-on-accent-dark is its own per-accent token.
    expect(
      contrast(
        parseHex(textOnAccent(accent, '--text-on-accent-dark')),
        parseHex(accentDarkFor(accent))
      )
    ).toBeGreaterThanOrEqual(4.5);
  }
);

it.each(WORKSPACE_ACCENTS)(
  'declares --text-on-accent-dark everywhere it declares --accent-dark (%s)',
  (accent) => {
    const body = cssRule(css, `[data-accent='${accent}']`);
    expect(body).toMatch(/--text-on-accent-dark:\s*(?:#[0-9a-f]{6}|var\(--[\w-]+\))/);
  }
);

it('declares --text-on-accent-dark in :root alongside --accent-dark', () => {
  const body = cssRule(css, ':root');
  expect(body).toMatch(/--accent-dark:\s*#[0-9a-f]{6}/);
  expect(body).toMatch(/--text-on-accent-dark:\s*(?:#[0-9a-f]{6}|var\(--[\w-]+\))/);
});

it.each(WORKSPACE_ACCENTS)(
  'keeps the active Golem status segment at 4.5:1 or better under the %s accent',
  (accent) => {
    // Real text at 11px on the status bar's own chrome, so the 4.5:1 text floor
    // applies, not the 3:1 marker floor. Resolving `--accent` per workspace is
    // the point: colouring this label with the accent puts `general` (3.89:1)
    // and `docker` (3.98:1) below the floor, and `general` is the accent every
    // workspace without a recognized ecosystem gets.
    const declared = cssRule(statusBarCss, ".segmentBtn[data-golem-state='active']").match(
      /color:\s*var\(--([\w-]+)\)/
    )?.[1];
    if (!declared) throw new Error('Missing colour for the active Golem status segment');
    const color = declared === 'accent' ? token(`accent-${accent}`) : token(declared);

    expect(contrast(parseHex(color), parseHex(token('surface-frame')))).toBeGreaterThanOrEqual(4.5);
  }
);
