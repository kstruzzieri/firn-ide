// Every module below the branch styles itself from these, so they are loaded
// here rather than inside either root: this file is the one thing both roots
// pass through, and a satellite that only imported them via `App` would render
// with every custom property undefined.
//
// The typefaces --font-ui and --font-mono name are bundled, not assumed (#656):
// left to the system, Linux falls back to Helvetica and Courier clones whose
// metrics sit text 1.5-2.5px above centre. Explicit .css paths, so Jest's CSS
// mapper stubs them.
import '@fontsource-variable/geist/index.css';
import '@fontsource-variable/geist/wght-italic.css';
import '@fontsource-variable/jetbrains-mono/index.css';
import '@fontsource-variable/jetbrains-mono/wght-italic.css';
import './styles/tokens.css';
import './styles/reset.css';
import { createElement, StrictMode, type ComponentType } from 'react';
import { createRoot } from 'react-dom/client';

/**
 * Which root this page mounts: the IDE, the undocked Golem window (#271), or the
 * undocked terminal window (#606).
 *
 * All windows load the same Vite bundle; only the URL differs. Go opens the
 * satellites at `/#/golem-window` (`golemWindowURL` in app_golem_window.go) and
 * `/#/terminal-window` (`terminalWindowURL` in app_terminal_window.go), and
 * everything else is the IDE.
 *
 * The branch is taken with DYNAMIC imports on purpose. A static
 * `import App from './App'` runs at module evaluation, which would instantiate
 * the IDE's executing stores, the Golem bridge and workspace persistence inside
 * the satellite window even though nothing ever renders them — a second owner
 * of the same conversation, created by an import statement.
 */

export type FirnRoot = 'ide' | 'golem-window' | 'terminal-window';

export function selectRoot(hash: string): FirnRoot {
  if (hash === '#/golem-window') return 'golem-window';
  if (hash === '#/terminal-window') return 'terminal-window';
  return 'ide';
}

async function loadRoot(root: FirnRoot): Promise<ComponentType> {
  switch (root) {
    case 'golem-window':
      return (await import('./components/GolemWindow/GolemWindowRoot')).GolemWindowRoot;
    case 'terminal-window':
      return (await import('./components/TerminalWindow/TerminalWindowRoot')).TerminalWindowRoot;
    case 'ide':
      return (await import('./App')).default;
  }
}

/** Resolves once the chosen root has been mounted into `#root`. */
export async function mountFirn(): Promise<void> {
  const container = document.getElementById('root');
  if (!container) {
    throw new Error('Root element #root not found in document');
  }
  const root = selectRoot(window.location.hash);
  // Load the editor handler with the IDE so satellites never load CodeMirror
  // and a menu command can use the current focus synchronously (#786).
  const [Root, { installMenuHistory }, editor] = await Promise.all([
    loadRoot(root),
    import('./utils/menuHistory'),
    root === 'ide' ? import('./components/Editor/codemirror/menuHistory') : undefined,
  ]);
  installMenuHistory(editor?.runEditorHistory);

  createRoot(container).render(createElement(StrictMode, null, createElement(Root)));
}
