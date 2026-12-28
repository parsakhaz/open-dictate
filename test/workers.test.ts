import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import { KeyHook } from '../src/main/keyhook';
import { NativeMic } from '../src/main/nativemic';

const micPort = Object.assign(new EventEmitter(), { postMessage: vi.fn() });
const close = vi.fn();
vi.mock('../src/native/wasapi', () => ({
  init() {},
  defaultEndpoint: () => ({ id: 'desk', name: 'desk', bluetooth: false }),
  endpoints: () => [],
  releaseEndpoint() {},
  open: () => ({ rate: 16000, close }),
}));

const workers: EventEmitter[] = [];
const ports: (typeof micPort)[] = [];
vi.mock('node:worker_threads', () => ({
  get workerData() { return { port: micPort }; }, parentPort: { postMessage() {} },
  Worker: class extends EventEmitter {
    constructor() { super(); workers.push(this); }
    terminate() {}
  },
  MessageChannel: class {
    port1 = Object.assign(new EventEmitter(), { postMessage: vi.fn(), close() {} });
    constructor() { ports.push(this.port1); }
  },
}));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  workers.length = ports.length = 0;
});

function microphone() {
  vi.useFakeTimers();
  return new NativeMic('mic', {
    labelFor: () => null, keyDownAt: () => 0, log() {}, stt() {}, onOpened() {}, onAudio() {}, onFirst() {},
  });
}

it.each(['exit', 'error', 'timeout', 'stop'])('settles mic startup, open and device lookup on %s', async (reason) => {
  const mic = microphone();
  const open = mic.open(null);
  const list = mic.endpoints();
  if (reason === 'stop') mic.stop();
  else if (reason === 'timeout') vi.advanceTimersByTime(30_000);
  else workers[0].emit(reason, reason === 'exit' ? 1 : new Error('device lost'));
  await expect(open).rejects.toThrow();
  expect(await mic.ready).toBe(false);
  expect(await list).toEqual([]);
  await expect(mic.prepare()).rejects.toThrow();
  expect(vi.getTimerCount()).toBe(0);
});

it('keeps the original stream warm when the replacement endpoint is missing', async () => {
  vi.useFakeTimers();
  await import('../src/native/mic-worker');
  const open = (label: string | null) => micPort.emit('message', { type: 'open', label, t0: 0 });
  open(null);
  open('unplugged');
  expect(micPort.postMessage.mock.calls.at(-1)?.[0]).toMatchObject({ type: 'open-failed' });
  open(null);
  expect(micPort.postMessage.mock.calls.at(-1)?.[0]).toMatchObject({ type: 'opened', label: 'desk', warm: true });
  expect(close).not.toHaveBeenCalled();
});

it('gives the latest handle sole ownership of a reopened default mic', async () => {
  const mic = microphone();
  workers[0].emit('message', { type: 'ready' });
  const open = () => {
    const result = mic.open(null);
    ports[0].emit('message', { type: 'opened', gen: 7, label: 'Desk', warm: true });
    return result;
  };
  const fallback = await open();
  const selected = await open();
  const ended = vi.fn();
  selected.onEnded(ended);
  fallback.stop();
  expect(ports[0].postMessage).not.toHaveBeenCalledWith({ type: 'close', gen: 7 });
  ports[0].emit('message', { type: 'ended', gen: 7 });
  expect(ended).toHaveBeenCalledOnce();
});

it('reports a device ending once and rejects an open if the running worker stalls', async () => {
  const mic = microphone();
  workers[0].emit('message', { type: 'ready' });
  await mic.prepare();
  const first = mic.open(null);
  ports[0].emit('message', { type: 'opened', gen: 1, label: 'Desk' });
  const ended = vi.fn();
  (await first).onEnded(ended);
  ports[0].emit('message', { type: 'ended', gen: 1 });
  ports[0].emit('message', { type: 'ended', gen: 1 });
  expect(ended).toHaveBeenCalledOnce();
  const next = mic.open(null);
  vi.advanceTimersByTime(30_000);
  await expect(next).rejects.toThrow(/timed out/);
  workers[0].emit('error', new Error('worker stopped'));
  workers[0].emit('error', new Error('late error'));
});

it('backs off across short-lived hooks, ignores the old hook and resets after stable service', () => {
  vi.useFakeTimers();
  vi.stubGlobal('process', Object.create(process, { platform: { value: 'win32' } }));
  const event = vi.fn();
  const hook = new KeyHook('hook', event, () => {});
  hook.start();
  const ready = { type: 'ready', tid: 12 };
  workers[0].emit('message', ready);
  workers[0].emit('exit', 1);
  vi.advanceTimersByTime(500);
  workers[1].emit('message', ready);
  workers[0].emit('message', { type: 'key', vk: 65 });
  expect(event).toHaveBeenCalledTimes(2);
  workers[1].emit('exit', 1);
  vi.advanceTimersByTime(999);
  expect(workers).toHaveLength(2);
  vi.advanceTimersByTime(1);
  workers[2].emit('message', ready);
  vi.advanceTimersByTime(30_000);
  workers[2].emit('exit', 1);
  vi.advanceTimersByTime(500);
  expect(workers).toHaveLength(4);
  hook.stop();
});
