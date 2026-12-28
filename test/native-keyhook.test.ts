import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { expectGenerated, silenceGeneratedInput } from '../src/native/generated-input';
import type { FromHook } from '../src/native/keyhook-worker';
import { PortableKeyHook } from '../src/native/portable-keyhook';

class NativeSource extends EventEmitter {
  starts = 0;
  stops = 0;
  start() { this.starts++; }
  stop() { this.stops++; }
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('portable keyboard hook', () => {
  it('does not feed its own injected paste back into the dictation hotkeys', () => {
    const now = vi.spyOn(performance, 'now').mockReturnValue(1000);
    const source = new NativeSource();
    const events: FromHook[] = [];
    const hook = new PortableKeyHook(source, (event) => events.push(event));
    hook.start();
    silenceGeneratedInput();
    source.emit('keydown', { keycode: 3675 });
    source.emit('keyup', { keycode: 3675 });
    expect(events).toEqual([{ type: 'ready', tid: 0 }]);
    now.mockReturnValue(1200);
    source.emit('keydown', { keycode: 3613, shiftKey: true });
    expect(events.at(-1)).toEqual({ type: 'key', vk: 0xa3, down: true, t: 1200, swallowed: false, shift: true });
    hook.stop();
    source.emit('keydown', { keycode: 3613 });
    expect(events).toHaveLength(2);
    expect(source.starts).toBe(1);
    expect(source.stops).toBe(1);
  });

  /** libuiohook's scan codes. */
  const SCAN = { cmd: 3675, v: 47, a: 30, rightOption: 3640, leftShift: 42, rightShift: 54 };
  function hooked() {
    const now = vi.spyOn(performance, 'now').mockReturnValue(5000);
    const source = new NativeSource();
    const keys: string[] = [];
    const hook = new PortableKeyHook(source, (e) => e.type === 'key' && keys.push(`${e.vk.toString(16)} ${e.down ? 'down' : 'up'}`));
    hook.start();
    return { hook, now, keys, down: (keycode: number) => source.emit('keydown', { keycode }), up: (keycode: number) => source.emit('keyup', { keycode }) };
  }

  it("ignores exactly the keys Dictate posted for its Mac paste, and none of the person's", () => {
    const h = hooked();
    h.down(SCAN.a);
    for (const [vk, down] of [[0x5b, true], [0x56, true], [0x56, false], [0x5b, false]] as const) expectGenerated(vk, down);
    h.down(SCAN.cmd);
    h.down(SCAN.v);
    h.up(SCAN.a); // let go mid-paste: lost, it would count as held and block the dictation key
    h.down(SCAN.rightOption); // the next dictation starts mid-paste
    h.up(SCAN.v);
    h.up(SCAN.cmd);
    expect(h.keys).toEqual(['41 down', '41 up', 'a5 down']);
    // Used up: the person's own Cmd+V right after the paste is theirs.
    h.down(SCAN.cmd);
    h.down(SCAN.v);
    expect(h.keys.slice(3)).toEqual(['5b down', '56 down']);
  });

  it('forgets a posted key that never came back', () => {
    const h = hooked();
    expectGenerated(0x56, true);
    h.now.mockReturnValue(7000);
    h.down(SCAN.v);
    expect(h.keys).toEqual(['56 down']);
  });

  describe('during an X11 paste, whose keys xdotool chooses', () => {
    const X = { ctrl: 29, v: 47, a: 30, rightCtrl: 3613 };
    function pasting() {
      vi.useFakeTimers();
      silenceGeneratedInput(0); // the last test's paste is over
      const source = new NativeSource();
      const keys: string[] = [];
      new PortableKeyHook(source, (e) => e.type === 'key' && keys.push(`${e.vk.toString(16)} ${e.down ? 'down' : 'up'}`)).start();
      const down = (keycode: number) => source.emit('keydown', { keycode });
      const up = (keycode: number) => source.emit('keyup', { keycode });
      /** What xdotool sends for Ctrl+V: it lifts the modifiers that are held, and presses them again afterwards. */
      const xdotool = (held: number[] = []) => {
        silenceGeneratedInput();
        for (const k of held) up(k);
        down(X.ctrl);
        down(X.v);
        up(X.ctrl);
        up(X.v);
        for (const k of held) down(k);
      };
      return { keys, down, up, xdotool };
    }

    it("hears the person's keys and none of xdotool's", () => {
      const h = pasting();
      h.down(X.a);
      h.xdotool();
      h.up(X.a); // let go mid-paste: lost, it would count as held and block the dictation key
      h.down(X.rightCtrl); // the next dictation starts mid-paste
      vi.advanceTimersByTime(150);
      expect(h.keys).toEqual(['41 down', '41 up', 'a3 down']);
    });

    it('keeps a dictation key held through the paste down, and hears it let go', () => {
      const h = pasting();
      h.down(X.rightCtrl);
      h.xdotool([X.rightCtrl]);
      vi.advanceTimersByTime(150);
      expect(h.keys).toEqual(['a3 down']);
      h.xdotool([X.rightCtrl]);
      h.up(X.rightCtrl);
      vi.advanceTimersByTime(150);
      expect(h.keys).toEqual(['a3 down', 'a3 up']);
    });

    it('keeps the order when the next key comes before the timer', () => {
      const h = pasting();
      h.down(X.a);
      h.xdotool();
      h.up(X.a);
      const later = performance.now() + 150;
      vi.spyOn(performance, 'now').mockReturnValue(later); // the main process was busy, so the timer is late
      h.down(X.rightCtrl);
      expect(h.keys).toEqual(['41 down', '41 up', 'a3 down']);
    });
  });

  it('recognizes a fresh modifier press after both releases were lost during sleep', () => {
    const h = hooked();
    h.down(SCAN.leftShift);
    h.down(SCAN.rightShift);
    h.hook.send({ type: 'clear' });
    h.down(SCAN.leftShift);
    expect(h.keys.at(-1)).toBe('a0 down');
  });

  it('hears a Shift let go while the other is held, which libuiohook reports as a second press on macOS', () => {
    const h = hooked();
    // What libuiohook 1.5.5 emits on macOS for: left down, right down, left up, right up.
    h.down(SCAN.leftShift);
    h.down(SCAN.rightShift);
    h.down(SCAN.leftShift);
    h.up(SCAN.rightShift);
    expect(h.keys).toEqual(['a0 down', 'a1 down', 'a0 up', 'a1 up']);
  });
});
