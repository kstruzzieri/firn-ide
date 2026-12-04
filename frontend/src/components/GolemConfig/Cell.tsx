/**
 * One cell of a table row. The header row carries the column names for
 * assistive technology at every width (it is visually hidden, never removed,
 * below 600 container px), so the optional `label` here is an aria-hidden
 * visual echo (`TYPE`, `API KEY`, `THINK`) shown only in the record form.
 */

import type { FocusEventHandler, ReactNode } from 'react';
import styles from './GolemConfig.module.css';

export function Cell({
  label,
  className,
  children,
  onFocus,
  onBlur,
}: {
  label?: string;
  className?: string;
  children: ReactNode;
  onFocus?: FocusEventHandler;
  onBlur?: FocusEventHandler;
}) {
  return (
    <span
      role="cell"
      className={`${styles.cell} ${className ?? ''}`}
      onFocus={onFocus}
      onBlur={onBlur}
    >
      {label !== undefined && (
        <b className={styles.recordLabel} aria-hidden="true">
          {label}
        </b>
      )}
      {children}
    </span>
  );
}

/** A table column: its header text, and whether only assistive technology reads it. */
export interface Column {
  label: string;
  srOnly?: boolean;
}

/**
 * [#318] A table's header row, drawn from the same column list whose length
 * every spanning cell in that table names as its `aria-colspan`: adding or
 * removing a column moves the accessible span with it. The table's CSS grid
 * template is still a separate count.
 */
export function HeadRow({ columns }: { columns: readonly Column[] }) {
  return (
    <div className={styles.headRow} role="row">
      {columns.map(({ label, srOnly }) => (
        <span key={label} role="columnheader">
          {srOnly ? <span className={styles.srOnly}>{label}</span> : label}
        </span>
      ))}
    </div>
  );
}

/**
 * `WAS <applied value>` — a mono sub-line beneath a changed cell (ruling 7).
 * One definition, because both cards trace their changes the same way.
 *
 * The value is a DIRECT text child of the `<small>`, so the cell above still
 * matches `getByText(<current value>)`: Testing Library reads only an
 * element's own text nodes. A space TEXT node, not a margin, separates the
 * label from the value, so assistive technology reads "was gpt-5-mini", not
 * "wasgpt-5-mini" (#356).
 */
export function Was({ value }: { value: string }) {
  return (
    <small className={styles.was}>
      <b>was</b> {value}
    </small>
  );
}

/**
 * The legend's glyph for a staged value — amber italic, "staged, not applied"
 * — on the routing rows and the Apply bar alike (#345). A removal keeps
 * `<del>` as its element (the strike is the removal glyph; RoutingCard.test
 * pins the tag); every other staged value is an `<em>`.
 */
export function Staged({ value, removed = false }: { value: string; removed?: boolean }) {
  return removed ? (
    <del className={styles.stagedValue}>{value}</del>
  ) : (
    <em className={styles.stagedValue}>{value}</em>
  );
}
