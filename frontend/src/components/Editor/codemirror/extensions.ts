/**
 * CodeMirror 6 Extensions Configuration
 *
 * Provides a modular set of editor extensions organized by functionality.
 * Each function returns extensions that can be composed based on requirements.
 */

import { Extension, Compartment, EditorState, StateEffect } from '@codemirror/state';
import {
  EditorView,
  closeHoverTooltips,
  keymap,
  highlightSpecialChars,
  drawSelection,
  highlightActiveLine,
  dropCursor,
  rectangularSelection,
  crosshairCursor,
  lineNumbers,
  highlightActiveLineGutter,
  placeholder as placeholderExtension,
  tooltips,
  type Rect,
} from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { focusedMenuHistory } from './menuHistory';
import {
  syntaxHighlighting,
  indentOnInput,
  bracketMatching,
  foldGutter,
  foldKeymap,
  defaultHighlightStyle,
  indentUnit,
} from '@codemirror/language';
import {
  acceptCompletion,
  closeCompletion,
  completionKeymap,
  closeBrackets,
  closeBracketsKeymap,
} from '@codemirror/autocomplete';
import { lintKeymap } from '@codemirror/lint';
import { inFileSearchExtensions, inFileSearchKeymap } from './search';
import { closeHunkTooltip, gitGutterExtension } from './gitGutter';
export { inFileSearchKeymap } from './search';

import { buildTheme } from './theme';
import { type SyntaxThemeId, DEFAULT_SYNTAX_THEME_ID } from './palettes';
import { diagnosticsExtensions } from './diagnostics';
import { completionExtensions } from './completion';
import { hoverExtensions } from './hover';
import { definitionExtensions } from './definition';
import { pythonHighlightExtensions } from './pythonHighlight';
import { languageIdForFile } from '../../../utils/lspLanguageId';
import { useIDEStore } from '../../../stores/ideStore';
export { getLanguageName } from '../../../utils/editorLanguage';

/**
 * Compartments for dynamic extension reconfiguration.
 * Allows changing language, theme, etc. without recreating the editor.
 */
export const languageCompartment = new Compartment();
export const themeCompartment = new Compartment();
export const readOnlyCompartment = new Compartment();
export const tabSizeCompartment = new Compartment();
export const wordWrapCompartment = new Compartment();

/**
 * Core editing extensions - essential functionality.
 */
export function coreExtensions(): Extension[] {
  return [
    // Line numbers and gutter
    lineNumbers(),
    highlightActiveLineGutter(),

    // Special character visualization
    highlightSpecialChars(),

    // Undo/redo; menu-bar Undo/Redo only act in the focused editor
    focusedMenuHistory(),
    history(),

    // Code folding
    foldGutter({
      openText: '▾',
      closedText: '▸',
    }),

    // Selection rendering
    drawSelection(),
    dropCursor(),

    // Multi-cursor support
    EditorState.allowMultipleSelections.of(true),
    rectangularSelection(),
    crosshairCursor(),

    // Active line highlighting
    highlightActiveLine(),

    // Bracket matching
    bracketMatching(),

    // Auto-indent on input
    indentOnInput(),

    // Default syntax highlighting (fallback)
    syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
  ];
}

/**
 * Autocomplete and bracket extensions.
 */
export function autocompleteExtensions(): Extension[] {
  return [closeBrackets()];
}

/**
 * Search and selection extensions. Delegates to `inFileSearchExtensions()` so
 * the actual `@codemirror/search` wiring can live in `./search` (and stay
 * unit-testable without dragging in the LSP/completion/hover graph) while
 * preserving the historical function name used elsewhere in the editor stack.
 */
export function searchExtensions(): Extension[] {
  return inFileSearchExtensions();
}

/**
 * Keymap extensions - all keyboard shortcuts.
 */
export const editorKeybindings = [
  ...closeBracketsKeymap,
  ...defaultKeymap,
  ...inFileSearchKeymap,
  ...historyKeymap,
  ...foldKeymap,
  ...completionKeymap,
  ...lintKeymap,
  { key: 'Tab', run: acceptCompletion },
  indentWithTab,
  // #619. Option+Z types a character on Mac layouts (Ω, or ż on Polish Pro), so
  // the Mac chord adds Cmd; elsewhere Alt+Z types nothing (AltGr is Ctrl+Alt).
  {
    key: 'Alt-z',
    mac: 'Mod-Alt-z',
    preventDefault: true,
    run: () => {
      useIDEStore.getState().toggleEditorWordWrap();
      return true;
    },
  },
];

export function keymapExtensions(): Extension[] {
  return [keymap.of(editorKeybindings)];
}

/**
 * Editor behavior extensions.
 */
export function behaviorExtensions(tooltipParent?: HTMLElement): Extension[] {
  return [
    // 2-space indentation by default
    indentUnit.of('  '),

    // Mount hover/completion tooltips outside the editor container so they
    // aren't clipped by split panes or overflow-hidden wrappers. Constrain
    // their available space to the visible editor viewport so panels such as
    // the bottom terminal don't end up covering the lower portion.
    tooltips({
      parent: tooltipParent ?? document.body,
      tooltipSpace: editorTooltipSpace,
    }),

    // Update listener for content changes
    EditorView.updateListener.of((update) => {
      if (update.docChanged) {
        // Content changed - can trigger save indicator, etc.
      }
    }),
  ];
}

export function closeEditorPopups(view: EditorView): void {
  view.dispatch({ effects: [closeHoverTooltips, closeHunkTooltip] });
  closeCompletion(view);
}

export function editorTooltipSpace(view: EditorView): Rect {
  const rect = view.scrollDOM.getBoundingClientRect();
  const insetX = 4;
  const insetY = 6;

  return {
    top: rect.top + insetY,
    left: rect.left + insetX,
    right: Math.max(rect.left + insetX, rect.right - insetX),
    bottom: Math.max(rect.top + insetY, rect.bottom - insetY),
  };
}

/**
 * Creates a placeholder extension for empty documents.
 */
export function placeholderText(text: string): Extension {
  return placeholderExtension(text);
}

/**
 * Creates a read-only extension.
 */
export function readOnly(isReadOnly: boolean): Extension {
  return EditorView.editable.of(!isReadOnly);
}

/** Long lines wrap, or scroll sideways (#619). */
export function wordWrap(on: boolean): Extension {
  return on ? EditorView.lineWrapping : [];
}

/** A stored state with the given word wrap, for a cached tab about to be shown. */
export function withWordWrap(state: EditorState, on: boolean): EditorState {
  return state.update({ effects: wordWrapCompartment.reconfigure(wordWrap(on)) }).state;
}

/** The main cursor as the status bar shows it: 1-based line and column. */
export function cursorLineColumn(state: EditorState): { line: number; column: number } {
  const pos = state.selection.main.head;
  const line = state.doc.lineAt(pos);
  return { line: line.number, column: pos - line.from + 1 };
}

/** Whether this file currently wraps long lines. */
export function wordWrapOf(state: EditorState): boolean {
  return wordWrapCompartment.get(state) === EditorView.lineWrapping;
}

/**
 * Creates a tab size extension.
 */
export function tabSize(size: number): Extension {
  return indentUnit.of(' '.repeat(size));
}

/**
 * Complete editor setup with all standard extensions.
 * This is the recommended way to initialize the editor.
 */
export function createEditorExtensions(options: {
  filename: string;
  filePath: string;
  tooltipParent?: HTMLElement;
  readOnly?: boolean;
  tabSize?: number;
  placeholder?: string;
  syntaxThemeId?: SyntaxThemeId;
  wordWrap?: boolean;
  onChange?: (content: string) => void;
  onCursorChange?: (line: number, column: number) => void;
}): Extension[] {
  const {
    filename,
    filePath,
    tooltipParent,
    readOnly: isReadOnly = false,
    tabSize: tabs = 2,
    placeholder,
    syntaxThemeId = DEFAULT_SYNTAX_THEME_ID,
    wordWrap: wrap = true,
    onChange,
    onCursorChange,
  } = options;

  const isPython = languageIdForFile(filename) === 'python';

  const extensions: Extension[] = [
    // Theme
    themeCompartment.of(buildTheme(syntaxThemeId)),

    // Core functionality
    ...coreExtensions(),

    // Autocomplete
    ...autocompleteExtensions(),

    // Search
    ...searchExtensions(),

    // Keymaps
    ...keymapExtensions(),

    // Behavior
    ...behaviorExtensions(tooltipParent),

    // Word wrap (compartment: one app-wide setting, changed under open files)
    wordWrapCompartment.of(wordWrap(wrap)),

    // Git change markers (dormant until a baseline is dispatched)
    gitGutterExtension(),

    // Tab size
    tabSizeCompartment.of(tabSize(tabs)),

    // Read-only mode
    readOnlyCompartment.of(readOnly(isReadOnly)),

    // Language (in compartment for dynamic switching)
    languageCompartment.of([]),

    // Python-only semantic overlay (self/cls, builtins, decorator names)
    ...(isPython ? [pythonHighlightExtensions()] : []),

    // Diagnostics (lint gutter + underlines, populated dynamically)
    ...diagnosticsExtensions(),

    // LSP Completion (compartment, initially empty)
    ...completionExtensions(),

    // LSP Hover (compartment, initially empty)
    ...hoverExtensions(),

    // LSP Definition (F12, Cmd+Click, back/forward)
    ...definitionExtensions(filePath),
  ];

  // Optional placeholder
  if (placeholder) {
    extensions.push(placeholderText(placeholder));
  }

  // Content change callback
  if (onChange) {
    extensions.push(
      EditorView.updateListener.of((update) => {
        if (update.docChanged) {
          onChange(update.state.doc.toString());
        }
      })
    );
  }

  // Cursor position change callback
  if (onCursorChange) {
    extensions.push(
      EditorView.updateListener.of((update) => {
        if (update.selectionSet || update.docChanged) {
          const { line, column } = cursorLineColumn(update.state);
          onCursorChange(line, column);
        }
      })
    );
  }

  return extensions;
}

// Capture this while the file is still visible. Pixel offsets into a wrapped
// line can point many lines further down once that line occupies a single row.
export function firstVisiblePos(view: EditorView): number | null {
  const scroller = view.scrollDOM.getBoundingClientRect();
  if (scroller.height === 0) return null;
  // The content box slides left when scrolled sideways. Sample below the top
  // padding, where CodeMirror would otherwise return 0 at any horizontal offset.
  const left = view.contentDOM.getBoundingClientRect().left + view.scrollDOM.scrollLeft;
  const y = Math.max(scroller.top, view.documentTop) + 1;
  return view.posAtCoords({ x: left + 1, y }, false);
}

export function wordWrapAnchor(
  view: EditorView,
  pos: number | null = firstVisiblePos(view)
): StateEffect<unknown> | null {
  return pos === null
    ? null
    : EditorView.scrollIntoView(pos, { y: 'start', x: 'start', yMargin: 0 });
}

/** Keep the first visible character at the top without changing the selection. */
export function applyEditorWordWrap(view: EditorView, on: boolean, pos?: number | null): void {
  const wrap = wordWrapCompartment.reconfigure(wordWrap(on));
  const anchor = wordWrapAnchor(view, pos);
  view.dispatch({ effects: anchor ? [wrap, anchor] : [wrap] });
}

/** Reconfigures a live editor's theme compartment to the given syntax theme. */
export function applyEditorTheme(view: EditorView, id: SyntaxThemeId): void {
  view.dispatch({ effects: themeCompartment.reconfigure(buildTheme(id)) });
}
