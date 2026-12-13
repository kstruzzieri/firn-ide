/**
 * Everything a card cut short, in full, beside the card: fixed-position, placed
 * from the card's rect, and PORTALED to the body so no ancestor can clip it —
 * the git BranchSwitcher's pattern, the one the spec names for this. Both halves
 * are load-bearing: the grid is a bounded scroller, and `.root` is a query
 * container with `overflow: auto`, which WebKit before 18.2 treats as the
 * containing block for a fixed descendant (bug 284945). Firn's macOS floor still
 * ships Safari 17.6, so left inside that subtree the popup would be placed
 * against the workspace and clipped by it. Every token it reads is `:root`-scoped,
 * so the portal costs it nothing.
 *
 * Hoverable (WCAG 1.4.13): the owner keeps it open while the pointer is on it.
 * The strip's note line is the keyboard-reachable copy of the long text.
 */
import { useContext, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { CapabilityEvidence } from '../../types/golem';
import { changesAffectModelEvidence } from '../../types/golemConfig';
import { CapabilityContext } from './capabilityContext';
import { CapabilityDetails } from './CapabilityDetails';
import styles from './GolemConfig.module.css';

export interface CardInfo {
  name: string;
  provider?: string;
  type: string;
  facts: string;
  abilities: string;
  evidence: readonly CapabilityEvidence[];
  notes: { role: string; description: string }[];
  /** False where roles are not shown (#490's picker): the notes read unlabelled. */
  showRoles?: boolean;
  usedBy: string[];
}

export function ModelCardPopup({
  id,
  open,
  anchor,
  info,
  layoutKey,
  onEnter,
  onLeave,
}: {
  id: string;
  open: boolean;
  anchor: HTMLElement | null;
  info: CardInfo | null;
  layoutKey: string;
  onEnter: () => void;
  /** The pointer left the popup; `buttons` says whether a drag is still going. */
  onLeave: (event: React.MouseEvent) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const context = useContext(CapabilityContext);
  const [place, setPlace] = useState<{ left: number; top: number; maxHeight?: number }>({
    left: 16,
    top: 8,
  });
  // The parent reads the card at render and hands a fresh `info` object each
  // time; placement depends on its CONTENT (a rewritten note re-measures), not
  // its identity, or every band render would re-register the listeners.
  const infoKey = info === null ? '' : JSON.stringify(info);
  const contextKey =
    context === null
      ? ''
      : `${context.store ?? ''}:${changesAffectModelEvidence(context.changes, info?.provider, info?.name)}`;
  useLayoutEffect(() => {
    // Same condition the render bails on: no listeners around a measure that
    // could only ever return early.
    if (!open || anchor === null || infoKey === '') return;
    const measure = () => {
      const node = ref.current;
      if (node === null) return;
      const r = anchor.getBoundingClientRect();
      const w = node.offsetWidth;
      // Seven answers may fit on neither side. Scroll the larger side
      // rather than covering the card the user is about to click; if neither
      // side has usable room, clamp inside the viewport so it stays readable.
      const h = Math.max(
        node.offsetHeight,
        node.scrollHeight + node.offsetHeight - node.clientHeight
      );
      const below = window.innerHeight - 8 - r.bottom - 6;
      const above = r.top - 8 - 6;
      const viewportMax = Math.max(0, window.innerHeight - 16);
      if (Math.max(above, below) < 48) {
        const clampedHeight = Math.min(h, viewportMax);
        setPlace({
          left: Math.max(16, Math.min(r.left, window.innerWidth - w - 16)),
          top: Math.max(8, Math.min(r.bottom + 6, window.innerHeight - clampedHeight - 8)),
          maxHeight: viewportMax,
        });
        return;
      }
      const flip = h > below && above > below;
      const maxHeight = Math.max(0, flip ? above : below);
      const top = flip ? Math.max(8, r.top - Math.min(h, maxHeight) - 6) : r.bottom + 6;
      setPlace({
        left: Math.max(16, Math.min(r.left, window.innerWidth - w - 16)),
        top,
        maxHeight,
      });
    };
    measure();
    window.addEventListener('scroll', measure, true);
    window.addEventListener('resize', measure);
    // The island the workspace lives in resizes without a window resize (its
    // drag handle): watch the grid the anchor sits in. The guard is for hosts
    // with no ResizeObserver; Jest installs an inert mock, so the tests ride on
    // `layoutKey` and the two events instead of on the observer.
    const grid = anchor.parentElement; // HTMLElement | null under strict TS
    const observer =
      typeof ResizeObserver === 'undefined' || grid === null
        ? null
        : new ResizeObserver(() => measure());
    if (grid !== null) observer?.observe(grid);
    return () => {
      window.removeEventListener('scroll', measure, true);
      window.removeEventListener('resize', measure);
      observer?.disconnect();
    };
    // layoutKey: a neighbour leaving the grid, or a blocked card being
    // revealed, moves a surviving anchor with no scroll or resize event;
    // React compares these by identity, so the key re-runs placement then.
  }, [open, anchor, infoKey, contextKey, layoutKey]);
  if (!open || info === null) return null;
  return createPortal(
    <div
      ref={ref}
      className={styles.cardPop}
      role="tooltip"
      id={id}
      style={place}
      onMouseEnter={onEnter}
      onMouseLeave={onLeave}
    >
      <div className={styles.cardPopHead}>
        <span className={styles.cardPopName}>{info.name}</span>
      </div>
      <div className={styles.cardPopRow}>
        <span className={styles.cardPopKey}>type</span>
        <span className={styles.cardPopVal}>{info.type}</span>
      </div>
      {info.facts !== '' && (
        <div className={styles.cardPopRow}>
          <span className={styles.cardPopKey}>size</span>
          <span className={styles.cardPopVal}>{info.facts}</span>
        </div>
      )}
      <div className={styles.cardPopRow}>
        <span className={styles.cardPopKey}>can do</span>
        <span className={styles.cardPopVal}>{info.abilities}</span>
      </div>
      <div className={styles.cardPopDetails}>
        <span className={styles.cardPopKey}>Details</span>
        <CapabilityDetails
          evidence={info.evidence}
          provider={info.provider}
          modelName={info.name}
        />
      </div>
      {info.notes.length > 0 && (
        <div className={styles.cardPopRow}>
          <span className={styles.cardPopKey}>{info.notes.length > 1 ? 'notes' : 'note'}</span>
          <span className={`${styles.cardPopVal} ${styles.cardPopProse}`}>
            {info.notes.map((note) => (
              <p key={note.role}>
                {info.notes.length > 1 && info.showRoles !== false && (
                  <span className={styles.cardPopRole}>{note.role}</span>
                )}
                {note.description}
              </p>
            ))}
          </span>
        </div>
      )}
      <div className={styles.cardPopRow}>
        <span className={styles.cardPopKey}>used by</span>
        <span className={styles.cardPopVal}>
          {info.usedBy.length > 0 ? info.usedBy.join(', ') : '—'}
        </span>
      </div>
    </div>,
    document.body
  );
}
