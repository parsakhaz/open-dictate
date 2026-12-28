import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import type { BodyContext, CardDto } from '../src/renderer/cards/types';

const bus = new EventEmitter();
const text = { textContent: '' };
const drawImage = vi.fn();
vi.mock('../src/renderer/bridge', () => ({
  dictate: { on: bus.on.bind(bus), send() {} },
  h: (tag: string) => tag === 'span.text' ? text : {
    dataset: {}, style: {}, classList: { toggle() {} }, append() {}, prepend() {},
    querySelector: () => null, getContext: () => ({ drawImage }),
  },
}));
vi.mock('../src/renderer/cards', () => ({ mountCards() {} }));
vi.mock('../src/renderer/pill-visibility', () => ({ watchPillVisibility() {} }));
vi.mock('../src/renderer/capture', () => ({ setLevelListener() {}, watchDevices() {}, async prepare() {}, async devices() {} }));
afterEach(() => vi.unstubAllGlobals());

it('clears displayed words immediately during transcription', async () => {
  vi.stubGlobal('document', { getElementById: () => ({ append() {}, dataset: {}, classList: { add() {} } }) });
  vi.stubGlobal('requestAnimationFrame', () => {});
  await import('../src/renderer/pill');
  bus.emit('dictate:pill', { kind: 'transcribing' });
  bus.emit('dictate:partial', 'Old words');
  expect(text.textContent).toBe('Old words');
  bus.emit('dictate:reset-partial');
  expect(text.textContent).toBe('Transcribing…');
});

it('closes stale decodes and evicted thumbnails even when a lineup reuses the same slot', async () => {
  const { lineup } = await import('../src/renderer/cards/lineup');
  const decodes: ((image: unknown) => void)[] = [];
  vi.stubGlobal('createImageBitmap', () => new Promise((resolve) => decodes.push(resolve)));
  const draw = (thumb: string) => lineup.parts({ id: 'one', title: 'Color', data: { candidates: [{ thumb }] } } as CardDto, {} as BodyContext);
  const old = { close: vi.fn() };
  const current = { close: vi.fn() };
  draw('YQ==');
  draw('Yg==');
  decodes[1](current);
  decodes[0](old);
  await Promise.resolve();
  expect(drawImage).toHaveBeenCalledExactlyOnceWith(current, 0, 0);
  expect(old.close).toHaveBeenCalledOnce();
  draw('Yw==');
  expect(current.close).toHaveBeenCalledOnce();
  lineup.dispose?.();
});
