/** The bundled monospace face (entry.ts, #656). */
export const MONO_FONT_FACE = 'JetBrains Mono Variable';

/** What renders before the bundled face has loaded. */
export const MONO_FALLBACK_STACK = 'ui-monospace, monospace';

/**
 * The --font-mono stack, for consumers that cannot read a CSS custom property:
 * xterm draws to a canvas and takes a literal family list. Must equal
 * --font-mono in styles/tokens.css (guarded in tokens.test.ts).
 */
export const MONO_FONT_STACK = `'${MONO_FONT_FACE}', ${MONO_FALLBACK_STACK}`;
