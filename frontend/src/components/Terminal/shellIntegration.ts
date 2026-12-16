// OSC 133 shell-integration: parse semantic-prompt sequences and render gutter
// markers (red = failed, neutral = success) plus separators between command
// blocks. Parsing lives entirely in xterm; this only consumes 133 events.

export interface ShellIntegrationColors {
  fail: string;
  ok: string;
  separator: string;
}

// The commands of a terminal and how they ended, for a copy of it in another
// window (#606): decorations are not output, so a copy of the screen has none.
export interface SavedMarks {
  commandRunning: boolean;
  decoratedCount: number;
  // line counts from the cursor's, which is the same in a shorter copy.
  blocks: Array<{
    line: number;
    current: boolean;
    executed: boolean;
    result?: { failed: boolean; separator: boolean };
  }>;
}

export interface ShellIntegration {
  save(): SavedMarks;
  // Puts marks into a terminal that shows the normal screen they came from.
  restore(saved: SavedMarks): void;
  dispose(): void;
}

interface Disposable {
  dispose(): void;
}

interface Marker extends Disposable {
  readonly line: number;
  dispose(): void;
  // Fired when xterm disposes the marker (e.g. its line scrolls out of the
  // scrollback buffer). Optional: absent on minimal/test doubles.
  onDispose?(listener: () => void): void;
}

interface Decoration extends Disposable {
  onRender(cb: (el: HTMLElement) => void): void;
}

// Structural subset of xterm's Terminal we depend on — lets tests pass a fake
// and the real Terminal satisfy the same shape.
export interface IntegrationTerminal {
  cols: number;
  parser: {
    registerOscHandler(ident: number, cb: (data: string) => boolean): Disposable;
  };
  readonly buffer: { readonly normal: { readonly baseY: number; readonly cursorY: number } };
  registerMarker(lineFromCursor?: number): Marker | undefined;
  registerDecoration(opts: { marker: Marker; x?: number; width?: number }): Decoration | undefined;
}

interface PromptBlock {
  marker: Marker;
  executed: boolean;
  decorated: boolean;
  // What decorated it, set with decorated.
  result?: { failed: boolean; separator: boolean };
  decorations: Decoration[];
}

// onCommandFinished runs once per command that finished (C, then D), whether
// or not its block could be decorated (#602).
export function createShellIntegration(
  term: IntegrationTerminal,
  colors: ShellIntegrationColors,
  onCommandFinished?: () => void
): ShellIntegration {
  let current: PromptBlock | null = null;
  // Tracked apart from the blocks, so a failed marker cannot hide a command.
  let commandRunning = false;
  let decoratedCount = 0;
  // Live command blocks. Pruned as xterm disposes their markers (lines scrolling
  // out of scrollback), so this stays bounded over a long-lived terminal.
  const blocks = new Set<PromptBlock>();

  // Fail open: xterm.open() may not initialize the parser in headless/jsdom
  // environments (term.parser is undefined). Without the OSC parser there is
  // nothing to integrate, so degrade to a no-op rather than crash the mount.
  const parser = term.parser as IntegrationTerminal['parser'] | undefined;
  if (!parser || typeof parser.registerOscHandler !== 'function') {
    return {
      save: () => ({ commandRunning: false, decoratedCount: 0, blocks: [] }),
      restore() {},
      dispose() {},
    };
  }

  let warned = false;

  const handler = parser.registerOscHandler(133, (data: string): boolean => {
    // An exception escaping an OSC handler kills xterm's write loop: the
    // terminal permanently stops rendering output (it looks wedged, while the
    // shell stays alive). Decorations are cosmetic — contain any failure here.
    const kind = data.split(';', 1)[0];
    if (kind === 'C') commandRunning = true;
    try {
      handle(data);
    } catch (err) {
      if (!warned) {
        warned = true;
        console.warn('Shell integration marker failed; continuing without decorations.', err);
      }
    }
    if (kind === 'D' && commandRunning) {
      commandRunning = false;
      try {
        onCommandFinished?.();
      } catch (err) {
        console.warn('Shell integration command-finished callback failed.', err);
      }
    }
    return true; // handled — xterm will not print the sequence
  });

  function handle(data: string): void {
    const parts = data.split(';');
    switch (parts[0]) {
      case 'A': {
        // Drop a stale marker from a prompt that ran no command (empty enters).
        if (current && !current.executed && !current.decorated) {
          discard(current);
        }
        current = addBlock(0);
        break;
      }
      case 'C':
        if (current) current.executed = true;
        break;
      case 'D':
        if (current && current.executed && !current.decorated) {
          const exit = Number.parseInt(parts[1] ?? '0', 10);
          const failed = !Number.isNaN(exit) && exit !== 0;
          // Mark before decorating: if decorate() throws mid-way, a duplicate
          // 'D' must not stack a second set of decorations on the same block.
          current.decorated = true;
          current.result = { failed, separator: decoratedCount > 0 };
          decoratedCount += 1;
          decorate(current, current.result);
        }
        break;
    }
  }

  function addBlock(lineFromCursor: number): PromptBlock | null {
    const marker = term.registerMarker(lineFromCursor);
    if (!marker) return null;
    const block: PromptBlock = { marker, executed: false, decorated: false, decorations: [] };
    blocks.add(block);
    // When xterm disposes the marker, drop our reference so blocks stays bounded.
    marker.onDispose?.(() => blocks.delete(block));
    return block;
  }

  function cursorLine(): number {
    const { baseY, cursorY } = term.buffer.normal;
    return baseY + cursorY;
  }

  function discard(block: PromptBlock): void {
    for (const d of block.decorations) d.dispose();
    block.marker.dispose();
    blocks.delete(block);
  }

  function decorate(
    block: PromptBlock,
    { failed, separator }: { failed: boolean; separator: boolean }
  ): void {
    const bar = term.registerDecoration({ marker: block.marker, x: 0, width: 1 });
    if (bar) {
      bar.onRender((el) => {
        el.style.backgroundColor = failed ? colors.fail : colors.ok;
        el.style.width = '3px';
        // x:0 anchors the bar on column 0, over the first character. Shift it
        // into the terminal's 8px left padding (Terminal.module.css). transform,
        // not left: xterm resets `left` on resize but never touches transform.
        el.style.transform = 'translateX(-6px)';
      });
      block.decorations.push(bar);
    }
    if (separator) {
      // ponytail: separator width is fixed at the column count when drawn; it
      // does not re-flow if the terminal is later resized wider. Fine for a hairline.
      const sep = term.registerDecoration({ marker: block.marker, x: 0, width: term.cols });
      if (sep) {
        sep.onRender((el) => {
          el.style.borderTop = `1px solid ${colors.separator}`;
          el.style.pointerEvents = 'none';
        });
        block.decorations.push(sep);
      }
    }
  }

  return {
    save(): SavedMarks {
      const cursor = cursorLine();
      return {
        commandRunning,
        decoratedCount,
        blocks: [...blocks].map((block) => ({
          line: block.marker.line - cursor,
          current: block === current,
          executed: block.executed,
          result: block.result,
        })),
      };
    },
    restore(saved: SavedMarks): void {
      commandRunning = saved.commandRunning;
      decoratedCount = saved.decoratedCount;
      const cursor = cursorLine();
      for (const { line, current: isCurrent, executed, result } of saved.blocks) {
        // Above the history the copy has.
        if (cursor + line < 0) continue;
        const block = addBlock(line);
        if (!block) continue;
        block.executed = executed;
        if (isCurrent) current = block;
        if (!result) continue;
        block.decorated = true;
        block.result = result;
        decorate(block, result);
      }
    },
    dispose(): void {
      handler.dispose();
      for (const block of blocks) {
        for (const d of block.decorations) d.dispose();
        block.marker.dispose();
      }
      blocks.clear();
      current = null;
    },
  };
}
