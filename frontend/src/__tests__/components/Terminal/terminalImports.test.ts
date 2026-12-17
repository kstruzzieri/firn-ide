/**
 * The undocked terminal window (#606) loads these modules and has no IDE in it.
 * Importing one of the IDE's stores would start a second copy of it there.
 */
const FORBIDDEN = [
  '../../../App',
  '../../../stores/ideStore',
  '../../../stores/gitStore',
  '../../../stores/golemStore',
  '../../../stores/lspStore',
  '../../../terminalWindow/mainHost',
] as const;

for (const path of FORBIDDEN) {
  jest.mock(path, () => {
    throw new Error(`the terminal window must not reach ${path}`);
  });
}

it('loads the terminals without the IDE', async () => {
  const registry = await import('../../../components/Terminal/terminalRegistry');
  const view = await import('../../../components/Terminal/useTerminalView');
  expect(registry.openTerminal).toBeDefined();
  expect(view.useTerminalView).toBeDefined();
});
