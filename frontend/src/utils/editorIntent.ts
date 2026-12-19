// Intent tickets: every user action that opens a file, jumps, or picks one
// takes a ticket, and only the newest ticket may switch the editor tab,
// reveal Files, scroll to a jump or take focus. Slow work (a file read, a
// restore) finishes later and must check its ticket first, or it would
// override what the user did in the meantime. A workspace session drops
// results from an earlier session, including the same folder reopened.

export interface EditorIntent {
  readonly ticket: number;
  readonly session: number;
}

let latestTicket = 0;
let session = 0;
let focusOrigin: Element | null = null;
let lastFilePick: { ticket: number; fileId: string } | null = null;
let lastFilesReveal = 0;
let lastFilesCollapse = 0;
let backgroundActivation: { ticket: number; fileId: string } | null = null;

export function beginEditorIntent(): EditorIntent {
  latestTicket += 1;
  focusOrigin = document.activeElement;
  return { ticket: latestTicket, session };
}

export function isEditorIntentSessionCurrent(intent: EditorIntent): boolean {
  return intent.session === session;
}

export function isEditorIntentCurrent(intent: EditorIntent): boolean {
  return isEditorIntentSessionCurrent(intent) && intent.ticket === latestTicket;
}

// Focus may move only while the user has not gone elsewhere since the intent
// began: still at the origin, or nowhere (body) because the origin went away.
export function editorIntentMayTakeFocus(intent: EditorIntent): boolean {
  if (!isEditorIntentCurrent(intent)) return false;
  const active = document.activeElement;
  return active === null || active === document.body || active === focusOrigin;
}

export function startWorkspaceSession(): void {
  session += 1;
  backgroundActivation = null;
}

export function currentEditorTicket(): number {
  return latestTicket;
}

export function recordFilePick(intent: EditorIntent, fileId: string): void {
  lastFilePick = { ticket: intent.ticket, fileId };
}

export function filePickSince(ticket: number): string | null {
  return lastFilePick && lastFilePick.ticket > ticket ? lastFilePick.fileId : null;
}

export function noteFilesReveal(): void {
  lastFilesReveal = latestTicket;
}

// The user's own Files collapse cancels an older reveal a restore would replay.
export function noteFilesCollapse(): void {
  lastFilesCollapse = latestTicket;
}

export function filesRevealedSince(ticket: number): boolean {
  return lastFilesReveal > ticket && lastFilesReveal >= lastFilesCollapse;
}

// A restore that ends after any user action since it began activates its
// saved tab in the background: the tab becomes the active file, but a diff,
// merge or configuration tab in front stays there. The restore marks the
// activation just before making it; the editor's active-file effect takes the
// mark once, for that file only, and any newer intent or workspace session
// voids it.
export function markBackgroundActivation(fileId: string): void {
  backgroundActivation = { ticket: latestTicket, fileId };
}

export function takeBackgroundActivation(activeFileId: string | undefined): boolean {
  const marked =
    backgroundActivation?.ticket === latestTicket && backgroundActivation.fileId === activeFileId;
  backgroundActivation = null;
  return marked;
}
