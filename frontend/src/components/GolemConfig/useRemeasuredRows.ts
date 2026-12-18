import { useLayoutEffect, useRef } from 'react';

/**
 * [#748] A ref for a `.table` whose rows WebKit measures again each time the
 * component calling this hook renders. An editor inside the table that renders
 * by itself does not count: it spans the table and widens no column.
 *
 * A subgrid row always spans the whole table, so when one row's text widens a
 * shared column (Editing, Modified, Key staged), the other rows' own width
 * stays the same and WebKit keeps the heights it had, although their text now
 * wraps differently. Rows then overlap, or leave a gap. A change to the
 * table's own template makes it measure them all. The template is the first
 * row's default size plus a line name nothing refers to; the name is new each
 * time because two renders can share one layout, and a value that went there
 * and back would be no change.
 *
 * Resizing renders nothing: `grid-auto-rows` in the stylesheet makes WebKit
 * measure the rows then, though an open row can trail one resize behind (#763).
 */
export function useRemeasuredRows() {
  const table = useRef<HTMLDivElement>(null);
  const render = useRef(0);
  useLayoutEffect(() => {
    render.current += 1;
    if (table.current) {
      table.current.style.gridTemplateRows = `[render-${render.current}] max-content`;
    }
  });
  return table;
}
