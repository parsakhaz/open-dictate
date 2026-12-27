import type { FromHook, ToHook } from './keyhook-worker';
import { canonicalKeyCode } from './keymap';
import { isGenerated } from './generated-input';

type HookListener = (event: { keycode?: number; shiftKey?: boolean; x?: number; y?: number }) => void;
/** Each modifier's key on the other side: Shift, Ctrl, Alt and Win. */
const TWIN = new Map([[0xa0, 0xa1], [0xa2, 0xa3], [0xa4, 0xa5], [0x5b, 0x5c]].flatMap(([l, r]) => [[l, r], [r, l]] as [number, number][]));

export interface PortableHookSource {
  on(name: string, listener: HookListener): unknown;
  removeListener(name: string, listener: HookListener): unknown;
  start(): void;
  stop(): void;
}

/** libuiohook observes keys; it cannot swallow them. The history picker therefore uses a focused window. */
export class PortableKeyHook {
  private started = false;
  private capture = false;
  private readonly held = new Set<number>();
  private readonly listeners: [string, HookListener][] = [];

  constructor(private readonly source: PortableHookSource, private readonly emit: (event: FromHook) => void) {}

  start(): void {
    if (this.started) return;
    this.started = true;
    for (const [name, pressed] of [['keydown', true], ['keyup', false]] as const) {
      const listener = (event: { keycode?: number; shiftKey?: boolean }) => {
        const vk = canonicalKeyCode(event.keycode ?? 0);
        if (vk === null || isGenerated(vk, pressed)) return;
        // On macOS libuiohook reports a modifier let go while its twin is held (typing "AB" with both Shifts) as a second press.
        const down = pressed && !(this.held.has(vk) && this.held.has(TWIN.get(vk) ?? 0));
        if (down) this.held.add(vk);
        else this.held.delete(vk);
        this.emit({ type: 'key', vk, down, t: performance.now(), swallowed: false, shift: !!event.shiftKey });
      };
      this.source.on(name, listener);
      this.listeners.push([name, listener]);
    }
    const click = (event: { x?: number; y?: number }) => {
      if (this.capture) this.emit({ type: 'click', x: event.x ?? 0, y: event.y ?? 0 });
    };
    this.source.on('mousedown', click);
    this.listeners.push(['mousedown', click]);
    try {
      this.source.start();
      this.emit({ type: 'ready', tid: 0 });
    } catch (err) {
      this.stop();
      throw err;
    }
  }

  send(message: ToHook): void {
    if (message.type === 'capture') this.capture = message.on;
  }

  stop(): void {
    if (!this.started) return;
    this.started = false;
    this.capture = false;
    this.held.clear();
    for (const [name, listener] of this.listeners.splice(0)) this.source.removeListener(name, listener);
    this.source.stop();
  }
}
