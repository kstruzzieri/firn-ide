import type { KeyboardEvent as ReactKeyboardEvent } from 'react';

// Arrow keys, Home and End within a tab list.
export function moveTabFocus(event: ReactKeyboardEvent<HTMLDivElement>) {
  const target = event.target as HTMLElement;
  if (target.getAttribute('role') !== 'tab') return;

  const tabs = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]'));
  const index = tabs.indexOf(target);
  let next: number | null = null;

  switch (event.key) {
    case 'ArrowRight':
      next = index < tabs.length - 1 ? index + 1 : 0;
      break;
    case 'ArrowLeft':
      next = index > 0 ? index - 1 : tabs.length - 1;
      break;
    case 'Home':
      next = 0;
      break;
    case 'End':
      next = tabs.length - 1;
      break;
  }

  if (next !== null) {
    event.preventDefault();
    tabs[next]?.focus();
  }
}

function isTabStop(element: HTMLElement) {
  if (element.tabIndex < 0 || element.matches(':disabled')) return false;
  if (element.closest('[hidden], [inert]')) return false;
  if (window.getComputedStyle(element).visibility === 'hidden') return false;
  // Unlike visibility, display: none on an ancestor does not show in the
  // element's own computed style.
  for (let node: Element | null = element; node; node = node.parentElement) {
    if (window.getComputedStyle(node).display === 'none') return false;
  }
  return true;
}

// Moves focus where Tab, or Shift+Tab, would from origin. Cancel the key's own
// action, or the browser moves focus once more.
export function focusRelativeTabStop(origin: HTMLElement, reverse: boolean) {
  const elements = Array.from(
    document.querySelectorAll<HTMLElement>('a[href], button, input, select, textarea, [tabindex]')
  );
  if (reverse) elements.reverse();
  const relation = reverse ? Node.DOCUMENT_POSITION_PRECEDING : Node.DOCUMENT_POSITION_FOLLOWING;
  const target =
    elements.find(
      (element) => (origin.compareDocumentPosition(element) & relation) !== 0 && isTabStop(element)
    ) ?? elements.find(isTabStop);
  target?.focus();
}
