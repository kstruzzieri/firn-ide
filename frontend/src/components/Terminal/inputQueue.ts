// What a terminal was given to send: text, or bytes as base64, the way Wails
// carries them.
export type TerminalInput = { text: string } | { bytes: string };

// How long a terminal that is moving waits for a call the backend has yet to
// answer (#606). A write can be waiting inside the PTY. Its outcome is unknown.
const LAST_CALL_WAIT = 1000;

/**
 * Sends a terminal's input to the backend one call at a time. Wails runs every
 * call in its own goroutine, so two made together can reach the shell in either
 * order, and a program that sends several queries at once tells the replies
 * apart by their order.
 */
export class InputQueue {
  private waiting: TerminalInput[] = [];
  private sending: Promise<void> | null = null;
  private releasing = false;

  /** A queue that is not open keeps its input until release. */
  constructor(
    private readonly send: (input: TerminalInput) => Promise<void>,
    private open: boolean
  ) {}

  add(input: TerminalInput) {
    this.waiting.push(input);
    this.pump();
  }

  get isOpen() {
    return this.open;
  }

  /** Without a confirmed prefix, even a queued Enter could run a partial command. */
  release(before: TerminalInput[] | null) {
    this.waiting = before === null ? [] : before.concat(this.waiting);
    this.releasing = this.waiting.length > 0;
    this.open = true;
    this.pump();
  }

  /** A write failed while draining the two windows' combined queues. */
  discardHandover(): boolean {
    if (!this.releasing) return false;
    this.waiting = [];
    return true;
  }

  /** Stops sending. A timed-out write must not be followed by a queued suffix. */
  async stop(): Promise<TerminalInput[] | null> {
    this.open = false;
    await Promise.race([
      this.sending,
      new Promise((resolve) => setTimeout(resolve, LAST_CALL_WAIT)),
    ]);
    const rest = this.waiting.splice(0);
    return this.sending ? null : rest;
  }

  private pump() {
    if (this.sending || !this.open || this.waiting.length === 0) return;
    this.sending = this.sendWaiting().finally(() => {
      this.sending = null;
      // Input may have arrived after the loop ended but before this callback.
      this.pump();
    });
  }

  private async sendWaiting() {
    while (this.open && this.waiting.length > 0) await this.send(this.waiting.shift()!);
    this.releasing = false;
  }
}
