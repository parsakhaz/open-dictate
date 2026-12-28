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

vi.mock('electron', () => ({
  app, ipcMain: ipc, utilityProcess: { fork }, Menu: { buildFromTemplate() {} },
  Tray: class extends EventEmitter { setImage = tray; setToolTip() {} setContextMenu() {} },
  MessageChannelMain: class { port1 = {}; port2 = { start() {}, close() {} }; },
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

beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.stubEnv('DICTATE_CAPTURE', 'browser');
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dictate-main-'));
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ onboarded: true, cleanup: 'off' }));
  await import('../src/main/main');
  expect(app.exit).not.toHaveBeenCalled();
});

afterEach(() => {
  app.emit('before-quit');
  app.removeAllListeners();
  ipc.removeAllListeners();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

it('reconnects only the current pill through repeated crashes and delayed restarts', () => {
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

it('backs off after exits and startup failures, then resets after a stable worker', () => {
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
  const child = fork.mock.results[0].value;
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

it('keeps the later reply cancellable after the earlier preview expires', async () => {
  const first = host.preview('A', 'One');
  vi.advanceTimersByTime(500);
  const next = host.preview('B', 'Two');
  vi.advanceTimersByTime(1500);
  expect(await first).toBe(true);
  key({ type: 'key', vk: 27, down: true, t: 2000, swallowed: true, shift: false });
  vi.advanceTimersByTime(500);
  expect(await next).toBe(false);
});
