// Run real hubs, queues, tray settings and on-disk outboxes. Only the runpane process
// and OS idle readings are simulated, with a separate home for each computer.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { HistoryStore } from '../src/core/history';
import { defaultSettings } from '../src/core/settings';
import type { Settings } from '../src/core/types';
import { Agents, type AgentsHost, type CardsView } from '../src/main/agents';

const session = { id: 'worker', client: { name: 'codex' }, pane: { sessionId: 'P', panelId: 'X' }, cwd: '/work' };
const machines = new Map<string, { home: string; app: Agents; online: boolean }>();
const advance = (seconds = 6) => vi.advanceTimersByTimeAsync(seconds * 1000);

function computer(name: string, idle: number | null, localTab = false) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dictate-workspace-'));
  const state = { home, online: true, idle, localTab, front: false, delay: 0, send: Promise.resolve(true) };
  let settings = { ...defaultSettings(), agentWorkspaces: true, agentHistory: true, agentChime: true };
  let view: CardsView;
  const chime = vi.fn();
  const copy = vi.fn(async () => undefined);
  const update = (patch: Partial<Settings>) => {
    settings = { ...settings, ...patch };
    if (patch.agentWorkspaces !== undefined) app.applyWorkspaces();
    else app.applyPause();
  };
  const host = {
    userData: home, settings: () => settings, update, log: vi.fn(), trayChanged: vi.fn(),
    showCards: (v: CardsView) => { view = v; }, chime, copy, pulse: vi.fn(),
    idleSeconds: () => state.idle, allowForeground: vi.fn(), paneInFront: () => state.front,
    registration: { executable: process.execPath },
    history: () => new HistoryStore([{ id: 'local', at: new Date().toISOString(), text: 'personal words', raw: 'personal words' }]),
  } as unknown as AgentsHost;
  const mock = vi.spyOn(os, 'homedir').mockReturnValue(home);
  const app = new Agents(host);
  mock.mockRestore();
  const machine = Object.assign(state, { app });
  machines.set(name, machine);
  const commands: string[][] = [];
  const reads: string[] = [];
  const traffic: string[] = [];
  vi.spyOn(app.pane, 'run').mockImplementation(async <T>(args: string[]): Promise<T> => {
    const [cmd, peer, op, file] = args;
    if (cmd === 'panes') return { panes: state.localTab ? [{ id: 'P', name: 'Build' }] : [] } as T;
    if (cmd === 'panels') return { panels: [{ id: 'X', title: 'Task', agentType: 'codex' }] } as T;
    if (cmd === 'sessions') return { sessions: [] } as T;
    if (cmd === 'workspace' && peer === 'list') return {
      self: { name },
      machines: [
        ...[...machines.keys()].filter((n) => n !== name).map((n) => ({ name: n, mine: true, online: true, joined: true })),
        { name: 'teammate', joined: true, online: true, mine: false },
        { name: 'unjoined', joined: false, online: true, mine: true },
      ],
    } as T;
    if (cmd === 'workspace' && op === 'read') {
      reads.push(peer);
      if (state.delay) await new Promise((resolve) => setTimeout(resolve, state.delay));
      const other = machines.get(peer);
      if (!other?.online) throw new Error('Offline');
      const content = fs.readFileSync(path.join(other.home, file.slice(2)), 'utf8');
      traffic.push(content);
      return { machine: peer, content } as T;
    }
    commands.push(args);
    return { delivered: await state.send } as T;
  });
  return {
    machine, app, chime, copy, commands, reads, traffic, update, top: () => view.top, list: () => view.list,
    notify: () => app.hub.call(session, 'notify', { title: 'Review this build', urgency: 'needs_you' }, new AbortController().signal),
  };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  for (const { app, home } of machines.values()) {
    app.stop();
    fs.rmSync(home, { recursive: true, force: true });
  }
  machines.clear();
  vi.useRealTimers();
});

async function start() {
  for (const { app } of machines.values()) app.applyWorkspaces();
  await advance();
}

it('holds while idle, then moves a single card to the last active computer and clears the origin on dismissal', async () => {
  const a = computer('Laptop', 90, true);
  const b = computer('Desk', 100);
  const c = computer('Studio', null);
  await start();
  await expect(a.app.hub.call(session, 'notify', { title: 'Alert', machine: 'Impostor' }, new AbortController().signal)).rejects.toThrow(/machine/);
  await a.notify();
  await advance();
  expect([a.top(), b.top(), c.top()]).toEqual([null, null, null]);
  b.machine.idle = 2;
  c.machine.idle = 24;
  await advance(10);
  expect(b.top()).toMatchObject({ source: 'Laptop · Codex · Build', title: 'Review this build', openOn: 'Laptop' });
  expect(b.list()).toHaveLength(1);
  expect(a.app.hub.queue.roundCards()).toHaveLength(0);
  expect(b.chime).toHaveBeenCalledTimes(1);
  expect(a.chime).not.toHaveBeenCalled();
  expect(c.chime).not.toHaveBeenCalled();
  expect(new Set(a.reads)).toEqual(new Set(['Desk', 'Studio']));
  const id = b.top()!.id;
  b.machine.idle = 30;
  c.machine.idle = 0;
  await advance(10);
  expect(b.top()).toBeNull();
  expect(c.top()?.id).toBe(id);
  await c.app.action({ id, action: 'dismiss' });
  await advance(12);
  expect(a.app.hub.queue.list()).toEqual([]);
  expect([a.top(), b.top(), c.top()]).toEqual([null, null, null]);
});

it('respects local DND, propagates pause and resume, and falls back when the lid closes or a peer disappears', async () => {
  const a = computer('A', 25, true);
  const b = computer('B', 0);
  b.update({ agentAlertsPaused: true });
  await start();
  await a.notify();
  await advance();
  expect(a.top()?.source).toBe('A · Codex · Build');
  expect(b.top()).toBeNull();
  b.update({ workspacePause: { paused: true, at: Date.now() }, agentAlertsPaused: false });
  await advance();
  expect([a.top(), b.top()]).toEqual([null, null]);
  a.update({ workspacePause: { paused: false, at: Date.now() } });
  await advance(10);
  expect(b.top()?.title).toBe('Review this build');
  b.machine.idle = null;
  await advance(12);
  expect(b.top()).toBeNull();
  expect(a.top()?.title).toBe('Review this build');
  b.machine.idle = 0;
  await advance();
  expect(b.top()?.title).toBe('Review this build');
  b.machine.online = false;
  await advance(14);
  expect(a.top()?.title).toBe('Review this build');
  expect(b.top()).toBeNull();
});

it('copies a Pane link and submits only the cleaned reply as one argument to the originating tab', async () => {
  const a = computer('Laptop', 110, true);
  const b = computer('Desk', 0);
  await start();
  await a.notify();
  await advance();
  const id = b.top()!.id;
  await b.app.action({ id, action: 'copy-link' });
  expect(b.copy).toHaveBeenCalledWith('pane://open?pane=P&panel=X');
  await b.app.action({ id, action: 'open' });
  expect(b.app.replyTarget(true)).toMatchObject({ cardId: id });
  const text = 'Yes & "go" | $HOME %PATH%';
  expect(await b.app.reply(id, text, 'raw words')).toMatchObject({ ok: true });
  await advance(10);
  expect(b.commands).toEqual([
    ['workspace', 'Laptop', 'links', 'open', '--url', 'pane://open?pane=P&panel=X', '--yes'],
    ['workspace', 'Laptop', 'agents', 'send', '--panel', 'X', '--text', text, '--yes'],
  ]);
  expect(a.commands).toEqual([]);
  expect(a.app.hub.queue.list()).toEqual([]);
  expect(b.list()).toEqual([]);
});

it('opens locally when the tab exists here and returns a choice to the original MCP wait exactly once', async () => {
  const a = computer('A', 100, true);
  const b = computer('B', 0, true);
  await start();
  const answer = a.app.hub.call(session, 'ask', { question: 'Where?', choices: ['Here', 'There'] }, new AbortController().signal);
  await advance();
  const id = b.top()!.id;
  expect(b.top()?.openOn).toBeUndefined();
  await b.app.action({ id, action: 'open' });
  await b.app.action({ id, action: 'choose', value: 'Here' });
  await advance();
  expect(await answer).toMatchObject({ answered: true, choice: 'Here', text: 'Here' });
  expect(b.commands).toEqual([['links', 'open', '--url', 'pane://open?pane=P&panel=X', '--yes']]);
  expect(a.commands).toEqual([]);
  expect([a.top(), b.top()]).toEqual([null, null]);
});

it('withdraws a remote watcher card when its tab resumes and keeps history consent and results local', async () => {
  const a = computer('A', 100, true);
  const b = computer('B', 0);
  await start();
  await a.app.hub.paneEvent({ type: 'blocked', paneId: 'P', panelId: 'X', message: 'Check the build' });
  await advance();
  expect(b.top()?.kind).toBe('pane-blocked');
  await a.app.hub.paneEvent({ type: 'clear', paneId: 'P', panelId: 'X' });
  const history = a.app.hub.call(session, 'read_history', { query: 'personal', reason: 'personal query' }, new AbortController().signal);
  await advance();
  expect(b.list()).toEqual([]);
  expect(a.top()?.kind).toBe('consent');
  a.app.hub.consent(a.top()!.id, 'once');
  expect(await history).toMatchObject({ granted: true, entries: [{ text: 'personal words' }] });
  await advance();
  expect(b.list()).toEqual([]);
  expect(b.commands).toEqual([]);
  expect(b.traffic.join('')).not.toMatch(/personal|consent|read_history/);
});

it('retains a last-moment answer when the receiver polls twice before the owner reads the withdrawal', async () => {
  const a = computer('A', 90, true);
  const b = computer('B', 5);
  a.app.applyWorkspaces();
  await advance(0.1);
  b.app.applyWorkspaces();
  await advance(8);
  const answer = a.app.hub.call(session, 'ask', { question: 'Where?', choices: ['Here'] }, new AbortController().signal);
  await advance(4);
  const id = b.top()!.id;
  a.machine.idle = 0;
  await advance(1.95);
  a.machine.delay = 500;
  await b.app.action({ id, action: 'choose', value: 'Here' });
  await advance(6);
  expect(a.app.hub.queue.list()).toEqual([]);
  expect(await answer).toMatchObject({ answered: true, choice: 'Here' });
});

it('allows a retry after failure and waits for an in-flight send before moving a card', async () => {
  const a = computer('A', 80, true);
  const b = computer('B', 7);
  await start();
  await a.app.hub.call(session, 'notify', { title: 'Continue?', urgency: 'needs_you', choices: ['Yes'] }, new AbortController().signal);
  await advance();
  const action = { id: b.top()!.id, action: 'choose', value: 'Yes' } as const;
  b.machine.send = Promise.resolve(false);
  expect(await b.app.action(action)).toMatchObject({ ok: false });
  expect(b.top()?.id).toBe(action.id);
  let finish!: (ok: boolean) => void;
  b.machine.send = new Promise((resolve) => { finish = resolve; });
  const retry = b.app.action(action);
  await b.app.action(action);
  a.machine.idle = 0;
  await advance(6);
  expect(a.top()).toBeNull();
  finish(true);
  expect(await retry).toMatchObject({ ok: true });
  await advance(6);
  expect(b.commands).toHaveLength(2);
  expect(a.app.hub.queue.list()).toEqual([]);
});

it('waits out the last offer on opt-out and expires the remote copy during a stalled read', async () => {
  const a = computer('A', 80, true);
  const b = computer('B', 0);
  await start();
  await a.notify();
  await advance();
  const id = b.top()!.id;
  b.machine.delay = 15000;
  a.update({ agentWorkspaces: false });
  await advance(6);
  expect(a.top()).toBeNull();
  expect(b.top()?.id).toBe(id);
  await advance(9);
  expect(b.top()).toBeNull();
  expect(a.top()?.title).toBe('Review this build');
  await b.app.action({ id, action: 'open' });
  expect(b.commands).toEqual([]);
});

it.each(['owner', 'receiver'])('preserves an accepted answer when the %s turns off routing', async (side) => {
  const a = computer('A', 80, true);
  const b = computer('B', 0);
  await start();
  const answer = a.app.hub.call(session, 'ask', { question: 'Where?', choices: ['Here'] }, new AbortController().signal);
  await advance();
  if (side === 'owner') {
    a.update({ agentWorkspaces: false });
    a.machine.online = false; // B misses the withdrawal and can still act during its last lease.
    await advance(9);
  }
  await b.app.action({ id: b.top()!.id, action: 'choose', value: 'Here' });
  if (side === 'receiver') b.update({ agentWorkspaces: false });
  await advance(16);
  expect(a.app.hub.queue.list()).toEqual([]);
  expect(await answer).toMatchObject({ answered: true, choice: 'Here' });
});

it('lets an accepted tab send finish past display expiry when the owner turns off routing', async () => {
  const a = computer('A', 80, true);
  const b = computer('B', 0);
  await start();
  await a.notify();
  await advance();
  let finish!: (ok: boolean) => void;
  b.machine.send = new Promise((resolve) => { finish = resolve; });
  const send = b.app.reply(b.top()!.id, 'Continue', 'continue');
  await advance(2);
  a.update({ agentWorkspaces: false });
  await advance(11);
  expect(a.top()).toBeNull();
  finish(true);
  expect(await send).toMatchObject({ ok: true });
  await advance();
  expect(a.app.hub.queue.list()).toEqual([]);
  expect(b.commands).toHaveLength(1);
});

it('honors the full snooze when switching away from a locked computer', async () => {
  const a = computer('A', 20, true);
  const b = computer('B', 0);
  await start();
  await a.notify();
  await advance();
  const card = b.app.hub.queue.get(b.top()!.id)!;
  b.app.hub.snooze(card, Date.now() + 30_000);
  b.app.render();
  b.machine.idle = null;
  await advance(24);
  expect([a.top(), b.top()]).toEqual([null, null]);
  expect(a.app.hub.queue.list()[0].snoozedUntil).toBe(Date.now() + 6000);
  await advance(12);
  expect(a.top()?.title).toBe('Review this build');
  expect(b.top()).toBeNull();
});

it('suppresses finished alerts only when Pane is in front on the destination', async () => {
  const a = computer('A', 90, true);
  const b = computer('B', 0);
  a.machine.front = true;
  await start();
  const finished = { type: 'finished', paneId: 'P', panelId: 'X', message: 'Build done' } as const;
  await a.app.hub.paneEvent(finished);
  await advance(4);
  expect(b.top()?.kind).toBe('pane-ready');
  await advance(8);
  b.machine.front = true;
  await a.app.hub.paneEvent(finished);
  await advance(4);
  expect(b.top()).toBeNull();
});
