import { render, screen } from '@testing-library/react';
import { useRemeasuredRows } from '../../../components/GolemConfig/useRemeasuredRows';

function Table({ text }: { text: string }) {
  return (
    <div ref={useRemeasuredRows()} role="table">
      {text}
    </div>
  );
}

// jsdom lays nothing out. This pins what makes WebKit measure the rows again
// (#748): the table's row template differs after every render, also from the
// one two renders back, because two renders can share one layout.
it('gives the table a new row template on every render', () => {
  const seen = new Set<string>();
  const { rerender } = render(<Table text="Ready" />);
  for (const text of ['Editing', 'Modified', 'Ready', 'Ready']) {
    seen.add(screen.getByRole('table').style.gridTemplateRows);
    rerender(<Table text={text} />);
  }
  seen.add(screen.getByRole('table').style.gridTemplateRows);

  expect(seen.size).toBe(5);
  for (const template of seen) expect(template).toMatch(/^\[render-\d+\] max-content$/);
});
