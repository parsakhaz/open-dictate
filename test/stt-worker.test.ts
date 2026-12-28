import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';

const cancel = vi.fn();
vi.mock('../src/engine/stt', () => ({
  Stt: class {
    load() { return 1; }
    begin() {}
    accept() { throw new Error('decode'); }
    finish = vi.fn().mockImplementationOnce(() => { throw new Error('flush'); }).mockReturnValue({ text: 'Ready', flushMs: 1 });
    cancel = cancel;
  },
}));

it('reports failed audio once per recording and accepts the next recording', async () => {
  const parentPort = Object.assign(new EventEmitter(), { postMessage: vi.fn() });
  const port = Object.assign(new EventEmitter(), { start() {} });
  vi.stubGlobal('process', Object.create(process, { parentPort: { value: parentPort } }));
  try {
    await import('../src/engine/stt-worker');
    parentPort.emit('message', { data: { type: 'init' } });
    parentPort.emit('message', { data: { type: 'attach' }, ports: [port] });
    const audio = (id: number, type: string) => port.emit('message', { data: { type, id, samples: new Float32Array(160) } });
    audio(1, 'begin');
    audio(1, 'frame');
    audio(1, 'end');
    audio(2, 'begin');
    audio(2, 'end');
    audio(2, 'end');
    audio(3, 'begin');
    audio(3, 'end');
    expect(parentPort.postMessage.mock.calls.map(([m]) => m)).toEqual([
      { type: 'ready', loadMs: 1 },
      { type: 'failed', id: 1, message: 'decode' },
      { type: 'failed', id: 2, message: 'flush' },
      { type: 'final', id: 3, text: 'Ready', audioMs: 0, flushMs: 1 },
    ]);
    expect(cancel).toHaveBeenCalledTimes(2);
  } finally { vi.unstubAllGlobals(); }
});
