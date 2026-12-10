import { render, screen, fireEvent, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AppearanceMenu } from '../../components/StatusBar/AppearanceMenu';
import { useIDEStore } from '../../stores/ideStore';
import { __resetGolemStore, useGolemStore } from '../../stores/golemStore';
import { SYNTAX_THEMES } from '../../components/Editor/codemirror/palettes';

const trigger = () => screen.getByRole('button', { name: /^Appearance/ });
const list = (name: string) => screen.getByRole('listbox', { name });

describe('AppearanceMenu', () => {
  beforeEach(() => {
    localStorage.clear();
    __resetGolemStore();
    useIDEStore.getState().setEditorSyntaxTheme('abyssal');
  });

  it('names the menu and the editor theme it shows, collapsed by default', () => {
    render(<AppearanceMenu />);
    // The visible theme name is part of the accessible name (WCAG 2.5.3).
    expect(trigger()).toHaveAccessibleName('Appearance, Abyssal Current');
    expect(trigger()).toHaveAttribute('aria-expanded', 'false');
    expect(trigger()).toHaveTextContent('Abyssal Current');
    expect(trigger()).toHaveAttribute('title', 'Abyssal Current · Golem chat: Quiet');
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('opens two labelled lists: every editor theme, and the Golem chat colours', () => {
    render(<AppearanceMenu />);
    fireEvent.click(trigger());

    expect(screen.getByRole('dialog', { name: 'Appearance' })).toBeInTheDocument();
    const themes = within(list('Editor theme')).getAllByRole('option');
    expect(themes).toHaveLength(SYNTAX_THEMES.length);
    expect(within(list('Editor theme')).getByRole('option', { selected: true })).toHaveTextContent(
      'Abyssal Current'
    );

    const chat = within(list('Golem chat')).getAllByRole('option');
    expect(chat.map((option) => option.getAttribute('aria-label'))).toEqual([
      'Quiet, default',
      'Ink, darker',
    ]);
    expect(within(list('Golem chat')).getByRole('option', { selected: true })).toHaveAccessibleName(
      'Quiet, default'
    );
  });

  it('selecting an editor theme updates the store and closes the menu', () => {
    render(<AppearanceMenu />);
    fireEvent.click(trigger());
    fireEvent.click(screen.getByText('Tropic Coral Reef'));
    expect(useIDEStore.getState().editorSyntaxTheme).toBe('reef');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('choosing Ink applies it at once and saves it for the whole app', () => {
    render(<AppearanceMenu />);
    fireEvent.click(trigger());
    fireEvent.click(within(list('Golem chat')).getByRole('option', { name: 'Ink, darker' }));

    expect(useGolemStore.getState().chatSurface).toBe('ink');
    expect(localStorage.getItem('firn.golemChatSurface')).toBe('ink');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(trigger()).toHaveFocus();
    expect(trigger()).toHaveAttribute('title', 'Abyssal Current · Golem chat: Ink');
    // The editor theme is a separate choice and stays as it was.
    expect(useIDEStore.getState().editorSyntaxTheme).toBe('abyssal');
  });

  it('opens on the chosen editor theme and restores focus to the button on Escape', () => {
    render(<AppearanceMenu />);
    fireEvent.click(trigger());

    const selected = within(list('Editor theme')).getByRole('option', { selected: true });
    expect(selected).toHaveFocus();

    fireEvent.keyDown(selected, { key: 'Escape' });

    expect(screen.queryByRole('dialog')).toBeNull();
    expect(trigger()).toHaveFocus();
  });

  it('restores focus to the button after a keyboard choice', () => {
    render(<AppearanceMenu />);
    fireEvent.click(trigger());

    const reef = screen.getByText('Tropic Coral Reef');
    reef.focus();
    fireEvent.keyDown(reef, { key: 'Enter' });

    expect(useIDEStore.getState().editorSyntaxTheme).toBe('reef');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(trigger()).toHaveFocus();
  });

  it('moves within a list by arrow keys and between the lists by Tab', async () => {
    const user = userEvent.setup();
    render(<AppearanceMenu />);
    await user.click(trigger());

    // Each list keeps its chosen option as its one tab stop.
    await user.tab();
    const quiet = within(list('Golem chat')).getByRole('option', { name: 'Quiet, default' });
    expect(quiet).toHaveFocus();

    // Arrows stay inside the Golem chat list and wrap at its ends.
    await user.keyboard('{ArrowDown}');
    const ink = within(list('Golem chat')).getByRole('option', { name: 'Ink, darker' });
    expect(ink).toHaveFocus();
    await user.keyboard('{ArrowDown}');
    expect(quiet).toHaveFocus();
    await user.keyboard('{ArrowUp}');
    expect(ink).toHaveFocus();

    // Back a list, from wherever the arrows left focus, to its chosen option.
    await user.tab({ shift: true });
    expect(within(list('Editor theme')).getByRole('option', { selected: true })).toHaveFocus();
    await user.keyboard('{ArrowDown}');
    await user.tab({ shift: true });
    expect(trigger()).toHaveFocus();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    // Escape still closes it from the button.
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(trigger()).toHaveFocus();
    // Down reopens it on the chosen editor theme; Tab moves to the Golem chat.
    await user.keyboard('{ArrowDown}');
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(within(list('Editor theme')).getByRole('option', { selected: true })).toHaveFocus();
    await user.tab();
    await user.keyboard('{ArrowDown}');
    await user.keyboard(' ');
    expect(useGolemStore.getState().chatSurface).toBe('ink');
    expect(useIDEStore.getState().editorSyntaxTheme).toBe('abyssal');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('closes the menu when keyboard focus leaves it', async () => {
    const user = userEvent.setup();
    render(
      <>
        <AppearanceMenu />
        <button type="button">After menu</button>
      </>
    );
    await user.click(trigger());
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    // From the editor theme, past the Golem chat list, out of the menu.
    await user.tab();
    await user.tab();

    expect(screen.getByRole('button', { name: 'After menu' })).toHaveFocus();
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
