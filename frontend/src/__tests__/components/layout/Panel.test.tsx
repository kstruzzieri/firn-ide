import { readFileSync } from 'fs';
import { resolve } from 'path';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Panel, PanelAction, PanelHeader } from '../../../components/layout/Panel';

const componentsDir = resolve(__dirname, '../../../components');
const css = (path: string) => readFileSync(resolve(componentsDir, path), 'utf8');

/** The declaration block of `selector`, as written in the stylesheet. */
function rule(source: string, selector: string): string {
  const start = source.indexOf(`${selector} {`);
  if (start < 0) throw new Error(`no rule for ${selector}`);
  return source.slice(start, source.indexOf('}', start));
}

describe('PanelHeader (#652)', () => {
  it('draws the keyed bar with its title and actions', () => {
    render(
      <PanelHeader
        title="Source Control"
        icon={<svg data-testid="glyph" />}
        panelKey="git"
        actions={<PanelAction icon={<svg />} title="Refresh" />}
      />
    );
    const bar = screen.getByRole('banner');
    expect(bar).toHaveAttribute('data-key', 'git');
    expect(bar).toHaveTextContent('Source Control');
    expect(screen.getByTestId('glyph').parentElement).toHaveAttribute('aria-hidden', 'true');
    expect(screen.getByRole('button', { name: 'Refresh' })).toBeInTheDocument();
  });

  it('is not a drag handle or a focus stop: only center panels reorder', () => {
    render(<PanelHeader title="Explorer" icon={null} panelKey="files" />);
    const bar = screen.getByRole('banner');
    expect(bar.querySelector('[draggable="true"]')).toBeNull();
    expect(bar.querySelector('[tabindex]')).toBeNull();
  });
});

describe('Panel', () => {
  it('puts the toolbar between the bar and the content', () => {
    render(
      <Panel title="Explorer" icon={null} panelKey="files" toolbar={<button>Project</button>}>
        <p>tree</p>
      </Panel>
    );
    const bar = screen.getByRole('banner');
    const toolbar = screen.getByRole('button', { name: 'Project' }).parentElement!;
    expect(bar.nextElementSibling).toBe(toolbar);
    expect(toolbar.nextElementSibling).toHaveTextContent('tree');
  });
});

describe('PanelAction', () => {
  it('stays focusable and inert while disabled', async () => {
    const onClick = jest.fn();
    render(<PanelAction icon={<svg />} title="Refresh" onClick={onClick} disabled />);
    const button = screen.getByRole('button', { name: 'Refresh' });
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(button).not.toBeDisabled();
    await userEvent.click(button);
    expect(onClick).not.toHaveBeenCalled();
  });
});

describe('panel bar geometry', () => {
  // One height for every panel header, so no panel's state moves its content.
  it.each([
    ['layout/PanelCommandBar.module.css', '.bar'],
    ['Terminal/Terminal.module.css', '.tabBar'],
  ])('%s %s holds --panel-bar-height', (file, selector) => {
    expect(rule(css(file), selector)).toMatch(/\bheight: var\(--panel-bar-height\);/);
  });

  // At 280px the toggle leaves too little room for every count; wrapping keeps
  // the hidden count visible where clipping would drop it silently.
  it.each([
    ['layout/Panel.module.css', '.toolbar'],
    ['RunProfiles/RunProfiles.module.css', '.counts'],
  ])('%s %s wraps instead of clipping', (file, selector) => {
    const block = rule(css(file), selector);
    expect(block).toMatch(/flex-wrap: wrap;/);
    expect(block).not.toMatch(/overflow: hidden;/);
  });

  it('keeps a workspace-keyed name off the accent, which fails 4.5:1 on four accents', () => {
    const bar = css('layout/PanelCommandBar.module.css');
    expect(rule(bar, ".bar[data-key='workspace'] .name")).toMatch(
      /color: var\(--text-secondary\);/
    );
  });
});
