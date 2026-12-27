import { useRef } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { moveTwoButtonDialogFocus } from '../../utils/twoButtonDialog';

function Dialog() {
  const first = useRef<HTMLButtonElement>(null);
  const second = useRef<HTMLButtonElement>(null);
  return (
    <dialog
      open
      aria-label="Question"
      onKeyDown={(event) => moveTwoButtonDialogFocus(event, first.current, second.current)}
    >
      <button ref={first}>Keep</button>
      <button ref={second}>Discard</button>
    </dialog>
  );
}

describe('moveTwoButtonDialogFocus', () => {
  const setup = () => {
    render(<Dialog />);
    const keep = screen.getByRole('button', { name: 'Keep' });
    const discard = screen.getByRole('button', { name: 'Discard' });
    keep.focus();
    return { dialog: screen.getByRole('dialog'), keep, discard };
  };

  // fireEvent returns false when the handler called preventDefault. Without
  // it the browser would also run its own Tab traversal, and WKWebView's skips
  // buttons, so focus would leave the dialog's two actions.
  it.each(['Tab', 'ArrowRight', 'ArrowLeft', 'ArrowDown', 'ArrowUp'])(
    '%s hands focus to the other button and takes the key from the browser',
    (key) => {
      const { dialog, keep, discard } = setup();
      expect(fireEvent.keyDown(dialog, { key })).toBe(false);
      expect(discard).toHaveFocus();
      expect(fireEvent.keyDown(dialog, { key })).toBe(false);
      expect(keep).toHaveFocus();
    }
  );

  it('Shift+Tab moves too', () => {
    const { dialog, discard } = setup();
    expect(fireEvent.keyDown(dialog, { key: 'Tab', shiftKey: true })).toBe(false);
    expect(discard).toHaveFocus();
  });

  it.each([{ metaKey: true }, { ctrlKey: true }, { altKey: true }])(
    'leaves a chord (%o) to the platform',
    (modifier) => {
      const { dialog, keep } = setup();
      expect(fireEvent.keyDown(dialog, { key: 'ArrowLeft', ...modifier })).toBe(true);
      expect(keep).toHaveFocus();
    }
  );

  it('leaves other keys alone', () => {
    const { dialog, keep } = setup();
    expect(fireEvent.keyDown(dialog, { key: 'Enter' })).toBe(true);
    expect(keep).toHaveFocus();
  });
});
