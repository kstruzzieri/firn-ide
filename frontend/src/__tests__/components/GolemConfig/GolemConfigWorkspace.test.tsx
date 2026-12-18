import fs from 'fs';
import path from 'path';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { GolemConfigWorkspace } from '../../../components/GolemConfig/GolemConfigWorkspace';
import { openSharedConfiguration } from '../../helpers/sharedConfiguration';

jest.mock('../../../wails/bindings', () => ({
  ReloadGolemSettings: jest.fn(),
  RetryGolemCredentials: jest.fn(),
  PrepareGolemDestinationGrants: jest.fn(),
  ListGolemProfiles: jest.fn(),
  LoadGolemProfile: jest.fn(),
}));
import {
  ListGolemProfiles,
  LoadGolemProfile,
  PrepareGolemDestinationGrants,
  ReloadGolemSettings,
} from '../../../wails/bindings';
import { derivedFacts, listedFacts } from '../../helpers/capabilityFacts';

const testRevision = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

const model = (over: Record<string, unknown> = {}) => ({
  role: 'agent-m',
  modelName: 'qwen3-coder-30b',
  provider: 'llama-swap',
  type: 'dense',
  effectiveCapabilities: ['chat', 'stream', 'tool_call'],
  capabilityFacts: {
    caps: ['chat', 'stream', 'tool_call'],
    knownCaps: ['chat', 'generate', 'stream', 'embed', 'tool_call', 'thinking', 'insert'],
    evidence: [
      { capability: 'chat', state: 'yes', source: 'explicit' },
      { capability: 'generate', state: 'no', source: 'explicit' },
      { capability: 'stream', state: 'yes', source: 'explicit' },
      { capability: 'embed', state: 'no', source: 'explicit' },
      { capability: 'tool_call', state: 'yes', source: 'explicit' },
      { capability: 'thinking', state: 'no', source: 'explicit' },
      { capability: 'insert', state: 'no', source: 'explicit' },
    ],
  },
  exposedCapabilities: ['chat', 'stream', 'tool_call'],
  thinkMode: 'auto',
  routedUseCases: ['agent'],
  hasThinkTags: false,
  hasSlots: false,
  hasPrice: false,
  hasQualityCtxCeiling: false,
  removable: false,
  ...over,
});

const readyProjection = {
  state: 'ready',
  sourceOrigin: 'user_config',
  revision: testRevision,
  readOnly: false,
  editable: true,
  routes: [{ useCase: 'agent', role: 'agent-m' }],
  models: [model()],
  providers: [
    {
      name: 'llama-swap',
      endpoint: 'http://127.0.0.1:9292/v1',
      classification: 'local',
      apiFormat: 'openai-compat',
      credentialState: 'none',
      credentialSource: 'none',
      keyMigratable: false,
    },
  ],
  diagnostics: [],
};

const emptyProjection = (state: string, sourceOrigin: string) => ({
  state,
  sourceOrigin,
  readOnly: false,
  editable: false,
  routes: [],
  models: [],
  providers: [],
  diagnostics: [],
});

const resolve = (projection: unknown, busy = false) =>
  (ReloadGolemSettings as jest.Mock).mockResolvedValue({ busy, projection });

// jsdom resolves no CSS from a module, so the one honest guard for a purely
// visual rule is the stylesheet itself. Keith rejected the left-only accent bar
// on rounded surfaces; severity now reads through a full border.
describe('GolemConfig stylesheet', () => {
  const css = () =>
    fs.readFileSync(
      path.resolve(__dirname, '../../../components/GolemConfig/GolemConfig.module.css'),
      'utf8'
    );

  // The curved left-edge bar is now guarded app-wide, with dots and glows:
  // __tests__/styles/noBarsDotsGlows.test.ts (#697).

  // Each tone owns the whole outline in a full-strength semantic colour. A
  // dimmed or partial treatment is what made three intents look alike.
  it.each([
    ['info', '--accent'],
    ['caution', '--status-warning'],
    ['blocking', '--palette-red'],
  ])('gives the %s tone the %s outline on every notice surface', (tone, token) => {
    const rule = css().match(new RegExp(`\\[data-tone='${tone}'\\][^}]*}`, 's'));
    expect(rule?.[0]).toContain(`border-color: var(${token})`);
    for (const surface of ['notice', 'disclosure', 'panel', 'rowDiagnostic', 'diagnostic']) {
      expect(css()).toContain(`.${surface}[data-tone='${tone}']`);
    }
  });

  // The old boolean is gone: a non-blocking diagnostic is a caution, not a
  // neutral aside, so every surface reads through the one tone vocabulary.
  it('no longer styles anything through the blocking boolean', () => {
    expect(css()).not.toContain('data-blocking');
  });

  // #697: Keith banned the edge stripe and the status dot. A staged or reached
  // row says so in its Status word, keeping its tint; an Apply bar badge says
  // how a route is reached in a muted interface-font word, and a fallback badge
  // keeps its dashed outline. --palette-blue read purple against the slate rows
  // (Keith's wave-6 live gate) and stays out.
  it('marks changed and Affected rows with words, never a stripe or a dot', () => {
    const text = css();
    expect(text).not.toMatch(/\.row\[data-(changed|mark)[^\]]*\]::(before|after)/);
    expect(text).not.toMatch(/statusDot/);
    expect(text).not.toMatch(/\.(chip|badge)[^{]*::(before|after)/);
    expect(text).toMatch(/\.badge\[data-kind='fallback'\] \{[^}]*border-style: dashed/s);
    const kind = text.match(/^\.badgeKind \{[^}]*\}/m)?.[0] ?? '';
    expect(kind).toMatch(/font-family: var\(--font-ui\)/);
    expect(kind).toMatch(/font-size: 10px/);
    expect(kind).toMatch(/color: var\(--text-muted\)/);
    expect(text).not.toMatch(/var\(--palette-blue\)/);
  });

  // #697: a warning triangle replaces the caution's amber edge rule, drawn in
  // CSS because one caution is the key field's aria-live hint: its element and
  // its display must not change. The copy says it, so the glyph is unnamed.
  it('marks a field caution with a warning triangle, not an edge rule', () => {
    const text = css();
    const caution = text.match(/^\.fieldCaution \{[^}]*\}/m)?.[0] ?? '';
    expect(caution).toMatch(/color: var\(--text-secondary\)/);
    expect(caution).not.toMatch(/border|display/);
    const glyph = text.match(/^\.fieldCaution::before \{[^}]*\}/m)?.[0] ?? '';
    expect(glyph).toMatch(/content: ''/);
    expect(glyph).toMatch(/width: 12px;\s*height: 12px/);
    expect(glyph).toMatch(/background-color: var\(--status-warning\)/);
    // The shared glyph token (tokens.css), with -webkit-mask-* longhands
    // because older WebKit rejects `/ contain` in the `-webkit-mask` shorthand.
    expect(glyph).toMatch(/(?:^|[\s;])mask: var\(--glyph-warning\)/);
    expect(glyph).toMatch(/-webkit-mask-image: var\(--glyph-warning\)/);
    expect(glyph).toMatch(/-webkit-mask-size: contain/);
    expect(glyph).not.toMatch(/-webkit-mask:\s*[^;]*\//);
    expect(glyph).not.toMatch(/border-radius/);
  });

  // [W6] jsdom computes no cascade, so the reach tint's specificity and the
  // removed-pill rule are pinned as text: the tint must win over the (0,3,0)
  // zebra/hover rules under EVERY row parent, and a removed pill is a <del>
  // that wears the staged glyph (#345) — no `.capPill del` rule may mute it
  // again from above `.stagedValue`'s (0,1,0).
  it('paints the reach tint at (0,3,0) without naming a parent, and leaves <del> pills to the staged glyph', () => {
    const text = css();
    expect(text).toMatch(/\.row\.row\[data-mark='edited'\]/);
    expect(text).toMatch(/\.row\.row\[data-mark='same-model'\]/);
    expect(text).not.toMatch(/\.table > \.row\[data-mark/);
    // Equal specificity is settled by source order: the tint follows zebra and hover.
    const tintAt = text.indexOf(".row.row[data-mark='edited']");
    expect(tintAt).toBeGreaterThan(text.indexOf('.table > .row:hover'));
    expect(tintAt).toBeGreaterThan(text.indexOf('.table > .row:nth-child(even)'));
    // Hover keeps a trace of the tint rather than erasing the mark — at a mix that
    // holds --text-muted above 4.5:1 (92% → 4.81:1; 85% fell to 4.21:1).
    expect(text).toMatch(
      /\.row\.row\[data-mark='edited'\]:hover,\s*\.row\.row\[data-mark='same-model'\]:hover \{[^}]*color-mix\(in srgb, var\(--surface-hover\) 92%, var\(--status-warning\)\)/
    );
    // A row wrapped for its diagnostic hovers like any other row — from the shared
    // base rule, AHEAD of the tints, so a tinted notice-group row keeps its tint.
    expect(text).toMatch(/\.noticeGroup > \.row:hover/);
    expect(tintAt).toBeGreaterThan(text.indexOf('.noticeGroup > .row:hover'));
    // Any `del` rule that mutes would do it, whatever the selector spells.
    expect(text).not.toMatch(/\bdel\b[^{]*\{[^}]*--text-muted/);
    expect(text).not.toMatch(/\.capPill s \{/);
  });

  // Keith's live pass: on the routing rows the pills render only with a staged
  // diff, so there they always sit on the amber reach tint, where
  // --surface-border-subtle measured 1.12:1 — no outline at all. --palette-cyan,
  // the band's chosen-card colour, was Keith's pick over --text-muted (which
  // read white against the amber) and the retired --palette-sky Affected mark:
  // 6.4:1 on the edited tint over --surface-panel. Since #345 the Apply bar
  // prints the same pills on its plain, darker panel (cyan about 7.4:1 there).
  it('outlines capability pills in --palette-cyan', () => {
    const text = css();
    expect(text).toMatch(/\.capPill \{[^}]*border: 1px solid var\(--palette-cyan\)/);
    // The editor's off-state ability chip keeps its own border: a global edit of
    // the pill rule once recoloured it by accident (live gate, f2ae5674).
    expect(text).toMatch(/\.abilityChipFace \{[^}]*border: 1px solid var\(--text-muted\)/);
  });

  // #348: the "Defined models" heading was 11px 700 --text-muted over a subtle
  // hairline, beside the ROLE / PROVIDER / MODEL header's 10px 600
  // --text-secondary right beneath it: nearly the same grey, so it read as one
  // more header row and routed and unrouted rows ran together. Keith's pick
  // (H3): the heading and its description sit in one band in the title band's
  // tone (--surface-elevated), bounded by the module's full border above and
  // below, heading in --text-primary with the card title's uppercase tracking.
  it('sets the Defined models heading and its description in one elevated band', () => {
    const text = css();
    const heading = text.match(/^\.subgroup \{[^}]*\}/m)?.[0] ?? '';
    expect(heading).toMatch(/border-top: 1px solid var\(--surface-border\);/);
    expect(heading).toMatch(/background-color: var\(--surface-elevated\)/);
    expect(heading).toMatch(/color: var\(--text-primary\)/);
    expect(heading).toMatch(/text-transform: uppercase/);
    const description = text.match(/^\.subgroup \+ \.empty \{[^}]*\}/m)?.[0] ?? '';
    expect(description).toMatch(/background-color: var\(--surface-elevated\)/);
    expect(description).toMatch(/border-bottom: 1px solid var\(--surface-border\)/);
  });

  // #348: in the strip's note lines the role name was muted mono beside muted
  // prose; the font change alone did not separate them. It now reads as the
  // use-case column prints a name.
  it('prints a note line role name in --text-primary at 600', () => {
    const rule = css().match(/^\.detailNoteRole \{[^}]*\}/m)?.[0] ?? '';
    expect(rule).toMatch(/color: var\(--text-primary\)/);
    expect(rule).toMatch(/font-weight: 600/);
  });

  // #356: the `was` and `role` sub-lines, the WAS line inside an Apply-bar
  // chip and the curated-profile note separate label from value with a space
  // text node that assistive technology reads. A horizontal margin on either
  // side would double the gap on screen; a vertical one is fine.
  it('spaces sub-line labels with text, never a horizontal margin', () => {
    const text = css();
    /** The rule's horizontal margins, physical, logical or from the shorthand. */
    const horizontalMargins = (rule: string): string[] => {
      const found: string[] = [];
      for (const [, property, value] of rule.matchAll(/(margin[\w-]*)\s*:\s*([^;]+);/g)) {
        const parts = value.trim().split(/\s+/);
        if (property === 'margin') {
          // 1 value: all sides; 2: block inline; 3: top inline bottom; 4: top right bottom left.
          found.push(
            ...(parts.length === 4 ? [parts[1], parts[3]] : [parts[parts.length === 1 ? 0 : 1]])
          );
        } else if (property === 'margin-inline') {
          found.push(...parts);
        } else if (/^margin-(left|right|inline-start|inline-end)$/.test(property)) {
          found.push(parts[0]);
        }
      }
      return found.filter((part) => !/^0(px|em|rem)?$/.test(part));
    };
    // The parser itself, on the forms it must tell apart.
    expect(horizontalMargins('x { margin: 2px 0; margin-top: 4px; }')).toEqual([]);
    expect(horizontalMargins('x { margin-inline-start: 6px; }')).toEqual(['6px']);
    expect(horizontalMargins('x { margin: 0 6px 0 0; }')).toEqual(['6px']);
    for (const selector of ['.was b', '.roleLine b', '.badge .was', '.badgeKind', '.emptyNote b']) {
      const escaped = selector.replace(/\./g, '\\.');
      const rule = text.match(new RegExp(`^${escaped} \\{[^}]*\\}`, 'm'))?.[0] ?? '';
      expect({ selector, found: rule !== '' }).toEqual({ selector, found: true });
      expect({ selector, margins: horizontalMargins(rule) }).toEqual({ selector, margins: [] });
    }
  });

  // #344: the role line under a routing row's use case. `.recordLabel` is hidden
  // once the table upgrade applies, so the line has its own class, and nothing
  // in that upgrade may hide it.
  it('keeps the routing row role line visible in both the record and table forms', () => {
    const text = css();
    expect(text.match(/^\.roleLine \{[^}]*\}/m)?.[0] ?? '').toMatch(/display: block/);
    const supports =
      text.match(/@supports \(grid-template-columns: subgrid\) \{[\s\S]*?\n\}/)?.[0] ?? '';
    // Found, or the absence below would hold vacuously.
    expect(supports).toMatch(/@container golem-config \(min-width: 600px\)/);
    expect(supports).not.toMatch(/roleLine/);
  });

  it('upgrades records to subgrid tables only where subgrid exists, squeezing only the long columns', () => {
    const text = css();
    // [A7] The BASE is the record form: the header row is hidden VISUALLY (never removed
    // from the tree) and the inline labels show.
    expect(text.match(/^\.headRow \{[^}]*\}/ms)?.[0]).toMatch(/clip: rect\(0, 0, 0, 0\)/);
    expect(text.match(/^\.headRow \{[^}]*\}/ms)?.[0]).not.toMatch(/display: none/);
    expect(text.match(/^\.recordLabel \{[^}]*\}/ms)?.[0]).toMatch(/display: inline/);
    // The table form lives inside @supports (subgrid) AND the >= 600 container query.
    const supports =
      text.match(/@supports \(grid-template-columns: subgrid\) \{[\s\S]*?\n\}/)?.[0] ?? '';
    expect(supports).toMatch(/@container golem-config \(min-width: 600px\)/);
    // [A3] Identifier columns are bounded and wrap; only short enumerated columns are max-content.
    // [X4] The identifier cap is itself container-relative, and the fluid column keeps a
    // floor, so one 256-byte identifier can never squeeze its neighbour to nothing.
    expect(supports).toMatch(
      /\.providerTable \{[^}]*grid-template-columns: fit-content\(min\(200px, 22cqw\)\) minmax\(8ch, 1fr\) max-content max-content max-content/s
    );
    expect(supports).toMatch(
      /\.routeTable \{[^}]*grid-template-columns: fit-content\(min\(200px, 22cqw\)\) fit-content\(min\(200px, 22cqw\)\) minmax\(8ch, 1fr\) max-content max-content max-content/s
    );
    expect(supports).toMatch(
      /\.definedTable \{[^}]*grid-template-columns: fit-content\(min\(200px, 22cqw\)\) fit-content\(min\(200px, 22cqw\)\) minmax\(8ch, 1fr\) max-content/s
    );
    // [X4] The last resort is a scrolling CARD, never a scrolling page.
    expect(text).toMatch(/\.cardBody \{[^}]*overflow-x: auto/s);
    expect(supports).toMatch(/\.row,\s*\.headRow \{[^}]*grid-template-columns: subgrid/s);
    expect(supports).toMatch(/\.headRow \{[^}]*position: static/s);
    expect(supports).toMatch(/\.recordLabel \{[^}]*display: none/s);
    // [#748] With `auto` rows WebKit keeps a grouped row's height through a resize.
    expect(supports.replace(/\/\*[\s\S]*?\*\//g, '')).toMatch(
      /\.table,\s*\.noticeGroup,\s*\.editGroup \{\s*grid-auto-rows: max-content;\s*\}/
    );
    expect(text).not.toMatch(/\.(identifier|useCase|providerCell) \{[^}]*white-space: nowrap/s);
    // Editing group outline and the three tones.
    expect(text).toMatch(/\.editGroup \{[^}]*border: 1px solid var\(--accent\)/s);
    expect(text).toMatch(/\.editGroup \{[^}]*box-shadow: 0 0 0 3px rgba\(18, 181, 205, 0\.12\)/s);
    expect(text).toMatch(/\.cardHead \{[^}]*background-color: var\(--surface-elevated\)/s);
    expect(supports).toMatch(/\.headRow \{[^}]*background-color: var\(--surface-frame\)/s);
    expect(text).toMatch(/\.table > \.row:nth-child\(even\) \{[^}]*rgba\(2, 6, 23, 0\.32\)/s);
    // The Type cell stacks its apiFormat under the classification at EVERY width.
    expect(text.match(/^\.metaCell \{[^}]*\}/ms)?.[0]).toMatch(/flex-direction: column/);
    // The Add form renders outside the table, so it carries its own accent boundary.
    expect(text).toMatch(/\.cardBody > \.editor \{[^}]*border: 1px solid var\(--accent\)/s);
  });

  it('never relies on subgrid outside the @supports block', () => {
    // [A7][C19] A Safari 15 WebKit gets the record form at every width — usable, aligned by
    // construction — instead of independently sized rows pretending to be a table.
    const text = css();
    const outside = text.replace(/@supports \(grid-template-columns: subgrid\) \{[\s\S]*?\n\}/, '');
    expect(outside).not.toMatch(/subgrid/);
    expect(text).not.toMatch(/@supports not/);
  });

  // One control box for every single-line field, on the BASE class: a
  // min-height let a select's intrinsic metrics beat the input beside it (the
  // band provider select, then the API-format select), so the height is
  // explicit and the select draws its own caret. A per-row copy of the rule
  // is the drift this pins against.
  it('normalizes selects and inputs to one explicit control box', () => {
    const input = css().match(/^\.input \{[^}]*\}/m)?.[0] ?? '';
    expect(input).toMatch(/height: 30px/);
    expect(input).not.toMatch(/min-height/);

    const select = css().match(/^select\.input \{[^}]*\}/m)?.[0] ?? '';
    expect(select).toMatch(/appearance: none/);
  });

  it('the configuration menu panel can never outgrow its pane', () => {
    const text = css();
    const panel = text.match(/\.menuPanel\s*\{[^}]*\}/)?.[0] ?? '';
    // Container-relative clamp against `.root`'s inline size (the trigger,
    // not the masthead, is the positioned ancestor now, so a percentage can
    // no longer reach the pane width directly) and no fixed floor: a 200px
    // pane, at 100% or 200% zoom, always fits the panel, because the cqw
    // term shrinks along with the PANE — unlike vw, which tracks the OS
    // viewport and can be far larger than a docked, resizable pane.
    expect(panel).toContain('max-width: min(320px, calc(100cqw - 32px))');
    expect(panel).not.toMatch(/\bvw\b/);
    expect(panel).not.toMatch(/min-width:\s*[1-9]/);
  });

  it('lays the masthead out mobile-first by container width only, never viewport', () => {
    // The card popup is the one exemption, and only because it is POSITIONED in
    // the viewport: a fixed box is placed from a client rect, so the viewport is
    // the box it must stay inside. Every rule that lays anything out inside the
    // pane reads container units, because the pane is docked and resizable and
    // the OS viewport says nothing about its width.
    const pop = css().match(/^\.cardPop \{[^}]*\}/ms)?.[0] ?? '';
    expect(pop).toMatch(/position: fixed/);
    const text = css().replace(pop, '');
    expect(text).not.toMatch(/\d(vw|vh)\b/);
    // [A7] The BASE is the stacked form: full-width picker, wrapping actions, full-row check button.
    expect(text.match(/^\.picker \{[^}]*\}/ms)?.[0]).toMatch(/flex: 1 1 100%/);
    expect(text.match(/^\.actions > \.checkDestinations \{[^}]*\}/ms)?.[0]).toMatch(
      /flex: 1 1 100%/
    );
    // The two-row form fixes the picker at 280px and puts the actions on their own row…
    const twoRow =
      text.match(/@container golem-config \(min-width: 600px\) \{[\s\S]*?\n\}/)?.[0] ?? '';
    expect(twoRow).toMatch(/\.picker \{[^}]*flex: 0 0 280px/s);
    expect(twoRow).toMatch(/\.actions \{[^}]*flex: 1 1 100%/s);
    expect(twoRow).toMatch(/\.actions > \.checkDestinations \{[^}]*flex: none/s);
    // …and the one-row form stops the control row wrapping at all.
    const oneRow =
      text.match(/@container golem-config \(min-width: 800px\) \{[\s\S]*?\n\}/)?.[0] ?? '';
    expect(oneRow).toMatch(/\.controls \{[^}]*flex-wrap: nowrap/s);
    expect(oneRow).toMatch(/\.actions \{[^}]*flex: none/s);
    // [C18] A container query can never style its own container: no `.root` rule may live inside one.
    for (const block of text.match(/@container golem-config[^{]*\{[\s\S]*?\n\}/g) ?? []) {
      expect(block).not.toMatch(/\n\s*\.root \{/);
    }
  });

  // [X8] Equal-specificity modules cascade by ORDER: a base rule declared after an
  // upgrade silently cancels it. Every mobile-first base must precede the queries.
  it('declares the missing-state base before any container upgrade can build on it', () => {
    const text = css();
    expect(text.indexOf('\n.emptyState {')).toBeGreaterThan(-1);
    // The at-rule itself, anchored to column 0 — the prose above the base rule names
    // the query too, and a bare substring search would find that comment first.
    expect(text.indexOf('\n.emptyState {')).toBeLessThan(text.indexOf('\n@container golem-config'));
  });

  // [X9] Same cascade rule for the button modifiers: `.button` would otherwise
  // re-assert its padding, border and colour over anything declared earlier.
  it('declares every button modifier after the base button rules', () => {
    const text = css();
    const base = text.indexOf('\n.button {');
    for (const modifier of ['.closeIcon', '.warn', '.quiet', '.small', '.primary', '.danger']) {
      expect(text.indexOf(`\n${modifier} {`)).toBeGreaterThan(base);
    }
  });

  // [K7] Hover and the keyboard cursor shared one background, so the pointer
  // sweeping the list looked exactly like the row Enter would choose.
  it('tells the keyboard-active option apart from a hovered one', () => {
    const text = css();
    const active = text.match(/\.pickerOption\[data-active\] \{[^}]*\}/)?.[0] ?? '';
    expect(active).toContain('outline: 2px solid var(--focus-ring)');
    expect(active).toContain('outline-offset: -2px');
    // The shared hover background stays: the ring ADDS a signal, it does not replace one.
    expect(text).toContain('.pickerOption[data-active],\n.pickerOption:hover {');
  });

  // [W1] `.button`'s own padding and line-height beat symmetric padding on a
  // 28px box, so the cross drew off-centre. The flex centre is the guard.
  it('centres the close glyph instead of trusting padding', () => {
    const rule = css().match(/^\.closeIcon \{[^}]*\}/m)?.[0] ?? '';
    expect(rule).toContain('justify-content: center');
    expect(rule).toContain('align-items: center');
    expect(rule).toContain('padding: 0');
  });

  // [W2] reset.css zeroes every margin, which cancels the UA stylesheet's
  // `dialog { margin: auto }`: the modal drew at the window's top-left, under
  // the frameless titlebar and across the macOS traffic lights.
  it('centres the confirmation dialog clear of the frameless titlebar', () => {
    const rule = css().match(/^\.dialog \{[^}]*\}/m)?.[0] ?? '';
    expect(rule).toContain('margin: auto');
    expect(rule).toContain('inset: 40px 0 0');
    // Pinned edges with an auto size would stretch the box to fill them.
    expect(rule).toContain('height: fit-content');
    expect(rule).toContain('max-height: calc(100% - 80px)');
  });

  it('the picker popover clamps to the pane like the save popover', () => {
    const list = css().match(/\.pickerList\s*\{[^}]*\}/)?.[0] ?? '';
    expect(list).toContain('width: min(320px, calc(100cqw - 32px))');
  });
});

describe('GolemConfigWorkspace', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    resolve(readyProjection);
    (ListGolemProfiles as jest.Mock).mockResolvedValue({ status: 'loaded', profiles: [] });
  });

  it('loads once on mount and renders the masthead verdict, source, and revision', async () => {
    render(<GolemConfigWorkspace onClose={() => {}} />);

    // Queried by test id, not by the `banner` role: the real surface renders
    // inside the shell's <main>, where a <header> is a section header.
    const masthead = await screen.findByTestId('golem-config-masthead');
    expect(within(masthead).getByRole('heading', { name: 'Golem Configuration' })).toBeVisible();
    // The masthead mounts before the asynchronous settings load finishes.
    expect(await within(masthead).findByText('Ready')).toBeInTheDocument();
    expect(within(masthead).getByText('User configuration directory')).toBeInTheDocument();
    expect(within(masthead).getByText(`rev ${testRevision.slice(0, 12)}`)).toHaveAttribute(
      'title',
      testRevision
    );
    expect(ReloadGolemSettings).toHaveBeenCalledTimes(1);
  });

  /**
   * Spec I15: the approval action is PERMANENT. Nothing probes for missing
   * destinations on mount and no runtime event tells this surface when the set
   * changes, so the action cannot appear conditionally — it is always there,
   * and every click asks afresh.
   */
  it('always offers the destination approval action', async () => {
    render(<GolemConfigWorkspace onClose={() => {}} />);

    // Before the first load lands there is nothing to approve against yet, so
    // the action is present and waiting rather than absent.
    const action = screen.getByRole('button', { name: 'Check destinations…' });
    expect(action).toBeInTheDocument();
    expect(action).toBeDisabled();

    await screen.findByTestId('provider-row-llama-swap');
    expect(screen.getByRole('button', { name: 'Check destinations…' })).toBeEnabled();
    // A permanent action asks nothing on its own.
    expect(PrepareGolemDestinationGrants).not.toHaveBeenCalled();
  });

  it('keeps the approval action on a configuration that could not load', async () => {
    (ReloadGolemSettings as jest.Mock).mockRejectedValue('no service');
    render(<GolemConfigWorkspace onClose={() => {}} />);

    await screen.findByRole('button', { name: 'Retry' });
    expect(screen.getByRole('button', { name: 'Check destinations…' })).toBeInTheDocument();
  });

  it('explains the destination check before the click', async () => {
    render(<GolemConfigWorkspace onClose={() => {}} />);
    const action = await screen.findByRole('button', { name: 'Check destinations…' });
    expect(action).toHaveAttribute(
      'title',
      'Lists remote destinations your agent route can reach that are not yet approved. Approving writes only the consent store; your configuration is unchanged.'
    );
  });

  it('moves focus to the heading when the tab opens', async () => {
    render(<GolemConfigWorkspace onClose={() => {}} />);
    await screen.findByRole('heading', { name: 'Golem Configuration' });
    expect(screen.getByRole('heading', { name: 'Golem Configuration' })).toHaveFocus();
  });

  it('renders a provider strip with endpoint, classification, format, and key state', async () => {
    render(<GolemConfigWorkspace onClose={() => {}} />);

    const row = await screen.findByTestId('provider-row-llama-swap');
    expect(within(row).getByText('llama-swap')).toBeInTheDocument();
    expect(within(row).getByText('http://127.0.0.1:9292/v1')).toBeInTheDocument();
    expect(within(row).getByText('Local')).toBeInTheDocument();
    expect(within(row).getByText('openai-compat')).toBeInTheDocument();
    expect(within(row).getByText('No key')).toBeInTheDocument();
  });

  it('renders a routing strip joining the use case to its model and provider', async () => {
    render(<GolemConfigWorkspace onClose={() => {}} />);

    const row = await screen.findByTestId('route-row-agent');
    expect(within(row).getByText('agent')).toBeInTheDocument();
    expect(within(row).getByText('llama-swap')).toBeInTheDocument();
    expect(within(row).getByText('qwen3-coder-30b')).toBeInTheDocument();
    expect(within(row).getByText('auto')).toBeInTheDocument();
    expect(within(row).getByText('Ready')).toBeInTheDocument();
  });

  it('renders each card as a table whose header names the columns once', async () => {
    render(<GolemConfigWorkspace onClose={() => {}} />);

    const providerRow = await screen.findByTestId('provider-row-llama-swap');
    const providers = screen.getByRole('table', { name: 'Providers' });
    expect(within(providers).getAllByRole('row').slice(1)).toEqual([providerRow]);
    expect(
      within(providers)
        .getAllByRole('columnheader')
        .map((h) => h.textContent)
    ).toEqual(['Provider', 'Endpoint', 'Type', 'API key', 'Actions']);
    expect(within(providerRow).getAllByRole('cell')).toHaveLength(5);

    await openSharedConfiguration();
    const routeRow = screen.getByTestId('route-row-agent');
    // #490: Shared configuration groups the routes: the one Firn uses, then
    // the rest. §4.1: the rows are Firn's known use cases plus the authored
    // ones, so a known use case with no route is an offer, not an omission.
    const used = screen.getByRole('table', { name: 'Used by Firn' });
    const routes = screen.getByRole('table', { name: 'Other configured routes' });
    expect(within(used).getAllByRole('row').slice(1)).toEqual([routeRow]);
    expect(within(routes).getAllByRole('row').slice(1)).toEqual([
      screen.getByTestId('route-row-analysis'),
      screen.getByTestId('route-row-chat'),
      screen.getByTestId('route-row-embedding'),
      screen.getByTestId('route-row-planning'),
    ]);
    for (const table of [used, routes])
      expect(
        within(table)
          .getAllByRole('columnheader')
          .map((h) => h.textContent)
      ).toEqual(['Use case', 'Provider', 'Model', 'Think', 'Status', 'Actions']);
    // The record-form inline labels are visual echoes only — never a second announcement.
    for (const label of within(routeRow).queryAllByText(/^(Think|Type|API key)$/)) {
      expect(label).toHaveAttribute('aria-hidden', 'true');
    }
  });

  it('wraps an open route row and its editor in one rowgroup', async () => {
    render(<GolemConfigWorkspace onClose={() => {}} />);
    await openSharedConfiguration();
    await userEvent.click(
      within(await screen.findByTestId('route-row-agent')).getByRole('button', { name: /^Edit/ })
    );
    // [C6] Re-query after expansion: the row is re-rendered inside a NEW wrapper (distinct React
    // key), so a reference captured before the click must not be reused — and the group must be a
    // different node from the row, or "contains" would be self-containment.
    const row = screen.getByTestId('route-row-agent');
    const group = screen.getByRole('rowgroup');
    expect(group).not.toBe(row);
    expect(row).toHaveAttribute('role', 'row');
    expect(group).toContainElement(row);
    const editor = screen.getByRole('group', { name: 'Route agent' });
    expect(group).toContainElement(editor);
    expect(editor.closest('[role="cell"]')).toHaveAttribute('aria-colspan', '6');
    expect(within(row).getByText('editing')).toBeInTheDocument();
  });

  it('Cancel returns focus to the row Edit button in both cards', async () => {
    render(<GolemConfigWorkspace onClose={() => {}} />);
    await openSharedConfiguration();
    const providerEdit = within(await screen.findByTestId('provider-row-llama-swap')).getByRole(
      'button',
      { name: /^Edit/ }
    );
    await userEvent.click(providerEdit);
    await userEvent.click(
      within(screen.getByRole('group', { name: 'Edit provider llama-swap' })).getByRole('button', {
        name: 'Cancel',
      })
    );
    // [C22] Re-query: the row remounted when its rowgroup wrapper went away.
    expect(
      within(screen.getByTestId('provider-row-llama-swap')).getByRole('button', { name: /^Edit/ })
    ).toHaveFocus();
    await userEvent.click(
      within(screen.getByTestId('route-row-agent')).getByRole('button', { name: /^Edit/ })
    );
    // The agent row holds Think `auto` behind an unexposed thinking. [#311]
    // Untouched, the editor keeps it and stages nothing, so it offers Close;
    // Cancel and Close are one button with one landing.
    await userEvent.click(
      within(screen.getByRole('group', { name: 'Route agent' })).getByRole('button', {
        name: 'Close',
      })
    );
    expect(
      within(screen.getByTestId('route-row-agent')).getByRole('button', { name: /^Edit/ })
    ).toHaveFocus();
  });

  it('keeps meaningful placeholder copy off the disabled-contrast class', async () => {
    resolve({
      ...readyProjection,
      routes: [
        { useCase: 'agent', role: 'agent-m' },
        { useCase: 'embedding', role: 'ghost' },
      ],
      providers: [
        {
          name: 'llama-swap',
          endpoint: '',
          classification: 'unknown',
          apiFormat: 'openai-compat',
          credentialState: 'none',
          credentialSource: 'none',
          keyMigratable: false,
        },
      ],
    });
    render(<GolemConfigWorkspace onClose={() => {}} />);

    // `.absent` is --text-disabled (2.50:1 on the strip) and is reserved for the
    // bare em-dash. Both of these are the reader's only lead on what is wrong,
    // so they must sit on a class that clears the §4.7 floor.
    const providerRow = await screen.findByTestId('provider-row-llama-swap');
    expect(within(providerRow).getByText('no endpoint')).toHaveClass('endpointCell');

    const routeRow = screen.getByTestId('route-row-embedding');
    expect(within(routeRow).getByText('role ghost has no model')).toHaveClass('modelCell');
  });

  it('the blocking banner subject jumps to the route and focuses its Model field', async () => {
    resolve({
      ...readyProjection,
      diagnostics: [
        {
          code: 'agent_capabilities_insufficient',
          subjectKind: 'model',
          subjectName: readyProjection.models[0].role,
          blocking: true,
        },
      ],
    });
    render(<GolemConfigWorkspace onClose={() => {}} />);
    const link = await screen.findByRole('button', {
      name: `model ${readyProjection.models[0].role}`,
    });
    await userEvent.click(link);
    expect(await screen.findByLabelText('Filter models')).toHaveFocus();
  });

  it('a diagnostic jump is inert while the surface cannot be edited', async () => {
    resolve({
      ...readyProjection,
      // The contract forbids a read-only `ready` projection (golem.ts:1030); `limited`
      // with `readOnly` IS the shipped loaded-but-unwritable state.
      state: 'limited',
      readOnly: true,
      editable: false,
      diagnostics: [
        {
          code: 'agent_capabilities_insufficient',
          subjectKind: 'model',
          subjectName: readyProjection.models[0].role,
          blocking: true,
        },
      ],
    });
    render(<GolemConfigWorkspace onClose={() => {}} />);
    const link = await screen.findByRole('button', {
      name: `model ${readyProjection.models[0].role}`,
    });
    expect(link).toBeDisabled();
    expect(link).toHaveAttribute(
      'title',
      'Editing is unavailable while this configuration cannot be changed.'
    );
    await userEvent.click(link);
    expect(screen.queryByRole('group', { name: /^Route / })).toBeNull();
  });

  it('marks a route with no resolvable model as No model', async () => {
    resolve({
      ...readyProjection,
      routes: [
        { useCase: 'agent', role: 'agent-m' },
        { useCase: 'embedding', role: 'ghost' },
      ],
    });
    render(<GolemConfigWorkspace onClose={() => {}} />);

    const row = await screen.findByTestId('route-row-embedding');
    expect(within(row).getByText('No model')).toBeInTheDocument();
  });

  it('marks a route whose model answers no to a floor capability as Incompatible', async () => {
    // [#459] The row reads the model's evidence: a list without tool_call is a no.
    resolve({
      ...readyProjection,
      models: [
        model({
          effectiveCapabilities: ['chat', 'stream'],
          capabilityFacts: listedFacts(['chat', 'stream']),
          exposedCapabilities: ['chat', 'stream'],
        }),
      ],
    });
    render(<GolemConfigWorkspace onClose={() => {}} />);

    const row = await screen.findByTestId('route-row-agent');
    expect(within(row).getByText('Incompatible')).toBeInTheDocument();
  });

  it('[#459] marks a route whose model has no answer for a floor capability as Not verified', async () => {
    resolve({
      ...readyProjection,
      models: [
        model({
          effectiveCapabilities: ['chat', 'generate', 'stream'],
          capabilityFacts: derivedFacts(['chat', 'generate', 'stream']),
          exposedCapabilities: ['chat', 'generate', 'stream'],
        }),
      ],
    });
    render(<GolemConfigWorkspace onClose={() => {}} />);

    const row = await screen.findByTestId('route-row-agent');
    expect(within(row).getByText('Not verified')).toBeInTheDocument();
    expect(within(row).queryByText('Incompatible')).not.toBeInTheDocument();
  });

  it('lists defined models that no use case routes to', async () => {
    resolve({
      ...readyProjection,
      models: [
        model(),
        model({
          role: 'spare',
          modelName: 'nomic-embed',
          routedUseCases: [],
          exposedCapabilities: ['embed'],
          thinkMode: '',
        }),
      ],
    });
    render(<GolemConfigWorkspace onClose={() => {}} />);

    const row = await screen.findByTestId('defined-model-row-spare');
    expect(within(row).getByText('nomic-embed')).toBeInTheDocument();
    expect(screen.getByText('Defined models')).toBeInTheDocument();
    expect(screen.queryByTestId('defined-model-row-agent-m')).not.toBeInTheDocument();
  });

  it('renders the bootstrap empty state while Missing instead of two empty cards', async () => {
    resolve({
      ...emptyProjection('missing', 'none'),
      diagnostics: [{ code: 'config_missing', subjectKind: '', subjectName: '', blocking: true }],
    });
    (ListGolemProfiles as jest.Mock).mockResolvedValue({
      status: 'loaded',
      profiles: [{ id: 'curated/local', curated: true, description: 'Vetted local lineup' }],
    });
    render(<GolemConfigWorkspace onClose={() => {}} />);
    const empty = await screen.findByRole('region', { name: 'No applied configuration' });
    expect(
      within(empty).getByRole('button', { name: 'Start from curated local' })
    ).toBeInTheDocument();
    expect(within(empty).getByRole('button', { name: 'Start blank' })).toBeInTheDocument();
    expect(within(empty).getByText(/Vetted local lineup/)).toBeInTheDocument();
    expect(screen.queryByRole('table', { name: 'Providers' })).toBeNull();
    expect(screen.getByText('No models.json was found at any discovery location.')).toBeVisible();
  });

  it('bootstraps a blank draft from the empty state and focuses the Source trigger', async () => {
    resolve(emptyProjection('missing', 'none'));
    render(<GolemConfigWorkspace onClose={() => {}} />);
    const empty = await screen.findByRole('region', { name: 'No applied configuration' });
    await userEvent.click(within(empty).getByRole('button', { name: 'Start blank' }));
    // A blank draft starts with no staged provider, so the card shows its own
    // "Add a provider first" placeholder rather than a populated table — the
    // empty STATE (the bootstrap section) is what must be gone, not the rows.
    expect(await screen.findByRole('region', { name: 'Providers' })).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'No applied configuration' })).toBeNull();
    // The focus move lands in the same commit as the empty state unmounting,
    // but that commit settles asynchronously relative to the click's promise
    // chain — waitFor polls for it instead of racing a synchronous check.
    await waitFor(() => expect(screen.getByRole('button', { name: 'Source' })).toHaveFocus());
  });

  it('bootstraps from a curated profile in the empty state and focuses the Source trigger', async () => {
    resolve(emptyProjection('missing', 'none'));
    (ListGolemProfiles as jest.Mock).mockResolvedValue({
      status: 'loaded',
      profiles: [{ id: 'curated/local', curated: true, description: 'Vetted local lineup' }],
    });
    (LoadGolemProfile as jest.Mock).mockResolvedValue({
      status: 'loaded',
      profileId: 'curated/local',
      sourceRevision: testRevision,
      projection: {
        state: 'ready',
        readOnly: readyProjection.readOnly,
        editable: readyProjection.editable,
        routes: readyProjection.routes,
        models: readyProjection.models,
        providers: readyProjection.providers,
        diagnostics: readyProjection.diagnostics,
      },
    });
    render(<GolemConfigWorkspace onClose={() => {}} />);
    const empty = await screen.findByRole('region', { name: 'No applied configuration' });
    await userEvent.click(within(empty).getByRole('button', { name: 'Start from curated local' }));
    expect(await screen.findByRole('table', { name: 'Providers' })).toBeInTheDocument();
    // See the blank-draft test above: the commit that grants focus lands
    // asynchronously relative to the click's own promise chain.
    await waitFor(() => expect(screen.getByRole('button', { name: 'Source' })).toHaveFocus());
  });

  it('names the reason the bootstrap Start buttons are disabled', async () => {
    // [K12][C2] A greyed-out Start button on a Missing configuration is the only
    // thing on screen; without a title it is a dead end. The ladder derives both
    // `disabled` and the title, so they cannot disagree.
    resolve(emptyProjection('missing', 'none'));
    (ListGolemProfiles as jest.Mock).mockResolvedValue({
      status: 'loaded',
      profiles: [{ id: 'curated/local', curated: true }],
    });
    render(<GolemConfigWorkspace onClose={() => {}} />);
    const empty = await screen.findByRole('region', { name: 'No applied configuration' });
    const blank = within(empty).getByRole('button', { name: 'Start blank' });
    const curated = within(empty).getByRole('button', { name: 'Start from curated local' });
    expect(blank).toBeEnabled();
    expect(blank).not.toHaveAttribute('title');

    // A Refresh that has not answered yet owns the surface: `sourceLocked`.
    (ReloadGolemSettings as jest.Mock).mockImplementation(() => new Promise(() => {}));
    await userEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    for (const button of [blank, curated]) {
      expect(button).toBeDisabled();
      expect(button).toHaveAttribute('title', 'Wait for the current operation to finish.');
    }
  });

  it('explains that editing is unavailable while Limited', async () => {
    resolve({
      ...readyProjection,
      state: 'limited',
      readOnly: true,
      diagnostics: [
        { code: 'duplicate_keys', subjectKind: 'provider', subjectName: 'hosted', blocking: false },
      ],
    });
    render(<GolemConfigWorkspace onClose={() => {}} />);

    expect(
      await screen.findByText(/Editing is unavailable while this configuration is Limited/)
    ).toBeInTheDocument();
    // Limited keeps the runtime entities visible.
    expect(screen.getByTestId('provider-row-llama-swap')).toBeInTheDocument();
    expect(
      screen.getByText(/Duplicate JSON keys make this configuration read-only\./)
    ).toBeInTheDocument();
    expect(screen.getByText('provider hosted')).toBeInTheDocument();
  });

  it('explains that editing is unavailable while Invalid and offers Refresh', async () => {
    resolve({
      ...emptyProjection('invalid', 'env'),
      diagnostics: [{ code: 'json_invalid', subjectKind: '', subjectName: '', blocking: true }],
    });
    render(<GolemConfigWorkspace onClose={() => {}} />);

    expect(
      await screen.findByText(/Editing is unavailable: this configuration could not be loaded/)
    ).toBeInTheDocument();
    expect(screen.getByText('The configuration file is not valid JSON.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Refresh' })).toBeEnabled();
  });

  it('shows the provider named by an unavailable environment reference without offering edits', async () => {
    resolve({
      ...emptyProjection('invalid', 'env'),
      diagnostics: [
        {
          code: 'key_reference_unavailable',
          subjectKind: 'provider',
          subjectName: 'hosted',
          blocking: true,
        },
      ],
    });
    render(<GolemConfigWorkspace onClose={() => {}} />);

    const providers = await screen.findByRole('table', { name: 'Providers' });
    const row = within(providers).getByRole('row', { name: /hosted/ });
    expect(within(row).getByText('Key reference unavailable')).toBeVisible();
    expect(within(row).queryByRole('button')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Add provider' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Refresh' })).toBeEnabled();
  });

  it.each([
    ['key_reference_malformed', 'provider', 'hosted'],
    ['key_reference_refused', 'provider', 'hosted'],
    ['key_reference_unavailable', '', ''],
  ])(
    'keeps %s with subject "%s %s" in diagnostics without a provider row',
    async (code, subjectKind, subjectName) => {
      resolve({
        ...emptyProjection('invalid', 'env'),
        diagnostics: [{ code, subjectKind, subjectName, blocking: true }],
      });
      render(<GolemConfigWorkspace onClose={() => {}} />);
      expect(await screen.findByRole('list', { name: 'Configuration diagnostics' })).toBeVisible();
      expect(screen.queryByRole('table', { name: 'Providers' })).toBeNull();
    }
  );

  it('names the diagnostic subject by kind, never by name alone', async () => {
    resolve({
      ...readyProjection,
      // Transport order is blocking, then code, then subject kind and name.
      diagnostics: [
        {
          code: 'agent_capabilities_insufficient',
          subjectKind: 'use_case',
          subjectName: 'agent',
          blocking: true,
        },
        {
          code: 'provider_endpoint_unsupported',
          subjectKind: 'provider',
          subjectName: 'agent',
          blocking: true,
        },
      ],
    });
    render(<GolemConfigWorkspace onClose={() => {}} />);

    // The provider named `agent` has no row here, so its diagnostic stays on
    // the page and must carry its kind. The use case DOES have a row, and
    // §4.3 puts its diagnostic there — which is the same disambiguation by a
    // different route: neither reader ever sees a bare "agent".
    expect(await screen.findByText('provider agent')).toBeInTheDocument();
    // [C6] A row-owned diagnostic is a sibling `detailRow` inside the row's
    // rowgroup, not a child of the row: the rowgroup is the scope that owns both.
    expect(
      within(screen.getByTestId('route-row-agent').parentElement!).getByText(
        'The agent model must support chat, stream, and tool_call.'
      )
    ).toBeInTheDocument();
  });

  it('shows the busy notice on open while Golem is busy (#491)', async () => {
    // Commit messages send to the configuration in effect too, so the page says
    // when what it shows is not the file on disk, not only on Refresh.
    resolve(readyProjection, true);
    render(<GolemConfigWorkspace onClose={() => {}} />);
    await screen.findByTestId('provider-row-llama-swap');
    const announcement = screen.getByTestId('golem-config-notice-announcement');
    // #314: the visible line mounts together with its text, which a live region
    // would not speak, so the region that already existed carries it instead.
    const notice = await screen.findByText(/Golem is busy/, { selector: 'p' });
    expect(notice).not.toHaveAttribute('role');
    expect(announcement).toHaveAttribute('role', 'status');
    await waitFor(() => expect(announcement).toHaveTextContent(notice.textContent ?? ''));
  });

  it('shows no busy notice on open while Golem is idle', async () => {
    resolve(readyProjection, false);
    render(<GolemConfigWorkspace onClose={() => {}} />);
    await screen.findByTestId('provider-row-llama-swap');
    expect(screen.queryByText(/Golem is busy/)).not.toBeInTheDocument();
    expect(screen.getByTestId('golem-config-notice-announcement')).toBeEmptyDOMElement();
  });

  it('announces a repeated busy Refresh again and nothing once Golem is idle (#314)', async () => {
    resolve(readyProjection, true);
    render(<GolemConfigWorkspace onClose={() => {}} />);
    await screen.findByTestId('provider-row-llama-swap');
    const announcement = screen.getByTestId('golem-config-notice-announcement');
    const refresh = screen.getByRole('button', { name: 'Refresh' });

    await userEvent.click(refresh);
    await waitFor(() => expect(announcement).toHaveTextContent(/Golem is busy/));
    const first = announcement.firstElementChild;

    // The same words again clear the region and publish after a gap, which is
    // what a screen reader speaks; an unchanged text node would be silent.
    await waitFor(() => expect(refresh).toBeEnabled());
    await userEvent.click(refresh);
    await waitFor(() => expect(announcement.firstElementChild).not.toBe(first));
    await waitFor(() => expect(announcement).toHaveTextContent(/Golem is busy/));

    resolve(readyProjection, false);
    await waitFor(() => expect(refresh).toBeEnabled());
    await userEvent.click(refresh);
    await waitFor(() => expect(screen.queryByText(/Golem is busy/)).not.toBeInTheDocument());
    expect(announcement).toBeEmptyDOMElement();
  });

  it('announces the state verdict in a live region', async () => {
    render(<GolemConfigWorkspace onClose={() => {}} />);
    await screen.findByTestId('provider-row-llama-swap');
    // #284 gave RoutingCard its own persistent `role="status"` region, so a
    // plain `getByRole('status')` is ambiguous here — matched by content
    // instead, the way the neighboring "Golem is busy" assertion above does.
    expect(
      screen.getByText('Configuration Ready. Source User configuration directory.')
    ).toHaveAttribute('role', 'status');
  });

  // aria-disabled, not disabled: WebKit drops keyboard focus from a focused
  // button that disables itself (#550).
  it('marks Refresh unavailable while a load is in flight', async () => {
    let settle!: (value: unknown) => void;
    (ReloadGolemSettings as jest.Mock).mockImplementationOnce(
      () =>
        new Promise((r) => {
          settle = r;
        })
    );
    render(<GolemConfigWorkspace onClose={() => {}} />);
    const refresh = await screen.findByRole('button', { name: 'Refresh' });
    expect(refresh).toHaveAttribute('aria-disabled', 'true');

    settle({ busy: false, projection: readyProjection });
    await screen.findByTestId('provider-row-llama-swap');
    expect(refresh).toHaveAttribute('aria-disabled', 'false');
  });

  it('closes an open editor while Refresh owns the surface', async () => {
    let settle!: (value: unknown) => void;
    (ReloadGolemSettings as jest.Mock)
      .mockResolvedValueOnce({ busy: false, projection: readyProjection })
      .mockImplementationOnce(
        () =>
          new Promise((resolveReload) => {
            settle = resolveReload;
          })
      );
    render(<GolemConfigWorkspace onClose={() => {}} />);
    await screen.findByTestId('provider-row-llama-swap');
    await userEvent.click(screen.getByRole('button', { name: 'Edit provider llama-swap' }));
    expect(screen.getByLabelText('Endpoint')).toBeEnabled();

    await userEvent.click(screen.getByRole('button', { name: 'Refresh' }));

    expect(screen.queryByLabelText('Endpoint')).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Edit provider llama-swap' })
    ).not.toBeInTheDocument();

    settle({
      busy: false,
      projection: { ...readyProjection, revision: 'f'.repeat(64) },
    });
    await screen.findByText(`rev ${'f'.repeat(12)}`);
    expect(screen.getByRole('button', { name: 'Edit provider llama-swap' })).toBeEnabled();
  });

  it('drops a response that lands after unmount', async () => {
    let settle!: (value: unknown) => void;
    (ReloadGolemSettings as jest.Mock).mockImplementation(
      () =>
        new Promise((r) => {
          settle = r;
        })
    );
    const { unmount } = render(<GolemConfigWorkspace onClose={() => {}} />);
    unmount();
    settle({ busy: false, projection: readyProjection });
    await waitFor(() => expect(ReloadGolemSettings).toHaveBeenCalledTimes(1));
  });

  // WebKit posts AXLiveRegionCreated, not AXLiveRegionChanged, for a live
  // region inserted together with its text, and VoiceOver says nothing. A load
  // that fails is reachable only while the Golem service shuts down, so the app
  // could not record it; jsdom has no accessibility tree, so this pins the
  // cause: the alert region is in the page, empty, while the configuration
  // loads, and the failure arrives in that same element.
  it('announces a failed load in the alert region that was waiting for it', async () => {
    let fail!: (reason: unknown) => void;
    (ReloadGolemSettings as jest.Mock).mockReturnValue(
      new Promise((_, reject) => {
        fail = reject;
      })
    );
    render(<GolemConfigWorkspace onClose={() => {}} />);
    const region = screen.getByTestId('golem-config-load-alert');
    expect(region).toHaveAttribute('role', 'alert');
    expect(region).toBeEmptyDOMElement();

    await act(async () => fail('Golem is unavailable.'));

    expect(screen.getByTestId('golem-config-load-alert')).toBe(region);
    expect(region).toHaveTextContent('Golem is unavailable.');
    expect(within(region).getByRole('button', { name: 'Retry' })).toBeEnabled();
  });

  it('offers a bounded message and Retry when the call is rejected', async () => {
    (ReloadGolemSettings as jest.Mock).mockRejectedValue('Golem is unavailable.');
    render(<GolemConfigWorkspace onClose={() => {}} />);

    expect(await screen.findByText('Golem is unavailable.')).toBeInTheDocument();
    const retry = screen.getByRole('button', { name: 'Retry' });

    resolve(readyProjection);
    await userEvent.click(retry);
    expect(await screen.findByTestId('provider-row-llama-swap')).toBeInTheDocument();
  });

  it('turns a malformed payload into the fixed contract error', async () => {
    resolve({ state: 'weird' });
    render(<GolemConfigWorkspace onClose={() => {}} />);
    expect(await screen.findByText('Golem returned an unexpected response.')).toBeInTheDocument();
  });

  it('closes through the masthead Close action', async () => {
    const onClose = jest.fn();
    render(<GolemConfigWorkspace onClose={onClose} />);
    await screen.findByTestId('provider-row-llama-swap');

    await userEvent.click(screen.getByRole('button', { name: 'Close configuration' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('puts Close in the identity row as an icon button', async () => {
    render(<GolemConfigWorkspace onClose={() => {}} />);
    const masthead = await screen.findByTestId('golem-config-masthead');
    const close = within(masthead).getByRole('button', { name: 'Close configuration' });
    // First child of the masthead is the identity row; Close lives inside it, not among the actions.
    expect(masthead.firstElementChild).toContainElement(close);
    expect(close.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
  });

  it('keeps Save as profile inside the actions row beside Refresh and Check destinations', async () => {
    render(<GolemConfigWorkspace onClose={() => {}} />);
    const masthead = await screen.findByTestId('golem-config-masthead');
    const save = within(masthead).getByRole('button', { name: 'Save as profile…' });
    const refresh = within(masthead).getByRole('button', { name: 'Refresh' });
    const check = within(masthead).getByRole('button', { name: 'Check destinations…' });
    // All three share ONE actions container, and Save's wrapper is its first child so the
    // `.actions > .menuRoot` sizing rules can match.
    const actions = refresh.parentElement!;
    expect(actions).toContainElement(check);
    expect(actions).toContainElement(save);
    expect(actions.firstElementChild).toContainElement(save);
  });

  it('renders no draft bar until something is staged', async () => {
    render(<GolemConfigWorkspace onClose={() => {}} />);
    await screen.findByTestId('provider-row-llama-swap');

    // The editors themselves are Task 8's and are present; what a clean draft
    // must not show is the Apply/Discard surface over an empty change set.
    expect(screen.getByRole('button', { name: 'Edit provider llama-swap' })).toBeInTheDocument();
    expect(screen.queryByTestId('golem-config-draft')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /apply/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /discard/i })).not.toBeInTheDocument();
  });
});
