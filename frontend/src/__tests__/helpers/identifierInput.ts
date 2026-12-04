/**
 * [#642] An identifier field (provider/model/profile names, endpoints,
 * commands, paths, env vars, branch names) must keep exactly what the user
 * typed: macOS WKWebView otherwise capitalizes the first letter ("typed" →
 * "Typed") and may autocorrect or offer autofill history.
 */
export function expectIdentifierInput(el: HTMLElement): void {
  expect(el).toHaveAttribute('autocapitalize', 'off');
  expect(el).toHaveAttribute('autocorrect', 'off');
  expect(el).toHaveAttribute('spellcheck', 'false');
  expect(el).toHaveAttribute('autocomplete', 'off');
}
