// One dictation through the real main process (src/main/main.ts): the hotkey, the session, the pill's states, output
// and history. Electron's windows, the keyboard hook, the recognizer process and the paste are stand-ins.
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, expect, it, vi } from 'vitest';
import type { FromHook } from '../src/native/keyhook-worker';

const RIGHT_CTRL = 0xa3;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dictate-main-'));
fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ onboarded: true, cleanup: 'off', sounds: false, startAtLogin: false, autoUpdate: false, agentsEnabled: false, tapMs: 100, doubleTapMs: 150, hotkeys: [{ keys: [RIGHT_CTRL] }] }));
// Two damaged entries around a good one: the app must start all the same.
const damaged = JSON.stringify([null, { id: 'old', at: '2026-12-01T10:00:00.000Z', raw: 'kept words', text: 'Kept words.' }, { id: 'half', text: 'No time' }]);
fs.writeFileSync(path.join(dir, 'history.json'), damaged);
vi.stubEnv('DICTATE_DATA_DIR', dir);
vi.stubEnv('DICTATE_CAPTURE', 'browser');
// Main keeps start at login as the settings say: on Linux that is a file here, never the real one.
vi.stubEnv('XDG_CONFIG_HOME', dir);

const t = vi.hoisted(() => ({
  /** What main sent to the pill page, as [channel, payload]. */
  sent: [] as [string, unknown][],
  pasted: [] as string[],
  key: undefined as unknown as (e: unknown) => void,
  recognizers: [] as import('node:events').EventEmitter[],
  ipc: undefined as unknown as import('node:events').EventEmitter,
  micAccess: 'granted',
  /** The card the next dictation answers, and the answers sent to one. */
  card: null as { cardId: string; to: string } | null,
  answers: [] as string[],
}));

vi.mock('electron', async () => {
  const { EventEmitter: Emitter } = await import('node:events');
  t.ipc = new Emitter();
  /** Answers any property with a function that returns undefined, on top of the given ones. */
  const loose = <T extends object>(own: T): T => new Proxy(own, { get: (o, k) => (k in o ? o[k as keyof T] : k === 'then' ? undefined : () => undefined) });
  const app = loose(Object.assign(new Emitter(), { getPath: () => process.env.DICTATE_DATA_DIR, getAppPath: () => process.cwd(), getVersion: () => '0.0.0', isPackaged: false, dock: undefined, requestSingleInstanceLock: () => true, whenReady: async () => undefined }));
  return {
    app,
    ipcMain: Object.assign(t.ipc, { handle: t.ipc.on.bind(t.ipc) }),
    globalShortcut: loose({}),
    Menu: { buildFromTemplate: () => ({}) },
    MessageChannelMain: class {
      port1 = loose({});
      port2 = loose({});
    },
    powerMonitor: Object.assign(new Emitter(), { isOnBatteryPower: () => false }),
    screen: loose({ getCursorScreenPoint: () => ({ x: 0, y: 0 }) }),
    session: { defaultSession: loose({}) },
    shell: loose({}),
    systemPreferences: { getMediaAccessStatus: () => t.micAccess },
    Tray: class {
      on() {}
      setImage() {}
      setToolTip() {}
      setContextMenu() {}
    },
    utilityProcess: {
      fork: () => {
        const child = Object.assign(new Emitter(), { postMessage: () => undefined, kill: () => undefined });
        t.recognizers.push(child);
        return child;
      },
    },
  };
});
vi.mock('../src/native/platform', () => ({
  accessibilityGranted: () => true, allowForegroundHandoff: () => false, batterySaverOn: () => false, caretRect: () => null, foregroundProcessPath: () => '', foregroundWindow: () => 1,
  isWindow: () => true, killWithUs: () => true, platformCapabilities: () => ({ canSwallowKeys: false }), requestAccessibility: () => true, setForeground: () => true, writeClipboardText: async () => undefined,
}));
vi.mock('../src/main/keyhook', () => ({
  KeyHook: class {
    constructor(_script: string, onEvent: (e: unknown) => void) {
      t.key = onEvent;
    }
    start() {}
    send() {}
  },
}));
vi.mock('../src/main/windows', () => {
  const win = () => Object.assign(new EventEmitter(), { isDestroyed: () => false, isVisible: () => true, hide: () => undefined, getBounds: () => ({ x: 0, y: 0, width: 0, height: 0 }), setIgnoreMouseEvents: () => undefined, webContents: Object.assign(new EventEmitter(), { send: (channel: string, payload: unknown) => t.sent.push([channel, payload]), postMessage: () => undefined }) });
  return { createPill: win, createPicker: win, createSettings: win, placePicker: () => undefined, placePill: () => undefined, setPillPosition: () => undefined, showPill: () => undefined };
});
vi.mock('../src/main/icons', () => ({ trayIcon: () => ({}) }));
vi.mock('../src/main/setup', async (original) => ({ ...(await original<typeof import('../src/main/setup')>()), speechInstalled: () => true }));
vi.mock('../src/main/output', () => ({
  realPasteSink: () => ({
    deliver: async (text: string) => {
      t.pasted.push(text);
      return { pasted: true, copied: false, confirmed: true };
    },
  }),
}));
vi.mock('../src/main/agents', () => ({ Agents: class { hub = { queue: { get: () => undefined } }; armed = null; applyPause() {} applyWorkspaces() {} async start() {} render() {} setDictating() {} replyTarget() { return t.card; } async reply(_id: string, text: string) { t.answers.push(text); return { ok: true, message: 'Sent' }; } state() { return null; } waiting() { return 0; } } }));
vi.mock('../src/main/surfaces', () => ({ Surfaces: class { start() {} dictationRoute() { return undefined; } replyTarget() { return null; } route() { return undefined; } keyDown() {} bindings() { return {}; } state() { return {}; } } }));
vi.mock('../src/main/sheet', () => ({ Sheet: class {} }));
vi.mock('../src/main/features', () => ({ FEATURES: [] }));

await import('../src/main/main');
const ready = () => {
  const r = t.recognizers.at(-1)!;
  r.emit('message', { type: 'ready', loadMs: 1 });
  return r;
};
await vi.waitFor(() => expect(t.recognizers).toHaveLength(1));
let recognizer = ready();

const press = () => t.key({ type: 'key', vk: RIGHT_CTRL, down: true, t: performance.now(), swallowed: false, shift: false } satisfies FromHook);
const release = () => t.key({ type: 'key', vk: RIGHT_CTRL, down: false, t: performance.now(), swallowed: false, shift: false } satisfies FromHook);
const pill = () => t.sent.filter(([c]) => c === 'dictate:pill').map(([, s]) => s as { kind: string; message?: string });
const told = (channel: string) => t.sent.filter(([c]) => c === channel).map(([, a]) => (a as { id: number }).id);
const history = () => JSON.parse(fs.readFileSync(path.join(dir, 'history.json'), 'utf8')).map((e: { raw: string }) => e.raw);
/** The id main gave the recording it just asked the pill to capture. */
const recording = () => told('dictate:capture-start').at(-1)!;

afterEach(async () => {
  release();
  await new Promise((r) => setTimeout(r, 200)); // past the double-tap window
  t.sent.length = 0;
  t.pasted.length = 0;
  t.micAccess = 'granted';
  t.card = null;
});
afterAll(() => {
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

it('says that the mic did not open, though it failed before the press was a hold, and is ready for the next press', async () => {
  press();
  const id = recording();
  t.ipc.emit('dictate:capture-error', {}, { id, message: 'Requested device not found' });
  await vi.waitFor(() => expect(pill().at(-1)).toEqual({ kind: 'error', message: 'Microphone error: Requested device not found' }));
  release();
  press();
  expect(recording()).toBe(id + 1);
});

it('says so at once when the mic fails after the key is up', async () => {
  press();
  await vi.waitFor(() => expect(pill().at(-1)?.kind).toBe('listening'));
  release();
  t.ipc.emit('dictate:capture-error', {}, { id: recording(), message: 'Could not start audio source' });
  await vi.waitFor(() => expect(pill().at(-1)).toEqual({ kind: 'error', message: 'Microphone error: Could not start audio source' }));
});

it('stays quiet about the mic when the key was only tapped', async () => {
  press();
  t.ipc.emit('dictate:capture-error', {}, { id: recording(), message: 'Permission denied' });
  release();
  await vi.waitFor(() => expect(told('dictate:capture-cancel')).toEqual([recording()]));
  expect(pill()).toEqual([]);
});

it.runIf(process.platform === 'darwin')('says where to turn the mic on when macOS has it off', async () => {
  t.micAccess = 'denied';
  press();
  t.ipc.emit('dictate:capture-error', {}, { id: recording(), message: 'Permission denied' });
  await vi.waitFor(() => expect(pill().at(-1)).toEqual({ kind: 'error', message: 'Mic is off · System Settings → Privacy & Security' }));
});

it('closes the mic and keeps the words when the recognizer dies mid-dictation', async () => {
  press();
  const id = recording();
  t.ipc.emit('dictate:capture-started', {}, { id, label: 'mic', openMs: 5 });
  await vi.waitFor(() => expect(pill().at(-1)?.kind).toBe('listening'));
  recognizer.emit('message', { type: 'partial', id, text: 'Deploy the cluster' });
  recognizer.emit('exit', 9);
  await vi.waitFor(() => expect(t.pasted).toEqual(['Deploy the cluster ']));
  expect(told('dictate:capture-stop')).toEqual([id]);
  expect(history()).toEqual(['Deploy the cluster', 'kept words']);
  expect(pill().at(-1)).toEqual({ kind: 'error', message: 'Speech recognition stopped · the end may be missing' });
  // It restarts by itself, and the next dictation goes through it.
  await vi.waitFor(() => expect(t.recognizers).toHaveLength(2), 3000);
  recognizer = ready();
  release();
  press();
  expect(recording()).toBe(id + 1);
});

it('ends a hold whose release was lost during sleep without pasting on wake', async () => {
  const { powerMonitor } = await import('electron');
  press();
  const id = recording();
  await vi.waitFor(() => expect(pill().at(-1)?.kind).toBe('listening'));
  powerMonitor.emit('resume');
  expect(told('dictate:capture-stop')).toEqual([id]);
  press();
  expect(recording()).toBe(id + 1);
  await vi.waitFor(() => expect(pill().at(-1)?.kind).toBe('listening'));
  recognizer.emit('message', { type: 'final', id, text: 'Before sleep', audioMs: 500, flushMs: 1 });
  await vi.waitFor(() => expect(history()[0]).toBe('Before sleep'));
  expect(t.pasted).toEqual([]);
  expect(pill().at(-1)?.kind).toBe('listening');
  release();
  recognizer.emit('message', { type: 'final', id: id + 1, text: '', audioMs: 200, flushMs: 1 });
});

it('ignores a late ready message from a replaced recognizer', () => {
  t.ipc.emit('dictate:set-settings', {}, { sttThreads: 3 });
  recognizer.emit('message', { type: 'ready', loadMs: 50 });
  press();
  expect(told('dictate:capture-start')).toEqual([]);
  release();
  recognizer = ready();
});

it('does not show a recording that never started when loading finishes mid-press', async () => {
  t.ipc.emit('dictate:set-settings', {}, { sttThreads: 5 });
  press();
  recognizer = ready();
  await vi.waitFor(() => expect(pill().at(-1)?.kind).toBe('error'));
  release();
  expect(told('dictate:capture-stop')).toEqual([]);
  press();
  expect(told('dictate:capture-start')).toHaveLength(1);
});

it('keeps the replacement recognizer if settings already restarted it after a crash', () => {
  vi.useFakeTimers();
  try {
    recognizer.emit('exit', 9);
    t.ipc.emit('dictate:set-settings', {}, { sttThreads: 2 });
    recognizer = ready();
    vi.advanceTimersByTime(1500);
    press();
    expect(told('dictate:capture-start')).toHaveLength(1);
    release();
    vi.advanceTimersByTime(200);
  } finally {
    vi.useRealTimers();
  }
});

it('never sends an answer that the recognizer cut short: "Approve, but…" is no approval', async () => {
  recognizer = ready();
  t.card = { cardId: 'c1', to: 'Codex' };
  press();
  const id = recording();
  await vi.waitFor(() => expect(pill().at(-1)?.kind).toBe('listening'));
  recognizer.emit('message', { type: 'partial', id, text: 'Approve' });
  recognizer.emit('exit', 9);
  await vi.waitFor(() => expect(pill().at(-1)).toEqual({ kind: 'error', message: 'Speech recognition stopped · saved to History' }));
  expect(pill().map((s) => s.kind)).not.toContain('reply-preview');
  expect(t.answers).toEqual([]);
  expect(t.pasted).toEqual([]);
  await vi.waitFor(() => expect(history()[0]).toBe('Approve'));
});
