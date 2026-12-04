/**
 * [#642] Spread onto a text field that holds an identifier (a provider,
 * model or profile name, an endpoint, a command, a path, an env var, a branch
 * name): such values are case-sensitive, and macOS WKWebView otherwise
 * capitalizes the first letter ("typed" → "Typed"), autocorrects, and offers
 * autofill history.
 */
export const IDENTIFIER_INPUT_PROPS = {
  autoCapitalize: 'off',
  autoCorrect: 'off',
  spellCheck: false,
  autoComplete: 'off',
} as const;
