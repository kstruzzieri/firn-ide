import {
  LSPDidChange,
  LSPDidClose,
  LSPDidOpen,
  LSPDidSave,
  SetLSPWorkspaceRoot,
} from '../wails/bindings';
import { lsp } from '../wails/bindings';

export const DIDCHANGE_DEBOUNCE_MS = 150;

type TrackedDocument = {
  syncedContent: string;
  pendingContent?: string;
  changeTimer?: ReturnType<typeof setTimeout>;
  openPromise?: Promise<void>;
  opened?: boolean;
  // Settles once every didChange sent for this document has.
  sending?: Promise<void>;
};

const versions = new Map<string, number>();
const documents = new Map<string, TrackedDocument>();
const pathBarriers = new Map<string, Promise<void>>();
// Paths whose last open failed. They are not tracked, but still need a close.
const failedOpens = new Set<string>();

// Settles once the backend serves the opened folder, or could not switch to it.
let folderReady: Promise<void> = Promise.resolve();
let latestSwitch = 0;

/**
 * Points the backend's language servers at folder. The backend drops an open
 * that arrives before it has switched, so every later open waits for this.
 * Switches run one at a time; a folder left again before its turn is skipped.
 */
export function activateLSPFolder(folder: string): void {
  const turn = ++latestSwitch;
  folderReady = folderReady
    .then(() => (turn === latestSwitch ? SetLSPWorkspaceRoot(folder) : undefined))
    .catch((err) => {
      console.error(`Switching the language servers to ${folder} failed:`, err);
    });
}

function nextVersion(path: string): number {
  const current = versions.get(path) ?? 0;
  const next = current + 1;
  versions.set(path, next);
  return next;
}

function clearChangeTimer(doc: TrackedDocument): void {
  if (!doc.changeTimer) return;
  clearTimeout(doc.changeTimer);
  doc.changeTimer = undefined;
}

export function openLSPDocument(
  path: string,
  languageID: string,
  content: string
): Promise<void> | null {
  if (documents.has(path)) return null;
  return trackOpen(path, languageID, content, false);
}

/**
 * Re-sends didOpen for a document the backend lost, as lsp:reconnect asks,
 * replacing its tracked state. An open or change of the path still in flight
 * goes first: the backend tells a replay from a fresh open by whether the
 * document is already registered, and must not apply an older change over the
 * replay's content. And the replay is sent even if the document is closed
 * before it goes out, because that earlier open may register the document, and
 * only a close sent after both opens removes it.
 */
export function reopenLSPDocument(
  path: string,
  languageID: string,
  content: string
): Promise<void> {
  const doc = documents.get(path);
  if (doc) {
    clearChangeTimer(doc);
    documents.delete(path);
    trackPathBarrier(
      path,
      Promise.allSettled([doc.openPromise, doc.sending]).then(() => undefined)
    );
  }
  return trackOpen(path, languageID, content, true);
}

function trackOpen(
  path: string,
  languageID: string,
  content: string,
  replay: boolean
): Promise<void> {
  const doc: TrackedDocument = {
    syncedContent: content,
  };
  documents.set(path, doc);

  const folder = folderReady;
  const barrier = pathBarriers.get(path)?.then(() => folder) ?? folder;
  const openPromise = barrier
    .then(async () => {
      if (!replay && documents.get(path) !== doc) return;
      await LSPDidOpen(path, languageID, nextVersion(path), content);
      failedOpens.delete(path);
      doc.opened = true;
    })
    .catch((err) => {
      if (documents.get(path) === doc) {
        clearChangeTimer(doc);
        documents.delete(path);
        failedOpens.add(path);
      }
      throw err;
    })
    .finally(() => {
      if (doc.openPromise === openPromise) {
        doc.openPromise = undefined;
      }
    });

  doc.openPromise = openPromise;
  return openPromise;
}

export function scheduleLSPDocumentChange(
  path: string,
  content: string,
  onError?: (err: unknown) => void
): void {
  const doc = documents.get(path);
  if (!doc) return;

  if (content === doc.syncedContent) {
    doc.pendingContent = undefined;
    clearChangeTimer(doc);
    return;
  }

  doc.pendingContent = content;
  clearChangeTimer(doc);
  doc.changeTimer = setTimeout(() => {
    void flushLSPDocumentChange(path).catch((err) => onError?.(err));
  }, DIDCHANGE_DEBOUNCE_MS);
}

export async function flushLSPDocumentChange(path: string, content?: string): Promise<boolean> {
  const doc = documents.get(path);
  if (!doc) return false;

  clearChangeTimer(doc);

  const hasExplicitContent = content !== undefined;
  const pendingContentAtFlushStart = doc.pendingContent;

  // Callers flush before a request. If this document's didOpen is still in
  // flight (a replay after lsp:reconnect, for one), wait for it: a request
  // sent ahead of it reaches a server that does not have the document yet.
  if (doc.openPromise) {
    await doc.openPromise;
  }

  const current = documents.get(path);
  if (current !== doc || !current.opened) return false;

  let nextContent: string | undefined;
  if (hasExplicitContent) {
    nextContent = content;
  } else {
    clearChangeTimer(current);
    nextContent = current.pendingContent;
  }

  if (nextContent === undefined || nextContent === current.syncedContent) {
    if (
      !hasExplicitContent ||
      current.pendingContent === pendingContentAtFlushStart ||
      current.pendingContent === nextContent
    ) {
      current.pendingContent = undefined;
    }
    return false;
  }

  if (!hasExplicitContent || current.pendingContent === nextContent) {
    current.pendingContent = undefined;
  }

  const change = new lsp.TextDocumentContentChangeEvent({ text: nextContent });
  const sent = LSPDidChange(path, nextVersion(path), [change]);
  trackSending(current, sent);
  await sent;
  current.syncedContent = nextContent;
  return true;
}

export async function saveLSPDocument(path: string, content: string): Promise<void> {
  const doc = documents.get(path);
  if (!doc) return;

  await flushLSPDocumentChange(path, content);

  const current = documents.get(path);
  if (current !== doc) return;

  if (current.openPromise) {
    await current.openPromise;
  }
  if (documents.get(path) !== current || !current.opened) return;

  await LSPDidSave(path);
}

export function closeLSPDocument(path: string, lastContent?: string): Promise<void> {
  const doc = documents.get(path);
  const barrier = pathBarriers.get(path) ?? Promise.resolve();
  const failed = failedOpens.delete(path);
  if (!doc && !failed) return barrier;

  let closePromise: Promise<void>;
  if (doc) {
    clearChangeTimer(doc);
    documents.delete(path);
    closePromise = closeTrackedDocument(path, doc, lastContent);
  } else {
    // The backend may keep a server up for a file whose open failed.
    closePromise = barrier.then(() => LSPDidClose(path));
  }
  trackPathBarrier(path, closePromise);
  return closePromise;
}

async function closeTrackedDocument(
  path: string,
  doc: TrackedDocument,
  lastContent?: string
): Promise<void> {
  try {
    if (doc.openPromise) {
      await doc.openPromise;
    }
  } catch {
    await LSPDidClose(path); // as for any file whose open failed
    return;
  }

  if (!doc.opened) return;

  // Changes still in flight go first: the close orders the path's later opens,
  // and an older change landing after one of them would overwrite its content.
  if (doc.sending) await doc.sending;

  const nextContent = lastContent ?? doc.pendingContent;
  let changeFailure: { error: unknown } | undefined;
  if (nextContent !== undefined && nextContent !== doc.syncedContent) {
    const change = new lsp.TextDocumentContentChangeEvent({ text: nextContent });
    try {
      await LSPDidChange(path, nextVersion(path), [change]);
    } catch (error) {
      changeFailure = { error };
    }
  }

  // The close goes out even if the final change failed: it gives back the
  // document's reference, and the caller still sees the change's failure.
  try {
    await LSPDidClose(path);
  } catch (closeError) {
    if (changeFailure) {
      console.error(`LSP didChange before close failed for ${path}:`, changeFailure.error);
    }
    throw closeError;
  }
  if (changeFailure) throw changeFailure.error;
}

// trackSending records sent as in flight for doc, so that doc's close, or a
// reopen that replaces it, goes out after it.
function trackSending(doc: TrackedDocument, sent: Promise<unknown>): void {
  const sending = Promise.allSettled([doc.sending, sent]).then(() => undefined);
  doc.sending = sending;
  void sending.then(() => {
    if (doc.sending === sending) doc.sending = undefined;
  });
}

// trackPathBarrier makes later opens of path wait for pending: a close, or an
// open that reopenLSPDocument replaced.
function trackPathBarrier(path: string, pending: Promise<void>): void {
  const barrier = pending
    .catch(() => {
      // The caller still observes the failure; the barrier only keeps later
      // opens ordered after the attempt.
    })
    .then(() => {
      if (pathBarriers.get(path) === barrier) {
        pathBarriers.delete(path);
      }
    });
  pathBarriers.set(path, barrier);
}

export function trackedLSPDocumentPaths(): string[] {
  return [...documents.keys()];
}

export function resetLSPDocumentSyncState(): void {
  for (const doc of documents.values()) {
    clearChangeTimer(doc);
  }
  documents.clear();
  versions.clear();
  pathBarriers.clear();
  failedOpens.clear();
  // folderReady stays: a remounted editor must still wait for a switch that is
  // under way.
}
