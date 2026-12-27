// libuiohook does not expose Windows' dwExtraInfo marker, so Dictate's own key events come back through the hook.
// They must not start a recording during a paste, and the person's own keys must still get through: if a key-up is
// dropped here, Dictate thinks that key is still down, and the dictation key does nothing until that other key is
// pressed again.
let until = 0;
/**
 * X11: xdotool decides which keys it sends (it also lifts held modifiers and presses them again), so for a moment its
 * keys can't be told from the person's. The hook holds them all back, and settles it when the moment is over.
 */
export function silenceGeneratedInput(ms = 100): void { until = performance.now() + ms; }
/** How much longer that moment lasts, in ms. */
export const silentFor = (): number => Math.max(0, until - performance.now());

/** macOS: Dictate posts each event itself, so exactly those are ignored, once each. */
const posted = new Map<string, number>();
let postedUntil = 0;
/** An event that never comes back (the hook is off) is forgotten after this long. */
const POSTED_MS = 1000;
const key = (vk: number, down: boolean) => `${vk}:${down}`;

export function expectGenerated(vk: number, down: boolean): void {
  if (performance.now() >= postedUntil) posted.clear();
  postedUntil = performance.now() + POSTED_MS;
  posted.set(key(vk, down), (posted.get(key(vk, down)) ?? 0) + 1);
}

/** Whether this event is one Dictate posted. Asking uses it up. */
export function isGenerated(vk: number, down: boolean): boolean {
  const n = performance.now() < postedUntil ? (posted.get(key(vk, down)) ?? 0) : 0;
  if (n) posted.set(key(vk, down), n - 1);
  return n > 0;
}
