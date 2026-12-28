import { expect, it, vi } from 'vitest';
import { open } from '../src/native/wasapi';
import { sendCtrlV } from '../src/native/win32';

const { send, call, post } = vi.hoisted(() => ({ send: vi.fn(), call: vi.fn(), post: vi.fn() }));
vi.mock('node:worker_threads', () => ({ parentPort: { postMessage: post }, workerData: {} }));
vi.mock('koffi', () => ({
  default: {
    load: () => ({ func: (_abi: string, name: string) => name === 'SendInput' ? send : () => 0 }),
    proto: (_abi: string, name: string) => name,
    call, sizeof: () => 8, struct() {}, union() {}, array() {}, pointer() {}, out() {}, inout() {}, decode() {}, register() {},
  },
}));

it.each([[1, [0x11]], [2, [0x56, 0x11]], [3, [0x11]]] as const)('releases keys still down after %i paste events', (count, keys) => {
  send.mockReset().mockReturnValueOnce(count);
  expect(sendCtrlV()).toBe(count);
  const recovery = send.mock.calls.slice(1).flatMap(([, inputs]) => inputs);
  expect(recovery.map(({ u }) => [u.ki.wVk, u.ki.dwFlags])).toEqual(keys.map((key) => [key, 2]));
});

it.each(['Activate', 'SetClientProperties', 'GetMixFormat'])('releases the mic endpoint when %s fails', (failure) => {
  const released: string[] = [];
  call.mockImplementation((_fn, method, obj, ...args) => {
    if (method === `wasapi_${failure}`) return -1;
    if (method === 'wasapi_Activate') args.at(-1)[0] = 'client';
    if (method === 'wasapi_Release') released.push(obj);
    return 0;
  });
  expect(() => open({ device: 'mic', name: 'mic', id: '1', bluetooth: false }, true, { raw: true })).toThrow(failure);
  expect(released).toEqual(failure === 'Activate' ? ['mic'] : ['client', 'mic']);
});

it('exits the hook worker when Windows refuses to install the keyboard hook', async () => {
  const exit = vi.spyOn(process, 'exit').mockImplementation((code) => { throw new Error(`exit ${code}`); });
  try {
    await expect(import('../src/native/keyhook-worker')).rejects.toThrow('exit 1');
    expect(post).toHaveBeenCalledWith({ type: 'error', message: 'SetWindowsHookExW failed' });
  } finally { exit.mockRestore(); }
});
