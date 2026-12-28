// Drive the app through the tray, renderer and worker events with an isolated profile.
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { FeatureHost } from '../src/main/features/host';
import type { FromHook } from '../src/native/keyhook-worker';

let dir: string;
let host: FeatureHost;
let key: (e: FromHook) => void;
let mic: EventEmitter;
const micPort = Object.assign(new EventEmitter(), { postMessage: vi.fn(), close() {} });
const hook = vi.fn();
const tray = vi.fn();
const deliver = vi.fn(async () => ({ pasted: true, copied: false }));
const fork = vi.fn(() => Object.assign(new EventEmitter(), { postMessage: vi.fn(), kill: vi.fn() }));
const createPill = vi.fn(() => Object.assign(new EventEmitter(), {
  webContents: Object.assign(new EventEmitter(), { send: vi.fn(), postMessage: vi.fn() }),
  destroy() {}, isDestroyed: () => false, hide: vi.fn(),
}));
const ipc = Object.assign(new EventEmitter(), { handle: vi.fn() });
const invoke = (name: string, arg?: unknown) => ipc.handle.mock.calls.find(([channel]) => channel === name)![1]({}, arg);
const app = Object.assign(new EventEmitter(), {
  setName() {}, setAppUserModelId() {}, setDesktopName() {}, whenReady: async () => {}, requestSingleInstanceLock: () => true,
  getPath: () => dir, getAppPath: () => process.cwd(), getVersion: () => '1.0.0', exit: vi.fn(),
});

vi.mock('node:worker_threads', () => ({
  Worker: class extends EventEmitter {
    constructor() { super(); mic = this; }
    terminate() {}
  },
  MessageChannel: class { port1 = micPort; port2 = {}; },
}));
vi.mock('electron', () => ({
  app, ipcMain: ipc, utilityProcess: { fork }, Menu: { buildFromTemplate() {} },
  Tray: class extends EventEmitter { setImage = tray; setToolTip() {} setContextMenu() {} },
  MessageChannelMain: class { port1 = {}; port2 = { start() {}, close() {}, postMessage() {} }; },
  powerMonitor: { on() {}, isOnBatteryPower: () => false }, globalShortcut: { unregisterAll() {} },
  session: { defaultSession: { setPermissionRequestHandler() {} } }, systemPreferences: { getMediaAccessStatus: () => 'granted' },
}));
vi.mock('../src/main/icons', () => ({ trayIcon: (state: string) => state }));
vi.mock('../src/main/log', () => ({ fileLogger: () => vi.fn() }));
vi.mock('../src/main/startup', () => ({ applyAutostart() {} }));
vi.mock('../src/main/windows', () => ({ createPill, setPillPosition() {}, showPill() {} }));
vi.mock('../src/main/picker', () => ({ PickerController: class { ensure() {} } }));
vi.mock('../src/main/keyhook', () => ({ KeyHook: class {
  constructor(_script: string, onKey: typeof key) { key = onKey; }
  start() {} stop() {} send = hook;
} }));
vi.mock('../src/main/setup', async (original) => ({ ...await original<typeof import('../src/main/setup')>(), speechInstalled: () => true }));
vi.mock('../src/main/output', () => ({ realPasteSink: () => ({ deliver }) }));
vi.mock('../src/main/agents', () => ({ Agents: class {
  applyWorkspaces() {} async start() {} stop() {} setDictating() {} render() {} dismissTop() {} replyTarget() {} state() {}
} }));
vi.mock('../src/main/features', () => ({ FEATURES: [{ name: 'voice', setup(h: FeatureHost) { host = h; } }] }));
vi.mock('../src/native/platform', () => ({ platformCapabilities: () => ({}), caretRect() {} }));

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.useFakeTimers();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dictate-main-'));
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ onboarded: true, cleanup: 'off' }));
});

async function launch(native = false) {
  if (native) vi.stubGlobal('process', Object.create(process, { platform: { value: 'win32' } }));
  vi.stubEnv('DICTATE_CAPTURE', native ? 'native' : 'browser');
  await import('../src/main/main');
  expect(app.exit).not.toHaveBeenCalled();
  const child = fork.mock.results[0].value;
  const contents = createPill.mock.results[0].value.webContents;
  if (native) {
    mic.emit('message', { type: 'ready' });
    await vi.advanceTimersByTimeAsync(0);
  }
  return { child, contents };
}

afterEach(() => {
  app.emit('before-quit');
  micPort.removeAllListeners();
  vi.unstubAllGlobals();
  app.removeAllListeners();
  ipc.removeAllListeners();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

it('reconnects only the current pill through repeated crashes and delayed restarts', async () => {
  await launch();
  for (let i = 0; i < 2; i++) {
    const old = createPill.mock.results[i].value;
    old.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
    const current = createPill.mock.results[i + 1].value;
    ipc.emit('dictate:pill-ready', { sender: old.webContents });
    expect(current.webContents.send).not.toHaveBeenCalled();
    ipc.emit('dictate:pill-ready', { sender: current.webContents });
    expect(current.webContents.postMessage).not.toHaveBeenCalled();
    vi.advanceTimersByTime(500);
    ipc.emit('dictate:pill-ready', { sender: current.webContents });
    expect(current.webContents.postMessage).toHaveBeenCalledOnce();
    current.emit('close', { preventDefault() {} });
    expect(current.hide).toHaveBeenCalledOnce();
  }
});

it('backs off after exits and startup failures, then resets after a stable worker', async () => {
  await launch();
  fork.mockImplementationOnce(() => { throw new Error('launch failed'); });
  fork.mock.results[0].value.emit('exit', 1);
  vi.advanceTimersByTime(2999);
  expect(fork).toHaveBeenCalledTimes(2);
  vi.advanceTimersByTime(1);
  const stable = fork.mock.results[2].value;
  stable.emit('message', { type: 'ready', loadMs: 1 });
  vi.advanceTimersByTime(30_000);
  stable.emit('exit', 1);
  vi.advanceTimersByTime(1000);
  expect(fork).toHaveBeenCalledTimes(4);
});

it('delivers a partial on failure without waiting, clears both deadlines and persists a smaller history', async () => {
  const { child } = await launch();
  child.emit('message', { type: 'ready', loadMs: 1 });
  const timers = vi.getTimerCount();
  for (const id of [1, 2]) {
    invoke('dictate:toggle');
    child.emit('message', { type: 'partial', id, text: 'First' });
    invoke('dictate:toggle');
    child.emit('message', id === 1 ? { type: 'failed', id, message: 'flush' } : { type: 'final', id, text: 'Second', audioMs: 1, flushMs: 1 });
    await vi.advanceTimersByTimeAsync(0);
    expect(hook).toHaveBeenLastCalledWith({ type: 'recording', on: false });
    expect(tray).toHaveBeenLastCalledWith('idle');
  }
  expect(vi.getTimerCount()).toBe(timers);
  expect(deliver.mock.calls.map((args: unknown[]) => args[0])).toEqual(['First ', 'Second ']);
  invoke('dictate:set-settings', { historyLimit: 1 });
  expect(JSON.parse(fs.readFileSync(path.join(dir, 'history.json'), 'utf8'))).toEqual([expect.objectContaining({ text: 'Second' })]);
});

it('continues live cleanup on the next recording while a previous final arrives', async () => {
  await launch();
  const chain = await import('../src/core/chain');
  const run = vi.spyOn(chain, 'runChain').mockResolvedValue({ text: 'Done', turns: [], steps: [] });
  try {
    invoke('dictate:set-settings', { cleanup: 'emberon', liveCleanup: true });
    const child = fork.mock.results[0].value;
    child.emit('message', { type: 'ready', loadMs: 1 });
    invoke('dictate:toggle');
    invoke('dictate:toggle');
    invoke('dictate:toggle');
    child.emit('message', { type: 'partial', id: 2, text: 'Two. More' });
    child.emit('message', { type: 'final', id: 1, text: '', audioMs: 1, flushMs: 1 });
    await vi.advanceTimersByTimeAsync(500);
    expect(run.mock.calls.map(([raw]) => raw)).toEqual(['Two.']);
    host.recording.cancel();
  } finally { run.mockRestore(); }
});

it('releases Escape and returns the tray to idle when cleanup throws', async () => {
  await launch();
  const pipeline = await import('../src/main/pipeline');
  const fail = vi.spyOn(pipeline, 'finishDictation').mockRejectedValueOnce(new Error('cleanup unavailable'));
  try {
    const child = fork.mock.results[0].value;
    child.emit('message', { type: 'ready', loadMs: 1 });
    invoke('dictate:toggle');
    invoke('dictate:toggle');
    child.emit('message', { type: 'final', id: 1, text: 'Hello', audioMs: 1, flushMs: 1 });
    await vi.advanceTimersByTimeAsync(0);
    expect(hook).toHaveBeenLastCalledWith({ type: 'recording', on: false });
    expect(tray).toHaveBeenLastCalledWith('idle');
  } finally { fail.mockRestore(); }
});

it.each(['mic exit', 'mic exit with empty final', 'missing final'])('keeps interrupted agent speech only in History after %s', async (failure) => {
  const native = failure !== 'missing final';
  const { child, contents } = await launch(native);
  const route = { label: 'Agent', cancelled: vi.fn(), deliver: vi.fn(async () => ({ ok: true, message: 'Sent' })) };
  host.route('agent', route);
  child.emit('message', { type: 'ready', loadMs: 1 });
  host.recording.start('agent');
  expect(contents.send).toHaveBeenCalledWith('dictate:reset-partial');
  if (native) {
    await vi.advanceTimersByTimeAsync(0);
    expect(micPort.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'open' }));
    micPort.emit('message', { type: 'opened', gen: 1, label: 'Desk' });
    await vi.advanceTimersByTimeAsync(0);
  }
  child.emit('message', { type: 'partial', id: 1, text: 'First half' });
  if (native) {
    mic.emit('exit', 1);
    await vi.advanceTimersByTimeAsync(200);
    expect(host.recording.active()).toBe(false);
    child.emit('message', { type: 'final', id: 1, text: failure === 'mic exit' ? 'First half' : '', audioMs: 1, flushMs: 1 });
    await vi.advanceTimersByTimeAsync(0);
  } else {
    host.recording.stop();
    await vi.advanceTimersByTimeAsync(6000);
  }
  expect(invoke('dictate:history')).toMatchObject([{ text: 'First half' }]);
  expect(route.deliver).not.toHaveBeenCalled();
  expect(route.cancelled).toHaveBeenCalledExactlyOnceWith(1);
  expect(deliver).not.toHaveBeenCalled();
});

it('clears the previous recording and ignores its late words while the next one is listening', async () => {
  const { child, contents } = await launch();
  child.emit('message', { type: 'ready', loadMs: 1 });
  invoke('dictate:toggle');
  child.emit('message', { type: 'partial', id: 1, text: 'Old words' });
  invoke('dictate:toggle');
  contents.send.mockClear();
  invoke('dictate:toggle');
  expect(contents.send).toHaveBeenCalledWith('dictate:reset-partial');
  expect(contents.send).toHaveBeenCalledWith('dictate:capture-start', expect.objectContaining({ id: 2 }));
  child.emit('message', { type: 'partial', id: 2, text: 'New words' });
  child.emit('message', { type: 'partial', id: 1, text: 'Late words' });
  child.emit('message', { type: 'final', id: 1, text: 'Old final', audioMs: 1, flushMs: 1 });
  await vi.advanceTimersByTimeAsync(0);
  expect(contents.send).toHaveBeenCalledWith('dictate:partial', 'New words');
  expect(contents.send).not.toHaveBeenCalledWith('dictate:partial', 'Late words');
  expect(contents.send).not.toHaveBeenCalledWith('dictate:partial', 'Old final');
  expect(invoke('dictate:history')).toMatchObject([{ text: 'Old final' }]);
  host.recording.cancel();
});

it('gives the next recipient a full preview when Escape cancels the visible one', async () => {
  const { contents } = await launch();
  ipc.emit('dictate:pill-ready', { sender: contents });
  const first = host.preview('A', 'One');
  vi.advanceTimersByTime(500);
  const sent = vi.fn();
  const next = host.preview('B', 'Two').then(sent);
  vi.advanceTimersByTime(1000);
  expect(contents.send).toHaveBeenLastCalledWith('dictate:pill', expect.objectContaining({ to: 'A', message: 'One' }));
  key({ type: 'key', vk: 27, down: true, t: 1500, swallowed: true, shift: false });
  expect(await first).toBe(false);
  expect(contents.send).toHaveBeenLastCalledWith('dictate:pill', expect.objectContaining({ to: 'B', message: 'Two' }));
  await vi.advanceTimersByTimeAsync(1999);
  expect(sent).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  await next;
  expect(sent).toHaveBeenCalledExactlyOnceWith(true);
});

it('restarts the full countdown when a recording gives the pill back to a preview', async () => {
  const { child, contents } = await launch();
  ipc.emit('dictate:pill-ready', { sender: contents });
  child.emit('message', { type: 'ready', loadMs: 1 });
  const sent = vi.fn();
  const preview = host.preview('A', 'One').then(sent);
  vi.advanceTimersByTime(1500);
  invoke('dictate:toggle');
  await vi.advanceTimersByTimeAsync(3000);
  expect(sent).not.toHaveBeenCalled();
  host.recording.cancel();
  expect(contents.send).toHaveBeenLastCalledWith('dictate:pill', expect.objectContaining({ to: 'A', message: 'One' }));
  await vi.advanceTimersByTimeAsync(1999);
  expect(sent).not.toHaveBeenCalled();
  key({ type: 'key', vk: 27, down: true, t: 6499, swallowed: true, shift: false });
  await preview;
  expect(sent).toHaveBeenCalledExactlyOnceWith(false);
});

it('keeps the later reply cancellable after the earlier preview expires', async () => {
  const { contents } = await launch();
  ipc.emit('dictate:pill-ready', { sender: contents });
  const first = host.preview('A', 'One');
  vi.advanceTimersByTime(500);
  const next = host.preview('B', 'Two');
  vi.advanceTimersByTime(1500);
  expect(await first).toBe(true);
  key({ type: 'key', vk: 27, down: true, t: 2000, swallowed: true, shift: false });
  vi.advanceTimersByTime(500);
  expect(await next).toBe(false);
});
