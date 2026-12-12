import type { OutputEntry } from '../types/runOutput';
import { parseFileReferences, type FileReference } from './parseFileReferences';

export interface LoopbackEndpoint {
  url: string;
  port: string;
}

const LOOPBACK_URL_RE =
  /https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):(\d{2,5})(?:\/[^\s"'<>)]*)?/i;

/**
 * Scan trailing run output entries for a loopback HTTP(S) endpoint so running
 * dev servers surface a clickable `listening :PORT` link without any backend
 * instrumentation.
 */
export function detectLoopbackUrl(
  entries: OutputEntry[] | undefined,
  scanLimit = 80
): LoopbackEndpoint | null {
  if (!entries || entries.length === 0) return null;
  const start = Math.max(0, entries.length - scanLimit);
  for (let i = entries.length - 1; i >= start; i--) {
    const match = entries[i].text.match(LOOPBACK_URL_RE);
    if (match) {
      return { url: match[0], port: match[1] };
    }
  }
  return null;
}

/**
 * Extract the most recent clickable file:line reference from a failed run's
 * trailing output, preferring stderr lines over stdout.
 */
export function latestFailureReference(
  entries: OutputEntry[] | undefined,
  scanLimit = 80
): FileReference | null {
  if (!entries || entries.length === 0) return null;
  const start = Math.max(0, entries.length - scanLimit);

  // First pass: prefer stderr lines (most recent first).
  for (let i = entries.length - 1; i >= start; i--) {
    if (entries[i].stream !== 'stderr') continue;
    const refs = parseFileReferences(entries[i].text);
    if (refs.length > 0) return refs[0];
  }

  // Fallback: stdout lines (e.g. `go test` prints FAIL file:line on stdout).
  for (let i = entries.length - 1; i >= start; i--) {
    if (entries[i].stream === 'stderr') continue;
    const refs = parseFileReferences(entries[i].text);
    if (refs.length > 0) return refs[0];
  }

  return null;
}
