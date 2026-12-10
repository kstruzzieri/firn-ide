/**
 * Firn Glacier Theme for CodeMirror 6
 *
 * A custom dark theme with blue-tinted gradient depth surfaces
 * and vivid syntax highlighting. Matches Firn IDE's Firn Glacier design system.
 */

import { EditorView } from '@codemirror/view';
import { Extension } from '@codemirror/state';
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { tags as t } from '@lezer/highlight';
import {
  type SyntaxPalette,
  type SyntaxThemeId,
  DEFAULT_SYNTAX_THEME_ID,
  getSyntaxPalette,
} from './palettes';

/**
 * Firn Glacier color palette extracted from design tokens.
 * Blue-tinted gradient depth surfaces with vivid -300 Tailwind syntax tones.
 */
const colors = {
  // Surfaces (Approach C — blue-tinted gradient depth)
  background: '#0F172A', // Panel background (slate-900)
  backgroundHighlight: '#152035', // Elevated/tab bars
  surface: '#1E293B', // Hover state (slate-800)
  surfaceHover: '#1E293B', // Hover states
  surfaceActive: '#243147', // Active/pressed

  // Borders
  border: '#1E3A5F', // Subtle blue border
  borderSubtle: '#162D4A', // Softer border

  // Text
  foreground: '#F1F5F9', // slate-100
  foregroundSecondary: '#94A3B8', // slate-400
  foregroundMuted: '#64748B', // slate-500
  foregroundDisabled: '#475569', // slate-600

  // Accent (Glacier Blue)
  accent: '#38BDF8', // sky-400
  accentDim: 'rgba(56, 189, 248, 0.12)',
  accentGlow: 'rgba(56, 189, 248, 0.25)',

  // Syntax highlighting — vivid -300 Tailwind tones
  keyword: '#C4B5FD', // violet-300 (icier)
  string: '#86EFAC', // green-300 (brighter)
  number: '#FCD34D', // amber-300 (gold)
  comment: '#64748B', // slate-500
  function: '#7DD3FC', // sky-300 (glacier family)
  variable: '#FDE68A', // amber-200
  type: '#FDA4AF', // rose-300 (softer)
  operator: '#67E8F9', // cyan-300 (brighter)
  punctuation: '#CBD5E1', // slate-300
  tag: '#FDA4AF', // rose-300
  attribute: '#FCD34D', // amber-300
  constant: '#FCD34D', // amber-300
  regexp: '#86EFAC', // green-300

  // UI States
  selection: 'rgba(56, 189, 248, 0.3)',
  selectionMatch: 'rgba(56, 189, 248, 0.15)',
  cursor: '#38BDF8',
  activeLine: 'rgba(56, 189, 248, 0.06)',
  matchingBracket: 'rgba(56, 189, 248, 0.4)',
  // Search uses amber to remain visually distinct from selection (sky-400) and
  // diagnostics (red/yellow/blue) without overpowering syntax tokens.
  searchMatch: 'rgba(245, 158, 11, 0.28)',
  searchMatchBorder: 'rgba(245, 158, 11, 0.55)',
  searchMatchSelected: 'rgba(245, 158, 11, 0.55)',
  searchMatchSelectedBorder: '#F59E0B',

  // Status
  error: '#EF4444',
  warning: '#F59E0B',
  info: '#3B82F6',
};

/**
 * Editor theme - controls the visual appearance of the editor chrome.
 */
export function buildChromeRules(palette: SyntaxPalette) {
  return {
    // Root editor styling
    '&': {
      color: colors.foreground,
      backgroundColor: palette.background,
      fontFamily: 'var(--font-mono)',
      fontSize: '13px',
      lineHeight: '1.6',
    },

    // The text lives in the scroller, which CodeMirror's base theme sets to
    // `monospace`: without this rule the family above never reaches it.
    '.cm-scroller': {
      fontFamily: 'var(--font-mono)',
    },

    // Python overlay token colours (see pythonHighlight.ts) — palette-driven so they
    // swap with the active theme. `!important` wins the merged-span case where the
    // overlay mark coincides exactly with a syntax-highlight span.
    '.firn-tok-self': { color: `${palette.keyword} !important` },
    '.firn-tok-builtin': { color: `${palette.type} !important` },
    '.firn-tok-decorator': { color: `${palette.decorator} !important` },
    '.firn-tok-param': { color: `${palette.param} !important` },

    // Content area
    '.cm-content': {
      caretColor: colors.cursor,
      padding: '8px 0',
    },

    // Cursor styling
    '.cm-cursor, .cm-dropCursor': {
      borderLeftColor: colors.cursor,
      borderLeftWidth: '2px',
    },

    // Selection
    '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection':
      {
        backgroundColor: colors.selection,
      },

    // Active line highlight
    '.cm-activeLine': {
      backgroundColor: colors.activeLine,
    },

    // Matching brackets
    '&.cm-focused .cm-matchingBracket': {
      backgroundColor: colors.matchingBracket,
      outline: `1px solid ${colors.accent}`,
    },

    // Non-matching bracket (error state)
    '&.cm-focused .cm-nonmatchingBracket': {
      backgroundColor: 'rgba(239, 68, 68, 0.3)',
      outline: `1px solid ${colors.error}`,
    },

    // Search matches (in-file find/replace via @codemirror/search). The amber
    // tone keeps matches distinct from sky-400 selection, sky-300 syntax
    // tokens, and red/yellow/blue diagnostic underlines so search highlights
    // never visually merge with cursor selection or LSP signals.
    '.cm-searchMatch': {
      backgroundColor: colors.searchMatch,
      borderRadius: '2px',
      outline: `1px solid ${colors.searchMatchBorder}`,
    },
    '.cm-searchMatch.cm-searchMatch-selected': {
      backgroundColor: colors.searchMatchSelected,
      outline: `1px solid ${colors.searchMatchSelectedBorder}`,
      // Restore foreground contrast on the highlighted match — amber-400
      // backgrounds otherwise wash out the slate-100 default text colour.
      color: '#0F172A',
    },
    // Suppress nested selection highlighting underneath an active search
    // match so the amber match marker stays legible while the user has the
    // cursor on it.
    '.cm-searchMatch .cm-selectionMatch': {
      backgroundColor: 'transparent',
    },

    // Selection matches (same word highlighting)
    '.cm-selectionMatch': {
      backgroundColor: colors.selectionMatch,
    },

    // Gutters (line numbers, fold markers)
    '.cm-gutters': {
      backgroundColor: palette.background,
      color: palette.comment,
      border: 'none',
      borderRight: `1px solid ${colors.borderSubtle}`,
    },

    // Line numbers — size to content (no fixed-width empty gutter) and tint with
    // the palette comment color so the gutter fits each theme instead of a fixed gray.
    '.cm-lineNumbers .cm-gutterElement': {
      padding: '0 6px 0 10px',
      minWidth: '20px',
      textAlign: 'right',
    },

    // Active line number — brighter palette tone than the muted comment color.
    '.cm-activeLineGutter': {
      backgroundColor: colors.activeLine,
      color: palette.punctuation,
    },

    // Fold markers
    '.cm-foldGutter .cm-gutterElement': {
      padding: '0 4px',
      cursor: 'pointer',
      color: colors.foregroundMuted,
      transition: 'color 100ms ease-out',
    },
    '.cm-foldGutter .cm-gutterElement:hover': {
      color: colors.accent,
    },

    // Fold placeholder
    '.cm-foldPlaceholder': {
      backgroundColor: colors.surfaceHover,
      border: `1px solid ${colors.borderSubtle}`,
      borderRadius: '4px',
      color: colors.foregroundMuted,
      padding: '0 8px',
      margin: '0 4px',
    },

    // Tooltips (autocomplete, hover info)
    '.cm-tooltip': {
      backgroundColor: colors.surface,
      border: `1px solid ${colors.border}`,
      borderRadius: '8px',
      boxShadow: '0 4px 16px rgba(0, 0, 0, 0.4)',
      color: colors.foreground,
      fontSize: '12px',
      zIndex: '1200',
    },

    // Autocomplete
    '.cm-tooltip.cm-tooltip-autocomplete': {
      backgroundColor: '#10192A',
      border: `1px solid ${colors.border}`,
      borderRadius: '7px',
      minWidth: '440px',
      maxWidth: '620px',
      padding: 0,
      overflow: 'visible',
      boxShadow: '0 18px 36px rgba(2, 6, 23, 0.48)',
      '& > ul': {
        fontFamily: 'var(--font-mono)',
        maxHeight: '320px',
        padding: 0,
        overflow: 'hidden auto',
        borderRadius: '7px',
        overscrollBehavior: 'contain',
        scrollbarGutter: 'stable',
        background:
          'linear-gradient(180deg, rgba(15, 23, 42, 0.98) 0%, rgba(15, 23, 42, 0.94) 100%)',
      },
      '& > ul > completion-section': {
        display: 'list-item',
      },
      '& > ul > completion-section:not(:first-child)': {
        borderTop: `1px solid rgba(148, 163, 184, 0.12)`,
      },
      '& > ul > li': {
        display: 'grid',
        gridTemplateColumns: '18px minmax(0, 1.4fr) minmax(0, 1fr) auto',
        gridTemplateRows: 'auto auto',
        gridTemplateAreas: '"icon label tail detail" "icon meta meta detail"',
        columnGap: '12px',
        rowGap: '3px',
        alignItems: 'start',
        padding: '10px 14px 9px 12px',
        lineHeight: '1.25',
        borderLeft: '3px solid rgba(56, 189, 248, 0.08)',
        borderTop: `1px solid rgba(148, 163, 184, 0.08)`,
        background:
          'linear-gradient(90deg, rgba(148, 163, 184, 0.03) 0%, rgba(148, 163, 184, 0) 28%)',
      },
      '& > ul > completion-section + li': {
        borderTop: 'none',
      },
      '& > ul > li[aria-selected]': {
        backgroundColor: '#1F2E45',
        borderLeftColor: colors.accent,
        boxShadow: 'inset 0 0 0 1px rgba(56, 189, 248, 0.12)',
        color: colors.foreground,
      },
      '& > ul > li[aria-selected] .firn-completion-meta': {
        color: '#AFC3D8',
      },
      '& > ul > li[aria-selected] .firn-completion-meta-source': {
        color: '#C1D3E8',
      },
      '& > ul > li:not([aria-selected]):hover': {
        backgroundColor: 'rgba(36, 49, 71, 0.62)',
      },
    },

    // Autocomplete icons
    '.cm-completionIcon': {
      width: '20px',
      opacity: 0.8,
    },
    '.cm-completionLabel': {
      gridArea: 'label',
      overflow: 'hidden',
      textOverflow: 'ellipsis',
      whiteSpace: 'nowrap',
      fontWeight: '650',
      fontSize: '13px',
      letterSpacing: '0.01em',
      color: '#D7E2EE',
    },
    '.firn-completion-tail': {
      gridArea: 'tail',
      alignSelf: 'center',
      overflow: 'hidden',
      textOverflow: 'ellipsis',
      whiteSpace: 'nowrap',
      fontSize: '12px',
      color: '#8FA6C2',
      letterSpacing: '0.01em',
    },
    '.cm-completionMatchedText': {
      color: colors.accent,
      textDecoration: 'none',
    },
    '.cm-completionDetail': {
      gridArea: 'detail',
      alignSelf: 'center',
      color: '#9DB3CC',
      fontSize: '10.5px',
      fontWeight: '600',
      fontFamily: 'var(--font-mono)',
      marginLeft: '16px',
      whiteSpace: 'nowrap',
      overflow: 'hidden',
      textOverflow: 'ellipsis',
      maxWidth: '180px',
      textAlign: 'right',
    },

    // Panels (search, goto line)
    '.cm-panels': {
      backgroundColor: colors.surface,
      borderBottom: `1px solid ${colors.border}`,
      color: colors.foreground,
      fontFamily: 'var(--font-ui)',
    },

    '.cm-panels.cm-panels-top': {
      borderTop: 'none',
      borderBottom: `1px solid ${colors.border}`,
    },

    '.cm-panel': {
      padding: '8px 12px',
    },

    '.cm-panel input': {
      backgroundColor: colors.background,
      border: `1px solid ${colors.border}`,
      borderRadius: '4px',
      color: colors.foreground,
      padding: '4px 8px',
      fontSize: '12px',
      outline: 'none',
    },

    '.cm-panel input:focus': {
      borderColor: colors.accent,
      boxShadow: `0 0 0 1px ${colors.accentDim}`,
    },

    '.cm-panel button': {
      backgroundColor: colors.surfaceHover,
      border: `1px solid ${colors.border}`,
      borderRadius: '4px',
      color: colors.foreground,
      padding: '4px 12px',
      fontSize: '12px',
      cursor: 'pointer',
      transition: 'all 100ms ease-out',
    },

    '.cm-panel button:hover': {
      backgroundColor: colors.surfaceActive,
      borderColor: colors.accent,
    },

    '.cm-panel button:focus-visible': {
      outline: `2px solid ${colors.accent}`,
      outlineOffset: '1px',
    },

    // Find/Replace panel (@codemirror/search). Lay out fields, toggles, and
    // action buttons consistently with the rest of the IDE chrome and use
    // existing Firn Glacier tokens for every colour so the panel never goes
    // out of sync with the editor theme.
    '.cm-panel.cm-search': {
      padding: '8px 36px 8px 12px',
      display: 'flex',
      flexWrap: 'wrap',
      alignItems: 'center',
      columnGap: '6px',
      rowGap: '4px',
      backgroundColor: colors.surface,
    },

    '.cm-panel.cm-search input.cm-textfield': {
      minWidth: '180px',
      flex: '0 0 auto',
    },

    '.cm-panel.cm-search input[type="checkbox"]': {
      accentColor: colors.accent,
      cursor: 'pointer',
    },

    '.cm-panel.cm-search label': {
      display: 'inline-flex',
      alignItems: 'center',
      color: colors.foregroundSecondary,
      fontSize: '11px',
      letterSpacing: '0.02em',
      cursor: 'pointer',
      userSelect: 'none',
    },

    '.cm-panel.cm-search br': {
      flexBasis: '100%',
      height: 0,
      width: 0,
      margin: 0,
      border: 'none',
    },

    '.cm-panel.cm-search button[name="close"]': {
      position: 'absolute',
      top: '4px',
      right: '6px',
      backgroundColor: 'transparent',
      border: 'none',
      color: colors.foregroundSecondary,
      fontSize: '16px',
      lineHeight: '1',
      padding: '2px 6px',
      borderRadius: '4px',
      cursor: 'pointer',
    },

    '.cm-panel.cm-search button[name="close"]:hover': {
      backgroundColor: colors.surfaceActive,
      color: colors.foreground,
    },

    '.cm-panel.cm-search button[name="close"]:focus-visible': {
      outline: `2px solid ${colors.accent}`,
      outlineOffset: '1px',
    },

    // Diagnostic (lint) hover tooltip surface (#113). The lint content renders
    // as `.cm-tooltip-lint` inside the transparent `.cm-tooltip-hover` container;
    // background is not inherited, so an opaque surface here fixes the blend.
    '.cm-tooltip-lint': {
      backgroundColor: colors.surface,
      border: `1px solid ${colors.border}`,
      borderRadius: '7px',
      padding: '8px 10px',
      boxShadow: '0 12px 30px rgba(0, 0, 0, 0.34)',
      color: colors.foreground,
      fontSize: '12px',
      lineHeight: '1.5',
      maxWidth: '460px',
      zIndex: '1300',
    },
    // `borderLeft: none` cancels the bar CodeMirror's base theme draws per
    // severity. Errors and warnings carry a named icon instead (diagnostics.ts,
    // #697), hung in a left gutter so wrapped and multi-line messages stay
    // aligned; info and hint have no mark. Every lint panel row keeps the
    // gutter, so its text lines up across severities.
    '.cm-diagnostic': {
      padding: '2px 0',
      marginLeft: '0',
      borderLeft: 'none',
      whiteSpace: 'pre-wrap',
    },
    // Every row of a tooltip that holds an icon takes the gutter, so an info
    // line under an error starts where the error's text does.
    '.cm-tooltip-lint:has(.firn-diagnostic-severity) .cm-diagnostic, .cm-panel-lint .cm-diagnostic':
      {
        paddingLeft: '20px',
      },
    '.firn-diagnostic-severity': {
      width: '13px',
      height: '13px',
      marginLeft: '-20px',
      marginRight: '7px',
      verticalAlign: '-2px',
    },
    '.cm-diagnostic-error .firn-diagnostic-severity': {
      color: colors.error,
    },
    '.cm-diagnostic-warning .firn-diagnostic-severity': {
      color: colors.warning,
    },
    // While the panel has focus its selected row takes the system Highlight
    // colours; a fixed red or amber would fight them, so the icon follows the
    // row's text.
    '.cm-panel-lint ul:focus [aria-selected] .firn-diagnostic-severity': {
      color: 'inherit',
    },
    // Unfocused, the plugin paints the selected row #ddd, under light text
    // (1.24:1) and the severity icons (amber 1.58:1, red 2.77:1). Firn's active surface
    // keeps text 11.94:1, the error icon 3.48:1 and the warning icon 6.09:1.
    // The plugin's :focus rule is more specific, so Highlight still wins there.
    '.cm-panel.cm-panel-lint ul [aria-selected]': {
      backgroundColor: colors.surfaceActive,
    },
    '.cm-diagnosticSource': {
      color: colors.foregroundSecondary,
      fontSize: '11px',
    },
    '.cm-diagnosticAction': {
      backgroundColor: colors.surfaceActive,
      border: `1px solid ${colors.border}`,
      borderRadius: '4px',
      color: colors.foreground,
      margin: '0 0 0 8px',
      padding: '1px 6px',
      fontSize: '11px',
      cursor: 'pointer',
    },

    // Linting
    '.cm-lintRange-error': {
      backgroundImage: `url("data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' width='6' height='3'><path d='m0 3 l2 -2 l1 0 l2 2 l1 0' stroke='%23EF4444' fill='none' stroke-width='1.2'/></svg>")`,
    },
    '.cm-lintRange-warning': {
      backgroundImage: `url("data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' width='6' height='3'><path d='m0 3 l2 -2 l1 0 l2 2 l1 0' stroke='%23F59E0B' fill='none' stroke-width='1.2'/></svg>")`,
    },
    '.cm-lintRange-info': {
      backgroundImage: `url("data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' width='6' height='3'><path d='m0 3 l2 -2 l1 0 l2 2 l1 0' stroke='%233B82F6' fill='none' stroke-width='1.2'/></svg>")`,
    },

    // Lint gutter markers
    '.cm-lint-marker-error': {
      content: '"⛔"',
    },
    '.cm-lint-marker-warning': {
      content: '"⚠"',
    },

    // Scrollbars
    '&::-webkit-scrollbar, & *::-webkit-scrollbar': {
      width: '8px',
      height: '8px',
    },
    '&::-webkit-scrollbar-track, & *::-webkit-scrollbar-track': {
      background: 'transparent',
    },
    '&::-webkit-scrollbar-thumb, & *::-webkit-scrollbar-thumb': {
      background: colors.borderSubtle,
      borderRadius: '4px',
    },
    '&::-webkit-scrollbar-thumb:hover, & *::-webkit-scrollbar-thumb:hover': {
      background: colors.border,
    },

    // --- Completion styles ---
    '.firn-completion-icon': {
      display: 'inline-flex',
      gridArea: 'icon',
      alignItems: 'center',
      justifyContent: 'center',
      width: '18px',
      height: '18px',
      marginTop: '2px',
      verticalAlign: 'middle',
      opacity: 0.92,
    },
    '.firn-completion-section': {
      display: 'block',
      listStyle: 'none',
      minHeight: '30px',
      padding: '10px 14px 7px 12px',
      color: '#8FB0D4',
      fontSize: '11px',
      fontWeight: '700',
      background: 'linear-gradient(180deg, rgba(21, 32, 53, 0.98) 0%, rgba(15, 23, 42, 0.98) 100%)',
      letterSpacing: '0.03em',
      textTransform: 'uppercase',
      lineHeight: '1.25',
    },
    '.firn-completion-meta': {
      gridArea: 'meta',
      color: '#8CA0BB',
      fontSize: '11px',
      whiteSpace: 'nowrap',
      overflow: 'hidden',
      textOverflow: 'ellipsis',
    },
    '.firn-completion-meta-source': {
      fontFamily: 'var(--font-mono)',
      color: '#7F93AD',
    },
    '.firn-completion-option-internal .cm-completionLabel': {
      color: colors.foregroundSecondary,
    },
    '.firn-completion-option-internal .firn-completion-meta': {
      color: colors.foregroundDisabled,
    },
    '.firn-completion-option-internal .cm-completionDetail': {
      color: colors.foregroundDisabled,
    },
    '.firn-completion-info': {
      padding: '12px 14px 13px',
      maxWidth: '320px',
      maxHeight: '260px',
      overflow: 'auto',
      overscrollBehavior: 'contain',
      fontSize: '12px',
      lineHeight: '1.45',
      background: 'linear-gradient(180deg, rgba(16, 25, 42, 0.98) 0%, rgba(13, 20, 34, 0.98) 100%)',
      border: `1px solid ${colors.border}`,
      borderRadius: '7px',
      boxShadow: '0 12px 28px rgba(0, 0, 0, 0.34)',
    },
    '.firn-completion-info-top': {
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: '10px',
      marginBottom: '8px',
    },
    '.firn-completion-info-title': {
      fontFamily: 'var(--font-mono)',
      fontSize: '12px',
      color: '#DDE7F4',
      fontWeight: '700',
      whiteSpace: 'nowrap',
      overflow: 'hidden',
      textOverflow: 'ellipsis',
    },
    '.firn-completion-info-badge': {
      flexShrink: 0,
      padding: '2px 7px',
      borderRadius: '999px',
      backgroundColor: 'rgba(148, 163, 184, 0.12)',
      border: '1px solid rgba(148, 163, 184, 0.18)',
      color: '#B8C7DA',
      fontSize: '10px',
      fontWeight: '700',
      letterSpacing: '0.04em',
      textTransform: 'uppercase',
    },
    '.firn-completion-info-signature': {
      fontFamily: 'var(--font-mono)',
      fontSize: '12px',
      lineHeight: '1.5',
      padding: '8px 10px',
      borderRadius: '6px',
      backgroundColor: 'rgba(30, 41, 59, 0.72)',
      border: '1px solid rgba(56, 189, 248, 0.08)',
      marginBottom: '10px',
      whiteSpace: 'normal',
      wordBreak: 'break-word',
    },
    '.firn-completion-info-signature-name': {
      color: '#DDE7F4',
      fontWeight: '700',
    },
    '.firn-completion-info-signature-tail': {
      color: '#8FD4FF',
    },
    '.firn-completion-info-signature-punct': {
      color: '#90A4BF',
    },
    '.firn-completion-info-signature-type': {
      color: '#FDE68A',
      fontStyle: 'italic',
    },
    '.firn-completion-info-body': {
      color: colors.foregroundSecondary,
      fontSize: '11px',
      whiteSpace: 'pre-wrap',
      lineHeight: '1.55',
    },
    '.cm-tooltip.cm-completionInfo, .cm-tooltip.cm-tooltip-hover': {
      backgroundColor: 'transparent',
      border: 'none',
      borderRadius: 0,
      boxShadow: 'none',
      padding: 0,
    },

    // Completion row color coding
    '.firn-completion-option-callable': {
      borderLeftColor: 'rgba(125, 211, 252, 0.3)',
      background: 'linear-gradient(90deg, rgba(14, 116, 144, 0.12) 0%, rgba(15, 23, 42, 0) 34%)',
    },
    '.firn-completion-option-callable .cm-completionLabel': {
      color: '#6FD3FF',
    },
    '.firn-completion-option-callable .firn-completion-tail': {
      color: '#A7E7FF',
    },
    '.firn-completion-option-callable .cm-completionDetail': {
      color: '#FDE68A',
    },
    '.cm-tooltip-autocomplete > ul > li[aria-selected].firn-completion-option-callable .cm-completionLabel':
      {
        color: '#86DDFF',
      },
    '.cm-tooltip-autocomplete > ul > li[aria-selected].firn-completion-option-callable .firn-completion-tail':
      {
        color: '#C0EEFF',
      },
    '.cm-tooltip-autocomplete > ul > li[aria-selected].firn-completion-option-callable .cm-completionDetail':
      {
        color: '#FFE08A',
      },

    '.firn-completion-option-member': {
      borderLeftColor: 'rgba(96, 165, 250, 0.28)',
      background: 'linear-gradient(90deg, rgba(59, 130, 246, 0.11) 0%, rgba(15, 23, 42, 0) 34%)',
    },
    '.firn-completion-option-member .cm-completionLabel': {
      color: '#6EC8FF',
    },
    '.firn-completion-option-member .firn-completion-tail': {
      color: '#9EC7EB',
    },
    '.firn-completion-option-member .cm-completionDetail': {
      color: '#9BD3FF',
    },
    '.cm-tooltip-autocomplete > ul > li[aria-selected].firn-completion-option-member .cm-completionLabel':
      {
        color: '#9FD8FF',
      },
    '.cm-tooltip-autocomplete > ul > li[aria-selected].firn-completion-option-member .firn-completion-tail':
      {
        color: '#CBE4FB',
      },
    '.cm-tooltip-autocomplete > ul > li[aria-selected].firn-completion-option-member .cm-completionDetail':
      {
        color: '#FFE082',
      },

    '.firn-completion-option-value': {
      borderLeftColor: 'rgba(196, 181, 253, 0.32)',
      background: 'linear-gradient(90deg, rgba(139, 92, 246, 0.1) 0%, rgba(15, 23, 42, 0) 34%)',
    },
    '.firn-completion-option-value .cm-completionLabel': {
      color: '#B98CFF',
    },
    '.firn-completion-option-value .firn-completion-tail': {
      color: '#DAC8FF',
    },
    '.firn-completion-option-value .cm-completionDetail': {
      color: '#FDE68A',
    },
    '.cm-tooltip-autocomplete > ul > li[aria-selected].firn-completion-option-value .cm-completionLabel':
      {
        color: '#CAA5FF',
      },
    '.cm-tooltip-autocomplete > ul > li[aria-selected].firn-completion-option-value .firn-completion-tail':
      {
        color: '#E7D9FF',
      },
    '.cm-tooltip-autocomplete > ul > li[aria-selected].firn-completion-option-value .cm-completionDetail':
      {
        color: '#FFE59C',
      },

    '.firn-completion-option-type': {
      borderLeftColor: 'rgba(253, 164, 175, 0.3)',
      background: 'linear-gradient(90deg, rgba(244, 114, 182, 0.1) 0%, rgba(15, 23, 42, 0) 34%)',
    },
    '.firn-completion-option-type .cm-completionLabel': {
      color: '#FF9DB0',
    },
    '.firn-completion-option-type .firn-completion-tail': {
      color: '#FFD1D8',
    },
    '.firn-completion-option-type .cm-completionDetail': {
      color: '#FDE68A',
    },
    '.cm-tooltip-autocomplete > ul > li[aria-selected].firn-completion-option-type .cm-completionLabel':
      {
        color: '#FFB3C1',
      },
    '.cm-tooltip-autocomplete > ul > li[aria-selected].firn-completion-option-type .firn-completion-tail':
      {
        color: '#FFE0E5',
      },
    '.cm-tooltip-autocomplete > ul > li[aria-selected].firn-completion-option-type .cm-completionDetail':
      {
        color: '#FFE9A8',
      },

    '.firn-completion-option-constant': {
      borderLeftColor: 'rgba(252, 211, 77, 0.34)',
      background: 'linear-gradient(90deg, rgba(245, 158, 11, 0.12) 0%, rgba(15, 23, 42, 0) 34%)',
    },
    '.firn-completion-option-constant .cm-completionLabel': {
      color: '#F7C95E',
    },
    '.firn-completion-option-constant .firn-completion-tail': {
      color: '#FFD98D',
    },
    '.firn-completion-option-constant .cm-completionDetail': {
      color: '#FFF2BF',
    },
    '.cm-tooltip-autocomplete > ul > li[aria-selected].firn-completion-option-constant .cm-completionLabel':
      {
        color: '#FFD86A',
      },
    '.cm-tooltip-autocomplete > ul > li[aria-selected].firn-completion-option-constant .firn-completion-tail':
      {
        color: '#FFE7A3',
      },
    '.cm-tooltip-autocomplete > ul > li[aria-selected].firn-completion-option-constant .cm-completionDetail':
      {
        color: '#FFF4C8',
      },

    '.firn-completion-option-import': {
      borderLeftColor: 'rgba(52, 211, 153, 0.28)',
      background: 'linear-gradient(90deg, rgba(16, 185, 129, 0.1) 0%, rgba(15, 23, 42, 0) 34%)',
    },
    '.firn-completion-option-import .cm-completionLabel': {
      color: '#42D69D',
    },
    '.firn-completion-option-import .firn-completion-meta-source': {
      color: '#79E9BE',
    },
    '.firn-completion-option-import .cm-completionDetail': {
      color: '#D9F99D',
    },
    '.cm-tooltip-autocomplete > ul > li[aria-selected].firn-completion-option-import .cm-completionLabel':
      {
        color: '#69E6B2',
      },
    '.cm-tooltip-autocomplete > ul > li[aria-selected].firn-completion-option-import .cm-completionDetail':
      {
        color: '#E5F9B8',
      },
    '.cm-tooltip-autocomplete > ul > li[aria-selected].firn-completion-option-import .firn-completion-meta-source':
      {
        color: '#92F0CB',
      },

    '.firn-completion-option-keyword': {
      borderLeftColor: 'rgba(253, 186, 116, 0.32)',
      background: 'linear-gradient(90deg, rgba(249, 115, 22, 0.1) 0%, rgba(15, 23, 42, 0) 34%)',
    },
    '.firn-completion-option-keyword .cm-completionLabel': {
      color: '#FFB86B',
    },
    '.firn-completion-option-keyword .firn-completion-tail': {
      color: '#FFD1A1',
    },
    '.firn-completion-option-keyword .cm-completionDetail': {
      color: '#FDE68A',
    },
    '.cm-tooltip-autocomplete > ul > li[aria-selected].firn-completion-option-keyword .cm-completionLabel':
      {
        color: '#FFC990',
      },
    '.cm-tooltip-autocomplete > ul > li[aria-selected].firn-completion-option-keyword .firn-completion-tail':
      {
        color: '#FFE0BA',
      },
    '.cm-tooltip-autocomplete > ul > li[aria-selected].firn-completion-option-keyword .cm-completionDetail':
      {
        color: '#FFE9A8',
      },

    '.firn-completion-info[data-tone="callable"] .firn-completion-info-badge': {
      backgroundColor: 'rgba(125, 211, 252, 0.16)',
      borderColor: 'rgba(125, 211, 252, 0.22)',
      color: '#BAE6FD',
    },
    '.firn-completion-info[data-tone="member"] .firn-completion-info-badge': {
      backgroundColor: 'rgba(148, 163, 184, 0.16)',
      borderColor: 'rgba(148, 163, 184, 0.22)',
      color: '#CBD5E1',
    },
    '.firn-completion-info[data-tone="value"] .firn-completion-info-badge': {
      backgroundColor: 'rgba(196, 181, 253, 0.16)',
      borderColor: 'rgba(196, 181, 253, 0.22)',
      color: '#DDD6FE',
    },
    '.firn-completion-info[data-tone="type"] .firn-completion-info-badge': {
      backgroundColor: 'rgba(253, 164, 175, 0.16)',
      borderColor: 'rgba(253, 164, 175, 0.22)',
      color: '#FFD1D8',
    },
    '.firn-completion-info[data-tone="constant"] .firn-completion-info-badge': {
      backgroundColor: 'rgba(252, 211, 77, 0.16)',
      borderColor: 'rgba(252, 211, 77, 0.22)',
      color: '#FDE68A',
    },
    '.firn-completion-info[data-tone="constant"] .firn-completion-info-title': {
      color: '#F7D074',
    },
    '.firn-completion-info[data-tone="constant"] .firn-completion-info-signature-name': {
      color: '#F7D074',
    },
    '.firn-completion-info[data-tone="import"] .firn-completion-info-badge': {
      backgroundColor: 'rgba(103, 232, 249, 0.16)',
      borderColor: 'rgba(103, 232, 249, 0.22)',
      color: '#A5F3FC',
    },
    '.firn-completion-info[data-tone="keyword"] .firn-completion-info-badge': {
      backgroundColor: 'rgba(253, 186, 116, 0.16)',
      borderColor: 'rgba(253, 186, 116, 0.22)',
      color: '#FED7AA',
    },

    // --- Hover tooltip styles ---
    '.firn-hover-tooltip': {
      backgroundColor: '#10192A',
      border: `1px solid ${colors.border}`,
      borderRadius: '7px',
      padding: '0',
      // Shrink-wrap to the widest line instead of a fixed 320px, so short
      // hovers don't carry a slab of empty space; still cap + scroll when long.
      width: 'max-content',
      minWidth: '0',
      maxWidth: '520px',
      maxHeight: '360px',
      overflow: 'auto',
      fontSize: '13px',
      lineHeight: '1.5',
      boxShadow: '0 12px 30px rgba(0, 0, 0, 0.34)',
    },
    '.firn-hover-signature': {
      padding: '10px 12px',
      backgroundColor: '#0F172A',
    },
    '.firn-hover-code': {
      margin: '0',
      fontFamily: 'var(--font-mono)',
      fontSize: '12px',
      lineHeight: '1.5',
      whiteSpace: 'pre-wrap',
      color: '#BCCBDC',
    },
    '.firn-hover-separator': {
      borderTop: `1px solid ${colors.border}`,
      margin: '0',
    },
    '.firn-hover-docs': {
      padding: '10px 12px',
      color: '#C1D1E2',
      fontSize: '12px',
    },
    '.firn-hover-doc-text': {
      whiteSpace: 'pre-wrap',
    },
    '.firn-hover-doc-code': {
      margin: '6px 0',
      padding: '8px 10px',
      backgroundColor: colors.activeLine,
      borderRadius: '5px',
      fontFamily: 'var(--font-mono)',
      fontSize: '11px',
      color: colors.foreground,
      whiteSpace: 'pre-wrap',
    },
    '.firn-hover-doc-tag': {
      color: colors.keyword,
      fontWeight: '600',
    },
    '.firn-hover-link': {
      color: colors.accent,
      textDecoration: 'underline',
      textDecorationColor: 'rgba(56, 189, 248, 0.5)',
      textUnderlineOffset: '2px',
      cursor: 'pointer',
    },
    '.firn-hover-link:hover': {
      textDecorationColor: colors.accent,
    },
    '.firn-hover-actions': {
      display: 'flex',
      justifyContent: 'flex-end',
      gap: '16px',
      padding: '8px 12px',
      borderTop: `1px solid ${colors.border}`,
      backgroundColor: '#0F172A',
    },
    '.firn-hover-action': {
      color: '#9FB5CF',
      fontSize: '11px',
      fontWeight: '600',
      textDecoration: 'none',
      cursor: 'pointer',
      transition: 'color 120ms ease-out',
    },
    '.firn-hover-action:hover': {
      color: colors.accent,
    },

    // --- Git change gutter markers (gitGutter.ts) ---
    // Shared here (not per-view module CSS) so both the file editor and the
    // diff view's working-tree pane render them identically.
    '.cm-gitGutter': {
      // Wider than the visible bar so the whole column is a comfortable click
      // target for the peek/revert popup.
      width: '8px',
      cursor: 'pointer',
    },
    '.cm-gitGutterMarker': {
      width: '3px',
      height: '100%',
      margin: '0 auto',
      borderRadius: '1px',
      transition: 'width 0.1s ease-out, filter 0.1s ease-out',
    },
    // Hovering the change bar fattens and brightens it — a JetBrains-style cue
    // that it is clickable, without auto-opening the peek.
    '.cm-gitGutter .cm-gutterElement:hover .cm-gitGutterMarker': {
      width: '6px',
      filter: 'brightness(1.3)',
    },
    '.cm-gitGutter-added': {
      background: 'var(--git-added, var(--status-success))',
    },
    '.cm-gitGutter-modified': {
      background: 'var(--git-modified, var(--status-warning))',
    },
    // Deleted lines have no row of their own: mark the boundary with a small
    // right-pointing wedge (JetBrains/VS Code convention) instead of a bare
    // horizontal bar, which reads as a rendering artifact.
    '.cm-gitGutter-deleted': {
      width: '0',
      height: '0',
      margin: '0',
      borderRadius: '0',
      background: 'transparent',
      borderLeft: '7px solid var(--git-deleted, var(--status-error))',
      borderTop: '4px solid transparent',
      borderBottom: '4px solid transparent',
      alignSelf: 'end',
    },
    '.cm-gitGutter .cm-gutterElement:hover .cm-gitGutter-deleted': {
      width: '0',
      filter: 'brightness(1.3)',
    },

    // --- Git hunk peek/revert popup (gitGutter.ts) ---
    '.firn-git-hunk': {
      minWidth: '160px',
      maxWidth: '520px',
      overflow: 'hidden',
    },
    '.firn-git-hunk-body': {
      maxHeight: '220px',
      overflow: 'auto',
    },
    '.firn-git-hunk-diff': {
      margin: '0',
      padding: '8px 12px',
      backgroundColor: colors.activeLine,
      fontFamily: 'var(--font-mono)',
      fontSize: '12px',
      lineHeight: '1.5',
      color: '#BCCBDC',
      // Code, not prose: never wrap (mid-line wraps scramble indentation);
      // long lines scroll horizontally inside the popup body instead.
      whiteSpace: 'pre',
    },
    '.firn-git-diff-del': {
      borderRadius: '2px',
      backgroundColor: 'rgba(244, 63, 94, 0.25)',
      color: '#FECDD3',
      textDecoration: 'line-through',
      textDecorationColor: 'rgba(244, 63, 94, 0.7)',
    },
    '.firn-git-diff-ins': {
      borderRadius: '2px',
      backgroundColor: 'rgba(63, 185, 80, 0.25)',
      color: '#BBF7D0',
    },
    // Return glyph marking an added/removed line break inside a diff segment,
    // which would otherwise render invisibly. Inherits the segment's color.
    '.firn-git-diff-newline': {
      opacity: '0.8',
      fontWeight: '700',
    },
    '.firn-git-hunk-actions': {
      display: 'flex',
      justifyContent: 'flex-end',
      gap: '16px',
      padding: '8px 12px',
      borderTop: `1px solid ${colors.border}`,
      backgroundColor: '#0F172A',
    },
    '.firn-git-hunk-action': {
      background: 'none',
      border: 'none',
      padding: '0',
      color: '#9FB5CF',
      fontSize: '11px',
      fontWeight: '600',
      cursor: 'pointer',
      transition: 'color 120ms ease-out',
    },
    '.firn-git-hunk-action:hover': {
      color: colors.accent,
    },

    // --- Hover syntax highlighting ---
    // Hover code colors, shared by code quoted in diagnostic tooltips (#623).
    // Glacier-fixed like the tooltip surfaces they sit on, so contrast holds
    // on every syntax theme. Scoped to the tooltip: CodeMirror's lint panel
    // renders the same marked code on its own (system-highlighted) rows.
    '.firn-hover-code .firn-hover-keyword, .cm-tooltip-lint .firn-diagnostic-code .firn-hover-keyword':
      {
        color: colors.keyword,
      },
    '.firn-hover-code .firn-hover-function, .cm-tooltip-lint .firn-diagnostic-code .firn-hover-function':
      {
        color: colors.function,
      },
    '.firn-hover-code .firn-hover-variable, .cm-tooltip-lint .firn-diagnostic-code .firn-hover-variable':
      {
        color: '#6EC8FF',
      },
    '.firn-hover-code .firn-hover-constant, .cm-tooltip-lint .firn-diagnostic-code .firn-hover-constant':
      {
        color: '#FCD34D',
      },
    '.firn-hover-code .firn-hover-type, .cm-tooltip-lint .firn-diagnostic-code .firn-hover-type': {
      color: colors.type,
    },
    '.firn-hover-code .firn-hover-string, .cm-tooltip-lint .firn-diagnostic-code .firn-hover-string':
      {
        color: colors.string,
      },
    '.firn-hover-code .firn-hover-punctuation, .cm-tooltip-lint .firn-diagnostic-code .firn-hover-punctuation':
      {
        color: colors.punctuation,
      },

    // --- Definition underline ---
    '.firn-definition-link': {
      textDecoration: 'underline',
      textDecorationColor: 'rgba(56, 189, 248, 0.5)',
      textUnderlineOffset: '2px',
      cursor: 'pointer',
    },
  };
}

/** Builds the editor chrome theme for a palette (canvas background from the palette). */
export function buildChrome(palette: SyntaxPalette): Extension {
  return EditorView.theme(buildChromeRules(palette), { dark: true });
}

/** Legacy alias — chrome-only theme at the Glacier canvas. @see firnGlacier for chrome + syntax. */
export const firnGlacierTheme = buildChrome(getSyntaxPalette('glacier'));

/**
 * Builds the ordered tag→style spec for a palette. Exported for unit tests so
 * palette wiring can be asserted without instantiating a HighlightStyle.
 */
export function buildHighlightSpec(palette: SyntaxPalette) {
  return [
    // Comments
    { tag: t.comment, color: palette.comment, fontStyle: 'italic' },
    { tag: t.lineComment, color: palette.comment, fontStyle: 'italic' },
    { tag: t.blockComment, color: palette.comment, fontStyle: 'italic' },
    { tag: t.docComment, color: palette.comment, fontStyle: 'italic' },

    // Strings
    { tag: t.string, color: palette.string },
    { tag: t.special(t.string), color: palette.string },
    { tag: t.character, color: palette.string },
    { tag: t.escape, color: palette.escape },

    // Numbers
    { tag: t.number, color: palette.number },
    { tag: t.integer, color: palette.number },
    { tag: t.float, color: palette.number },

    // Keywords
    { tag: t.keyword, color: palette.keyword },
    { tag: t.modifier, color: palette.keyword },
    { tag: t.controlKeyword, color: palette.keyword },
    { tag: t.operatorKeyword, color: palette.keyword },
    { tag: t.definitionKeyword, color: palette.keyword },
    { tag: t.moduleKeyword, color: palette.keyword },

    // Operators and punctuation
    { tag: t.operator, color: palette.operator },
    { tag: t.compareOperator, color: palette.operator },
    { tag: t.arithmeticOperator, color: palette.operator },
    { tag: t.logicOperator, color: palette.operator },
    { tag: t.bitwiseOperator, color: palette.operator },
    { tag: t.punctuation, color: palette.punctuation },
    { tag: t.paren, color: palette.punctuation },
    { tag: t.brace, color: palette.punctuation },
    { tag: t.bracket, color: palette.punctuation },
    { tag: t.squareBracket, color: palette.punctuation },
    { tag: t.separator, color: palette.punctuation },

    // Decorators (@ = t.meta) + operators lezer-python emits that were uncolored.
    { tag: t.meta, color: palette.decorator },
    { tag: t.updateOperator, color: palette.operator },
    { tag: t.definitionOperator, color: palette.operator },
    { tag: t.derefOperator, color: palette.punctuation },

    // Variables and properties
    { tag: t.variableName, color: palette.variable },
    { tag: t.definition(t.variableName), color: palette.variable },
    { tag: t.propertyName, color: palette.property },
    { tag: t.definition(t.propertyName), color: palette.property },

    // Functions
    { tag: t.function(t.variableName), color: palette.function },
    { tag: t.definition(t.function(t.variableName)), color: palette.function },
    { tag: t.function(t.propertyName), color: palette.function },

    // Types
    { tag: t.typeName, color: palette.type },
    { tag: t.className, color: palette.type },
    { tag: t.namespace, color: palette.type },
    { tag: t.annotation, color: palette.type },
    { tag: t.self, color: palette.keyword },

    // Constants and special values
    { tag: t.constant(t.variableName), color: palette.constant },
    { tag: t.bool, color: palette.constant },
    { tag: t.null, color: palette.constant },
    { tag: t.atom, color: palette.constant },
    { tag: t.unit, color: palette.constant },

    // HTML/JSX tags
    { tag: t.tagName, color: palette.tag },
    { tag: t.angleBracket, color: palette.punctuation },
    { tag: t.attributeName, color: palette.attribute },
    { tag: t.attributeValue, color: palette.string },

    // Regular expressions
    { tag: t.regexp, color: palette.regexp },

    // Headings (Markdown)
    { tag: t.heading, color: palette.function, fontWeight: 'bold' },
    { tag: t.heading1, color: palette.function, fontWeight: 'bold', fontSize: '1.4em' },
    { tag: t.heading2, color: palette.function, fontWeight: 'bold', fontSize: '1.2em' },
    { tag: t.heading3, color: palette.function, fontWeight: 'bold' },

    // The following markdown/link/label/invalid tokens use the shared chrome
    // `colors` (not the palette), so they stay constant across syntax themes.
    // Markdown specific (shared chrome accent)
    { tag: t.link, color: colors.accent, textDecoration: 'underline' },
    { tag: t.url, color: colors.accent },
    { tag: t.emphasis, fontStyle: 'italic' },
    { tag: t.strong, fontWeight: 'bold' },
    { tag: t.strikethrough, textDecoration: 'line-through' },
    { tag: t.quote, color: colors.foregroundSecondary, fontStyle: 'italic' },

    // Labels (goto, break targets)
    { tag: t.labelName, color: colors.accent },

    // Invalid/error
    { tag: t.invalid, color: colors.error },
  ];
}

/** Builds a CodeMirror HighlightStyle for a palette. */
export function buildHighlightStyle(palette: SyntaxPalette): HighlightStyle {
  return HighlightStyle.define(buildHighlightSpec(palette));
}

/**
 * Highlight style for the Glacier palette. Named export kept for back-compat
 * (re-exported from index.ts and consumed by the `firnGlacier` extension below).
 */
export const firnGlacierHighlightStyle = buildHighlightStyle(getSyntaxPalette('glacier'));

const themeCache = new Map<SyntaxThemeId, Extension>();

/**
 * Assembles chrome + syntax highlighting for a theme id. Memoized: palettes are
 * static, so a theme's assembled extension is immutable and safely shared across
 * editor views and reused across swaps.
 */
export function buildTheme(id: SyntaxThemeId): Extension {
  const cached = themeCache.get(id);
  if (cached) return cached;
  const palette = getSyntaxPalette(id);
  const theme: Extension = [buildChrome(palette), syntaxHighlighting(buildHighlightStyle(palette))];
  themeCache.set(id, theme);
  return theme;
}

/** Alias of `buildTheme` with a more descriptive name; both are equivalent. */
export const buildSyntaxTheme = buildTheme;

/** The active default editor theme (the palette named by DEFAULT_SYNTAX_THEME_ID). */
export const defaultEditorTheme: Extension = buildTheme(DEFAULT_SYNTAX_THEME_ID);

/** Legacy alias — the Firn Glacier look (chrome + syntax). @see firnGlacierTheme for chrome only. */
export const firnGlacier: Extension = buildTheme('glacier');
