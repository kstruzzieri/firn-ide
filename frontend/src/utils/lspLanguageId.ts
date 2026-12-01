interface LSPFileInfo {
  languageId: string;
  family: string;
}

/**
 * Maps file extensions to LSP language and server-family metadata.
 * Must stay in sync with internal/lsp/registry.go extensionMap.
 */
const extensionToLSPInfo: Record<string, LSPFileInfo> = {
  ts: { languageId: 'typescript', family: 'typescript' },
  tsx: { languageId: 'typescriptreact', family: 'typescript' },
  js: { languageId: 'javascript', family: 'typescript' },
  jsx: { languageId: 'javascriptreact', family: 'typescript' },
  mts: { languageId: 'typescript', family: 'typescript' },
  cts: { languageId: 'typescript', family: 'typescript' },
  mjs: { languageId: 'javascript', family: 'typescript' },
  cjs: { languageId: 'javascript', family: 'typescript' },
  go: { languageId: 'go', family: 'go' },
  rs: { languageId: 'rust', family: 'rust' },
  py: { languageId: 'python', family: 'python' },
  pyw: { languageId: 'python', family: 'python' },
  pyi: { languageId: 'python', family: 'python' },
  pyt: { languageId: 'python', family: 'python' }, // ArcGIS Python toolbox
};

function lspInfoForFile(filename: string): LSPFileInfo | undefined {
  // A name with no dot has no extension (a file named `go` is not Go), as in Go's filepath.Ext.
  const dot = filename.lastIndexOf('.');
  const ext = dot < 0 ? '' : filename.slice(dot + 1).toLowerCase();
  return extensionToLSPInfo[ext];
}

/**
 * Returns the LSP languageId for the given filename, or empty string if unsupported.
 */
export function languageIdForFile(filename: string): string {
  return lspInfoForFile(filename)?.languageId ?? '';
}

/**
 * Returns the LSP server family for the given filename, or empty string if unsupported.
 */
export function lspFamilyForFile(filename: string): string {
  return lspInfoForFile(filename)?.family ?? '';
}
