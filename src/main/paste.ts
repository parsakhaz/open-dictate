// Delivering text into the focused app: paste through the clipboard and put the person's clipboard back, or type
// it when the clipboard cannot be used safely. No Electron or Win32 imports: the ports are injected, so the
// rules are unit-tested and output.ts only wires the real clipboard and SendInput.
import type { OutputMode } from '../core/types';
import type { DeliverOptions, Delivery, OutputSink } from './pipeline';

/** How long the target app gets to read the clipboard before the old contents go back. */
export const RESTORE_MS = 350;
/** How long an app that has not said what is focused gets to say it, once the paste is sent. */
const CARET_MS = 1000;

export interface ClipboardPort {
  version(): number | undefined;
  /** Everything on the clipboard, read out in full; rejects if it cannot be read. */
  snapshot(): Promise<unknown>;
  restore(snapshot: unknown): Promise<void>;
  /**
   * Puts text on the clipboard, never synced to the cloud clipboard. `transient` text is only there for a paste
   * and the old clipboard goes back right after, so it is also kept out of Win+V history and clipboard monitors.
   */
  writeText(text: string, transient: boolean): Promise<void>;
  readText(): Promise<string>;
}

export interface InputPort {
  /** Sends Ctrl+V; returns how many of its 4 key events Windows accepted. */
  sendCtrlV(): number;
  /** Types the text as Unicode key events; false if Windows blocked them. */
  typeText(text: string): boolean;
  /** Presses Enter; false if Windows blocked it. */
  sendEnter(): boolean;
}

export interface TargetPort {
  foreground(): number;
  /** True for the desktop, the taskbar and dictate's own windows: nothing to paste into. */
  noTextField(hwnd: number): boolean;
  /**
   * True when the focused control shows a text caret (a text field that will take the paste), or the app is one
   * whose fields never show a Win32 caret, so its absence proves nothing. undefined: the app has not said yet.
   */
  hasCaret(hwnd: number): boolean | undefined;
}

export interface PasteDeps {
  clipboard: ClipboardPort;
  input: InputPort;
  target: TargetPort;
  /** True while the person still holds a modifier: Ctrl+V would become Ctrl+Shift+V. */
  modifiersDown: () => boolean;
  log: (level: 'info' | 'warn' | 'error', msg: string) => void;
  sleep?: (ms: number) => Promise<void>;
}

export class PasteSink implements OutputSink {
  /** Deliveries run one at a time so two quick dictations never interleave their clipboard swaps. */
  private queue: Promise<unknown> = Promise.resolve();
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly deps: PasteDeps) {
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  deliver(text: string, mode: OutputMode, opts: DeliverOptions = {}): Promise<Delivery> {
    if (!text.trim()) return Promise.resolve({ pasted: false, copied: false });
    // A previous delivery may still be waiting to restore the clipboard.
    const fg = mode === 'clipboard' ? undefined : this.deps.target.foreground();
    const run = this.queue.then(() => this.run(text, mode, !!opts.enter, fg));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async copy(text: string, transient = false): Promise<boolean> {
    try {
      await this.deps.clipboard.writeText(text, transient);
      return true;
    } catch (err) {
      this.deps.log('warn', `clipboard write failed: ${(err as Error).message}`);
      return false;
    }
  }

  private type(text: string, why: string, enter: boolean): Delivery {
    const typed = this.deps.input.typeText(enter ? `${text}\n` : text);
    return { pasted: typed, copied: false, confirmed: typed, reason: typed ? `typed (${why})` : `${why}, and typing was blocked`, ...(enter ? { entered: typed } : {}) };
  }

  private async run(text: string, mode: OutputMode, enter: boolean, fg: number | undefined): Promise<Delivery> {
    if (fg === undefined) {
      const copied = await this.copy(text);
      return { pasted: false, copied, reason: copied ? undefined : 'clipboard busy' };
    }
    const before = this.deps.clipboard.version();
    const canSend = () => !this.deps.modifiersDown() && this.deps.target.foreground() === fg;
    for (let i = 0; i < 40 && this.deps.modifiersDown(); i++) await this.sleep(25);
    const moved = this.deps.target.foreground() !== fg;
    if (moved && mode === 'paste') return { pasted: false, copied: false, reason: 'focus changed' };
    const blocked = moved || this.deps.modifiersDown();
    if (blocked || this.deps.target.noTextField(fg)) {
      if (mode === 'paste' && this.deps.clipboard.version() !== before) return { pasted: false, copied: false, reason: 'clipboard changed' };
      const copied = await this.copy(text);
      return { pasted: false, copied, reason: blocked ? 'focus or modifiers changed' : 'no text field in focus' };
    }
    let confirmed = this.deps.target.hasCaret(fg);
    let saved: unknown;
    if (mode === 'paste') {
      try {
        saved = await this.deps.clipboard.snapshot();
        if (this.deps.clipboard.version() !== before) throw new Error('clipboard changed during snapshot');
      } catch (err) {
        // The clipboard cannot be saved, so it must not be overwritten.
        this.deps.log('warn', `clipboard read failed (${(err as Error).message})`);
        return canSend() ? this.type(text, 'clipboard unreadable', enter) : { pasted: false, copied: false };
      }
    }
    const copied = await this.copy(text, mode === 'paste');
    if (!canSend()) return { pasted: false, copied, reason: 'focus or modifiers changed' };
    if (!copied) return this.type(text, 'clipboard busy', enter);
    const written = this.deps.clipboard.version();
    const sent = this.deps.input.sendCtrlV();
    if (sent !== 4) {
      // Blocked (an elevated window, the secure desktop): the text stays on the clipboard.
      return { pasted: false, copied: true, reason: `SendInput inserted ${sent} of 4 events` };
    }
    const until = performance.now() + CARET_MS;
    while (confirmed === undefined && performance.now() < until) {
      await this.sleep(25);
      confirmed = this.deps.target.hasCaret(fg);
    }
    if (!confirmed) {
      // Ctrl+V went to a control that shows no caret, so it may have landed nowhere (a web page's body, a
      // list). Keep the text on the clipboard rather than restoring over it.
      return { pasted: true, copied: true, confirmed: false, reason: 'no caret: kept on the clipboard' };
    }
    if (mode === 'paste') {
      await this.sleep(RESTORE_MS);
      try {
        // A new copy can have the same text and different formatting.
        if ((await this.deps.clipboard.readText()) === text && this.deps.clipboard.version() === written) await this.deps.clipboard.restore(saved);
      } catch (err) {
        this.deps.log('warn', `clipboard restore failed: ${(err as Error).message}`);
      }
    }
    if (!enter) return { pasted: true, copied: mode === 'both', confirmed: true };
    // Enter only once the app has had time to take the paste, or it could send half a message.
    if (mode !== 'paste') await this.sleep(RESTORE_MS);
    return { pasted: true, copied: mode === 'both', confirmed: true, entered: canSend() && this.deps.input.sendEnter() };
  }
}
